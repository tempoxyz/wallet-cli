/**
 * The records of cross-chain funding. `tempo request` runs once per payment, so it saves an
 * attempt before any funds move. The attempt's ID is the ID of machine-fetch's operation, which
 * `id/funding/operations` holds. A rerun of the same request reuses the attempt, so it reconciles a
 * bridge that a crash interrupted instead of a second bridge. Records hold no key or credential.
 * @module
 */
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Lock from './Lock.ts'

/** A saved attempt. Times are in seconds since the epoch. */
export type Attempt = {
  attemptId: string
  /** When a rerun last took the attempt up again. */
  claimedAt?: number | undefined
  createdAt: number
  destination: { chainId: number; name: string }
  /** The SHA-256 of the request's method, URL, and body. */
  fingerprint: string
  /** The account that the bridge delivers to, and that signs the payment. */
  payer: string
  /** The payment's terms: the network, the asset, and the amount. */
  requirement: { amount: string; asset: string; network: string }
  /** The Tempo Account that the bridge spends from. */
  source: string
  /** The Tempo chain that the bridge spends on. */
  tempoChainId: number
  url: string
}

/**
 * The seconds after which an attempt without an operation counts as abandoned: the deadline of a
 * bridge. A younger one can belong to a live run that did not claim its operation yet.
 */
export const abandonSeconds = 300

/** Returns the directory of funding state. */
export function directory(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'id', 'funding')
}

/** Returns the directory of machine-fetch's operation store. */
export function operations(env: NodeJS.ProcessEnv) {
  return Path.join(directory(env), 'operations')
}

/** Returns the SHA-256 of a request's method, URL, and body. */
export function fingerprint(request: { body: string; method: string; url: string }) {
  return Crypto.createHash('sha256')
    .update(JSON.stringify([request.method.toUpperCase(), request.url, request.body]))
    .digest('hex')
}

/**
 * Returns the attempt of a request and its payment: the saved one with the same fingerprint,
 * terms, payer, and source, else a new one, saved before this returns. One lock covers both, so
 * concurrent runs of one request share an attempt.
 */
export function claim(
  env: NodeJS.ProcessEnv,
  terms: Omit<Attempt, 'attemptId' | 'claimedAt' | 'createdAt'>,
): Attempt & { reused: boolean } {
  const now = Math.floor(Date.now() / 1000)
  const release = Lock.acquire(Path.join(attempts(env), '.lock'), { timeout: 10_000 })
  try {
    const existing = list(env).find(
      (record) =>
        record.fingerprint === terms.fingerprint &&
        JSON.stringify(record.requirement) === JSON.stringify(terms.requirement) &&
        record.payer.toLowerCase() === terms.payer.toLowerCase() &&
        record.source.toLowerCase() === terms.source.toLowerCase(),
    )
    // A rerun is live again, so the attempt is not abandoned before it has its own time.
    const record: Attempt = existing
      ? { ...existing, claimedAt: now }
      : { ...terms, attemptId: crypto.randomUUID(), createdAt: now }
    write(env, record)
    return { ...record, reused: Boolean(existing) }
  } finally {
    release()
  }
}

/**
 * Returns every saved attempt, oldest first.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a record that is no valid attempt.
 */
export function list(env: NodeJS.ProcessEnv): Attempt[] {
  adopt(env)
  return names(attempts(env))
    .filter((name) => name.endsWith('.json'))
    .map((name) => read(Path.join(attempts(env), name)))
    .filter((record): record is Attempt => record !== undefined)
    .sort((left, right) => left.createdAt - right.createdAt)
}

/** Returns the saved attempt `id`, or `undefined` without one. */
export function load(env: NodeJS.ProcessEnv, options: { id: string }) {
  adopt(env)
  return read(file(env, options.id))
}

/**
 * Returns whether `attempt` began, and a rerun last took it up, at least {@link abandonSeconds}
 * ago. Without an operation, no live run funds it then.
 */
export function abandoned(attempt: Attempt, options: { now?: number | undefined } = {}) {
  const since = Math.max(attempt.createdAt, attempt.claimedAt ?? 0)
  return Math.floor((options.now ?? Date.now()) / 1000) - since >= abandonSeconds
}

/**
 * Removes an abandoned attempt only if the operation lookup still finds nothing and no
 * request renewed the claim during that lookup. Never await while holding the synchronous lock.
 */
export async function abandon(env: NodeJS.ProcessEnv, attempt: Attempt) {
  if (!abandoned(attempt)) return false
  const { FileStore } = await import('machine-fetch/stores')
  const id = attempt.attemptId
  if (await FileStore.create({ directory: operations(env) }).get(id)) return false
  const release = Lock.acquire(Path.join(attempts(env), '.lock'), { timeout: 10_000 })
  try {
    const current = read(file(env, id))
    if (!current) return true
    if (current.claimedAt !== attempt.claimedAt || !abandoned(current)) return false
    remove(env, { id })
    return true
  } finally {
    release()
  }
}

/** Removes the attempt `id`: its funds paid, came back, or never moved. */
export function remove(env: NodeJS.ProcessEnv, options: { id: string }) {
  Fs.rmSync(file(env, options.id), { force: true })
}

/**
 * Copies the funding state of the earlier CLI, in `wallet/funding`, once: each attempt, with its
 * terms read from the `requirementKey` of machine-fetch, and each operation of the same store.
 * A marker file keeps a later call from restoring an attempt that this CLI removed.
 */
function adopt(env: NodeJS.ProcessEnv) {
  const earlier = Path.join(Config.home(env), 'wallet', 'funding')
  const marker = Path.join(earlier, '.adopted')
  if (!Fs.existsSync(earlier) || Fs.existsSync(marker)) return

  for (const name of names(Path.join(earlier, 'attempts'))) {
    const target = Path.join(attempts(env), name)
    if (!name.endsWith('.json') || Fs.existsSync(target)) continue
    const { requirementKey, ...record } = JSON.parse(
      Fs.readFileSync(Path.join(earlier, 'attempts', name), 'utf8'),
    ) as Omit<Attempt, 'requirement'> & { requirementKey: string }
    // [protocol, method, intent, network, asset, amount, recipient, resource]
    const [, , , network, asset, amount] = JSON.parse(requirementKey) as string[]
    write(env, {
      ...record,
      requirement: { amount: String(amount), asset: String(asset), network: String(network) },
    })
  }
  for (const name of names(Path.join(earlier, 'operations'))) {
    const target = Path.join(operations(env), name)
    if (Fs.existsSync(target)) continue
    Fs.mkdirSync(operations(env), { mode: 0o700, recursive: true })
    Fs.cpSync(Path.join(earlier, 'operations', name), target, { recursive: true })
  }
  Fs.writeFileSync(marker, '', { mode: 0o600 })
}

/** Returns the names in `directory`, or none without it. */
function names(directory: string): string[] {
  try {
    return Fs.readdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function attempts(env: NodeJS.ProcessEnv) {
  return Path.join(directory(env), 'attempts')
}

function file(env: NodeJS.ProcessEnv, id: string) {
  return Path.join(attempts(env), `${Crypto.createHash('sha256').update(id).digest('hex')}.json`)
}

function write(env: NodeJS.ProcessEnv, record: Attempt) {
  Fs.mkdirSync(attempts(env), { mode: 0o700, recursive: true })
  const target = file(env, record.attemptId)
  const temporary = `${target}.${process.pid}.tmp`
  Fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  Fs.renameSync(temporary, target)
}

function read(path: string): Attempt | undefined {
  const text = (() => {
    try {
      return Fs.readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  })()
  if (text === undefined) return undefined
  const record = (() => {
    try {
      return JSON.parse(text) as Partial<Attempt>
    } catch {
      return undefined
    }
  })()
  if (
    typeof record?.attemptId !== 'string' ||
    typeof record.createdAt !== 'number' ||
    typeof record.payer !== 'string' ||
    typeof record.source !== 'string' ||
    typeof record.tempoChainId !== 'number' ||
    typeof record.destination?.chainId !== 'number' ||
    typeof record.requirement?.amount !== 'string'
  )
    // The record can name funds in flight, so the CLI never removes or rewrites it.
    throw Errors.from(
      'E_RUNTIME',
      `The funding record ${path} is unreadable. It can name funds in flight, so the CLI left it unchanged. Move it away to continue.`,
    )
  return record as Attempt
}

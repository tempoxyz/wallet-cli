/**
 * The remote payer: one secp256k1 account per Tempo Account, which pays on EVM chains such as Base,
 * where neither a passkey nor a Tempo access key signs. Funding delivers only a payment's shortfall
 * to it before it signs, so it holds at most dust.
 *
 * The store holds its key, beside the named access keys. Losing the key strands what it holds, so
 * `id/remote-payers.json` keeps a write-once backup: the CLI writes it before the store, adds each
 * new payer, and never rewrites or removes one. A load restores a payer that the store lost. Output
 * names only the payer's address, never its key.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Legacy from './Legacy.ts'
import * as Lock from './Lock.ts'

/** The store item that holds the remote payers. */
export const item = 'tempo-wallet:remote-payers'

/** A remote payer as the store and the backup hold it. */
type Entry = {
  address: `0x${string}`
  /** When the CLI created the payer, in milliseconds since the epoch. */
  createdAt: number
  privateKey: `0x${string}`
}

/** The remote payers of a store or a backup, by the lowercase address of their Tempo Account. */
type Payers = { payers: Record<string, Entry>; version: 1 }

/** The part of a store that the remote payers use. */
type Store = {
  getItem: (key: string) => Promise<unknown>
  setItem: (key: string, value: unknown) => Promise<void> | void
}

/** A remote payer: its address, and the viem account that signs with its key. */
export type Payer = {
  account: import('viem').LocalAccount
  address: `0x${string}`
}

/** Returns the path of the backup file. */
export function backup(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'id', 'remote-payers.json')
}

/** Returns the path of the earlier CLI's backup file, which holds remote payers of the same shape. */
export function legacy(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'wallet', 'remote-payers.json')
}

/**
 * Returns the remote payer of `options.account`, or `undefined` without one. It never creates a
 * payer. A payer that only the backup holds returns to the store. A payer that only the earlier
 * CLI's backup or the earlier CLI's store holds goes to the backup first.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a backup that is no valid JSON table, or a payer
 *   whose address does not match its key.
 */
export async function load(store: Store, options: load.Options): Promise<Payer | undefined> {
  const key = options.account.toLowerCase()
  const stored = parse(await store.getItem(item))
  const current = stored.payers[key]
  if (current) return payer(current)

  const saved = read(backup(options.env)).payers[key]
  const earlier = saved
    ? undefined
    : (read(legacy(options.env)).payers[key] ??
      // A read-only command reads on without the earlier CLI's store. `ensure` refuses instead.
      (await Legacy.remotePayer(options.env, options.account).catch(() => undefined)))
  const entry = saved ?? earlier
  if (!entry) return undefined
  if (earlier) {
    const file = backup(options.env)
    const release = Lock.acquire(`${file}.lock`, { timeout: 10_000 })
    try {
      const written = read(file)
      write(file, { ...written, payers: { [key]: earlier, ...written.payers } })
    } finally {
      release()
    }
  }
  await store.setItem(item, { ...stored, payers: { ...stored.payers, [key]: entry } })
  return payer(entry)
}

export declare namespace load {
  type Options = {
    /** The Tempo Account. */
    account: `0x${string}`
    env: NodeJS.ProcessEnv
  }
}

/**
 * Returns the remote payer of `options.account`, and creates it first without one. The backup takes
 * a new payer before the store does.
 *
 * @throws {Errors.CliError} The errors of {@link load}, and `E_RUNTIME` when another process holds
 *   the lock for 10 seconds, or for an earlier CLI's store that the CLI cannot read.
 */
export async function ensure(store: Store, options: load.Options): Promise<Payer> {
  const loaded = await load(store, options)
  if (loaded) return loaded

  const file = backup(options.env)
  const release = Lock.acquire(`${file}.lock`, { timeout: 10_000 })
  try {
    // Another process may have created the payer while this one waited.
    const raced = await load(store, options)
    if (raced) return raced
    // An earlier CLI's store that the CLI cannot read can hold the payer, and a new one would hide its key.
    await Legacy.read(options.env)

    const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts')
    const privateKey = generatePrivateKey()
    const entry: Entry = {
      address: privateKeyToAccount(privateKey).address,
      createdAt: Date.now(),
      privateKey,
    }
    const key = options.account.toLowerCase()
    const saved = read(file)
    write(file, { ...saved, payers: { ...saved.payers, [key]: entry } })
    const stored = parse(await store.getItem(item))
    await store.setItem(item, { ...stored, payers: { ...stored.payers, [key]: entry } })
    return payer(entry)
  } finally {
    release()
  }
}

/** Returns the payers of a store item, or none for a missing or foreign value. */
function parse(value: unknown): Payers {
  const payers = (value as Partial<Payers> | undefined)?.payers
  if (!payers || typeof payers !== 'object') return { payers: {}, version: 1 }
  return { payers, version: 1 }
}

/**
 * Returns the payers of the backup `file`, or none without the file.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a file that is no valid JSON table.
 */
function read(file: string): Payers {
  const text = (() => {
    try {
      return Fs.readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  })()
  if (text === undefined) return { payers: {}, version: 1 }
  const value = (() => {
    try {
      return JSON.parse(text) as Partial<Payers>
    } catch {
      return undefined
    }
  })()
  if (!value || value.version !== 1 || !value.payers || typeof value.payers !== 'object')
    throw Errors.from(
      'E_RUNTIME',
      `${file} is no valid table of remote payers. It may hold a key that pays, so restore it from a copy, and do not delete it.`,
    )
  return { payers: value.payers, version: 1 }
}

/** Writes the backup readable only by the user, through a temporary file and a rename. */
function write(file: string, payers: Payers) {
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  Fs.writeFileSync(temporary, `${JSON.stringify(payers, null, 2)}\n`, { mode: 0o600 })
  Fs.renameSync(temporary, file)
}

/**
 * Returns the payer of `entry`.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, when the entry's address does not match its key.
 */
async function payer(entry: Entry): Promise<Payer> {
  const { privateKeyToAccount } = await import('viem/accounts')
  const account = (() => {
    try {
      return privateKeyToAccount(entry.privateKey)
    } catch {
      return undefined
    }
  })()
  if (!account || account.address.toLowerCase() !== entry.address.toLowerCase())
    throw Errors.from(
      'E_RUNTIME',
      `The remote payer ${entry.address} holds a key of another address. Restore the store or the backup from a copy.`,
    )
  return { account, address: account.address }
}

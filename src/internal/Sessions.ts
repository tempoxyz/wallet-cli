/**
 * The payment sessions of `tempo request`: each TIP-1034 channel that a session opened, kept in
 * `wallet/sessions.json` under `TEMPO_HOME` so a later request reuses it and `tempo wallet
 * sessions close` closes it. The file holds no secret: a channel's descriptor, its deposit, and the
 * vouchers that the access key signed. The channels of the earlier CLI's `channels.db` are copied
 * in once, so their deposits stay closable.
 * @module
 */
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import { z } from 'incur'

import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Lock from './Lock.ts'
import type * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'
import * as Tokens from './Tokens.ts'

/** The output schemas of the sessions commands. */
export const schema = {
  /** A session, as the sessions commands show it. */
  item: z.object({
    channelId: z.string(),
    createdAt: z.string(),
    deposit: z.string().describe('The deposit, in token units'),
    lastUsedAt: z.string(),
    network: z.string(),
    origin: z.string().describe('The service. Empty for a session whose service is unknown'),
    remaining: z.string().describe('The deposit that the vouchers did not spend, in token units'),
    remainingSeconds: z
      .number()
      .optional()
      .describe('The seconds until a closing session can be finalized'),
    source: z
      .enum(['legacy', 'request'])
      .describe("legacy for a session of the earlier CLI's channels.db"),
    spent: z.string().describe('The sum of the vouchers, in token units'),
    status: z.enum(['active', 'closing', 'finalizable', 'finalized']),
    symbol: z.string().nullable(),
  }),
}

/** The TIP-1034 channel descriptor, which vouchers, a close, and a withdrawal name. */
export type Descriptor = {
  authorizedSigner: `0x${string}`
  expiringNonceHash: `0x${string}`
  operator: `0x${string}`
  payee: `0x${string}`
  payer: `0x${string}`
  salt: `0x${string}`
  token: `0x${string}`
}

/** A stored channel. */
export type Record = {
  /** The chain of the channel. */
  chainId: number
  /** The channel's ID. */
  channelId: `0x${string}`
  /** When the payer requested the close, in Unix seconds. 0 without a request. */
  closeRequestedAt: number
  /** When the CLI stored it, in milliseconds. */
  createdAt: number
  /** The highest cumulative amount that the access key signed, in base units. */
  cumulative: string
  /** The deposit, in base units. */
  deposit: string
  /** The descriptor. Absent for a channel of the earlier escrow contract, which the ID names. */
  descriptor?: Descriptor | undefined
  /** The escrow: the channel reserve precompile, or an earlier escrow contract. */
  escrow: `0x${string}`
  /** When a request last used it, in milliseconds. */
  lastUsedAt: number
  /** Whether a request may sign more vouchers on it. */
  opened: boolean
  /** The origin of the service, such as `https://api.example.com`. Empty when unknown. */
  origin: string
  /** The Tempo Account that funds it. */
  payer: `0x${string}`
  /** The URL of the request that opened it, for a cooperative close. */
  requestUrl: string
  /** Where the record came from: a request of this CLI, or the earlier CLI's database. */
  source: 'legacy' | 'request'
  /** The token of the deposit. */
  token: `0x${string}`
  /** Whether a top-up's outcome is unknown, as mppx records it. */
  uncertainTopUp?: boolean | undefined
}

/** The status of a session, as `sessions list` shows it. */
export type Status = 'active' | 'closing' | 'finalizable' | 'finalized'

/** The file's content. */
type File = {
  /** The real paths of the earlier CLI's databases that the CLI copied. */
  imports: string[]
  sessions: Record[]
}

/** Returns the path of the sessions file. */
export function path(env: NodeJS.ProcessEnv = process.env) {
  return Path.join(Config.home(env), 'wallet', 'sessions.json')
}

/**
 * Reads the sessions file. A missing file reads as no sessions.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a file that the CLI cannot read or parse, so no
 *   write replaces the records that it holds.
 */
function read(env: NodeJS.ProcessEnv): File {
  const text = (() => {
    try {
      return Fs.readFileSync(path(env), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw Errors.usage(
        `The CLI cannot read the sessions file ${path(env)}: ${(error as Error).message}. Fix its permissions, then try again.`,
      )
    }
  })()
  if (text === undefined) return { imports: [], sessions: [] }
  const value = (() => {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  })()
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw Errors.usage(
      `The sessions file ${path(env)} holds no valid JSON. Repair it, or move it aside to start with no sessions.`,
    )
  const file = value as Partial<File>
  return { imports: file.imports ?? [], sessions: file.sessions ?? [] }
}

/** Writes the sessions file, readable only by the user. */
function write(env: NodeJS.ProcessEnv, file: File) {
  const target = path(env)
  Fs.mkdirSync(Path.dirname(target), { mode: 0o700, recursive: true })
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`
  Fs.writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  Fs.renameSync(temporary, target)
}

/**
 * Applies `fn` to the stored sessions, and writes the result. A lock file serializes the read and
 * the write across processes, so two runs never drop each other's channels.
 */
function update(env: NodeJS.ProcessEnv, fn: (sessions: Record[]) => Record[]) {
  const release = Lock.acquire(`${path(env)}.lock`, { timeout: 10_000 })
  try {
    const file = read(env)
    write(env, { ...file, sessions: fn(file.sessions) })
  } finally {
    release()
  }
}

/**
 * Locks the payment sessions of `options.origin` against other processes, so two runs never sign
 * vouchers on one channel at once. Waits up to 30 seconds. Returns the function that releases it.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, when another process holds the lock for 30 seconds.
 */
export function lock(env: NodeJS.ProcessEnv, options: { origin: string }) {
  const id = Crypto.createHash('sha256').update(options.origin).digest('hex').slice(0, 16)
  return Lock.acquire(Path.join(Config.home(env), 'wallet', `session-${id}.lock`), {
    timeout: 30_000,
  })
}

/** Returns the stored sessions on `chainId`, the most recently used first. */
export function list(env: NodeJS.ProcessEnv, options: { chainId: number }) {
  return read(env)
    .sessions.filter((record) => record.chainId === options.chainId)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
}

/** Saves `record`, in place of the record of the same channel. */
export function put(env: NodeJS.ProcessEnv, record: Record) {
  update(env, (sessions) => [
    ...sessions.filter((other) => other.channelId.toLowerCase() !== record.channelId.toLowerCase()),
    record,
  ])
}

/**
 * Merges the fields that `options.fn` derives from the stored record of `options.channelId` into
 * it, under the file's lock. A concurrent request's newer voucher stays. Does nothing without the
 * record.
 */
export function patch(
  env: NodeJS.ProcessEnv,
  options: { channelId: string; fn: (record: Record) => Partial<Record> },
) {
  update(env, (sessions) =>
    sessions.map((record) =>
      record.channelId.toLowerCase() === options.channelId.toLowerCase()
        ? { ...record, ...options.fn(record) }
        : record,
    ),
  )
}

/** Removes the record of `channelId`. */
export function remove(env: NodeJS.ProcessEnv, options: { channelId: string }) {
  update(env, (sessions) =>
    sessions.filter((record) => record.channelId.toLowerCase() !== options.channelId.toLowerCase()),
  )
}

/** Returns `value` as an origin, such as `https://api.example.com`, or `undefined` for no URL. */
export function origin(value: string) {
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

/**
 * Returns the store of mppx's session manager over the sessions file, for one request: it yields
 * only open channels of `origin` whose vouchers `signer` signs, and records each channel that the
 * manager opens or pays with.
 */
export async function channelStore(
  env: NodeJS.ProcessEnv,
  options: {
    chainId: number
    origin: string
    payer: `0x${string}`
    requestUrl: string
    signer: `0x${string}`
  },
) {
  const { Session } = await import('mppx/tempo')
  type Entry = Parameters<typeof Session.Client.entryKey>[0]
  const key = (record: Record) =>
    record.descriptor
      ? Session.Client.entryKey({
          chainId: record.chainId,
          channelId: record.channelId,
          cumulativeAmount: 0n,
          deposit: 0n,
          descriptor: record.descriptor as never,
          escrow: record.escrow,
          opened: true,
        })
      : undefined
  const mine = (record: Record) =>
    record.chainId === options.chainId &&
    record.origin === options.origin &&
    record.descriptor?.authorizedSigner.toLowerCase() === options.signer.toLowerCase()

  return {
    // mppx discards a channel that a server stops honoring. The record keeps its deposit, so
    // `sessions close` can still return it. `sessions sync` removes it once the chain finalizes it.
    delete(wanted: string) {
      update(env, (sessions) =>
        sessions.map((record) =>
          mine(record) && key(record) === wanted ? { ...record, opened: false } : record,
        ),
      )
    },
    get(wanted: string): Entry | undefined {
      const record = read(env).sessions.find(
        (record) =>
          mine(record) && record.opened && record.closeRequestedAt === 0 && key(record) === wanted,
      )
      if (!record?.descriptor) return undefined
      return {
        chainId: record.chainId,
        channelId: record.channelId,
        cumulativeAmount: BigInt(record.cumulative),
        deposit: BigInt(record.deposit),
        descriptor: record.descriptor as never,
        escrow: record.escrow,
        opened: record.opened,
        origin: record.origin,
        ...(record.uncertainTopUp ? { uncertainTopUp: true } : {}),
      }
    },
    set(entry: Entry) {
      const now = Date.now()
      const existing = read(env).sessions.find(
        (record) => record.channelId.toLowerCase() === entry.channelId.toLowerCase(),
      )
      const descriptor = entry.descriptor as unknown as Descriptor
      put(env, {
        chainId: entry.chainId,
        channelId: entry.channelId,
        closeRequestedAt: existing?.closeRequestedAt ?? 0,
        createdAt: existing?.createdAt ?? now,
        // Each voucher raises the amount, so a stale write keeps the higher one.
        cumulative: max(existing?.cumulative, entry.cumulativeAmount.toString()),
        deposit: max(existing?.deposit, entry.deposit.toString()),
        descriptor,
        escrow: entry.escrow,
        lastUsedAt: now,
        opened: entry.opened,
        origin: entry.origin ?? options.origin,
        payer: descriptor.payer ?? options.payer,
        requestUrl: existing?.requestUrl || options.requestUrl,
        source: existing?.source ?? 'request',
        token: descriptor.token,
        ...(entry.uncertainTopUp ? { uncertainTopUp: true } : {}),
      })
    },
  }
}

/** Returns the larger of two base-unit amounts. */
function max(a: string | undefined, b: string) {
  if (a === undefined) return b
  return BigInt(a) > BigInt(b) ? a : b
}

/** Returns the status of `record` from its stored close state. */
export function status(
  record: Record,
  options: { gracePeriod?: number | undefined; now: number },
): Status {
  if (record.closeRequestedAt === 0) return 'active'
  const readyAt = record.closeRequestedAt + (options.gracePeriod ?? defaultGracePeriod)
  return readyAt <= options.now ? 'finalizable' : 'closing'
}

/** The grace period of the channel reserve, in seconds, before a read of the chain. */
export const defaultGracePeriod = 900

/** Returns `record` as `sessions list` shows it. */
export async function item(
  record: Record,
  options: { gracePeriod: number; network: Network.Network; now: number },
) {
  const tokens = await Tokens.list(record.chainId)
  const symbol = tokens.find(
    (token) => token.address.toLowerCase() === record.token.toLowerCase(),
  )?.symbol
  const deposit = BigInt(record.deposit)
  const spent = BigInt(record.cumulative)
  const current = status(record, options)
  const readyAt = record.closeRequestedAt + options.gracePeriod
  return {
    channelId: record.channelId,
    createdAt: new Date(record.createdAt).toISOString(),
    deposit: Tokens.format(deposit),
    lastUsedAt: new Date(record.lastUsedAt).toISOString(),
    network: options.network.name,
    origin: record.origin,
    remaining: Tokens.format(deposit > spent ? deposit - spent : 0n),
    ...(current === 'closing' || current === 'finalizable'
      ? { remainingSeconds: Math.max(0, readyAt - options.now) }
      : {}),
    source: record.source,
    spent: Tokens.format(spent),
    status: current,
    symbol: symbol ?? null,
  }
}

/** The chain's state of a channel. */
export type Chain = {
  /** When the payer requested the close, in Unix seconds. 0 without a request. */
  closeRequestedAt: number
  /** The deposit, in base units. 0 once the channel closed. */
  deposit: bigint
  /** Whether the channel closed and paid out its deposit, or the chain holds no such channel. */
  finalized: boolean
  /** The amount that the payee settled, in base units. */
  settled: bigint
}

/**
 * Reads the chain's state of each record, and the channel reserve's grace period, in one batch.
 * A failed read of one channel yields `undefined` for it.
 *
 * @throws {Errors.CliError} With `E_USAGE`, when the RPC URL serves another chain than the network.
 *   A channel absent from that chain would read as finalized, and lose its record.
 */
export async function onChain(network: Network.Network, records: readonly Record[]) {
  const [client, { Abis, Actions, Addresses }, { SessionLegacy }, { getChainId, readContract }] =
    await Promise.all([
      Rpc.client(network),
      import('viem/tempo'),
      import('mppx/tempo'),
      import('viem/actions'),
    ])
  const [served, gracePeriod, ...states] = await Promise.all([
    getChainId(client).catch(() => undefined),
    readContract(client, {
      abi: Abis.tip20ChannelReserve,
      address: Addresses.tip20ChannelReserve,
      functionName: 'CLOSE_GRACE_PERIOD',
    })
      .then(Number)
      .catch(() => defaultGracePeriod),
    ...records.map(async (record): Promise<Chain | undefined> => {
      try {
        if (record.descriptor) {
          const state = await Actions.channel.getStates(client as never, {
            channel: record.channelId,
          })
          return {
            closeRequestedAt: Number(state.closeRequestedAt),
            deposit: BigInt(state.deposit),
            finalized: BigInt(state.deposit) === 0n,
            settled: BigInt(state.settled),
          }
        }
        const state = await SessionLegacy.Session.Chain.getOnChainChannel(
          client as never,
          record.escrow,
          record.channelId,
        )
        return {
          closeRequestedAt: Number(state.closeRequestedAt),
          deposit: state.deposit,
          finalized: state.finalized || state.deposit === 0n,
          settled: state.settled,
        }
      } catch {
        return undefined
      }
    }),
  ])
  if (served !== undefined && served !== network.chainId)
    throw Errors.usage(
      `The RPC URL of ${network.name} serves chain ${served}, not chain ${network.chainId}. Set an RPC URL of ${network.name}, then try again.`,
    )
  return { gracePeriod, states }
}

/** A client that signs with the payer's access key, as `accounts.viem(...)` returns it. */
type Signer = { account?: unknown; chain?: unknown } & globalThis.Record<string, unknown>

/**
 * Requests the close of `record`'s channel on chain. The deposit that the payee did not settle
 * returns to the payer with {@link withdraw}, once the grace period ends. A channel of the earlier
 * escrow contract, which has no descriptor, closes through that contract. Returns the hash of the
 * transaction. Rejects with the chain's refusal.
 */
export async function requestClose(client: Signer, record: Record) {
  const [{ Actions }, { SessionLegacy }] = await Promise.all([
    import('viem/tempo'),
    import('mppx/tempo'),
  ])
  if (record.descriptor) {
    const result = await Actions.channel.requestCloseSync(
      client as never,
      { channel: record.descriptor } as never,
    )
    return result.receipt.transactionHash
  }
  const { writeContract, waitForTransactionReceipt } = await import('viem/actions')
  const hash = await writeContract(
    client as never,
    {
      abi: SessionLegacy.Session.Chain.escrowAbi,
      address: record.escrow,
      args: [record.channelId],
      functionName: 'requestClose',
    } as never,
  )
  await mined(waitForTransactionReceipt(client as never, { hash }), {
    action: 'close request',
    hash,
  })
  return hash
}

/**
 * Waits for the receipt of the legacy escrow transaction `options.hash`. A reverted transaction, or
 * another transaction that replaced it at its nonce, changed nothing, so the channel keeps its record.
 *
 * @throws {Errors.CliError} With `E_PAYMENT`, when the transaction reverted or another replaced it.
 */
async function mined(
  receipt: Promise<{ status: 'reverted' | 'success'; transactionHash: `0x${string}` }>,
  options: { action: string; hash: `0x${string}` },
) {
  const { status, transactionHash } = await receipt
  if (status !== 'success' || transactionHash.toLowerCase() !== options.hash.toLowerCase())
    throw Errors.from(
      'E_PAYMENT',
      `The ${options.action} ${options.hash} ${status === 'success' ? `was replaced by ${transactionHash}` : 'reverted'}, so the session stays as it was. Run \`tempo wallet sessions sync\`, then try again.`,
    )
}

/** Withdraws the unsettled deposit of `record`'s channel, once its grace period has ended. */
export async function withdraw(client: Signer, record: Record) {
  const [{ Actions }, { SessionLegacy }] = await Promise.all([
    import('viem/tempo'),
    import('mppx/tempo'),
  ])
  if (record.descriptor) {
    const result = await Actions.channel.withdrawSync(
      client as never,
      { channel: record.descriptor } as never,
    )
    return result.receipt.transactionHash
  }
  const { writeContract, waitForTransactionReceipt } = await import('viem/actions')
  const hash = await writeContract(
    client as never,
    {
      abi: SessionLegacy.Session.Chain.escrowAbi,
      address: record.escrow,
      args: [record.channelId],
      functionName: 'withdraw',
    } as never,
  )
  await mined(waitForTransactionReceipt(client as never, { hash }), { action: 'withdrawal', hash })
  return hash
}

/**
 * Asks the service of `record` to close the channel now: the access key signs mppx's close
 * credential for the highest voucher, and the service settles and closes the channel on chain.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a channel without its request URL or descriptor,
 *   `E_PAYMENT` when the service sends no session challenge, and `E_HTTP` when it refuses the close.
 */
export async function closeCooperatively(client: Signer, record: Record) {
  if (!record.requestUrl || !record.descriptor)
    throw Errors.usage(
      `The session ${record.channelId} names no service URL, so its service cannot close it. Close it on chain without --cooperative.`,
    )
  const { Mppx, tempo } = await import('mppx/client')
  const probe = await fetch(record.requestUrl, {
    headers: { 'accept-payment': 'tempo/session' },
  }).catch((error: unknown) => {
    throw Errors.from('E_NETWORK', `Cannot reach ${record.origin}: ${(error as Error).message}.`)
  })
  if (probe.status !== 402)
    throw Errors.from(
      'E_PAYMENT',
      `${record.origin} sent no session challenge, so it cannot close the session. Close it on chain without --cooperative.`,
    )
  const mppx = Mppx.create({
    methods: [
      tempo.session({ account: client.account as never, getClient: () => client as never }),
    ],
    polyfill: false,
  })
  const payment = await mppx.preparePayment(probe)
  const credential = await payment.createCredential({
    action: 'close',
    channelId: record.channelId,
    cumulativeAmountRaw: record.cumulative,
    descriptor: record.descriptor,
  } as never)
  const response = await fetch(
    record.requestUrl,
    payment.setCredential({ redirect: 'error' }, credential),
  )
  if (!response.ok)
    throw Errors.from(
      'E_HTTP',
      `${record.origin} refused the close with HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
    )
  await response.body?.cancel().catch(() => undefined)
}

/** The outcome of a close of one session. */
export type Closed = {
  channelId: string
  /** The failure, for a close that failed. */
  error?: string | undefined
  origin: string
  /** The seconds until the session can be finalized, for a pending close. */
  remainingSeconds?: number | undefined
  /** `closed` once the deposit returned, `pending` during the grace period, `failed` on a refusal. */
  status: 'closed' | 'failed' | 'pending'
  /** The transaction that the CLI sent. Null when it sent none. */
  txHash: string | null
}

/**
 * Closes `record`'s session as far as its state allows: a closed channel's record goes, a channel
 * whose grace period ended returns its deposit, and an open channel requests its close, or, with
 * `cooperative`, asks its service to close it now. With `finalize`, an open channel stays open.
 * Records each step in the sessions file.
 */
export async function close(
  client: Signer,
  options: {
    cooperative?: boolean | undefined
    env: NodeJS.ProcessEnv
    finalize?: boolean | undefined
    gracePeriod: number
    /** The network, which confirms a cooperative close. */
    network: Network.Network
    record: Record
    state: Chain | undefined
  },
): Promise<Closed> {
  const { env, gracePeriod, record, state } = options
  const base = { channelId: record.channelId, origin: record.origin }
  const now = Math.floor(Date.now() / 1000)
  try {
    if (state?.finalized) {
      remove(env, record)
      return { ...base, status: 'closed', txHash: null }
    }
    const requestedAt = state?.closeRequestedAt ?? record.closeRequestedAt
    if (requestedAt > 0) {
      const readyAt = requestedAt + gracePeriod
      if (readyAt > now) {
        patch(env, {
          channelId: record.channelId,
          fn: () => ({ closeRequestedAt: requestedAt, opened: false }),
        })
        return { ...base, remainingSeconds: readyAt - now, status: 'pending', txHash: null }
      }
      const txHash = await withdraw(client, record)
      remove(env, record)
      return { ...base, status: 'closed', txHash }
    }
    if (options.finalize)
      return {
        ...base,
        error: 'The session is open. Close it first, without --finalize.',
        status: 'failed',
        txHash: null,
      }
    if (options.cooperative) {
      await closeCooperatively(client, record)
      // The service can answer before its close lands, so only the chain confirms it.
      const [after] = (await onChain(options.network, [record])).states
      if (after?.finalized) {
        remove(env, record)
        return { ...base, status: 'closed', txHash: null }
      }
      patch(env, { channelId: record.channelId, fn: () => ({ opened: false }) })
      return {
        ...base,
        error:
          'The service accepted the close, but the chain does not show it yet. Run `tempo wallet sessions sync` later to confirm it.',
        status: 'failed',
        txHash: null,
      }
    }
    const txHash = await requestClose(client, record)
    patch(env, {
      channelId: record.channelId,
      fn: () => ({ closeRequestedAt: now, opened: false }),
    })
    return { ...base, remainingSeconds: gracePeriod, status: 'pending', txHash }
  } catch (error) {
    const message = (error as { shortMessage?: string }).shortMessage ?? (error as Error).message
    // An access key that may not call the channel reserve can still close through the service.
    const hint =
      !options.cooperative && /not allowed to make this call/.test(message)
        ? ' Close it with --cooperative instead.'
        : ''
    return { ...base, error: `${message}${hint}`, status: 'failed', txHash: null }
  }
}

/**
 * Copies the channels of the earlier CLI's databases into the sessions file once each: the
 * `channels` table of `wallet/channels.db`, and the `channels` or `sessions` tables of the older
 * `channels.db` and `sessions.db` files. The databases stay as they are. Returns the number of
 * channels copied. A database that cannot be read is skipped with a warning on stderr.
 */
export async function importLegacy(env: NodeJS.ProcessEnv = process.env) {
  const home = Config.home(env)
  const candidates = [
    Path.join(home, 'wallet', 'channels.db'),
    Path.join(home, 'channels.db'),
    Path.join(home, 'sessions.db'),
    Path.join(home, 'wallet', 'sessions.db'),
  ].filter((file) => Fs.existsSync(file))
  if (candidates.length === 0) return 0

  const { DatabaseSync } = await import('node:sqlite')
  // The lock covers the whole read and write, so a run that saves a channel meanwhile keeps it.
  const release = Lock.acquire(`${path(env)}.lock`, { timeout: 10_000 })
  try {
    const file = read(env)
    const imported = file.imports.length
    let copied = 0
    for (const candidate of candidates) {
      const real = Fs.realpathSync(candidate)
      if (file.imports.includes(real)) continue
      try {
        const db = new DatabaseSync(real, { readOnly: true })
        try {
          for (const table of ['channels', 'sessions']) {
            const columns = new Set(
              (
                db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as {
                  name: string
                }[]
              ).map((row) => row.name),
            )
            if (!columns.has('channel_id')) continue
            for (const row of db.prepare(`SELECT * FROM ${table}`).all() as globalThis.Record<
              string,
              unknown
            >[]) {
              const record = legacyRecord(row)
              if (!record) continue
              if (file.sessions.some((other) => other.channelId.toLowerCase() === record.channelId))
                continue
              file.sessions.push(record)
              copied++
            }
          }
        } finally {
          db.close()
        }
        file.imports.push(real)
      } catch (error) {
        process.stderr.write(
          `Warning: cannot copy the sessions of ${candidate}: ${(error as Error).message}. The CLI tries again on the next run.\n`,
        )
      }
    }
    if (copied || file.imports.length !== imported) write(env, file)
    return copied
  } finally {
    release()
  }
}

/** Returns the record of a row of the earlier CLI's database, or `undefined` for a closed or malformed row. */
function legacyRecord(row: globalThis.Record<string, unknown>): Record | undefined {
  const text = (value: unknown) => (value === null || value === undefined ? '' : String(value))
  const channelId = text(row.channel_id).toLowerCase()
  const chainId = Number(row.chain_id)
  if (!/^0x[0-9a-f]{64}$/.test(channelId) || !Number.isSafeInteger(chainId)) return undefined
  const state = text(row.state) || 'active'
  if (state === 'finalized') return undefined
  const amount = (value: unknown) => (/^\d+$/.test(text(value)) ? text(value) : '0')
  const cumulative = max(amount(row.accepted_cumulative), amount(row.cumulative_amount))
  let descriptor: Descriptor | undefined
  try {
    descriptor = row.descriptor_json
      ? (JSON.parse(text(row.descriptor_json)) as Descriptor)
      : undefined
  } catch {
    descriptor = undefined
  }
  const seconds = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)
  return {
    chainId,
    channelId: channelId as `0x${string}`,
    closeRequestedAt:
      state === 'closing' || state === 'finalizable' ? seconds(row.close_requested_at) : 0,
    createdAt: seconds(row.created_at) * 1000,
    cumulative,
    deposit: amount(row.deposit),
    ...(descriptor ? { descriptor } : {}),
    escrow: text(row.escrow_contract).toLowerCase() as `0x${string}`,
    lastUsedAt: seconds(row.last_used_at) * 1000,
    opened: false,
    origin: text(row.origin),
    payer: text(row.payer).toLowerCase() as `0x${string}`,
    requestUrl: text(row.request_url),
    source: 'legacy',
    token: text(row.token ?? row.currency).toLowerCase() as `0x${string}`,
  }
}

/**
 * Selects the records that `target` names: a channel ID, or an origin or URL, whose every record
 * matches. Without a target, `all` selects every record.
 *
 * @throws {Errors.CliError} With `E_USAGE` without a target or `all`, and `E_NOT_FOUND` when no
 *   record matches.
 */
export function select(
  records: readonly Record[],
  options: { all?: boolean | undefined; target?: string | undefined },
) {
  if (!options.target) {
    if (!options.all)
      throw Errors.usage(
        'Name a session: a channel ID, an origin, or a URL. Or pass --all to close every session.',
      )
    return [...records]
  }
  const target = options.target
  const wanted = /^0x[0-9a-fA-F]{64}$/.test(target) ? target.toLowerCase() : origin(target)
  if (!wanted) throw Errors.usage(`"${target}" is no channel ID, origin, or URL.`)
  const found = records.filter(
    (record) => record.channelId.toLowerCase() === wanted || record.origin === wanted,
  )
  if (found.length === 0)
    throw Errors.from(
      'E_NOT_FOUND',
      `No session matches "${target}". Run \`tempo wallet sessions list\` to see the sessions.`,
      {
        cta: [{ command: 'sessions list', description: 'List the sessions' }],
      },
    )
  return found
}

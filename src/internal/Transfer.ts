/**
 * Sends TIP-20 transfers with the signing access key, and the parts that `send`, `swap`, and
 * `receive` share: the memo of a transfer, the client that signs, the refusals of the node as CLI
 * errors, and the records of `--idempotency-key`, which send a transfer at most once per key.
 * @module
 */
import * as Crypto from 'node:crypto'
import * as FsSync from 'node:fs'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'

import * as Config from './Config.ts'
import * as Context from './Context.ts'
import * as Errors from './Errors.ts'
import * as Lock from './Lock.ts'
import * as Network from './Network.ts'
import * as Process from './Process.ts'
import * as Rpc from './Rpc.ts'
import * as Tokens from './Tokens.ts'
import * as Wallet from './Wallet.ts'

/** The days after which an idempotency record expires, so its key is free again. */
const recordDays = 30

/**
 * Returns the bytes32 memo of `value`: a `0x` hex string of 32 bytes as it is, else the UTF-8 text,
 * padded with zeros on the right.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for text above 32 bytes.
 */
export function memo(value: string): `0x${string}` {
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase() as `0x${string}`
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length === 0 || bytes.length > 32)
    throw Errors.usage(
      `The memo "${value}" must be 1 to 32 bytes of text, or 0x and 64 hex characters.`,
    )
  return `0x${bytes.toString('hex').padEnd(64, '0')}`
}

/**
 * Returns the address of a recipient.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for an invalid address, a mixed-case checksum mismatch, or the zero address.
 */
export async function recipient(value: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value))
    throw Errors.usage(`"${value}" is no address. Pass a full 0x address.`)
  if (/^0x0{40}$/.test(value))
    throw Errors.usage('The recipient is the zero address. Pass another address.')
  const { isAddress } = await import('viem')
  if (/[a-f]/.test(value) && /[A-F]/.test(value) && !isAddress(value, { strict: true }))
    throw Errors.usage('The recipient checksum is incorrect. Check the address with the recipient.')
  return value.toLowerCase() as `0x${string}`
}

/** Whether the SDK can show a device code to replace the session's access key. */
export function canRetry(context: Context.Context) {
  return Process.interactive() && !context.agent
}

/**
 * Returns the Viem client of the signing access key. In a terminal, a transaction above the
 * access key's limit shows a device code for a new access key. Elsewhere, it fails.
 */
export async function client(
  context: Context.Context,
  signer: Awaited<ReturnType<typeof Context.signer>>,
) {
  // An unsecured wallet's owner key signs for its account, with no access key and no limit.
  // Its client records the send as the session's does, so a failed send keeps its idempotency record.
  if (signer.wallet)
    return (await Wallet.client(context.network, signer.wallet, {
      submission: context.submission,
    })) as never
  const accounts = await context.accounts()
  return accounts.viem({
    ...(signer.fixed ? { session: signer.fixed } : {}),
    retry: canRetry(context),
  })
}

/**
 * Returns the CLI error of a failed transaction: a spent limit, a low balance, or a call outside
 * the access key's scopes, each with its fix. Other errors pass to {@link Errors.normalize}.
 */
export async function normalize(error: unknown): Promise<Errors.CliError> {
  if (error instanceof Errors.CliError) return error
  const text = describe(error)
  if (/KeyExpired|ExpiryInPast/i.test(text)) return Errors.keyExpired()
  if (/SpendingLimitExceeded|spending limit/i.test(text))
    return Errors.from(
      'E_LIMIT_EXCEEDED',
      'The amount exceeds the limit of the access key. Run `tempo wallet keys update` to raise it, or send less.',
      { cta: [{ command: 'keys list', description: 'Show the limits of each access key' }] },
    )
  if (/InsufficientBalance|InsufficientFeeTokenBalance|insufficient (funds|balance)/i.test(text))
    return Errors.from(
      'E_INSUFFICIENT_FUNDS',
      'The balance is too low. Run `tempo wallet fund` to add funds.',
      {
        cta: [{ command: 'fund', description: 'Add funds' }],
      },
    )
  if (/CallNotAllowed|call is not allowed/i.test(text))
    return Errors.usage(
      'The access key may not make this call. For a swap, log in or create an access key with --scope dex, or --scope mach.',
    )
  return Errors.normalize(error)
}

/** Returns the names and messages of `error` and its causes, which a refusal names. */
function describe(error: unknown) {
  const parts: string[] = []
  let current = error as
    | {
        cause?: unknown
        details?: unknown
        errorName?: unknown
        message?: unknown
        name?: unknown
        shortMessage?: unknown
      }
    | undefined
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    parts.push(
      ...[
        current.name,
        current.errorName,
        current.shortMessage,
        current.message,
        current.details,
      ].map(String),
    )
    current = current.cause as typeof current
  }
  if (!parts.length) parts.push(String(error))
  return parts.join(' ')
}

/** The hash that a send error carries for a transaction that the node took but did not include. */
export function sentHash(error: unknown) {
  let current = error as { cause?: unknown; code?: unknown; data?: unknown } | undefined
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    if (
      current.code === 4 &&
      typeof current.data === 'string' &&
      /^0x[0-9a-fA-F]{64}$/.test(current.data)
    )
      return current.data.toLowerCase() as `0x${string}`
    current = current.cause as typeof current
  }
  return undefined
}

/** Returns the state of transaction `hash` on chain. */
export async function state(network: Network.Network, hash: `0x${string}`) {
  const [rpc, { getTransactionReceipt }] = await Promise.all([
    Rpc.client(network),
    import('viem/actions'),
  ])
  const receipt = await getTransactionReceipt(rpc, { hash }).catch(() => undefined)
  if (receipt) return receipt.status === 'success' ? ('success' as const) : ('reverted' as const)
  return 'pending' as const
}

/**
 * Reads transaction `value` on `network`: its receipt once a block includes it, else whether the
 * node holds it pending.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a value that is no hash, `E_NOT_FOUND` for a
 *   transaction that the node does not know, and `E_NETWORK` for a failed read.
 */
export async function status(network: Network.Network, value: string) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value))
    throw Errors.usage(`"${value}" is no transaction hash. Pass 0x and 64 hex characters.`)
  const hash = value.toLowerCase() as `0x${string}`
  const [
    rpc,
    { TransactionNotFoundError, TransactionReceiptNotFoundError },
    { getTransaction, getTransactionReceipt },
  ] = await Promise.all([Rpc.client(network), import('viem'), import('viem/actions')])
  const missing = (type: new (...args: never[]) => Error) => (error: unknown) => {
    if (error instanceof type) return undefined
    throw error
  }
  const base = { hash, network: network.name, url: Network.txUrl(network, hash) ?? null }

  try {
    const receipt = await getTransactionReceipt(rpc, { hash }).catch(
      missing(TransactionReceiptNotFoundError),
    )
    if (receipt)
      return {
        ...base,
        blockNumber: receipt.blockNumber.toString(),
        // Gas prices are in 10^-18 USD, and fee tokens in 10^-6 USD. The protocol rounds the fee up.
        fee: Tokens.format(
          (receipt.gasUsed * receipt.effectiveGasPrice + 10n ** 12n - 1n) / 10n ** 12n,
        ),
        feeToken: (receipt as { feeToken?: string | null }).feeToken?.toLowerCase() ?? null,
        from: receipt.from.toLowerCase(),
        status: receipt.status === 'success' ? ('success' as const) : ('reverted' as const),
        to: receipt.to?.toLowerCase() ?? null,
      }
    const transaction = await getTransaction(rpc, { hash }).catch(missing(TransactionNotFoundError))
    if (transaction)
      return {
        ...base,
        blockNumber: null,
        fee: null,
        feeToken: null,
        from: transaction.from.toLowerCase(),
        status: 'pending' as const,
        to: transaction.to?.toLowerCase() ?? null,
      }
  } catch (error) {
    throw Errors.from(
      'E_NETWORK',
      `The node did not return transaction ${hash}: ${describe(error).slice(0, 200)}`,
    )
  }
  throw Errors.from(
    'E_NOT_FOUND',
    `The node on ${network.name} knows no transaction ${hash}. Check the hash and the network.`,
  )
}

/** The result of a transfer that `send` returns. */
export type Result = {
  amount: string
  dryRun: false
  from: `0x${string}`
  hash: `0x${string}`
  idempotentReplay: boolean
  memo: `0x${string}` | null
  network: string
  status: 'pending' | 'reverted' | 'success'
  symbol: string | null
  to: `0x${string}`
  token: `0x${string}`
  url: string | null
}

/**
 * Previews a transfer without signing: the balance, the fee token, the estimated fee, and whether
 * the balance covers both.
 */
export async function preview(
  network: Network.Network,
  options: send.Options & { from: `0x${string}` },
) {
  const [rpc, { Actions }, { getGasPrice }] = await Promise.all([
    Rpc.client(network),
    import('viem/tempo'),
    import('viem/actions'),
  ])
  const feeToken =
    options.feeToken?.address ??
    (await Actions.fee
      .getUserToken(rpc as never, { account: options.from })
      .then(
        (token) =>
          (token?.address.toLowerCase() as `0x${string}` | undefined) ?? options.token.address,
      )
      .catch(() => options.token.address))
  const [balances, fee] = await Promise.all([
    Rpc.balances(network, {
      account: options.from,
      tokens:
        feeToken === options.token.address
          ? [options.token]
          : [options.token, { address: feeToken, decimals: 6 }],
    }),
    Promise.all([
      Actions.token.transfer.estimateGas(
        rpc as never,
        {
          account: options.from,
          amount: options.amount,
          feeToken,
          ...(options.memo ? { memo: options.memo } : {}),
          to: options.to,
          token: options.token.address,
        } as never,
      ),
      getGasPrice(rpc),
    ])
      // Gas prices are in 10^-18 USD, and fee tokens in 10^-6 USD. The protocol rounds the fee up.
      .then(([gas, price]) => (gas * price + 10n ** 12n - 1n) / 10n ** 12n)
      .catch(() => undefined),
  ])
  const balance = balances[0]?.amount ?? 0n
  const feeBalance = balances[1]?.amount ?? balance
  const same = feeToken === options.token.address
  const sufficient =
    balance >= options.amount &&
    (fee === undefined || feeBalance >= fee + (same ? options.amount : 0n))
  return {
    balance: Tokens.format(balance, options.token.decimals),
    fee: fee === undefined ? null : Tokens.format(fee),
    feeToken,
    sufficient,
  }
}

/**
 * Sends a transfer with the signing access key, and waits for its receipt. With `idempotencyKey`,
 * it sends at most once per key for this Tempo Account on this network: a second run with the key
 * returns the recorded result with its state on chain now.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a key used for another transfer,
 *   `E_PAYMENT_OUTCOME_UNKNOWN` for a transfer that may have been sent, `E_LIMIT_EXCEEDED`, and
 *   `E_INSUFFICIENT_FUNDS`.
 */
export async function send(context: Context.Context, options: send.Options): Promise<Result> {
  const signer = await Context.signer(context)
  const base = {
    amount: Tokens.format(options.amount, options.token.decimals),
    dryRun: false as const,
    from: signer.account.toLowerCase() as `0x${string}`,
    memo: options.memo ?? null,
    network: context.network.name,
    symbol: options.token.symbol ?? null,
    to: options.to,
    token: options.token.address,
  }
  const request = {
    amount: options.amount.toString(),
    feeToken: options.feeToken?.address ?? null,
    memo: options.memo ?? null,
    to: options.to,
    token: options.token.address,
  }

  // An empty key is a key too, which `claim` refuses, so no retry sends twice.
  const record =
    options.idempotencyKey !== undefined
      ? await claim(context, { account: base.from, key: options.idempotencyKey, request })
      : undefined
  if (record && 'result' in record) return record.result

  const signing = await client(context, signer)
  const { Actions } = await import('viem/tempo')
  try {
    const { receipt } = await Actions.token.transferSync(
      signing as never,
      {
        amount: options.amount,
        ...(options.feeToken ? { feeToken: options.feeToken.address } : {}),
        ...(options.memo ? { memo: options.memo } : {}),
        to: options.to,
        token: options.token.address,
      } as never,
    )
    const hash = receipt.transactionHash as `0x${string}`
    const result: Result = {
      ...base,
      hash,
      idempotentReplay: false,
      status: receipt.status === 'success' ? 'success' : 'reverted',
      url: Network.txUrl(context.network, hash) ?? null,
    }
    if (record) await save(record.path, { ...record.entry, hash, result, status: 'success' })
    return result
  } catch (error) {
    const hash = sentHash(context.submission?.error) ?? sentHash(error)
    const normalized = await normalize(error)
    // A receipt poll can fail with the same message as a refusal after the node accepted the send.
    // No error text proves that the idempotency key is safe to release.
    if (record && hash) await save(record.path, { ...record.entry, hash })
    else if (record && context.submission?.sent === false) {
      await Fs.rm(record.path, { force: true })
      throw normalized
    }
    if (hash)
      throw Errors.from(
        'E_PAYMENT_OUTCOME_UNKNOWN',
        `The node took transaction ${hash}, but it did not confirm. Run \`tempo wallet tx status ${hash}\` before you retry.`,
        {
          cta: [
            {
              command: Network.command(context.network, `tx status ${hash}`),
              description: 'Show the transaction',
            },
          ],
        },
      )
    if (record)
      throw Errors.from(
        'E_PAYMENT_OUTCOME_UNKNOWN',
        `The transfer may have been sent: ${normalized.message} Check the balance before you retry with a new idempotency key.`,
        { cta: [{ command: 'balance', description: 'Show the balances' }] },
      )
    throw normalized
  }
}

export declare namespace send {
  type Options = {
    /** The amount, in base units. */
    amount: bigint
    /** The token that pays the fee. Absent, the protocol picks it. */
    feeToken?: Tokens.Token | undefined
    /** The key that sends the transfer at most once. */
    idempotencyKey?: string | undefined
    /** The bytes32 memo. Absent for a plain transfer. */
    memo?: `0x${string}` | undefined
    to: `0x${string}`
    token: Tokens.Token
  }
}

/** A record of `--idempotency-key`, one file per key, Tempo Account, and network. */
type KeyRecord = {
  account: string
  chainId: number
  createdAt: number
  /** The transaction, once the node took it. */
  hash: `0x${string}` | null
  key: string
  /** The transfer that the key is bound to. */
  request: Record<string, string | null>
  /** The result, once the transfer is sent. */
  result: Result | null
  /** `submitting` from just before the send until the result is recorded. */
  status: 'submitting' | 'success'
}

/**
 * Claims `key` for a new transfer, or returns the recorded result of the transfer that it sent.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a key of another transfer, and
 *   `E_PAYMENT_OUTCOME_UNKNOWN` for a key whose transfer has no recorded outcome.
 */
async function claim(
  context: Context.Context,
  options: { account: string; key: string; request: KeyRecord['request'] },
): Promise<{ entry: KeyRecord; path: string } | { result: Result }> {
  if (options.key.length === 0 || options.key.length > 255)
    throw Errors.usage('The idempotency key must be 1 to 255 characters.')
  await legacy(context, options)
  const dir = Path.join(Config.home(context.env), 'idempotency')
  await Fs.mkdir(dir, { mode: 0o700, recursive: true })

  const id = Crypto.createHash('sha256')
    .update(JSON.stringify([context.network.chainId, options.account, options.key]))
    .digest('hex')
  const path = Path.join(dir, `${id}.json`)
  const entry: KeyRecord = {
    account: options.account,
    chainId: context.network.chainId,
    createdAt: Date.now(),
    hash: null,
    key: options.key,
    request: options.request,
    result: null,
    status: 'submitting',
  }
  // The lock keeps `prune` from deleting a claim that another run makes at the same time. The work
  // inside it is synchronous: an await would let a concurrent command of this process, such as an
  // MCP call, wait on the lock and block the event loop that releases it.
  const release = Lock.acquire(Path.join(dir, '.lock'), { timeout: 10_000 })
  try {
    prune(dir)
    // The exclusive create lets one of several runs with the same key claim it.
    const fd = FsSync.openSync(path, 'wx', 0o600)
    try {
      FsSync.writeFileSync(fd, JSON.stringify(entry, null, 2))
      // The claim reaches the disk before the transfer is sent, so a crash cannot lose it.
      FsSync.fsyncSync(fd)
    } finally {
      FsSync.closeSync(fd)
    }
    syncDirectory(dir)
    return { entry, path }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    release()
  }

  const recorded = JSON.parse(await Fs.readFile(path, 'utf8')) as KeyRecord
  const differs = Object.keys({ ...recorded.request, ...options.request }).filter(
    (field) => recorded.request[field] !== options.request[field],
  )
  if (differs.length)
    throw Errors.usage(
      `The idempotency key "${options.key}" sent another transfer (different ${differs.join(', ')}). Use a new key for a new transfer.`,
    )
  if (recorded.status === 'success' && recorded.result && recorded.hash)
    return {
      result: {
        ...recorded.result,
        idempotentReplay: true,
        status: await state(context.network, recorded.hash),
      },
    }
  throw Errors.from(
    'E_PAYMENT_OUTCOME_UNKNOWN',
    recorded.hash
      ? `The transfer of the idempotency key "${options.key}" is transaction ${recorded.hash}, but its outcome is not recorded. Run \`tempo wallet tx status ${recorded.hash}\`.`
      : `The transfer of the idempotency key "${options.key}" may have been sent: another run is sending it, or stopped first. Check the balance before you retry with a new key.`,
    recorded.hash
      ? {
          cta: [
            {
              command: Network.command(context.network, `tx status ${recorded.hash}`),
              description: 'Show the transaction',
            },
          ],
        }
      : {},
  )
}

/**
 * Refuses a key that the earlier CLI claimed within its 30-day retention, in
 * `wallet/idempotency`, so an upgrade never sends its transfer again.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a key whose transfer the earlier CLI sent, and
 *   `E_PAYMENT_OUTCOME_UNKNOWN` for one without a recorded outcome.
 */
async function legacy(context: Context.Context, options: { account: string; key: string }) {
  const id = Crypto.createHash('sha256')
    .update(JSON.stringify([options.account.toLowerCase(), context.network.chainId, options.key]))
    .digest('hex')
  // The earlier CLI wrote under the home directory whatever TEMPO_HOME named.
  const homes = [...new Set([Config.home(context.env), Path.join(Os.homedir(), '.tempo')])]
  const texts = await Promise.all(
    homes.map((home) =>
      Fs.readFile(Path.join(home, 'wallet', 'idempotency', `${id}.json`), 'utf8').catch(
        () => undefined,
      ),
    ),
  )
  // Each home keeps its own record, so an expired record in one home cannot hide a live one in the
  // other. A sent record outranks one of unknown outcome.
  const records = texts
    .filter((text) => text !== undefined)
    .map((text) => {
      // A malformed record reads as a claim of unknown outcome.
      try {
        const value: unknown = JSON.parse(text)
        return typeof value === 'object' && value !== null
          ? (value as { created_at?: unknown; status?: unknown; tx_hash?: unknown })
          : {}
      } catch {
        return {}
      }
    })
    .filter((record) => {
      const createdAt =
        typeof record.created_at === 'number' ? record.created_at * 1000 : Date.now()
      return createdAt >= Date.now() - 30 * 86_400_000
    })
  const record =
    records.find((entry) => entry.status === 'success' && typeof entry.tx_hash === 'string') ??
    records[0]
  if (!record) return

  const hash = typeof record.tx_hash === 'string' ? record.tx_hash : undefined
  const cta = hash
    ? {
        cta: [
          {
            command: Network.command(context.network, `tx status ${hash}`),
            description: 'Show the transaction',
          },
        ],
      }
    : {}
  if (record.status === 'success' && hash)
    throw Errors.from(
      'E_USAGE',
      `The earlier CLI sent the transfer of the idempotency key "${options.key}" as transaction ${hash}. Use a new key for a new transfer.`,
      cta,
    )
  throw Errors.from(
    'E_PAYMENT_OUTCOME_UNKNOWN',
    `The earlier CLI may have sent the transfer of the idempotency key "${options.key}"${hash ? ` as transaction ${hash}` : ''}, but its outcome is not recorded. Check the balance before you retry with a new key.`,
    cta,
  )
}

/** Writes `entry` over its record. */
async function save(path: string, entry: KeyRecord) {
  await Fs.writeFile(path, JSON.stringify(entry, null, 2), { mode: 0o600 }).catch(() => undefined)
}

/** Flushes the entries of the directory `dir` to disk. A platform without directory sync skips it. */
function syncDirectory(dir: string) {
  try {
    const fd = FsSync.openSync(dir, 'r')
    try {
      FsSync.fsyncSync(fd)
    } catch {}
    FsSync.closeSync(fd)
  } catch {}
}

/** Deletes the records older than 30 days, so their keys are free again. */
function prune(dir: string) {
  const cutoff = Date.now() - recordDays * 86_400_000
  for (const name of FsSync.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const file = Path.join(dir, name)
    const stat = FsSync.statSync(file, { throwIfNoEntry: false })
    if (stat && stat.mtimeMs < cutoff) FsSync.rmSync(file, { force: true })
  }
}

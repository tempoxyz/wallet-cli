/**
 * The unsecured wallet: a Tempo Account that the CLI creates on first use, without a login. It is
 * a configurable account (TIP-1107) with one owner, a secp256k1 key that this machine holds, a
 * random salt, and a threshold of 1. The chain registers it with its first transaction.
 *
 * `login` claims it: Tempo ID makes the user's passkey its owner, and keeps its key as the login's
 * access key, so the account keeps its address and its funds. After the claim, the key no longer
 * owns the account, so the CLI never signs as its owner again.
 *
 * The network's store holds the wallet. Losing the key strands what the account holds, so
 * `id/wallets.json` keeps a backup: the CLI writes it before the store, and adds each new wallet
 * and each claim. It removes a wallet's key only once the login key of the claimed account holds
 * it, and never removes a wallet. A load restores a wallet that the store lost. Output names only
 * the wallet's address, never its key.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Lock from './Lock.ts'
import type * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'

/** The store item that holds the unsecured wallet of the network. */
export const item = 'tempo-wallet:wallet'

/** The name that output gives the key of an unsecured wallet. */
export const name = 'unsecured'

/** An unsecured wallet as the store and the backup hold it. */
type Entry = {
  /** The address of the configurable account. */
  account: `0x${string}`
  chainId: number
  /** When the CLI created the wallet, in milliseconds since the epoch. */
  createdAt: number
  /** The private key of the sole owner. */
  privateKey: `0x${string}`
  /** The 32-byte salt of the account's first config. */
  salt: `0x${string}`
}

/**
 * The wallets of a backup, by the lowercase address of their account, and the claimed ones with
 * the time of their claim. A claimed wallet whose login key holds its key keeps no private key.
 */
type Backup = {
  claimed: Record<string, number>
  version: 1
  wallets: Record<string, Entry | Omit<Entry, 'privateKey'>>
}

/** The part of a store that the unsecured wallet uses. */
type Store = {
  getItem: (key: string) => Promise<unknown>
  setItem: (key: string, value: unknown) => Promise<void> | void
}

/** An unsecured wallet: its account, the owner key that signs for it, and its first config. */
export type Wallet = {
  /** The Viem account that signs as the sole owner of the configurable account. */
  account: import('viem/tempo').Account.ConfigurableAccount
  /** The address of the configurable account. */
  address: `0x${string}`
  chainId: number
  /** The first config, which derives the address. */
  config: {
    owners: readonly [{ owner: `0x${string}`; weight: 1 }]
    salt: `0x${string}`
    threshold: 1
  }
  /** The owner key's Viem account. */
  key: import('viem').LocalAccount
  /** The owner key. Never print it. */
  privateKey: `0x${string}`
}

/** Returns the path of the backup file. */
export function backup(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'id', 'wallets.json')
}

/**
 * Returns the unsecured wallet of `options.chainId`, or `undefined` without one. It never creates
 * a wallet, and never returns a claimed one. A wallet that only the backup holds returns to the
 * store.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a backup that is no valid JSON table, or a
 *   wallet whose address does not match its key.
 */
export async function load(store: Store, options: load.Options): Promise<Wallet | undefined> {
  const saved = read(backup(options.env))
  const stored = parse(await store.getItem(item))
  if (stored && stored.chainId === options.chainId && !saved.claimed[stored.account.toLowerCase()])
    return wallet(stored)

  const restored = latest(saved, options)
  if (!restored) return undefined
  await store.setItem(item, restored)
  return wallet(restored)
}

export declare namespace load {
  type Options = {
    chainId: number
    env: NodeJS.ProcessEnv
  }
}

/**
 * Returns the unsecured wallet of `options.chainId`, and creates it first without one. The backup
 * takes a new wallet before the store does. `created` is whether this call created it.
 *
 * @throws {Errors.CliError} The errors of {@link load}, and `E_RUNTIME` when another process holds
 *   the lock for 10 seconds.
 */
export async function ensure(
  store: Store,
  options: load.Options,
): Promise<Wallet & { created: boolean }> {
  const loaded = await load(store, options)
  if (loaded) return { ...loaded, created: false }

  const [{ generatePrivateKey }, { Hex }] = await Promise.all([
    import('viem/accounts'),
    import('ox'),
  ])
  const privateKey = generatePrivateKey()
  const salt = Hex.random(32)
  const created: Entry = {
    account: await address(privateKey, salt),
    chainId: options.chainId,
    createdAt: Date.now(),
    privateKey,
    salt,
  }

  // The lock holds only synchronous reads and writes, so no call of this process waits on it while
  // another awaits under it.
  const file = backup(options.env)
  const release = Lock.acquire(`${file}.lock`, { timeout: 10_000 })
  const entry = (() => {
    try {
      const saved = read(file)
      // Another process may have created the wallet while this one waited.
      const raced = latest(saved, options)
      if (raced) return raced
      write(file, {
        ...saved,
        wallets: { ...saved.wallets, [created.account.toLowerCase()]: created },
      })
      return created
    } finally {
      release()
    }
  })()
  await store.setItem(item, entry)
  return { ...(await wallet(entry)), created: entry === created }
}

/**
 * Records the claim of the wallet `options.account` once Tempo ID accepts it: the backup marks it
 * claimed, and keeps its key until {@link secured}. The store drops it, so no command signs as its
 * owner again.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a backup that is no valid JSON table.
 */
export async function claimed(store: Store, options: claimed.Options) {
  const file = backup(options.env)
  const key = options.account.toLowerCase()
  const release = Lock.acquire(`${file}.lock`, { timeout: 10_000 })
  try {
    const saved = read(file)
    if (!saved.claimed[key])
      write(file, { ...saved, claimed: { ...saved.claimed, [key]: Date.now() } })
  } finally {
    release()
  }
  const stored = parse(await store.getItem(item))
  if (stored && stored.account.toLowerCase() === key) await store.setItem(item, null)
}

export declare namespace claimed {
  type Options = {
    /** The address of the claimed account. */
    account: `0x${string}`
    env: NodeJS.ProcessEnv
  }
}

/**
 * Removes the key of the claimed wallet `options.account` from the backup, once the login key of
 * the claimed account holds it. The key is an access key of the account then, so `logout` and
 * `keys revoke --local` leave no copy of it on this machine.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a backup that is no valid JSON table.
 */
export function secured(options: claimed.Options) {
  const file = backup(options.env)
  const key = options.account.toLowerCase()
  const release = Lock.acquire(`${file}.lock`, { timeout: 10_000 })
  try {
    const saved = read(file)
    const entry = saved.wallets[key]
    if (!entry || !('privateKey' in entry)) return
    const { privateKey: _privateKey, ...kept } = entry
    write(file, {
      ...saved,
      claimed: { ...saved.claimed, [key]: saved.claimed[key] ?? Date.now() },
      wallets: { ...saved.wallets, [key]: kept },
    })
  } finally {
    release()
  }
}

/**
 * Returns a Tempo client of `network` whose account signs as the wallet's owner. Its first
 * transaction registers the account. With `options.submission`, the client records the synchronous
 * send of one idempotent transfer, as the session's client does.
 */
export async function client(
  network: Network.Network,
  value: Wallet,
  options: { submission?: Rpc.Submission | undefined } = {},
) {
  const [{ createClient }, base, transport] = await Promise.all([
    import('viem/tempo'),
    Rpc.client(network),
    Rpc.transport(network, options),
  ])
  return createClient({ account: value.account, chain: base.chain, transport })
}

/** Returns the address that the owner key `privateKey` and `salt` derive. */
async function address(privateKey: `0x${string}`, salt: `0x${string}`) {
  const { Account } = await import('viem/tempo')
  return Account.fromConfig({
    owners: [{ owner: Account.fromSecp256k1(privateKey), weight: 1 }],
    salt,
    threshold: 1,
  }).address
}

/** Returns the newest unclaimed wallet of `options.chainId` in `saved`, or `undefined`. */
function latest(saved: Backup, options: { chainId: number }) {
  return Object.values(saved.wallets)
    .filter(
      (entry): entry is Entry =>
        entry.chainId === options.chainId &&
        !saved.claimed[entry.account.toLowerCase()] &&
        'privateKey' in entry,
    )
    .sort((a, b) => b.createdAt - a.createdAt)[0]
}

/** Returns the entry of a store item, or `undefined` for a missing or foreign value. */
function parse(value: unknown): Entry | undefined {
  const entry = value as Partial<Entry> | null | undefined
  if (!entry || typeof entry !== 'object') return undefined
  if (!entry.account || !entry.privateKey || !entry.salt || typeof entry.chainId !== 'number')
    return undefined
  return entry as Entry
}

/**
 * Returns the backup `file`, or an empty one without the file.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a file that is no valid JSON table.
 */
function read(file: string): Backup {
  const text = (() => {
    try {
      return Fs.readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  })()
  if (text === undefined) return { claimed: {}, version: 1, wallets: {} }
  const value = (() => {
    try {
      return JSON.parse(text) as Partial<Backup>
    } catch {
      return undefined
    }
  })()
  if (!value || value.version !== 1 || !value.wallets || typeof value.wallets !== 'object')
    throw Errors.from(
      'E_RUNTIME',
      `${file} is no valid table of wallets. It may hold a key that owns funds, so restore it from a copy, and do not delete it.`,
    )
  return { claimed: value.claimed ?? {}, version: 1, wallets: value.wallets }
}

/** Writes the backup readable only by the user, through a temporary file and a rename. */
function write(file: string, value: Backup) {
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  Fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  Fs.renameSync(temporary, file)
}

/**
 * Returns the wallet of `entry`.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, when the entry's address does not match its key and
 *   salt.
 */
async function wallet(entry: Entry): Promise<Wallet> {
  const { Account } = await import('viem/tempo')
  const key = Account.fromSecp256k1(entry.privateKey)
  const config = {
    owners: [{ owner: key.address, weight: 1 }],
    salt: entry.salt,
    threshold: 1,
  } as const
  const account = Account.fromConfig({
    owners: [{ owner: key, weight: 1 }],
    salt: entry.salt,
    threshold: 1,
  })
  if (account.address.toLowerCase() !== entry.account.toLowerCase())
    throw Errors.from(
      'E_RUNTIME',
      `The wallet ${entry.account} holds a key of another address. Restore the store or the backup from a copy.`,
    )
  return {
    account,
    address: account.address,
    chainId: entry.chainId,
    config,
    key,
    privateKey: entry.privateKey,
  }
}

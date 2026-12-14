/**
 * The named access keys of a network's store. `login` names the session's access key, whose
 * material the session holds. `keys create` adds access keys beside it, each with its own private
 * key and key authorization, or with only a public key when an agent elsewhere holds the private
 * key. Every entry lives in the store of `accounts`, readable only by the user.
 * @module
 */
import * as Errors from './Errors.ts'

/** The store item that holds the named access keys. */
export const item = 'tempo-wallet:keys'

/** A named access key. */
export type Entry = {
  /** The access key's address. */
  address: `0x${string}`
  /** The Tempo Account that the access key acts for. */
  account: `0x${string}`
  /** The access key's chain. */
  chainId: number
  /** When the CLI saved it, in milliseconds. */
  createdAt: number
  /** When the access key expires, in milliseconds. Absent for an access key that never expires. */
  expiresAt?: number | undefined
  /** The P-256 private key of an access key that the earlier CLI created, as a JSON Web Key. Present only for `local`, in place of `privateKey`. */
  jwk?: JsonWebKey | undefined
  /** The key authorization that the first transaction registers. Absent for the login key, whose session holds it. */
  keyAuthorization?: unknown
  /**
   * Where the private key lives: `login` in the session, `local` in this entry, and `external` with
   * an agent that sent only its public key.
   */
  kind: 'external' | 'local' | 'login'
  /** The spending limits in token units. Keep an array for all store readers. */
  limits: readonly Limit[]
  /** Why the array has no entries. Without this field an empty array permits no spending. */
  limitStatus?: 'unknown' | 'unlimited' | undefined
  /** The name, unique on the network. */
  name: string
  /**
   * The access key's secp256k1 private key. Present for `local`, in place of `jwk`, and for the
   * `login` key of a claimed wallet: the wallet's former owner key, which the session holds no
   * material of.
   */
  privateKey?: `0x${string}` | undefined
  /** The `--scope` presets that the access key may call, which a replacement keeps. */
  scopes?: readonly string[] | undefined
}

/** A spending limit of a named access key. */
export type Limit = {
  /** The amount, in token units, such as `"5"`. */
  limit: string
  /** The period after which the limit resets, such as `"1d"`. Absent for a one-time total. */
  period?: string | undefined
  /** The token's address. */
  token: `0x${string}`
  /** The token's symbol, when the token list names it. */
  symbol?: string | undefined
}

/** The part of a store that the named access keys use. */
type Store = {
  getItem: (key: string) => Promise<unknown>
  /** Holds a lock of `key` across processes while `fn` runs, as `Store.file` does. */
  lock?: (<result>(key: string, fn: () => Promise<result>) => Promise<result>) | undefined
  setItem: (key: string, value: unknown) => Promise<void> | void
}

/** Runs the read and write of `fn` under the store's lock, so two runs never drop each other's access keys. */
export function update<result>(store: Store, fn: () => Promise<result>) {
  return store.lock ? store.lock(item, fn) : fn()
}

/** The pattern that a name matches: 1 to 32 letters, digits, dots, dashes, or underscores. */
export const pattern = /^[A-Za-z0-9._-]{1,32}$/

/**
 * Checks `name`.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a name outside {@link pattern}.
 */
export function assertName(name: string) {
  if (!pattern.test(name))
    throw Errors.usage(
      `"${name}" is no access key name. Use 1 to 32 letters, digits, dots, dashes, or underscores.`,
    )
}

/** Returns the named access keys, in the order of creation. */
export async function list(store: Store): Promise<readonly Entry[]> {
  const value = await store.getItem(item)
  if (!Array.isArray(value)) return []
  return value as Entry[]
}

/**
 * Returns the access key named `name`.
 *
 * @throws {Errors.CliError} With `E_NOT_FOUND`, when the store holds no access key of the name.
 */
export async function get(store: Store, options: { name: string }) {
  const entries = await list(store)
  const entry = entries.find((entry) => entry.name === options.name)
  if (entry) return entry
  throw Errors.from(
    'E_NOT_FOUND',
    `No access key named "${options.name}". Run \`tempo wallet keys list\` to see the names.`,
    { cta: [{ command: 'keys list', description: 'List the access keys' }] },
  )
}

/** Returns the login key, the access key that the session holds, or `undefined` without one. */
export async function login(store: Store) {
  return (await list(store)).find((entry) => entry.kind === 'login')
}

/**
 * Saves `entry`, in place of an entry of the same name or the same address. A login key replaces
 * only the earlier login key, never another access key of its name. A login key that it refuses
 * still removes the earlier login key, since the new session replaced the session that held it.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a login key whose name another access key holds.
 */
export async function put(store: Store, entry: Entry) {
  await update(store, async () => {
    const entries = await list(store)
    // Another run can create an access key of the name while a login waits for approval.
    if (
      entry.kind === 'login' &&
      entries.some((other) => other.name === entry.name && other.kind !== 'login')
    ) {
      await store.setItem(
        item,
        entries.filter((other) => other.kind !== 'login'),
      )
      throw Errors.usage(
        `An access key named "${entry.name}" exists, so the login saved no access key and ended its session. Run \`tempo wallet login\` again with another --name.`,
      )
    }
    const others = entries.filter(
      (other) =>
        other.name !== entry.name &&
        other.address.toLowerCase() !== entry.address.toLowerCase() &&
        // One login key at a time: a new login replaces the earlier one's entry.
        !(entry.kind === 'login' && other.kind === 'login'),
    )
    await store.setItem(item, [...others, entry])
  })
}

/**
 * Saves the new access key `entry`. The lock covers the check, so of two runs that approved one
 * name, the second keeps the first's access key.
 *
 * @throws {Errors.CliError} With `E_USAGE`, when an access key of the name exists.
 */
export async function add(store: Store, entry: Entry) {
  await update(store, async () => {
    const entries = await list(store)
    if (entries.some((other) => other.name === entry.name))
      throw Errors.usage(
        `An access key named "${entry.name}" exists. Pick another name, or remove it from this machine first.`,
        {
          cta: [
            {
              command: `keys revoke ${entry.name} --local`,
              description: 'Remove it from this machine',
            },
          ],
        },
      )
    await store.setItem(item, [...entries, entry])
  })
}

/** Removes the access key named `name`. Returns whether the store held it. */
export function remove(store: Store, options: { name: string }) {
  return update(store, async () => {
    const entries = await list(store)
    const next = entries.filter((entry) => entry.name !== options.name)
    if (next.length === entries.length) return false
    await store.setItem(item, next)
    return true
  })
}

/** Removes every named access key. */
export async function clear(store: Store) {
  await update(store, async () => store.setItem(item, []))
}

/**
 * Parses a `--limit` value, `<amount>:<token>[/<period>]`, such as `5:USDC.e/1d`. The token stays
 * as given, for {@link Tokens.resolve}.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value of another form.
 */
export function parseLimit(value: string) {
  const match = /^(\d+(?:\.\d{1,6})?):([^/\s]+)(?:\/(\d+[smhdw]))?$/.exec(value.trim())
  if (!match)
    throw Errors.usage(
      `"${value}" is no limit. Use <amount>:<token>[/<period>], such as 5:USDC.e or 5:USDC.e/1d.`,
    )
  const [, limit = '', token = '', period] = match
  return { limit, period, token }
}

/** Formats a limit for output, such as `"5 USDC.e per 1d"`. */
export function formatLimit(limit: Limit) {
  return `${limit.limit} ${limit.symbol ?? limit.token}${limit.period ? ` per ${limit.period}` : ''}`
}

/** Returns the known limits, null for unlimited spending, or unknown for an incomplete record. */
export function limits<T>(entry: Entry, options: limits.Options<T>): T[] | null | 'unknown' {
  const { map, policy } = options
  if (entry.limitStatus === 'unlimited') return null
  if (entry.limitStatus === 'unknown') return policy === 'unlimited' ? null : 'unknown'
  return entry.limits.map(map)
}

export declare namespace limits {
  type Options<T> = {
    map: (limit: Limit, index: number) => T
    policy?: 'limited' | 'unlimited' | undefined
  }
}

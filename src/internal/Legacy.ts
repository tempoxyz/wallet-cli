/**
 * The store of the earlier CLI, `wallet/store.json`, which this CLI reads and never writes. Its
 * access keys become named access keys of this CLI's store, so they keep signing after the user
 * moves to this CLI, and its remote payers return to this CLI's store.
 *
 * The earlier CLI keeps each value under `tempo-cli.<name>`, with a bigint as `"<digits>#__bigint"`.
 * Its `tempo-cli.store` holds the access keys, and `tempo-cli.remotePayers` the remote payers.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Authorization from './Authorization.ts'
import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Keys from './Keys.ts'

/** The store item that holds the addresses of the access keys that this CLI copied, in lowercase. */
export const item = 'tempo-wallet:legacy-keys'

/** An access key as the earlier CLI's store holds it. */
type Record_ = {
  /** The Tempo Account that the access key acts for. */
  access?: string | undefined
  address?: string | undefined
  chainId?: number | undefined
  /** When the access key expires, in seconds. */
  expiry?: number | undefined
  /** The key material of a keystore: a JSON Web Key, or a private key. */
  handle?: { jwk?: JsonWebKey; kind?: string; privateKey?: string } | undefined
  /** The signed key authorization. Absent once the chain registered the access key. */
  keyAuthorization?: unknown
  keyType?: string | undefined
  /** The spending limits, in base units, with each period in seconds. */
  limits?: readonly { limit: bigint; period?: number | undefined; token: string }[] | undefined
  /**
   * `1` when the record holds the exact permissions, so an absent `limits` means no limits and an
   * empty one means no spending. Otherwise the earlier CLI did not record whether an empty `limits`
   * is whole.
   */
  permissionSemantics?: number | undefined
  privateKey?: string | undefined
}

/** The part of a store that the copy uses. */
type Store = Parameters<typeof Keys.update>[0]

/** Returns the path of the earlier CLI's store. */
export function path(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'wallet', 'store.json')
}

/**
 * Returns the values of the earlier CLI's store, by name without the `tempo-cli.` prefix. Returns
 * none without the file.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a file that the CLI cannot read, or that is no
 *   JSON object.
 */
export async function read(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const file = path(env)
  const text = (() => {
    try {
      return Fs.readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw unreadable(file)
    }
  })()
  if (text === undefined) return {}
  const { Json } = await import('ox')
  const value = (() => {
    try {
      return Json.parse(text) as unknown
    } catch {
      return undefined
    }
  })()
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unreadable(file)
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => name.startsWith('tempo-cli.'))
      .map(([name, item]) => [name.slice('tempo-cli.'.length), item]),
  )
}

/**
 * Copies the access keys of the earlier CLI's store that act for `account` on `chainId` into the
 * named access keys, once each. An access key that expired, that holds no key material that this
 * CLI signs with, or whose address an access key of this store holds stays out. A copied access
 * key that the user removes here does not return. A copy that holds an empty list for an access key
 * without limits loses the list from its placeholder authorization, since an empty list spends nothing. Returns the new entries, not
 * the repaired copies.
 */
export async function importKeys(store: Store, options: importKeys.Options) {
  if (!Fs.existsSync(path(options.env))) return []
  const values = await read(options.env)
  const records = (values.store as { state?: { accessKeys?: unknown } } | undefined)?.state
    ?.accessKeys
  if (!Array.isArray(records) || records.length === 0) return []

  const candidates: Keys.Entry[] = []
  for (const record of records as Record_[]) {
    if (record.access?.toLowerCase() !== options.account.toLowerCase()) continue
    if (record.chainId !== options.chainId) continue
    const entry = await toEntry(record).catch(() => undefined)
    if (entry) candidates.push(entry)
  }
  if (candidates.length === 0) return []

  return Keys.update(store, async () => {
    const value = await store.getItem(item)
    const copied = new Set(Array.isArray(value) ? (value as string[]) : [])
    const stored = await Keys.list(store)
    const entries = stored.map((entry) => {
      if (entry.kind !== 'local' || entry.limits?.length !== 0) return entry
      if (entry.limitStatus || entry.chainId !== options.chainId) return entry
      if (entry.account.toLowerCase() !== options.account.toLowerCase()) return entry
      const address = entry.address.toLowerCase()
      if (!copied.has(address)) return entry
      // Use the same first record as insertion. Never transplant a different authorization.
      const candidate = candidates.find((candidate) => candidate.address.toLowerCase() === address)
      if (!candidate?.limitStatus || candidate.expiresAt !== entry.expiresAt) return entry
      if (candidate.expiresAt && candidate.expiresAt <= Date.now()) return entry
      const auth = entry.keyAuthorization as Awaited<ReturnType<typeof rpc>> | undefined
      if (!auth || auth.keyId.toLowerCase() !== address) return entry
      if (auth.limits == null) return { ...entry, limitStatus: 'unlimited' as const }
      if (auth.limits.length || typeof auth.signature === 'string') return entry
      if (auth.signature?.type !== 'secp256k1') return entry
      const zero = '0x' + '0'.repeat(64)
      if (auth.signature.r !== zero || auth.signature.s !== zero) return entry
      const { limits: _, ...keyAuthorization } = auth
      return { ...entry, keyAuthorization, limitStatus: candidate.limitStatus }
    })
    const repaired = entries.some((entry, index) => entry !== stored[index])
    if (!repaired && candidates.every((candidate) => copied.has(candidate.address.toLowerCase())))
      return []
    const added: Keys.Entry[] = []
    for (const candidate of candidates) {
      const address = candidate.address.toLowerCase()
      if (copied.has(address)) continue
      copied.add(address)
      if (entries.some((entry) => entry.address.toLowerCase() === address)) continue
      if (candidate.expiresAt && candidate.expiresAt <= Date.now()) continue
      const names = new Set([...entries, ...added].map((entry) => entry.name))
      const name = names.has(candidate.name) ? `${candidate.name}-${added.length}` : candidate.name
      added.push({ ...candidate, name })
    }
    if (added.length > 0 || repaired) await store.setItem(Keys.item, [...entries, ...added])
    await store.setItem(item, [...copied])
    return added
  })
}

export declare namespace importKeys {
  type Options = {
    /** The Tempo Account of the session. */
    account: `0x${string}`
    /** The chain of the network. */
    chainId: number
    env: NodeJS.ProcessEnv
  }
}

/**
 * Returns the remote payer of `account` in the earlier CLI's store, in the shape of this CLI's
 * remote payers, or `undefined` without one.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for a store that the CLI cannot read, which can hold
 *   the payer. A new payer in its place would hide the payer's key.
 */
export async function remotePayer(env: NodeJS.ProcessEnv, account: `0x${string}`) {
  if (!Fs.existsSync(path(env))) return undefined
  const values = await read(env)
  const payers = (values.remotePayers as { payers?: Record<string, unknown> } | undefined)?.payers
  const payer = payers?.[account.toLowerCase()] as
    | {
        address?: `0x${string}`
        createdAt?: number
        handle?: { privateKey?: `0x${string}` }
        privateKey?: `0x${string}`
      }
    | undefined
  const privateKey = payer?.handle?.privateKey ?? payer?.privateKey
  if (!payer?.address || !privateKey) return undefined
  // The earlier CLI saved the time in seconds.
  return { address: payer.address, createdAt: (payer.createdAt ?? 0) * 1000, privateKey }
}

/** Returns the error of the earlier CLI's store `file` that the CLI cannot read. */
function unreadable(file: string) {
  return Errors.from(
    'E_RUNTIME',
    `${file} is no store that the CLI can read. It may hold the key of a remote payer, so restore it from a copy, and do not delete it.`,
  )
}

/**
 * Returns the named access key of `record`, or `undefined` for an access key without key material
 * that this CLI signs with.
 */
async function toEntry(record: Record_): Promise<Keys.Entry | undefined> {
  if (!record.address || !record.access || typeof record.chainId !== 'number') return undefined
  const keyType = record.keyType ?? 'secp256k1'
  const privateKey = (record.privateKey ?? record.handle?.privateKey) as `0x${string}` | undefined
  const material = await (async () => {
    if (keyType === 'secp256k1') return privateKey ? { privateKey } : undefined
    if (keyType !== 'p256') return undefined
    if (record.handle?.jwk) return { jwk: record.handle.jwk }
    if (privateKey) return { jwk: await jwk(privateKey) }
    return undefined
  })()
  if (!material) return undefined
  // Key material of another address would sign for no access key of the account.
  if ((await address(material)).toLowerCase() !== record.address.toLowerCase()) return undefined

  const keyAuthorization = await rpc(record, keyType)
  const signed = Authorization.read(keyAuthorization)
  if (signed.address.toLowerCase() !== record.address.toLowerCase()) return undefined
  if (keyAuthorization.keyType !== keyType) return undefined
  const chain = Number(keyAuthorization.chainId)
  if (chain !== 0 && chain !== record.chainId) return undefined
  const exact = Boolean(record.keyAuthorization) || record.permissionSemantics === 1
  return {
    account: record.access as `0x${string}`,
    address: record.address as `0x${string}`,
    chainId: record.chainId,
    createdAt: Date.now(),
    ...(signed.expiresAt ? { expiresAt: signed.expiresAt } : {}),
    keyAuthorization,
    kind: 'local',
    limits: (signed.limits ?? []).map((limit) => ({
      ...limit,
      ...(limit.period ? { period: period(limit.period) } : {}),
    })),
    ...(!signed.limits
      ? { limitStatus: exact ? ('unlimited' as const) : ('unknown' as const) }
      : {}),
    name: `legacy-${record.address.slice(2, 10).toLowerCase()}`,
    ...material,
  }
}

/**
 * Returns the key authorization of `record` in the node's RPC format. The earlier CLI drops the
 * signed authorization once the chain registered the access key. For such an access key, the
 * authorization holds its fields with an empty signature. Viem attaches no authorization of an
 * access key that the chain registered, so the chain never reads the signature.
 *
 * The authorization has no `limits` for a record without limits, since an access key without limits
 * spends any amount. It has none for an empty list of a record without exact permissions either,
 * since the earlier CLI did not record whether that list is whole, so the chain decides.
 */
async function rpc(record: Record_, keyType: string) {
  const [{ Hex }, { KeyAuthorization }] = await Promise.all([import('ox'), import('ox/tempo')])
  if (record.keyAuthorization)
    return KeyAuthorization.toRpc(
      record.keyAuthorization as Parameters<typeof KeyAuthorization.toRpc>[0],
    )
  const zero = Hex.fromNumber(0, { size: 32 })
  const limits =
    record.limits?.length || record.permissionSemantics === 1 ? record.limits : undefined
  return {
    chainId: Hex.fromNumber(record.chainId ?? 0),
    expiry: record.expiry ? Hex.fromNumber(record.expiry) : null,
    keyId: record.address as `0x${string}`,
    keyType: keyType as 'p256' | 'secp256k1',
    ...(limits
      ? {
          limits: limits.map((limit) => ({
            limit: Hex.fromNumber(BigInt(limit.limit)),
            ...(limit.period ? { period: Hex.fromNumber(limit.period) } : {}),
            token: limit.token as `0x${string}`,
          })),
        }
      : {}),
    signature: { r: zero, s: zero, type: 'secp256k1' as const, yParity: '0x0' as const },
  }
}

/** Returns the address of the access key whose key material is `material`. */
async function address(material: { jwk: JsonWebKey } | { privateKey: `0x${string}` }) {
  const { Address, Base64, Hex, PublicKey, Secp256k1 } = await import('ox')
  if ('privateKey' in material)
    return Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: material.privateKey }))
  const coordinate = (value: string | undefined) => Hex.fromBytes(Base64.toBytes(value ?? ''))
  return Address.fromPublicKey(
    PublicKey.from({ prefix: 4, x: coordinate(material.jwk.x), y: coordinate(material.jwk.y) }),
  )
}

/** Returns the P-256 private key `privateKey` as a JSON Web Key. */
async function jwk(privateKey: `0x${string}`): Promise<JsonWebKey> {
  const { Base64, Bytes, Hex, P256 } = await import('ox')
  const publicKey = P256.getPublicKey({ privateKey })
  const encode = (value: `0x${string}`) =>
    Base64.fromBytes(Bytes.fromHex(Hex.padLeft(value, 32)), { pad: false, url: true })
  return {
    crv: 'P-256',
    d: Base64.fromBytes(Bytes.fromHex(privateKey), { pad: false, url: true }),
    ext: true,
    key_ops: ['sign'],
    kty: 'EC',
    x: encode(publicKey.x),
    y: encode(publicKey.y),
  }
}

/** Returns the period `seconds`, such as `"86400s"`, in its largest whole unit, such as `"1d"`. */
function period(seconds: string) {
  const value = Number.parseInt(seconds, 10)
  for (const [unit, size] of [
    ['w', 604_800],
    ['d', 86_400],
    ['h', 3_600],
    ['m', 60],
  ] as const)
    if (value % size === 0) return `${value / size}${unit}`
  return seconds
}

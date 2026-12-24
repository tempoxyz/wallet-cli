/**
 * Approves a new named access key through the device grant, with no new sign-in: the CLI requests
 * a code for the access key, the user approves it on Tempo ID's device page, and the CLI polls
 * until the approval returns the signed key authorization. A replacement renews an access key, or
 * changes its limits, in the same way.
 * @module
 */
import * as Authorization from './Authorization.ts'
import type * as Context from './Context.ts'
import * as Errors from './Errors.ts'
import * as Keys from './Keys.ts'
import * as Login from './Login.ts'
import type * as TempoId from './TempoId.ts'

/**
 * Requests and waits for the approval of an access key named `name` for `account`. Without
 * `publicKey`, it generates the access key's secp256k1 private key and returns it.
 *
 * @throws {Errors.CliError} With `E_LOGIN_DENIED` or `E_LOGIN_EXPIRED` when the code is denied or
 *   expires.
 */
export async function approve(context: Context.Context, options: approve.Options) {
  const accounts = await context.accounts()
  const [{ Account }, { Secp256k1 }] = await Promise.all([import('viem/tempo'), import('ox')])

  const privateKey = options.publicKey ? undefined : Secp256k1.randomPrivateKey()
  const own = privateKey
    ? { account: Account.fromSecp256k1(privateKey, { access: options.account }) }
    : { publicKey: options.publicKey as `0x${string}`, type: options.keyType ?? 'secp256k1' }

  const grant = await accounts.device
    .authorize({ accessKey: { ...options.permissions, ...own } as never, device: options.name })
    .catch(async (error: unknown) => {
      throw await Errors.normalize(error)
    })
  await options.onCode?.({
    expiresIn: grant.expiresIn,
    userCode: grant.userCode,
    verificationUri: grant.verificationUri,
    verificationUriComplete: grant.verificationUriComplete,
  })

  let interval = (grant.interval ?? 1) * 1000
  const deadline = Date.now() + grant.expiresIn * 1000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, interval))
    const result = await accounts.device
      .poll({ accessKey: own as never, deviceCode: grant.deviceCode })
      .catch(async (error: unknown) => {
        throw await Errors.normalize(error)
      })
    if (result.status === 'approved') {
      const accessKey = (result as { authorization: { accessKey: AccessKey } }).authorization
        .accessKey
      return { accessKey, privateKey }
    }
    if ((result as { slowDown?: boolean }).slowDown) interval += 1000
  }
  throw Errors.from(
    'E_LOGIN_EXPIRED',
    'The device code expired before approval. Run the command again.',
  )
}

export declare namespace approve {
  type Options = {
    /** The Tempo Account that the access key acts for. */
    account: `0x${string}`
    /** The signature type of `publicKey`. Defaults to `secp256k1`. */
    keyType?: 'p256' | 'secp256k1' | undefined
    /** The name that the device page shows. */
    name: string
    /** Receives the device code. */
    onCode?: ((code: TempoId.create.Code) => void | Promise<void>) | undefined
    /** The permissions to request. */
    permissions: Authorization.Permissions
    /** The public key of an access key whose private key an agent elsewhere holds. */
    publicKey?: string | undefined
  }
}

/**
 * Creates the named access key `name` for the session's account: requests its permissions, waits
 * for the approval on the device page, and writes the new entry to the store. Returns the entry.
 *
 * @throws {Errors.CliError} With `E_USAGE` for an invalid name or a name that exists, and the
 *   errors of {@link approve}.
 */
export async function create(context: Context.Context, options: create.Options) {
  const { name } = options
  Keys.assertName(name)
  const accounts = await context.accounts()
  const store = accounts.config.store as Parameters<typeof Keys.put>[0]

  if ((await Keys.list(store)).some((entry) => entry.name === name))
    throw Errors.usage(
      `An access key named "${name}" exists. Pick another name, or remove it from this machine first.`,
      {
        cta: [
          { command: `keys revoke ${name} --local`, description: 'Remove it from this machine' },
        ],
      },
    )

  const { limits, request } = await Authorization.permissions(context.network, {
    env: context.env,
    expiry: options.expiry,
    limits: options.limits,
    scopes: options.scopes,
  })
  const approved = await approve(context, {
    account: options.account,
    keyType: options.keyType,
    name,
    onCode: options.onCode,
    permissions: request,
    publicKey: options.publicKey,
  })
  const signed = Authorization.read(approved.accessKey.keyAuthorization)
  const entry: Keys.Entry = {
    account: approved.accessKey.account,
    address: signed.address,
    chainId: approved.accessKey.chainId,
    createdAt: Date.now(),
    ...(signed.expiresAt ? { expiresAt: signed.expiresAt } : {}),
    keyAuthorization: approved.accessKey.keyAuthorization,
    kind: approved.privateKey ? 'local' : 'external',
    ...Authorization.approved(limits, signed.limits),
    name,
    ...(approved.privateKey ? { privateKey: approved.privateKey } : {}),
    ...(options.scopes?.length ? { scopes: options.scopes } : {}),
  }
  await Keys.add(store, entry)
  return entry
}

export declare namespace create {
  type Options = Omit<approve.Options, 'permissions'> & {
    /** When the access key expires. Defaults to `Authorization.defaultExpiry`. */
    expiry?: string | undefined
    /** The spending limits, as `--limit` takes them. */
    limits?: readonly string[] | undefined
    /** The `--scope` presets that the access key may call. */
    scopes?: readonly (typeof Authorization.scopes)[number][] | undefined
  }
}

/** An approved access key, as the SDK returns it. */
export type AccessKey = {
  account: `0x${string}`
  chainId: number
  keyAuthorization: {
    expiry?: string | null
    keyId: string
    limits?: readonly { limit: string; period?: string | null; token: string }[] | null
  }
}

/**
 * Replaces the access key `entry` with a new one of the same name, approved on the device page,
 * with `limits` (default: the limits of `entry`) and `expiry`. The login key renews through a new
 * login of the session's account. Writes the new access key to the store, and drops the private key
 * of the old one, so it never signs again from this machine. An access key without known limits
 * cannot be replaced because Tempo ID grants no access key without limits. Returns the new entry.
 */
export async function replace(context: Context.Context, options: replace.Options) {
  const { entry } = options
  if (entry.limitStatus || (!options.limits && !entry.limits.length))
    throw Errors.usage(
      'The replacement cannot preserve these spending limits. Run tempo wallet keys create with explicit limits instead.',
    )
  if (entry.kind === 'external')
    throw Errors.usage(
      `The access key "${entry.name}" signs elsewhere, so this machine cannot replace it. Create a new access key with --public-key where its private key lives, then revoke this one.`,
    )
  const accounts = await context.accounts()
  const store = accounts.config.store as Parameters<typeof Keys.put>[0]
  const limits =
    options.limits ??
    (entry.limits ?? []).map(
      (limit) => `${limit.limit}:${limit.token}${limit.period ? `/${limit.period}` : ''}`,
    )

  if (entry.kind === 'login') {
    const result = await Login.run(context, {
      account: options.account,
      expiry: options.expiry,
      limits,
      name: entry.name,
      scopes: entry.scopes,
    })
    return { ...result.accessKey, previous: entry.address }
  }

  const { limits: parsed, request } = await Authorization.permissions(context.network, {
    env: context.env,
    expiry: options.expiry,
    limits,
    scopes: entry.scopes,
  })
  const approved = await approve(context, {
    account: entry.account,
    name: entry.name,
    onCode: options.onCode,
    permissions: request,
  })
  const signed = Authorization.read(approved.accessKey.keyAuthorization)
  const next: Keys.Entry = {
    account: entry.account,
    chainId: entry.chainId,
    name: entry.name,
    address: signed.address,
    createdAt: Date.now(),
    ...(signed.expiresAt ? { expiresAt: signed.expiresAt } : {}),
    keyAuthorization: approved.accessKey.keyAuthorization,
    kind: 'local',
    ...Authorization.approved(parsed, signed.limits),
    ...(approved.privateKey ? { privateKey: approved.privateKey } : {}),
    ...(entry.scopes ? { scopes: entry.scopes } : {}),
  }
  await Keys.put(store, next)
  return {
    address: next.address,
    expiresAt: Authorization.iso(next.expiresAt),
    limits: [...(next.limits ?? [])],
    name: next.name,
    previous: entry.address,
  }
}

export declare namespace replace {
  type Options = {
    /**
     * The session's Tempo Account, which the login key's replacement keeps. The login entry can name
     * another account, such as after another Tempo CLI replaced the session in the same store.
     */
    account: `0x${string}`
    /** The access key to replace. */
    entry: Keys.Entry
    /** When the new access key expires. Defaults to `Authorization.defaultExpiry`. */
    expiry?: string | undefined
    /** The new limits, as `--limit` takes them. Defaults to the limits of `entry`. */
    limits?: readonly string[] | undefined
    /** Receives the device code. */
    onCode?: ((code: TempoId.create.Code) => void | Promise<void>) | undefined
  }
}

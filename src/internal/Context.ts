/**
 * What a command needs to act: the resolved network, the instance of `accounts` for it, and the
 * access key that signs. The instance loads on first use, so a command that only reads the config
 * loads no SDK.
 * @module
 */
import * as Fs from 'node:fs'

import type * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Globals from './Globals.ts'
import * as Keys from './Keys.ts'
import * as Legacy from './Legacy.ts'
import * as Network from './Network.ts'
import * as Process from './Process.ts'
import * as TempoId from './TempoId.ts'
import * as Wallet from './Wallet.ts'

/** Returns the context of a command. */
export function from(context: { agent?: boolean; globals?: unknown }, options: from.Options = {}) {
  const globals = Globals.read(context)
  const env = options.env ?? process.env
  const network = Network.resolve({ config: options.config, env, network: globals.network })
  let instance: Promise<TempoId.Instance> | undefined

  return {
    /** Whether an agent runs the command, so it shows no prompt. */
    agent: context.agent ?? !process.stdout.isTTY,
    /** Returns the instance of `accounts`, created on the first call. */
    accounts() {
      instance ??= TempoId.create({
        env,
        ...(options.mpp ? { mpp: options.mpp } : {}),
        network,
        onCode: options.onCode,
        submission: options.submission,
      })
      return instance
    },
    env,
    /** The access key name that `--key` or `TEMPO_ACCESS_KEY` selects. */
    keyName: globals.key ?? env.TEMPO_ACCESS_KEY,
    network,
    /** Receives each device code that a sign-in shows. */
    onCode: options.onCode,
    submission: options.submission,
  }
}

export declare namespace from {
  type Options = {
    /** The saved settings. Defaults to the config file. */
    config?: Config.Config | undefined
    env?: NodeJS.ProcessEnv | undefined
    mpp?: Record<string, unknown> | undefined
    onCode?: TempoId.create.Options['onCode']
    submission?: TempoId.create.Options['submission']
  }
}

/** A session of the instance. */
export type Session = NonNullable<Awaited<ReturnType<TempoId.Instance['session']['get']>>>

/** The context that {@link from} returns. */
export type Context = ReturnType<typeof from>

/**
 * Returns the session, which holds the login key. The first call with a session copies the access
 * keys of the earlier CLI's store for the session's account into the named access keys.
 *
 * @throws {Errors.CliError} With `E_NOT_AUTHENTICATED`, without a session.
 */
export async function session(context: Context) {
  // Without a store file, no session exists, so the SDK does not load.
  if (!Fs.existsSync(TempoId.storePath(context.network, context.env)))
    throw Errors.notAuthenticated()

  const accounts = await context.accounts()
  const session = await accounts.session.get().catch(async (error: unknown) => {
    throw await Errors.normalize(error)
  })
  if (!session) throw Errors.notAuthenticated()
  await Legacy.importKeys(accounts.config.store as Parameters<typeof Legacy.importKeys>[0], {
    account: account(session),
    chainId: context.network.chainId,
    env: context.env,
  }).catch(() => undefined)
  return session
}

/**
 * Returns the account that the command acts for: the session's, or without a session, the account
 * of the unsecured wallet, which the first call creates. `wallet` is the unsecured wallet, absent
 * with a session.
 *
 * @throws {Errors.CliError} The errors of {@link optional}, and `E_NOT_AUTHENTICATED` when
 *   `create` is `false` and no wallet exists.
 */
export async function holder(context: Context, options: { create?: boolean } = {}) {
  const current = await optional(context)
  if (current) return { account: account(current), session: current, wallet: undefined }
  const wallet = await unsecured(context, options)
  if (!wallet) throw Errors.notAuthenticated()
  return { account: wallet.address, session: undefined, wallet }
}

/**
 * Returns the unsecured wallet of the network. Without one, it creates the wallet, unless `create`
 * is `false`. The CLI holds its owner key on this machine until `login` claims it.
 */
export async function unsecured(context: Context, options: { create?: boolean } = {}) {
  const accounts = await context.accounts()
  const store = accounts.config.store as Parameters<typeof Wallet.load>[0]
  const settings = { chainId: context.network.chainId, env: context.env }
  if (options.create === false) return Wallet.load(store, settings)
  const wallet = await Wallet.ensure(store, settings)
  if (wallet.created)
    Process.progress(
      `Created the unsecured wallet ${wallet.address}. Its key lives only on this machine: run \`tempo wallet ${Network.command(context.network, 'login')}\` to secure it with a passkey.`,
    )
  return wallet
}

/**
 * Returns the session, or `undefined` when no user is logged in on the network, so the unsecured
 * wallet acts. A session that ended keeps its login key in the store, and a named access key needs
 * the session that holds it, so neither falls back to the wallet.
 *
 * @throws {Errors.CliError} With `E_NOT_AUTHENTICATED`, for a session that ended, or without a
 *   session for `--key` or `TEMPO_ACCESS_KEY`. The errors of {@link session} otherwise.
 */
export async function optional(context: Context) {
  if (context.keyName) return session(context)
  // Without a store file, no session exists, so the SDK does not load.
  if (!Fs.existsSync(TempoId.storePath(context.network, context.env))) return undefined
  return session(context).catch(async (error: unknown) => {
    if (!(error instanceof Errors.CliError) || error.code !== 'E_NOT_AUTHENTICATED') throw error
    // The SDK empties a session that ended, such as for a revoked refresh token. Only `logout`
    // removes the login key.
    const accounts = await context.accounts()
    if (await Keys.login(accounts.config.store as Parameters<typeof Keys.login>[0]))
      throw Errors.notAuthenticated('The session ended.')
    return undefined
  })
}

/** Returns the Tempo Account of the session, from its access key, its account, or its address. */
export function account(current: Session) {
  const address =
    current.accessKey?.account ??
    current.account?.address ??
    (current as { address?: `0x${string}` }).address
  if (!address) throw Errors.notAuthenticated('The session holds no Tempo Account.')
  return address as `0x${string}`
}

/**
 * Returns the access key that signs: the named access key of `--key` or `TEMPO_ACCESS_KEY`, else
 * the session's. `fixed` is the session to pass to `accounts.viem(...)` and `accounts.mpp(...)`,
 * absent for the session's own access key. Without a session, it is the unsecured wallet's owner
 * key, which the call creates unless `create` is `false`.
 *
 * @throws {Errors.CliError} With `E_NOT_AUTHENTICATED` without a session and a wallet, the errors of
 *   {@link optional}, `E_NOT_FOUND` for an unknown name, and `E_USAGE` for an access key whose
 *   private key an agent elsewhere holds.
 */
export async function signer(
  context: Context,
  options: { create?: boolean } = {},
): Promise<Signer> {
  const name = context.keyName
  // Without a session and a named access key, the unsecured wallet's owner key signs.
  const current = await optional(context)
  if (!current) {
    const wallet = await unsecured(context, options)
    if (!wallet) throw Errors.notAuthenticated()
    return {
      account: wallet.address,
      address: wallet.key.address,
      fixed: undefined,
      name: Wallet.name,
      wallet,
    }
  }
  const accounts = await context.accounts()
  const store = accounts.config.store as Parameters<typeof Keys.list>[0]

  const login = await Keys.login(store)
  if (!name || name === login?.name) {
    if (!current.accessKey)
      throw Errors.from(
        'E_KEY_EXPIRED',
        'The session holds no access key. Run `tempo wallet keys refresh`.',
        {
          cta: [{ command: 'keys refresh', description: 'Approve a new access key' }],
        },
      )
    const address = (current.accessKey.keyAuthorization?.keyId ??
      (current.accessKey as { address?: string }).address ??
      login?.address) as `0x${string}`
    // A claimed wallet's login key is its former owner key, which the login entry holds, since the
    // session keeps no material of an access key that the CLI brought.
    if (login?.privateKey)
      return {
        account: account(current),
        address,
        fixed: {
          accessKey: {
            account: account(current),
            chainId: current.accessKey.chainId,
            keyAuthorization: current.accessKey.keyAuthorization,
            privateKey: login.privateKey,
          },
        } as never,
        expiresAt: login.expiresAt,
        name: login.name,
        wallet: undefined,
      }
    return {
      account: account(current),
      address,
      expiresAt: login?.expiresAt,
      fixed: undefined,
      name: login?.name ?? 'login',
      wallet: undefined,
    }
  }

  const entry = await Keys.get(store, { name })
  if (entry.kind !== 'local' || !(entry.privateKey || entry.jwk))
    throw Errors.usage(
      `The access key "${name}" signs elsewhere: this machine holds only its public key. Run the command where its private key lives.`,
    )
  // An access key of an earlier login can act for another account than the session's.
  if (entry.account.toLowerCase() !== account(current).toLowerCase())
    throw Errors.usage(
      `The access key "${name}" acts for ${entry.account}, not for the account of this login. Revoke it, or log in to that account.`,
      {
        cta: [
          { command: `keys revoke ${name} --local`, description: 'Remove it from this machine' },
        ],
      },
    )
  if (entry.chainId !== context.network.chainId)
    throw Errors.usage(
      `The access key "${name}" acts on chain ${entry.chainId}, not on ${context.network.name}. Pass the network it was created on.`,
    )
  return {
    account: entry.account,
    address: entry.address,
    expiresAt: entry.expiresAt,
    fixed: {
      accessKey: {
        account: entry.account,
        chainId: entry.chainId,
        keyAuthorization: entry.keyAuthorization,
        ...(entry.jwk ? { keyPair: await keyPair(entry.jwk) } : { privateKey: entry.privateKey }),
      },
    } as never,
    name: entry.name,
    wallet: undefined,
  }
}

/** The access key that signs, as {@link signer} returns it. */
export type Signer = {
  /** The Tempo Account that the access key acts for. */
  account: `0x${string}`
  /** The access key's address, or the owner key's of an unsecured wallet. */
  address: `0x${string}`
  /** When the access key expires, in milliseconds since the epoch, if it does. */
  expiresAt?: number | undefined
  /** The session for `accounts.viem(...)` and `accounts.mpp(...)`, absent for the session's own access key. */
  fixed: Session | undefined
  name: string
  /** The unsecured wallet whose owner key signs, absent with a session. */
  wallet: Wallet.Wallet | undefined
}

/**
 * Returns the WebCrypto key pair of the P-256 private key `jwk`, which signs as the SDK's key pair
 * of a browser does. The private key imports as non-extractable.
 */
async function keyPair(jwk: JsonWebKey) {
  const { Base64, Hex } = await import('ox')
  const privateKey = await globalThis.crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const coordinate = (value: string | undefined) =>
    Hex.toBigInt(Hex.fromBytes(Base64.toBytes(value ?? '')))
  // Viem's ox holds the coordinates of a public key as bigints.
  const publicKey = { prefix: 4, x: coordinate(jwk.x), y: coordinate(jwk.y) }
  return { privateKey, publicKey }
}

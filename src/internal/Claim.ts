/**
 * The claim of an unsecured wallet at `login`. The device grant sends the wallet's account and
 * first config as `claim`, beside the access key. Once the user approves with a passkey, each
 * poll of the token endpoint answers `claim_pending` with an unsigned transaction: it authorizes
 * the wallet's owner key as an access key, and makes the passkey the account's sole owner. The CLI
 * decodes it, refuses any other transaction, signs its digest with the owner key, and submits the
 * signature to `POST /v1/account/claim`. The next poll returns the session.
 * @module
 */
import * as Authorization from './Authorization.ts'
import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'
import type * as Wallet from './Wallet.ts'

/** A pending claim, as the token endpoint returns it. */
export type Pending = {
  /** The digest that the owner key signs. */
  digest: `0x${string}`
  /** When the claim expires, as an ISO timestamp. */
  expires_at?: string | undefined
  id: string
  /** The unsigned serialized transaction. */
  transaction: `0x${string}`
}

/** The access key that a claim authorizes, as the device grant's `claim` carries it. */
type AccessKey = {
  address: `0x${string}`
  expiry?: number | undefined
  limits?:
    | readonly { limit: string; period?: number | undefined; token: `0x${string}` }[]
    | undefined
  scopes?: readonly unknown[] | undefined
}

/**
 * Returns the handler of a claim: a `fetch` for the SDK that adds `claim` to the device code
 * request and answers each `claim_pending` poll, and `failure`, the error that ended the claim,
 * which the login throws in place of the SDK's.
 */
export function handler(options: handler.Options) {
  const { network, wallet } = options
  const state: { accessKey?: AccessKey | undefined; failure?: Errors.CliError | undefined } = {}
  const fetch = options.fetch ?? globalThis.fetch

  const refuse = (error: Errors.CliError) => {
    state.failure = error
    return Response.json(
      { error: 'invalid_claim', error_description: error.message },
      { status: 400 },
    )
  }

  return {
    /** The error that ended the claim, if any. */
    get failure() {
      return state.failure
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input)
      const body = init?.body instanceof URLSearchParams ? init.body : undefined
      if (url.pathname === '/device/code' && body) {
        const requested = read(body.get('key_authorization'))
        if (!requested || requested.address.toLowerCase() !== wallet.key.address.toLowerCase())
          return refuse(
            Errors.from('E_RUNTIME', 'The login requested another access key than the wallet key.'),
          )
        const accessKey = await complete(requested, { network })
        state.accessKey = accessKey
        const next = new URLSearchParams(body)
        // The claim carries the access key, and its transaction authorizes it, so the grant sends
        // the claim alone.
        next.delete('key_authorization')
        next.set('claim', encode(claim({ accessKey, network, wallet })))
        return fetch(input, { ...init, body: next })
      }

      const response = await fetch(input, init)
      if (url.pathname !== '/oauth2/token' || response.status !== 400) return response
      const answer = (await response
        .clone()
        .json()
        .catch(() => undefined)) as { claim?: Pending; error?: string; reason?: string } | undefined
      const code = answer?.reason ?? answer?.error
      if (code !== 'claim_pending' || !answer?.claim) return response

      const pending = answer.claim
      const digest = await verify(pending, { accessKey: state.accessKey, network, wallet }).catch(
        (error: unknown) => error as Errors.CliError,
      )
      if (digest instanceof Errors.CliError) return refuse(digest)
      const { privateKeyToAccount } = await import('viem/accounts')
      const signature = await privateKeyToAccount(wallet.privateKey).sign({ hash: digest })
      const submitted = await fetch(new URL('/v1/account/claim', url), {
        body: JSON.stringify({ id: pending.id, signature }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        redirect: 'manual',
      }).catch((error: unknown) => error as Error)
      if (submitted instanceof Error)
        return Response.json({ error: 'authorization_pending' }, { status: 400 })
      if (submitted.ok) {
        await submitted.body?.cancel().catch(() => undefined)
        return Response.json({ error: 'authorization_pending' }, { status: 400 })
      }
      const refusal = (await submitted.json().catch(() => ({}))) as {
        error?: string
        error_description?: string
        reason?: string
      }
      // Tempo ID names the cause in `reason`, under a generic `error`.
      const reason = refusal.reason ?? refusal.error
      // An expired claim's next poll prepares a fresh transaction.
      if (reason === 'claim_expired' || submitted.status === 404 || submitted.status === 410)
        return Response.json({ error: 'authorization_pending' }, { status: 400 })
      if (reason === 'claim_conflict' || submitted.status === 409)
        return refuse(
          Errors.from(
            'E_RUNTIME',
            `Tempo ID cannot claim the wallet ${wallet.address}: ${refusal.error_description ?? 'another account holds it'}. The wallet stays unsecured on this machine.`,
          ),
        )
      return refuse(
        Errors.from(
          'E_RUNTIME',
          `Tempo ID refused the claim of the wallet ${wallet.address} with ${reason ?? `HTTP ${submitted.status}`}${refusal.error_description ? `: ${refusal.error_description}` : ''}. The wallet stays unsecured on this machine.`,
        ),
      )
    },
  }
}

export declare namespace handler {
  type Options = {
    /** The `fetch` that reaches Tempo ID. Defaults to the global one. */
    fetch?: typeof globalThis.fetch | undefined
    network: Network.Network
    wallet: Wallet.Wallet
  }
}

/** Returns the `claim` of the device grant: the wallet's account, chain, config, and access key. */
export function claim(options: {
  accessKey: Awaited<ReturnType<typeof complete>>
  network: Network.Network
  wallet: Wallet.Wallet
}) {
  const { accessKey, network, wallet } = options
  return {
    access_key: {
      address: accessKey.address,
      expiry: accessKey.expiry,
      limits: accessKey.limits,
      scopes: accessKey.scopes,
    },
    account: wallet.address,
    chain: network.chainId,
    config: {
      owners: wallet.config.owners.map((owner) => ({ owner: owner.owner, weight: owner.weight })),
      salt: wallet.config.salt,
      threshold: wallet.config.threshold,
    },
  }
}

/**
 * Checks the claim's transaction, and returns the digest that the owner key signs. The transaction
 * may only authorize the wallet's key as an access key of the account, then replace the account's
 * owners with one owner of weight 1 and a threshold of 1. It moves no value, and carries no other
 * call, key authorization, or authorization list.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, for any other transaction, or a digest that another
 *   transaction than the one shown derives.
 */
export async function verify(
  pending: Pending,
  options: { accessKey?: AccessKey | undefined; network: Network.Network; wallet: Wallet.Wallet },
): Promise<`0x${string}`> {
  const { network, wallet } = options
  const [{ AccountConfig, TxEnvelopeTempo }, { decodeFunctionData }, { Abis, Actions, Addresses }] =
    await Promise.all([import('ox/tempo'), import('viem'), import('viem/tempo')])
  const fail = (reason: string) =>
    Errors.from(
      'E_RUNTIME',
      `Tempo ID sent a claim transaction that the CLI refuses: ${reason}. The CLI signed nothing, and the wallet stays unsecured on this machine.`,
    )
  const same = (a: string | undefined, b: string | undefined) =>
    !!a && !!b && a.toLowerCase() === b.toLowerCase()

  const envelope = (() => {
    try {
      return TxEnvelopeTempo.deserialize(pending.transaction as never)
    } catch {
      throw fail('it does not decode')
    }
  })()
  if (Number(envelope.chainId) !== network.chainId)
    throw fail(`it is for chain ${envelope.chainId}, not ${network.chainId}`)
  if (envelope.keyAuthorization) throw fail('it carries a key authorization')
  if (envelope.authorizationList?.length) throw fail('it carries an authorization list')
  const calls = envelope.calls ?? []
  if (calls.some((call) => call.value !== undefined && BigInt(call.value) !== 0n))
    throw fail('it moves value')

  const update = calls.at(-1)
  const others = calls.slice(0, -1)
  if (!update || !same(update.to, Addresses.configurableAccount))
    throw fail('its last call does not update the account config')
  const decoded = (() => {
    try {
      return decodeFunctionData({ abi: Abis.configurableAccount, data: update.data ?? '0x' })
    } catch {
      return undefined
    }
  })()
  if (decoded?.functionName !== 'updateConfig') throw fail('its last call is no config update')
  const [, threshold, owners] = decoded.args as unknown as [
    unknown,
    bigint | number,
    readonly { owner: `0x${string}`; weight: bigint | number }[],
  ]
  const owner = owners[0]
  if (owners.length !== 1 || !owner || Number(owner.weight) !== 1 || Number(threshold) !== 1)
    throw fail('the new config has more than one owner, or another weight or threshold than 1')
  if (same(owner.owner, wallet.key.address)) throw fail('the new owner is the wallet key itself')
  const expected = Actions.accounts.updateConfig.call({
    currentConfig: wallet.account.config,
    nextConfig: { owners: [{ owner: owner.owner, weight: 1 }], threshold: 1 },
  } as never) as { data: `0x${string}` }
  if (!same(update.data, expected.data)) throw fail('the config update is not of this wallet')

  if (others.length > 1) throw fail('it makes other calls')
  const authorize = others[0]
  if (options.accessKey && !authorize) throw fail('it authorizes no access key')
  if (authorize) {
    if (!same(authorize.to, Addresses.accountKeychain)) throw fail('it makes other calls')
    const call = (() => {
      try {
        return decodeFunctionData({ abi: Abis.accountKeychain, data: authorize.data ?? '0x' })
      } catch {
        return undefined
      }
    })()
    if (call?.functionName !== 'authorizeKey') throw fail('its first call does not authorize a key')
    // Each overload of `authorizeKey` names the expiry third, on its own or in the key's config.
    const [keyId, signatureType, third] = call.args as unknown as [
      `0x${string}`,
      number,
      bigint | { expiry?: bigint | number } | undefined,
    ]
    const expiry = typeof third === 'object' ? third?.expiry : third
    if (!same(keyId, wallet.key.address) || Number(signatureType) !== 0)
      throw fail('it authorizes another key than the wallet key')
    if (
      options.accessKey?.expiry !== undefined &&
      expiry !== undefined &&
      Number(expiry) !== options.accessKey.expiry
    )
      throw fail('the access key expires at another time than the login asked for')
  }

  const digest = AccountConfig.getSignPayload({
    account: wallet.address,
    config: { ...wallet.account.config, version: 0n } as never,
    payload: TxEnvelopeTempo.getSignPayload(envelope),
  })
  if (pending.digest && !same(pending.digest, digest))
    throw fail('its digest does not match the transaction')
  return digest
}

/**
 * Returns `accessKey` with the expiry, limits, and scopes that Tempo ID requires of a claim's access
 * key, which refuses a claim without them with `invalid_claim`. Each that the access key lacks
 * defaults as the SDK's default access key does: 5 OUSD, for a day. The scopes default to the
 * transfers of the limited tokens and the MPP payments, as a login without `--scope` asks for.
 */
async function complete(accessKey: AccessKey, options: { network: Network.Network }) {
  const { network } = options
  const { numberToHex } = await import('viem')
  const limits = accessKey.limits?.length
    ? accessKey.limits
    : [
        {
          limit: numberToHex(Tokens.parse('5')),
          token: (await Tokens.resolve(network, 'OUSD')).address,
        },
      ]
  const scopes = accessKey.scopes?.length
    ? accessKey.scopes
    : await Authorization.calls(network, {
        env: {},
        scopes: [],
        tokens: limits.map((limit) => limit.token),
      })
  return {
    ...accessKey,
    expiry: accessKey.expiry ?? Math.floor(Date.now() / 1000) + 86_400, // 1 day
    limits,
    scopes,
  }
}

/** Returns the access key of the SDK's `key_authorization` parameter, or `undefined`. */
function read(value: string | null): AccessKey | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as AccessKey
    return typeof parsed?.address === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Returns `value` as base64url JSON without padding. */
function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

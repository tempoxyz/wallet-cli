/**
 * The claim of an unsecured wallet at `login`. The device grant sends the wallet's account, its
 * first config, and the access key as `claim`. Once the user approves with a passkey, each poll of
 * the token endpoint answers `claim_pending` with an unsigned transaction: it authorizes the
 * wallet's owner key as an access key with the requested expiry, limits, and scopes, and makes the
 * passkey the account's sole owner. The SDK's `Claim.verify` refuses any other transaction. The
 * owner key signs its digest, and the CLI submits the signature to `POST /v1/account/claim` before
 * the device code expires. The next poll returns the session, with the owner's key authorization
 * of the access key.
 *
 * A claim that Tempo ID or the CLI refuses sets `failure`, and the login continues without it.
 * @module
 */
import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'
import type * as Wallet from './Wallet.ts'

/** The claim that the device grant sends, as the SDK's `Claim` module takes it. */
type Claim = import('accounts/internal').Claim.Claim

/**
 * Returns the handler of a claim: a `fetch` for the SDK that turns the device code request's access
 * key into `claim` and answers each `claim_pending` poll. `failure` is the error that ended the
 * claim, after which the login continues without it. `landed` is whether Tempo ID accepted the
 * owner key's signature, so the passkey owns the account.
 */
export function handler(options: handler.Options) {
  const { network, wallet } = options
  const state: {
    claim?: Claim | undefined
    failure?: Errors.CliError | undefined
    landed?: boolean | undefined
    /** Whether the CLI sent a signature, which can land without a response. */
    sent?: boolean | undefined
  } = {}
  const fetch = options.fetch ?? globalThis.fetch
  const pending = () => Response.json({ error: 'authorization_pending' }, { status: 400 })

  const refuse = (error: Errors.CliError) => {
    state.failure = error
    return Response.json(
      { error: 'invalid_claim', error_description: error.message },
      { status: 400 },
    )
  }
  const land = async () => {
    if (state.landed) return
    state.landed = true
    await options.onLanded?.()
  }

  /**
   * Returns the token response of the grant. Tokens of the claimed account after the owner key's
   * signature mean that the claim landed, and the response gains the owner's key authorization of
   * the access key, which the SDK requires. Other tokens skipped the claim, so the response stays
   * as it is, which the SDK refuses for its missing key authorization.
   */
  const tokens = async (response: Response) => {
    const body = (await response
      .clone()
      .json()
      .catch(() => undefined)) as Record<string, unknown> | undefined
    if (!body) return response
    const account = typeof body.account === 'string' ? body.account : undefined
    if (!state.sent || !state.claim || account?.toLowerCase() !== wallet.address.toLowerCase()) {
      state.failure = Errors.from(
        'E_RUNTIME',
        `${account ? `Tempo ID logged in to ${account}` : 'Tempo ID logged in'} without the claim of the unsecured wallet ${wallet.address}, which keeps its funds and its key on this machine.`,
      )
      return response
    }
    await land()
    if (body.key_authorization) return response
    return Response.json(
      {
        ...body,
        key_authorization: await authorization(state.claim.accessKey, { network, wallet }),
      },
      { headers: response.headers, status: response.status },
    )
  }

  return {
    /** The error that ended the claim, if any. */
    get failure() {
      return state.failure
    },
    /** Whether the claim landed, so the passkey owns the account. */
    get landed() {
      return Boolean(state.landed)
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
        const { Claim } = await import('accounts/internal')
        state.claim = {
          accessKey: requested,
          account: wallet.address,
          chain: network.chainId,
          config: {
            owners: wallet.config.owners.map(({ owner, weight }) => ({ owner, weight })),
            salt: wallet.config.salt,
            threshold: wallet.config.threshold,
          },
        }
        const next = new URLSearchParams(body)
        // Tempo ID refuses `key_authorization` beside `claim`, whose transaction authorizes the
        // access key.
        next.delete('key_authorization')
        next.set('claim', Claim.encode(state.claim))
        const response = await fetch(input, { ...init, body: next })
        // A Tempo ID that serves no claims, or refuses this one, refuses the request.
        if (response.status >= 400 && response.status < 500)
          state.failure = await refusal(response, { wallet })
        return response
      }

      const response = await fetch(input, init)
      if (url.pathname !== '/oauth2/token') return response
      if (response.ok) return tokens(response)
      if (response.status !== 400) return response
      const answer = (await response
        .clone()
        .json()
        .catch(() => undefined)) as { claim?: unknown; error?: string; reason?: string } | undefined
      const code = answer?.reason ?? answer?.error
      // Tempo ID ends the grant of a claim that the chain no longer allows, such as `claim_conflict`.
      if (code === 'invalid_claim' || (code?.startsWith('claim_') && code !== 'claim_pending')) {
        state.failure = await refusal(response, { wallet })
        return response
      }
      if (code !== 'claim_pending') return response

      const { Claim } = await import('accounts/internal')
      const claim = Claim.fromResponse(answer?.claim)
      if (!claim || !state.claim)
        return refuse(
          Errors.from(
            'E_RUNTIME',
            `Tempo ID sent a claim of the wallet ${wallet.address} that does not parse. The CLI signed nothing, and the wallet stays unsecured on this machine.`,
          ),
        )
      // The SDK checks the access key's expiry, limits, and scopes, the new owner, the validity
      // window, and the fee, so the owner key signs only the claim.
      const digest = await Claim.verify(claim, state.claim).catch(
        (error: unknown) => error as Error,
      )
      if (digest instanceof Error)
        return refuse(
          Errors.from(
            'E_RUNTIME',
            `${digest.message.replace(/ Start a new grant\.$/, '')} The wallet stays unsecured on this machine.`,
          ),
        )
      const { privateKeyToAccount } = await import('viem/accounts')
      const signature = await privateKeyToAccount(wallet.privateKey).sign({ hash: digest })
      state.sent = true
      // The poll's signal aborts at the device code's expiry, so the submission never outlasts it.
      const submitted = await fetch(new URL('/v1/account/claim', url), {
        body: JSON.stringify({ id: claim.id, signature }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        redirect: 'manual',
        signal: init?.signal ?? null,
      }).catch((error: unknown) => error as Error)
      // A submission without a response may have landed, which the tokens show.
      if (submitted instanceof Error) return pending()
      if (submitted.ok) {
        await submitted.body?.cancel().catch(() => undefined)
        await land()
        return pending()
      }
      const refused = await reason(submitted)
      // An expired claim's next poll prepares a fresh transaction.
      if (refused.code === 'claim_expired' || submitted.status === 404 || submitted.status === 410)
        return pending()
      if (refused.code === 'claim_conflict' || submitted.status === 409)
        return refuse(
          Errors.from(
            'E_RUNTIME',
            `Tempo ID cannot claim the wallet ${wallet.address}: ${refused.description?.replace(/\.$/, '') ?? 'another account holds it'}. The wallet stays unsecured on this machine.`,
          ),
        )
      return refuse(await refusal(submitted, { wallet }))
    },
  }
}

export declare namespace handler {
  type Options = {
    /** The `fetch` that reaches Tempo ID. Defaults to the global one. */
    fetch?: typeof globalThis.fetch | undefined
    network: Network.Network
    /** Runs once the claim lands, before the session arrives. */
    onLanded?: (() => Promise<void> | void) | undefined
    wallet: Wallet.Wallet
  }
}

/**
 * Returns the RPC key authorization of `accessKey`, which the wallet's owner signs as the account
 * before the claim, as the SDK's own claim does. The claim's transaction authorized the owner key
 * already.
 */
async function authorization(
  accessKey: Claim['accessKey'],
  options: { network: Network.Network; wallet: Wallet.Wallet },
) {
  const { network, wallet } = options
  const [{ KeyAuthorization }, { Account }] = await Promise.all([
    import('ox/tempo'),
    import('viem/tempo'),
  ])
  const signed = await Account.signKeyAuthorization(
    wallet.account as never,
    {
      chainId: BigInt(network.chainId),
      configurable: { config: wallet.account.config },
      expiry: accessKey.expiry,
      key: { address: wallet.key.address, type: 'secp256k1' },
      limits: accessKey.limits?.map(({ limit, period, token }) => ({
        limit: BigInt(limit),
        ...(period ? { period } : {}),
        token,
      })),
      scopes: accessKey.scopes,
    } as never,
  )
  return KeyAuthorization.toRpc(hexed(signed) as never)
}

/**
 * Returns `value` with each signature's and public key's coordinates as 32-byte hex. Viem's ox
 * holds them as bigints, and the CLI's ox reads them as hex.
 */
function hexed(value: unknown, key?: string): unknown {
  // In a key authorization, only signatures and public keys hold `r`, `s`, `x`, and `y`.
  if (typeof value === 'bigint' && key && ['r', 's', 'x', 'y'].includes(key))
    return `0x${value.toString(16).padStart(64, '0')}`
  if (Array.isArray(value)) return value.map((entry) => hexed(entry))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [name, hexed(entry, name)]),
  )
}

/** Returns the access key of the SDK's `key_authorization` parameter, or `undefined`. */
function read(value: string | null): Claim['accessKey'] | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<
      Claim['accessKey']
    >
    if (typeof parsed?.address !== 'string' || typeof parsed.expiry !== 'number') return undefined
    return {
      address: parsed.address,
      expiry: parsed.expiry,
      ...(parsed.limits ? { limits: parsed.limits } : {}),
      ...(parsed.scopes ? { scopes: parsed.scopes } : {}),
    }
  } catch {
    return undefined
  }
}

/** Returns the code and the description of Tempo ID's refusal `response`. */
async function reason(response: Response) {
  const body = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { error?: string; error_description?: string; reason?: string }
  // Tempo ID names the cause in `reason`, under a generic `error`.
  return { code: body.reason ?? body.error, description: body.error_description }
}

/** Returns the error of Tempo ID's refusal `response` of the claim. */
async function refusal(response: Response, options: { wallet: Wallet.Wallet }) {
  const { code, description } = await reason(response)
  return Errors.from(
    'E_RUNTIME',
    `Tempo ID refused the claim of the wallet ${options.wallet.address} with ${code ?? `HTTP ${response.status}`}${description ? `: ${description.replace(/\.$/, '')}` : ''}. The wallet stays unsecured on this machine.`,
  )
}

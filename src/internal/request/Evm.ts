/**
 * The EVM offers of a 402 response, which the remote payer pays: an MPP `evm` charge, or an x402
 * `exact` payment, each in USDC on a chain of {@link Chains.destinations}. Fields of the server
 * never add a chain or a token: the CLI refuses an offer anywhere else, and names the reason.
 * @module
 */
import type { Challenge } from 'mppx'

import type * as Chains from '../Chains.ts'
import * as Errors from '../Errors.ts'

/** A payable EVM offer. */
export type Offer = {
  /** The charge, in USDC base units. */
  amount: bigint
  /** The offer as mppx parses it. An x402 offer is mppx's translated challenge. */
  challenge: Challenge.Challenge
  destination: Chains.Destination
  /** The header that the offer arrived in: `WWW-Authenticate` for `mpp`, `PAYMENT-REQUIRED` for `x402`. */
  kind: 'mpp' | 'x402'
  recipient: `0x${string}`
  /** A 402 response that holds only this offer, which the credential signs. */
  response: Response
}

/** The EVM offers of a 402 response, and the reason that the CLI refuses each other one. */
export type Offers = {
  offers: readonly Offer[]
  refused: readonly string[]
}

/**
 * Reads the EVM offers of the 402 response `response` on `destinations`. Each header parses on its
 * own, so an offer's kind comes from its header, never from its server-chosen ID.
 */
export async function parse(
  response: Response,
  options: { destinations: readonly Chains.Destination[] },
): Promise<Offers> {
  const [{ Transport }, { Header, Types }] = await Promise.all([
    import('mppx/client'),
    import('mppx/x402'),
  ])
  const header = (name: string) => {
    const value = response.headers.get(name)
    if (!value) return []
    return Transport.http().getChallenges(
      new Response(null, { headers: { [name]: value }, status: 402 }),
    ) as Challenge.Challenge[]
  }
  const challenges = (() => {
    try {
      return [
        ...header('www-authenticate').map((challenge) => ({ challenge, kind: 'mpp' as const })),
        ...header(Types.paymentRequiredHeader).map((challenge) => ({
          challenge,
          kind: 'x402' as const,
        })),
      ]
    } catch {
      return undefined
    }
  })()
  if (!challenges) return { offers: [], refused: ['the payment challenges are malformed'] }

  const offers: Offer[] = []
  const refused: string[] = []
  for (const { challenge, kind } of challenges) {
    if (challenge.method !== Types.paymentMethod || challenge.intent !== 'charge') continue
    const reason = check(challenge, { destinations: options.destinations, kind, Types })
    if (typeof reason === 'string') {
      refused.push(`${kind} offer: ${reason}`)
      continue
    }
    const narrowed = new Headers()
    if (kind === 'mpp') {
      const { Challenge } = await import('mppx')
      narrowed.set('www-authenticate', Challenge.serialize(challenge))
    } else {
      const envelope = Header.decodePaymentRequiredEnvelope(
        response.headers.get(Types.paymentRequiredHeader) ?? '',
      )
      const index = Number(challenge.id.slice(Types.syntheticChallengeIdPrefix.length))
      narrowed.set(
        Types.paymentRequiredHeader,
        Header.encodePaymentRequired({ ...envelope, accepts: [envelope.accepts[index]] } as never),
      )
    }
    offers.push({
      ...reason,
      challenge,
      kind,
      response: new Response(null, { headers: narrowed, status: 402 }),
    })
  }
  return { offers, refused }
}

/** Returns the parts of a payable offer, or the reason that the CLI refuses it. */
function check(
  challenge: Challenge.Challenge,
  options: {
    destinations: readonly Chains.Destination[]
    kind: 'mpp' | 'x402'
    Types: typeof import('mppx/x402').Types
  },
): string | Pick<Offer, 'amount' | 'destination' | 'recipient'> {
  const { kind, Types } = options
  if (kind !== (challenge.id.startsWith(Types.syntheticChallengeIdPrefix) ? 'x402' : 'mpp'))
    return 'its challenge ID does not match the header that it arrived in'
  const request = challenge.request as Record<string, unknown>
  const details = (request.methodDetails ?? {}) as Record<string, unknown>
  const extra = (request.extra ?? {}) as Record<string, unknown>
  // A field that is no string reads as empty, which each check below refuses.
  const text = (value: unknown) => (typeof value === 'string' ? value : '')

  if (kind === 'x402' && request.scheme !== 'exact')
    return `it uses the x402 scheme ${JSON.stringify(request.scheme)}, but the CLI pays only exact`
  const network =
    kind === 'x402'
      ? text(request.network)
      : typeof details.chainId === 'number'
        ? `eip155:${details.chainId}`
        : ''
  if (!/^eip155:[1-9]\d*$/.test(network)) return 'it names no EVM chain'
  const destination = options.destinations.find((entry) => entry.network === network)
  if (!destination) return `the CLI pays on no chain ${network}`
  const asset = text(kind === 'x402' ? request.asset : request.currency)
  if (asset.toLowerCase() !== destination.usdc.address.toLowerCase())
    return `${asset} is no USDC on ${destination.name}`
  if (
    kind === 'x402' &&
    (extra.name !== destination.usdc.name || extra.version !== destination.usdc.version)
  )
    return `its EIP-3009 domain is not the one of USDC on ${destination.name}`
  if (
    kind === 'x402' &&
    !(Number.isSafeInteger(request.maxTimeoutSeconds) && (request.maxTimeoutSeconds as number) > 0)
  )
    return 'its maxTimeoutSeconds is no positive whole number'
  const amount = text(request.amount)
  if (!/^(0|[1-9]\d*)$/.test(amount)) return 'its amount is no whole number of base units'
  const recipient = text(kind === 'x402' ? request.payTo : request.recipient)
  if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) return 'it names no valid recipient'
  if (Array.isArray(details.splits) && details.splits.length > 0)
    return 'it splits the payment across recipients, which the CLI does not sign'
  if (
    kind === 'mpp' &&
    !(Array.isArray(details.credentialTypes) && details.credentialTypes.includes('authorization'))
  )
    return 'it takes no EIP-3009 authorization, which is the only credential that the CLI signs'
  if (kind === 'x402' && (extra.assetTransferMethod ?? 'eip3009') !== 'eip3009')
    return `it uses ${String(extra.assetTransferMethod)}, but the CLI signs only EIP-3009`
  if (challenge.expires && !(Date.parse(challenge.expires) > Date.now()))
    return 'it expired, or names an invalid expiry'
  return { amount: BigInt(amount), destination, recipient: recipient as `0x${string}` }
}

/**
 * Returns the credential of `options.offer`, signed by `account`: an EIP-3009 authorization for
 * exactly the offer. It moves nothing, so a check before a bridge can sign and discard it.
 *
 * @throws {Errors.CliError} With `E_PAYMENT`, when mppx refuses to sign the offer.
 */
export async function sign(account: import('viem').Account, options: { offer: Offer }) {
  const [{ evm, Mppx }, { Assets }] = await Promise.all([import('mppx/client'), import('mppx/evm')])
  const { destination } = options.offer
  const payment = Mppx.create({
    methods: [
      evm.charge({
        account,
        currencies: [
          Assets.define({
            address: destination.usdc.address,
            decimals: destination.usdc.decimals,
            network: destination.network,
            transfer: {
              name: destination.usdc.name,
              type: 'eip3009',
              version: destination.usdc.version,
            },
          }),
        ],
        networks: [destination.chainId],
      }),
    ],
    polyfill: false,
  })
  return payment.createCredential(options.offer.response).catch((error: unknown) => {
    throw Errors.from(
      'E_PAYMENT',
      `The CLI could not sign the payment: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    )
  })
}

/**
 * Signs the offer `options.offer` with `account`, and sends the request again with the credential:
 * in `PAYMENT-SIGNATURE` for x402, or in `Authorization` for MPP. Returns the response.
 *
 * @throws {Errors.CliError} With `E_PAYMENT`, when mppx cannot sign the offer, and with
 *   `E_PAYMENT_OUTCOME_UNKNOWN` for any failure of the paid request, which carries the credential.
 */
export async function pay(
  account: import('viem').Account,
  options: {
    fetch: typeof globalThis.fetch
    init: RequestInit
    offer: Offer
    url: string
  },
) {
  const [{ Types }, credential] = await Promise.all([
    import('mppx/x402'),
    sign(account, { offer: options.offer }),
  ])
  const headers = new Headers(options.init.headers)
  headers.set(
    options.offer.kind === 'x402' ? Types.paymentSignatureHeader : 'authorization',
    credential,
  )
  return options.fetch(options.url, { ...options.init, headers }).catch((error: unknown) => {
    // The server can hold the signed authorization and settle it, although no response came, so
    // no failure of the paid request is safe to retry.
    const message = error instanceof Error ? error.message : String(error)
    throw Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      `The paid request failed after the CLI sent the signed payment: ${message} The service can still settle it, so check with ${new URL(options.url).origin} before a retry.`,
    )
  })
}

/**
 * Returns the settlement transaction that the response to a paid EVM charge names, or `null`:
 * x402's `PAYMENT-RESPONSE` header, or an MPP receipt of the `evm` method.
 */
export async function receipt(response: Response): Promise<`0x${string}` | null> {
  const { Spend } = await import('mppx/client')
  const hash = (() => {
    try {
      return Spend.readReceipt(response)?.transactionHash
    } catch {
      return undefined
    }
  })()
  return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)
    ? (hash as `0x${string}`)
    : null
}

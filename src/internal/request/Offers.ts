/**
 * The Tempo offers of a 402 response: the charges, sessions, and subscriptions that the CLI pays,
 * and the offers of other methods, which it refuses. `Evm.ts` reads the x402 and MPP `evm` offers.
 * Selects the offer to pay from the payment intent and token.
 * @module
 */
import type { Challenge } from 'mppx'

import * as Errors from '../Errors.ts'

/** The intents that the CLI pays. */
export type Intent = 'charge' | 'session' | 'subscription'

/** A Tempo offer of a 402 response. */
export type Offer = Challenge.Challenge & { intent: Intent; method: 'tempo' }

/** The offers of a 402 response. */
export type Offers = {
  /** The Tempo offers, in the server's order. */
  tempo: readonly Offer[]
  /** The offers of methods that the CLI does not pay, such as `stripe/charge`. */
  unsupported: readonly string[]
}

/** Reads the offers of the 402 response `response`. Reads no body. */
export async function parse(response: Response): Promise<Offers> {
  const { Challenge } = await import('mppx')
  let challenges: Challenge.Challenge[] = []
  try {
    challenges = Challenge.fromResponseList(response)
  } catch {
    challenges = []
  }
  const tempo = challenges.filter(
    (challenge): challenge is Offer =>
      challenge.method === 'tempo' &&
      (challenge.intent === 'charge' ||
        challenge.intent === 'session' ||
        challenge.intent === 'subscription'),
  )
  const unsupported = challenges
    .filter((challenge) => !tempo.includes(challenge as Offer) && challenge.method !== 'evm')
    .map((challenge) => `MPP ${challenge.method}/${challenge.intent}`)
  return { tempo, unsupported: [...new Set(unsupported)] }
}

/**
 * Returns the 402 response `response` with only the challenges like `offer`: of its intent, token,
 * and recipient. A payer then pays no other offer. Another response returns as it is.
 */
export async function only(response: Response, offer: Offer): Promise<Response> {
  if (response.status !== 402) return response
  const { Challenge } = await import('mppx')
  const challenges = (() => {
    try {
      return Challenge.fromResponseList(response)
    } catch {
      return []
    }
  })()
  const headers = new Headers(response.headers)
  headers.delete('www-authenticate')
  for (const challenge of challenges)
    if (challenge.method === 'tempo' && same(challenge as Offer, offer))
      headers.append('www-authenticate', Challenge.serialize(challenge))
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

/**
 * Returns whether `challenge` asks for the payment of `offer`: the same intent, chain, realm, token,
 * recipient, and split payments. A token can have one address on every Tempo chain, so the chain
 * must match too. The split payments send funds to more recipients, so they must match too.
 */
export function same(challenge: Offer, offer: Offer) {
  // Sessions can issue new challenges. A charge authorizes only the selected ID and amount.
  if (
    offer.intent === 'charge' &&
    (challenge.id !== offer.id || challenge.request.amount !== offer.request.amount)
  )
    return false
  return (
    challenge.intent === offer.intent &&
    chainId(challenge) === chainId(offer) &&
    challenge.realm === offer.realm &&
    token(challenge) === token(offer) &&
    challenge.request.recipient === offer.request.recipient &&
    splits(challenge) === splits(offer)
  )
}

/**
 * Returns the split payments of `offer` as one string, each recipient in lowercase with its amount,
 * in the server's order. Returns an empty list for an offer without split payments.
 */
function splits(offer: Offer) {
  const details = offer.request.methodDetails as { splits?: unknown } | undefined
  const list: readonly unknown[] = Array.isArray(details?.splits) ? details.splits : []
  return JSON.stringify(
    list.map((split) => {
      const { amount, recipient } = (split ?? {}) as { amount?: unknown; recipient?: unknown }
      return [String(recipient ?? '').toLowerCase(), String(amount ?? '')]
    }),
  )
}

/** Returns the base-unit amount of `offer`. */
export function amount(offer: Offer) {
  const value = String(offer.request.amount ?? '0')
  if (!/^\d+$/.test(value))
    throw Errors.from('E_PAYMENT', 'The payment challenge holds no valid amount.')
  return BigInt(value)
}

/** Returns the token of `offer`. */
export function token(offer: Offer) {
  return String(offer.request.currency ?? '').toLowerCase() as `0x${string}`
}

/** Returns the chain of `offer`, or `undefined` for one that names none. */
export function chainId(offer: Offer) {
  const details = offer.request.methodDetails as { chainId?: unknown } | undefined
  return typeof details?.chainId === 'number' ? details.chainId : undefined
}

/** Returns the deposit that a session offer suggests, in base units, or `undefined`. */
export function suggestedDeposit(offer: Offer) {
  const value = (offer.request as { suggestedDeposit?: unknown }).suggestedDeposit
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : undefined
}

/**
 * Selects the offer to pay: the one of `intent` on `chainId`, in `token` when it is set. `auto`
 * prefers a session, then a charge, then a subscription. When `sessions` is `false`, it takes a
 * session last. Only offers in an `allowed` token qualify.
 *
 * @throws {Errors.CliError} With `E_PAYMENT`, when the response offers only other methods, or no
 *   Tempo offer matches. With `E_LIMIT_EXCEEDED`, when the matching offers ask only for tokens
 *   outside `allowed`.
 */
export function select(
  offers: Offers,
  options: {
    /** The tokens that the spending cap counts: the listed USD tokens and MACH. */
    allowed: readonly string[]
    chainId: number
    intent: 'auto' | Intent
    network: string
    /** Whether the payer can pay a session. Defaults to `true`. */
    sessions?: boolean | undefined
    token?: `0x${string}` | undefined
  },
): Offer {
  if (offers.tempo.length === 0) {
    if (offers.unsupported.length > 0)
      throw Errors.from(
        'E_PAYMENT',
        `The server offers only ${offers.unsupported.join(' and ')}, which tempo request does not pay. Use a service that offers a Tempo payment.`,
      )
    throw Errors.from(
      'E_PAYMENT',
      'The server returned 402 without a payment challenge that tempo request reads.',
    )
  }

  const candidates = offers.tempo.filter(
    (offer) =>
      (chainId(offer) ?? options.chainId) === options.chainId &&
      (!options.token || token(offer) === options.token.toLowerCase()),
  )
  const order: readonly Intent[] =
    options.intent !== 'auto'
      ? [options.intent]
      : options.sessions === false
        ? ['charge', 'subscription', 'session']
        : ['session', 'charge', 'subscription']
  // The spending cap counts USD, so an offer in another currency would escape it.
  const allowed = new Set(options.allowed.map((address) => address.toLowerCase()))
  const capped = candidates.filter((offer) => allowed.has(token(offer)))
  for (const intent of order) {
    const found = capped.find((offer) => offer.intent === intent)
    if (found) return found
  }
  const uncapped = candidates.find((offer) => order.includes(offer.intent))
  if (uncapped)
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The server asks for a ${uncapped.intent} in ${token(uncapped)}, which is no listed USD token or MACH, so --max-spend cannot cap it. Use a service that accepts a USD stablecoin.`,
    )

  const offered = offers.tempo
    .map(
      (offer) => `${offer.intent} in ${token(offer)} on chain ${chainId(offer) ?? options.chainId}`,
    )
    .join(', ')
  const wanted = [
    options.intent === 'auto' ? 'an offer' : `a ${options.intent}`,
    options.token ? `in ${options.token}` : undefined,
    `on ${options.network} (chain ${options.chainId})`,
  ]
    .filter(Boolean)
    .join(' ')
  throw Errors.from(
    'E_PAYMENT',
    `The server offers no ${wanted.replace(/^an? /, '')}. It offers: ${offered}.`,
  )
}

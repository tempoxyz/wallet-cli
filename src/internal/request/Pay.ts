/**
 * Pays a 402 offer of `tempo request` through the `mpp` plugin of `accounts`: a charge with
 * `accounts.mpp(...).fetch`, and a session with `accounts.mpp(...).session(...)`, whose channel
 * the sessions file keeps for the next request. The payer is the named access key, the login key,
 * or, with `--private-key`, a local owner key that needs no login.
 * @module
 */
import * as Context from '../Context.ts'
import * as Errors from '../Errors.ts'
import * as Sessions from '../Sessions.ts'
import * as TempoId from '../TempoId.ts'
import * as Offers from './Offers.ts'

/** The account that pays, and the access key that signs. */
export type Payer = {
  /** The Tempo Account. */
  account: `0x${string}`
  accounts: TempoId.Instance
  /** The session to pass to `accounts.mpp(...)`. Absent for the instance's own session. */
  fixed: Context.Session | undefined
  /** The access key's address, which signs each charge and voucher. */
  signer: `0x${string}`
  /** Where the payer came from: `--private-key`, `TEMPO_PRIVATE_KEY`, or the store's access key. */
  source: 'env' | 'flag' | 'key'
}

/**
 * Returns the payer. With a private key, it signs in a local owner key in memory, which stores
 * nothing. Otherwise it is the access key of `--key`, `TEMPO_ACCESS_KEY`, or the login.
 *
 * @throws {Errors.CliError} With `E_USAGE` for a private key that is no 32-byte hex, and the errors
 *   of {@link Context.signer}.
 */
export async function payer(
  context: Context.Context,
  options: {
    /** The limit of the private key's access key: the cap, in the offer's token. */
    limit?: { amount: string; token: `0x${string}` } | undefined
    mpp: Record<string, unknown>
    privateKey?: { source: 'env' | 'flag'; value: string } | undefined
  },
): Promise<Payer> {
  if (options.privateKey) {
    const value = options.privateKey.value.trim()
    const key = (value.startsWith('0x') ? value : `0x${value}`) as `0x${string}`
    if (!/^0x[0-9a-fA-F]{64}$/.test(key))
      throw Errors.usage(
        'The private key is no 32-byte hex value. Pass 64 hex characters, with or without 0x.',
      )
    const { Store } = await import('accounts/lite')
    const accounts = await TempoId.create({
      env: context.env,
      mpp: options.mpp,
      network: context.network,
      store: Store.memory(),
    })
    const session = await (
      accounts as unknown as {
        local: { import: (parameters: unknown) => Promise<Context.Session> }
      }
    ).local
      .import({
        // The owner key signs an access key for this request only, limited to the cap.
        ...(options.limit
          ? {
              accessKey: {
                expiry: '1h',
                limits: [{ limit: options.limit.amount, token: options.limit.token }],
              },
            }
          : {}),
        privateKey: key,
      })
      .catch(async (error: unknown) => {
        throw await Errors.normalize(error)
      })
    return {
      account: Context.account(session),
      accounts,
      fixed: undefined,
      signer: session.accessKey?.keyAuthorization.keyId as `0x${string}`,
      source: options.privateKey.source,
    }
  }

  const signer = await Context.signer(context)
  return {
    account: signer.account,
    accounts: await context.accounts(),
    fixed: signer.fixed,
    signer: signer.address,
    source: 'key',
  }
}

/** Returns a payment receipt of the response for output, or `undefined` without one. */
export async function receipt(response: Response) {
  const { Receipt } = await import('mppx')
  try {
    return Receipt.fromResponse(response) as unknown as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Pays the charge `offer` with `payer`, and returns the response to the paid request. */
export async function charge(
  payer: Payer,
  options: {
    /** The app identifier whose fingerprint the transfer memo carries. Defaults to `tempo-cli`. */
    clientId?: string | undefined
    init: RequestInit
    maxSpend: string
    /** Who broadcasts the transfer: the endpoint (`pull`) or the CLI (`push`). Defaults to `pull`. */
    mode?: 'pull' | 'push' | undefined
    offer: Offers.Offer
    url: string
  },
) {
  const mpp = payer.accounts.mpp({
    ...(options.clientId ? { clientId: options.clientId } : {}),
    ...(options.mode ? { mode: options.mode } : {}),
    maxAmount: options.maxSpend,
    // The CLI selected the offer, so the payer pays only that one.
    orderChallenges: (candidates: readonly { challenge: Offers.Offer }[]) =>
      candidates.filter(
        ({ challenge }) =>
          challenge.intent === 'charge' &&
          Offers.token(challenge) === Offers.token(options.offer) &&
          challenge.request.recipient === options.offer.request.recipient,
      ),
    ...(payer.fixed ? { session: payer.fixed } : {}),
  } as never)
  return mpp.fetch(options.url, options.init).catch((error: unknown) => {
    throw refusal(error)
  })
}

/**
 * Returns the session manager that pays the session `offer`: it reuses the open channel of the
 * origin that the sessions file holds, or opens one with a deposit of at most `maxDeposit`.
 */
export async function session(
  payer: Payer,
  options: {
    env: NodeJS.ProcessEnv
    fetch: typeof globalThis.fetch
    maxDeposit: string
    network: { chainId: number }
    url: string
  },
) {
  const origin = Sessions.origin(options.url) ?? ''
  const channelStore = await Sessions.channelStore(options.env, {
    chainId: options.network.chainId,
    origin,
    payer: payer.account,
    requestUrl: options.url,
    signer: payer.signer,
  })
  const mpp = payer.accounts.mpp(payer.fixed ? ({ session: payer.fixed } as never) : undefined)
  return mpp.session({
    channelStore,
    fetch: options.fetch,
    maxDeposit: options.maxDeposit,
  } as never)
}

/** Returns the open channel of `options.origin` that a session would reuse, or `undefined`. */
export function reusable(
  env: NodeJS.ProcessEnv,
  options: {
    chainId: number
    offer: Offers.Offer
    origin: string
    signer: `0x${string}` | undefined
  },
) {
  const payee = String(options.offer.request.recipient ?? '').toLowerCase()
  return Sessions.list(env, { chainId: options.chainId }).find(
    (record) =>
      record.origin === options.origin &&
      record.opened &&
      record.closeRequestedAt === 0 &&
      record.token.toLowerCase() === Offers.token(options.offer) &&
      record.descriptor?.payee.toLowerCase() === payee &&
      (!options.signer ||
        record.descriptor?.authorizedSigner.toLowerCase() === options.signer.toLowerCase()),
  )
}

/** Returns the CLI error of a refused payment, with the fix that its kind names. */
export function refusal(error: unknown): unknown {
  if (error instanceof Errors.CliError) return error
  const name = (error as { name?: string } | undefined)?.name ?? ''
  // Viem's errors repeat their cause after a blank line, so the first paragraph names the fault.
  const first =
    (
      (error as { shortMessage?: string }).shortMessage ??
      (error instanceof Error ? error.message : String(error))
    ).split('\n\n')[0] ?? ''
  // A generic viem RPC error, like `Transaction creation failed.`, names the node's reason in `details`.
  let details: unknown
  for (
    let e = error as { cause?: unknown; details?: unknown } | undefined;
    e && !details;
    e = e.cause as typeof e
  )
    details = e.details
  const message =
    typeof details === 'string' && details && !first.includes(details)
      ? `${first} ${details}`
      : first
  if (name === 'mpp.MaxAmountError' || name === 'mpp.MaxDepositInvalidError')
    return Errors.from('E_LIMIT_EXCEEDED', `${message} Pass a higher --max-spend to allow it.`)
  if (name === 'mpp.LimitError')
    return Errors.from(
      'E_LIMIT_EXCEEDED',
      `${message} Raise the limit of the access key, or pay with another one.`,
      {
        cta: [
          { command: 'tempo wallet keys update', description: 'Raise the limit of an access key' },
        ],
      },
    )
  if (
    name === 'mpp.BalanceError' ||
    /insufficient (funds|balance)|InsufficientBalance/i.test(message)
  )
    return Errors.from(
      'E_INSUFFICIENT_FUNDS',
      `The balance is too low for the payment. Add funds, then try again.`,
      {
        cause: error,
        cta: [{ command: 'tempo wallet fund', description: 'Add funds' }],
      },
    )
  if (name === 'mpp.ChainError') return Errors.from('E_PAYMENT', message)
  if (name.startsWith('Accounts.')) return error
  return Errors.from('E_PAYMENT', `The payment failed: ${message}`)
}

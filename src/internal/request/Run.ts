/**
 * Runs `tempo request`: sends the request, writes a free response as curl does, and pays a 402
 * offer within the spending cap, or, with `--dry-run`, shows the offer and its cost without paying.
 * The paid request reuses the first 402 response, so a payment adds no round trip.
 * @module
 */
import * as Config from '../Config.ts'
import * as Context from '../Context.ts'
import * as Errors from '../Errors.ts'
import * as Rpc from '../Rpc.ts'
import * as Tokens from '../Tokens.ts'
import * as Flags from './Flags.ts'
import * as Offers from './Offers.ts'
import * as Output from './Output.ts'
import * as Pay from './Pay.ts'

/** Runs the request of `url` with `options`. */
export async function execute(options: execute.Options) {
  const { flags } = options
  // The payer's first request receives the 402 response that the CLI already holds.
  let replay: Response | undefined
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const held = replay
    replay = undefined
    if (held) return held
    return globalThis.fetch(input, init)
  }
  const context = Context.from(options.command, { mpp: { fetch } })
  const env = context.env
  const started = Date.now()
  const plan = await Flags.plan(options.url, flags)
  const target: Output.Target = {
    file: flags.output ?? (flags.remoteName ? Output.remoteName(plan.url) : undefined),
    stdout: process.stdout,
  }
  const quiet = flags.silent || options.structured
  const log = (line: string) => {
    if (!quiet) process.stderr.write(`${line}\n`)
  }
  if (flags.verbose) process.stderr.write(`> ${plan.init.method} ${plan.url}\n`)

  const first = await send(plan.url, plan.init)
  if (flags.verbose) process.stderr.write(`< HTTP ${first.status}\n`)

  if (first.status !== 402) {
    if (flags.dryRun) {
      await first.body?.cancel().catch(() => undefined)
      const safe =
        plan.init.method === 'GET' || plan.init.method === 'HEAD' || plan.init.method === 'OPTIONS'
      return Output.write(
        target,
        `${JSON.stringify(
          {
            paymentRequired: false,
            status: first.status,
            ...(safe
              ? {}
              : {
                  warning: `The server received the ${plan.init.method} request, which may have side effects.`,
                }),
          },
          null,
          2,
        )}\n`,
      )
    }
    return deliver({ flags, plan, response: first, started, target })
  }

  const offers = await Offers.parse(first)
  const network = context.network
  const token = flags.mach
    ? await Tokens.machAddress(network.chainId).then((address) => {
        if (!address) throw Errors.usage(`MACH has no deployment on ${network.name}.`)
        return address
      })
    : flags.paymentToken
      ? (await Tokens.resolve(network, flags.paymentToken)).address
      : undefined
  const offer = Offers.select(offers, {
    chainId: network.chainId,
    intent: flags.paymentIntent,
    network: network.name,
    token,
  })
  const cap = Flags.maxSpend({ env, flag: flags.maxSpend, saved: Config.read({ env }).maxSpend })
  const capRaw = Tokens.parse(cap.value)
  const amount = Offers.amount(offer)
  const origin = new URL(plan.url).origin
  const privateKey = flags.privateKey
    ? { source: 'flag' as const, value: flags.privateKey }
    : env.TEMPO_PRIVATE_KEY
      ? { source: 'env' as const, value: env.TEMPO_PRIVATE_KEY }
      : undefined

  replay = first

  if (flags.dryRun) {
    const payer = await Pay.payer(context, { mpp: { fetch }, privateKey }).catch(() => undefined)
    const reused =
      offer.intent === 'session'
        ? Pay.reusable(env, { chainId: network.chainId, offer, origin, signer: payer?.signer })
        : undefined
    const suggested = Offers.suggestedDeposit(offer) ?? amount
    const deposit =
      offer.intent === 'session'
        ? reused
          ? 0n
          : suggested < capRaw
            ? suggested
            : capRaw
        : undefined
    const spend =
      offer.intent === 'session' ? (reused ? BigInt(reused.cumulative) + amount : amount) : amount
    const listed = (await Tokens.list(network.chainId)).find(
      (entry) => entry.address.toLowerCase() === Offers.token(offer),
    )
    const balance = payer
      ? await Rpc.balances(network, {
          account: payer.account,
          tokens: [{ address: Offers.token(offer), decimals: 6 }],
        })
          .then(([entry]) => Tokens.format(entry?.amount ?? 0n))
          .catch(() => null)
      : null
    const recurring = offer.intent === 'subscription'
    return Output.write(
      target,
      `${JSON.stringify(
        {
          amount: Tokens.format(amount),
          balance,
          chainId: network.chainId,
          deposit: deposit === undefined ? null : Tokens.format(deposit),
          intent: offer.intent,
          maxSpend: recurring && !cap.explicit ? null : cap.value,
          method: offer.method,
          network: network.name,
          paymentRequired: true,
          rawAmount: amount.toString(),
          recurring,
          session: offer.intent === 'session' ? (reused ? 'reuse' : 'open') : null,
          signer: payer
            ? { account: payer.account, address: payer.signer, source: payer.source }
            : { account: null, address: null, source: privateKey?.source ?? 'key' },
          symbol: listed?.symbol ?? null,
          token: Offers.token(offer),
          withinBudget: recurring && !cap.explicit ? null : spend <= capRaw,
        },
        null,
        2,
      )}\n`,
    )
  }

  if (offer.intent === 'subscription')
    throw Errors.from(
      'E_PAYMENT',
      cap.explicit
        ? 'The server offers a subscription, which renews each period, so --max-spend does not bound it. Approve it in a browser on the service.'
        : "The server offers a subscription. Tempo ID approves a subscription only in a browser, so tempo request cannot pay it. Subscribe on the service's page.",
    )
  if (amount > capRaw)
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The ${offer.intent} costs ${Tokens.format(amount)}, more than the spending cap of ${cap.value}. To allow it, run the command again with --max-spend ${Tokens.format(amount)}.`,
      {
        cta: [
          {
            command: `tempo request --max-spend ${Tokens.format(amount)} ${plan.url}`,
            description: `Allow a payment of ${Tokens.format(amount)}`,
          },
        ],
      },
    )

  const payer = await Pay.payer(context, {
    limit: { amount: cap.value, token: Offers.token(offer) },
    mpp: { fetch },
    privateKey,
  })
  log(`Paying ${Tokens.format(amount)} for a ${offer.intent} at ${origin}`)

  if (offer.intent === 'charge') {
    const response = await Pay.charge(payer, {
      init: plan.init,
      maxSpend: cap.value,
      offer,
      url: plan.url,
    })
    const receipt = response.ok ? await Pay.receipt(response) : undefined
    const payment = receipt
      ? {
          amount: Tokens.format(amount),
          chainId: network.chainId,
          intent: 'charge',
          network: network.name,
          payer: payer.account,
          token: Offers.token(offer),
          txHash: (receipt.reference as string | undefined) ?? null,
        }
      : undefined
    await deliver({ flags, paid: true, payer, payment, plan, response, started, target })
    if (payment)
      log(`Paid ${payment.amount} (charge)${payment.txHash ? ` in ${payment.txHash}` : ''}`)
    return
  }

  const reused = Pay.reusable(env, {
    chainId: network.chainId,
    offer,
    origin,
    signer: payer.signer,
  })
  if (reused && BigInt(reused.cumulative) + amount > capRaw)
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The session would spend ${Tokens.format(BigInt(reused.cumulative) + amount)} in total, more than the spending cap of ${cap.value}. Pass a higher --max-spend, or close the session.`,
      {
        cta: [
          {
            command: `tempo wallet sessions close ${reused.channelId}`,
            description: 'Close the session',
          },
        ],
      },
    )
  const manager = await Pay.session(payer, {
    env,
    fetch,
    maxDeposit: cap.value,
    network,
    url: plan.url,
  })
  const session = reused ? 'reuse' : 'open'
  // A private key's access key lives for this run only, so no later run can pay on or close its
  // channel. The run closes the channel through the service, which returns the unspent deposit.
  const settle = async () => {
    if (payer.source === 'key' || !manager.opened) return
    await manager.close().then(
      () => log('Closed the session, and returned the unspent deposit'),
      (error: unknown) => log(`Warning: the session stays open: ${(error as Error).message}`),
    )
  }

  if (flags.sse || flags.sseJson) {
    const events = await manager.sse(plan.url, plan.init as never).catch((error: unknown) => {
      throw Pay.refusal(error)
    })
    const lines = flags.sseJson ? Output.dataJson(events) : passthrough(events)
    await Output.stream(target, lines)
    log(`Paid ${Tokens.format(manager.cumulative)} in total on session ${manager.channelId ?? ''}`)
    return settle()
  }

  const response = (await manager.fetch(plan.url, plan.init).catch((error: unknown) => {
    throw Pay.refusal(error)
  })) as Response & { receipt?: Record<string, unknown> | null }
  const payment = response.ok
    ? {
        amount: Tokens.format(amount),
        chainId: network.chainId,
        channelId: manager.channelId ?? null,
        cumulative: Tokens.format(manager.cumulative),
        intent: 'session',
        network: network.name,
        payer: payer.account,
        session,
        token: Offers.token(offer),
      }
    : undefined
  try {
    await deliver({ flags, paid: true, payer, payment, plan, response, started, target })
    if (payment)
      log(
        `Paid ${payment.amount} on session ${payment.channelId} (${session}), ${payment.cumulative} in total`,
      )
  } finally {
    await settle()
  }
}

export declare namespace execute {
  type Options = {
    /** The command's context, as incur passes it to `run`. */
    command: Parameters<typeof Context.from>[0]
    flags: Flags.Options
    /** Whether the user passed `--format`, which keeps stderr free of the receipt. */
    structured: boolean
    url: string
  }
}

/** Yields each event's data of a paid stream as it arrived, one event to a line. */
async function* passthrough(events: AsyncIterable<string>) {
  for await (const data of events) yield `data: ${data}\n\n`
}

/**
 * Sends a request.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when the request fails or times out.
 */
async function send(url: string, init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (error) {
    const reason =
      (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message
    const timeout = (error as Error).name === 'TimeoutError'
    throw Errors.from(
      'E_NETWORK',
      `The ${timeout ? 'request timed out' : `request to ${url} failed: ${reason}`}. Check the URL and the network.`,
      {
        cause: error,
      },
    )
  }
}

/**
 * Writes the response as curl does: the body, the headers of `-i`, `-D`, and `--write-meta`.
 *
 * @throws {Errors.CliError} With `E_PAYMENT` when the server refuses the credential with 402,
 *   `E_HTTP` after the body for another status of 400 or more, and `E_PAYMENT_OUTCOME_UNKNOWN` when
 *   a paid request fails after the server took the credential.
 */
async function deliver(options: {
  flags: Flags.Options
  paid?: boolean | undefined
  payer?: Pay.Payer | undefined
  payment?: Record<string, unknown> | undefined
  plan: Flags.Plan
  response: Response
  started: number
  target: Output.Target
}) {
  const { flags, response, target } = options
  // A 402 to the paid request is the server's refusal of the credential, before it settles anything.
  if (options.paid && response.status === 402) {
    const text = await response.text()
    const detail = (() => {
      try {
        return (JSON.parse(text) as { detail?: string }).detail
      } catch {
        return undefined
      }
    })()
    throw Errors.from(
      'E_PAYMENT',
      `The server refused the payment: ${detail ?? (text.slice(0, 200) || 'HTTP 402')}`,
    )
  }
  const headers = flags.include || flags.head ? Output.headerText(response) : ''
  if (flags.dumpHeader)
    await Output.write(
      { file: flags.dumpHeader, stdout: process.stdout },
      Output.headerText(response),
    )
  if (flags.writeMeta)
    await Output.meta(flags.writeMeta, {
      elapsedMs: Date.now() - options.started,
      payment: options.payment,
      response,
      signer:
        options.paid && options.payer && options.payer.source !== 'key'
          ? { address: options.payer.account, source: options.payer.source }
          : undefined,
      url: options.plan.url,
    })

  if (flags.head) {
    await response.body?.cancel().catch(() => undefined)
    await Output.write(target, headers)
  } else if (flags.sseJson && response.ok)
    await Output.stream(target, Output.sseJson(Output.body(response)), headers)
  else if (flags.stream || flags.sse) await Output.stream(target, Output.body(response), headers)
  else {
    const body = new Uint8Array(await response.arrayBuffer())
    await Output.write(target, headers ? Buffer.concat([Buffer.from(headers), body]) : body)
  }

  if (response.status >= 400) {
    if (options.paid)
      throw Errors.from(
        'E_PAYMENT_OUTCOME_UNKNOWN',
        `The paid request returned HTTP ${response.status}. The payment may have completed. Check with the service before you try again.`,
      )
    throw Errors.from('E_HTTP', `The server returned HTTP ${response.status}.`)
  }
}

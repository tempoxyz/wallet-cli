/**
 * Runs `tempo request`: sends the request, writes a free response as curl does, and pays a 402
 * offer within the spending cap, or, with `--dry-run`, shows the offer and its cost without paying.
 * The paid request reuses the first 402 response, so a payment adds no round trip.
 * @module
 */
import * as Chains from '../Chains.ts'
import * as Config from '../Config.ts'
import * as Context from '../Context.ts'
import * as Errors from '../Errors.ts'
import * as Network from '../Network.ts'
import * as Process from '../Process.ts'
import * as RemotePayer from '../RemotePayer.ts'
import * as Rpc from '../Rpc.ts'
import * as Sessions from '../Sessions.ts'
import * as Tokens from '../Tokens.ts'
import * as Evm from './Evm.ts'
import * as Fetch from './Fetch.ts'
import * as Flags from './Flags.ts'
import * as Offers from './Offers.ts'
import * as Output from './Output.ts'
import * as Pay from './Pay.ts'

/** Whether `init` carries a payment credential, in either header that mppx sends it in. */
function paid(init: RequestInit | undefined) {
  const headers = new Headers(init?.headers)
  return (
    /^payment /i.test(headers.get('authorization') ?? '') || headers.has('payment-authorization')
  )
}

/**
 * Returns `init` for a request that carries a credential: in `Authorization` or
 * `Payment-Authorization` for MPP, or in `PAYMENT-SIGNATURE` for x402. Bun's fetch sends a GET
 * again when a reused connection closes before the response. A new connection for each credential
 * makes sure that a dropped connection never sends the credential a second time.
 */
function once(init: RequestInit | undefined): RequestInit {
  const credential = paid(init) || new Headers(init?.headers).has('payment-signature')
  return credential ? { ...init, keepalive: false } : (init ?? {})
}

/** Runs the request of `url` with `options`. */
export async function execute(options: execute.Options) {
  const { flags } = options
  // The payer's first request receives the 402 response that the CLI already holds.
  let replay: Response | undefined
  // The offer that the CLI selected. The payer sees only its challenges, so it pays no other offer.
  let selected: Offers.Offer | undefined
  // The first response to a paid request, which a paid stream's headers and metadata come from.
  let paidResponse: Response | undefined
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const held = replay
    replay = undefined
    const response = await (async () => {
      if (held) return held
      // The session manager can probe again to replace a failed channel. The service may
      // still settle the first voucher. Only signed channel operations can follow the replay.
      if (selected?.intent === 'session' && !paid(init))
        throw Errors.from(
          'E_PAYMENT_OUTCOME_UNKNOWN',
          'The session payment may have completed. Check with the service before you try again.',
        )
      // A paid request carries a credential, which stays on the origin that asked for it.
      if (typeof input === 'string' || input instanceof URL)
        return (
          await Fetch.send(input.toString(), {
            follow: Boolean(flags.location),
            init: once(init),
            sameOriginOnly: true,
          }).catch((error: unknown) => {
            // The server can settle a credential that it received, although no response came, so
            // no failure of a paid request is safe to retry.
            if (!paid(init)) throw error
            throw Errors.from(
              'E_PAYMENT_OUTCOME_UNKNOWN',
              `The paid request failed after the CLI sent the payment: ${(error as Error).message} The service can still settle it, so check with ${new URL(input.toString()).origin} before a retry.`,
            )
          })
        ).response
      return globalThis.fetch(input, { ...once(init), redirect: 'manual' })
    })()
    // mppx reads an event stream by its content type, so a later stream response replaces an
    // earlier paid response that the SDK did not stream.
    if (response.status !== 402 && paid(init)) {
      const stream = /^text\/event-stream/i.test(response.headers.get('content-type') ?? '')
      if (stream || !paidResponse) paidResponse = response
    }
    return selected ? Offers.only(response, selected) : response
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

  const sent = await Fetch.send(plan.url, { follow: Boolean(flags.location), init: plan.init })
  const first = sent.response
  // The URL that answered, after any redirects of `-L`, and the request that reached it. A payment
  // sends that request to that URL, never the headers or the body that a redirect dropped.
  const url = sent.url
  const { redirect: _redirect, ...init } = sent.init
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

  if (sent.crossOrigin && !flags.allowCrossOriginPayment && !flags.dryRun) {
    await first.body?.cancel().catch(() => undefined)
    throw Errors.from(
      'E_PAYMENT',
      `${plan.url} redirected to ${new URL(url).origin}, another origin, which asks for a payment. To pay it, run the command again with --allow-cross-origin-payment.`,
      {
        cta: [
          {
            command: `tempo request --allow-cross-origin-payment -L ${Process.quote(plan.url)}`,
            description: `Pay ${new URL(url).origin}`,
          },
        ],
      },
    )
  }

  const offers = await Offers.parse(first)
  const network = context.network
  const evm = await Evm.parse(first, {
    destinations: await Chains.destinations(env, { chainId: network.chainId }),
  })
  const pinned = Boolean(flags.mach || flags.paymentToken || flags.paymentIntent !== 'auto')
  // A Tempo offer pays from the Tempo Account itself, so the CLI prefers it unless a flag names an EVM chain.
  const offerEvm = (() => {
    const named = flags.paymentNetwork
    if (named === 'tempo') return undefined
    if (named) {
      if (pinned)
        throw Errors.usage(
          `--payment-network ${named} pays a one-time USDC charge, so it takes no --mach, --payment-token, or --payment-intent.`,
        )
      const found = evm.offers.find((offer) => Chains.names(offer.destination, named))
      if (found) return found
      throw Errors.from(
        'E_PAYMENT',
        `The server offers no payment on ${named}${evm.refused.length > 0 ? `: ${evm.refused.join('; ')}` : ''}.`,
      )
    }
    if (offers.tempo.length > 0 || pinned) return undefined
    if (evm.offers[0]) return evm.offers[0]
    if (evm.refused.length > 0)
      throw Errors.from(
        'E_PAYMENT',
        `The server offers no payment that tempo request pays: ${evm.refused.join('; ')}.`,
      )
    return undefined
  })()
  if (offerEvm) return payEvm(offerEvm)

  const token = flags.mach
    ? await Tokens.machAddress(network.chainId).then((address) => {
        if (!address) throw Errors.usage(`MACH has no deployment on ${network.name}.`)
        return address
      })
    : flags.paymentToken
      ? (await Tokens.resolve(network, flags.paymentToken)).address
      : undefined
  const listed = await Tokens.list(network.chainId)
  const privateKey = flags.privateKey
    ? { source: 'flag' as const, value: flags.privateKey }
    : env.TEMPO_PRIVATE_KEY
      ? { source: 'env' as const, value: env.TEMPO_PRIVATE_KEY }
      : undefined
  // Without a login, the unsecured wallet pays, which opens no channel. A session that ended fails
  // at the payer.
  const sessions =
    flags.paymentIntent !== 'auto' ||
    Boolean(privateKey) ||
    (await Context.optional(context).then(
      (current) => Boolean(current),
      () => true,
    ))
  const offer = Offers.select(offers, {
    allowed: listed
      .filter((entry) => entry.currency === 'USD' || entry.symbol === 'MACH')
      .map((entry) => entry.address),
    chainId: network.chainId,
    intent: flags.paymentIntent,
    network: network.name,
    sessions,
    token,
  })
  selected = offer
  const cap = Flags.maxSpend({ env, flag: flags.maxSpend, saved: Config.read({ env }).maxSpend })
  const capRaw = Tokens.parse(cap.value)
  const amount = Offers.amount(offer)
  const origin = new URL(url).origin

  replay = first

  if (flags.dryRun) {
    const payer = await Pay.payer(context, { create: false, mpp: { fetch }, privateKey }).catch(
      () => undefined,
    )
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
    const symbol = listed.find(
      (entry) => entry.address.toLowerCase() === Offers.token(offer),
    )?.symbol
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
          symbol: symbol ?? null,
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
    )

  // A free charge signs a proof for the challenge's realm, so only the realm's own origin may ask.
  if (offer.intent === 'charge' && amount === 0n) {
    const target = new URL(url)
    const owns =
      target.protocol === 'https:' &&
      target.port === '' &&
      /^[!-~]+$/.test(offer.realm) &&
      target.hostname === offer.realm.toLowerCase()
    if (!owns && !flags.trustProofRealm.includes(offer.realm))
      throw Errors.from(
        'E_PAYMENT',
        `${target.origin} asks for a proof for the realm "${offer.realm}", which it does not own. If it serves that realm, run the command again with --trust-proof-realm ${offer.realm}.`,
      )
  }

  const payer = await Pay.payer(context, {
    limit: { amount: cap.value, token: Offers.token(offer) },
    mpp: { fetch },
    privateKey,
  })
  log(`Paying ${Tokens.format(amount)} for a ${offer.intent} at ${origin}`)

  if (offer.intent === 'charge') {
    const response = await Pay.charge(payer, {
      init: init,
      maxSpend: cap.value,
      offer,
      url,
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
          // The merchant writes the receipt, so only a value shaped as a transaction hash counts.
          txHash:
            typeof receipt.reference === 'string' && /^0x[0-9a-fA-F]{64}$/.test(receipt.reference)
              ? receipt.reference
              : null,
        }
      : undefined
    await deliver({
      flags,
      free: amount === 0n,
      paid: true,
      payer,
      payment,
      plan,
      response,
      started,
      target,
    })
    if (payment)
      log(`Paid ${payment.amount} (charge)${payment.txHash ? ` in ${payment.txHash}` : ''}`)
    return
  }

  // One run at a time pays on the sessions of an origin, so no two sign vouchers on one channel.
  const release = Sessions.lock(env, { origin })
  try {
    await paySession()
  } finally {
    release()
  }

  /**
   * Pays the EVM offer `offer` with the remote payer, or with the private key, which is an account
   * on every chain. The payer must hold the USDC already.
   */
  async function payEvm(offer: Evm.Offer) {
    const { destination } = offer
    // Stops the payment once --timeout expires, before the CLI signs or sends a credential.
    const timedOut = (bridged: boolean) => {
      if (init.signal?.aborted)
        throw Errors.from(
          'E_NETWORK',
          bridged
            ? 'The request timed out after the bridge delivered, so the CLI paid nothing. Send the same request again, and it pays from the bridged USDC.'
            : 'The request timed out before the payment. Nothing moved.',
          { retryable: true },
        )
    }
    const cap = Flags.maxSpend({ env, flag: flags.maxSpend, saved: Config.read({ env }).maxSpend })
    const key = flags.privateKey ?? env.TEMPO_PRIVATE_KEY
    const payer = async (create: boolean) => {
      if (key) {
        const value = (
          key.trim().startsWith('0x') ? key.trim() : `0x${key.trim()}`
        ) as `0x${string}`
        if (!/^0x[0-9a-fA-F]{64}$/.test(value))
          throw Errors.usage(
            'The private key is no 32-byte hex value. Pass 64 hex characters, with or without 0x.',
          )
        const { privateKeyToAccount } = await import('viem/accounts')
        const account = privateKeyToAccount(value)
        return {
          account,
          address: account.address,
          source: flags.privateKey ? 'flag' : 'env',
        } as const
      }
      const holder = await Context.holder(context, { create })
      const store = (await context.accounts()).config.store as Parameters<
        typeof RemotePayer.load
      >[0]
      const options = { account: holder.account, env }
      const found = create
        ? await RemotePayer.ensure(store, options)
        : await RemotePayer.load(store, options)
      return found ? ({ ...found, source: 'wallet' } as const) : undefined
    }
    const usdc = (value: bigint) => Tokens.format(value)

    if (flags.dryRun) {
      const found = await payer(false).catch(() => undefined)
      const held = found
        ? await Chains.balance(destination, { owner: found.address }).catch(() => undefined)
        : 0n
      return Output.write(
        target,
        `${JSON.stringify(
          {
            amount: usdc(offer.amount),
            balance: held === undefined ? null : usdc(held),
            chainId: destination.chainId,
            deposit: null,
            intent: 'charge',
            maxSpend: cap.value,
            method: offer.kind === 'x402' ? 'x402' : 'evm',
            network: destination.name,
            paymentRequired: true,
            rawAmount: offer.amount.toString(),
            recurring: false,
            session: null,
            signer: {
              account: null,
              address: found?.address ?? null,
              source: found?.source ?? (key ? (flags.privateKey ? 'flag' : 'env') : 'wallet'),
            },
            symbol: 'USDC',
            token: destination.usdc.address.toLowerCase(),
            withinBudget: offer.amount <= Tokens.parse(cap.value),
          },
          null,
          2,
        )}\n`,
      )
    }

    if (offer.amount > Tokens.parse(cap.value))
      throw Errors.from(
        'E_LIMIT_EXCEEDED',
        `The charge costs ${usdc(offer.amount)} USDC on ${destination.name}, more than the spending cap of ${cap.value}. To allow it, run the command again with --max-spend ${usdc(offer.amount)}.`,
      )

    const found = (await payer(true))!
    const held = await Chains.balance(destination, { owner: found.address }).catch(
      (error: unknown) => {
        throw Errors.from(
          'E_NETWORK',
          `The CLI could not read the balance on ${destination.name}: ${(error as Error).message.split('\n')[0]}`,
          { retryable: true },
        )
      },
    )
    const config = Config.read({ env })
    const mode =
      flags.funding ?? Config.parse('funding', Config.effective('funding', { config, env }).value)
    if (held < offer.amount && mode !== 'auto') {
      const Bridge = await import('../Bridge.ts')
      const limit = Bridge.limit({ flag: flags.maxFundingSpend, maxSpend: cap.value })
      const slippage = Bridge.slippage(flags.maxSlippageBps)
      throw Errors.from(
        'E_INSUFFICIENT_FUNDS',
        `The ${found.source === 'wallet' ? 'remote payer' : 'private key'} ${found.address} holds ${usdc(held)} USDC on ${destination.name}, less than the ${usdc(offer.amount)} USDC of the payment. Send USDC on ${destination.name} to ${found.address}, then try again, or run the command again with --funding auto.`,
        {
          cta: [
            {
              command: `tempo request --funding auto --max-spend ${cap.value} --max-funding-spend ${usdc(limit)} --max-slippage-bps ${slippage} --payment-network ${Process.quote(destination.name)} ${Process.quote(url)}`,
              description: 'Bridge the USDC from Tempo',
            },
          ],
        },
      )
    }
    // The request that the payment pays for. Its fingerprint keys the attempt of its bridge.
    const request = {
      body: typeof init.body === 'string' ? init.body : JSON.stringify(flags.form ?? null),
      method: init.method ?? 'GET',
      url: plan.url,
    }
    // An earlier bridge that can still deliver counts on part of the USDC that the payer holds.
    const earlier =
      held >= offer.amount
        ? await (
            await import('../Bridge.ts')
          ).reconcile(env, {
            chainId: destination.chainId,
            network,
            payer: found.address,
            request,
            spend: { amount: offer.amount, held },
          })
        : undefined
    const funding =
      held < offer.amount
        ? await (async () => {
            // A bridge costs fees, so the offer must be one that mppx signs before any funds move.
            await Evm.sign(found.account, { offer })
            timedOut(false)
            const Bridge = await import('../Bridge.ts')
            const tempo = await (async () => {
              if (found.source === 'wallet') {
                const signer = await Context.signer(context)
                const Transfer = await import('../Transfer.ts')
                return { client: await Transfer.client(context, signer), source: signer.account }
              }
              // A private key is a Tempo account too, which spends its own tokens.
              const [{ createClient, http }, base] = await Promise.all([
                import('viem'),
                Rpc.client(network),
              ])
              return {
                client: createClient({
                  account: found.account,
                  chain: base.chain,
                  transport: http(network.rpcUrl),
                }),
                source: found.address,
              }
            })()
            return Bridge.fund(tempo.client as never, {
              amount: offer.amount,
              deadline: offer.challenge.expires ? Date.parse(offer.challenge.expires) : undefined,
              destination,
              env,
              limit: Bridge.limit({ flag: flags.maxFundingSpend, maxSpend: cap.value }),
              log,
              network,
              payer: found.address,
              request,
              signal: init.signal ?? undefined,
              slippage: Bridge.slippage(flags.maxSlippageBps),
              source: tempo.source,
            })
          })()
        : undefined

    // The attempt keeps the bridged USDC for a rerun of the same request.
    timedOut(funding !== undefined)
    log(`Paying ${usdc(offer.amount)} USDC on ${destination.name} at ${new URL(url).origin}`)
    const response = await Evm.pay(found.account, {
      // Only dispatch can give the service a signed payment. A failed signature leaves the attempt.
      fetch: (input, init) =>
        fetch(input, init).finally(() => {
          funding?.settled()
          earlier?.settled()
        }),
      init,
      offer,
      url,
    })
    const payment = response.ok
      ? {
          amount: usdc(offer.amount),
          chainId: destination.chainId,
          intent: 'charge',
          network: destination.name,
          payer: found.address,
          token: destination.usdc.address.toLowerCase(),
          txHash: await Evm.receipt(response),
        }
      : undefined
    await deliver({ flags, paid: true, payment, plan, response, started, target })
    if (payment)
      log(
        `Paid ${payment.amount} USDC on ${destination.name}${payment.txHash ? ` in ${payment.txHash}` : ''}`,
      )
  }

  async function paySession() {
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
              command: Network.command(network, `tempo wallet sessions close ${reused.channelId}`),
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
      url,
    })
    const session = reused ? 'reuse' : 'open'
    // A private key's access key lives for this run only, so no later run can pay on or close its
    // channel. The run closes the channel through the service, which returns the unspent deposit.
    // The record stays until the chain shows the channel finalized, so `sessions close` can recover it.
    const settle = async () => {
      if (payer.source === 'key' || !manager.opened) return
      const record = Sessions.list(env, { chainId: network.chainId }).find(
        (entry) => entry.channelId.toLowerCase() === manager.channelId?.toLowerCase(),
      )
      try {
        await manager.close()
        const [state] = record ? (await Sessions.onChain(network, [record])).states : []
        if (!record || !state?.finalized) {
          log(
            'Warning: the service accepted the close, but the chain does not show it yet. Run `tempo wallet sessions sync` later to confirm it.',
          )
          return
        }
        Sessions.remove(env, record)
        log('Closed the session, and returned the unspent deposit')
      } catch (error) {
        log(`Warning: the session stays open: ${(error as Error).message}`)
      }
    }

    try {
      if (flags.sse || flags.sseJson) {
        const events = await manager.sse(url, init as never).catch((error: unknown) => {
          throw Pay.refusal(error)
        })
        const lines = flags.sseJson ? Output.dataJson(events) : passthrough(events)
        const response = paidResponse
        // The service holds a signed voucher here, so a failed write leaves the payment unknown.
        if (response && flags.dumpHeader) {
          const file = flags.dumpHeader
          await unknownOnFailure(() =>
            Output.write({ file, stdout: process.stdout }, Output.headerText(response)),
          )
        }
        await unknownOnFailure(() =>
          Output.stream(
            target,
            lines,
            response && flags.include ? Output.headerText(response) : '',
          ),
        )
        if (response && flags.writeMeta) {
          const file = flags.writeMeta
          await unknownOnFailure(() =>
            Output.meta(file, {
              elapsedMs: Date.now() - started,
              payment: {
                amount: Tokens.format(manager.cumulative),
                chainId: network.chainId,
                channelId: manager.channelId ?? null,
                intent: 'session',
                network: network.name,
                payer: payer.account,
                session,
                token: Offers.token(offer),
              },
              response,
              signer:
                payer.source !== 'key'
                  ? { address: payer.account, source: payer.source }
                  : undefined,
              url: plan.url,
            }),
          )
        }
        log(
          `Paid ${Tokens.format(manager.cumulative)} in total on session ${manager.channelId ?? ''}`,
        )
        return
      }

      const response = (await manager.fetch(url, init).catch((error: unknown) => {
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
      await deliver({ flags, paid: true, payer, payment, plan, response, started, target })
      if (payment)
        log(
          `Paid ${payment.amount} on session ${payment.channelId} (${session}), ${payment.cumulative} in total`,
        )
    } finally {
      await settle()
    }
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
 * Writes the response as curl does: the body, the headers of `-i`, `-D`, and `--write-meta`.
 *
 * @throws {Errors.CliError} With `E_PAYMENT` when the server refuses the credential with 402,
 *   `E_HTTP` after the body for another status of 400 or more, and `E_PAYMENT_OUTCOME_UNKNOWN` when
 *   a paid request fails after the server took the credential.
 */
/**
 * Runs `fn`, which reads or writes the response of a paid request. The service may have settled the
 * payment already, so a failure reports an unknown outcome.
 *
 * @throws {Errors.CliError} With `E_PAYMENT_OUTCOME_UNKNOWN`, when `fn` fails.
 */
async function unknownOnFailure(fn: () => Promise<void>) {
  await fn().catch((error: unknown) => {
    throw Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      `The response of the paid request failed: ${(error as Error).message} The payment may have completed. Check with the service before you try again.`,
    )
  })
}

async function deliver(options: {
  flags: Flags.Options
  /** Whether the paid request carried only a zero-amount proof, which moves no funds. */
  free?: boolean | undefined
  paid?: boolean | undefined
  payer?: Pay.Payer | undefined
  payment?: Record<string, unknown> | undefined
  plan: Flags.Plan
  response: Response
  started: number
  target: Output.Target
}) {
  const { flags, response, target } = options
  // A 402 to the paid request refuses the credential. The server can still hold a signed payment and
  // settle it, so only the refusal of a zero-amount proof is certain to have moved nothing.
  if (options.paid && response.status === 402) {
    const text = await response.text()
    const detail = (() => {
      try {
        return (JSON.parse(text) as { detail?: string }).detail
      } catch {
        return undefined
      }
    })()
    const reason = detail ?? (text.slice(0, 200) || 'HTTP 402')
    if (options.free) throw Errors.from('E_PAYMENT', `The server refused the payment: ${reason}`)
    throw Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      `The server refused the payment: ${reason} It received a signed payment, which it can still settle, so check with the service before a retry.`,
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

  const write = async () => {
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
  }
  await (options.paid && !options.free ? unknownOnFailure(write) : write())

  if (response.status >= 400) {
    if (options.paid)
      throw Errors.from(
        'E_PAYMENT_OUTCOME_UNKNOWN',
        `The paid request returned HTTP ${response.status}. The payment may have completed. Check with the service before you try again.`,
      )
    throw Errors.from('E_HTTP', `The server returned HTTP ${response.status}.`)
  }
}

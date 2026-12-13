/**
 * Pays a captured MPP challenge in MACH without a request, for `tempo wallet transfer --mach`. The
 * CLI broadcasts the transfer itself (`push` mode), so the result names the transaction's hash.
 * @module
 */
import * as Fs from 'node:fs/promises'

import * as Config from '../Config.ts'
import * as Context from '../Context.ts'
import * as Errors from '../Errors.ts'
import * as Globals from '../Globals.ts'
import * as Network from '../Network.ts'
import * as Process from '../Process.ts'
import * as Tokens from '../Tokens.ts'
import * as Flags from './Flags.ts'
import * as Offers from './Offers.ts'
import * as Pay from './Pay.ts'

/**
 * Pays the MACH charge of `options.challenge`, a `WWW-Authenticate` value or a captured response
 * that holds one. With `dryRun`, it shows the charge without paying.
 *
 * @throws {Errors.CliError} With `E_USAGE` without one challenge, a spending cap, or a MACH deployment, `E_PAYMENT`
 *   for a challenge without a MACH charge, `E_LIMIT_EXCEEDED` above the cap, and
 *   `E_PAYMENT_OUTCOME_UNKNOWN` when the transfer may have settled without a hash.
 */
export async function pay(
  command: Parameters<typeof Context.from>[0],
  options: pay.Options,
): Promise<pay.ReturnType> {
  if (options.challenge !== undefined && options.file !== undefined)
    throw Errors.usage('Pass one of --mpp-challenge and --mpp-challenge-file.')
  const input =
    options.challenge ??
    (options.file !== undefined ? await Fs.readFile(options.file, 'utf8') : undefined)
  if (!input)
    throw Errors.usage('MACH pays an MPP challenge. Pass --mpp-challenge or --mpp-challenge-file.')
  const header =
    input
      .trim()
      .split(/\r?\n/)
      .find((line) => /^www-authenticate:/i.test(line))
      ?.replace(/^www-authenticate:\s*/i, '') ?? input.trim()
  const challenge = (header: string) =>
    new Response(null, { headers: { 'www-authenticate': header }, status: 402 })

  // The payer's request receives the challenge, and its paid retry hands over the credential.
  let credential: string | undefined
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const authorization = new Headers(init?.headers).get('authorization')
    if (!authorization) return challenge(selected)
    credential = authorization
    return new Response(null, { status: 204 })
  }
  const context = Context.from(command, { mpp: { fetch } })
  const { env, network } = context

  const mach = await Tokens.machAddress(network.chainId)
  if (!mach) throw Errors.usage(`MACH has no deployment on ${network.name}.`)
  const offer = Offers.select(await Offers.parse(challenge(header)), {
    allowed: [mach],
    chainId: network.chainId,
    intent: 'charge',
    network: network.name,
    token: mach,
  })
  const { Challenge } = await import('mppx')
  const selected = Challenge.serialize(offer)
  const amount = Offers.amount(offer)
  if (amount === 0n) throw Errors.from('E_PAYMENT', 'MACH pays no zero-amount proof challenge.')
  const cap = Flags.maxSpend({
    env,
    flag: options.maxSpend,
    saved: Config.read({ env }).maxSpend,
  })
  // The challenge alone picks where the funds go, so the preview and the confirmation name each
  // recipient, the split recipients included.
  const request = offer.request as {
    methodDetails?: { splits?: readonly { recipient?: unknown }[] | undefined } | undefined
    recipient?: unknown
  }
  const named = [
    request.recipient,
    ...(request.methodDetails?.splits ?? []).map((split) => split?.recipient),
  ]
  // The prompt prints each recipient, so a recipient that is no address, such as text with terminal
  // escape sequences, stops the payment.
  if (
    !named.every(
      (recipient) => typeof recipient === 'string' && /^0x[0-9a-fA-F]{40}$/.test(recipient),
    )
  )
    throw Errors.from(
      'E_PAYMENT',
      'The MACH charge names a recipient that is no address, so the CLI does not pay it. Check the challenge with its provider.',
    )
  const recipients = named as string[]
  const output = {
    amount: Tokens.format(amount),
    chainId: network.chainId,
    challengeId: offer.id,
    maxSpend: cap.explicit ? cap.value : null,
    network: network.name,
    rawAmount: amount.toString(),
    recipients,
    settlementCurrency: Offers.token(offer),
    token: 'MACH' as const,
  }
  const retry = Network.command(
    network,
    `tempo wallet transfer --mach --max-spend ${output.amount} --mpp-challenge ${Process.quote(selected)}`,
  )

  if (options.dryRun) return { ...output, dryRun: true, hash: null, wallet: null }

  if (!cap.explicit)
    throw Errors.usage('MACH needs a spending cap. Pass --max-spend, or set TEMPO_MAX_SPEND.', {
      cta: [{ command: retry, description: `Pay ${output.amount} MACH` }],
    })
  if (amount > Tokens.parse(cap.value))
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The charge costs ${output.amount} MACH, more than the spending cap of ${cap.value}. To allow it, pass --max-spend ${output.amount}.`,
      { cta: [{ command: retry, description: `Allow a payment of ${output.amount} MACH` }] },
    )
  if (env[Globals.pinnedVariable] && env.TEMPO_PRIVATE_KEY)
    throw Errors.usage(
      'This MCP server signs only with its pinned access key. Unset TEMPO_PRIVATE_KEY and restart the server.',
    )

  await Process.confirm(
    `Pay ${output.amount} MACH to ${recipients.join(', ')} on ${network.name}?`,
    {
      yes: options.yes,
    },
  )

  const privateKey = env.TEMPO_PRIVATE_KEY
    ? { source: 'env' as const, value: env.TEMPO_PRIVATE_KEY }
    : undefined
  const payer = await Pay.payer(context, {
    limit: { amount: output.amount, token: Offers.token(offer) },
    mpp: { fetch },
    privateKey,
  })
  try {
    await Pay.charge(payer, {
      clientId: options.clientId,
      init: {},
      maxSpend: output.amount,
      mode: 'push',
      offer,
      // The challenge names no URL. Nothing reaches this host, since the payer's fetch answers.
      url: 'https://mpp.invalid/',
    })
  } catch (error) {
    // A refusal before the access key signs leaves nothing to check. Any other failure may follow a broadcast.
    if (
      error instanceof Errors.CliError &&
      ['E_INSUFFICIENT_FUNDS', 'E_LIMIT_EXCEEDED', 'E_USAGE'].includes(error.code)
    )
      throw error
    if (error instanceof Errors.CliError && error.code.startsWith('E_KEY')) throw error
    throw Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      `MACH settlement returned no result. Check challenge ${JSON.stringify(offer.id)} with the provider before you retry.`,
    )
  }

  const hash = await (async () => {
    if (!credential) return undefined
    const { Credential } = await import('mppx')
    const { payload } = Credential.deserialize<{ hash?: string; type?: string }>(credential)
    return payload.type === 'hash' && /^0x[0-9a-fA-F]{64}$/.test(payload.hash ?? '')
      ? (payload.hash as `0x${string}`)
      : undefined
  })()
  if (!hash)
    throw Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      'MACH settlement returned no transaction hash. Check with the provider before you retry.',
    )
  return { ...output, dryRun: false, hash, wallet: payer.account }
}

export declare namespace pay {
  type Options = {
    /** The `WWW-Authenticate` value, or a captured response with that header. */
    challenge?: string | undefined
    /** The app identifier whose fingerprint the transfer memo carries. */
    clientId?: string | undefined
    dryRun: boolean
    /** A file that holds the challenge, in place of `challenge`. */
    file?: string | undefined
    /** The spending cap, in MACH. Defaults to `TEMPO_MAX_SPEND`. */
    maxSpend?: string | undefined
    /** Whether `--yes` confirms the payment without a terminal. */
    yes?: boolean | undefined
  }
  type ReturnType = {
    amount: string
    chainId: number
    challengeId: string
    dryRun: boolean
    hash: `0x${string}` | null
    maxSpend: string | null
    network: string
    rawAmount: string
    recipients: string[]
    settlementCurrency: `0x${string}`
    token: 'MACH'
    wallet: `0x${string}` | null
  }
}

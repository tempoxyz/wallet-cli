/**
 * Swaps TIP-20 stablecoins on the stablecoin DEX, or buys MACH from its minter, which takes the
 * DEX's quote and swap calls. A swap quotes first, bounds the other side by the slippage, and sends
 * the `approve` and the swap in one transaction. The plan fills that transaction as the signing
 * access key sends it, so the node refuses it before the prompt and in `--dry-run`.
 * @module
 */
import * as Context from './Context.ts'
import * as Errors from './Errors.ts'
import * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'
import * as Tokens from './Tokens.ts'
import * as Transfer from './Transfer.ts'

/** The basis points of a whole. */
const scale = 10_000n

/**
 * Quotes a swap and returns its plan: the amounts, their bounds, the calls, and the client of the
 * signing access key that sends them.
 *
 * @throws {Errors.CliError} With `E_USAGE` for bad input, MACH as the input, MACH on a network
 *   without a minter, a pair without liquidity, or a call outside the scopes of the access key,
 *   `E_LIMIT_EXCEEDED` for a quote outside a reviewed bound or a spend above the limit of the
 *   access key, and `E_INSUFFICIENT_FUNDS` for a balance below the input and its fee.
 */
export async function plan(context: Context.Context, options: plan.Options) {
  const { network } = context
  // A preview signs nothing, so it creates no wallet.
  const signer = await Context.signer(context, { create: !options.dryRun })
  if (
    !Number.isSafeInteger(options.slippageBps) ||
    options.slippageBps < 0 ||
    options.slippageBps > 10_000
  )
    throw Errors.usage('--slippage-bps must be between 0 and 10000.')
  if (options.exactOut && options.minAmountOut !== undefined)
    throw Errors.usage(
      '--min-amount-out applies to an exact input. With --exact-out, pass --max-amount-in.',
    )
  if (!options.exactOut && options.maxAmountIn !== undefined)
    throw Errors.usage(
      '--max-amount-in applies to --exact-out. For an exact input, pass --min-amount-out.',
    )

  const mach = await Tokens.machAddress(network.chainId)
  const isMach = (value: string) =>
    value.toLowerCase() === 'mach' ||
    (mach !== undefined && value.toLowerCase() === mach.toLowerCase())
  if (isMach(options.tokenIn))
    throw Errors.usage(
      'MACH cannot be swapped out. Run `tempo request --mach` to pay for services with it.',
    )
  const minter = isMach(options.tokenOut) ? Tokens.machMinter(network.chainId) : undefined
  if (isMach(options.tokenOut) && (!mach || !minter))
    throw Errors.usage(`MACH has no minter on ${network.name}. Buy MACH on mainnet or testnet.`)

  const [tokenIn, tokenOut, rpc, client, { Actions, Addresses }, { readContract }] =
    await Promise.all([
      Tokens.resolve(network, options.tokenIn),
      minter
        ? ({ address: mach as `0x${string}`, decimals: 6, symbol: 'MACH' } satisfies Tokens.Token)
        : Tokens.resolve(network, options.tokenOut),
      Rpc.client(network),
      Transfer.client(context, signer),
      import('viem/tempo'),
      import('viem/actions'),
    ])
  if (tokenIn.address.toLowerCase() === tokenOut.address.toLowerCase())
    throw Errors.usage('The input and output tokens are the same. Pass two different tokens.')
  const feeToken = options.feeToken ? await Tokens.resolve(network, options.feeToken) : tokenIn
  const target = minter ?? Addresses.stablecoinDex
  const amount = Tokens.parse(
    options.amount,
    options.exactOut ? tokenOut.decimals : tokenIn.decimals,
  )
  const minOut =
    options.minAmountOut === undefined
      ? undefined
      : Tokens.parse(options.minAmountOut, tokenOut.decimals)
  const maxIn =
    options.maxAmountIn === undefined
      ? undefined
      : Tokens.parse(options.maxAmountIn, tokenIn.decimals)
  const pair = { tokenIn: tokenIn.address, tokenOut: tokenOut.address }
  const label = (token: Tokens.Token) => token.symbol ?? token.address

  const quoting = readContract(rpc, {
    ...(options.exactOut
      ? Actions.dex.getBuyQuote.call({ ...pair, amountOut: amount })
      : Actions.dex.getSellQuote.call({ ...pair, amountIn: amount })),
    address: target,
  } as never).then(
    (value: unknown) => ({ value: value as bigint }),
    (error: unknown) => ({ error }),
  )
  const feeFromInput = feeToken.address.toLowerCase() === tokenIn.address.toLowerCase()
  // An unsecured wallet's owner key signs with no access key, so no limit applies.
  const readLimits = async (): Promise<Rpc.AccessKeyState> =>
    signer.wallet
      ? { limited: false, published: true, remaining: [], revoked: false }
      : Rpc.accessKey(network, {
          account: signer.account,
          address: signer.address,
          rpc,
          tokens: feeFromInput ? [tokenIn.address] : [tokenIn.address, feeToken.address],
        })
  const readBalance = async () =>
    (await Rpc.balances(network, { account: signer.account, rpc, tokens: [tokenIn] }))[0]?.amount ??
    0n
  const [state, balance, quoted] = await Promise.all([readLimits(), readBalance(), quoting])
  const insufficient = (need: bigint, available = balance) =>
    Errors.from(
      'E_INSUFFICIENT_FUNDS',
      `The ${label(tokenIn)} balance is too low: the swap needs up to ${Tokens.format(need)}, and the balance is ${Tokens.format(available)}. Run \`tempo wallet fund\` to add funds.`,
      { cta: [{ command: 'fund', description: 'Add funds' }] },
    )
  // An exact input names its need before the quote, which fails for an amount above the liquidity.
  if (!options.exactOut && amount > balance) throw insufficient(amount)
  if ('error' in quoted) throw await normalize(quoted.error, { tokenIn, tokenOut })
  const quote = quoted.value

  if (minOut !== undefined && quote < minOut)
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The quote moved: ${options.amount} ${label(tokenIn)} now returns ${Tokens.format(quote)} ${label(tokenOut)}, below --min-amount-out. Run --dry-run again for a new quote.`,
    )
  if (maxIn !== undefined && quote > maxIn)
    throw Errors.from(
      'E_LIMIT_EXCEEDED',
      `The quote moved: ${options.amount} ${label(tokenOut)} now costs ${Tokens.format(quote)} ${label(tokenIn)}, above --max-amount-in. Run --dry-run again for a new quote.`,
    )

  const bps = BigInt(options.slippageBps)
  const slippageMaxIn = (quote * (scale + bps) + scale - 1n) / scale
  const slippageMinOut = (quote * (scale - bps)) / scale
  const amountIn = options.exactOut ? quote : amount
  const amountOut = options.exactOut ? amount : quote
  // A reviewed bound only tightens the slippage bound.
  const maxAmountIn = !options.exactOut
    ? amount
    : maxIn !== undefined && maxIn < slippageMaxIn
      ? maxIn
      : slippageMaxIn
  const minAmountOut = options.exactOut
    ? amount
    : minOut !== undefined && minOut > slippageMinOut
      ? minOut
      : slippageMinOut

  if (maxAmountIn > balance) throw insufficient(maxAmountIn)

  const swap = options.exactOut
    ? Actions.dex.buy.call({ ...pair, amountOut, maxAmountIn })
    : Actions.dex.sell.call({ ...pair, amountIn, minAmountOut })
  const calls = [
    Actions.token.approve.call({ amount: maxAmountIn, spender: target, token: tokenIn.address }),
    { ...swap, to: target },
  ]

  const request = { calls, feeToken: feeToken.address }
  const retry = !options.dryRun && !signer.fixed && Transfer.canRetry(context)
  // The SDK restores the signed authorization if the chain lost the registration.
  async function prepare(held: Rpc.AccessKeyState, available: bigint) {
    if (signer.expiresAt !== undefined && signer.expiresAt <= Date.now()) throw Errors.keyExpired()
    const prepared = (await client
      .prepareTransactionRequest(request as never)
      .catch(async (error: unknown) => {
        const refusal = await Transfer.normalize(error)
        // Only a refusal by the node can start the SDK's device grant. A fee alone
        // can take a successful fill over the limit, so that check must still fail.
        if (retry && refusal.code === 'E_LIMIT_EXCEEDED') return undefined
        throw refusal
      })) as
      | {
          gas: bigint
          keyAuthorization?: { limits?: readonly { limit: bigint; token: string }[] | undefined }
          maxFeePerGas: bigint
          nonce: bigint | number
        }
      | undefined
    if (!prepared) return request
    // Before the swap runs, the chain takes the fee from the balance and from the limit of the
    // access key, and it refunds the unused part after. The gas limit at the maximum fee per gas
    // bounds that fee. Gas prices are in 10^-18 USD, and fee tokens in 10^-6 USD.
    const fee = (prepared.gas * prepared.maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n
    if (feeFromInput && maxAmountIn + fee > available)
      throw insufficient(maxAmountIn + fee, available)

    // The node's fill does not count the fee against the limit. A swap that the fee alone takes over
    // the limit passes the fill, reverts on chain, and still pays its fee.
    const unreadable = () =>
      Errors.from('E_NETWORK', 'Could not verify the access key limits. Run the swap again.')
    if (held.published === undefined) throw unreadable()
    // Another transaction can register the access key between the read and the fill.
    if (!held.published && !prepared.keyAuthorization) {
      held = await readLimits()
      if (!held.published) throw unreadable()
    }
    const spends = [
      {
        amount: 2n * maxAmountIn + (feeFromInput ? fee : 0n),
        hint: `The \`approve\` and the swap each count the input${feeFromInput ? ', and so does the fee' : ''}. Run \`tempo wallet keys update\` to raise the limit, or swap less.`,
        token: tokenIn,
      },
      ...(feeFromInput
        ? []
        : [
            {
              amount: fee,
              hint: 'The fee counts against the limit of its token. Run `tempo wallet keys update` to raise the limit, or pass another --fee-token.',
              token: feeToken,
            },
          ]),
    ]
    for (const spend of spends) {
      const left = (() => {
        // The first transaction registers the access key with the limits that it signed.
        if (held.published === false)
          return prepared.keyAuthorization?.limits
            ? (prepared.keyAuthorization.limits.find(
                (limit) => limit.token.toLowerCase() === spend.token.address.toLowerCase(),
              )?.limit ?? 0n)
            : undefined
        if (held.limited === false) return undefined
        const remaining = held.remaining.find(
          (entry) => entry.token === spend.token.address,
        )?.amount
        if (held.limited === undefined || remaining === undefined) throw unreadable()
        return remaining
      })()
      if (left !== undefined && spend.amount > left)
        throw Errors.from(
          'E_LIMIT_EXCEEDED',
          `The swap needs up to ${Tokens.format(spend.amount)} ${label(spend.token)} of the limit of the access key, and ${Tokens.format(left)} is left. ${spend.hint}`,
          { cta: [{ command: 'keys list', description: 'Show the limits of each access key' }] },
        )
    }

    // Viem refills unless the chain ID and nonce are numbers.
    return { ...prepared, chainId: network.chainId, nonce: Number(prepared.nonce) }
  }

  const checked = await prepare(state, balance)
  return {
    client,
    output: {
      amountIn: Tokens.format(amountIn, tokenIn.decimals),
      amountOut: Tokens.format(amountOut, tokenOut.decimals),
      feeToken: feeToken.address,
      from: signer.account.toLowerCase(),
      maxAmountIn: Tokens.format(maxAmountIn, tokenIn.decimals),
      minAmountOut: Tokens.format(minAmountOut, tokenOut.decimals),
      mode: options.exactOut ? ('exact_out' as const) : ('exact_in' as const),
      network: network.name,
      slippageBps: options.slippageBps,
      target: target.toLowerCase(),
      tokenIn: tokenIn.address,
      tokenInSymbol: tokenIn.symbol ?? null,
      tokenOut: tokenOut.address,
      tokenOutSymbol: tokenOut.symbol ?? null,
    },
    // A prompt can outlast the nonce and change the available balance or limit.
    transaction: async () => {
      if (options.yes) return checked
      const [latest, available] = await Promise.all([readLimits(), readBalance()])
      return prepare(latest, available)
    },
  }
}

export declare namespace plan {
  type Options = {
    /** The exact input, or the exact output with `exactOut`, in token units. */
    amount: string
    dryRun: boolean
    exactOut?: boolean | undefined
    /** The token that pays the fee. Defaults to the input token. */
    feeToken?: string | undefined
    /** A reviewed bound on the input of `exactOut`, in token units. */
    maxAmountIn?: string | undefined
    /** A reviewed bound on the output of an exact input, in token units. */
    minAmountOut?: string | undefined
    slippageBps: number
    tokenIn: string
    tokenOut: string
    yes: boolean
  }
}

/**
 * Sends the calls of a planned swap with the signing access key, and waits for the receipt. The
 * send reuses the checked transaction unless a prompt separated the plan from the send.
 */
export async function send(context: Context.Context, planned: Awaited<ReturnType<typeof plan>>) {
  const receipt = await (
    planned.client as unknown as {
      sendTransactionSync: (
        request: unknown,
      ) => Promise<{ status: string; transactionHash: `0x${string}` }>
    }
  )
    .sendTransactionSync(await planned.transaction())
    .catch(async (error: unknown) => {
      const hash = Transfer.sentHash(error)
      if (hash)
        throw Errors.from(
          'E_PAYMENT_OUTCOME_UNKNOWN',
          `The node took transaction ${hash}, but it did not confirm. Run \`tempo wallet tx status ${hash}\` before you retry.`,
          {
            cta: [
              {
                command: Network.command(context.network, `tx status ${hash}`),
                description: 'Show the transaction',
              },
            ],
          },
        )
      throw await Transfer.normalize(error)
    })
  return {
    hash: receipt.transactionHash,
    status: receipt.status === 'success' ? ('success' as const) : ('reverted' as const),
    url: Network.txUrl(context.network, receipt.transactionHash) ?? null,
  }
}

/** Returns the CLI error of a failed quote: a pair without liquidity, or another failure. */
async function normalize(error: unknown, pair: { tokenIn: Tokens.Token; tokenOut: Tokens.Token }) {
  const text = `${(error as { message?: string })?.message ?? error}`
  if (/InsufficientLiquidity|PairNotFound|execution reverted/i.test(text))
    return Errors.usage(
      `The DEX has no liquidity to swap ${pair.tokenIn.symbol ?? pair.tokenIn.address} for ${pair.tokenOut.symbol ?? pair.tokenOut.address}. Try a smaller amount or another pair.`,
    )
  return Transfer.normalize(error)
}

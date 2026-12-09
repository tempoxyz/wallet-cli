/**
 * `tempo wallet swap`: swaps stablecoins on the stablecoin DEX, or buys MACH from its minter.
 * `--dry-run` shows the quote and its bounds without signing. Without a terminal, `--yes`
 * confirms.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Login from '../../internal/Login.ts'
import * as Network from '../../internal/Network.ts'
import * as Process from '../../internal/Process.ts'
import * as Render from '../../internal/Render.ts'
import * as Swap from '../../internal/Swap.ts'

export default Cli.command({
  args: z.object({
    amount: z
      .string()
      .describe('The exact input amount. With --exact-out, the exact output amount'),
    tokenIn: z.string().describe('The token to sell: a symbol, such as USDC.e, or an address'),
    tokenOut: z
      .string()
      .describe('The token to buy: a symbol, such as pathUSD or MACH, or an address'),
  }),
  description: 'Swap stablecoins on the Tempo stablecoin DEX, or buy MACH from its minter.',
  examples: [
    { args: { amount: '10', tokenIn: 'USDC.e', tokenOut: 'pathUSD' }, options: { dryRun: true } },
    { args: { amount: '5', tokenIn: 'USDC.e', tokenOut: 'MACH' }, options: { yes: true } },
  ],
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    dryRun: z.boolean().default(false).describe('Show the quote and its bounds without signing'),
    exactOut: z.boolean().default(false).describe('Read the amount as the exact output'),
    feeToken: z
      .string()
      .optional()
      .describe('The token that pays the fee. Defaults to the input token'),
    maxAmountIn: z
      .string()
      .optional()
      .describe('With --exact-out, refuse to spend more than this reviewed input'),
    minAmountOut: z
      .string()
      .optional()
      .describe('For an exact input, refuse to receive less than this reviewed output'),
    slippageBps: z.coerce.number().default(50).describe('The maximum slippage, in basis points'),
    yes: z
      .boolean()
      .default(false)
      .describe('Confirm without a prompt. Required without a terminal'),
  }),
  output: z.object({
    amountIn: z.string().describe('The input, quoted for --exact-out'),
    amountOut: z.string().describe('The output, quoted for an exact input'),
    dryRun: z.boolean(),
    feeToken: z.string(),
    from: z.string(),
    hash: z.string().nullable().describe('The transaction. Absent for --dry-run'),
    maxAmountIn: z.string().describe('The most the swap spends'),
    minAmountOut: z.string().describe('The least the swap returns'),
    mode: z.enum(['exact_in', 'exact_out']),
    network: z.string(),
    slippageBps: z.number(),
    status: z.enum(['dry_run', 'reverted', 'success']),
    target: z.string().describe('The contract that swaps: the stablecoin DEX, or the MACH minter'),
    tokenIn: z.string(),
    tokenInSymbol: z.string().nullable(),
    tokenOut: z.string(),
    tokenOutSymbol: z.string().nullable(),
    url: z.string().nullable().describe("The transaction's page on the explorer"),
  }),
  render(data) {
    const pay = Render.amount(data.amountIn, data.tokenInSymbol ?? data.tokenIn)
    const get = Render.amount(data.amountOut, data.tokenOutSymbol ?? data.tokenOut)
    const headline = (() => {
      if (data.status === 'dry_run') return `Dry run: ${pay} for ${get}. Nothing was signed.`
      if (data.status === 'reverted')
        return Render.paint('red', `The swap of ${pay} for ${get} reverted.`)
      // One side is the quote, since the swap bounds it with --min-amount-out or --max-amount-in.
      return Render.paint(
        'green',
        data.mode === 'exact_in'
          ? `Swapped ${pay} for a quoted ${get}.`
          : `Swapped a quoted ${pay} for ${get}.`,
      )
    })()
    return [
      headline,
      '',
      Render.fields([
        data.mode === 'exact_in'
          ? [
              'Receives at least',
              Render.amount(data.minAmountOut, data.tokenOutSymbol ?? data.tokenOut),
            ]
          : ['Spends at most', Render.amount(data.maxAmountIn, data.tokenInSymbol ?? data.tokenIn)],
        ['Slippage', `${data.slippageBps / 100}%`],
        [
          'Fee token',
          (() => {
            if (data.feeToken === data.tokenIn) return data.tokenInSymbol ?? data.feeToken
            if (data.feeToken === data.tokenOut) return data.tokenOutSymbol ?? data.feeToken
            return data.feeToken
          })(),
        ],
        ['Network', data.network],
        ['Transaction', data.url ?? data.hash],
      ]),
    ].join('\n')
  },
  async run(c) {
    const context = Context.from(c, { onCode: Login.onCode({ browser: false }) })
    const account = Context.account(await Context.session(context))
    const planned = await Swap.plan(context, { ...c.args, ...c.options, account })
    const { output } = planned

    if (c.options.dryRun) {
      const bound = c.options.exactOut
        ? ['--exact-out', '--max-amount-in', output.maxAmountIn]
        : ['--min-amount-out', output.minAmountOut]
      return c.ok(
        { ...output, dryRun: true, hash: null, status: 'dry_run' as const, url: null },
        {
          cta: {
            commands: [
              {
                // The reviewed command runs on the same network, with the same access key.
                command: Network.command(
                  context.network,
                  [
                    'swap',
                    c.args.amount,
                    output.tokenIn,
                    output.tokenOut,
                    ...bound,
                    '--slippage-bps',
                    String(output.slippageBps),
                    ...(c.options.feeToken ? ['--fee-token', output.feeToken] : []),
                    ...(context.keyName ? ['--key', context.keyName] : []),
                    '--yes',
                  ]
                    .map(Process.quote)
                    .join(' '),
                ),
                description: 'Submit the reviewed swap',
              },
            ],
          },
        },
      )
    }

    await Process.confirm(
      `Swap up to ${output.maxAmountIn} ${output.tokenInSymbol ?? output.tokenIn} for at least ${output.minAmountOut} ${output.tokenOutSymbol ?? output.tokenOut} on ${context.network.name}?`,
      { yes: c.options.yes },
    )
    const sent = await Swap.send(context, planned)
    return c.ok(
      { ...output, ...sent, dryRun: false },
      {
        cta: {
          commands: [
            {
              command: Network.command(context.network, `tx status ${sent.hash}`),
              description: 'Show the transaction',
            },
            {
              command: Network.command(context.network, 'balance'),
              description: 'Show the balances',
            },
          ],
        },
      },
    )
  },
})

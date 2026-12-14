/**
 * `tempo wallet balance`: reads the Tempo Account's token balances from the node, in one round
 * trip. Without `--token`, it shows each listed token that the account holds, and the network's
 * primary token and MACH even at zero.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Errors from '../../internal/Errors.ts'
import * as Render from '../../internal/Render.ts'
import * as Rpc from '../../internal/Rpc.ts'
import * as Tokens from '../../internal/Tokens.ts'

export default Cli.command({
  description: "Show the Tempo Account's token balances.",
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    token: z
      .string()
      .optional()
      .describe('One token to read: a symbol, such as USDC.e, or an address'),
  }),
  output: z.object({
    account: z.string(),
    balances: z.array(
      z.object({
        amount: z.string().describe('The balance, in token units'),
        symbol: z.string().nullable(),
        token: z.string().describe("The token's address"),
      }),
    ),
    network: z.string(),
  }),
  render(data) {
    const amounts = Render.align(data.balances.map((balance) => balance.amount))
    const lines = data.balances.map((balance, index) => {
      const line = `  ${amounts[index]}  ${balance.symbol ?? balance.token}`
      return Number(balance.amount) === 0 ? Render.paint('dim', line) : line
    })
    return [
      Render.fields([
        ['Account', data.account],
        ['Network', data.network],
      ]),
      '',
      ...(lines.length ? lines : [Render.paint('dim', '  No balances')]),
    ].join('\n')
  },
  async run(c) {
    const context = Context.from(c)
    const { account } = await Context.holder(context, { create: false })

    const tokens = c.options.token
      ? [await Tokens.resolve(context.network, c.options.token)]
      : await Tokens.list(context.network.chainId)
    const balances = await Rpc.balances(context.network, { account, tokens }).catch(
      async (error) => {
        throw await Errors.normalize(error)
      },
    )
    const primary = await Tokens.primary(context.network)
    const shown = c.options.token
      ? balances
      : balances.filter(
          (balance) =>
            balance.amount > 0n || balance.address === primary.address || balance.symbol === 'MACH',
        )

    return {
      account,
      balances: shown.map((balance) => ({
        amount: Tokens.format(balance.amount, balance.decimals),
        symbol: balance.symbol ?? null,
        token: balance.address,
      })),
      network: context.network.name,
    }
  },
})

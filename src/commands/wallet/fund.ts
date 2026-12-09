/**
 * `tempo wallet fund`: adds funds to the Tempo Account. On testnet and a local chain, the node's
 * faucet sends each faucet token. On mainnet, it prints the link to Tempo ID's deposit page, and
 * opens it in a terminal.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Errors from '../../internal/Errors.ts'
import * as Fund from '../../internal/Fund.ts'
import * as Human from '../../internal/Human.ts'
import * as Network from '../../internal/Network.ts'
import * as Process from '../../internal/Process.ts'

export default Cli.command({
  description:
    'Add funds to the Tempo Account: the faucet on testnet, the deposit page on mainnet.',
  examples: [
    { description: 'Fund from the testnet faucet', options: {} },
    { description: 'Buy 10 USD of MACH on mainnet', options: { amount: '10', mach: true } },
  ],
  mcp: {
    annotations: {
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    amount: z
      .string()
      .optional()
      .describe('The USD amount that the deposit page fills in. Only on mainnet'),
    browser: z
      .boolean()
      .default(true)
      .describe('Open the deposit page in the browser. Only on mainnet'),
    mach: z.boolean().default(false).describe('Buy MACH on the deposit page. Only on mainnet'),
  }),
  output: z.object({
    account: z.string(),
    status: z
      .enum(['funded', 'pending'])
      .describe('funded after the faucet, pending until the deposit on the page'),
    hashes: z
      .array(z.string())
      .describe('The transactions of the faucet. Empty for the deposit page'),
    network: z.string(),
    received: z
      .array(
        z.object({
          amount: z.string().describe('In token units'),
          symbol: z.string().nullable(),
          token: z.string(),
        }),
      )
      .describe('The tokens that the faucet sent. Empty for the deposit page'),
    url: z.string().nullable().describe('The deposit page. Absent for the faucet'),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const account = Context.account(await Context.session(context))
    const base = { account, network: context.network.name }
    const cta = {
      commands: [
        { command: Network.command(context.network, 'balance'), description: 'Show the balances' },
      ],
    }

    if (context.network.name === 'mainnet') {
      const url = Fund.url(context.network, {
        account,
        amount: c.options.amount,
        mach: c.options.mach,
      })
      Process.progress(`Open ${url} to add funds.`)
      if (c.options.browser && Process.interactive()) Process.open(url)
      return c.ok({ ...base, hashes: [], received: [], status: 'pending' as const, url }, { cta })
    }

    if (c.options.mach)
      throw Errors.usage(
        `MACH is bought on mainnet only. Run \`tempo wallet fund --mach --network mainnet\`.`,
      )
    if (c.options.amount !== undefined)
      throw Errors.usage(
        `The faucet of ${context.network.name} sends a fixed amount. Run the command without --amount.`,
      )
    const funded = await Fund.faucet(context.network, { account })
    return c.ok({ ...base, ...funded, status: 'funded' as const, url: null }, { cta })
  },
})

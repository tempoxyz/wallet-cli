/**
 * `tempo wallet account upgrade`: upgrades the Tempo Account to a configurable account in place, so
 * it keeps its address and its access keys. The upgrade changes the account on chain, so it asks
 * for confirmation, or `--yes`.
 * @module
 */
import { Cli, z } from 'incur'

import * as Account from '../../../internal/Account.ts'
import * as Context from '../../../internal/Context.ts'
import * as Human from '../../../internal/Human.ts'
import * as Output from '../../../internal/Output.ts'
import * as Process from '../../../internal/Process.ts'

export default Cli.command({
  description: 'Upgrade the Tempo Account to a configurable account. It keeps its address.',
  mcp: {
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    yes: z.boolean().default(false).describe('Confirm without a prompt'),
  }),
  output: Output.account.extend({
    upgraded: z.boolean().describe('false for an account that was configurable already'),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    await Context.session(context)
    const accounts = await context.accounts()
    const current = await Account.get(accounts)
    const cta = { commands: [{ command: 'account', description: 'Show the owners' }] }
    if (current.configurable)
      return c.ok({ ...current, network: context.network.name, upgraded: false }, { cta })

    await Process.confirm(
      `Upgrade the Tempo Account ${current.address} to a configurable account?`,
      {
        yes: c.options.yes,
      },
    )
    const upgraded = await Account.upgrade(accounts)
    return c.ok({ ...upgraded, network: context.network.name, upgraded: true }, { cta })
  },
})

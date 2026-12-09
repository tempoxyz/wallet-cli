/**
 * `tempo wallet account`: shows the Tempo Account as Tempo ID reports it: its owner keys, who
 * holds each, and whether it is configurable. `account upgrade` upgrades it in place.
 * @module
 */
import { Cli } from 'incur'

import * as Account from '../../../internal/Account.ts'
import * as Context from '../../../internal/Context.ts'
import * as Human from '../../../internal/Human.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  description: 'Show the Tempo Account: its owners, and whether it is configurable.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: Output.account,
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    await Context.session(context)
    const result = await Account.get(await context.accounts())

    return c.ok(
      { ...result, network: context.network.name },
      result.configurable
        ? undefined
        : {
            cta: {
              commands: [
                { command: 'account upgrade', description: 'Upgrade to a configurable account' },
              ],
            },
          },
    )
  },
})

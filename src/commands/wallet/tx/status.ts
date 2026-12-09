/**
 * `tempo wallet tx status`: reads a transaction's receipt from the node. A transaction that the
 * node holds but no block includes yet is pending.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Human from '../../../internal/Human.ts'
import * as Output from '../../../internal/Output.ts'
import * as Transfer from '../../../internal/Transfer.ts'

export default Cli.command({
  args: z.object({ hash: z.string().describe("The transaction's hash, 0x and 64 hex characters") }),
  description: "Show a transaction's status on chain.",
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: Output.transaction.extend({
    fee: z.string().nullable().describe('The fee paid, in fee token units. Absent while pending'),
    feeToken: z.string().nullable().describe('The token that paid the fee'),
    from: z.string(),
    to: z.string().nullable(),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const result = await Transfer.status(context.network, c.args.hash)
    if (result.status !== 'pending') return result
    return c.ok(result, {
      cta: {
        commands: [{ command: `tx status ${result.hash}`, description: 'Read the status again' }],
      },
    })
  },
})

/**
 * `tempo wallet login status`: waits for the approval of the login that `login --no-wait` started,
 * and returns its result.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Human from '../../../internal/Human.ts'
import * as Login from '../../../internal/Login.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  description: 'Wait for the approval of a pending login, and finish it.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    interval: z.number().int().positive().default(1000).describe('Milliseconds between checks'),
    maxAttempts: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('The most checks. Defaults to no limit'),
  }),
  output: Output.login,
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const result = await Login.wait(Login.pendingPath(context.network, context.env), {
      network: context.network,
      attempts: c.options.maxAttempts,
      interval: c.options.interval,
    })
    return c.ok(
      { status: 'approved', ...result },
      {
        cta: {
          commands: [{ command: 'whoami', description: 'Show the account and its balances' }],
        },
      },
    )
  },
})

/**
 * `tempo wallet keys update`: changes the spending limits of a named access key. Tempo ID changes
 * limits only on a page, so the user approves a new access key of the same name with the new
 * limits on the device page, and the old one never signs again from this machine.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../../internal/Authorization.ts'
import * as Context from '../../../internal/Context.ts'
import * as Device from '../../../internal/Device.ts'
import * as Human from '../../../internal/Human.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Login from '../../../internal/Login.ts'
import * as Output from '../../../internal/Output.ts'
import * as Tokens from '../../../internal/Tokens.ts'

export default Cli.command({
  args: z.object({ name: z.string().describe('The access key name, as `keys list` shows it') }),
  description:
    'Change the spending limits of a named access key, with one approval on the device page.',
  // A person approves the code in a browser.
  mcp: false,
  options: z.object({
    browser: z.boolean().default(true).describe('Open the device page in the browser'),
    expiry: z
      .string()
      .regex(/^\d+[smhdw]$/)
      .optional()
      .describe(`When the new access key expires. Defaults to ${Authorization.defaultExpiry}`),
    limit: z
      .array(z.string())
      .min(1)
      .describe(
        "The new limit, <amount>:<token>[/<period>], such as 20:USDC.e. It replaces that token's limit. Repeat for more tokens",
      ),
  }),
  output: Output.replaced,
  render: Human.render,
  async run(c) {
    const onCode = Login.onCode({ browser: c.options.browser })
    const context = Context.from(c, { onCode })
    const session = await Context.session(context)
    const accounts = await context.accounts()
    const entry = await Keys.get(accounts.config.store as never, { name: c.args.name })

    const updates = await Promise.all(
      c.options.limit.map(async (value) => ({
        token: (await Tokens.resolve(context.network, Keys.parseLimit(value).token)).address,
        value,
      })),
    )
    const kept = (entry.limits ?? [])
      .filter((limit) => !updates.some((update) => update.token === limit.token))
      .map((limit) => `${limit.limit}:${limit.token}${limit.period ? `/${limit.period}` : ''}`)

    const result = await Device.replace(context, {
      account: Context.account(session),
      entry,
      expiry: c.options.expiry,
      limits: [...kept, ...updates.map((update) => update.value)],
      onCode,
    })
    return { ...result, network: context.network.name }
  },
})

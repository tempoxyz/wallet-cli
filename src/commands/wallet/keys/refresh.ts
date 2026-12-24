/**
 * `tempo wallet keys refresh`: replaces an access key with a new one of the same name and limits,
 * approved on Tempo ID's device page, such as after it expired. The login key refreshes with a new
 * login, which keeps the user signed in.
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

export default Cli.command({
  args: z.object({
    name: z.string().optional().describe('The access key name. Defaults to the login key'),
  }),
  description: 'Replace an access key with a new one of the same name and limits.',
  mcp: false,
  options: z.object({
    browser: z.boolean().default(true).describe('Open the device page in the browser'),
    expiry: z
      .string()
      .regex(/^\d+[smhdw]$/)
      .optional()
      .describe(`When the new access key expires. Defaults to ${Authorization.defaultExpiry}`),
  }),
  output: Output.replaced,
  render: Human.render,
  async run(c) {
    const onCode = Login.onCode({ browser: c.options.browser })
    const context = Context.from(c, { onCode })
    const session = await Context.session(context)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const login = c.args.name ? undefined : await Keys.login(store)
    // A session without a saved login key, such as one of another Tempo CLI, names none.
    const entry = login ?? (await Keys.get(store, { name: c.args.name ?? 'login' }))

    const result = await Device.replace(context, {
      account: Context.account(session),
      entry,
      expiry: c.options.expiry,
      onCode,
    })
    return { ...result, network: context.network.name }
  },
})

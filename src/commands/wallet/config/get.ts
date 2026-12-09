/**
 * `tempo wallet config get`: shows each setting's effective value and where it comes from. It
 * checks the saved values first, so a bad value fails here before a command needs it.
 * @module
 */
import { Cli, z } from 'incur'

import * as Config from '../../../internal/Config.ts'
import * as Globals from '../../../internal/Globals.ts'
import * as Network from '../../../internal/Network.ts'
import * as Output from '../../../internal/Output.ts'
import * as Render from '../../../internal/Render.ts'

export default Cli.command({
  args: z.object({
    key: z
      .string()
      .optional()
      .describe(`The setting: ${Config.names.join(', ')}. Defaults to every setting`),
  }),
  description: "Show each setting's effective value and where it comes from.",
  mcp: { annotations: { idempotentHint: true, openWorldHint: false, readOnlyHint: true } },
  output: Output.config,
  render(data) {
    const { 'rpc-url': rpc, ...rest } = data
    const settings = [
      ...Object.entries(rest),
      ...Object.entries(rpc ?? {}).map(
        ([network, setting]) => [`rpc-url.${network}`, setting] as const,
      ),
    ]
    return Render.table({
      columns: ['SETTING', 'VALUE', 'SOURCE'],
      rows: settings.map(([name, setting]) => [
        Render.paint('bold', name),
        setting?.value ?? null,
        setting ? Render.paint('dim', setting.source) : null,
      ]),
    })
  },
  run(c) {
    const names = c.args.key === undefined ? Config.names : [Config.key(c.args.key)]
    const config = Config.read()
    Config.check(config)

    return Config.report(names, {
      config,
      defaults: Network.defaults,
      flag: Globals.read(c).network,
    })
  },
})

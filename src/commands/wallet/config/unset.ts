/**
 * `tempo wallet config unset`: removes a saved setting, so its default applies. An `rpc-url` is
 * removed for one network. The change needs confirmation, as `config set` does.
 * @module
 */
import { Cli, z } from 'incur'

import * as Config from '../../../internal/Config.ts'
import * as Globals from '../../../internal/Globals.ts'
import * as Human from '../../../internal/Human.ts'
import * as Network from '../../../internal/Network.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  args: z.object({ key: z.string().describe(`The setting: ${Config.names.join(', ')}`) }),
  description: 'Remove a saved setting, so its default applies.',
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
  },
  options: z.object({
    yes: z
      .boolean()
      .default(false)
      .describe('Confirm without a prompt. Required without a terminal'),
  }),
  output: Output.config,
  render: Human.render,
  async run(c) {
    const name = Config.key(c.args.key)
    const flag = Globals.read(c).network
    const network =
      name === 'rpc-url'
        ? Network.parse(flag ?? Config.effective('network', { config: Config.read() }).value)
        : undefined

    const config = await Config.save({ name, network, value: undefined, yes: c.options.yes })
    return Config.report([name], { config, defaults: Network.defaults, flag })
  },
})

/**
 * `tempo wallet config set`: saves a setting for later commands. An `rpc-url` is saved for one
 * network, once it answers `eth_chainId` with that network's chain. The change needs confirmation,
 * since it decides what later payments and RPC calls use.
 * @module
 */
import { Cli, z } from 'incur'

import * as Config from '../../../internal/Config.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Globals from '../../../internal/Globals.ts'
import * as Human from '../../../internal/Human.ts'
import * as Network from '../../../internal/Network.ts'
import * as Output from '../../../internal/Output.ts'
import * as Rpc from '../../../internal/Rpc.ts'

export default Cli.command({
  args: z.object({
    key: z.string().describe(`The setting: ${Config.names.join(', ')}`),
    value: z
      .string()
      .describe(
        `The value. ${Config.names.map((name) => `${name}: ${Config.settings[name].about}`).join('. ')}`,
      ),
  }),
  description: 'Save a setting for later commands.',
  // A setting can raise the spending cap or send RPC traffic to another server. Saving it again changes nothing more.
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
    const value = Config.parse(name, c.args.value)
    const flag = Globals.read(c).network
    const network =
      name === 'rpc-url'
        ? Network.resolve({
            network: flag ?? Config.effective('network', { config: Config.read() }).value,
          })
        : undefined

    if (network) {
      const served = await Rpc.probe(value)
      if (!served)
        throw Errors.usage(
          `The rpc-url did not answer eth_chainId within 3 seconds, so it was not saved. Check that it is reachable, then run the command again.`,
          { retryable: true },
        )
      if (served.chainId !== network.chainId)
        throw Errors.usage(
          `The rpc-url serves chain ${served.chainId}, not ${network.name} (chain ${network.chainId}), so it was not saved. Pass the network that it serves with --network.`,
        )
    }

    const config = await Config.save({ name, network: network?.name, value, yes: c.options.yes })
    return Config.report([name], { config, defaults: Network.defaults, flag })
  },
})

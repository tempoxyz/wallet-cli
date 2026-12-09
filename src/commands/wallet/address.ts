/**
 * `tempo wallet address`: shows the Tempo Account's address, and with `--qr` a QR code of it in a
 * terminal.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Human from '../../internal/Human.ts'
import * as Process from '../../internal/Process.ts'

export default Cli.command({
  description: "Show the Tempo Account's address.",
  mcp: { annotations: { idempotentHint: true, openWorldHint: false, readOnlyHint: true } },
  options: z.object({
    qr: z.boolean().default(false).describe('Draw a QR code of the address on stderr'),
  }),
  output: z.object({ address: z.string(), network: z.string() }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const address = Context.account(await Context.session(context))
    if (c.options.qr) {
      const { default: encode } = await import('qr')
      Process.progress(encode(address, 'term'))
    }
    return { address, network: context.network.name }
  },
})

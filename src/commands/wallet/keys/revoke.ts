/**
 * `tempo wallet keys revoke`: names Tempo ID's connections page, where the user revokes a named
 * access key, since no owner of the account signs for the CLI. `--local` then removes it from this
 * machine. `--dry-run` shows the access key without revoking it.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Globals from '../../../internal/Globals.ts'
import * as Human from '../../../internal/Human.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Process from '../../../internal/Process.ts'

export default Cli.command({
  args: z.object({ name: z.string().describe('The access key name, as `keys list` shows it') }),
  description:
    "Name Tempo ID's connections page, which revokes a named access key, or remove it from this machine.",
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    dryRun: z.boolean().default(false).describe('Show the access key without revoking it'),
    local: z
      .boolean()
      .default(false)
      .describe(
        'Only remove the access key from this machine, such as after a revocation on Tempo ID',
      ),
    yes: z.boolean().default(false).describe('Confirm without a prompt'),
  }),
  output: z.object({
    address: z.string(),
    dryRun: z.boolean(),
    hash: z.string().nullable().describe('The revocation transaction'),
    name: z.string(),
    network: z.string(),
    url: z.string().nullable(),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    Globals.assertPinned({ name: c.args.name })
    await Context.session(context)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const entry = await Keys.get(store, { name: c.args.name })

    const base = { address: entry.address, name: entry.name, network: context.network.name }
    if (c.options.dryRun) return { ...base, dryRun: true, hash: null, url: null }
    if (c.options.local) {
      // The private key leaves this machine for good, so the removal needs confirmation too.
      await Process.confirm(
        `Remove the access key "${entry.name}" (${entry.address}) from this machine? It stays valid on chain until Tempo ID revokes it.`,
        { yes: c.options.yes },
      )
      await Keys.remove(store, { name: entry.name })
      if (entry.kind === 'login') await accounts.signOut().catch(() => undefined)
      return { ...base, dryRun: false, hash: null, url: null }
    }

    // No owner of the account signs for the CLI, so only Tempo ID's connections page revokes.
    throw Errors.usage(
      `Tempo ID revokes an access key only on its connections page. Open ${context.network.idUrl}/connections, and revoke ${entry.kind === 'login' ? entry.address : `"${entry.name}" (${entry.address})`}. Then run \`tempo wallet keys revoke ${entry.name} --local\`.`,
      {
        cta: [
          {
            command: `keys revoke ${entry.name} --local`,
            description: 'Remove it from this machine',
          },
          {
            command: 'logout --disconnect',
            description: "End this CLI's connection, and list its access keys",
          },
        ],
      },
    )
  },
})

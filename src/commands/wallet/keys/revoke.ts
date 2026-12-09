/**
 * `tempo wallet keys revoke`: revokes a named access key on chain, and removes it from this
 * machine once the chain confirms. `--dry-run` shows the access key without revoking it. Tempo ID
 * signs a revocation for the CLI only where its policy allows it. Elsewhere the user revokes the
 * access key on Tempo ID's connections page, and `--local` then removes it from this machine.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Globals from '../../../internal/Globals.ts'
import * as Human from '../../../internal/Human.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Network from '../../../internal/Network.ts'
import * as Process from '../../../internal/Process.ts'

export default Cli.command({
  args: z.object({ name: z.string().describe('The access key name, as `keys list` shows it') }),
  description: 'Revoke a named access key on chain. A revoked access key never signs again.',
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

    await Process.confirm(`Revoke the access key "${entry.name}" (${entry.address})?`, {
      yes: c.options.yes,
    })
    const receipt = await accounts.accessKey
      .revokeSync({ accessKey: entry.address } as never)
      .catch(async (error: unknown) => {
        const normalized = await Errors.normalize(error)
        if ((error as { reason?: string }).reason !== 'sign_not_permitted') throw normalized
        throw Errors.usage(
          `Tempo ID revokes this access key only on its connections page. Open ${context.network.idUrl}/connections, and revoke ${entry.kind === 'login' ? entry.address : `"${entry.name}" (${entry.address})`}. Then run \`tempo wallet keys revoke ${entry.name} --local\`.`,
          {
            cta: [
              {
                command: `keys revoke ${entry.name} --local`,
                description: 'Remove it from this machine',
              },
              { command: 'logout --revoke', description: 'Revoke every access key of this CLI' },
            ],
          },
        )
      })
    const hash =
      (receipt as { receipt?: { transactionHash?: string }; transactionHash?: string }).receipt
        ?.transactionHash ??
      (receipt as { transactionHash?: string }).transactionHash ??
      null

    await Keys.remove(store, { name: entry.name })
    if (entry.kind === 'login') await accounts.signOut().catch(() => undefined)
    return {
      ...base,
      dryRun: false,
      hash,
      url: hash ? (Network.txUrl(context.network, hash) ?? null) : null,
    }
  },
})

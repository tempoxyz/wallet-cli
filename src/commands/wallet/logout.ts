/**
 * `tempo wallet logout`: ends the session, revokes its refresh token at Tempo ID, and removes the
 * named access keys of the network. With `--disconnect`, it ends the CLI's connection at Tempo ID
 * and lists the live access keys of the connection, which the user revokes on the connections page.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Errors from '../../internal/Errors.ts'
import * as Globals from '../../internal/Globals.ts'
import * as Human from '../../internal/Human.ts'
import * as Keys from '../../internal/Keys.ts'
import * as Login from '../../internal/Login.ts'
import * as Process from '../../internal/Process.ts'

export default Cli.command({
  description: 'Log out, and remove the access keys of this network from this machine.',
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    disconnect: z
      .boolean()
      .default(false)
      .describe("End this CLI's connection at Tempo ID, and list the access keys left to revoke"),
    yes: z.boolean().default(false).describe('Confirm without a prompt'),
  }),
  output: z.object({
    loggedOut: z.boolean().describe('Whether a session ended'),
    network: z.string(),
    removed: z.array(z.string()).describe('The names of the access keys removed from this machine'),
    remaining: z
      .array(z.object({ address: z.string(), name: z.string().nullable(), reason: z.string() }))
      .describe(
        "The live access keys of the ended connection. Revoke each on Tempo ID's connections page",
      ),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    Globals.assertPinned()
    // A pending `login --no-wait` would sign this machine in again once its code is approved.
    Login.cancelPending(context.network, context.env)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const session = await accounts.session.get().catch(() => undefined)
    const entries = await Keys.list(store)

    if (!session && entries.length === 0)
      return {
        loggedOut: false,
        network: context.network.name,
        remaining: [],
        removed: [],
      }

    // Only the session ends its connection, so without it the access keys stay here.
    if (c.options.disconnect && !session)
      throw Errors.notAuthenticated(
        'The session ended, so logout cannot end the connection, and removes no access key.',
      )

    // The private keys leave this machine for good, and a session they opened can then close only
    // through its service. The disconnection asks below instead.
    if (!c.options.disconnect && entries.length)
      await Process.confirm(
        `Remove the access keys ${entries.map((entry) => entry.name).join(', ')} from this machine? They stay valid on chain until Tempo ID revokes them.`,
        { yes: c.options.yes },
      )
    const result = await (async () => {
      if (!c.options.disconnect || !session) return { remaining: [] }
      await Process.confirm(
        `End this CLI's connection on ${context.network.name}, and remove its access keys from this machine? They stay valid on chain until they are revoked on Tempo ID's connections page.`,
        { yes: c.options.yes },
      )
      const disconnected = await accounts.connection.disconnect().catch(async (error: unknown) => {
        throw await Errors.normalize(error)
      })
      return {
        remaining: disconnected.remaining.map((key) => ({
          address: key.address,
          name:
            entries.find((entry) => entry.address.toLowerCase() === key.address.toLowerCase())
              ?.name ?? null,
          reason: key.reason,
        })),
      }
    })()

    await accounts.signOut().catch(() => undefined)
    await Keys.clear(store)
    return {
      loggedOut: Boolean(session),
      network: context.network.name,
      remaining: result.remaining,
      removed: entries.map((entry) => entry.name),
    }
  },
})

/**
 * `tempo wallet logout`: ends the session, revokes its refresh token at Tempo ID, and removes the
 * named access keys of the network. With `--revoke`, it ends the CLI's connection at Tempo ID,
 * whose cloud wallet revokes every access key of the connection on chain. The user revokes an
 * access key that it cannot revoke, such as one of a passkey's account, on the connections page.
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
    revoke: z
      .boolean()
      .default(false)
      .describe('Revoke each access key on chain before removing it'),
    yes: z.boolean().default(false).describe('Confirm without a prompt'),
  }),
  output: z.object({
    loggedOut: z.boolean().describe('Whether a session ended'),
    network: z.string(),
    removed: z.array(z.string()).describe('The names of the access keys removed from this machine'),
    remaining: z
      .array(z.object({ address: z.string(), reason: z.string() }))
      .describe(
        "The access keys that Tempo ID could not revoke. Revoke each on Tempo ID's connections page",
      ),
    revoked: z
      .array(z.string())
      .describe(
        'The access keys revoked on chain: each name, or the address of one this machine does not name',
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
        revoked: [],
      }

    // Only the session's connection revokes on chain, so without it the access keys stay here.
    if (c.options.revoke && !session)
      throw Errors.notAuthenticated(
        'The session ended, so logout cannot revoke the access keys, and removes none.',
      )

    // The private keys leave this machine for good, and a session they opened can then close only
    // through its service. The revocation asks below instead.
    if (!c.options.revoke && entries.length)
      await Process.confirm(
        `Remove the access keys ${entries.map((entry) => entry.name).join(', ')} from this machine? They stay valid on chain until Tempo ID revokes them.`,
        { yes: c.options.yes },
      )
    const result = await (async () => {
      if (!c.options.revoke || !session) return { remaining: [], revoked: [] }
      await Process.confirm(
        `Revoke every access key of this CLI on ${context.network.name}? A revoked access key never signs again.`,
        { yes: c.options.yes },
      )
      const disconnected = await accounts.connection.disconnect().catch(async (error: unknown) => {
        throw await Errors.normalize(error)
      })
      const name = (address: string) =>
        entries.find((entry) => entry.address.toLowerCase() === address.toLowerCase())?.name ??
        address
      return {
        remaining: disconnected.remaining.map((key) => ({
          address: key.address,
          reason: key.reason,
        })),
        revoked: disconnected.revoked.map((key) => name(key.address)),
      }
    })()

    await accounts.signOut().catch(() => undefined)
    await Keys.clear(store)
    return {
      loggedOut: Boolean(session),
      network: context.network.name,
      remaining: result.remaining,
      removed: entries.map((entry) => entry.name),
      revoked: result.revoked,
    }
  },
})

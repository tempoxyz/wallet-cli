/**
 * `tempo wallet sessions list`: lists the payment sessions of the network that `tempo request`
 * opened, and those of the earlier CLI, with each one's deposit, spend, and close state.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Render from '../../../internal/Render.ts'
import * as Sessions from '../../../internal/Sessions.ts'

export default Cli.command({
  description: 'List the payment sessions, with the deposit and close state of each.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: false, readOnlyHint: true } },
  output: z.object({
    network: z.string(),
    sessions: z.array(Sessions.schema.item),
    total: z.number(),
  }),
  render(data) {
    if (!data.sessions.length) return Render.paint('dim', `No payment sessions on ${data.network}.`)
    const colors = {
      active: 'green',
      closing: 'yellow',
      finalizable: 'cyan',
      finalized: 'dim',
    } as const
    return Render.table({
      columns: ['SERVICE', 'STATE', 'SPENT', 'DEPOSIT', 'LAST USED', 'CHANNEL'],
      right: [2, 3],
      rows: data.sessions.map((session) => [
        session.origin || null,
        Render.paint(colors[session.status], session.status),
        session.spent,
        Render.amount(session.deposit, session.symbol),
        Render.date(session.lastUsedAt),
        Render.paint('dim', session.channelId),
      ]),
    })
  },
  async run(c) {
    const context = Context.from(c)
    await Sessions.importLegacy(context.env)
    const records = Sessions.list(context.env, { chainId: context.network.chainId })
    const now = Math.floor(Date.now() / 1000)
    const sessions = await Promise.all(
      records.map((record) =>
        Sessions.item(record, {
          gracePeriod: Sessions.defaultGracePeriod,
          network: context.network,
          now,
        }),
      ),
    )
    const first = sessions[0]
    return c.ok(
      { network: context.network.name, sessions, total: sessions.length },
      {
        cta: {
          commands: first
            ? [
                {
                  command: `sessions close ${first.channelId}`,
                  description: 'Close a session, and return its deposit',
                },
                {
                  command: 'sessions sync',
                  description: 'Read the close state of each session from the chain',
                },
              ]
            : [],
        },
      },
    )
  },
})

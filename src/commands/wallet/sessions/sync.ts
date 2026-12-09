/**
 * `tempo wallet sessions sync`: reads each session's channel from the chain, records a close that
 * the chain shows, and removes the sessions whose channel closed.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Human from '../../../internal/Human.ts'
import * as Sessions from '../../../internal/Sessions.ts'

export default Cli.command({
  description: 'Read the state of each session from the chain, and remove the closed ones.',
  mcp: {
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    origin: z
      .string()
      .optional()
      .describe('Sync only the sessions of this service, an origin or a URL'),
  }),
  output: z.object({
    network: z.string(),
    removed: z.number().describe('The sessions whose channel closed, which the CLI removed'),
    sessions: z.array(Sessions.schema.item),
    total: z.number(),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const { env, network } = context
    await Sessions.importLegacy(env)
    const wanted = c.options.origin ? Sessions.origin(c.options.origin) : undefined
    if (c.options.origin && !wanted)
      throw Errors.usage(`"${c.options.origin}" is no origin or URL.`)
    const records = Sessions.list(env, { chainId: network.chainId }).filter(
      (record) => !wanted || record.origin === wanted,
    )
    const { gracePeriod, states } = await Sessions.onChain(network, records).catch(
      async (error) => {
        throw await Errors.normalize(error)
      },
    )

    let removed = 0
    records.forEach((record, index) => {
      const state = states[index]
      if (!state) return
      if (state.finalized) {
        Sessions.remove(env, record)
        removed++
        return
      }
      // A request can save a newer voucher while the chain read runs, so only the chain's fields merge.
      Sessions.patch(env, {
        channelId: record.channelId,
        fn: (latest) => ({
          closeRequestedAt: state.closeRequestedAt,
          deposit: state.deposit.toString(),
          opened: latest.opened && state.closeRequestedAt === 0,
        }),
      })
    })

    const now = Math.floor(Date.now() / 1000)
    const sessions = await Promise.all(
      Sessions.list(env, { chainId: network.chainId }).map((record) =>
        Sessions.item(record, { gracePeriod, network, now }),
      ),
    )
    return { network: network.name, removed, sessions, total: sessions.length }
  },
})

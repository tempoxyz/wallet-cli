/**
 * `tempo wallet sessions close`: closes payment sessions and returns their deposits. The first run
 * requests the close on chain, and a run after the grace period withdraws the deposit that the
 * service did not settle. `--cooperative` asks the service to close at once.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Human from '../../../internal/Human.ts'
import * as Network from '../../../internal/Network.ts'
import * as Process from '../../../internal/Process.ts'
import * as Sessions from '../../../internal/Sessions.ts'

export default Cli.command({
  args: z.object({
    target: z.string().optional().describe('The session: a channel ID, an origin, or a URL'),
  }),
  description: 'Close payment sessions, and return their deposits after the grace period.',
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    all: z.boolean().default(false).describe('Close every session of the network'),
    cooperative: z
      .boolean()
      .default(false)
      .describe('Ask the service to close the session now, without the grace period'),
    dryRun: z
      .boolean()
      .default(false)
      .describe('Show the sessions and their state without closing them'),
    finalize: z
      .boolean()
      .default(false)
      .describe('Only withdraw the sessions whose grace period ended'),
    yes: z.boolean().default(false).describe('Confirm without a prompt'),
  }),
  output: z.object({
    closed: z.number(),
    dryRun: z.boolean(),
    failed: z.number(),
    network: z.string(),
    pending: z.number().describe('The sessions that wait for their grace period'),
    results: z.array(
      z.object({
        channelId: z.string(),
        error: z.string().optional(),
        origin: z.string(),
        remainingSeconds: z.number().optional(),
        status: z.enum([
          'active',
          'closed',
          'closing',
          'failed',
          'finalizable',
          'finalized',
          'pending',
        ]),
        txHash: z.string().nullable(),
      }),
    ),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const { env, network } = context
    if (c.options.cooperative && c.options.finalize)
      throw Errors.usage('Pass --cooperative or --finalize, not both.')
    await Sessions.importLegacy(env)
    const records = Sessions.select(Sessions.list(env, { chainId: network.chainId }), {
      all: c.options.all,
      target: c.args.target,
    })
    const { gracePeriod, states } = await Sessions.onChain(network, records).catch(
      async (error) => {
        throw await Errors.normalize(error)
      },
    )
    const now = Math.floor(Date.now() / 1000)

    if (c.options.dryRun) {
      const results = records.map((record, index) => {
        const state = states[index]
        const current: Sessions.Record = {
          ...record,
          closeRequestedAt: state?.closeRequestedAt ?? record.closeRequestedAt,
        }
        const status = state?.finalized
          ? 'finalized'
          : Sessions.status(current, { gracePeriod, now })
        return {
          channelId: record.channelId,
          origin: record.origin,
          ...(status === 'closing'
            ? { remainingSeconds: current.closeRequestedAt + gracePeriod - now }
            : {}),
          status,
          txHash: null,
        }
      })
      return { closed: 0, dryRun: true, failed: 0, network: network.name, pending: 0, results }
    }

    await Process.confirm(
      `Close ${records.length === 1 ? `the session ${records[0]?.channelId}` : `${records.length} sessions`}? This cannot be undone.`,
      { yes: c.options.yes },
    )
    const signer = await Context.signer(context, { create: false })
    // A session's channel signs with an access key, which an unsecured wallet holds none of.
    if (signer.wallet) throw Errors.notAuthenticated()
    const accounts = await context.accounts()
    const viem = (accounts as unknown as { viem: (overrides?: unknown) => Record<string, unknown> })
      .viem
    const client = signer.fixed ? viem({ session: signer.fixed }) : viem()

    const results: Sessions.Closed[] = []
    for (const [index, record] of records.entries())
      results.push(
        await Sessions.close(client, {
          cooperative: c.options.cooperative,
          env,
          finalize: c.options.finalize,
          gracePeriod,
          network,
          record,
          state: states[index],
        }),
      )

    const count = (status: Sessions.Closed['status']) =>
      results.filter((result) => result.status === status).length
    const pending = results.find((result) => result.status === 'pending')
    return c.ok(
      {
        closed: count('closed'),
        dryRun: false,
        failed: count('failed'),
        network: network.name,
        pending: count('pending'),
        results,
      },
      {
        cta: {
          commands: pending
            ? [
                {
                  command: Network.command(
                    network,
                    `sessions close ${pending.channelId} --finalize --yes`,
                  ),
                  description: `Withdraw the deposit in ${pending.remainingSeconds ?? gracePeriod} seconds`,
                },
              ]
            : [{ command: Network.command(network, 'balance'), description: 'Show the balances' }],
        },
      },
    )
  },
})

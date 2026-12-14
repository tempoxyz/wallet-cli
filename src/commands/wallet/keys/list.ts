/**
 * `tempo wallet keys list`: lists the named access keys of the network, with each limit's amount
 * left, which the chain reports, so an agent's spend shows across machines.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../../internal/Authorization.ts'
import * as Context from '../../../internal/Context.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Output from '../../../internal/Output.ts'
import * as RemotePayer from '../../../internal/RemotePayer.ts'
import * as Render from '../../../internal/Render.ts'
import * as Rpc from '../../../internal/Rpc.ts'
import * as Tokens from '../../../internal/Tokens.ts'

export default Cli.command({
  description: 'List the named access keys, with the amount left of each limit.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: z.object({
    keys: z.array(
      z.object({
        address: z.string(),
        expired: z.boolean(),
        expiresAt: z.string().nullable(),
        kind: z.enum(['external', 'local', 'login']).describe("login for the session's access key"),
        limits: z
          .array(Output.limit.extend({ remaining: z.string().nullable() }))
          .nullable()
          .or(z.literal('unknown'))
          .describe(
            'The spending limits, null for unlimited spending, or unknown for an incomplete record',
          ),
        name: z.string(),
        published: z
          .boolean()
          .nullable()
          .describe('Whether the chain registered the access key. Null when the read failed'),
        revoked: z
          .boolean()
          .nullable()
          .describe('Whether the user revoked the access key. Null when the read failed'),
        tempoId: z
          .object({
            device: z
              .string()
              .nullable()
              .describe("The name on Tempo ID's connections page, or null for another flow"),
            live: z.boolean().describe("Whether Tempo ID's connection lists the access key"),
          })
          .nullable()
          .describe('How Tempo ID lists the access key, or null if Tempo ID did not answer'),
      }),
    ),
    others: z
      .array(
        z.object({
          address: z.string(),
          device: z.string().nullable(),
          expiresAt: z.string(),
        }),
      )
      .describe("The live access keys of the CLI's connection that this machine does not hold"),
    network: z.string(),
    remotePayer: z
      .string()
      .nullable()
      .describe('The address that pays on EVM chains, or null before the first EVM payment'),
  }),
  render(data) {
    const state = (key: (typeof data.keys)[number]) => {
      if (key.revoked) return Render.paint('red', 'revoked')
      if (key.expired) return Render.paint('yellow', 'expired')
      if (key.revoked === null) return Render.paint('dim', 'unknown')
      if (key.published === false) return 'unused'
      return Render.paint('green', 'active')
    }
    const lines = [
      data.keys.length
        ? Render.table({
            columns: ['NAME', 'KIND', 'STATE', 'EXPIRES', 'LIMITS', 'ADDRESS'],
            rows: data.keys.map((key) => [
              Render.paint('bold', key.name),
              key.kind,
              state(key),
              Render.date(key.expiresAt),
              key.limits === null || key.limits === 'unknown'
                ? (key.limits ?? 'unlimited')
                : key.limits
                    .map((limit) => {
                      const left = limit.remaining === null ? '' : ` (${limit.remaining} left)`
                      return `${Render.amount(limit.limit, limit.symbol)}${left}`
                    })
                    .join(', ') || null,
              Render.paint('dim', key.address),
            ]),
          })
        : Render.paint('dim', `No access keys on ${data.network}.`),
    ]
    if (data.others.length)
      lines.push(
        '',
        `${data.others.length} more live access ${data.others.length === 1 ? 'key' : 'keys'} on Tempo ID that this machine does not hold.`,
      )
    if (data.remotePayer)
      lines.push('', `${Render.paint('dim', 'Remote payer')}  ${data.remotePayer}`)
    return lines.join('\n')
  },
  async run(c) {
    const context = Context.from(c)
    const session = await Context.session(context)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const [entries, payer, connection] = await Promise.all([
      Keys.list(store),
      RemotePayer.load(store, { account: Context.account(session), env: context.env }),
      // The connection reads the names that the device grant gave each access key.
      accounts.connection.get().catch(() => undefined),
    ])
    const live = new Map(
      (connection?.accessKeys ?? [])
        .filter((entry) => entry.chainId === context.network.chainId)
        .map((entry) => [entry.address.toLowerCase(), entry]),
    )

    const states = await Promise.all(
      entries.map((entry) =>
        // An access key of an earlier login acts for its own account, so the chain holds it there.
        Rpc.accessKey(context.network, {
          account: entry.account,
          address: entry.address,
          tokens: (entry.limits ?? []).map((limit) => limit.token),
        }),
      ),
    )

    return {
      keys: entries.map((entry, index) => {
        const state = states[index]
        return {
          address: entry.address,
          expired: Boolean(entry.expiresAt && entry.expiresAt <= Date.now()),
          expiresAt: Authorization.iso(entry.expiresAt),
          kind: entry.kind,
          limits: Keys.limits(entry, {
            policy: state?.spendPolicy,
            map: (limit, position) => {
              const amount = state?.remaining[position]?.amount
              return {
                ...limit,
                remaining:
                  state?.published === false
                    ? limit.limit
                    : amount === undefined
                      ? null
                      : Tokens.format(amount),
              }
            },
          }),
          name: entry.name,
          published: state ? (state.published ?? null) : null,
          revoked: state ? (state.revoked ?? null) : null,
          tempoId: connection
            ? {
                device: live.get(entry.address.toLowerCase())?.device ?? null,
                live: live.has(entry.address.toLowerCase()),
              }
            : null,
        }
      }),
      others: [...live.values()]
        .filter(
          (entry) =>
            !entries.some((local) => local.address.toLowerCase() === entry.address.toLowerCase()),
        )
        .map((entry) => ({
          address: entry.address,
          device: entry.device,
          expiresAt: new Date(entry.expiresAt).toISOString(),
        })),
      network: context.network.name,
      remotePayer: payer?.address ?? null,
    }
  },
})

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
        limits: z.array(Output.limit.extend({ remaining: z.string().nullable() })),
        name: z.string(),
        published: z.boolean().describe('Whether the chain registered the access key'),
        revoked: z.boolean(),
      }),
    ),
    network: z.string(),
    remotePayer: z
      .string()
      .nullable()
      .describe('The address that pays on EVM chains, or null before the first EVM payment'),
  }),
  async run(c) {
    const context = Context.from(c)
    const session = await Context.session(context)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const [entries, payer] = await Promise.all([
      Keys.list(store),
      RemotePayer.load(store, { account: Context.account(session), env: context.env }),
    ])

    const states = await Promise.all(
      entries.map((entry) =>
        // An access key of an earlier login acts for its own account, so the chain holds it there.
        Rpc.accessKey(context.network, {
          account: entry.account,
          address: entry.address,
          tokens: entry.limits.map((limit) => limit.token),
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
          limits: entry.limits.map((limit, position) => {
            const amount = state?.remaining[position]?.amount
            return {
              ...limit,
              remaining: state?.published
                ? amount === undefined
                  ? null
                  : Tokens.format(amount)
                : limit.limit,
            }
          }),
          name: entry.name,
          published: state?.published ?? false,
          revoked: state?.revoked ?? false,
        }
      }),
      network: context.network.name,
      remotePayer: payer?.address ?? null,
    }
  },
})

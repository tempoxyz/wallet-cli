/**
 * `tempo wallet whoami`: shows the signed-in user, the Tempo Account, the access key that signs,
 * and the account's balances, read in one batch.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../internal/Authorization.ts'
import * as Context from '../../internal/Context.ts'
import * as Keys from '../../internal/Keys.ts'
import * as Output from '../../internal/Output.ts'
import * as Rpc from '../../internal/Rpc.ts'
import * as Tokens from '../../internal/Tokens.ts'

export default Cli.command({
  description: 'Show who you are: the user, the Tempo Account, its access keys, and its balances.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: z.object({
    account: z.string(),
    balances: z.array(
      z.object({ amount: z.string(), symbol: z.string().nullable(), token: z.string() }),
    ),
    email: z.string().nullable(),
    key: z
      .object({
        address: z.string(),
        expiresAt: z.string().nullable(),
        limits: z.array(Output.limit.extend({ remaining: z.string().nullable() })),
        name: z.string(),
        published: z.boolean().describe('Whether the chain registered the access key'),
      })
      .nullable()
      .describe('The access key that signs'),
    keys: z.number().describe('How many named access keys the store holds'),
    network: z.string(),
    ready: z.boolean().describe('Whether the access key can sign and the balance read succeeded'),
  }),
  async run(c) {
    const context = Context.from(c)
    const session = await Context.session(context)
    const account = Context.account(session)
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const entries = await Keys.list(store)
    const signer = await Context.signer(context).catch(() => undefined)
    const entry = signer ? entries.find((entry) => entry.address === signer.address) : undefined

    const [tokens, primary] = await Promise.all([
      Tokens.list(context.network.chainId),
      Tokens.primary(context.network),
    ])
    const [balances, state] = await Promise.all([
      Rpc.balances(context.network, { account, tokens }).catch(() => undefined),
      signer
        ? Rpc.accessKey(context.network, {
            account,
            address: signer.address,
            tokens: entry?.limits.map((limit) => limit.token) ?? [],
          })
        : undefined,
    ])

    const expired = Boolean(entry?.expiresAt && entry.expiresAt <= Date.now())
    return {
      account,
      balances: (balances ?? [])
        .filter((balance) => balance.amount > 0n || balance.address === primary.address)
        .map((balance) => ({
          amount: Tokens.format(balance.amount),
          symbol: balance.symbol ?? null,
          token: balance.address,
        })),
      email: session.user?.email ?? null,
      key:
        signer && entry
          ? {
              address: signer.address,
              expiresAt: Authorization.iso(entry.expiresAt),
              limits: entry.limits.map((limit, index) => {
                const amount = state?.remaining[index]?.amount
                return {
                  ...limit,
                  // Before its first transaction, the chain holds no limit, so the whole limit is left.
                  remaining: state?.published
                    ? amount === undefined
                      ? null
                      : Tokens.format(amount)
                    : limit.limit,
                }
              }),
              name: entry.name,
              published: state?.published ?? false,
            }
          : null,
      keys: entries.length,
      network: context.network.name,
      ready: Boolean(signer) && !expired && !state?.revoked && balances !== undefined,
    }
  },
})

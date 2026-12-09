/**
 * `tempo wallet whoami`: shows the signed-in user, the Tempo Account, the access key that signs,
 * and the account's balances, read in one batch.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../internal/Authorization.ts'
import * as Chains from '../../internal/Chains.ts'
import * as Context from '../../internal/Context.ts'
import * as Keys from '../../internal/Keys.ts'
import * as Output from '../../internal/Output.ts'
import * as RemotePayer from '../../internal/RemotePayer.ts'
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
        published: z
          .boolean()
          .nullable()
          .describe('Whether the chain registered the access key. Null when the read failed'),
      })
      .nullable()
      .describe('The access key that signs'),
    keys: z.number().describe('How many named access keys the store holds'),
    network: z.string(),
    ready: z.boolean().describe('Whether the access key can sign and the balance read succeeded'),
    remotePayer: z
      .object({
        address: z.string(),
        balances: z.array(
          z.object({
            amount: z.string().nullable().describe('USDC, or null if the read failed'),
            network: z.string(),
          }),
        ),
      })
      .nullable()
      .describe('The account that pays on EVM chains, or null before the first EVM payment'),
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

    const [tokens, primary, payer, destinations] = await Promise.all([
      Tokens.list(context.network.chainId),
      Tokens.primary(context.network),
      RemotePayer.load(store, { account, env: context.env }),
      Chains.destinations(context.env, { chainId: context.network.chainId }),
    ])
    const [balances, state, held] = await Promise.all([
      Rpc.balances(context.network, { account, tokens }).catch(() => undefined),
      signer
        ? Rpc.accessKey(context.network, {
            account,
            address: signer.address,
            tokens: entry?.limits.map((limit) => limit.token) ?? [],
          })
        : undefined,
      Promise.all(
        payer
          ? destinations.map((destination) =>
              Chains.balance(destination, { owner: payer.address }).catch(() => undefined),
            )
          : [],
      ),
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
                  remaining:
                    state?.published === false
                      ? limit.limit
                      : amount === undefined
                        ? null
                        : Tokens.format(amount),
                }
              }),
              name: entry.name,
              published: state ? (state.published ?? null) : null,
            }
          : null,
      keys: entries.length,
      network: context.network.name,
      // A failed chain read leaves the revoked state unknown, so the access key is not ready.
      ready: Boolean(signer) && !expired && state?.revoked === false && balances !== undefined,
      remotePayer: payer
        ? {
            address: payer.address,
            balances: destinations.map((destination, index) => {
              const amount = held[index]
              return {
                amount: amount === undefined ? null : Tokens.format(amount),
                network: destination.name,
              }
            }),
          }
        : null,
    }
  },
})

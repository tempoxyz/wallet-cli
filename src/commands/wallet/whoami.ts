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
import * as Render from '../../internal/Render.ts'
import * as Rpc from '../../internal/Rpc.ts'
import * as Tokens from '../../internal/Tokens.ts'
import * as Wallet from '../../internal/Wallet.ts'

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
      })
      .nullable()
      .describe("The access key that signs, or an unsecured wallet's owner key"),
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
    unsecured: z
      .boolean()
      .describe(
        'Whether the account is an unsecured wallet, whose owner key lives only on this machine until `login` claims it',
      ),
  }),
  render(data) {
    const { key, remotePayer } = data
    const amounts = Render.align(data.balances.map((balance) => balance.amount))
    const limits =
      key?.limits === 'unknown'
        ? ['unknown']
        : key?.limits?.map((limit) => {
            const period = limit.period ? ` per ${limit.period}` : ''
            const left = limit.remaining === null ? '' : `, ${limit.remaining} left`
            return `${Render.amount(limit.limit, limit.symbol)}${period}${left}`
          })
    const expires = Render.date(key?.expiresAt)
    const payer = remotePayer?.balances
      .map((balance) => `${balance.network} ${balance.amount ?? '?'} USDC`)
      .join(', ')
    return [
      Render.fields([
        ['Email', data.email],
        ['Account', data.account],
        [
          'Owner',
          data.unsecured
            ? Render.paint(
                'yellow',
                'a key on this machine only. Run tempo wallet login to secure it',
              )
            : null,
        ],
        ['Network', data.network],
        [
          'Access key',
          key ? `${Render.paint('bold', key.name)}  ${Render.paint('dim', key.address)}` : 'none',
        ],
        ['Expires', expires],
        ...(key?.limits === null ? [['Limits', 'unlimited'] as const] : []),
        ...(limits ?? []).map((limit, index) => [index ? '' : 'Limits', limit] as const),
        ['Stored', `${data.keys} named access ${data.keys === 1 ? 'key' : 'keys'}`],
        ['Remote payer', remotePayer ? `${remotePayer.address}${payer ? `  ${payer}` : ''}` : null],
        ['Ready', data.ready ? Render.paint('green', 'yes') : Render.paint('yellow', 'no')],
      ]),
      '',
      ...(data.balances.length
        ? data.balances.map(
            (balance, index) => `  ${amounts[index]}  ${balance.symbol ?? balance.token}`,
          )
        : [Render.paint('dim', '  No balances')]),
    ].join('\n')
  },
  async run(c) {
    const context = Context.from(c)
    // Without a session, the unsecured wallet answers, if one exists. `whoami` creates none.
    const holder = await Context.holder(context, { create: false })
    const { account, session, wallet } = holder
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const entries = await Keys.list(store)
    const signer = wallet
      ? undefined
      : await Context.signer(context, { create: false }).catch(() => undefined)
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
            tokens: entry?.limits?.map((limit) => limit.token) ?? [],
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
    const result = {
      account,
      balances: (balances ?? [])
        .filter((balance) => balance.amount > 0n || balance.address === primary.address)
        .map((balance) => ({
          amount: Tokens.format(balance.amount),
          symbol: balance.symbol ?? null,
          token: balance.address,
        })),
      email: session?.user?.email ?? null,
      key: wallet
        ? {
            address: wallet.key.address,
            expiresAt: null,
            limits: [],
            name: Wallet.name,
            published: null,
          }
        : signer && entry
          ? {
              address: signer.address,
              expiresAt: Authorization.iso(entry.expiresAt),
              limits: Keys.limits(entry, {
                policy: state?.spendPolicy,
                map: (limit, index) => {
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
                },
              }),
              name: entry.name,
              published: state ? (state.published ?? null) : null,
            }
          : null,
      keys: entries.length,
      network: context.network.name,
      // A failed chain read leaves the revoked state unknown, so the access key is not ready.
      // An unsecured wallet's owner key signs with no access key, so only the balance read counts.
      ready: wallet
        ? balances !== undefined
        : Boolean(signer) && !expired && state?.revoked === false && balances !== undefined,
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
      unsecured: Boolean(wallet),
    }
    return c.ok(
      result,
      wallet
        ? {
            cta: {
              commands: [{ command: 'login', description: 'Secure the wallet with a passkey' }],
            },
          }
        : undefined,
    )
  },
})

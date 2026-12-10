/**
 * `tempo wallet activity`: lists the Tempo Account's activity from the Tempo API, newest first,
 * with the local name of the access key that signed each item and the MPP service that it paid.
 * `--by` sums the items by service, access key, or day.
 * @module
 */
import { Cli, z } from 'incur'

import * as Activity from '../../internal/Activity.ts'
import * as Context from '../../internal/Context.ts'
import * as Globals from '../../internal/Globals.ts'
import * as Keys from '../../internal/Keys.ts'
import * as Render from '../../internal/Render.ts'
import * as Tokens from '../../internal/Tokens.ts'

const item = z.object({
  amount: z.string().nullable().describe('The amount, in token units'),
  counterparty: z
    .string()
    .nullable()
    .describe('The recipient of an outgoing transfer, the sender of an incoming one'),
  currency: z.string().nullable().describe('The currency that the token tracks, such as USD'),
  destination: z
    .object({ amount: z.string(), symbol: z.string().nullable(), token: z.string() })
    .nullable()
    .describe('What a swap returned. Null for other items'),
  direction: z.enum(['in', 'out']),
  hash: z.string().describe("The transaction's hash"),
  id: z.string(),
  key: z.string().nullable().describe('The local name of the access key that signed'),
  memo: z.string().nullable(),
  service: z.string().nullable().describe('The MPP service that the transfer paid'),
  signer: z
    .string()
    .nullable()
    .describe("self for the account's owner, else the access key's address"),
  symbol: z.string().nullable(),
  timestamp: z.string(),
  title: z.string(),
  token: z.string().nullable(),
  type: z.string().describe('The activity type, such as transfer, mint, or swap'),
})

export default Cli.command({
  description:
    "List the Tempo Account's activity, newest first. --key filters by the named access key that signed.",
  examples: [
    { description: 'The last 7 days of transfers', options: { since: '7d', type: ['transfer'] } },
    { description: 'Spend per MPP service this month', options: { by: 'service', since: '30d' } },
  ],
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    by: z
      .enum(Activity.groupings)
      .optional()
      .describe('Sum the items by service, access key, or UTC day'),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('The most items to read. Defaults to 20, or 500 with --by'),
    service: z.string().optional().describe('Only the payments to this MPP service'),
    since: z
      .string()
      .optional()
      .describe('Only the items after this time: a duration, such as 7d, or a date'),
    token: z
      .string()
      .optional()
      .describe('Only the items that move this token: a symbol or an address'),
    type: z
      .array(z.string())
      .optional()
      .describe(
        'Only the items of these activity types, such as transfer or swap. Repeat or separate with commas',
      ),
  }),
  output: z.object({
    account: z.string(),
    groups: z
      .array(
        z.object({
          count: z.number(),
          name: z
            .string()
            .nullable()
            .describe('The service, access key, or day. null for items without one'),
          totals: z.array(
            z.object({
              in: z.string(),
              out: z.string(),
              symbol: z.string().nullable(),
              token: z.string(),
            }),
          ),
        }),
      )
      .optional()
      .describe('The totals of each group, with --by'),
    items: z.array(item),
    more: z.boolean().describe('Whether older items exist beyond those read'),
    network: z.string(),
  }),
  render(data) {
    type Total = NonNullable<typeof data.groups>[number]['totals'][number]
    const sum = (totals: readonly Total[], side: 'in' | 'out') =>
      totals
        .filter((total) => Number(total[side]) !== 0)
        .map((total) => Render.amount(total[side], total.symbol))
        .join(', ') || null
    if (data.groups)
      return Render.table({
        columns: ['GROUP', 'ITEMS', 'IN', 'OUT'],
        right: [1],
        rows: data.groups.map((group) => [
          group.name ?? Render.paint('dim', '(none)'),
          String(group.count),
          sum(group.totals, 'in'),
          sum(group.totals, 'out'),
        ]),
      })
    if (!data.items.length) return Render.paint('dim', `No activity on ${data.network}.`)
    const now = Date.now()
    const table = Render.table({
      columns: ['TIME', 'DESCRIPTION', 'FROM / TO', 'KEY', 'AMOUNT'],
      right: [4],
      rows: data.items.map((item) => {
        const symbol = item.symbol ?? (item.token && Render.short(item.token))
        const description = (() => {
          if (item.destination)
            return `Swapped ${symbol} for ${item.destination.symbol ?? Render.short(item.destination.token)}`
          if (item.type === 'mint') return `Minted ${symbol}`
          if (item.service && item.direction === 'out') return `Paid ${item.service}`
          if (item.type === 'transfer')
            return `${item.direction === 'in' ? 'Received' : 'Sent'} ${symbol}`
          return item.title
        })()
        const counterparty = (() => {
          if (item.destination)
            return `${symbol} → ${item.destination.symbol ?? Render.short(item.destination.token)}`
          return item.counterparty && Render.short(item.counterparty)
        })()
        const amount = (() => {
          if (item.amount === null) return null
          const value =
            item.currency === 'USD' ? `$${item.amount}` : Render.amount(item.amount, item.symbol)
          if (item.destination) return value
          return item.direction === 'in'
            ? Render.paint('green', `+${value}`)
            : Render.paint('red', `-${value}`)
        })()
        return [
          Render.paint('dim', Render.date(item.timestamp, { now, relative: true }) ?? ''),
          description,
          counterparty && Render.paint('dim', counterparty),
          item.key,
          amount,
        ]
      }),
    })
    return data.more ? `${table}\n\n${Render.paint('dim', 'Older items exist.')}` : table
  },
  async run(c) {
    const context = Context.from(c)
    const { account } = await Context.holder(context, { create: false })
    const accounts = await context.accounts()
    const store = accounts.config.store as never
    const entries = await Keys.list(store)
    // Only the --key flag filters. TEMPO_ACCESS_KEY selects the signer of other commands.
    const keyName = Globals.read(c).key
    const signer = keyName
      ? (await Keys.get(store, { name: keyName })).address.toLowerCase()
      : undefined
    const service = c.options.service?.toLowerCase()

    const [token, since] = await Promise.all([
      c.options.token ? Tokens.resolve(context.network, c.options.token) : undefined,
      c.options.since ? Activity.since(c.options.since) : undefined,
    ])
    const { items, more } = await Activity.list(context.network, {
      account,
      entries,
      env: context.env,
      filter:
        signer || service
          ? (entry) =>
              (!signer || entry.signer?.toLowerCase() === signer) &&
              (!service || entry.service?.toLowerCase() === service)
          : undefined,
      limit: c.options.limit ?? (c.options.by ? 500 : 20),
      since,
      token: token?.address,
      types: c.options.type
        ?.flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    })

    return c.ok(
      {
        account,
        ...(c.options.by ? { groups: Activity.group(items, c.options.by) } : {}),
        items,
        more,
        network: context.network.name,
      },
      more
        ? {
            cta: {
              commands: [
                { command: `activity --limit ${items.length * 2}`, description: 'Read more items' },
              ],
            },
          }
        : undefined,
    )
  },
})

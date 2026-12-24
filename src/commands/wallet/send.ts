/**
 * `tempo wallet send`: sends a TIP-20 transfer with the signing access key, optionally with a
 * memo. `--dry-run` previews the balance and the fee without signing. Without a terminal, `--yes`
 * confirms. `--idempotency-key` sends at most once per key.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Errors from '../../internal/Errors.ts'
import * as Login from '../../internal/Login.ts'
import * as Network from '../../internal/Network.ts'
import * as Process from '../../internal/Process.ts'
import * as Render from '../../internal/Render.ts'
import * as Tokens from '../../internal/Tokens.ts'
import * as Transfer from '../../internal/Transfer.ts'

export default Cli.command({
  args: z.object({
    amount: z.string().describe('The amount, in token units, such as 1.5'),
    token: z.string().describe('The token: a symbol, such as USDC.e, or an address'),
    to: z.string().describe("The recipient's address"),
  }),
  description: 'Send tokens to an address.',
  examples: [
    {
      args: { amount: '1.5', to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', token: 'USDC.e' },
      options: { dryRun: true },
    },
    {
      args: { amount: '1.5', to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', token: 'USDC.e' },
      options: { memo: 'invoice-42', yes: true },
    },
  ],
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    dryRun: z.boolean().default(false).describe('Preview the balance and the fee without signing'),
    feeToken: z
      .string()
      .optional()
      .describe(
        'The token that pays the fee. Defaults to the account fee token, else the sent token',
      ),
    idempotencyKey: z
      .string()
      .optional()
      .describe('Send at most once per key. A retry with the key returns the recorded result'),
    memo: z
      .string()
      .optional()
      .describe('A memo: up to 32 bytes of text, or 0x and 64 hex characters'),
    yes: z
      .boolean()
      .default(false)
      .describe('Confirm without a prompt. Required without a terminal'),
  }),
  output: z.object({
    amount: z.string().describe('The amount, in token units'),
    balance: z
      .string()
      .optional()
      .describe('The balance of the token before the transfer. Only for --dry-run'),
    dryRun: z.boolean(),
    fee: z
      .string()
      .nullable()
      .optional()
      .describe('The estimated fee, in fee token units. Only for --dry-run'),
    feeToken: z.string().optional().describe('The token that pays the fee. Only for --dry-run'),
    from: z.string(),
    hash: z.string().nullable().describe('The transaction. Absent for --dry-run'),
    idempotentReplay: z
      .boolean()
      .optional()
      .describe('true if the idempotency key sent the transfer before, and nothing was sent now'),
    memo: z.string().nullable().describe('The bytes32 memo'),
    network: z.string(),
    status: z.enum(['dry_run', 'pending', 'reverted', 'success']),
    sufficient: z
      .boolean()
      .optional()
      .describe('Whether the balances cover the amount and the fee. Only for --dry-run'),
    symbol: z.string().nullable(),
    to: z.string(),
    token: z.string(),
    url: z.string().nullable().describe("The transaction's page on the explorer"),
  }),
  render(data) {
    const label = Render.amount(data.amount, data.symbol ?? data.token)
    const headline = (() => {
      if (data.status === 'dry_run')
        return data.sufficient === false
          ? Render.paint('yellow', `Dry run: the balance does not cover ${label} and the fee.`)
          : `Dry run: ${label} to ${data.to}. Nothing was signed.`
      if (data.status === 'reverted')
        return Render.paint('red', `The transfer of ${label} reverted.`)
      if (data.status === 'pending')
        return Render.paint('yellow', `Sent ${label}. The transfer is pending.`)
      return Render.paint(
        'green',
        `Sent ${label}${data.idempotentReplay ? ' before. Nothing was sent now' : ''}.`,
      )
    })()
    return [
      headline,
      '',
      Render.fields([
        ['From', data.from],
        ['To', data.to],
        ['Memo', data.memo],
        ['Balance', data.balance && Render.amount(data.balance, data.symbol)],
        [
          'Fee',
          data.fee &&
            Render.amount(data.fee, data.feeToken === data.token ? data.symbol : data.feeToken),
        ],
        ['Network', data.network],
        ['Transaction', data.url ?? data.hash],
      ]),
    ].join('\n')
  },
  async run(c) {
    const context = Context.from(c, {
      onCode: Login.onCode({ browser: false }),
      submission: c.options.idempotencyKey === undefined ? undefined : { sent: false },
    })
    const to = await Transfer.recipient(c.args.to)
    const [token, feeToken] = await Promise.all([
      Tokens.resolve(context.network, c.args.token),
      c.options.feeToken ? Tokens.resolve(context.network, c.options.feeToken) : undefined,
    ])
    const amount = Tokens.parse(c.args.amount, token.decimals)
    if (amount === 0n) throw Errors.usage('The amount is zero. Pass an amount greater than zero.')
    const memo = c.options.memo === undefined ? undefined : Transfer.memo(c.options.memo)
    const options = {
      amount,
      feeToken,
      idempotencyKey: c.options.idempotencyKey,
      memo,
      to,
      token,
    }
    const label = `${Tokens.format(amount, token.decimals)} ${token.symbol ?? token.address}`

    if (c.options.dryRun) {
      // A preview signs nothing, so it creates no wallet.
      const from = (
        await Context.holder(context, { create: false })
      ).account.toLowerCase() as `0x${string}`
      const preview = await Transfer.preview(context.network, { ...options, from })
      return c.ok(
        {
          amount: Tokens.format(amount, token.decimals),
          ...preview,
          dryRun: true,
          from,
          hash: null,
          memo: memo ?? null,
          network: context.network.name,
          status: 'dry_run' as const,
          symbol: token.symbol ?? null,
          to,
          token: token.address,
          url: null,
        },
        {
          cta: {
            commands: [
              {
                // The reviewed command runs on the same network, with the same access key.
                command: Network.command(
                  context.network,
                  [
                    'send',
                    c.args.amount,
                    token.address,
                    to,
                    '--fee-token',
                    preview.feeToken,
                    ...(c.options.memo === undefined ? [] : ['--memo', memo as string]),
                    ...(c.options.idempotencyKey === undefined
                      ? []
                      : ['--idempotency-key', c.options.idempotencyKey]),
                    ...(context.keyName ? ['--key', context.keyName] : []),
                    '--yes',
                  ]
                    .map(Process.quote)
                    .join(' '),
                ),
                description: `Send ${label} to ${to}`,
              },
            ],
          },
        },
      )
    }

    await Process.confirm(`Send ${label} to ${to} on ${context.network.name}?`, {
      yes: c.options.yes,
    })
    const result = await Transfer.send(context, options)
    return c.ok(result, {
      cta: {
        commands: [
          {
            command: Network.command(context.network, `tx status ${result.hash}`),
            description: 'Show the transaction',
          },
          {
            command: Network.command(context.network, 'balance'),
            description: 'Show the balances',
          },
        ],
      },
    })
  },
})

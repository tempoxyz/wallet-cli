/**
 * `tempo wallet receive`: requests a payment with a unique memo, and shows the address, the
 * amount, and the memo that the payer sends. `--qr` draws a QR code of the address in the human
 * output. `--wait` waits for the transfer that carries the memo.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Network from '../../internal/Network.ts'
import * as Process from '../../internal/Process.ts'
import * as Receive from '../../internal/Receive.ts'
import * as Tokens from '../../internal/Tokens.ts'

export default Cli.command({
  args: z.object({
    amount: z.string().describe('The amount to receive, in token units, such as 10'),
    token: z
      .string()
      .optional()
      .describe(
        "The token: a symbol, such as USDC.e, or an address. Defaults to the network's primary token",
      ),
  }),
  description: 'Request a payment with a unique memo, and optionally wait for it.',
  examples: [
    { args: { amount: '10', token: 'USDC.e' }, options: { note: 'invoice 42' } },
    { args: { amount: '10', token: 'USDC.e' }, options: { timeout: 600, wait: true } },
  ],
  mcp: { annotations: { idempotentHint: false, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    note: z.string().optional().describe('A note of up to 20 bytes at the start of the memo'),
    qr: z.boolean().default(false).describe('Draw a QR code of the address in the human output'),
    timeout: z.coerce.number().positive().default(300).describe('The seconds that --wait waits'),
    wait: z.boolean().default(false).describe('Wait for the transfer with the memo'),
  }),
  output: z.object({
    address: z.string().describe('The Tempo Account that receives'),
    amount: z.string(),
    from: z.string().nullable().describe('The payer. Only with --wait'),
    hash: z.string().nullable().describe('The transfer. Only with --wait'),
    memo: z.string().describe('The bytes32 memo that the payer sends with the transfer'),
    network: z.string(),
    note: z.string().nullable(),
    received: z
      .string()
      .nullable()
      .describe('The amount received, in token units. Only with --wait'),
    status: z.enum(['received', 'requested']),
    symbol: z.string().nullable(),
    token: z.string(),
    url: z.string().nullable().describe("The transfer's page on the explorer"),
  }),
  async run(c) {
    const context = Context.from(c)
    const address = Context.account(await Context.session(context))
    const token = c.args.token
      ? await Tokens.resolve(context.network, c.args.token)
      : await Tokens.primary(context.network)
    const amount = Tokens.parse(c.args.amount, token.decimals)
    const memo = Receive.memo(c.options.note)
    const request = {
      address,
      amount: Tokens.format(amount, token.decimals),
      memo,
      network: context.network.name,
      note: c.options.note ?? null,
      symbol: token.symbol ?? null,
      token: token.address,
    }
    const label = `${request.amount} ${token.symbol ?? token.address}`
    // A QR code is for a person, so structured output never draws one.
    const encode = c.options.qr && !c.formatExplicit ? (await import('qr')).default : undefined
    const show = (suffix = '') => {
      if (encode) Process.progress(encode(address, 'term'))
      Process.progress(`Send ${label} to ${address} with memo ${memo}.${suffix}`)
    }

    if (!c.options.wait) {
      show()
      return c.ok(
        {
          ...request,
          from: null,
          hash: null,
          received: null,
          status: 'requested' as const,
          url: null,
        },
        {
          cta: {
            commands: [
              {
                command: `send ${request.amount} ${token.address} ${address} --memo ${memo}`,
                description: 'The command that the payer runs',
              },
            ],
          },
        },
      )
    }

    const transfer = await Receive.wait(context.network, {
      account: address,
      amount,
      memo,
      onReady: () => show(` Waiting up to ${c.options.timeout} s.`),
      timeout: c.options.timeout,
      token: token.address,
    })
    return c.ok(
      {
        ...request,
        from: transfer.from,
        hash: transfer.hash,
        received: Tokens.format(transfer.amount, token.decimals),
        status: 'received' as const,
        url: Network.txUrl(context.network, transfer.hash) ?? null,
      },
      {
        cta: {
          commands: [
            {
              command: Network.command(context.network, `tx status ${transfer.hash}`),
              description: 'Show the transfer',
            },
          ],
        },
      },
    )
  },
})

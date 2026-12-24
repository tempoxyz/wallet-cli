/**
 * `tempo wallet receive`: requests a payment with a unique memo, and shows the address, the
 * amount, and the memo that the payer sends. `--qr` draws a QR code of the address in the human
 * output. `--wait` waits for the transfer that carries the memo.
 * @module
 */
import { Cli, z } from 'incur'

import * as Context from '../../internal/Context.ts'
import * as Errors from '../../internal/Errors.ts'
import * as Network from '../../internal/Network.ts'
import * as Process from '../../internal/Process.ts'
import * as Receive from '../../internal/Receive.ts'
import * as Render from '../../internal/Render.ts'
import * as TempoId from '../../internal/TempoId.ts'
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
    {
      args: { amount: '10', token: 'USDC.e' },
      description: 'Wait again for a memo after a timeout',
      options: { fromBlock: 1200, memo: '0x…', wait: true },
    },
  ],
  // Without a login, the first call creates the unsecured wallet and writes its key.
  mcp: {
    annotations: {
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    fromBlock: z.coerce
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('The first block that --wait reads, such as the block of an earlier wait'),
    memo: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .optional()
      .describe('A memo of an earlier request, 0x and 64 hex characters, in place of a new one'),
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
    link: z.string().describe('A page on Tempo ID where the payer signs in and pays the request'),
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
  render(data) {
    const label = Render.amount(data.amount, data.symbol ?? data.token)
    if (data.status === 'received')
      return [
        Render.paint(
          'green',
          `Received ${Render.amount(data.received ?? data.amount, data.symbol ?? data.token)}.`,
        ),
        '',
        Render.fields([
          ['From', data.from],
          ['To', data.address],
          ['Memo', data.memo],
          ['Note', data.note],
          ['Network', data.network],
          ['Transaction', data.url ?? data.hash],
        ]),
      ].join('\n')
    // stderr already shows the address, the memo, and the pay link.
    const note = data.note ? ` Note: ${data.note}.` : ''
    return Render.paint('dim', `The request for ${label} is open on ${data.network}.${note}`)
  },
  async run(c) {
    const context = Context.from(c)
    const { account: address } = await Context.holder(context)
    const token = c.args.token
      ? await Tokens.resolve(context.network, c.args.token)
      : await Tokens.primary(context.network)
    const amount = Tokens.parse(c.args.amount, token.decimals)
    if (c.options.memo && c.options.note !== undefined)
      throw Errors.usage('A --memo of an earlier request holds its note. Remove --note.')
    const memo =
      (c.options.memo?.toLowerCase() as `0x${string}` | undefined) ?? Receive.memo(c.options.note)
    const formatted = Tokens.format(amount, token.decimals)
    const request = {
      address,
      amount: formatted,
      // Without a redirect, the page of a device-grant app shows the payment and stays open.
      link: `${context.network.idUrl}/pay?${new URLSearchParams({
        amount: formatted,
        chain_id: String(context.network.chainId),
        client_id: TempoId.clientId,
        memo,
        to: address,
        token: token.address,
      })}`,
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
      Process.progress(`Or pay on Tempo ID: ${request.link}`)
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
                command: Network.command(
                  context.network,
                  `send ${request.amount} ${token.address} ${address} --memo ${memo}`,
                ),
                description: 'The command that the payer runs',
              },
            ],
          },
        },
      )
    }

    let first: bigint | undefined
    const transfer = await Receive.wait(context.network, {
      account: address,
      amount,
      fromBlock: c.options.fromBlock === undefined ? undefined : BigInt(c.options.fromBlock),
      memo,
      onReady: ({ fromBlock }) => {
        first = fromBlock
        show(` Waiting up to ${c.options.timeout} s.`)
      },
      timeout: c.options.timeout,
      token: token.address,
    }).catch((error: unknown) => {
      if (!(error instanceof Errors.CliError) || error.code !== 'E_POLL_TIMEOUT') throw error
      // The request stays open, so a new wait from the same block finds a transfer that came late.
      const command = `receive ${request.amount} ${token.address} --memo ${memo} --wait --from-block ${first}`
      throw Errors.from(
        'E_POLL_TIMEOUT',
        `No transfer with the memo arrived within ${c.options.timeout} s. The payer can still send it. Run \`tempo wallet ${command}\` to wait again.`,
        {
          cta: [
            {
              command: Network.command(context.network, command),
              description: 'Wait again for the memo',
            },
          ],
        },
      )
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

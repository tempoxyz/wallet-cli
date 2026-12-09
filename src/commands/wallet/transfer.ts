/**
 * `tempo wallet transfer`: the earlier CLI's deprecated name. `--mach` pays a captured MPP
 * challenge in MACH. Without `--mach`, it is `send` under its former name, and a person at a
 * terminal sees a notice of the new name.
 * @module
 */
import { Cli, z } from 'incur'

import * as Errors from '../../internal/Errors.ts'
import * as Human from '../../internal/Human.ts'
import * as Process from '../../internal/Process.ts'
import send from './send.ts'

// `send` declares each of these, so `transfer` takes them as `send` does.
const args = send.args as NonNullable<typeof send.args>
const options = send.options as NonNullable<typeof send.options>
const output = send.output as NonNullable<typeof send.output>

export default Cli.command({
  args: args.partial(),
  description:
    "Pay an MPP challenge in MACH with --mach. Deprecated for tokens: use 'tempo wallet send'.",
  examples: [{ options: { mach: true, maxSpend: '5', mppChallenge: '<WWW-Authenticate>' } }],
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: options.extend({
    credits: z
      .boolean()
      .default(false)
      .describe('Spend MPP Credits. Removed: Tempo ID holds no MPP Credits'),
    mach: z.boolean().default(false).describe('Pay the MPP challenge of --mpp-challenge in MACH'),
    maxSpend: z
      .string()
      .optional()
      .describe('The most to pay for the challenge, in MACH. Defaults to TEMPO_MAX_SPEND'),
    mppChallenge: z.string().optional().describe('The MPP challenge: a WWW-Authenticate value'),
    mppChallengeFile: z
      .string()
      .optional()
      .describe('A file that holds the MPP challenge, such as a captured response'),
    mppClientId: z
      .string()
      .optional()
      .describe("The app identifier whose fingerprint the transfer's memo carries"),
  }),
  output: z.union([
    output,
    z.object({
      amount: z.string().describe('The charge, in MACH'),
      chainId: z.number(),
      challengeId: z.string(),
      dryRun: z.boolean(),
      hash: z.string().nullable().describe('The transaction. Absent for --dry-run'),
      maxSpend: z.string().nullable().describe('The spending cap, in MACH. Absent without one'),
      network: z.string(),
      rawAmount: z.string().describe('The charge, in MACH base units'),
      recipients: z
        .array(z.string())
        .describe('The addresses that the challenge pays, its split recipients included'),
      settlementCurrency: z.string().describe("The challenge's token"),
      token: z.literal('MACH'),
      wallet: z.string().nullable().describe('The Tempo Account that paid. Absent for --dry-run'),
    }),
  ]),
  render: Human.render,
  async run(c) {
    const { options } = c
    if (options.credits)
      throw Errors.usage(
        "MPP Credits were a feature of the wallet.tempo app, which the CLI no longer uses. Pay with --mach, or use 'tempo wallet send'.",
      )

    if (options.mach) {
      // A MACH payment pays only the challenge, so a token transfer's input would pass unused.
      const unused = [
        ...(Object.values(c.args).some((value) => value !== undefined)
          ? ['<amount> <token> <to>']
          : []),
        ...(options.feeToken === undefined ? [] : ['--fee-token']),
        ...(options.idempotencyKey === undefined ? [] : ['--idempotency-key']),
        ...(options.memo === undefined ? [] : ['--memo']),
      ]
      if (unused.length)
        throw Errors.usage(
          `--mach pays only the MPP challenge, so it takes no ${unused.join(', ')}. Remove them, or run \`tempo wallet send\` for a token transfer.`,
        )
      const { pay } = await import('../../internal/request/Challenge.ts')
      return pay(c, {
        challenge: options.mppChallenge,
        clientId: options.mppClientId,
        dryRun: options.dryRun,
        file: options.mppChallengeFile,
        maxSpend: options.maxSpend,
        yes: options.yes,
      })
    }

    const { amount, to, token } = c.args
    if (amount === undefined || token === undefined || to === undefined)
      throw Errors.usage(
        'A token transfer takes an amount, a token, and a recipient. Run `tempo wallet send <amount> <token> <to>`.',
      )
    if (!c.agent)
      Process.progress(
        "Warning: 'tempo wallet transfer <amount> <token> <to>' is deprecated. Use 'tempo wallet send'.",
      )
    // incur types a command's `run` as one that may stream. `send` returns its result once.
    return (await send.run({ ...c, args: { amount, to, token } })) as z.output<typeof output>
  },
})

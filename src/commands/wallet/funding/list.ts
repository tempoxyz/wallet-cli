/**
 * `tempo wallet funding list`: lists the cross-chain funding attempts of the network that no
 * payment spent yet, from local records only.
 * @module
 */
import { Cli, z } from 'incur'

import * as Bridge from '../../../internal/Bridge.ts'
import * as Context from '../../../internal/Context.ts'
import * as Funding from '../../../internal/Funding.ts'
import * as Human from '../../../internal/Human.ts'
import * as Tokens from '../../../internal/Tokens.ts'

export default Cli.command({
  description: 'List the cross-chain funding that no payment spent yet.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: false, readOnlyHint: true } },
  output: z.object({
    network: z.string(),
    operations: z.array(
      z.object({
        amountOut: z.string().nullable().describe('The USDC that the bridge delivers'),
        createdAt: z.string(),
        destination: z.string().describe('The chain that the bridge delivers to, such as base'),
        id: z.string().describe('The ID of the attempt and of its operation'),
        maxAmountIn: z.string().nullable().describe('The most that the bridge may spend on Tempo'),
        payer: z.string().describe('The remote payer, which the bridge delivers to'),
        reference: z.string().nullable().describe("The route's ID of the bridge, once known"),
        route: z.string().nullable().describe('relay or stargate, once quoted'),
        source: z.string().describe('The Tempo Account that the bridge spends from'),
        status: z
          .enum(['claimed', 'not_started', 'submitted'])
          .describe(
            'not_started: nothing moved. claimed: quoted, and possibly sent. submitted: the deposit went out',
          ),
        url: z.string().describe('The request that the funding pays for'),
      }),
    ),
    total: z.number(),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const attempts = Funding.list(context.env).filter(
      (attempt) => attempt.tempoChainId === context.network.chainId,
    )
    const operations = await Promise.all(
      attempts.map(async (attempt) => {
        const operation = await Bridge.operation(context.env, { id: attempt.attemptId })
        const quote = operation?.quote as { maxAmountIn?: unknown } | undefined
        return {
          amountOut: operation ? Tokens.format(operation.request.amountOut) : null,
          createdAt: new Date(attempt.createdAt * 1000).toISOString(),
          destination: attempt.destination.name,
          id: attempt.attemptId,
          maxAmountIn:
            typeof quote?.maxAmountIn === 'bigint' ? Tokens.format(quote.maxAmountIn) : null,
          payer: attempt.payer.toLowerCase(),
          reference: operation?.reference ?? operation?.quote.reference ?? null,
          route: operation?.route ?? null,
          source: attempt.source.toLowerCase(),
          status: (() => {
            if (!operation) return 'not_started' as const
            return operation.reference ? ('submitted' as const) : ('claimed' as const)
          })(),
          url: attempt.url,
        }
      }),
    )
    const first = operations[0]
    return c.ok(
      { network: context.network.name, operations, total: operations.length },
      {
        cta: {
          commands: first
            ? [{ command: `funding recover ${first.id}`, description: 'Check the oldest bridge' }]
            : [],
        },
      },
    )
  },
})

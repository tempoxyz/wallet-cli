/**
 * `tempo wallet funding recover`: asks the route of a funding operation how it stands, and confirms
 * a delivery on the destination. It never quotes or sends. A settled attempt is forgotten, so the
 * request funds again.
 * @module
 */
import { Cli, z } from 'incur'

import * as Bridge from '../../../internal/Bridge.ts'
import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Funding from '../../../internal/Funding.ts'
import * as Human from '../../../internal/Human.ts'
import * as Network from '../../../internal/Network.ts'

export default Cli.command({
  args: z.object({
    id: z.string().describe('The funding operation, from a failed request or `funding list`'),
  }),
  description: 'Check a cross-chain funding operation with its route. It sends nothing.',
  // A settled attempt is forgotten, so a later request funds again.
  mcp: { annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  output: z.object({
    id: z.string(),
    network: z.string(),
    reference: z.string().nullable(),
    status: z
      .enum(['action_required', 'completed', 'not_started', 'pending', 'refunded'])
      .describe(
        'completed: the USDC arrived. refunded: the tokens came back. pending: still in flight. action_required: contact Relay',
      ),
  }),
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    const { env } = context
    const id = c.args.id
    const attempt = Funding.load(env, { id })
    const operation = await Bridge.operation(env, { id })
    if (!attempt && !operation)
      throw Errors.from(
        'E_NOT_FOUND',
        `No funding operation ${Errors.sanitize(id)} exists. Run \`tempo wallet funding list\` to see them.`,
        { cta: [{ command: 'funding list', description: 'List the funding operations' }] },
      )
    const chainId = attempt?.tempoChainId ?? operation?.request.from.chainId
    const network =
      chainId === context.network.chainId
        ? context.network
        : (Network.names
            .map((name) => Network.resolve({ env, network: name }))
            .find((entry) => entry.chainId === chainId) ?? context.network)
    const pending = (reference: string | null) =>
      c.ok(
        { id, network: network.name, reference, status: 'pending' as const },
        {
          cta: {
            commands: [
              {
                command: Network.command(network, `funding recover ${id}`),
                description: 'Check again shortly. Retry the request once it completes',
              },
            ],
          },
        },
      )

    if (!operation) {
      // A young attempt can belong to a request that did not claim its operation yet.
      if (attempt && !Funding.abandoned(attempt)) return pending(null)
      Funding.remove(env, { id })
      return { id, network: network.name, reference: null, status: 'not_started' as const }
    }
    const reference = operation.reference ?? operation.quote.reference
    const status = await Bridge.status(operation, { env, network, seconds: 15 }).catch(() => {
      throw Errors.from(
        'E_NETWORK',
        `${operation.route === 'stargate' ? 'LayerZero Scan' : 'Relay'} did not report funding operation ${Errors.sanitize(id)}. Try again shortly.`,
        { retryable: true },
      )
    })
    if (!status)
      throw Errors.usage(
        `Funding operation ${Errors.sanitize(id)} used a route that ${network.name} does not offer.`,
      )
    if (status === 'pending') return pending(reference)
    if (status === 'completed' || status === 'refunded') Funding.remove(env, { id })
    return {
      id,
      network: network.name,
      reference,
      status: status === 'actionRequired' ? ('action_required' as const) : status,
    }
  },
})

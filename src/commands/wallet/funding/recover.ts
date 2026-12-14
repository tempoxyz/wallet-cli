/**
 * `tempo wallet funding recover`: asks the route of a funding operation how it stands, and keeps
 * attempts whose delivery the route cannot prove. It never quotes or sends. After independent verification,
 * --release removes the reservation without asserting delivery.
 * @module
 */
import { Cli, z } from 'incur'

import * as Bridge from '../../../internal/Bridge.ts'
import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Funding from '../../../internal/Funding.ts'
import * as Human from '../../../internal/Human.ts'
import * as Network from '../../../internal/Network.ts'
import * as Process from '../../../internal/Process.ts'

export default Cli.command({
  args: z.object({
    id: z.string().describe('The funding operation, from a failed request or `funding list`'),
  }),
  description: 'Check a cross-chain funding operation with its route. It sends nothing.',
  mcp: {
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    release: z
      .boolean()
      .default(false)
      .describe(
        'Release the reservation only after verifying settlement with the provider and stopping the original request',
      ),
    yes: z.boolean().default(false).describe('Confirm release without a prompt'),
  }),
  output: z.object({
    id: z.string(),
    network: z.string(),
    reference: z.string().nullable(),
    status: z
      .enum([
        'action_required',
        'balance_checked',
        'not_started',
        'pending',
        'refunded',
        'released',
      ])
      .describe(
        'balance_checked: the payment balance was sufficient, not proof of delivery. released: reservation removed. refunded: the tokens came back. pending: still in flight. action_required: verify the transfer with the bridge provider',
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
      if (attempt && !(await Funding.abandon(env, attempt))) return pending(null)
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
    const base = { id, network: network.name, reference }
    if (status === 'refunded') {
      Funding.remove(env, { id })
      return { ...base, status }
    }
    if (c.options.release && attempt) {
      await Process.confirm(
        'Verify settlement with the bridge provider and stop the original request first. Releasing its USDC can let another request spend it. Release?',
        { yes: c.options.yes },
      )
      Funding.remove(env, { id })
      return { ...base, status: 'released' as const }
    }
    const result = {
      ...base,
      status:
        status === 'actionRequired' ? ('action_required' as const) : ('balance_checked' as const),
    }
    if (!attempt) return result
    return c.ok(result, {
      cta: {
        commands: [
          {
            command: Network.command(network, `funding recover ${id} --release`),
            description:
              'Release only after verifying settlement with the provider and stopping the original request',
          },
        ],
      },
    })
  },
})

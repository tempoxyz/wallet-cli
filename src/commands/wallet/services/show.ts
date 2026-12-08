/**
 * `tempo wallet services show`: shows a service of the MPP service directory, with its paid
 * endpoints, their prices, and its docs.
 * @module
 */
import { Cli, z } from 'incur'

import * as Services from '../../../internal/Services.ts'

export default Cli.command({
  args: z.object({ id: z.string().describe('The service ID, as `services list` shows it') }),
  description: "Show a service's paid endpoints, their prices, and its docs.",
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    refresh: z.boolean().default(false).describe('Fetch the directory, not the cached copy'),
  }),
  output: Services.schema.detail.extend({
    fetchedAt: z
      .string()
      .nullable()
      .describe('When the CLI fetched a stale copy. Null for a fresh directory'),
  }),
  async run(c) {
    const { fetchedAt, services } = await Services.load({
      env: process.env,
      refresh: c.options.refresh,
    })
    const service = Services.find(services, c.args.id)
    const endpoint = service.endpoints[0]
    return c.ok(
      { ...service, fetchedAt },
      {
        cta: {
          commands:
            endpoint && service.serviceUrl
              ? [
                  {
                    command: `tempo request --dry-run ${service.serviceUrl.replace(/\/$/, '')}${endpoint.path}`,
                    description: 'Show the payment of the first endpoint',
                  },
                ]
              : [],
        },
      },
    )
  },
})

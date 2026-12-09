/**
 * `tempo wallet services search`: finds the services of the MPP service directory whose ID, name,
 * description, categories, or tags hold every word of the query.
 * @module
 */
import { Cli, z } from 'incur'

import * as Services from '../../../internal/Services.ts'

export default Cli.command({
  args: z.object({
    query: z
      .string()
      .describe('The words to find in the ID, name, description, categories, or tags'),
  }),
  description: 'Search the MPP service directory. Every word of the query must match.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  options: z.object({
    refresh: z.boolean().default(false).describe('Fetch the directory, not the cached copy'),
  }),
  output: Services.schema.list,
  render: Services.render,
  async run(c) {
    const { fetchedAt, services } = await Services.load({
      env: process.env,
      refresh: c.options.refresh,
    })
    const found = Services.search(services, c.args.query)
    return c.ok(
      { fetchedAt, services: found.map(Services.summary), total: found.length },
      {
        cta: {
          commands: found[0]
            ? [
                {
                  command: `services show ${found[0].id}`,
                  description: "Show the service's endpoints and prices",
                },
              ]
            : [{ command: 'services list', description: 'List every service' }],
        },
      },
    )
  },
})

/**
 * `tempo wallet services list`: lists every service of the MPP service directory.
 * @module
 */
import { Cli, z } from 'incur'

import * as Services from '../../../internal/Services.ts'

export default Cli.command({
  description: 'List every service in the MPP service directory.',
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
    return c.ok(
      { fetchedAt, services: services.map(Services.summary), total: services.length },
      {
        cta: {
          commands: [
            { command: 'services show <id>', description: "Show a service's endpoints and prices" },
            { command: 'services search <query>', description: 'Search the services' },
          ],
        },
      },
    )
  },
})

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
    // The directory names the URL, so the suggestion quotes it for a shell, and needs http(s).
    const url = (() => {
      if (!endpoint || !service.serviceUrl) return undefined
      try {
        const parsed = new URL(`${service.serviceUrl.replace(/\/$/, '')}${endpoint.path}`)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
        return /^[\w.:/?=%~-]+$/.test(parsed.href)
          ? parsed.href
          : `'${parsed.href.replaceAll("'", "'\\''")}'`
      } catch {
        return undefined
      }
    })()
    return c.ok(
      { ...service, fetchedAt },
      {
        cta: {
          commands: url
            ? [
                {
                  command: `tempo request --dry-run ${url}`,
                  description: 'Show the payment of the first endpoint',
                },
              ]
            : [],
        },
      },
    )
  },
})

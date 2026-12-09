/**
 * `tempo wallet services show`: shows a service of the MPP service directory, with its paid
 * endpoints, their prices, and its docs.
 * @module
 */
import { Cli, z } from 'incur'

import * as Render from '../../../internal/Render.ts'
import * as Process from '../../../internal/Process.ts'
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
  render(data) {
    const short = (text: string) => (text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text)
    return [
      `${Render.paint('bold', data.name)}  ${Render.paint('dim', data.id)}`,
      data.description ?? '',
      Render.fields([
        ['Service URL', data.serviceUrl],
        ['Page', data.url],
        ['Categories', data.categories.join(', ') || null],
        ['Docs', data.docs.apiReference ?? data.docs.homepage],
        ['llms.txt', data.docs.llmsTxt],
        ['OpenAPI', data.docs.openapi],
      ]),
      data.endpoints.length
        ? Render.table({
            columns: ['METHOD', 'PATH', 'PRICE', 'INTENT', 'DESCRIPTION'],
            right: [2],
            rows: data.endpoints.map((endpoint) => [
              endpoint.method,
              endpoint.path,
              endpoint.payment.price,
              endpoint.payment.intent,
              short(endpoint.description),
            ]),
          })
        : Render.paint('dim', 'No paid endpoints.'),
    ]
      .filter(Boolean)
      .join('\n\n')
  },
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
        return Process.quote(parsed.href)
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

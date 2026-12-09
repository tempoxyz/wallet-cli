/**
 * The MPP service directory that `tempo wallet services` reads: a JSON list of services at
 * `https://mpp.dev/api/services`, or at `TEMPO_SERVICES_URL`. A copy in `wallet/services-cache.json`
 * under `TEMPO_HOME` serves for 10 minutes, and serves an older copy when the directory fails.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import { z } from 'incur'

import pkg from '../../package.json' with { type: 'json' }
import * as Config from './Config.ts'
import * as Errors from './Errors.ts'
import * as Render from './Render.ts'
import * as Tokens from './Tokens.ts'

/** The directory's default URL. */
export const defaultUrl = 'https://mpp.dev/api/services'

/** How long a cached copy serves without a fetch, in milliseconds. */
const ttl = 10 * 60_000

/** The pattern of a service ID, which selects a service, so it must be a plain slug. */
const idPattern = /^[a-z0-9][a-z0-9._-]*$/i

/** A service in a list. */
const summarySchema = z.object({
  categories: z.array(z.string()),
  description: z.string().nullable(),
  endpointCount: z.number().nullable().describe('The number of paid endpoints'),
  id: z.string().describe('The ID that `services show` takes'),
  name: z.string(),
  serviceUrl: z.string().nullable().describe('The base URL of the service, for `tempo request`'),
  tags: z.array(z.string()),
  url: z.string().nullable().describe("The service's page"),
})

/** The output schemas of the services commands. */
export const schema = {
  /** A service with its paid endpoints and docs. */
  detail: summarySchema.extend({
    docs: z.object({
      apiReference: z.string().nullable(),
      homepage: z.string().nullable(),
      llmsTxt: z.string().nullable(),
      openapi: z.string().nullable(),
    }),
    endpoints: z.array(
      z.object({
        description: z.string(),
        method: z.string(),
        path: z.string(),
        payment: z.object({
          decimals: z.number().nullable(),
          intent: z.string().describe('charge or session'),
          price: z
            .string()
            .nullable()
            .describe('The price in token units. Null without an amount and decimals'),
          rawAmount: z.string().describe('The price in base units, as the directory lists it'),
          unitType: z.string().nullable(),
        }),
      }),
    ),
  }),
  /** The result of `services list` and `services search`. */
  list: z.object({
    fetchedAt: z
      .string()
      .nullable()
      .describe('When the CLI fetched a stale copy. Null for a fresh directory'),
    services: z.array(summarySchema),
    total: z.number(),
  }),
  summary: summarySchema,
}

/** A service in a list. */
export type Summary = z.output<typeof schema.summary>

/** A service with its paid endpoints and docs. */
export type Detail = z.output<typeof schema.detail>

/** Returns the directory's URL: `TEMPO_SERVICES_URL`, else {@link defaultUrl}. */
export function url(env: NodeJS.ProcessEnv = process.env) {
  return env.TEMPO_SERVICES_URL || defaultUrl
}

/** Returns the path of the cached copy. */
function cachePath(env: NodeJS.ProcessEnv) {
  return Path.join(Config.home(env), 'wallet', 'services-cache.json')
}

/**
 * Loads the services, from a fresh cached copy or the directory. With `refresh`, it fetches the
 * directory. A failed fetch falls back to an older copy, and names its time in `fetchedAt`.
 *
 * @throws {Errors.CliError} With `E_NETWORK` when the fetch fails without a cached copy, and `E_HTTP`
 *   for an error status.
 */
export async function load(options: { env: NodeJS.ProcessEnv; refresh?: boolean | undefined }) {
  const file = cachePath(options.env)
  const cached = (() => {
    try {
      return { body: parse(Fs.readFileSync(file, 'utf8')), fetchedAt: Fs.statSync(file).mtimeMs }
    } catch {
      return undefined
    }
  })()
  if (cached && !options.refresh && Date.now() - cached.fetchedAt < ttl)
    return { fetchedAt: null, services: services(cached.body) }

  try {
    const text = await fetchText(url(options.env))
    const body = parse(text)
    Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
    Fs.writeFileSync(file, text, { mode: 0o600 })
    return { fetchedAt: null, services: services(body) }
  } catch (error) {
    if (!cached) throw error
    const fetchedAt = new Date(cached.fetchedAt).toISOString()
    process.stderr.write(
      `Warning: ${(error as Error).message} The CLI shows the copy from ${fetchedAt}.\n`,
    )
    return { fetchedAt, services: services(cached.body) }
  }
}

/** Fetches the directory's text. */
async function fetchText(target: string) {
  const response = await fetch(target, {
    headers: { 'user-agent': `tempo-wallet/${pkg.version}` },
    signal: AbortSignal.timeout(10_000),
  }).catch((error: unknown) => {
    throw Errors.from(
      'E_NETWORK',
      `Cannot fetch the service directory at ${target}: ${(error as Error).message}.`,
    )
  })
  if (!response.ok)
    throw Errors.from(
      'E_HTTP',
      `The service directory at ${target} returned HTTP ${response.status}.`,
    )
  return response.text()
}

/**
 * Parses the directory's text.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, for a body without a `services` list.
 */
function parse(text: string) {
  try {
    const body = JSON.parse(text) as { services?: unknown }
    if (Array.isArray(body.services)) return body.services as unknown[]
  } catch {}
  throw Errors.from('E_NETWORK', 'The service directory returned no list of services.')
}

/** Returns the services of the directory with a slug ID, each with its details. */
function services(body: readonly unknown[]): Detail[] {
  const text = (value: unknown) =>
    typeof value === 'string' ? Errors.sanitize(value).replace(/[\t\n]/g, '') : ''
  const nullable = (value: unknown) => text(value) || null
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((entry) => typeof entry === 'string').map(text) : []
  return body.flatMap((value) => {
    const item = (value ?? {}) as Record<string, unknown>
    const id = text(item.id)
    if (!idPattern.test(id)) return []
    const docs = (item.docs ?? {}) as Record<string, unknown>
    const endpoints = Array.isArray(item.endpoints) ? item.endpoints : []
    return [
      {
        categories: strings(item.categories),
        description: nullable(item.description),
        docs: {
          apiReference: nullable(docs.apiReference),
          homepage: nullable(docs.homepage),
          llmsTxt: nullable(docs.llmsTxt),
          openapi: nullable(docs.openapi),
        },
        endpointCount:
          typeof item.endpointCount === 'number'
            ? item.endpointCount
            : Array.isArray(item.endpoints)
              ? endpoints.length
              : null,
        endpoints: endpoints.map((entry) => {
          const endpoint = (entry ?? {}) as Record<string, unknown>
          const payment = (endpoint.payment ?? {}) as Record<string, unknown>
          const rawAmount = text(payment.amount)
          const decimals =
            // A token has at most 36 decimals, so a larger or negative value reads as none.
            typeof payment.decimals === 'number' &&
            Number.isInteger(payment.decimals) &&
            payment.decimals >= 0 &&
            payment.decimals <= 36
              ? payment.decimals
              : null
          return {
            description: text(endpoint.description),
            method: text(endpoint.method),
            path: text(endpoint.path),
            payment: {
              decimals,
              intent: text(payment.intent),
              price:
                /^\d{1,78}$/.test(rawAmount) && decimals !== null
                  ? Tokens.format(BigInt(rawAmount), decimals)
                  : null,
              rawAmount,
              unitType: nullable(payment.unitType),
            },
          }
        }),
        id,
        name: text(item.name),
        serviceUrl: nullable(item.serviceUrl),
        tags: strings(item.tags),
        url: nullable(item.url),
      },
    ]
  })
}

/** Returns the summary of a service, without its endpoints and docs. */
export function summary(service: Detail): Summary {
  const { docs: _docs, endpoints: _endpoints, ...rest } = service
  return rest
}

/**
 * Returns the services that match every word of `query` in their ID, name, description,
 * categories, or tags. An exact ID or name comes first.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a query of more than 256 characters or 16 words.
 */
export function search(list: readonly Detail[], query: string) {
  if (query.length > 256)
    throw Errors.usage('The query holds more than 256 characters. Shorten it.')
  const words = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[\s_-]+/)
        .filter(Boolean),
    ),
  ]
  if (words.length > 16) throw Errors.usage('The query holds more than 16 words. Shorten it.')
  const matches = list.filter((service) => {
    const fields = [
      service.id,
      service.name,
      service.description ?? '',
      ...service.categories,
      ...service.tags,
    ].map((field) => field.toLowerCase())
    return words.every((word) => fields.some((field) => field.includes(word)))
  })
  const phrase = words.join(' ')
  const exact = (service: Detail) =>
    [service.id, service.name].some(
      (value) =>
        value
          .toLowerCase()
          .split(/[\s_-]+/)
          .filter(Boolean)
          .join(' ') === phrase,
    )
  return [...matches.filter(exact), ...matches.filter((service) => !exact(service))]
}

/**
 * Returns the service of `id`.
 *
 * @throws {Errors.CliError} With `E_NOT_FOUND` for an unknown ID, with up to 3 close IDs.
 */
export function find(list: readonly Detail[], id: string) {
  const found = list.find((service) => service.id === id)
  if (found) return found
  const wanted = id.toLowerCase()
  const close = list
    .map((service) => service.id)
    .filter((candidate) => {
      const value = candidate.toLowerCase()
      return (
        value.startsWith(wanted) ||
        wanted.startsWith(value) ||
        value.includes(wanted) ||
        distance(value, wanted) <= Math.max(1, Math.floor(wanted.length / 4))
      )
    })
    .slice(0, 3)
  throw Errors.from(
    'E_NOT_FOUND',
    `No service has the ID "${id}".${close.length ? ` Did you mean ${close.join(', ')}?` : ''} Run \`tempo wallet services search <query>\` to find one.`,
    { cta: [{ command: 'services search', description: 'Search the service directory' }] },
  )
}

/** Returns the edit distance of two strings. */
function distance(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 8 || a.length > 64 || b.length > 64) return Infinity
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    previous = current
  }
  return previous[b.length] ?? 0
}

/**
 * Returns a list of `services list` or `services search` as a table for a person at a terminal,
 * with each description cut to one short line.
 */
export function render(data: z.output<typeof schema.list>) {
  if (data.services.length === 0) return Render.paint('dim', 'No services match.')
  const short = (text: string | null) => {
    if (!text) return null
    return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text
  }
  const table = Render.table({
    columns: ['ID', 'NAME', 'ENDPOINTS', 'CATEGORIES', 'DESCRIPTION'],
    right: [2],
    rows: data.services.map((service) => [
      Render.paint('bold', service.id),
      service.name,
      service.endpointCount === null ? null : String(service.endpointCount),
      service.categories.join(', ') || null,
      short(service.description),
    ]),
  })
  const stale = data.fetchedAt
    ? `\n\n${Render.paint('dim', `A copy from ${Render.date(data.fetchedAt)}, since the directory did not answer.`)}`
    : ''
  return `${table}\n\n${Render.paint('dim', `${data.total} services.`)}${stale}`
}

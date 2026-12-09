/**
 * The curl-style flags of `tempo request`, and the HTTP request that they describe: the method,
 * the headers, the body, and the URL with any `-G` query.
 * @module
 */
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'

import { z } from 'incur'

import pkg from '../../../package.json' with { type: 'json' }
import * as Errors from '../Errors.ts'

/** The default spending cap of a payment, in token units, without `--max-spend` or a setting. */
export const defaultMaxSpend = '10'

/** The positional arguments. */
export const args = z.object({
  url: z.string().describe('The URL to request'),
})

/** The options. */
export const options = z.object({
  allowCrossOriginPayment: z
    .boolean()
    .optional()
    .describe('Pay a 402 that a redirect to another origin returned'),
  bearer: z.string().optional().describe('Send an Authorization bearer token'),
  compressed: z.boolean().optional().describe('Request a compressed response'),
  data: z.array(z.string()).default([]).describe('Send POST data. @file reads it from a file'),
  dataUrlencode: z.array(z.string()).default([]).describe('Send a URL-encoded data field'),
  dryRun: z
    .boolean()
    .optional()
    .describe('Send the request, and show the payment challenge and its cost without paying'),
  dumpHeader: z.string().optional().describe('Write the response headers to a file'),
  form: z
    .array(z.string())
    .default([])
    .describe('Send a multipart form field: name=value or name=@file'),
  funding: z
    .enum(['auto', 'off', 'tempo'])
    .optional()
    .describe(
      'How to pay an EVM offer without the USDC: auto bridges it from Tempo. Defaults to TEMPO_FUNDING, then the funding setting, then tempo',
    ),
  get: z.boolean().optional().describe('Send the data as query parameters of a GET'),
  head: z.boolean().optional().describe('Send a HEAD request, and show the response headers'),
  header: z
    .array(z.string())
    .default([])
    .describe('Add a request header, such as "Accept: text/plain"'),
  include: z.boolean().optional().describe('Show the response headers before the body'),
  json: z.string().optional().describe('Send JSON data as a POST'),
  location: z.boolean().optional().describe('Follow redirects'),
  mach: z.boolean().optional().describe('Pay with MACH. The same as --payment-token MACH'),
  maxFundingSpend: z
    .string()
    .optional()
    .describe(
      'The most that cross-chain funding may spend on Tempo, bridge fees included. Defaults to --max-spend plus 5% and 0.10',
    ),
  maxSlippageBps: z.coerce
    .number()
    .optional()
    .describe('The maximum slippage of cross-chain funding, in basis points. Defaults to 50'),
  maxSpend: z
    .string()
    .optional()
    .describe(
      `The most that the payment may cost, in token units. Defaults to TEMPO_MAX_SPEND, then the max-spend setting, then ${defaultMaxSpend}`,
    ),
  output: z.string().optional().describe('Write the body to a file'),
  paymentIntent: z
    .enum(['auto', 'charge', 'session', 'subscription'])
    .default('auto')
    .describe('The offer to pay: auto prefers a session, then a charge'),
  paymentNetwork: z
    .string()
    .optional()
    .describe(
      'The network that pays: tempo, or an EVM chain, such as base. Defaults to Tempo when the server offers it',
    ),
  paymentToken: z
    .string()
    .optional()
    .describe('Pay with this token: a symbol, such as pathUSD, or an address'),
  privateKey: z
    .string()
    .optional()
    .describe('Pay with this private key, without a login. Defaults to TEMPO_PRIVATE_KEY'),
  referer: z.string().optional().describe('Send a Referer header'),
  remoteName: z.boolean().optional().describe('Write the body to a file named after the URL path'),
  request: z.string().optional().describe('The request method, such as POST'),
  silent: z.boolean().optional().describe('Show no receipt or progress on stderr'),
  sse: z.boolean().optional().describe('Pass a server-sent event stream through as it arrives'),
  sseJson: z.boolean().optional().describe('Write each server-sent event as a line of JSON'),
  stream: z.boolean().optional().describe('Write the body as it arrives'),
  timeout: z.coerce
    .number()
    .optional()
    .describe('The most time that the request may take, in seconds'),
  trustProofRealm: z
    .array(z.string())
    .default([])
    .describe('Sign a free proof for this realm, although the URL does not own it'),
  user: z.string().optional().describe('Send HTTP Basic credentials, user:password'),
  userAgent: z.string().optional().describe('Send this User-Agent'),
  verbose: z.boolean().optional().describe('Show the request and the response status on stderr'),
  writeMeta: z
    .string()
    .optional()
    .describe('Write the response metadata, with any payment receipt, as JSON to a file'),
})

/** The parsed options. */
export type Options = z.output<typeof options>

/** The single-letter aliases, as curl names them. */
export const alias = {
  data: 'd',
  dumpHeader: 'D',
  form: 'F',
  get: 'G',
  head: 'I',
  header: 'H',
  include: 'i',
  location: 'L',
  output: 'o',
  referer: 'e',
  remoteName: 'O',
  request: 'X',
  silent: 's',
  timeout: 'm',
  user: 'u',
  userAgent: 'A',
  verbose: 'v',
} as const

/**
 * Returns `argv` with curl's `--json <data>` bound as `--json=<data>`, since incur reads a bare
 * `--json` as `--format json`.
 */
export function argv(values: readonly string[]) {
  const out: string[] = []
  for (let index = 0; index < values.length; index++) {
    const value = values[index] as string
    const next = values[index + 1]
    if (value === '--json' && next !== undefined) {
      out.push(`--json=${next}`)
      index++
    } else out.push(value)
  }
  return out
}

/** The request that the flags describe. */
export type Plan = {
  init: RequestInit & { method: string }
  url: string
}

/**
 * Returns the request that `options` describe for `url`.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a URL that is no HTTP URL, a header without a
 *   name, invalid JSON, or a data file that cannot be read.
 */
export async function plan(url: string, options: Options): Promise<Plan> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw Errors.usage(`"${url}" is no URL. Pass an http or https URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw Errors.usage(`"${url}" is no http or https URL.`)

  const headers = new Headers({ 'user-agent': `tempo-request/${pkg.version}` })
  if (options.userAgent) headers.set('user-agent', options.userAgent)
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`)
  if (options.user)
    headers.set('authorization', `Basic ${Buffer.from(options.user).toString('base64')}`)
  if (options.referer) headers.set('referer', options.referer)
  if (options.compressed) headers.set('accept-encoding', 'gzip, deflate, br')
  for (const header of options.header) {
    const separator = header.indexOf(':')
    if (separator <= 0) throw Errors.usage(`"${header}" is no header. Use "Name: value".`)
    headers.set(header.slice(0, separator).trim(), header.slice(separator + 1).trim())
  }
  // Some servers offer only the intent that the client asks for.
  if (!headers.has('accept-payment') && options.paymentIntent !== 'auto')
    headers.set('accept-payment', `tempo/${options.paymentIntent}`)
  if ((options.sse || options.sseJson) && !headers.has('accept'))
    headers.set('accept', 'text/event-stream')

  let method = options.request?.toUpperCase() ?? (options.head ? 'HEAD' : undefined)
  let body: BodyInit | undefined
  if (options.json !== undefined) {
    try {
      JSON.parse(options.json)
    } catch (error) {
      throw Errors.usage(`--json holds no valid JSON: ${(error as Error).message}.`)
    }
    body = options.json
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    if (!headers.has('accept')) headers.set('accept', 'application/json')
    method ??= 'POST'
  } else if (options.form.length > 0) {
    const form = new FormData()
    for (const field of options.form) await appendField(form, field)
    body = form
    method ??= 'POST'
  } else if (options.data.length > 0 || options.dataUrlencode.length > 0) {
    const data = [
      ...(await Promise.all(options.data.map(readData))),
      ...options.dataUrlencode.map(encodeField),
    ].join('&')
    if (options.get) parsed.search = parsed.search ? `${parsed.search}&${data}` : `?${data}`
    else {
      body = data
      if (!headers.has('content-type'))
        headers.set('content-type', 'application/x-www-form-urlencoded')
      method ??= 'POST'
    }
  }
  method ??= 'GET'
  if (!/^[A-Z]+$/.test(method)) throw Errors.usage(`"${method}" is no HTTP method.`)

  return {
    init: {
      ...(body !== undefined ? { body } : {}),
      headers,
      method,
      // `Fetch.send` follows redirects itself, to guard what crosses origins.
      redirect: 'manual',
      ...(options.timeout
        ? { signal: AbortSignal.timeout(Math.ceil(options.timeout * 1000)) }
        : {}),
    },
    url: parsed.toString(),
  }
}

/** Returns a `-d` value, or the content of the file that `@file` names. */
async function readData(value: string) {
  if (!value.startsWith('@')) return value
  const file = value.slice(1)
  try {
    return (await Fs.readFile(file === '-' ? '/dev/stdin' : file, 'utf8')).replace(/[\r\n]/g, '')
  } catch {
    throw Errors.usage(`Cannot read the data file ${file}. Check the path.`)
  }
}

/** Returns a `--data-urlencode` field, `name=value` or `value`, with the value URL-encoded. */
function encodeField(value: string) {
  const separator = value.indexOf('=')
  if (separator < 0) return encodeURIComponent(value)
  return `${value.slice(0, separator)}=${encodeURIComponent(value.slice(separator + 1))}`
}

/** Appends a `-F` field, `name=value` or `name=@file`, to `form`. */
async function appendField(form: FormData, field: string) {
  const separator = field.indexOf('=')
  if (separator <= 0)
    throw Errors.usage(`"${field}" is no form field. Use name=value or name=@file.`)
  const name = field.slice(0, separator)
  const value = field.slice(separator + 1)
  if (!value.startsWith('@')) return form.append(name, value)
  const file = value.slice(1)
  const content = await Fs.readFile(file).catch(() => {
    throw Errors.usage(`Cannot read the form file ${file}. Check the path.`)
  })
  form.append(name, new Blob([content]), Path.basename(file))
}

/**
 * Returns the spending cap: `--max-spend`, then `TEMPO_MAX_SPEND`, then the saved `max-spend`,
 * then {@link defaultMaxSpend}, and whether the user set it.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value that is no amount with at most 6 decimals.
 */
export function maxSpend(options: {
  env: NodeJS.ProcessEnv
  flag?: string | undefined
  saved?: string | undefined
}) {
  const value = options.flag ?? (options.env.TEMPO_MAX_SPEND?.trim() || undefined) ?? options.saved
  if (value === undefined) return { explicit: false, value: defaultMaxSpend }
  if (!/^\d+(\.\d{1,6})?$/.test(value))
    throw Errors.usage(
      `--max-spend "${value}" is no amount. Pass a decimal with at most 6 places, such as 0.5.`,
    )
  return { explicit: true, value }
}

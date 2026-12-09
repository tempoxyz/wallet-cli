/**
 * Sends the requests of `tempo request` and follows the redirects of `-L` with a strict origin
 * boundary. A redirect to another origin keeps only the content negotiation headers, and never
 * replays a body. A paid request follows no redirect to another origin.
 * @module
 */
import * as Errors from '../Errors.ts'

/** The most redirects that one request follows, as browsers allow. */
const maxRedirects = 20

/** The redirect statuses. */
const redirects = new Set([301, 302, 303, 307, 308])

/** The headers that a redirect to another origin keeps. Every other header stays behind. */
const crossOriginHeaders = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'accept-payment',
  'user-agent',
])

/**
 * Sends `init` to `url`. With `follow`, follows each redirect: a 303, or a 301 or 302 of a POST,
 * becomes a GET without a body, and a 307 or 308 keeps the method and the body.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when the request fails or times out, a redirect
 *   names no http or https URL, a 307 or 308 would send the body to another origin,
 *   `sameOriginOnly` refuses a redirect to another origin, or the redirects exceed 20.
 */
export async function send(url: string, options: send.Options): Promise<send.ReturnType> {
  let current = url
  let init: RequestInit = { ...options.init, redirect: 'manual' }
  let crossOrigin = false

  for (let hop = 0; ; hop++) {
    const response = await request(current, init)
    const location = response.headers.get('location')
    if (!options.follow || !redirects.has(response.status) || !location)
      return { crossOrigin, init, response, url: current }
    await response.body?.cancel().catch(() => undefined)
    if (hop >= maxRedirects)
      throw Errors.from('E_NETWORK', `The request redirected more than ${maxRedirects} times.`)

    const next = (() => {
      try {
        return new URL(location, current)
      } catch {
        return undefined
      }
    })()
    if (!next || (next.protocol !== 'http:' && next.protocol !== 'https:'))
      throw Errors.from(
        'E_NETWORK',
        `The server redirected to "${location}", which is no http or https URL.`,
      )
    const crosses = next.origin !== new URL(current).origin
    if (crosses && options.sameOriginOnly)
      throw Errors.from(
        'E_NETWORK',
        `The paid request redirected to ${next.origin}, another origin. A payment credential never leaves the origin that asked for it.`,
      )

    const method = (init.method ?? 'GET').toUpperCase()
    const get =
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    if (crosses && !get && init.body != null)
      throw Errors.from(
        'E_NETWORK',
        `The server redirected the request with its body to ${next.origin}, another origin. Send the request to that URL, if it is the right recipient.`,
      )

    const headers = new Headers(init.headers)
    if (get)
      for (const name of ['content-encoding', 'content-language', 'content-length', 'content-type'])
        headers.delete(name)
    if (crosses)
      for (const name of Array.from(headers.keys()))
        if (!crossOriginHeaders.has(name)) headers.delete(name)
    const { body: _body, ...rest } = init
    init = get ? { ...rest, headers, method: 'GET' } : { ...init, headers }
    crossOrigin ||= crosses
    current = next.toString()
  }
}

export declare namespace send {
  type Options = {
    /** Whether to follow redirects, as `-L` asks. */
    follow: boolean
    init: RequestInit
    /** Whether to refuse a redirect to another origin, as a paid request does. */
    sameOriginOnly?: boolean | undefined
  }
  type ReturnType = {
    /** Whether a redirect led to another origin. */
    crossOrigin: boolean
    /**
     * The request of the final hop, without the headers and the body that a redirect dropped. A
     * paid retry sends it, so the retry carries only what reached the URL that asked for payment.
     */
    init: RequestInit
    response: Response
    /** The URL of the final response. */
    url: string
  }
}

/**
 * Sends one request.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when the request fails or times out.
 */
async function request(url: string, init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (error) {
    const reason =
      (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message
    const timeout = (error as Error).name === 'TimeoutError'
    throw Errors.from(
      'E_NETWORK',
      `The ${timeout ? 'request timed out' : `request to ${url} failed: ${reason}`}. Check the URL and the network.`,
    )
  }
}

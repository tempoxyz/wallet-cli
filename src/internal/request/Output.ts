/**
 * The output of `tempo request`, as curl writes it: the response body on stdout or in a file, its
 * bytes unchanged, the headers with `-i`, each chunk as it arrives with `--stream`, each
 * server-sent event as a line of JSON with `--sse-json`, and the metadata file of `--write-meta`.
 * @module
 */
import * as Fs from 'node:fs'
import * as FsPromises from 'node:fs/promises'
import * as Path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import * as Errors from '../Errors.ts'

/** The most bytes of one line of a server-sent event stream, without its line ending. */
const maxSseLineBytes = 1_048_576

/** The most bytes of one event's data, with the line feeds that join its `data:` lines. */
const maxSseEventBytes = 4_194_304

/** Where the body goes: a file, or stdout. */
export type Target = {
  /** The file of `-o` or `-O`. Absent for stdout. */
  file?: string | undefined
  /** Writes to stdout. */
  stdout: NodeJS.WritableStream
}

/** Returns the file name that `-O` derives from `url`'s path. */
export function remoteName(url: string) {
  const name = Path.basename(new URL(url).pathname)
  if (!name || name === '.' || name === '..')
    throw Errors.usage(`Cannot derive a file name from ${url}. Pass -o <file>.`)
  return name
}

/** Returns the headers of `response` as curl's `-i` shows them. */
export function headerText(response: Response) {
  const lines = [`HTTP ${response.status}`]
  for (const [name, value] of response.headers) lines.push(`${name}: ${value}`)
  return `${lines.join('\n')}\n\n`
}

/** Writes `data` to `target`. */
export async function write(target: Target, data: string | Uint8Array) {
  if (target.file) {
    await FsPromises.mkdir(Path.dirname(target.file), { recursive: true })
    await FsPromises.writeFile(target.file, data)
    return
  }
  await new Promise<void>((resolve, reject) =>
    target.stdout.write(data, (error) => (error ? reject(error) : resolve())),
  )
}

/** Writes `chunks` to `target` as they arrive, after `prefix`. */
export async function stream(
  target: Target,
  chunks: AsyncIterable<string | Uint8Array>,
  prefix = '',
) {
  if (target.file) {
    await FsPromises.mkdir(Path.dirname(target.file), { recursive: true })
    await FsPromises.writeFile(target.file, prefix)
    await pipeline(Readable.from(chunks), Fs.createWriteStream(target.file, { flags: 'a' }))
    return
  }
  if (prefix) await write(target, prefix)
  for await (const chunk of chunks) await write(target, chunk)
}

/** Yields the chunks of a response body. */
export async function* body(response: Response) {
  if (!response.body) return
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) yield chunk
}

/**
 * Yields each server-sent event of `chunks` as a line of JSON: its `event` name, its `data`, parsed
 * as JSON where it is JSON, and the time it arrived. Stops the stream at a line of more than 1 MiB
 * or an event of more than 4 MiB.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when a line or an event exceeds its limit.
 */
export async function* sseJson(chunks: AsyncIterable<string | Uint8Array>) {
  const decoder = new TextDecoder()
  let pending = ''
  let event = 'data'
  let data: string[] = []
  let size = 0
  const line = (text: string) => {
    if (Buffer.byteLength(text) > maxSseLineBytes) throw tooLarge('line', maxSseLineBytes)
    if (text === '') {
      if (data.length === 0) return undefined
      const joined = data.join('\n')
      const out = `${JSON.stringify({ data: parse(joined), event, ts: new Date().toISOString() })}\n`
      event = 'data'
      data = []
      size = 0
      return out
    }
    const separator = text.indexOf(':')
    const field = separator < 0 ? text : text.slice(0, separator)
    const raw = separator < 0 ? '' : text.slice(separator + 1)
    const value = raw.startsWith(' ') ? raw.slice(1) : raw
    if (field === 'event') event = value || 'data'
    else if (field === 'data') {
      size += Buffer.byteLength(value) + (data.length > 0 ? 1 : 0)
      if (size > maxSseEventBytes) throw tooLarge('event', maxSseEventBytes)
      data.push(value)
    }
    return undefined
  }
  // A carriage return that ends a chunk can start a CRLF, so the next chunk drops a leading line feed.
  let lineFeed = false
  for await (const chunk of chunks) {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    if (lineFeed && pending) {
      if (pending.startsWith('\n')) pending = pending.slice(1)
      lineFeed = false
    }
    let index: number
    while ((index = pending.search(/\r\n|\n|\r/)) >= 0) {
      lineFeed = index === pending.length - 1 && pending.endsWith('\r')
      const text = pending.slice(0, index)
      pending = pending.slice(index + (pending.startsWith('\r\n', index) ? 2 : 1))
      const out = line(text)
      if (out) yield out
    }
    // A line without its end yet must not grow past the limit.
    if (Buffer.byteLength(pending) > maxSseLineBytes) throw tooLarge('line', maxSseLineBytes)
  }
}

/**
 * Yields the data of each event of mppx's paid stream as a line of JSON, as {@link sseJson} writes
 * an unpaid stream's events. Stops the stream at an event of more than 4 MiB.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when an event exceeds its limit.
 */
export async function* dataJson(events: AsyncIterable<string>) {
  for await (const data of events) {
    if (Buffer.byteLength(data) > maxSseEventBytes) throw tooLarge('event', maxSseEventBytes)
    yield `${JSON.stringify({ data: parse(data), event: 'data', ts: new Date().toISOString() })}\n`
  }
}

/** Returns the error of a server-sent event `part` that exceeds `limit` bytes. */
function tooLarge(part: 'event' | 'line', limit: number) {
  return Errors.from(
    'E_NETWORK',
    `The server sent an event stream ${part} of more than ${limit} bytes, so tempo request stopped reading it.`,
  )
}

/** Returns `text` parsed as JSON, or as it is. */
function parse(text: string) {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/** Writes the response metadata of `--write-meta`, with any payment receipt, to `file`. */
export async function meta(
  file: string,
  options: {
    elapsedMs: number
    payment?: globalThis.Record<string, unknown> | undefined
    response: Response
    signer?: { address: string; source: string } | undefined
    url: string
  },
) {
  await FsPromises.mkdir(Path.dirname(file), { recursive: true })
  await FsPromises.writeFile(
    file,
    `${JSON.stringify(
      {
        elapsedMs: options.elapsedMs,
        headers: Object.fromEntries(options.response.headers),
        ...(options.payment ? { payment: options.payment } : {}),
        ...(options.signer ? { signer: options.signer } : {}),
        status: options.response.status,
        url: options.response.url || options.url,
      },
      null,
      2,
    )}\n`,
  )
}

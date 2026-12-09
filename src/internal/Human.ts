/**
 * Renders any command result for a person at a terminal, for the commands without a layout of
 * their own: scalars as labelled fields, lists of objects as tables, and dates, booleans, and
 * spending limits in words.
 * @module
 */
import * as Render from './Render.ts'

/** The words of a label that read in capitals. */
const acronyms: Record<string, string> = {
  id: 'ID',
  mcp: 'MCP',
  rpc: 'RPC',
  uri: 'URI',
  url: 'URL',
}

/** An ISO 8601 timestamp, as the commands return them. */
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

/**
 * Returns `data` as text: each scalar property as an aligned field, each nested object as fields
 * with the parent's label, and each list of objects as a table under its label. Null properties do
 * not show. Returns `undefined` for no data, so incur prints its default format.
 */
export function render(data: unknown) {
  if (data === null || data === undefined) return undefined
  if (typeof data !== 'object') return text(data) ?? undefined
  if (Array.isArray(data)) return list(data)

  const rows: Render.Field[] = []
  const sections: string[] = []
  const visit = (object: object, prefix: string) => {
    for (const [key, value] of Object.entries(object)) {
      const name = prefix ? `${prefix} ${label(key).toLowerCase()}` : label(key)
      if (Array.isArray(value) && value.some((item) => isObject(item) && !isLimit(item)))
        sections.push(`${Render.paint('bold', name)}\n${list(value)}`)
      else if (isObject(value) && !isLimit(value) && !prefix) visit(value, name)
      else rows.push([name, text(value)])
    }
  }
  visit(data, '')

  return [Render.fields(rows), ...sections].filter(Boolean).join('\n\n') || undefined
}

/** Returns `key`, such as `expiresAt`, as a label, such as `Expires at`. */
function label(key: string) {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .map((word) => acronyms[word.toLowerCase()] ?? word.toLowerCase())
  const [first = '', ...rest] = words
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(' ')
}

/** Returns whether `value` is a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Returns whether `value` is a spending limit, which reads as one phrase. */
function isLimit(
  value: unknown,
): value is { limit: string; period?: string; symbol?: string; token: string } {
  return isObject(value) && typeof value.limit === 'string' && typeof value.token === 'string'
}

/** Returns a list as a table of its objects, or as one line of its scalars. */
function list(items: readonly unknown[]) {
  if (items.length === 0) return Render.paint('dim', 'None')
  if (!items.some(isObject)) return items.map(text).filter(Boolean).join(', ')
  const objects = items.filter(isObject)
  const keys = [...new Set(objects.flatMap((item) => Object.keys(item)))]
  return Render.table({
    columns: keys.map((key) => label(key).toUpperCase()),
    rows: objects.map((item) => keys.map((key) => text(item[key]))),
  })
}

/** Returns a value as text, or null for no value. */
function text(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value === 'string') return timestamp.test(value) ? Render.date(value) : value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return value.length ? value.map(text).filter(Boolean).join(', ') : null
  if (isLimit(value)) {
    const period = value.period ? ` per ${value.period}` : ''
    const remaining = 'remaining' in value && typeof value.remaining === 'string'
    const left = remaining ? `, ${value.remaining} left` : ''
    return `${Render.amount(value.limit, value.symbol ?? value.token)}${period}${left}`
  }
  if (isObject(value))
    return Object.entries(value)
      .filter(([, item]) => item !== null && item !== undefined)
      .map(([key, item]) => `${label(key).toLowerCase()} ${text(item)}`)
      .join(', ')
  return null
}

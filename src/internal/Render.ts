/**
 * Renders command results for a person at a terminal. incur calls a command's `render` only when
 * stdout is a TTY and no format flag is set, so agents and pipes still read TOON or JSON. Colors
 * follow `NO_COLOR` and `TERM=dumb`.
 * @module
 */

/** The ANSI codes of each style, as an open and a close code. */
const styles = {
  bold: [1, 22],
  cyan: [36, 39],
  dim: [2, 22],
  green: [32, 39],
  red: [31, 39],
  yellow: [33, 39],
} as const

/** A label and its value. A null or undefined value hides the row. */
export type Field = readonly [label: string, value: string | null | undefined]

/** A cell of a table row. Null shows a dim dash. */
export type Cell = string | null

/**
 * Returns the decimal amounts padded to align on their decimal points, for example `2.790117`
 * over `   0.1    `. Null entries stay null.
 */
export function align(amounts: readonly (string | null)[]) {
  const parts = amounts.map((amount) => (amount === null ? null : amount.split('.')))
  const whole = Math.max(0, ...parts.map((part) => part?.[0]?.length ?? 0))
  const fraction = Math.max(0, ...parts.map((part) => part?.[1]?.length ?? 0))
  return parts.map((part) => {
    if (!part) return null
    const [integer = '', decimals] = part
    const tail = decimals === undefined ? ' '.repeat(fraction && fraction + 1) : `.${decimals}`
    return integer.padStart(whole) + tail.padEnd(fraction && fraction + 1)
  })
}

/**
 * Returns `amount` and `symbol` as one string, such as `2.5 USDC.e`. A null symbol shows the
 * amount alone.
 */
export function amount(amount: string, symbol: string | null | undefined) {
  return symbol ? `${amount} ${symbol}` : amount
}

/**
 * Returns an ISO timestamp as the local date and time to the minute, such as `2026-12-09 17:37`.
 * With `options.relative`, a time in the last day returns as `5 min ago` or `2 hr ago`, and an
 * earlier one as its day, such as `Dec 4`. A null or unparsable timestamp returns null.
 */
export function date(iso: string | null | undefined, options: date.Options = {}) {
  if (!iso) return null
  const value = new Date(iso)
  if (Number.isNaN(value.getTime())) return null
  if (options.relative) {
    const now = options.now ?? Date.now()
    const minutes = Math.floor((now - value.getTime()) / 60_000)
    if (minutes < 1) return 'just now'
    if (minutes < 60) return `${minutes} min ago`
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} hr ago`
    const year = value.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric'
    return value.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year })
  }
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}`
}

export declare namespace date {
  /** The options of {@link date}. */
  type Options = {
    /** The current time, in milliseconds. Defaults to `Date.now()`. */
    now?: number | undefined
    /** Whether to show a recent time relative to now. Defaults to `false`. */
    relative?: boolean | undefined
  }
}

/**
 * Returns the fields as aligned `label  value` lines. The labels show dim. Rows with a null or
 * undefined value do not show.
 */
export function fields(rows: readonly Field[]) {
  const shown = rows.filter((row): row is readonly [string, string] => row[1] != null)
  const width = Math.max(0, ...shown.map(([label]) => label.length))
  return shown.map(([label, value]) => `${paint('dim', label.padEnd(width))}  ${value}`).join('\n')
}

/**
 * Returns `text` in `style`. If `NO_COLOR` is set or `TERM` is `dumb`, the text returns without
 * escape codes.
 */
export function paint(style: keyof typeof styles, text: string) {
  if (process.env.NO_COLOR || process.env.TERM === 'dumb') return text
  const [open, close] = styles[style]
  return `\u001B[${open}m${text}\u001B[${close}m`
}

/** Returns an address shortened to its first and last four hex digits, such as `0x40de…ecfe`. */
export function short(address: string) {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

/**
 * Returns a table: a dim header row, then one row per entry, with columns padded to their widest
 * cell. Columns named in `options.right` align right, for example amounts. Escape codes in a cell
 * do not count toward its width.
 */
export function table(options: table.Options) {
  const { columns, right = [] } = options
  const rows = options.rows.map((row) => row.map((cell) => cell ?? paint('dim', '-')))
  const widths = columns.map((column, index) =>
    Math.max(column.length, ...rows.map((row) => visible(row[index] ?? ''))),
  )
  const line = (cells: readonly string[], header: boolean) =>
    cells
      .map((cell, index) => {
        const pad = ' '.repeat(Math.max(0, (widths[index] ?? 0) - visible(cell)))
        const text = header ? paint('dim', cell) : cell
        if (index === cells.length - 1 && !right.includes(index)) return text
        return right.includes(index) ? pad + text : text + pad
      })
      .join('  ')
  return [line(columns, true), ...rows.map((row) => line(row, false))].join('\n')
}

export declare namespace table {
  /** The options of {@link table}. */
  type Options = {
    /** The header of each column. */
    columns: readonly string[]
    /** The indexes of the columns that align right. Defaults to none. */
    right?: readonly number[] | undefined
    /** The cells of each row, in the order of `columns`. */
    rows: readonly (readonly Cell[])[]
  }
}

/** Returns the width of `text` on a terminal, without its escape codes. */
function visible(text: string) {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\u001B\[\d+m/g, '').length
}

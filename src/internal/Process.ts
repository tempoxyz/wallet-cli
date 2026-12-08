/**
 * The process-level capabilities that commands use: confirmations in a terminal, opening a URL in
 * the browser, writing progress to stderr, and re-running the CLI in a detached child.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Readline from 'node:readline/promises'

import * as Errors from './Errors.ts'

/** Whether a person is at the terminal, so the CLI can prompt and open a browser. */
export function interactive() {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY) && !process.env.CI
}

/**
 * Asks the person at the terminal to confirm `message`. Without a terminal, `--yes` must confirm.
 *
 * @throws {Errors.CliError} With `E_USAGE`, without a terminal and without `yes`, or when the person declines.
 */
export async function confirm(message: string, options: { yes?: boolean | undefined } = {}) {
  if (options.yes) return
  if (!interactive()) throw Errors.usage(`${message} Pass --yes to confirm without a terminal.`)
  const prompt = Readline.createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await prompt.question(`${message} [y/N] `)
    if (!/^y(es)?$/i.test(answer.trim())) throw Errors.usage('Cancelled.')
  } finally {
    prompt.close()
  }
}

/** Writes a line of progress to stderr, which keeps stdout for the command's result. */
export function progress(line: string) {
  process.stderr.write(`${line}\n`)
}

/** Opens `url` in the default browser. Ignores a failure, since the URL is also printed. */
export function open(url: string) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = ChildProcess.spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // The printed URL still works.
  }
}

/**
 * Returns the command and the leading arguments that run this CLI again: the binary alone in a
 * compiled executable, else the runtime with its flags and the entry script.
 */
export function self(): readonly string[] {
  const entry = process.argv[1]
  if (!entry || entry.startsWith('/$bunfs') || entry.startsWith('B:/~BUN'))
    return [process.execPath]
  return [process.execPath, ...process.execArgv, entry]
}

/** Runs this CLI again with `args`, detached, so it outlives the current process. */
export function detach(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [command = process.execPath, ...prefix] = self()
  const child = ChildProcess.spawn(command, [...prefix, ...args], {
    detached: true,
    env,
    stdio: 'ignore',
  })
  child.unref()
  return child.pid
}

/**
 * Returns `word` quoted for a POSIX shell, so a suggested command that holds input from a user or
 * a server runs as one word. A word of only safe characters returns as it is.
 */
export function quote(word: string) {
  return /^[\w.:/@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
}

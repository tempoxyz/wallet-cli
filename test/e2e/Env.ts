/**
 * The environment of a test's CLI process: the stack's services from `.amp/stack.env`, the `local`
 * network, and a fresh `TEMPO_HOME`, so each test starts signed out with no config.
 * @module
 */
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'

/** The repository's root. */
export const root = Path.resolve(import.meta.dirname, '..', '..')

/** Returns the stack's variables, or `undefined` while no stack runs. */
export function stack(): Record<string, string> | undefined {
  const file = Path.join(root, '.amp', 'stack.env')
  if (!Fs.existsSync(file)) return undefined
  const entries = Fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.includes('='))
    .map((line) => {
      const index = line.indexOf('=')
      const value = line.slice(index + 1)
      // `scripts/stack.ts` single-quotes a value that a shell would split, such as JSON.
      return [line.slice(0, index), value.replace(/^'(.*)'$/, '$1')] as const
    })
  return Object.fromEntries(entries)
}

/** Returns a new, empty `TEMPO_HOME`. */
export function home() {
  return Fs.mkdtempSync(Path.join(Os.tmpdir(), 'tempo-home-'))
}

/** Returns the environment of a CLI process with `home` as `TEMPO_HOME`. */
export function cli(
  home: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const services = stack()
  if (!services)
    throw new Error('No stack runs. Run `pnpm stack --detach`, or let the global setup start it.')
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    NO_COLOR: '1',
    PATH: process.env.PATH,
    TEMPO_HOME: home,
    TEMPO_NETWORK: 'local',
    ...services,
    ...extra,
  }
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  return env
}

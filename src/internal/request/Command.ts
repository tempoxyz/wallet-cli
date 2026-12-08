/**
 * The `tempo request` command: one root command that sends an HTTP request with curl-style flags,
 * and pays its MPP 402 challenge. The response body goes to stdout as it is, so the command
 * declares no output schema. `--dry-run` writes the offer as JSON. The SDK loads only for a 402.
 * @module
 */
import { Cli } from 'incur'

import pkg from '../../../package.json' with { type: 'json' }
import * as Errors from '../Errors.ts'
import * as Globals from '../Globals.ts'
import * as Flags from './Flags.ts'

const cli = Cli.create('tempo request', {
  alias: Flags.alias,
  args: Flags.args,
  description: 'Send an HTTP request, and pay its MPP payment challenge with your Tempo Account.',
  examples: [
    { args: { url: 'https://api.example.com/data' }, description: 'Send a GET request' },
    {
      args: { url: 'https://api.example.com/v1/chat' },
      description: 'Send JSON data',
      options: { json: '{"prompt":"hello"}' },
    },
    {
      args: { url: 'https://api.example.com/data' },
      description: 'Show the payment without paying',
      options: { dryRun: true },
    },
  ],
  globalAlias: { network: 'n' },
  globals: Globals.schema,
  options: Flags.options,
  // The `tempo` launcher updates the binaries, so incur's own update check is off.
  update: false,
  async run(c) {
    const { execute } = await import('./Run.ts')
    try {
      await execute({ command: c, flags: c.options, structured: c.formatExplicit, url: c.args.url })
    } catch (error) {
      throw await wallet(await Errors.normalize(error))
    }
    return undefined
  },
  version: pkg.version,
})

/**
 * Serves `tempo request` with the raw arguments `argv`. Writes the response body to stdout, and
 * incur's output of a failure to stderr.
 */
export async function serve(argv: readonly string[]) {
  // stdout holds only the response body, as curl's does, so incur's output of a failure goes to stderr.
  const output: string[] = []
  let exitCode: number | undefined
  await cli.serve(Flags.argv(argv), {
    exit(code) {
      exitCode = code
    },
    stdout(text) {
      output.push(text)
    },
  })
  if (output.length > 0) (exitCode ? process.stderr : process.stdout).write(output.join(''))
  if (exitCode !== undefined) process.exitCode = exitCode
}

/** Returns `error` with each CTA as a full `tempo wallet` command, since `tempo request` has no subcommands. */
async function wallet(error: Errors.CliError) {
  const commands = (error as { cta?: { commands?: Errors.Cta[] } }).cta?.commands
  if (!commands?.length) return error
  return Errors.from(error.code as Errors.Code, error.message, {
    cause: error.cause,
    cta: commands.map((cta) => {
      const command = typeof cta === 'string' ? cta : cta.command
      const full = command.startsWith('tempo ') ? command : `tempo wallet ${command}`
      return typeof cta === 'string' ? full : { ...cta, command: full }
    }),
  })
}

/**
 * Spawns the CLI against the local stack, as a user or an agent runs it. Each run records its
 * command, its output, and the timing of each chunk for the proof, which renders them as terminal
 * screenshots and a video. `TEMPO_WALLET_BIN` and `TEMPO_REQUEST_BIN` run the compiled binaries in
 * place of the source.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'

import * as Env from './Env.ts'
import * as Proof from './Proof.ts'

/** A finished run. */
export type Run = {
  /** The arguments after the binary. */
  args: readonly string[]
  /** The exit code. */
  exitCode: number
  /** stdout parsed as JSON, or `undefined` for output that is no JSON. */
  json: any
  /** How long the run took, in milliseconds. */
  ms: number
  stderr: string
  stdout: string
}

/** A run in progress. */
export type Running = {
  /** Resolves with the run once the process exits. */
  done: Promise<Run>
  /** Sends `text` to stdin. */
  input: (text: string) => void
  /** Kills the process. */
  kill: () => void
  /** Resolves with the first match of `pattern` in stderr or stdout. */
  waitFor: (
    pattern: RegExp,
    options?: { timeout?: number | undefined },
  ) => Promise<RegExpMatchArray>
}

/**
 * Starts `tempo <binary> ...args`, where the first argument names the binary: `wallet` or
 * `request`. Adds `--format json` unless `human` is set, so tests read the structured result.
 */
export function start(args: readonly string[], options: start.Options): Running {
  const [binary, ...rest] = args
  if (binary !== 'wallet' && binary !== 'request') throw new Error(`Unknown binary ${binary}.`)
  const argv = [...rest, ...(options.human || options.tty ? [] : ['--format', 'json'])]
  const compiled =
    binary === 'wallet' ? process.env.TEMPO_WALLET_BIN : process.env.TEMPO_REQUEST_BIN
  const command = compiled ?? process.execPath
  const prefix = compiled ? [] : [Path.join(Env.root, 'src', 'bin', `${binary}.ts`)]

  const started = performance.now()
  // `script` gives the CLI a pseudo-terminal, so incur renders the output for a person.
  const spawned = options.tty
    ? ['script', ['-qefc', [command, ...prefix, ...argv].map(quote).join(' '), '/dev/null']]
    : [command, [...prefix, ...argv]]
  const child = ChildProcess.spawn(spawned[0] as string, spawned[1] as string[], {
    cwd: options.cwd ?? Env.root,
    env: Env.cli(options.home, options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // A test that fails or times out stops the processes it started. A hook, such as `beforeAll`,
  // has no test, so Vitest throws, and its processes run until they exit.
  try {
    onTestFinished(() => void child.kill('SIGTERM'))
  } catch {}
  const chunks: Proof.Chunk[] = []
  let stdout = ''
  let stderr = ''
  const waiters: { pattern: RegExp; resolve: (match: RegExpMatchArray) => void }[] = []
  const check = () => {
    for (const waiter of [...waiters]) {
      const match = `${stderr}\n${stdout}`.match(waiter.pattern)
      if (!match) continue
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve(match)
    }
  }
  child.stdout.on('data', (data: Buffer) => {
    // A pseudo-terminal ends lines with CRLF, and merges stderr into stdout.
    stdout += options.tty ? data.toString().replaceAll('\r\n', '\n') : data.toString()
    chunks.push({ data: data.toString(), stream: 'stdout', t: performance.now() - started })
    check()
  })
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString()
    chunks.push({ data: data.toString(), stream: 'stderr', t: performance.now() - started })
    check()
  })
  if (options.input !== undefined) child.stdin.end(options.input)

  const done = new Promise<Run>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => {
      const run: Run = {
        args,
        exitCode: code ?? 1,
        json: parse(stdout),
        ms: performance.now() - started,
        stderr,
        stdout,
      }
      Proof.step({ args: ['tempo', binary, ...argv], chunks, exitCode: run.exitCode, ms: run.ms })
      resolve(run)
    })
  })

  return {
    done,
    input: (text) => child.stdin.write(text),
    kill: () => child.kill('SIGTERM'),
    waitFor(pattern, waitOptions = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `No output matched ${pattern} within ${waitOptions.timeout ?? 60_000} ms.\nstdout: ${stdout}\nstderr: ${stderr}`,
              ),
            ),
          waitOptions.timeout ?? 60_000,
        )
        waiters.push({
          pattern,
          resolve: (match) => {
            clearTimeout(timer)
            resolve(match)
          },
        })
        check()
      })
    },
  }
}

export declare namespace start {
  type Options = {
    /** The working directory. Defaults to the repository's root. */
    cwd?: string | undefined
    /** Variables beside the stack's. `undefined` removes one. */
    env?: Record<string, string | undefined> | undefined
    /** The test's `TEMPO_HOME`. */
    home: string
    /** Runs without `--format json`, for the human output. */
    human?: boolean | undefined
    /** Text for stdin, which then closes. */
    input?: string | undefined
    /** Runs in a pseudo-terminal, as a person does, which implies `human`. Needs util-linux `script`. */
    tty?: boolean | undefined
  }
}

/** Runs `tempo <binary> ...args` to its end. */
export function run(args: readonly string[], options: start.Options) {
  return start(args, options).done
}

/** Parses JSON output, or returns `undefined`. */
function parse(text: string) {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/** Quotes `arg` for the shell that `script` starts. */
function quote(arg: string) {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

/**
 * Builds the `tempo-wallet` and `tempo-request` standalone binaries with `incur build`, and names
 * each one as the `tempo` launcher expects: `<package>-<suffix>`, such as `tempo-wallet-linux-amd64`.
 *
 * Usage: `node scripts/binary.ts [--package tempo-wallet|tempo-request]... [--suffix linux-amd64]...
 * [--output artifacts]`. Defaults to both packages, the host suffix, and `artifacts/`.
 *
 * `incur build` runs `bun build --compile` without bytecode. Bytecode halves the startup time
 * (`--version` 130 ms to 25 ms), so a `bun` shim on `PATH` adds `--bytecode --format=esm --minify`.
 * Remove the shim when `incur build` accepts Bun flags.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'

const root = Path.resolve(import.meta.dirname, '..')

const entries = {
  'tempo-request': 'src/bin/request.ts',
  'tempo-wallet': 'src/bin/wallet.ts',
} as const

// The launcher's suffix of each incur target.
const targets = {
  'darwin-amd64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
  'linux-amd64': 'linux-x64-glibc-baseline',
  'linux-arm64': 'linux-arm64-glibc',
} as const

const { values } = parseArgs({
  options: {
    output: { default: 'artifacts', type: 'string' },
    package: { multiple: true, type: 'string' },
    suffix: { multiple: true, type: 'string' },
  },
})

const packages = (values.package ?? Object.keys(entries)) as (keyof typeof entries)[]
const suffixes = (values.suffix ?? [host()]) as (keyof typeof targets)[]
const output = Path.resolve(root, values.output)

for (const name of packages) if (!(name in entries)) throw new Error(`Unknown package ${name}.`)
for (const suffix of suffixes)
  if (!(suffix in targets)) throw new Error(`Unknown suffix ${suffix}.`)

const bun = run('which', ['bun']).trim()
const shim = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'tempo-bun-'))
Fs.writeFileSync(
  Path.join(shim, 'bun'),
  `#!/bin/sh\nif [ "$1" = build ]; then shift; exec ${JSON.stringify(bun)} build --bytecode --format=esm --minify "$@"; fi\nexec ${JSON.stringify(bun)} "$@"\n`,
  { mode: 0o755 },
)

Fs.mkdirSync(output, { recursive: true })
try {
  for (const name of packages) {
    const staging = Fs.mkdtempSync(Path.join(Os.tmpdir(), `${name}-`))
    run(
      Path.join(root, 'node_modules', '.bin', 'incur'),
      [
        'build',
        entries[name],
        '--name',
        name,
        '--output',
        staging,
        ...suffixes.flatMap((suffix) => ['--target', targets[suffix]]),
      ],
      { PATH: `${shim}:${process.env.PATH}` },
    )
    for (const suffix of suffixes) {
      const file = Path.join(output, `${name}-${suffix}`)
      Fs.renameSync(Path.join(staging, `${name}-${targets[suffix]}`), file)
      console.log(
        `built ${Path.relative(root, file)} (${(Fs.statSync(file).size / 1e6).toFixed(1)} MB)`,
      )
    }
    Fs.rmSync(staging, { force: true, recursive: true })
  }
} finally {
  Fs.rmSync(shim, { force: true, recursive: true })
}

function host(): keyof typeof targets {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const cpu = process.arch === 'arm64' ? 'arm64' : 'amd64'
  return `${os}-${cpu}`
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const result = ChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}`)
  return result.stdout
}

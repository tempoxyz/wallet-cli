/**
 * Builds the `tempo-wallet` and `tempo-request` standalone binaries with `bun build --compile`, and
 * names each one as the `tempo` launcher expects: `<package>-<suffix>`, such as
 * `tempo-wallet-linux-amd64`.
 *
 * Usage: `node scripts/binary.ts [--package tempo-wallet|tempo-request]... [--suffix linux-amd64]...
 * [--output artifacts]`. Defaults to both packages, the host suffix, and `artifacts/`.
 *
 * Bun compiles the host suffix ahead of time to machine code, which starts faster, uses less CPU,
 * and is smaller than bytecode. Bun cannot compile another platform ahead of time, so other suffixes
 * get bytecode. The release builds each suffix on its own runner. Each bin routes its commands
 * itself, so the build embeds no route manifest. Splitting keeps each command's graph in a chunk
 * that loads only when argv reaches it.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { parseArgs } from 'node:util'

const root = Path.resolve(import.meta.dirname, '..')

const entries = {
  'tempo-request': 'src/bin/request.ts',
  'tempo-wallet': 'src/bin/wallet.ts',
} as const

// The Bun target of each launcher suffix.
const targets = {
  'darwin-amd64': 'bun-darwin-x64-baseline',
  'darwin-arm64': 'bun-darwin-arm64',
  'linux-amd64': 'bun-linux-x64-baseline',
  'linux-arm64': 'bun-linux-arm64',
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

Fs.mkdirSync(output, { recursive: true })
for (const name of packages)
  for (const suffix of suffixes) {
    const file = Path.join(output, `${name}-${suffix}`)
    // On a musl host, Bun compiles ahead of time for musl even for a glibc target. Keep bytecode with
    // the glibc runtime there.
    const native = suffix === host() && !musl()
    // Bun downloads missing targets outside pnpm. Require the runtime of the lockfile instead.
    const runtime = targets[suffix].replace('-arm64', '-aarch64')
    const target = Path.join(root, 'node_modules', '@oven', runtime, 'bin', 'bun')
    // Bun moves the native ARM64 runtime at install. Keep the glibc target on musl hosts.
    const executable =
      suffix === host() && process.arch === 'arm64' && !Fs.existsSync(target)
        ? Path.join(root, 'node_modules', 'bun', 'bin', 'bun.exe')
        : target
    if (!native) Fs.accessSync(executable, Fs.constants.X_OK)
    run('bun', [
      'build',
      entries[name],
      '--compile',
      // A `.env` or `bunfig.toml` in the working directory must not set the CLI's environment, such as TEMPO_MAX_SPEND.
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      // The ahead-of-time compiler embeds its own runtime, which leaves out the JIT compilers.
      ...(native ? ['--aot'] : ['--bytecode', `--compile-executable-path=${executable}`]),
      '--format=esm',
      '--minify',
      // Each chunk loads when imported, so `--version` skips the bundle of every command.
      '--splitting',
      `--target=${targets[suffix]}`,
      `--outfile=${file}`,
    ])
    console.log(
      `built ${Path.relative(root, file)} (${(Fs.statSync(file).size / 1e6).toFixed(1)} MB)`,
    )
  }

function host(): keyof typeof targets {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux'
  const cpu = process.arch === 'arm64' ? 'arm64' : 'amd64'
  return `${os}-${cpu}`
}

/** Returns whether this process runs on musl. A glibc process reports its glibc version. */
function musl() {
  if (process.platform !== 'linux') return false
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } }
  return !report.header?.glibcVersionRuntime
}

function run(command: string, args: readonly string[]) {
  const result = ChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}`)
  return result.stdout
}

/**
 * Measures the CLI as its users feel it: the time to the first byte of output and to exit, the peak
 * memory, and the RPC and HTTP round trips of each command, plus the binary's size and the share of
 * commands with an output schema and MCP annotations. Writes one Uphill metric line per item to
 * `$UPHILL_METRICS`.
 *
 * It measures the compiled binaries, which `scripts/binary.ts` builds into `.uphill/bin/`, or the
 * ones of `TEMPO_WALLET_BIN` and `TEMPO_REQUEST_BIN`. The signed-in metrics need the local stack
 * (`node scripts/stack.ts --detach`): the script logs a new user in through Tempo ID's device page,
 * funds the account, and routes the CLI's calls through a proxy that counts them. Without a stack,
 * those metrics write `skip`.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Zlib from 'node:zlib'

const root = Path.resolve(import.meta.dirname, '..', '..', '..')
const output = process.env.UPHILL_METRICS ?? '/dev/stdout'
// Fresh processes per timing. Uphill runs the script 5 times and scores the median of each.
const runs = 5

const bin = {
  request:
    process.env.TEMPO_REQUEST_BIN ?? Path.join(root, '.uphill', 'bin', `tempo-request-${suffix()}`),
  wallet:
    process.env.TEMPO_WALLET_BIN ?? Path.join(root, '.uphill', 'bin', `tempo-wallet-${suffix()}`),
}
if (!process.env.TEMPO_WALLET_BIN && !Fs.existsSync(bin.wallet)) build()

const home = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'tempo-uphill-'))
const stack = readStack()
const env: NodeJS.ProcessEnv = {
  HOME: home,
  NO_COLOR: '1',
  PATH: process.env.PATH,
  TEMPO_HOME: home,
  ...(stack ? { ...stack, TEMPO_NETWORK: 'local' } : {}),
}

// Signed out: what every invocation pays before it does any work.
await measure('version', [bin.wallet, '--version'])
await measure('help', [bin.wallet, '--help'])
await measure('request-help', [bin.request, '--help'])
await measure('whoami-signed-out', [bin.wallet, 'whoami', '--format', 'json'])

for (const [name, file] of Object.entries(bin)) {
  const bytes = Fs.readFileSync(file)
  write(`binary-size ${name} ${bytes.length}B`)
  write(`binary-size-gzip ${name} ${Zlib.gzipSync(bytes, { level: 6 }).length}B`)
}

agent()

// Signed in: the commands that read the session, the chain, and Tempo ID.
const signedIn = ['address', 'balance', 'keys-list', 'whoami']
if (!stack) {
  for (const name of signedIn)
    for (const metric of ['first-output', 'exit-time', 'peak-rss', 'rpc-calls', 'http-calls'])
      write(`${metric} ${name} skip`)
} else {
  await login()
  const proxy = await counter({
    api: stack.TEMPO_API_URL!,
    rpc: stack.TEMPO_RPC_URL!,
  })
  try {
    for (const [name, args] of [
      ['address', ['address']],
      ['balance', ['balance']],
      ['keys-list', ['keys', 'list']],
      ['whoami', ['whoami']],
    ] as const) {
      await measure(name, [bin.wallet, ...args, '--format', 'json'])
      proxy.reset()
      // The proxy serves from this process, so the run must not block it.
      const counted = await exec([bin.wallet, ...args, '--format', 'json'], {
        ...env,
        ...proxy.env,
      })
      if (counted.code !== 0) throw new Error(`${name} failed: ${counted.output}`)
      write(`rpc-calls ${name} ${proxy.counts.rpc}`)
      write(`http-calls ${name} ${proxy.counts.api}`)
    }
  } finally {
    proxy.close()
  }
}

Fs.rmSync(home, { force: true, recursive: true })

/** Writes the median time to the first output byte and to exit, and the peak RSS, of `argv`. */
async function measure(name: string, argv: readonly string[]) {
  const first: number[] = []
  const exit: number[] = []
  for (let index = 0; index < runs; index++) {
    const result = await time(argv)
    first.push(result.first)
    exit.push(result.exit)
  }
  write(`first-output ${name} ${median(first).toFixed(1)}ms`)
  write(`exit-time ${name} ${median(exit).toFixed(1)}ms`)

  const rss = ChildProcess.spawnSync('/usr/bin/time', ['-f', '%M', ...argv], {
    encoding: 'utf8',
    env,
  })
  const kb = Number(rss.stderr.trim().split('\n').at(-1))
  write(Number.isFinite(kb) ? `peak-rss ${name} ${kb * 1000}B` : `peak-rss ${name} skip`)
}

/** Spawns `argv` and resolves with the milliseconds to its first output byte and to its exit. */
function time(argv: readonly string[]) {
  return new Promise<{ exit: number; first: number }>((resolve, reject) => {
    const started = performance.now()
    let first: number | undefined
    const child = ChildProcess.spawn(argv[0]!, argv.slice(1), {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mark = () => {
      first ??= performance.now() - started
    }
    child.stdout.on('data', mark)
    child.stderr.on('data', mark)
    child.once('error', reject)
    child.once('close', () => {
      const exit = performance.now() - started
      resolve({ exit, first: first ?? exit })
    })
  })
}

/** Writes whether each command declares an output schema and the four MCP annotations. */
function agent() {
  const llms = run([bin.wallet, '--llms-full', '--format', 'json'], env)
  const manifest = JSON.parse(llms.stdout) as {
    commands: { name: string; schema?: { output?: unknown } }[]
  }
  for (const command of manifest.commands)
    write(
      `output-schema ${command.name.replaceAll(' ', '-')} ${command.schema?.output ? 'pass' : 'fail note "no output schema"'}`,
    )

  write(`llms-size wallet ${Buffer.byteLength(run([bin.wallet, '--llms'], env).stdout)}B`)
  write(`llms-size wallet-full ${Buffer.byteLength(llms.stdout)}B`)

  for (const file of walk(Path.join(root, 'src', 'commands', 'wallet'))) {
    const source = Fs.readFileSync(file, 'utf8')
    const item = Path.relative(Path.join(root, 'src', 'commands'), file).replace(/\.ts$/, '')
    // A group's `index.ts` spreads the command it runs, with that command's annotations. A command
    // that needs a person, such as `login`, is left out of MCP with `mcp: false`.
    const declared =
      /annotations: \{[^}]*Hint/.test(source) ||
      /^\s+\.\.\.\w+,$/m.test(source) ||
      /mcp: false/.test(source)
    write(`mcp-annotations ${item} ${declared ? 'pass' : 'fail note "no MCP annotations"'}`)
  }
}

/** Logs a new user in with the binary, approves the code on the device page, and funds the account. */
async function login() {
  const Device = await import('../../../test/stack/Device.ts')
  const Chain = await import('../../../test/stack/Chain.ts')
  const child = ChildProcess.spawn(
    bin.wallet,
    ['login', '--no-browser', '--name', 'uphill', '--format', 'json'],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data: Buffer) => (stdout += data.toString()))
  const closed = new Promise((resolve) => child.once('close', resolve))
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString()
      const match = stderr.match(/Open (\S+)/)
      if (match) resolve(match[1]!)
    })
    void closed.then((code) =>
      reject(new Error(`login exited ${String(code)}: ${stdout}${stderr}`)),
    )
  })
  await Device.approve({
    dir: Fs.mkdtempSync(Path.join(Os.tmpdir(), 'tempo-uphill-device-')),
    user: { email: `uphill-${crypto.randomUUID().slice(0, 8)}@example.org`, owner: 'server' },
    verificationUri: url,
  })
  await closed
  const account = (JSON.parse(stdout) as { account: `0x${string}` }).account
  await Chain.fund(account)
}

/**
 * Starts a proxy in front of the RPC and the Tempo API, which counts the requests of each.
 * A JSON-RPC batch counts as one round trip.
 */
async function counter(targets: { api: string; rpc: string }) {
  const counts = { api: 0, rpc: 0 }
  const servers = await Promise.all(
    (Object.keys(targets) as (keyof typeof targets)[]).map(
      (name) =>
        new Promise<{ name: keyof typeof targets; server: Http.Server; url: string }>((resolve) => {
          const target = new URL(targets[name])
          const server = Http.createServer(async (request, response) => {
            counts[name]++
            const chunks: Buffer[] = []
            for await (const chunk of request) chunks.push(chunk as Buffer)
            const path = name === 'rpc' ? target.pathname : request.url
            const upstream = await fetch(new URL(path ?? '/', target), {
              body: chunks.length ? Buffer.concat(chunks) : null,
              headers: Object.fromEntries(
                Object.entries(request.headers).filter(
                  ([key]) => !['connection', 'host', 'content-length'].includes(key),
                ) as [string, string][],
              ),
              method: request.method ?? 'GET',
              redirect: 'manual',
            })
            response.writeHead(upstream.status, Object.fromEntries(upstream.headers))
            response.end(Buffer.from(await upstream.arrayBuffer()))
          })
          server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as { port: number }
            resolve({ name, server, url: `http://127.0.0.1:${port}` })
          })
        }),
    ),
  )
  const url = (name: keyof typeof targets) => servers.find((entry) => entry.name === name)!.url
  return {
    close: () => servers.forEach((entry) => entry.server.close()),
    counts,
    env: { TEMPO_API_URL: url('api'), TEMPO_RPC_URL: url('rpc') },
    reset: () => Object.assign(counts, { api: 0, rpc: 0 }),
  }
}

function build() {
  const result = ChildProcess.spawnSync(
    process.execPath,
    ['scripts/binary.ts', '--output', '.uphill/bin'],
    {
      cwd: root,
      stdio: 'inherit',
    },
  )
  if (result.status !== 0) throw new Error('scripts/binary.ts failed.')
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function readStack() {
  const file = Path.join(root, '.amp', 'stack.env')
  if (!Fs.existsSync(file)) return undefined
  return Object.fromEntries(
    Fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  ) as Record<string, string>
}

function run(argv: readonly string[], runEnv: NodeJS.ProcessEnv) {
  return ChildProcess.spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env: runEnv })
}

/** Spawns `argv` without blocking this process, and resolves with its exit code and output. */
function exec(argv: readonly string[], runEnv: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = ChildProcess.spawn(argv[0]!, argv.slice(1), {
      env: runEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (data: Buffer) => (output += data.toString()))
    child.stderr.on('data', (data: Buffer) => (output += data.toString()))
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, output }))
  })
}

function suffix() {
  return `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
}

function walk(folder: string): string[] {
  return Fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(Path.join(folder, entry.name)) : [Path.join(folder, entry.name)],
  )
}

function write(line: string) {
  Fs.appendFileSync(output, `${line}\n`)
}

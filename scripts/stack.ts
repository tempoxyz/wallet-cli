// Starts the local stack of `test/stack/` and keeps it up until Ctrl-C. `E2E_STACK` names the mode,
// `api` by default. Prints the variables that name the services, and writes them to `.amp/stack.env`.
//
//   node scripts/stack.ts            # in the foreground
//   node scripts/stack.ts --detach   # in the background; returns once the stack serves, or at once if it runs
//
// One stack runs at a time, held by `.amp/stack.lock`. A start while another starts or runs waits for
// that stack, and prints its variables.
//   node scripts/stack.ts --stop     # stops the background stack
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import * as Chain from '../test/stack/Chain.ts'
import * as Stack from '../test/stack/Stack.ts'
import * as TempoId from '../test/stack/TempoId.ts'

const directory = Path.resolve(import.meta.dirname, '..', '.amp')
const files = {
  env: Path.join(directory, 'stack.env'),
  log: Path.join(directory, 'stack.log'),
  // The exclusive lock of the process that starts or runs the stack, which holds its pid.
  lock: Path.join(directory, 'stack.lock'),
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
// The detached child of this run, which claims the stack unless another start claimed it first.
let spawned: number | undefined
let retries = 2
const command = process.argv[2]
if (command && !['--detach', '--stop'].includes(command))
  throw new Error(`Unknown argument ${command}. Pass --detach, --stop, or nothing.`)

Fs.mkdirSync(directory, { recursive: true })

if (command === '--stop') {
  const holder = holderPid()
  if (!holder) console.log('No stack is running.')
  else {
    process.kill(holder, 'SIGTERM')
    while (alive(holder)) await sleep(250)
    console.log(`Stopped the stack (pid ${holder}).`)
  }
} else if (!holderPid() && (await serves())) {
  // A stack whose lock is gone still serves the ports, so this run names it instead of starting
  // another, which could not bind them.
  Fs.writeFileSync(files.env, variables())
  console.log('A stack already serves the ports, without its lock.')
  process.stdout.write(Fs.readFileSync(files.env, 'utf8'))
} else if (command === '--detach') {
  if (!holderPid()) spawn()
  const pid = await started()
  console.log(`The stack runs as pid ${pid}, and logs to ${files.log}.`)
  process.stdout.write(Fs.readFileSync(files.env, 'utf8'))
  process.exit(0)
} else if (!claim()) {
  // A detached child that lost the claim leaves the wait to its parent.
  if (process.env.TEMPO_STACK_DETACHED) process.exit(0)
  const pid = await started()
  console.log(`The stack runs as pid ${pid}. \`node scripts/stack.ts --stop\` stops it.`)
  process.stdout.write(Fs.readFileSync(files.env, 'utf8'))
} else {
  if (process.env.TEMPO_STACK_DETACHED) Fs.truncateSync(files.log)
  const mode = Stack.mode
  const begun = performance.now()
  // A signal during the start exits at once. Testcontainers' reaper removes the containers of an
  // exited process.
  const early = () => {
    Fs.rmSync(files.lock, { force: true })
    process.exit(1)
  }
  for (const signal of signals) process.once(signal, early)
  const stop = await Stack.setup(mode, { log: (message) => console.log(message) })().catch(
    (error: unknown) => {
      Fs.rmSync(files.lock, { force: true })
      throw error
    },
  )
  const shutdown = () => {
    Fs.rmSync(files.env, { force: true })
    void stop().finally(() => {
      Fs.rmSync(files.lock, { force: true })
      process.exit(0)
    })
  }
  for (const signal of signals) {
    process.off(signal, early)
    process.once(signal, shutdown)
  }
  const env = variables()
  Fs.writeFileSync(files.env, env)
  console.log(`The ${mode} stack started in ${Math.round((performance.now() - begun) / 1000)} s.`)
  process.stdout.write(env)
  console.log(`Wrote ${files.env}. Ctrl-C stops the stack.`)
}

// Starts the stack in a detached child, which exits at once if another start claimed it first.
function spawn() {
  // The child that claims the stack truncates the log, so a child that loses the claim keeps it.
  const log = Fs.openSync(files.log, 'a')
  const child = ChildProcess.spawn(process.execPath, [import.meta.filename], {
    detached: true,
    env: { ...process.env, TEMPO_STACK_DETACHED: '1' },
    stdio: ['ignore', log, log],
  })
  child.unref()
  spawned = child.pid
}

function variables() {
  return (
    Object.entries(Stack.env(Stack.mode))
      // Single quotes keep a value such as `TEMPO_DEV_CHAINS`'s JSON whole when a shell sources the file.
      .map(([key, value]) => `${key}=${/^[\w./:@-]*$/.test(value) ? value : `'${value}'`}\n`)
      .join('')
  )
}

// Whether the stack's Tempo ID and node answer, such as a stack of a process that lost its lock.
async function serves() {
  const node = await fetch(Chain.rpcUrl, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'eth_chainId' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(5_000),
  }).then(
    (response) => response.ok,
    () => false,
  )
  return node && (await TempoId.healthy())
}

// Claims the stack for this process with its pid file, unless a live process holds it.
function claim(): boolean {
  try {
    Fs.writeFileSync(files.lock, String(process.pid), { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (holderPid()) return false
  // The holder died, so its files are stale.
  Fs.rmSync(files.lock, { force: true })
  Fs.rmSync(files.env, { force: true })
  return claim()
}

// The live process that holds the stack, starting or running.
function holderPid() {
  const pid = Number(Fs.existsSync(files.lock) && Fs.readFileSync(files.lock, 'utf8'))
  return pid && alive(pid) ? pid : undefined
}

// Waits until the holder's stack serves, and returns its pid.
async function started() {
  for (;;) {
    const pid = holderPid()
    // A spawned child takes a while to claim the stack on a loaded machine.
    if (!pid && spawned && alive(spawned)) {
      await sleep(500)
      continue
    }
    // A start can fail on a loaded machine, such as at a container's wait, so a detached run tries
    // twice more.
    if (!pid && spawned && retries > 0 && !(await serves())) {
      retries--
      console.error(
        `The stack failed to start, and starts again. Its log was:\n${Fs.readFileSync(files.log, 'utf8')}`,
      )
      // Testcontainers' reaper removes the failed start's containers, which hold the ports, about
      // 10 seconds after its process exits.
      await sleep(15_000)
      spawn()
      continue
    }
    if (!pid) {
      if (Fs.existsSync(files.log)) process.stderr.write(Fs.readFileSync(files.log, 'utf8'))
      throw new Error(`The stack failed to start. Its log is ${files.log}.`)
    }
    if (Fs.existsSync(files.env)) return pid
    await sleep(500)
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

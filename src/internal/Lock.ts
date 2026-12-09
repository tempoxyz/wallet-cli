/**
 * Lock files that serialize a read and a write of shared local state across processes. Each lock
 * file holds the ID and the start time of the process that holds it, so a lock that a dead process
 * left behind clears, also one of an earlier process with the same ID, such as PID 1 in a container.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Errors from './Errors.ts'

/** How often a holder renews its lock file, in milliseconds. */
const renewal = 60_000

/** The age after which a lock of another PID namespace is stale, in milliseconds. */
const stale = 600_000

/**
 * Creates the lock file `file` with this process's ID, and waits while a live process holds it.
 * Returns the function that removes it.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, when the lock stays taken for `options.timeout`.
 */
export function acquire(file: string, options: { timeout: number }) {
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const owner = `${process.pid}:${Math.round(performance.timeOrigin)}:${namespace()}:${crypto.randomUUID()}`
  const deadline = Date.now() + options.timeout
  for (;;) {
    try {
      Fs.writeFileSync(file, owner, { flag: 'wx', mode: 0o600 })
      // A waiter in another PID namespace judges the lock by its age, so a long section, such as a
      // paid stream, renews it.
      const timer = setInterval(() => {
        try {
          if (read(file) === owner) Fs.utimesSync(file, new Date(), new Date())
        } catch {}
      }, renewal)
      timer.unref()
      return () => {
        clearInterval(timer)
        // A waiter that judged this lock stale may hold the file now, so only the owner removes it.
        if (read(file) === owner) Fs.rmSync(file, { force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // A process that died while it held the lock leaves it behind.
    const content = read(file)
    if (content !== undefined && !held(file, content)) reclaim(file, content)
    else if (Date.now() > deadline)
      throw Errors.from(
        'E_RUNTIME',
        `Another tempo process holds ${file}. Wait for it to finish, then try again.`,
      )
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  }
}

/** Returns the content of the lock file `file`, or `undefined` without one. */
function read(file: string) {
  try {
    return Fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Removes the stale lock file `file` whose content was `content`. Waiters reclaim one at a time,
 * under the guard file. Each owner token is unique, so a file with the same content is the stale
 * lock itself, never a live lock that another waiter created meanwhile.
 */
function reclaim(file: string, content: string) {
  const guard = `${file}.reclaim`
  try {
    Fs.writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch {
    // A waiter that died while it reclaimed leaves its guard. The guarded section takes microseconds.
    const modified = Fs.statSync(guard, { throwIfNoEntry: false })?.mtimeMs
    if (modified !== undefined && Date.now() - modified > 5_000) Fs.rmSync(guard, { force: true })
    return
  }
  try {
    if (read(file) === content) Fs.rmSync(file, { force: true })
  } finally {
    Fs.rmSync(guard, { force: true })
  }
}

/**
 * Returns the PID namespace of this process, so a lock names the namespace whose PIDs it holds.
 * Returns an empty string where the platform has no PID namespaces.
 */
function namespace() {
  try {
    return /\d+/.exec(Fs.readlinkSync('/proc/self/ns/pid'))?.[0] ?? ''
  } catch {
    return ''
  }
}

/** Returns whether a live process holds the lock file `file` whose content is `content`. */
function held(file: string, content: string) {
  const [id, origin, space] = content.split(':')
  const pid = Number(id)
  const age = () => Date.now() - (Fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0)
  // The holder writes its owner right after it creates the file.
  if (!Number.isSafeInteger(pid) || pid <= 0) return age() < 5_000
  // Another PID namespace, such as another container on the same home, hides its PIDs, so its lock
  // holds while its holder renews it.
  if (space !== namespace()) return age() < stale
  // A lock with this process's ID holds only if this process took it, not an earlier one.
  if (pid === process.pid) return origin === String(Math.round(performance.timeOrigin))
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Lock files that serialize a read and a write of shared local state across processes. Each lock
 * file holds the ID of the process that holds it, so a lock that a dead process left behind clears.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Errors from './Errors.ts'

/**
 * Creates the lock file `file` with this process's ID, and waits while a live process holds it.
 * Returns the function that removes it.
 *
 * @throws {Errors.CliError} With `E_RUNTIME`, when the lock stays taken for `options.timeout`.
 */
export function acquire(file: string, options: { timeout: number }) {
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const deadline = Date.now() + options.timeout
  for (;;) {
    try {
      Fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
      return () => Fs.rmSync(file, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // A process that died while it held the lock leaves it behind.
    if (!held(file)) Fs.rmSync(file, { force: true })
    else if (Date.now() > deadline)
      throw Errors.from(
        'E_RUNTIME',
        `Another tempo process holds ${file}. Wait for it to finish, then try again.`,
      )
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  }
}

/** Returns whether a live process holds the lock file `file`. */
function held(file: string) {
  const pid = (() => {
    try {
      return Number(Fs.readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
  })()
  if (pid === undefined) return false
  // The holder writes its ID right after it creates the file.
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    const modified = Fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0
    return Date.now() - modified < 5_000
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

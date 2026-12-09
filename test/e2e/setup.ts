/**
 * The suite's global setup: starts the local stack in the background unless one runs, and reads the
 * variables that name its services from `.amp/stack.env`. Each test then spawns the CLI against it.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'

import * as Env from './Env.ts'

const root = Path.resolve(import.meta.dirname, '..', '..')

export default async function setup() {
  if (!Env.stack()) {
    const result = ChildProcess.spawnSync(process.execPath, ['scripts/stack.ts', '--detach'], {
      cwd: root,
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600_000,
    })
    if (result.status !== 0)
      throw new Error(`The stack failed to start.\n${result.stdout}\n${result.stderr}`)
  }
  if (!Env.stack()) throw new Error('The stack started, but wrote no .amp/stack.env.')
}

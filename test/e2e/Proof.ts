/**
 * Records the evidence of each test for the proof: every CLI run with the timing of its output, and
 * the screenshots and video of each device page approval. `PROOF_DIR` turns it on. `scripts/proof.ts`
 * then renders each test's runs as terminal screenshots and a video.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

/** A chunk of a run's output. */
export type Chunk = {
  data: string
  stream: 'stderr' | 'stdout'
  /** Milliseconds since the run started. */
  t: number
}

/** A recorded CLI run. */
export type Step = {
  args: readonly string[]
  chunks: readonly Chunk[]
  exitCode: number
  ms: number
}

/** Returns the current test's folder in the proof, or `undefined` while no proof records. */
export function dir() {
  const root = process.env.PROOF_DIR
  if (!root) return undefined
  const state = expect.getState()
  const file = Path.basename(state.testPath ?? 'unknown', '.test.ts')
  const test = slug(state.currentTestName ?? 'test')
  const folder = Path.join(root, 'e2e', file, test)
  Fs.mkdirSync(folder, { recursive: true })
  return folder
}

/** Appends a CLI run to the current test's `steps.jsonl`. */
export function step(step: Step) {
  const folder = dir()
  if (!folder) return
  const args = step.args.map((arg) => (/^0x[0-9a-fA-F]{64}$/.test(arg) ? '0x…' : arg))
  Fs.appendFileSync(Path.join(folder, 'steps.jsonl'), `${JSON.stringify({ ...step, args })}\n`)
}

/** Returns a file name for `name`: lowercase words joined by dashes. */
export function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
}

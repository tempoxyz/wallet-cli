/**
 * Writes the proof of the current tree: runs the end-to-end suite against the local stack with
 * `PROOF_DIR` set, then renders each test's CLI runs as terminal screenshots and one terminal video,
 * next to the device page's screenshots and video. Writes `summary.md` and prints its path.
 *
 * Usage: `node scripts/proof.ts [vitest arguments]`, such as `node scripts/proof.ts test/e2e/keys.test.ts`.
 *
 * The folder is `.proof/<date>-<sha>/`, or `.proof/<date>-<sha>-dirty-<diff hash>/` for a tree with
 * uncommitted changes, so a proof never claims a commit that it did not test. `.proof/latest` links
 * to the newest proof.
 *
 * `node scripts/proof.ts --rerun-failed <folder>` runs again each test file of the proof in
 * `folder` that had a failure, and replaces its results there. `summary.md` names the reruns.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import type * as Proof from '../test/e2e/Proof.ts'

const root = Path.resolve(import.meta.dirname, '..')

// The longest pause of the terminal video. A run that waits for a person, such as `login`, waits
// for minutes, which the video shortens to this.
const pause = 1_200

// A terminal: each run shows its command after a prompt, its stdout in white, its stderr in grey,
// and its exit code and duration.
const html = `<!doctype html>
<html><head><style>
  body { background: #0d1117; color: #e6edf3; font: 15px/1.45 ui-monospace, 'DejaVu Sans Mono', Menlo, monospace; margin: 0; }
  #screen { box-sizing: border-box; height: 100vh; overflow: hidden; padding: 20px 24px; white-space: pre-wrap; word-break: break-all; display: flex; flex-direction: column; justify-content: flex-end; }
  .prompt { color: #7ee787; } .command { color: #e6edf3; font-weight: 600; }
  .stderr { color: #8b949e; } .exit { color: #8b949e; } .fail { color: #ff7b72; }
</style></head><body><div id="screen"><div id="out"></div></div><script>
  const screen = document.getElementById('out')
  const add = (className, text) => { const span = document.createElement('span'); span.className = className; span.textContent = text; screen.append(span); return span }
  window.command = (text) => { add('prompt', '$ '); add('command', text + '\\n') }
  window.write = (text, stream) => add(stream, text)
  window.exit = (code, ms) => add(code === 0 ? 'exit' : 'exit fail', '[exit ' + code + ' · ' + ms + ' ms]\\n\\n')
</script></body></html>`

const head = git('rev-parse', '--short', 'HEAD')
const diff =
  git('diff', 'HEAD') +
  git('ls-files', '--others', '--exclude-standard')
    .split('\n')
    .filter(Boolean)
    .map((file) => Fs.readFileSync(Path.join(root, file), 'utf8'))
    .join('')
const date = new Date().toISOString().slice(0, 10)
const hash = Crypto.createHash('sha256').update(diff).digest('hex').slice(0, 6)
const tree = diff ? `${date}-${head}-dirty-${hash}` : `${date}-${head}`

const argv = process.argv.slice(2)
const rerun = argv.includes('--rerun-failed') ? argv[argv.indexOf('--rerun-failed') + 1] : undefined
const directory = rerun ? Path.resolve(rerun) : Path.join(root, '.proof', tree)
const name = Path.basename(directory)
const results = Path.join(directory, 'results.json')

// The test files of the earlier run that failed, such as in a hook that skipped their tests, which
// a rerun runs again.
const earlier = rerun ? (JSON.parse(Fs.readFileSync(results, 'utf8')) as Report) : undefined
const failed = (earlier?.testResults ?? [])
  .filter((file) => file.status === 'failed')
  .map((file) => file.name)
if (rerun) {
  for (const file of failed)
    Fs.rmSync(Path.join(directory, 'e2e', Path.basename(file, '.test.ts')), {
      force: true,
      recursive: true,
    })
} else {
  Fs.rmSync(directory, { force: true, recursive: true })
  Fs.mkdirSync(directory, { recursive: true })
}

const output = rerun ? Path.join(directory, 'results.rerun.json') : results
const vitest =
  rerun && failed.length === 0
    ? { status: 0 }
    : ChildProcess.spawnSync(
        Path.join(root, 'node_modules', '.bin', 'vp'),
        [
          'test',
          '--reporter=default',
          '--reporter=json',
          `--outputFile.json=${output}`,
          // A rerun runs one file at a time, so a loaded machine fails no test for lack of time.
          ...(rerun ? ['--maxWorkers=1', ...failed] : argv),
        ],
        { cwd: root, env: { ...process.env, PROOF_DIR: directory }, stdio: 'inherit' },
      )
if (earlier && Fs.existsSync(output)) {
  const again = JSON.parse(Fs.readFileSync(output, 'utf8')) as Report
  const merged: Report = {
    reruns: [...(earlier.reruns ?? []), { files: failed.map((file) => Path.basename(file)), tree }],
    testResults: earlier.testResults.map(
      (file) => again.testResults.find((entry) => entry.name === file.name) ?? file,
    ),
  }
  Fs.writeFileSync(results, JSON.stringify(merged))
  Fs.rmSync(output)
}

const report = Fs.existsSync(results)
  ? (JSON.parse(Fs.readFileSync(results, 'utf8')) as Report)
  : undefined
const tests = (report?.testResults ?? []).flatMap((file) =>
  file.assertionResults.map((test) => ({
    duration: test.duration ?? 0,
    file: Path.basename(file.name, '.test.ts'),
    message: test.failureMessages[0]?.split('\n')[0],
    name: test.fullName,
    status: test.status,
  })),
)

await render()
write()

Fs.rmSync(Path.join(root, '.proof', 'latest'), { force: true })
Fs.symlinkSync(name, Path.join(root, '.proof', 'latest'))
console.log(`\nproof: ${Path.relative(root, Path.join(directory, 'summary.md'))}`)
process.exit(vitest.status ?? 1)

/** Renders each test's `steps.jsonl` as one screenshot per run and one video of all its runs. */
async function render() {
  const folders = testFolders().filter(
    (folder) =>
      Fs.existsSync(Path.join(folder, 'steps.jsonl')) &&
      !Fs.existsSync(Path.join(folder, 'terminal', 'terminal.webm')),
  )
  if (folders.length === 0) return

  const { chromium } = await import('playwright')
  const browser = await chromium.launch()
  try {
    for (const folder of folders) {
      const steps = Fs.readFileSync(Path.join(folder, 'steps.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Proof.Step)
      const terminal = Path.join(folder, 'terminal')
      Fs.mkdirSync(terminal, { recursive: true })

      const context = await browser.newContext({
        deviceScaleFactor: 2,
        recordVideo: { dir: terminal, size: { height: 720, width: 1280 } },
        viewport: { height: 720, width: 1280 },
      })
      const page = await context.newPage()
      await page.setContent(html)
      for (const [index, step] of steps.entries()) {
        await page.evaluate(`window.command(${JSON.stringify(step.args.join(' '))})`)
        await page.waitForTimeout(400)
        let last = 0
        for (const chunk of step.chunks) {
          await page.waitForTimeout(Math.min(chunk.t - last, pause))
          last = chunk.t
          await page.evaluate(
            `window.write(${JSON.stringify(chunk.data)}, ${JSON.stringify(chunk.stream)})`,
          )
        }
        await page.evaluate(`window.exit(${step.exitCode}, ${Math.round(step.ms)})`)
        await page.waitForTimeout(600)
        await page.screenshot({
          path: Path.join(
            terminal,
            `${String(index + 1).padStart(2, '0')}-${slug(step.args.slice(1, 4).join(' '))}.png`,
          ),
        })
      }
      const video = page.video()
      await context.close()
      await video?.saveAs(Path.join(terminal, 'terminal.webm'))
      await video?.delete()
    }
  } finally {
    await browser.close()
  }
}

/** Writes `summary.md`: the result of each test, with its runs and links to its media. */
function write() {
  const passed = tests.filter((test) => test.status === 'passed').length
  const lines = [
    `# Proof ${name}`,
    '',
    `${passed} of ${tests.length} end-to-end tests passed against the local stack (Tempo node, Tempo ID, Tempo API).`,
    '',
    ...(report?.reruns ?? []).map(
      (entry) => `Reran ${entry.files.join(', ')} on the tree ${entry.tree}.`,
    ),
    ...(report?.reruns?.length ? [''] : []),
  ]

  for (const file of [...new Set(tests.map((test) => test.file))]) {
    lines.push(`## ${file}`, '')
    for (const test of tests.filter((entry) => entry.file === file)) {
      const mark = test.status === 'passed' ? '✅' : test.status === 'failed' ? '❌' : '⏭️'
      lines.push(`### ${mark} ${test.name} (${(test.duration / 1000).toFixed(1)} s)`, '')
      if (test.message) lines.push('```', test.message, '```', '')

      const folder = Path.join(directory, 'e2e', file, slug(test.name))
      if (!Fs.existsSync(folder)) continue
      const steps = Fs.existsSync(Path.join(folder, 'steps.jsonl'))
        ? Fs.readFileSync(Path.join(folder, 'steps.jsonl'), 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Proof.Step)
        : []
      for (const step of steps)
        lines.push(
          `- \`${step.args.join(' ')}\` exited ${step.exitCode} in ${Math.round(step.ms)} ms`,
        )
      if (steps.length) lines.push('')
      for (const media of walk(folder).filter((file) => /\.(png|webm)$/.test(file)))
        lines.push(
          media.endsWith('.png')
            ? `![${Path.relative(folder, media)}](${Path.relative(directory, media)})`
            : `[${Path.relative(folder, media)}](${Path.relative(directory, media)})`,
        )
      lines.push('')
    }
  }

  Fs.writeFileSync(Path.join(directory, 'summary.md'), `${lines.join('\n')}\n`)
}

function testFolders() {
  const e2e = Path.join(directory, 'e2e')
  if (!Fs.existsSync(e2e)) return []
  return Fs.readdirSync(e2e).flatMap((file) =>
    Fs.readdirSync(Path.join(e2e, file)).map((test) => Path.join(e2e, file, test)),
  )
}

function walk(folder: string): string[] {
  return Fs.readdirSync(folder, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) =>
      entry.isDirectory() ? walk(Path.join(folder, entry.name)) : [Path.join(folder, entry.name)],
    )
}

function git(...args: string[]) {
  return ChildProcess.execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
  }).trim()
}

// Matches `Proof.slug` of the suite, which names each test's folder.
function slug(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
}

type Report = {
  /** The reruns of failed files, with the tree that each ran. */
  reruns?: { files: string[]; tree: string }[] | undefined
  testResults: {
    assertionResults: {
      duration?: number | null
      failureMessages: string[]
      fullName: string
      status: 'failed' | 'passed' | 'pending' | 'skipped' | 'todo'
    }[]
    name: string
    status: 'failed' | 'passed'
  }[]
}

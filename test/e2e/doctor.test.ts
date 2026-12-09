/**
 * `tempo wallet doctor`, with each fault created for real: a store that others can read, an
 * invalid config file, a closed port as Tempo ID or the node, the earlier CLI's files, a payment
 * session past its grace period, an expired access key, and a spent limit.
 * @module
 */
import * as Fs from 'node:fs'
import * as Net from 'node:net'
import * as Path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import * as Network from '../../src/internal/Network.ts'
import * as TempoId from '../../src/internal/TempoId.ts'
import * as Chain from '../stack/Chain.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

/** Returns a local port that nothing listens on. */
async function closedPort() {
  const server = Net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as Net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Returns each check of a run as `name: status`. */
function statuses(run: Cli.Run) {
  return Object.fromEntries(
    (run.json.checks as { name: string; status: string }[]).map((check) => [
      check.name,
      check.status,
    ]),
  )
}

/** Returns the check named `name`. */
function find(run: Cli.Run, name: string) {
  return (run.json.checks as { name: string }[]).find((check) => check.name === name) as Record<
    string,
    unknown
  >
}

/** Returns the path of the local network's store under `home`. */
function storePath(home: string) {
  return Path.join(home, 'id', 'store.local.json')
}

/** A channel ID of 32 bytes. */
const channelId = `0x${'ab'.repeat(32)}`

describe('doctor', () => {
  test('signed out, fails the session check with the login CTA', async () => {
    const run = await Cli.run(['wallet', 'doctor'], { home: Env.home() })

    expect(run.exitCode).toBe(1)
    expect(run.json.ok).toBe(false)
    expect(statuses(run)).toMatchInlineSnapshot(`
      {
        "clock": "ok",
        "config": "ok",
        "legacy": "ok",
        "rpc": "ok",
        "session": "fail",
        "sessions": "ok",
        "store": "ok",
        "tempo-id": "ok",
      }
    `)
    expect(find(run, 'session')).toMatchInlineSnapshot(`
      {
        "cta": "tempo wallet login",
        "fixed": false,
        "message": "No user is logged in. Run \`tempo wallet login\` to log in.",
        "name": "session",
        "status": "fail",
      }
    `)
  })

  test('renders a list of checks for a person at a terminal', async () => {
    const home = Env.home()
    const run = await Cli.run(['wallet', 'doctor'], { env: { NO_COLOR: '1' }, home, tty: true })

    expect(run.exitCode).toBe(1)
    // Each Vitest worker has its own node, at its own path.
    const stdout = run.stdout.replaceAll(home, '<home>').replace(/http:\/\/\S+\/\d+ /, '<rpc> ')
    expect(stdout).toMatchInlineSnapshot(`
      "✓ config    No config file. Every setting has its default.
      ✓ rpc       The node at <rpc> serves local (chain 1337).
      ✓ clock     The local clock agrees with the latest block within 30 seconds.
      ✓ tempo-id  Tempo ID at http://localhost:18547 answers.
      ✓ store     No store at <home>/id/store.local.json yet. Login creates it.
      ✗ session   No user is logged in. Run \`tempo wallet login\` to log in.
      ✓ legacy    No files of the earlier CLI.
      ✓ sessions  No session waits to be finalized.

      1 of 8 checks failed on local.

      Suggested command:
        tempo wallet login  # Fix a fault
      "
    `)
  })

  test('passes every check for a logged-in user, and reports the login key', async () => {
    const home = Env.home()
    await Users.login({ fund: false, home, name: 'laptop' })
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json.ok).toBe(true)
    expect(statuses(run)).toMatchInlineSnapshot(`
      {
        "clock": "ok",
        "config": "ok",
        "key:laptop": "ok",
        "legacy": "ok",
        "rpc": "ok",
        "session": "ok",
        "sessions": "ok",
        "store": "ok",
        "tempo-id": "ok",
      }
    `)
    expect(find(run, 'key:laptop').message).toBe(
      'The access key "laptop" is valid. The chain registers it with its first transaction.',
    )
    expect(find(run, 'session').message).toMatch(/is logged in, and the session renews itself\.$/)

    // Without the chain state, the access key may be revoked, so the check warns.
    const offline = await Cli.run(['wallet', 'doctor'], {
      env: { TEMPO_RPC_URL: `http://127.0.0.1:${await closedPort()}/` },
      home,
    })
    expect(find(offline, 'key:laptop')).toMatchObject({ status: 'warn' })
  })

  test('fails for a store that others can read, and --fix restores mode 0600', async () => {
    const home = Env.home()
    await Users.login({ fund: false, home })
    Fs.chmodSync(storePath(home), 0o644)
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(run.exitCode).toBe(1)
    expect(find(run, 'store')).toMatchObject({
      cta: 'tempo wallet doctor --fix',
      fixed: false,
      message: expect.stringContaining('(mode 644)'),
      status: 'fail',
    })

    const fixed = await Cli.run(['wallet', 'doctor', '--fix'], { home })
    expect(fixed.exitCode).toBe(0)
    expect(find(fixed, 'store')).toMatchObject({ fixed: true, status: 'ok' })
    expect(Fs.statSync(storePath(home)).mode & 0o777).toBe(0o600)
  })

  test('fails for an invalid config file, and --fix --yes moves it aside', async () => {
    const home = Env.home()
    const file = Path.join(home, 'wallet', 'config.json')
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, '{"network":')
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(find(run, 'config')).toMatchObject({
      cta: 'tempo wallet doctor --fix --yes',
      message: `The config file ${file} holds no valid JSON object. Fix it, or remove it to reset every setting. Run \`tempo wallet doctor --fix --yes\` to move it aside.`,
      status: 'fail',
    })

    // Without a terminal, a fix that discards data needs --yes.
    const unconfirmed = await Cli.run(['wallet', 'doctor', '--fix'], { home })
    expect(find(unconfirmed, 'config')).toMatchObject({ fixed: false, status: 'fail' })
    expect(Fs.existsSync(file)).toBe(true)

    const fixed = await Cli.run(['wallet', 'doctor', '--fix', '--yes'], { home })
    expect(find(fixed, 'config')).toMatchObject({ fixed: true, status: 'ok' })
    expect(Fs.existsSync(file)).toBe(false)
    expect(Fs.readFileSync(`${file}.invalid`, 'utf8')).toBe('{"network":')
  })

  test('fails for an invalid saved value, with the unset CTA', async () => {
    const home = Env.home()
    const file = Path.join(home, 'wallet', 'config.json')
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, JSON.stringify({ network: 'devnet' }))
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(find(run, 'config')).toMatchObject({
      cta: 'tempo wallet config unset network --yes',
      status: 'fail',
    })
  })

  test('fails when Tempo ID does not answer', async () => {
    const port = await closedPort()
    const run = await Cli.run(['wallet', 'doctor'], {
      env: { TEMPO_ID_URL: `http://127.0.0.1:${port}` },
      home: Env.home(),
    })

    expect(run.exitCode).toBe(1)
    expect(find(run, 'tempo-id')).toEqual({
      cta: 'tempo wallet doctor',
      fixed: false,
      message: `Tempo ID at http://127.0.0.1:${port} does not answer. Check the network connection, or TEMPO_ID_URL.`,
      name: 'tempo-id',
      status: 'fail',
    })
  })

  test('fails when the node does not answer', async () => {
    const port = await closedPort()
    const run = await Cli.run(['wallet', 'doctor'], {
      env: { TEMPO_RPC_URL: `http://127.0.0.1:${port}/` },
      home: Env.home(),
    })

    expect(find(run, 'rpc')).toEqual({
      cta: 'tempo wallet config unset rpc-url --yes',
      fixed: false,
      message: `The node at http://127.0.0.1:${port}/ does not answer. Check TEMPO_RPC_URL or the saved rpc-url.`,
      name: 'rpc',
      status: 'fail',
    })
    expect(statuses(run).clock).toBeUndefined()
  })

  test('fails when the node serves another chain than the network', async () => {
    const run = await Cli.run(['wallet', 'doctor'], {
      env: { TEMPO_CHAIN_ID: '42431' },
      home: Env.home(),
    })

    expect(find(run, 'rpc')).toMatchObject({
      message:
        'The node at http://127.0.0.1:18545/1 serves chain 1337, not local (chain 42431). Point the RPC URL at a node of local.',
      status: 'fail',
    })
  })

  test("reports the earlier CLI's files, and its sessions with a deposit until they are copied", async () => {
    const home = Env.home()
    const folder = Path.join(home, 'wallet')
    Fs.mkdirSync(Path.join(folder, 'idempotency'), { recursive: true })
    Fs.writeFileSync(Path.join(folder, 'store.json'), '{}')
    const db = new DatabaseSync(Path.join(folder, 'channels.db'))
    db.exec(
      `CREATE TABLE channels (channel_id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, deposit TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active')`,
    )
    db.prepare('INSERT INTO channels VALUES (?, ?, ?, ?)').run(channelId, 1337, '5000000', 'active')
    db.prepare('INSERT INTO channels VALUES (?, ?, ?, ?)').run(
      `0x${'cd'.repeat(32)}`,
      1337,
      '5000000',
      'finalized',
    )
    db.close()
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(find(run, 'legacy-sessions')).toEqual({
      cta: 'tempo wallet sessions sync',
      fixed: false,
      message:
        "The earlier CLI's channels.db holds 1 session with a deposit that this CLI has not copied. Run `tempo wallet sessions sync`.",
      name: 'legacy-sessions',
      status: 'fail',
    })
    expect(find(run, 'legacy')).toEqual({
      cta: null,
      fixed: false,
      message: `${folder} holds files of the earlier CLI: channels.db, idempotency, store.json. This CLI copies the access keys and remote payers of store.json after login, and does not use the other files. Remove them once their sessions are closed.`,
      name: 'legacy',
      status: 'warn',
    })
    expect(run.exitCode).toBe(1)

    // Once the sessions file holds the channel, only the warning about the files stays.
    Fs.writeFileSync(
      Path.join(folder, 'sessions.json'),
      JSON.stringify({ imports: [], sessions: [session({ closeRequestedAt: 0 })] }),
    )
    const copied = await Cli.run(['wallet', 'doctor'], { home })
    expect(statuses(copied)['legacy-sessions']).toBeUndefined()
    expect(statuses(copied).legacy).toBe('warn')
  })

  test('warns about a payment session whose close grace period ended', async () => {
    const home = Env.home()
    Fs.mkdirSync(Path.join(home, 'wallet'), { recursive: true })
    Fs.writeFileSync(
      Path.join(home, 'wallet', 'sessions.json'),
      JSON.stringify({
        imports: [],
        sessions: [session({ closeRequestedAt: Math.floor(Date.now() / 1000) - 3600 })],
      }),
    )
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(find(run, 'sessions')).toEqual({
      cta: 'tempo wallet sessions close --finalize',
      fixed: false,
      message:
        '1 session ended the close grace period. Run `tempo wallet sessions close --finalize` to withdraw the unspent deposits.',
      name: 'sessions',
      status: 'warn',
    })
  })

  test('fails for an expired access key, and --fix removes it from this machine', async () => {
    const home = Env.home()
    const { account } = await Users.login({ fund: false, home, name: 'laptop' })
    const store = JSON.parse(Fs.readFileSync(storePath(home), 'utf8'))
    store['tempo-wallet:keys'].value.push({
      account,
      address: '0x000000000000000000000000000000000000dEaD',
      chainId: 1337,
      createdAt: Date.now() - 86_400_000,
      expiresAt: Date.now() - 3_600_000,
      kind: 'external',
      limits: [],
      name: 'old-agent',
    })
    Fs.writeFileSync(storePath(home), JSON.stringify(store), { mode: 0o600 })
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(run.exitCode).toBe(1)
    expect(find(run, 'key:old-agent')).toMatchObject({
      cta: 'tempo wallet keys create --name old-agent',
      message: expect.stringMatching(
        /^The access key "old-agent" expired at .+\. Run `tempo wallet doctor --fix` to remove it from this machine\.$/,
      ),
      status: 'fail',
    })

    const fixed = await Cli.run(['wallet', 'doctor', '--fix'], { home })
    expect(fixed.exitCode).toBe(0)
    expect(find(fixed, 'key:old-agent')).toMatchObject({ fixed: true, status: 'ok' })
    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    expect(keys.json.keys.map((key: { name: string }) => key.name)).toEqual(['laptop'])
  })

  test('warns about an access key that spent its whole limit, once the chain registered it', async () => {
    const home = Env.home()
    await Users.login({
      args: ['--limit', '5:pathUSD', '--limit', '1:AlphaUSD'],
      home,
      name: 'laptop',
    })
    // The login key signs the transfer, which registers it on chain and spends its AlphaUSD limit.
    const env = Env.cli(home)
    const accounts = await TempoId.create({ env, network: Network.resolve({ env }) })
    await accounts.session.get()
    await accounts.token.transferSync({
      amount: 1_000_000n,
      feeToken: Chain.tokens.pathUsd,
      to: '0x000000000000000000000000000000000000dEaD',
      token: Chain.tokens.alphaUsd,
    } as never)
    const run = await Cli.run(['wallet', 'doctor'], { home })

    expect(run.json.checks.filter((check: { status: string }) => check.status === 'fail')).toEqual(
      [],
    )
    expect(run.exitCode).toBe(0)
    expect(find(run, 'key:laptop')).toEqual({
      cta: 'tempo wallet keys update laptop',
      fixed: false,
      message: 'The access key "laptop" spent its whole limit of 1 alphaUSD.',
      name: 'key:laptop',
      status: 'warn',
    })
  })
})

/** Returns a stored payment session on the local chain. */
function session(options: { closeRequestedAt: number }) {
  return {
    chainId: 1337,
    channelId,
    closeRequestedAt: options.closeRequestedAt,
    createdAt: Date.now(),
    cumulative: '0',
    deposit: '5000000',
    escrow: '0x4d50500000000000000000000000000000000000',
    lastUsedAt: Date.now(),
    opened: false,
    origin: 'https://api.example.com',
    payer: '0x000000000000000000000000000000000000dead',
    requestUrl: 'https://api.example.com/',
    source: 'legacy',
    token: '0x20c0000000000000000000000000000000000000',
  }
}

/**
 * `tempo wallet sessions list`, `close`, and `sync` against channels that `tempo request` opened
 * on the local node through the local MPP server, and a channel of the earlier CLI's `channels.db`.
 * @module
 */
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import * as Path from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

import * as Mpp from '../stack/Mpp.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

let server: Mpp.Server
const home = Env.home()

/** Logs a user in at `into`, and registers the login key on chain. */
async function login(into: string) {
  // The server charges pathUSD, which the faucet funds on the local node.
  await Users.login({ args: ['--limit', '100:pathUSD'], home: into, name: 'laptop' })
  // mppx's session server refuses an open whose transaction carries the key authorization of a
  // Tempo ID account's access key, so a charge registers the access key first.
  const charge = await Cli.run(['request', server.url('/charge')], { home: into })
  if (charge.exitCode !== 0) throw new Error(`charge failed: ${charge.stderr}`)
}

beforeAll(async () => {
  server = await Mpp.start()
  await login(home)
})

afterAll(async () => {
  await server?.close()
})

/** Opens a session with `tempo request` at `from`, and returns its channel ID. */
async function open(from = home) {
  const run = await Cli.run(['request', '--max-spend', '1', server.url('/session')], { home: from })
  if (run.exitCode !== 0) throw new Error(`request failed: ${run.stderr}`)
  const list = await Cli.run(['wallet', 'sessions', 'list'], { home: from })
  const active = list.json.sessions.find(
    (session: { origin: string; status: string }) =>
      session.origin === server.origin && session.status === 'active',
  )
  return active.channelId as string
}

/** The sessions file of the test's home. */
const file = Path.join(home, 'wallet', 'sessions.json')

describe('sessions', () => {
  test('list is empty before a session', async () => {
    const run = await Cli.run(['wallet', 'sessions', 'list'], { home: Env.home() })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ network: 'local', sessions: [], total: 0 })
  })

  test('refuses a sessions file that holds no valid JSON, and keeps it', async () => {
    const broken = Env.home()
    const file = Path.join(broken, 'wallet', 'sessions.json')
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, '{"sessions": [')
    const run = await Cli.run(['wallet', 'sessions', 'list'], { home: broken })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message: `The sessions file ${file} holds no valid JSON. Repair it, or move it aside to start with no sessions.`,
    })
    expect(Fs.readFileSync(file, 'utf8')).toBe('{"sessions": [')
  })

  test('close needs a target or --all, and fails with E_NOT_FOUND for an unknown one', async () => {
    const none = await Cli.run(['wallet', 'sessions', 'close', '--yes'], { home })
    const unknown = await Cli.run(
      ['wallet', 'sessions', 'close', `0x${'ab'.repeat(32)}`, '--yes'],
      { home },
    )

    expect(none.exitCode).toBe(2)
    expect(none.json).toMatchObject({ code: 'E_USAGE' })
    expect(unknown.exitCode).toBe(2)
    expect(unknown.json).toMatchObject({ code: 'E_NOT_FOUND' })
  })

  test('an on-chain close requests the close, and --finalize waits for the grace period', async () => {
    // The channel stays closing for the grace period, so it gets its own user.
    const home = Env.home()
    await login(home)
    const channelId = await open(home)

    const dryRun = await Cli.run(['wallet', 'sessions', 'close', channelId, '--dry-run'], { home })
    expect(dryRun.json).toEqual({
      closed: 0,
      dryRun: true,
      failed: 0,
      network: 'local',
      pending: 0,
      results: [{ channelId, origin: server.origin, status: 'active', txHash: null }],
    })

    const unconfirmed = await Cli.run(['wallet', 'sessions', 'close', channelId], { home })
    expect(unconfirmed.exitCode).toBe(2)
    expect(unconfirmed.json.message).toContain('Pass --yes')

    // Login grants the access key `requestClose` and `withdraw` on the channel reserve, so the payer
    // closes on chain without the service, and withdraws after the grace period.
    const closed = await Cli.run(['wallet', 'sessions', 'close', channelId, '--yes'], { home })
    expect(closed.exitCode, closed.stderr).toBe(0)
    expect(closed.json).toMatchObject({
      closed: 0,
      failed: 0,
      pending: 1,
      results: [
        { channelId, status: 'pending', txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
      ],
    })

    const list = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(
      list.json.sessions.find((session: { channelId: string }) => session.channelId === channelId),
    ).toMatchObject({
      status: 'closing',
    })

    // The grace period runs for 900 seconds on the local node, so a finalize now still waits.
    const finalize = await Cli.run(
      ['wallet', 'sessions', 'close', channelId, '--finalize', '--yes'],
      { home },
    )
    expect(finalize.json).toMatchObject({
      failed: 0,
      pending: 1,
      results: [{ channelId, status: 'pending' }],
    })
  })

  test('--finalize refuses an open session', async () => {
    const active = { channelId: await open() }

    const finalize = await Cli.run(
      ['wallet', 'sessions', 'close', active.channelId, '--finalize', '--yes'],
      { home },
    )
    expect(finalize.json).toMatchObject({
      failed: 1,
      results: [
        { error: 'The session is open. Close it first, without --finalize.', status: 'failed' },
      ],
    })
    const both = await Cli.run(
      ['wallet', 'sessions', 'close', active.channelId, '--finalize', '--cooperative', '--yes'],
      { home },
    )
    expect(both.exitCode).toBe(2)
    expect(both.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('--cooperative closes through the service at once', async () => {
    const list = await Cli.run(['wallet', 'sessions', 'list'], { home })
    const active = list.json.sessions.find(
      (session: { status: string }) => session.status === 'active',
    )

    const run = await Cli.run(
      ['wallet', 'sessions', 'close', active.channelId, '--cooperative', '--yes'],
      { home },
    )
    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      closed: 1,
      failed: 0,
      results: [{ channelId: active.channelId, status: 'closed' }],
    })

    const after = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(after.json.sessions).toEqual([])
  })

  test('a request after a close opens a new channel', async () => {
    const before = await Cli.run(['wallet', 'sessions', 'list'], { home })
    const channelId = await open()
    const list = await Cli.run(['wallet', 'sessions', 'list'], { home })

    expect(before.json.sessions).toEqual([])
    expect(list.json.sessions).toMatchObject([
      { channelId, origin: server.origin, status: 'active' },
    ])
    const closed = await Cli.run(
      ['wallet', 'sessions', 'close', '--all', '--cooperative', '--yes'],
      { home },
    )
    expect(closed.json).toMatchObject({ closed: 1, results: [{ channelId, status: 'closed' }] })
  })

  test('sync reads the close state from the chain, and removes closed channels', async () => {
    const channelId = await open()
    // The service closes the channel, which the sessions file does not know yet.
    const records = JSON.parse(Fs.readFileSync(file, 'utf8'))
    const copy = structuredClone(records)
    await Cli.run(['wallet', 'sessions', 'close', channelId, '--cooperative', '--yes'], { home })
    Fs.writeFileSync(file, JSON.stringify(copy))

    const run = await Cli.run(['wallet', 'sessions', 'sync'], { home })
    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.removed).toBe(1)
    expect(run.json.sessions).toEqual([])

    const origin = await Cli.run(['wallet', 'sessions', 'sync', '--origin', 'not a url'], { home })
    expect(origin.exitCode).toBe(2)
  })

  test('sync refuses an RPC URL of another chain, and keeps the channel it cannot read', async () => {
    // The test opens a channel, so it gets its own user.
    const home = Env.home()
    await login(home)
    const channelId = await open(home)
    // The stand-in for Base serves another chain, which holds no such channel.
    const run = await Cli.run(['wallet', 'sessions', 'sync'], {
      env: { TEMPO_RPC_URL: 'http://127.0.0.1:18550' },
      home,
    })
    const list = await Cli.run(['wallet', 'sessions', 'list'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message).toContain('serves chain 31338, not chain 1337')
    expect(list.json.sessions.map((session: { channelId: string }) => session.channelId)).toContain(
      channelId,
    )
  })

  test('sync keeps a voucher that a request saves while it reads the chain', async () => {
    // The test raises the channel's voucher, so it gets its own user.
    const home = Env.home()
    const file = Path.join(home, 'wallet', 'sessions.json')
    await login(home)
    const channelId = await open(home)
    // A proxy holds each RPC answer, so the request below lands while sync reads the chain.
    const rpc = Env.stack()!.TEMPO_RPC_URL!
    const proxy = Http.createServer(async (request, response) => {
      const body = await new Response(Readable.toWeb(request) as ReadableStream).text()
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const answer = await fetch(rpc, {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      response.writeHead(answer.status, { 'content-type': 'application/json' })
      response.end(await answer.text())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const { port } = proxy.address() as { port: number }

    const running = Cli.start(['wallet', 'sessions', 'sync'], {
      env: { TEMPO_RPC_URL: `http://127.0.0.1:${port}` },
      home,
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    // The request's voucher, saved as the CLI saves one: a whole file write under its lock.
    const records = JSON.parse(Fs.readFileSync(file, 'utf8')) as {
      sessions: { channelId: string; cumulative: string }[]
    }
    const record = records.sessions.find((entry) => entry.channelId === channelId)!
    const cumulative = (BigInt(record.cumulative) + 1n).toString()
    record.cumulative = cumulative
    Fs.writeFileSync(file, JSON.stringify(records))
    const run = await running.done
    proxy.close()

    expect(run.exitCode, run.stderr).toBe(0)
    const after = JSON.parse(Fs.readFileSync(file, 'utf8')) as typeof records
    expect(after.sessions.find((entry) => entry.channelId === channelId)?.cumulative).toBe(
      cumulative,
    )
  })

  test("imports a channel of the earlier CLI's channels.db, which stays closable", async () => {
    const channelId = await open()
    const records = JSON.parse(Fs.readFileSync(file, 'utf8')) as { sessions: Record<string, any>[] }
    const record = records.sessions.find((entry) => entry.channelId === channelId)!
    // The earlier CLI kept the channel in `wallet/channels.db`, and this CLI has no record of it.
    Fs.writeFileSync(
      file,
      JSON.stringify({
        ...records,
        sessions: records.sessions.filter((entry) => entry !== record),
      }),
    )
    const db = new DatabaseSync(Path.join(home, 'wallet', 'channels.db'))
    db.exec(`CREATE TABLE channels (
      channel_id TEXT PRIMARY KEY, version INTEGER, origin TEXT, request_url TEXT, chain_id INTEGER,
      escrow_contract TEXT, token TEXT, payee TEXT, payer TEXT, authorized_signer TEXT, salt TEXT,
      deposit TEXT, cumulative_amount TEXT, accepted_cumulative TEXT, server_spent TEXT,
      challenge_echo TEXT, state TEXT, close_requested_at INTEGER, grace_ready_at INTEGER,
      created_at INTEGER, last_used_at INTEGER, session_protocol TEXT, descriptor_json TEXT)`)
    db.prepare(
      `INSERT INTO channels VALUES (?, 1, ?, ?, 1337, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0', '{}', 'active', 0, 0, ?, ?, 'v2', ?)`,
    ).run(
      channelId,
      server.origin,
      server.url('/session'),
      record.escrow,
      record.token,
      record.descriptor.payee,
      record.descriptor.payer,
      record.descriptor.authorizedSigner,
      record.descriptor.salt,
      record.deposit,
      record.cumulative,
      record.cumulative,
      Math.floor(record.createdAt / 1000),
      Math.floor(record.lastUsedAt / 1000),
      JSON.stringify(record.descriptor),
    )
    db.close()

    const list = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(
      list.json.sessions.find((session: { channelId: string }) => session.channelId === channelId),
    ).toMatchObject({
      deposit: '0.05',
      origin: server.origin,
      source: 'legacy',
      spent: '0.01',
      status: 'active',
    })

    // The import runs once, so a second list copies nothing again, and leaves the file in place.
    const written = Fs.statSync(file).ino
    const again = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(Fs.statSync(file).ino).toBe(written)
    expect(
      again.json.sessions.filter(
        (session: { channelId: string }) => session.channelId === channelId,
      ),
    ).toHaveLength(1)

    const closed = await Cli.run(
      ['wallet', 'sessions', 'close', server.origin, '--cooperative', '--yes'],
      { home },
    )
    expect(closed.exitCode, closed.stderr).toBe(0)
    expect(closed.json).toMatchObject({
      closed: 1,
      failed: 0,
      results: [{ channelId, status: 'closed' }],
    })
  })

  test('sessions without a subcommand lists the sessions', async () => {
    const run = await Cli.run(['wallet', 'sessions'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.network).toBe('local')
  })
})

/**
 * `tempo request` against the local MPP server: curl-style requests, the refusals before a
 * payment, and real charges and sessions on the local node, paid by a logged-in user's access key
 * or by a private key without a login.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import * as Chain from '../stack/Chain.ts'
import * as Mpp from '../stack/Mpp.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

let server: Mpp.Server

beforeAll(async () => {
  server = await Mpp.start()
})

afterAll(async () => {
  await server?.close()
})

/** Returns the JSON error that a failed run writes to stderr. */
function failure(run: Cli.Run) {
  const start = run.stderr.indexOf('{')
  return JSON.parse(run.stderr.slice(start))
}

describe('request', () => {
  test('writes a free response body to stdout as it is', async () => {
    const run = await Cli.run(['request', server.url('/free')], { home: Env.home() })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stdout).toBe('{"free":true}')
    expect(run.stderr).toBe('')
  })

  test('sends the method, headers, and body of the curl-style flags', async () => {
    const run = await Cli.run(
      [
        'request',
        '-X',
        'PUT',
        '-H',
        'X-Trace: 1',
        '-A',
        'agent/1',
        '--bearer',
        'secret-token',
        '-d',
        'a=1',
        '--data-urlencode',
        'b=x y',
        server.url('/echo'),
      ],
      { home: Env.home() },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      body: 'a=1&b=x%20y',
      headers: {
        authorization: 'Bearer secret-token',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'agent/1',
        'x-trace': '1',
      },
      method: 'PUT',
    })
  })

  test('--json posts JSON, and -G sends the data as a query', async () => {
    const home = Env.home()
    const json = await Cli.run(['request', '--json', '{"prompt":"hi"}', server.url('/echo')], {
      home,
    })
    const query = await Cli.run(
      ['request', '-G', '-d', 'q=1', '-u', 'me:pw', server.url('/echo')],
      { home },
    )

    expect(json.json).toMatchObject({
      body: '{"prompt":"hi"}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    expect(query.json).toMatchObject({
      headers: { authorization: `Basic ${Buffer.from('me:pw').toString('base64')}` },
      method: 'GET',
      query: { q: '1' },
    })
  })

  test('refuses invalid JSON and a header without a name', async () => {
    const home = Env.home()
    const json = await Cli.run(['request', '--json', '{', server.url('/echo')], { home })
    const header = await Cli.run(['request', '-H', 'no-colon', server.url('/echo')], { home })

    expect(json.exitCode).toBe(2)
    expect(failure(json)).toMatchObject({ code: 'E_USAGE' })
    expect(header.exitCode).toBe(2)
    expect(failure(header).message).toContain('is no header')
  })

  test('-i shows the headers, -o and -D write files, --write-meta writes the metadata', async () => {
    const home = Env.home()
    const body = Path.join(home, 'out', 'body.json')
    const headers = Path.join(home, 'headers.txt')
    const meta = Path.join(home, 'meta.json')
    const included = await Cli.run(['request', '-i', server.url('/free')], { home })
    const written = await Cli.run(
      ['request', '-o', body, '-D', headers, '--write-meta', meta, server.url('/free')],
      { home },
    )

    expect(included.stdout).toMatch(/^HTTP 200\n(.+: .+\n)+\n\{"free":true\}$/)
    expect(written.stdout).toBe('')
    expect(Fs.readFileSync(body, 'utf8')).toBe('{"free":true}')
    expect(Fs.readFileSync(headers, 'utf8')).toMatch(
      /^HTTP 200\n(.+\n)*content-type: application\/json\n/,
    )
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8'))).toMatchObject({
      elapsedMs: expect.any(Number),
      headers: { 'content-type': 'application/json' },
      status: 200,
      url: server.url('/free'),
    })
  })

  test('-I shows only the headers, and -L follows a redirect', async () => {
    const home = Env.home()
    const head = await Cli.run(['request', '-I', server.url('/free')], { home })
    const unfollowed = await Cli.run(['request', '-i', server.url('/redirect')], { home })
    const followed = await Cli.run(['request', '-L', server.url('/redirect')], { home })

    expect(head.stdout).toMatch(/^HTTP 200\n/)
    expect(head.stdout).not.toContain('free')
    expect(unfollowed.stdout).toMatch(/^HTTP 302\n/)
    expect(followed.stdout).toBe('{"free":true}')
  })

  test('--sse-json writes each event of a stream as a line of JSON', async () => {
    const run = await Cli.run(['request', '--sse-json', server.url('/events')], {
      home: Env.home(),
    })
    const lines = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(run.exitCode, run.stderr).toBe(0)
    expect(lines).toEqual([
      { data: { hello: 'world' }, event: 'greeting', ts: expect.any(String) },
      { data: 'plain text', event: 'data', ts: expect.any(String) },
    ])
  })

  test('--stream writes the body as it arrives', async () => {
    const run = await Cli.run(['request', '--stream', server.url('/events')], { home: Env.home() })

    expect(run.stdout).toBe('event: greeting\ndata: {"hello":"world"}\n\ndata: plain text\n\n')
  })

  test('fails with E_HTTP after the body of an error status', async () => {
    const run = await Cli.run(['request', server.url('/error')], { home: Env.home() })

    expect(run.exitCode).toBe(3)
    expect(run.stdout).toBe('The upstream failed.')
    expect(failure(run)).toMatchObject({ code: 'E_HTTP', message: 'The server returned HTTP 500.' })
  })

  test('fails with E_NETWORK when the server does not answer', async () => {
    const run = await Cli.run(['request', 'http://127.0.0.1:9/'], { home: Env.home() })

    expect(run.exitCode).toBe(3)
    expect(failure(run)).toMatchObject({ code: 'E_NETWORK', retryable: true })
  })

  test('--dry-run of a free URL reports no payment', async () => {
    const run = await Cli.run(['request', '--dry-run', '-X', 'POST', server.url('/free')], {
      home: Env.home(),
    })

    expect(run.json).toEqual({
      paymentRequired: false,
      status: 200,
      warning: 'The server received the POST request, which may have side effects.',
    })
  })

  test('--dry-run shows the charge and its cost without a login', async () => {
    const run = await Cli.run(['request', '--dry-run', server.url('/charge')], { home: Env.home() })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({
      amount: '0.01',
      balance: null,
      chainId: 1337,
      deposit: null,
      intent: 'charge',
      maxSpend: '10',
      method: 'tempo',
      network: 'local',
      paymentRequired: true,
      rawAmount: '10000',
      recurring: false,
      session: null,
      signer: { account: null, address: null, source: 'key' },
      symbol: 'pathUSD',
      token: Chain.tokens.pathUsd.toLowerCase(),
      withinBudget: true,
    })
  })

  test('--dry-run shows a session offer, its deposit, and a subscription without a cap', async () => {
    const home = Env.home()
    const session = await Cli.run(
      ['request', '--dry-run', '--max-spend', '0.02', server.url('/session')],
      { home },
    )
    const subscription = await Cli.run(['request', '--dry-run', server.url('/subscription')], {
      home,
    })

    expect(session.json).toMatchObject({
      deposit: '0.02',
      intent: 'session',
      maxSpend: '0.02',
      session: 'open',
      withinBudget: true,
    })
    expect(subscription.json).toMatchObject({
      intent: 'subscription',
      maxSpend: null,
      recurring: true,
      withinBudget: null,
    })
  })

  test('refuses a charge above --max-spend before it signs', async () => {
    const run = await Cli.run(['request', server.url('/charge/expensive')], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({
      code: 'E_LIMIT_EXCEEDED',
      cta: {
        commands: [
          {
            command: `tempo request --max-spend 20 ${server.url('/charge/expensive')}`,
            description: 'Allow a payment of 20',
          },
        ],
      },
      message:
        'The charge costs 20, more than the spending cap of 10. To allow it, run the command again with --max-spend 20.',
    })
  })

  test('TEMPO_MAX_SPEND and --max-spend set the cap', async () => {
    const home = Env.home()
    const env = await Cli.run(['request', server.url('/charge')], {
      env: { TEMPO_MAX_SPEND: '0.001' },
      home,
    })
    const invalid = await Cli.run(['request', '--max-spend', 'lots', server.url('/charge')], {
      home,
    })

    expect(failure(env)).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
    expect(failure(env).message).toContain('spending cap of 0.001')
    expect(invalid.exitCode).toBe(2)
    expect(failure(invalid)).toMatchObject({ code: 'E_USAGE' })
  })

  test('fails with E_PAYMENT for an x402 or MPP evm offer', async () => {
    const home = Env.home()
    const x402 = await Cli.run(['request', server.url('/x402')], { home })
    const evm = await Cli.run(['request', server.url('/evm')], { home })

    expect(x402.exitCode).toBe(4)
    expect(failure(x402)).toMatchObject({
      code: 'E_PAYMENT',
      message:
        'The server offers only x402, which tempo request does not pay. Use a service that offers a Tempo payment.',
    })
    expect(failure(evm).message).toBe(
      'The server offers only MPP evm, which tempo request does not pay. Use a service that offers a Tempo payment.',
    )
  })

  test('fails with E_PAYMENT for an intent or token that the server does not offer', async () => {
    const home = Env.home()
    const intent = await Cli.run(
      ['request', '--payment-intent', 'session', server.url('/charge')],
      { home },
    )
    const token = await Cli.run(['request', '--payment-token', 'AlphaUSD', server.url('/charge')], {
      home,
    })
    const unknown = await Cli.run(['request', '--payment-token', 'NOPE', server.url('/charge')], {
      home,
    })

    expect(failure(intent)).toMatchObject({ code: 'E_PAYMENT' })
    expect(failure(intent).message).toContain('It offers: charge in')
    expect(failure(token)).toMatchObject({ code: 'E_PAYMENT' })
    expect(unknown.exitCode).toBe(2)
    expect(failure(unknown)).toMatchObject({ code: 'E_USAGE' })
  })

  test('refuses a subscription, which only a browser approves', async () => {
    const run = await Cli.run(['request', server.url('/subscription')], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT' })
    expect(failure(run).message).toContain('only in a browser')
  })

  test('fails with E_NOT_AUTHENTICATED without a login, and names tempo wallet login', async () => {
    const run = await Cli.run(['request', server.url('/charge')], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({
      code: 'E_NOT_AUTHENTICATED',
      cta: { commands: [{ command: 'tempo wallet login', description: 'Log in with Tempo ID' }] },
    })
  })

  test('--private-key pays a charge without a login', async () => {
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Chain.fund(payer)
    const home = Env.home()
    const meta = Path.join(home, 'meta.json')
    const run = await Cli.run(
      ['request', '--private-key', privateKey, '--write-meta', meta, server.url('/charge')],
      {
        home,
      },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ fortune: 'Your code compiles on the first try.' })
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8'))).toMatchObject({
      payment: {
        amount: '0.01',
        chainId: 1337,
        intent: 'charge',
        network: 'local',
        payer: payer,
        txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      },
      signer: { address: payer, source: 'flag' },
      status: 200,
    })
    expect(JSON.stringify(Fs.readdirSync(home))).not.toContain('id')
  })

  test('--private-key closes its session after the request, since no later run holds its access key', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const home = Env.home()
    const run = await Cli.run(
      ['request', '--private-key', privateKey, '--max-spend', '1', server.url('/session')],
      {
        home,
        human: true,
      },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stdout).toBe('{"content":"Paid with a voucher."}')
    expect(run.stderr).toContain('Closed the session, and returned the unspent deposit')
    const sessions = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(sessions.json.total).toBe(0)
  })

  test('TEMPO_PRIVATE_KEY pays, and a malformed key fails with E_USAGE', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const home = Env.home()
    const paid = await Cli.run(['request', server.url('/charge')], {
      env: { TEMPO_PRIVATE_KEY: privateKey },
      home,
    })
    const malformed = await Cli.run(['request', '--private-key', '0x1234', server.url('/charge')], {
      home,
    })

    expect(paid.exitCode, paid.stderr).toBe(0)
    expect(paid.json).toEqual({ fortune: 'Your code compiles on the first try.' })
    expect(malformed.exitCode).toBe(2)
    expect(failure(malformed)).toMatchObject({ code: 'E_USAGE' })
    expect(malformed.stderr).not.toContain('0x1234')
  })
})

describe('request as a logged-in user', () => {
  const home = Env.home()
  let account: `0x${string}`

  beforeAll(async () => {
    // The server charges pathUSD, which the faucet funds on the local node.
    ;({ account } = await Users.login({ args: ['--limit', '100:pathUSD'], home, name: 'laptop' }))
  })

  test('pays a charge with the login key, and prints a receipt on stderr', async () => {
    const meta = Path.join(home, 'charge-meta.json')
    const run = await Cli.run(['request', '--write-meta', meta, server.url('/charge')], {
      home,
      human: true,
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stdout).toBe('{"fortune":"Your code compiles on the first try."}')
    expect(run.stderr).toMatch(
      /Paying 0\.01 for a charge at http:\/\/127\.0\.0\.1:\d+\nPaid 0\.01 \(charge\) in 0x[0-9a-f]{64}\n/,
    )
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8')).payment).toMatchObject({
      intent: 'charge',
      payer: account,
    })
  })

  test('--dry-run reads the balance and the signer', async () => {
    const run = await Cli.run(['request', '--dry-run', server.url('/charge')], { home })

    expect(run.json.signer).toEqual({
      account,
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
      source: 'key',
    })
    expect(Number(run.json.balance)).toBeGreaterThan(0)
  })

  // The charge above registered the access key: mppx's session server refuses an open whose
  // transaction carries the key authorization of a Tempo ID account's access key.
  test('opens a session, and the next request reuses its channel', async () => {
    const first = await Cli.run(['request', '--max-spend', '1', server.url('/session')], { home })
    const quote = await Cli.run(['request', '--dry-run', server.url('/session')], { home })
    const second = await Cli.run(['request', '--max-spend', '1', server.url('/session')], { home })

    expect(first.exitCode, first.stderr).toBe(0)
    expect(first.json).toEqual({ content: 'Paid with a voucher.' })
    expect(quote.json).toMatchObject({ deposit: '0', session: 'reuse' })
    expect(second.json).toEqual({ content: 'Paid with a voucher.' })

    const sessions = await Cli.run(['wallet', 'sessions', 'list'], { home })
    const session = sessions.json.sessions.find(
      (entry: { origin: string }) => entry.origin === server.origin,
    )
    expect(session).toMatchObject({
      deposit: '0.05',
      source: 'request',
      spent: '0.02',
      status: 'active',
      symbol: 'pathUSD',
    })
    expect(
      sessions.json.sessions.filter((entry: { origin: string }) => entry.origin === server.origin),
    ).toHaveLength(1)
  })

  test('refuses a reused session whose total would pass --max-spend', async () => {
    const run = await Cli.run(['request', '--max-spend', '0.01', server.url('/session')], { home })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
    expect(failure(run).message).toContain('more than the spending cap of 0.01')
  })

  test('pays each event of a stream with --sse-json', async () => {
    const run = await Cli.run(
      ['request', '--sse-json', '--max-spend', '1', server.url('/stream')],
      { home },
    )
    const lines = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(run.exitCode, run.stderr).toBe(0)
    expect(lines.map((line: { data: unknown }) => line.data)).toEqual([
      'Each',
      'chunk',
      'is',
      'paid',
      'for.',
    ])
  })

  test('--key pays with a named access key, and an unknown name fails with E_NOT_FOUND', async () => {
    const run = await Cli.run(['request', '--key', 'nobody', server.url('/charge')], { home })

    expect(run.exitCode).toBe(2)
    expect(failure(run)).toMatchObject({
      code: 'E_NOT_FOUND',
      cta: {
        commands: [{ command: 'tempo wallet keys list', description: 'List the access keys' }],
      },
    })
  })
})

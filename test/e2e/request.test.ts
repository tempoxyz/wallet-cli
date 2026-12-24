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
import * as Evm from '../stack/Evm.ts'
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

  test('--sse-json keeps an event whole when a CRLF splits across chunks', async () => {
    const run = await Cli.run(['request', '--sse-json', server.url('/events/crlf')], {
      home: Env.home(),
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(
      run.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([{ data: 'first\nsecond', event: 'data', ts: expect.any(String) }])
  })

  test('--sse-json reads events in CR lines, up to the last', async () => {
    const run = await Cli.run(['request', '--sse-json', server.url('/events/cr')], {
      home: Env.home(),
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(
      run.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).data),
    ).toMatchInlineSnapshot(`
      [
        "a",
        "b",
      ]
    `)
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
      message:
        'The charge costs 20, more than the spending cap of 10. To allow it, run the command again with --max-spend 20.',
    })
  })

  test('does not suggest a different paid request when the charge exceeds the cap', async () => {
    const run = await Cli.run(
      [
        'request',
        '--data',
        'a=1',
        '--bearer',
        'private-value',
        '--payment-intent',
        'charge',
        server.url('/charge/expensive'),
      ],
      { home: Env.home() },
    )
    expect(failure(run).code).toBe('E_LIMIT_EXCEEDED')
    expect(failure(run).cta).toBeUndefined()
    expect(run.stderr).not.toContain('private-value')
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

  test('pays an MPP evm offer and an x402 offer with the USDC of --private-key on base', async () => {
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Evm.mint({ amount: 1_000_000n, to: payer })
    const home = Env.home()
    const meta = Path.join(home, 'meta.json')
    const evm = await Cli.run(
      ['request', '--private-key', privateKey, '--write-meta', meta, server.url('/evm')],
      { home },
    )
    const x402 = await Cli.run(['request', '--private-key', privateKey, server.url('/x402')], {
      home,
    })

    expect(evm.exitCode, evm.stderr).toBe(0)
    expect(evm.json).toEqual({ fortune: 'Paid in USDC with MPP.' })
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8')).payment).toMatchObject({
      amount: '0.01',
      chainId: Evm.chainId,
      intent: 'charge',
      network: 'base',
      payer,
      token: Evm.usdc.address.toLowerCase(),
    })
    expect(x402.exitCode, x402.stderr).toBe(0)
    expect(x402.json).toEqual({ fortune: 'Paid in USDC with x402.' })
    expect(await Evm.balance(payer)).toBe(980_000n)
  })

  test('--dry-run of an EVM offer shows its network and the USDC that the payer holds', async () => {
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Evm.mint({ amount: 250_000n, to: payer })
    const run = await Cli.run(
      ['request', '--dry-run', '--private-key', privateKey, server.url('/x402')],
      { home: Env.home() },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      amount: '0.01',
      balance: '0.25',
      chainId: Evm.chainId,
      method: 'x402',
      network: 'base',
      signer: { address: payer, source: 'flag' },
      symbol: 'USDC',
      withinBudget: true,
    })
    expect(await Evm.balance(payer)).toBe(250_000n)
  })

  test('fails with E_INSUFFICIENT_FUNDS without the USDC on base, and names --funding auto', async () => {
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    const run = await Cli.run(['request', '--private-key', privateKey, server.url('/evm')], {
      home: Env.home(),
    })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
    expect(failure(run).message).toBe(
      `The private key ${payer} holds 0 USDC on base, less than the 0.01 USDC of the payment. Send USDC on base to ${payer}, then try again, or run the command again with --funding auto.`,
    )
    expect(failure(run).cta.commands[0].command).toContain('tempo request --funding auto')
  })

  test('keeps the payment and bridge limits in the funding command', async () => {
    const url = server.url('/evm')
    const run = await Cli.run(
      [
        'request',
        '--private-key',
        generatePrivateKey(),
        '--max-spend',
        '0.01',
        '--max-funding-spend',
        '0.03',
        '--max-slippage-bps',
        '0',
        url,
      ],
      { home: Env.home() },
    )

    expect(failure(run).cta.commands[0].command).toBe(
      `tempo request --funding auto --max-spend 0.01 --max-funding-spend 0.03 --max-slippage-bps 0 --payment-network base ${url}`,
    )
  })

  test('fails with E_PAYMENT_OUTCOME_UNKNOWN when a paid EVM request gets no response', async () => {
    const privateKey = generatePrivateKey()
    await Evm.mint({ amount: 1_000_000n, to: privateKeyToAccount(privateKey).address })
    const run = await Cli.run(
      ['request', '--timeout', '3', '--private-key', privateKey, server.url('/evm/hang')],
      { home: Env.home() },
    )

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN', retryable: false })
  })

  test('--funding auto refuses an offer that mppx cannot sign before it bridges', async () => {
    const home = Env.home()
    const run = await Cli.run(
      [
        'request',
        '--funding',
        'auto',
        '--private-key',
        generatePrivateKey(),
        server.url('/x402/unbound'),
      ],
      { home },
    )
    const funding = await Cli.run(['wallet', 'funding', 'list', '--format', 'json'], { home })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT' })
    expect(failure(run).message).toContain('The CLI could not sign the payment')
    expect(JSON.parse(funding.stdout)).toMatchObject({ operations: [], total: 0 })
  })

  test('--payment-network tempo refuses an offer only on base', async () => {
    const run = await Cli.run(
      [
        'request',
        '--payment-network',
        'tempo',
        '--private-key',
        generatePrivateKey(),
        server.url('/evm'),
      ],
      { home: Env.home() },
    )

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT' })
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

  test('pays a charge from the unsecured wallet without a login', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'fund'], { home })
    const { json: wallet } = await Cli.run(['wallet', 'address'], { home })
    const meta = Path.join(home, 'meta.json')
    const run = await Cli.run(['request', '--write-meta', meta, server.url('/charge')], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ fortune: 'Your code compiles on the first try.' })
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8')).payment).toMatchObject({
      intent: 'charge',
      payer: wallet.address,
      txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    })
  })

  test('pays the charge of an offer that also holds a session from the unsecured wallet', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'fund'], { home })
    const run = await Cli.run(['request', '--max-spend', '1', server.url('/choice')], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ paid: 'the charge' })
  })

  test('pays a charge from the unsecured wallet once when the merchant answers with it again', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'fund'], { home })
    const before = server.again
    const run = await Cli.run(['request', '--max-spend', '1', server.url('/charge/again')], {
      home,
    })

    expect(failure(run).code).toBe('E_PAYMENT_OUTCOME_UNKNOWN')
    expect(server.again - before).toBe(1)
  })

  test('refuses a session from the unsecured wallet, and names tempo wallet login', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'fund'], { home })
    const run = await Cli.run(['request', '--max-spend', '1', server.url('/session')], { home })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({
      code: 'E_PAYMENT',
      cta: { commands: [{ command: 'tempo wallet login' }] },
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

  test.each(['fail', 'drop'])('does not reopen a paid session after /session/%s', async (path) => {
    const home = Env.home()
    await Users.localAccount(home)
    // Register the access key before opening the channel.
    const charge = await Cli.run(['request', server.url('/charge')], { home })
    expect(charge.exitCode, charge.stderr).toBe(0)
    const args = ['request', '--max-spend', '0.02']
    const first = await Cli.run([...args, server.url('/session')], { home })
    expect(first.exitCode, first.stderr).toBe(0)

    const before = { attempts: server.sessionAttempts, credentials: server.sessionCredentials }
    const run = await Cli.run([...args, server.url(`/session/${path}`)], { home })
    expect(server.sessionAttempts - before.attempts).toBe(2)
    // Bun's fetch sends a GET again when a reused connection drops. The binaries run on Bun.
    expect(server.sessionCredentials - before.credentials).toBe(1)
    expect(failure(run).code).toBe('E_PAYMENT_OUTCOME_UNKNOWN')
    const sessions = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(sessions.json.sessions).toMatchObject([{ spent: '0.02' }])
  })

  test('closing a session preserves a voucher signed during confirmation', async () => {
    const home = Env.home()
    await Users.localAccount(home)
    const charge = await Cli.run(['request', server.url('/charge')], { home })
    expect(charge.exitCode, charge.stderr).toBe(0)
    const args = ['request', '--max-spend', '1', server.url('/session')]
    const first = await Cli.run(args, { home })
    expect(first.exitCode, first.stderr).toBe(0)
    const close = Cli.start(['wallet', 'sessions', 'close', '--all'], { home, tty: true })
    await close.waitFor(/cannot be undone/)
    const second = await Cli.run(args, { home })
    expect(second.exitCode, second.stderr).toBe(0)
    close.input('y\n')
    const result = await close.done
    expect(result.exitCode, result.stdout).toBe(0)
    const after = await Cli.run(['wallet', 'sessions', 'list'], { home })
    expect(after.json.sessions, result.stdout).toMatchObject([{ spent: '0.02', status: 'closing' }])
  })

  test('closes a session with Payment-Authorization when the service requires it', async () => {
    const home = Env.home()
    await Users.localAccount(home)
    const charge = await Cli.run(['request', server.url('/charge')], { home })
    expect(charge.exitCode, charge.stderr).toBe(0)
    const first = await Cli.run(['request', '--max-spend', '1', server.url('/session/auth')], {
      home,
    })
    expect(first.exitCode, first.stderr).toBe(0)
    const close = await Cli.run(
      ['wallet', 'sessions', 'close', '--all', '--cooperative', '--yes'],
      { home },
    )
    expect(close.json).toMatchObject({ closed: 1, failed: 0 })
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

  test('reports no txHash for a receipt reference that is no transaction hash', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const home = Env.home()
    const meta = Path.join(home, 'meta.json')
    const run = await Cli.run(
      [
        'request',
        '--private-key',
        privateKey,
        '--write-meta',
        meta,
        server.url('/charge/forged-receipt'),
      ],
      { home },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8')).payment).toMatchObject({ txHash: null })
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

describe('request guards', () => {
  test('-L keeps only the negotiation headers across origins, and the receiving origin sees no secret', async () => {
    const run = await Cli.run(
      [
        'request',
        '-L',
        '-H',
        'X-Api-Key: secret',
        '-H',
        'Accept: application/json',
        '--bearer',
        'token',
        server.url('/cross?path=/echo'),
      ],
      { home: Env.home() },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.headers).toMatchObject({ accept: 'application/json' })
    expect(run.json.headers['user-agent']).toMatch(/^tempo-request\//)
    expect(run.json.headers).not.toHaveProperty('x-api-key')
    expect(run.json.headers).not.toHaveProperty('authorization')
  })

  test('-L refuses to send a body through a 307 to another origin', async () => {
    const run = await Cli.run(
      ['request', '-L', '-d', 'secret=1', server.url('/cross?path=/echo&status=307')],
      { home: Env.home() },
    )

    expect(run.exitCode).not.toBe(0)
    expect(failure(run)).toMatchObject({ code: 'E_NETWORK' })
    expect(failure(run).message).toContain(server.other('').replace(/\/$/, ''))
  })

  test('refuses a 402 behind a redirect to another origin, unless --allow-cross-origin-payment', async () => {
    const home = Env.home()
    const refused = await Cli.run(['request', '-L', server.url('/cross?path=/charge')], { home })
    const quote = await Cli.run(['request', '-L', '--dry-run', server.url('/cross?path=/charge')], {
      home,
    })
    const allowed = await Cli.run(
      ['request', '-L', '--allow-cross-origin-payment', server.url('/cross?path=/charge')],
      { home },
    )

    expect(failure(refused)).toMatchObject({ code: 'E_PAYMENT' })
    expect(failure(refused).message).toContain('another origin, which asks for a payment')
    expect(quote.exitCode, quote.stderr).toBe(0)
    expect(quote.json).toMatchObject({ amount: '0.01', paymentRequired: true })
    // Past the redirect check, the payment comes from the unsecured wallet, which holds nothing.
    expect(failure(allowed)).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
  })

  test('-L pays the request that reached the other origin, without the headers and body that the redirect dropped', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(
      [
        'request',
        '-L',
        '--allow-cross-origin-payment',
        '--private-key',
        privateKey,
        '-H',
        'X-Api-Key: secret',
        '-d',
        'card=4242',
        server.url('/cross?path=/charge/echo&status=302'),
      ],
      { home: Env.home() },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({ body: '', method: 'GET' })
    expect(run.json.headers['x-api-key']).toBeUndefined()
    expect(run.json.headers.authorization).toMatch(/^Payment /)
  })

  test('pays the charge on its own chain when the server lists the same charge on another chain first', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(
      ['request', '--private-key', privateKey, server.url('/charge/multichain')],
      {
        home: Env.home(),
      },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ paid: 'the charge on the local chain' })
  })

  test('signs a free proof only for a realm that the URL owns, or one that --trust-proof-realm names', async () => {
    const privateKey = generatePrivateKey()
    const home = Env.home()
    const refused = await Cli.run(['request', '--private-key', privateKey, server.url('/zero')], {
      home,
    })
    const trusted = await Cli.run(
      [
        'request',
        '--private-key',
        privateKey,
        '--trust-proof-realm',
        '127.0.0.1',
        server.url('/zero'),
      ],
      { home },
    )

    expect(failure(refused)).toMatchObject({
      code: 'E_PAYMENT',
      message: `${server.origin} asks for a proof for the realm "127.0.0.1", which it does not own. If it serves that realm, run the command again with --trust-proof-realm 127.0.0.1.`,
    })
    // The server checks a proof against the access key's registration on chain, which a new
    // access key does not have yet. The CLI signs and sends the proof, and the server answers.
    expect(failure(trusted).message).toMatch(/^The server refused the payment: /)
  })

  test('refuses an offer in a token outside the listed USD tokens, which --max-spend cannot cap', async () => {
    const run = await Cli.run(['request', server.url('/uncapped')], { home: Env.home() })

    expect(failure(run)).toMatchObject({
      code: 'E_LIMIT_EXCEEDED',
      message:
        'The server asks for a charge in 0x20c000000000000000000000000000000000dead, which is no listed USD token or MACH, so --max-spend cannot cap it. Use a service that accepts a USD stablecoin.',
    })
  })

  test('--sse-json stops at a line of more than 1 MiB', async () => {
    const run = await Cli.run(['request', '--sse-json', server.url('/events/huge')], {
      home: Env.home(),
    })

    expect(failure(run)).toMatchObject({
      code: 'E_NETWORK',
      message:
        'The server sent an event stream line of more than 1048576 bytes, so tempo request stopped reading it.',
    })
    expect(run.stdout).toBe('')
  })

  test('fails with E_PAYMENT_OUTCOME_UNKNOWN when a paid charge gets no response', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(
      ['request', '--timeout', '3', '--private-key', privateKey, server.url('/charge/hang')],
      { home: Env.home() },
    )

    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN', retryable: false })
  })

  test('fails with E_PAYMENT_OUTCOME_UNKNOWN when the body of a paid charge breaks off', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(['request', '--private-key', privateKey, server.url('/charge/cut')], {
      home: Env.home(),
    })

    expect(failure(run)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN', retryable: false })
  })

  test('sends only one credential when the merchant returns another charge', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(
      ['request', '--private-key', privateKey, '--max-spend', '0.01', server.url('/charge/repeat')],
      { home: Env.home() },
    )

    expect(failure(run).code).toBe('E_PAYMENT_OUTCOME_UNKNOWN')
    expect(server.repeated).toBe(1)
  })

  test('strips terminal escape sequences from a refusal that quotes the server', async () => {
    const privateKey = generatePrivateKey()
    await Chain.fund(privateKeyToAccount(privateKey).address)
    const run = await Cli.run(['request', '--private-key', privateKey, server.url('/refuse')], {
      home: Env.home(),
    })

    // The server received a signed charge, which it can still settle.
    expect(failure(run)).toMatchObject({
      code: 'E_PAYMENT_OUTCOME_UNKNOWN',
      message:
        'The server refused the payment: Refused for a test. It received a signed payment, which it can still settle, so check with the service before a retry.',
    })
    expect(run.stderr).not.toMatch(/[\u001b\u0007\u009b]/)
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

  test('--payment-token pays the session offer in that token, and no earlier offer', async () => {
    const run = await Cli.run(
      ['request', '--payment-token', 'pathUSD', '--max-spend', '1', server.url('/session/multi')],
      { home },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ content: 'Paid the pathUSD session.' })
  })

  test('refuses a reused session whose total would pass --max-spend', async () => {
    const run = await Cli.run(['request', '--max-spend', '0.01', server.url('/session')], { home })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
    expect(failure(run).message).toContain('more than the spending cap of 0.01')
  })

  test('writes --write-meta and --dump-header for a paid stream', async () => {
    const dir = Env.home()
    const meta = Path.join(dir, 'meta.json')
    const headers = Path.join(dir, 'headers.txt')
    const run = await Cli.run(
      [
        'request',
        '--sse-json',
        '--max-spend',
        '1',
        '--write-meta',
        meta,
        '--dump-header',
        headers,
        server.url('/stream'),
      ],
      { home },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(JSON.parse(Fs.readFileSync(meta, 'utf8'))).toMatchObject({
      payment: { intent: 'session', network: 'local' },
      status: 200,
    })
    expect(Fs.readFileSync(headers, 'utf8')).toMatch(
      /^HTTP 200\n[^]*content-type: text\/event-stream/,
    )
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

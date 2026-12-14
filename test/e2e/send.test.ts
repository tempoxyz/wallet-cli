/**
 * `tempo wallet send` against the local node: transfers with and without a memo, the preview of
 * `--dry-run`, the confirmation, `--idempotency-key`, and each refusal a user can reach.
 * @module
 */
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Path from 'node:path'
import { Readable } from 'node:stream'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const recipient = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'
const limits = ['--limit', '50:pathUSD', '--limit', '50:alphaUSD']

/** Returns `account`'s balance of `token` as `balance` shows it. */
async function balance(home: string, token: string) {
  const run = await Cli.run(['wallet', 'balance', '--token', token], { home })
  return run.json.balances[0].amount as string
}

/**
 * Sends with an idempotency key through an RPC proxy that drops the traffic after the send, and
 * checks that the CLI keeps the claim of the key, so a retry sends nothing.
 */
async function unconfirmed(home: string) {
  const args = [
    'wallet',
    'send',
    '0.25',
    'pathUSD',
    recipient,
    '--idempotency-key',
    'invoice',
    '--yes',
  ]
  // The real node receives the transaction. Drop confirmation traffic after the send.
  const rpc = Env.stack()!.TEMPO_RPC_URL!
  let submitted = false
  const proxy = Http.createServer(async (request, response) => {
    const body = await new Response(Readable.toWeb(request) as ReadableStream).json()
    if (submitted) {
      response.destroy()
      return
    }
    const sending = body.method === 'eth_sendRawTransactionSync'
    if (sending) body.params[1] = 1
    const answer = await fetch(rpc, {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    const reply = await answer.json()
    if (sending && (reply.result || reply.error?.code === 4)) {
      submitted = true
      if (reply.result) {
        response.destroy()
        return
      }
    }
    response.writeHead(answer.status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(reply))
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = proxy.address() as AddressInfo
    const failed = await Cli.run(args, {
      env: { TEMPO_RPC_URL: `http://127.0.0.1:${port}` },
      home,
    })
    expect(submitted, failed.stdout).toBe(true)
    expect(failed.json).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })
    const retry = await Cli.run(args, { home })
    expect(retry.json).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })
  } finally {
    proxy.close()
  }
}

describe('send input', () => {
  test.each([
    ['0.00', recipient, 'The amount is zero.'],
    ['1', '0x70997970c51812dc3A010C7d01b50e0d17dc79C8', 'The recipient checksum is incorrect.'],
  ])('rejects %s to %s before claiming the transfer', async (amount, to, message) => {
    const home = Env.home()
    const run = await Cli.run(
      ['wallet', 'send', amount, 'pathUSD', to, '--idempotency-key', 'invoice', '--yes'],
      { home },
    )
    expect(run.json).toMatchObject({ code: 'E_USAGE', message: expect.stringContaining(message) })
    expect(Fs.existsSync(Path.join(home, 'idempotency'))).toBe(false)
  })

  test('accepts uppercase recipient digits without a checksum', async () => {
    const home = Env.home()
    await Users.localAccount(home)
    const to = '0x70997970C51812DC3A010C7D01B50E0D17DC79C8'
    const run = await Cli.run(['wallet', 'send', '1', 'pathUSD', to, '--dry-run'], { home })
    expect(run.exitCode, run.stderr).toBe(0)
    expect(JSON.stringify(run.json)).toContain(recipient)
  })

  test('keeps a claim when the signing client cannot confirm the transfer', async () => {
    const home = Env.home()
    await Users.localAccount(home)
    await unconfirmed(home)
  })

  test("keeps a claim when the unsecured wallet's client cannot confirm the transfer", async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'fund'], { home })
    await unconfirmed(home)
  })
})

describe('send', () => {
  let home: string
  let account: `0x${string}`

  beforeAll(async () => {
    home = Env.home()
    ;({ account } = await Users.login({ args: limits, home }))
  })

  test('sends a transfer with --yes, and returns its receipt', async () => {
    const before = await Cli.run(['wallet', 'balance', '--token', 'alphaUSD'], { home: Env.home() })
    expect(before.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })

    const run = await Cli.run(['wallet', 'send', '1.25', 'alphaUSD', recipient, '--yes'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchInlineSnapshot(
      {
        cta: {
          commands: [
            {
              command: expect.stringMatching(
                /^tempo wallet tx status 0x[0-9a-f]{64} --network local$/,
              ),
              description: 'Show the transaction',
            },
            { command: 'tempo wallet balance --network local', description: 'Show the balances' },
          ],
          description: 'Suggested commands:',
        },
        from: expect.stringMatching(/^0x[0-9a-f]{40}$/),
        hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      },
      `
      {
        "amount": "1.25",
        "cta": {
          "commands": [
            {
              "command": StringMatching /\\^tempo wallet tx status 0x\\[0-9a-f\\]\\{64\\} --network local\\$/,
              "description": "Show the transaction",
            },
            {
              "command": "tempo wallet balance --network local",
              "description": "Show the balances",
            },
          ],
          "description": "Suggested commands:",
        },
        "dryRun": false,
        "from": StringMatching /\\^0x\\[0-9a-f\\]\\{40\\}\\$/,
        "hash": StringMatching /\\^0x\\[0-9a-f\\]\\{64\\}\\$/,
        "idempotentReplay": false,
        "memo": null,
        "network": "local",
        "status": "success",
        "symbol": "alphaUSD",
        "to": "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
        "token": "0x20c0000000000000000000000000000000000001",
        "url": null,
      }
    `,
    )
    expect(run.json.from).toBe(account.toLowerCase())
    const status = await Cli.run(['wallet', 'tx', 'status', run.json.hash], { home })
    expect(status.json).toMatchObject({
      hash: run.json.hash,
      status: 'success',
      to: run.json.token,
    })
  })

  test('sends a text memo as bytes32', async () => {
    const run = await Cli.run(
      ['wallet', 'send', '0.5', 'pathUSD', recipient, '--memo', 'invoice-42', '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      memo: '0x696e766f6963652d343200000000000000000000000000000000000000000000',
      status: 'success',
      symbol: 'pathUSD',
    })
  })

  test('--dry-run previews the balance and the fee, and sends nothing', async () => {
    const before = await balance(home, 'pathUSD')
    const run = await Cli.run(['wallet', 'send', '2', 'pathUSD', recipient, '--dry-run'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      amount: '2',
      balance: before,
      dryRun: true,
      feeToken: expect.stringMatching(/^0x[0-9a-f]{40}$/),
      hash: null,
      status: 'dry_run',
      sufficient: true,
    })
    expect(run.json.fee).toMatch(/^\d+(\.\d+)?$/)
    expect(await balance(home, 'pathUSD')).toBe(before)
  })

  test('--dry-run suggests the reviewed send with its network, its access key, and quoted input', async () => {
    const run = await Cli.run(
      [
        'wallet',
        'send',
        '2',
        'pathUSD',
        recipient,
        '--idempotency-key',
        'a b;c',
        '--key',
        'laptop',
        '--dry-run',
      ],
      { home },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.cta.commands[0].command).toBe(
      `tempo wallet send 2 0x20c0000000000000000000000000000000000000 ${recipient} --fee-token ${run.json.feeToken} --idempotency-key 'a b;c' --key laptop --yes --network local`,
    )
  })

  test('--dry-run reports a balance below the amount', async () => {
    const run = await Cli.run(['wallet', 'send', '100000000', 'pathUSD', recipient, '--dry-run'], {
      home,
    })

    expect(run.json).toMatchObject({ status: 'dry_run', sufficient: false })
  })

  test('--fee-token pays the fee in another token', async () => {
    const before = Number(await balance(home, 'alphaUSD'))
    const run = await Cli.run(
      ['wallet', 'send', '0.1', 'alphaUSD', recipient, '--fee-token', 'pathUSD', '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(0)
    const status = await Cli.run(['wallet', 'tx', 'status', run.json.hash], { home })
    expect(status.json.feeToken).toBe('0x20c0000000000000000000000000000000000000')
    // The fee comes out of pathUSD, so alphaUSD drops by the amount alone.
    expect(Number(await balance(home, 'alphaUSD'))).toBeCloseTo(before - 0.1, 6)
  })

  test('--idempotency-key sends once, and a retry returns the recorded result', async () => {
    const key = `pay-${crypto.randomUUID()}`
    const args = [
      'wallet',
      'send',
      '0.75',
      'alphaUSD',
      recipient,
      '--idempotency-key',
      key,
      '--yes',
    ]
    const first = await Cli.run(args, { home })
    const after = await balance(home, 'alphaUSD')
    const second = await Cli.run(args, { home })

    expect(first.json).toMatchObject({ idempotentReplay: false, status: 'success' })
    expect(second.exitCode).toBe(0)
    expect(second.json).toEqual({ ...first.json, idempotentReplay: true })
    expect(await balance(home, 'alphaUSD')).toBe(after)

    const other = await Cli.run(
      ['wallet', 'send', '0.8', 'alphaUSD', recipient, '--idempotency-key', key, '--yes'],
      { home },
    )
    expect(other.exitCode).toBe(2)
    expect(other.json).toMatchObject({ code: 'E_USAGE' })
    expect(other.json.message).toMatch(/different amount/)
  })

  test('two runs with one key send once, while an expired record of the key awaits pruning', async () => {
    const key = `race-${crypto.randomUUID()}`
    const dir = Path.join(home, 'idempotency')
    Fs.mkdirSync(dir, { recursive: true })
    // A record older than 30 days, which each run prunes before it claims the key.
    for (const from of [account, account.toLowerCase()]) {
      const id = Crypto.createHash('sha256')
        .update(JSON.stringify([1337, from, key]))
        .digest('hex')
      const file = Path.join(dir, `${id}.json`)
      Fs.writeFileSync(file, '{}')
      const old = new Date(Date.now() - 31 * 86_400_000)
      Fs.utimesSync(file, old, old)
    }
    const before = Number(await balance(home, 'alphaUSD'))
    const args = ['wallet', 'send', '0.5', 'alphaUSD', recipient, '--idempotency-key', key, '--yes']
    const runs = await Promise.all([Cli.run(args, { home }), Cli.run(args, { home })])

    // The other run can see the claim before or after the receipt is recorded.
    const sent = runs.find((run) => run.json.idempotentReplay === false)
    expect(sent?.json).toMatchObject({ status: 'success' })
    const other = runs.find((run) => run !== sent)
    if (other?.exitCode === 0) {
      const { idempotentReplay, ...receipt } = other.json
      expect(idempotentReplay).toMatchInlineSnapshot(`true`)
      expect({ ...receipt, idempotentReplay: false }).toEqual(sent?.json)
    } else expect(other?.json.code).toMatchInlineSnapshot(`"E_PAYMENT_OUTCOME_UNKNOWN"`)
    // The fee comes out of alphaUSD too, so the balance drops by a little more than one transfer.
    expect(Number(await balance(home, 'alphaUSD'))).toBeCloseTo(before - 0.5, 2)
  })

  test('refuses a key that the earlier CLI claimed, and sends nothing', async () => {
    // The earlier CLI's record: one file per key, named for the account, the chain, and the key.
    const legacy = (key: string, record: object, root = home) => {
      const dir = Path.join(root, 'wallet', 'idempotency')
      Fs.mkdirSync(dir, { recursive: true })
      Fs.writeFileSync(
        Path.join(
          dir,
          `${Crypto.createHash('sha256')
            .update(JSON.stringify([account.toLowerCase(), 1337, key]))
            .digest('hex')}.json`,
        ),
        JSON.stringify({ created_at: Math.floor(Date.now() / 1000), key, ...record }),
      )
    }
    const hash = `0x${'ab'.repeat(32)}`
    legacy('sent', { status: 'success', tx_hash: hash })
    legacy('sending', { status: 'submitting', tx_hash: null })
    // The earlier CLI wrote under ~/.tempo whatever TEMPO_HOME named, and the test's HOME is its home.
    legacy('home', { status: 'success', tx_hash: hash }, Path.join(home, '.tempo'))
    // An expired record of the key in TEMPO_HOME, and a live one under ~/.tempo.
    legacy('shadow', { created_at: 1, status: 'success', tx_hash: hash })
    legacy('shadow', { status: 'success', tx_hash: hash }, Path.join(home, '.tempo'))
    // A record that holds JSON null in TEMPO_HOME, and a live one under ~/.tempo.
    legacy('null', { status: 'success', tx_hash: hash }, Path.join(home, '.tempo'))
    Fs.writeFileSync(
      Path.join(
        home,
        'wallet',
        'idempotency',
        `${Crypto.createHash('sha256')
          .update(JSON.stringify([account.toLowerCase(), 1337, 'null']))
          .digest('hex')}.json`,
      ),
      'null',
    )
    const before = await balance(home, 'alphaUSD')
    const send = (key: string) =>
      Cli.run(['wallet', 'send', '0.3', 'alphaUSD', recipient, '--idempotency-key', key, '--yes'], {
        home,
      })
    const sent = await send('sent')
    const sending = await send('sending')
    const other = await send('home')
    const shadow = await send('shadow')
    const malformed = await send('null')

    expect(sent.json).toMatchObject({ code: 'E_USAGE' })
    expect(sent.json.message).toContain(hash)
    expect(sending.json).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })
    expect(other.json).toMatchObject({ code: 'E_USAGE' })
    expect(shadow.json).toMatchObject({ code: 'E_USAGE' })
    expect(malformed.json).toMatchObject({ code: 'E_USAGE' })
    expect(malformed.json.message).toContain(hash)
    expect(await balance(home, 'alphaUSD')).toBe(before)
  })

  test('refuses an empty --idempotency-key, and sends nothing', async () => {
    const before = await balance(home, 'alphaUSD')
    const run = await Cli.run(
      ['wallet', 'send', '0.3', 'alphaUSD', recipient, '--idempotency-key', '', '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message: 'The idempotency key must be 1 to 255 characters.',
    })
    expect(await balance(home, 'alphaUSD')).toBe(before)
  })

  test('fails with E_USAGE without --yes and without a terminal', async () => {
    const run = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message).toMatch(/Pass --yes/)
  })

  test('fails with E_LIMIT_EXCEEDED above the access key limit', async () => {
    const run = await Cli.run(['wallet', 'send', '60', 'pathUSD', recipient, '--yes'], { home })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
  })

  test('fails with E_USAGE for bad input', async () => {
    const cases = [
      ['1', 'pathUSD', '0x1234'],
      ['1', 'pathUSD', '0x0000000000000000000000000000000000000000'],
      ['abc', 'pathUSD', recipient],
      ['1', 'NOPE', recipient],
      ['1', 'pathUSD', recipient, '--memo', 'x'.repeat(33)],
    ]
    for (const args of cases) {
      const run = await Cli.run(['wallet', 'send', ...args, '--yes'], { home })
      expect(run.exitCode, args.join(' ')).toBe(2)
      expect(run.json).toMatchObject({ code: 'E_USAGE' })
    }
  })

  test('sends from the unsecured wallet, which it creates, when signed out', async () => {
    const home = Env.home()
    const empty = await Cli.run(['wallet', 'send', '1', 'alphaUSD', recipient, '--yes'], { home })
    await Cli.run(['wallet', 'fund'], { home })
    const funded = Number(await balance(home, 'alphaUSD'))
    const sent = await Cli.run(
      ['wallet', 'send', '1', 'alphaUSD', recipient, '--fee-token', 'pathUSD', '--yes'],
      { home },
    )

    expect(empty.exitCode).toBe(4)
    expect(empty.json).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
    expect(sent.exitCode, sent.stderr).toBe(0)
    expect(sent.json).toMatchObject({ status: 'success' })
    expect(Number(await balance(home, 'alphaUSD'))).toBeCloseTo(funded - 1, 6)
  })
})

describe('send with a funded balance below the amount', () => {
  test('fails with E_INSUFFICIENT_FUNDS', async () => {
    const home = Env.home()
    await Users.login({ args: ['--limit', '50:pathUSD'], fund: false, home })
    const run = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], { home })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
  })
})

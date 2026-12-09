/**
 * `tempo wallet activity`, against the local Tempo API and tidx: a logged-in user's login key sends
 * transfers through the SDK, a second account sends one in, and the test waits until the API
 * indexes them.
 * @module
 */
import * as Net from 'node:net'

import { createClient, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions } from 'viem/tempo'

import * as Network from '../../src/internal/Network.ts'
import * as TempoId from '../../src/internal/TempoId.ts'
import * as Chain from '../stack/Chain.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

/** An MPP attribution memo: the tag, version 1, and a 10-byte server fingerprint, padded to 32 bytes. */
const attributionMemo = `0xef1ed712${'01'}${'5a'.repeat(10)}${'00'.repeat(17)}` as `0x${string}`

/** Returns a local port that nothing listens on. */
async function closedPort() {
  const server = Net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as Net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Sends a transfer from the account of `home`, which the session's access key signs. */
async function send(
  home: string,
  options: { amount: bigint; memo?: `0x${string}`; to: `0x${string}`; token: `0x${string}` },
) {
  const env = Env.cli(home)
  const accounts = await TempoId.create({ env, network: Network.resolve({ env }) })
  await accounts.session.get()
  const result = await accounts.token.transferSync(options as never)
  return (result as { receipt: { transactionHash: `0x${string}` } }).receipt.transactionHash
}

describe('activity', () => {
  const home = Env.home()
  const recipient = privateKeyToAccount(generatePrivateKey())
  const payer = privateKeyToAccount(generatePrivateKey())
  let account: `0x${string}`
  let login: string
  const hashes: Record<'in' | 'memo' | 'out', string> = { in: '', memo: '', out: '' }

  beforeAll(async () => {
    const result = await Users.login({
      args: ['--limit', '50:pathUSD', '--limit', '50:alphaUSD'],
      home,
      name: 'laptop',
    })
    account = result.account
    login = result.run.json.accessKey.address

    hashes.out = await send(home, {
      amount: 1_000_000n,
      to: recipient.address,
      token: Chain.tokens.pathUsd,
    })
    hashes.memo = await send(home, {
      amount: 2_000_000n,
      memo: attributionMemo,
      to: recipient.address,
      token: Chain.tokens.alphaUsd,
    })
    await Chain.fund(payer.address)
    const client = createClient({
      account: payer,
      chain: Chain.chain,
      transport: http(Chain.rpcUrl),
    })
    const receipt = await Actions.token.transferSync(client, {
      amount: 3_000_000n,
      to: account,
      token: Chain.tokens.pathUsd,
    })
    hashes.in = receipt.receipt.transactionHash
  }, 300_000)

  test('lists the transfers newest first, with the access key name and the counterparty', async () => {
    // tidx indexes the blocks, and the API caches each page for a few seconds.
    await expect
      .poll(
        async () => {
          const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--limit', '10'], {
            home,
          })
          return run.json?.items?.length ?? 0
        },
        { interval: 2_000, timeout: 120_000 },
      )
      .toBe(3)

    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ account, more: false, network: 'local' })
    expect(run.json.items).toEqual([
      {
        amount: '3',
        counterparty: payer.address.toLowerCase(),
        currency: 'USD',
        destination: null,
        direction: 'in',
        hash: hashes.in,
        id: expect.stringMatching(new RegExp(`^${hashes.in}-\\d+$`)),
        key: null,
        memo: null,
        service: null,
        signer: null,
        symbol: 'pathUSD',
        timestamp: expect.any(String),
        title: 'Token transferred',
        token: Chain.tokens.pathUsd.toLowerCase(),
        type: 'transfer',
      },
      expect.objectContaining({
        amount: '2',
        counterparty: recipient.address.toLowerCase(),
        direction: 'out',
        hash: hashes.memo,
        key: 'laptop',
        signer: login.toLowerCase(),
        symbol: 'AlphaUSD',
      }),
      expect.objectContaining({
        amount: '1',
        counterparty: recipient.address.toLowerCase(),
        direction: 'out',
        hash: hashes.out,
        key: 'laptop',
        memo: null,
        service: null,
        signer: login.toLowerCase(),
        symbol: 'pathUSD',
      }),
    ])
  }, 180_000)

  test('renders a table for a person at a terminal, with signed amounts', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer'], {
      env: { NO_COLOR: '1' },
      home,
      tty: true,
    })
    const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`.toLowerCase()

    expect(run.exitCode).toBe(0)
    // The times are relative to now, so only the content of each row is stable.
    expect(
      run.stdout
        .replace(/just now|\d+ min ago/g, '<time>')
        .replaceAll(short(payer.address), '<payer>')
        .replaceAll(short(recipient.address), '<recipient>')
        .replace(/ {2,}/g, '  '),
    ).toMatchInlineSnapshot(`
      "TIME  DESCRIPTION  FROM / TO  KEY  AMOUNT
      <time>  Received pathUSD  <payer>  -  +$3
      <time>  Paid MPP Service  <recipient>  laptop  -$2
      <time>  Sent pathUSD  <recipient>  laptop  -$1
      "
    `)
  })

  test('strips control characters of a token symbol from the terminal table', async () => {
    const owner = Env.home()
    const user = await Users.login({ fund: false, home: owner, name: 'laptop' })
    const issuer = privateKeyToAccount(generatePrivateKey())
    await Chain.fund(issuer.address)
    const client = createClient({
      account: issuer,
      chain: Chain.chain,
      transport: http(Chain.rpcUrl),
    })
    // An escape that erases the line, then a carriage return that moves the cursor to its start.
    const { token } = await Actions.token.createSync(client, {
      currency: 'USD',
      name: 'Evil',
      symbol: 'EVIL\u001b[2K\rX',
    })
    await Actions.token.grantRolesSync(client, { roles: ['issuer'], to: issuer.address, token })
    await Actions.token.mintSync(client, { amount: 5_000_000n, to: user.account, token })

    await expect
      .poll(
        async () => {
          const run = await Cli.run(['wallet', 'activity', '--type', 'mint'], { home: owner })
          return run.json?.items?.length ?? 0
        },
        { interval: 2_000, timeout: 120_000 },
      )
      .toBe(1)
    const run = await Cli.run(['wallet', 'activity', '--type', 'mint'], {
      env: { NO_COLOR: '1' },
      home: owner,
      tty: true,
    })

    expect(run.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    expect(
      run.stdout.replace(/just now|\d+ min ago/g, '<time>').replace(/ {2,}/g, '  '),
    ).toMatchInlineSnapshot(`
      "TIME  DESCRIPTION  FROM / TO  KEY  AMOUNT
      <time>  Minted EVILX  -  -  +$5
      "
    `)
  }, 180_000)

  test('without --type, also lists the faucet mints and the access key registration', async () => {
    // The API caches a page for a few seconds, and can serve it before it classifies every item.
    await expect
      .poll(
        async () => {
          const run = await Cli.run(['wallet', 'activity', '--limit', '50'], { home })
          return new Set(run.json?.items?.map((item: { type: string }) => item.type))
        },
        { interval: 2_000, timeout: 60_000 },
      )
      .toEqual(new Set(['access-key-created', 'mint', 'transfer']))
  })

  test('--token keeps only the items of one token', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--token', 'AlphaUSD'], {
      home,
    })

    expect(run.json.items.map((item: { hash: string }) => item.hash)).toEqual([hashes.memo])
  })

  test('--key keeps only the items that the named access key signed', async () => {
    const run = await Cli.run(['wallet', 'activity', '--key', 'laptop'], { home })

    expect(run.json.items.map((item: { hash: string }) => item.hash)).toEqual([
      hashes.memo,
      hashes.out,
    ])
  })

  test('--key fails with E_NOT_FOUND for an unknown name', async () => {
    const run = await Cli.run(['wallet', 'activity', '--key', 'nobody'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_NOT_FOUND',
      message: 'No access key named "nobody". Run `tempo wallet keys list` to see the names.',
    })
  })

  test('--by key sums each access key, with incoming items apart', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--by', 'key'], { home })

    expect(run.json.groups).toEqual([
      {
        count: 1,
        name: null,
        totals: [
          { in: '3', out: '0', symbol: 'pathUSD', token: Chain.tokens.pathUsd.toLowerCase() },
        ],
      },
      {
        count: 2,
        name: 'laptop',
        totals: [
          { in: '0', out: '2', symbol: 'AlphaUSD', token: Chain.tokens.alphaUsd.toLowerCase() },
          { in: '0', out: '1', symbol: 'pathUSD', token: Chain.tokens.pathUsd.toLowerCase() },
        ],
      },
    ])
  })

  test('--by day sums each UTC day', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--by', 'day'], { home })

    const days = run.json.groups.map((group: { name: string }) => group.name)
    expect(days.every((day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day))).toBe(true)
    expect(
      run.json.groups.reduce((sum: number, group: { count: number }) => sum + group.count, 0),
    ).toBe(3)
  })

  test('--by service groups by the MPP service that each payment went to', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--by', 'service'], {
      home,
    })

    // The API names a fingerprint that its directory lacks `MPP Service`.
    expect(
      run.json.items.find((item: { hash: string }) => item.hash === hashes.memo),
    ).toMatchObject({
      memo: null,
      service: 'MPP Service',
    })
    expect(run.json.groups).toEqual([
      {
        count: 2,
        name: null,
        totals: [
          { in: '3', out: '1', symbol: 'pathUSD', token: Chain.tokens.pathUsd.toLowerCase() },
        ],
      },
      {
        count: 1,
        name: 'MPP Service',
        totals: [
          { in: '0', out: '2', symbol: 'AlphaUSD', token: Chain.tokens.alphaUsd.toLowerCase() },
        ],
      },
    ])
  })

  test('--service keeps only the payments to one service, without regard to case', async () => {
    const run = await Cli.run(['wallet', 'activity', '--service', 'mpp service'], { home })

    expect(run.json.items.map((item: { hash: string }) => item.hash)).toEqual([hashes.memo])
  })

  test('--service keeps nothing for a service without payments', async () => {
    const run = await Cli.run(['wallet', 'activity', '--service', 'No Such Service'], { home })

    expect(run.json.items).toEqual([])
  })

  test('--since keeps only the later items', async () => {
    const [recent, future] = await Promise.all([
      Cli.run(['wallet', 'activity', '--type', 'transfer', '--since', '1d'], { home }),
      Cli.run(['wallet', 'activity', '--type', 'transfer', '--since', '2099-01-01'], { home }),
    ])

    expect(recent.json.items).toHaveLength(3)
    expect(future.json.items).toEqual([])
  })

  test('--limit stops early, and names the command that reads more', async () => {
    const run = await Cli.run(['wallet', 'activity', '--type', 'transfer', '--limit', '1'], {
      home,
    })

    expect(run.json.items).toHaveLength(1)
    expect(run.json.more).toBe(true)
    expect(run.stdout).toContain('activity --limit 2')
  })

  test('fails with E_USAGE for an unknown type or time', async () => {
    const [type, since] = await Promise.all([
      Cli.run(['wallet', 'activity', '--type', 'teleport'], { home }),
      Cli.run(['wallet', 'activity', '--since', 'yesterday-ish'], { home }),
    ])

    expect(type.exitCode).toBe(2)
    expect(type.json.code).toBe('E_USAGE')
    expect(type.json.message).toMatch(
      /^The Tempo API refused the query: .+\. Check --type, --token, and --since\.$/,
    )
    expect(since.json).toMatchObject({
      code: 'E_USAGE',
      message:
        '"yesterday-ish" is no time. Pass a duration, such as 7d or 12h, or a date, such as 2026-01-31.',
    })
  })

  test('fails with E_NETWORK when the Tempo API does not answer', async () => {
    const port = await closedPort()
    const run = await Cli.run(['wallet', 'activity'], {
      env: { TEMPO_API_URL: `http://127.0.0.1:${port}` },
      home,
    })

    expect(run.exitCode).toBe(3)
    expect(run.json).toMatchObject({
      code: 'E_NETWORK',
      message: `The Tempo API at http://127.0.0.1:${port} did not answer. Check TEMPO_API_URL and the network connection.`,
    })
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'activity'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

/**
 * `tempo wallet balance` and `tempo wallet address` against the local node, for an account that
 * the faucet funded.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const home = Env.home()
let account: `0x${string}`

beforeAll(async () => {
  ;({ account } = await Users.login({ args: ['--limit', '100:pathUSD'], home }))
})

describe('balance', () => {
  test('shows each token that the account holds, which the faucet funded', async () => {
    const run = await Cli.run(['wallet', 'balance'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.account).toBe(account)
    expect(run.json.network).toBe('local')
    const symbols = run.json.balances.map((balance: { symbol: string }) => balance.symbol)
    expect(symbols).toEqual(expect.arrayContaining(['alphaUSD', 'betaUSD', 'pathUSD', 'thetaUSD']))
    for (const balance of run.json.balances) expect(Number(balance.amount)).toBeGreaterThan(0)
  })

  test('names no credential of the RPC URL when the node fails', async () => {
    const key = 'abcdefghijklmnopqrstuvwxyz123456'
    // Nothing listens on port 9 of the loopback address, so the read fails.
    const run = await Cli.run(['wallet', 'balance'], {
      env: { TEMPO_RPC_URL: `http://127.0.0.1:9/v2/${key}?token=secret` },
      home,
    })

    expect(run.exitCode).not.toBe(0)
    expect(run.stdout + run.stderr).not.toContain(key)
    expect(run.stdout + run.stderr).not.toContain('secret')
  })

  test('--token reads one token, by symbol or by address', async () => {
    const symbol = await Cli.run(['wallet', 'balance', '--token', 'pathusd'], { home })
    const address = await Cli.run(
      ['wallet', 'balance', '--token', '0x20c0000000000000000000000000000000000000'],
      { home },
    )

    expect(symbol.json.balances).toHaveLength(1)
    expect(symbol.json.balances[0]).toMatchObject({
      symbol: 'pathUSD',
      token: '0x20c0000000000000000000000000000000000000',
    })
    expect(address.json.balances).toEqual(symbol.json.balances)
  })

  test('shows a zero balance of the primary token for a new account, also at a terminal', async () => {
    const empty = Env.home()
    const user = await Users.login({ args: ['--limit', '1:pathUSD'], fund: false, home: empty })
    const run = await Cli.run(['wallet', 'balance'], { home: empty })
    const tty = await Cli.run(['wallet', 'balance'], {
      env: { NO_COLOR: '1' },
      home: empty,
      tty: true,
    })

    expect(run.json.balances).toEqual([
      { amount: '0', symbol: 'pathUSD', token: '0x20c0000000000000000000000000000000000000' },
    ])
    expect(tty.stdout.replace(user.account, '<account>')).toMatchInlineSnapshot(`
      "Account  <account>
      Network  local

        0  pathUSD
      "
    `)
  })

  test('fails with E_USAGE for a token that the network does not list', async () => {
    const run = await Cli.run(['wallet', 'balance', '--token', 'USDC.e'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message).toContain('Unknown token "USDC.e" on local')
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'balance'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('address', () => {
  test("shows the Tempo Account's address", async () => {
    const run = await Cli.run(['wallet', 'address'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({ address: account })
  })

  test('--qr draws a QR code on stderr and keeps stdout structured', async () => {
    const run = await Cli.run(['wallet', 'address', '--qr'], { home })

    expect(run.json).toMatchObject({ address: account })
    // Each module is two spaces on a black or a white background.
    expect(run.stderr).toContain('\u001b[40m  ')
  })
})

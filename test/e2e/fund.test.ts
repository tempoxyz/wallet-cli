/**
 * `tempo wallet fund` against the local stack: the node's faucet on the local chain, and the link
 * to Tempo ID's deposit page on mainnet, which the stack's services stand in for.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('fund', () => {
  test('funds the account from the faucet', async () => {
    const home = Env.home()
    const { account } = await Users.login({ args: ['--limit', '10:pathUSD'], fund: false, home })
    const before = await Cli.run(['wallet', 'balance', '--token', 'pathUSD'], { home })
    const run = await Cli.run(['wallet', 'fund'], { home })

    expect(before.json.balances[0].amount).toBe('0')
    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ account, network: 'local', status: 'funded', url: null })
    expect(
      run.json.received.map((entry: { symbol: string | null }) => entry.symbol).sort(),
    ).toEqual(['OUSD', 'alphaUSD', 'betaUSD', 'pathUSD', 'thetaUSD'])
    for (const entry of run.json.received) expect(entry.amount).toBe('1000000')
    for (const hash of run.json.hashes) expect(hash).toMatch(/^0x[0-9a-f]{64}$/)
    const after = await Cli.run(['wallet', 'balance', '--token', 'pathUSD'], { home })
    expect(Number(after.json.balances[0].amount)).toBeGreaterThan(0)
  })

  test('fails with E_USAGE for --mach and --amount on the faucet', async () => {
    const home = Env.home()
    await Users.login({ args: ['--limit', '10:pathUSD'], fund: false, home })
    const mach = await Cli.run(['wallet', 'fund', '--mach'], { home })
    const amount = await Cli.run(['wallet', 'fund', '--amount', '5'], { home })

    expect(mach.exitCode).toBe(2)
    expect(mach.json).toMatchObject({ code: 'E_USAGE' })
    expect(mach.json.message).toMatch(/mainnet only/)
    expect(amount.exitCode).toBe(2)
    expect(amount.json.message).toMatch(/fixed amount/)
  })

  test('prints the deposit page on mainnet, with --amount and --mach', async () => {
    const home = Env.home()
    const { account } = await Users.login({
      args: ['--limit', '10:pathUSD', '--network', 'mainnet'],
      fund: false,
      home,
    })
    const idUrl = Env.stack()?.TEMPO_ID_URL
    const plain = await Cli.run(['wallet', 'fund', '--network', 'mainnet', '--no-browser'], {
      home,
    })
    const mach = await Cli.run(
      ['wallet', 'fund', '--network', 'mainnet', '--no-browser', '--mach', '--amount', '10'],
      { home },
    )

    expect(plain.exitCode).toBe(0)
    expect(plain.json).toEqual({
      account,
      cta: {
        commands: [
          { command: 'tempo wallet balance --network mainnet', description: 'Show the balances' },
        ],
        description: 'Suggested command:',
      },
      network: 'mainnet',
      hashes: [],
      received: [],
      status: 'pending',
      url: `${idUrl}/deposit?address=${account}&chain=mainnet`,
    })
    expect(plain.stderr).toContain(`Open ${plain.json.url} to add funds.`)
    expect(mach.json.url).toBe(
      `${idUrl}/deposit?address=${account}&chain=mainnet&amount=10.00&funding_token=MACH`,
    )

    const low = await Cli.run(
      ['wallet', 'fund', '--network', 'mainnet', '--no-browser', '--mach', '--amount', '2'],
      { home },
    )
    const bad = await Cli.run(
      ['wallet', 'fund', '--network', 'mainnet', '--no-browser', '--amount', '1.234'],
      { home },
    )
    expect(low.json).toMatchObject({
      code: 'E_USAGE',
      message: 'With --mach, --amount must be from 5 to 100 USD.',
    })
    expect(bad.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('funds the unsecured wallet, which it creates, when signed out', async () => {
    const home = Env.home()
    const run = await Cli.run(['wallet', 'fund'], { home })
    const address = await Cli.run(['wallet', 'address'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stderr).toContain('Created the unsecured wallet')
    expect(run.json).toMatchObject({ account: address.json.address, status: 'funded' })
  })
})

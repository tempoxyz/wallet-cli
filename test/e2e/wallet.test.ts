/**
 * The unsecured wallet without a login: the first command that needs an account creates it, every
 * later one reuses it, and it receives, sends, and describes itself on the local node until
 * `login` claims it.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

const recipient = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'

describe('unsecured wallet', () => {
  test('address creates the wallet once, and backs up its key where only the user reads it', async () => {
    const home = Env.home()
    const first = await Cli.run(['wallet', 'address'], { home })
    const second = await Cli.run(['wallet', 'address'], { home })
    const backup = Path.join(home, 'id', 'wallets.json')

    expect(first.exitCode, first.stderr).toBe(0)
    expect(first.stderr).toContain(`Created the unsecured wallet ${first.json.address}`)
    expect(second.json.address).toBe(first.json.address)
    expect(second.stderr).not.toContain('Created')
    expect(Fs.statSync(backup).mode & 0o777).toBe(0o600)
    expect(Object.keys(JSON.parse(Fs.readFileSync(backup, 'utf8')).wallets)).toEqual([
      first.json.address.toLowerCase(),
    ])
    // Output names the account and the owner key's address, never the key.
    expect(first.stdout + first.stderr + second.stdout).not.toMatch(/0x[0-9a-fA-F]{64}/)
  })

  test('whoami and account describe the wallet, and name tempo wallet login', async () => {
    const home = Env.home()
    const { json: created } = await Cli.run(['wallet', 'address'], { home })
    const whoami = await Cli.run(['wallet', 'whoami'], { home })
    const account = await Cli.run(['wallet', 'account'], { home })

    expect(whoami.exitCode, whoami.stderr).toBe(0)
    expect(whoami.json).toMatchObject({
      account: created.address,
      email: null,
      key: { name: 'unsecured' },
      unsecured: true,
      cta: { commands: [{ command: 'tempo wallet login' }] },
    })
    expect(account.json).toMatchObject({
      address: created.address,
      configurable: true,
      owners: [{ address: whoami.json.key.address, type: 'secp256k1' }],
      realm: 'unsecured',
      signer: 'secp256k1',
      threshold: 1,
    })
  })

  test('commands that only read never create the wallet', async () => {
    const home = Env.home()
    const runs = await Promise.all([
      Cli.run(['wallet', 'whoami'], { home }),
      Cli.run(['wallet', 'account'], { home }),
      Cli.run(['wallet', 'balance'], { home }),
      Cli.run(['wallet', 'activity'], { home }),
    ])

    for (const run of runs) expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
    expect(Fs.existsSync(Path.join(home, 'id', 'wallets.json'))).toBe(false)
  })

  test('previews sign nothing, so they create no wallet', async () => {
    const home = Env.home()
    const runs = await Promise.all([
      Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--dry-run'], { home }),
      Cli.run(['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--dry-run'], { home }),
    ])

    for (const run of runs) expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
    expect(Fs.existsSync(Path.join(home, 'id', 'wallets.json'))).toBe(false)
  })

  test('a named access key without a session never falls back to the wallet', async () => {
    const home = Env.home()
    const runs = await Promise.all([
      Cli.run(['wallet', 'address'], { env: { TEMPO_ACCESS_KEY: 'agent' }, home }),
      Cli.run(['wallet', 'fund', '--key', 'agent'], { home }),
    ])

    for (const run of runs) expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
    expect(Fs.existsSync(Path.join(home, 'id', 'wallets.json'))).toBe(false)
  })

  test('a session that ended names tempo wallet login, and creates no wallet', async () => {
    const home = Env.home()
    // The SDK empties a session whose refresh token Tempo ID refuses, and the login key stays.
    const file = Path.join(home, 'id', 'store.local.json')
    Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
    const login = {
      account: recipient,
      address: '0x000000000000000000000000000000000000dEaD',
      chainId: 1337,
      createdAt: Date.now(),
      kind: 'login',
      limits: [],
      name: 'laptop',
    }
    Fs.writeFileSync(file, JSON.stringify({ 'tempo-wallet:keys': { value: [login] } }), {
      mode: 0o600,
    })
    const runs = await Promise.all([
      Cli.run(['wallet', 'address'], { home }),
      Cli.run(['wallet', 'receive', '1'], { home }),
    ])

    for (const run of runs)
      expect(run.json).toMatchObject({
        code: 'E_NOT_AUTHENTICATED',
        message: 'The session ended. Run `tempo wallet login` to log in.',
      })
    expect(Fs.existsSync(Path.join(home, 'id', 'wallets.json'))).toBe(false)
  })

  test('fund, balance, and send work from the wallet, which the first transaction registers', async () => {
    const home = Env.home()
    const fund = await Cli.run(['wallet', 'fund'], { home })
    // The fee comes out of pathUSD, so alphaUSD drops by the amount alone.
    const before = await Cli.run(['wallet', 'balance', '--token', 'alphaUSD'], { home })
    const send = await Cli.run(
      ['wallet', 'send', '1.5', 'alphaUSD', recipient, '--fee-token', 'pathUSD', '--yes'],
      { home },
    )
    const after = await Cli.run(['wallet', 'balance', '--token', 'alphaUSD'], { home })

    expect(fund.exitCode, fund.stderr).toBe(0)
    expect(send.exitCode, send.stderr).toBe(0)
    expect(send.json).toMatchObject({ from: fund.json.account.toLowerCase(), status: 'success' })
    expect(Number(after.json.balances[0].amount)).toBeCloseTo(
      Number(before.json.balances[0].amount) - 1.5,
      6,
    )
  })

  test('doctor warns that the key lives only on this machine', async () => {
    const home = Env.home()
    const { json: created } = await Cli.run(['wallet', 'address'], { home })
    const run = await Cli.run(['wallet', 'doctor'], { home })
    const session = (run.json.checks as { message: string; name: string }[]).find(
      (check) => check.name === 'session',
    )

    expect(session).toMatchObject({ cta: 'tempo wallet login --network local', status: 'warn' })
    expect(session?.message).toContain('No user is logged in on local.')
    expect(session?.message).toContain(created.address)
    expect(session?.message).toContain(Path.join(home, 'id', 'wallets.json'))
  })
})

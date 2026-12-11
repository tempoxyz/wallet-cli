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
import * as Users from './Users.ts'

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
      signer: whoami.json.key.address,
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

    expect(session).toMatchObject({ cta: 'tempo wallet login', status: 'warn' })
    expect(session?.message).toContain(created.address)
    expect(session?.message).toContain(Path.join(home, 'id', 'wallets.json'))
  })
})

// Claims need a Tempo ID that answers the device grant's `claim` with `claim_pending`. Set
// TEMPO_ID_CLAIMS=1 once the stack's Tempo ID image serves them, such as tempoxyz/id#1511's
// `id-dev:41f3ee0804933f37c0b4005729d70448c4f1e9e6`. That image holds only passkey owners
// (tempoxyz/id#1449), so the stack's server-owned users need a passkey first.
describe.skipIf(!process.env.TEMPO_ID_CLAIMS)('login claims the unsecured wallet', () => {
  test('the passkey owns the account, which keeps its address, its funds, and its key as the login key', async () => {
    const home = Env.home()
    const fund = await Cli.run(['wallet', 'fund'], { home })
    const before = await Cli.run(['wallet', 'whoami'], { home })
    const { account, run } = await Users.login({ fund: false, home })
    const whoami = await Cli.run(['wallet', 'whoami'], { home })
    const owners = await Cli.run(['wallet', 'account'], { home })
    const send = await Cli.run(
      ['wallet', 'send', '1', 'alphaUSD', recipient, '--fee-token', 'pathUSD', '--yes'],
      { home },
    )
    const backup = JSON.parse(Fs.readFileSync(Path.join(home, 'id', 'wallets.json'), 'utf8'))

    expect(run.exitCode, run.stderr).toBe(0)
    expect(account).toBe(fund.json.account)
    expect(run.json.accessKey).toMatchObject({ address: before.json.key.address, name: 'laptop' })
    expect(whoami.json).toMatchObject({ account, key: { name: 'laptop' }, unsecured: false })
    expect(owners.json.owners).not.toContainEqual({
      address: before.json.key.address,
      type: 'secp256k1',
    })
    expect(owners.json.realm).not.toBe('unsecured')
    expect(send.json).toMatchObject({ from: account.toLowerCase(), status: 'success' })
    expect(Object.keys(backup.claimed)).toEqual([account.toLowerCase()])
  })
})

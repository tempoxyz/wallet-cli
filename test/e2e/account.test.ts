/**
 * `tempo wallet account` and `account upgrade` against the local Tempo ID, for a user whose first
 * account a server key owns and for one whose passkey owns it.
 * @module
 */
import * as Device from '../stack/Device.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('account', () => {
  test("shows the account of a server key's user: its owner, and that it is configurable, also at a terminal", async () => {
    const home = Env.home()
    const { account } = await Users.login({
      fund: false,
      home,
      user: Users.create({ owner: 'server' }),
    })
    const run = await Cli.run(['wallet', 'account'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      address: account,
      configurable: true,
      network: 'local',
      owners: [{ address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/), type: 'secp256k1' }],
      realm: 'default',
      signer: 'secp256k1',
      threshold: 1,
    })

    const tty = await Cli.run(['wallet', 'account'], { env: { NO_COLOR: '1' }, home, tty: true })
    const owner = run.json.owners[0].address as string
    expect(tty.stdout.replace(account, '<account>').replace(owner, '<owner>'.padEnd(owner.length)))
      .toMatchInlineSnapshot(`
      "Address       <account>
      Configurable  yes
      Realm         default
      Signer        secp256k1
      Threshold     1
      Network       local

      Owners
      ADDRESS                                     TYPE
      <owner>                                     secp256k1
      "
    `)
  })

  test("shows the account of a passkey's user, which the device page upgraded, with the passkey as its owner", async () => {
    const home = Env.home()
    const { account } = await Users.login({
      fund: false,
      home,
      user: Users.create({ owner: 'passkey' }),
    })
    const run = await Cli.run(['wallet', 'account'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ address: account, network: 'local', realm: 'default' })
    expect(run.json.owners).toContainEqual({
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
      type: 'webAuthn',
    })
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('account upgrade', () => {
  test('leaves an account that is configurable already, and changes nothing', async () => {
    const home = Env.home()
    const { account } = await Users.login({ fund: false, home })
    const run = await Cli.run(['wallet', 'account', 'upgrade'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ address: account, configurable: true, upgraded: false })
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account', 'upgrade', '--yes'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

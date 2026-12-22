/**
 * `tempo wallet account` and `account upgrade` against the local Tempo ID, for a user whose
 * passkey owns the first account.
 * @module
 */
import * as Stack from '../stack/Stack.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

// Without a Tempo API, the `id` stack cannot upgrade a passkey's root account to a configurable one.
const upgradable = Stack.mode !== 'id'

describe('account', () => {
  test.runIf(upgradable)(
    "shows the account of a passkey's user, which the device page upgraded, with the passkey as its owner",
    async () => {
      const home = Env.home()
      const { account } = await Users.login({
        fund: false,
        home,
        user: Users.create(),
      })
      const run = await Cli.run(['wallet', 'account'], { home })

      expect(run.exitCode).toBe(0)
      expect(run.json).toMatchObject({ address: account, network: 'local', realm: 'default' })
      expect(run.json.owners).toContainEqual({
        address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
        type: 'webAuthn',
      })
    },
  )

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('account upgrade', () => {
  test.runIf(upgradable)(
    'leaves an account that is configurable already, and changes nothing',
    async () => {
      const home = Env.home()
      const { account } = await Users.login({ fund: false, home })
      const run = await Cli.run(['wallet', 'account', 'upgrade'], { home })

      expect(run.exitCode).toBe(0)
      expect(run.json).toMatchObject({ address: account, configurable: true, upgraded: false })
    },
  )

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account', 'upgrade', '--yes'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

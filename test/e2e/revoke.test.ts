/**
 * `tempo wallet revoke`, the earlier CLI's name of `keys revoke`, which runs `keys revoke`.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

describe('revoke', () => {
  test('runs keys revoke', async () => {
    const home = Env.home()
    const [revoke, keys] = await Promise.all([
      Cli.run(['wallet', 'revoke', 'claude', '--dry-run'], { home }),
      Cli.run(['wallet', 'keys', 'revoke', 'claude', '--dry-run'], { home }),
    ])

    expect(revoke.exitCode).toBe(keys.exitCode)
    expect(revoke.json).toEqual(keys.json)
    expect(revoke.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

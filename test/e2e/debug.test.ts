/**
 * `tempo wallet debug`, the earlier CLI's name of `doctor`, which returns what `doctor` returns.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

describe('debug', () => {
  test('returns the checks of doctor, with its exit code', async () => {
    const home = Env.home()
    const [debug, doctor] = await Promise.all([
      Cli.run(['wallet', 'debug'], { home }),
      Cli.run(['wallet', 'doctor'], { home }),
    ])

    expect(debug.exitCode).toBe(doctor.exitCode)
    expect(
      debug.json.checks.map(
        (check: { name: string; status: string }) => `${check.name}: ${check.status}`,
      ),
    ).toEqual(
      doctor.json.checks.map(
        (check: { name: string; status: string }) => `${check.name}: ${check.status}`,
      ),
    )
  })
})

/**
 * `tempo wallet login`, `login status`, and `logout` against the local Tempo ID, with each code
 * approved on the real device page.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('login', () => {
  test('logs in with the device grant, and names the login key', async () => {
    const home = Env.home()
    const { account, run } = await Users.login({ fund: false, home, name: 'laptop' })

    expect(run.exitCode).toBe(0)
    expect(run.stderr).toMatch(/confirm the code [A-Z0-9-]+/)
    expect(run.json).toMatchObject({
      accessKey: { name: 'laptop' },
      account,
      chainId: 1337,
      network: 'local',
      status: 'approved',
    })
    expect(run.json.accessKey.limits).toHaveLength(1)
    expect(run.json.accessKey.limits[0]).toMatchObject({ limit: '100', symbol: 'pathUSD' })
  })

  test('requests the limits of --limit and --expiry', async () => {
    const home = Env.home()
    const { run } = await Users.login({
      args: ['--limit', '5:pathUSD/1d', '--limit', '2:AlphaUSD', '--expiry', '2d'],
      fund: false,
      home,
    })

    expect(run.json.accessKey.limits).toMatchObject([
      { limit: '5', period: '1d', symbol: 'pathUSD' },
      { limit: '2', symbol: 'alphaUSD' },
    ])
    const expiresAt = Date.parse(run.json.accessKey.expiresAt)
    expect(expiresAt - Date.now()).toBeGreaterThan(47 * 3600_000)
    expect(expiresAt - Date.now()).toBeLessThan(49 * 3600_000)
  })

  test('keeps an existing session', async () => {
    const home = Env.home()
    await Users.login({ fund: false, home })
    const run = await Cli.run(['wallet', 'login'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json.status).toBe('existing')
  })

  test('fails with E_LOGIN_DENIED when the code is denied', async () => {
    const home = Env.home()
    const running = Cli.start(['wallet', 'login', '--no-browser'], { home })
    await Users.approveCode(running, { decision: 'deny', user: Users.create() })
    const run = await running.done

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_LOGIN_DENIED' })
  })

  test('--no-wait returns the code, and login status finishes the login', async () => {
    const home = Env.home()
    const pending = await Cli.run(['wallet', 'login', '--no-wait'], { home })

    expect(pending.exitCode).toBe(0)
    expect(pending.json).toMatchObject({ network: 'local', status: 'pending' })
    expect(pending.json.userCode).toMatch(/^[A-Z0-9-]+$/)

    const { approve } = await import('../stack/Device.ts')
    const status = Cli.start(['wallet', 'login', 'status', '--interval', '250'], { home })
    await approve({
      dir: Users.evidence('login-status'),
      user: Users.create(),
      verificationUri: pending.json.verificationUriComplete,
    })
    const run = await status.done

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ accessKey: { name: expect.any(String) }, status: 'approved' })
  })

  test('login status fails with E_NOT_FOUND without a pending login', async () => {
    const run = await Cli.run(['wallet', 'login', 'status'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_NOT_FOUND' })
  })
})

describe('whoami', () => {
  test('shows the user, the account, the login key, and its balances', async () => {
    const home = Env.home()
    const { account, user } = await Users.login({ home, name: 'laptop' })
    const run = await Cli.run(['wallet', 'whoami'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      account,
      email: user.email,
      key: { name: 'laptop', published: false },
      keys: 1,
      network: 'local',
      ready: true,
    })
    expect(
      run.json.balances.find((balance: { symbol: string }) => balance.symbol === 'pathUSD').amount,
    ).not.toBe('0')
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'whoami'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('logout', () => {
  test('ends the session and removes the access keys', async () => {
    const home = Env.home()
    await Users.login({ fund: false, home, name: 'laptop' })
    const unconfirmed = await Cli.run(['wallet', 'logout'], { home })
    const run = await Cli.run(['wallet', 'logout', '--yes'], { home })

    expect(unconfirmed.exitCode).toBe(2)
    expect(unconfirmed.json.message).toMatch(/Remove the access keys laptop .* Pass --yes/)
    expect(run.json).toMatchObject({ loggedOut: true, removed: ['laptop'], revoked: [] })
    const after = await Cli.run(['wallet', 'whoami'], { home })
    expect(after.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })

  test('--revoke without a session refuses, and keeps the access keys it cannot revoke', async () => {
    const home = Env.home()
    await Users.login({ fund: false, home, name: 'laptop' })
    // The session ends, as one does after its expiry, and the named access keys stay.
    const file = Path.join(home, 'id', 'store.local.json')
    const store = JSON.parse(Fs.readFileSync(file, 'utf8'))
    for (const key of Object.keys(store)) if (key.startsWith('tempo-id:session:')) delete store[key]
    Fs.writeFileSync(file, JSON.stringify(store))

    const run = await Cli.run(['wallet', 'logout', '--revoke', '--yes'], { home })

    expect(run.exitCode).not.toBe(0)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
    expect(run.json.message).toContain('cannot revoke the access keys, and removes none')
    expect(JSON.parse(Fs.readFileSync(file, 'utf8'))['tempo-wallet:keys']).toEqual(
      store['tempo-wallet:keys'],
    )
  })

  test('login --no-wait again replaces the pending login, and ends its process', async () => {
    const home = Env.home()
    const file = Path.join(home, 'wallet', 'pending-login.local.json')
    const first = await Cli.run(['wallet', 'login', '--no-wait'], { home })
    const { pid } = JSON.parse(Fs.readFileSync(file, 'utf8'))
    const second = await Cli.run(['wallet', 'login', '--no-wait'], { home })
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    await expect.poll(alive).toBe(false)
    expect(second.json.userCode).not.toBe(first.json.userCode)
    expect(JSON.parse(Fs.readFileSync(file, 'utf8'))).toMatchObject({
      status: 'pending',
      userCode: second.json.userCode,
    })
    await Cli.run(['wallet', 'logout', '--yes'], { home })
  })

  test('cancels a pending login, so its approval signs nothing in', async () => {
    const home = Env.home()
    const pending = await Cli.run(['wallet', 'login', '--no-wait'], { home })
    const file = Path.join(home, 'wallet', 'pending-login.local.json')
    const { pid } = JSON.parse(Fs.readFileSync(file, 'utf8'))
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    await Cli.run(['wallet', 'logout', '--yes'], { home })

    await expect.poll(alive).toBe(false)
    expect(Fs.existsSync(file)).toBe(false)

    const { approve } = await import('../stack/Device.ts')
    await approve({
      dir: Users.evidence('logout-pending'),
      user: Users.create(),
      verificationUri: pending.json.verificationUriComplete,
    })
    const status = await Cli.run(['wallet', 'login', 'status'], { home })
    const whoami = await Cli.run(['wallet', 'whoami'], { home })

    expect(status.json).toMatchObject({ code: 'E_NOT_FOUND' })
    expect(whoami.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })

  test('reports no session when signed out', async () => {
    const run = await Cli.run(['wallet', 'logout'], { home: Env.home() })

    expect(run.json).toMatchObject({ loggedOut: false, removed: [] })
  })
})

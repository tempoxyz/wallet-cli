/**
 * `tempo wallet keys create`, `list`, `update`, `revoke`, and `refresh`, and signing with a named
 * access key through `--key` and `TEMPO_ACCESS_KEY`, against the local Tempo ID and node. Each new
 * access key is approved on the real device page.
 * @module
 */
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as Path from 'node:path'
import { Readable } from 'node:stream'

import { privateKeyToAccount } from 'viem/accounts'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const home = Env.home()
const recipient = '0x000000000000000000000000000000000000dEaD'
let login: Awaited<ReturnType<typeof Users.login>>

/** Runs `keys create <name>` with `args`, and approves its code on the device page. */
async function create(name: string, args: readonly string[] = []) {
  const running = Cli.start(['wallet', 'keys', 'create', name, '--no-browser', ...args], { home })
  await Users.approveCode(running, { name: `create-${name}`, user: login.user })
  return running.done
}

/** Returns the entry of `name` in `keys list`. */
async function entry(name: string) {
  const run = await Cli.run(['wallet', 'keys', 'list'], { home })
  return run.json.keys.find((key: { name: string }) => key.name === name)
}

beforeAll(async () => {
  login = await Users.login({ args: ['--limit', '100:pathUSD'], home, name: 'laptop' })
})

describe('keys create', () => {
  test('approves a named access key beside the login key, with its own limit', async () => {
    const run = await create('claude', ['--limit', '5:pathUSD/1d', '--expiry', '1d'])

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.stderr).toMatch(/confirm the code [A-Z0-9-]+/)
    expect(run.json).toMatchObject({
      account: login.account,
      kind: 'local',
      limits: [{ limit: '5', period: '1d', symbol: 'pathUSD' }],
      name: 'claude',
      network: 'local',
    })
    expect(run.json.address).not.toBe((await entry('laptop')).address)
    expect(Date.parse(run.json.expiresAt) - Date.now()).toBeLessThan(25 * 3600_000)
  })

  test('approves an access key whose private key an agent elsewhere holds', async () => {
    const agent = privateKeyToAccount(`0x${'42'.repeat(32)}`)
    const run = await create('remote', ['--limit', '1:pathUSD', '--public-key', agent.publicKey])

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ address: agent.address, kind: 'external', name: 'remote' })

    const send = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', 'remote'],
      { home },
    )
    expect(send.exitCode).toBe(2)
    expect(send.json).toMatchObject({ code: 'E_USAGE' })
    expect(send.json.message).toContain('signs elsewhere')
  })

  test('fails with E_USAGE for a name that exists', async () => {
    const run = await Cli.run(['wallet', 'keys', 'create', 'claude', '--no-browser'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.cta.commands[0].command).toBe('tempo wallet keys revoke claude --local')
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'keys', 'create', 'claude'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('keys list', () => {
  test('lists the login key and the named access keys, with the amount left of each limit', async () => {
    const run = await Cli.run(['wallet', 'keys', 'list'], { home })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(
      run.json.keys.map((key: { kind: string; name: string }) => [key.name, key.kind]),
    ).toEqual([
      ['laptop', 'login'],
      ['claude', 'local'],
      ['remote', 'external'],
    ])
    expect(await entry('claude')).toMatchObject({
      expired: false,
      limits: [{ limit: '5', remaining: '5', symbol: 'pathUSD' }],
      published: false,
      revoked: false,
    })
  })

  test('reports the amount left as unknown when the chain read fails', async () => {
    const run = await Cli.run(['wallet', 'keys', 'list'], {
      env: { TEMPO_RPC_URL: 'http://127.0.0.1:9/1' },
      home,
    })
    const claude = run.json.keys.find((key: { name: string }) => key.name === 'claude')

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(claude).toMatchObject({
      limits: [{ limit: '5', remaining: null, symbol: 'pathUSD' }],
      published: null,
      revoked: null,
    })
  })

  test("shows each access key by the name on Tempo ID's connections page", async () => {
    const run = await Cli.run(['wallet', 'keys', 'list'], { home })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(
      run.json.keys.map((key: { name: string; tempoId: unknown }) => [key.name, key.tempoId]),
    ).toEqual([
      // The login names its access key after --name, as the device page showed it.
      ['laptop', { device: 'laptop', live: true }],
      ['claude', { device: 'claude', live: true }],
      ['remote', { device: 'remote', live: true }],
    ])
    expect(run.json.others).toEqual([])
  })

  test('keys without a subcommand lists the access keys too', async () => {
    const run = await Cli.run(['wallet', 'keys'], { home })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json.keys).toHaveLength(3)
  })
})

describe('--key', () => {
  test('signs with the named access key, which spends its own limit', async () => {
    const run = await Cli.run(
      ['wallet', 'send', '1', 'pathUSD', recipient, '--yes', '--key', 'claude'],
      { home },
    )

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ from: login.account.toLowerCase(), status: 'success' })
    // The chain counts the transfer and its fee, paid in pathUSD, against the limit.
    await expect
      .poll(async () => Number((await entry('claude')).limits[0].remaining))
      .toBeLessThan(4)
    expect(Number((await entry('claude')).limits[0].remaining)).toBeGreaterThan(3.9)
    expect(await entry('claude')).toMatchObject({ published: true })
    expect((await entry('laptop')).limits[0].remaining).toBe('100')
  })

  test('TEMPO_ACCESS_KEY selects the access key as --key does', async () => {
    const before = Number((await entry('claude')).limits[0].remaining)
    const run = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], {
      env: { TEMPO_ACCESS_KEY: 'claude' },
      home,
    })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    await expect
      .poll(async () => Number((await entry('claude')).limits[0].remaining))
      .toBeLessThan(before - 1)
  })

  test('fails with E_LIMIT_EXCEEDED above the access key limit', async () => {
    const run = await Cli.run(
      ['wallet', 'send', '4', 'pathUSD', recipient, '--yes', '--key', 'claude'],
      { home },
    )

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
  })

  test('fails with E_NOT_FOUND for an unknown name', async () => {
    const run = await Cli.run(
      ['wallet', 'send', '1', 'pathUSD', recipient, '--yes', '--key', 'nobody'],
      { home },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_NOT_FOUND' })
  })
})

describe('login --name', () => {
  test('refuses the name of a created access key, which would lose its private key', async () => {
    const before = await entry('claude')
    const run = await Cli.run(['wallet', 'login', '--force', '--name', 'claude', '--no-browser'], {
      home,
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'An access key named "claude" exists. Log in with another --name, or remove it from this machine first.',
    })
    expect(await entry('claude')).toMatchObject({ address: before.address, kind: 'local' })
  })

  test('ends the new session when keys create takes the name while the login waits', async () => {
    const own = Env.home()
    const first = await Users.login({ fund: false, home: own, name: 'first' })
    const pending = Cli.start(['wallet', 'login', '--force', '--name', 'agent', '--no-browser'], {
      home: own,
    })
    await pending.waitFor(/Open (\S+)/)
    const created = Cli.start(['wallet', 'keys', 'create', 'agent', '--no-browser'], { home: own })
    await Users.approveCode(created, { name: 'create-agent-race', user: first.user })
    expect((await created.done).exitCode).toBe(0)
    await Users.approveCode(pending, { name: 'login-agent-race', user: first.user })
    const run = await pending.done
    const whoami = await Cli.run(['wallet', 'whoami'], { home: own })
    await Users.login({
      args: ['--force'],
      fund: false,
      home: own,
      name: 'second',
      user: first.user,
    })
    const listed = await Cli.run(['wallet', 'keys', 'list'], { home: own })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'An access key named "agent" exists, so the login saved no access key and ended its session. Run `tempo wallet login` again with another --name.',
    })
    expect(whoami.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
    // The earlier login key belonged to the session that the new sign-in replaced.
    expect(listed.json.keys.map((key: { kind: string; name: string }) => [key.name, key.kind]))
      .toMatchInlineSnapshot(`
      [
        [
          "agent",
          "local",
        ],
        [
          "second",
          "login",
        ],
      ]
    `)
  })
})

describe('a named access key of an earlier login', () => {
  test('signs nothing for the account of a new login, and keys list reads it on its own account', async () => {
    const own = Env.home()
    const earlier = await Users.login({ args: ['--limit', '10:pathUSD'], home: own, name: 'first' })
    const running = Cli.start(['wallet', 'keys', 'create', 'agent', '--no-browser'], { home: own })
    await Users.approveCode(running, { name: 'create-agent-earlier', user: earlier.user })
    expect((await running.done).exitCode).toBe(0)
    // The chain registers the access key with its first transaction.
    const sent = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', 'agent'],
      { home: own },
    )
    expect(sent.exitCode, sent.stdout + sent.stderr).toBe(0)
    await Users.login({ args: ['--force'], home: own, name: 'second' })

    const run = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', 'agent'],
      { home: own },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message.toLowerCase()).toContain(
      `acts for ${earlier.account.toLowerCase()}, not for the account of this login`,
    )
    // keys list reads the access key on its own account, where the chain registered it.
    const listed = await Cli.run(['wallet', 'keys', 'list'], { home: own })
    expect(listed.json.keys.find((key: { name: string }) => key.name === 'agent')).toMatchObject({
      published: true,
    })
  })
})

describe('keys update', () => {
  test('replaces the access key with one of the new limit, approved on the device page', async () => {
    const before = await entry('claude')
    const running = Cli.start(
      ['wallet', 'keys', 'update', 'claude', '--limit', '20:pathUSD', '--no-browser'],
      { home },
    )
    await Users.approveCode(running, { name: 'update', user: login.user })
    const run = await running.done

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      limits: [{ limit: '20', symbol: 'pathUSD' }],
      name: 'claude',
      previous: before.address,
    })
    expect(await entry('claude')).toMatchObject({
      address: run.json.address,
      limits: [{ limit: '20', remaining: '20' }],
    })

    const send = await Cli.run(
      ['wallet', 'send', '6', 'pathUSD', recipient, '--yes', '--key', 'claude'],
      { home },
    )
    expect(send.exitCode, send.stdout + send.stderr).toBe(0)
  })

  test('replaces the login key for the same account, and a denial keeps it', async () => {
    // Tempo ID limits the emailed codes of one user, so this test logs in its own.
    const own = Env.home()
    const { account, run: first, user } = await Users.login({ fund: false, home: own })
    const previous = first.json.accessKey.address
    const args = ['wallet', 'keys', 'update', 'laptop', '--limit', '7:pathUSD', '--no-browser']
    const denied = Cli.start(args, { home: own })
    await Users.approveCode(denied, { decision: 'deny', name: 'update-login-deny', user })
    expect((await denied.done).json).toMatchObject({ code: 'E_LOGIN_DENIED' })
    const kept = await Cli.run(['wallet', 'keys', 'list'], { home: own })
    expect(kept.json.keys).toMatchObject([{ address: previous, name: 'laptop' }])

    const running = Cli.start(args, { home: own })
    await Users.approveCode(running, { name: 'update-login', user })
    const run = await running.done

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ limits: [{ limit: '7' }], name: 'laptop', previous })
    const whoami = await Cli.run(['wallet', 'whoami'], { home: own })
    expect(whoami.json).toMatchObject({ account })
  })

  test('refuses an access key whose private key an agent elsewhere holds', async () => {
    const before = await entry('remote')
    const run = await Cli.run(['wallet', 'keys', 'update', 'remote', '--limit', '2:pathUSD'], {
      home,
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'The access key "remote" signs elsewhere, so this machine cannot replace it. Create a new access key with --public-key where its private key lives, then revoke this one.',
    })
    expect(await entry('remote')).toMatchObject({ address: before.address, kind: 'external' })
  })

  test('fails with E_NOT_FOUND for an unknown name', async () => {
    const run = await Cli.run(['wallet', 'keys', 'update', 'nobody', '--limit', '1:pathUSD'], {
      home,
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_NOT_FOUND' })
  })
})

describe('keys revoke', () => {
  test('needs --yes without a terminal, and --dry-run revokes nothing', async () => {
    const unconfirmed = await Cli.run(['wallet', 'keys', 'revoke', 'claude'], { home })
    const dryRun = await Cli.run(['wallet', 'keys', 'revoke', 'claude', '--dry-run'], { home })

    expect(unconfirmed.exitCode).toBe(2)
    expect(unconfirmed.json).toMatchObject({ code: 'E_USAGE' })
    expect(dryRun.json).toMatchObject({ dryRun: true, name: 'claude' })
    expect(await entry('claude')).toMatchObject({ revoked: false })
  })

  test("names Tempo ID's connections page, since no owner of the account signs for the CLI", async () => {
    const claude = await entry('claude')
    const run = await Cli.run(['wallet', 'keys', 'revoke', 'claude', '--yes'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message).toContain(`/connections, and revoke "claude" (${claude.address})`)
    expect(run.json.cta.commands.map((command: { command: string }) => command.command)).toEqual([
      'tempo wallet keys revoke claude --local',
    ])
    expect(await entry('claude')).toMatchObject({ address: claude.address })
  })

  test('--local removes the access key from this machine, and needs --yes without a terminal', async () => {
    const refused = await Cli.run(['wallet', 'keys', 'revoke', 'claude', '--local'], { home })
    expect(refused.json).toMatchObject({ code: 'E_USAGE' })
    expect(await entry('claude')).toBeDefined()

    const run = await Cli.run(['wallet', 'keys', 'revoke', 'claude', '--local', '--yes'], { home })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ dryRun: false, name: 'claude' })
    expect(await entry('claude')).toBeUndefined()
  })
})

describe('keys refresh', () => {
  test('replaces the login key with a new one of the same name and limits', async () => {
    const before = await entry('laptop')
    const running = Cli.start(['wallet', 'keys', 'refresh', '--no-browser'], { home })
    await Users.approveCode(running, { name: 'refresh', user: login.user })
    const run = await running.done

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      limits: [{ limit: '100', symbol: 'pathUSD' }],
      name: 'laptop',
      previous: before.address,
    })
    expect(run.json.address).not.toBe(before.address)
    expect((await entry('laptop')).address).toBe(run.json.address)

    const send = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], { home })
    expect(send.exitCode, send.stderr).toBe(0)
  })

  test('refuses the approval of another account, and keeps the login', async () => {
    const before = await entry('laptop')
    const running = Cli.start(['wallet', 'keys', 'refresh', '--no-browser'], { home })

    await expect(
      Users.approveCode(running, { name: 'refresh-other', user: Users.create() }),
    ).rejects.toThrow('The terminal is asking for a different Tempo Account.')

    running.kill()
    await running.done
    const whoami = await Cli.run(['wallet', 'whoami'], { home })
    expect(whoami.json).toMatchObject({ account: login.account })
    expect(await entry('laptop')).toMatchObject({ address: before.address })
    const send = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], { home })
    expect(send.exitCode, send.stderr).toBe(0)
  })

  test('refuses another account that Tempo ID lets approve, and keeps the login', async () => {
    // The device page refuses other accounts, so a proxy drops the account that the grant names,
    // and the approval of another account reaches the CLI's own check.
    const url = Env.stack()!.TEMPO_ID_URL!
    const revocations: number[] = []
    const proxy = Http.createServer(async (request, response) => {
      const body = new URLSearchParams(
        await new Response(Readable.toWeb(request) as ReadableStream).text(),
      )
      const grant = body.get('key_authorization')
      if (grant) {
        const named = JSON.parse(Buffer.from(grant, 'base64url').toString())
        delete named.account
        body.set('key_authorization', Buffer.from(JSON.stringify(named)).toString('base64url'))
      }
      const answer = await fetch(new URL(request.url!, url), {
        body: request.method === 'POST' ? body : null,
        method: request.method!,
      })
      if (request.url === '/oauth2/revoke') revocations.push(answer.status)
      response.writeHead(answer.status, { 'content-type': 'application/json' })
      response.end(await answer.text())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = proxy.address() as AddressInfo
      // The store keeps a session for each origin of Tempo ID, so the login uses the proxy too.
      const options = { env: { TEMPO_ID_URL: `http://127.0.0.1:${port}` }, home: Env.home() }
      const { account, run: first } = await Users.login({ ...options, fund: false })
      const running = Cli.start(['wallet', 'keys', 'refresh', '--no-browser'], options)
      await Users.approveCode(running, { name: 'refresh-unnamed', user: Users.create() })
      const run = await running.done

      expect(run.exitCode, run.stdout + run.stderr).toBe(2)
      expect(run.json).toMatchObject({ code: 'E_USAGE' })
      expect(run.json.message).toContain(`not for ${account}, the account of this login.`)
      expect(run.json.cta.commands[0].command).toBe('tempo wallet login --force --network local')
      // The CLI exits only after Tempo ID revokes the refresh token of the refused approval.
      expect(revocations).toEqual([200])
      const whoami = await Cli.run(['wallet', 'whoami'], options)
      expect(whoami.json).toMatchObject({
        account,
        key: { address: first.json.accessKey.address, name: 'laptop' },
      })
    } finally {
      proxy.close()
    }
  })

  test("keeps the session's account when the saved login key names another account", async () => {
    // Another Tempo CLI can replace the session in the store, and leave this CLI's login key there.
    const own = Env.home()
    const { account, user } = await Users.login({ fund: false, home: own })
    const file = Path.join(own, 'id', 'store.local.json')
    const store = JSON.parse(Fs.readFileSync(file, 'utf8'))
    store['tempo-wallet:keys'].value[0].account = recipient
    Fs.writeFileSync(file, JSON.stringify(store))

    const running = Cli.start(['wallet', 'keys', 'refresh', '--no-browser'], { home: own })
    await Users.approveCode(running, { name: 'refresh-stale', user })
    const run = await running.done

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    const whoami = await Cli.run(['wallet', 'whoami'], { home: own })
    expect(whoami.json).toMatchObject({ account, key: { address: run.json.address } })
    const saved = JSON.parse(Fs.readFileSync(file, 'utf8'))['tempo-wallet:keys'].value
    expect(saved).toMatchObject([{ account, address: run.json.address, kind: 'login' }])
  })
})

describe('logout --disconnect', () => {
  test("ends the CLI's connection, and lists its live access keys to revoke on Tempo ID", async () => {
    const own = Env.home()
    await Users.login({ args: ['--limit', '10:pathUSD'], home: own, name: 'laptop' })
    const laptop = await Cli.run(['wallet', 'keys', 'list'], { home: own })
    // The chain registers an access key with its first transaction, so the login key transacts.
    await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], { home: own })

    const unconfirmed = await Cli.run(['wallet', 'logout', '--disconnect'], { home: own })
    expect(unconfirmed.exitCode).toBe(2)

    const run = await Cli.run(['wallet', 'logout', '--disconnect', '--yes'], { home: own })
    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ loggedOut: true, removed: ['laptop'] })
    const address = laptop.json.keys[0].address.toLowerCase()
    // The pinned `id-dev` image predates tempoxyz/id#1449: its disconnection revokes the access keys
    // and lists none, where a later Tempo ID lists the login key. Either way, only the login key.
    expect(
      run.json.remaining.every(
        (key: { address: string; name: string | null }) =>
          key.address.toLowerCase() === address && key.name === 'laptop',
      ),
    ).toMatchInlineSnapshot(`true`)
  })
})

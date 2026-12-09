/**
 * `tempo wallet config get`, `set`, and `unset`, against the settings file under the test's
 * `TEMPO_HOME`, with each `rpc-url` checked against the local node.
 * @module
 */
import * as Fs from 'node:fs'
import * as Net from 'node:net'
import * as Path from 'node:path'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

/** The stack's node, which serves chain 1337. */
const rpcUrl = 'http://127.0.0.1:18545/1'

/** Returns the config file of `home`, parsed, or `undefined` without one. */
function saved(home: string) {
  const file = Path.join(home, 'wallet', 'config.json')
  return Fs.existsSync(file) ? JSON.parse(Fs.readFileSync(file, 'utf8')) : undefined
}

/** Returns a local port that nothing listens on. */
async function closedPort() {
  const server = Net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as Net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('config get', () => {
  test('shows each setting, its value, and its source', async () => {
    const run = await Cli.run(['wallet', 'config', 'get'], {
      env: { TEMPO_RPC_URL: undefined },
      home: Env.home(),
    })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchInlineSnapshot(`
      {
        "funding": {
          "source": "default",
          "value": "tempo",
        },
        "max-spend": {
          "source": "default",
          "value": "10",
        },
        "network": {
          "source": "env",
          "value": "local",
        },
        "rpc-url": {
          "local": {
            "source": "default",
            "value": "http://127.0.0.1:18545/1",
          },
          "mainnet": {
            "source": "default",
            "value": "https://rpc.tempo.xyz",
          },
          "testnet": {
            "source": "default",
            "value": "https://rpc.moderato.tempo.xyz",
          },
        },
      }
    `)
  })

  test('renders a table of the settings at a terminal', async () => {
    const run = await Cli.run(['wallet', 'config', 'get'], {
      env: { NO_COLOR: '1', TEMPO_RPC_URL: undefined },
      home: Env.home(),
      tty: true,
    })

    expect(run.exitCode).toBe(0)
    expect(run.stdout).toMatchInlineSnapshot(`
      "SETTING          VALUE                           SOURCE
      funding          tempo                           default
      max-spend        10                              default
      network          local                           env
      rpc-url.local    http://127.0.0.1:18545/1        default
      rpc-url.mainnet  https://rpc.tempo.xyz           default
      rpc-url.testnet  https://rpc.moderato.tempo.xyz  default
      "
    `)
  })

  test('`config` without a subcommand shows every setting', async () => {
    const run = await Cli.run(['wallet', 'config'], { home: Env.home() })

    expect(run.exitCode).toBe(0)
    expect(Object.keys(run.json)).toEqual(['funding', 'max-spend', 'network', 'rpc-url'])
  })

  test('shows one setting, with --network as the flag source', async () => {
    const run = await Cli.run(['wallet', 'config', 'get', 'network', '--network', 'testnet'], {
      home: Env.home(),
    })

    expect(run.json).toMatchInlineSnapshot(`
      {
        "network": {
          "source": "flag",
          "value": "testnet",
        },
      }
    `)
  })

  test('environment variables override the saved values', async () => {
    const run = await Cli.run(['wallet', 'config', 'get', 'max-spend'], {
      env: { TEMPO_MAX_SPEND: '3' },
      home: Env.home(),
    })

    expect(run.json).toMatchInlineSnapshot(`
      {
        "max-spend": {
          "source": "env",
          "value": "3",
        },
      }
    `)
  })

  test('a .env file in the working directory sets no setting', async () => {
    const cwd = Fs.mkdtempSync(Path.join(Env.home(), 'cwd-'))
    Fs.writeFileSync(Path.join(cwd, '.env'), 'TEMPO_MAX_SPEND=999\n')

    const run = await Cli.run(['wallet', 'config', 'get', 'max-spend'], { cwd, home: Env.home() })

    expect(run.json).toMatchInlineSnapshot(`
      {
        "max-spend": {
          "source": "default",
          "value": "10",
        },
      }
    `)
  })

  test('fails with E_USAGE for an unknown setting', async () => {
    const run = await Cli.run(['wallet', 'config', 'get', 'credits'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message: 'Unknown setting "credits". Use one of: funding, max-spend, network, rpc-url.',
    })
  })

  test("reads the earlier CLI's settings, saved under their names", async () => {
    const home = Env.home()
    Fs.mkdirSync(Path.join(home, 'wallet'), { recursive: true })
    Fs.writeFileSync(
      Path.join(home, 'wallet', 'config.json'),
      JSON.stringify({ 'max-spend': '1', 'rpc-url': { local: rpcUrl } }),
    )
    const spend = await Cli.run(['wallet', 'config', 'get', 'max-spend'], {
      env: { TEMPO_MAX_SPEND: undefined },
      home,
    })
    const rpc = await Cli.run(['wallet', 'config', 'get', 'rpc-url'], {
      env: { TEMPO_RPC_URL: undefined },
      home,
    })

    expect(spend.json).toMatchInlineSnapshot(`
      {
        "max-spend": {
          "source": "config",
          "value": "1",
        },
      }
    `)
    expect(rpc.json).toMatchInlineSnapshot(`
      {
        "rpc-url": {
          "local": {
            "source": "config",
            "value": "http://127.0.0.1:18545/1",
          },
          "mainnet": {
            "source": "default",
            "value": "https://rpc.tempo.xyz",
          },
          "testnet": {
            "source": "default",
            "value": "https://rpc.moderato.tempo.xyz",
          },
        },
      }
    `)
  })

  test('fails with E_USAGE for a config file that holds no JSON object', async () => {
    const home = Env.home()
    Fs.mkdirSync(Path.join(home, 'wallet'), { recursive: true })
    Fs.writeFileSync(Path.join(home, 'wallet', 'config.json'), 'not json')
    const run = await Cli.run(['wallet', 'config', 'get'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json.code).toBe('E_USAGE')
    expect(run.json.message).toContain('holds no valid JSON object')
  })

  test('fails with E_USAGE for an invalid saved value, and `unset` removes it', async () => {
    const home = Env.home()
    Fs.mkdirSync(Path.join(home, 'wallet'), { recursive: true })
    Fs.writeFileSync(Path.join(home, 'wallet', 'config.json'), JSON.stringify({ maxSpend: 'lots' }))
    const run = await Cli.run(['wallet', 'config', 'get'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message: expect.stringContaining(
        'holds an invalid max-spend. Run `tempo wallet config unset max-spend` to remove it.',
      ),
    })

    const unset = await Cli.run(['wallet', 'config', 'unset', 'max-spend', '--yes'], { home })
    expect(unset.json).toEqual({ 'max-spend': { source: 'default', value: '10' } })
    expect(saved(home)).toEqual({})
  })
})

describe('config set', () => {
  test('saves max-spend with --yes, readable only by the user', async () => {
    const home = Env.home()
    const run = await Cli.run(['wallet', 'config', 'set', 'max-spend', '5', '--yes'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({ 'max-spend': { source: 'config', value: '5' } })
    expect(saved(home)).toEqual({ maxSpend: '5' })
    expect(Fs.statSync(Path.join(home, 'wallet', 'config.json')).mode & 0o777).toBe(0o600)

    const get = await Cli.run(['wallet', 'config', 'get', 'max-spend'], { home })
    expect(get.json).toEqual({ 'max-spend': { source: 'config', value: '5' } })
  })

  test('without --yes and without a terminal, fails with E_USAGE and the command that confirms', async () => {
    const home = Env.home()
    const run = await Cli.run(['wallet', 'config', 'set', 'max-spend', '5'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'Saving max-spend changes what later commands use: nothing becomes 5. Run `tempo wallet config set max-spend 5 --yes` to confirm.',
    })
    expect(run.stdout).toContain('config set max-spend 5 --yes')
    expect(saved(home)).toBeUndefined()
  })

  test('saving the value that is saved already needs no confirmation', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'config', 'set', 'max-spend', '5', '--yes'], { home })
    const run = await Cli.run(['wallet', 'config', 'set', 'max-spend', '5'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({ 'max-spend': { source: 'config', value: '5' } })
  })

  test('saves the network, which later commands use without TEMPO_NETWORK', async () => {
    const home = Env.home()
    const env = { TEMPO_NETWORK: undefined }
    const run = await Cli.run(['wallet', 'config', 'set', 'network', 'moderato', '--yes'], {
      env,
      home,
    })

    expect(run.json).toEqual({ network: { source: 'config', value: 'testnet' } })
    expect(saved(home)).toEqual({ network: 'testnet' })
  })

  test('fails with E_USAGE for an invalid value', async () => {
    const home = Env.home()
    const [zero, decimals, network, url] = await Promise.all([
      Cli.run(['wallet', 'config', 'set', 'max-spend', '0', '--yes'], { home }),
      Cli.run(['wallet', 'config', 'set', 'max-spend', '1.1234567', '--yes'], { home }),
      Cli.run(['wallet', 'config', 'set', 'network', 'devnet', '--yes'], { home }),
      Cli.run(['wallet', 'config', 'set', 'rpc-url', 'ftp://127.0.0.1/', '--yes'], { home }),
    ])

    for (const run of [zero, decimals, network, url]) {
      expect(run.exitCode).toBe(2)
      expect(run.json.code).toBe('E_USAGE')
    }
    expect(zero.json.message).toBe(
      '"0" is no max-spend. Pass a positive amount in payment token units, with at most 6 decimal places, such as 5.',
    )
    expect(network.json.message).toBe('"devnet" is no network. Pass mainnet, testnet, or local.')
    expect(url.json.message).toBe('"ftp://127.0.0.1/" is no rpc-url. Pass an http(s) URL.')
    expect(saved(home)).toBeUndefined()
  })

  test('saves an rpc-url for the network once the node answers its chain, and redacts its credential', async () => {
    const home = Env.home()
    const env = { TEMPO_RPC_URL: undefined }
    const run = await Cli.run(
      ['wallet', 'config', 'set', 'rpc-url', `${rpcUrl}?key=secret`, '--network', 'local', '--yes'],
      { env, home },
    )

    expect(run.exitCode).toBe(0)
    expect(run.json['rpc-url']).toEqual({
      local: { source: 'config', value: 'http://127.0.0.1:18545/1?key=***' },
      mainnet: { source: 'default', value: 'https://rpc.tempo.xyz' },
      testnet: { source: 'default', value: 'https://rpc.moderato.tempo.xyz' },
    })
    expect(run.stdout).not.toContain('secret')
    expect(saved(home)).toEqual({ rpcUrls: { local: `${rpcUrl}?key=secret` } })

    // Later commands read the chain through the saved URL.
    const balance = await Cli.run(['wallet', 'config', 'get', 'rpc-url'], { env, home })
    expect(balance.json['rpc-url'].local.source).toBe('config')
  })

  test('the rpc-url confirmation names a placeholder in place of the URL', async () => {
    const run = await Cli.run(['wallet', 'config', 'set', 'rpc-url', `${rpcUrl}?key=secret`], {
      home: Env.home(),
    })

    expect(run.exitCode).toBe(2)
    expect(run.json.message).toBe(
      'Saving rpc-url for local changes what later commands use: nothing becomes http://127.0.0.1:18545/1?key=***. Run `tempo wallet config set rpc-url <rpc-url> --network local --yes` to confirm.',
    )
    expect(run.stdout).not.toContain('secret')
  })

  test('refuses an rpc-url of another chain', async () => {
    const home = Env.home()
    const run = await Cli.run(
      ['wallet', 'config', 'set', 'rpc-url', rpcUrl, '--network', 'testnet', '--yes'],
      {
        env: { TEMPO_CHAIN_ID: undefined },
        home,
      },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'The rpc-url serves chain 1337, not testnet (chain 42431), so it was not saved. Pass the network that it serves with --network.',
    })
    expect(saved(home)).toBeUndefined()
  })

  test('refuses an rpc-url that does not answer', async () => {
    const home = Env.home()
    const run = await Cli.run(
      ['wallet', 'config', 'set', 'rpc-url', `http://127.0.0.1:${await closedPort()}/`, '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE', retryable: true })
    expect(run.json.message).toContain('did not answer eth_chainId')
    expect(saved(home)).toBeUndefined()
  })
})

describe('config unset', () => {
  test('removes a saved setting, so its default applies', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'config', 'set', 'max-spend', '7', '--yes'], { home })
    const refused = await Cli.run(['wallet', 'config', 'unset', 'max-spend'], { home })

    expect(refused.exitCode).toBe(2)
    expect(refused.json.message).toBe(
      'Removing max-spend changes what later commands use: 7 becomes nothing. Run `tempo wallet config unset max-spend --yes` to confirm.',
    )

    const run = await Cli.run(['wallet', 'config', 'unset', 'max-spend', '--yes'], { home })
    expect(run.json).toEqual({ 'max-spend': { source: 'default', value: '10' } })
    expect(saved(home)).toEqual({})
  })

  test('removes the rpc-url of one network only', async () => {
    const home = Env.home()
    const env = { TEMPO_RPC_URL: undefined }
    await Cli.run(['wallet', 'config', 'set', 'rpc-url', rpcUrl, '--network', 'local', '--yes'], {
      env,
      home,
    })
    await Cli.run(['wallet', 'config', 'set', 'max-spend', '2', '--yes'], { env, home })
    const run = await Cli.run(
      ['wallet', 'config', 'unset', 'rpc-url', '--network', 'local', '--yes'],
      { env, home },
    )

    expect(run.json['rpc-url'].local).toEqual({ source: 'default', value: rpcUrl })
    expect(saved(home)).toEqual({ maxSpend: '2' })
  })

  test('removing a setting that is not saved needs no confirmation', async () => {
    const run = await Cli.run(['wallet', 'config', 'unset', 'network'], { home: Env.home() })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({ network: { source: 'env', value: 'local' } })
  })
})

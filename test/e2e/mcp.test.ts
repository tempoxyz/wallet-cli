/**
 * `tempo wallet mcp add`, which registers the MCP server pinned to a named access key, and the MCP
 * server that it registers, against the local Tempo ID and node. A new access key is approved on
 * the real device page.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const home = Env.home()
let login: Awaited<ReturnType<typeof Users.login>>

/** Returns the MCP servers of the Amp settings in `home`. */
function servers() {
  const file = Path.join(home, '.config', 'amp', 'settings.json')
  return JSON.parse(Fs.readFileSync(file, 'utf8'))['amp.mcpServers']
}

beforeAll(async () => {
  login = await Users.login({ args: ['--limit', '100:pathUSD'], home, name: 'laptop' })
})

describe('mcp add', () => {
  test('approves an access key named mcp with its own limit, and registers the server pinned to it', async () => {
    const running = Cli.start(
      ['wallet', 'mcp', 'add', '--agent', 'amp', '--limit', '2:pathUSD/1d', '--no-browser'],
      { home },
    )
    await Users.approveCode(running, { name: 'mcp-add', user: login.user })
    const run = await running.done

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      agents: ['Amp'],
      command: 'tempo wallet --key mcp --network local --mcp',
      created: true,
      key: { limits: [{ limit: '2', period: '1d', symbol: 'pathUSD' }], name: 'mcp' },
      name: 'tempo-wallet',
    })
    expect(servers()['tempo-wallet']).toMatchObject({
      args: ['wallet', '--key', 'mcp', '--network', 'local', '--mcp'],
      command: 'tempo',
    })
  })

  test('--key registers an access key that exists, with no approval', async () => {
    const run = await Cli.run(['wallet', '--key', 'laptop', 'mcp', 'add', '--agent', 'amp'], {
      home,
    })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      command: 'tempo wallet --key laptop --network local --mcp',
      created: false,
      key: { name: 'laptop' },
    })
  })

  test('mcp doctor stays the built-in check of the MCP server', async () => {
    const run = await Cli.run(['wallet', 'mcp', 'doctor'], { home })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ ok: true })
  })
})

describe('mcp server', () => {
  test.each([[['--key', 'mcp']], [['--key=mcp']]])(
    'refuses a tool call that names another access key than the one %j pins',
    async (key) => {
      const server = Cli.start(['wallet', ...key, '--mcp'], { home, human: true })
      const send = (message: object) => server.input(`${JSON.stringify(message)}\n`)
      send({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
          protocolVersion: '2024-11-05',
        },
      })
      await server.waitFor(/"id":1/)
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      send({
        id: 2,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { arguments: { key: 'laptop' }, name: 'whoami' },
          name: 'call_read_tool',
        },
      })

      await server.waitFor(/This MCP server signs only with the access key \\"mcp\\"/)
      send({
        id: 5,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { arguments: { network: 'testnet' }, name: 'whoami' },
          name: 'call_read_tool',
        },
      })
      await server.waitFor(/This MCP server signs only on local[^\n]*"id":5/)
      send({
        id: 3,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { arguments: { local: true, name: 'laptop', yes: true }, name: 'keys_revoke' },
          name: 'call_write_tool',
        },
      })
      await server.waitFor(/acts only on the access key \\"mcp\\"[^\n]*"id":3/)
      send({
        id: 4,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          arguments: { arguments: { yes: true }, name: 'logout' },
          name: 'call_write_tool',
        },
      })
      await server.waitFor(/acts only on the access key \\"mcp\\"[^\n]*"id":4/)
      const keys = await Cli.run(['wallet', 'keys', 'list'], { home })

      expect(keys.json.keys.map((key: { name: string }) => key.name)).toContain('laptop')
      server.kill()
    },
  )

  test('takes its own --network in any spelling, and refuses doctor --fix', async () => {
    const server = Cli.start(['wallet', '--key', 'laptop', '--network', ' LOCAL ', '--mcp'], {
      home,
      human: true,
    })
    const send = (message: object) => server.input(`${JSON.stringify(message)}\n`)
    send({
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
        protocolVersion: '2024-11-05',
      },
    })
    await server.waitFor(/"id":1/)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({
      id: 2,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { arguments: { arguments: {}, name: 'whoami' }, name: 'call_read_tool' },
    })
    const reply = await server.waitFor(/[^\n]*"id":2[^\n]*/)
    send({
      id: 3,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: { arguments: { fix: true, yes: true }, name: 'doctor' },
        name: 'call_write_tool',
      },
    })
    await server.waitFor(/acts only on the access key \\"laptop\\"[^\n]*"id":3/)
    server.kill()

    expect(reply[0]).toContain('\\"network\\":\\"local\\"')
  })

  test('keeps the network that it resolved at start when the saved network changes', async () => {
    await Cli.run(['wallet', 'config', 'set', 'network', 'local', '--yes'], { home })
    const server = Cli.start(['wallet', '--key', 'laptop', '--mcp'], {
      env: { TEMPO_NETWORK: undefined },
      home,
      human: true,
    })
    const send = (message: object) => server.input(`${JSON.stringify(message)}\n`)
    send({
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
        protocolVersion: '2024-11-05',
      },
    })
    await server.waitFor(/"id":1/)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await Cli.run(['wallet', 'config', 'set', 'network', 'testnet', '--yes'], { home })
    send({
      id: 2,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { arguments: { arguments: {}, name: 'whoami' }, name: 'call_read_tool' },
    })

    const reply = await server.waitFor(/[^\n]*"id":2[^\n]*/)
    server.kill()
    await Cli.run(['wallet', 'config', 'unset', 'network', '--yes'], { home })

    expect(reply[0]).toContain('\\"network\\":\\"local\\"')
  })
})

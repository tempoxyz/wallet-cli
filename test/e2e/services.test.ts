/**
 * `tempo wallet services list`, `search`, and `show` against the local MPP server's directory
 * fixture, which `TEMPO_SERVICES_URL` names.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Mpp from '../stack/Mpp.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

let server: Mpp.Server

beforeAll(async () => {
  server = await Mpp.start()
})

afterAll(async () => {
  await server?.close()
})

/** Returns the environment that points the CLI at the server's directory. */
function env() {
  return { TEMPO_SERVICES_URL: server.url('/directory') }
}

describe('services', () => {
  test('list shows each service with a slug ID', async () => {
    const run = await Cli.run(['wallet', 'services', 'list'], { env: env(), home: Env.home() })

    expect(run.exitCode).toBe(0)
    expect(run.json.services.map((service: { id: string }) => service.id)).toEqual([
      'fortune',
      'weather',
    ])
    expect(run.json).toMatchObject({ fetchedAt: null, total: 2 })
    expect(run.json.services[0]).toEqual({
      categories: ['ai'],
      description: 'Fortunes for a cent each.',
      endpointCount: 2,
      id: 'fortune',
      name: 'Fortune Teller',
      serviceUrl: server.origin,
      tags: ['fortune', 'demo'],
      url: `${server.origin}/`,
    })
  })

  test('services without a subcommand lists the services', async () => {
    const run = await Cli.run(['wallet', 'services'], { env: env(), home: Env.home() })

    expect(run.exitCode).toBe(0)
    expect(run.json.total).toBe(2)
  })

  test('search matches every word, and an empty match is no error', async () => {
    const home = Env.home()
    const found = await Cli.run(['wallet', 'services', 'search', 'demo fortune'], {
      env: env(),
      home,
    })
    const tag = await Cli.run(['wallet', 'services', 'search', 'forecast'], { env: env(), home })
    const none = await Cli.run(['wallet', 'services', 'search', 'fortune forecast'], {
      env: env(),
      home,
    })

    expect(found.json.services.map((service: { id: string }) => service.id)).toEqual(['fortune'])
    expect(tag.json.services.map((service: { id: string }) => service.id)).toEqual(['weather'])
    expect(none.exitCode).toBe(0)
    expect(none.json).toMatchObject({ services: [], total: 0 })
  })

  test('search refuses a query of more than 16 words', async () => {
    const query = Array.from({ length: 17 }, (_, index) => `w${index}`).join(' ')
    const run = await Cli.run(['wallet', 'services', 'search', query], {
      env: env(),
      home: Env.home(),
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('show lists the endpoints, their prices, and the docs', async () => {
    const run = await Cli.run(['wallet', 'services', 'show', 'fortune'], {
      env: env(),
      home: Env.home(),
    })

    expect(run.exitCode).toBe(0)
    expect(run.json.docs).toEqual({
      apiReference: null,
      homepage: `${server.origin}/`,
      llmsTxt: `${server.origin}/llms.txt`,
      openapi: null,
    })
    expect(run.json.endpoints).toEqual([
      {
        description: 'One fortune',
        method: 'GET',
        path: '/charge',
        payment: {
          decimals: 6,
          intent: 'charge',
          price: '0.01',
          rawAmount: '10000',
          unitType: null,
        },
      },
      {
        description: 'A fortune for each request of a session',
        method: 'GET',
        path: '/session',
        payment: {
          decimals: 6,
          intent: 'session',
          price: '0.01',
          rawAmount: '10000',
          unitType: 'request',
        },
      },
    ])
  })

  test('show quotes a suggested URL that holds shell syntax, and reads impossible decimals as none', async () => {
    const run = await Cli.run(['wallet', 'services', 'show', 'hostile'], {
      env: { TEMPO_SERVICES_URL: server.url('/directory/hostile') },
      home: Env.home(),
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.cta.commands[0].command).toBe(
      `tempo request --dry-run '${server.origin}/x;$(id)'`,
    )
    expect(
      run.json.endpoints.map(
        (endpoint: { payment: { decimals: number | null } }) => endpoint.payment.decimals,
      ),
    ).toEqual([null, null, null])
  })

  test('show suggests close IDs for an unknown ID', async () => {
    const run = await Cli.run(['wallet', 'services', 'show', 'fortun'], {
      env: env(),
      home: Env.home(),
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_NOT_FOUND' })
    expect(run.json.message).toContain('Did you mean fortune?')
  })

  test('a cached copy serves while the directory is down, and --refresh falls back to it', async () => {
    const home = Env.home()
    await Cli.run(['wallet', 'services', 'list'], { env: env(), home })
    const down = { TEMPO_SERVICES_URL: 'http://127.0.0.1:9/directory' }

    const cached = await Cli.run(['wallet', 'services', 'list'], { env: down, home })
    expect(cached.exitCode).toBe(0)
    expect(cached.json).toMatchObject({ fetchedAt: null, total: 2 })

    const refreshed = await Cli.run(['wallet', 'services', 'list', '--refresh'], {
      env: down,
      home,
    })
    expect(refreshed.exitCode).toBe(0)
    expect(refreshed.json.fetchedAt).toEqual(expect.any(String))
    expect(refreshed.stderr).toContain('Cannot fetch the service directory')
    expect(Fs.existsSync(Path.join(home, 'wallet', 'services-cache.json'))).toBe(true)
  })

  test('fails with E_NETWORK when the directory is down and no copy exists', async () => {
    const run = await Cli.run(['wallet', 'services', 'list'], {
      env: { TEMPO_SERVICES_URL: 'http://127.0.0.1:9/directory' },
      home: Env.home(),
    })

    expect(run.exitCode).toBe(3)
    expect(run.json).toMatchObject({ code: 'E_NETWORK', retryable: true })
  })

  test('fails with E_HTTP for an error status', async () => {
    const run = await Cli.run(['wallet', 'services', 'list'], {
      env: { TEMPO_SERVICES_URL: server.url('/error') },
      home: Env.home(),
    })

    expect(run.exitCode).toBe(3)
    expect(run.json).toMatchObject({ code: 'E_HTTP' })
  })
})

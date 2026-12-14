/**
 * Cross-chain funding: `tempo request --funding auto` bridges the shortfall of an EVM payment from
 * the Tempo Account to the remote payer through the stack's Relay and Stargate stand-ins, then
 * pays. `tempo wallet funding list` and `funding recover` read and settle the saved attempts.
 * @module
 */
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import * as Chain from '../stack/Chain.ts'
import * as Evm from '../stack/Evm.ts'
import * as Mpp from '../stack/Mpp.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const home = Env.home()
let server: Mpp.Server

beforeAll(async () => {
  server = await Mpp.start()
})

afterAll(async () => {
  await server?.close()
})

/** Returns `TEMPO_DEV_CHAINS` without Stargate, so Relay is the only route. */
function withoutStargate() {
  const chains = JSON.parse(Env.stack()!.TEMPO_DEV_CHAINS!)
  delete chains.tempo['1337'].stargate
  return JSON.stringify(chains)
}

/** Returns the JSON error that a failed run writes to stderr. */
function failure(run: Cli.Run) {
  return JSON.parse(run.stderr.slice(run.stderr.indexOf('{')))
}

describe('request --funding auto', () => {
  beforeAll(async () => {
    // The bridges take AlphaUSD, and the fees go in pathUSD, so the access key limits both.
    await Users.login({
      args: ['--limit', '100:pathUSD', '--limit', '100:AlphaUSD', '--scope', 'bridge'],
      home,
      name: 'laptop',
    })
  })
  test('bridges the USDC to the remote payer through Relay, then pays the EVM offer', async () => {
    const run = await Cli.run(['request', '--funding', 'auto', server.url('/evm')], {
      env: { TEMPO_DEV_CHAINS: withoutStargate() },
      home,
      human: true,
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stdout).toBe('{"fortune":"Paid in USDC with MPP."}')
    expect(run.stderr).toMatch(/Bridging .* to 0x[0-9a-fA-F]{40} on base through Relay \(request /)
    expect(run.stderr).toMatch(/Paid 0\.01 USDC on base/)

    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    const payer = keys.json.remotePayer as `0x${string}`
    expect(payer).toMatch(/^0x[0-9a-fA-F]{40}$/)
    // The bridge delivered only the shortfall, which the payment spent.
    expect(await Evm.balance(payer)).toBe(0n)

    const backup = Path.join(home, 'id', 'remote-payers.json')
    expect(Fs.statSync(backup).mode & 0o777).toBe(0o600)
    // Compare only the addresses, so a failure prints no private key.
    const saved = JSON.parse(Fs.readFileSync(backup, 'utf8')) as {
      payers: Record<string, { address: string }>
    }
    expect(Object.values(saved.payers).map((entry) => entry.address)).toEqual([payer])

    const list = await Cli.run(['wallet', 'funding', 'list'], { home })
    expect(list.json).toMatchObject({ network: 'local', operations: [], total: 0 })
  })

  test('refuses a bridge above --max-funding-spend, and nothing moves', async () => {
    const run = await Cli.run(
      ['request', '--funding', 'auto', '--max-funding-spend', '0.000001', server.url('/evm')],
      { home },
    )

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
    expect(failure(run).message).toContain('more than --max-funding-spend. Nothing moved.')
  })

  test('without --funding auto, a payer short of the USDC fails with E_INSUFFICIENT_FUNDS', async () => {
    const run = await Cli.run(['request', server.url('/evm')], {
      env: { TEMPO_FUNDING: 'tempo' },
      home,
    })

    expect(run.exitCode).toBe(4)
    expect(failure(run)).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
    expect(failure(run).message).toContain('The remote payer 0x')
  })

  test('the funding setting turns cross-chain funding on', async () => {
    const set = await Cli.run(['wallet', 'config', 'set', 'funding', 'auto', '--yes'], { home })
    const run = await Cli.run(['request', server.url('/evm')], { home })
    await Cli.run(['wallet', 'config', 'unset', 'funding', '--yes'], { home })

    expect(set.exitCode, set.stderr).toBe(0)
    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ fortune: 'Paid in USDC with MPP.' })
  })
  test('bridges through Stargate where Relay does not route', async () => {
    const run = await Cli.run(['request', '--funding', 'auto', server.url('/evm')], {
      env: { TEMPO_RELAY_URL: '' },
      home,
      human: true,
    })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stderr).toMatch(/Bridging .* to 0x[0-9a-fA-F]{40} on base through Stargate/)
    expect(run.stdout).toBe('{"fortune":"Paid in USDC with MPP."}')
  })

  test('whoami shows the remote payer and its USDC on base', async () => {
    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    await Evm.mint({ amount: 30_000n, to: keys.json.remotePayer })
    const run = await Cli.run(['wallet', 'whoami'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.remotePayer).toEqual({
      address: keys.json.remotePayer,
      balances: [{ amount: '0.03', network: 'base' }],
    })
  })

  test('pays from the USDC that the remote payer holds, with no bridge, once earlier bridges settle', async () => {
    // An earlier attempt to the payer that never started holds none of its USDC.
    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    const directory = Path.join(home, 'id', 'funding', 'attempts')
    Fs.mkdirSync(directory, { recursive: true })
    const id = crypto.randomUUID()
    const record = {
      attemptId: id,
      createdAt: Math.floor(Date.now() / 1000) - 3600,
      destination: { chainId: Evm.chainId, name: 'base' },
      fingerprint: 'f',
      payer: keys.json.remotePayer,
      requirement: { amount: '10000', asset: Evm.usdc.address, network: `eip155:${Evm.chainId}` },
      source: '0x0000000000000000000000000000000000000002',
      tempoChainId: 1337,
      url: 'https://example.com',
    }
    const hash = Crypto.createHash('sha256').update(id).digest('hex')
    Fs.writeFileSync(Path.join(directory, `${hash}.json`), JSON.stringify(record))

    const run = await Cli.run(['request', '--funding', 'auto', server.url('/x402')], {
      home,
      human: true,
    })
    const list = await Cli.run(['wallet', 'funding', 'list'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stderr).not.toContain('Bridging')
    expect(run.stdout).toBe('{"fortune":"Paid in USDC with x402."}')
    expect(list.json.total).toBe(0)
  })
})

describe('funding', () => {
  test('an earlier bridge that can still deliver blocks a payment only when the USDC cannot cover both', async () => {
    const home = Env.home()
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Chain.fund(payer)
    const first = await Cli.run(
      ['request', '--funding', 'auto', '--private-key', privateKey, server.url('/evm')],
      {
        env: { TEMPO_DEV_CHAINS: withoutStargate() },
        home,
      },
    )
    expect(first.exitCode, first.stderr).toBe(0)
    const operations = Path.join(home, 'id', 'funding', 'operations')
    const { id } = Fs.readdirSync(operations)
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => JSON.parse(Fs.readFileSync(Path.join(operations, entry), 'utf8')).operation)
      .find((operation) => operation.route === 'relay')
    const attempt = Path.join(
      home,
      'id',
      'funding',
      'attempts',
      `${Crypto.createHash('sha256').update(id).digest('hex')}.json`,
    )
    const earlier = (amount: string, fingerprint = 'f') =>
      Fs.writeFileSync(
        attempt,
        JSON.stringify({
          attemptId: id,
          createdAt: Math.floor(Date.now() / 1000),
          destination: { chainId: Evm.chainId, name: 'base' },
          fingerprint,
          payer,
          requirement: { amount, asset: Evm.usdc.address, network: `eip155:${Evm.chainId}` },
          source: payer,
          tempoChainId: 1337,
          url: 'https://example.com',
        }),
      )
    const chains = JSON.parse(Env.stack()!.TEMPO_DEV_CHAINS!)
    delete chains.tempo['1337'].relay
    delete chains.tempo['1337'].stargate
    const pay = () =>
      Cli.run(['request', '--funding', 'auto', '--private-key', privateKey, server.url('/x402')], {
        env: { TEMPO_DEV_CHAINS: JSON.stringify(chains), TEMPO_RELAY_URL: 'http://127.0.0.1:9' },
        home,
      })

    // A completed bridge reserves the full 0.025 USDC, even when Relay is unreachable.
    earlier('25000')
    const bridge = await Cli.run(
      ['request', '--funding', 'auto', '--private-key', privateKey, server.url('/x402')],
      { env: { TEMPO_DEV_CHAINS: withoutStargate() }, home },
    )
    expect(failure(bridge)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })
    await Evm.mint({ amount: 30_000n, to: payer })
    const completed = await pay()
    expect(failure(completed)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })

    const release = ['wallet', 'funding', 'recover', id, '--release']
    const unconfirmed = await Cli.run(release, { home })
    expect(unconfirmed.json.code).toBe('E_USAGE')
    expect(Fs.existsSync(attempt)).toBe(true)
    const released = await Cli.run([...release, '--yes'], { home })
    expect(released.json.status).toBe('released')
    expect(Fs.existsSync(attempt)).toBe(false)

    // Restore the state before local delivery confirmation, with the same quote and reference.
    const digest = Crypto.createHash('sha256').update(id).digest('hex')
    Fs.unlinkSync(Path.join(operations, `${digest}.completed`))
    // The payer holds 0.03 USDC, less than the 1 USDC that the earlier payment needs.
    earlier('1000000')
    const refused = await pay()
    // The earlier payment of 0.025 USDC needs only the 0.015 that its bridge of 0.01 does not deliver.
    earlier('25000')
    const paid = await pay()
    // The bridge of this same request funds it, as on a rerun after a timeout.
    earlier(
      '1000000',
      Crypto.createHash('sha256')
        .update(JSON.stringify(['GET', server.url('/x402'), '[]']))
        .digest('hex'),
    )
    const rerun = await pay()

    expect(failure(refused)).toMatchObject({ code: 'E_PAYMENT_OUTCOME_UNKNOWN' })
    expect(paid.exitCode, paid.stderr).toBe(0)
    expect(rerun.exitCode, rerun.stderr).toBe(0)
    // The payment spent that bridge's USDC, so a later run of the request bridges anew.
    expect(Fs.existsSync(attempt)).toBe(false)
  })

  test('funding list reports no operations on a new machine', async () => {
    const run = await Cli.run(['wallet', 'funding'], { home: Env.home() })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toEqual({ network: 'local', operations: [], total: 0 })
  })

  test('funding recover fails with E_NOT_FOUND for an unknown operation', async () => {
    const run = await Cli.run(['wallet', 'funding', 'recover', 'nope'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_NOT_FOUND',
      message: 'No funding operation nope exists. Run `tempo wallet funding list` to see them.',
    })
  })

  test('an expiring challenge starts no bridge with multiple source tokens', async () => {
    const home = Env.home()
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Chain.fund(payer)
    const chains = JSON.parse(withoutStargate())
    chains.tempo['1337'].crossChainSources.push(Chain.tokens.betaUsd)
    const run = await Cli.run(
      ['request', '--funding', 'auto', '--private-key', privateKey, server.url('/evm/expiring')],
      {
        env: { TEMPO_DEV_CHAINS: JSON.stringify(chains) },
        home,
      },
    )
    expect(failure(run).code).toBe('E_PAYMENT')
    expect(failure(run).message).toMatch(/expir/i)
    expect(await Evm.balance(payer)).toBe(0n)
    const list = await Cli.run(['wallet', 'funding', 'list'], { home })
    expect(
      list.json.operations.every((entry: { status: string }) => entry.status === 'not_started'),
    ).toBe(true)
  })

  test('keeps a funded attempt when signing fails before dispatch', async () => {
    const home = Env.home()
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    const url = server.url('/x402/unbound')
    await Evm.mint({ amount: 1_000_000n, to: payer })
    const id = crypto.randomUUID()
    const directory = Path.join(home, 'id', 'funding', 'attempts')
    Fs.mkdirSync(directory, { recursive: true })
    const file = Path.join(
      directory,
      Crypto.createHash('sha256').update(id).digest('hex') + '.json',
    )
    Fs.writeFileSync(
      file,
      JSON.stringify({
        attemptId: id,
        createdAt: Math.floor(Date.now() / 1000),
        destination: { chainId: Evm.chainId, name: 'base' },
        fingerprint: Crypto.createHash('sha256')
          .update(JSON.stringify(['GET', url, '[]']))
          .digest('hex'),
        payer,
        requirement: { amount: '10000', asset: Evm.usdc.address, network: `eip155:${Evm.chainId}` },
        source: payer,
        tempoChainId: Chain.chain.id,
        url,
      }),
    )
    const run = await Cli.run(['request', '--private-key', privateKey, url], { home })
    expect(failure(run).message).toContain('could not sign')
    expect(Fs.existsSync(file)).toBe(true)
  })

  test('does not credit a previous Relay transfer to a different operation', async () => {
    const home = Env.home()
    const privateKey = generatePrivateKey()
    const payer = privateKeyToAccount(privateKey).address
    await Chain.fund(payer)
    const url = server.url('/evm')
    const env = { TEMPO_DEV_CHAINS: withoutStargate() }
    const paid = await Cli.run(['request', '--funding', 'auto', '--private-key', privateKey, url], {
      home,
      env,
    })
    expect(paid.exitCode, paid.stderr).toBe(0)

    // An interrupted operation names the same Relay fill as the payment that already spent it.
    const dir = Path.join(home, 'id', 'funding')
    const operations = Path.join(dir, 'operations')
    const file = Fs.readdirSync(operations).find((name) => name.endsWith('.json'))!
    const saved = JSON.parse(Fs.readFileSync(Path.join(operations, file), 'utf8'))
    const original = await Cli.run(['wallet', 'funding', 'recover', saved.operation.id], {
      home,
      env,
    })
    expect(original.json.status).toBe('balance_checked')
    const id = crypto.randomUUID()
    const hash = Crypto.createHash('sha256').update(id).digest('hex')
    saved.operation.id = id
    saved.operation.request.operationId = id
    Fs.writeFileSync(Path.join(operations, hash + '.json'), JSON.stringify(saved))
    const attempt = Path.join(dir, 'attempts', hash + '.json')
    Fs.writeFileSync(
      attempt,
      JSON.stringify({
        attemptId: id,
        createdAt: Math.floor(Date.now() / 1000),
        destination: { chainId: Evm.chainId, name: 'base' },
        fingerprint: 'different',
        payer,
        requirement: { amount: '10000', asset: Evm.usdc.address, network: `eip155:${Evm.chainId}` },
        source: payer,
        tempoChainId: Chain.chain.id,
        url,
      }),
    )
    const recovery = await Cli.run(['wallet', 'funding', 'recover', id], { home, env })
    expect(recovery.json).toMatchObject({ id, status: 'action_required' })
    expect(Fs.existsSync(attempt)).toBe(true)

    // Relay reports no deposit for this order. Its elapsed deadline alone proves no refund.
    const quote = await fetch(new URL('/quote/v2', Env.stack()!.TEMPO_RELAY_URL!), {
      body: JSON.stringify({
        amount: '10000',
        destinationChainId: Evm.chainId,
        destinationCurrency: Evm.usdc.address,
        originChainId: Chain.chain.id,
        originCurrency: Chain.tokens.alphaUsd,
        recipient: payer,
        user: payer,
      }),
      method: 'POST',
    }).then((response) => response.json())
    saved.operation.quote.reference = quote.steps[0].requestId
    saved.operation.quote.data.protocol.v2.orderData.output.deadline =
      Math.floor(Date.now() / 1000) - 120
    Fs.writeFileSync(Path.join(operations, hash + '.json'), JSON.stringify(saved))
    // The route can still report pending while it checks the expired order.
    await expect
      .poll(async () => {
        const expired = await Cli.run(['wallet', 'funding', 'recover', id], { home, env })
        expect(Fs.existsSync(attempt)).toBe(true)
        return expired.json
      })
      .toMatchObject({ id, status: 'action_required' })
    expect(Fs.existsSync(attempt)).toBe(true)
    const released = await Cli.run(['wallet', 'funding', 'recover', id, '--release', '--yes'], {
      home,
      env,
    })
    expect(released.json.status).toBe('released')
    expect(Fs.existsSync(attempt)).toBe(false)
  })

  test('funding recover forgets an abandoned attempt that never started', async () => {
    const empty = Env.home()
    const directory = Path.join(empty, 'id', 'funding', 'attempts')
    Fs.mkdirSync(directory, { recursive: true })
    const id = crypto.randomUUID()
    const record = {
      attemptId: id,
      createdAt: Math.floor(Date.now() / 1000) - 3600,
      destination: { chainId: Evm.chainId, name: 'base' },
      fingerprint: 'f',
      payer: '0x0000000000000000000000000000000000000001',
      requirement: { amount: '10000', asset: Evm.usdc.address, network: `eip155:${Evm.chainId}` },
      source: '0x0000000000000000000000000000000000000002',
      tempoChainId: 1337,
      url: 'https://example.com',
    }
    const hash = Crypto.createHash('sha256').update(id).digest('hex')
    Fs.writeFileSync(Path.join(directory, `${hash}.json`), JSON.stringify(record))

    const list = await Cli.run(['wallet', 'funding', 'list'], { home: empty })
    const path = Path.join(directory, `${hash}.json`)
    Fs.writeFileSync(path, JSON.stringify({ ...record, claimedAt: Math.floor(Date.now() / 1000) }))
    const renewed = await Cli.run(['wallet', 'funding', 'recover', id], { home: empty })
    expect(renewed.json.status).toBe('pending')
    expect(Fs.existsSync(path)).toBe(true)
    Fs.writeFileSync(path, JSON.stringify(record))
    const recover = await Cli.run(['wallet', 'funding', 'recover', id], { home: empty })
    const after = await Cli.run(['wallet', 'funding', 'list'], { home: empty })

    expect(list.json.operations).toMatchObject([{ id, status: 'not_started' }])
    expect(recover.json).toEqual({ id, network: 'local', reference: null, status: 'not_started' })
    expect(after.json.total).toBe(0)
  })

  test("adopts an attempt of the earlier CLI's wallet/funding once, and recover forgets it", async () => {
    const empty = Env.home()
    const directory = Path.join(empty, 'wallet', 'funding', 'attempts')
    Fs.mkdirSync(directory, { recursive: true })
    const id = crypto.randomUUID()
    const network = `eip155:${Evm.chainId}`
    const record = {
      attemptId: id,
      createdAt: Math.floor(Date.now() / 1000) - 3600,
      destination: { chainId: Evm.chainId, name: 'base' },
      fingerprint: 'f',
      payer: '0x0000000000000000000000000000000000000001',
      requirementKey: JSON.stringify([
        'x402',
        'exact',
        'charge',
        network,
        Evm.usdc.address.toLowerCase(),
        '10000',
        null,
        null,
      ]),
      source: '0x0000000000000000000000000000000000000002',
      tempoChainId: 1337,
      url: 'https://example.com',
    }
    const hash = Crypto.createHash('sha256').update(id).digest('hex')
    Fs.writeFileSync(Path.join(directory, `${hash}.json`), JSON.stringify(record))

    const list = await Cli.run(['wallet', 'funding', 'list'], { home: empty })
    const recover = await Cli.run(['wallet', 'funding', 'recover', id], { home: empty })
    const after = await Cli.run(['wallet', 'funding', 'list'], { home: empty })

    expect(list.json.operations).toMatchObject([{ id, status: 'not_started' }])
    expect(recover.json).toMatchObject({ id, status: 'not_started' })
    // The earlier file stays, and the marker keeps the forgotten attempt from coming back.
    expect(after.json.total).toBe(0)
  })

  test("keys list restores the remote payer of the earlier CLI's wallet/remote-payers.json", async () => {
    const other = Env.home()
    const { account } = await Users.login({ fund: false, home: other })
    const privateKey = `0x${'11'.repeat(32)}` as const
    const { privateKeyToAccount } = await import('viem/accounts')
    const address = privateKeyToAccount(privateKey).address
    Fs.mkdirSync(Path.join(other, 'wallet'), { recursive: true })
    Fs.writeFileSync(
      Path.join(other, 'wallet', 'remote-payers.json'),
      JSON.stringify({
        payers: { [account.toLowerCase()]: { address, createdAt: 1, privateKey } },
        version: 1,
      }),
    )

    const run = await Cli.run(['wallet', 'keys', 'list'], { home: other })
    const backup = JSON.parse(Fs.readFileSync(Path.join(other, 'id', 'remote-payers.json'), 'utf8'))

    expect(run.json.remotePayer).toBe(address)
    expect(backup.payers[account.toLowerCase()].address).toBe(address)
  })
})

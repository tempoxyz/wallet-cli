/**
 * The access keys and remote payers of the earlier CLI's `wallet/store.json`: after login, the CLI
 * copies them into its own store, and signs with a P-256 and a secp256k1 access key of the earlier
 * CLI against the local Tempo ID and node. Each access key is approved on the real device page, and
 * the test writes it into a store of the earlier CLI's shape.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import { Address, Base64, Hex, Json, PublicKey } from 'ox'
import { KeyAuthorization } from 'ox/tempo'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import * as Mpp from '../stack/Mpp.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const home = Env.home()
const session = Env.home()

/** Reuse the approved device session without another email code for each import. */
function fresh() {
  const dir = Env.home()
  Fs.cpSync(Path.join(session, 'id'), Path.join(dir, 'id'), { recursive: true })
  return dir
}
const recipient = '0x000000000000000000000000000000000000dEaD'
let login: Awaited<ReturnType<typeof Users.login>>

/** An access key of the earlier CLI: its record in `tempo-cli.store`, and its name after the copy. */
type Legacy = { address: `0x${string}`; name: string; record: Record<string, unknown> }

let p256: Legacy
let secp256k1: Legacy
let remotePayer: `0x${string}`

/** Runs `keys create <name>` with `args`, and approves its code on the device page. */
async function create(name: string, args: readonly string[]) {
  const running = Cli.start(['wallet', 'keys', 'create', name, '--no-browser', ...args], { home })
  await Users.approveCode(running, { name: `legacy-${name}`, user: login.user })
  const run = await running.done
  if (run.exitCode !== 0) throw new Error(`keys create failed: ${run.stderr}\n${run.stdout}`)
  return run
}

/** Returns the key authorization that this CLI's store in `dir` holds for `name`, in the node's RPC format. */
function authorization(name: string, dir = home) {
  const store = Json.parse(Fs.readFileSync(Path.join(dir, 'id', 'store.local.json'), 'utf8'))
  const keys = Object.entries(store as Record<string, unknown>).find(([item]) =>
    item.endsWith('tempo-wallet:keys'),
  )?.[1] as { value: { keyAuthorization: KeyAuthorization.Rpc; name: string }[] }
  return keys.value.find((key) => key.name === name)!.keyAuthorization
}

/**
 * Approves an access key whose private key the test holds, through `keys create --public-key`, and
 * then removes it from this CLI's store, so only the earlier CLI's store holds it. Returns its
 * record in the shape of the earlier CLI.
 */
async function approve(keyType: 'p256' | 'secp256k1'): Promise<Legacy> {
  const material = await (async () => {
    if (keyType === 'secp256k1') {
      const privateKey = generatePrivateKey()
      const account = privateKeyToAccount(privateKey)
      return { address: account.address, fields: { privateKey }, publicKey: account.publicKey }
    }
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
    const coordinate = (value: string) => Hex.fromBytes(Base64.toBytes(value)).slice(2)
    const publicKey = `0x04${coordinate(jwk.x!)}${coordinate(jwk.y!)}` as const
    return {
      address: Address.fromPublicKey(PublicKey.from(publicKey)),
      fields: { handle: { jwk, kind: 'webcrypto-p256' } },
      publicKey,
    }
  })()
  const name = `old-${keyType}`
  await create(name, [
    '--limit',
    '5:pathUSD',
    '--public-key',
    material.publicKey,
    '--key-type',
    keyType,
  ])
  const rpc = authorization(name)
  const removed = await Cli.run(['wallet', 'keys', 'revoke', name, '--local', '--yes'], { home })
  if (removed.exitCode !== 0) throw new Error(`keys revoke failed: ${removed.stdout}`)

  const signed = KeyAuthorization.fromRpc(rpc)
  return {
    address: material.address,
    name: `legacy-${material.address.slice(2, 10).toLowerCase()}`,
    record: {
      access: login.account,
      address: material.address,
      chainId: 1337,
      ...(signed.expiry ? { expiry: Number(signed.expiry) } : {}),
      keyAuthorization: signed,
      keyType,
      limits: (signed.limits ?? []).map((limit) => ({
        limit: limit.limit,
        token: limit.token,
        ...(limit.period ? { period: Number(limit.period) } : {}),
      })),
      permissionSemantics: 1,
      publicKey: material.publicKey,
      ...material.fields,
    },
  }
}

/** Writes the earlier CLI's store in `dir`. */
function write(dir: string, records: readonly Record<string, unknown>[], payers = {}) {
  Fs.mkdirSync(Path.join(dir, 'wallet'), { recursive: true })
  Fs.writeFileSync(
    Path.join(dir, 'wallet', 'store.json'),
    Json.stringify({
      'tempo-cli.remotePayers': { payers, version: 1 },
      'tempo-cli.store': { state: { accessKeys: records }, version: 0 },
    }),
  )
}

/** Returns the access keys in `keys list` of `dir` that the copy named. */
async function copied(dir: string) {
  const run = await Cli.run(['wallet', 'keys', 'list'], { home: dir })
  if (run.exitCode !== 0) throw new Error(`keys list failed: ${run.stderr}\n${run.stdout}`)
  return {
    keys: run.json.keys.filter((key: { name: string }) => key.name.startsWith('legacy-')),
    run,
  }
}

beforeAll(async () => {
  login = await Users.login({ args: ['--limit', '100:pathUSD'], home, name: 'laptop' })
  p256 = await approve('p256')
  secp256k1 = await approve('secp256k1')
  Fs.cpSync(Path.join(home, 'id'), Path.join(session, 'id'), { recursive: true })
  const payerKey = generatePrivateKey()
  remotePayer = privateKeyToAccount(payerKey).address
  write(home, [p256.record, secp256k1.record], {
    [login.account.toLowerCase()]: {
      address: remotePayer,
      createdAt: 1_700_000_000,
      handle: { kind: 'secp256k1', privateKey: payerKey },
    },
  })
})

describe("the earlier CLI's store", () => {
  test('copies its P-256 and secp256k1 access keys and its remote payer, and leaves the file as it is', async () => {
    const file = Path.join(home, 'wallet', 'store.json')
    const before = Fs.readFileSync(file, 'utf8')
    const { keys, run } = await copied(home)

    expect(keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ address: p256.address, kind: 'local', name: p256.name }),
        expect.objectContaining({
          address: secp256k1.address,
          kind: 'local',
          name: secp256k1.name,
        }),
      ]),
    )
    expect(run.json.remotePayer).toBe(remotePayer)
    expect(Fs.readFileSync(file, 'utf8')).toBe(before)
  })

  test('copies each access key once', async () => {
    const { keys } = await copied(home)

    expect(keys).toHaveLength(2)
  })

  test('signs a transfer with the P-256 access key', async () => {
    const run = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', p256.name],
      { home },
    )

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ status: 'success' })
  })

  test('signs a transfer with the secp256k1 access key, through TEMPO_ACCESS_KEY', async () => {
    const run = await Cli.run(['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes'], {
      env: { TEMPO_ACCESS_KEY: secp256k1.name },
      home,
    })

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ status: 'success' })
  })

  test('does not copy back an access key that the user removed', async () => {
    const removed = await Cli.run(['wallet', 'keys', 'revoke', p256.name, '--local', '--yes'], {
      home,
    })
    const { keys } = await copied(home)

    expect(removed.exitCode, removed.stdout).toBe(0)
    expect(keys.map((key: { name: string }) => key.name)).toEqual([secp256k1.name])
  })

  test('signs with an access key that the chain registered, whose authorization the earlier CLI dropped', async () => {
    // The earlier CLI drops the key authorization once the first transaction registers the access key.
    const other = fresh()
    const { keyAuthorization: _, ...record } = secp256k1.record
    write(other, [record])

    const run = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', secp256k1.name],
      { home: other },
    )

    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ status: 'success' })
  })

  test('copies an access key without limits as unlimited, and signs with it', async () => {
    const other = fresh()
    write(other, [{ ...secp256k1.record, keyAuthorization: undefined, limits: undefined }])

    const { keys } = await copied(other)
    const run = await Cli.run(
      ['wallet', 'send', '0.1', 'pathUSD', recipient, '--yes', '--key', secp256k1.name],
      { home: other },
    )

    expect(keys).toEqual([
      expect.objectContaining({ kind: 'local', limits: null, name: secp256k1.name }),
    ])
    expect(authorization(secp256k1.name, other)).not.toHaveProperty('limits')
    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ status: 'success' })
  })

  test('keeps incomplete permissions distinct from an exact empty list across imports', async () => {
    const unknown = fresh()
    const exact = fresh()
    const record = { ...p256.record, keyAuthorization: undefined, limits: [] }
    write(unknown, [{ ...record, permissionSemantics: undefined }])
    write(exact, [record, { ...record, limits: undefined }])
    await copied(exact)

    const { keys: incomplete } = await copied(unknown)
    const { keys: spendless } = await copied(exact)

    expect(incomplete).toEqual([expect.objectContaining({ limits: 'unknown', name: p256.name })])
    expect(authorization(p256.name, unknown)).not.toHaveProperty('limits')
    expect(spendless).toEqual([expect.objectContaining({ limits: [], name: p256.name })])
    expect(authorization(p256.name, exact)).toMatchObject({ limits: [] })
  })

  test('keeps the stored authorization when a legacy record changes', async () => {
    const other = fresh()
    const record = { ...secp256k1.record, keyAuthorization: undefined, limits: [] }
    write(other, [record])
    await copied(other)
    const original = authorization(secp256k1.name, other)
    for (const change of [{ expiry: 1 }, { keyAuthorization: p256.record.keyAuthorization }]) {
      write(other, [{ ...record, limits: undefined, ...change }])
      await copied(other)
      expect(authorization(secp256k1.name, other)).toEqual(original)
    }

    const file = Path.join(other, 'id', 'store.local.json')
    const store = Json.parse(Fs.readFileSync(file, 'utf8')) as Record<
      string,
      { value: { account: string; keyAuthorization: KeyAuthorization.Rpc; name: string }[] }
    >
    const item = Object.keys(store).find((item) => item.endsWith('tempo-wallet:keys'))!
    const key = store[item]!.value.find((entry) => entry.name === secp256k1.name)!
    key.account = recipient
    Fs.writeFileSync(file, Json.stringify(store))
    write(other, [{ ...record, limits: undefined }])
    await copied(other)
    expect(authorization(secp256k1.name, other)).toEqual(original)

    key.account = login.account
    key.keyAuthorization = KeyAuthorization.toRpc(
      secp256k1.record.keyAuthorization as Parameters<typeof KeyAuthorization.toRpc>[0],
    )
    Fs.writeFileSync(file, Json.stringify(store))
    await copied(other)
    expect(authorization(secp256k1.name, other)).toEqual(key.keyAuthorization)
  })

  test('repairs a copy that holds an empty list for an access key without limits', async () => {
    const other = fresh()
    write(other, [{ ...secp256k1.record, keyAuthorization: undefined }])
    const { keys: before } = await copied(other)

    // Rewrite the copy as an earlier version made it, and the earlier CLI's record as it holds it.
    const file = Path.join(other, 'id', 'store.local.json')
    const store = Json.parse(Fs.readFileSync(file, 'utf8')) as Record<
      string,
      { value: { keyAuthorization: KeyAuthorization.Rpc; name: string }[] }
    >
    const item = Object.keys(store).find((item) => item.endsWith('tempo-wallet:keys'))!
    store[item]!.value = store[item]!.value.map((key) =>
      key.name === secp256k1.name
        ? { ...key, keyAuthorization: { ...key.keyAuthorization, limits: [] }, limits: [] }
        : key,
    )
    Fs.writeFileSync(file, Json.stringify(store))
    write(other, [{ ...secp256k1.record, keyAuthorization: undefined, limits: undefined }])
    const broken = authorization(secp256k1.name, other)
    const { keys: after } = await copied(other)

    expect(before).toEqual([
      expect.objectContaining({ limits: [expect.objectContaining({ limit: '5' })] }),
    ])
    expect(broken).toMatchObject({ limits: [] })
    const repaired = Json.parse(Fs.readFileSync(file, 'utf8')) as typeof store
    expect(repaired[item]!.value.find((key) => key.name === secp256k1.name)).toMatchObject({
      limits: [],
      limitStatus: 'unlimited',
    })
    const refresh = await Cli.run(['wallet', 'keys', 'refresh', secp256k1.name], { home: other })
    expect(refresh.exitCode).not.toBe(0)
    expect(refresh.stdout + refresh.stderr).toContain('cannot preserve')
    expect(after).toEqual([
      expect.objectContaining({
        address: secp256k1.address,
        kind: 'local',
        limits: null,
        name: secp256k1.name,
      }),
    ])
    expect(authorization(secp256k1.name, other)).not.toHaveProperty('limits')
  })

  test('skips an access key of another account', async () => {
    const other = Env.home()
    const stranger = await Users.login({ fund: false, home: other })
    write(other, [p256.record])
    const { keys } = await copied(other)

    expect(stranger.account).not.toBe(login.account)
    expect(keys).toEqual([])
  })

  test('creates no remote payer while the store cannot be read, since it can hold the payer', async () => {
    const other = Env.home()
    await Users.login({ fund: false, home: other })
    const file = Path.join(other, 'wallet', 'store.json')
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, '{"tempo-cli.remotePayers":')
    const server = await Mpp.start()
    const run = await Cli.run(['request', server.url('/evm')], {
      env: { TEMPO_FUNDING: 'tempo' },
      home: other,
    }).finally(() => server.close())
    const { run: list } = await copied(other)

    expect(run.exitCode).toBe(1)
    expect(JSON.parse(run.stderr.slice(run.stderr.indexOf('{')))).toMatchObject({
      code: 'E_RUNTIME',
      message: `${file} is no store that the CLI can read. It may hold the key of a remote payer, so restore it from a copy, and do not delete it.`,
    })
    // A read-only command reads on, and shows that no payer took the place of the earlier one.
    expect(list.json.remotePayer).toBeNull()
    expect(Fs.existsSync(Path.join(other, 'id', 'remote-payers.json'))).toBe(false)
  })
})

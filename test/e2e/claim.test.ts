/**
 * The claim of an unsecured wallet on the local node, with the test playing Tempo ID: it builds
 * the claim transaction from the wallet's config, `Claim.verify` checks it and returns the digest
 * the owner key signs, and the signed transaction lands. After it, the passkey owns the account,
 * the owner key acts only as its access key, and the account keeps its address and funds. Every
 * other transaction is refused before the CLI signs.
 * @module
 */
import { Store } from 'accounts/lite'
import { createClient, encodeFunctionData, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  prepareTransactionRequest,
  sendRawTransaction,
  waitForTransactionReceipt,
} from 'viem/actions'
import { Abis, Account, Actions, Addresses, Transaction } from 'viem/tempo'

import * as Claim from '../../src/internal/Claim.ts'
import * as Network from '../../src/internal/Network.ts'
import * as Wallet from '../../src/internal/Wallet.ts'
import * as Chain from '../stack/Chain.ts'
import * as Env from './Env.ts'

const burn = '0x000000000000000000000000000000000000dEaD'

/** Returns a new unsecured wallet, its network, and a client that signs as its owner. */
async function setup() {
  const env = Env.cli(Env.home())
  const network = Network.resolve({ config: {}, env })
  const wallet = await Wallet.ensure(Store.memory() as never, { chainId: network.chainId, env })
  const client = await Wallet.client(network, wallet)
  await Chain.fund(wallet.address)
  return { client, network, wallet }
}

/** Returns `request` serialized without signatures, as Tempo ID sends it. */
async function serialize(request: unknown) {
  return (await Transaction.serialize({
    ...(request as object),
    signatures: undefined,
  } as never)) as `0x${string}`
}

/**
 * Returns the claim transaction that Tempo ID prepares: it authorizes the owner key as an access
 * key, then makes `passkey` the sole owner.
 */
async function prepare(options: Awaited<ReturnType<typeof setup>> & { passkey: `0x${string}` }) {
  const { client, passkey, wallet } = options
  const expiry = Math.floor(Date.now() / 1000) + 3600
  // Tempo ID encodes the calls on its side, as a precompile's calldata the CLI only decodes.
  const authorize = {
    data: encodeFunctionData({
      abi: Abis.accountKeychain,
      args: [
        wallet.key.address,
        0,
        {
          allowAnyCalls: true,
          allowedCalls: [],
          enforceLimits: false,
          expiry: BigInt(expiry),
          limits: [],
        },
      ],
      functionName: 'authorizeKey',
    }),
    to: Addresses.accountKeychain,
  }
  const update = Actions.accounts.updateConfig.call({
    currentConfig: wallet.account.config,
    nextConfig: { owners: [{ owner: passkey, weight: 1 }], threshold: 1 },
  } as never) as { data: `0x${string}`; to: `0x${string}` }
  const request = await prepareTransactionRequest(
    client as never,
    {
      account: wallet.account,
      calls: [authorize, update],
    } as never,
  )
  return {
    accessKey: { address: wallet.key.address, expiry },
    calls: [authorize, update] as const,
    request,
    transaction: await serialize(request),
  }
}

describe('claim', () => {
  test('the signed claim lands, and leaves the owner key as the access key of the same account', async () => {
    const context = await setup()
    const { client, network, wallet } = context
    const passkey = privateKeyToAccount(generatePrivateKey()).address
    const { accessKey, request, transaction } = await prepare({ ...context, passkey })

    const digest = await Claim.verify(
      { digest: undefined as never, id: 'claim', transaction },
      { accessKey, network, wallet },
    )
    const signature = await privateKeyToAccount(wallet.privateKey).sign({ hash: digest })
    // Viem's owner signs the same digest, so the CLI's signature completes the transaction.
    const signed = await wallet.account.signTransaction(request as never)
    expect(signed.toLowerCase()).toContain(signature.slice(2, 130).toLowerCase())

    const hash = await sendRawTransaction(client as never, { serializedTransaction: signed })
    const receipt = await waitForTransactionReceipt(client as never, { hash })
    expect(receipt.status).toBe('success')

    const keyed = createClient({
      account: Account.fromSecp256k1(wallet.privateKey, { access: wallet.address }),
      chain: Chain.chain,
      transport: http(network.rpcUrl),
    })
    const transfer = { amount: 1n, to: burn, token: Chain.tokens.pathUsd } as never
    const sent = await Actions.token.transferSync(keyed as never, transfer)
    expect(sent.receipt.status).toBe('success')
    await expect(Actions.token.transferSync(client as never, transfer)).rejects.toThrow()
  })

  test("sends the SDK's default access key of 5 OUSD for a day for a login key without limits or scopes", async () => {
    const env = Env.cli(Env.home())
    const network = Network.resolve({ config: {}, env })
    const wallet = await Wallet.ensure(Store.memory() as never, { chainId: network.chainId, env })
    const sent: URLSearchParams[] = []
    const handler = Claim.handler({
      fetch: (_input, init) => {
        sent.push(init?.body as URLSearchParams)
        return Promise.resolve(Response.json({}))
      },
      network,
      wallet,
    })
    const now = Math.floor(Date.now() / 1000)

    await handler.fetch(new URL('/device/code', network.idUrl), {
      body: new URLSearchParams({
        key_authorization: Buffer.from(JSON.stringify({ address: wallet.key.address })).toString(
          'base64url',
        ),
      }),
      method: 'POST',
    })
    const claim = JSON.parse(Buffer.from(sent[0]?.get('claim') ?? '', 'base64url').toString()) as {
      access_key: { address: string; expiry: number }
    }
    const { address, expiry, ...rest } = claim.access_key

    expect(address).toBe(wallet.key.address)
    // One day from the request.
    expect(expiry - now).toBeGreaterThanOrEqual(86_400)
    expect(expiry - now).toBeLessThan(86_400 + 60)
    expect(rest).toMatchInlineSnapshot(`
      {
        "limits": [
          {
            "limit": "0x4c4b40",
            "token": "0x20c0000000000000000000006a37DA5C996874BE",
          },
        ],
        "scopes": [
          {
            "address": "0x20c0000000000000000000006a37DA5C996874BE",
            "selector": "0xa9059cbb",
          },
          {
            "address": "0x20c0000000000000000000006a37DA5C996874BE",
            "selector": "0x95777d59",
          },
          {
            "address": "0x4d50500000000000000000000000000000000000",
            "selector": "0xedc53b00",
          },
          {
            "address": "0x4d50500000000000000000000000000000000000",
            "selector": "0x675402e5",
          },
          {
            "address": "0x4d50500000000000000000000000000000000000",
            "selector": "0xdc48471e",
          },
          {
            "address": "0x4d50500000000000000000000000000000000000",
            "selector": "0x41e2c664",
          },
        ],
      }
    `)
  })

  test('refuses any other transaction, and a digest it does not derive', async () => {
    const context = await setup()
    const { network, wallet } = context
    const passkey = privateKeyToAccount(generatePrivateKey()).address
    const admin = {
      data: encodeFunctionData({
        abi: Abis.accountKeychain,
        args: [wallet.key.address, 0, `0x${'00'.repeat(32)}`],
        functionName: 'authorizeAdminKey',
      } as never),
      to: Addresses.accountKeychain,
    }
    const { accessKey, calls, request, transaction } = await prepare({ ...context, passkey })
    const [authorize, update] = calls
    const cases = {
      admin: [admin, update],
      extra: [authorize, { data: '0x', to: Chain.tokens.pathUsd }, update],
      owner: [authorize],
      value: [{ ...authorize, value: 1n }, update],
    }

    for (const [name, changed] of Object.entries(cases)) {
      const tampered = await serialize({ ...(request as object), calls: changed })
      await expect(
        Claim.verify(
          { digest: undefined as never, id: 'claim', transaction: tampered },
          { accessKey, network, wallet },
        ),
        name,
      ).rejects.toMatchObject({ code: 'E_RUNTIME' })
    }

    await expect(
      Claim.verify(
        { digest: `0x${'11'.repeat(32)}`, id: 'claim', transaction },
        { accessKey, network, wallet },
      ),
    ).rejects.toMatchObject({ code: 'E_RUNTIME' })
  })
})

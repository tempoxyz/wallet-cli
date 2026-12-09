/**
 * A stand-in for Relay's HTTP API, served by the stack's process. It quotes bridges from a Tempo
 * token to USDC on the stand-in for Base, watches the Tempo node for each quote's deposit, and then
 * releases the USDC from inventory. Adapted from the old CLI's `test/e2e/relay.ts`.
 * @module
 */
import * as Http from 'node:http'

import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hashStruct,
  type Hex,
  parseAbi,
  toHex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getBlockNumber, getLogs, writeContract } from 'viem/actions'
import { Actions } from 'viem/tempo'

import * as Apps from './Apps.ts'
import * as Bridges from './Bridges.ts'
import * as Chain from './Chain.ts'
import * as Evm from './Evm.ts'

/** The stand-in's base URL, for `TEMPO_RELAY_URL`. */
export const url = `http://127.0.0.1:${Apps.ports.relay}`

const depositoryAbi = parseAbi([
  'event RelayErc20Deposit(address token, uint256 amount, address depositor, bytes32 id)',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
])

// The names that `/chains` gives the chains in Relay's v2 protocol.
const names = { evm: 'local-base', tempo: 'tempo-local' } as const

// Relay's fee on the stand-in: 0.3% of the output, and 0.001 of the origin token.
const fees = { bps: 30n, flat: 1_000n } as const

// Relay's EIP-712 order types for EVM chains. An order's struct hash is its order ID.
const orderTypes = {
  Fee: [
    { name: 'recipientChainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currencyChainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
  ],
  Input: [
    { name: 'payment', type: 'InputPayment' },
    { name: 'refunds', type: 'InputRefund[]' },
  ],
  InputPayment: [
    { name: 'chainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
    { name: 'weight', type: 'uint256' },
  ],
  InputRefund: [
    { name: 'chainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'deadline', type: 'uint32' },
    { name: 'extraData', type: 'bytes' },
  ],
  // The fields of each struct keep the order of Relay's type string.
  Order: [
    { name: 'version', type: 'string' },
    { name: 'solverChainId', type: 'string' },
    { name: 'solver', type: 'address' },
    { name: 'salt', type: 'uint256' },
    { name: 'inputs', type: 'Input[]' },
    { name: 'output', type: 'Output' },
    { name: 'fees', type: 'Fee[]' },
  ],
  Output: [
    { name: 'chainId', type: 'string' },
    { name: 'payments', type: 'OutputPayment[]' },
    { name: 'deadline', type: 'uint32' },
    { name: 'calls', type: 'bytes[]' },
    { name: 'extraData', type: 'bytes' },
  ],
  OutputPayment: [
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'expectedAmount', type: 'uint256' },
  ],
} as const

/** A quoted bridge, from its quote until its release. */
type Intent = {
  amountIn: bigint
  amountOut: bigint
  /** The address that receives a deposit-address quote's transfer, or the depository. */
  depositAddress: `0x${string}`
  /** The USDC transfer on the stand-in for Base that filled the intent. */
  fill?: Hex | undefined
  /** The order ID of a contract deposit. Absent for a deposit-address quote. */
  orderId?: Hex | undefined
  originToken: `0x${string}`
  recipient: `0x${string}`
  status: 'failure' | 'pending' | 'success' | 'waiting'
}

/** The body of `POST /quote/v2`, as the CLI sends it. */
type QuoteBody = {
  amount: string
  destinationChainId: number
  destinationCurrency: string
  originChainId: number
  originCurrency: string
  recipient: string
  useDepositAddress?: boolean | undefined
  user: string
}

/**
 * Starts the stand-in on its fixed port. Resolves to its `stop()`, which ends the watch and closes
 * the server.
 */
export async function start() {
  const intents = new Map<Hex, Intent>()
  // Each deposit into the depository, by order ID in lowercase. Amounts of one ID add up.
  const deposits = new Map<string, { amount: bigint; token: string }>()
  let cursor = (await getBlockNumber(Chain.client)) + 1n
  let watching = true

  function quote(body: QuoteBody) {
    if (Number(body.originChainId) !== Chain.chain.id)
      throw new Error(`The origin chain ${body.originChainId} is not ${Chain.chain.id}.`)
    if (
      Number(body.destinationChainId) !== Evm.chainId ||
      getAddress(body.destinationCurrency) !== getAddress(Evm.usdc.address)
    )
      throw new Error(`Only USDC ${Evm.usdc.address} on chain ${Evm.chainId} is quoted.`)

    const amountOut = BigInt(body.amount)
    const amountIn = amountOut + (amountOut * fees.bps) / 10_000n + fees.flat
    const contract = body.useDepositAddress !== true
    const deadline = Math.floor(Date.now() / 1000) + 600
    const originToken = getAddress(body.originCurrency)
    const recipient = getAddress(body.recipient)
    const user = getAddress(body.user)
    const requestId = toHex(crypto.getRandomValues(new Uint8Array(32)))
    const order = {
      fees: [],
      inputs: [
        {
          payment: {
            amount: amountIn.toString(),
            chainId: names.tempo,
            currency: originToken,
            weight: '1',
          },
          refunds: [
            {
              chainId: names.tempo,
              currency: originToken,
              deadline,
              extraData: '0x',
              minimumAmount: '0',
              recipient: user,
            },
          ],
        },
      ],
      output: {
        calls: [],
        chainId: names.evm,
        deadline,
        extraData: '0x',
        payments: [
          {
            currency: Evm.usdc.address,
            expectedAmount: amountOut.toString(),
            minimumAmount: amountOut.toString(),
            recipient,
          },
        ],
      },
      salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(16)))).toString(),
      solver: Evm.inventory.address,
      solverChainId: names.evm,
      version: 'v1',
    }
    const orderId = contract
      ? hashStruct({ data: order as never, primaryType: 'Order', types: orderTypes })
      : undefined
    const depositAddress = contract
      ? Bridges.addresses.depository
      : privateKeyToAccount(generatePrivateKey()).address
    intents.set(requestId, {
      amountIn,
      amountOut,
      depositAddress,
      orderId,
      originToken,
      recipient,
      status: 'waiting',
    })

    const transaction = (to: `0x${string}`, data: Hex) => ({
      chainId: Chain.chain.id,
      data,
      from: user,
      to,
      value: '0',
    })
    const steps = contract
      ? [
          {
            id: 'approve',
            items: [
              {
                data: transaction(
                  originToken,
                  encodeFunctionData({
                    abi: erc20Abi,
                    args: [Bridges.addresses.depository, amountIn],
                    functionName: 'approve',
                  }),
                ),
                status: 'incomplete',
              },
            ],
            kind: 'transaction',
            requestId,
          },
          {
            id: 'deposit',
            items: [
              {
                data: transaction(
                  Bridges.addresses.depository,
                  encodeFunctionData({
                    abi: depositoryAbi,
                    args: [user, originToken, amountIn, orderId!],
                    functionName: 'depositErc20',
                  }),
                ),
                status: 'incomplete',
              },
            ],
            kind: 'transaction',
            requestId,
          },
        ]
      : [
          {
            depositAddress,
            id: 'deposit',
            items: [
              {
                data: transaction(
                  originToken,
                  encodeFunctionData({
                    abi: erc20Abi,
                    args: [depositAddress, amountIn],
                    functionName: 'transfer',
                  }),
                ),
                status: 'incomplete',
              },
            ],
            kind: 'transaction',
            requestId,
          },
        ]
    return {
      details: {
        currencyIn: {
          amount: amountIn.toString(),
          currency: { address: originToken, chainId: Chain.chain.id },
        },
        currencyOut: {
          amount: amountOut.toString(),
          currency: { address: Evm.usdc.address, chainId: Evm.chainId },
        },
        operation: 'bridge',
        recipient,
        sender: user,
      },
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      // Relay declares its gas and service fees inside the input as `relayer`, which bounds the input.
      fees: {
        relayer: {
          amount: (amountIn - amountOut).toString(),
          currency: { address: originToken, chainId: Chain.chain.id },
        },
      },
      ...(orderId
        ? {
            protocol: {
              v2: {
                orderData: order,
                orderId,
                paymentDetails: { chainId: names.tempo, depository: Bridges.addresses.depository },
              },
            },
          }
        : {}),
      steps,
    }
  }

  // Reads the depository's new deposits, then moves each intent on: a deposit makes it pending,
  // and a pending intent gets its USDC from inventory.
  async function tick() {
    const latest = await getBlockNumber(Chain.client)
    if (latest >= cursor) {
      const logs = await getLogs(Chain.client, {
        address: Bridges.addresses.depository,
        event: depositoryAbi[0],
        fromBlock: cursor,
        toBlock: latest,
      })
      for (const log of logs) {
        const id = log.args.id!.toLowerCase()
        deposits.set(id, {
          amount: (deposits.get(id)?.amount ?? 0n) + log.args.amount!,
          token: log.args.token!.toLowerCase(),
        })
      }
      cursor = latest + 1n
    }

    for (const intent of intents.values()) {
      if (intent.status === 'waiting' && (await deposited(intent))) intent.status = 'pending'
      if (intent.status !== 'pending') continue
      intent.fill = await writeContract(Evm.client, {
        abi: Evm.abi,
        account: Evm.inventory,
        address: Evm.usdc.address,
        args: [intent.recipient, intent.amountOut],
        chain: Evm.chain,
        functionName: 'transfer',
      })
      intent.status = await Evm.confirm(intent.fill).then(
        () => 'success' as const,
        () => 'failure' as const,
      )
    }
  }

  async function deposited(intent: Intent) {
    if (intent.orderId) {
      const deposit = deposits.get(intent.orderId.toLowerCase())
      return (
        deposit?.token === intent.originToken.toLowerCase() && deposit.amount >= intent.amountIn
      )
    }
    const balance = await Actions.token.getBalance(Chain.client as never, {
      account: intent.depositAddress,
      token: intent.originToken,
    })
    return balance.amount >= intent.amountIn
  }

  const watch = (async () => {
    while (watching) {
      await tick().catch((error: unknown) => console.error('The Relay stand-in failed:', error))
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  })()

  async function handle(request: Http.IncomingMessage) {
    const { pathname, searchParams } = new URL(request.url ?? '/', url)
    if (request.method === 'GET' && pathname === '/chains')
      return {
        body: {
          chains: [
            {
              id: Chain.chain.id,
              protocol: { v2: { chainId: names.tempo, depository: Bridges.addresses.depository } },
            },
            {
              id: Evm.chainId,
              protocol: { v2: { chainId: names.evm, depository: Bridges.addresses.depository } },
            },
          ],
        },
        status: 200,
      }
    if (request.method === 'POST' && pathname === '/quote/v2') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      return { body: quote(JSON.parse(Buffer.concat(chunks).toString('utf8'))), status: 200 }
    }
    if (request.method === 'GET' && pathname === '/intents/status/v3') {
      const intent = intents.get((searchParams.get('requestId') ?? '') as Hex)
      if (!intent) return { body: { message: 'Unknown request' }, status: 404 }
      return {
        body: {
          inTxHashes: [],
          status: intent.status,
          txHashes: intent.status === 'success' && intent.fill ? [intent.fill] : [],
        },
        status: 200,
      }
    }
    return { body: { message: 'Not found' }, status: 404 }
  }

  const server = Http.createServer((request, response) => {
    // The handler answers each failure as a 400, so the promise never rejects.
    void handle(request)
      .catch((error: unknown) => ({
        body: { message: error instanceof Error ? error.message : String(error) },
        status: 400,
      }))
      .then((result) => {
        response
          .writeHead(result.status, { 'content-type': 'application/json' })
          .end(JSON.stringify(result.body))
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Apps.ports.relay, '127.0.0.1', resolve)
  })

  return {
    stop: async () => {
      watching = false
      await watch
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

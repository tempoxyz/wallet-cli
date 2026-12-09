/**
 * The off-chain half of the stack's Stargate stand-in, served by the stack's process. It watches
 * the local OFT's sends on the Tempo node, releases each send's USDC from inventory on the stand-in
 * for Base, and answers LayerZero Scan's message API. Adapted from the old CLI's
 * `test/e2e/stargate.ts`.
 * @module
 */
import * as Http from 'node:http'

import { getAddress, type Hex, parseAbiItem, slice } from 'viem'
import { getBlockNumber, getLogs, writeContract } from 'viem/actions'

import * as Apps from './Apps.ts'
import * as Bridges from './Bridges.ts'
import * as Chain from './Chain.ts'
import * as Evm from './Evm.ts'

/** The stand-in's base URL, for `TEMPO_LAYERZERO_SCAN_URL`. */
export const url = `http://127.0.0.1:${Apps.ports.layerZeroScan}`

const sentEvent = parseAbiItem(
  'event Sent(uint32 dstEid, bytes32 to, uint256 amountLD, uint256 amountReceivedLD)',
)

/** A send of the OFT, from its log until its delivery. */
type Message = {
  amount: bigint
  /** The USDC transfer on the stand-in for Base that delivered the send. */
  delivery?: Hex | undefined
  recipient: `0x${string}`
  status: 'DELIVERED' | 'FAILED' | 'INFLIGHT'
}

/**
 * Starts the stand-in on its fixed port. Resolves to its `stop()`, which ends the watch and closes
 * the server.
 */
export async function start() {
  // The sends, by the hash of their Tempo transaction in lowercase.
  const messages = new Map<string, Message>()
  let cursor = (await getBlockNumber(Chain.client)) + 1n
  let watching = true

  // Reads the OFT's new sends, then delivers each send in flight. A send to another endpoint than
  // the stand-in for Base fails.
  async function tick() {
    const latest = await getBlockNumber(Chain.client)
    if (latest >= cursor) {
      const logs = await getLogs(Chain.client, {
        address: Bridges.addresses.stargate,
        event: sentEvent,
        fromBlock: cursor,
        toBlock: latest,
      })
      for (const log of logs)
        messages.set(log.transactionHash.toLowerCase(), {
          amount: log.args.amountReceivedLD!,
          recipient: getAddress(slice(log.args.to!, 12)),
          status: log.args.dstEid === Bridges.endpointId ? 'INFLIGHT' : 'FAILED',
        })
      cursor = latest + 1n
    }

    for (const message of messages.values()) {
      if (message.status !== 'INFLIGHT') continue
      message.delivery = await writeContract(Evm.client, {
        abi: Evm.abi,
        account: Evm.inventory,
        address: Evm.usdc.address,
        args: [message.recipient, message.amount],
        chain: Evm.chain,
        functionName: 'transfer',
      })
      message.status = await Evm.confirm(message.delivery).then(
        () => 'DELIVERED' as const,
        () => 'FAILED' as const,
      )
    }
  }

  const watch = (async () => {
    while (watching) {
      await tick().catch((error: unknown) => console.error('The LayerZero stand-in failed:', error))
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  })()

  function handle(request: Http.IncomingMessage) {
    const match = /^\/v1\/messages\/tx\/(0x[0-9a-fA-F]{64})$/.exec(
      new URL(request.url ?? '/', url).pathname,
    )
    if (request.method !== 'GET' || !match?.[1])
      return { body: { message: 'Not found' }, status: 404 }
    const message = messages.get(match[1].toLowerCase())
    if (!message) return { body: { message: 'Unknown message' }, status: 404 }
    return {
      body: {
        data: [
          {
            ...(message.delivery && message.status === 'DELIVERED'
              ? { destination: { tx: { txHash: message.delivery } } }
              : {}),
            status: { name: message.status },
          },
        ],
      },
      status: 200,
    }
  }

  const server = Http.createServer((request, response) => {
    const result = handle(request)
    response
      .writeHead(result.status, { 'content-type': 'application/json' })
      .end(JSON.stringify(result.body))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Apps.ports.layerZeroScan, '127.0.0.1', resolve)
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

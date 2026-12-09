/**
 * Requests a payment to the Tempo Account: a unique bytes32 memo that the payer sends with a TIP-20
 * `transferWithMemo`, and the wait for the `TransferWithMemo` event that carries it.
 * @module
 */
import * as Crypto from 'node:crypto'

import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'

/** A `TransferWithMemo` event, as Viem decodes it. */
type Log = { args: { amount: bigint; from: `0x${string}` }; transactionHash: `0x${string}` }

/** The most bytes of a note in a memo. The rest of the memo's 32 bytes is random. */
const noteBytes = 20

/** The time between two reads of the chain's events, in milliseconds. */
const interval = 500

/**
 * Returns a unique memo: the UTF-8 bytes of `note`, then random bytes up to 32 bytes.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a note above 20 bytes.
 */
export function memo(note?: string): `0x${string}` {
  const text = Buffer.from(note ?? '', 'utf8')
  if (text.length > noteBytes)
    throw Errors.usage(`The note must be at most ${noteBytes} bytes. Pass a shorter note.`)
  return `0x${Buffer.concat([text, Crypto.randomBytes(32 - text.length)]).toString('hex')}`
}

/**
 * Waits until `account` receives at least `amount` of `token` with `memo`, from `fromBlock` on, or
 * from the current block. Returns the transfer's hash, its sender, and its amount.
 *
 * @throws {Errors.CliError} With `E_POLL_TIMEOUT`, when no such transfer arrives in `timeout`
 *   seconds.
 */
export async function wait(network: Network.Network, options: wait.Options) {
  const [rpc, { Abis }, { getBlockNumber, getLogs }] = await Promise.all([
    Rpc.client(network),
    import('viem/tempo'),
    import('viem/actions'),
  ])
  const event = Abis.tip20.find((item) => item.type === 'event' && item.name === 'TransferWithMemo')
  const deadline = Date.now() + options.timeout * 1000
  let fromBlock = options.fromBlock ?? (await getBlockNumber(rpc))
  // The payer reads the memo only after the first block to watch is known, so no transfer is missed.
  options.onReady?.({ fromBlock })

  while (true) {
    const toBlock = await getBlockNumber(rpc)
    if (toBlock >= fromBlock) {
      const logs = (await getLogs(rpc, {
        address: options.token,
        args: { memo: options.memo, to: options.account },
        event,
        fromBlock,
        toBlock,
      } as never)) as unknown as readonly Log[]
      const match = logs.find((log) => log.args.amount >= options.amount)
      if (match)
        return {
          amount: match.args.amount,
          from: match.args.from.toLowerCase(),
          hash: match.transactionHash,
        }
      fromBlock = toBlock + 1n
    }
    if (Date.now() >= deadline)
      throw Errors.from(
        'E_POLL_TIMEOUT',
        `No transfer with the memo arrived within ${options.timeout} s. Run \`tempo wallet receive\` with a longer --timeout, or check the payer's transaction.`,
      )
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

export declare namespace wait {
  type Options = {
    account: `0x${string}`
    /** The least amount, in base units. A larger transfer also counts. */
    amount: bigint
    /** The first block to read. Defaults to the current block. */
    fromBlock?: bigint | undefined
    memo: `0x${string}`
    /** Runs once the wait knows its first block, such as to show the memo to the payer. */
    onReady?: ((options: { fromBlock: bigint }) => void) | undefined
    /** The seconds to wait. */
    timeout: number
    token: `0x${string}`
  }
}

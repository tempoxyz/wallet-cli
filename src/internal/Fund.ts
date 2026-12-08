/**
 * Adds funds to a Tempo Account: from the node's faucet on testnet and a local chain, or through
 * Tempo ID's deposit page on mainnet, which has no faucet.
 * @module
 */
import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'
import * as Tokens from './Tokens.ts'

/**
 * Returns the link to Tempo ID's deposit page for `account`. With `mach`, the page opens Buy MACH.
 * `amount` fills in the amount in USD.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for an amount that the page does not take: 0.01 to
 *   999.99 with at most 2 decimal places, and 5 to 100 for MACH.
 */
export function url(network: Network.Network, options: url.Options) {
  const link = new URL('/deposit', network.idUrl)
  link.searchParams.set('address', options.account)
  // The page reads mainnet and testnet by name, and another chain by its ID.
  link.searchParams.set('chain', network.name === 'local' ? String(network.chainId) : network.name)
  if (options.amount !== undefined) {
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(options.amount) || Number(options.amount) <= 0)
      throw Errors.usage(
        '--amount must be a USD amount from 0.01 to 999.99, with at most 2 decimal places.',
      )
    if (options.mach && (Number(options.amount) < 5 || Number(options.amount) > 100))
      throw Errors.usage('With --mach, --amount must be from 5 to 100 USD.')
    link.searchParams.set('amount', Number(options.amount).toFixed(2))
  }
  if (options.mach) link.searchParams.set('funding_token', 'MACH')
  return link.href
}

export declare namespace url {
  type Options = {
    account: `0x${string}`
    /** The amount in USD. Absent, the page asks for it. */
    amount?: string | undefined
    /** Whether the page opens Buy MACH. */
    mach?: boolean | undefined
  }
}

/**
 * Funds `account` from the node's faucet with each faucet token, and waits until the transfers
 * land. Returns the faucet's transactions, and the amount of each token that the account received.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when the node has no faucet or refuses the request.
 */
export async function faucet(network: Network.Network, options: { account: `0x${string}` }) {
  const [rpc, { Abis, Actions }, { parseEventLogs }] = await Promise.all([
    Rpc.client(network),
    import('viem/tempo'),
    import('viem'),
  ])
  const receipts = await Actions.faucet
    .fundSync(rpc as never, { account: options.account })
    .catch((error: unknown) => {
      const message =
        (error as { shortMessage?: string; message?: string })?.shortMessage ?? String(error)
      throw Errors.from(
        'E_NETWORK',
        `The faucet of ${network.name} did not fund the account: ${message}`,
        {
          cause: error,
          retryable: true,
        },
      )
    })

  const listed = await Tokens.list(network.chainId)
  const totals = new Map<string, bigint>()
  for (const receipt of receipts)
    for (const log of parseEventLogs({
      abi: Abis.tip20,
      eventName: 'Transfer',
      logs: receipt.logs as never,
    }))
      if ((log.args as { to: string }).to.toLowerCase() === options.account.toLowerCase()) {
        const token = log.address.toLowerCase()
        totals.set(token, (totals.get(token) ?? 0n) + (log.args as { amount: bigint }).amount)
      }
  return {
    hashes: receipts.map((receipt) => receipt.transactionHash),
    received: [...totals].map(([token, amount]) => ({
      amount: Tokens.format(amount),
      symbol: listed.find((entry) => entry.address.toLowerCase() === token)?.symbol ?? null,
      token,
    })),
  }
}

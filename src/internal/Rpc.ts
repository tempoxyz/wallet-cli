/**
 * Reads chain state from the network's node with a Viem client: balances, transactions, and
 * receipts. A read needs no session, so it loads Viem alone, not the SDK.
 * @module
 */
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'

/**
 * Returns a Viem client of `network`'s node. Callers pass it to the functions of `viem/actions`
 * and the `Actions` of `viem/tempo`. A client extended with action decorators costs hundreds of
 * thousands of type instantiations in each importer, so this one has none.
 */
export async function client(network: Network.Network): Promise<import('viem').Client> {
  const [{ createClient, defineChain, http }, chains] = await Promise.all([
    import('viem'),
    import('viem/tempo/chains'),
  ])
  const base =
    network.chainId === chains.tempo.id
      ? chains.tempo
      : network.chainId === chains.tempoTestnet.id
        ? chains.tempoTestnet
        : chains.tempoLocalnet
  const chain = defineChain({
    ...base,
    id: network.chainId,
    rpcUrls: { default: { http: [network.rpcUrl] } },
  })
  return createClient({ chain, transport: http(network.rpcUrl, { batch: true }) })
}

/** The synchronous submission of one idempotent send, before polling. */
export type Submission = { error?: unknown; sent: boolean }

/**
 * Returns the HTTP transport of `network`'s node. With `options.submission`, it sets `sent`
 * before each `eth_sendRawTransactionSync`, and keeps its error, since Viem can turn an accepted
 * send into a receipt poll. A failed send whose `sent` is set may have landed.
 */
export async function transport(
  network: Network.Network,
  options: { submission?: Submission | undefined } = {},
): Promise<import('viem').Transport> {
  const { http } = await import('viem')
  const base = http(network.rpcUrl)
  const { submission } = options
  if (!submission) return base
  return (parameters) => {
    const rpc = base(parameters)
    return {
      ...rpc,
      async request(request, options) {
        if (request.method !== 'eth_sendRawTransactionSync') return rpc.request(request, options)
        submission.sent = true
        try {
          return await rpc.request(request, options)
        } catch (error) {
          submission.error = error
          throw error
        }
      },
    }
  }
}

/**
 * Reads the chain ID that the node at `url` serves, and its latest block's timestamp in seconds,
 * in one batch, with no retry. Returns `undefined` when the node does not answer within `timeout`
 * milliseconds, which defaults to 3000.
 */
export async function probe(url: string, options: { timeout?: number | undefined } = {}) {
  const { createPublicClient, http } = await import('viem')
  const rpc = createPublicClient({
    transport: http(url, { batch: true, retryCount: 0, timeout: options.timeout ?? 3_000 }),
  })
  const result = await Promise.all([rpc.getChainId(), rpc.getBlock()]).catch(() => undefined)
  if (!result) return undefined
  const [chainId, block] = result
  return { chainId, timestamp: Number(block.timestamp) }
}

/** The chain's state of an access key. */
export type AccessKeyState = {
  /**
   * Whether the chain enforces the limits of the access key. `false` for an access key without
   * limits, and for one that the chain does not hold. `undefined` when the read failed.
   */
  limited: boolean | undefined
  /**
   * Whether the chain registered the access key. An access key registers with its first
   * transaction. `undefined` when the read failed.
   */
  published: boolean | undefined
  /** Whether the user revoked the access key. `undefined` when the read failed. */
  revoked: boolean | undefined
  /** The spending policy of a registered access key. */
  spendPolicy?: 'limited' | 'unlimited' | undefined
  /** The amount left of each limited token, in base units. Absent where the read failed. */
  remaining: readonly { amount: bigint | undefined; token: `0x${string}` }[]
}

/**
 * Reads the chain's state of the access key `address` of `account`: whether it is registered,
 * limited, or revoked, and the amount left of each token in `tokens`. All reads go out in one batch.
 */
export async function accessKey(
  network: Network.Network,
  options: {
    account: `0x${string}`
    address: `0x${string}`
    rpc?: import('viem').Client
    tokens: readonly `0x${string}`[]
  },
): Promise<AccessKeyState> {
  const [rpc, { Actions }] = await Promise.all([
    options.rpc ?? client(network),
    import('viem/tempo'),
  ])
  const [metadata, ...remaining] = await Promise.all([
    Actions.accessKey
      .getMetadata(rpc as never, { accessKey: options.address, account: options.account })
      .catch(() => undefined),
    ...options.tokens.map((token) =>
      Actions.accessKey
        .getRemainingLimit(rpc as never, {
          accessKey: options.address,
          account: options.account,
          token,
        })
        .then((result) => result.remaining)
        .catch(() => undefined),
    ),
  ])
  const zero = '0x0000000000000000000000000000000000000000'
  return {
    limited: metadata ? metadata.spendPolicy === 'limited' : undefined,
    published: metadata ? metadata.address.toLowerCase() !== zero : undefined,
    remaining: options.tokens.map((token, index) => ({ amount: remaining[index], token })),
    revoked: metadata?.isRevoked,
    spendPolicy:
      metadata && metadata.address.toLowerCase() !== zero ? metadata.spendPolicy : undefined,
  }
}

/** A token balance. */
export type Balance = Tokens.Token & {
  /** The balance in base units. */
  amount: bigint
}

/**
 * Reads `account`'s balance of each token in one round trip: a batch of `balanceOf` calls in one
 * HTTP request. A failed read of one token rejects the whole call.
 */
export async function balances(
  network: Network.Network,
  options: { account: `0x${string}`; rpc?: import('viem').Client; tokens: readonly Tokens.Token[] },
): Promise<Balance[]> {
  const [rpc, { Abis }, { readContract }] = await Promise.all([
    options.rpc ?? client(network),
    import('viem/tempo'),
    import('viem/actions'),
  ])
  const amounts = await Promise.all(
    options.tokens.map((token) =>
      readContract(rpc, {
        abi: Abis.tip20,
        address: token.address,
        args: [options.account],
        functionName: 'balanceOf',
      }),
    ),
  )
  return options.tokens.map((token, index) => ({ ...token, amount: amounts[index] as bigint }))
}

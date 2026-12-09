/**
 * Cross-chain funding: bridges the shortfall of an EVM payment from the Tempo Account to the remote
 * payer, through machine-fetch's Relay and Stargate routes. The access key signs the bridge, so its
 * limits and its `bridge` scope bound it. Each bridge is an operation that a file store keeps, under
 * the ID of a saved {@link Funding.Attempt}, so `funding recover` can reconcile it.
 * @module
 */
import type * as Chains from './Chains.ts'
import * as Errors from './Errors.ts'
import * as Funding from './Funding.ts'
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'

/** A Viem client of one chain, which machine-fetch's routes read through and sign with. */
type Client = import('viem').Client<
  import('viem').Transport,
  import('viem').Chain | undefined,
  import('viem').Account | undefined
>

/** How an operation stands: machine-fetch's report, confirmed on the destination for `completed`. */
export type Status = 'actionRequired' | 'completed' | 'pending' | 'refunded'

/**
 * Returns Relay's API of `network`: `TEMPO_RELAY_URL`, else Relay itself on mainnet, else
 * `undefined`.
 */
export function relayUrl(env: NodeJS.ProcessEnv, network: Pick<Network.Network, 'chainId'>) {
  if (env.TEMPO_RELAY_URL) return env.TEMPO_RELAY_URL
  return network.chainId === 4217 ? 'https://api.relay.link' : undefined
}

/**
 * Returns the cap of one bridge's spend on Tempo, in base units, fees included:
 * `--max-funding-spend`, else the spending cap plus 5% and 0.10.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value that is no amount with at most 6 decimals.
 */
export function limit(options: { flag?: string | undefined; maxSpend: string }) {
  const parse = (value: string, name: string) => {
    if (!/^\d+(\.\d{1,6})?$/.test(value))
      throw Errors.usage(
        `${name} "${value}" is no amount. Pass a decimal with at most 6 places, such as 2.5.`,
      )
    return Tokens.parse(value)
  }
  if (options.flag !== undefined) return parse(options.flag, '--max-funding-spend')
  const cap = parse(options.maxSpend, '--max-spend')
  return cap + (cap * 5n) / 100n + 100_000n
}

/**
 * Returns the slippage bound of a bridge, in basis points: `--max-slippage-bps`, else 50.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value that is no integer from 0 to 5000.
 */
export function slippage(flag: number | undefined) {
  if (flag === undefined) return 50
  if (!Number.isInteger(flag) || flag < 0 || flag > 5_000)
    throw Errors.usage('--max-slippage-bps must be an integer from 0 to 5000.')
  return flag
}

/**
 * Bridges what `options.payer` lacks of `options.amount` on `options.destination`, and returns once
 * the payer holds it. Returns `undefined` when the payer holds it already, and nothing moves. The
 * attempt saves before any funds move. A rerun of the same request resumes its operation.
 *
 * @throws {Errors.CliError} With `E_INSUFFICIENT_FUNDS` when no source token covers the
 *   shortfall, `E_LIMIT_EXCEEDED` when every route costs more than `options.limit`, `E_PAYMENT`
 *   when no route serves the network, and `E_PAYMENT_OUTCOME_UNKNOWN` while an earlier bridge to
 *   the payer can still deliver.
 */
export async function fund(client: Client, options: fund.Options): Promise<fund.ReturnType> {
  const { destination, env, network } = options
  const { FileStore } = await import('machine-fetch/stores')
  const Chains = await import('./Chains.ts')

  const held = await Chains.balance(destination, { owner: options.payer }).catch(() => 0n)
  const needed = options.amount > held ? options.amount - held : 0n
  if (!relayUrl(env, network) && !(await Chains.stargate(env, { chainId: network.chainId }))) {
    if (needed === 0n) return undefined
    throw Errors.from(
      'E_PAYMENT',
      `No bridge routes from ${network.name}, so cross-chain funding cannot run. Send USDC on ${destination.name} to ${options.payer}, then try again.`,
    )
  }

  const attempt = Funding.claim(env, {
    destination: { chainId: destination.chainId, name: destination.name },
    fingerprint: Funding.fingerprint(options.request),
    payer: options.payer,
    requirement: {
      amount: options.amount.toString(),
      asset: destination.usdc.address.toLowerCase(),
      network: destination.network,
    },
    source: options.source,
    tempoChainId: network.chainId,
    url: options.request.url,
  })
  const store = FileStore.create({ directory: Funding.operations(env) })
  const resumed = attempt.reused ? await store.get(attempt.attemptId) : undefined
  // Forgets an attempt that moved nothing, once no other run of the request can still claim it.
  const abandon = async () => {
    const operation = await Promise.resolve(store.get(attempt.attemptId)).catch(() => 'unknown')
    if (operation === undefined && Funding.abandoned(attempt))
      Funding.remove(env, { id: attempt.attemptId })
  }
  const settled = () => Funding.remove(env, { id: attempt.attemptId })
  if (needed === 0n && !resumed) {
    settled()
    return undefined
  }

  try {
    const balances = await sources(client, { env, network, owner: options.source })
    // A resumed operation reconciles from the token of its quote, whatever the account holds now.
    const asset = resumed?.request.from.asset.toLowerCase()
    const usable = asset
      ? balances.filter((entry) => entry.asset.toLowerCase() === asset)
      : balances.filter((entry) => entry.balance >= needed)
    if (!usable.length)
      throw Errors.from(
        'E_INSUFFICIENT_FUNDS',
        `Bridging ${Tokens.format(needed)} USDC to ${destination.name} needs more than the account holds of a token that bridges (${balances.map((entry) => `${Tokens.format(entry.balance)} of ${entry.asset}`).join(', ') || 'none'}). Run \`tempo wallet fund\`, then try again.`,
        { cta: [{ command: 'fund', description: 'Add funds' }] },
      )
    if (!resumed)
      await reconcile(env, {
        chainId: attempt.destination.chainId,
        except: attempt.attemptId,
        network,
        payer: attempt.payer as `0x${string}`,
      })

    const deadline = options.deadline ? options.deadline - Date.now() : undefined
    if (deadline !== undefined && deadline < 1_000)
      throw Errors.from(
        'E_PAYMENT',
        'The payment challenge expires before a bridge could deliver. Nothing moved. Send the request again for a new challenge.',
      )
    for (const [index, source] of usable.entries()) {
      const funder = await create(client, { ...options, asset: source.asset, store })
      try {
        await funder.ensureBalance({
          ...(deadline === undefined ? {} : { deadlineMs: deadline }),
          maxFundingSpend: [
            { amount: options.limit, asset: source.asset, network: `eip155:${network.chainId}` },
          ],
          maxSlippageBps: options.slippage,
          minimum: options.amount,
          operationId: attempt.attemptId,
          ...(options.signal ? { signal: options.signal } : {}),
          target: options.amount,
        })
        return { attemptId: attempt.attemptId, settled }
      } catch (error) {
        // Only a shortfall of this token, before any operation, moves on to the next token.
        const next =
          index < usable.length - 1 &&
          (await shortfall(error)) &&
          (await Promise.resolve(store.get(attempt.attemptId)).catch(() => 'unknown')) === undefined
        if (!next) throw error
      }
    }
    throw new Error('No source token remains.')
  } catch (error) {
    await abandon().catch(() => undefined)
    throw await normalize(error, { id: attempt.attemptId })
  }
}

export declare namespace fund {
  type Options = {
    /** The amount of USDC, in base units, that the payer must hold. */
    amount: bigint
    /** When the challenge expires, in milliseconds since the epoch. The bridge must deliver first. */
    deadline?: number | undefined
    destination: Chains.Destination
    env: NodeJS.ProcessEnv
    /** The fetch of Relay's API and of LayerZero Scan. Defaults to the global fetch. */
    fetch?: typeof globalThis.fetch | undefined
    /** The cap of the bridge's spend on Tempo, in base units, from {@link limit}. */
    limit: bigint
    /** Writes a progress line to stderr. */
    log?: ((line: string) => void) | undefined
    network: Network.Network
    /** The remote payer, which the bridge delivers to. */
    payer: `0x${string}`
    /** The request that the payment pays for. Its digest keys the attempt. */
    request: { body: string; method: string; url: string }
    /** The slippage bound, in basis points, from {@link slippage}. */
    slippage: number
    /** Ends the wait for the bridge, as the request's --timeout does. Funds can still move. */
    signal?: AbortSignal | undefined
    /** The Tempo Account, which the bridge spends from. */
    source: `0x${string}`
  }

  type ReturnType =
    | {
        attemptId: string
        /** Forgets the attempt, once the payment spent its funds. */
        settled: () => void
      }
    | undefined
}

/**
 * Returns how the operation of attempt `id` stands, from its route, within `options.seconds`. A
 * `completed` report counts only once a destination transaction that the route names transferred
 * the USDC to the payer. The payer's balance proves nothing, since it can hold USDC from before.
 * Returns `undefined` for an operation that no route of the network serves.
 */
export async function status(
  operation: import('machine-fetch/cross-chain').CrossChain.Operation,
  options: { env: NodeJS.ProcessEnv; network: Network.Network; seconds: number },
): Promise<Status | undefined> {
  const [{ CrossChainFunder }, { FileStore }, Chains, Rpc] = await Promise.all([
    import('machine-fetch/cross-chain'),
    import('machine-fetch/stores'),
    import('./Chains.ts'),
    import('./Rpc.ts'),
  ])
  const { env, network } = options
  const destination = (await Chains.destinations(env, { chainId: network.chainId })).find(
    (entry) => entry.chainId === operation.request.to.chainId,
  )
  if (!destination) return undefined
  const client = (await Rpc.client(network)) as Client
  const route = (
    await routes(client, {
      asset: operation.request.from.asset as `0x${string}`,
      destination,
      env,
      network,
    })
  ).find((entry) => entry.name === operation.route)
  if (!route) return undefined

  const { status } = await route.status(operation, {
    signal: AbortSignal.timeout(options.seconds * 1000),
  })
  if (status !== 'completed') return status
  const funder = CrossChainFunder.create({
    // The payer's balance proves no delivery, so only the destination transactions count.
    balance: () => 0n,
    delivered: (input) => delivered(destination, input).catch(() => 0n),
    from: operation.request.from,
    operations: FileStore.create({ directory: Funding.operations(env) }),
    pollIntervalMs: 500,
    routes: [route],
    to: operation.request.to,
  })
  return funder.recover(operation.id, { deadlineMs: options.seconds * 1000 }).then(
    () => 'completed' as const,
    () => 'pending' as const,
  )
}

/** Returns the operation of attempt `id` from the file store, or `undefined` without one. */
export async function operation(env: NodeJS.ProcessEnv, options: { id: string }) {
  const { FileStore } = await import('machine-fetch/stores')
  return FileStore.create({ directory: Funding.operations(env) }).get(options.id)
}

/**
 * Returns `client` with fees estimated at the fee cap that signing fills. The routes declare twice
 * the estimated gas fee and refuse to sign a transaction whose gas limit times fee cap exceeds it.
 * The node fills a cap of twice the base fee plus the priority fee, which Viem then multiplies,
 * while Viem estimates the multiplied base fee plus the priority fee: the cap alone took up all of
 * the headroom, and any gas above the estimate, such as an expiring nonce's, failed the bridge.
 */
async function withSigningFees(client: Client): Promise<Client> {
  if (!client.chain) return client
  const { estimateMaxPriorityFeePerGas } = await import('viem/actions')
  return {
    ...client,
    chain: {
      ...client.chain,
      fees: {
        ...client.chain.fees,
        async estimateFeesPerGas({ block, multiply, request, type }) {
          if (type !== 'eip1559' || typeof block.baseFeePerGas !== 'bigint') return null
          const maxPriorityFeePerGas =
            request?.maxPriorityFeePerGas ?? (await estimateMaxPriorityFeePerGas(client))
          return {
            maxFeePerGas: multiply(2n * block.baseFeePerGas + maxPriorityFeePerGas),
            maxPriorityFeePerGas,
          }
        },
      },
    },
  }
}

/** Returns the funder that bridges from `options.asset` to the payer's USDC. */
async function create(
  client: Client,
  options: fund.Options & {
    asset: `0x${string}`
    store: import('machine-fetch/cross-chain').CrossChain.OperationStore
  },
) {
  const [{ CrossChainFunder }, Chains] = await Promise.all([
    import('machine-fetch/cross-chain'),
    import('./Chains.ts'),
  ])
  const { destination, network } = options
  return CrossChainFunder.create({
    balance: (account) => Chains.balance(destination, { owner: account.owner }),
    delivered: (input) => delivered(destination, input),
    from: {
      asset: options.asset,
      chainId: network.chainId,
      currency: 'USD',
      decimals: 6,
      network: `eip155:${network.chainId}`,
      owner: options.source,
    },
    operations: options.store,
    pollIntervalMs: 500,
    routes: await routes(client, options),
    to: {
      asset: destination.usdc.address,
      chainId: destination.chainId,
      currency: 'USD',
      decimals: destination.usdc.decimals,
      network: destination.network,
      owner: options.payer,
    },
  })
}

/**
 * Returns Relay's and Stargate's routes from `options.asset` on Tempo to USDC on the destination.
 * With a client that has an account, the routes sign. Without one, they quote and report status.
 */
async function routes(
  client: Client,
  options: {
    asset: `0x${string}`
    destination: Chains.Destination
    env: NodeJS.ProcessEnv
    fetch?: typeof globalThis.fetch | undefined
    log?: ((line: string) => void) | undefined
    network: Network.Network
    payer?: `0x${string}` | undefined
  },
) {
  const [{ RelayProtocolRoute, StargateRoute }, viem, Chains] = await Promise.all([
    import('machine-fetch/cross-chain'),
    import('viem'),
    import('./Chains.ts'),
  ])
  const { destination, env, network } = options
  const fetch = options.fetch ?? globalThis.fetch
  const log = options.log ?? (() => undefined)
  const to = `${options.payer ?? 'the remote payer'} on ${destination.name}`
  const clients = {
    [destination.chainId]: viem.createClient({
      chain: viem.defineChain({
        id: destination.chainId,
        name: destination.name,
        nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' },
        rpcUrls: { default: { http: [destination.rpcUrl] } },
      }),
      transport: viem.http(destination.rpcUrl, { retryCount: 1 }),
    }) as Client,
    [network.chainId]: await withSigningFees(client),
  }

  const result: import('machine-fetch/cross-chain').CrossChain.Route[] = []
  const url = relayUrl(env, network)
  if (url) {
    const depository = Chains.relayDepository(env, { chainId: network.chainId })
    result.push(
      progress(
        RelayProtocolRoute.create({
          balance: true,
          clients,
          ...(depository ? { depositories: { [network.chainId]: depository } } : {}),
          fetch,
          name: 'relay',
          url,
        }),
        {
          log,
          pending: (reference) => `Waiting for Relay to deliver (request ${reference})`,
          submitted: (quote, reference) =>
            `Bridging ${Tokens.format(quote.amountIn)} to ${to} through Relay (request ${reference})`,
        },
      ),
    )
  }
  const stargate = await Chains.stargate(env, { chainId: network.chainId })
  const endpointId = stargate?.endpointIds[String(destination.chainId)]
  if (stargate && endpointId && stargate.token.toLowerCase() === options.asset.toLowerCase())
    result.push(
      progress(
        StargateRoute.create({
          balance: true,
          clients,
          destinationTokens: { [destination.chainId]: destination.usdc.address },
          endpointIds: { [destination.chainId]: endpointId },
          feeWrapper: stargate.feeWrapper,
          fetch,
          name: 'stargate',
          oft: stargate.oft,
          ...(env.TEMPO_LAYERZERO_SCAN_URL ? { scanUrl: env.TEMPO_LAYERZERO_SCAN_URL } : {}),
          token: stargate.token,
        }),
        {
          log,
          pending: (reference) => `Waiting for Stargate to deliver (transaction ${reference})`,
          submitted: (quote, reference) => {
            const fee = quote.fees.find((entry) => entry.kind === 'provider')?.amount ?? 0n
            return `Bridging ${Tokens.format(quote.amountIn - fee)} (and a LayerZero fee of ${Tokens.format(fee)}) to ${to} through Stargate (transaction ${reference})`
          },
        },
      ),
    )
  return result
}

/** Returns `route`, which logs a line once it submits, and once when it first reports pending. */
function progress<quote extends import('machine-fetch/cross-chain').CrossChain.BoundedQuote>(
  route: import('machine-fetch/cross-chain').CrossChain.Route<quote>,
  options: {
    log: (line: string) => void
    pending: (reference: string) => string
    submitted: (quote: quote, reference: string) => string
  },
): import('machine-fetch/cross-chain').CrossChain.Route<quote> {
  const state = { waiting: false }
  return {
    ...route,
    async quote(request) {
      const quote = await route.quote(request)
      return quote
    },
    async status(operation, context) {
      const result = await route.status(operation, context)
      if (result.status === 'pending' && !state.waiting) {
        state.waiting = true
        options.log(
          options.pending(Errors.sanitize(operation.reference ?? operation.quote.reference)),
        )
      }
      return result
    },
    async submit(input) {
      const result = await route.submit(input)
      options.log(options.submitted(input.quote, Errors.sanitize(result.reference)))
      return result
    },
  }
}

/**
 * Returns the USDC that the destination transaction `input.transaction` transferred to the owner of
 * `input.account`, in base units.
 */
async function delivered(
  destination: Chains.Destination,
  input: { account: { owner: string }; transaction: string },
) {
  const viem = await import('viem')
  const hash = input.transaction.match(/0x[0-9a-fA-F]{64}/)?.[0] as `0x${string}` | undefined
  if (!hash) throw new Error('The destination transaction hash is malformed.')
  const receipt = await viem
    .createPublicClient({ transport: viem.http(destination.rpcUrl, { retryCount: 1 }) })
    .getTransactionReceipt({ hash })
  if (receipt.status !== 'success') return 0n
  return viem
    .parseEventLogs({ abi: viem.erc20Abi, eventName: 'Transfer', logs: receipt.logs })
    .filter(
      (log) =>
        log.address.toLowerCase() === destination.usdc.address.toLowerCase() &&
        log.args.to.toLowerCase() === input.account.owner.toLowerCase(),
    )
    .reduce((sum, log) => sum + log.args.value, 0n)
}

/** Returns the Tempo Account's balance of each token that bridges, most preferred first. */
async function sources(
  client: Client,
  options: { env: NodeJS.ProcessEnv; network: Network.Network; owner: `0x${string}` },
) {
  const [{ Actions }, Chains] = await Promise.all([import('viem/tempo'), import('./Chains.ts')])
  const assets = await Chains.sources(options.env, { chainId: options.network.chainId })
  return Promise.all(
    assets.map(async (asset) => ({
      asset,
      balance: await Actions.token
        .getBalance(client as never, { account: options.owner, token: asset })
        .then((balance) => balance.amount)
        .catch(() => 0n),
    })),
  )
}

/**
 * Settles each other attempt to the same destination and payer before a new bridge. A completed or
 * refunded operation, and an abandoned attempt without one, is forgotten. One still in flight
 * stops the payment.
 */
/**
 * Settles the saved bridges to `options.payer` on `options.chainId`, except attempt `options.except`.
 * A bridge that can still deliver keeps a share of the payer's USDC for its own payment.
 *
 * Returns `settled`, which forgets the bridges of `options.request` once its payment holds their funds.
 *
 * @throws {Errors.CliError} With `E_PAYMENT_OUTCOME_UNKNOWN`, while an earlier bridge can deliver.
 *   With `options.spend`, only when the payer's USDC cannot cover that spend and every such payment.
 */
export async function reconcile(env: NodeJS.ProcessEnv, options: reconcile.Options) {
  const { network, spend } = options
  const fingerprint = options.request ? Funding.fingerprint(options.request) : undefined
  let claimed = 0n
  let pending: string | undefined
  const own: string[] = []
  for (const earlier of Funding.list(env)) {
    if (
      earlier.attemptId === options.except ||
      earlier.destination.chainId !== options.chainId ||
      earlier.payer.toLowerCase() !== options.payer.toLowerCase()
    )
      continue
    // The bridge of the same request funds this payment, as a rerun after a timeout finds it.
    if (earlier.fingerprint === fingerprint) {
      own.push(earlier.attemptId)
      continue
    }
    const found = await operation(env, { id: earlier.attemptId })
    if (!found) {
      if (Funding.abandoned(earlier)) Funding.remove(env, { id: earlier.attemptId })
      continue
    }
    const outcome = await status(found, { env, network, seconds: 10 }).catch(() => undefined)
    if (outcome === 'completed' || outcome === 'refunded') {
      Funding.remove(env, { id: earlier.attemptId })
      continue
    }
    // A status that the route could not report counts as a bridge that can still deliver.
    if (!spend) throw inFlight(earlier.attemptId)
    // The earlier payment needs only the share of its amount that its bridge does not deliver.
    const share = BigInt(earlier.requirement.amount) - found.request.amountOut
    claimed += share > 0n ? share : 0n
    pending ??= earlier.attemptId
  }
  if (spend && pending && spend.held - claimed < spend.amount) throw inFlight(pending)
  return {
    /** Forgets the bridges of the same request, once the payment spent their funds. */
    settled: () => {
      for (const id of own) Funding.remove(env, { id })
    },
  }
}

export declare namespace reconcile {
  type Options = {
    /** The destination chain of the bridges. */
    chainId: number
    /** The attempt to skip, which is the caller's own. */
    except?: string | undefined
    network: Network.Network
    /** The remote payer, which the bridges deliver to. */
    payer: `0x${string}`
    /** The request that the payment pays for. A bridge of the same request is the payment's own. */
    request?: { body: string; method: string; url: string } | undefined
    /**
     * A payment that needs no bridge: its amount and the payer's USDC, in base units. Without it,
     * every bridge that can still deliver refuses.
     */
    spend?: { amount: bigint; held: bigint } | undefined
  }
}

/** Returns `E_PAYMENT_OUTCOME_UNKNOWN` for a bridge that can still deliver, with its recover CTA. */
function inFlight(id: string) {
  return Errors.from(
    'E_PAYMENT_OUTCOME_UNKNOWN',
    `The bridge of funding operation ${id} can still deliver, so no new bridge started. Run \`tempo wallet funding recover ${id}\`, then send the request again.`,
    { cta: [{ command: `funding recover ${id}`, description: 'Check the bridge' }] },
  )
}

/** Returns whether every route refused only because the source token could not cover its quote. */
async function shortfall(error: unknown) {
  const { Funder } = await import('machine-fetch')
  return (
    Funder.cheapestRefusal(error, Funder.SourceBalanceError) !== undefined &&
    Funder.cheapestRefusal(error, Funder.FundingLimitError) === undefined
  )
}

/**
 * Returns the CLI error of a machine-fetch failure in the bridge of attempt `options.id`. Other
 * errors pass to {@link Errors.normalize}.
 */
async function normalize(error: unknown, options: { id: string }) {
  if (error instanceof Errors.CliError) return error
  const {
    CrossChainFunder,
    Errors: MachineErrors,
    Funder,
  } = await Promise.all([import('machine-fetch'), import('machine-fetch/cross-chain')]).then(
    ([main, crossChain]) => ({ ...main, ...crossChain }),
  )
  if (!(error instanceof MachineErrors.BaseError)) return Errors.normalize(error)
  const message = Errors.sanitize(error.shortMessage)

  const cap = Funder.cheapestRefusal(error, Funder.FundingLimitError)
  if (cap)
    return Errors.from(
      'E_LIMIT_EXCEEDED',
      `The bridge costs up to ${Tokens.format(cap.required)}, fees and gas included, more than --max-funding-spend. Nothing moved. To allow it, run the request again with --max-funding-spend ${Tokens.format(cap.required)}.`,
    )
  const short = Funder.cheapestRefusal(error, Funder.SourceBalanceError)
  if (short)
    return Errors.from(
      'E_INSUFFICIENT_FUNDS',
      `The bridge needs ${Tokens.format(short.required)} with its fee, and the account holds ${Tokens.format(short.held)}. Nothing moved. Run \`tempo wallet fund\`, then try again.`,
      { cta: [{ command: 'fund', description: 'Add funds' }] },
    )
  if (
    error instanceof Funder.FundingRecoveryError ||
    error instanceof CrossChainFunder.OperationMismatchError
  ) {
    const id =
      error instanceof CrossChainFunder.OperationMismatchError ? error.operation.id : options.id
    // The leaf causes name why the bridge stopped, such as a refused transaction.
    const reasons = [
      ...new Set(
        causes(error).map((cause) => Errors.sanitize(cause.split('\n')[0]!).slice(0, 160)),
      ),
    ]
    return Errors.from(
      'E_PAYMENT_OUTCOME_UNKNOWN',
      `${message}${reasons.length ? ` (${reasons.slice(0, 3).join('; ')})` : ''}. Funding operation ${id} can have moved funds. Do not pay again before \`tempo wallet funding recover ${id}\` reconciles it.`,
      { cta: [{ command: `funding recover ${id}`, description: 'Check the bridge' }] },
    )
  }
  if (error instanceof Funder.InsufficientFundsError)
    return Errors.from('E_INSUFFICIENT_FUNDS', `${message}. Run \`tempo wallet fund\`.`, {
      cta: [{ command: 'fund', description: 'Add funds' }],
    })
  if (error instanceof Funder.NoRouteError) {
    // The leaf causes name why each route declined. They quote the providers, so they stay short.
    const reasons = [...new Set(causes(error).map((cause) => Errors.sanitize(cause).slice(0, 160)))]
    return Errors.from(
      'E_PAYMENT',
      reasons.length ? `${message}: ${reasons.slice(0, 3).join('; ')}` : message,
    )
  }
  if (error instanceof Funder.FundingError) return Errors.from('E_PAYMENT', message)
  return Errors.from('E_RUNTIME', message)
}

/** Returns the messages of the leaf causes of `error`, breadth first, including an AggregateError's. */
function causes(error: unknown) {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  const leaves: string[] = []
  while (queue.length) {
    const current = queue.shift()
    if (!(current instanceof Error) || seen.has(current)) continue
    seen.add(current)
    const children = [current.cause, ...(current instanceof AggregateError ? current.errors : [])]
    if (current !== error && !(current instanceof AggregateError) && current.message)
      leaves.push(current.message)
    queue.push(...children)
  }
  return leaves
}

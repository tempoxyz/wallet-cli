/**
 * The EVM chains and tokens that payments and cross-chain funding trust: Base for mainnet, Base
 * Sepolia for testnet, and the entries of `TEMPO_DEV_CHAINS`, such as the local stack's chain. An
 * offer on another chain, or in another token, is never paid or funded.
 * @module
 */
import { z } from 'incur'

import * as Errors from './Errors.ts'

/** An EVM chain that the remote payer pays on, and its USDC, with its EIP-3009 domain. */
export type Destination = {
  chainId: number
  /** A short name for messages and `--payment-network`, such as `base`. */
  name: string
  /** The CAIP-2 network, such as `eip155:8453`. */
  network: `eip155:${number}`
  /** The RPC endpoint of balance and receipt reads. */
  rpcUrl: string
  usdc: {
    address: `0x${string}`
    /** USDC's decimals. Always 6. */
    decimals: number
    /** The name of the EIP-712 domain that authorizations sign under. */
    name: string
    /** The version of the EIP-712 domain. */
    version: string
  }
}

/** A Stargate OFT on a Tempo chain: the token that it bridges, and its LayerZero fee wrapper. */
export type Stargate = {
  /** The LayerZero endpoint ID of each destination, by chain ID. */
  endpointIds: Record<string, number>
  /** The contract that wraps the token into LayerZero's messaging-fee token. */
  feeWrapper: `0x${string}`
  oft: `0x${string}`
  token: `0x${string}`
}

const mainnet = 4217
const testnet = 42431

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address')
  .transform((value) => value as `0x${string}`)
const chainKey = z.string().regex(/^[1-9]\d*$/)

/** The entries of one Tempo chain in `TEMPO_DEV_CHAINS`. */
const chain = z.object({
  crossChainSources: z.array(address).optional(),
  destinations: z
    .array(
      z.object({
        chainId: z.number().int().positive(),
        name: z.string().regex(/^[a-z0-9-]{1,32}$/),
        rpcUrl: z.string().url(),
        usdc: z.object({ address, name: z.string().min(1), version: z.string().min(1) }),
      }),
    )
    .default([]),
  relayDepository: address.optional(),
  stargate: z
    .object({
      endpointIds: z.record(chainKey, z.number().int().positive()),
      feeWrapper: address,
      oft: address,
      token: address,
    })
    .optional(),
})

/** The shapes of `TEMPO_DEV_CHAINS`: the entries of each Tempo chain, by chain ID. */
export const schema = { devChains: z.object({ tempo: z.record(chainKey, chain).default({}) }) }

/**
 * Returns the `TEMPO_DEV_CHAINS` entries of Tempo chain `chainId`, or `undefined` without any.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a `TEMPO_DEV_CHAINS` that is no valid JSON table.
 */
export function dev(env: NodeJS.ProcessEnv, options: { chainId: number }) {
  const raw = env.TEMPO_DEV_CHAINS?.trim()
  if (!raw) return undefined
  const json = (() => {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      throw Errors.usage(
        'TEMPO_DEV_CHAINS is no JSON. Set it to the table that `node scripts/stack.ts` writes.',
      )
    }
  })()
  const parsed = schema.devChains.safeParse(json)
  if (!parsed.success)
    throw Errors.usage(
      `TEMPO_DEV_CHAINS is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}.`,
    )
  return parsed.data.tempo[String(options.chainId)]
}

/**
 * Returns the EVM chains where payments of Tempo chain `chainId` may go: Base for mainnet, Base
 * Sepolia for testnet, then the `TEMPO_DEV_CHAINS` destinations. `TEMPO_BASE_RPC_URL` replaces
 * Base's public RPC.
 */
export async function destinations(
  env: NodeJS.ProcessEnv,
  options: { chainId: number },
): Promise<readonly Destination[]> {
  const listed = await (async () => {
    if (options.chainId !== mainnet && options.chainId !== testnet) return []
    const { usdc } = await import('viem/tokens')
    const addresses = usdc.addresses as Record<number, `0x${string}`>
    if (options.chainId === mainnet)
      return [
        {
          chainId: 8453,
          name: 'base',
          rpcUrl: env.TEMPO_BASE_RPC_URL || 'https://mainnet.base.org',
          usdc: { address: addresses[8453]!, name: 'USD Coin', version: '2' },
        },
      ]
    return [
      {
        chainId: 84532,
        name: 'base-sepolia',
        rpcUrl: 'https://sepolia.base.org',
        usdc: { address: addresses[84532]!, name: 'USDC', version: '2' },
      },
    ]
  })()
  return [...listed, ...(dev(env, options)?.destinations ?? [])].map((entry) => ({
    chainId: entry.chainId,
    name: entry.name,
    network: `eip155:${entry.chainId}` as const,
    rpcUrl: entry.rpcUrl,
    usdc: { ...entry.usdc, decimals: 6 },
  }))
}

/**
 * Whether `--payment-network <name>` names `destination`: by its name, or `base` for Base
 * Sepolia, which is the Base of testnet.
 */
export function names(destination: Pick<Destination, 'chainId' | 'name'>, name: string) {
  return destination.name === name || (name === 'base' && destination.chainId === 84532)
}

/**
 * Returns the Tempo tokens that cross-chain funding may bridge from on `chainId`, most preferred
 * first: USDC.e, which Relay and Stargate take, then OUSD, which Relay takes. Empty where no
 * bridge routes from the chain.
 */
export async function sources(
  env: NodeJS.ProcessEnv,
  options: { chainId: number },
): Promise<readonly `0x${string}`[]> {
  const entry = dev(env, options)?.crossChainSources
  if (entry) return entry
  if (options.chainId !== mainnet) return []
  const { ousd, usdce } = await import('viem/tokens')
  return [
    usdce(mainnet).address as `0x${string}`,
    (ousd.addresses as Record<number, `0x${string}`>)[mainnet]!,
  ]
}

/**
 * Returns Relay's v2 depository on Tempo chain `chainId`, which contract deposits approve and pay
 * into. The CLI pins it, and never takes it from a quote.
 */
export function relayDepository(env: NodeJS.ProcessEnv, options: { chainId: number }) {
  const entry = dev(env, options)?.relayDepository
  if (entry) return entry
  return options.chainId === mainnet
    ? ('0x4cD00E387622C35bDDB9b4c962C136462338BC31' as const)
    : undefined
}

/**
 * Returns the Stargate OFT of USDC.e on Tempo chain `chainId`, from Tempo's bridging guide, or
 * `undefined` where Stargate routes from no token. Stargate burns USDC.e on Tempo and releases USDC.
 */
export async function stargate(
  env: NodeJS.ProcessEnv,
  options: { chainId: number },
): Promise<Stargate | undefined> {
  const entry = dev(env, options)?.stargate
  if (entry) return entry
  if (options.chainId !== mainnet) return undefined
  const { usdce } = await import('viem/tokens')
  return {
    endpointIds: { '8453': 30184 },
    feeWrapper: '0x0cEb237E109eE22374a567c6b09F373C73FA4cBb',
    oft: '0x8c76e2F6C5ceDA9AA7772e7efF30280226c44392',
    token: usdce(mainnet).address as `0x${string}`,
  }
}

/** Returns the USDC balance of `owner` on `destination`, in base units. */
export async function balance(destination: Destination, options: { owner: `0x${string}` }) {
  const { createPublicClient, erc20Abi, http } = await import('viem')
  return createPublicClient({
    transport: http(destination.rpcUrl, { retryCount: 1 }),
  }).readContract({
    abi: erc20Abi,
    address: destination.usdc.address,
    args: [options.owner],
    functionName: 'balanceOf',
  })
}

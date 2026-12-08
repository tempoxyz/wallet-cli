/**
 * The networks that the CLI acts on, and the services of each: the Tempo node, Tempo ID, and the
 * Tempo API. Resolves the selected network from the flag, the environment, and the config file.
 * @module
 */
import * as Config from './Config.ts'
import * as Errors from './Errors.ts'

/** A network that the CLI can act on. */
export type Network = {
  /** The Tempo Account's chain. */
  chainId: number
  /** The Tempo API that indexes the chain, such as `https://api.tempo.xyz`. */
  apiUrl: string
  /** The network's explorer, which a transaction's link names. Absent for a local chain. */
  explorerUrl?: string | undefined
  /** Tempo ID, which signs the user in. */
  idUrl: string
  /** The network's name, as `--network` takes it. */
  name: Name
  /** The node's JSON-RPC URL. */
  rpcUrl: string
}

/** The name of a network. */
export type Name = 'local' | 'mainnet' | 'testnet'

/** The names that `--network` takes, with their aliases. */
export const names = ['local', 'mainnet', 'moderato', 'tempo', 'testnet'] as const

/** The built-in networks, before the environment overrides their services. */
export const defaults = {
  local: {
    apiUrl: 'http://localhost:18546',
    chainId: 1337,
    idUrl: 'http://localhost:18547',
    name: 'local',
    rpcUrl: 'http://127.0.0.1:18545/1',
  },
  mainnet: {
    apiUrl: 'https://api.tempo.xyz',
    chainId: 4217,
    explorerUrl: 'https://explore.tempo.xyz',
    idUrl: 'https://id.tempo.xyz',
    name: 'mainnet',
    rpcUrl: 'https://rpc.tempo.xyz',
  },
  testnet: {
    apiUrl: 'https://api.tempo.xyz',
    chainId: 42431,
    explorerUrl: 'https://explore.moderato.tempo.xyz',
    idUrl: 'https://id.tempo.xyz',
    name: 'testnet',
    rpcUrl: 'https://rpc.moderato.tempo.xyz',
  },
} as const satisfies Record<Name, Network>

/**
 * Returns the network's name for `value`, which takes an alias: `tempo` for mainnet, and `moderato`
 * for testnet.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a name that no network has.
 */
export function parse(value: string): Name {
  const name = value.trim().toLowerCase()
  if (name === 'tempo' || name === 'mainnet') return 'mainnet'
  if (name === 'moderato' || name === 'testnet' || name === 'tempo-moderato') return 'testnet'
  if (name === 'local') return 'local'
  throw Errors.usage(`Unknown network "${value}". Use mainnet, testnet, or local.`)
}

/**
 * Resolves the network that a command acts on: `--network`, then `TEMPO_NETWORK`, then the saved
 * `network` setting, then mainnet. `TEMPO_RPC_URL`, `TEMPO_ID_URL`, `TEMPO_API_URL`, and
 * `TEMPO_CHAIN_ID` replace the network's services, such as those of the local stack, and a saved
 * `rpc-url` of the network replaces its node.
 */
export function resolve(options: resolve.Options = {}): Network {
  const env = options.env ?? process.env
  const config = options.config ?? Config.read({ env })
  const name = parse(
    options.network ?? env.TEMPO_NETWORK ?? env.TEMPO_WALLET_NETWORK ?? config.network ?? 'mainnet',
  )
  const base: Network = defaults[name]
  const chainId = env.TEMPO_CHAIN_ID ? Number(env.TEMPO_CHAIN_ID) : base.chainId
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw Errors.usage(`TEMPO_CHAIN_ID must be a positive integer, not "${env.TEMPO_CHAIN_ID}".`)

  return {
    ...base,
    apiUrl: env.TEMPO_API_URL ?? base.apiUrl,
    chainId,
    idUrl: env.TEMPO_ID_URL ?? base.idUrl,
    rpcUrl: env.TEMPO_RPC_URL ?? config.rpcUrls?.[name] ?? base.rpcUrl,
  }
}

/**
 * Returns the follow-up `command` with `--network` for a network other than mainnet, so the
 * follow-up runs on the same network as the command that suggests it.
 */
export function command(network: Pick<Network, 'name'>, command: string) {
  return network.name === 'mainnet' ? command : `${command} --network ${network.name}`
}

export declare namespace resolve {
  type Options = {
    /** The saved settings. Defaults to the config file. */
    config?: Config.Config | undefined
    /** The environment. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
    /** The `--network` flag. */
    network?: string | undefined
  }
}

/** Returns the explorer link of a transaction, or `undefined` on a network without an explorer. */
export function txUrl(network: Network, hash: string) {
  return network.explorerUrl ? `${network.explorerUrl}/tx/${hash}` : undefined
}

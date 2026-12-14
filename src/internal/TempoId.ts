/**
 * The CLI's instance of `accounts`, the SDK of Tempo ID: the device grant as the `tempo-cli` app,
 * transactions through the `viem` plugin, MPP payments through the `mpp` plugin, and a local owner
 * key for `--private-key`. Each network keeps its session in its own file under `TEMPO_HOME`, so a
 * login on testnet keeps the mainnet session. The SDK loads on the first call, never at startup.
 * @module
 */
import * as Path from 'node:path'

import * as Config from './Config.ts'
import type * as Network from './Network.ts'

/** The device app that the CLI signs in as. `TEMPO_CLIENT_ID` replaces it, such as for a test app. */
export const clientId = 'tempo-cli'

/** Returns the path of the network's store: the session and the named access keys. */
export function storePath(
  network: Pick<Network.Network, 'name'>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const file = network.name === 'mainnet' ? 'store.json' : `store.${network.name}.json`
  return Path.join(Config.home(env), 'id', file)
}

/**
 * Creates the instance for `network`. `onCode` receives each device code that a sign-in shows, such
 * as the code of `login` or of a transaction above the access key's limit.
 */
export async function create(options: create.Options) {
  const { network } = options
  const [{ Accounts, Store }, { device, local, viem }, { mpp }, { http, defineChain }, chains] =
    await Promise.all([
      import('accounts/lite'),
      import('accounts/plugins'),
      import('accounts/mpp'),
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

  const transport = http(network.rpcUrl)
  const { submission } = options
  // Viem can turn an accepted send into a receipt poll. Observe the RPC before it does.
  const tracked: import('viem').Transport = (parameters) => {
    const rpc = transport(parameters)
    return {
      ...rpc,
      async request(request, options) {
        if (request.method !== 'eth_sendRawTransactionSync') return rpc.request(request, options)
        if (submission) submission.sent = true
        try {
          return await rpc.request(request, options)
        } catch (error) {
          if (submission) submission.error = error
          throw error
        }
      },
    }
  }

  return Accounts.create({
    chain: network.chainId,
    clientId: options.env?.TEMPO_CLIENT_ID ?? process.env.TEMPO_CLIENT_ID ?? clientId,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    plugins: [
      device({ onCode: (code) => options.onCode?.(code) }),
      local(),
      viem({ chain, transport: submission ? tracked : transport }),
      mpp({ clientId: 'tempo-cli', ...options.mpp }),
    ],
    store: options.store ?? Store.file(storePath(network, options.env)),
    url: network.idUrl,
  })
}

export declare namespace create {
  type Options = {
    /** The environment. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
    /** Calls Tempo ID, such as the claim of an unsecured wallet at `login`. Defaults to the global one. */
    fetch?: typeof globalThis.fetch | undefined
    /** The settings of the `mpp` plugin, such as `maxAmount`. */
    mpp?: Record<string, unknown> | undefined
    /** The network to act on. */
    network: Network.Network
    /** Receives each device code that a sign-in shows. */
    onCode?: ((code: Code) => void | Promise<void>) | undefined
    /** The store. Defaults to the network's file. */
    store?: import('accounts/lite').Store.Store | undefined
    /** The synchronous submission of one idempotent send, before polling. */
    submission?: { error?: unknown; sent: boolean } | undefined
  }

  /** A device code that the user approves on Tempo ID's device page. */
  type Code = {
    expiresIn: number
    userCode: string
    verificationUri: string
    verificationUriComplete: string
  }
}

/** The instance that {@link create} returns. */
export type Instance = Awaited<ReturnType<typeof create>>

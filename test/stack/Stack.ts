import { Setup } from 'prool/playwright'
import * as Bridges from './Bridges.ts'
import * as Chain from './Chain.ts'
import * as Evm from './Evm.ts'
import * as LayerZero from './LayerZero.ts'
import * as Relay from './Relay.ts'
import * as TempoApi from './TempoApi.ts'
import * as TempoId from './TempoId.ts'
import * as Tidx from './Tidx.ts'

// `id` starts the node, Tempo ID, the stand-in for Base, and the bridge stand-ins. `api` adds the
// Tempo API and tidx.
export type Mode = 'api' | 'id'

export const modes = ['id', 'api'] as const satisfies readonly Mode[]

export const mode = parse(process.env.E2E_STACK)

// Starts the services of `mode` in order, and resolves to their teardown.
export function setup(mode: Mode, options: setup.Options = {}) {
  const instances = {
    chain: Chain.server(),
    // Tempo ID applies its migrations while the Tempo API seeds the chain and tidx indexes it.
    services: together([
      TempoId.instance(
        mode === 'api' ? { tempoApi: { apiKey: TempoApi.apiKey, url: TempoApi.url } } : {},
      ),
      service(Evm.start),
      ...(mode === 'api' ? [service(TempoApi.start), service(Tidx.start)] : []),
    ]),
    // The bridge stand-ins deploy on the node, and release USDC on the stand-in for Base.
    bridges: service(startBridges),
  }
  if (!options.log) return Setup.define({ instances })
  return Setup.define({
    instances: Object.fromEntries(
      Object.entries(instances).map((entry) => [entry[0], timed(entry, options)]),
    ),
  })
}

export declare namespace setup {
  type Options = {
    /** Logs each service's start time, such as `chain (12 s)`. Omit to skip logging. */
    log?: ((message: string) => void) | undefined
  }
}

/** The variables that name the services of `mode`, for a client of the stack. */
export function env(mode: Mode) {
  return {
    TEMPO_RPC_URL: Chain.rpcUrl,
    TEMPO_CHAIN_ID: String(Chain.chain.id),
    TEMPO_DEV_CHAINS: JSON.stringify(Bridges.devChains()),
    TEMPO_ID_URL: TempoId.url,
    TEMPO_LAYERZERO_SCAN_URL: LayerZero.url,
    TEMPO_RELAY_URL: Relay.url,
    ...(mode === 'api'
      ? {
          TEMPO_API_URL: TempoApi.url,
          TEMPO_API_KEY: TempoApi.apiKey,
          TIDX_URL: Tidx.url,
        }
      : {}),
  }
}

// Deploys the bridge contracts, then serves the Relay and LayerZero Scan stand-ins.
async function startBridges() {
  await Bridges.deploy()
  const started = await Promise.allSettled([Relay.start(), LayerZero.start()])
  const stop = async () => {
    for (const result of started) if (result.status === 'fulfilled') await result.value.stop()
  }
  const failed = started.find((result) => result.status === 'rejected')
  if (failed) {
    await stop()
    throw failed.reason
  }
  return { stop }
}

// Wraps a service to log how long it took to start.
function timed(entry: readonly [string, Setup.Startable], options: setup.Options): Setup.Startable {
  return {
    async start() {
      const started = performance.now()
      await entry[1].start()
      options.log?.(`${entry[0]} (${Math.round((performance.now() - started) / 1000)} s)`)
    },
    stop: () => entry[1].stop(),
  }
}

function parse(value: string | undefined): Mode {
  const mode = value || 'api'
  if (!modes.includes(mode as Mode))
    throw new Error(`\`E2E_STACK\` is ${mode}. Name one of ${modes.join(', ')}.`)
  return mode as Mode
}

// A service module whose `start()` resolves to its `stop()`.
function service(start: () => Promise<{ stop: () => Promise<void> }>) {
  let started: { stop: () => Promise<void> } | undefined
  return {
    async start() {
      started = await start()
    },
    async stop() {
      await started?.stop()
      started = undefined
    },
  }
}

// Starts services in parallel. If one fails, the others stop before the start rejects.
function together(services: readonly Setup.Startable[]) {
  return {
    async start() {
      const results = await Promise.allSettled(services.map((entry) => entry.start()))
      const failed = results.find((result) => result.status === 'rejected')
      if (!failed) return
      await Promise.allSettled(services.map((entry) => entry.stop()))
      throw failed.reason
    },
    async stop() {
      await Promise.all(services.map((entry) => entry.stop()))
    },
  }
}

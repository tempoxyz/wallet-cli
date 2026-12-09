import * as TestContainers from 'prool/testcontainers'
import { GenericContainer, Network, Wait } from 'testcontainers'
import * as Apps from './Apps.ts'
import * as Chain from './Chain.ts'
import * as Images from './Images.ts'

// A running tidx, which the stack then starts no container for.
export const external = process.env.TIDX_URL || undefined

export const port = Apps.ports.tidx

export const url = new URL(external ?? `http://127.0.0.1:${port}`).origin

// The local node's indexer, with its own Postgres and ClickHouse, set up like tempoxyz/api's
// `docker-compose.yml`. tidx creates its tables in both on first start.
const config = `[http]
enabled = true
port = ${port}
bind = "0.0.0.0"

[prometheus]
enabled = false

[[chains]]
name = "localnet"
chain_id = ${Chain.chain.id}
rpc_url = "${TestContainers.Network.reachable(Chain.rpcUrl)}"
backfill = true
batch_size = 100

[chains.postgres]
url = "postgres://tidx:tidx@tidx-db:5432/tidx"

[chains.clickhouse]
enabled = true
url = "http://tidx-clickhouse:8123"
`

export async function healthy() {
  const response = await fetch(`${url}/health`, {
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
  await response?.body?.cancel()
  return response?.ok === true
}

/**
 * Resolves once tidx has indexed `blockNumber`. The indexer trails the node by a block or two.
 *
 * @throws {Error} If tidx stays behind for 30 seconds.
 */
export async function synced(blockNumber: bigint) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const response = await fetch(`${url}/status`).catch(() => undefined)
    const status = response?.ok
      ? ((await response.json()) as {
          chains: readonly { chain_id: number; synced_num: number }[]
        })
      : undefined
    const chain = status?.chains.find((entry) => entry.chain_id === Chain.chain.id)
    if (chain && BigInt(chain.synced_num) >= blockNumber) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`tidx at ${url} did not reach block ${blockNumber} within 30 seconds.`)
}

// tidx with its stores, or the tidx at `TIDX_URL`. Resolves to its `stop()`.
export async function start() {
  if (external) {
    if (!(await healthy()))
      throw new Error(
        `tidx at ${url} failed its health check. Start tidx there, or unset \`TIDX_URL\`.`,
      )
    return { stop: () => Promise.resolve() }
  }

  const network = await new Network().start()
  const stores = await Promise.allSettled([
    new GenericContainer(Images.postgres)
      .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off'])
      .withEnvironment({
        POSTGRES_DB: 'tidx',
        POSTGRES_PASSWORD: 'tidx',
        POSTGRES_USER: 'tidx',
      })
      .withNetwork(network)
      .withNetworkAliases('tidx-db')
      // Postgres restarts once after it creates the database.
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start(),
    new GenericContainer(Images.clickhouse)
      .withEnvironment({ CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: '1' })
      .withNetwork(network)
      .withNetworkAliases('tidx-clickhouse')
      // Waits for the port from the host side.
      .withExposedPorts(8123)
      .withWaitStrategy(Wait.forHttp('/ping', 8123).forStatusCode(200))
      .start(),
  ])
  const started = stores.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  const stopStores = async () => {
    await Promise.all(started.map((container) => container.stop()))
    await network.stop()
  }
  const failed = stores.find((result) => result.status === 'rejected')
  if (failed) {
    await stopStores()
    throw failed.reason
  }

  const tidx = await new GenericContainer(Images.tidx)
    .withCommand(['up', '--config', '/tmp/config.toml'])
    .withCopyContentToContainer([{ content: config, target: '/tmp/config.toml' }])
    .withEnvironment({ RUST_LOG: 'tidx=warn' })
    .withExposedPorts({ container: port, host: port })
    .withExtraHosts([TestContainers.Network.hostGateway])
    .withNetwork(network)
    .withWaitStrategy(Wait.forHttp('/health', port).forStatusCode(200))
    .start()
    .catch(async (error: unknown) => {
      await stopStores()
      throw error
    })

  return {
    stop: async () => {
      await tidx.stop()
      await stopStores()
    },
  }
}

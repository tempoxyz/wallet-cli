import * as TestContainers from 'prool/testcontainers'
import { GenericContainer, Network, Wait } from 'testcontainers'
import { tempo } from 'viem/chains'
import * as Apps from './Apps.ts'
import * as Chain from './Chain.ts'
import * as Images from './Images.ts'
import * as TempoId from './TempoId.ts'
import * as Tidx from './Tidx.ts'

// A running Tempo API, which the stack then starts no container for.
export const external = process.env.TEMPO_API_URL || undefined

// The image provisions this development key with every scope. `TEMPO_API_KEY`, which can be a real
// key, is used only with an external API.
export const apiKey = (external && process.env.TEMPO_API_KEY) || 'tempo:sk:admin'

// The dev genesis account the node's faucet drips from. The API's sponsor pays fees with it.
export const feePayer = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

export const port = Apps.ports.tempoApi

export const url = new URL(external ?? `http://127.0.0.1:${port}`).origin

// Applies the migrations without the API's CLI, which first fetches its documentation commands from
// a public host. Serves `src/index.ts`, since `src/dev.ts` also bundles about 400 MB of docs.
//
// Tempo ID's tokens name `TempoId.url`, a loopback origin, as their issuer, and the API fetches the
// issuer's keys from it. A proxy on the container's loopback forwards that port to the host.
const command = String.raw`set -e
node -e '
const net = require("node:net")
for (const host of ["127.0.0.1", "::1"])
  net.createServer((socket) => {
    const upstream = net.connect(${TempoId.port}, "host.docker.internal")
    socket.pipe(upstream).pipe(socket)
    socket.on("error", () => upstream.destroy())
    upstream.on("error", () => socket.destroy())
  }).on("error", () => {}).listen(${TempoId.port}, host)
' &
pnpm --dir apps/api exec tsx --eval '
import("tapimo/server").then(async ({ Db }) => {
  const db = Db.postgres({ connectionString: process.env.DATABASE_URL })
  try { await db.migrate() } finally { await db.close() }
}).catch((error) => { console.error(error); process.exit(1) })
'
# The seed gives up when the node answers slowly, as on a loaded machine, so it tries twice more.
for attempt in 1 2 3; do
  pnpm --dir apps/api seed:localnet && break
  [ "$attempt" = 3 ] && exit 1
  sleep 2
done
pnpm --dir apps/api seed:dev-key
exec pnpm --dir apps/api exec wrangler dev src/index.ts --ip 0.0.0.0 --port "$PORT" \
  --inspector-port "$INSPECTOR_PORT" --show-interactive-dev-session=false`

export async function healthy() {
  const response = await fetch(`${url}/health`, {
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
  await response?.body?.cancel()
  return response?.ok === true
}

// The Tempo API with its own Postgres, or the API at `TEMPO_API_URL`. Resolves to its `stop()`.
export async function start() {
  if (external) {
    if (!(await healthy()))
      throw new Error(
        `The Tempo API at ${url} failed its health check. Start an API there, or unset \`TEMPO_API_URL\`.`,
      )
    return { stop: () => Promise.resolve() }
  }

  const network = await new Network().start()
  const database = await new GenericContainer(Images.postgres)
    .withEnvironment({
      POSTGRES_DB: 'tempo_api',
      POSTGRES_PASSWORD: 'postgres',
    })
    .withNetwork(network)
    .withNetworkAliases('postgres')
    // Postgres restarts once after it creates the database.
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()
    .catch(async (error: unknown) => {
      await network.stop()
      throw error
    })
  const stopDatabase = async () => {
    await database.stop()
    await network.stop()
  }

  const databaseUrl = 'postgres://postgres:postgres@postgres:5432/tempo_api'
  const rpcUrl = TestContainers.Network.reachable(Chain.rpcUrl)
  const api = await new GenericContainer(Images.api)
    .withCommand(['sh', '-c', command])
    .withEnvironment({
      CLICKHOUSE_URL: '',
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: databaseUrl,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_CACHED: databaseUrl,
      DATABASE_URL: databaseUrl,
      ENVIRONMENT: 'development',
      FEE_PAYER_PRIVATE_KEY: feePayer,
      // Caps wrangler's esbuild heap at about 1.1 GB. `GOMEMLIMIT` stalls the build instead.
      GOGC: '25',
      // Inside the container only, apart from the proxy's port of Tempo ID.
      INSPECTOR_PORT: String(port + 10_000),
      LOCALNET_RPC_URL: rpcUrl,
      MPP_ACCOUNT_PRIVATE_KEY: feePayer,
      MPP_SECRET_KEY: 'tempo-wallet-stack-mpp-secret-at-least-32-bytes',
      PORT: String(port),
      // Tempo mainnet also names the local node, so the API never reads the public mainnet RPC.
      RPC_URL: JSON.stringify({
        [Chain.chain.id]: rpcUrl,
        [tempo.id]: rpcUrl,
      }),
      SENTRY_DSN: '',
      TEMPO_ID_CONSOLE_CLIENT_ID: Apps.consoleApp.clientId,
      TEMPO_ID_CONSOLE_PRIVATE_KEY: JSON.stringify(Apps.consoleApp.privateKey),
      TEMPO_ID_ISSUER: TempoId.url,
      TEMPO_ID_RESOURCE: Apps.tempoApi.resource,
      // The API's `TIDX_URL` is a JSON map of chain IDs to URLs. The data routes, such as an address's
      // activities, serve only chains listed there. The API starts before tidx is up, and its reads
      // fail until then.
      TIDX_URL: JSON.stringify({
        [Chain.chain.id]: TestContainers.Network.reachable(Tidx.url),
      }),
    })
    .withExposedPorts({ container: port, host: port })
    .withExtraHosts([TestContainers.Network.hostGateway])
    .withNetwork(network)
    // The API bundles its Worker and seeds the chain before it listens, which takes minutes on a
    // loaded machine.
    .withStartupTimeout(10 * 60_000)
    .withWaitStrategy(Wait.forHttp('/health', port).forStatusCode(200))
    .start()
    .catch(async (error: unknown) => {
      await stopDatabase()
      throw error
    })

  return {
    stop: async () => {
      await api.stop()
      await stopDatabase()
    },
  }
}

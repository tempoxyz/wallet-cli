// The pinned image of each service of the local stack. Pin images only here. Each `*_IMAGE` variable
// names another image. Pulling the `ghcr.io/tempoxyz` images needs `docker login ghcr.io`.

// The node of tempoxyz/tempo.com-exp's stack, a commit of Tempo's main branch.
export const node = process.env.TEMPO_NODE_IMAGE || 'ghcr.io/tempoxyz/tempo:sha-9634fed'

// tempoxyz/id#1464, whose /pay page pays a link without a redirect for `receive`. Move to main once it merges.
export const id =
  process.env.TEMPO_ID_IMAGE || 'ghcr.io/tempoxyz/id-dev:156e39f413c289cfb05fa47a60ad3e7f4acbfd4f'

export const api =
  process.env.TEMPO_API_IMAGE || 'ghcr.io/tempoxyz/api-dev:3fcea33b6c6f82bab5bcce9afb523b9ebbd7f449'

// The Foundry release whose anvil stands in for Base, as the old CLI's suite pinned it.
export const evm = process.env.EVM_IMAGE || 'ghcr.io/foundry-rs/foundry:v1.8.4'

export const postgres = 'postgres:17-alpine'

// The tidx release that indexer.tempo.xyz runs, and the ClickHouse version of tempoxyz/api's
// `docker-compose.yml`.
export const tidx = process.env.TIDX_IMAGE || 'ghcr.io/tempoxyz/tidx:45eda83'

export const clickhouse =
  'docker.io/clickhouse/clickhouse-server@sha256:07afc18d8a9706eb9d85c5c5d2752e5270f91bbc2894caeaecb73e4d0f603bf5'

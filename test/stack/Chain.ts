import { Server } from 'prool'
import * as TestContainers from 'prool/testcontainers'
import { createClient, http } from 'viem'
import { tempoLocalnet } from 'viem/chains'
import { Actions, Addresses, TokenId } from 'viem/tempo'
import * as Apps from './Apps.ts'
import * as Images from './Images.ts'

// A running node, which the stack then starts no container for.
export const external = process.env.TEMPO_RPC_URL || undefined

export const port = Apps.ports.node

export const rpcUrl = external ?? `http://127.0.0.1:${port}/1`

export const chain = tempoLocalnet

/** A client of the stack's node. */
export const client = createClient({
  chain,
  pollingInterval: 100,
  transport: http(rpcUrl, { timeout: 10_000 }),
})

// The dev genesis tokens, which the faucet drips: pathUSD, then AlphaUSD, BetaUSD, and ThetaUSD.
export const tokens = {
  pathUsd: TokenId.toAddress(0n),
  alphaUsd: TokenId.toAddress(1n),
  betaUsd: TokenId.toAddress(2n),
  thetaUsd: TokenId.toAddress(3n),
} as const

// The dev genesis tokens and OUSD. The Tempo API's seed provides liquidity in OUSD.
const faucet = {
  address: [...Object.values(tokens), Addresses.ousd],
}

// The node, or the one at `TEMPO_RPC_URL`. `start()` waits until the node serves the localnet chain,
// which includes pulling the image on a fresh machine.
export function server() {
  return Server.create({
    instance: TestContainers.Instance.tempo({
      blockTime: '50ms',
      faucet,
      image: Images.node,
      port,
    }),
    port,
    ready: { chainId: chain.id },
    url: external,
  })
}

/** Funds `address` from the node's faucet with each faucet token, and waits until the transfers land. */
export async function fund(address: `0x${string}`) {
  return Actions.faucet.fundSync(client, { account: address })
}

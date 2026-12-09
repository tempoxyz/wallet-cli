/**
 * The Tempo side of the stack's bridge stand-ins: a Relay depository, and a Stargate OFT with its
 * LayerZero fee wrapper, which a fixed deployer creates at fixed addresses. Also builds the
 * `TEMPO_DEV_CHAINS` table that names them and the stand-in for Base.
 * @module
 */
import * as Fs from 'node:fs'

import { createClient, getContractAddress, type Hex, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { deployContract, getCode, waitForTransactionReceipt } from 'viem/actions'
import { Actions } from 'viem/tempo'

import * as Chain from './Chain.ts'
import * as Evm from './Evm.ts'

// The deployer of the bridge contracts, the keccak256 of `tempo-wallet-cli stack bridges`. Its
// nonces 0, 1, and 2 on a fresh node fix the addresses of the contracts.
const deployer = privateKeyToAccount(
  '0xa9f790a6db050206f16e452ea846f6e6bdf9745f4aad372635bb636d78672b71',
)

/** The addresses of the bridge contracts on the Tempo node. */
export const addresses = {
  depository: getContractAddress({ from: deployer.address, nonce: 0n }),
  feeWrapper: getContractAddress({ from: deployer.address, nonce: 1n }),
  stargate: getContractAddress({ from: deployer.address, nonce: 2n }),
} as const

/** The LayerZero endpoint ID of the stand-in for Base. */
export const endpointId = 40_338

/** The local Stargate's fee: 1 basis point of the amount, and 0.001 of messaging fee. */
export const fee = { bps: 1n, native: 1_000n } as const

/** The Tempo token that both bridges take: alphaUSD, which leaves pathUSD free for fees. */
export const token = Chain.tokens.alphaUsd

/** Returns the `TEMPO_DEV_CHAINS` table of the Tempo node, with Base's stand-in as `base`. */
export function devChains() {
  return {
    tempo: {
      [String(Chain.chain.id)]: {
        crossChainSources: [token],
        destinations: [
          {
            chainId: Evm.chainId,
            name: 'base',
            rpcUrl: Evm.rpcUrl,
            usdc: { address: Evm.usdc.address, name: Evm.usdc.name, version: Evm.usdc.version },
          },
        ],
        relayDepository: addresses.depository,
        stargate: {
          endpointIds: { [String(Evm.chainId)]: endpointId },
          feeWrapper: addresses.feeWrapper,
          oft: addresses.stargate,
          token,
        },
      },
    },
  }
}

/**
 * Deploys the bridge contracts on the Tempo node, unless they exist there, with fees in pathUSD
 * from the faucet.
 *
 * @throws {Error} If a contract lands at another address than {@link addresses}.
 */
export async function deploy() {
  const client = createClient({
    account: deployer,
    chain: Chain.chain,
    pollingInterval: 100,
    transport: http(Chain.rpcUrl),
  })
  if ((await getCode(client, { address: addresses.stargate })) !== undefined) return

  await Actions.faucet.fundSync(client as never, { account: deployer.address })
  const artifacts = (
    JSON.parse(
      Fs.readFileSync(new URL('contracts/LocalBridges.json', import.meta.url), 'utf8'),
    ) as { contracts: Record<string, { abi: readonly unknown[]; bytecode: Hex }> }
  ).contracts
  const contracts = [
    ['LocalDepository', addresses.depository, []],
    ['LocalFeeWrapper', addresses.feeWrapper, []],
    ['LocalStargate', addresses.stargate, [token, addresses.feeWrapper, fee.bps, fee.native]],
  ] as const
  // Each deployment takes the deployer's next nonce, so they run in order.
  for (const [name, address, args] of contracts) {
    const hash = await deployContract(client, {
      abi: artifacts[name]!.abi,
      args,
      bytecode: artifacts[name]!.bytecode,
      feeToken: Chain.tokens.pathUsd,
    } as never)
    const receipt = await waitForTransactionReceipt(client, { hash })
    if (
      receipt.status !== 'success' ||
      receipt.contractAddress?.toLowerCase() !== address.toLowerCase()
    )
      throw new Error(`${name} landed at ${receipt.contractAddress}, not ${address}.`)
  }
}

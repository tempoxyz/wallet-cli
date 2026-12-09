/**
 * The stack's stand-in for Base: an anvil node in a container, with an EIP-3009 USDC that anvil's
 * first dev account deploys and holds inventory of. Tests mint and read USDC through it.
 * @module
 */
import * as Fs from 'node:fs'

import { GenericContainer, Wait } from 'testcontainers'
import {
  createClient,
  defineChain,
  erc20Abi,
  getContractAddress,
  type Hex,
  http,
  parseAbi,
  parseEther,
} from 'viem'
import { generatePrivateKey, nonceManager, privateKeyToAccount } from 'viem/accounts'
import {
  deployContract,
  readContract,
  waitForTransactionReceipt,
  writeContract,
} from 'viem/actions'

import * as Apps from './Apps.ts'
import * as Images from './Images.ts'

/** The chain ID, which no public chain and no other chain of the stack takes. */
export const chainId = 31338

export const port = Apps.ports.evm

/** The node's RPC URL. */
export const rpcUrl = `http://127.0.0.1:${port}`

/** The chain, for clients of the node. */
export const chain = defineChain({
  id: chainId,
  name: 'Local Base',
  nativeCurrency: { decimals: 18, name: 'Ether', symbol: 'ETH' },
  rpcUrls: { default: { http: [rpcUrl] } },
})

/** A client of the node. */
export const client = createClient({ chain, pollingInterval: 100, transport: http(rpcUrl) })

// Anvil's first dev account, of the `test test ... junk` mnemonic. It deploys USDC at its nonce 0 on
// the fresh node, and holds the bridges' inventory. Only the stack's process sends from it.
const inventoryKey: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

/** The account that holds the USDC that the bridge stand-ins release. */
export const inventory = privateKeyToAccount(inventoryKey, { nonceManager })

/** The local USDC, and the EIP-712 domain that its `transferWithAuthorization` checks. */
export const usdc = {
  address: getContractAddress({ from: inventory.address, nonce: 0n }),
  decimals: 6,
  name: 'USDC',
  version: '2',
} as const

/** The ABI of the local USDC: ERC-20, a mint open to anyone, and EIP-3009. */
export const abi = [
  ...erc20Abi,
  ...parseAbi([
    'function mint(address to, uint256 value)',
    'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  ]),
] as const

/**
 * Returns a new account that holds 1 ETH for gas, set on the node without a transaction. Each
 * account sends only its own transactions, so callers in parallel never share a nonce.
 */
export async function account() {
  const created = privateKeyToAccount(generatePrivateKey(), { nonceManager })
  await client.request({
    method: 'anvil_setBalance',
    params: [created.address, `0x${parseEther('1').toString(16)}`],
  } as never)
  return created
}

/** Returns the USDC balance of `address`, in atomic units. */
export async function balance(address: `0x${string}`) {
  return readContract(client, {
    abi,
    address: usdc.address,
    args: [address],
    functionName: 'balanceOf',
  })
}

/** Mints `amount` atomic units of USDC to `to`, and resolves once the mint lands. */
export async function mint(options: mint.Options) {
  const { amount, to } = options
  const minter = await account()
  await confirm(
    await writeContract(client, {
      abi,
      account: minter,
      address: usdc.address,
      args: [to, amount],
      chain,
      functionName: 'mint',
    }),
  )
}

export declare namespace mint {
  type Options = {
    /** The amount, in atomic units of 6 decimals. */
    amount: bigint
    /** The receiver. */
    to: `0x${string}`
  }
}

/** Resolves once transaction `hash` lands, and rejects if it reverted. */
export async function confirm(hash: Hex) {
  const receipt = await waitForTransactionReceipt(client, { hash })
  if (receipt.status !== 'success') throw new Error(`The transaction ${hash} reverted.`)
  return receipt
}

/**
 * Starts the node, deploys USDC, and mints 1,000,000 USDC of inventory. Resolves to its `stop()`.
 *
 * @throws {Error} If USDC lands at another address than {@link usdc}.
 */
export async function start() {
  const container = await new GenericContainer(Images.evm)
    .withEntrypoint(['anvil'])
    .withCommand(['--chain-id', String(chainId), '--host', '0.0.0.0', '--port', String(port)])
    .withExposedPorts({ container: port, host: port })
    .withWaitStrategy(Wait.forLogMessage('Listening on'))
    .start()

  try {
    const artifact = JSON.parse(
      Fs.readFileSync(new URL('contracts/LocalToken.json', import.meta.url), 'utf8'),
    ) as { bytecode: Hex }
    const receipt = await confirm(
      await deployContract(client, {
        abi: parseAbi(['constructor(string name, string symbol)']),
        account: inventory,
        args: [usdc.name, 'USDC'],
        bytecode: artifact.bytecode,
        chain,
      }),
    )
    if (receipt.contractAddress?.toLowerCase() !== usdc.address.toLowerCase())
      throw new Error(`USDC landed at ${receipt.contractAddress}, not ${usdc.address}.`)
    await confirm(
      await writeContract(client, {
        abi,
        account: inventory,
        address: usdc.address,
        args: [inventory.address, 1_000_000_000_000n],
        chain,
        functionName: 'mint',
      }),
    )
  } catch (error) {
    await container.stop()
    throw error
  }

  return {
    stop: async () => {
      await container.stop()
    },
  }
}

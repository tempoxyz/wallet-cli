/**
 * Resolves the tokens that commands name: a symbol from Viem's Tempo token list, such as `USDC.e`
 * or `pathUSD`, `MACH` from mppx's machine token deployments, or a TIP-20 address. A local chain
 * lists only the tokens it holds, with testnet's addresses, which its genesis shares.
 * @module
 */
import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'

/** A token on one chain. */
export type Token = {
  /** The TIP-20 contract. */
  address: `0x${string}`
  /** The currency that the token tracks, such as `USD`. Absent for MACH and for an unlisted address. */
  currency?: string | undefined
  /** The token's decimals. Every TIP-20 has 6. */
  decimals: number
  /** The token's symbol, such as `USDC.e`. Absent for an address outside the list. */
  symbol?: string | undefined
}

/** The chain whose token addresses a local chain uses. */
const localFallback = 42431

/** The tokens that a local chain holds: its genesis tokens, and OUSD, which the Tempo API seeds. */
const localSymbols = new Set(['alphaUSD', 'betaUSD', 'OUSD', 'pathUSD', 'thetaUSD'])

/** The symbols that resolve to another symbol, such as a bridged token named without `.e`. */
const aliases: Record<string, string> = { eurc: 'eurc.e', usdc: 'usdc.e' }

/** Returns every listed token on `chainId`, in the list's order. */
export async function list(chainId: number): Promise<readonly Token[]> {
  const { tokens } = await import('viem/tokens')
  const result: Token[] = []
  for (const token of tokens.tempo) {
    const addresses = token.addresses as Record<number, `0x${string}` | undefined>
    if (chainId === 1337 && !localSymbols.has(token.symbol)) continue
    const address = addresses[chainId === 1337 ? localFallback : chainId]
    if (address)
      result.push({
        address,
        currency: token.currency,
        decimals: token.decimals,
        symbol: token.symbol,
      })
  }
  const mach = await machAddress(chainId)
  if (mach) result.push({ address: mach, decimals: 6, symbol: 'MACH' })
  return result
}

/**
 * Resolves `value`, a symbol or an address, on `network`. Symbols match without regard to case.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a symbol that the network does not list.
 */
export async function resolve(
  network: Pick<Network.Network, 'chainId' | 'name'>,
  value: string,
): Promise<Token> {
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) {
    const listed = (await list(network.chainId)).find(
      (token) => token.address.toLowerCase() === value.toLowerCase(),
    )
    return listed ?? { address: value as `0x${string}`, decimals: 6 }
  }

  const wanted = value.toLowerCase()
  const tokens = await list(network.chainId)
  const found =
    tokens.find((token) => token.symbol?.toLowerCase() === wanted) ??
    tokens.find((token) => token.symbol?.toLowerCase() === aliases[wanted])
  if (found) return found
  throw Errors.usage(
    `Unknown token "${value}" on ${network.name}. Pass a TIP-20 address, or one of: ${tokens
      .map((token) => token.symbol)
      .join(', ')}.`,
  )
}

/**
 * Returns the token that a network's payments and fees default to: USDC.e, else pathUSD. A local
 * chain's genesis holds pathUSD but not USDC.e, so it defaults to pathUSD.
 */
export async function primary(network: Pick<Network.Network, 'chainId' | 'name'>) {
  const tokens = await list(network.chainId)
  return (
    (network.chainId === 1337 ? undefined : tokens.find((token) => token.symbol === 'USDC.e')) ??
    tokens.find((token) => token.symbol === 'pathUSD') ??
    (tokens[0] as Token)
  )
}

/** Returns MACH's address on `chainId`, or `undefined` where MACH has no deployment. */
export async function machAddress(chainId: number) {
  const { machineTokenDeployments } = await import('mppx/tempo')
  return (machineTokenDeployments as Record<number, { token: `0x${string}` } | undefined>)[chainId]
    ?.token
}

/**
 * The MACH minters, from tempoxyz/mach's `deployments/mainnet-minter.json` and
 * `deployments/moderato-minter.json`. A minter sells MACH 1:1 for the USD stablecoins it accepts,
 * through the stablecoin DEX's own quote and swap calls.
 */
const machMinters: Partial<Record<number, `0x${string}`>> = {
  4217: '0x8ADf65790eDBF8e0f576B3cC7fBFC7641ab6603B',
  42431: '0x1A8e60863F8FE6E3fa7d2650A5235FcCb354788C',
}

/** Returns the MACH minter on `chainId`, or `undefined` where no minter sells MACH. */
export function machMinter(chainId: number) {
  return machMinters[chainId]
}

/** Formats a base-unit amount of a 6-decimal token as a decimal string, such as `"1.5"`. */
export function format(amount: bigint, decimals = 6) {
  const negative = amount < 0n
  const value = negative ? -amount : amount
  const base = 10n ** BigInt(decimals)
  const whole = value / base
  const fraction = (value % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

/**
 * Parses a decimal amount, such as `"1.5"`, into base units.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value that is no positive decimal with at most
 *   `decimals` places.
 */
export function parse(value: string, decimals = 6) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!match) throw Errors.usage(`"${value}" is no amount. Pass a decimal, such as 1.5.`)
  const [, whole = '0', fraction = ''] = match
  if (fraction.length > decimals)
    throw Errors.usage(`"${value}" has more than ${decimals} decimal places.`)
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0')
}

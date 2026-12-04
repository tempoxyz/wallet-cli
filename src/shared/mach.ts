import { machineTokenDeployments } from "mppx/tempo";
import { erc20Abi, formatUnits, isAddress, parseUnits } from "viem";

import { usageError } from "./errors.js";
import { createTempoPublicClient, networkFields } from "./network.js";

export const machDecimals = 6;

export function machToken(chain: number) {
  const deployment = machineTokenDeployments[chain as keyof typeof machineTokenDeployments];
  if (!deployment) throw usageError(`MACH is not supported on chain ${chain}`);
  return deployment.token;
}

/**
 * MACH minters by chain (tempoxyz/mach `deployments/mainnet-minter.json` and
 * `deployments/moderato-minter.json`). A minter sells MACH exactly 1:1 for the USD stablecoins it
 * accepts, absorbing the DEX spread itself, through the stablecoin DEX's own quote and swap calls, so buying MACH sends the DEX's approve and call to it instead.
 * MACH is only ever its output.
 */
const machMinters: Partial<Record<number, `0x${string}`>> = {
  4217: "0x8ADf65790eDBF8e0f576B3cC7fBFC7641ab6603B",
  42431: "0x1A8e60863F8FE6E3fa7d2650A5235FcCb354788C",
};

/** The minter that sells MACH on this chain, or undefined where MACH cannot be bought by swap. */
export function machMinter(chain: number) {
  return machMinters[chain]?.toLowerCase() as `0x${string}` | undefined;
}

export function machFundingToken(chain: number) {
  if (chain !== 4217)
    throw usageError(`MACH funding is not supported on chain ${chain}; use mainnet (4217)`);
  return machToken(chain);
}

export function fundingAmount(value: string | undefined) {
  if (value === undefined) return undefined;
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value) || parseUnits(value, 6) <= 0n)
    throw usageError("--amount must be a positive USD decimal with at most 6 decimal places");
  const raw = parseUnits(value, 6);
  if (raw >= 2n ** 256n) throw usageError("--amount exceeds the token amount limit");
  return raw;
}

/** The smallest hosted MACH checkout, $5, as raw MACH. */
export const machCheckoutMinimum = 5_000_000n;

/** Hosted MACH checkout accepts $5–$100 with cent precision. */
export function machFundingAmount(value: string | undefined) {
  const raw = fundingAmount(value);
  if (
    value !== undefined &&
    (raw! < machCheckoutMinimum || raw! > 100_000_000n || !/^\d+(?:\.\d{1,2})?$/.test(value))
  )
    throw usageError(
      "MACH funding --amount must be between 5 and 100 USD with at most 2 decimal places",
    );
  return raw;
}

export function requireWalletAddress(value: string) {
  if (!isAddress(value, { strict: false }) || /^0x0{40}$/i.test(value))
    throw usageError("Invalid wallet address");
  return value.toLowerCase() as `0x${string}`;
}

export async function queryMachBalance(options: { chainId: number; walletAddress: string }) {
  const token = machToken(options.chainId);
  const wallet = requireWalletAddress(options.walletAddress);
  const rawBalance = await createTempoPublicClient(options.chainId, {
    timeout: 10_000,
    retryCount: 0,
  }).readContract({
    abi: erc20Abi,
    address: token,
    functionName: "balanceOf",
    args: [wallet],
  });
  return {
    wallet,
    ...networkFields(options.chainId),
    token: token.toLowerCase(),
    symbol: "MACH" as const,
    decimals: machDecimals,
    balance: formatUnits(rawBalance, machDecimals),
    raw_balance: rawBalance.toString(),
  };
}

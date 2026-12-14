/**
 * Builds the permissions of an access key from the CLI's flags, and reads them back from a signed
 * key authorization for output: its limits, its expiry, and its address.
 * @module
 */
import * as Chains from './Chains.ts'
import * as Errors from './Errors.ts'
import * as Keys from './Keys.ts'
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'

/** The expiry of an access key that names none: 30 days. */
export const defaultExpiry = '30d'

/** The limit of an access key that names none: 100 of the network's primary token. */
export const defaultLimit = '100'

/** The presets of `--scope`, each of which adds the calls of one kind of swap or of bridging. */
export const scopes = ['bridge', 'dex', 'mach'] as const

/** A preset of `--scope`. */
export type Scope = (typeof scopes)[number]

/** The permissions that a sign-in or `keys create` requests. */
export type Permissions = {
  expiry: string
  limits: {
    limit: `${number}`
    period?: `${number}${'d' | 'h' | 'm' | 's' | 'w'}` | undefined
    spenders?: readonly `0x${string}`[] | undefined
    token: `0x${string}`
  }[]
  scopes?: readonly unknown[] | undefined
}

/**
 * Returns the permissions of `--limit`, `--expiry`, and `--mach`, with the network's tokens
 * resolved, and the limits in the form that {@link Keys.Entry} keeps.
 */
export async function permissions(network: Network.Network, options: permissions.Options) {
  const specs = options.limits?.length
    ? options.limits.map(Keys.parseLimit)
    : [
        {
          limit: defaultLimit,
          period: undefined,
          token: (await Tokens.primary(network)).address as string,
        },
      ]

  const limits: Keys.Limit[] = []
  for (const spec of specs) {
    const token = await Tokens.resolve(network, spec.token)
    limits.push({
      limit: spec.limit,
      ...(spec.period ? { period: spec.period } : {}),
      ...(token.symbol ? { symbol: token.symbol } : {}),
      token: token.address,
    })
  }

  const request: Permissions = {
    expiry: options.expiry ?? defaultExpiry,
    limits: limits.map((limit) => ({
      limit: limit.limit as `${number}`,
      ...(limit.period ? { period: limit.period as `${number}d` } : {}),
      token: limit.token,
    })),
    scopes: await calls(network, {
      env: options.env,
      scopes: options.scopes ?? [],
      tokens: limits.map((limit) => limit.token),
    }),
  }
  return { limits, request }
}

export declare namespace permissions {
  type Options = {
    /** The environment, which `TEMPO_DEV_CHAINS` of the `bridge` preset comes from. */
    env: NodeJS.ProcessEnv
    expiry?: string | undefined
    limits?: readonly string[] | undefined
    /** The presets of `--scope`. Absent, the access key makes only transfers and MPP payments and closes. */
    scopes?: readonly string[] | undefined
  }
}

/**
 * Returns the calls of an access key with the `--scope` presets: the transfers and MPP payments
 * that an access key without presets makes, and for each preset an `approve` of each limited token
 * to the swap contract and the swaps on it. `dex` names the stablecoin DEX, and `mach` the MACH
 * minter, which takes the DEX's calls. `bridge` allows any call to Relay's depository and to
 * Stargate's OFT and fee wrapper, and an `approve` of each limited token to them. Relay's quote
 * builds the deposit's calldata, so the preset pins the contracts, not the selectors.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for an unknown preset, `mach` on a network without a
 *   MACH minter, or `bridge` on a network without a bridge.
 */
export async function calls(
  network: Network.Network,
  options: {
    env: NodeJS.ProcessEnv
    scopes: readonly string[]
    tokens: readonly `0x${string}`[]
  },
) {
  const { Addresses, Scopes, Selectors } = await import('viem/tempo')

  const targets: `0x${string}`[] = []
  const bridges: `0x${string}`[] = []
  for (const scope of new Set(options.scopes)) {
    if (scope === 'bridge') {
      const chainId = network.chainId
      const depository = Chains.relayDepository(options.env, { chainId })
      const stargate = await Chains.stargate(options.env, { chainId })
      if (depository) bridges.push(depository)
      if (stargate) bridges.push(stargate.feeWrapper, stargate.oft)
      if (!bridges.length)
        throw Errors.usage(`No bridge routes from ${network.name}. Remove --scope bridge.`)
    } else if (scope === 'dex') targets.push(Addresses.stablecoinDex)
    else if (scope === 'mach') {
      const minter = Tokens.machMinter(network.chainId)
      if (!minter) throw Errors.usage(`MACH has no minter on ${network.name}. Remove --scope mach.`)
      targets.push(minter)
    } else throw Errors.usage(`Unknown scope "${scope}". Use one of: ${scopes.join(', ')}.`)
  }

  const reserve = Scopes.contract(Addresses.tip20ChannelReserve, Selectors.tip20ChannelReserve)
  // An `approve` without named spenders lets the access key approve any spender, which then moves
  // tokens past the limits, so only a preset with spenders asks for it.
  const spenders = [...targets, ...bridges]
  return [
    ...options.tokens.flatMap((token) => {
      const tip20 = Scopes.tip20(token)
      return [
        tip20.transfer(),
        tip20.transferWithMemo(),
        ...(spenders.length ? [tip20.approve({ recipients: spenders })] : []),
      ]
    }),
    reserve.open(),
    // A session's payer closes it on chain without the payee: it requests the close, then withdraws
    // the deposit after the grace period.
    reserve.requestClose(),
    reserve.topUp(),
    reserve.withdraw(),
    ...targets.flatMap((target) => {
      const swap = Scopes.contract(target, Selectors.stablecoinDex)
      return [swap.swapExactAmountIn(), swap.swapExactAmountOut()]
    }),
    ...bridges.map((bridge) => Scopes.target(bridge).any()),
  ]
}

/**
 * The fields of a signed key authorization that output shows. `limits` is `undefined` for an
 * authorization without a list of limits, which spends any amount, and an empty list spends
 * nothing.
 */
export function read(keyAuthorization: {
  expiry?: string | null | undefined
  keyId: string
  limits?:
    | readonly { limit: string; period?: string | null | undefined; token: string }[]
    | null
    | undefined
}) {
  const expiry = keyAuthorization.expiry ? Number(BigInt(keyAuthorization.expiry)) : 0
  return {
    address: keyAuthorization.keyId as `0x${string}`,
    expiresAt: expiry > 0 ? expiry * 1000 : undefined,
    limits: keyAuthorization.limits?.map((limit) => ({
      limit: Tokens.format(BigInt(limit.limit)),
      ...(limit.period && BigInt(limit.period) > 0n ? { period: `${BigInt(limit.period)}s` } : {}),
      token: limit.token as `0x${string}`,
    })),
  }
}

/**
 * Returns the limits that the chain enforces: each signed limit of `signed`, as {@link read}
 * returns them. A requested limit of `requested` that matches a signed one keeps its own form,
 * such as the period `1d`, and the symbol that it names. Marks an absent signed list as unlimited.
 */
export function approved(
  requested: readonly Keys.Limit[],
  signed: ReturnType<typeof read>['limits'] | undefined,
) {
  const units = { d: 86_400, h: 3_600, m: 60, s: 1, w: 604_800 } as const
  const seconds = (period: string | undefined) => {
    if (!period) return 0
    const match = /^(\d+)([dhmsw])$/.exec(period)
    return match ? Number(match[1]) * units[match[2] as keyof typeof units] : Number.NaN
  }
  if (!signed) return { limits: [], limitStatus: 'unlimited' as const }
  return {
    limits: signed.map((limit): Keys.Limit => {
      const asked = requested.find(
        (entry) => entry.token.toLowerCase() === limit.token.toLowerCase(),
      )
      if (
        asked &&
        Tokens.parse(asked.limit, 6) === Tokens.parse(limit.limit, 6) &&
        seconds(asked.period) === seconds(limit.period)
      )
        return asked
      return { ...limit, ...(asked?.symbol ? { symbol: asked.symbol } : {}) }
    }),
  }
}

/** Formats a time in milliseconds as an ISO 8601 string, or `null` for none. */
export function iso(time: number | undefined) {
  return time === undefined ? null : new Date(time).toISOString()
}

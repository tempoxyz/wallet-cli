/**
 * The saved settings, in `wallet/config.json` under `TEMPO_HOME` (`~/.tempo` by default): the
 * default network, each network's RPC URL, the default spending cap of a payment, and the funding
 * mode. The file
 * holds no secret, but the CLI writes it readable only by the user, since an RPC URL can hold a
 * provider's credential.
 * @module
 */
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'

import * as Errors from './Errors.ts'
import * as Lock from './Lock.ts'
import * as Process from './Process.ts'

/** The saved settings. */
export type Config = {
  /** How `tempo request` acquires a token it does not hold: `auto`, `tempo`, or `off`. */
  funding?: string | undefined
  /** The default spending cap of a payment, in token units, such as `"5"`. */
  maxSpend?: string | undefined
  /** The default network's name, as `--network` takes it. */
  network?: string | undefined
  /** The RPC URL of each network that has one saved. */
  rpcUrls?: Partial<Record<string, string>> | undefined
}

/**
 * The settings that `config` takes, by name: the field that holds each, the environment variable
 * that overrides it, its default, and what a value must be. `rpc-url` is saved for one network at a
 * time.
 */
export const settings = {
  funding: {
    about: 'auto (bridge to the chain of an EVM offer), tempo, or off',
    default: 'tempo',
    env: 'TEMPO_FUNDING',
    field: 'funding',
    perNetwork: false,
  },
  'max-spend': {
    about: 'a positive amount in payment token units, with at most 6 decimal places',
    default: '10',
    env: 'TEMPO_MAX_SPEND',
    field: 'maxSpend',
    perNetwork: false,
  },
  network: {
    about: 'mainnet, testnet, or local',
    default: 'mainnet',
    env: 'TEMPO_NETWORK',
    field: 'network',
    perNetwork: false,
  },
  'rpc-url': {
    about: "an http(s) URL that answers eth_chainId with the network's chain",
    default: undefined,
    env: 'TEMPO_RPC_URL',
    field: 'rpcUrls',
    perNetwork: true,
  },
} as const

/** A setting name. */
export type Key = keyof typeof settings

/** The setting names, in alphabetical order. */
export const names = Object.keys(settings) as Key[]

/** Where a setting's value comes from. */
export type Source = 'config' | 'default' | 'env' | 'flag'

/** A setting's value, as a command uses it, and where it comes from. */
export type Setting = {
  source: Source
  /** The value. An RPC URL shows no credential. */
  value: string
}

/** The networks that `rpc-url` is saved for. */
export const networks = ['local', 'mainnet', 'testnet'] as const

/**
 * Returns the setting name of `value`.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a name that no setting has.
 */
export function key(value: string): Key {
  if (Object.hasOwn(settings, value)) return value as Key
  throw Errors.usage(`Unknown setting "${value}". Use one of: ${names.join(', ')}.`)
}

/**
 * Checks `value` for the setting `name`, and returns the value to save.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value that the setting does not take.
 */
export function parse(name: Key, value: string): string {
  const trimmed = value.trim()
  if (name === 'funding') {
    if (trimmed !== 'auto' && trimmed !== 'tempo' && trimmed !== 'off')
      throw Errors.usage(`"${value}" is no funding mode. Pass ${settings.funding.about}.`)
    return trimmed
  }
  if (name === 'max-spend') {
    if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed) || /^[0.]+$/.test(trimmed))
      throw Errors.usage(
        `"${value}" is no max-spend. Pass ${settings['max-spend'].about}, such as 5.`,
      )
    return trimmed
  }
  if (name === 'network') {
    const network = trimmed.toLowerCase()
    if (network === 'tempo' || network === 'mainnet') return 'mainnet'
    if (network === 'moderato' || network === 'testnet') return 'testnet'
    if (network === 'local') return 'local'
    throw Errors.usage(`"${value}" is no network. Pass ${settings.network.about}.`)
  }
  if (!URL.canParse(trimmed) || !/^https?:$/.test(new URL(trimmed).protocol))
    throw Errors.usage(`"${Errors.redact(trimmed)}" is no rpc-url. Pass an http(s) URL.`)
  return trimmed
}

/**
 * Checks each value that `config` holds, so a bad saved value fails before a command needs it.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a saved value that its setting does not take.
 */
export function check(config: Config, options: { env?: NodeJS.ProcessEnv | undefined } = {}) {
  for (const name of names) {
    const saved = config[settings[name].field]
    if (saved === undefined) continue
    const values =
      settings[name].perNetwork &&
      typeof saved === 'object' &&
      saved !== null &&
      !Array.isArray(saved)
        ? Object.entries(saved)
        : [[undefined, saved] as const]
    for (const [network, value] of values) {
      const valid =
        typeof value === 'string' &&
        (network === undefined || (networks as readonly string[]).includes(network)) &&
        (() => {
          try {
            parse(name, value)
            return true
          } catch {
            return false
          }
        })()
      if (!valid)
        throw Errors.usage(
          `The config file ${path(options.env)} holds an invalid ${name}${network ? ` for ${network}` : ''}. Run \`tempo wallet config unset ${name}\` to remove it.`,
          {
            cta: [
              {
                command: `config unset ${name}${network ? ` --network ${network}` : ''} --yes`,
                description: `Remove the saved ${name}`,
              },
            ],
          },
        )
    }
  }
}

/**
 * Returns the value of the setting `name` that a command uses, and where it comes from: `flag`
 * (only `--network`), then `env`, then `config`, then `default`. For `rpc-url`, pass `network`.
 */
export function effective(name: Key, options: effective.Options): Setting {
  const { config, env = process.env } = options
  const setting = settings[name]

  if (name === 'network' && options.flag)
    return { source: 'flag', value: parse('network', options.flag) }
  const fromEnv = env[setting.env] ?? (name === 'network' ? env.TEMPO_WALLET_NETWORK : undefined)
  if (fromEnv)
    return { source: 'env', value: name === 'rpc-url' ? Errors.redact(fromEnv) : fromEnv }

  if (name === 'rpc-url') {
    const saved = options.network ? config.rpcUrls?.[options.network] : undefined
    if (saved) return { source: 'config', value: Errors.redact(saved) }
    return { source: 'default', value: options.defaultRpcUrl ?? '' }
  }
  const saved = config[setting.field] as string | undefined
  if (saved) return { source: 'config', value: saved }
  return { source: 'default', value: setting.default ?? '' }
}

export declare namespace effective {
  type Options = {
    /** The saved settings. */
    config: Config
    /** The RPC URL of `network` without a saved one. */
    defaultRpcUrl?: string | undefined
    /** The environment. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
    /** The `--network` flag. */
    flag?: string | undefined
    /** The network of a setting saved per network. */
    network?: (typeof networks)[number] | undefined
  }
}

/**
 * Returns each setting of `names` with its effective value and source, as `config get` shows it.
 * A setting saved per network has one for each network.
 */
export function report(names: readonly Key[], options: report.Options) {
  const result: report.ReturnType = {}
  for (const name of names)
    if (name === 'rpc-url')
      result[name] = Object.fromEntries(
        networks.map((network) => [
          network,
          effective(name, { ...options, defaultRpcUrl: options.defaults[network].rpcUrl, network }),
        ]),
      ) as Record<(typeof networks)[number], Setting>
    else result[name] = effective(name, options)
  return result
}

export declare namespace report {
  type Options = Omit<effective.Options, 'defaultRpcUrl' | 'network'> & {
    /** The built-in services of each network, such as `Network.defaults`. */
    defaults: Record<(typeof networks)[number], { rpcUrl: string }>
  }

  type ReturnType = {
    funding?: Setting | undefined
    'max-spend'?: Setting | undefined
    network?: Setting | undefined
    'rpc-url'?: Record<(typeof networks)[number], Setting> | undefined
  }
}

/**
 * Returns `config` with the setting `name` set to `value`, or removed for `undefined`. A setting
 * saved per network changes only on `network`.
 */
export function change(config: Config, options: change.Options): Config {
  const { name, network, value } = options
  if (name === 'rpc-url') {
    const { [network ?? 'mainnet']: _removed, ...others } = config.rpcUrls ?? {}
    const rpcUrls = value === undefined ? others : { ...others, [network ?? 'mainnet']: value }
    const { rpcUrls: _previous, ...rest } = config
    return Object.keys(rpcUrls).length ? { ...rest, rpcUrls } : rest
  }
  const field = settings[name].field
  const { [field]: _previous, ...rest } = config
  return value === undefined ? rest : { ...rest, [field]: value }
}

export declare namespace change {
  type Options = {
    name: Key
    /** The network of a setting saved per network. */
    network?: (typeof networks)[number] | undefined
    /** The new value. `undefined` removes the setting. */
    value: string | undefined
  }
}

/**
 * Saves the setting `name` as `value`, or removes it for `undefined`, once the change is
 * confirmed: at a prompt in a terminal, else with `yes`. A change to the value that is saved
 * already needs no confirmation. Returns the settings that the change leaves.
 *
 * @throws {Errors.CliError} With `E_USAGE`, without a terminal and without `yes`, with the command
 *   that confirms as its CTA, or when the person declines.
 */
export async function save(options: save.Options): Promise<Config> {
  const { env, name, network, value, yes } = options
  const config = read({ env })
  const current =
    name === 'rpc-url' ? config.rpcUrls?.[network ?? 'mainnet'] : config[settings[name].field]

  if (current !== value && !yes) {
    const action = value === undefined ? 'unset' : 'set'
    const scope = network && name === 'rpc-url' ? ` for ${network}` : ''
    const shown = (text: unknown) =>
      typeof text !== 'string' ? 'nothing' : name === 'rpc-url' ? Errors.redact(text) : text
    const message = `${action === 'set' ? 'Saving' : 'Removing'} ${name}${scope} changes what later commands use: ${shown(current)} becomes ${shown(value)}.`
    if (!Process.interactive()) {
      // An RPC URL can hold a credential, so the CTA names a placeholder in its place.
      const argument = value === undefined ? '' : ` ${name === 'rpc-url' ? '<rpc-url>' : value}`
      const command = `config ${action} ${name}${argument}${scope ? ` --network ${network}` : ''} --yes`
      throw Errors.usage(`${message} Run \`tempo wallet ${command}\` to confirm.`, {
        cta: [{ command, description: 'Confirm the change' }],
      })
    }
    await Process.confirm(`${message} Continue?`)
  }

  // The prompt can wait while another process saves a setting, so the write rereads the file and
  // changes only this setting.
  const release = Lock.acquire(`${path(env)}.lock`, { timeout: 5_000 })
  try {
    const latest = read({ env })
    const now =
      name === 'rpc-url' ? latest.rpcUrls?.[network ?? 'mainnet'] : latest[settings[name].field]
    if (now !== current)
      throw Errors.usage(`Another process changed ${name} meanwhile. Run the command again.`)
    const next = change(latest, { name, network, value })
    write(next, { env })
    return next
  } finally {
    release()
  }
}

export declare namespace save {
  type Options = {
    /** The environment. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
    name: Key
    /** The network of a setting saved per network. */
    network?: (typeof networks)[number] | undefined
    /** The new value, checked with {@link parse}. `undefined` removes the setting. */
    value: string | undefined
    /** Confirms without a prompt. */
    yes?: boolean | undefined
  }
}

/** Returns the folder of Tempo's files: `TEMPO_HOME`, else `~/.tempo`. */
export function home(env: NodeJS.ProcessEnv = process.env) {
  return env.TEMPO_HOME ?? Path.join(Os.homedir(), '.tempo')
}

/** Returns the path of the config file. */
export function path(env: NodeJS.ProcessEnv = process.env) {
  return Path.join(home(env), 'wallet', 'config.json')
}

/**
 * Reads the saved settings. A missing file reads as no settings.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a file that holds no JSON object.
 */
export function read(options: { env?: NodeJS.ProcessEnv | undefined } = {}): Config {
  const file = path(options.env)
  let text: string
  try {
    text = Fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }

  try {
    const value = JSON.parse(text) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    // The earlier CLI saved settings under their names. The next write keeps only the fields.
    const {
      'max-spend': legacyMaxSpend,
      'rpc-url': legacyRpcUrls,
      ...rest
    } = value as Record<string, unknown>
    return {
      ...(typeof legacyMaxSpend === 'string' ? { maxSpend: legacyMaxSpend } : {}),
      ...(typeof legacyRpcUrls === 'object' && legacyRpcUrls !== null
        ? { rpcUrls: legacyRpcUrls as Config['rpcUrls'] }
        : {}),
      ...rest,
    } as Config
  } catch {
    throw Errors.usage(
      `The config file ${file} holds no valid JSON object. Fix it, or remove it to reset every setting.`,
    )
  }
}

/** Writes the settings, readable only by the user. */
export function write(config: Config, options: { env?: NodeJS.ProcessEnv | undefined } = {}) {
  const file = path(options.env)
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  Fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  Fs.renameSync(temporary, file)
}

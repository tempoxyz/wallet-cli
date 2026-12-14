/**
 * The health checks of `tempo wallet doctor`: the config file, the node, the clock, Tempo ID, the
 * store's file mode, the session, each named access key, the earlier CLI's files, and the payment
 * sessions. Each failure names the command that fixes it. A check's local fix, such as a `chmod`
 * of the store, runs with `--fix`. A fix that discards data, such as a reset of the config file,
 * also needs confirmation.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Config from './Config.ts'
import type * as Context from './Context.ts'
import * as Errors from './Errors.ts'
import * as Keys from './Keys.ts'
import * as Network from './Network.ts'
import * as Process from './Process.ts'
import * as Rpc from './Rpc.ts'
import * as Sessions from './Sessions.ts'
import * as TempoId from './TempoId.ts'
import * as Tokens from './Tokens.ts'
import * as Wallet from './Wallet.ts'

/** The result of one check. */
export type Result = {
  /** The command that fixes a failure or a warning. */
  cta: string | null
  /** Whether `--fix` fixed it. */
  fixed: boolean
  /** What the check found, and the fix. */
  message: string
  /** The check's name, such as `rpc` or `key:laptop`. */
  name: string
  /** `ok`, `warn` for a fault that does not stop commands, or `fail`. */
  status: 'fail' | 'ok' | 'warn'
}

/** A check's finding, with its fix. */
type Finding = Omit<Result, 'cta' | 'fixed'> & {
  cta?: Errors.Cta | undefined
  /** The local fix, and whether it discards data, so that it needs confirmation. */
  fix?: { apply: () => Promise<void> | void; confirm?: string | undefined } | undefined
}

/** The clock skew, in seconds, above which signed requests and access key expiries can fail. */
const maxSkew = 30

/**
 * Runs every check. With `fix`, applies each local fix, and runs the checks again so the result
 * shows the state after the fixes.
 */
export async function run(context: Context.Context, options: run.Options): Promise<Result[]> {
  const findings = await check(context)
  if (!options.fix) return findings.map((finding) => result(finding, false))

  const fixed = new Set<string>()
  for (const finding of findings) {
    if (!finding.fix || finding.status === 'ok') continue
    if (finding.fix.confirm) {
      if (!options.yes && !Process.interactive()) continue
      await Process.confirm(finding.fix.confirm, { yes: options.yes })
    }
    await finding.fix.apply()
    fixed.add(finding.name)
  }

  const after = await check(context)
  return [
    ...findings
      .filter(
        (finding) => fixed.has(finding.name) && !after.some((other) => other.name === finding.name),
      )
      .map((finding) => ({
        ...result(finding, true),
        message: `Fixed: ${finding.message}`,
        status: 'ok' as const,
      })),
    ...after.map((finding) =>
      fixed.has(finding.name) && finding.status === 'ok'
        ? { ...result(finding, true), message: `Fixed. ${finding.message}` }
        : result(finding, false),
    ),
  ]
}

export declare namespace run {
  type Options = {
    /** Applies the local fixes. */
    fix: boolean
    /** Confirms each fix that discards data without a prompt. */
    yes: boolean
  }
}

/** Returns the result of a finding. */
function result(finding: Finding, fixed: boolean): Result {
  const fix = finding.fix && finding.status !== 'ok'
  return {
    cta: finding.cta
      ? `tempo wallet ${typeof finding.cta === 'string' ? finding.cta : finding.cta.command}`
      : fix && !fixed
        ? `tempo wallet doctor --fix${finding.fix?.confirm ? ' --yes' : ''}`
        : null,
    fixed,
    message: finding.message,
    name: finding.name,
    status: finding.status,
  }
}

/** Runs every check once. */
async function check(context: Context.Context): Promise<Finding[]> {
  const { env, network } = context
  // The SDK rewrites the store with mode 0600 when it saves the session, so the mode is read first.
  const store = checkStore(context)
  const [rpc, tempoId, identity] = await Promise.all([
    checkRpc(context),
    checkTempoId(network.idUrl),
    checkIdentity(context),
  ])
  return [
    checkConfig(env),
    ...rpc,
    tempoId,
    store,
    ...identity,
    ...(await checkLegacy(env)),
    checkSessions(context),
  ]
}

/** Checks that the config file holds valid settings. Its fix resets the file, so it needs confirmation. */
function checkConfig(env: NodeJS.ProcessEnv): Finding {
  const file = Config.path(env)
  try {
    Config.check(Config.read({ env }), { env })
    return {
      message: Fs.existsSync(file)
        ? `The config file ${file} is valid.`
        : 'No config file. Every setting has its default.',
      name: 'config',
      status: 'ok',
    }
  } catch (error) {
    return {
      cta: (error as Errors.CliError).cta?.commands[0] as Errors.Cta | undefined,
      fix: {
        apply() {
          Fs.renameSync(file, `${file}.invalid`)
        },
        confirm: `Move the invalid config file to ${file}.invalid, so every setting has its default?`,
      },
      message: `${(error as Error).message.replace(/ Run .*$/, '')} Run \`tempo wallet doctor --fix --yes\` to move it aside.`,
      name: 'config',
      status: 'fail',
    }
  }
}

/** Checks that the node answers on the network's chain, and that the local clock agrees with its latest block. */
async function checkRpc(context: Context.Context): Promise<Finding[]> {
  const { network } = context
  const url = Errors.redact(network.rpcUrl)
  const cta = { command: 'config unset rpc-url --yes', description: 'Use the default RPC URL' }
  const served = await Rpc.probe(network.rpcUrl)
  if (!served)
    return [
      {
        cta,
        message: `The node at ${url} does not answer. Check TEMPO_RPC_URL or the saved rpc-url.`,
        name: 'rpc',
        status: 'fail',
      },
    ]
  if (served.chainId !== network.chainId)
    return [
      {
        cta,
        message: `The node at ${url} serves chain ${served.chainId}, not ${network.name} (chain ${network.chainId}). Point the RPC URL at a node of ${network.name}.`,
        name: 'rpc',
        status: 'fail',
      },
    ]

  const skew = Math.round(Date.now() / 1000 - served.timestamp)
  return [
    {
      message: `The node at ${url} serves ${network.name} (chain ${network.chainId}).`,
      name: 'rpc',
      status: 'ok',
    },
    Math.abs(skew) > maxSkew
      ? {
          message: `The local clock is ${Math.abs(skew)} seconds ${skew > 0 ? 'ahead of' : 'behind'} the latest block. Synchronize the clock, since access key expiries and signed requests depend on it.`,
          name: 'clock',
          status: 'warn',
        }
      : {
          message: `The local clock agrees with the latest block within ${maxSkew} seconds.`,
          name: 'clock',
          status: 'ok',
        },
  ]
}

/** Checks that Tempo ID answers. */
async function checkTempoId(url: string): Promise<Finding> {
  const response = await fetch(new URL('/.well-known/openid-configuration', url), {
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)
  await response?.body?.cancel()
  if (response)
    return {
      message: `Tempo ID at ${new URL(url).origin} answers.`,
      name: 'tempo-id',
      status: 'ok',
    }
  return {
    cta: { command: 'doctor', description: 'Check again' },
    message: `Tempo ID at ${new URL(url).origin} does not answer. Check the network connection, or TEMPO_ID_URL.`,
    name: 'tempo-id',
    status: 'fail',
  }
}

/** Checks that only the user can read the store, which holds the session and the access keys. */
function checkStore(context: Context.Context): Finding {
  const file = TempoId.storePath(context.network, context.env)
  let mode: number
  try {
    mode = Fs.statSync(file).mode & 0o777
  } catch {
    return { message: `No store at ${file} yet. Login creates it.`, name: 'store', status: 'ok' }
  }
  if ((mode & 0o077) === 0)
    return { message: `Only you can read the store ${file}.`, name: 'store', status: 'ok' }
  return {
    fix: { apply: () => Fs.chmodSync(file, 0o600) },
    message: `Other users can read the store ${file} (mode ${mode.toString(8).padStart(3, '0')}), which holds the session and the private keys. Run \`chmod 600\` on it, or \`tempo wallet doctor --fix\`.`,
    name: 'store',
    status: 'fail',
  }
}

/** Checks the session and its refresh token, then each named access key on chain. */
async function checkIdentity(context: Context.Context): Promise<Finding[]> {
  const login = { command: 'login', description: 'Log in with Tempo ID' }
  const accounts = await context.accounts()
  const session = await accounts.session.get().catch(() => undefined)
  const wallet = session
    ? undefined
    : await Wallet.load(accounts.config.store as Parameters<typeof Wallet.load>[0], {
        chainId: context.network.chainId,
        env: context.env,
      }).catch(() => undefined)
  if (wallet)
    return [
      {
        cta: {
          command: Network.command(context.network, 'login'),
          description: 'Secure the wallet with a passkey',
        },
        message: `No user is logged in on ${context.network.name}. The unsecured wallet ${wallet.address} signs with a key that lives only on this machine, and is backed up in ${Wallet.backup(context.env)}. Run \`tempo wallet ${Network.command(context.network, 'login')}\` to secure it with a passkey.`,
        name: 'session',
        status: 'warn',
      },
    ]
  if (!session)
    return [
      {
        cta: login,
        message: 'No user is logged in. Run `tempo wallet login` to log in.',
        name: 'session',
        status: 'fail',
      },
    ]

  const store = accounts.config.store as Parameters<typeof Keys.list>[0]
  const entries = await Keys.list(store)
  const refreshable = Boolean((session as { refreshToken?: string | undefined }).refreshToken)
  const findings: Finding[] = [
    refreshable
      ? {
          message: `${session.user?.email ?? 'The user'} is logged in, and the session renews itself.`,
          name: 'session',
          status: 'ok',
        }
      : {
          cta: { command: 'login --force', description: 'Log in again' },
          message:
            'The session holds no refresh token, so it ends when its access token expires. Run `tempo wallet login --force`.',
          name: 'session',
          status: 'warn',
        },
  ]

  const states = await Promise.all(
    entries.map((entry) =>
      Rpc.accessKey(context.network, {
        account: entry.account,
        address: entry.address,
        tokens: (entry.limits ?? []).map((limit) => limit.token),
      }).catch(() => undefined),
    ),
  )
  const now = Date.now()
  entries.forEach((entry, index) => {
    const state = states[index]
    const name = `key:${entry.name}`
    const remove = { apply: () => Keys.remove(store, { name: entry.name }).then(() => undefined) }
    if (entry.chainId !== context.network.chainId) {
      findings.push({
        message: `The access key "${entry.name}" acts on chain ${entry.chainId}, not on ${context.network.name}.`,
        name,
        status: 'ok',
      })
      return
    }
    if (entry.expiresAt && entry.expiresAt <= now) {
      findings.push(
        entry.kind === 'login'
          ? {
              cta: { command: 'keys refresh', description: 'Approve a new login key' },
              message: `The login key "${entry.name}" expired at ${new Date(entry.expiresAt).toISOString()}. Run \`tempo wallet keys refresh\`.`,
              name,
              status: 'fail',
            }
          : {
              cta: {
                command: `keys create --name ${entry.name}`,
                description: 'Approve a new access key',
              },
              fix: remove,
              message: `The access key "${entry.name}" expired at ${new Date(entry.expiresAt).toISOString()}. Run \`tempo wallet doctor --fix\` to remove it from this machine.`,
              name,
              status: 'fail',
            },
      )
      return
    }
    if (state?.published === undefined) {
      findings.push({
        message: `The CLI could not read the chain state of the access key "${entry.name}", so it may be revoked or spent. Check the RPC, and run \`tempo wallet doctor\` again.`,
        name,
        status: 'warn',
      })
      return
    }
    if (state.revoked) {
      findings.push({
        ...(entry.kind === 'login'
          ? { cta: { command: 'keys refresh', description: 'Approve a new login key' } }
          : {
              cta: {
                command: `keys create --name ${entry.name}`,
                description: 'Approve a new access key',
              },
              fix: remove,
            }),
        message: `The access key "${entry.name}" is revoked on chain, so it signs nothing.`,
        name,
        status: 'fail',
      })
      return
    }
    const spent = state?.published
      ? (entry.limits ?? []).filter((limit, position) => state.remaining[position]?.amount === 0n)
      : []
    if (spent.length) {
      findings.push({
        cta: { command: `keys update ${entry.name}`, description: 'Raise the limits' },
        message: `The access key "${entry.name}" spent its whole limit of ${spent.map(Keys.formatLimit).join(', ')}.`,
        name,
        status: 'warn',
      })
      return
    }
    const left = state?.published
      ? (entry.limits ?? [])
          .map((limit, position) => {
            const amount = state.remaining[position]?.amount
            return amount === undefined
              ? undefined
              : `${Tokens.format(amount)} ${limit.symbol ?? limit.token}`
          })
          .filter(Boolean)
      : []
    findings.push({
      message: state?.published
        ? `The access key "${entry.name}" is registered on chain${left.length ? `, with ${left.join(', ')} left` : ''}.`
        : `The access key "${entry.name}" is valid. The chain registers it with its first transaction.`,
      name,
      status: 'ok',
    })
  })
  return findings
}

/**
 * Checks for the earlier CLI's files in `wallet/`: its store, its idempotency records, and its
 * `channels.db`, whose channels with a deposit must be copied so that they stay closable.
 */
async function checkLegacy(env: NodeJS.ProcessEnv): Promise<Finding[]> {
  const folder = Path.join(Config.home(env), 'wallet')
  const files = ['channels.db', 'idempotency', 'store.json'].filter((name) =>
    Fs.existsSync(Path.join(folder, name)),
  )
  if (files.length === 0)
    return [{ message: 'No files of the earlier CLI.', name: 'legacy', status: 'ok' }]

  const findings: Finding[] = []
  if (files.includes('channels.db')) {
    const open = await legacyChannels(Path.join(folder, 'channels.db'))
    const copied = (row: { chainId: number; channelId: string }) =>
      Sessions.list(env, { chainId: row.chainId }).some(
        (record) => record.channelId.toLowerCase() === row.channelId.toLowerCase(),
      )
    const missing = open?.filter((row) => !copied(row))
    if (open === undefined)
      findings.push({
        message: `The earlier CLI's ${Path.join(folder, 'channels.db')} cannot be read.`,
        name: 'legacy-sessions',
        status: 'warn',
      })
    else if (missing?.length)
      findings.push({
        cta: {
          command: 'sessions sync',
          description: 'Copy the earlier sessions, so their deposits stay closable',
        },
        message: `The earlier CLI's channels.db holds ${missing.length} session${missing.length === 1 ? '' : 's'} with a deposit that this CLI has not copied. Run \`tempo wallet sessions sync\`.`,
        name: 'legacy-sessions',
        status: 'fail',
      })
  }
  findings.push({
    message: `${folder} holds files of the earlier CLI: ${files.join(', ')}. This CLI copies the access keys and remote payers of store.json after login, and does not use the other files. Remove them once their sessions are closed.`,
    name: 'legacy',
    status: 'warn',
  })
  return findings
}

/** Returns the open channels with a deposit in an earlier CLI's database, or `undefined` when it cannot be read. */
async function legacyChannels(file: string) {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db
        .prepare('SELECT channel_id, chain_id, deposit, state FROM channels')
        .all() as {
        chain_id: number
        channel_id: string
        deposit: string
        state: string | null
      }[]
      return rows
        .filter(
          (row) =>
            row.state !== 'finalized' &&
            /^\d+$/.test(String(row.deposit)) &&
            BigInt(row.deposit) > 0n,
        )
        .map((row) => ({ chainId: Number(row.chain_id), channelId: String(row.channel_id) }))
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/** Checks for payment sessions whose close grace period ended, so their deposits can be withdrawn. */
function checkSessions(context: Context.Context): Finding {
  const now = Math.floor(Date.now() / 1000)
  const records = (() => {
    try {
      return Sessions.list(context.env, { chainId: context.network.chainId })
    } catch (error) {
      return error as Error
    }
  })()
  if (records instanceof Error)
    return { message: records.message, name: 'sessions', status: 'fail' }
  const ready = records.filter((record) => Sessions.status(record, { now }) === 'finalizable')
  if (ready.length === 0)
    return { message: 'No session waits to be finalized.', name: 'sessions', status: 'ok' }
  return {
    cta: { command: 'sessions close --finalize', description: 'Withdraw the unspent deposits' },
    message: `${ready.length} session${ready.length === 1 ? '' : 's'} ended the close grace period. Run \`tempo wallet sessions close --finalize\` to withdraw the unspent deposits.`,
    name: 'sessions',
    status: 'warn',
  }
}

/**
 * The device-grant login. `run` waits for the approval and saves the session with its login key.
 * `start` runs the same login in a detached child for `--no-wait`, which records its code and its
 * outcome in a pending file, so `login status` in another process can wait for it.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Authorization from './Authorization.ts'
import * as Claim from './Claim.ts'
import * as Config from './Config.ts'
import * as Context from './Context.ts'
import * as Errors from './Errors.ts'
import * as Keys from './Keys.ts'
import * as Network from './Network.ts'
import * as Process from './Process.ts'
import * as TempoId from './TempoId.ts'
import * as Wallet from './Wallet.ts'

/** The environment variable that marks the detached child of `--no-wait`, with its pending file. */
export const pendingVariable = 'TEMPO_WALLET_PENDING_LOGIN'

/** The variable that names a detached login's ID, which its pending file holds while it is current. */
export const pendingIdVariable = 'TEMPO_WALLET_PENDING_LOGIN_ID'

/** The state of a login that runs in a detached child. */
export type Pending = {
  /** The device code's expiry, in milliseconds. */
  expiresAt: number
  /** Why the login failed. Present only for `failed`. */
  error?: { code: Errors.Code; message: string } | undefined
  /** The ID of the detached login that owns the file. A newer login replaces it. */
  id?: string | undefined
  /** The login's result. Present only for `approved`. */
  result?: Result | undefined
  /** The process that waits for the approval, which `logout` ends. */
  pid?: number | undefined
  /** The login's state. */
  status: 'approved' | 'failed' | 'pending' | 'starting'
  /** The code that the user confirms. */
  userCode?: string | undefined
  /** The device page. */
  verificationUri?: string | undefined
  /** The device page with the code filled in. */
  verificationUriComplete?: string | undefined
}

/** The result of a login. */
export type Result = {
  accessKey: {
    address: `0x${string}`
    expiresAt: string | null
    limits: Keys.Limit[]
    name: string
  }
  account: `0x${string}`
  chainId: number
  email: string | null
  network: Network.Name
}

/** Returns the path of a network's pending login. */
export function pendingPath(
  network: Pick<Network.Network, 'name'>,
  env: NodeJS.ProcessEnv = process.env,
) {
  return Path.join(Config.home(env), 'wallet', `pending-login.${network.name}.json`)
}

/** Reads a pending login, or `undefined` without one. */
export function readPending(file: string): Pending | undefined {
  try {
    return JSON.parse(Fs.readFileSync(file, 'utf8')) as Pending
  } catch {
    return undefined
  }
}

/** Writes a pending login, readable only by the user. */
export function writePending(file: string, pending: Pending) {
  Fs.mkdirSync(Path.dirname(file), { mode: 0o700, recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  Fs.writeFileSync(temporary, JSON.stringify(pending), { mode: 0o600 })
  Fs.renameSync(temporary, file)
}

/**
 * Returns whether the detached login of `env` still owns the pending file `file`, so a login that a
 * newer one replaced shows no code and records no outcome.
 */
export function owns(file: string, env: NodeJS.ProcessEnv = process.env) {
  const id = env[pendingIdVariable]
  return id !== undefined && readPending(file)?.id === id
}

/** Removes a pending login. */
export function removePending(file: string) {
  Fs.rmSync(file, { force: true })
}

/**
 * Cancels the pending login of `network`: ends the process that waits for its approval, so it
 * saves no session, and removes its file.
 */
export function cancelPending(
  network: Pick<Network.Network, 'name'>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const file = pendingPath(network, env)
  const pending = readPending(file)
  // The child waits only until its code expires, so after that the ID can belong to another process.
  if (
    pending?.status === 'pending' &&
    pending.pid &&
    pending.pid !== process.pid &&
    pending.expiresAt > Date.now()
  )
    try {
      process.kill(pending.pid, 'SIGTERM')
    } catch {}
  removePending(file)
}

/**
 * Runs the device grant, waits for the approval, and saves the session and its login key as
 * `name`. With an unsecured wallet and no login key, the login claims it: the passkey becomes the
 * account's owner, and the wallet's owner key becomes the login key. A login that replaces a login
 * key, such as `keys refresh`, claims nothing. A claim that Tempo ID or the CLI refuses leaves the
 * wallet unsecured, and the login continues with a new device code for a new access key.
 */
export async function run(context: Context.Context, options: run.Options): Promise<Result> {
  const accounts = await context.accounts()
  const store = accounts.config.store as never
  const entries = await Keys.list(store)
  const taken = entries.find((entry) => entry.name === options.name && entry.kind !== 'login')
  // A login key takes the place of an access key of the same name, which would lose its private key.
  if (taken)
    throw Errors.usage(
      `An access key named "${options.name}" exists. Log in with another --name, or remove it from this machine first.`,
      {
        cta: [
          {
            command: `tempo wallet keys revoke ${options.name} --local`,
            description: 'Remove it from this machine',
          },
        ],
      },
    )
  const { limits, request } = await Authorization.permissions(context.network, {
    ...options,
    env: context.env,
  })

  const wallet = entries.some((entry) => entry.kind === 'login')
    ? undefined
    : await Wallet.load(store, { chainId: context.network.chainId, env: context.env })
  const claim = wallet
    ? Claim.handler({
        network: context.network,
        // Once the claim lands, the key no longer owns the account, also if the login fails later.
        onLanded: () => Wallet.claimed(store, { account: wallet.address, env: context.env }),
        wallet,
      })
    : undefined
  // Tempo ID's device page and connections page show the login key by `device`.
  const plain = () =>
    accounts.device
      .signIn({ accessKey: request as never, device: options.name })
      .catch(async (error: unknown) => {
        throw await Errors.normalize(error)
      })
  const session = await (async () => {
    if (!wallet || !claim) return plain()
    // The claim's instance sends the wallet's owner key as the access key, and answers each
    // `claim_pending` poll. It shares the store, so it saves the session as the CLI's own does.
    const signer = await TempoId.create({
      env: context.env,
      fetch: claim.fetch,
      network: context.network,
      onCode: context.onCode,
      store: accounts.config.store as never,
    })
    const { Account } = await import('viem/tempo')
    return signer.device
      .signIn({
        accessKey: { ...request, account: Account.fromSecp256k1(wallet.privateKey) } as never,
        device: options.name,
      })
      .catch(async (error: unknown) => {
        // A claim that landed handed the account to the passkey, so its failure ends the login.
        if (!claim.failure || claim.landed) throw claim.failure ?? (await Errors.normalize(error))
        Process.progress(`${claim.failure.message} The login continues without the claim.`)
        return plain()
      })
  })()
  if (!session.accessKey?.keyAuthorization)
    throw Errors.from('E_RUNTIME', 'The login returned no access key.')

  const claimed = Boolean(claim?.landed)
  const signed = Authorization.read(session.accessKey.keyAuthorization as never)
  const entry: Keys.Entry = {
    account: session.accessKey.account as `0x${string}`,
    address: signed.address,
    chainId: session.accessKey.chainId,
    createdAt: Date.now(),
    ...(signed.expiresAt ? { expiresAt: signed.expiresAt } : {}),
    kind: 'login',
    ...Authorization.approved(limits, signed.limits),
    name: options.name,
    ...(claimed && wallet ? { privateKey: wallet.privateKey } : {}),
    ...(options.scopes?.length ? { scopes: options.scopes } : {}),
  }
  await Keys.put(accounts.config.store as never, entry).catch(async (error: unknown) => {
    // The sign-in saved the new session already, and a session without its login key signs nothing.
    await accounts.signOut().catch(() => undefined)
    throw error
  })
  // The login key holds the former owner key now, so the backup keeps no copy of it.
  if (claimed && wallet) Wallet.secured({ account: wallet.address, env: context.env })
  else if (wallet)
    Process.progress(
      `The unsecured wallet ${wallet.address} keeps its funds and its key on this machine. It acts again after \`tempo wallet ${Network.command(context.network, 'logout')}\`.`,
    )

  return {
    accessKey: {
      address: entry.address,
      expiresAt: Authorization.iso(entry.expiresAt),
      limits: [...(entry.limits ?? [])],
      name: entry.name,
    },
    account: entry.account,
    chainId: entry.chainId,
    email: session.user?.email ?? null,
    network: context.network.name,
  }
}

export declare namespace run {
  type Options = Omit<Authorization.permissions.Options, 'env'> & {
    /** The login key's name. */
    name: string
  }
}

/** Returns the handler of each device code: it prints the code, and opens the page in a terminal. */
export function onCode(options: { browser: boolean }) {
  return (code: TempoId.create.Code) => {
    Process.progress(`Open ${code.verificationUriComplete}`)
    Process.progress(`and confirm the code ${code.userCode}.`)
    if (options.browser && Process.interactive()) Process.open(code.verificationUriComplete)
  }
}

/**
 * Starts the login in a detached child, and returns its pending state once the child shows the
 * code. `args` are the child's arguments.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, when the child shows no code within 30 seconds.
 */
export async function start(options: start.Options): Promise<Pending> {
  const file = pendingPath(options.network, options.env)
  // An earlier login must not save its session over this one.
  cancelPending(options.network, options.env)
  const id = crypto.randomUUID()
  writePending(file, { expiresAt: Date.now() + 600_000, id, status: 'starting' })
  Process.detach(options.args, { ...options.env, [pendingIdVariable]: id, [pendingVariable]: file })

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const pending = readPending(file)
    if (pending?.status === 'failed' && pending.error)
      throw Errors.from(pending.error.code, pending.error.message)
    if (pending && pending.status !== 'starting') return pending
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw Errors.from('E_NETWORK', 'The login showed no code within 30 seconds. Run it again.', {
    retryable: true,
  })
}

export declare namespace start {
  type Options = {
    args: readonly string[]
    env: NodeJS.ProcessEnv
    network: Network.Network
  }
}

/**
 * Waits for the login of the pending file to end, polling every `interval` milliseconds at most
 * `attempts` times.
 *
 * @throws {Errors.CliError} With `E_NOT_FOUND` without a pending login, the login's own error when
 *   it failed, or `E_POLL_TIMEOUT` when the attempts run out.
 */
export async function wait(
  file: string,
  options: {
    attempts?: number | undefined
    interval?: number | undefined
    network: Pick<Network.Network, 'name'>
  },
) {
  const interval = options.interval ?? 1000
  const attempts = options.attempts ?? Number.POSITIVE_INFINITY
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pending = readPending(file)
    if (!pending)
      throw Errors.from('E_NOT_FOUND', 'No login is pending. Run `tempo wallet login`.', {
        cta: [{ command: 'login', description: 'Log in with Tempo ID' }],
      })
    if (pending.status === 'approved' && pending.result) {
      removePending(file)
      return pending.result
    }
    if (pending.status === 'failed' && pending.error) {
      removePending(file)
      throw Errors.from(pending.error.code, pending.error.message)
    }
    if (Date.now() > pending.expiresAt) {
      removePending(file)
      throw Errors.from(
        'E_LOGIN_EXPIRED',
        'The device code expired before approval. Run `tempo wallet login` again.',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw Errors.from(
    'E_POLL_TIMEOUT',
    'The login is still pending. Run `tempo wallet login status` again.',
    {
      cta: [
        {
          command: Network.command(options.network, 'login status'),
          description: 'Wait for the approval',
        },
      ],
    },
  )
}

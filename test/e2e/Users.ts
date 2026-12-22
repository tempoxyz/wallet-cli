/**
 * Logs a new user in through the CLI, as a person does: `tempo wallet login` shows a device code,
 * and `test/stack/Device.ts` approves it on Tempo ID's real device page in Chromium. The device
 * page's screenshots and video land in the test's proof folder.
 * @module
 */
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'

import { Accounts, Store } from 'accounts/lite'
import { local } from 'accounts/plugins'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Addresses, Scopes, Selectors } from 'viem/tempo'

import * as Chain from '../stack/Chain.ts'
import * as Device from '../stack/Device.ts'
import * as Stack from '../stack/Stack.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Proof from './Proof.ts'

/** Funds a local owner and saves a persistent SDK session for the CLI in `home`. */
export async function localAccount(home: string) {
  const privateKey = generatePrivateKey()
  const accounts = Accounts.create({
    chain: Chain.chain.id,
    clientId: 'tempo-cli',
    plugins: [local()],
    store: Store.file(Path.join(home, 'id', 'store.local.json')),
    url: Env.cli(home).TEMPO_ID_URL!,
  })
  const reserve = Scopes.contract(Addresses.tip20ChannelReserve, Selectors.tip20ChannelReserve)
  const token = Scopes.tip20(Chain.tokens.pathUsd)
  await accounts.local.import({
    accessKey: {
      expiry: '1h',
      limits: [{ limit: '1', token: Chain.tokens.pathUsd }],
      scopes: [
        token.transfer(),
        token.transferWithMemo(),
        reserve.open(),
        reserve.requestClose(),
        reserve.topUp(),
        reserve.withdraw(),
      ],
    },
    privateKey,
  })
  await Chain.fund(privateKeyToAccount(privateKey).address)
}

/**
 * Returns a new user with a unique email address, whose first Tempo Account `owner` creates. Its
 * passkey owns it by default.
 */
export function create(options: { owner?: Device.User['owner'] } = {}): Device.User {
  return {
    email: `wallet-${crypto.randomUUID().slice(0, 8)}@example.org`,
    owner: options.owner ?? 'passkey',
  }
}

/** Returns the folder for the device page's evidence of the current test. */
export function evidence(name: string) {
  const folder = Proof.dir() ?? Fs.mkdtempSync(Path.join(Os.tmpdir(), 'tempo-device-'))
  const dir = Path.join(folder, 'device', name)
  Fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Approves the device code that `running` shows, on the device page, as `user`.
 */
export async function approveCode(running: Cli.Running, options: approveCode.Options) {
  const [, url] = await running.waitFor(/Open (\S+)/)
  return Device.approve({
    ...(options.decision ? { decision: options.decision } : {}),
    dir: evidence(options.name ?? 'approve'),
    // Without a Tempo API, the `id` stack cannot sponsor the upgrade of a passkey's root account.
    upgrade: options.upgrade ?? Stack.mode !== 'id',
    user: options.user,
    verificationUri: url as string,
  })
}

export declare namespace approveCode {
  type Options = {
    decision?: 'approve' | 'deny' | undefined
    name?: string | undefined
    /** Whether to take the device page's upgrade step. Defaults to `true`, except on the `id` stack. */
    upgrade?: boolean | undefined
    user: Device.User
  }
}

/**
 * Logs a new user in with `tempo wallet login`, approves the code, and funds the account from the
 * node's faucet unless `fund` is `false`. Returns the login's result.
 */
export async function login(options: login.Options) {
  const user = options.user ?? create()
  const running = Cli.start(
    [
      'wallet',
      'login',
      '--no-browser',
      '--name',
      options.name ?? 'laptop',
      ...(options.args ?? []),
    ],
    { home: options.home },
  )
  await approveCode(running, {
    name: 'login',
    ...(options.upgrade === false ? { upgrade: false } : {}),
    user,
  })
  const run = await running.done
  if (run.exitCode !== 0) throw new Error(`login failed: ${run.stderr}\n${run.stdout}`)
  const account = run.json.account as `0x${string}`
  if (options.fund !== false) await Chain.fund(account)
  return { account, run, user }
}

export declare namespace login {
  type Options = {
    /** More arguments of `login`, such as `--limit`. */
    args?: readonly string[] | undefined
    /** Whether to fund the account from the faucet. Defaults to `true`. */
    fund?: boolean | undefined
    home: string
    /** The login key's name. Defaults to `laptop`. */
    name?: string | undefined
    /** Whether to take the device page's upgrade step. Defaults to `true`, except on the `id` stack. */
    upgrade?: boolean | undefined
    user?: Device.User | undefined
  }
}

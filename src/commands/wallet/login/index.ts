/**
 * `tempo wallet login`: signs in with Tempo ID's device grant as the `tempo-cli` app, and creates
 * the login key, the first named access key, with the limits that the user approves.
 * @module
 */
import * as Os from 'node:os'

import { Cli, z } from 'incur'

import * as Authorization from '../../../internal/Authorization.ts'
import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Human from '../../../internal/Human.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Login from '../../../internal/Login.ts'
import * as Network from '../../../internal/Network.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  description: 'Log in with Tempo ID, and approve an access key for this machine.',
  examples: [
    { description: 'Log in with the default access key', options: {} },
    { description: 'Allow 5 USDC.e a day', options: { limit: ['5:USDC.e/1d'] } },
  ],
  // A person approves the code in a browser, so agents never run it as a tool.
  mcp: false,
  options: z.object({
    browser: z.boolean().default(true).describe('Open the device page in the browser'),
    expiry: z
      .string()
      .regex(/^\d+[smhdw]$/)
      .optional()
      .describe(
        `When the access key expires, such as 7d. Defaults to ${Authorization.defaultExpiry}`,
      ),
    force: z.boolean().default(false).describe('Log in again while a session exists'),
    limit: z
      .array(z.string())
      .optional()
      .describe(
        `A spending limit, <amount>:<token>[/<period>], such as 5:USDC.e/1d. Repeat for more tokens. Defaults to ${Authorization.defaultLimit} of the network's primary token`,
      ),
    name: z
      .string()
      .optional()
      .describe("The access key's name. Defaults to the machine's hostname"),
    scope: z
      .array(z.enum(Authorization.scopes))
      .optional()
      .describe(
        'Also allow the swaps of a preset: dex for the stablecoin DEX, mach for the MACH minter. Repeat for more',
      ),
    wait: z
      .boolean()
      .default(true)
      .describe('Wait for the approval. --no-wait returns the code at once'),
  }),
  output: Output.login,
  render: Human.render,
  async run(c) {
    const name = c.options.name ?? hostname()
    Keys.assertName(name)
    const pendingFile = process.env[Login.pendingVariable]
    const context = Context.from(c, {
      onCode: pendingFile
        ? (code) => {
            // A newer login replaced this one, so its code must never reach approval.
            if (!Login.owns(pendingFile)) throw Errors.usage('A newer login replaced this one.')
            Login.writePending(pendingFile, {
              expiresAt: Date.now() + code.expiresIn * 1000,
              id: process.env[Login.pendingIdVariable],
              pid: process.pid,
              status: 'pending',
              userCode: code.userCode,
              verificationUri: code.verificationUri,
              verificationUriComplete: code.verificationUriComplete,
            })
          }
        : Login.onCode({ browser: c.options.browser }),
    })
    const options = {
      expiry: c.options.expiry,
      limits: c.options.limit,
      name,
      scopes: c.options.scope,
    }

    // The detached child of `--no-wait` records its outcome for `login status`.
    if (pendingFile) {
      const id = process.env[Login.pendingIdVariable]
      try {
        const result = await Login.run(context, options)
        if (Login.owns(pendingFile))
          Login.writePending(pendingFile, { expiresAt: Date.now(), id, result, status: 'approved' })
        return c.ok({ status: 'approved', ...result })
      } catch (error) {
        const normalized = await Errors.normalize(error)
        if (Login.owns(pendingFile))
          Login.writePending(pendingFile, {
            error: { code: normalized.code as Errors.Code, message: normalized.message },
            expiresAt: Date.now(),
            id,
            status: 'failed',
          })
        throw normalized
      }
    }

    if (!c.options.force) {
      const accounts = await context.accounts()
      const session = await accounts.session.get().catch(() => undefined)
      const login = await Keys.login(accounts.config.store as never)
      if (session?.accessKey && login && (!login.expiresAt || login.expiresAt > Date.now()))
        return c.ok(
          {
            accessKey: {
              address: login.address,
              expiresAt: Authorization.iso(login.expiresAt),
              limits: [...(login.limits ?? [])],
              name: login.name,
            },
            account: login.account,
            chainId: login.chainId,
            email: session.user?.email ?? null,
            network: context.network.name,
            status: 'existing',
          },
          {
            cta: {
              commands: [
                { command: 'whoami', description: 'Show the account and its balances' },
                { command: 'login --force', description: 'Log in again' },
              ],
            },
          },
        )
    }

    if (!c.options.wait) {
      const args = [
        'login',
        '--name',
        name,
        ...(c.options.expiry ? ['--expiry', c.options.expiry] : []),
        ...(c.options.limit ?? []).flatMap((limit) => ['--limit', limit]),
        ...(c.options.scope ?? []).flatMap((scope) => ['--scope', scope]),
        '--no-browser',
        '--force',
        '--network',
        context.network.name,
      ]
      const pending = await Login.start({ args, env: context.env, network: context.network })
      return c.ok(
        {
          expiresAt: new Date(pending.expiresAt).toISOString(),
          network: context.network.name,
          status: 'pending',
          userCode: pending.userCode ?? '',
          verificationUri: pending.verificationUri ?? '',
          verificationUriComplete: pending.verificationUriComplete ?? '',
        },
        {
          cta: {
            commands: [
              {
                command: Network.command(context.network, 'login status'),
                description: 'Wait for the approval and finish the login',
              },
            ],
          },
        },
      )
    }

    const result = await Login.run(context, options)
    return c.ok(
      { status: 'approved', ...result },
      {
        cta: {
          commands: [
            { command: 'whoami', description: 'Show the account and its balances' },
            { command: 'fund', description: 'Add funds' },
          ],
        },
      },
    )
  },
})

/** Returns the hostname as an access key name: its first label, with other characters dropped. */
function hostname() {
  const name = Os.hostname()
    .split('.')[0]
    ?.replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 32)
  return name || 'cli'
}

/**
 * `tempo wallet keys create`: approves a new named access key on Tempo ID's device page, beside the
 * login key, with its own limits and expiry. With `--public-key`, the private key stays with the
 * agent that generated it, and this machine keeps only the approval.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../../internal/Authorization.ts'
import * as Context from '../../../internal/Context.ts'
import * as Device from '../../../internal/Device.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Login from '../../../internal/Login.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  args: z.object({ name: z.string().describe('The name, such as claude') }),
  description: 'Create a named access key with its own limits, such as for one agent.',
  examples: [
    {
      args: { name: 'claude' },
      description: 'Allow an agent 5 USDC.e a day',
      options: { limit: ['5:USDC.e/1d'] },
    },
  ],
  // A person approves the code in a browser.
  mcp: false,
  options: z.object({
    browser: z.boolean().default(true).describe('Open the device page in the browser'),
    expiry: z
      .string()
      .regex(/^\d+[smhdw]$/)
      .optional()
      .describe(
        `When the access key expires, such as 1d. Defaults to ${Authorization.defaultExpiry}`,
      ),
    keyType: z
      .enum(['p256', 'secp256k1'])
      .default('secp256k1')
      .describe('The signature type of --public-key'),
    limit: z
      .array(z.string())
      .optional()
      .describe(
        'A spending limit, <amount>:<token>[/<period>], such as 5:USDC.e/1d. Repeat for more tokens',
      ),
    publicKey: z
      .string()
      .regex(/^0x(04)?[0-9a-fA-F]{128}$/)
      .optional()
      .describe('The uncompressed public key of an access key that an agent elsewhere holds'),
    scope: z
      .array(z.enum(Authorization.scopes))
      .optional()
      .describe(
        'Also allow the swaps of a preset: dex for the stablecoin DEX, mach for the MACH minter. Repeat for more',
      ),
  }),
  output: z.object({
    account: z.string(),
    address: z.string(),
    expiresAt: z.string().nullable(),
    kind: z.enum(['external', 'local']).describe('local if this machine holds the private key'),
    limits: z.array(Output.limit),
    name: z.string(),
    network: z.string(),
  }),
  async run(c) {
    const { name } = c.args
    Keys.assertName(name)
    const context = Context.from(c)
    const account = Context.account(await Context.session(context))
    const accounts = await context.accounts()
    const store = accounts.config.store as never

    if ((await Keys.list(store)).some((entry) => entry.name === name))
      throw Errors.usage(
        `An access key named "${name}" exists. Pick another name, or revoke it first.`,
        {
          cta: [{ command: `keys revoke ${name}`, description: 'Revoke it' }],
        },
      )

    const { limits, request } = await Authorization.permissions(context.network, {
      env: context.env,
      expiry: c.options.expiry,
      limits: c.options.limit,
      scopes: c.options.scope,
    })
    const approved = await Device.approve(context, {
      account,
      keyType: c.options.keyType,
      name,
      onCode: Login.onCode({ browser: c.options.browser }),
      permissions: request,
      publicKey: c.options.publicKey,
    })
    const signed = Authorization.read(approved.accessKey.keyAuthorization)

    const entry: Keys.Entry = {
      account: approved.accessKey.account,
      address: signed.address,
      chainId: approved.accessKey.chainId,
      createdAt: Date.now(),
      ...(signed.expiresAt ? { expiresAt: signed.expiresAt } : {}),
      keyAuthorization: approved.accessKey.keyAuthorization,
      kind: approved.privateKey ? 'local' : 'external',
      limits,
      name,
      ...(approved.privateKey ? { privateKey: approved.privateKey } : {}),
      ...(c.options.scope?.length ? { scopes: c.options.scope } : {}),
    }
    await Keys.put(store, entry)

    return c.ok(
      {
        account: entry.account,
        address: entry.address,
        expiresAt: Authorization.iso(entry.expiresAt),
        kind: entry.kind === 'local' ? 'local' : 'external',
        limits: [...limits],
        name,
        network: context.network.name,
      },
      {
        cta: {
          commands: [
            { command: `mcp add`, description: `Register the MCP server, then pass --key ${name}` },
            { command: 'keys list', description: 'List the access keys' },
          ],
        },
      },
    )
  },
})

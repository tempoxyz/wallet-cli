/**
 * `tempo wallet mcp add`: registers the MCP server of `tempo wallet` with coding agents, pinned to
 * one named access key. Without that access key, it creates one with its own limits, approved on
 * Tempo ID's device page, so an agent spends only what the access key allows. incur's built-in
 * `mcp doctor` stays in place.
 * @module
 */
import { Cli, z } from 'incur'

import * as Authorization from '../../../internal/Authorization.ts'
import * as Context from '../../../internal/Context.ts'
import * as Device from '../../../internal/Device.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Human from '../../../internal/Human.ts'
import * as Keys from '../../../internal/Keys.ts'
import * as Login from '../../../internal/Login.ts'
import * as Output from '../../../internal/Output.ts'

export default Cli.command({
  description:
    'Register the MCP server with your agents, pinned to an access key that it creates when absent.',
  examples: [
    {
      description: 'Allow the agents 5 USDC.e a day',
      options: { limit: ['5:USDC.e/1d'] },
    },
  ],
  // A person approves the code in a browser.
  mcp: false,
  options: z.object({
    agent: z
      .array(z.string())
      .optional()
      .describe('An agent to register with, such as amp or claude-code. Defaults to all agents'),
    browser: z.boolean().default(true).describe('Open the device page in the browser'),
    expiry: z
      .string()
      .regex(/^\d+[smhdw]$/)
      .optional()
      .describe(
        `When a new access key expires, such as 1d. Defaults to ${Authorization.defaultExpiry}`,
      ),
    global: z
      .boolean()
      .default(true)
      .describe('Register for every project. --no-global registers for this project only'),
    limit: z
      .array(z.string())
      .optional()
      .describe(
        'A spending limit of a new access key, <amount>:<token>[/<period>], such as 5:USDC.e/1d',
      ),
    scope: z
      .array(z.enum(Authorization.scopes))
      .optional()
      .describe('Also allow a new access key the swaps of a preset: dex, mach, or bridge'),
  }),
  output: z.object({
    agents: z.array(z.string()).describe('The agents that now run the MCP server'),
    command: z.string().describe('The command that the agents run'),
    created: z.boolean().describe('true if the command created the access key'),
    key: z.object({
      address: z.string(),
      expiresAt: z.string().nullable(),
      limits: z.array(Output.limit).nullable().or(z.literal('unknown')),
      name: z.string(),
    }),
    name: z.string().describe('The name of the MCP server'),
  }),
  render(data) {
    return Human.render({ ...data, key: { ...data.key, limits: data.key.limits ?? 'unlimited' } })
  },
  async run(c) {
    const context = Context.from(c)
    const name = context.keyName ?? 'mcp'
    Keys.assertName(name)
    const accounts = await context.accounts()
    const existing = (await Keys.list(accounts.config.store as never)).find(
      (entry) => entry.name === name,
    )

    if (existing?.kind === 'external')
      throw Errors.usage(
        `The access key "${name}" signs elsewhere: this machine holds only its public key. Pass --key with another name, and the command creates that access key.`,
      )

    const entry =
      existing ??
      (await Device.create(context, {
        account: Context.account(await Context.session(context)),
        expiry: c.options.expiry,
        limits: c.options.limit,
        name,
        onCode: Login.onCode({ browser: c.options.browser }),
        scopes: c.options.scope,
      }))
    const { SyncMcp } = await import('incur')
    const result = await SyncMcp.register('tempo-wallet', {
      agents: c.options.agent ?? [],
      cli: 'tempo wallet',
      // The access key lives in the network's own store, and an agent's environment names no network.
      command: `tempo wallet --key ${name} --network ${context.network.name} --mcp`,
      global: c.options.global,
    }).catch((error: unknown) => {
      throw Errors.from(
        'E_RUNTIME',
        `The CLI could not register the MCP server: ${error instanceof Error ? error.message : String(error)}`,
      )
    })

    return c.ok(
      {
        agents: result.agents,
        command: result.command,
        created: !existing,
        key: {
          address: entry.address,
          expiresAt: Authorization.iso(entry.expiresAt),
          limits: Keys.limits(entry, { map: (limit) => limit }),
          name,
        },
        name: 'tempo-wallet',
      },
      {
        cta: {
          commands: [
            { command: 'mcp doctor', description: 'Check that the MCP server starts' },
            {
              command: `keys update ${name}`,
              description: 'Change the limits of the access key',
            },
          ],
        },
      },
    )
  },
})

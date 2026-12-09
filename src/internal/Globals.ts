/**
 * The global options of `tempo wallet`, which every command reads through {@link read}: the
 * network, the named access key that signs, and `--yes` for commands that confirm.
 * @module
 */
import { z } from 'incur'

import * as Errors from './Errors.ts'
import * as Network from './Network.ts'

/** The global options. */
export const schema = z.object({
  key: z
    .string()
    .optional()
    .describe('The named access key that signs. Defaults to TEMPO_ACCESS_KEY, else the login key'),
  network: z
    .string()
    .optional()
    .describe('The network: mainnet, testnet, or local. Defaults to TEMPO_NETWORK, else mainnet'),
})

/** The variable that holds the access key name of an MCP server, which no tool call can change. */
export const pinnedVariable = 'TEMPO_WALLET_MCP_KEY'

/** The variable that holds the network of a pinned MCP server. Empty when the server names none. */
export const pinnedNetworkVariable = 'TEMPO_WALLET_MCP_NETWORK'

/** The single-letter aliases of the global options. */
export const alias = { key: 'k', network: 'n' } as const

/** The parsed global options. */
export type Globals = z.output<typeof schema>

/**
 * Returns the global options of a command's context.
 *
 * @throws {Errors.CliError} With `E_USAGE`, when a tool call names another access key than its MCP
 *   server's.
 */
export function read(context: { globals?: unknown }): Globals {
  const globals = (context.globals ?? {}) as Globals
  const pinned = process.env[pinnedVariable]
  if (pinned && globals.key !== undefined && globals.key !== pinned)
    throw Errors.usage(
      `This MCP server signs only with the access key "${pinned}". Omit the key argument, or register another server with \`tempo wallet --key ${globals.key} mcp add\`.`,
    )
  // Each network has its own store, so another network can hold another access key of that name.
  const network = process.env[pinnedNetworkVariable]
  // incur passes the server's own --network to each call, in any spelling that `Network.parse` takes.
  if (pinned && globals.network !== undefined && Network.parse(globals.network) !== network)
    throw Errors.usage(
      `This MCP server signs only on ${network}. Omit the network argument, or register another server with \`tempo wallet --network ${globals.network} mcp add\`.`,
    )
  if (pinned && network) return { ...globals, network }
  return globals
}

/**
 * Refuses a tool call of a pinned MCP server that acts on another access key than the pinned one.
 * Without `name`, the call acts on every access key, so a pinned server refuses it.
 *
 * @throws {Errors.CliError} With `E_USAGE`, when the server is pinned to another access key.
 */
export function assertPinned(options: { name?: string | undefined } = {}) {
  const pinned = process.env[pinnedVariable]
  if (pinned && options.name !== pinned)
    throw Errors.usage(
      `This MCP server acts only on the access key "${pinned}". Run the command in a terminal.`,
    )
}

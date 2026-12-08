/**
 * The global options of `tempo wallet`, which every command reads through {@link read}: the
 * network, the named access key that signs, and `--yes` for commands that confirm.
 * @module
 */
import { z } from 'incur'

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

/** The single-letter aliases of the global options. */
export const alias = { key: 'k', network: 'n' } as const

/** The parsed global options. */
export type Globals = z.output<typeof schema>

/** Returns the global options of a command's context. */
export function read(context: { globals?: unknown }): Globals {
  return (context.globals ?? {}) as Globals
}

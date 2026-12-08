#!/usr/bin/env node
/**
 * The `tempo-wallet` binary, which the `tempo` launcher mounts as `tempo wallet`. incur routes each
 * file of `src/commands/wallet/` by its path, such as `keys/create.ts` for `tempo wallet keys
 * create`. Each command loads the SDK only when it runs, so `--help` and `--version` load none.
 * @module
 */
import { Cli } from 'incur'

import pkg from '../../package.json' with { type: 'json' }
import * as Globals from '../internal/Globals.ts'

await Cli.create('tempo wallet', {
  description: 'Sign in with Tempo ID, and manage your Tempo Account, access keys, and payments.',
  globalAlias: Globals.alias,
  globals: Globals.schema,
  mcp: {
    instructions:
      'Tools of the Tempo wallet: balances, transfers, swaps, access keys, payment sessions, and the MPP service directory. A person logs in with `tempo wallet login` first.',
    name: 'tempo-wallet',
  },
  // The `tempo` launcher updates the binaries, so incur's own update check is off.
  update: false,
  version: pkg.version,
})
  .fs(new URL('../commands/wallet/', import.meta.url))
  .serve()

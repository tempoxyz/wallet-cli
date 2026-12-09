/**
 * `tempo wallet funding`: the group of cross-chain funding operations. Without a subcommand, it
 * lists them as `funding list` does.
 * @module
 */
import { Cli } from 'incur'

import list from './list.ts'

export default Cli.command({
  ...list,
  description:
    'Manage the cross-chain funding of EVM payments. Without a subcommand, list the operations.',
})

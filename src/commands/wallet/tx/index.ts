/**
 * `tempo wallet tx`: the group of transaction commands. Without a subcommand, it shows a
 * transaction's status as `tx status` does.
 * @module
 */
import { Cli } from 'incur'

import status from './status.ts'

export default Cli.command({
  ...status,
  description: "Inspect transactions. Without a subcommand, show a transaction's status.",
})

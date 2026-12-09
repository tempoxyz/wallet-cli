/**
 * `tempo wallet sessions`: the group of payment sessions. Without a subcommand, it lists them as
 * `sessions list` does.
 * @module
 */
import { Cli } from 'incur'

import list from './list.ts'

export default Cli.command({
  ...list,
  description: 'Manage the payment sessions and their deposits. Without a subcommand, list them.',
})

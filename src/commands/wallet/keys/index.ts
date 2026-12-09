/**
 * `tempo wallet keys`: the group of named access keys. Without a subcommand, it lists them as
 * `keys list` does, as the earlier CLI's `keys` did.
 * @module
 */
import { Cli } from 'incur'

import list from './list.ts'

export default Cli.command({
  ...list,
  description: 'Manage the named access keys. Without a subcommand, list them.',
})

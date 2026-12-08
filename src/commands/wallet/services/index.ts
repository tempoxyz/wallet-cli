/**
 * `tempo wallet services`: the group of the MPP service directory. Without a subcommand, it lists
 * the services as `services list` does.
 * @module
 */
import { Cli } from 'incur'

import list from './list.ts'

export default Cli.command({
  ...list,
  description: 'Browse the MPP service directory. Without a subcommand, list the services.',
})

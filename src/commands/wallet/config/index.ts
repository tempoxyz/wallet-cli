/**
 * `tempo wallet config`: the group of saved settings. Without a subcommand, it shows every setting
 * as `config get` does.
 * @module
 */
import { Cli } from 'incur'

import get from './get.ts'

export default Cli.command({
  ...get,
  description: 'Read and write the saved settings. Without a subcommand, show every setting.',
})

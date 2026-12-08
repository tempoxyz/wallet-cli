/**
 * `tempo wallet debug`: `doctor` under its former name, which the earlier CLI deprecated. A person
 * at a terminal sees a notice of the new name. An agent receives what `doctor` returns.
 * @module
 */
import { Cli } from 'incur'

import * as Process from '../../internal/Process.ts'
import doctor from './doctor.ts'

export default Cli.command({
  ...doctor,
  description: "Deprecated: use 'tempo wallet doctor'.",
  run(c) {
    if (!c.agent)
      Process.progress("Warning: 'tempo wallet debug' is deprecated. Use 'tempo wallet doctor'.")
    return doctor.run(c)
  },
})

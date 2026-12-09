/**
 * `tempo wallet revoke`: `keys revoke` under its former name, which the earlier CLI deprecated. A
 * person at a terminal sees a notice of the new name. An agent receives what `keys revoke` returns.
 * @module
 */
import { Cli } from 'incur'

import * as Human from '../../internal/Human.ts'
import * as Process from '../../internal/Process.ts'
import revoke from './keys/revoke.ts'

export default Cli.command({
  ...revoke,
  description: "Deprecated: use 'tempo wallet keys revoke'.",
  render: Human.render,
  run(c) {
    if (!c.agent)
      Process.progress(
        "Warning: 'tempo wallet revoke' is deprecated. Use 'tempo wallet keys revoke'.",
      )
    return revoke.run(c)
  },
})

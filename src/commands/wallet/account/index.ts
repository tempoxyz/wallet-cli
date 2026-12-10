/**
 * `tempo wallet account`: shows the Tempo Account as Tempo ID reports it: its owner keys, who
 * holds each, and whether it is configurable. `account upgrade` upgrades it in place.
 * @module
 */
import { Cli } from 'incur'

import * as Account from '../../../internal/Account.ts'
import * as Context from '../../../internal/Context.ts'
import * as Human from '../../../internal/Human.ts'
import * as Output from '../../../internal/Output.ts'
import * as Wallet from '../../../internal/Wallet.ts'

export default Cli.command({
  description: 'Show the Tempo Account: its owners, and whether it is configurable.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: Output.account,
  render: Human.render,
  async run(c) {
    const context = Context.from(c)
    // An unsecured wallet's account is configurable from its first transaction, and its owner key
    // lives on this machine. Tempo ID holds no record of it until `login` claims it.
    const { wallet } = await Context.holder(context, { create: false })
    if (wallet)
      return c.ok(
        {
          address: wallet.address,
          configurable: true,
          network: context.network.name,
          owners: [{ address: wallet.key.address, type: 'secp256k1' }],
          realm: Wallet.name,
          signer: wallet.key.address,
          threshold: 1,
        },
        {
          cta: {
            commands: [{ command: 'login', description: 'Secure the wallet with a passkey' }],
          },
        },
      )
    const result = await Account.get(await context.accounts())

    return c.ok(
      { ...result, network: context.network.name },
      result.configurable
        ? undefined
        : {
            cta: {
              commands: [
                { command: 'account upgrade', description: 'Upgrade to a configurable account' },
              ],
            },
          },
    )
  },
})

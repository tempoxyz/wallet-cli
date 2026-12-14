/**
 * The claim of the unsecured wallet at `tempo wallet login`, against the stack's Tempo ID, which
 * answers the device grant's `claim` with `claim_pending`. The login signs the claim transaction
 * with the wallet's owner key, so the passkey owns the account, and the owner key stays as the
 * login key, with the limits and the expiry that the login asked for. A login whose claim Tempo ID
 * refuses continues with a new access key, and leaves the wallet unsecured.
 * @module
 */
import * as Fs from 'node:fs'
import * as Path from 'node:path'

import * as Device from '../stack/Device.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

const recipient = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'

// Claims need a Tempo ID that answers the device grant's `claim` with `claim_pending`. Set
// TEMPO_ID_CLAIMS=1 once the stack's Tempo ID image serves them, such as tempoxyz/id#1511's
// `id-dev:41f3ee0804933f37c0b4005729d70448c4f1e9e6`. That image holds only passkey owners
// (tempoxyz/id#1449), so a user who claims holds no account before the device page, whose Approve
// creates the passkey that claims the wallet.
describe.skipIf(!process.env.TEMPO_ID_CLAIMS)('login claims the unsecured wallet', () => {
  test('the passkey owns the account, which keeps its address, its funds, and its key as the login key', async () => {
    const home = Env.home()
    const fund = await Cli.run(['wallet', 'fund'], { home })
    const before = await Cli.run(['wallet', 'whoami'], { home })
    const { account, run } = await Users.login({
      fund: false,
      home,
      user: Users.create({ owner: 'none' }),
    })
    const whoami = await Cli.run(['wallet', 'whoami'], { home })
    const owners = await Cli.run(['wallet', 'account'], { home })
    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    // The login key's default limit and scopes cover pathUSD only.
    const send = await Cli.run(['wallet', 'send', '1', 'pathUSD', recipient, '--yes'], { home })
    const backup = JSON.parse(Fs.readFileSync(Path.join(home, 'id', 'wallets.json'), 'utf8'))

    expect(run.exitCode, run.stderr).toBe(0)
    expect(account).toBe(fund.json.account)
    // The login key keeps the limit and the expiry that the login asked for: 100 pathUSD for 30 days.
    expect(run.json.accessKey).toMatchObject({
      address: before.json.key.address,
      limits: [{ limit: '100' }],
      name: 'laptop',
    })
    expect(Date.parse(run.json.accessKey.expiresAt) - Date.now()).toBeGreaterThan(29 * 86_400_000)
    expect(whoami.json).toMatchObject({
      account,
      key: { expiresAt: run.json.accessKey.expiresAt, name: 'laptop' },
      unsecured: false,
    })
    expect(keys.json.keys[0]).toMatchObject({ limits: [{ limit: '100' }], name: 'laptop' })
    expect(owners.json.owners).not.toContainEqual({
      address: before.json.key.address,
      type: 'secp256k1',
    })
    expect(owners.json.realm).not.toBe('unsecured')
    expect(send.json).toMatchObject({ from: account.toLowerCase(), status: 'success' })
    // The login key holds the former owner key, so the backup keeps the claim without the key.
    expect(Object.keys(backup.claimed)).toEqual([account.toLowerCase()])
    expect(backup.wallets[account.toLowerCase()]).not.toHaveProperty('privateKey')
  })

  test('a claim that Tempo ID refuses continues with a new access key, and keeps the wallet', async () => {
    const home = Env.home()
    // The wallet holds nothing, so the claim's transaction cannot pay its fee, and Tempo ID refuses
    // the claim.
    const { json: wallet } = await Cli.run(['wallet', 'address'], { home })
    const user = Users.create({ owner: 'passkey' })
    const running = Cli.start(['wallet', 'login', '--no-browser', '--name', 'laptop'], { home })
    await Users.approveCode(running, { name: 'skipped', user })
    // The output names the first code too, so the second code is the last one.
    const [, url] = await running.waitFor(/without the claim\.[\s\S]*Open (\S+)/)
    await Device.approve({ dir: Users.evidence('login'), user, verificationUri: url as string })
    const run = await running.done
    const keys = await Cli.run(['wallet', 'keys', 'list'], { home })
    await Cli.run(['wallet', 'logout', '--yes'], { home })
    const after = await Cli.run(['wallet', 'address'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stderr).toContain(`Tempo ID refused the claim of the wallet ${wallet.address}`)
    expect(run.stderr).toContain(
      `The unsecured wallet ${wallet.address} keeps its funds and its key on this machine.`,
    )
    expect(run.json.account).not.toBe(wallet.address)
    // The login key is a new access key of the user's account, which the account authorized.
    expect(keys.json.keys[0]).toMatchObject({ account: run.json.account, name: 'laptop' })
    expect(after.json.address).toBe(wallet.address)
  })
})

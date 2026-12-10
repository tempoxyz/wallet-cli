/**
 * `tempo wallet receive` against the local stack: the request and its memo, the QR code of the
 * human output, and `--wait`, which a second user's `send --memo` satisfies.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('receive', () => {
  let home: string
  let account: `0x${string}`

  beforeAll(async () => {
    home = Env.home()
    ;({ account } = await Users.login({ args: ['--limit', '10:pathUSD'], fund: false, home }))
  })

  test('requests a payment with a unique memo', async () => {
    const run = await Cli.run(['wallet', 'receive', '2.5', 'alphaUSD'], { home })
    const again = await Cli.run(['wallet', 'receive', '2.5', 'alphaUSD'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      address: account,
      amount: '2.5',
      cta: {
        commands: [
          {
            command: `tempo wallet send 2.5 0x20c0000000000000000000000000000000000001 ${account} --memo ${run.json.memo} --network local`,
            description: 'The command that the payer runs',
          },
        ],
        description: 'Suggested command:',
      },
      from: null,
      hash: null,
      link: `http://localhost:18547/pay?amount=2.5&chain_id=1337&client_id=tempo-cli&memo=${run.json.memo}&to=${account}&token=0x20c0000000000000000000000000000000000001`,
      memo: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      network: 'local',
      note: null,
      received: null,
      status: 'requested',
      symbol: 'alphaUSD',
      token: '0x20c0000000000000000000000000000000000001',
      url: null,
    })
    expect(again.json.memo).not.toBe(run.json.memo)
    expect(run.stderr).toContain(`Send 2.5 alphaUSD to ${account} with memo ${run.json.memo}.`)
    expect(run.stderr).toContain(`Or pay on Tempo ID: ${run.json.link}`)
    expect(run.stderr).not.toMatch(/\u001b\[40m/)
  })

  test('--note starts the memo', async () => {
    const run = await Cli.run(['wallet', 'receive', '1', 'pathUSD', '--note', 'inv-7'], { home })

    expect(run.json.note).toBe('inv-7')
    expect(run.json.memo.slice(0, 12)).toBe(`0x${Buffer.from('inv-7').toString('hex')}`)

    const long = await Cli.run(['wallet', 'receive', '1', 'pathUSD', '--note', 'x'.repeat(21)], {
      home,
    })
    expect(long.exitCode).toBe(2)
    expect(long.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('--qr draws a QR code in the human output only', async () => {
    const human = await Cli.run(['wallet', 'receive', '1', 'pathUSD', '--qr'], {
      home,
      human: true,
    })
    const json = await Cli.run(['wallet', 'receive', '1', 'pathUSD', '--qr'], { home })

    expect(human.exitCode).toBe(0)
    expect(human.stderr).toMatch(/\u001b\[40m/)
    expect(json.stderr).not.toMatch(/\u001b\[40m/)
  })

  test('--wait returns the transfer with the memo and the amount, and no other', async () => {
    const payer = Env.home()
    await Users.login({ args: ['--limit', '20:pathUSD'], home: payer, name: 'payer' })
    const running = Cli.start(['wallet', 'receive', '3', 'pathUSD', '--wait', '--timeout', '120'], {
      home,
    })
    const [, memo] = await running.waitFor(/with memo (0x[0-9a-f]{64})/)
    const other = `0x${'11'.repeat(32)}`

    const wrongMemo = await Cli.run(
      ['wallet', 'send', '3', 'pathUSD', account, '--memo', other, '--yes'],
      { home: payer },
    )
    const tooLittle = await Cli.run(
      ['wallet', 'send', '1', 'pathUSD', account, '--memo', memo as string, '--yes'],
      {
        home: payer,
      },
    )
    expect(wrongMemo.json.status).toBe('success')
    expect(tooLittle.json.status).toBe('success')
    const paid = await Cli.run(
      ['wallet', 'send', '3', 'pathUSD', account, '--memo', memo as string, '--yes'],
      {
        home: payer,
      },
    )
    const run = await running.done

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      address: account,
      from: paid.json.from,
      hash: paid.json.hash,
      memo,
      received: '3',
      status: 'received',
    })
  })

  test("the payer pays the link on Tempo ID's /pay page, and --wait returns the transfer", async () => {
    const payer = await Users.login({ home: Env.home(), name: 'payer' })
    const running = Cli.start(['wallet', 'receive', '2', 'pathUSD', '--wait', '--timeout', '240'], {
      home,
    })
    const [, link] = await running.waitFor(/Or pay on Tempo ID: (\S+)/)

    const { approve } = await import('../stack/Device.ts')
    const paid = await approve({ dir: Users.evidence('receive-pay'), link, user: payer.user })
    const run = await running.done

    expect(paid.status).toBe('paid')
    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json).toMatchObject({
      from: payer.account.toLowerCase(),
      received: '2',
      status: 'received',
    })
  })

  test('--wait fails with E_POLL_TIMEOUT, and its command finds a transfer that came late', async () => {
    const payer = Env.home()
    await Users.login({ args: ['--limit', '20:pathUSD'], home: payer, name: 'payer' })
    const run = await Cli.run(['wallet', 'receive', '1', 'pathUSD', '--wait', '--timeout', '2'], {
      home,
    })
    const [, memo] = run.stderr.match(/with memo (0x[0-9a-f]{64})/) ?? []
    const paid = await Cli.run(
      ['wallet', 'send', '1', 'pathUSD', account, '--memo', memo as string, '--yes'],
      { home: payer },
    )
    const command = run.json.cta.commands[0].command as string
    const again = await Cli.run([...command.split(' ').slice(1), '--timeout', '30'], { home })

    expect(run.exitCode).toBe(3)
    expect(run.json).toMatchObject({ code: 'E_POLL_TIMEOUT' })
    expect(command).toMatch(
      new RegExp(
        `^tempo wallet receive 1 0x[0-9a-fA-F]{40} --memo ${memo} --wait --from-block \\d+ --network local$`,
      ),
    )
    expect(again.exitCode, again.stderr).toBe(0)
    expect(again.json).toMatchObject({
      hash: paid.json.hash,
      memo,
      received: '1',
      status: 'received',
    })
  })

  test('refuses --note beside the --memo of an earlier request', async () => {
    const run = await Cli.run(
      ['wallet', 'receive', '1', '--memo', `0x${'22'.repeat(32)}`, '--note', 'x'],
      { home },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('requests to the unsecured wallet, which it creates, when signed out', async () => {
    const home = Env.home()
    const run = await Cli.run(['wallet', 'receive', '1'], { home })
    const address = await Cli.run(['wallet', 'address'], { home })

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.stderr).toContain('Created the unsecured wallet')
    expect(run.json).toMatchObject({ address: address.json.address, status: 'requested' })
  })
})

/**
 * `tempo wallet tx status` against the local node: a confirmed transfer, an unknown hash, and a
 * value that is no hash.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('tx status', () => {
  test('shows the receipt of a confirmed transfer', async () => {
    const home = Env.home()
    const { account } = await Users.login({ args: ['--limit', '10:pathUSD'], home })
    const sent = await Cli.run(
      ['wallet', 'send', '1', 'pathUSD', '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', '--yes'],
      { home },
    )
    const run = await Cli.run(['wallet', 'tx', 'status', sent.json.hash], { home: Env.home() })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      blockNumber: expect.stringMatching(/^\d+$/),
      fee: expect.stringMatching(/^\d+(\.\d+)?$/),
      feeToken: '0x20c0000000000000000000000000000000000000',
      from: account.toLowerCase(),
      hash: sent.json.hash,
      network: 'local',
      status: 'success',
      to: '0x20c0000000000000000000000000000000000000',
      url: null,
    })
  })

  test('tx alone shows the status too', async () => {
    const run = await Cli.run(['wallet', 'tx', `0x${'ab'.repeat(32)}`], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_NOT_FOUND' })
  })

  test('fails with E_NOT_FOUND for an unknown hash', async () => {
    const hash = `0x${'0'.repeat(63)}1`
    const run = await Cli.run(['wallet', 'tx', 'status', hash], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_NOT_FOUND',
      message: `The node on local knows no transaction ${hash}. Check the hash and the network.`,
    })
  })

  test('names no credential of the RPC URL when the node fails', async () => {
    const run = await Cli.run(['wallet', 'tx', 'status', `0x${'0'.repeat(63)}1`], {
      env: { TEMPO_RPC_URL: 'http://127.0.0.1:9/v2/abcdefghijklmnopqrstuvwxyz012345?key=hunter2' },
      home: Env.home(),
    })

    expect(run.exitCode).not.toBe(0)
    expect(run.json).toMatchObject({ code: 'E_NETWORK' })
    expect(run.stdout + run.stderr).not.toMatch(/hunter2|abcdefghijklmnopqrstuvwxyz012345/)
    expect(run.json.message).toContain('http://127.0.0.1:9/v2/***?key=***')
  })

  test('fails with E_USAGE for a value that is no hash', async () => {
    const run = await Cli.run(['wallet', 'tx', 'status', '0x1234'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
  })
})

/**
 * `tempo wallet transfer`, the earlier CLI's deprecated name: `send` for a token transfer, and
 * `--mach` for an MPP challenge paid in MACH. MACH has no deployment on the local chain, so
 * `--mach` reads testnet challenges with the stack's chain ID unset. A preview and a refusal read
 * nothing from the chain.
 * @module
 */
import { Challenge } from 'mppx'
import { generatePrivateKey } from 'viem/accounts'

import * as Cli from './Cli.ts'
import * as Env from './Env.ts'

// The stack's chain ID replaces testnet's, which has MACH.
const testnet = { TEMPO_CHAIN_ID: '' }

/**
 * Returns a `WWW-Authenticate` value of a MACH charge of `amount` base units on testnet, with
 * `details` in its method details.
 */
async function challenge(amount: string, details: Record<string, unknown> = {}) {
  const { machineTokenDeployments } = await import('mppx/tempo')
  const token = (machineTokenDeployments as Record<number, { token: string }>)[42431]!.token
  return Challenge.serialize(
    Challenge.from({
      id: 'challenge-1',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: {
        amount,
        currency: token,
        methodDetails: { chainId: 42431, ...details },
        recipient: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      },
    } as never),
  )
}

describe('transfer', () => {
  test('a token transfer is send under its former name', async () => {
    const home = Env.home()
    const args = ['1', 'pathUSD', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '--dry-run']
    const [transfer, send] = await Promise.all([
      Cli.run(['wallet', 'transfer', ...args], { home }),
      Cli.run(['wallet', 'send', ...args], { home }),
    ])

    expect(transfer.exitCode).toBe(send.exitCode)
    expect(transfer.json).toEqual(send.json)
  })

  test('fails with E_USAGE for a token transfer without its arguments', async () => {
    const run = await Cli.run(['wallet', 'transfer', '1'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'A token transfer takes an amount, a token, and a recipient. Run `tempo wallet send <amount> <token> <to>`.',
    })
  })

  test('fails with E_USAGE for --credits, which Tempo ID does not hold', async () => {
    const run = await Cli.run(['wallet', 'transfer', '--credits'], { home: Env.home() })

    expect(run.exitCode).toBe(2)
    expect(run.json.message).toMatch(/^MPP Credits were a feature of the wallet.tempo app/)
  })

  test('fails with E_USAGE for --mach without a challenge, and on a chain without MACH', async () => {
    const home = Env.home()
    const [missing, local] = await Promise.all([
      Cli.run(['wallet', 'transfer', '--mach'], { home }),
      Cli.run(['wallet', 'transfer', '--mach', '--mpp-challenge', await challenge('1500000')], {
        home,
      }),
    ])

    expect(missing.json).toMatchObject({
      code: 'E_USAGE',
      message: 'MACH pays an MPP challenge. Pass --mpp-challenge or --mpp-challenge-file.',
    })
    expect(local.json).toMatchObject({
      code: 'E_USAGE',
      message: 'MACH has no deployment on local.',
    })
  })

  test('--mach refuses the options of a token transfer, which it would not use', async () => {
    const run = await Cli.run(
      ['wallet', 'transfer', '--mach', '--idempotency-key', 'k1', '--memo', 'invoice-42'],
      { home: Env.home() },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message:
        '--mach pays only the MPP challenge, so it takes no --idempotency-key, --memo. Remove them, or run `tempo wallet send` for a token transfer.',
    })
  })

  test('--mach --dry-run previews the charge of a challenge, and of a captured response', async () => {
    const home = Env.home()
    const header = await challenge('1500000')
    const [flag, file] = await Promise.all([
      Cli.run(
        ['wallet', 'transfer', '--mach', '--dry-run', '-n', 'testnet', '--mpp-challenge', header],
        { env: testnet, home },
      ),
      (async () => {
        const path = `${home}/challenge.txt`
        await (
          await import('node:fs/promises')
        ).writeFile(path, `HTTP/1.1 402 Payment Required\r\nWWW-Authenticate: ${header}\r\n\r\n`)
        return Cli.run(
          [
            'wallet',
            'transfer',
            '--mach',
            '--dry-run',
            '-n',
            'testnet',
            '--max-spend',
            '2',
            '--mpp-challenge-file',
            path,
          ],
          { env: testnet, home },
        )
      })(),
    ])

    expect(flag.exitCode, flag.stdout + flag.stderr).toBe(0)
    expect(flag.json).toMatchInlineSnapshot(`
      {
        "amount": "1.5",
        "chainId": 42431,
        "challengeId": "challenge-1",
        "dryRun": true,
        "hash": null,
        "maxSpend": null,
        "network": "testnet",
        "rawAmount": "1500000",
        "recipients": [
          "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        ],
        "settlementCurrency": "0x20c000000000000000000000f37de3740adec032",
        "token": "MACH",
        "wallet": null,
      }
    `)
    expect(file.json).toMatchObject({ amount: '1.5', maxSpend: '2' })
  })

  test('--mach refuses a challenge whose split recipient is no address, before the prompt prints it', async () => {
    const home = Env.home()
    const refused = await Promise.all(
      [
        // An OSC 52 sequence, which writes to the clipboard of the terminal.
        { splits: [{ amount: '1', recipient: '\u001b]52;c;aGk=\u0007' }] },
        { splits: [{ amount: '1' }] },
      ].map(async (details) =>
        Cli.run(
          [
            'wallet',
            'transfer',
            '--mach',
            '--dry-run',
            '-n',
            'testnet',
            '--mpp-challenge',
            await challenge('1500000', details),
          ],
          { env: testnet, home },
        ),
      ),
    )

    for (const run of refused) {
      expect(run.exitCode).toBe(4)
      expect(run.json).toMatchObject({
        code: 'E_PAYMENT',
        message:
          'The MACH charge names a recipient that is no address, so the CLI does not pay it. Check the challenge with its provider.',
      })
    }
  })

  test('a pinned MCP server refuses an inherited private key for MACH', async () => {
    const server = Cli.start(['wallet', '--key', 'agent', '--network', 'testnet', '--mcp'], {
      env: { ...testnet, TEMPO_PRIVATE_KEY: generatePrivateKey() },
      home: Env.home(),
      human: true,
    })
    const send = (message: object) => server.input(`${JSON.stringify(message)}\n`)
    send({
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
        protocolVersion: '2024-11-05',
      },
    })
    await server.waitFor(/"id":1/)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({
      id: 2,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: {
          arguments: {
            mach: true,
            maxSpend: '2',
            mppChallenge: await challenge('1500000'),
            yes: true,
          },
          name: 'transfer',
        },
        name: 'call_write_tool',
      },
    })

    const reply = await server.waitFor(/[^\n]*"id":2[^\n]*/)
    server.kill()
    await server.done
    expect(reply[0]).toContain('E_USAGE')
    expect(reply[0]).toContain('Unset TEMPO_PRIVATE_KEY')
  })

  test('--mach keeps only the selected charge in the payment command', async () => {
    const first = await challenge('1500000')
    const other = await challenge('2000000')
    const run = await Cli.run(
      ['wallet', 'transfer', '--mach', '-n', 'testnet', '--mpp-challenge', `${first}, ${other}`],
      { env: { ...testnet, TEMPO_MAX_SPEND: '' }, home: Env.home() },
    )

    expect(run.json.cta.commands[0].command).toContain(first)
    expect(run.json.cta.commands[0].command).not.toContain(other)
  })

  test('--mach refuses a charge above the spending cap, without a cap, and without --yes', async () => {
    const home = Env.home()
    const header = await challenge('1500000')
    const [above, uncapped, unconfirmed] = await Promise.all([
      Cli.run(
        [
          'wallet',
          'transfer',
          '--mach',
          '-n',
          'testnet',
          '--max-spend',
          '1',
          '--mpp-challenge',
          header,
        ],
        { env: testnet, home },
      ),
      Cli.run(['wallet', 'transfer', '--mach', '-n', 'testnet', '--mpp-challenge', header], {
        env: { ...testnet, TEMPO_MAX_SPEND: '' },
        home,
      }),
      Cli.run(
        [
          'wallet',
          'transfer',
          '--mach',
          '-n',
          'testnet',
          '--max-spend',
          '2',
          '--mpp-challenge',
          header,
        ],
        { env: testnet, home },
      ),
    ])

    expect(above.json).toMatchObject({
      code: 'E_LIMIT_EXCEEDED',
      message:
        'The charge costs 1.5 MACH, more than the spending cap of 1. To allow it, pass --max-spend 1.5.',
    })
    expect(uncapped.json).toMatchObject({
      code: 'E_USAGE',
      message: 'MACH needs a spending cap. Pass --max-spend, or set TEMPO_MAX_SPEND.',
    })
    expect(unconfirmed.json).toMatchObject({
      code: 'E_USAGE',
      message:
        'Pay 1.5 MACH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 on testnet? Pass --yes to confirm without a terminal.',
    })
  })
})

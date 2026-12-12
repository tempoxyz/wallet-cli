/**
 * `tempo wallet swap` against the local node, whose genesis and the Tempo API's seed give the
 * stablecoin DEX liquidity in each pair of pathUSD, alphaUSD, betaUSD, thetaUSD, and OUSD. MACH has
 * no deployment on the local chain, so only its refusal runs here.
 * @module
 */
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

/** Returns the balance of `token` as `balance` shows it. */
async function balance(home: string, token: string) {
  const run = await Cli.run(['wallet', 'balance', '--token', token], { home })
  return Number(run.json.balances[0].amount)
}

describe('swap', () => {
  let home: string
  let login: Awaited<ReturnType<typeof Users.login>>

  beforeAll(async () => {
    home = Env.home()
    login = await Users.login({
      args: ['--limit', '50:pathUSD', '--limit', '50:alphaUSD', '--scope', 'dex'],
      home,
    })
  })

  test('--dry-run quotes an exact input and its bound, and sends nothing', async () => {
    const before = await balance(home, 'pathUSD')
    const run = await Cli.run(['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--dry-run'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchInlineSnapshot(
      { from: expect.stringMatching(/^0x[0-9a-f]{40}$/) },
      `
      {
        "amountIn": "1",
        "amountOut": "0.9999",
        "cta": {
          "commands": [
            {
              "command": "tempo wallet swap 1 0x20c0000000000000000000000000000000000000 0x20c0000000000000000000000000000000000001 --min-amount-out 0.9949 --slippage-bps 50 --yes --network local",
              "description": "Submit the reviewed swap",
            },
          ],
          "description": "Suggested command:",
        },
        "dryRun": true,
        "feeToken": "0x20c0000000000000000000000000000000000000",
        "from": StringMatching /\\^0x\\[0-9a-f\\]\\{40\\}\\$/,
        "hash": null,
        "maxAmountIn": "1",
        "minAmountOut": "0.9949",
        "mode": "exact_in",
        "network": "local",
        "slippageBps": 50,
        "status": "dry_run",
        "target": "0xdec0000000000000000000000000000000000000",
        "tokenIn": "0x20c0000000000000000000000000000000000000",
        "tokenInSymbol": "pathUSD",
        "tokenOut": "0x20c0000000000000000000000000000000000001",
        "tokenOutSymbol": "alphaUSD",
        "url": null,
      }
    `,
    )
    expect(await balance(home, 'pathUSD')).toBe(before)
  })

  test('--dry-run keeps --fee-token in the command that submits the reviewed swap', async () => {
    const run = await Cli.run(
      ['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--fee-token', 'alphaUSD', '--dry-run'],
      { home },
    )

    expect(run.exitCode, run.stderr).toBe(0)
    expect(run.json.cta.commands[0].command).toMatchInlineSnapshot(
      `"tempo wallet swap 1 0x20c0000000000000000000000000000000000000 0x20c0000000000000000000000000000000000001 --min-amount-out 0.9949 --slippage-bps 50 --fee-token 0x20c0000000000000000000000000000000000001 --yes --network local"`,
    )
  })

  test('swaps an exact input on the DEX', async () => {
    const before = await balance(home, 'alphaUSD')
    const run = await Cli.run(['wallet', 'swap', '2', 'pathUSD', 'alphaUSD', '--yes'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      amountIn: '2',
      dryRun: false,
      mode: 'exact_in',
      status: 'success',
    })
    expect(run.json.hash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(await balance(home, 'alphaUSD')).toBeCloseTo(before + Number(run.json.amountOut), 6)
  })

  test('at a terminal, names the output a quote, since the swap bounds it', async () => {
    const exactIn = await Cli.run(['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--yes'], {
      env: { NO_COLOR: '1' },
      home,
      tty: true,
    })
    const exactOut = await Cli.run(
      ['wallet', 'swap', '1', 'alphaUSD', 'pathUSD', '--exact-out', '--yes'],
      { env: { NO_COLOR: '1' }, home, tty: true },
    )

    expect(exactIn.stdout.split('\n')[0]).toMatchInlineSnapshot(
      `"Swapped 1 pathUSD for a quoted 0.9999 alphaUSD."`,
    )
    expect(exactOut.stdout.split('\n')[0]).toMatchInlineSnapshot(
      `"Swapped a quoted 1.000101 alphaUSD for 1 pathUSD."`,
    )
  })

  test('swaps an exact output with --exact-out', async () => {
    const before = await balance(home, 'pathUSD')
    const run = await Cli.run(
      ['wallet', 'swap', '1', 'alphaUSD', 'pathUSD', '--exact-out', '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({
      amountOut: '1',
      minAmountOut: '1',
      mode: 'exact_out',
      status: 'success',
    })
    // The fee comes out of the input token, so pathUSD grows by the output alone.
    expect(await balance(home, 'pathUSD')).toBeCloseTo(before + 1, 6)
  })

  test('swaps into OUSD, which the Tempo API seeds', async () => {
    const run = await Cli.run(['wallet', 'swap', '1', 'alphaUSD', 'OUSD', '--yes'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ status: 'success', tokenOutSymbol: 'OUSD' })
  })

  test('keys refresh keeps --scope dex, so the new login key still swaps', async () => {
    const running = Cli.start(['wallet', 'keys', 'refresh', '--no-browser'], { home })
    await Users.approveCode(running, { name: 'refresh', user: login.user })
    const refreshed = await running.done
    const run = await Cli.run(['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--yes'], { home })

    expect(refreshed.exitCode, refreshed.stdout + refreshed.stderr).toBe(0)
    expect(run.exitCode, run.stdout + run.stderr).toBe(0)
    expect(run.json).toMatchObject({ status: 'success' })
  })

  test('fails with E_LIMIT_EXCEEDED when the quote misses a reviewed bound', async () => {
    const run = await Cli.run(
      ['wallet', 'swap', '1', 'pathUSD', 'alphaUSD', '--min-amount-out', '1', '--yes'],
      { home },
    )

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_LIMIT_EXCEEDED' })
    expect(run.json.message).toMatch(/below --min-amount-out/)
  })

  test('fails with E_INSUFFICIENT_FUNDS above the balance', async () => {
    const run = await Cli.run(['wallet', 'swap', '100000000', 'pathUSD', 'alphaUSD', '--dry-run'], {
      home,
    })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_INSUFFICIENT_FUNDS' })
  })

  test('fails with E_USAGE for an amount above the liquidity', async () => {
    const run = await Cli.run(
      ['wallet', 'swap', '100000000', 'pathUSD', 'alphaUSD', '--exact-out', '--dry-run'],
      { home },
    )

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
    expect(run.json.message).toMatch(/no liquidity/)
  })

  test('fails with E_USAGE without --yes and without a terminal', async () => {
    const run = await Cli.run(['wallet', 'swap', '1', 'pathUSD', 'alphaUSD'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json.message).toMatch(/Pass --yes/)
  })

  test('fails with E_USAGE for MACH, which has no minter on the local chain', async () => {
    const buy = await Cli.run(['wallet', 'swap', '1', 'pathUSD', 'MACH', '--dry-run'], { home })
    const sell = await Cli.run(['wallet', 'swap', '1', 'MACH', 'pathUSD', '--dry-run'], { home })

    expect(buy.json).toMatchObject({
      code: 'E_USAGE',
      message: 'MACH has no minter on local. Buy MACH on mainnet or testnet.',
    })
    expect(sell.json).toMatchObject({ code: 'E_USAGE' })
    expect(sell.json.message).toMatch(/cannot be swapped out/)
  })

  test('fails with E_USAGE for bad input', async () => {
    const cases = [
      ['1', 'pathUSD', 'pathUSD'],
      ['1', 'pathUSD', 'alphaUSD', '--slippage-bps', '20000'],
      ['1', 'pathUSD', 'alphaUSD', '--exact-out', '--min-amount-out', '1'],
      ['1', 'pathUSD', 'alphaUSD', '--max-amount-in', '1'],
    ]
    for (const args of cases) {
      const run = await Cli.run(['wallet', 'swap', ...args, '--dry-run'], { home })
      expect(run.exitCode, args.join(' ')).toBe(2)
      expect(run.json).toMatchObject({ code: 'E_USAGE' })
    }
  })
})

describe('swap without --scope dex', () => {
  test('fails with E_USAGE before the prompt and in --dry-run, and names --scope dex', async () => {
    const home = Env.home()
    await Users.login({ args: ['--limit', '50:pathUSD'], home })
    const swap = ['wallet', 'swap', '1', 'pathUSD', 'alphaUSD']
    const dryRun = await Cli.run([...swap, '--dry-run'], { home })
    // Without --yes and without a terminal, a check after the prompt would fail with "Pass --yes".
    const prompt = await Cli.run(swap, { home })
    const yes = await Cli.run([...swap, '--yes'], { home })

    for (const run of [dryRun, prompt, yes]) {
      expect(run.exitCode, run.stdout).toBe(2)
      expect(run.json).toMatchObject({ code: 'E_USAGE' })
      expect(run.json.message).toMatch(/--scope dex/)
    }
  })

  test('login refuses --scope mach on the local chain', async () => {
    const run = await Cli.run(['wallet', 'login', '--no-browser', '--scope', 'mach'], {
      home: Env.home(),
    })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({
      code: 'E_USAGE',
      message: 'MACH has no minter on local. Remove --scope mach.',
    })
  })
})

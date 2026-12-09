/**
 * `tempo wallet doctor`: checks the CLI's health on the selected network, and names the command
 * that fixes each fault. `--fix` applies the fixes that touch only this machine. The command exits
 * with code 1 while a check fails.
 * @module
 */
import { Cli, z } from 'incur'

import * as Config from '../../internal/Config.ts'
import * as Context from '../../internal/Context.ts'
import * as Doctor from '../../internal/Doctor.ts'
import * as Globals from '../../internal/Globals.ts'

export default Cli.command({
  description:
    'Check the session, access keys, node, Tempo ID, and local files, and name the fix of each fault.',
  examples: [
    { description: 'Check everything', options: {} },
    { description: 'Apply the local fixes', options: { fix: true } },
  ],
  mcp: {
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: false,
    },
  },
  options: z.object({
    fix: z
      .boolean()
      .default(false)
      .describe('Apply the fixes that touch only this machine, such as the file mode of the store'),
    yes: z
      .boolean()
      .default(false)
      .describe(
        'With --fix, also apply the fixes that discard data, such as a reset of an invalid config file',
      ),
  }),
  output: z.object({
    checks: z.array(
      z.object({
        cta: z.string().nullable().describe('The command that fixes the fault'),
        fixed: z.boolean().describe('Whether --fix fixed it'),
        message: z.string(),
        name: z.string().describe('The check, such as rpc, store, or key:<name>'),
        status: z.enum(['fail', 'ok', 'warn']),
      }),
    ),
    network: z.string(),
    ok: z.boolean().describe('Whether no check failed'),
  }),
  async run(c) {
    // An invalid config file is one of the faults to report, so the network ignores it then.
    const config = (() => {
      try {
        const value = Config.read()
        Config.check(value)
        return value
      } catch {
        return {}
      }
    })()
    const context = Context.from(c, { config })
    // A fix can remove access keys of any name, which a pinned MCP server must not touch.
    if (c.options.fix) Globals.assertPinned()
    const checks = await Doctor.run(context, { fix: c.options.fix, yes: c.options.yes })
    const ok = checks.every((check) => check.status !== 'fail')
    // The report is the output either way, so a failure sets the exit code instead of throwing.
    if (!ok) process.exitCode = 1

    const ctas = [
      ...new Set(
        checks.flatMap((check) => (check.status !== 'ok' && check.cta ? [check.cta] : [])),
      ),
    ]
    return c.ok(
      { checks, network: context.network.name, ok },
      ctas.length
        ? {
            cta: {
              commands: ctas.map((command) => ({
                command: command.replace(/^tempo wallet /, ''),
                description: 'Fix a fault',
              })),
            },
          }
        : undefined,
    )
  },
})

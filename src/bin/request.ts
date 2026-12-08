#!/usr/bin/env node
/**
 * The `tempo-request` binary, which the `tempo` launcher mounts as `tempo request`. `--version`
 * loads nothing. Every other argv loads the command from `src/internal/request/Command.ts`.
 * @module
 */
import pkg from '../../package.json' with { type: 'json' }

const argv = process.argv.slice(2)

if (argv.length === 1 && argv[0] === '--version') process.stdout.write(`${pkg.version}\n`)
// A dynamic import keeps incur and the command's graph out of `--version`.
else await (await import('../internal/request/Command.ts')).serve(argv)

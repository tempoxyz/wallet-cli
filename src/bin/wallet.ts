#!/usr/bin/env node
/**
 * The `tempo-wallet` binary, which the `tempo` launcher mounts as `tempo wallet`. Each file of
 * `src/commands/wallet/` exports the incur app of one command, and its path is the route: `keys/create.ts` is `tempo
 * wallet keys create`. The binary loads only the command that argv routes to, or the subtree of a
 * group. Root help, `--llms`, `--mcp`, and the built-in commands load every route.
 * @module
 */
import pkg from '../../package.json' with { type: 'json' }

// The routes in alphabetical order, which help lists. A dynamic import keeps each command's graph out of startup.
const routes = {
  account: () => import('../commands/wallet/account/index.ts'),
  'account upgrade': () => import('../commands/wallet/account/upgrade.ts'),
  activity: () => import('../commands/wallet/activity.ts'),
  address: () => import('../commands/wallet/address.ts'),
  balance: () => import('../commands/wallet/balance.ts'),
  config: () => import('../commands/wallet/config/index.ts'),
  'config get': () => import('../commands/wallet/config/get.ts'),
  'config set': () => import('../commands/wallet/config/set.ts'),
  'config unset': () => import('../commands/wallet/config/unset.ts'),
  debug: () => import('../commands/wallet/debug.ts'),
  doctor: () => import('../commands/wallet/doctor.ts'),
  fund: () => import('../commands/wallet/fund.ts'),
  funding: () => import('../commands/wallet/funding/index.ts'),
  'funding list': () => import('../commands/wallet/funding/list.ts'),
  'funding recover': () => import('../commands/wallet/funding/recover.ts'),
  keys: () => import('../commands/wallet/keys/index.ts'),
  'keys create': () => import('../commands/wallet/keys/create.ts'),
  'keys list': () => import('../commands/wallet/keys/list.ts'),
  'keys refresh': () => import('../commands/wallet/keys/refresh.ts'),
  'keys revoke': () => import('../commands/wallet/keys/revoke.ts'),
  'keys update': () => import('../commands/wallet/keys/update.ts'),
  login: () => import('../commands/wallet/login/index.ts'),
  'login status': () => import('../commands/wallet/login/status.ts'),
  logout: () => import('../commands/wallet/logout.ts'),
  // Only `mcp add`: incur's built-in `mcp` group serves `mcp doctor` and the group's help.
  'mcp add': () => import('../commands/wallet/mcp/add.ts'),
  receive: () => import('../commands/wallet/receive.ts'),
  revoke: () => import('../commands/wallet/revoke.ts'),
  send: () => import('../commands/wallet/send.ts'),
  services: () => import('../commands/wallet/services/index.ts'),
  'services list': () => import('../commands/wallet/services/list.ts'),
  'services search': () => import('../commands/wallet/services/search.ts'),
  'services show': () => import('../commands/wallet/services/show.ts'),
  sessions: () => import('../commands/wallet/sessions/index.ts'),
  'sessions close': () => import('../commands/wallet/sessions/close.ts'),
  'sessions list': () => import('../commands/wallet/sessions/list.ts'),
  'sessions sync': () => import('../commands/wallet/sessions/sync.ts'),
  swap: () => import('../commands/wallet/swap.ts'),
  transfer: () => import('../commands/wallet/transfer.ts'),
  tx: () => import('../commands/wallet/tx/index.ts'),
  'tx status': () => import('../commands/wallet/tx/status.ts'),
  whoami: () => import('../commands/wallet/whoami.ts'),
} as const

// The global options that take a value, whose value is not a command word.
const valued = new Set([
  '--filter-output',
  '--format',
  '--key',
  '--network',
  '--token-limit',
  '--token-offset',
  '-k',
  '-n',
])

const argv = process.argv.slice(2)

if (argv.length === 1 && argv[0] === '--version') process.stdout.write(`${pkg.version}\n`)
else await serve(argv)

/** Serves the CLI with the routes that `argv` reaches. */
async function serve(argv: readonly string[]) {
  const [{ Cli, Parser }, Globals] = await Promise.all([
    import('incur'),
    import('../internal/Globals.ts'),
  ])
  // incur applies the globals of `--mcp` only as defaults, so `Context.from` refuses a tool call that
  // names another access key than the server's. incur's own parser reads every spelling of --key.
  if (argv.includes('--mcp')) {
    const { parsed } = Parser.parseGlobals([...argv], Globals.schema, Globals.alias, {
      validate: false,
    })
    const key = (parsed as { key?: unknown }).key
    const pinned = (typeof key === 'string' ? key : undefined) ?? process.env.TEMPO_ACCESS_KEY
    const network = (parsed as { network?: unknown }).network
    // The server resolves its network once, so a tool call that saves another default network
    // cannot move a later call to another network's access key of the same name.
    if (pinned) {
      const Network = await import('../internal/Network.ts')
      process.env[Globals.pinnedVariable] = pinned
      process.env[Globals.pinnedNetworkVariable] = Network.resolve({
        network: typeof network === 'string' ? network : undefined,
      }).name
    }
  }
  const directory = new URL('../commands/wallet/', import.meta.url)

  // `fs()` mounts the routes of the manifest that `incur build` embeds, in place of the files it finds.
  // The manifest here holds only the routes that argv reaches, so the other commands never load.
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('incur.fs.manifests')] = [
    select(argv).map((name) => ({
      // incur names the file only in a collision error.
      file: `${directory.pathname}${name.replaceAll(' ', '/')}`,
      load: async () => (await routes[name]()).default,
      segments: name.split(' '),
    })),
  ]

  await Cli.create('tempo wallet', {
    description: 'Sign in with Tempo ID, and manage your Tempo Account, access keys, and payments.',
    globalAlias: Globals.alias,
    globals: Globals.schema,
    mcp: {
      instructions:
        'Tools of the Tempo wallet: balances, transfers, swaps, access keys, payment sessions, and the MPP service directory. A person logs in with `tempo wallet login` first.',
      name: 'tempo-wallet',
    },
    // The `tempo` launcher updates the binaries, so incur's own update check is off.
    update: false,
    version: pkg.version,
  })
    .fs(directory)
    .serve()
}

/**
 * Returns the routes that `argv` reaches: a command with its group, a group with its subtree, or
 * every route when the first word names no route.
 */
function select(argv: readonly string[]): readonly (keyof typeof routes)[] {
  const all = Object.keys(routes) as (keyof typeof routes)[]
  const words = (() => {
    for (let index = 0; index < argv.length; index++) {
      const word = argv[index]!
      if (valued.has(word)) index++
      else if (!word.startsWith('-')) return argv.slice(index)
    }
    return []
  })()
  const [first, second] = words
  if (first === 'mcp')
    return second === 'add' ? ['mcp add'] : all.filter((name) => name !== 'mcp add')
  if (!first || !(first in routes)) return all

  const leaf = `${first} ${second}`
  if (second && leaf in routes) return [first as keyof typeof routes, leaf as keyof typeof routes]
  return all.filter((name) => name === first || name.startsWith(`${first} `))
}

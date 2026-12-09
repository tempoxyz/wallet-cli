# Agent Guidelines

Follow the [Uphill rules](.agents/uphill/rules.md), which `uphill rules --write` rewrites from each metric's description: @.agents/uphill/rules.md

## Project Principles

- This package is the Tempo wallet CLI. The `tempo` launcher mounts its two binaries as `tempo wallet` (`src/bin/wallet.ts`) and `tempo request` (`src/bin/request.ts`).
- Tempo ID (`id.tempo.xyz`) is the only sign-in. The CLI uses `accounts`, the SDK of Tempo ID, for the session, access keys, transactions, and MPP payments. Never call wallet.tempo.
- The CLI signs in with the device grant as the `tempo-cli` app. Loopback redirects are banned.
- Every access key has a name. `login` creates the first one. `keys create` adds more, each with one approval on Tempo ID's device page.
- Tempo ID signs with an account's cloud wallet only for a page, so the CLI changes access keys through the device page or the connection. `keys update` and `keys refresh` approve a replacement. `logout --revoke` ends the connection, which revokes every access key of the CLI. One access key is revoked on Tempo ID's connections page.
- The session, the named access keys, and the remote payers live in `Store.file()`, at `~/.tempo/id/store.json`, or `id/store.json` under `TEMPO_HOME`. The only other secret is `id/remote-payers.json`, a write-once backup of the remote payers' keys, since a lost key strands its USDC.
- The CLI never writes the earlier CLI's `wallet/store.json`. After login, `Legacy.importKeys` copies its access keys of the session's account and chain into the named access keys, once each, as `legacy-<address prefix>`, with secp256k1 or P-256 (JSON Web Key) material. The remote payers come back from its `tempo-cli.remotePayers`.
- Tokens, refresh tokens, private keys, and access keys never appear in output, errors, logs, proofs, or test snapshots.
- Use Viem, ox, `accounts`, and mppx for protocol logic. Do not reimplement them.
- Call precompiles through `viem/tempo` actions. Never encode a precompile call with `erc20Abi`, `parseAbi`, or `encodeFunctionData`.
- Read raw chain state from the RPC. Use the Tempo API for what it indexes, such as `activity`.
- Every command serves people and agents: each has an output schema, MCP annotations, and a CTA for each follow-up.
- No feature ships without proof that it works. See Proofs.

## Layout

| Path                    | Holds                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `src/bin/wallet.ts`     | The `tempo-wallet` entry: its route table, and `Cli.create(...).fs(...)` over the routes argv reaches  |
| `src/bin/request.ts`    | The `tempo-request` entry, which loads its one root command from `src/internal/request/Command.ts`     |
| `src/commands/wallet/`  | One file per command. The path is the route: `keys/create.ts` is `tempo wallet keys create`            |
| `src/internal/`         | One module per concern, named in PascalCase after its namespace: `TempoId.ts`, `Keys.ts`, `Network.ts` |
| `src/internal/request/` | The modules of `tempo request`                                                                         |
| `test/e2e/`             | The end-to-end suite, the only tests. `test/stack/` holds the local stack                              |
| `scripts/`              | Lowercase scripts that `node` runs, such as `scripts/stack.ts` and `scripts/proof.ts`                  |
| `.agents/uphill/`       | The Uphill configuration, its baseline, and the `cli` metrics                                          |

- A command file holds only its schemas, its annotations, and the glue between parsed input and `src/internal/`. Logic lives in `src/internal/`.
- A command file imports only `incur` and `src/internal/` modules at its top level. Load `accounts`, `viem`, and `mppx` inside `run` with `await import(...)`, or through a module that does. `fs()` imports every command file that argv reaches, and root help imports them all.
- Add each new command file to the route table of `src/bin/wallet.ts`. A file without a route never mounts.
- `src/internal/` modules never import a command file.

## TypeScript Conventions

- Respect `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`: add `| undefined` where an optional property can receive `undefined`, and narrow indexed reads.
- Use `type`. Use `interface` only for declaration merging.
- Use `.ts` extensions on relative imports. `rewriteRelativeImportExtensions` emits `.js`.
- Import modules as namespaces: `import * as Keys from '../internal/Keys.ts'`. Named imports are fine for leaf helpers, third-party APIs, and Node built-ins.
- One module is one namespace of types, constants, functions, and errors, read as `Module.operation(...)`.
- Put error classes at the top of the module, after imports, in alphabetical order.
- Make the first positional parameter an optional receiver (`accounts`, `client`, `store`) or the inspected value: `Keys.get(store, { name })`, not `Keys.get(store, name)`.
- Declare a function's types in a matching `declare namespace` (`create.Options`, `create.ReturnType`).
- Group Zod schemas in a `schema` namespace, with derived types beside them.
- Extract a named type only when it is reused or clarifies a hard shape. Let declared return types constrain expressions.
- Prefer short names clear from context: `options`, `client`, `entry`, `fn`.
- Keep order-sensitive shapes (wire formats, tuples, protocol fields) in their order.
- Separate logical steps with one blank line: setup, guards, derivation, mutation, return.
- Comment invariants and non-obvious reasons only. Never reference plans, task IDs, or prior versions.

## Alphabetical Ordering

- Alphabetize imports, specifiers, exports, type and object properties, union members, unordered lists, config maps, scripts, and dependencies. Case-insensitive.
- Keep docs with their declaration. Never reorder execution or cause use-before-initialization.
- Preserve meaningful order: tuples, argv, workflow steps. Comment intentional exceptions.

## Abstraction Conventions

- Start concrete. Extract after three uses reveal a stable contract.
- Prefer small duplication over an abstraction with flags or modes.
- Keep state, config, schemas, and constants in one place, and derive the rest.
- No wrappers that only rename a function or mirror an SDK.
- Prefer stateless functions. Create an instance only for dependencies or lifecycle state, through `Module.create(options)` returning a plain object.
- Inject platform capabilities (fetch, store, clock, stdout) through options. Keep them out of pure modules.
- No module-scope singletons or side-effect registration.

## State

| State                                                      | Model             |
| ---------------------------------------------------------- | ----------------- |
| One value with two or three cases                          | A union `let`     |
| A lifecycle with async events, timers, overlaps, or guards | An XState machine |

- A conditional that reads three or more state operands, or mixes `&&` and `||` over state, is an unnamed state. Name it, or lift it into a machine.
- Do not write a machine for a linear async function, such as a retry loop or a poll.

## Runtime Conventions

- Startup is a feature. `--version` loads nothing, and `--help` loads no SDK. Each command loads only its own graph.
- Module scope holds only constants and immutable data. Read `Date.now()` and `process.env` inside the call.
- Await or return every promise. Mark `void` only with a reason.
- Run independent calls in `Promise.all`.
- Never add a round trip. Read once and pass the result on. The `cli` metrics count RPC and HTTP calls per command.
- Use `crypto.randomUUID()` for random identifiers.

## Commands

- Each command default-exports `Cli.command({ description, args, options, output, mcp: { annotations }, run })`.
- Declare `output` for every command. The output is the structured result an agent reads. Human output is incur's rendering of it.
- Return CTAs (`c.ok(data, { cta })`) for each follow-up, such as the command that finishes a pending login.
- Fail with `Errors.from(...)` codes from `src/internal/Errors.ts`. Each error names the fault, then the fix, and carries a CTA when a command fixes it.
- A command that moves funds, revokes, or closes asks for confirmation in a terminal, and requires `--yes` otherwise. `--dry-run` previews without signing.
- Set MCP annotations on every command: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`.
- Hide commands from MCP that need a person, such as `login`.

## Errors

- Each refusal from Tempo ID surfaces as `Accounts.RequestError`. Map its `reason` to a CLI error code in `src/internal/Errors.ts`.
- Write messages as the fault, then the fix: "No access key named claude. Run `tempo wallet keys list` to see the names."
- Never put a token, a private key, or an RPC credential in an error.

## Code Documentation

- Start each TypeScript file with a TSDoc `@module` comment that states its responsibility.
- Document every export with TSDoc: purpose, inputs, output, defaults, errors, and side effects.
- A property comment states meaning, units, default, or absence. Never repeat the name or type.
- State a default as a sentence: "Defaults to `testnet`."

## Prose Conventions

Applies to docs, comments, TSDoc, help text, errors, commits, and pull requests.

- Write formally and technically, in simplified English (ASD-STE100 writing rules).
- Address the reader only in help text and errors.
- Use one word per concept. Write "access key", never "key" alone in prose. Identifiers keep their names.
- Keep instructions to 20 words and descriptions to 25.
- Put conditions first: "If the code expires, run `login` again."
- No em dashes, semicolons, or emoji in prose.

## Testing Conventions

- Every test is an end-to-end test. Unit tests and integration tests are banned.
- No mocks, stubs, fakes, fake timers, stubbed globals, or MSW. Each test spawns the CLI against the local stack: a Tempo node through prool, Tempo ID, and the Tempo API.
- Cover every command, every option that changes behavior, and every error a user can reach. Coverage stays near complete.
- `test/e2e/<command>.test.ts` holds a command's tests. `test/e2e/Cli.ts` spawns the CLI and captures its output for the proof.
- Group tests in a `describe` named for the command.
- Use inline snapshots, with property matchers only for nondeterministic fields. Never derive expectations from the implementation.
- Add a regression test for every bug fix.
- Use bounded waits (`expect.poll`, which `vite.config.ts` bounds at 30 seconds). No sleeps or retries.

## Local Stack

The end-to-end suite and local development run against a local stack: a Tempo node, Tempo ID, the Tempo API, and tidx, from pinned images. See `test/stack/`.

- `node scripts/stack.ts` starts the stack, prints its variables, and writes them to `.amp/stack.env`. Source that file to point the CLI at the stack.
- `TEMPO_RPC_URL`, `TEMPO_ID_URL`, and `TEMPO_API_URL` each name a running service and start no container.
- `test/stack/Device.ts` approves a device code on Tempo ID's real device page in Chromium, with a virtual authenticator for passkeys. It records a video and a screenshot per step.
- Never point a stack variable at a non-local service. The stack funds accounts from faucets.

## Proofs

A proof shows that a feature works, so a reader does not need to run it.

- `pnpm proof` runs the end-to-end suite against the local stack and writes `.proof/<date>-<sha>[-dirty-<hash>]/`: `summary.md`, one folder per test with each step's terminal screenshot, the device page's screenshots and video, and the terminal recording.
- Show the proof's `summary.md`, its screenshots, and its videos in the agent thread for every non-trivial change.
- A pull request body has a `### Proof` section with the screenshots and videos that show the change.
- Push proof media to the `pr-screenshots` branch, in a folder named for the pull request's number, never to the pull request's branch. Convert each video to a GIF under 10 MB.
- Embed each file by `https://github.com/tempoxyz/wallet-cli/blob/pr-screenshots/<number>/<file>?raw=true`, with one caption sentence.
- `.proof/` is gitignored.

## Performance

`.agents/uphill/` scores the CLI on every change. The `cli` category measures what a user waits for: the time to first output, peak memory, the round trips of each command, and the payment overhead of `tempo request`. Run `pnpm uphill` and compare before you finish a change that touches startup, a request path, or a dependency.

## Git Conventions

- Use the commit types `feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `test:`, `ci:`, and `chore:`, with a lowercase subject and no period.
- Name what changed, with codebase identifiers. Each message stands alone.
- Never force push or amend a pushed commit.

## Tooling

- Pin every dependency in the `pnpm-workspace.yaml` catalog, and reference it as `catalog:`.
- zile builds the package. Vite+ runs oxfmt, oxlint, and Vitest from `vite.config.ts`. Prettier is banned.
- `pnpm binary` builds the standalone binaries with Bun, named `tempo-wallet-<target>` and `tempo-request-<target>`, which the launcher downloads.

| Command            | Description                                                      |
| ------------------ | ---------------------------------------------------------------- |
| `pnpm check`       | Formats and lints with fixes                                     |
| `pnpm check:types` | Type-checks with TypeScript 7                                    |
| `pnpm test`        | Runs the end-to-end suite against the local stack                |
| `pnpm proof`       | Runs the suite and writes the proof                              |
| `pnpm uphill`      | Scores the project against `.agents/uphill/uphill.baseline.yaml` |
| `pnpm binary`      | Builds the standalone binaries                                   |

## Friction Logging

- Log papercuts and friction (tooling, docs, APIs, tests, conventions) as you hit them with `pnpx frog log`.
- Do not add global, system, or internal friction.
- Run `pnpx frog list` first to see what is already known.

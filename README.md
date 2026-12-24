<br>
<br>

<p align="center">
  <a href="https://tempo.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tempoxyz/tempo/refs/heads/main/.github/assets/tempo-wordmark-white.svg">
      <img alt="Tempo wordmark" src="https://raw.githubusercontent.com/tempoxyz/tempo/refs/heads/main/.github/assets/tempo-wordmark-black.svg" width="360">
    </picture>
  </a>
</p>

<br>
<br>

# Tempo Wallet CLI

A command-line wallet and HTTP client for [Tempo](https://tempo.com), signed in with [Tempo ID](https://id.tempo.xyz). `tempo wallet` manages the Tempo Account, its named access keys, tokens, and payment sessions. `tempo request` makes HTTP requests and pays [MPP](https://mpp.dev) charges and sessions.

## Install

Install the Tempo launcher, which runs `tempo wallet` and `tempo request`:

```sh
curl -fsSL https://tempo.com/install | bash
```

Each commit on `main` publishes its binaries to the [preview](https://github.com/tempoxyz/wallet-cli/releases/tag/preview) prerelease. To try one, download the binary of your platform, such as `tempo-wallet-darwin-arm64`, and run it in place of `tempo wallet`.

## Quick Start

```sh
tempo wallet login
tempo wallet balance
tempo wallet services search ai
tempo request --dry-run https://example.mpp.tempo.xyz/v1/resource
tempo request https://example.mpp.tempo.xyz/v1/resource
```

`login` shows a code to confirm on Tempo ID's device page, and approves the first access key of this machine. Name it with `--name`, and set its limits with `--limit 50:USDC.e/1d`.

## Unsecured Wallet

Without a login, the first command that needs an account (`address`, `receive`, `fund`, `send`, `swap`, or a paid `tempo request`) creates an unsecured wallet: a Tempo Account whose only owner is a key on this machine. It receives, sends, and pays MPP charges at once, with no passkey and no browser:

```sh
tempo wallet address
tempo wallet fund
tempo request https://example.mpp.tempo.xyz/v1/resource
```

The key lives only in `~/.tempo/id/`, and `~/.tempo/id/wallets.json` keeps a backup of it. Losing both loses what the wallet holds. `tempo wallet whoami` and `tempo wallet doctor` say when the wallet is unsecured. MPP sessions need a login.

`tempo wallet login` claims the wallet: once you approve on Tempo ID, your passkey becomes the account's owner, and the key becomes the login's access key, with the limits of `--limit`. The account keeps its address and its funds.

## Access Keys

Every access key has a name and its own limits. Give each agent its own access key, so its spend shows apart:

```sh
tempo wallet keys create claude --limit 5:USDC.e/1d
tempo wallet keys list
tempo request --key claude https://example.mpp.tempo.xyz/v1/resource
TEMPO_ACCESS_KEY=claude tempo wallet send 1 USDC.e 0x…
```

| Task                       | Command                                             |
| -------------------------- | --------------------------------------------------- |
| Change limits              | `tempo wallet keys update claude --limit 20:USDC.e` |
| Renew an access key        | `tempo wallet keys refresh claude`                  |
| End the connection         | `tempo wallet logout --disconnect`                  |
| Agent access key elsewhere | `tempo wallet keys create ci --public-key 0x04…`    |

Each change approves a new access key on the device page. Tempo ID's connections page shows each access key by its name, and revokes one access key there.

Access keys of the earlier CLI keep working. After `login`, the CLI copies the access keys in `~/.tempo/wallet/store.json` that act for the same account into its own store, named `legacy-<address prefix>`, and does not change that file. Sign with one through `--key legacy-…`, and see them with `tempo wallet keys list`. An access key without spending limits shows as `unlimited`.

## Common Commands

| Task                             | Command                                                               |
| -------------------------------- | --------------------------------------------------------------------- |
| Show the account and access keys | `tempo wallet whoami`                                                 |
| Send tokens                      | `tempo wallet send <amount> <token> <to>`                             |
| Request a payment                | `tempo wallet receive <amount> --wait`                                |
| Wait again for a request's memo  | `tempo wallet receive <amount> --memo <memo> --wait --from-block <n>` |
| Swap tokens                      | `tempo wallet swap <amount> <in> <out>`                               |
| List payments                    | `tempo wallet activity --by service`                                  |
| Check a transaction              | `tempo wallet tx status <hash>`                                       |
| Manage payment sessions          | `tempo wallet sessions list`                                          |
| Check the setup                  | `tempo wallet doctor --fix`                                           |
| Make a paid HTTP request         | `tempo request <url>`                                                 |

`receive` also prints a link to Tempo ID's payment page, where the payer signs in and pays the request with its memo. Preview a send or swap with `--dry-run`. A command that moves funds, revokes, or closes asks for confirmation in a terminal, and needs `--yes` elsewhere. If a payment reports `E_PAYMENT_OUTCOME_UNKNOWN`, check its status before a retry.

## Payments

`tempo request` pays a `402 Payment Required` challenge with MPP. It prefers a session that it can reuse. Pass `--payment-intent charge` for a one-time charge. A session locks a deposit until `tempo wallet sessions close` returns the rest.

The default cap is 10 units of the payment token. Set `--max-spend`, `TEMPO_MAX_SPEND`, or `config set max-spend`. Pay with MACH through `--mach`. `--private-key` pays without a login, for CI.

If a server offers only an x402 or MPP `evm` charge, the remote payer pays it in USDC on Base. Each Tempo Account has one remote payer, which `whoami` shows. With `--funding auto`, or `config set funding auto`, the CLI first bridges the shortfall from the Tempo Account through Relay or Stargate. Log in with `--scope bridge` for that. `tempo wallet funding list` and `funding recover <id>` check a bridge that did not finish.

## Agents

`tempo wallet --mcp` serves the commands as MCP tools. `tempo wallet mcp add` registers the server with the agents, pinned to an access key named `mcp`, which it creates with its own `--limit` when absent. `tempo wallet --key <name> mcp add` pins another access key. A pinned server refuses a tool call that names another access key. Every command has an output schema, and `--format json` returns it. Commands that need a person, such as `login`, stay out of MCP.

## Development

Requires Node.js 24, pnpm 11, Docker, and Bun for binaries.

```sh
pnpm install
pnpm stack --detach   # a local Tempo node, Tempo ID, and Tempo API
pnpm test             # the end-to-end suite against the stack
pnpm proof            # the suite, with screenshots and videos in .proof/
pnpm uphill           # scores startup, memory, round trips, and conventions
pnpm binary           # builds tempo-wallet-<os>-<arch> and tempo-request-<os>-<arch>
```

[AGENTS.md](AGENTS.md) holds the conventions.

## Security

Report vulnerabilities to `security@tempo.xyz`, not in public issues. `~/.tempo/id/` holds the session, the access keys, the unsecured wallet's key and its backup, and the remote payers' backup. Do not commit it.

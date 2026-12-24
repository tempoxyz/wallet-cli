---
name: tempo
description: >
  Use this skill when the user wants to call a paid API, make an HTTP request that may need a payment,
  discover MPP services, or manage a Tempo wallet: balances, transfers, swaps, access keys, and payment
  sessions. When the user says "use tempo", use the `tempo wallet` and `tempo request` commands.
license: MIT OR Apache-2.0
---

# tempo

`tempo request` is a curl-compatible HTTP client that pays MPP payment challenges (HTTP 402) with the user's Tempo Account. `tempo wallet` signs in with Tempo ID and manages the account, its named access keys, and its payment sessions.

## Networks

- Tempo Mainnet (chain ID `4217`) is the default. `--network testnet` selects Moderato (chain ID `42431`). `TEMPO_NETWORK` and the saved `network` setting also select it.
- Use testnet only when the user asks for it. On testnet, pass `--network testnet` to every command, including the commands in a `cta`.

## Setup

1. Install: `curl -fsSL https://tempo.com/install | bash`
2. Log in: `tempo wallet login --no-wait --format json`. It returns at once with the device page URL and the code. Send both to the user, and ask them to approve on Tempo ID.
3. Finish: run the `cta` command, `tempo wallet login status --format json`. It waits for the approval and returns the account.

Do not repeat a login without the user's consent. If `login status` fails with retryable `E_POLL_TIMEOUT`, run it again.

Without a login, `address`, `receive`, `fund`, `send`, `swap`, and `tempo request` charges use an unsecured wallet, which the first of them creates: its key lives only on this machine, and `whoami` returns `unsecured: true`. A later `login` claims it, so the account keeps its address and funds. MPP sessions need a login.

## Access Keys

Every access key has a name. `login --name <name>` names the first one. Give each agent its own access key with its own limits:

```sh
tempo wallet keys create claude --limit 5:USDC.e/1d --expiry 7d
tempo request --key claude https://api.example.com/data
```

`keys create`, `keys update`, and `keys refresh` each need one approval on Tempo ID's device page. `keys list` shows the amount left of each limit. `--key` or `TEMPO_ACCESS_KEY` selects the access key that signs.

## Paid Requests

```sh
tempo request --dry-run https://api.example.com/data   # Show the price without paying
tempo request --max-spend 1 https://api.example.com/data
tempo request --json '{"prompt":"hello"}' https://api.example.com/v1/chat
tempo request --sse-json https://api.example.com/stream
```

- `tempo request` pays a Tempo charge or session within `--max-spend` (default `10`, in token units). It refuses an offer above the cap with `E_LIMIT_EXCEEDED`, and names the flag that allows it.
- It pays in listed USD stablecoins and MACH on Tempo. Without a Tempo offer, it pays an x402 or MPP `evm` charge in USDC on Base with the remote payer. `--payment-network base` selects that offer.
- The remote payer pays only from USDC that it holds. `--funding auto` first bridges the shortfall from the Tempo Account, which needs an access key with `--scope bridge`.
- A subscription needs a browser. Send the user to the service's page.
- With `-L`, a redirect to another origin keeps no custom header and no body. A 402 behind such a redirect needs `--allow-cross-origin-payment`.
- On `E_PAYMENT_OUTCOME_UNKNOWN`, do not retry. The payment may have completed. Check with the service first.

## Services

`tempo wallet services search <query>` finds MPP services. `tempo wallet services show <id>` lists each endpoint with its price and a `tempo request --dry-run` command.

## Wallet

| Task                                        | Command                                                          |
| ------------------------------------------- | ---------------------------------------------------------------- |
| Show the account, access keys, and balances | `tempo wallet whoami`                                            |
| Show the balances                           | `tempo wallet balance`                                           |
| Add funds                                   | `tempo wallet fund`                                              |
| Send tokens                                 | `tempo wallet send 5 USDC.e 0x...`                               |
| Ask for a payment and wait for it           | `tempo wallet receive 5 USDC.e --wait`                           |
| Swap stablecoins, or buy MACH               | `tempo wallet swap 5 USDC.e pathUSD`                             |
| List the payments of the account            | `tempo wallet activity`                                          |
| List and close payment sessions             | `tempo wallet sessions list`, `tempo wallet sessions close <id>` |
| Check a cross-chain funding operation       | `tempo wallet funding list`, `tempo wallet funding recover <id>` |
| Check the setup                             | `tempo wallet doctor`                                            |

Commands that move funds or close sessions ask for confirmation in a terminal. An agent passes `--yes` only after the user agrees. `--dry-run` previews `send` and `swap`.

## Output

Pass `--format json` to read results. Each result has a `cta` with the follow-up commands. Each error has a `code`, a `message` that names the fix, and a `cta` when a command fixes it. `tempo wallet --llms` lists every command.

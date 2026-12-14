---
wallet-cli: minor
---

Without a login, the CLI now creates an unsecured wallet on first use: a configurable Tempo Account whose only owner is a key on this machine. `address`, `receive`, `fund`, `send`, `swap`, and `tempo request` charges work with it at once, and `~/.tempo/id/wallets.json` keeps a backup of its key. `whoami`, `account`, and `doctor` report it as unsecured, with `unsecured: true` in `whoami`. Commands that only read, such as `balance` and `activity`, and previews with `--dry-run` never create it. A session that ended, or `--key` without a session, fails with `E_NOT_AUTHENTICATED` as before. MPP sessions still need a login.

`tempo wallet login` claims the unsecured wallet: the device grant sends its account and config, and once the user approves, the CLI checks the claim transaction that Tempo ID prepares with the SDK's `Claim.verify`, signs it with the wallet's key, and submits it. The account keeps its address and funds, and the key becomes the login's access key, with the login's limits and expiry. The backup then keeps no copy of the key. If Tempo ID refuses the claim, the login continues with a new device code, and the wallet stays unsecured.

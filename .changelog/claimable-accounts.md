---
wallet-cli: minor
---

Without a login, the CLI now creates an unsecured wallet on first use: a configurable Tempo Account whose only owner is a key on this machine. `address`, `receive`, `fund`, `send`, `swap`, and `tempo request` charges work with it at once, and `~/.tempo/id/wallets.json` keeps a write-once backup of its key. `whoami`, `account`, and `doctor` report it as unsecured, with `unsecured: true` in `whoami`. Commands that only read, such as `balance` and `activity`, never create it, and MPP sessions still need a login.

`tempo wallet login` claims the unsecured wallet: the device grant sends its account and config, and once the user approves, the CLI checks the claim transaction that Tempo ID prepares (it may only authorize the wallet's key as an access key and make the passkey the sole owner), signs it with the wallet's key, and submits it. The account keeps its address and funds, and the key becomes the login's access key.

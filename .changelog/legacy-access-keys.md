---
wallet-cli: patch
---

Copied the access keys (secp256k1 and P-256) and the remote payers of the earlier CLI's `wallet/store.json` after login, so they keep signing as `legacy-<address prefix>`.

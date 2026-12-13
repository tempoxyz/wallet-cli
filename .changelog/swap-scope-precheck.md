---
wallet-cli: patch
---

Fixed `tempo wallet swap` asking for confirmation before it checked that the access key may call the DEX. The swap now fills its transaction with the signing access key first, so a missing `--scope dex` fails with `E_USAGE` before the prompt and in `--dry-run`.

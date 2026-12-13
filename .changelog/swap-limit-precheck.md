---
wallet-cli: patch
---

Fixed `tempo wallet swap` sending a swap that the limit of the access key could not cover, which reverted on chain and still paid its fee. Before the prompt and in `--dry-run`, the swap now reads what the access key has left of its limits. It fails with `E_LIMIT_EXCEEDED` when twice the maximum input, for the `approve` and the swap, plus the maximum fee exceeds it. The balance check counts the fee too.

---
wallet-cli: patch
---

Enforce finite line (1 MiB) and event (4 MiB) buffer limits in `tempo request --sse-json`, cancelling the response stream and returning `E_NETWORK` when a limit is exceeded.

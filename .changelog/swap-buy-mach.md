---
tempo-wallet: minor
---

`tempo wallet swap <amount> <token> MACH` now buys MACH from the MACH minter on mainnet and testnet, which sells it 1:1 for USD stablecoins, instead of refusing it. The quote, the approve and the swap call go to the minter, and the dry run and receipt name it as `dex`. `--exact-out`, slippage bounds, access-key limits and idempotency keys work as for DEX swaps. MACH as the input token is still refused, now with "MACH cannot be swapped out".

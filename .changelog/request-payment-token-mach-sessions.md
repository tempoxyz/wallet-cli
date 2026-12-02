---
wallet-cli: patch
---

Respect explicit non-MACH `--payment-token` selections on machine-enabled charges instead of settling through MACH, simulate automatic MACH routes before skipping Tempo DEX funding or falling back across offers, preserve closing session records during session reuse, clamp undersized `suggestedDeposit` values to the per-call amount, and match the channel currency and protocol during cooperative session closes.

---
tempo-request: patch
---

Verify on-chain channel closure before removing a reused session record on HTTP 404/410 responses, keeping active or unconfirmed channel records intact and reporting `E_PAYMENT_OUTCOME_UNKNOWN` instead of automatically re-paying or opening a new channel after a voucher was sent. Enforce the listed USD token allowlist (and canonical v2 MACH when permitted) when selecting and validating Tempo v2 session offers, preferring allowed offers and rejecting unlisted or non-USD session currencies with `E_LIMIT_EXCEEDED`.

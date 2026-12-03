---
tempo-request: patch
---

Recovering a cross-chain funding now counts a bridge as completed only when the destination transactions the provider names transferred the output to the payer, so USDC the payer already held never counts as a delivery, and one a payment already spent still settles. A bridge still pending no longer blocks a payment the payer's balance covers along with what that bridge's payment needs from it.

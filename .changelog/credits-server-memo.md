---
tempo-wallet: patch
---

Fixed `tempo wallet transfer --credits --mpp-challenge` paying a Tempo charge that sets `methodDetails.memo`. Only a signed transaction can pay such a challenge, so the server rejected the pushed transfer after it had moved funds. The command now refuses the challenge before sending anything.

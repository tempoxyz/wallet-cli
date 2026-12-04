---
tempo-request: patch
---

Require an HTTPS default-port origin whose ASCII hostname matches the challenge realm before signing a zero-amount Tempo proof, unless the realm is explicitly trusted with `--trust-proof-realm <realm>`. Refuse 402 payments and proof signing after following a cross-origin redirect with `-L` unless `--allow-cross-origin-payment` is passed.

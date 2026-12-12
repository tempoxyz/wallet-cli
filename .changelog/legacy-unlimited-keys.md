---
wallet-cli: patch
---

Fixed `tempo request --key legacy-…` failing with `E_LIMIT_EXCEEDED` for an access key of the earlier CLI without spending limits, which pays again now. `keys list` and `whoami` report `limits: null`, shown as `unlimited`, for such an access key, and the next command repairs copies that earlier versions made.

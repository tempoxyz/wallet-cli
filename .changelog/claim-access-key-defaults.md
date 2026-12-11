---
wallet-cli: patch
---

`tempo wallet login` now sends a claimed wallet's access key with limits, scopes, and an expiry, which Tempo ID requires of a claim. An access key without them defaults to 5 OUSD for a day, with the transfers and MPP payments that a login without `--scope` allows.

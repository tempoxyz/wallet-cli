---
wallet-cli: none
---

Updated `accounts` to 1.32.20261209220841, which drops Tempo ID's server-held owners. `tempo wallet logout --revoke` is now `--disconnect`: it ends the connection and lists the access keys left to revoke on Tempo ID's connections page. `tempo wallet keys revoke` names that page, and `--local` removes the access key from this machine.

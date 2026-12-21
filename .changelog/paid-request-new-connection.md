---
tempo-request: patch
---

Fixed the standalone binary to send each paid request on a new connection, so a dropped connection never receives the payment credential twice.

---
tempo-request: patch
---

Fixed `tempo request` ignoring the memo a Tempo charge sets in `methodDetails.memo`: the transfer now carries that memo instead of the attribution memo, so servers that bind a payment to their own memo accept it. Updated mppx from 0.13.6 to 0.22.7, which also skips a challenge that names `header="Authorization"`; a challenge that omits `header` is paid as before, and a 402 left with no other challenge now fails with an error that names the skipped one instead of "Malformed payment challenge".

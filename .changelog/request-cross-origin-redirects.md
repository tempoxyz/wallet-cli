---
tempo-request: patch
---

Strip non-standard headers on cross-origin redirects in `tempo request -L` and refuse cross-origin 307/308 redirects that would resend a request body.

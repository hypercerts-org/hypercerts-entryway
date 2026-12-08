---
"hypercerts-entryway": patch
---

Account security: a stored email, SMS or PLC-operation challenge whose recorded hash is truncated, non-hex, empty or of a legacy length no longer raises an unhandled error (HTTP 500) when its code is checked. The challenge now fails closed as `InvalidToken` and counts as a failed attempt, exactly like a wrong code. No configuration or operator action is required.

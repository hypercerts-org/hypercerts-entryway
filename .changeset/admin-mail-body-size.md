---
"hypercerts-entryway": patch
---

`com.atproto.admin.sendEmail` no longer answers `413 PayloadTooLarge` to a mail within the limit of 16,000 characters. A client that writes other characters than ASCII as `\uXXXX` escapes, as Python does by default, could exceed the 64 KB limit of a request body with such a mail. The limit of this method is now 105,728 bytes (about 103 KB); that of the other methods is unchanged. No action is needed.

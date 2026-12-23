---
"hypercerts-entryway": patch
---

`com.atproto.server.updateEmail` now refuses `emailAuthFactor` with either value, before any mail is sent or token used, with `400 InvalidRequest` ("Email second factor is not supported"); leaving it out is unchanged. `com.atproto.admin.sendEmail` forwarded by the PDS is now delivered to a taken-down recipient, as on the stock PDS, instead of being refused with `AccountTakedown`; user credentials, deleted and departed recipients stay refused. `com.atproto.admin.sendEmail` now sends HTML `content` as the HTML part with a plain-text copy, as the stock PDS does; content without markup is sent as plain text exactly as written. See [Operator mail format](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md#operator-mail-format).

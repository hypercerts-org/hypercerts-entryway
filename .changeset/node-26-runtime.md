---
"hypercerts-entryway": minor
---

Entryway now runs on Node.js 26 LTS. The container image is built on `node:26-bookworm-slim` (Debian 12, unchanged), and installing from source requires Node.js 26 or later (`engines.node` is `>=26.15.1`); install with Node.js 26 before upgrading a source deployment. Stored data and configuration are unchanged, so nodes can be upgraded one at a time.

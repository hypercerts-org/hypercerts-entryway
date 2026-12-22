// Read-only compatibility probe. An invalid empty subject cannot change an account.
// Runs in the entryway container; host URLs come from the served registry.
import { readFileSync } from "node:fs";
import { loadDatabaseConfiguration } from "../../dist/src/config.mjs";
import {
  openSandboxDatabase,
  sandboxPlacementHosts,
} from "./sandbox-registry.mjs";
const config = JSON.parse(
  readFileSync(process.env.SERVICE_CONFIG_PATH, "utf8"),
);
const db = await openSandboxDatabase(loadDatabaseConfiguration(process.env));
let hosts;
try {
  hosts = await sandboxPlacementHosts(db, config);
} finally {
  await db.close();
}
const call = async (url, options) => {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
};
const moderation = await call(
  `${config.issuer}/xrpc/com.atproto.admin.updateSubjectStatus`,
  {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
    },
    body: JSON.stringify({}),
  },
);
const descriptions = [];
for (const origin of [
  config.issuer,
  ...hosts.map((host) => new URL(host.url).origin),
]) {
  const result = await call(`${origin}/xrpc/com.atproto.server.describeServer`);
  descriptions.push({
    origin,
    status: result.status,
    domains: result.body.availableUserDomains,
    inviteCodeRequired: result.body.inviteCodeRequired ?? false,
  });
}
const missingModeration =
  moderation.status === 404 || moderation.status === 501;
console.log(
  JSON.stringify(
    {
      profile: "entryway-pds-interop 2026-10-01",
      pdsVersion: JSON.parse(
        readFileSync("node_modules/@atproto/pds/package.json"),
      ).version,
      moderation: {
        status: moderation.status,
        error: moderation.body.error,
        result: missingModeration
          ? "MISSING_REQUIRED_MODERATION_COORDINATION"
          : "REQUIRES_LIFECYCLE_VALIDATION",
        classification: "user-required-moderation-coordination",
      },
      descriptions,
    },
    null,
    2,
  ),
);
// Entryway coordinates account takedowns through this route. A present route
// still needs lifecycle validation (the registry-existing-pds journey); this
// probe only detects absence.
process.exitCode = missingModeration ? 2 : 0;

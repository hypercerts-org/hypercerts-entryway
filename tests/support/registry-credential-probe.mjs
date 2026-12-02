// Read-only probe of the live authority's stored host credentials, run in the
// test container (its /config and /fixture mounts are read-only and the
// entryway data volume is at /entryway-data; browser specs open the same
// database the same way). It prints booleans and counts only.
//
//   inbound <host> <oldRevision> <newRevision>
//     For each revision and each of the previous and current callback tokens
//     (/fixture/previous-<host>-inbound and /fixture/hosts.json): whether
//     registry.verifyInbound accepts it, and whether
//     placement.verifyCallback (active revision only) accepts it.
//   outbound <host>
//     Whether the stored outbound password of every revision 1..N decrypts
//     under the current keyring; prints decrypted=<n>/<N>.
//
// This exercises Entryway's stored verifier and keyring, not inbound use by
// the PDS (the reference PDS does not send the token).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadDatabaseConfiguration } from "../../dist/src/config.mjs";
import { readSandboxConfig } from "./sandbox-hosts.mjs";
import { openSandboxDatabase, sandboxRegistry } from "./sandbox-registry.mjs";

const [command, hostId, ...revisions] = process.argv.slice(2);
assert.match(hostId ?? "", /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const config = await readSandboxConfig();
const fixture = config.pds.find((host) => host.id === hostId);
assert.ok(fixture, "UnknownFixtureHost");
const db = await openSandboxDatabase(
  loadDatabaseConfiguration({
    ...process.env,
    STATE_DIRECTORY: process.env.STATE_DIRECTORY ?? "/entryway-data",
  }),
);
try {
  const { registry, placement } = await sandboxRegistry(db, config);
  const host = await registry.readHost(hostId);
  assert.ok(host, "UnknownRegistryHost");
  if (command === "inbound") {
    assert.equal(revisions.length, 2, "InvalidArguments");
    const numbers = revisions.map(Number);
    assert.ok(
      numbers.every((value) => Number.isSafeInteger(value) && value > 0),
    );
    const tokens = {
      previous: (
        await readFile(`/fixture/previous-${hostId}-inbound`, "utf8")
      ).trim(),
      current: fixture.callbackToken,
    };
    const result = { hostId, activeRevision: host.activeRevision };
    for (const [name, token] of Object.entries(tokens))
      for (const revision of numbers) {
        const stored = await registry.verifyInbound(hostId, revision, token);
        const callback = await placement.verifyCallback(
          hostId,
          revision,
          fixture.url,
          token,
        );
        result[`${name}Rev${revision}`] = { stored, callback };
      }
    console.log(JSON.stringify(result));
  } else if (command === "outbound") {
    assert.equal(revisions.length, 0, "InvalidArguments");
    let decrypted = 0;
    for (let revision = 1; revision <= host.revision; revision += 1) {
      try {
        const password = await registry.readOutbound(hostId, revision);
        if (typeof password === "string" && password.length > 0) decrypted += 1;
      } catch {
        // Counted as a failure; the error text is never printed.
      }
    }
    console.log(`decrypted=${decrypted}/${host.revision}`);
    if (decrypted !== host.revision) process.exitCode = 1;
  } else throw new Error("InvalidArguments");
} finally {
  await db.close();
}

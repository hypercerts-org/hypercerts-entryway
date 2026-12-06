// Read-only probe of the live authority's stored host credentials, run in the
// test container (its /config and /fixture mounts are read-only and the
// entryway data volume is at /entryway-data; browser specs open the same
// database the same way). It prints booleans and counts only.
//
//   inbound <host> <revision> <revision> ... [--expect staged|promoted|revoked]
//     The host's revisions in order (the last carries the new token). For each revision and each of the previous and current callback tokens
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
import { inboundMismatches, inboundExpectation } from "./registry-admin.mjs";
import { readSandboxConfig } from "./sandbox-hosts.mjs";
import { openSandboxDatabase, sandboxRegistry } from "./sandbox-registry.mjs";

const [command, hostId, ...rest] = process.argv.slice(2);
// `--expect staged|promoted|revoked` asserts the answers of an inbound rotation.
const flag = rest.indexOf("--expect");
const expectedStage = flag === -1 ? undefined : rest[flag + 1];
const revisions = flag === -1 ? rest : rest.slice(0, flag);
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
    assert.ok(revisions.length >= 2, "InvalidArguments");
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
    // The placement check also compares the caller's public URL with the
    // revision's stored one; that comparison is not under test, so the stored
    // URL of the active revision is passed.
    const { publicUrl } = await registry.readHostRevision(
      hostId,
      host.activeRevision,
    );
    const result = { hostId, activeRevision: host.activeRevision };
    for (const [name, token] of Object.entries(tokens))
      for (const revision of numbers) {
        const stored = await registry.verifyInbound(hostId, revision, token);
        const callback = await placement.verifyCallback(
          hostId,
          revision,
          publicUrl,
          token,
        );
        result[`${name}Rev${revision}`] = { stored, callback };
      }
    console.log(JSON.stringify(result));
    if (expectedStage !== undefined) {
      const wrong = inboundMismatches(
        result,
        inboundExpectation(expectedStage, numbers),
      );
      if (wrong.length > 0) {
        console.error(`inbound ${expectedStage} mismatch: ${wrong.join(" ")}`);
        process.exitCode = 1;
      }
    }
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

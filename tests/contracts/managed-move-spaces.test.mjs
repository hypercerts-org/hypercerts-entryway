import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { P256Keypair } from "@atproto/crypto";
import {
  RepoCommit,
  serializeRecord,
  spaceHostAud,
  writeRepoStar,
  writeSpaceMetaStar,
} from "@atproto/space";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createHostDrainer } from "../../dist/src/features/pds-registry/drain-hosts.js";
import {
  fixture,
  importAccountTo,
  userMove,
} from "../support/migration-fixture.mjs";

const REMOTE_AUTHORITY = "did:plc:remoteauth23456723456723";
const spaceUri = (did, key) =>
  `at:space/${did}/com.atproto.memberspace.space/${key}`;

async function collectBytes(iter) {
  const chunks = [];
  for await (const chunk of iter) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function makeMetaStar(space, writerDid) {
  return collectBytes(
    writeSpaceMetaStar({
      space,
      policy: { $type: "com.atproto.memberspace.defs#policy" },
      policyState: [],
      writers: writerDid
        ? [
            {
              did: writerDid,
              repoRev: "3laaaaaaaaaaa",
              spaceRev: "3laaaaaaaaaab",
              data: new Uint8Array(32).fill(3),
            },
          ]
        : [],
    }),
  );
}

async function makeRepoStar(space, repoDid, blobCid) {
  const record = {
    $type: "app.bsky.feed.post",
    text: `space record in ${space}`,
    ...(blobCid
      ? {
          attachment: {
            $type: "blob",
            ref: CID.parse(blobCid),
            mimeType: "application/octet-stream",
            size: 16,
          },
        }
      : {}),
  };
  const entry = await serializeRecord("app.bsky.feed.post", "rec-1", record);
  const repoCommit = new RepoCommit();
  repoCommit.add(entry.collection, entry.rkey, entry.cid);
  const commit = repoCommit.toCommit({
    space,
    repo: repoDid,
    rev: "3laaaaaaaaaac",
  });
  const bytes = await collectBytes(writeRepoStar(commit, [entry]));
  return {
    bytes,
    data: { $bytes: Buffer.from(commit.data).toString("base64") },
  };
}

async function enableSpacesHosts(f, hostIds = ["pds1", "pds2"]) {
  f.state.kem = f.state.kem ?? {};
  f.state.credentialsKem = f.state.credentialsKem ?? {};
  for (const id of hostIds) {
    const role = id === "pds1" ? "source" : id === "pds2" ? "target" : "third";
    f.state[role].spacesSupported = true;
    const kemKey = (await P256Keypair.create({ exportable: true })).did();
    f.state.kem[id] = { status: 200, body: { kemKey } };
    f.state.credentialsKem[id] = kemKey;
  }
}

async function seedSpace(
  node,
  {
    space,
    isAuthority,
    repoDid,
    withRepo = true,
    withWriters = true,
    blobBytes,
  },
) {
  const blobCids = new Set();
  let blobCid;
  if (blobBytes) {
    blobCid = CID.createV1(0x55, await sha256.digest(blobBytes)).toString();
    blobCids.add(blobCid);
    node.spaceReferences.add(blobCid);
    node.spaceBlobs.set(blobCid, blobBytes);
  }
  const metaStar = isAuthority
    ? await makeMetaStar(space, withWriters ? repoDid : undefined)
    : undefined;
  const repo = withRepo
    ? await makeRepoStar(space, repoDid, blobCid)
    : undefined;
  node.spaces.set(space, {
    space,
    metaStar,
    spaceRev: isAuthority && withWriters ? "3laaaaaaaaaab" : undefined,
    repoStar: repo?.bytes,
    repoRev: repo ? "3laaaaaaaaaac" : undefined,
    data: repo?.data,
    blobCids,
  });
  return { blobCid };
}

test("managed move carries authority + member Spaces, enforces Space blob ordering, and sends post-activation notifyRepoUpdate", async (t) => {
  const f = await fixture(t, {
    thirdHost: true,
    observeCustody: true,
    canonicalGenesisPds: true,
  });
  await enableSpacesHosts(f, ["pds1", "pds2", "pds3"]);
  const authSpace = spaceUri(f.row.did, "auth-space");
  const memberSpace = spaceUri(REMOTE_AUTHORITY, "member-space");
  const spaceBlob = Buffer.from("space-only-blob-bytes");
  const { blobCid } = await seedSpace(f.state.source, {
    space: authSpace,
    isAuthority: true,
    repoDid: f.row.did,
    blobBytes: spaceBlob,
  });
  await seedSpace(f.state.source, {
    space: memberSpace,
    isAuthority: false,
    repoDid: f.row.did,
  });
  f.state.remoteDocuments.set(REMOTE_AUTHORITY, {
    id: REMOTE_AUTHORITY,
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: "https://remote-authority.example",
      },
    ],
  });
  const notifications = [];
  f.spaceNotifyTransport = async (url, init) => {
    notifications.push({
      url,
      auth: init.headers.authorization,
      body: JSON.parse(init.body),
      redirect: init.redirect,
    });
    return new Response(null, { status: 200 });
  };

  const result = await importAccountTo(f, "pds2");
  assert.equal(result.status, "complete");

  const metaIdx = f.state.calls.indexOf(
    "pds2/com.atproto.space.importSpaceMeta",
  );
  const repoIdx = f.state.calls.indexOf("pds2/com.atproto.space.importRepo");
  const lastUploadIdx = f.state.calls.lastIndexOf(
    "pds2/com.atproto.repo.uploadBlob",
  );
  assert.ok(metaIdx > -1 && repoIdx > metaIdx && lastUploadIdx > repoIdx);
  // Authority meta imported once; member Space skipped importSpaceMeta.
  assert.equal(
    f.state.calls.filter((c) => c === "pds2/com.atproto.space.importSpaceMeta")
      .length,
    1,
  );
  assert.equal(
    f.state.calls.filter((c) => c === "pds2/com.atproto.space.importRepo")
      .length,
    2,
  );
  // Space-only blob is absent from public sync store and present in Space store.
  assert.equal(f.state.target.blobs.has(blobCid), false);
  assert.deepEqual(f.state.target.spaceBlobs.get(blobCid), spaceBlob);

  // Post-activation notifyRepoUpdate delivered with serviceAuth JWT & redirect: error.
  assert.equal(notifications.length, 1);
  assert.equal(
    notifications[0].url,
    "https://remote-authority.example/xrpc/com.atproto.space.notifyRepoUpdate",
  );
  assert.equal(
    notifications[0].auth,
    `Bearer service-jwt:${spaceHostAud(REMOTE_AUTHORITY)}:com.atproto.space.notifyRepoUpdate`,
  );
  assert.equal(notifications[0].body.space, memberSpace);
  assert.equal(notifications[0].body.repo, f.row.did);
  assert.equal(notifications[0].redirect, "error");
  assert.deepEqual(f.spaceNotifyWarnings, []);

  // Host reference proof decodes Space steps cleanly; unrelated host pds3 passes retirement check.
  const attempts = await f.db.read("external_operation_attempts");
  assert.equal(
    attempts.some((a) => a.method === "com.atproto.space.notifyRepoUpdate"),
    false,
  );
  assert.ok(
    attempts.some((a) => /^import-space-meta:[0-9a-f]{64}$/.test(a.step)),
  );
  assert.ok(
    attempts.some((a) => /^import-space-repo:[0-9a-f]{64}$/.test(a.step)),
  );
  assert.ok(attempts.some((a) => a.step === `import-space-blob:${blobCid}`));
  await f.db.insert("accounts", {
    did: f.row.did,
    email: f.row.email,
    handle: f.row.handle,
    pds_id: "pds2",
    status: "active",
    sequence: 1,
    data: JSON.stringify({
      did: f.row.did,
      email: f.row.email,
      handle: f.row.handle,
      pdsId: "pds2",
      pdsRevision: 1,
      pdsUrl: "https://pds2.example/",
      status: "active",
    }),
  });
  await f.db.delete("accounts", f.row.did);
  await f.db.delete("revocation", f.row.did);
  await assertNoPdsHostReferences(f.db, "pds3");

  // Injecting a raw colon-containing URI into a step is rejected as unmapped.
  const spaceAttempt = attempts.find((a) =>
    a.step.startsWith("import-space-meta:"),
  );
  await f.db.update(
    "external_operation_attempts",
    { step: `import-space-meta:${authSpace}` },
    eq(f.db.tables.external_operation_attempts.id, spaceAttempt.id),
  );
  await assert.rejects(
    assertNoPdsHostReferences(f.db, "pds3"),
    /PdsEnrollmentReferencesUnmapped/,
  );
});

test("failing or SSRF-blocked remote notifyRepoUpdate logs warning without failing completed move", async (t) => {
  for (const scenario of [
    { name: "HTTP 503", endpoint: "https://remote-down.example", status: 503 },
    { name: "SSRF loopback", endpoint: "https://127.0.0.1", status: 200 },
    {
      name: "SSRF IPv4-mapped IPv6 loopback",
      endpoint: "https://[::ffff:127.0.0.1]",
      status: 200,
    },
    {
      name: "SSRF IPv4-mapped IPv6 link-local",
      endpoint: "https://[::ffff:169.254.169.254]",
      status: 200,
    },
    { name: "non-HTTPS", endpoint: "http://remote-plain.example", status: 200 },
  ]) {
    await t.test(scenario.name, async (sub) => {
      const f = await fixture(sub);
      await enableSpacesHosts(f);
      await seedSpace(f.state.source, {
        space: spaceUri(REMOTE_AUTHORITY, "member-space"),
        isAuthority: false,
        repoDid: f.row.did,
      });
      f.state.remoteDocuments.set(REMOTE_AUTHORITY, {
        id: REMOTE_AUTHORITY,
        service: [{ id: "#atproto_pds", serviceEndpoint: scenario.endpoint }],
      });
      let dialed = 0;
      f.spaceNotifyTransport = async () => {
        dialed += 1;
        return new Response("unavailable", { status: scenario.status });
      };
      const res = await importAccountTo(f, "pds2");
      assert.equal(res.status, "complete");
      assert.equal((await f.accounts.get(f.row.did)).status, "active");
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
      assert.equal(f.spaceNotifyWarnings.length, 1);
      assert.equal(
        f.spaceNotifyWarnings[0].code,
        "SpacesNotifyRepoUpdateFailed",
      );
      assert.equal(
        JSON.stringify(f.spaceNotifyWarnings[0]).includes("service-jwt"),
        false,
      );
      if (scenario.name !== "HTTP 503") assert.equal(dialed, 0);
    });
  }
});

test("member Space hosted on another enrolled managed PDS routes notifyRepoUpdate via registry internalUrl while non-managed private endpoints stay SSRF-blocked", async (t) => {
  const f = await fixture(t, {
    thirdHost: true,
    thirdInternalUrl: "https://pds3.internal/",
  });
  await enableSpacesHosts(f, ["pds1", "pds2", "pds3"]);
  const managedPeerDid = "did:plc:managedpeer2345672345672";
  const privatePeerDid = "did:plc:privatepeer2345672345672";
  const managedSpace = spaceUri(managedPeerDid, "peer-space");
  const blockedSpace = spaceUri(privatePeerDid, "blocked-space");
  await seedSpace(f.state.source, {
    space: managedSpace,
    isAuthority: false,
    repoDid: f.row.did,
  });
  await seedSpace(f.state.source, {
    space: blockedSpace,
    isAuthority: false,
    repoDid: f.row.did,
  });
  f.state.remoteDocuments.set(managedPeerDid, {
    id: managedPeerDid,
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: "https://pds3.example",
      },
    ],
  });
  f.state.remoteDocuments.set(privatePeerDid, {
    id: privatePeerDid,
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: "https://[::ffff:172.16.0.5]",
      },
    ],
  });
  let externalDials = 0;
  f.spaceNotifyTransport = async () => {
    externalDials += 1;
    return new Response(null, { status: 200 });
  };

  const res = await importAccountTo(f, "pds2");
  assert.equal(res.status, "complete");
  assert.equal(externalDials, 0);
  assert.equal(f.state.spaceNotifications.length, 1);
  assert.equal(f.state.spaceNotifications[0].pdsId, "pds3");
  assert.equal(
    f.state.spaceNotifications[0].url,
    "https://pds3.internal/xrpc/com.atproto.space.notifyRepoUpdate",
  );
  assert.equal(
    f.state.spaceNotifications[0].auth,
    `Bearer service-jwt:${spaceHostAud(managedPeerDid)}:com.atproto.space.notifyRepoUpdate`,
  );
  assert.equal(f.state.spaceNotifications[0].body.space, managedSpace);
  assert.equal(f.state.spaceNotifications[0].body.repo, f.row.did);
  assert.equal(f.state.spaceNotifications[0].redirect, "error");
  assert.equal(f.spaceNotifyWarnings.length, 1);
  assert.equal(f.spaceNotifyWarnings[0].code, "SpacesNotifyRepoUpdateFailed");
});

test("empty authority Space copies meta and skips space.getRepo/importRepo", async (t) => {
  const f = await fixture(t);
  await enableSpacesHosts(f);
  await seedSpace(f.state.source, {
    space: spaceUri(f.row.did, "empty-space"),
    isAuthority: true,
    repoDid: f.row.did,
    withRepo: false,
  });
  const res = await importAccountTo(f, "pds2");
  assert.equal(res.status, "complete");
  assert.equal(
    f.state.calls.filter((c) => c === "pds2/com.atproto.space.importSpaceMeta")
      .length,
    1,
  );
  assert.equal(
    f.state.calls.filter((c) => c === "pds1/com.atproto.space.getRepo").length,
    0,
  );
  assert.equal(
    f.state.calls.filter((c) => c === "pds2/com.atproto.space.importRepo")
      .length,
    0,
  );
});

test("empty authority Space without writers returns cleanly to a retained host", async (t) => {
  const f = await fixture(t, { observeCustody: true });
  await enableSpacesHosts(f);
  const space = spaceUri(f.row.did, "empty-zero-writer-space");
  await seedSpace(f.state.source, {
    space,
    isAuthority: true,
    repoDid: f.row.did,
    withRepo: false,
    withWriters: false,
  });
  assert.equal(f.state.source.spaces.get(space).spaceRev, undefined);
  const moved = await importAccountTo(f, "pds2");
  assert.equal(moved.status, "complete");
  assert.equal(f.state.target.spaces.get(space).spaceRev, undefined);

  f.newProof("pds1");
  const returned = await f.migration.importAccount(
    f.actor,
    userMove(f, "pds1"),
  );
  assert.equal(returned.status, "complete");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
});

test("lost responses on import-space-meta, import-space-repo, and import-space-blob recover cleanly via observe", async (t) => {
  for (const faultKey of [
    "pds2/com.atproto.space.importSpaceMeta",
    "pds2/com.atproto.space.importRepo",
    "pds2/com.atproto.repo.uploadBlob",
  ]) {
    await t.test(faultKey, async (sub) => {
      const f = await fixture(sub);
      await enableSpacesHosts(f);
      if (faultKey === "pds2/com.atproto.repo.uploadBlob") {
        f.state.source.blobs.clear();
        f.state.source.references.clear();
      }
      const { blobCid } = await seedSpace(f.state.source, {
        space: spaceUri(f.row.did, "auth-space"),
        isAuthority: true,
        repoDid: f.row.did,
        blobBytes: Buffer.from("recoverable-space-blob"),
      });
      f.state.failures.set(faultKey, true);
      await assert.rejects(importAccountTo(f, "pds2"));
      const callsBeforeObserve = f.state.calls.length;
      await f.recover("observe");
      await f.migration.reconcile(f.row.did);
      if (faultKey === "pds2/com.atproto.repo.uploadBlob") {
        assert.equal(
          f.state.calls
            .slice(callsBeforeObserve)
            .includes("pds2/com.atproto.space.getBlob"),
          true,
        );
        const attempts = await f.db.read("external_operation_attempts");
        assert.equal(
          attempts.some((a) => a.step === `import-space-blob:${blobCid}`),
          true,
        );
      }
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
      assert.equal((await f.accounts.get(f.row.did)).status, "active");
    });
  }
});

test("pre-freeze refusals leave account active, PLC unchanged, and no reservations leaked", async (t) => {
  const assertUntouched = async (f, plcBefore) => {
    assert.equal(f.state.source.active, true);
    assert.equal((await f.accounts.get(f.row.did)).status, "active");
    assert.deepEqual(f.getCurrent(), plcBefore);
    assert.deepEqual(await f.db.list("migration:history"), []);
    assert.deepEqual(await f.db.read("pds_placement_reservations"), []);
  };

  await t.test(
    "SpacesMigrationUnsupported on no-Spaces destination",
    async (sub) => {
      const f = await fixture(sub);
      await enableSpacesHosts(f, ["pds1"]);
      await seedSpace(f.state.source, {
        space: spaceUri(f.row.did, "auth-space"),
        isAuthority: true,
        repoDid: f.row.did,
      });
      const plcBefore = f.getCurrent();
      await assert.rejects(importAccountTo(f, "pds2"), {
        error: "SpacesMigrationUnsupported",
        status: 409,
      });
      await assertUntouched(f, plcBefore);
    },
  );

  await t.test(
    "SpacesMigrationLimitExceeded over migrationMaxSpaces",
    async (sub) => {
      const f = await fixture(sub);
      f.config.migrationMaxSpaces = 1;
      await f.reopen();
      await enableSpacesHosts(f);
      await seedSpace(f.state.source, {
        space: spaceUri(f.row.did, "s1"),
        isAuthority: true,
        repoDid: f.row.did,
      });
      await seedSpace(f.state.source, {
        space: spaceUri(f.row.did, "s2"),
        isAuthority: true,
        repoDid: f.row.did,
      });
      const plcBefore = f.getCurrent();
      await assert.rejects(importAccountTo(f, "pds2"), {
        error: "SpacesMigrationLimitExceeded",
        status: 413,
      });
      await assertUntouched(f, plcBefore);
    },
  );

  await t.test(
    "SpacesRetainedDivergence when retained target holds deleted Space",
    async (sub) => {
      const f = await fixture(sub, { observeCustody: true });
      await enableSpacesHosts(f);
      const space = spaceUri(f.row.did, "deleted-away");
      await seedSpace(f.state.source, {
        space,
        isAuthority: true,
        repoDid: f.row.did,
      });
      await importAccountTo(f, "pds2");
      // Simulate Space deleted on pds2 while still present on retained deactivated pds1.
      f.state.target.spaces.delete(space);
      f.newProof("pds1");
      const plcBefore = f.getCurrent();
      await assert.rejects(
        f.migration.importAccount(f.actor, userMove(f, "pds1")),
        { error: "SpacesRetainedDivergence", status: 409 },
      );
      assert.deepEqual(f.getCurrent(), plcBefore);
      assert.equal((await f.accounts.get(f.row.did)).status, "active");
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    },
  );

  await t.test(
    "MigrationBlobsUnavailable when Space-only blob is missing or taken down",
    async (sub) => {
      for (const mode of ["missing", "taken-down"]) {
        await sub.test(mode, async (caseT) => {
          const f = await fixture(caseT);
          await enableSpacesHosts(f);
          const { blobCid } = await seedSpace(f.state.source, {
            space: spaceUri(f.row.did, "auth-space"),
            isAuthority: true,
            repoDid: f.row.did,
            blobBytes: Buffer.from(`space-blob-${mode}`),
          });
          if (mode === "missing") f.state.source.spaceBlobs.delete(blobCid);
          else f.state.takenDownBlobs.add(blobCid);
          const plcBefore = f.getCurrent();
          await assert.rejects(importAccountTo(f, "pds2"), {
            error: "MigrationBlobsUnavailable",
            status: 409,
          });
          assert.equal(
            f.state.calls.includes("pds1/com.atproto.space.getBlob"),
            false,
          );
          await assertUntouched(f, plcBefore);
        });
      }
    },
  );
});

test("host drain records uncarriable Spaces as non-retryable blocker while sibling accounts drain", async (t) => {
  const f = await fixture(t);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const blockedDid = f.row.did;
  const eligibleDid = "did:plc:eligible2345672345672345";
  for (const [idx, [did, handle, email]] of [
    [blockedDid, f.row.handle, f.row.email],
    [eligibleDid, "eligible.entryway.atmosbox.test", "eligible@example.com"],
  ].entries()) {
    await f.db.insert("accounts", {
      did,
      email,
      handle,
      pds_id: "pds1",
      status: "active",
      sequence: idx + 1,
      data: JSON.stringify({
        did,
        email,
        handle,
        pdsId: "pds1",
        pdsRevision: f.row.pdsRevision,
        pdsUrl: f.row.pdsUrl,
        status: "active",
      }),
    });
  }
  const moveCalls = new Map();
  const transfers = new Map();

  await f.registryLifecycle.transition("pds1", "drain", 1, 1, "test-drain");
  await drains.start("pds1", {
    revision: 1,
    expectedLifecycleVersion: 2,
    commandKey: "drain-spaces-1",
    targetHostId: "pds2",
  });
  const pass = createHostDrainer({
    hosts: async () => [{ hostId: "pds1" }],
    drains,
    sourceReadable: async () => true,
    destinationEligible: async () => true,
    abandon: async () => {},
    transferStatus: async (id) => transfers.get(id) ?? null,
    move: async ({ did, transferId }) => {
      moveCalls.set(did, (moveCalls.get(did) ?? 0) + 1);
      if (did === blockedDid) {
        const err = new Error("destination lacks Spaces");
        err.error = "SpacesMigrationUnsupported";
        throw err;
      }
      transfers.set(transferId, {
        phase: "complete",
        lastError: null,
        abandoned: false,
      });
      return { did, transferId, pdsId: "pds2", status: "complete" };
    },
  });

  await pass();
  await pass();
  await pass();
  const afterPasses = await drains.read("pds1");
  assert.equal(afterPasses.state, "active");
  assert.equal(afterPasses.counts.complete, 1);
  assert.equal(
    afterPasses.errors.some(
      (e) =>
        e.did === blockedDid && e.errorCode === "SpacesMigrationUnsupported",
    ),
    true,
  );
  assert.equal(moveCalls.get(blockedDid), 1);
  assert.equal(moveCalls.get(eligibleDid), 1);

  await drains.cancel("pds1", afterPasses.id, afterPasses.version);
  const cancelled = await drains.read("pds1");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.counts.cancelled, 1);
});

test("host drain releases Space-blocked account once deleted from source host and completes", async (t) => {
  const f = await fixture(t);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const blockedDid = f.row.did;
  await f.db.insert("accounts", {
    did: blockedDid,
    email: f.row.email,
    handle: f.row.handle,
    pds_id: "pds1",
    status: "active",
    sequence: 1,
    data: JSON.stringify({
      did: blockedDid,
      email: f.row.email,
      handle: f.row.handle,
      pdsId: "pds1",
      pdsRevision: f.row.pdsRevision,
      pdsUrl: f.row.pdsUrl,
      status: "active",
    }),
  });
  let moveCalls = 0;

  await f.registryLifecycle.transition("pds1", "drain", 1, 1, "test-drain");
  await drains.start("pds1", {
    revision: 1,
    expectedLifecycleVersion: 2,
    commandKey: "drain-spaces-release-1",
    targetHostId: "pds2",
  });
  const pass = createHostDrainer({
    hosts: async () => [{ hostId: "pds1" }],
    drains,
    sourceReadable: async () => true,
    destinationEligible: async () => true,
    abandon: async () => {},
    transferStatus: async () => null,
    move: async () => {
      moveCalls += 1;
      const err = new Error("destination lacks Spaces");
      err.error = "SpacesMigrationUnsupported";
      throw err;
    },
  });

  await pass();
  await pass();
  const blocked = await drains.read("pds1");
  assert.equal(blocked.state, "active");
  assert.equal(moveCalls, 1);

  await f.db.update(
    "accounts",
    { status: "deleted" },
    eq(f.db.tables.accounts.did, blockedDid),
  );
  await pass();
  const completed = await drains.read("pds1");
  assert.equal(completed.state, "complete");
  assert.equal(completed.counts.cancelled, 1);
  assert.equal(moveCalls, 1);
});

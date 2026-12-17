import {
  Repo,
  MemoryBlockstore,
  blocksToCarFile,
  readCarWithRoot,
  verifyCommitSig,
} from "@atproto/repo";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, jwtVerify } from "jose";
import * as plc from "@did-plc/lib";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { eq } from "drizzle-orm";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { testDatabaseConfiguration } from "./database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { seedRegistry } from "./registry-fixture.mjs";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";
import { readCustodyObservation } from "../../dist/src/plc/observations.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { readCurrentDepartureHold } from "../../dist/src/database/drizzle/account-departure.js";
import { createAccountMigration } from "../../dist/src/features/pds-migration/move-between-pds.mjs";

export async function fixture(
  t,
  {
    interruptCompletion = false,
    drainAfterReserve = false,
    drainAfterProbe = false,
    drainAfterHint = false,
    initialExtraRecord = false,
    thirdHost = false,
    drainAdmission = true,
    observeCustody = false,
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-migration-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "state.sqlite"),
  );
  const open = async () => openDatabase(configuration);
  let db = await open();
  const peer = db.backend === "postgresql" ? await open() : null;
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const sourceKey = await Secp256k1Keypair.create({ exportable: true });
  const targetKey = await Secp256k1Keypair.create({ exportable: true });
  const { privateKey, publicKey } = await generateKeyPair("ES256K", {
    extractable: true,
  });
  const hosts = [
    {
      id: "pds1",
      did: "did:web:pds1.example",
      url: "https://pds1.example/",
      internalUrl: "https://pds1.example/",
      adminPassword: randomBytes(16).toString("hex"),
    },
    {
      id: "pds2",
      did: "did:web:pds2.example",
      url: "https://pds2.example/",
      internalUrl: "https://pds2.example/",
      adminPassword: randomBytes(16).toString("hex"),
    },
  ];
  const thirdKey = await Secp256k1Keypair.create({ exportable: true });
  if (thirdHost)
    hosts.push({
      id: "pds3",
      did: "did:web:pds3.example",
      url: "https://pds3.example/",
      internalUrl: "https://pds3.example/",
      adminPassword: randomBytes(16).toString("hex"),
    });
  const config = {
    issuer: "https://entryway.atmosbox.test",
    plcUrl: "https://plc.example",
    jwtJwk: { ...(await exportJWK(privateKey)), alg: "ES256K" },
  };
  const registryVerifier = {
    targets: new Map([
      ["https://pds1.example", ["127.0.0.1"]],
      ["https://pds2.example", ["127.0.0.1"]],
      ...(thirdHost ? [["https://pds3.example", ["127.0.0.1"]]] : []),
    ]),
    ca: Buffer.from("fixture"),
  };
  const registryPolicy = (revision) =>
    pdsVerifierPolicy(revision, registryVerifier);
  const seeded = await seedRegistry(db, hosts, {
    verifier: registryVerifier,
    policy: registryPolicy,
  });
  const registryLifecycle = seeded.lifecycle;
  const registryClient = seeded.registry;
  const registryChecks = seeded.checks;
  const registeredPlacement = (connection) => {
    const placement = seeded.placement(connection);
    if (drainAfterHint) {
      const preflight = placement.preflight;
      placement.preflight = async (...args) => {
        const result = await preflight(...args);
        await registryLifecycle.transition(
          "pds2",
          "drain",
          1,
          1,
          "drain-after-hint",
        );
        drainAfterHint = false;
        placement.preflight = preflight;
        return result;
      };
    }
    if (drainAfterReserve) {
      const reserve = placement.reserve;
      placement.reserve = async (...args) => {
        const saved = await reserve(...args);
        await registryLifecycle.transition(
          "pds2",
          "drain",
          1,
          1,
          "drain-after-reserve",
        );
        drainAfterReserve = false;
        return saved;
      };
    }
    return placement;
  };
  const genesis = await plc.createOp({
    signingKey: sourceKey.did(),
    rotationKeys: [rotation.did()],
    handle: "alice.entryway.atmosbox.test",
    pds: hosts[0].url,
    signer: rotation,
  });
  let currentOp = genesis.op;
  const audit = [genesis.op];
  const row = {
    did: genesis.did,
    handle: "alice.entryway.atmosbox.test",
    email: "alice@example.com",
    pdsId: "pds1",
    pdsRevision: (await registryClient.readHost("pds1")).activeRevision,
    pdsUrl: hosts[0].url,
    status: "active",
  };
  await db.set("accounts", row.did, row);
  const newOwnership = () => {
    const store = createOperationOwnershipStore(db);
    return createOperationOwnership({
      store: {
        ...store,
        async checkpoint(claim, input) {
          if (interruptCompletion && input.phase === "complete") {
            interruptCompletion = false;
            throw new Error("Interrupted after migration local completion");
          }
          return store.checkpoint(claim, input);
        },
      },
    });
  };
  let ownership = newOwnership();
  const accounts = {
    get ownership() {
      return ownership;
    },
    serialized: (did, perform, intent) =>
      ownership.accountStep(did, intent, perform),
    get: async (did) => await db.get("accounts", did),
    save: async (value) => await db.set("accounts", value.did, value),
    readCurrentDepartureHold: (did) => readCurrentDepartureHold(db, did),
    plcSigner: await Secp256k1MigrationPlcSigner.fromHex(
      Buffer.from(await rotation.export()).toString("hex"),
    ),
    plcClient: {
      url: config.plcUrl,
      getLastOp: async () => currentOp,
      getAuditableLog: async () =>
        Promise.all(
          audit.map(async (operation) => ({
            did: row.did,
            operation,
            cid: String(await cidForCbor(operation)),
            nullified: false,
            createdAt: new Date().toISOString(),
          })),
        ),
      sendOperation: async (_did, op) => {
        currentOp = op;
        audit.push(op);
      },
    },
  };
  // The product's accounts observe the directory's custody before a move signs
  // (`src/compose-accounts.mjs`). A test that asks for it gets that here.
  if (observeCustody)
    accounts.observeCustody = async (did) => {
      const observation = await readCustodyObservation(
        accounts.plcClient,
        did,
        ownership.currentClaim.operationId,
      );
      await db.transact(async () => {
        await createCustodyInventoryStorage(db).recordObservation(observation);
        await db.delete("custody:refresh-pending", did);
      });
      return observation;
    };
  let proofUsed = false;
  let proofTarget = "pds2";
  const security = {
    summary(actor) {
      assert.equal(actor.did, row.did);
      return {};
    },
    requestMigrationProof() {
      return {};
    },
    confirmMigrationProof(actor, { token, pdsId }) {
      if (
        proofUsed ||
        token !== "migration-proof" ||
        actor.did !== row.did ||
        pdsId !== proofTarget
      )
        throw new Error("InvalidToken");
      proofUsed = true;
      return { operationId: crypto.randomUUID() };
    },
    async revokeAccount(did) {
      await db.set(
        "revocation",
        did,
        ((await db.get("revocation", did)) ?? 0) + 1,
      );
    },
  };
  const blob = Buffer.from("fixture blob bytes");
  const blobCid = CID.createV1(0x55, await sha256.digest(blob)).toString();
  const sourceStorage = new MemoryBlockstore();
  const sourceRepo = await Repo.create(sourceStorage, row.did, sourceKey, [
    {
      action: "create",
      collection: "app.bsky.feed.post",
      rkey: "snapshot-record",
      record: {
        $type: "app.bsky.feed.post",
        text: "saved migration content",
        attachment: {
          $type: "blob",
          ref: CID.parse(blobCid),
          mimeType: "text/plain",
          size: blob.length,
        },
        createdAt: "2026-10-06T00:00:00Z",
      },
    },
    ...(initialExtraRecord
      ? [
          {
            action: "create",
            collection: "app.bsky.feed.post",
            rkey: "deleted-away",
            record: {
              $type: "app.bsky.feed.post",
              text: "deleted after departure",
              createdAt: "2026-10-06T00:00:00Z",
            },
          },
        ]
      : []),
  ]);
  let car = Buffer.from(
    await blocksToCarFile(sourceRepo.cid, sourceStorage.blocks),
  );
  let targetStorage = new MemoryBlockstore();
  let targetRepo = await Repo.create(targetStorage, row.did, targetKey);
  let thirdStorage = new MemoryBlockstore();
  let thirdRepo = await Repo.create(thirdStorage, row.did, thirdKey);
  const state = {
    source: {
      exists: true,
      active: true,
      imported: true,
      blob: true,
      blobs: new Map([[blobCid, blob]]),
      references: new Set([blobCid]),
      commit: sourceRepo.cid.toString(),
    },
    target: {
      exists: false,
      active: false,
      imported: false,
      blob: false,
      blobs: new Map(),
      references: new Set(),
      commit: targetRepo.cid.toString(),
    },
    third: {
      exists: false,
      active: false,
      imported: false,
      blob: false,
      blobs: new Map(),
      references: new Set(),
      commit: thirdRepo.cid.toString(),
    },
    failures: new Map(),
    calls: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const pds = hosts.find((p) => new URL(p.internalUrl).host === url.host);
    assert.ok(pds, "No request may leave the configured PDS allowlist");
    const node =
      pds.id === "pds1"
        ? state.source
        : pds.id === "pds2"
          ? state.target
          : state.third;
    const method = url.pathname.split("/").at(-1);
    state.calls.push(`${pds.id}/${method}`);
    const authorization = init.headers?.authorization;
    if (authorization?.startsWith("Bearer ")) {
      const { payload, protectedHeader } = await jwtVerify(
        authorization.slice(7),
        publicKey,
        {
          audience: pds.did,
          issuer: config.issuer,
        },
      );
      assert.equal(payload.sub, row.did);
      assert.equal(payload.scope, "com.atproto.access");
      assert.equal(protectedHeader.typ, "at+jwt");
      assert.ok(payload.exp - payload.iat <= 60);
    }
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    let result = {};
    if (method === "com.atproto.server.reserveSigningKey")
      result = {
        signingKey: pds.id === "pds3" ? thirdKey.did() : targetKey.did(),
      };
    else if (method === "com.atproto.server.reserveKemKey") {
      // 0.5.36-like hosts have no such method; a test sets `state.kem` for a
      // 0.6.0-like destination or a failing reply.
      const reply = state.kem?.[pds.id] ?? {
        status: 400,
        body: {
          error: "InvalidRequest",
          message: "No service configured for com.atproto.server.reserveKemKey",
        },
      };
      return Response.json(reply.body, { status: reply.status ?? 200 });
    } else if (method === "com.atproto.admin.updateSubjectStatus") {
      assert.equal(
        authorization,
        `Basic ${Buffer.from(`admin:${pds.adminPassword}`).toString("base64")}`,
      );
      assert.ok(node.exists);
      node.active = !body.deactivated.applied;
      if (pds.id === "pds1" && state.failures.get("source-freeze-noop"))
        node.active = true;
      if (pds.id === "pds1" && state.target.active) {
        if (state.failures.get("retained-source-active")) node.active = true;
        if (state.failures.get("retained-source-changed"))
          node.commit = "unexpected-retained-commit";
        if (state.failures.get("target-changed-after-verification"))
          state.target.commit = "foreign-target-head";
        if (state.failures.get("plc-changed-after-verification"))
          currentOp = await accounts.plcSigner.signManagedMove(
            currentOp,
            { repositoryKey: sourceKey.did(), kemKey: undefined },
            hosts[0].url,
            async () => {},
          );
      }
    } else if (method === "com.atproto.admin.getAccountInfo") {
      if (pds.id === "pds1" && state.failures.get("drain-return-probe")) {
        state.failures.delete("drain-return-probe");
        await registryLifecycle.transition(
          "pds1",
          "drain",
          1,
          1,
          "drain-return-probe",
        );
      }
      if (pds.id === "pds2") {
        const attempts = await db.read("external_operation_attempts");
        state.probeMarkedBeforeRequest = attempts.some(
          (attempt) =>
            attempt.step === "probe-target" && attempt.state === "dispatched",
        );
        if (state.failures.get("probe-loss")) {
          state.failures.delete("probe-loss");
          throw new Error("fixture response lost");
        }
        if (drainAfterProbe) {
          await registryLifecycle.transition(
            "pds2",
            "drain",
            1,
            1,
            "drain-after-probe",
          );
          drainAfterProbe = false;
        }
      }
      if (!node.exists)
        return Response.json({ error: "NotFound" }, { status: 400 });
      result = { did: row.did, handle: row.handle };
    } else if (method === "com.atproto.server.checkAccountStatus") {
      if (
        pds.id === "pds1" &&
        state.failures.get("pause-before-return-activation")
      ) {
        const saved = await db.get(
          "migration:operations",
          `migrate:${row.did}`,
        );
        if (saved?.retainedPublicationCid && saved.phase === "blobs-imported") {
          state.failures.delete("pause-before-return-activation");
          throw Error("restart before return activation");
        }
      }
      if (
        pds.id === "pds1" &&
        state.failures.get("foreign-plc-before-activation")
      ) {
        state.failures.delete("foreign-plc-before-activation");
        currentOp = await accounts.plcSigner.signManagedMove(
          currentOp,
          { repositoryKey: targetKey.did(), kemKey: undefined },
          hosts[1].url,
          async () => {},
        );
      }
      if (
        pds.id === "pds1" &&
        state.failures.get("qualification-status-count") !== undefined
      )
        state.failures.set(
          "qualification-status-count",
          state.failures.get("qualification-status-count") + 1,
        );
      if (
        pds.id === "pds1" &&
        state.failures.get("expire-blob-lease") &&
        state.failures.get("qualification-status-count") === 3
      )
        await db.update(
          "authority_operations",
          { lease_expires_at: 0 },
          eq(
            db.tables.authority_operations.id,
            accounts.ownership.currentClaim.operationId,
          ),
        );
      if (!node.exists)
        return Response.json({ error: "AccountNotFound" }, { status: 404 });
      result = {
        activated:
          node.active ||
          (pds.id === "pds1" &&
            state.failures.get("qualification-status-count") === 2 &&
            state.failures.get("disqualify-blob")),
        validDid:
          currentOp.services.atproto_pds.endpoint === new URL(pds.url).origin,
        indexedRecords: node.imported ? 1 : 0,
        expectedBlobs: node.references.size,
        importedBlobs: node.blobs.size,
        repoCommit: node.commit,
      };
      const lateStatuses = state.failures.get("late-incomplete-statuses");
      if (pds.id === "pds1" && lateStatuses) {
        const saved = await db.get(
          "migration:operations",
          `migrate:${row.did}`,
        );
        if (saved?.retainedPublicationCid && saved.phase === "blobs-imported") {
          if (lateStatuses.length > 0) result.importedBlobs = 0;
          lateStatuses.push({ ...result });
        }
      }
    } else if (method === "com.atproto.identity.getRecommendedDidCredentials") {
      result = {
        verificationMethods: {
          atproto:
            pds.id === "pds1"
              ? sourceKey.did()
              : pds.id === "pds2"
                ? targetKey.did()
                : thirdKey.did(),
          // A host whose account holds a KEM key names it, as a 0.6.0 PDS does.
          ...(state.credentialsKem?.[pds.id]
            ? { atproto_kem: state.credentialsKem[pds.id] }
            : {}),
        },
      };
    } else if (method === "com.atproto.sync.getRepo") {
      return new Response(
        pds.id === "pds1"
          ? car
          : pds.id === "pds2"
            ? await blocksToCarFile(targetRepo.cid, targetStorage.blocks)
            : await blocksToCarFile(thirdRepo.cid, thirdStorage.blocks),
        {
          headers: { "content-type": "application/vnd.ipld.car" },
        },
      );
    } else if (method === "com.atproto.sync.listBlobs") {
      const cids = [...node.references];
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      result = {
        cids: cids.slice(offset, offset + 1),
        ...(offset + 1 < cids.length ? { cursor: String(offset + 1) } : {}),
      };
    } else if (method === "com.atproto.sync.getBlob") {
      const bytes = node.blobs.get(url.searchParams.get("cid"));
      if (
        pds.id === "pds1" &&
        !bytes &&
        state.failures.get("watch-qualification")
      )
        state.failures.set("qualification-status-count", 0);
      if (!bytes) {
        if (state.failures.get("blob-unrelated-error"))
          return Response.json(
            { error: "InvalidRequest", message: "Other failure" },
            { status: 400 },
          );
        return Response.json(
          { error: "InvalidRequest", message: "Blob not found" },
          { status: 400 },
        );
      }
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    } else if (method === "com.atproto.server.createAccount") {
      assert.equal(node.exists, false);
      await plc.assureValidSig([rotation.did()], body.plcOp);
      assert.equal(body.plcOp.prev, (await cidForCbor(currentOp)).toString());
      const persisted = await db.get(
        "migration:operations",
        `migrate:${row.did}`,
      );
      assert.deepEqual(
        persisted.plcOp,
        body.plcOp,
        "Signed operation must be durable before PLC publication",
      );
      currentOp = body.plcOp;
      audit.push(body.plcOp);
      if (state.failures.get("target-create-after-plc")) {
        state.failures.delete("target-create-after-plc");
        throw new Error(
          "Simulated failure after PLC commit before account record",
        );
      }
      node.exists = true;
      node.active = true;
    } else if (method === "com.atproto.repo.importRepo") {
      assert.equal(node.active, false);
      node.imported = true;
      const imported = Buffer.from(init.body);
      const parsed = await readCarWithRoot(imported);
      if (pds.id === "pds1") {
        car = imported;
      } else if (pds.id === "pds2") {
        assert.deepEqual(imported, car);
        targetStorage = new MemoryBlockstore(parsed.blocks);
        targetRepo = await Repo.load(targetStorage, parsed.root);
      } else {
        thirdStorage = new MemoryBlockstore(parsed.blocks);
        thirdRepo = await Repo.load(thirdStorage, parsed.root);
      }
      const currentSource =
        pds.id === "pds3"
          ? state.target
          : pds.id === "pds2"
            ? state.source
            : currentOp.services.atproto_pds.endpoint ===
                  new URL(hosts[2]?.url ?? hosts[1].url).origin && thirdHost
              ? state.third
              : state.target;
      node.references = new Set(currentSource.references);
      node.commit = String(parsed.root);
      if (pds.id === "pds1" && state.failures.get("change-return-history")) {
        state.failures.delete("change-return-history");
        const saved = await db.get(
          "migration:operations",
          `migrate:${row.did}`,
        );
        const prior = await db.get(
          "migration:history",
          saved.returnIntent.priorOperationId,
        );
        const successor = {
          ...prior,
          id: crypto.randomUUID(),
          completedAt: new Date(
            Date.parse(prior.completedAt) + 1000,
          ).toISOString(),
        };
        await db.set("migration:history", successor.id, successor);
      }
      if (pds.id === "pds1" && state.failures.get("watch-qualification"))
        state.failures.set("qualification-status-count", 0);
    } else if (method === "com.atproto.repo.uploadBlob") {
      const bytes = Buffer.from(init.body);
      const uploadedCid = CID.createV1(
        0x55,
        await sha256.digest(bytes),
      ).toString();
      if (!state.failures.get("drop-blob-upload"))
        node.blobs.set(uploadedCid, bytes);
      node.blob = true;
      if (state.failures.get("source-active-after-import"))
        state.source.active = true;
      if (state.failures.get("source-changed-after-import"))
        state.source.commit = "foreign-head";
      result = { blob: { ref: { $link: uploadedCid } } };
    } else if (method === "com.atproto.repo.applyWrites") {
      assert.deepEqual(body.writes, []);
      assert.ok(node.active && node.imported && node.blob);
      if (state.failures.get("before-empty-write")) {
        state.failures.delete("before-empty-write");
        throw new Error("Simulated empty write before dispatch completion");
      }
      if (state.failures.get("same-count-during-empty-write")) {
        state.failures.delete("same-count-during-empty-write");
        targetRepo = await targetRepo.applyWrites(
          [
            {
              action: "update",
              collection: "app.bsky.feed.post",
              rkey: "snapshot-record",
              record: {
                $type: "app.bsky.feed.post",
                text: "concurrent different content",
                createdAt: "2026-10-06T00:00:00Z",
              },
            },
          ],
          targetKey,
        );
        node.commit = targetRepo.cid.toString();
      }
      if (pds.id === "pds1") {
        const parsed = await readCarWithRoot(car);
        const storage = new MemoryBlockstore(parsed.blocks);
        let repo = await Repo.load(storage, parsed.root);
        if (body.swapCommit !== String(repo.cid))
          return Response.json({ error: "InvalidSwap" }, { status: 400 });
        repo = await repo.applyWrites([], sourceKey);
        car = Buffer.from(await blocksToCarFile(repo.cid, storage.blocks));
        node.commit = String(repo.cid);
      } else if (pds.id === "pds3") {
        if (body.swapCommit !== thirdRepo.cid.toString())
          return Response.json({ error: "InvalidSwap" }, { status: 400 });
        thirdRepo = await thirdRepo.applyWrites([], thirdKey);
        node.commit = thirdRepo.cid.toString();
      } else {
        if (body.swapCommit !== targetRepo.cid.toString())
          return Response.json({ error: "InvalidSwap" }, { status: 400 });
        if (!state.failures.get("empty-write-noop")) {
          targetRepo = await targetRepo.applyWrites([], targetKey);
          node.commit = targetRepo.cid.toString();
        }
      }
    } else throw new Error(`Unexpected request ${method}`);
    const key = `${pds.id}/${method}`;
    if (state.failures.get(key)) {
      state.failures.delete(key);
      throw new Error("Simulated connection loss after upstream commit");
    }
    return Response.json(result);
  };
  const f = {
    db,
    accounts,
    row,
    config,
    hosts,
    state,
    security,
    rotation,
    sourceKey,
    targetKey,
    thirdKey,
    registryLifecycle,
    registryClient,
    /** A second connection, on PostgreSQL only, for a worker that races the
     * move; null on SQLite. */
    peer,
    /** The drain store's answer to a new drain move's admission, as the app
     * wires the store's `assertAdmitted`. Admits until a test replaces it. */
    authorizeDrainMove: async () => {},
    async supersedePolicy(hostId) {
      registryVerifier.targets.set(`https://${hostId}.example`, ["127.0.0.2"]);
      const revision = await registryClient.readHostRevision(hostId, 1);
      await registryChecks.transitionPolicy(
        hostId,
        1,
        1,
        registryPolicy(revision),
      );
    },
    actor: { did: row.did, kind: "legacy", authenticatedAt: new Date() },
    getCurrent: () => currentOp,
    setCurrent: (op) => {
      currentOp = op;
    },
    getProofUsed: () => proofUsed,
    newProof: (pdsId) => {
      proofUsed = false;
      proofTarget = pdsId;
    },
    async editThirdRepository() {
      const bytes = Buffer.from("blob added only on C");
      const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
      state.third.blobs.set(cid, bytes);
      state.third.references = new Set([cid]);
      thirdRepo = await thirdRepo.applyWrites(
        [
          {
            action: "update",
            collection: "app.bsky.feed.post",
            rkey: "snapshot-record",
            record: {
              $type: "app.bsky.feed.post",
              text: "edited on C",
              createdAt: "2026-10-06T00:00:00Z",
            },
          },
          {
            action: "delete",
            collection: "app.bsky.feed.post",
            rkey: "deleted-away",
          },
          {
            action: "create",
            collection: "app.bsky.feed.post",
            rkey: "blob-on-c",
            record: {
              $type: "app.bsky.feed.post",
              text: "added on C",
              createdAt: "2026-10-06T00:00:00Z",
              attachment: {
                $type: "blob",
                ref: CID.parse(cid),
                mimeType: "text/plain",
                size: bytes.length,
              },
            },
          },
        ],
        thirdKey,
      );
      state.third.commit = String(thirdRepo.cid);
      return {
        cid,
        bytes,
        car: await blocksToCarFile(thirdRepo.cid, thirdStorage.blocks),
      };
    },
    async addTargetBlob() {
      const bytes = Buffer.from("blob added only on B");
      const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
      state.target.blobs.set(cid, bytes);
      state.target.references.add(cid);
      targetRepo = await targetRepo.applyWrites(
        [
          {
            action: "create",
            collection: "app.bsky.feed.post",
            rkey: "blob-on-b",
            record: {
              $type: "app.bsky.feed.post",
              text: "blob on B",
              createdAt: "2026-10-06T00:00:00Z",
              attachment: {
                $type: "blob",
                ref: CID.parse(cid),
                mimeType: "text/plain",
                size: bytes.length,
              },
            },
          },
        ],
        targetKey,
      );
      state.target.commit = String(targetRepo.cid);
      return { cid, bytes };
    },
    async changeTargetRecord() {
      targetRepo = await targetRepo.applyWrites(
        [
          {
            action: "update",
            collection: "app.bsky.feed.post",
            rkey: "snapshot-record",
            record: {
              $type: "app.bsky.feed.post",
              text: "modified",
              createdAt: "2026-10-06T00:00:00Z",
            },
          },
        ],
        targetKey,
      );
      state.target.commit = String(targetRepo.cid);
    },
    async addTargetRecord() {
      targetRepo = await targetRepo.applyWrites(
        [
          {
            action: "create",
            collection: "app.bsky.feed.post",
            rkey: "added-on-b",
            record: {
              $type: "app.bsky.feed.post",
              text: "added on B",
              createdAt: "2026-10-06T00:00:00Z",
            },
          },
        ],
        targetKey,
      );
      state.target.commit = targetRepo.cid.toString();
    },
    async deleteTargetRecord() {
      targetRepo = await targetRepo.applyWrites(
        [
          {
            action: "delete",
            collection: "app.bsky.feed.post",
            rkey: "deleted-away",
          },
        ],
        targetKey,
      );
      state.target.commit = String(targetRepo.cid);
    },
    targetSignatureValid: () =>
      verifyCommitSig(targetRepo.commit, targetKey.did()),
    async replaceRetainedRecord() {
      const parsed = await readCarWithRoot(car);
      const storage = new MemoryBlockstore(parsed.blocks);
      const repo = await (
        await Repo.load(storage, parsed.root)
      ).applyWrites(
        [
          {
            action: "update",
            collection: "app.bsky.feed.post",
            rkey: "snapshot-record",
            record: {
              $type: "app.bsky.feed.post",
              text: "replacement",
              createdAt: "2026-10-06T00:00:00Z",
            },
          },
        ],
        targetKey,
      );
      car = Buffer.from(await blocksToCarFile(repo.cid, storage.blocks));
      state.source.commit = String(repo.cid);
    },
    async retainedRepo() {
      const parsed = await readCarWithRoot(car);
      return Repo.load(new MemoryBlockstore(parsed.blocks), parsed.root);
    },
    async recover(action = "observe") {
      const pending = await ownership.pendingExternal(row.did);
      assert.ok(pending, "a durable uncertain attempt must remain admitted");
      await ownership.approveRecovery({
        operationId: pending.operationId,
        externalAttemptId: pending.id,
        executionAttemptId: pending.executionAttemptId,
        target: pending.target,
        action,
        dispatcherIsolationReference: "fixture:completed-request",
        upstreamDrainReference: "fixture:no-outstanding-callback",
      });
    },
  };
  /** The move over one connection, its account operations running under
   * `accountOwnership`: the fixture's own, or another worker's over the second
   * connection. */
  const build = async (connection, accountOwnership) => {
    const custody = createCustodyInventoryStorage(connection);
    const transfers = createActiveDidTransferStore(connection);
    return createAccountMigration({
      custody: {
        ...custody,
        async recordObservation(observation) {
          await custody.recordObservation(observation);
          if (state.failures.get("custody-after-write"))
            throw Error("custody commit fault");
        },
      },
      transfers: {
        ...transfers,
        async release(owner) {
          if (state.failures.get("return-release")) return false;
          return transfers.release(owner);
        },
      },
      db: connection,
      config,
      accounts:
        accountOwnership === ownership
          ? accounts
          : {
              ...accounts,
              ownership: accountOwnership,
              serialized: (did, perform, intent) =>
                accountOwnership.accountStep(did, intent, perform),
              get: (did) => connection.get("accounts", did),
              save: (value) => connection.set("accounts", value.did, value),
              readCurrentDepartureHold: (did) =>
                readCurrentDepartureHold(connection, did),
            },
      security,
      placement: registeredPlacement(connection),
      registryTransport: (url, options) => fetch(url, options),
      registryVerifier,
      legacy: {},
      // Without it no drain move is admitted: the `drainAdmission` option.
      ...(drainAdmission
        ? { authorizeDrainMove: (input) => f.authorizeDrainMove(input) }
        : {}),
    });
  };
  const boot = async () => {
    f.db = db;
    f.migration = await build(db, ownership);
  };
  f.build = build;
  f.reopen = async () => {
    await db.close();
    db = await open();
    ownership = newOwnership();
    await boot();
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    if (peer) await peer.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await boot();
  return f;
}

// Operator-authorized (host drain) managed move.
export const drainMove = (f, overrides = {}) => ({
  did: f.row.did,
  sourcePdsId: "pds1",
  targetPdsId: "pds2",
  transferId: "transfer-1",
  drainId: "drain-1",
  ...overrides,
});

export const userMove = (f) => ({
  did: f.row.did,
  pdsId: "pds2",
  token: "migration-proof",
});

export const effects = async (f) =>
  JSON.stringify({
    calls: f.state.calls,
    account: await f.db.get("accounts", f.row.did),
    operations: await f.db.list("migration:operations"),
    history: await f.db.list("migration:history"),
    reservations: await f.db.read("pds_placement_reservations"),
    transfers: await f.db.read("active_did_transfers"),
    attempts: await f.db.read("external_operation_attempts"),
  });

export const completedDrainMove = (f, transferId = "transfer-1") => ({
  did: f.row.did,
  transferId,
  pdsId: "pds2",
  status: "complete",
});

export const countSigns = (f) => {
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  const counter = { signs: 0 };
  signer.signManagedMove = (...args) => {
    counter.signs++;
    return original(...args);
  };
  return counter;
};

export const createAccountCalls = (f) =>
  f.state.calls.filter(
    (call) => call === "pds2/com.atproto.server.createAccount",
  ).length;

export const destinationRefusal = {
  error: "PdsLifecycleIneligible",
  status: 409,
  message: "The destination cannot accept a new migration",
};

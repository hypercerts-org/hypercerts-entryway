import {
  Repo,
  MemoryBlockstore,
  blocksToCarFile,
  readCarWithRoot,
  verifyCommitSig,
  verifyRepoCar,
} from "@atproto/repo";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportJWK, generateKeyPair, jwtVerify } from "jose";
import * as plc from "@did-plc/lib";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { eq } from "drizzle-orm";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";
import { readCustodyObservation } from "../../dist/src/plc/observations.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { readCurrentDepartureHold } from "../../dist/src/database/drizzle/account-departure.js";
import { createAccountMigration } from "../../dist/src/features/pds-migration/move-between-pds.mjs";
import { publishRetainedReturn } from "../../dist/src/features/pds-migration/publish-retained-return.mjs";

async function fixture(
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

for (const fault of [
  "target-changed-after-verification",
  "plc-changed-after-verification",
]) {
  test(`${fault} prevents placement after bulk verification`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.notEqual(operation.phase, "complete");
  });
}

for (const fault of [
  "source-active-after-import",
  "source-changed-after-import",
]) {
  test(`${fault} prevents target activation`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      /Source is active or changed before target activation/,
    );
    assert.equal(f.state.target.active, false);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });
}

for (const outcome of ["success", "lost-response", "foreign-head"]) {
  test(`retained return PLC publication ${outcome} uses the durable exact intent`, async (t) => {
    const f = await fixture(t);
    const previous = f.getCurrent();
    let saved;
    const signed = await f.accounts.plcSigner.signManagedMove(
      previous,
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (operation, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: operation,
          plcOpCid: cid,
        };
      },
    );
    const transfers = createActiveDidTransferStore(f.db);
    let sends = 0;
    f.accounts.plcClient.sendOperation = async (_did, op) => {
      sends++;
      f.setCurrent(op);
      if (outcome !== "success") throw new Error("lost PLC response");
    };
    const publish = () =>
      f.accounts.ownership.accountStep(
        f.row.did,
        { kind: "managed-migration", request: { targetPdsId: "pds2" } },
        async () => {
          if (!saved.authorityOperationId) {
            saved.authorityOperationId =
              f.accounts.ownership.currentClaim.operationId;
            await transfers.claim({
              did: saved.did,
              operationId: saved.id,
              transferKind: "managed",
            });
            await f.db.set("migration:history", saved.id, saved);
            await f.db.set(
              "migration:operations",
              `migrate:${saved.did}`,
              saved,
            );
          }
          return publishRetainedReturn({
            db: f.db,
            ownership: f.accounts.ownership,
            transfers,
            plcClient: f.accounts.plcClient,
            plcUrl: "https://plc.example",
            operation: saved,
          });
        },
      );
    if (outcome === "success") await publish();
    else {
      await assert.rejects(publish(), /lost PLC response/);
      if (outcome === "foreign-head") {
        const foreign = await f.accounts.plcSigner.signManagedMove(
          signed,
          { repositoryKey: f.sourceKey.did(), kemKey: undefined },
          f.hosts[0].url,
          async () => {},
        );
        f.setCurrent(foreign);
      }
      await f.recover("retry-if-safe");
      if (outcome === "foreign-head")
        await assert.rejects(publish(), /observed account state/);
      else await publish();
    }
    assert.equal(sends, 1);
    if (outcome !== "foreign-head") assert.deepEqual(f.getCurrent(), signed);
  });
}

for (const boundary of ["send", "recovery", "final-head"]) {
  test(`retained return rejects transfer replacement during ${boundary} read`, async (t) => {
    const f = await fixture(t);
    const transfers = createActiveDidTransferStore(f.db);
    let saved,
      sends = 0,
      reads = 0,
      replaceAt = Infinity;
    await f.accounts.plcSigner.signManagedMove(
      f.getCurrent(),
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (op, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: op,
          plcOpCid: cid,
        };
      },
    );
    const owner = () => ({
      did: saved.did,
      operationId: saved.id,
      transferKind: "managed",
    });
    const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
    f.accounts.plcClient.getLastOp = async (...args) => {
      const result = await getLastOp(...args);
      if (++reads === replaceAt) {
        assert.equal(await transfers.release(owner()), true);
        assert.equal(
          await transfers.claim({ ...owner(), operationId: "successor" }),
          true,
        );
      }
      return result;
    };
    f.accounts.plcClient.sendOperation = async (_did, op) => {
      sends++;
      f.setCurrent(op);
      if (boundary === "recovery") throw new Error("lost PLC response");
    };
    const publish = () =>
      f.accounts.ownership.accountStep(
        f.row.did,
        { kind: "managed-migration", request: { targetPdsId: "pds2" } },
        async () => {
          if (!saved.authorityOperationId) {
            saved.authorityOperationId =
              f.accounts.ownership.currentClaim.operationId;
            assert.equal(await transfers.claim(owner()), true);
            await f.db.set("migration:history", saved.id, saved);
            await f.db.set(
              "migration:operations",
              `migrate:${saved.did}`,
              saved,
            );
          }
          await publishRetainedReturn({
            db: f.db,
            ownership: f.accounts.ownership,
            transfers,
            plcClient: f.accounts.plcClient,
            plcUrl: "https://plc.example",
            operation: saved,
          });
        },
      );
    if (boundary === "recovery") {
      await assert.rejects(publish(), /lost PLC response/);
      await f.recover("retry-if-safe");
      replaceAt = reads + 1;
    } else replaceAt = boundary === "send" ? 2 : 3;
    await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    assert.equal(sends, boundary === "send" ? 0 : 1);
    const attempts = await f.db.read("external_operation_attempts");
    assert.equal(attempts.length, 1);
    assert.equal(
      attempts[0].state,
      boundary === "final-head"
        ? "acknowledged"
        : boundary === "recovery"
          ? "recovery-approved"
          : "dispatched",
    );
  });
}

for (const fault of [
  "missing-claim",
  "wrong-did",
  "wrong-kind",
  "wrong-authority",
  "wrong-transfer",
  "missing-transfer",
  "wrong-journal",
  "wrong-cid",
  "wrong-key",
  "wrong-endpoint",
  "wrong-signer",
]) {
  test(`retained return publication refuses ${fault} without a dispatch`, async (t) => {
    const f = await fixture(t);
    const transfers = createActiveDidTransferStore(f.db);
    const previous = f.getCurrent();
    let saved;
    await f.accounts.plcSigner.signManagedMove(
      previous,
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (op, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: op,
          plcOpCid: cid,
        };
      },
    );
    if (fault === "wrong-signer") {
      const rogue = await Secp256k1Keypair.create({ exportable: true });
      const { sig: _sig, ...unsigned } = saved.plcOp;
      saved.plcOp = await plc.signOperation(unsigned, rogue);
      saved.plcOpCid = String(await cidForCbor(saved.plcOp));
    }
    if (fault === "wrong-cid") saved.plcOpCid = "wrong";
    if (fault === "wrong-key")
      saved.returnIntent.signingKey = f.sourceKey.did();
    if (fault === "wrong-endpoint")
      saved.returnIntent.targetPdsUrl = f.hosts[0].url;
    let sends = 0,
      reads = 0;
    f.accounts.plcClient.sendOperation = async () => {
      sends++;
    };
    const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
    f.accounts.plcClient.getLastOp = async (...args) => {
      reads++;
      return getLastOp(...args);
    };
    const publish = () =>
      publishRetainedReturn({
        db: f.db,
        transfers,
        ownership: f.accounts.ownership,
        plcClient: f.accounts.plcClient,
        plcUrl: "https://plc.example",
        operation: saved,
      });
    if (fault === "missing-claim") {
      await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    } else {
      await f.accounts.ownership.run(
        fault === "wrong-did" ? "did:plc:other" : f.row.did,
        {
          kind: fault === "wrong-kind" ? "other" : "managed-migration",
          request: {},
        },
        async () => {
          saved.authorityOperationId =
            fault === "wrong-authority"
              ? "other"
              : f.accounts.ownership.currentClaim.operationId;
          await f.db.set("migration:history", saved.id, saved);
          await f.db.set(
            "migration:operations",
            `migrate:${saved.did}`,
            fault === "wrong-journal" ? { ...saved, id: "other" } : saved,
          );
          if (fault !== "missing-transfer")
            await transfers.claim({
              did: saved.did,
              operationId: fault === "wrong-transfer" ? "other" : saved.id,
              transferKind: "managed",
            });
          if (
            [
              "wrong-did",
              "wrong-kind",
              "wrong-authority",
              "wrong-transfer",
              "missing-transfer",
              "wrong-journal",
              "wrong-cid",
            ].includes(fault)
          )
            await assert.rejects(publish(), {
              error: "OperationRecoveryRequired",
            });
          else await assert.rejects(publish());
        },
      );
    }
    assert.equal(sends, 0);
    assert.equal((await f.db.read("external_operation_attempts")).length, 0);
    if (
      [
        "missing-claim",
        "wrong-did",
        "wrong-kind",
        "wrong-authority",
        "wrong-transfer",
        "missing-transfer",
        "wrong-journal",
        "wrong-cid",
      ].includes(fault)
    )
      assert.equal(reads, 0);
  });
}

test("retained return refuses a successor claim even with an earlier uncertain attempt", async (t) => {
  const f = await fixture(t);
  const transfers = createActiveDidTransferStore(f.db);
  let saved,
    sends = 0,
    reads = 0;
  await f.accounts.plcSigner.signManagedMove(
    f.getCurrent(),
    { repositoryKey: f.targetKey.did(), kemKey: undefined },
    f.hosts[1].url,
    async (op, _facts, cid) => {
      saved = {
        id: crypto.randomUUID(),
        did: f.row.did,
        returnIntent: {
          signingKey: f.targetKey.did(),
          targetPdsUrl: f.hosts[1].url,
        },
        plcOp: op,
        plcOpCid: cid,
      };
    },
  );
  f.accounts.plcClient.sendOperation = async () => {
    sends++;
    throw new Error("uncertain");
  };
  const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
  f.accounts.plcClient.getLastOp = async (...args) => {
    reads++;
    return getLastOp(...args);
  };
  const publish = () =>
    publishRetainedReturn({
      db: f.db,
      transfers,
      ownership: f.accounts.ownership,
      plcClient: f.accounts.plcClient,
      plcUrl: "https://plc.example",
      operation: saved,
    });
  await assert.rejects(
    f.accounts.ownership.run(
      f.row.did,
      { kind: "managed-migration", request: {} },
      async () => {
        saved.authorityOperationId =
          f.accounts.ownership.currentClaim.operationId;
        await transfers.claim({
          did: saved.did,
          operationId: saved.id,
          transferKind: "managed",
        });
        await f.db.set("migration:history", saved.id, saved);
        await f.db.set("migration:operations", `migrate:${saved.did}`, saved);
        await publish();
      },
    ),
    /uncertain/,
  );
  const attempts = await f.db.read("external_operation_attempts");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "dispatched");
  // Force a distinct admission to exercise the helper's guard independently of
  // the admission store's normal prevention of a successor while pending.
  await f.db.remove(
    "operation_admissions",
    eq(f.db.tables.operation_admissions.resource, f.row.did),
  );
  const readsBefore = reads;
  await f.accounts.ownership.run(
    f.row.did,
    { kind: "managed-migration", request: { successor: true } },
    async () => {
      assert.notEqual(
        f.accounts.ownership.currentClaim.operationId,
        saved.authorityOperationId,
      );
      await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    },
  );
  assert.equal(sends, 1);
  assert.equal(reads, readsBefore);
  assert.deepEqual(await f.db.read("external_operation_attempts"), attempts);
});

for (const method of ["signManagedMove", "signManagedRepair"])
  test(`${method} crash after signed journal commit resumes exact bytes without re-signing`, async (t) => {
    const f = await fixture(t);
    if (method === "signManagedRepair") {
      f.state.failures.set("target-create-after-plc", true);
      await assert.rejects(
        f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId: "pds2",
          token: "migration-proof",
        }),
        /after PLC commit/,
      );
      await f.recover();
    }
    const signer = f.accounts.plcSigner;
    const original = signer[method].bind(signer);
    let retained;
    let signs = 0;
    signer[method] = async (...args) => {
      const persist = args.pop();
      signs++;
      return original(...args, async (signed, facts, cid) => {
        await persist(signed, facts, cid);
        retained = structuredClone(signed);
        throw new Error("fault after signed journal commit before return");
      });
    };
    if (method === "signManagedMove")
      await assert.rejects(
        f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId: "pds2",
          token: "migration-proof",
        }),
        /fault after signed journal/,
      );
    else assert.equal((await f.migration.reconcile())[0].status, "pending");
    const journal = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.deepEqual(journal.plcOp, retained);
    assert.equal(journal.sourceSigningKey, f.sourceKey.did());
    assert.equal(journal.plcOpCid, String(await cidForCbor(retained)));
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds2/com.atproto.server.createAccount",
      ).length,
      method === "signManagedMove" ? 0 : 1,
    );
    await f.reopen();
    signer[method] = async () => {
      throw new Error("must not re-sign");
    };
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    assert.deepEqual(f.getCurrent(), retained);
    assert.equal(signs, 1);
    const publications = f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.createAccount",
    ).length;
    assert.equal(publications, method === "signManagedMove" ? 1 : 2);
    await f.migration.reconcile();
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds2/com.atproto.server.createAccount",
      ).length,
      publications,
    );
  });

test("same-entryway migration preserves DID, snapshots before cutover, imports data and retains inactive source", async (t) => {
  const f = await fixture(t);
  const result = await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(result.status, "complete");
  assert.equal(result.did, f.row.did);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.notEqual(f.state.target.commit, f.state.source.commit);
  assert.equal(await f.targetSignatureValid(), true);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  assert.equal(await f.db.get("revocation", f.row.did), 2);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.ok(await f.db.get("migration:snapshots", `${operation.id}/repo`));
  assert.equal(
    operation.snapshot.importRoot,
    operation.snapshot.status.repoCommit,
  );
  assert.deepEqual(operation.retainedSource, {
    activated: false,
    repoCommit: operation.snapshot.status.repoCommit,
  });
  assert.equal(operation.sourceSigningKey, f.sourceKey.did());
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.ok(!f.state.calls.some((call) => call.includes("deleteAccount")));
});

test("a managed move names the KEM key the destination reserved", async (t) => {
  const f = await fixture(t);
  const kemKey = (await P256Keypair.create()).did();
  f.state.kem = { pds2: { body: { kemKey } } };
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, kemKey);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  const calls = f.state.calls.filter((call) =>
    call.startsWith("pds2/com.atproto.server.reserve"),
  );
  assert.deepEqual(calls.slice(0, 2), [
    "pds2/com.atproto.server.reserveSigningKey",
    "pds2/com.atproto.server.reserveKemKey",
  ]);
});

test("a retained return names the KEM key the retained host reports, not the destination's", async (t) => {
  const f = await fixture(t);
  const destinationKem = (await P256Keypair.create()).did();
  const retainedKem = (await P256Keypair.create()).did();
  f.state.kem = { pds2: { body: { kemKey: destinationKem } } };
  f.state.credentialsKem = { pds1: retainedKem, pds2: destinationKem };
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, destinationKem);
  f.newProof("pds1");
  const result = await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds1",
    token: "migration-proof",
  });
  assert.equal(result.status, "complete");
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.equal(operation.returnIntent.kemKey, retainedKem);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.sourceKey.did());
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, retainedKem);
  assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
});

for (const [name, reply] of [
  ["HTTP 501", { status: 501, body: {} }],
  [
    "the 0.5.36 catch-all 400 (No service configured)",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: "No service configured for com.atproto.server.reserveKemKey",
      },
    },
  ],
  [
    "XRPC MethodNotImplemented",
    { status: 400, body: { error: "MethodNotImplemented" } },
  ],
  ["404 for an unknown method", { status: 404, body: {} }],
])
  test(`a managed move to a destination answering ${name} names no KEM key`, async (t) => {
    const f = await fixture(t);
    f.state.kem = { pds2: reply };
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    assert.equal(f.getCurrent().verificationMethods.atproto_kem, undefined);
    assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  });

// These rows pin the managed path's pass-through of a destination's completed
// error (its HTTP status and code), as on main; they do not map it to a new code.
for (const [name, reply, status, code] of [
  [
    "a 5xx",
    { status: 503, body: { error: "Unavailable" } },
    503,
    "Unavailable",
  ],
  [
    "an authorization refusal",
    { status: 401, body: { error: "AuthRequired" } },
    401,
    "AuthRequired",
  ],
  [
    "a refusal",
    { status: 400, body: { error: "InvalidRequest" } },
    400,
    "InvalidRequest",
  ],
  [
    "the No-service message for a different method",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message:
          "No service configured for com.atproto.server.reserveSigningKey",
      },
    },
    400,
    "InvalidRequest",
  ],
  [
    "a 400 InvalidRequest with another message",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: 'Input must have the property "did"',
      },
    },
    400,
    "InvalidRequest",
  ],
  ["a body with no key", { status: 200, body: {} }, 503, "SchemaConflict"],
  [
    "a null key",
    { status: 200, body: { kemKey: null } },
    503,
    "SchemaConflict",
  ],
  [
    "a malformed key",
    { status: 200, body: { kemKey: "not-a-key" } },
    503,
    "SchemaConflict",
  ],
  [
    // Matches the did:key shape but does not parse as a supported key.
    "an unparseable did:key",
    { status: 200, body: { kemKey: "did:key:z1" } },
    503,
    "SchemaConflict",
  ],
])
  test(`a managed move fails closed on ${name} from reserveKemKey and publishes nothing`, async (t) => {
    const f = await fixture(t);
    f.state.kem = { pds2: reply };
    const before = f.getCurrent();
    let signings = 0;
    const sign = f.accounts.plcSigner.signManagedMove.bind(
      f.accounts.plcSigner,
    );
    f.accounts.plcSigner.signManagedMove = (...args) => {
      signings++;
      return sign(...args);
    };
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      (error) => error.status === status && error.error === code,
    );
    assert.equal(f.getCurrent(), before);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.ok(!f.state.target.exists);
    // Nothing was signed, and no signed operation or PLC intent was journaled.
    assert.equal(signings, 0);
    for (const namespace of ["migration:operations", "migration:history"])
      for (const { value } of await f.db.list(namespace)) {
        assert.equal(value.plcOp, undefined, namespace);
        assert.equal(value.plcOpCid, undefined, namespace);
        assert.equal(value.requestedPlcOp, undefined, namespace);
      }
    // Only the pre-signing probe and reservations were ever dispatched.
    assert.deepEqual(
      (await f.db.read("external_operation_attempts"))
        .map((attempt) => attempt.method)
        .sort(),
      [
        "com.atproto.admin.getAccountInfo",
        "com.atproto.server.reserveKemKey",
        "com.atproto.server.reserveSigningKey",
      ],
    );
  });

for (const registryMode of [true])
  test(`managed retained return publishes and completes with both histories (registry=${registryMode})`, async (t) => {
    const f = await fixture(t, { registryMode, initialExtraRecord: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const custody = createCustodyInventoryStorage(f.db);
    const { readCustodyObservation } =
      await import("../../dist/src/plc/observations.js");
    await custody.recordObservation(
      await readCustodyObservation(f.accounts.plcClient, f.row.did),
    );
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      String(await cidForCbor(f.getCurrent())),
    );
    const formerHead = f.state.source.commit;
    const { cid, bytes } = await f.addTargetBlob();
    await f.addTargetRecord();
    await f.deleteTargetRecord();
    await f.changeTargetRecord();
    const bHead = f.state.target.commit;
    const returnStart = f.state.calls.length;
    f.newProof("pds1");
    const result = await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    });
    assert.equal(result.status, "complete");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    const history = (await f.db.list("migration:history")).map(
      ({ value }) => value,
    );
    assert.equal(history.length, 2);
    assert.ok(history.every((item) => item.phase === "complete"));
    assert.equal(operation.returnIntent.repoCommit, formerHead);
    assert.equal(operation.returnIntent.signingKey, f.sourceKey.did());
    assert.equal(operation.retainedPublicationCid, operation.plcOpCid);
    assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
    assert.equal(f.getCurrent().verificationMethods.atproto, f.sourceKey.did());
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      operation.plcOpCid,
    );
    assert.ok(
      (await custody.getHistory(f.row.did)).some(
        (event) =>
          event.cid === operation.plcOpCid && event.kind === "observed",
      ),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.ok(f.state.source.active && !f.state.target.active);
    assert.equal(f.state.target.commit, bHead);
    assert.notEqual(f.state.source.commit, bHead);
    assert.deepEqual(f.state.source.blobs.get(cid), bytes);
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === "pds1/com.atproto.sync.getBlob").length,
      0,
    );
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === "pds1/com.atproto.sync.listBlobs").length,
      0,
    );
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.uploadBlob",
      ).length,
      2,
    );
    const repo = await f.retainedRepo();
    assert.equal(
      String(
        (await repo.getRecord("app.bsky.feed.post", "blob-on-b")).attachment
          .ref,
      ),
      cid,
    );
    assert.equal(await verifyCommitSig(repo.commit, f.sourceKey.did()), true);
    assert.equal(
      (await repo.getRecord("app.bsky.feed.post", "snapshot-record")).text,
      "modified",
    );
    assert.equal(
      (await repo.getRecord("app.bsky.feed.post", "added-on-b")).text,
      "added on B",
    );
    assert.equal(
      await repo.getRecord("app.bsky.feed.post", "deleted-away"),
      null,
    );
    assert.deepEqual(await f.db.read("active_did_transfers"), []);
  });

for (const fault of [
  "audit-mismatch",
  "custody-after-write",
  "return-release",
]) {
  test(`return custody ${fault} leaves authority unchanged and retries`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const custody = createCustodyInventoryStorage(f.db);
    const { readCustodyObservation } =
      await import("../../dist/src/plc/observations.js");
    await custody.recordObservation(
      await readCustodyObservation(f.accounts.plcClient, f.row.did),
    );
    const before = await custody.getByDid(f.row.did);
    const history = await custody.getHistory(f.row.did);
    const audit = f.accounts.plcClient.getAuditableLog;
    if (fault === "audit-mismatch")
      f.accounts.plcClient.getAuditableLog = async () =>
        (await audit()).slice(0, -1);
    else f.state.failures.set(fault, true);
    f.newProof("pds1");
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.deepEqual(await custody.getByDid(f.row.did), before);
    const after = await custody.getHistory(f.row.did);
    assert.deepEqual(
      after.filter((event) => event.kind === "observed"),
      history.filter((event) => event.kind === "observed"),
    );
    assert.equal((await f.db.read("active_did_transfers")).length, 1);
    assert.notEqual(
      (await f.db.get("migration:operations", `migrate:${f.row.did}`)).phase,
      "complete",
    );
    f.accounts.plcClient.getAuditableLog = audit;
    f.state.failures.delete(fault);
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      operation.plcOpCid,
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.deepEqual(await f.db.read("active_did_transfers"), []);
  });
}

for (const fault of ["same-count replacement", "foreign PLC"]) {
  test(`return activation requalifies ${fault} after checkpoint restart`, async (t) => {
    const f = await fixture(t, { registryMode: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    await f.addTargetBlob();
    f.newProof("pds1");
    f.state.failures.set("pause-before-return-activation", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    const saved = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(saved.retainedPublicationCid, saved.plcOpCid);
    assert.equal(saved.phase, "blobs-imported");
    await f.reopen();
    if (fault === "same-count replacement") await f.replaceRetainedRecord();
    if (fault === "foreign PLC")
      f.state.failures.set("foreign-plc-before-activation", true);
    const activations = () =>
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.admin.updateSubjectStatus",
      ).length;
    const before = activations();
    const result = (await f.migration.reconcile())[0];
    assert.notEqual(result.status, "complete");
    assert.equal(activations(), before);
    assert.equal(f.state.source.active, false);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(
      (await f.db.read("external_operation_attempts")).filter(
        (attempt) =>
          attempt.step === "target-activate" &&
          attempt.operation_id === saved.authorityOperationId,
      ).length,
      0,
    );
  });
}

test("return activation rejects a late incomplete aggregate status", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetBlob();
  const returnStart = f.state.calls.length;
  const statuses = [];
  f.state.failures.set("late-incomplete-statuses", statuses);
  f.newProof("pds1");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    (error) => error.error === "IncompleteImport",
  );
  assert.equal(statuses.length, 2);
  assert.ok(statuses[0].importedBlobs >= statuses[0].expectedBlobs);
  assert.ok(statuses[1].importedBlobs < statuses[1].expectedBlobs);
  assert.equal(statuses[0].repoCommit, statuses[1].repoCommit);
  assert.equal(f.state.source.active, false);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  for (const method of [
    "com.atproto.admin.updateSubjectStatus",
    "com.atproto.sync.getBlob",
    "com.atproto.sync.listBlobs",
  ])
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === `pds1/${method}`).length,
      0,
    );
});

test("return observes lost activation response without replay", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetBlob();
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.admin.updateSubjectStatus", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const count = () =>
    f.state.calls.filter(
      (call) => call === "pds1/com.atproto.admin.updateSubjectStatus",
    ).length;
  const before = count();
  assert.equal(f.state.source.active, true);
  await f.reopen();
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(count(), before);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

for (const interruption of ["plc-response", "resign-response"])
  test(`retained return recovers ${interruption} without replaying the applied write`, async (t) => {
    const f = await fixture(t, { registryMode: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    await f.addTargetBlob();
    await f.addTargetRecord();
    let sends = 0;
    const send = f.accounts.plcClient.sendOperation;
    f.accounts.plcClient.sendOperation = async (...args) => {
      sends++;
      await send(...args);
      if (interruption === "plc-response") throw new Error("lost PLC response");
    };
    if (interruption === "resign-response")
      f.state.failures.set("pds1/com.atproto.repo.applyWrites", true);
    f.newProof("pds1");
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    const saved = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(String(await cidForCbor(f.getCurrent())), saved.plcOpCid);
    if (interruption === "resign-response") {
      assert.equal(saved.retainedPublicationCid, saved.plcOpCid);
      assert.notEqual(f.state.source.commit, saved.snapshot.importRoot);
    } else assert.equal(saved.retainedPublicationCid, undefined);
    await f.reopen();
    await f.recover();
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    assert.equal(sends, 1);
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.applyWrites",
      ).length,
      1,
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });

test("retained blob response loss requires recovery and observes the exact attempt", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const { cid, bytes } = await f.addTargetBlob();
  f.state.target.references = new Set([cid, ...f.state.target.references]);
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.uploadBlob", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const uploads = () =>
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.uploadBlob")
      .length;
  assert.equal(uploads(), 1);
  assert.deepEqual(f.state.source.blobs.get(cid), bytes);
  await f.reopen();
  assert.notEqual(
    (await f.migration.reconcile())[0].error,
    "RetainedReturnPending",
  );
  assert.equal(uploads(), 1);
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(uploads(), 2);
  const attempts = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === `import-blob:${cid}`,
  );
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "acknowledged");
});

for (const fault of ["disqualified", "lease-lost"])
  test(`retained blob ${fault} during qualification prevents POST`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const { cid } = await f.addTargetBlob();
    f.newProof("pds1");
    f.state.failures.set("watch-qualification", true);
    if (fault === "disqualified") f.state.failures.set("disqualify-blob", true);
    else f.state.failures.set("expire-blob-lease", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.uploadBlob",
      ).length,
      0,
    );
    if (fault === "disqualified")
      assert.equal(
        (await f.db.read("external_operation_attempts")).filter(
          (attempt) => attempt.step === `import-blob:${cid}`,
        ).length,
        0,
      );
  });

for (const action of ["observe", "retry-if-safe"])
  test(`stock missing blob after lost response permits only ${action} recovery`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const { cid } = await f.addTargetBlob();
    f.state.target.references = new Set([cid, ...f.state.target.references]);
    f.newProof("pds1");
    f.state.failures.set("drop-blob-upload", true);
    f.state.failures.set("pds1/com.atproto.repo.uploadBlob", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal(f.state.source.blobs.has(cid), false);
    f.state.failures.delete("drop-blob-upload");
    await f.recover(action);
    const result = (await f.migration.reconcile())[0];
    const uploads = f.state.calls.filter(
      (call) => call === "pds1/com.atproto.repo.uploadBlob",
    ).length;
    assert.equal(uploads, action === "observe" ? 1 : 3);
    if (action === "retry-if-safe") assert.equal(result.status, "complete");
    else assert.notEqual(result.status, "complete");
  });

test("retained import response loss observes the verified root before publication", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetRecord();
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const before = f.state.calls.filter(
    (call) => call === "pds1/com.atproto.repo.importRepo",
  ).length;
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.equal(operation.phase, "complete");
  assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
  assert.equal(
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.importRepo")
      .length,
    before,
  );
});

test("retained return rejects a changed retained head before import", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.replaceRetainedRecord();
  f.newProof("pds1");
  const before = f.state.calls.length;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { error: "TargetAccountExists" },
  );
  assert.ok(
    !f.state.calls.slice(before).includes("pds1/com.atproto.repo.importRepo"),
  );
  assert.ok(!f.state.source.active && f.state.target.active);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const attempts = await f.db.read("external_operation_attempts");
  assert.ok(
    !attempts.some(
      (attempt) =>
        attempt.operation_id === operation.authorityOperationId &&
        attempt.step === "import-repository",
    ),
  );
});

test("retained return refuses import when drain wins after target probe", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  f.newProof("pds1");
  f.state.failures.set("drain-return-probe", true);
  const before = f.state.calls.length;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.ok(
    !f.state.calls.slice(before).includes("pds1/com.atproto.repo.importRepo"),
  );
});

test("retained import recovers the same dispatched attempt after reopen", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const pending = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === "import-repository",
  );
  assert.equal(pending.length, 2);
  assert.equal(pending[1].state, "dispatched");
  await f.reopen();
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const after = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === "import-repository",
  );
  assert.equal(after.length, 2);
  assert.equal(after[1].id, pending[1].id);
  assert.equal(after[1].state, "acknowledged");
  assert.equal(
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.importRepo")
      .length,
    1,
  );
});

test("unobserved source deactivation prevents snapshot and target creation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("source-freeze-noop", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "SourceChanged" },
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.ok(!f.state.calls.includes("pds1/com.atproto.sync.getRepo"));
  assert.ok(!f.state.calls.includes("pds2/com.atproto.server.createAccount"));
});

test("acknowledged empty write without target signature cannot complete placement", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("empty-write-noop", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "TargetNotReady" },
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal(await f.targetSignatureValid(), false);
  assert.equal((await f.db.read("active_did_transfers")).length, 1);
});

for (const fault of ["retained-source-active", "retained-source-changed"])
  test(`retained source observation ${fault} prevents placement completion`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      { error: "SourceChanged" },
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(operation.phase, "target-ready");
    assert.equal(operation.retainedSource, undefined);
    assert.equal((await f.db.read("active_did_transfers")).length, 1);
  });

test("lost target-create response converges after database reopen without issuing a second PLC operation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /connection loss/,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal((await f.migration.status(f.actor)).phase, "operation-ready");
  const operation = f.getCurrent();
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.deepEqual(f.getCurrent(), operation);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

test("repository or blob import response loss is retryable with the original snapshot", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /connection loss/,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal((await f.migration.status(f.actor)).phase, "target-created");
  assert.equal(f.state.target.imported, true);
  f.state.failures.set("pds2/com.atproto.repo.uploadBlob", true);
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  // The acknowledged import is observed, then the distinct blob attempt loses
  // its response and independently requires verified recovery.
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.importRepo")
      .length,
    1,
    "Recovery observes the original import instead of sending the CAR twice",
  );
});

test("PLC-only partial creation is repaired by journaling an equivalent update before retrying target creation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /after PLC commit/,
  );
  assert.equal(f.state.target.exists, false);
  const published = f.getCurrent();
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(f.getCurrent().prev, (await cidForCbor(published)).toString());
  assert.deepEqual(f.getCurrent().rotationKeys, published.rotationKeys);
  assert.deepEqual(f.getCurrent().services, published.services);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

test("unknown or foreign DIDs, invalid target and missing email proof cannot start migration", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: "did:plc:foreign",
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "Forbidden" },
  );
  await assert.rejects(
    f.migration.importAccount(
      { did: "did:plc:unknown", kind: "legacy" },
      { did: "did:plc:unknown", pdsId: "pds2", token: "migration-proof" },
    ),
    { error: "AuthorityNotManaged" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds3",
      token: "migration-proof",
    }),
    { error: "InvalidPds" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "wrong",
    }),
    /InvalidToken/,
  );
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
  assert.equal(await f.migration.status(f.actor), null);
});

test("an existing destination account is refused before any target write or source effect", async (t) => {
  const f = await fixture(t);
  f.state.target.exists = true;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "TargetAccountExists" },
  );
  assert.equal(f.getProofUsed(), true);
  // The registry path consumes the migration proof at admission, before the
  // durable destination probe; the refusal must still precede every target
  // write and source effect, and leave the journaled operation recoverable.
  assert.equal(f.state.source.active, true);
  const status = await f.migration.status(f.actor);
  assert.deepEqual(status, {
    id: status.id,
    did: f.row.did,
    phase: "authorized",
    lastError: "TargetAccountExists",
    sourcePdsId: "pds1",
    targetPdsId: "pds2",
    updatedAt: status.updatedAt,
  });
  assert.deepEqual(
    f.state.calls.filter((call) => call.startsWith("pds2/")),
    ["pds2/com.atproto.admin.getAccountInfo"],
  );
});

test("a lost PLC authority is rejected before source deactivation", async (t) => {
  const f = await fixture(t);
  const incorrect = await plc.createUpdateOp(
    f.getCurrent(),
    f.rotation,
    (op) => ({
      ...op,
      alsoKnownAs: ["at://attacker.example.com"],
    }),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
      plcOp: incorrect,
    }),
    { error: "InvalidPlcOperation" },
  );
  // Admission consumed the proof; the malformed operation must still have been
  // rejected before any source or target effect.
  assert.equal(f.getProofUsed(), true);
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
});

test("a foreign rotation authority is rejected before source deactivation", async (t) => {
  const f = await fixture(t);
  const foreign = await Secp256k1Keypair.create({ exportable: true });
  f.setCurrent(
    await plc.createUpdateOp(f.getCurrent(), f.rotation, (op) => ({
      ...op,
      rotationKeys: [foreign.did()],
    })),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "AuthorityNotManaged" },
  );
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
});

test("a matching supplied signed PLC update is accepted and persisted unchanged", async (t) => {
  const f = await fixture(t);
  const operation = await plc.createUpdateOp(
    f.getCurrent(),
    f.rotation,
    (op) => ({
      ...op,
      verificationMethods: {
        ...op.verificationMethods,
        atproto: f.targetKey.did(),
      },
      services: {
        ...op.services,
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          // The registry reserves the non-staged PLC endpoint as the bare origin.
          endpoint: new URL(f.hosts[1].url).origin,
        },
      },
    }),
  );
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
    plcOp: operation,
  });
  assert.deepEqual(f.getCurrent(), operation);
  assert.equal(
    operation.services.atproto_pds.endpoint,
    new URL(f.hosts[1].url).origin,
  );
  assert.notEqual(operation.prev, null);
});

test("external PLC edits after partial cutover block automatic local authority commit", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  f.setCurrent(
    await plc.createUpdateOp(f.getCurrent(), f.rotation, (op) => ({
      ...op,
      alsoKnownAs: ["at://changed.example.com"],
    })),
  );
  assert.equal((await f.migration.reconcile())[0].error, "IdentityChanged");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].error, "IdentityChanged");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.ok(f.state.source.exists);
});

test("lost empty-write response is acknowledged only after complete snapshot and target signature verification", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.applyWrites", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" }),
    { code: "OperationRecoveryRequired" },
  );
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.applyWrites")
      .length,
    1,
  );
  assert.equal(await f.targetSignatureValid(), true);
});

test("recovery refuses a snapshot when its saved predecessor key does not verify it", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("before-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const id = `migrate:${f.row.did}`;
  const journal = await f.db.get("migration:operations", id);
  assert.equal(journal.sourceSigningKey, f.sourceKey.did());
  await f.db.set("migration:operations", id, {
    ...journal,
    sourceSigningKey: f.targetKey.did(),
  });
  await f.db.set("migration:history", journal.id, {
    ...journal,
    sourceSigningKey: f.targetKey.did(),
  });
  await f.reopen();
  await f.recover("retry-if-safe");
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("verified empty-write replay records replay-safe history and signs the unchanged saved snapshot", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("before-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  await f.recover("retry-if-safe");
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const attempts = (await f.db.read("external_operation_attempts")).filter(
    (row) => row.step === "resign-imported-root",
  );
  assert.equal(attempts.length, 2);
  assert.ok(
    attempts.some((row) => JSON.parse(row.result)?.recovery === "replay-safe"),
  );
  assert.equal(await f.targetSignatureValid(), true);
  assert.notEqual(f.state.target.commit, f.state.source.commit);
});

test("swapCommit rejects same-count replacement between snapshot observation and empty write, and recovery cannot overwrite it", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("same-count-during-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "InvalidSwap" },
  );
  const changedCommit = f.state.target.commit;
  await f.recover("retry-if-safe");
  const recovered = (await f.migration.reconcile())[0];
  assert.equal(recovered.status, "pending");
  assert.equal(recovered.error, "OperationRecoveryRequired");
  assert.equal(f.state.target.commit, changedCommit);
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.applyWrites")
      .length,
    1,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("completed migration reconciles its acknowledged admission after interruption without another external effect", async (t) => {
  const f = await fixture(t, { interruptCompletion: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /Interrupted after migration local completion/,
  );
  assert.equal(
    (await f.db.get("migration:operations", `migrate:${f.row.did}`)).phase,
    "complete",
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(await f.accounts.ownership.pendingExternal(f.row.did), null);
  const before = [...f.state.calls];
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.deepEqual(f.state.calls, before);
  await f.accounts.ownership.accountStep(
    f.row.did,
    { kind: "next-local-operation", request: {} },
    () => f.db.set("test:completion", f.row.did, true),
  );
  assert.equal(await f.db.get("test:completion", f.row.did), true);
});

test("stale pending managed migration journal cannot create a new operation after its saved admission completes", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  const input = { did: f.row.did, pdsId: "pds2", token: "migration-proof" };
  await assert.rejects(
    f.migration.importAccount(f.actor, input),
    /connection loss/,
  );
  const captured = Promise.withResolvers(),
    release = Promise.withResolvers();
  let paused = false;
  const list = f.db.list.bind(f.db);
  f.db.list = async (ns, ...args) => {
    const rows = await list(ns, ...args);
    if (ns === "migration:operations" && !paused) {
      paused = true;
      captured.resolve();
      await release.promise;
    }
    return rows;
  };
  const scheduler = f.migration.reconcile();
  await captured.promise;
  await f.recover();
  await f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" });
  await f.accounts.ownership.accountStep(
    f.row.did,
    { kind: "newer-local-authority", request: {} },
    () => f.db.set("test:newer", f.row.did, true),
  );
  const operations = await f.db.read("authority_operations"),
    calls = [...f.state.calls],
    head = f.getCurrent();
  release.resolve();
  assert.deepEqual(await scheduler, []);
  assert.deepEqual(await f.db.read("authority_operations"), operations);
  assert.deepEqual(f.state.calls, calls);
  assert.deepEqual(f.getCurrent(), head);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

test("managed migration retains its journal and sends no target request when admission becomes ineligible", async (t) => {
  const f = await fixture(t, { drainAfterReserve: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.ok(await f.db.get("migration:operations", `migrate:${f.row.did}`));
  const [reservation] = await f.db.read("pds_placement_reservations");
  assert.equal(reservation.purpose, "managed-migration");
  assert.deepEqual(JSON.parse(reservation.target_steps), [
    "managed-migration:v1",
  ]);
  assert.equal(reservation.host_id, "pds2");
  assert.equal(f.getProofUsed(), true);
  assert.deepEqual(
    f.state.calls.filter((call) => call.startsWith("pds2/")),
    [],
  );
  assert.equal(f.state.source.active, true);
});

test("managed migration pins target and credentials across a recovered target-create response", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const [reservation] = await f.db.read("pds_placement_reservations");
  assert.equal(reservation.state, "dispatched");
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.targetPdsId, "pds2");
  assert.equal(saved.sourcePdsRevision, 1);
  assert.equal(
    reservation.revision,
    (await f.registryClient.readHost("pds2")).activeRevision,
  );
  await f.recover();
  await f.reopen();
  await f.migration.reconcile();
  assert.equal((await f.db.get("accounts", f.row.did)).pdsId, "pds2");
  assert.equal((await f.db.get("accounts", f.row.did)).pdsRevision, 1);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    2,
  );
});

test("managed migration uses real registry revisions and credentials through recovery", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.targetPdsId, "pds2");
  assert.equal(saved.sourcePdsRevision, 1);
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
  // An associated host accepts a successor revision; it keeps serving revision 1.
  const candidate = await f.registryClient.stageHostWithCredentials(
    {
      host: {
        hostId: "pds2",
        serviceDid: f.hosts[1].did,
        publicUrl: f.hosts[1].url,
        internalUrl: f.hosts[1].internalUrl,
        order: 1,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    1,
    "rotate-candidate",
  );
  assert.equal(candidate.revision, 2);
  const serving = await f.registryClient.readHost("pds2");
  assert.equal(serving.activeRevision, 1);
  assert.equal(serving.stagedRevision, 2);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-after-dispatch",
  );
  await f.recover();
  await f.reopen();
  const results = await f.migration.reconcile();
  assert.equal(results[0].status, "complete");
  const moved = await f.db.get("accounts", f.row.did);
  assert.equal(moved.pdsId, "pds2");
  assert.equal(moved.pdsRevision, 1);
  assert.equal(f.state.source.active, false);
  assert.equal(f.state.target.active, true);
});

test("real registry drain preserves move intent and refuses before target requests", async (t) => {
  const f = await fixture(t, { drainAfterReserve: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  assert.equal(f.state.source.active, true);
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.placementRefused, true);
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    saved.id,
  );
  await f.registryLifecycle.transition("pds2", "enable", 1, 2, "reenable");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "OperationConflict" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
});

test("drain after admitted target read refuses key allocation without claiming zero reads", async (t) => {
  const f = await fixture(t, { drainAfterProbe: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(f.state.probeMarkedBeforeRequest, true);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.admin.getAccountInfo",
    ).length,
    1,
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    0,
  );
  assert.equal(f.state.source.active, true);
  const attempts = await f.db.read("external_operation_attempts");
  assert.equal(
    attempts.find((attempt) => attempt.step === "probe-target").state,
    "acknowledged",
  );
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
});

test("lost target read remains uncertain and is recovered before drain refusal", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("probe-loss", true);
  const input = { did: f.row.did, pdsId: "pds2", token: "migration-proof" };
  await assert.rejects(f.migration.importAccount(f.actor, input));
  assert.equal(f.state.probeMarkedBeforeRequest, true);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-after-lost-read",
  );
  await assert.rejects(f.migration.importAccount(f.actor, input));
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "reserved",
  );
  await f.recover("retry-if-safe");
  await f.reopen();
  await f.migration.reconcile();
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.admin.getAccountInfo",
    ).length,
    2,
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    0,
  );
});

test("drain between preflight and read admission prevents the target read", async (t) => {
  const f = await fixture(t, { drainAfterHint: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  assert.equal((await f.db.read("external_operation_attempts")).length, 0);
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    saved.id,
  );
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  assert.equal(
    (await f.db.get("migration:operations", `migrate:${f.row.did}`))
      .placementRefused,
    true,
  );
});

test("managed migration refuses changed verifier policy before contacting a PDS", async (t) => {
  const f = await fixture(t);
  await f.supersedePolicy("pds2");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  assert.deepEqual(f.state.calls, []);
});

for (const lifecycle of ["draining", "retired"])
  test(`independent PLC signing stays available for a ${lifecycle} target while managed move refuses`, async (t) => {
    const { createProtocolOperations } =
      await import("../../dist/src/compose-protocol-operations.mjs");
    const f = await fixture(t);
    await f.registryLifecycle.transition(
      "pds2",
      "drain",
      1,
      1,
      "drain-independent",
    );
    if (lifecycle === "retired") {
      // The fixture keeps its synthetic account in key-value state. Remove it
      // while establishing an otherwise empty target, then restore it for signing.
      await f.db.delete("accounts", f.row.did);
      await f.registryLifecycle.transition(
        "pds2",
        "retire",
        1,
        2,
        "retire-independent",
      );
      await f.db.set("accounts", f.row.did, f.row);
    }
    f.config.betterAuthSecret = "fixture-secret-at-least-32-characters-long";
    f.accounts.custody = createCustodyInventoryStorage(f.db);
    let code;
    const protocol = await createProtocolOperations({
      db: f.db,
      config: f.config,
      accounts: f.accounts,
      registryTransport: (url, options) => fetch(url, options),
      plcMail: {
        async queueOtp(request) {
          return {
            async deliver() {
              code = request.otp;
            },
          };
        },
      },
    });
    await protocol.requestPlcOperationSignature(f.row);
    const { operation } = await protocol.signPlcOperation(f.row, {
      token: code,
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: f.hosts[1].url,
        },
      },
    });
    assert.equal(operation.services.atproto_pds.endpoint, f.hosts[1].url);
    assert.equal(
      (await f.db.read("custody_history")).filter(
        (event) => event.kind === "signed",
      ).length,
      1,
    );
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      lifecycle === "draining"
        ? { error: "PdsLifecycleIneligible" }
        : /PdsVerifierPolicyConflict/,
    );
    assert.equal(
      f.state.calls.filter((call) => call.startsWith("pds2/")).length,
      0,
    );
    assert.equal(
      (await f.registryClient.readHost("pds2")).lifecycle,
      lifecycle,
    );
  });

test("incoming DID claim blocks managed admission without remote writes or journal", async (t) => {
  const f = await fixture(t);
  const transfers = createActiveDidTransferStore(f.db);
  const incoming = {
    did: f.row.did,
    operationId: "incoming-owner",
    transferKind: "incoming",
  };
  assert.equal(await transfers.claim(incoming), true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "OperationConflict" },
  );
  assert.equal(await f.migration.status(f.actor), null);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await transfers.release(incoming), true);
});

test("pending managed admission excludes incoming and exact owner survives stale release", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const transfers = createActiveDidTransferStore(f.db);
  assert.equal(
    await transfers.claim({
      did: f.row.did,
      operationId: "incoming-owner",
      transferKind: "incoming",
    }),
    false,
  );
  assert.equal(
    await transfers.release({
      did: f.row.did,
      operationId: "stale-owner",
      transferKind: "managed",
    }),
    false,
  );
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    operation.id,
  );
  assert.equal(
    (await f.db.get("migration:history", operation.id)).id,
    operation.id,
  );
});

test("ambiguous tokenless retry does not mutate and saved challenge selects the pending operation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const current = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  await f.db.set("migration:history", "prior", {
    ...current,
    id: "prior",
    phase: "complete",
  });
  await f.db.set("security:challenges", "selected", {
    did: f.row.did,
    purpose: "account-migrate",
    consumedAt: Date.now(),
    data: { operationId: current.id },
  });
  await f.db.set("security:challenges", "stale", {
    did: f.row.did,
    purpose: "account-migrate",
    consumedAt: Date.now(),
    data: { operationId: "prior" },
  });
  const before = await f.db.read("authority_operations");
  const calls = [...f.state.calls];
  await assert.rejects(
    f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" }),
    { error: "OperationConflict" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "stale.",
    }),
    { error: "OperationConflict" },
  );
  assert.deepEqual(await f.db.read("authority_operations"), before);
  assert.deepEqual(f.state.calls, calls);
  await f.recover();
  assert.equal(
    (
      await f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "selected.",
      })
    ).status,
    "complete",
  );
});

test("browser panel resumes the exact interrupted second move and rejects stale selection", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const current = await f.migration.status(f.actor, { did: f.row.did });
  await f.db.set("migration:history", "prior", {
    ...current,
    id: "prior",
    phase: "complete",
  });
  const { renderMigrationPanel } = await import("#entryway-ssr/pds-migration");
  const { createMigrationActions } =
    await import("../../dist/src/features/pds-migration/actions.mjs");
  const panel = renderMigrationPanel({
    servers: f.hosts,
    pdsId: f.row.pdsId,
    csrf: "csrf-value",
    did: f.row.did,
    migrationState: current,
    recoveryRequired: false,
    registry: true,
  }).body;
  assert.match(panel, /action="\/account\/migration-confirm"/);
  assert.match(panel, /name="csrf" value="csrf-value"/);
  assert.ok(panel.includes(`name="did" value="${f.row.did}"`));
  assert.ok(panel.includes(`name="operationId" value="${current.id}"`));
  assert.doesNotMatch(panel, /migration-proof|challengeId|name="token"/);
  const selection = panel.match(/name="operationId" value="([^"]+)"/)[1];
  const actions = createMigrationActions({
    config: f.config,
    migration: f.migration,
    accounts: { ...f.accounts, placement: { choices: async () => f.hosts } },
    console: { needed() {} },
  });
  const res = {
    set() {},
    status() {
      return this;
    },
    type() {
      return this;
    },
    send(html) {
      return html;
    },
  };
  const action = (operationId, principal = f.actor) =>
    actions["migration-confirm"]({
      res,
      account: f.row,
      browser: { csrf: "csrf-value" },
      principal,
      accountContext: { did: f.row.did },
      value: (key) => ({ pdsId: "pds2", operationId })[key] ?? "",
      token: () => {
        throw Error("OTP must not be read");
      },
    });
  const before = await f.db.read("authority_operations");
  const calls = [...f.state.calls];
  await assert.rejects(action("prior"), { error: "OperationConflict" });
  await assert.rejects(action(selection, { ...f.actor, did: "did:plc:other" }));
  assert.deepEqual(await f.db.read("authority_operations"), before);
  assert.deepEqual(f.state.calls, calls);
  await f.recover();
  assert.match(await action(selection), /migration complete/i);
  const successor = { ...current, id: "successor", phase: "authorized" };
  await f.db.set("migration:operations", `migrate:${f.row.did}`, successor);
  await f.db.set("migration:history", successor.id, successor);
  const transfers = createActiveDidTransferStore(f.db);
  assert.equal(
    await transfers.claim({
      did: f.row.did,
      operationId: successor.id,
      transferKind: "managed",
    }),
    true,
  );
  const successorCalls = [...f.state.calls];
  const successorAuthority = await f.db.read("authority_operations");
  await assert.rejects(action(selection), { error: "OperationConflict" });
  assert.deepEqual(
    await f.db.get("migration:operations", `migrate:${f.row.did}`),
    successor,
  );
  assert.deepEqual(await f.db.read("authority_operations"), successorAuthority);
  assert.deepEqual(f.state.calls, successorCalls);
});

test("return selects latest departure from the retained host, not the latest overall move", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const original = (await f.db.list("migration:history"))[0].value;
  const older = {
    ...original,
    id: crypto.randomUUID(),
    completedAt: new Date(
      Date.parse(original.completedAt) - 2000,
    ).toISOString(),
    retainedSource: { ...original.retainedSource, repoCommit: "stale-head" },
  };
  const other = {
    ...original,
    id: crypto.randomUUID(),
    sourcePdsId: "pds2",
    targetPdsId: "pds3",
    completedAt: new Date(
      Date.parse(original.completedAt) + 2000,
    ).toISOString(),
  };
  const refused = {
    id: crypto.randomUUID(),
    did: f.row.did,
    sourcePdsId: "pds1",
    targetPdsId: "pds3",
    phase: "refused",
    placementRefused: true,
  };
  await f.db.set("migration:history", older.id, older);
  await f.db.set("migration:history", other.id, other);
  await f.db.set("migration:history", refused.id, refused);
  f.newProof("pds1");
  assert.equal(
    (
      await f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      })
    ).status,
    "complete",
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.returnIntent.priorOperationId, original.id);
});

test("return refuses publication if retained-host history changes after import", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const predecessor = String(await cidForCbor(f.getCurrent()));
  f.state.failures.set("change-return-history", true);
  f.newProof("pds1");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { error: "OperationRecoveryRequired" },
  );
  assert.equal(String(await cidForCbor(f.getCurrent())), predecessor);
});

for (const fault of ["missing", "ambiguous", "newer-invalid", "incomplete"]) {
  test(`return fails closed for ${fault} retained-host history`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const original = (await f.db.list("migration:history"))[0].value;
    if (fault === "missing") {
      await f.db.set("migration:history", original.id, {
        ...original,
        sourcePdsId: "pds2",
      });
    } else {
      const newer = {
        ...original,
        id: crypto.randomUUID(),
        completedAt:
          fault === "ambiguous"
            ? original.completedAt
            : new Date(Date.parse(original.completedAt) + 1000).toISOString(),
        ...(fault === "incomplete" ? { phase: "authorized" } : {}),
        ...(fault === "newer-invalid"
          ? { sourcePdsUrl: "https://invalid.example/" }
          : {}),
      };
      await f.db.set("migration:history", newer.id, newer);
    }
    f.newProof("pds1");
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
      { error: "TargetAccountExists" },
    );
    assert.ok(!f.state.calls.includes("pds1/com.atproto.repo.importRepo"));
  });
}

test("three registered fake hosts return C inventory to retained A", async (t) => {
  const f = await fixture(t, { thirdHost: true, initialExtraRecord: true });
  const move = async (pdsId) => {
    f.newProof(pdsId);
    assert.equal(
      (
        await f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId,
          token: "migration-proof",
        })
      ).status,
      "complete",
    );
    return await f.db.get("migration:operations", `migrate:${f.row.did}`);
  };
  const first = await move("pds2");
  const retainedHead = f.state.source.commit;
  const second = await move("pds3");
  assert.notEqual(first.id, second.id);
  assert.equal(first.sourcePdsId, "pds1");
  assert.equal(second.sourcePdsId, "pds2");
  assert.equal(second.targetPdsId, "pds3");
  assert.equal(f.state.source.commit, retainedHead);
  const retainedBefore = await f.retainedRepo();
  assert.equal(String(retainedBefore.cid), retainedHead);
  assert.equal(
    await verifyCommitSig(retainedBefore.commit, f.sourceKey.did()),
    true,
  );
  const expected = await f.editThirdRepository();
  const auditBefore = await f.accounts.plcClient.getAuditableLog(f.row.did);
  const currentHead = String(await cidForCbor(f.getCurrent()));
  const returned = await move("pds1");
  assert.notEqual(returned.id, first.id);
  assert.notEqual(returned.id, second.id);
  assert.equal(returned.returnIntent.priorOperationId, first.id);
  assert.equal(returned.returnIntent.repoCommit, retainedHead);
  assert.equal(returned.returnIntent.signingKey, f.sourceKey.did());
  assert.equal(returned.plcOp.prev, currentHead);
  const auditAfter = await f.accounts.plcClient.getAuditableLog(f.row.did);
  assert.deepEqual(
    auditAfter.slice(0, -1).map((entry) => entry.cid),
    auditBefore.map((entry) => entry.cid),
  );
  assert.equal(auditAfter.length, auditBefore.length + 1);
  assert.equal(auditAfter.at(-1).cid, returned.plcOpCid);
  const repo = await f.retainedRepo();
  const actualCar = await blocksToCarFile(repo.cid, repo.storage.blocks);
  const inventory = (verified) =>
    verified.creates
      .map((item) => `${item.collection}/${item.rkey}/${item.cid}`)
      .sort();
  assert.deepEqual(
    inventory(await verifyRepoCar(actualCar, f.row.did, f.sourceKey.did())),
    inventory(await verifyRepoCar(expected.car, f.row.did, f.thirdKey.did())),
  );
  assert.equal(
    await repo.getRecord("app.bsky.feed.post", "deleted-away"),
    null,
  );
  assert.deepEqual([...f.state.source.references], [expected.cid]);
  assert.deepEqual(f.state.source.blobs.get(expected.cid), expected.bytes);
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.third.active, false);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal(
    (await createCustodyInventoryStorage(f.db).getByDid(f.row.did)).observation
      .headCid,
    returned.plcOpCid,
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
});

// Operator-authorized (host drain) managed move.
const drainMove = (f, overrides = {}) => ({
  did: f.row.did,
  sourcePdsId: "pds1",
  targetPdsId: "pds2",
  transferId: "transfer-1",
  drainId: "drain-1",
  ...overrides,
});
const userMove = (f) => ({
  did: f.row.did,
  pdsId: "pds2",
  token: "migration-proof",
});
const effects = async (f) =>
  JSON.stringify({
    calls: f.state.calls,
    account: await f.db.get("accounts", f.row.did),
    operations: await f.db.list("migration:operations"),
    history: await f.db.list("migration:history"),
    reservations: await f.db.read("pds_placement_reservations"),
    transfers: await f.db.read("active_did_transfers"),
    attempts: await f.db.read("external_operation_attempts"),
  });
const completedDrainMove = (f, transferId = "transfer-1") => ({
  did: f.row.did,
  transferId,
  pdsId: "pds2",
  status: "complete",
});
const countSigns = (f) => {
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  const counter = { signs: 0 };
  signer.signManagedMove = (...args) => {
    counter.signs++;
    return original(...args);
  };
  return counter;
};
// Exactly one operation was signed, and the PLC head is that operation, one
// link above the predecessor and equal to the journaled bytes.
const assertOnePlcOperation = async (f, predecessor, counter) => {
  assert.equal(counter.signs, 1);
  const head = f.getCurrent();
  const saved = await f.db.get("migration:history", "transfer-1");
  assert.equal(head.prev, String(await cidForCbor(predecessor)));
  assert.equal(String(await cidForCbor(head)), saved.plcOpCid);
  assert.deepEqual(head, saved.plcOp);
};
const createAccountCalls = (f) =>
  f.state.calls.filter(
    (call) => call === "pds2/com.atproto.server.createAccount",
  ).length;

test("a drain-authorized move ends in the owner's move end state with no proof and the drain recorded", async (t) => {
  const f = await fixture(t);
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(result, completedDrainMove(f));
  assert.equal(f.getProofUsed(), false);
  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.notEqual(f.state.target.commit, f.state.source.commit);
  assert.equal(await f.targetSignatureValid(), true);
  assert.deepEqual(
    [...f.state.target.blobs.keys()],
    [...f.state.source.blobs.keys()],
  );
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  assert.equal(await f.db.get("revocation", f.row.did), 2);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const saved = await f.db.get("migration:history", "transfer-1");
  assert.equal(operation.id, "transfer-1");
  assert.equal(saved.phase, "complete");
  assert.deepEqual(saved.authorization, {
    kind: "host-drain",
    drainId: "drain-1",
  });
  assert.equal("requestedPlcOp" in saved, false);
  assert.deepEqual(saved.retainedSource, {
    activated: false,
    repoCommit: saved.snapshot.status.repoCommit,
  });
  assert.equal(saved.sourceSigningKey, f.sourceKey.did());
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.deepEqual(await f.db.read("mail_outbox"), []);
  assert.ok(!f.state.calls.some((call) => call.includes("deleteAccount")));
});

for (const kemKey of [undefined, (await P256Keypair.create()).did()])
  test(`a drain move signs the same PLC operation form as the owner's move (${kemKey ? "destination reserves a KEM key" : "no KEM key"})`, async (t) => {
    const signedBy = async (name, start) => {
      let signed;
      await t.test(name, async (sub) => {
        const f = await fixture(sub);
        if (kemKey) f.state.kem = { pds2: { body: { kemKey } } };
        const predecessor = f.getCurrent();
        const signer = f.accounts.plcSigner;
        const original = signer.signManagedMove.bind(signer);
        let signs = 0;
        signer.signManagedMove = (...args) => {
          signs++;
          return original(...args);
        };
        await start(f);
        assert.equal(signs, 1);
        const op = f.getCurrent();
        assert.equal(
          op.prev,
          String(await cidForCbor(predecessor)),
          "the move extends the predecessor",
        );
        assert.deepEqual(op.rotationKeys, predecessor.rotationKeys);
        assert.equal(
          op.services.atproto_pds.endpoint,
          new URL(f.hosts[1].url).origin,
        );
        assert.equal(op.verificationMethods.atproto, f.targetKey.did());
        assert.equal(op.verificationMethods.atproto_kem, kemKey);
        await plc.assureValidSig(predecessor.rotationKeys, op);
        // Set aside what differs by construction: signature, predecessor link
        // and the per-fixture keys already checked above.
        const { sig, prev, rotationKeys, ...rest } = op;
        assert.ok(sig && prev && rotationKeys);
        signed = {
          fields: Object.keys(op).sort(),
          shape: {
            ...rest,
            verificationMethods: {
              ...rest.verificationMethods,
              atproto: "<destination repository key>",
            },
          },
        };
      });
      return signed;
    };
    const owner = await signedBy("owner move", (f) =>
      f.migration.importAccount(f.actor, userMove(f)),
    );
    const drain = await signedBy("drain move", (f) =>
      f.migration.moveForDrain(drainMove(f)),
    );
    assert.ok(owner && drain);
    assert.deepEqual(drain.fields, owner.fields);
    assert.deepEqual(drain.shape, owner.shape);
  });

test("repeating a completed drain move sends nothing and creates nothing", async (t) => {
  const f = await fixture(t);
  const first = await f.migration.moveForDrain(drainMove(f));
  const before = await effects(f);
  const again = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(again, first);
  assert.equal(await effects(f), before);
  assert.equal(createAccountCalls(f), 1);
});

test("repeating an interrupted drain move resumes the same move: one journal, one reservation, one PLC operation", async (t) => {
  const f = await fixture(t);
  const predecessor = f.getCurrent();
  const counter = countSigns(f);
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  let faulted = false;
  signer.signManagedMove = async (...args) => {
    const persist = args.pop();
    return original(...args, async (signed, facts, cid) => {
      await persist(signed, facts, cid);
      if (!faulted) {
        faulted = true;
        throw new Error("fault after signed journal commit before return");
      }
    });
  };
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /fault after signed journal/,
  );
  assert.equal(createAccountCalls(f), 0);
  assert.equal(
    (await f.migration.transferStatus("transfer-1")).phase,
    "authorized",
  );
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(result, completedDrainMove(f));
  assert.equal(createAccountCalls(f), 1);
  await assertOnePlcOperation(f, predecessor, counter);
  assert.equal((await f.db.list("migration:history")).length, 1);
  assert.equal((await f.db.read("pds_placement_reservations")).length, 1);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(
    (await f.db.get("migration:history", "transfer-1")).authorization.drainId,
    "drain-1",
  );
});

for (const [name, input] of [
  ["did", { did: "" }],
  ["sourcePdsId", { sourcePdsId: undefined }],
  ["targetPdsId", { targetPdsId: 7 }],
  ["transferId", { transferId: "" }],
  ["drainId", { drainId: null }],
])
  test(`a drain move without a usable ${name} is refused before anything is written`, async (t) => {
    const f = await fixture(t);
    const before = await effects(f);
    await assert.rejects(f.migration.moveForDrain(drainMove(f, input)), {
      error: "InvalidRequest",
      status: 400,
    });
    assert.equal(await effects(f), before);
    assert.deepEqual(f.state.calls, []);
  });

const refusals = [
  {
    name: "a source that is not the account's host",
    input: { sourcePdsId: "pds2", targetPdsId: "pds1" },
    code: "DrainAccountIneligible",
  },
  {
    name: "a deactivated account with a scheduled deletion",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, {
        ...f.row,
        status: "deactivated",
        deleteAfter: "2027-01-01T00:00:00.000Z",
      }),
    code: "DrainAccountIneligible",
    expected: {
      status: "deactivated",
      deleteAfter: "2027-01-01T00:00:00.000Z",
    },
  },
  {
    name: "a provisioning account",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, { ...f.row, status: "provisioning" }),
    code: "DrainAccountIneligible",
    expected: { status: "provisioning" },
  },
  {
    name: "a deleted account",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, { ...f.row, status: "deleted" }),
    code: "DrainAccountIneligible",
    expected: { status: "deleted" },
  },
  {
    name: "an unknown DID",
    input: { did: "did:plc:unknown" },
    code: "AuthorityNotManaged",
    status: 403,
  },
  {
    name: "another managed move pending for the DID",
    prepare: async (f) => {
      f.state.failures.set("pds2/com.atproto.server.createAccount", true);
      await assert.rejects(
        f.migration.importAccount(f.actor, userMove(f)),
        /connection loss/,
      );
    },
    input: { transferId: "transfer-2" },
    code: "OperationPending",
    pending: true,
  },
  {
    name: "an incoming transfer claim on the DID",
    prepare: async (f) => {
      assert.equal(
        await createActiveDidTransferStore(f.db).claim({
          did: f.row.did,
          operationId: "incoming-owner",
          transferKind: "incoming",
        }),
        true,
      );
    },
    code: "OperationConflict",
    claimed: true,
  },
];
for (const refusal of refusals)
  test(`a drain move for ${refusal.name} is refused with no effect`, async (t) => {
    const f = await fixture(t);
    await refusal.prepare?.(f);
    const before = await effects(f);
    const calls = f.state.calls.length;
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f, refusal.input)),
      { error: refusal.code, status: refusal.status ?? 409 },
    );
    assert.equal(await effects(f), before);
    assert.equal(f.state.calls.length, calls, "no request reaches any PDS");
    if (!refusal.pending) {
      assert.deepEqual(await f.db.list("migration:operations"), []);
      assert.deepEqual(await f.db.list("migration:history"), []);
      assert.deepEqual(await f.db.read("pds_placement_reservations"), []);
      assert.equal(
        (await f.db.read("active_did_transfers")).length,
        refusal.claimed ? 1 : 0,
      );
    }
    assert.equal(await f.migration.transferStatus("transfer-1"), null);
    assert.equal(await f.migration.transferStatus("transfer-2"), null);
    for (const [field, value] of Object.entries(refusal.expected ?? {}))
      assert.equal((await f.accounts.get(f.row.did))[field], value);
  });

test("an active account with an unverified email is moved", async (t) => {
  const f = await fixture(t);
  await f.db.set("accounts", f.row.did, { ...f.row, emailVerified: false });
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.equal(result.status, "complete");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
  assert.equal(f.getProofUsed(), false);
});

for (const [name, options, interrupt, stopped, needsRecovery] of [
  [
    "after the source freeze",
    {},
    (f) =>
      f.state.failures.set("pds1/com.atproto.admin.updateSubjectStatus", true),
    async (f) => {
      assert.equal(f.state.source.active, false);
      assert.equal(f.state.target.exists, false);
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    },
    true,
  ],
  [
    "after target creation with a lost response",
    {},
    (f) => f.state.failures.set("pds2/com.atproto.server.createAccount", true),
    async (f) => {
      assert.equal(f.state.target.exists, true);
      assert.equal(createAccountCalls(f), 1);
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    },
    true,
  ],
  [
    "after local completion",
    { interruptCompletion: true },
    () => {},
    async (f) => {
      assert.equal(
        (await f.db.get("migration:history", "transfer-1")).phase,
        "complete",
      );
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    },
    false,
  ],
])
  test(`a drain move interrupted ${name} is finished by reconcile with one PLC operation`, async (t) => {
    const f = await fixture(t, options);
    const predecessor = f.getCurrent();
    const counter = countSigns(f);
    interrupt(f);
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f)),
      /connection loss|Interrupted/,
    );
    await stopped(f);
    await f.reopen();
    let finished = (await f.migration.reconcile())[0];
    if (needsRecovery) {
      assert.equal(finished.status, "pending");
      await f.recover();
      finished = (await f.migration.reconcile())[0];
    }
    assert.equal(finished.status, "complete");
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(createAccountCalls(f), 1);
    await assertOnePlcOperation(f, predecessor, counter);
    assert.deepEqual(
      await f.migration.moveForDrain(drainMove(f)),
      completedDrainMove(f),
    );
    assert.equal((await f.db.list("migration:history")).length, 1);
    assert.equal((await f.db.read("pds_placement_reservations")).length, 1);
    assert.deepEqual(
      (await f.db.get("migration:history", "transfer-1")).authorization,
      { kind: "host-drain", drainId: "drain-1" },
    );
    assert.equal(f.getProofUsed(), false);
  });

test("transferStatus reports no move, the pending phase and error, then complete", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /connection loss/,
  );
  const pending = await f.migration.transferStatus("transfer-1");
  assert.deepEqual(Object.keys(pending).sort(), [
    "abandoned",
    "did",
    "id",
    "lastError",
    "phase",
    "sourcePdsId",
    "targetPdsId",
    "updatedAt",
  ]);
  assert.equal(pending.id, "transfer-1");
  assert.equal(pending.did, f.row.did);
  assert.equal(pending.phase, "operation-ready");
  assert.equal(pending.sourcePdsId, "pds1");
  assert.equal(pending.targetPdsId, "pds2");
  assert.ok(pending.lastError);
  assert.equal(await f.migration.transferStatus("transfer-2"), null);
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const finished = await f.migration.transferStatus("transfer-1");
  assert.equal(finished.phase, "complete");
  assert.equal(finished.lastError, null);
});

test("the owner's move still needs the owner and a valid proof for an account a drain move would accept", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.migration.importAccount(undefined, userMove(f)), {
    error: "Forbidden",
  });
  await assert.rejects(
    f.migration.importAccount(f.actor, { ...userMove(f), token: "wrong" }),
    { message: "InvalidToken" },
  );
  assert.equal(await f.migration.status(f.actor), null);
  assert.deepEqual(await f.db.list("migration:history"), []);
  assert.deepEqual(f.state.calls, []);
  assert.equal(
    (await f.migration.moveForDrain(drainMove(f))).status,
    "complete",
  );
});

const destinationRefusal = {
  error: "PdsLifecycleIneligible",
  status: 409,
  message: "The destination cannot accept a new migration",
};

test("a drain move refused at admission is refused again on replay and the spent id is never re-admitted; a new id completes", async (t) => {
  const f = await fixture(t);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-before-drain-move",
  );
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  const refused = await f.db.get("migration:history", "transfer-1");
  assert.equal(refused.phase, "refused");
  assert.equal(refused.placementRefused, true);
  assert.equal(
    (await f.migration.transferStatus("transfer-1")).phase,
    "refused",
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  assert.equal(await effects(f), before);

  await f.registryLifecycle.transition(
    "pds2",
    "enable",
    1,
    2,
    "reenable-for-drain-move",
  );
  const enabled = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  assert.equal(await effects(f), enabled, "the spent id stays refused");

  const result = await f.migration.moveForDrain(
    drainMove(f, { transferId: "transfer-2" }),
  );
  assert.deepEqual(result, completedDrainMove(f, "transfer-2"));
  assert.equal((await f.db.list("migration:history")).length, 2);
  assert.deepEqual(
    await f.db.get("migration:history", "transfer-1"),
    refused,
    "the refused record is kept unchanged",
  );
  assert.equal(
    (await f.db.get("migration:history", "transfer-2")).phase,
    "complete",
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

for (const state of ["complete", "unfinished"])
  for (const [name, overrides] of [
    ["another source host", { sourcePdsId: "pds3" }],
    ["another destination", { targetPdsId: "pds3" }],
    ["another DID", { did: "did:plc:other" }],
  ])
    test(`a ${state} drain move's id used for ${name} is a conflict with no effect`, async (t) => {
      const f = await fixture(t);
      if (state === "unfinished") {
        f.state.failures.set("pds2/com.atproto.server.createAccount", true);
        await assert.rejects(
          f.migration.moveForDrain(drainMove(f)),
          /connection loss/,
        );
      } else await f.migration.moveForDrain(drainMove(f));
      const before = await effects(f);
      await assert.rejects(f.migration.moveForDrain(drainMove(f, overrides)), {
        error: "OperationConflict",
        status: 409,
      });
      assert.equal(await effects(f), before);
    });

test("a saved unfinished drain move that is no longer the account's current move is a conflict with no effect", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /connection loss/,
  );
  await f.db.delete("migration:operations", `migrate:${f.row.did}`);
  const before = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationConflict",
    message: "Saved migration changed",
  });
  assert.equal(await effects(f), before);
});

test("a drain move whose source and destination are the same host is refused with no effect", async (t) => {
  const f = await fixture(t);
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(
      drainMove(f, { sourcePdsId: "pds1", targetPdsId: "pds1" }),
    ),
    { error: "InvalidPds", status: 400 },
  );
  assert.equal(await effects(f), before);
  assert.deepEqual(f.state.calls, []);
});

test("a drain move for an account with another account operation pending is refused with no effect", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.accounts.ownership.run(
      f.row.did,
      { kind: "status", request: { status: "deactivated" } },
      async () => {
        await f.accounts.ownership.checkpoint(
          "status-pending",
          { status: "deactivated" },
          true,
        );
        throw new Error("interrupted status change");
      },
    ),
    /interrupted status change/,
  );
  const before = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationPending",
    status: 409,
  });
  assert.equal(await effects(f), before);
  assert.deepEqual(f.state.calls, []);
  assert.deepEqual(await f.db.list("migration:history"), []);
});

test("replaying a completed drain move after the account moved on under another id answers the saved move with no effect", async (t) => {
  const f = await fixture(t, { thirdHost: true });
  const first = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(first, completedDrainMove(f));
  const onward = await f.migration.moveForDrain(
    drainMove(f, {
      sourcePdsId: "pds2",
      targetPdsId: "pds3",
      transferId: "transfer-2",
      drainId: "drain-2",
    }),
  );
  assert.deepEqual(onward, {
    ...completedDrainMove(f, "transfer-2"),
    pdsId: "pds3",
  });
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds3");
  const before = await effects(f);
  const operations = JSON.stringify(await f.db.read("authority_operations"));
  const replay = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(replay, first);
  assert.equal(await effects(f), before, "no PDS call and no stored change");
  assert.equal(
    JSON.stringify(await f.db.read("authority_operations")),
    operations,
    "no account operation was admitted",
  );
});

test("the retirement report reads the journal a real drain move writes", async (t) => {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { readRetirementBlockers } =
    await import("../../dist/src/database/drizzle/pds-retirement-blockers.js");
  const f = await fixture(t);
  // This fixture keeps its account in a key-value double. The report reads the
  // `accounts` table that the product's storage writes, so the move reads and
  // saves its account through that storage. Placement admission is not what
  // is under test here.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  assert.deepEqual(
    await f.migration.moveForDrain(drainMove(f)),
    completedDrainMove(f),
  );
  const source = await readRetirementBlockers(f.db, "pds1");
  // The journal says the move left pds1 and completed.
  assert.equal(source.retention.retainedSources, 1);
  assert.deepEqual(source.samples.retainedSources, [f.row.did]);
  assert.equal(source.operations.outboundMoves, 0);
  assert.deepEqual(source.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  const target = await readRetirementBlockers(f.db, "pds2");
  assert.equal(target.retention.retainedSources, 0);
  assert.deepEqual(target.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.deepEqual(target.samples.placements, [f.row.did]);
});

test("the drain worker moves a host's account with the real move and store, and completes the run after one PLC operation", async (t) => {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { createPdsDrainStore } =
    await import("../../dist/src/database/drizzle/pds-drain.js");
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const f = await fixture(t);
  // As in the retirement report test above: the drain store lists the
  // `accounts` table, so the move reads and saves its account through the
  // product storage that writes it.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const run = await drains.start("pds1", {
    revision: 1,
    expectedLifecycleVersion: 1,
    targetHostId: "pds2",
    commandKey: "drain-pds1",
  });
  assert.deepEqual(run.counts, {
    pending: 1,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  const predecessor = f.getCurrent();
  const log = (await f.accounts.plcClient.getAuditableLog()).length;
  const counter = countSigns(f);
  const drainHosts = createHostDrainer({
    hosts: async () => [{ hostId: "pds2" }, { hostId: "pds1" }],
    drains,
    move: (input) => f.migration.moveForDrain(input),
    transferStatus: (id) => f.migration.transferStatus(id),
    abandon: (id) => f.migration.abandonUnstarted(id),
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
  for (
    let pass = 0;
    pass < 3 && (await drains.read("pds1")).state === "active";
    pass++
  )
    await drainHosts();
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  // One move, and the item names it.
  const history = (await f.db.list("migration:history")).map(
    (entry) => entry.value,
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].phase, "complete");
  assert.deepEqual(history[0].authorization, {
    kind: "host-drain",
    drainId: run.id,
  });
  const items = await f.db.read("pds_host_drain_items");
  assert.equal(items.length, 1);
  assert.deepEqual(
    [
      items[0].did,
      items[0].state,
      items[0].transfer_id,
      items[0].last_error_code,
    ],
    [f.row.did, "complete", history[0].id, null],
  );
  // The account is on the destination, as the owner's own move leaves it.
  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.equal(f.getProofUsed(), false);
  assert.equal(createAccountCalls(f), 1);
  // Exactly one PLC operation was added: the head extends the predecessor and
  // is the journaled operation.
  assert.equal(counter.signs, 1);
  assert.equal((await f.accounts.plcClient.getAuditableLog()).length, log + 1);
  const head = f.getCurrent();
  assert.equal(head.prev, String(await cidForCbor(predecessor)));
  assert.deepEqual(head, history[0].plcOp);
});

// A drain move is admitted by its run.
test("a drain move whose run does not admit it is refused before anything is written", async (t) => {
  const f = await fixture(t);
  const asked = [];
  f.authorizeDrainMove = async (input) => {
    asked.push(input);
    throw new Error("PdsDrainConflict");
  };
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /PdsDrainConflict/,
  );
  assert.deepEqual(asked, [
    { drainId: "drain-1", did: f.row.did, transferId: "transfer-1" },
  ]);
  assert.equal(await effects(f), before);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

test("a drain move is refused before anything is written when the migration has nobody to ask about its run", async (t) => {
  // A migration built without the drain store's answer admits no drain move.
  const f = await fixture(t, { drainAdmission: false });
  const untouched = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "PdsDrainConflict",
    status: 409,
  });
  assert.equal(await effects(f), untouched);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

test("a drain move fails closed before anything is written when accounts lacks readCurrentDepartureHold", async (t) => {
  const f = await fixture(t);
  delete f.accounts.readCurrentDepartureHold;
  const untouched = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "PdsDrainConflict",
    status: 409,
  });
  assert.equal(await effects(f), untouched);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

/** The fixture with its account in the `accounts` table that the drain store
 * lists, and a real drain store whose answer the move asks. `asked` records
 * every admission the move asks for. `startDrain` starts a run on pds1, to
 * pds2 unless told otherwise. With `thirdHost` a third PDS, pds3, is
 * registered. */
async function drainStoreFixture(t, { thirdHost = false } = {}) {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { createPdsDrainStore } =
    await import("../../dist/src/database/drizzle/pds-drain.js");
  const f = await fixture(t, { thirdHost });
  // As in the retirement report test: the drain store lists the `accounts`
  // table, so the move reads and saves its account through the product
  // storage that writes it.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const asked = [];
  f.authorizeDrainMove = (input) => {
    asked.push(input);
    return drains.assertAdmitted(input.drainId, input.did, input.transferId);
  };
  const startDrain = async (commandKey, targetHostId = "pds2") =>
    drains.start("pds1", {
      revision: 1,
      expectedLifecycleVersion: (await f.registryClient.readHost("pds1"))
        .lifecycleVersion,
      targetHostId,
      commandKey,
    });
  return { f, drains, asked, startDrain };
}

test("with the real drain store a new move is refused once its run is cancelled, and a move that already exists is resumed after the cancel and ends its item complete", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, asked, startDrain } = await drainStoreFixture(t);
  const did = f.row.did;
  // Admitted, then cancelled before the move wrote anything.
  const first = await startDrain("drain-pds1");
  await drains.recordAdmitted(first.id, did, "transfer-1");
  await drains.cancel("pds1", first.id, first.version);
  const refused = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f, { drainId: first.id })),
    /PdsDrainConflict/,
  );
  assert.deepEqual(asked, [
    { drainId: first.id, did, transferId: "transfer-1" },
  ]);
  assert.equal(await effects(f), refused);
  assert.deepEqual(f.state.calls, []);

  // A new run. Its move is admitted by the store and starts, then stops
  // unfinished once its journal is written.
  const second = await startDrain("drain-pds1-again");
  const move = () =>
    f.migration.moveForDrain(
      drainMove(f, { drainId: second.id, transferId: "transfer-2" }),
    );
  await drains.recordAdmitted(second.id, did, "transfer-2");
  asked.length = 0;
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  let stopped = false;
  signer.signManagedMove = (...args) =>
    original(...args.slice(0, -1), async (...saved) => {
      await args.at(-1)(...saved);
      if (!stopped) {
        stopped = true;
        throw new Error("stopped after the signed journal");
      }
    });
  await assert.rejects(move(), /stopped after the signed journal/);
  assert.deepEqual(asked, [
    { drainId: second.id, did, transferId: "transfer-2" },
  ]);
  assert.equal(
    (await f.migration.transferStatus("transfer-2")).phase,
    "authorized",
  );
  // The cancel leaves that item to finish.
  const cancelled = await drains.cancel("pds1", second.id, second.version);
  assert.equal(cancelled.finishing, 1);
  // The store would refuse the move now. The move that exists is not asked.
  f.authorizeDrainMove = async () => {
    throw new Error("asked again");
  };
  assert.deepEqual(await move(), completedDrainMove(f, "transfer-2"));
  assert.equal((await f.accounts.get(did)).pdsId, "pds2");
  // The worker's pass over the cancelled run records what became of the item.
  const drainHosts = createHostDrainer({
    hosts: async () => [{ hostId: "pds1" }],
    drains,
    move: async () => {
      throw new Error("nothing may be started for a cancelled run");
    },
    transferStatus: (id) => f.migration.transferStatus(id),
    abandon: (id) => f.migration.abandonUnstarted(id),
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
  await drainHosts();
  const after = await drains.read("pds1");
  assert.equal(after.state, "cancelled");
  assert.equal(after.version, second.version + 1);
  assert.equal(after.finishing, 0);
  assert.deepEqual(after.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  const item = (await f.db.read("pds_host_drain_items")).find(
    (stored) => stored.drain_id === second.id,
  );
  assert.deepEqual(
    [item.state, item.transfer_id, item.last_error_code],
    ["complete", "transfer-2", null],
  );
  assert.equal(createAccountCalls(f), 1);
});

// Pauses the nth read of one account until released; the earlier reads pass.
// The account row is read after the pause, as a caller would see it then.
const holdAccountRead = (t, f, did, readNumber) => {
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  t.mock.method(f.accounts, "get", async (queried) => {
    if (queried === did && ++reads === readNumber) {
      held.resolve();
      await release.promise;
    }
    return await f.db.get("accounts", queried);
  });
  return { held: held.promise, release: () => release.resolve() };
};

test("a transfer id taken by another account between planning and admission is a conflict and keeps the first record", async (t) => {
  const f = await fixture(t);
  const other = {
    ...f.row,
    did: "did:plc:other",
    handle: "bob.entryway.atmosbox.test",
    email: "bob@example.com",
  };
  await f.db.set("accounts", other.did, other);
  const hold = holdAccountRead(t, f, other.did, 2);
  // The second account plans with a free id, then stops before its admission.
  const second = f.migration.moveForDrain(drainMove(f, { did: other.did }));
  await hold.held;
  const first = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(first, completedDrainMove(f));
  const record = await f.db.get("migration:history", "transfer-1");
  const before = await effects(f);
  hold.release();
  await assert.rejects(second, {
    error: "OperationConflict",
    message: "The transfer id was already used",
    status: 409,
  });
  assert.deepEqual(
    await f.db.get("migration:history", "transfer-1"),
    record,
    "the first move's record is kept",
  );
  assert.deepEqual(
    (await f.db.list("migration:history")).map(({ value }) => value.id),
    ["transfer-1"],
  );
  assert.equal((await f.migration.transferStatus("transfer-1")).did, f.row.did);
  assert.deepEqual(await f.db.get("accounts", other.did), other);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  await f.migration.moveForDrain(drainMove(f));
  assert.equal(await effects(f), before, "the first move still replays");
});

test("a repeated drain move whose account completed it after the history was read answers the saved move", async (t) => {
  const f = await fixture(t);
  const hold = holdAccountRead(t, f, f.row.did, 1);
  const input = drainMove(f, { transferId: "transfer-2" });
  // This call reads no history for the id, then stops before planning.
  const late = f.migration.moveForDrain(input);
  await hold.held;
  const first = await f.migration.moveForDrain(input);
  assert.deepEqual(first, completedDrainMove(f, "transfer-2"));
  const before = await effects(f);
  hold.release();
  assert.deepEqual(await late, first);
  assert.equal(await effects(f), before, "no PDS call and no stored change");
  assert.equal((await f.db.list("migration:history")).length, 1);
});

// Giving up a move that has not started, after a drain is cancelled.

/** Stops a drain move the moment its destination has answered its probe, as a
 * crash between that answer and the next step would. Nothing but the probe
 * has run. Returns the move's saved journal entry, still unfinished. */
async function stopAfterProbe(f, input = drainMove(f)) {
  const created = createAccountCalls(f);
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  try {
    await assert.rejects(
      f.migration.moveForDrain(input),
      /crash after the probe/,
    );
  } finally {
    client.getLastOp = getLastOp;
  }
  const saved = await f.db.get("migration:history", input.transferId);
  const attempts = f.db.tables.external_operation_attempts;
  assert.deepEqual(
    (
      await f.db.read("external_operation_attempts", {
        where: eq(attempts.operation_id, saved.authorityOperationId),
      })
    ).map((attempt) => [attempt.step, attempt.state]),
    [["probe-target", "acknowledged"]],
  );
  assert.equal(createAccountCalls(f), created);
  return saved;
}

/** What an abandoned move leaves behind: in both journal namespaces it ended
 * `refused` with `abandoned`, its reservation is released, its DID's transfer
 * claim is gone, and its authority operation is complete. */
async function assertAbandoned(f, transferId) {
  const saved = await f.db.get("migration:history", transferId);
  assert.equal(saved.phase, "refused");
  assert.equal(saved.abandoned, true);
  assert.deepEqual(
    await f.db.get("migration:operations", `migrate:${saved.did}`),
    saved,
    "both journal namespaces hold the same refused move",
  );
  const reservations = f.db.tables.pds_placement_reservations;
  assert.deepEqual(
    (
      await f.db.read("pds_placement_reservations", {
        where: eq(reservations.operation_id, saved.authorityOperationId),
      })
    ).map((reservation) => reservation.state),
    ["released"],
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  const operations = f.db.tables.authority_operations;
  const [operation] = await f.db.read("authority_operations", {
    where: eq(operations.id, saved.authorityOperationId),
  });
  assert.equal(operation.state, "complete");
  assert.equal(operation.pending, false);
  assert.deepEqual(await f.db.read("operation_admissions"), []);
}

/** The columns the ownership layer rewrites whenever an authority operation is
 * taken. An abandon takes the move's operation before it answers `kept`. */
const ownerColumns = [
  "worker_id",
  "attempt_id",
  "fence",
  "attempt_count",
  "lease_expires_at",
  "updated_at",
  "last_error_code",
];
const byText = (a, b) =>
  Number(JSON.stringify(a) > JSON.stringify(b)) -
  Number(JSON.stringify(a) < JSON.stringify(b));
/** Every row of every table, as text, to compare a database before and after
 * a call that must change nothing. */
async function everyTable(db) {
  const all = {};
  for (const table of Object.keys(db.tables)) {
    all[table] = (await db.read(table))
      .map((row) =>
        table === "authority_operations"
          ? Object.fromEntries(
              Object.entries(row).filter(
                ([column]) => !ownerColumns.includes(column),
              ),
            )
          : row,
      )
      .sort(byText);
  }
  return JSON.stringify(all);
}

/** The four custody tables, as text. */
const custodyTables = async (f) =>
  JSON.stringify(
    await Promise.all(
      [
        "custody_observations",
        "custody_history",
        "custody_operations",
        "migration_custody_inventory",
      ].map((table) => f.db.read(table)),
    ),
  );

// Once without the custody observation the product's accounts record before
// a move signs, and once with it. The observation is the one trace an abandon
// keeps on purpose, and the DID must move again all the same.
for (const observeCustody of [false, true])
  test(`a move stopped after its acknowledged probe is abandoned, ${observeCustody ? "with" : "without"} the custody observation the move recorded: its reservation and its claim are released, its journal is refused and abandoned, its authority operation is complete, and nothing reaches a PDS or the directory; the DID then moves to the same destination and back`, async (t) => {
    const f = await fixture(t, { observeCustody });
    await stopAfterProbe(f);
    const account = await f.accounts.get(f.row.did);
    const calls = f.state.calls.length;
    const directory = f.accounts.plcClient;
    let reads = 0;
    for (const method of ["getLastOp", "getAuditableLog"]) {
      const read = directory[method];
      directory[method] = async (...args) => {
        reads++;
        return read(...args);
      };
    }
    const custody = await custodyTables(f);
    assert.equal(
      JSON.parse(custody)[0].length > 0,
      observeCustody,
      "an observation is recorded only when the fixture observes custody",
    );
    assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
    assert.equal(f.state.calls.length, calls, "nothing was sent to either PDS");
    assert.equal(reads, 0, "nothing was sent to the directory");
    assert.equal(await custodyTables(f), custody);
    await assertAbandoned(f, "transfer-1");
    assert.deepEqual(await f.accounts.get(f.row.did), account);
    // A later ordinary move of that DID to the same destination succeeds, ...
    f.newProof("pds2");
    assert.equal(
      (await f.migration.importAccount(f.actor, userMove(f))).status,
      "complete",
    );
    // ... and so does a later move back to its first host. The abandoned move
    // is not a departure from it.
    assert.deepEqual(
      await f.migration.moveForDrain(
        drainMove(f, {
          sourcePdsId: "pds2",
          targetPdsId: "pds1",
          transferId: "transfer-2",
          drainId: "drain-2",
        }),
      ),
      { ...completedDrainMove(f, "transfer-2"), pdsId: "pds1" },
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });

test("a move back to a retained host that had saved its return intent is abandoned, and a later move back to that host succeeds", async (t) => {
  const f = await fixture(t);
  await f.migration.moveForDrain(drainMove(f));
  const back = (transferId) =>
    drainMove(f, {
      sourcePdsId: "pds2",
      targetPdsId: "pds1",
      transferId,
      drainId: `drain-${transferId}`,
    });
  // The way back stops once it has read the retained host and saved what it
  // saw, before anything was signed.
  const returning = await stopAfterProbe(f, back("transfer-2"));
  assert.equal(returning.phase, "return-pending");
  assert.ok(returning.returnIntent);
  assert.equal(await f.migration.abandonUnstarted("transfer-2"), "abandoned");
  await assertAbandoned(f, "transfer-2");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.deepEqual(await f.migration.moveForDrain(back("transfer-3")), {
    ...completedDrainMove(f, "transfer-3"),
    pdsId: "pds1",
  });
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("a move whose probe attempt was rejected is abandoned the same way", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  const attempts = f.db.tables.external_operation_attempts;
  await f.db.update(
    "external_operation_attempts",
    {
      state: "rejected",
      result: JSON.stringify({
        status: 400,
        error: "InvalidRequest",
        reason: "invalid-signature",
      }),
    },
    eq(attempts.operation_id, saved.authorityOperationId),
  );
  assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
  await assertAbandoned(f, "transfer-1");
});

for (const [when, options, refuse, probes, replay] of [
  [
    "before its probe",
    { drainAfterReserve: true },
    (f) => f.migration.importAccount(f.actor, userMove(f)),
    [],
    destinationRefusal,
  ],
  [
    "after its probe",
    { drainAfterProbe: true },
    (f) => f.migration.moveForDrain(drainMove(f)),
    ["probe-target"],
    { error: "OperationConflict", status: 409 },
  ],
])
  test(`a move the destination refused after admission, ${when}, is abandoned, and its DID moves once the destination is enabled again`, async (t) => {
    const f = await fixture(t, options);
    await assert.rejects(refuse(f), { error: "PdsLifecycleIneligible" });
    const saved = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.notEqual(saved.phase, "refused", "the move is left unfinished");
    const [reservation] = await f.db.read("pds_placement_reservations");
    assert.equal(reservation.state, "refused");
    // After the probe the destination refused the key reservation itself: the
    // saved dispatch input names it, and no attempt of it was recorded.
    if (when === "after its probe")
      assert.match(reservation.dispatch_input, /reserve-target-key:/);
    const attempts = f.db.tables.external_operation_attempts;
    assert.deepEqual(
      (
        await f.db.read("external_operation_attempts", {
          where: eq(attempts.operation_id, saved.authorityOperationId),
        })
      ).map((attempt) => attempt.step),
      probes,
    );
    await f.registryLifecycle.transition("pds2", "enable", 1, 2, "enable");
    assert.equal(await f.migration.abandonUnstarted(saved.id), "abandoned");
    await assertAbandoned(f, saved.id);
    // The spent id still answers as a refused id, and starts nothing.
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f, { transferId: saved.id })),
      replay,
    );
    // A later move of the DID succeeds.
    f.newProof("pds2");
    assert.equal(
      (await f.migration.importAccount(f.actor, userMove(f))).status,
      "complete",
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  });

/** Stops a drain move after its probe and writes `changes` into its journal,
 * in both namespaces. */
const rewriteJournal = async (f, changes) => {
  const saved = await stopAfterProbe(f);
  const rewritten = { ...saved, ...changes };
  await f.db.set("migration:history", saved.id, rewritten);
  await f.db.set("migration:operations", `migrate:${f.row.did}`, rewritten);
};

/** Moves that cannot be given up, each as a test leaves it. */
const startedMoves = [
  {
    name: "its probe attempt is still dispatched",
    prepare: async (f) => {
      f.state.failures.set("probe-loss", true);
      await assert.rejects(f.migration.moveForDrain(drainMove(f)));
    },
  },
  {
    name: "its probe attempt is recovery-approved",
    prepare: async (f) => {
      f.state.failures.set("probe-loss", true);
      await assert.rejects(f.migration.moveForDrain(drainMove(f)));
      await f.recover("observe");
    },
  },
  {
    name: "a reserve-target-key attempt exists",
    prepare: async (f) => {
      f.state.failures.set("pds2/com.atproto.server.reserveSigningKey", true);
      await assert.rejects(
        f.migration.moveForDrain(drainMove(f)),
        /connection loss/,
      );
    },
  },
  {
    name: "its journal holds a signed operation",
    prepare: (f) =>
      rewriteJournal(f, { plcOp: f.getCurrent(), plcOpCid: "signed" }),
  },
  {
    name: "its journal says it is complete",
    prepare: (f) => rewriteJournal(f, { phase: "complete" }),
  },
  {
    name: "its journal says it was refused",
    prepare: (f) => rewriteJournal(f, { phase: "refused" }),
  },
  {
    name: "it is complete",
    prepare: (f) => f.migration.moveForDrain(drainMove(f)),
  },
  {
    name: "its id names no move",
    transferId: "transfer-none",
    prepare: async () => {},
  },
  {
    name: "its account is on another host",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.set("accounts", f.row.did, { ...f.row, pdsId: "pds2" });
    },
  },
  {
    name: "its account no longer has the status it had at admission",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.set("accounts", f.row.did, {
        ...f.row,
        status: "deactivated",
      });
    },
  },
  {
    name: "it is no longer its account's current move",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.delete("migration:operations", `migrate:${f.row.did}`);
    },
  },
  {
    name: "its DID's transfer claim is gone",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.remove(
        "active_did_transfers",
        eq(f.db.tables.active_did_transfers.did, f.row.did),
      );
    },
  },
];
for (const { name, transferId = "transfer-1", prepare } of startedMoves)
  test(`a move is kept, with nothing changed, when ${name}`, async (t) => {
    const f = await fixture(t);
    await prepare(f);
    const before = await everyTable(f.db);
    const calls = f.state.calls.length;
    assert.equal(await f.migration.abandonUnstarted(transferId), "kept");
    assert.equal(await everyTable(f.db), before);
    assert.equal(f.state.calls.length, calls);
  });

test("a move is kept while another worker holds its operation, and is abandoned once that worker has let go of it", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  const other = createOperationOwnership({
    store: createOperationOwnershipStore(f.db),
  });
  let letGo;
  const held = new Promise((resolve) => {
    letGo = resolve;
  });
  let hasTaken;
  const taken = new Promise((resolve) => {
    hasTaken = resolve;
  });
  const holding = other.resumePending(
    saved.did,
    saved.authorityOperationId,
    { kind: "managed-migration", request: { targetPdsId: saved.targetPdsId } },
    async () => {
      hasTaken();
      await held;
    },
  );
  await Promise.race([taken, holding]);
  try {
    const before = await everyTable(f.db);
    assert.equal(await f.migration.abandonUnstarted("transfer-1"), "kept");
    assert.equal(await everyTable(f.db), before);
  } finally {
    letGo();
    await holding;
  }
  assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
  await assertAbandoned(f, "transfer-1");
});

// Two workers on two connections: PostgreSQL only. A held pass that a failed
// assertion leaves pending must fail the test, not hang the suite.
const postgresqlOnly = {
  skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
  timeout: 120_000,
};

test(
  "on two connections an abandon cannot take a move's operation while a resume holds it: the resume finishes the move and nothing of the abandon remains",
  postgresqlOnly,
  async (t) => {
    const f = await fixture(t);
    await stopAfterProbe(f);
    // The resume parks after its probe, where the move could still be given
    // up if the abandon could reach it.
    const client = f.accounts.plcClient;
    const getLastOp = client.getLastOp;
    let parked;
    const parking = new Promise((resolve) => {
      parked = resolve;
    });
    let go;
    const gate = new Promise((resolve) => {
      go = resolve;
    });
    client.getLastOp = async (...args) => {
      parked();
      await gate;
      return getLastOp(...args);
    };
    const resuming = f.migration.reconcile();
    // The resume must be parked when the abandon runs. One that ended first
    // would prove nothing: the move would be complete and kept either way.
    assert.equal(
      await Promise.race([
        parking.then(() => "parked"),
        resuming.then(
          () => "ended",
          (error) => `failed: ${error.message}`,
        ),
      ]),
      "parked",
    );
    try {
      const abandoner = await f.build(
        f.peer,
        createOperationOwnership({
          store: createOperationOwnershipStore(f.peer),
        }),
      );
      const before = await everyTable(f.db);
      assert.equal(await abandoner.abandonUnstarted("transfer-1"), "kept");
      assert.equal(await everyTable(f.db), before);
    } finally {
      go();
      client.getLastOp = getLastOp;
    }
    assert.equal((await resuming)[0].status, "complete");
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(createAccountCalls(f), 1);
  },
);

test(
  "on two connections a resume cannot take a move's operation while an abandon holds it: the abandon ends the move and the resume does not run",
  postgresqlOnly,
  async (t) => {
    const f = await fixture(t);
    await stopAfterProbe(f);
    // The abandon parks once it has taken the operation, before it writes.
    const peerStore = createOperationOwnershipStore(f.peer);
    let parked;
    const parking = new Promise((resolve) => {
      parked = resolve;
    });
    let go;
    const gate = new Promise((resolve) => {
      go = resolve;
    });
    let first = true;
    const abandoner = await f.build(
      f.peer,
      createOperationOwnership({
        store: {
          ...peerStore,
          async acquire(request) {
            const claim = await peerStore.acquire(request);
            if (first) {
              first = false;
              parked();
              await gate;
            }
            return claim;
          },
        },
      }),
    );
    const abandoning = abandoner.abandonUnstarted("transfer-1");
    await Promise.race([parking, abandoning]);
    try {
      // The resume asks for the same operation while the abandon holds it.
      const resumer = await f.build(
        f.db,
        createOperationOwnership({
          store: createOperationOwnershipStore(f.db),
        }),
      );
      assert.deepEqual(await resumer.reconcile(), [
        { did: f.row.did, status: "pending", error: "OperationPending" },
      ]);
      go();
      assert.equal(await abandoning, "abandoned");
    } finally {
      go();
    }
    await assertAbandoned(f, "transfer-1");
    assert.equal(createAccountCalls(f), 0);
  },
);

test("transferStatus says whether a move was abandoned, and a drain move under the abandoned id is refused and starts nothing", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  assert.equal((await f.migration.transferStatus(saved.id)).abandoned, false);
  assert.equal(await f.migration.abandonUnstarted(saved.id), "abandoned");
  const status = await f.migration.transferStatus(saved.id);
  assert.equal(status.phase, "refused");
  assert.equal(status.abandoned, true);
  const before = await everyTable(f.db);
  const calls = f.state.calls.length;
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationConflict",
    status: 409,
  });
  assert.equal(await everyTable(f.db), before);
  assert.equal(f.state.calls.length, calls);
});

test("with the real drain store a cancelled run gives up the move that stopped after its probe: the item is abandoned, the account stays on its host as it was, and a new drain to another destination moves it", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, startDrain } = await drainStoreFixture(t, {
    thirdHost: true,
  });
  const did = f.row.did;
  const account = await f.accounts.get(did);
  const source = { ...f.state.source };
  const worker = (destination) =>
    createHostDrainer({
      hosts: async () => [{ hostId: "pds1" }],
      drains,
      move: (input) => f.migration.moveForDrain(input),
      transferStatus: (id) => f.migration.transferStatus(id),
      abandon: (id) => f.migration.abandonUnstarted(id),
      sourceReadable: async () => true,
      destinationEligible: async (hostId) => hostId === destination,
    });
  const run = await startDrain("drain-pds1");
  const item = async () =>
    (await f.db.read("pds_host_drain_items")).find(
      (row) => row.drain_id === run.id,
    );
  // The move stops the moment its destination answered the probe.
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  await worker("pds2")();
  client.getLastOp = getLastOp;
  const stopped = await item();
  assert.deepEqual(
    [stopped.state, stopped.transfer_id !== null, stopped.last_error_code],
    ["admitted", true, "DrainMoveFailed"],
  );
  // The operator cancels. The pass over the cancelled run gives the move up.
  assert.equal((await drains.cancel("pds1", run.id, run.version)).finishing, 1);
  await worker("pds2")();
  const givenUp = await item();
  assert.deepEqual(
    [givenUp.state, givenUp.transfer_id, givenUp.last_error_code],
    ["abandoned", stopped.transfer_id, null],
  );
  const cancelled = await drains.read("pds1");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.finishing, 0);
  assert.deepEqual(cancelled.counts, {
    pending: 0,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 1,
  });
  assert.deepEqual(cancelled.errors, []);
  await assertAbandoned(f, stopped.transfer_id);
  assert.deepEqual(await f.accounts.get(did), account);
  assert.deepEqual({ ...f.state.source }, source);
  assert.equal(await f.db.get("revocation", did), null);
  // A new drain to another destination moves the account from where it
  // stayed.
  const next = await startDrain("drain-pds1-again", "pds3");
  assert.deepEqual(next.counts, {
    pending: 1,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  for (
    let pass = 0;
    pass < 3 && (await drains.read("pds1")).state === "active";
    pass++
  )
    await worker("pds3")();
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  assert.equal((await f.accounts.get(did)).pdsId, "pds3");
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds3/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

test("with the real drain store a new run started before the next pass no longer strands the older run: the older cancelled run's unstarted move is given up, and the new run then moves the account", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, startDrain } = await drainStoreFixture(t, {
    thirdHost: true,
  });
  const did = f.row.did;
  const worker = (destination) =>
    createHostDrainer({
      hosts: async () => [{ hostId: "pds1" }],
      drains,
      move: (input) => f.migration.moveForDrain(input),
      transferStatus: (id) => f.migration.transferStatus(id),
      abandon: (id) => f.migration.abandonUnstarted(id),
      sourceReadable: async () => true,
      destinationEligible: async (hostId) => hostId === destination,
    });
  const item = async (drainId) =>
    (await f.db.read("pds_host_drain_items")).find(
      (row) => row.drain_id === drainId && row.did === did,
    );
  const first = await startDrain("drain-pds1");
  // The move stops the moment its destination answered the probe.
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  await worker("pds2")();
  client.getLastOp = getLastOp;
  const stopped = await item(first.id);
  assert.deepEqual(
    [stopped.state, stopped.last_error_code],
    ["admitted", "DrainMoveFailed"],
  );
  await drains.cancel("pds1", first.id, first.version);
  // A new run starts before any pass over the cancelled one. From here on it
  // is the host's current run.
  const second = await startDrain("drain-pds1-again", "pds3");
  assert.equal((await drains.read("pds1")).id, second.id);
  assert.equal((await item(first.id)).state, "admitted");
  // The first pass works the new run, whose move is refused while the old
  // move is pending, and then settles the older run.
  await worker("pds3")();
  const waiting = await item(second.id);
  assert.deepEqual(
    [
      waiting.state,
      waiting.transfer_id !== stopped.transfer_id,
      waiting.last_error_code,
    ],
    ["admitted", true, "OperationPending"],
  );
  const givenUp = await item(first.id);
  assert.deepEqual(
    [givenUp.state, givenUp.transfer_id, givenUp.last_error_code],
    ["abandoned", stopped.transfer_id, null],
  );
  assert.deepEqual(await drains.cancelledWithAdmitted("pds1"), []);
  await assertAbandoned(f, stopped.transfer_id);
  // The next pass starts the new run's move under the id it kept, and the
  // account moves.
  await worker("pds3")();
  const moved = await item(second.id);
  assert.deepEqual(
    [moved.state, moved.transfer_id, moved.last_error_code],
    ["complete", waiting.transfer_id, null],
  );
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.equal((await f.accounts.get(did)).pdsId, "pds3");
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds3/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

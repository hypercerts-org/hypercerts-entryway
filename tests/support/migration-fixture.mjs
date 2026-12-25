import {
  Repo,
  MemoryBlockstore,
  blocksToCarFile,
  readCarWithRoot,
  verifyCommitSig,
} from "@atproto/repo";
import { readRepoStar, readSpaceMetaStar } from "@atproto/space";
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
    thirdInternalUrl = "https://pds3.example/",
    drainAdmission = true,
    observeCustody = false,
    canonicalGenesisPds = false,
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
      internalUrl: thirdInternalUrl,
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
      ...(thirdHost
        ? [
            ["https://pds3.example", ["127.0.0.1"]],
            [new URL(thirdInternalUrl).origin, ["127.0.0.1"]],
          ]
        : []),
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
    pds: canonicalGenesisPds ? new URL(hosts[0].url).origin : hosts[0].url,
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
      getDocument: async (did) => state.remoteDocuments.get(did) ?? null,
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
    chargeBlobCheck(actor) {
      assert.equal(actor.did, row.did);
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
  const makeNode = (base) => ({
    ...base,
    spacesSupported: false,
    spaces: new Map(),
    spaceBlobs: new Map(),
    spaceReferences: new Set(),
  });
  const state = {
    source: makeNode({
      exists: true,
      active: true,
      imported: true,
      blob: true,
      blobs: new Map([[blobCid, blob]]),
      references: new Set([blobCid]),
      commit: sourceRepo.cid.toString(),
    }),
    target: makeNode({
      exists: false,
      active: false,
      imported: false,
      blob: false,
      blobs: new Map(),
      references: new Set(),
      commit: targetRepo.cid.toString(),
    }),
    third: makeNode({
      exists: false,
      active: false,
      imported: false,
      blob: false,
      blobs: new Map(),
      references: new Set(),
      commit: thirdRepo.cid.toString(),
    }),
    /** Blobs that no host hands out, though it lists them. */
    takenDownBlobs: new Set(),
    remoteDocuments: new Map(),
    spaceNotifications: [],
    failures: new Map(),
    calls: [],
    /** The accounts that a token may name. */
    dids: new Set([row.did]),
  };
  const hostRole = (pds) => {
    if (pds.id === "pds1") return "source";
    if (pds.id === "pds2") return "target";
    return "third";
  };
  const hostKeys = { source: sourceKey, target: targetKey, third: thirdKey };
  const invalidSwap = () =>
    Response.json({ error: "InvalidSwap" }, { status: 400 });
  const savedOperation = () =>
    db.get("migration:operations", `migrate:${row.did}`);
  // A return that has retained its publication and imported blobs, but has not
  // yet activated the original host.
  const returnActivationPending = async () => {
    const saved = await savedOperation();
    return Boolean(
      saved?.retainedPublicationCid && saved.phase === "blobs-imported",
    );
  };
  const verifyBearer = async (authorization, pds) => {
    const { payload, protectedHeader } = await jwtVerify(
      authorization.slice(7),
      publicKey,
      {
        audience: pds.did,
        issuer: config.issuer,
      },
    );
    assert.ok(state.dids.has(payload.sub));
    assert.equal(payload.scope, "com.atproto.access");
    assert.equal(protectedHeader.typ, "at+jwt");
    assert.ok(payload.exp - payload.iat <= 60);
  };
  const sourceStatusFaults = async (node) => {
    if (state.failures.get("source-freeze-noop")) node.active = true;
    if (!state.target.active) return;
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
  };
  const observeTargetProbe = async () => {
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
  };
  const drainSourceDuringReturnProbe = async () => {
    if (!state.failures.get("drain-return-probe")) return;
    state.failures.delete("drain-return-probe");
    await registryLifecycle.transition(
      "pds1",
      "drain",
      1,
      1,
      "drain-return-probe",
    );
  };
  const sourceQualificationFaults = async () => {
    if (
      state.failures.get("pause-before-return-activation") &&
      (await returnActivationPending())
    ) {
      state.failures.delete("pause-before-return-activation");
      throw new Error("restart before return activation");
    }
    if (state.failures.get("foreign-plc-before-activation")) {
      state.failures.delete("foreign-plc-before-activation");
      currentOp = await accounts.plcSigner.signManagedMove(
        currentOp,
        { repositoryKey: targetKey.did(), kemKey: undefined },
        hosts[1].url,
        async () => {},
      );
    }
    const statusCount = state.failures.get("qualification-status-count");
    if (statusCount !== undefined)
      state.failures.set("qualification-status-count", statusCount + 1);
    if (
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
  };
  const sourceActivated = (node) =>
    node.active ||
    (state.failures.get("qualification-status-count") === 2 &&
      state.failures.get("disqualify-blob"));
  const recordLateStatus = async (result) => {
    const lateStatuses = state.failures.get("late-incomplete-statuses");
    if (!lateStatuses || !(await returnActivationPending())) return;
    if (lateStatuses.length > 0) result.importedBlobs = 0;
    lateStatuses.push({ ...result });
  };
  const accountStatus = async (pds, node) => {
    const result = {
      activated: pds.id === "pds1" ? sourceActivated(node) : node.active,
      validDid:
        currentOp.services.atproto_pds.endpoint === new URL(pds.url).origin,
      indexedRecords: node.imported ? 1 : 0,
      expectedBlobs: node.references.size,
      importedBlobs: node.blobs.size,
      repoCommit: node.commit,
    };
    if (pds.id === "pds1") await recordLateStatus(result);
    return result;
  };
  const repoCar = async (role) => {
    if (role === "source") return car;
    if (role === "target")
      return blocksToCarFile(targetRepo.cid, targetStorage.blocks);
    return blocksToCarFile(thirdRepo.cid, thirdStorage.blocks);
  };
  const missingBlob = () =>
    Response.json(
      {
        error: "InvalidRequest",
        message: state.failures.get("blob-unrelated-error")
          ? "Other failure"
          : "Blob not found",
      },
      { status: 400 },
    );
  const createHostAccount = async (node, body) => {
    assert.equal(node.exists, false);
    await plc.assureValidSig([rotation.did()], body.plcOp);
    assert.equal(body.plcOp.prev, (await cidForCbor(currentOp)).toString());
    const persisted = await savedOperation();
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
  };
  const storeImportedRepo = async (pds, imported, parsed) => {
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
  };
  // The host whose references an import copies.
  const importSource = (pds) => {
    if (pds.id === "pds3") return state.target;
    if (pds.id === "pds2") return state.source;
    const thirdOrigin = new URL(hosts[2]?.url ?? hosts[1].url).origin;
    const movedToThird =
      currentOp.services.atproto_pds.endpoint === thirdOrigin && thirdHost;
    return movedToThird ? state.third : state.target;
  };
  const addReturnHistorySuccessor = async () => {
    const saved = await savedOperation();
    const prior = await db.get(
      "migration:history",
      saved.returnIntent.priorOperationId,
    );
    const successor = {
      ...prior,
      id: crypto.randomUUID(),
      completedAt: new Date(Date.parse(prior.completedAt) + 1000).toISOString(),
    };
    await db.set("migration:history", successor.id, successor);
  };
  const sourceImportFaults = async () => {
    if (state.failures.get("change-return-history")) {
      state.failures.delete("change-return-history");
      await addReturnHistorySuccessor();
    }
    if (state.failures.get("watch-qualification"))
      state.failures.set("qualification-status-count", 0);
  };
  const importRepo = async (pds, node, init) => {
    assert.equal(node.active, false);
    node.imported = true;
    const imported = Buffer.from(init.body);
    const parsed = await readCarWithRoot(imported);
    await storeImportedRepo(pds, imported, parsed);
    node.references = new Set(importSource(pds).references);
    node.commit = String(parsed.root);
    if (pds.id === "pds1") await sourceImportFaults();
  };
  const uploadBlob = async (node, init) => {
    const bytes = Buffer.from(init.body);
    const uploadedCid = CID.createV1(
      0x55,
      await sha256.digest(bytes),
    ).toString();
    if (!state.failures.get("drop-blob-upload")) {
      if (node.references.has(uploadedCid) || !node.spacesSupported)
        node.blobs.set(uploadedCid, bytes);
      if (node.spaceReferences.has(uploadedCid))
        node.spaceBlobs.set(uploadedCid, bytes);
    }
    node.blob = true;
    if (state.failures.get("source-active-after-import"))
      state.source.active = true;
    if (state.failures.get("source-changed-after-import"))
      state.source.commit = "foreign-head";
    return { blob: { ref: { $link: uploadedCid } } };
  };
  const concurrentTargetUpdate = async (node) => {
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
  };
  const emptyWriters = {
    async source(node, body) {
      const parsed = await readCarWithRoot(car);
      const storage = new MemoryBlockstore(parsed.blocks);
      let repo = await Repo.load(storage, parsed.root);
      if (body.swapCommit !== String(repo.cid)) return invalidSwap();
      repo = await repo.applyWrites([], sourceKey);
      car = Buffer.from(await blocksToCarFile(repo.cid, storage.blocks));
      node.commit = String(repo.cid);
    },
    async third(node, body) {
      if (body.swapCommit !== thirdRepo.cid.toString()) return invalidSwap();
      thirdRepo = await thirdRepo.applyWrites([], thirdKey);
      node.commit = thirdRepo.cid.toString();
    },
    async target(node, body) {
      if (body.swapCommit !== targetRepo.cid.toString()) return invalidSwap();
      if (state.failures.get("empty-write-noop")) return;
      targetRepo = await targetRepo.applyWrites([], targetKey);
      node.commit = targetRepo.cid.toString();
    },
  };
  const applyEmptyWrite = async ({ role, node, body }) => {
    assert.deepEqual(body.writes, []);
    assert.ok(node.active && node.imported && node.blob);
    if (state.failures.get("before-empty-write")) {
      state.failures.delete("before-empty-write");
      throw new Error("Simulated empty write before dispatch completion");
    }
    if (state.failures.get("same-count-during-empty-write")) {
      state.failures.delete("same-count-during-empty-write");
      await concurrentTargetUpdate(node);
    }
    return emptyWriters[role](node, body);
  };
  // One handler per PDS method. A handler returns a `Response` to answer
  // directly, or the JSON result that the connection-loss fault may still
  // interrupt.
  const hostHandlers = {
    "com.atproto.server.reserveSigningKey": ({ pds }) => ({
      signingKey: pds.id === "pds3" ? thirdKey.did() : targetKey.did(),
    }),
    "com.atproto.server.reserveKemKey": ({ pds }) => {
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
    },
    "com.atproto.admin.updateSubjectStatus": async ({
      pds,
      node,
      body,
      authorization,
    }) => {
      const credentials = Buffer.from(`admin:${pds.adminPassword}`).toString(
        "base64",
      );
      assert.equal(authorization, `Basic ${credentials}`);
      assert.ok(node.exists);
      node.active = !body.deactivated.applied;
      if (pds.id === "pds1") await sourceStatusFaults(node);
    },
    "com.atproto.admin.getSubjectStatus": ({ node, url }) => {
      const cid = url.searchParams.get("blob");
      if (!node.blobs.has(cid) && !node.spaceBlobs.has(cid))
        return Response.json({ error: "NotFound" }, { status: 400 });
      return {
        subject: {
          $type: "com.atproto.admin.defs#repoBlobRef",
          did: url.searchParams.get("did"),
          cid,
        },
        takedown: { applied: state.takenDownBlobs.has(cid) },
      };
    },
    "com.atproto.admin.getAccountInfo": async ({ pds, node }) => {
      if (pds.id === "pds1") await drainSourceDuringReturnProbe();
      if (pds.id === "pds2") await observeTargetProbe();
      if (!node.exists)
        return Response.json({ error: "NotFound" }, { status: 400 });
      return { did: row.did, handle: row.handle };
    },
    "com.atproto.server.checkAccountStatus": async ({ pds, node }) => {
      if (pds.id === "pds1") await sourceQualificationFaults();
      if (!node.exists)
        return Response.json({ error: "AccountNotFound" }, { status: 404 });
      return accountStatus(pds, node);
    },
    "com.atproto.identity.getRecommendedDidCredentials": ({ pds, role }) => ({
      verificationMethods: {
        atproto: hostKeys[role].did(),
        // A host whose account holds a KEM key names it, as a 0.6.0 PDS does.
        ...(state.credentialsKem?.[pds.id]
          ? { atproto_kem: state.credentialsKem[pds.id] }
          : {}),
      },
    }),
    "com.atproto.sync.getRepo": async ({ role }) =>
      new Response(await repoCar(role), {
        headers: { "content-type": "application/vnd.ipld.car" },
      }),
    "com.atproto.sync.listBlobs": ({ node, url }) => {
      const cids = [...node.references];
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      return {
        cids: cids.slice(offset, offset + 1),
        ...(offset + 1 < cids.length ? { cursor: String(offset + 1) } : {}),
      };
    },
    "com.atproto.sync.getBlob": ({ pds, node, url }) => {
      const cid = url.searchParams.get("cid");
      const bytes = state.takenDownBlobs.has(cid)
        ? undefined
        : node.blobs.get(cid);
      if (
        pds.id === "pds1" &&
        !bytes &&
        state.failures.get("watch-qualification")
      )
        state.failures.set("qualification-status-count", 0);
      if (!bytes) return missingBlob();
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    },
    "com.atproto.server.createAccount": ({ node, body }) =>
      createHostAccount(node, body),
    "com.atproto.repo.importRepo": ({ pds, node, init }) =>
      importRepo(pds, node, init),
    "com.atproto.repo.uploadBlob": ({ node, init }) => uploadBlob(node, init),
    "com.atproto.repo.applyWrites": applyEmptyWrite,
    "com.atproto.server.getServiceAuth": ({ url }) => ({
      token: `service-jwt:${url.searchParams.get("aud")}:${url.searchParams.get("lxm")}`,
    }),
    "com.atproto.space.listSpaces": ({ node, authorization }) => {
      if (!node.spacesSupported)
        return Response.json(
          { error: "MethodNotImplemented", message: "Not implemented" },
          { status: 501 },
        );
      if (!authorization)
        return Response.json(
          { error: "AuthRequired", message: "Authentication Required" },
          { status: 401 },
        );
      return {
        spaces: [...node.spaces.values()].map((s) => ({
          space: s.space,
          ...(s.repoRev ? { repoRev: s.repoRev, data: s.data } : {}),
          ...(s.spaceRev ? { spaceRev: s.spaceRev } : {}),
        })),
      };
    },
    "com.atproto.space.exportSpaceMeta": ({ node, url }) => {
      const entry = node.spaces.get(url.searchParams.get("space"));
      if (!entry?.metaStar)
        return Response.json(
          { error: "SpaceNotFound", message: "Space not found" },
          { status: 400 },
        );
      return new Response(entry.metaStar, {
        headers: { "content-type": "application/vnd.dasl.star" },
      });
    },
    "com.atproto.space.importSpaceMeta": async ({ node, init }) => {
      const bytes = Buffer.from(init.body);
      const archive = await readSpaceMetaStar([bytes]);
      const prev = node.spaces.get(archive.space) ?? {
        space: archive.space,
        blobCids: new Set(),
      };
      node.spaces.set(archive.space, {
        ...prev,
        metaStar: bytes,
        spaceRev: archive.writers[0]?.spaceRev,
      });
      return {};
    },
    "com.atproto.space.getRepo": ({ node, url }) => {
      const entry = node.spaces.get(url.searchParams.get("space"));
      if (!entry?.repoStar)
        return Response.json(
          { error: "RepoNotFound", message: "Space repo not found" },
          { status: 400 },
        );
      return new Response(entry.repoStar, {
        headers: { "content-type": "application/vnd.dasl.star" },
      });
    },
    "com.atproto.space.importRepo": async ({ node, init }) => {
      const bytes = Buffer.from(init.body);
      const verified = await readRepoStar([bytes]);
      const blobCids = new Set();
      let commit;
      try {
        commit = verified.commit;
        for await (const rec of verified.records) {
          const cid = rec.record?.attachment?.ref?.toString();
          if (cid) {
            blobCids.add(cid);
            node.spaceReferences.add(cid);
          }
        }
      } finally {
        await verified[Symbol.asyncDispose]();
      }
      const prev = node.spaces.get(commit.space) ?? { space: commit.space };
      node.spaces.set(commit.space, {
        ...prev,
        repoStar: bytes,
        repoRev: commit.rev,
        data: { $bytes: Buffer.from(commit.data).toString("base64") },
        blobCids,
      });
      return {};
    },
    "com.atproto.space.listBlobs": ({ node, url }) => {
      const entry = node.spaces.get(url.searchParams.get("space"));
      return { cids: [...(entry?.blobCids ?? [])] };
    },
    "com.atproto.space.getBlob": ({ node, url }) => {
      const entry = node.spaces.get(url.searchParams.get("space"));
      const cid = url.searchParams.get("cid");
      const bytes = entry?.blobCids.has(cid)
        ? (node.spaceBlobs.get(cid) ?? node.blobs.get(cid))
        : undefined;
      if (!bytes)
        return Response.json(
          { error: "BlobNotFound", message: "Blob not found" },
          { status: 400 },
        );
      return new Response(bytes, {
        headers: { "content-type": "application/octet-stream" },
      });
    },
    "com.atproto.space.notifyRepoUpdate": ({
      pds,
      url,
      authorization,
      body,
      init,
    }) => {
      state.spaceNotifications.push({
        pdsId: pds.id,
        url: url.toString(),
        auth: authorization,
        body,
        redirect: init.redirect,
      });
      return new Response(null, { status: 200 });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const pds = hosts.find((p) => new URL(p.internalUrl).host === url.host);
    assert.ok(pds, "No request may leave the configured PDS allowlist");
    const role = hostRole(pds);
    const method = url.pathname.split("/").at(-1);
    state.calls.push(`${pds.id}/${method}`);
    const authorization = init.headers?.authorization;
    if (
      authorization?.startsWith("Bearer ") &&
      method !== "com.atproto.space.notifyRepoUpdate"
    )
      await verifyBearer(authorization, pds);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const handler = Object.hasOwn(hostHandlers, method)
      ? hostHandlers[method]
      : undefined;
    if (!handler) throw new Error(`Unexpected request ${method}`);
    const reply = await handler({
      pds,
      role,
      node: state[role],
      url,
      init,
      body,
      authorization,
    });
    if (reply instanceof Response) return reply;
    const key = `${pds.id}/${method}`;
    if (state.failures.get(key)) {
      state.failures.delete(key);
      throw new Error("Simulated connection loss after upstream commit");
    }
    return Response.json(reply ?? {});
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
    spaceNotifyWarnings: [],
    spaceNotifyTransport: null,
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
            throw new Error("custody commit fault");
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
      spaceNotifyTransport: (...args) =>
        f.spaceNotifyTransport
          ? f.spaceNotifyTransport(...args)
          : fetch(...args),
      onSpaceNotifyWarning: (event) => f.spaceNotifyWarnings.push(event),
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

export const userMove = (f, pdsId = "pds2") => ({
  did: f.row.did,
  pdsId,
  token: "migration-proof",
});

/** The user's own move of the account to `pdsId`, with the fixture's proof. */
export const importAccountTo = (f, pdsId = "pds2") =>
  f.migration.importAccount(f.actor, userMove(f, pdsId));

/** The blob-only reads of the source before a blob preflight refusal. */
export const blobChecks = [
  "pds1/com.atproto.server.checkAccountStatus",
  "pds1/com.atproto.sync.listBlobs",
  "pds1/com.atproto.admin.getSubjectStatus",
];

/** The reads of the source that come before the admission of an administrator's
 * or a drain's move. They change nothing. */
export const sourceChecks = [
  ...blobChecks,
  "pds1/com.atproto.space.listSpaces",
];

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

/** Takes the account down between the last plan of the next move and its
 * admission, as another request can. `state` is then what a refusal must leave
 * as it is. */
export const takeDownBeforeAdmission = (f) => {
  const { readCurrentDepartureHold } = f.accounts;
  const taken = { state: null };
  let plans = 0;
  // The last question of a plan. The second plan is the one under the account's
  // operation.
  f.accounts.readCurrentDepartureHold = async (did) => {
    const held = await readCurrentDepartureHold(did);
    if ((plans += 1) === 2) {
      const row = await f.db.get("accounts", did);
      await f.db.set("accounts", did, { ...row, takedownRef: "case-1" });
      taken.state = await effects(f);
    }
    return held;
  };
  return taken;
};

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

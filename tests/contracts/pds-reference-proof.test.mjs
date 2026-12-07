import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  Repo,
  MemoryBlockstore,
  blocksToCarFile,
  readCarWithRoot,
} from "@atproto/repo";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { openDatabase } from "../../dist/src/database/connection.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import {
  assertCompletedSignupReferences,
  signupDecoder,
} from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import {
  assertOperationsDecoded,
  hostFreeState,
} from "../../dist/src/database/drizzle/pds-reference-proof.js";
import { moveDecoder } from "../../dist/src/database/drizzle/pds-move-reference-proof.js";
import { assertAccountPlaced } from "../../dist/src/database/drizzle/pds-custody-proof.js";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import { approvalVersion } from "../../dist/src/database/oauth-approval.mjs";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { createAccountMigration } from "../../dist/src/features/pds-migration/move-between-pds.mjs";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";

const UNMAPPED = /PdsEnrollmentReferencesUnmapped/;
const EXISTS = /PdsEnrollmentReferencesExist/;
const hosts = ["one", "two", "three"];

/**
 * The PDS double of each test context. A context gets one `https.request`
 * mock, however many worlds it builds: a second mock of the method in one
 * context is restored after the test to the first mock, not to Node's
 * function, which later files in the same process would then call. The world
 * built last answers, with its own signing key, as when each world installed
 * its own mock over the others.
 */
const pdsDoubles = new WeakMap();

/**
 * Two real, completed and observed signups on hosts `one` and `two`, beside an
 * associated, empty host `three`. Built through the product registration path.
 * With `moves`, the hosts keep real repositories, so accounts can be moved
 * between them through the product's migration; `moves` names the hosts that
 * hold a KEM key and the requests that are lost after the host served them.
 */
async function world(t, { moves, activate = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-reference-proof-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(
    db,
    hosts.map((id) => ({
      id,
      did: `did:web:${id}.example`,
      url: `https://${id}.example`,
    })),
    { activate },
  );
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  // The directory publishes the signed genesis the registration saved and,
  // from then on, every operation Entryway sends it: the log only grows.
  const published = new Map();
  const auditLog = async (did) => {
    const operations = published.get(did) ?? [
      (await db.get("registration:host-references", did)).signedGenesis,
    ];
    return Promise.all(
      operations.map(async (operation) => ({
        did,
        operation,
        cid: String(await cidForCbor(operation)),
        nullified: false,
        createdAt: new Date().toISOString(),
      })),
    );
  };
  const publish = async (did, operation) => {
    const sent = (await auditLog(did)).map((entry) => entry.operation);
    published.set(did, [...sent, operation]);
  };
  let registryTransport;
  if (moves) {
    registryTransport = await referenceHosts({
      ...moves,
      credentials: seeded.credentials,
      publish,
      head: async (did) => (await auditLog(did)).at(-1)?.operation,
    });
  } else {
    const signingKey = await Secp256k1Keypair.create();
    if (!pdsDoubles.has(t)) {
      const double = {};
      pdsDoubles.set(t, double);
      t.mock.method(https, "request", (url, _options, respond) => {
        const request = new EventEmitter();
        request.write = () => true;
        request.end = () =>
          queueMicrotask(() => {
            const response = Readable.from([
              JSON.stringify(
                new URL(url).pathname.endsWith("reserveSigningKey")
                  ? { signingKey: double.signingKey.did() }
                  : {},
              ),
            ]);
            response.statusCode = 200;
            response.headers = { "content-type": "application/json" };
            respond(response);
          });
        return request;
      });
    }
    pdsDoubles.get(t).signingKey = signingKey;
  }
  const accounts = await createAccounts({
    db,
    config: moves ? { ...config, issuer: "https://entryway.example" } : config,
    placement: seeded.placement(db),
    registryVerifier: seeded.verifier,
    registryTransport,
  });
  accounts.plcClient.getAuditableLog = auditLog;
  accounts.plcClient.getLastOp = async (did) =>
    (await auditLog(did)).at(-1).operation;
  accounts.plcClient.sendOperation = publish;
  const signups = {};
  for (const id of ["one", "two"]) {
    const account = await accounts.create({
      email: `${id}@example.test`,
      handle: `${id}-user.example`,
      pdsId: id,
      pdsSelection: "explicit",
    });
    assert.equal(account.pdsId, id);
    const reservation = (await db.read("pds_placement_reservations")).find(
      (row) => row.host_id === id,
    );
    signups[id] = { did: account.did, operationId: reservation.operation_id };
  }
  const guard = (hostId) =>
    db.transact(() => assertNoPdsHostReferences(db, hostId));
  const proof = (hostId, dids = [], endpoints = []) =>
    db.transact(() =>
      assertCompletedSignupReferences(
        db,
        hostId,
        new Set(dids),
        new Set(endpoints),
        (value) => value,
        (value) => value,
      ),
    );
  /** Run `change` inside a transaction that is always rolled back. */
  const rolledBack = async (change, verdict, host = "three") => {
    await assert.rejects(
      db.transact(async () => {
        await change();
        await assert.rejects(assertNoPdsHostReferences(db, host), verdict);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  };
  const run = (statement) => db.execute(statement, "run");
  /** Run `change` in a transaction that is always rolled back; the guard must pass. */
  const accepted = (change, host = "three") =>
    assert.rejects(
      db.transact(async () => {
        await change();
        await assertNoPdsHostReferences(db, host);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  const f = { db, accounts, signups, guard, proof, rolledBack, accepted, run };
  return moves
    ? { ...f, ...(await movement(f, seeded, config, registryTransport)) }
    : f;
}

/**
 * The reference PDSs: each host keeps real repositories, as the migration
 * contract fixture's do, and answers the registry transport with a `Response`.
 * `kem` names the hosts that hold a KEM key (a 0.6.0-like PDS); a request in
 * `failures` is lost once, after the host served it.
 */
async function referenceHosts({
  credentials,
  publish,
  head,
  kem = {},
  failures = new Set(),
}) {
  const keyOf = new Map();
  const kemOf = new Map();
  for (const id of hosts) {
    keyOf.set(id, await Secp256k1Keypair.create());
    kemOf.set(id, kem[id] ? await Secp256k1Keypair.create() : null);
  }
  const held = new Map(); // `${host}/${did}`: what the host holds
  const carried = new Map(); // did: the blobs its repository references
  const blob = Buffer.from("a file of the account");
  const blobCid = CID.createV1(0x55, await sha256.digest(blob)).toString();
  const post = {
    $type: "app.bsky.feed.post",
    text: "a post with a file",
    attachment: {
      $type: "blob",
      ref: CID.parse(blobCid),
      mimeType: "text/plain",
      size: blob.length,
    },
    createdAt: "2026-12-06T00:00:00.000Z",
  };
  const json = (value, status = 200) => Response.json(value, { status });
  return async (input, options = {}) => {
    const url = new URL(input);
    const id = hosts.find((host) => `${host}.example` === url.hostname);
    if (!id) throw new Error(`No request may leave the hosts: ${url}`);
    const method = url.pathname.split("/").at(-1);
    const authorization = options.headers?.authorization;
    const param = url.searchParams;
    let did;
    if (authorization?.startsWith("Bearer ")) {
      const claims = JSON.parse(
        Buffer.from(
          authorization.slice(7).split(".")[1],
          "base64url",
        ).toString(),
      );
      if (claims.aud !== `did:web:${id}.example`)
        throw new Error("Wrong audience");
      did = claims.sub;
    }
    const admin = `Basic ${Buffer.from(`admin:${credentials[id].adminPassword}`).toString("base64")}`;
    const body =
      typeof options.body === "string" ? JSON.parse(options.body) : undefined;
    did ??=
      body?.did ??
      body?.repo ??
      body?.subject?.did ??
      param.get("did") ??
      param.get("repo");
    const node = () => held.get(`${id}/${did}`);
    const car = async (repo, storage) =>
      new Response(await blocksToCarFile(repo.cid, storage.blocks), {
        headers: { "content-type": "application/vnd.ipld.car" },
      });
    const status = async () => {
      const current = node();
      if (!current?.repo) return json({ error: "AccountNotFound" }, 404);
      const operation = await head(did);
      return json({
        activated: current.active,
        validDid:
          operation?.services.atproto_pds.endpoint === `https://${id}.example`,
        indexedRecords: current.imported ? 1 : 0,
        expectedBlobs: (carried.get(did) ?? new Set()).size,
        importedBlobs: current.blobs.size,
        repoCommit: String(current.repo.cid),
      });
    };
    let result;
    if (method === "com.atproto.server.reserveSigningKey")
      result = { signingKey: keyOf.get(id).did() };
    else if (method === "com.atproto.server.reserveKemKey") {
      const key = kemOf.get(id);
      if (!key)
        return json(
          {
            error: "InvalidRequest",
            message: `No service configured for ${method}`,
          },
          400,
        );
      result = { kemKey: key.did() };
    } else if (method === "com.atproto.server.createAccount") {
      const signup = body.plcOp.prev === null;
      // The destination publishes the signed move; the registration's genesis
      // is the directory's first entry.
      if (!signup) await publish(did, body.plcOp);
      const storage = new MemoryBlockstore();
      held.set(`${id}/${did}`, {
        handle: body.handle,
        active: true,
        // A new actor starts with an empty repository.
        imported: signup,
        blobs: new Map(signup ? [[blobCid, blob]] : []),
        repo: await Repo.create(
          storage,
          did,
          keyOf.get(id),
          signup
            ? [
                {
                  action: "create",
                  collection: "app.bsky.feed.post",
                  rkey: "post",
                  record: post,
                },
              ]
            : [],
        ),
        storage,
      });
      if (signup) carried.set(did, new Set([blobCid]));
      result = { accessJwt: "unused", handle: body.handle, did };
    } else if (method === "com.atproto.repo.describeRepo")
      result = { handle: node()?.handle, did, didDoc: {} };
    else if (method === "com.atproto.admin.getAccountInfo") {
      if (!node()) return json({ error: "NotFound" }, 400);
      result = { did, handle: node().handle };
    } else if (method === "com.atproto.admin.updateSubjectStatus") {
      if (authorization !== admin) throw new Error("Not the admin credential");
      if (!node()) return json({ error: "AccountNotFound" }, 404);
      node().active = !body.deactivated.applied;
    } else if (method === "com.atproto.admin.updateAccountHandle")
      node().handle = body.handle;
    else if (method === "com.atproto.server.checkAccountStatus")
      return status();
    else if (method === "com.atproto.sync.getRepo")
      return car(node().repo, node().storage);
    else if (method === "com.atproto.sync.listBlobs")
      result = { cids: [...carried.get(did)] };
    else if (method === "com.atproto.sync.getBlob") {
      const bytes = node().blobs.get(param.get("cid"));
      if (!bytes)
        return json(
          { error: "InvalidRequest", message: "Blob not found" },
          400,
        );
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    } else if (method === "com.atproto.repo.importRepo") {
      // The one actor of this host that a move created and nothing imported yet.
      const [pending] = [...held.keys()].filter(
        (key) => key.startsWith(`${id}/`) && !held.get(key).imported,
      );
      const current = held.get(pending);
      const parsed = await readCarWithRoot(Buffer.from(options.body));
      current.storage = new MemoryBlockstore(parsed.blocks);
      current.repo = await Repo.load(current.storage, parsed.root);
      current.imported = true;
    } else if (method === "com.atproto.repo.uploadBlob") {
      const bytes = Buffer.from(options.body);
      const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
      node().blobs.set(cid, bytes);
      result = { blob: { ref: { $link: cid } } };
    } else if (method === "com.atproto.repo.applyWrites") {
      if (body.swapCommit !== String(node().repo.cid))
        return json({ error: "InvalidSwap" }, 400);
      node().repo = await node().repo.applyWrites([], keyOf.get(id));
    } else throw new Error(`Unexpected request ${id}/${method}`);
    if (failures.delete(`${id}/${method}`))
      throw new Error("Simulated connection loss after upstream commit");
    return json(result ?? {});
  };
}

/**
 * The product's migration over the world's hosts, with a drain store: the
 * owner's move and a drain's move of one account, as the serving app makes them.
 */
async function movement({ db, accounts, signups }, seeded, config, transport) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const drains = createPdsDrainStore(db, seeded.lifecycle);
  const migration = await createAccountMigration({
    custody: accounts.custody,
    transfers: createActiveDidTransferStore(db),
    db,
    config: {
      ...config,
      jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
    },
    accounts,
    // The move asks for the owner's proof; what a real proof leaves is in
    // namespaces the reference proof never reads.
    security: {
      summary: async () => ({}),
      confirmMigrationProof: async () => ({ operationId: randomUUID() }),
      revokeAccount: async () => {},
    },
    placement: accounts.placement,
    registryVerifier: accounts.registryVerifier,
    registryTransport: transport,
    authorizeDrainMove: (input) =>
      drains.assertAdmitted(input.drainId, input.did, input.transferId),
  });
  const owner = (did) => ({ did, kind: "legacy", authenticatedAt: new Date() });
  return {
    migration,
    seeded,
    owner,
    moveOwned: (from, to) => {
      const { did } = signups[from];
      return migration.importAccount(owner(did), {
        did,
        pdsId: to,
        token: "migration-proof",
      });
    },
    moveDrained: async (from, to) => {
      const { did } = signups[from];
      const run = await drains.start(from, {
        revision: 1,
        expectedLifecycleVersion: (await seeded.registry.readHost(from))
          .lifecycleVersion,
        targetHostId: to,
        commandKey: `drain-${from}`,
      });
      await drains.recordAdmitted(run.id, did, "transfer-1");
      return migration.moveForDrain({
        did,
        sourcePdsId: from,
        targetPdsId: to,
        transferId: "transfer-1",
        drainId: run.id,
      });
    },
  };
}

const OTHER_ACCOUNT = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const STATUS_CHANGE = "com.atproto.admin.updateSubjectStatus";
const ACCOUNT_DELETION = "com.atproto.admin.deleteAccount";

/**
 * `change` is made, then `check`, the guard or the proof alone, must refuse
 * the host with `verdict`. The transaction is always rolled back.
 */
const refusedThen = (f, check, change, verdict, host = "three") =>
  assert.rejects(
    f.db.transact(async () => {
      await change();
      await assert.rejects(check(host), verdict);
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );

/**
 * Run one account action through the product code. Returns the authority
 * operation it created, its attempt and its journal row, with a way to alter
 * each of the three.
 */
async function performed(db, action) {
  const before = new Set(
    (await db.read("authority_operations")).map((row) => row.id),
  );
  await action();
  const [operation] = (await db.read("authority_operations")).filter(
    (row) => !before.has(row.id),
  );
  const [attempt] = (await db.read("external_operation_attempts")).filter(
    (row) => row.operation_id === operation.id,
  );
  const [journal] = (await db.list("operations")).filter(
    ({ value }) => value.authorityOperationId === operation.id,
  );
  return {
    operation,
    attempt,
    journal,
    alter: {
      operation: (changes) =>
        db.update("authority_operations", changes, sql`id = ${operation.id}`),
      attempt: (changes) =>
        db.update(
          "external_operation_attempts",
          changes,
          sql`id = ${attempt.id}`,
        ),
      journal: (changes) =>
        db.set("operations", journal.key, { ...journal.value, ...changes }),
    },
  };
}

/** A custody history event of a signup, to be copied for another operation. */
const historyEventOf = async (db, operationId, kind) =>
  (await db.read("custody_history")).find(
    (row) => row.operation_id === operationId && row.kind === kind,
  );

/**
 * A copy of an account's custody observation: valid, recorded for another
 * account, under another id and naming another operation.
 */
async function observationNamed(db, did, id, operationId) {
  const row = (await db.read("custody_observations")).find(
    (item) => item.did === did,
  );
  const value = JSON.parse(row.value);
  value.did = OTHER_ACCOUNT;
  value.id = id;
  value.snapshot.eventId = id;
  value.operationId = operationId;
  return { ...row, did: OTHER_ACCOUNT, id, value: JSON.stringify(value) };
}

/** A custody inventory of that other account that pairs the observation `id`. */
async function inventoryPairing(db, did, id) {
  const row = (await db.read("migration_custody_inventory")).find(
    (item) => item.did === did,
  );
  const value = JSON.parse(row.value);
  value.did = OTHER_ACCOUNT;
  value.observation.eventId = id;
  return {
    did: OTHER_ACCOUNT,
    updated_at: row.updated_at,
    value: JSON.stringify(value),
  };
}

/** The copied observation with an inventory of its own, so that the two pair. */
async function observedWithInventory(db, did, id, operationId) {
  await db.insert(
    "migration_custody_inventory",
    await inventoryPairing(db, did, id),
  );
  await db.insert(
    "custody_observations",
    await observationNamed(db, did, id, operationId),
  );
}

/**
 * Every way a completed status change or account deletion can differ from
 * what its writer leaves. Alone, each keeps the authority unmapped.
 */
function actionAlterations({ db, signups }, action) {
  const { operation, attempt, journal, alter } = action;
  const { did, kind } = journal.value;
  const deletion = kind === "delete";
  const otherMethod = deletion ? STATUS_CHANGE : ACCOUNT_DELETION;
  const signup = signups.one.did === did ? signups.one : signups.two;
  const observation = () =>
    observationNamed(db, did, "altered-observation", operation.id);
  const second = (changes) =>
    db.insert("external_operation_attempts", {
      ...attempt,
      id: "second-attempt",
      ...changes,
    });
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "there is no attempt": () =>
      db.remove("external_operation_attempts", sql`id = ${attempt.id}`),
    "an attempt is of another method": () =>
      alter.attempt({ method: otherMethod }),
    "an attempt is of another step": () => alter.attempt({ step: otherMethod }),
    "an attempt is not acknowledged": () =>
      alter.attempt({ state: "dispatched" }),
    "a second attempt is not acknowledged": () =>
      second({ state: "dispatched" }),
    "an attempt went to no host": () =>
      alter.attempt({ target: "https://nowhere.example/" }),
    "an attempt's target is not a URL": () =>
      alter.attempt({ target: "one.example" }),
    "a second attempt went to another host": () =>
      second({ target: "https://three.example/" }),
    "a second attempt went to no host": () =>
      second({ target: "https://nowhere.example/" }),
    "a signed custody event claims the operation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, signup.operationId, "signed")),
        id: "altered-event",
        operation_id: operation.id,
      }),
    "an observed custody event names the operation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, signup.operationId, "observed")),
        id: "altered-observed-event",
        operation_id: operation.id,
      }),
    "a custody observation names the operation": async () =>
      db.insert("custody_observations", await observation()),
    "a custody inventory pairs an observation of the operation": () =>
      observedWithInventory(db, did, "altered-observation", operation.id),
    "a host-reference row names the operation": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: operation.id,
      }),
    "a pending-refresh row names the operation": () =>
      db.set("custody:refresh-pending", OTHER_ACCOUNT, {
        error: "CustodyEvidenceUnavailable",
        operationId: operation.id,
      }),
    "the journal is not complete": () =>
      alter.journal({ phase: "pds-pending" }),
    "the journal is of another kind": () =>
      alter.journal({ kind: deletion ? "status" : "delete" }),
    "the journal has a field its writer does not set": () =>
      alter.journal(deletion ? { status: "active" } : { unexpected: true }),
    "the journal's id is not its key": () =>
      alter.journal({ id: `${journal.key}:elsewhere` }),
    "the journal's key does not name its account": () =>
      alter.journal({ did: OTHER_ACCOUNT }),
    "the journal's account is not a string": async () => {
      await db.delete("operations", journal.key);
      await db.set("operations", `${kind}:null`, {
        ...journal.value,
        id: `${kind}:null`,
        did: null,
      });
    },
    "a second journal row names the operation": () =>
      db.set("operations", `${kind}:${OTHER_ACCOUNT}`, {
        ...journal.value,
        id: `${kind}:${OTHER_ACCOUNT}`,
        did: OTHER_ACCOUNT,
      }),
  };
}

/**
 * An operation of a kind no decoder reads: unfinished, or with one piece of
 * evidence beside its row. Nothing accounts for it, so the proof refuses it
 * before any host is compared.
 */
function unaccountedAlterations({ db, signups }, { operation, attempt }) {
  const id = "unaccounted-operation";
  const bare = (changes = {}) =>
    db.insert("authority_operations", {
      ...operation,
      id,
      kind: "unregistered-kind",
      ...changes,
    });
  const beside = async (evidence) => {
    await bare();
    await evidence();
  };
  return {
    "an operation with no evidence is not complete": () =>
      bare({ state: "running" }),
    "an operation with no evidence is pending": () => bare({ pending: true }),
    "an operation of an undecoded kind has an attempt": () =>
      beside(() =>
        db.insert("external_operation_attempts", {
          ...attempt,
          id: "unaccounted-attempt",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has a custody history event": () =>
      beside(async () =>
        db.insert("custody_history", {
          ...(await historyEventOf(db, signups.one.operationId, "signed")),
          id: "unaccounted-event",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has an observed custody event": () =>
      beside(async () =>
        db.insert("custody_history", {
          ...(await historyEventOf(db, signups.one.operationId, "observed")),
          id: "unaccounted-observed-event",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has a custody observation": () =>
      beside(async () =>
        db.insert(
          "custody_observations",
          await observationNamed(
            db,
            signups.one.did,
            "unaccounted-observation",
            id,
          ),
        ),
      ),
    "an operation of an undecoded kind has a custody observation and inventory":
      () =>
        beside(() =>
          observedWithInventory(
            db,
            signups.one.did,
            "unaccounted-observation",
            id,
          ),
        ),
    "an operation of an undecoded kind has a journal row": () =>
      beside(() =>
        db.set("operations", `handle:${OTHER_ACCOUNT}`, {
          id: `handle:${OTHER_ACCOUNT}`,
          kind: "handle",
          did: OTHER_ACCOUNT,
          phase: "complete",
          authorityOperationId: id,
        }),
      ),
    "an operation of an undecoded kind has a host-reference row": () =>
      beside(async () =>
        db.set("registration:host-references", OTHER_ACCOUNT, {
          ...(await db.get("registration:host-references", signups.one.did)),
          did: OTHER_ACCOUNT,
          operationId: id,
        }),
      ),
    "an operation of an undecoded kind has a pending-refresh row": () =>
      beside(() =>
        db.set("custody:refresh-pending", OTHER_ACCOUNT, {
          error: "CustodyEvidenceUnavailable",
          operationId: id,
        }),
      ),
  };
}

const UPDATE_ACCOUNT_HANDLE = "com.atproto.admin.updateAccountHandle";

/**
 * Run one account action that observes custody, through the product code. As
 * `performed`, and every custody row that names the operation, each with a way
 * to alter it. `observations` are in the order the writer made them, each as
 * its row and parsed value, `events` their observed events, `record` the
 * custody record the last observation ends with.
 */
async function observed(db, action) {
  const left = await performed(db, action);
  const { operation, alter } = left;
  const id = operation.id;
  const of = async (table, names) => (await db.read(table)).filter(names);
  const history = await of("custody_history", (row) => row.operation_id === id);
  const observations = (
    await of(
      "custody_observations",
      (row) => JSON.parse(row.value).operationId === id,
    )
  )
    .map((row) => ({ row, value: JSON.parse(row.value) }))
    // As the writer made them, whatever order the dialect returns rows in.
    .sort((a, b) =>
      a.value.at === b.value.at
        ? a.value.entries.length - b.value.entries.length
        : a.value.at.localeCompare(b.value.at),
    );
  const attempts = await of(
    "external_operation_attempts",
    (row) => row.operation_id === id,
  );
  const did = observations[0].row.did;
  const last = observations.at(-1).value;
  const [record] = await of(
    "custody_operations",
    (row) => row.did === did && row.cid === last.entries.at(-1).cid,
  );
  const changed = (text, change) => JSON.stringify(change(JSON.parse(text)));
  return {
    ...left,
    id,
    did,
    attempts,
    observations,
    record,
    signed: history.find((row) => row.kind === "signed"),
    events: history.filter((row) => row.kind === "observed"),
    publication: attempts.find((row) => row.step === "publish-handle"),
    call: attempts.find((row) => row.step === UPDATE_ACCOUNT_HANDLE),
    alter: {
      ...alter,
      attempt: (row, changes) =>
        db.update("external_operation_attempts", changes, sql`id = ${row.id}`),
      event: (event, changes) =>
        db.update("custody_history", changes, sql`id = ${event.id}`),
      removeEvent: (event) =>
        db.remove("custody_history", sql`id = ${event.id}`),
      observation: (row, change) =>
        db.update(
          "custody_observations",
          { value: changed(row.value, change) },
          sql`id = ${row.id}`,
        ),
      record: (change) =>
        db.update(
          "custody_operations",
          { operation: changed(record.operation, change) },
          sql`did = ${did} AND cid = ${record.cid}`,
        ),
      inventory: async (change) => {
        const [row] = await of(
          "migration_custody_inventory",
          (item) => item.did === did,
        );
        await db.update(
          "migration_custody_inventory",
          { value: changed(row.value, change) },
          sql`did = ${did}`,
        );
      },
      removeInventory: () =>
        db.remove("migration_custody_inventory", sql`did = ${did}`),
    },
  };
}

/**
 * Change a stored custody record and every observed entry of its CID alike:
 * what a directory that published the changed operation would have observed.
 */
async function publishedAlike(db, did, cid, change) {
  const [record] = (await db.read("custody_operations")).filter(
    (row) => row.did === did && row.cid === cid,
  );
  await db.update(
    "custody_operations",
    { operation: JSON.stringify(change(JSON.parse(record.operation))) },
    sql`did = ${did} AND cid = ${cid}`,
  );
  for (const row of (await db.read("custody_observations")).filter(
    (item) => item.did === did,
  )) {
    const value = JSON.parse(row.value);
    if (!value.entries.some((entry) => entry.cid === cid)) continue;
    await db.update(
      "custody_observations",
      {
        value: JSON.stringify({
          ...value,
          entries: value.entries.map((entry) =>
            entry.cid === cid
              ? { ...entry, operation: change(entry.operation) }
              : entry,
          ),
        }),
      },
      sql`id = ${row.id}`,
    );
  }
}

/** A signed update as if it had named the candidate host as its PDS. */
const otherHost = (facts) => ({
  ...facts,
  services: {
    ...facts.services,
    atproto_pds: {
      ...facts.services.atproto_pds,
      endpoint: "https://three.example",
    },
  },
});

/**
 * The signup observation of account `did`, with its observed event, names
 * `operationId` instead of the signup. Everything else about it is in place.
 */
async function observationNaming(db, did, operationId) {
  const row = (await db.read("custody_observations")).find(
    (item) => item.did === did,
  );
  await db.update(
    "custody_observations",
    { value: JSON.stringify({ ...JSON.parse(row.value), operationId }) },
    sql`id = ${row.id}`,
  );
  await db.update(
    "custody_history",
    { operation_id: operationId },
    sql`supporting_observation_id = ${row.id}`,
  );
}

/**
 * Every way a completed handle change can differ from what its writer leaves.
 * Alone, each keeps the authority unmapped.
 */
function handleAlterations({ db, signups }, change) {
  const { id, did, alter, publication, call, signed, events } = change;
  const copy = (attempt, changes) =>
    db.insert("external_operation_attempts", {
      ...attempt,
      id: `extra-${attempt.id}`,
      ...changes,
    });
  const journalOf = (account) =>
    db.set("operations", `handle:${account}`, {
      ...change.journal.value,
      id: `handle:${account}`,
      did: account,
    });
  const alike = (changeOf) => publishedAlike(db, did, signed.cid, changeOf);
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "the publication went to a host's address": () =>
      alter.attempt(publication, { target: "https://three.example/" }),
    "the publication's target is not a URL": () =>
      alter.attempt(publication, { target: "plc.example" }),
    "the publication went to a host's hostname on another port": () =>
      alter.attempt(publication, { target: "http://one.example:2582" }),
    "the publication went to a host's hostname with a query": () =>
      alter.attempt(publication, { target: "https://one.example/?x=1" }),
    "the publication went to a host's hostname with credentials": () =>
      alter.attempt(publication, { target: "https://user@one.example" }),
    "the publication went to a host's hostname with a trailing dot": () =>
      alter.attempt(publication, { target: "https://one.example./" }),
    "the publication went to the hostname of a host's internal address":
      async () => {
        await db.update(
          "pds_host_revisions",
          { internal_url: "https://three-internal.example/" },
          sql`host_id = 'three'`,
        );
        await alter.attempt(publication, {
          target: "https://three-internal.example",
        });
      },
    "the publication is of another method": () =>
      alter.attempt(publication, { method: "plc.getDocument" }),
    "the publication is not acknowledged": () =>
      alter.attempt(publication, { state: "dispatched" }),
    "the administrator call is not acknowledged": () =>
      alter.attempt(call, { state: "dispatched" }),
    "the administrator call went to no host": () =>
      alter.attempt(call, { target: "https://nowhere.example/" }),
    "an attempt is of another step": () =>
      copy(call, {
        step: "create-account",
        method: "com.atproto.server.createAccount",
      }),
    "a second administrator call went to another host": () =>
      copy(call, { target: "https://two.example/" }),
    "the signed update was published by no attempt": () =>
      db.remove("external_operation_attempts", sql`id = ${publication.id}`),
    "a second signed event claims the operation": () =>
      db.insert("custody_history", { ...signed, id: "second-signed-event" }),
    "the signed event has other provenance": () =>
      alter.event(signed, { provenance: "synthetic-fixture" }),
    "the signed event names a supporting observation": async () =>
      alter.event(signed, {
        supporting_observation_id: (await db.read("custody_observations")).find(
          (row) =>
            JSON.parse(row.value).operationId === signups.one.operationId,
        ).id,
      }),
    "the signed event is about another account": () =>
      alter.event(signed, { did: OTHER_ACCOUNT }),
    "the signed event is removed": () => alter.removeEvent(signed),
    "the signed update names another host": () => alike(otherHost),
    "the signed update changes the rotation keys": () =>
      alike((facts) => ({
        ...facts,
        rotationKeys: facts.rotationKeys.slice(1),
      })),
    "the signed update changes a verification method": () =>
      alike((facts) => ({ ...facts, verificationMethods: {} })),
    "the signed update's prev names no custody record of the account": () =>
      alter.record((facts) => ({
        ...facts,
        prev: `bafyreienocustodyrecordoftheaccount${"q".repeat(25)}`,
      })),
    "the signed update's prev is null": () =>
      alter.record((facts) => ({ ...facts, prev: null })),
    "the signed update's prev is its own CID": () =>
      alike((facts) => ({ ...otherHost(facts), prev: signed.cid })),
    "an event is neither the signed update nor an observation's": () =>
      db.insert("custody_history", {
        ...events[0],
        id: "loose-event",
        kind: "nullified",
        provenance: "directory-asserted-nullification",
        supporting_observation_id: null,
      }),
    "the journal is not complete": () =>
      alter.journal({ phase: "pds-pending" }),
    "the journal has a field its writer does not set": () =>
      alter.journal({ status: "active" }),
    "the journal is of another kind": () => alter.journal({ kind: "status" }),
    "the journal is of another account": async () => {
      await db.delete("operations", change.journal.key);
      await journalOf(OTHER_ACCOUNT);
    },
    "a second journal row names the operation": () => journalOf(OTHER_ACCOUNT),
    "a pending-refresh row has another shape": () =>
      db.set("custody:refresh-pending", did, {
        error: "SomethingElse",
        operationId: id,
      }),
    "a pending-refresh row of another account names the operation": () =>
      db.set("custody:refresh-pending", OTHER_ACCOUNT, {
        error: "CustodyEvidenceUnavailable",
        operationId: id,
      }),
    "a host-reference row names the operation": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: id,
      }),
    "a consistent observation of another account names the operation": () =>
      observationNaming(db, signups.two.did, id),
  };
}

/**
 * Every way the custody evidence an operation holds can differ from what its
 * writer leaves. Alone, each keeps the authority unmapped. The last
 * observation of the operation is the one altered.
 */
function custodyAlterations({ db, signups }, change) {
  const { did, alter, observations, events } = change;
  const signup = signups.one.did === did ? signups.one : signups.two;
  const last = observations.at(-1).row;
  const own = events.filter(
    (event) => event.supporting_observation_id === last.id,
  );
  const value = (changeOf) => alter.observation(last, changeOf);
  const { entries } = observations.at(-1).value;
  return {
    "an entry of an observation has no custody record": () =>
      db.remove(
        "custody_operations",
        sql`did = ${did} AND cid = ${entries.at(-1).cid}`,
      ),
    "an entry of an observation names a CID that is no custody record":
      async () => {
        // The shape of a CID, so the observation stays valid evidence.
        const cid = `bafyreientrythatisnocustodyrecord${"a".repeat(26)}`;
        await alter.event(
          own.find((event) => event.cid === entries[0].cid),
          {
            cid,
          },
        );
        await value((held) => ({
          ...held,
          entries: held.entries.map((entry, index) =>
            index ? entry : { ...entry, cid },
          ),
          snapshot: {
            ...held.snapshot,
            chain: [cid, ...held.snapshot.chain.slice(1)],
          },
        }));
      },
    "an observed event names a CID that is no entry": () =>
      alter.event(
        own.find((event) => event.cid === entries.at(-1).cid),
        {
          cid: `bafyreieeventthatisnoentryoftheobservation${"a".repeat(17)}`,
        },
      ),
    "an entry's stored operation differs from the entry": () =>
      alter.record((facts) => ({
        ...facts,
        alsoKnownAs: ["at://elsewhere.example"],
      })),
    "an observation is missing an observed event": () =>
      alter.removeEvent(own[0]),
    "an observation has an extra observed event": () =>
      db.insert("custody_history", { ...own[0], id: "extra-observed-event" }),
    "an observed event has other provenance": () =>
      alter.event(own[0], {
        provenance: "directory-asserted-nullification",
      }),
    "an observed event is of another kind": () =>
      alter.event(own[0], { kind: "nullified" }),
    "an observed event is about another account": () =>
      alter.event(own[0], { did: OTHER_ACCOUNT }),
    "the events of an observation name another operation than its value":
      async () => {
        for (const event of own)
          await alter.event(event, { operation_id: signup.operationId });
      },
    "the value of an observation names another operation than its events": () =>
      value((held) => ({ ...held, operationId: signup.operationId })),
    "an entry of an observation is nullified": () =>
      value((held) => ({
        ...held,
        entries: held.entries.map((entry, index) =>
          index ? entry : { ...entry, nullified: true },
        ),
        snapshot: {
          ...held.snapshot,
          chain: held.snapshot.chain.slice(1),
          nullified: [held.entries[0].cid],
        },
      })),
    "an observation holds a tombstone": () =>
      value((held) => ({
        ...held,
        snapshot: { ...held.snapshot, tombstone: true },
      })),
    "an observation holds no entry": () =>
      value((held) => ({
        ...held,
        entries: [],
        snapshot: { ...held.snapshot, chain: [] },
      })),
    "the value of an observation names another id than its row": () =>
      value((held) => ({
        ...held,
        id: "another-observation",
        snapshot: { ...held.snapshot, eventId: "another-observation" },
      })),
    "the value of an observation names another account than its row": () =>
      value((held) => ({ ...held, did: OTHER_ACCOUNT })),
    "the value of an observation names another directory than its row": () =>
      value((held) => ({ ...held, directory: "https://elsewhere.example" })),
    "the account has an observation and no inventory row": () =>
      alter.removeInventory(),
    "an inventory's snapshot differs from the observation it names": () =>
      alter.inventory((held) => ({
        ...held,
        observation: { ...held.observation, at: "2020-01-01T00:00:00.000Z" },
      })),
    "the inventory names an observation with a shorter chain than the account's longest":
      async () => {
        const signupObservation = (await db.read("custody_observations")).find(
          (row) =>
            row.did === did &&
            JSON.parse(row.value).operationId === signup.operationId,
        );
        await alter.inventory((held) => ({
          ...held,
          observation: JSON.parse(signupObservation.value).snapshot,
        }));
      },
  };
}

/** Every way a completed custody refresh can differ from what its writer leaves. */
function refreshAlterations({ db, signups }, refresh) {
  const { id, did, alter, events, observations } = refresh;
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "a custody refresh has an attempt": async () =>
      db.insert("external_operation_attempts", {
        ...(await db.read("external_operation_attempts"))[0],
        id: "refresh-attempt",
        operation_id: id,
      }),
    "a custody refresh has a signed custody event": async () =>
      db.insert("custody_history", {
        ...(await db.read("custody_history")).find(
          (row) => row.kind === "signed" && row.did === did,
        ),
        id: "refresh-signed-event",
        operation_id: id,
      }),
    "a custody refresh has an observed event of no observation": () =>
      db.insert("custody_history", {
        ...events[0],
        id: "loose-observed-event",
        supporting_observation_id: null,
      }),
    "a custody refresh has no observation": async () => {
      for (const event of events) await alter.removeEvent(event);
      await db.remove(
        "custody_observations",
        sql`id = ${observations[0].row.id}`,
      );
    },
    "a custody refresh has a journal row": async () => {
      const [journal] = (await db.list("operations")).filter(
        ({ key }) => key === `handle:${did}`,
      );
      await db.set("operations", journal.key, {
        ...journal.value,
        authorityOperationId: id,
      });
    },
    "a custody refresh has a host-reference row": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: id,
      }),
    "a pending-refresh row names the refresh": () =>
      db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId: id,
      }),
    "a consistent observation of another account names the operation": () =>
      observationNaming(db, signups.two.did, id),
  };
}

test("a host holding no signup passes and each signup host is refused", async (t) => {
  const { guard, proof } = await world(t);
  await guard("three");
  await proof("three");
  for (const id of ["one", "two"]) {
    await assert.rejects(guard(id), EXISTS);
    // The proof alone, without the account step of the guard.
    await assert.rejects(proof(id), EXISTS);
  }
});

test("one signup missing or altered in any piece stays unmapped beside a valid one", async (t) => {
  const { db, signups, guard, rolledBack, run } = await world(t);
  await guard("three");
  const { did, operationId } = signups.one;
  const other = signups.two;
  const signed = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  const pieces = {
    "reservation is removed": () =>
      run(
        sql`DELETE FROM pds_placement_reservations WHERE operation_id = ${operationId}`,
      ),
    "reservation is not a registration": () =>
      run(
        sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
      ),
    "attempt is removed": () =>
      run(
        sql`DELETE FROM external_operation_attempts WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation is not complete": () =>
      run(
        sql`UPDATE authority_operations SET state = 'running' WHERE id = ${operationId}`,
      ),
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "journal is altered": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        phase: "dispatched",
      }),
    "host reference is removed": () =>
      db.delete("registration:host-references", did),
    "host reference is altered": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        revision: 2,
      }),
    "signed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "custody record is removed": () =>
      run(sql`DELETE FROM custody_operations WHERE did = ${did}`),
    "custody record is altered": () =>
      run(
        sql`UPDATE custody_operations SET operation = '{}' WHERE did = ${did}`,
      ),
    "observation is altered": () =>
      run(
        sql`UPDATE custody_observations SET directory = 'https://elsewhere.example' WHERE did = ${did}`,
      ),
    "target steps are altered": () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    "inventory is removed": () =>
      run(sql`DELETE FROM migration_custody_inventory WHERE did = ${did}`),
    "a second signed event is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "second-signed-event",
      }),
    "an event of another kind is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "extra-event",
        kind: "observed",
        provenance: "directory-observed-publication",
      }),
    "an event with no operation is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "unowned-event",
        operation_id: null,
      }),
    "a custody record with no event is added": () =>
      db.insert("custody_operations", {
        did,
        cid: "bafyreiextra",
        operation: "{}",
      }),
    "a pending custody refresh is keyed to another account": () =>
      db.set("custody:refresh-pending", "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
        error: "CustodyEvidenceUnavailable",
        operationId,
      }),
    "a pending custody refresh is malformed": () =>
      db.set("custody:refresh-pending", did, {
        error: "SomethingElse",
        operationId,
      }),
    "signed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "observed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
    "attempt is re-pointed to the other signup": () =>
      run(
        sql`UPDATE external_operation_attempts SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "journal is re-pointed to the other signup": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        authorityOperationId: other.operationId,
      }),
    "host reference is re-pointed to the other signup": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        operationId: other.operationId,
      }),
    "observed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
  };
  for (const [name, change] of Object.entries(pieces))
    await t.test(name, () => rolledBack(change, UNMAPPED));
});

test("a signup whose custody refresh is pending is still accepted", async (t) => {
  const { db, signups, guard } = await world(t);
  const { did, operationId } = signups.one;
  await assert.rejects(
    db.transact(async () => {
      await db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId,
      });
      await assertNoPdsHostReferences(db, "three");
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );
  await guard("three");
});

test("evidence that no decoder or class accounts for is unmapped", async (t) => {
  const { db, signups, rolledBack, accepted, run } = await world(t);
  const { operationId } = signups.one;
  const [operation] = (await db.read("authority_operations")).filter(
    (row) => row.id === operationId,
  );
  const stray = (kind) => ({ ...operation, id: `stray-${kind}`, kind });
  await t.test("an operation of a kind with no decoder", () =>
    rolledBack(
      () =>
        run(
          sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
        ),
      UNMAPPED,
    ),
  );
  // Completed, with no reservation and nothing beside its row: no host is named.
  await t.test("an operation with no reservation", () =>
    accepted(() => db.insert("authority_operations", stray("create"))),
  );
  await t.test("an attempt whose operation has no reservation", () =>
    rolledBack(async () => {
      await db.insert("authority_operations", stray("create"));
      const [attempt] = (await db.read("external_operation_attempts")).filter(
        (row) => row.operation_id === operationId,
      );
      await db.insert("external_operation_attempts", {
        ...attempt,
        id: "stray-attempt",
        operation_id: "stray-create",
      });
    }, UNMAPPED),
  );
  await t.test("an operation admission", () =>
    rolledBack(
      () =>
        db.insert("operation_admissions", {
          resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
          operation_id: operationId,
        }),
      UNMAPPED,
    ),
  );
  await t.test("a row in an unknown state namespace", () =>
    rolledBack(
      () => db.set("unclassified-workflow", "entry", { opaque: true }),
      UNMAPPED,
    ),
  );
  await t.test("a journal naming an operation that has no reservation", () =>
    rolledBack(
      () =>
        db.set("operations", "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
          id: "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          kind: "create",
          phase: "complete",
          authorityOperationId: "no-such-operation",
        }),
      UNMAPPED,
    ),
  );
});

test("a host reference is refused before later evidence is read", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { did, operationId } = signups.one;
  // Reservation purpose, state and revision come first, then the candidate
  // check, then the operation, journal and custody checks.
  for (const [name, change] of Object.entries({
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation has no decoder": () =>
      run(
        sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
      ),
  }))
    await t.test(name, async () => {
      await assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), EXISTS);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      );
    });
  await t.test("reservation of another purpose is unmapped first", () =>
    assert.rejects(
      db.transact(async () => {
        await run(
          sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
        );
        await assert.rejects(proof("one"), UNMAPPED);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    ),
  );
});

test("refusals made after the reservation loop never replace a host reference", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { operationId } = signups.one;
  const refused = (name, change, verdict) =>
    t.test(name, () =>
      assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), verdict);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      ),
    );
  const signedEvent = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  // Answered after every reservation passed: the host reference still wins.
  await refused(
    "a history event that belongs to no operation",
    async () =>
      db.insert("custody_history", {
        ...(await signedEvent()),
        id: "unowned-event",
        operation_id: null,
      }),
    EXISTS,
  );
  await refused(
    "a journal row that is not JSON",
    () =>
      run(
        sql`INSERT INTO key_value_state (namespace, key, value) VALUES ('operations', 'broken', '{')`,
      ),
    EXISTS,
  );
  await refused(
    "a custody record no signed event claims",
    () =>
      db.insert("custody_operations", {
        did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
        cid: "bafyreiextra",
        operation: "{}",
      }),
    EXISTS,
  );
  await refused(
    "an operation admission",
    () =>
      db.insert("operation_admissions", {
        resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        operation_id: operationId,
      }),
    EXISTS,
  );
  await refused(
    "a row in an unknown state namespace",
    () => db.set("unclassified-workflow", "entry", { opaque: true }),
    EXISTS,
  );
  // Refused in the reservation's own turn, right after its candidate check:
  // the host reference still wins.
  await refused(
    "target steps of the reservation are wrong",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    EXISTS,
  );
  // Completed, with no reservation and nothing beside its row: no host is named.
  await refused(
    "an operation with no reservation",
    async () =>
      db.insert("authority_operations", {
        ...(await db.read("authority_operations")).find(
          (row) => row.id === operationId,
        ),
        id: "unreserved-operation",
      }),
    EXISTS,
  );
  // Answered before the host reference is compared: these win.
  await refused(
    "a reservation that is not dispatched",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET state = 'refused' WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
  await refused(
    "a reservation on a revision that was never associated",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET revision = 2 WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
});

test("a candidate sharing only a service identity or only an endpoint is refused", async (t) => {
  const { proof } = await world(t);
  await proof("three");
  await assert.rejects(proof("candidate", ["did:web:one.example"]), EXISTS);
  await assert.rejects(
    proof("candidate", [], ["https://two.example/"]),
    EXISTS,
  );
  await proof(
    "candidate",
    ["did:web:other.example"],
    ["https://other.example"],
  );
});

test("deactivating and reactivating an account no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.setStatus(did, "active");
  // Two completed status operations without a reservation, as the product leaves them.
  const reserved = new Set(
    (await f.db.read("pds_placement_reservations")).map(
      (row) => row.operation_id,
    ),
  );
  const status = (await f.db.read("authority_operations")).filter(
    (row) => row.kind === "status",
  );
  assert.equal(status.length, 2);
  assert.ok(status.every((row) => !reserved.has(row.id)));
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("deleting an account no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  assert.equal(deletion.operation.kind, "delete");
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
});

test("two status changes of one account are both accepted although only the later one has a journal", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await performed(f.db, () => f.accounts.setStatus(did, "deactivated"));
  const later = await performed(f.db, () =>
    f.accounts.setStatus(did, "active"),
  );
  // The journal is one row per account and kind: the later operation took it over.
  const journals = (await f.db.list("operations")).filter(
    ({ key }) => key === `status:${did}`,
  );
  assert.deepEqual(
    journals.map(({ value }) => value.authorityOperationId),
    [later.operation.id],
  );
  await f.guard("three");
  await f.proof("three");
});

test("a completed operation that left no evidence does not block an unrelated host, whatever its kind", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  // Two kinds the product writes without a host call, and one it never writes.
  for (const kind of ["account-local", "email", "no-such-kind"])
    await t.test(kind, async () => {
      await f.accounts.ownership.accountStep(
        did,
        { kind, request: {} },
        async () => {},
      );
      await f.guard("three");
    });
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a status change refused before its journal, or a repeated deletion, leaves an operation that names no host", async (t) => {
  const f = await world(t);
  const { one, two } = f.signups;
  // Refused before the first journal write: an invalid status, and, after a
  // real deletion, the deleted account. A repeated deletion returns at once.
  const invalidStatus = await performed(f.db, () =>
    assert.rejects(f.accounts.setStatus(one.did, "deleted"), {
      status: 400,
      error: "InvalidStatus",
    }),
  );
  await performed(f.db, () => f.accounts.deleteAccount(two.did));
  const deletedAccount = await performed(f.db, () =>
    assert.rejects(f.accounts.setStatus(two.did, "active"), {
      status: 404,
      error: "AccountNotFound",
    }),
  );
  const repeatedDeletion = await performed(f.db, () =>
    f.accounts.deleteAccount(two.did),
  );
  const left = [invalidStatus, deletedAccount, repeatedDeletion];
  assert.deepEqual(
    left.map(({ operation }) => [
      operation.kind,
      operation.state,
      operation.pending,
    ]),
    [
      ["status", "complete", false],
      ["status", "complete", false],
      ["delete", "complete", false],
    ],
  );
  // Nothing beside the operation row: no attempt and no journal row.
  for (const { attempt, journal } of left) {
    assert.equal(attempt, undefined);
    assert.equal(journal, undefined);
  }
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a status change that ended before it called its host names no host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  // The writer journaled `pds-pending`, then refused before any attempt was
  // recorded, and ended the operation complete. Nothing was sent.
  const uncalled = await performed(f.db, () =>
    f.accounts.setStatus(did, "deactivated"),
  );
  await f.run(
    sql`DELETE FROM external_operation_attempts WHERE id = ${uncalled.attempt.id}`,
  );
  await uncalled.alter.journal({ phase: "pds-pending" });
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  // A later status change takes the journal over; the earlier one still passes.
  await performed(f.db, () => f.accounts.setStatus(did, "active"));
  await f.guard("three");
});

test("an uncalled status change is unmapped when it is pending", async (t) => {
  const f = await world(t);
  const { did } = f.signups.two;
  const uncalled = await performed(f.db, () =>
    f.accounts.setStatus(did, "deactivated"),
  );
  await f.run(
    sql`DELETE FROM external_operation_attempts WHERE id = ${uncalled.attempt.id}`,
  );
  await uncalled.alter.journal({ phase: "pds-pending" });
  await f.rolledBack(
    () => uncalled.alter.operation({ pending: true }),
    UNMAPPED,
  );
});

test("a deletion with no attempt and a pds-pending journal is unmapped", async (t) => {
  const f = await world(t);
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  await f.rolledBack(async () => {
    await f.run(
      sql`DELETE FROM external_operation_attempts WHERE id = ${deletion.attempt.id}`,
    );
    await deletion.alter.journal({ phase: "pds-pending" });
  }, UNMAPPED);
});

test("a status change with a deletion deadline is decoded", async (t) => {
  const f = await world(t);
  const deleteAfter = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated", { deleteAfter }),
  );
  // The writer keeps the deadline in the journal, beside the status.
  assert.equal(status.journal.value.deleteAfter, deleteAfter);
  assert.equal(status.journal.value.status, "deactivated");
  await f.guard("three");
});

test("a host that a status change called is refused as a reference although no account is placed on it", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { attempt } = await performed(db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  const called = (target) =>
    db.update(
      "external_operation_attempts",
      { target },
      sql`id = ${attempt.id}`,
    );
  // No account is placed on `three`: only the call's target names it. The host
  // is stored with one address for both, so it is given a distinct internal
  // one and each address is matched on its own.
  const storedApart = () =>
    db.update(
      "pds_host_revisions",
      { internal_url: "https://three-internal.example/" },
      sql`host_id = 'three'`,
    );
  await t.test("through its public address", () =>
    f.rolledBack(async () => {
      await storedApart();
      await called("https://three.example/");
    }, EXISTS),
  );
  await t.test("through its internal address", () =>
    f.rolledBack(async () => {
      await storedApart();
      await called("https://three-internal.example/");
    }, EXISTS),
  );
  // Nothing else names a candidate that is another host but shares only the
  // service identity, or only the address, of the host the call went to.
  for (const [name, [dids, endpoints]] of Object.entries({
    "sharing only its service identity": [["did:web:three.example"], []],
    "sharing only its address": [[], ["https://three.example/"]],
  }))
    await t.test(name, () =>
      refusedThen(
        f,
        () => f.proof("candidate", dids, endpoints),
        () => called("https://three.example/"),
        EXISTS,
      ),
    );
});

test("a status change or deletion altered in any piece is unmapped beside a valid signup", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  // Unaltered, both are accepted beside the two signups.
  await f.guard("three");
  for (const [name, action] of [
    ["status", status],
    ["deletion", deletion],
  ])
    for (const [piece, change] of Object.entries(actionAlterations(f, action)))
      await t.test(`${name}: ${piece}`, () => f.rolledBack(change, UNMAPPED));
  for (const [piece, change] of Object.entries(
    unaccountedAlterations(f, deletion),
  ))
    await t.test(piece, () => f.rolledBack(change, UNMAPPED));
  await t.test("a pending deletion authorization", () =>
    f.rolledBack(
      () =>
        f.db.set("security:deletion-authorizations", f.signups.two.did, {
          operationId: deletion.operation.id,
        }),
      UNMAPPED,
    ),
  );
});

test("a host reference is still answered first when an altered account action would be unmapped", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  // The proof alone, since the accounts' own placement already refuses `one`.
  // `one` is named by its signup's reservation, which is compared before any
  // operation without a reservation is read.
  for (const [piece, change] of Object.entries(actionAlterations(f, status)))
    await t.test(piece, () => refusedThen(f, f.proof, change, EXISTS, "one"));
  // What no decoder reads is refused earlier, by the balance rule.
  for (const [piece, change] of Object.entries(
    unaccountedAlterations(f, status),
  ))
    await t.test(piece, () => refusedThen(f, f.proof, change, UNMAPPED, "one"));
});

test("a host that an account action called is still refused first when later evidence is unmapped", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  // `three` is named by the call's target only. The proof reads that before
  // admissions, unknown state and the action's own evidence.
  const later = {
    "an operation admission": () =>
      f.db.insert("operation_admissions", {
        resource: OTHER_ACCOUNT,
        operation_id: status.operation.id,
      }),
    "a row in an unknown state namespace": () =>
      f.db.set("unclassified-workflow", "entry", { opaque: true }),
    "the action's journal is not complete": () =>
      status.alter.journal({ phase: "pds-pending" }),
  };
  for (const [name, change] of Object.entries(later))
    await t.test(name, () =>
      refusedThen(
        f,
        f.proof,
        async () => {
          await status.alter.attempt({ target: "https://three.example/" });
          await change();
        },
        EXISTS,
        "three",
      ),
    );
});

/**
 * Two worlds as the product leaves them, each with every alteration of one
 * operation: after a handle change of host `one`'s account, and after a custody
 * refresh of that account after the change.
 *
 * The change's own rows are altered in the first: the refresh observed the
 * signed update again and would refuse an altered one first. Its observations
 * are altered in the second: there the account's inventory names the later
 * observation, so an altered one is not refused by the inventory first.
 */
async function alterationWorlds(t) {
  const change = (f) =>
    observed(f.db, () =>
      f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
    );
  const changed = await world(t);
  const first = await change(changed);
  const refreshed = await world(t);
  const second = await change(refreshed);
  const refresh = await observed(refreshed.db, () =>
    refreshed.accounts.refreshCustodyObservation(refreshed.signups.one.did),
  );
  return [
    [
      changed,
      "handle change",
      Object.entries(handleAlterations(changed, first)),
    ],
    [
      refreshed,
      "handle change",
      Object.entries(custodyAlterations(refreshed, second)),
    ],
    [
      refreshed,
      "custody refresh",
      [
        ...Object.entries(refreshAlterations(refreshed, refresh)),
        ...Object.entries(custodyAlterations(refreshed, refresh)),
      ],
    ],
  ];
}

test("a handle change no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // Two acknowledged calls, to the directory and to the host, a signed update
  // and two observations; the second holds both entries of the directory's log.
  assert.equal(change.operation.kind, "handle");
  assert.deepEqual(
    new Map(change.attempts.map(({ step, target }) => [step, target])),
    new Map([
      ["publish-handle", "https://plc.example"],
      [UPDATE_ACCOUNT_HANDLE, "https://one.example/"],
    ]),
  );
  assert.deepEqual(
    change.observations.map(({ value }) => value.entries.length),
    [1, 2],
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("two handle changes of one account are both accepted although only the later one has a journal", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const first = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  await f.accounts.updateHandle(did, "renamed-again.example");
  // The journal is one row per account and kind: the later change took it over.
  const journals = (await f.db.list("operations")).filter(
    ({ key }) => key === `handle:${did}`,
  );
  assert.deepEqual(
    journals.map(({ value }) => [
      value.handle,
      value.authorityOperationId !== first.operation.id,
    ]),
    [["renamed-again.example", true]],
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("an operator's custody refresh no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const refresh = await observed(f.db, () =>
    f.accounts.refreshCustodyObservation(f.signups.two.did),
  );
  // One observation of the directory's log, and nothing beside the operation row.
  assert.equal(refresh.operation.kind, "custody-observe");
  assert.equal(refresh.observations.length, 1);
  assert.equal(refresh.attempts.length, 0);
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a handle change, a status change and a custody refresh of one account do not block an unrelated host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await f.accounts.updateHandle(did, "renamed-user.example");
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.refreshCustodyObservation(did);
  assert.deepEqual(
    new Set((await f.db.read("authority_operations")).map((row) => row.kind)),
    new Set(["create", "handle", "status", "custody-observe"]),
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("a host that a handle change called is refused as a reference although no account is placed on it", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // No account is placed on `three`: only the call's target names it.
  const called = () =>
    change.alter.attempt(change.call, { target: "https://three.example/" });
  await t.test("the candidate is refused", () => f.rolledBack(called, EXISTS));
  // The proof reads the call before later evidence of the change.
  await t.test("before its journal is read", () =>
    refusedThen(
      f,
      f.proof,
      async () => {
        await called();
        await change.alter.journal({ phase: "pds-pending" });
      },
      EXISTS,
    ),
  );
  await t.test("before an unknown state row is read", () =>
    refusedThen(
      f,
      f.proof,
      async () => {
        await called();
        await f.db.set("unclassified-workflow", "entry", { opaque: true });
      },
      EXISTS,
    ),
  );
  // Nothing else of the handle change names a host.
  await t.test("and not once the call is gone", () =>
    f.accepted(async () => {
      await called();
      await f.db.remove(
        "external_operation_attempts",
        sql`id = ${change.call.id}`,
      );
    }),
  );
});

test("a handle change or custody refresh altered in any piece is unmapped beside a valid signup", async (t) => {
  for (const [f, kind, pieces] of await alterationWorlds(t)) {
    // Unaltered, the operation is accepted beside the two signups.
    await f.guard("three");
    for (const [piece, alter] of pieces)
      await t.test(`${kind}: ${piece}`, () => f.rolledBack(alter, UNMAPPED));
  }
});

test("a host reference is still answered first when an altered handle change or custody refresh would be unmapped", async (t) => {
  for (const [f, , pieces] of await alterationWorlds(t))
    // The proof alone: `one` is named by its signup's reservation, which is
    // compared before any operation without a reservation is read.
    for (const [piece, alter] of pieces)
      await t.test(piece, () => refusedThen(f, f.proof, alter, EXISTS, "one"));
});

test("the signup decoder is as strict as before: a signup whose own observation holds two entries is unmapped", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did, operationId } = f.signups.one;
  const change = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const signup = (await db.read("custody_observations")).find(
    (row) => JSON.parse(row.value).operationId === operationId,
  );
  const { row: later, value: published } = change.observations.at(-1);
  const update = published.entries.at(-1);
  const observedUpdate = change.events.find(
    (event) =>
      event.supporting_observation_id === later.id && event.cid === update.cid,
  );
  // The signup's observation holds the update too, with its custody record
  // and one observed event: everything the shared check reads is in place.
  await f.rolledBack(async () => {
    const value = JSON.parse(signup.value);
    await db.update(
      "custody_observations",
      {
        value: JSON.stringify({
          ...value,
          entries: [...value.entries, update],
          snapshot: { ...published.snapshot, eventId: signup.id, at: value.at },
        }),
      },
      sql`id = ${signup.id}`,
    );
    await db.insert("custody_history", {
      ...observedUpdate,
      id: `${signup.id}:${update.cid}`,
      supporting_observation_id: signup.id,
      operation_id: operationId,
    });
  }, UNMAPPED);
  // The handle change beside it is read.
  await f.guard("three");
});

test("a handle change that did only part of the work is still read", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const { plcClient } = f.accounts;
  // The directory was observed, then its head could not be read to sign.
  const lastOp = plcClient.getLastOp;
  plcClient.getLastOp = async () => {
    throw new Error("directory unavailable");
  };
  await assert.rejects(
    f.accounts.updateHandle(did, "renamed-user.example"),
    /directory unavailable/,
  );
  plcClient.getLastOp = lastOp;
  assert.deepEqual(
    (await db.read("authority_operations"))
      .filter((row) => row.kind === "handle")
      .map((row) => [row.state, row.pending]),
    [["complete", false]],
  );
  await f.guard("three");
  // A complete change that has not told its host.
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  await f.accepted(() =>
    db.remove("external_operation_attempts", sql`id = ${change.call.id}`),
  );
  // One that only told its host, as a change resumed after an interruption does.
  const [operation] = await db.read("authority_operations");
  const resumed = (target) => async () => {
    await db.insert("authority_operations", {
      ...operation,
      id: "resumed-handle",
      kind: "handle",
    });
    await db.insert("external_operation_attempts", {
      ...(await db.read("external_operation_attempts"))[0],
      id: "resumed-call",
      operation_id: "resumed-handle",
      step: UPDATE_ACCOUNT_HANDLE,
      method: UPDATE_ACCOUNT_HANDLE,
      target,
    });
  };
  await f.accepted(resumed("https://one.example/"));
  await f.rolledBack(resumed("https://three.example/"), EXISTS);
});

test("a handle change whose second observation was unavailable is read with its pending refresh", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const { plcClient } = f.accounts;
  // The directory answered once, then was unavailable while the change went on.
  const auditLog = plcClient.getAuditableLog;
  let reads = 0;
  plcClient.getAuditableLog = async (id) => {
    if (++reads === 2) throw Object.assign(new Error("down"), { status: 503 });
    return auditLog(id);
  };
  const change = await performed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  plcClient.getAuditableLog = auditLog;
  assert.deepEqual(await db.get("custody:refresh-pending", did), {
    operationId: change.operation.id,
    error: "CustodyEvidenceUnavailable",
  });
  await f.guard("three");
  // The operator's refresh observes the account and clears the marker.
  await f.accounts.refreshCustodyObservation(did);
  assert.ok(!(await db.get("custody:refresh-pending", did)));
  await f.guard("three");
});

test("a handle change published to a directory that is no https origin is still read", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // The directory shares no hostname with a host, whatever its scheme, port,
  // path or query. The repository's own sandbox configures http://plc:2582.
  for (const target of ["http://plc:2582", "https://plc.example:8443/log?x=1"])
    await t.test(target, () =>
      f.accepted(() => change.alter.attempt(change.publication, { target })),
    );
});

test("a signed update must lead back to the genesis through its predecessor records", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const first = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const later = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-again.example"),
  );
  // Each update equals the other apart from prev and the handle, and both
  // name the candidate: only the records leading back to the genesis tell.
  await f.rolledBack(async () => {
    await publishedAlike(db, did, first.signed.cid, (facts) => ({
      ...otherHost(facts),
      prev: later.signed.cid,
    }));
    await publishedAlike(db, did, later.signed.cid, otherHost);
  }, UNMAPPED);
});

test("an inventory may name an older observation with an equally long chain", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const refresh = await observed(f.db, () =>
    f.accounts.refreshCustodyObservation(did),
  );
  // A refresh that found nothing new observes the same chain again.
  const { snapshot } = change.observations.at(-1).value;
  assert.equal(
    refresh.observations[0].value.snapshot.chain.length,
    snapshot.chain.length,
  );
  // The inventory names the handle change's observation, not the refresh's.
  await f.accepted(() =>
    refresh.alter.inventory((held) => ({ ...held, observation: snapshot })),
  );
});

/**
 * Ordinary state of a deployment that has served for a while, written through
 * the product code that owns it where the fixture can reach it. Every row
 * belongs to the account of host `one`; host `three` has nothing.
 */
async function ordinaryState({ db, accounts, signups }) {
  const { did } = signups.one;
  const written = new Set();
  const client = "https://client.example/metadata.json";
  const oauth = createOAuthStores(db, accounts);
  await oauth.createDevice("device-1", {
    sessionId: "session-1",
    ipAddress: "127.0.0.1",
    userAgent: "fixture",
    lastSeenAt: new Date(),
  });
  await oauth.upsertDeviceAccount("device-1", did);
  await oauth.setAuthorizedClient(did, client, {
    authorizedScopes: ["atproto"],
  });
  const request = async (id, extra) =>
    oauth.createRequest(id, {
      clientId: client,
      deviceId: "device-1",
      parameters: {
        scope: "atproto",
        redirect_uri: "https://client.example/cb",
      },
      expiresAt: new Date(Date.now() + 60_000),
      ...extra,
    });
  await oauth.runExchange(async () => {
    await request("request-used", {
      did,
      code: "code-1",
      approvalVersion: await approvalVersion(db, did, client),
    });
    await oauth.consumeRequestCode("code-1");
    await oauth.createToken(
      "token-1",
      {
        did,
        clientId: client,
        code: "code-1",
        scope: "atproto",
        deviceId: "device-1",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      "refresh-1",
    );
  });
  await request("request-open", {});
  for (const namespace of [
    "devices",
    "device-accounts",
    "grants",
    "requests",
    "tokens",
  ])
    written.add(`oauth:${namespace}`);

  // A legacy password session whose family names the account's own host.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  accounts.plcClient.getDocument = async () => ({});
  const legacy = await createLegacy({
    db,
    accounts,
    config: {
      jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
      issuer: "https://entryway.example",
      serviceDid: "did:web:entryway.example",
    },
  });
  await legacy.setPassword(did, "a long enough password");
  await legacy.createAccountSession(did);
  const [family] = await db.list("legacy:sessions");
  assert.equal(family.value.pdsDid, "did:web:one.example");
  for (const namespace of ["passwords", "sessions", "refresh"])
    written.add(`legacy:${namespace}`);

  // A migration proof, already consumed, that names a destination host.
  await db.set("security:challenges", "challenge-1", {
    id: "challenge-1",
    purpose: "account-migrate",
    did,
    email: "one@example.test",
    hash: "00",
    expiresAt: Date.now() + 60_000,
    attempts: 1,
    version: 1,
    consumedAt: Date.now(),
    data: { pdsId: "three", operationId: "operation-1" },
  });
  await db.set("security:versions", did, 1);
  await db.set("security:limits", "request/one@example.test/1", 1);
  for (const namespace of ["challenges", "versions", "limits"])
    written.add(`security:${namespace}`);

  const invites = await createInvites({
    db,
    accounts,
    config: { inviteCodeRequired: true },
  });
  const { code } = await invites.createInviteCode({ useCount: 2 });
  await invites.reserveInvite(code, "invitee@example.test");
  written.add("entryway:invites").add("entryway:invite-reservations");

  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: { deliver: async () => assert.fail("nothing is delivered") },
  });
  await mail.queueProof({
    email: "one@example.test",
    token: "challenge-selector-0001.12345678",
    purpose: "account-migrate",
  });
  const [queued] = await db.read("mail_outbox");
  assert.notEqual(queued.purpose, "sign-in");
  return written;
}

test("ordinary sign-in, OAuth, session, security, invite and mail state does not block an unrelated host", async (t) => {
  const f = await world(t);
  const written = await ordinaryState(f);
  // The rows exist, so the test cannot pass by having written nothing.
  const present = new Set(
    (await f.db.read("key_value_state")).map(({ namespace }) => namespace),
  );
  for (const namespace of written) assert.ok(present.has(namespace), namespace);
  assert.equal((await f.db.read("mail_outbox")).length, 1);
  await f.guard("three");
  // The account's own host is still refused as referenced, not as unmapped.
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("every host-free namespace is skipped without being read", async (t) => {
  const { db, accepted, run } = await world(t);
  const names = [
    ...Object.keys(hostFreeState.exact),
    ...Object.keys(hostFreeState.prefixes).map((prefix) => `${prefix}sample`),
  ];
  for (const name of names) {
    await t.test(name, async () => {
      await accepted(async () => {
        await db.set(name, "arbitrary", {
          nested: [1, { pdsId: "three", url: "https://three.example" }],
          opaque: true,
        });
        // Not even JSON: a skipped row is never parsed.
        await run(
          sql`INSERT INTO key_value_state (namespace, key, value) VALUES (${name}, 'broken', '{')`,
        );
      });
    });
  }
});

test("state outside the host-free list stays unmapped", async (t) => {
  const { db, rolledBack, run } = await world(t);
  const verdict = (name, change) =>
    t.test(name, () => rolledBack(change, UNMAPPED));
  await verdict("a row in a namespace that is on no list", () =>
    db.set("unclassified-workflow", "entry", { opaque: true }),
  );
  // Near misses of the exact names and the two prefixes; `constructor` is an
  // inherited object property, not a listed name.
  for (const namespace of [
    "constructor",
    "oauth",
    "legacy",
    "oauthx:tokens",
    "legacy-x:sessions",
    "security:unknown-member",
    "browsers",
  ])
    await verdict(`the near miss ${namespace}`, () =>
      db.set(namespace, "entry", {}),
    );
  await verdict("a signup intent", () =>
    db.set("registration:intents", "someone@example.test", { pdsId: "one" }),
  );
  for (const namespace of ["migration:history", "migration:operations"])
    await verdict(`a row of ${namespace}`, () =>
      db.set(namespace, "entry", { phase: "complete" }),
    );
  await verdict("a pending deletion", () =>
    db.set(
      "security:deletion-authorizations",
      "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      {
        operationId: "operation-1",
      },
    ),
  );
  await verdict("a row of an undecoded product table", () =>
    db.insert("active_did_transfers", {
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      operation_id: "operation-1",
      transfer_kind: "arrival",
    }),
  );
  await verdict("an operation of an unknown kind", () =>
    run(sql`UPDATE authority_operations SET kind = 'no-such-kind'`),
  );
  for (const namespace of [
    "operations",
    "registration:host-references",
    "custody:refresh-pending",
  ])
    await verdict(`a ${namespace} row that names no operation`, () =>
      db.set(namespace, "entry", { id: "entry" }),
    );
});

/** How many times each name occurs. */
const counted = (names) => {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};

test("a stored copy of a managed move no longer blocks an unrelated host", async (t) => {
  const { db, guard } = await world(t);
  // The rows a managed move leaves: the repository it copied and one blob.
  const move = "0199a1c0-6f3e-7c2a-9d4e-1f2b5a6c7d8e";
  await db.set("migration:snapshots", `${move}/repo`, {
    base64: "cmVwb3NpdG9yeQ==",
    size: 10,
  });
  await db.set(
    "migration:snapshots",
    `${move}/blob/bafkreigh2akiscaildcqabsygxw2cxtjt6apqzeekgsvpfscrsdfbgchd`,
    { base64: "YmxvYg==", size: 4, type: "image/png" },
  );
  assert.equal((await db.list("migration:snapshots")).length, 2);
  await guard("three");
  // The signups are read as before: their own hosts are still referenced.
  await assert.rejects(guard("one"), EXISTS);
  await assert.rejects(guard("two"), EXISTS);
});

test("the proof reads no row of a host-free namespace", async (t) => {
  const { db, guard } = await world(t);
  const hostFree = new Set([
    ...Object.keys(hostFreeState.exact),
    ...Object.keys(hostFreeState.prefixes).map((prefix) => `${prefix}sample`),
  ]);
  // A row in each, as a deployment that served and moved accounts has them.
  // The copy a managed move keeps of a repository is the large one.
  for (const namespace of hostFree)
    await db.set(namespace, "arbitrary", { opaque: true });
  await db.set("migration:snapshots", "move/repo", {
    base64: "AAAA".repeat(2 * 1024 * 1024),
    size: 6 * 1024 * 1024,
  });
  const read = db.read.bind(db);
  const namespaces = [];
  t.mock.method(db, "read", async (table, options) => {
    const rows = await read(table, options);
    if (table === "key_value_state")
      namespaces.push(...rows.map(({ namespace }) => namespace));
    return rows;
  });
  await guard("three");
  // No returned row is of a host-free namespace.
  assert.deepEqual(
    namespaces.filter((namespace) => hostFree.has(namespace)),
    [],
  );
  // And nothing else was left out: every other stored row was read.
  const stored = (await read("key_value_state"))
    .map(({ namespace }) => namespace)
    .filter((namespace) => !hostFree.has(namespace));
  assert.ok(stored.length > 0);
  assert.deepEqual(counted(namespaces), counted(stored));
});

test("a namespace near a host-free one, in letter case or in a prefix's length, is unmapped", async (t) => {
  const { db, rolledBack } = await world(t);
  const verdict = (name, namespace) =>
    t.test(`${namespace}, ${name}`, () =>
      rolledBack(() => db.set(namespace, "entry", {}), UNMAPPED),
    );
  for (const namespace of [
    "Browser",
    "SECURITY:versions",
    "Migration:snapshots",
  ])
    await verdict("an exact name in another letter case", namespace);
  for (const namespace of ["Oauth:tokens", "LEGACY:sessions"])
    await verdict("a prefix in another letter case", namespace);
  for (const namespace of ["oaut:tokens", "legac:sessions", "oa:requests"])
    await verdict("only the first letters of a prefix", namespace);
});

test("a legacy session family that names the candidate's service DID is not a reference", async (t) => {
  const f = await world(t);
  await ordinaryState(f);
  const [family] = await f.db.list("legacy:sessions");
  // A copied value only: no account is placed on host `three`.
  await f.db.set("legacy:sessions", family.key, {
    ...family.value,
    pdsDid: "did:web:three.example",
  });
  await f.guard("three");
  // The same row says nothing about the host that really serves the account.
  await assert.rejects(f.guard("one"), EXISTS);
});

/** A completed owner-authorized move of the account of `from` to `to`. */
async function moved(t, from, to, moves = {}) {
  const f = await world(t, { moves });
  await f.moveOwned(from, to);
  return { ...f, ...(await movedFacts(f.db, f.signups[from].did)) };
}

/** The journal row of the account's move in `migration:history`. */
async function movedFacts(db, did) {
  const [history] = (await db.list("migration:history")).filter(
    ({ value }) => value.did === did,
  );
  return { did, history, operationId: history.value.authorityOperationId };
}

/**
 * Replace the move's signed update by one made from its facts by `edit`, in
 * every row that holds it, so that the rows still agree about the update.
 */
async function resigned({ db }, { did, history, operationId }, edit) {
  const { plcOp, plcOpCid: old } = history.value;
  const { sig, ...before } = plcOp;
  const after = edit(structuredClone(before));
  const next = String(await cidForCbor({ ...after, sig }));
  const swap = (value) => {
    if (value === old) return next;
    if (Array.isArray(value)) return value.map(swap);
    if (!value || typeof value !== "object") return value;
    if (canonicalJson(value) === canonicalJson(before)) return after;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, swap(item)]),
    );
  };
  const rewritten = (text) => JSON.stringify(swap(JSON.parse(text)));
  await db.update(
    "custody_operations",
    { cid: next, operation: canonicalJson(after) },
    sql`did = ${did} AND cid = ${old}`,
  );
  await db.update(
    "custody_history",
    { cid: next },
    sql`did = ${did} AND cid = ${old}`,
  );
  for (const row of await db.read("custody_observations"))
    await db.update(
      "custody_observations",
      { value: rewritten(row.value) },
      sql`id = ${row.id}`,
    );
  for (const row of await db.read("migration_custody_inventory"))
    await db.update(
      "migration_custody_inventory",
      { value: rewritten(row.value) },
      sql`did = ${row.did}`,
    );
  for (const [namespace, key] of [
    ["migration:history", history.key],
    ["migration:operations", `migrate:${did}`],
  ])
    await db.set(namespace, key, {
      ...(await db.get(namespace, key)),
      plcOp: { ...after, sig },
      plcOpCid: next,
    });
  await db.update(
    "external_operation_attempts",
    { step: `create-target:${next}` },
    sql`operation_id = ${operationId} AND step = ${`create-target:${old}`}`,
  );
}

const ELSEWHERE = "https://elsewhere.example/";
const OTHER_KEY = "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme";

/**
 * Alterations of a completed move of `one` to `to`, each made alone. The
 * placement ones are read before a host reference is answered, the others
 * only after it.
 */
function moveAlterations(f, { did, history, operationId }, to) {
  const { db, signups } = f;
  const { value } = history;
  const other = hosts.find((id) => id !== "one" && id !== to);
  const current = `migrate:${did}`;
  const rows = [
    ["migration:history", history.key],
    ["migration:operations", current],
  ];
  const rewrite =
    (change, which = rows) =>
    async () => {
      for (const [namespace, key] of which)
        await db.set(namespace, key, change(await db.get(namespace, key)));
    };
  const patch = (changes) => rewrite((row) => ({ ...row, ...changes }));
  const without = (field) =>
    rewrite((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => key !== field)),
    );
  const attempt = (step, changes) => () =>
    db.update(
      "external_operation_attempts",
      changes,
      sql`operation_id = ${operationId} AND step LIKE ${`${step}%`}`,
    );
  const repeated = (step, changes) => async () => {
    const [row] = (await db.read("external_operation_attempts")).filter(
      (item) => item.operation_id === operationId && item.step.startsWith(step),
    );
    await db.insert("external_operation_attempts", {
      ...row,
      id: `second-${step}`,
      ...changes,
    });
  };
  const reservation = (changes) => () =>
    db.update(
      "pds_placement_reservations",
      changes,
      sql`operation_id = ${operationId}`,
    );
  const operation = (changes) => () =>
    db.update("authority_operations", changes, sql`id = ${operationId}`);
  const account = (changes) => async () => {
    const [row] = (await db.read("accounts")).filter(
      (item) => item.did === did,
    );
    await db.update(
      "accounts",
      { data: JSON.stringify({ ...JSON.parse(row.data), ...changes }) },
      sql`did = ${did}`,
    );
  };
  const signed = () =>
    historyEventOf(db, operationId, "signed").then((event) => ({
      ...event,
      id: "second-signed-event",
    }));
  const moveObservation = async () =>
    (await db.read("custody_observations")).find(
      (row) => JSON.parse(row.value).operationId === operationId,
    );
  const update = (edit) => () =>
    resigned(f, { did, history, operationId }, edit);
  const plcOp = (changes) =>
    rewrite((row) => ({ ...row, plcOp: { ...row.plcOp, ...changes } }));
  const methods = (changes) => (facts) => ({
    ...facts,
    verificationMethods: { ...facts.verificationMethods, ...changes },
  });
  const service = (changes) => (facts) => ({
    ...facts,
    services: { ...facts.services, ...changes },
  });
  const placement = {
    "the history row is missing": () =>
      db.delete("migration:history", history.key),
    "a second history row names the operation": () =>
      db.set("migration:history", "second-move", {
        ...value,
        id: "second-move",
      }),
    "the move's phase is not complete": patch({ phase: "target-created" }),
    "the journal names another destination": patch({ targetPdsId: other }),
    "the journal names another source host": patch({ sourcePdsId: other }),
    "the journal names another source revision": patch({
      sourcePdsRevision: 2,
    }),
    "the journal's source URL is not the revision's": patch({
      sourcePdsUrl: ELSEWHERE,
    }),
    "the journal's source service DID is not the revision's": patch({
      sourcePdsDid: "did:web:elsewhere.example",
    }),
    "the journal names another operation": patch({
      authorityOperationId: "another-operation",
    }),
    "the reservation is not dispatched": reservation({ state: "reserved" }),
    "the reservation is not for a move": reservation({
      purpose: "registration",
    }),
  };
  const operationAndAttempts = {
    "the operation is pending": operation({ pending: true }),
    "the operation is not complete": operation({ state: "running" }),
    "the reservation's steps are another list": reservation({
      target_steps: JSON.stringify(["managed-migration:v2"]),
    }),
    "the reservation's steps are more": reservation({
      target_steps: JSON.stringify(["managed-migration:v1", "create-account"]),
    }),
    "an attempt is of an unknown step": attempt("probe-target", {
      step: "unknown-step",
    }),
    "an attempt's method is another step's": attempt("import-repository", {
      method: "com.atproto.repo.uploadBlob",
    }),
    "a destination attempt went to a third URL": attempt("import-repository", {
      target: ELSEWHERE,
    }),
    "a destination attempt went to the source": attempt("import-repository", {
      target: "https://one.example/",
    }),
    "a source attempt went to a third URL": attempt("source-freeze", {
      target: ELSEWHERE,
    }),
    "a source attempt went to the destination": attempt("source-freeze", {
      target: `https://${to}.example/`,
    }),
    "a destination step is left dispatched": attempt("import-repository", {
      state: "dispatched",
    }),
    "a source step is rejected": attempt("source-freeze", {
      state: "rejected",
    }),
    "a keyed step has no key": attempt("import-blob:", { step: "import-blob" }),
    "a keyed step has two keys": attempt("import-blob:", {
      step: "import-blob:one:two",
    }),
    "an exact step has a key": attempt("import-repository", {
      step: "import-repository:key",
    }),
    "the key reservation names another record": attempt("reserve-target-key:", {
      step: `reserve-target-key:${value.plcOpCid}`,
    }),
    "the key reservation's result names another key": attempt(
      "reserve-target-key:",
      { result: JSON.stringify({ signingKey: OTHER_KEY }) },
    ),
    "the KEM reservation names another record": attempt(
      "reserve-target-kem-key:",
      { step: `reserve-target-kem-key:${value.plcOpCid}` },
    ),
    "the KEM reservation's result names another key": attempt(
      "reserve-target-kem-key:",
      { result: JSON.stringify({ kemKey: OTHER_KEY }) },
    ),
    "the creation names another record": attempt("create-target:", {
      step: `create-target:${value.plcOp.prev}`,
    }),
    "a second key reservation": repeated("reserve-target-key:", {
      step: `reserve-target-key:${value.plcOpCid}`,
    }),
    "a second KEM reservation": repeated("reserve-target-kem-key:", {}),
    "a second creation": repeated("create-target:", {
      step: `create-target:${value.plcOp.prev}`,
    }),
  };
  const journal = {
    "the journal holds a key nobody names": patch({ unknownField: 1 }),
    "the journal's id is not its row's key": patch({ id: "another-id" }),
    "the journal names an account that does not exist": patch({
      did: OTHER_ACCOUNT,
    }),
    "the journal names another account": patch({ did: signups.two.did }),
    "the journal's update CID is another record's": patch({
      plcOpCid: value.plcOp.prev,
    }),
    "the journal's update is not the record's": plcOp({ alsoKnownAs: [] }),
    "the journal's endpoint names another host": patch({
      targetPlcEndpoint: `https://${other}.example`,
    }),
    "the journal's repository key is not the record's": patch({
      signingKey: OTHER_KEY,
    }),
    "the journal's source key is not the previous record's": patch({
      sourceSigningKey: OTHER_KEY,
    }),
    "the journal's KEM key is not the record's": patch({ kemKey: OTHER_KEY }),
    "the journal's KEM key is not a string": patch({ kemKey: 1 }),
    "the journal's requested update is not its update": patch({
      requestedPlcOp: { type: "plc_operation" },
    }),
    "the move has a return intent": patch({ returnIntent: {} }),
    "the move was refused": patch({ placementRefused: true }),
    "the move was abandoned": patch({ abandoned: true }),
    "the authorization names no drain": patch({
      authorization: { kind: "host-drain" },
    }),
    "the authorization's drain is not a string": patch({
      authorization: { kind: "host-drain", drainId: 1 },
    }),
    "the authorization is of another kind": patch({
      authorization: { kind: "owner", drainId: "drain" },
    }),
    "the authorization holds another key": patch({
      authorization: { kind: "host-drain", drainId: "drain", scope: "all" },
    }),
    "the authorization is no record": patch({ authorization: "host-drain" }),
    "the authorization day is no date": patch({ authorizedAt: "yesterday" }),
    "the operations row differs from the history row": rewrite(
      (row) => ({ ...row, handle: "another-handle.example" }),
      [["migration:operations", current]],
    ),
    "a second operations row names the operation": () =>
      db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value),
    "the operations row is of another key": async () => {
      await db.delete("migration:operations", current);
      await db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value);
    },
    "the journal's handle is not a string": patch({ handle: 1 }),
    "the journal's original status is not a string": patch({
      originalStatus: 1,
    }),
    "the journal's completion day is no date": patch({
      completedAt: "yesterday",
    }),
    "the journal's update carries another signature": plcOp({ sig: "another" }),
  };
  for (const field of [
    "phase",
    "targetPdsId",
    "sourcePdsId",
    "sourcePdsRevision",
    "sourcePdsUrl",
    "sourcePdsDid",
  ])
    placement[`the journal has no ${field}`] = without(field);
  for (const field of [
    "id",
    "did",
    "handle",
    "originalStatus",
    "authorizedAt",
    "completedAt",
    "targetPlcEndpoint",
    "signingKey",
    "sourceSigningKey",
    "plcOp",
    "plcOpCid",
  ])
    journal[`the journal has no ${field}`] = without(field);
  if (value.kemKey !== undefined)
    journal["the journal lacks the KEM key the record holds"] =
      without("kemKey");
  const custody = {
    "the signed update names another host": update(
      service({
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: `https://${other}.example`,
        },
      }),
    ),
    "the signed update names a repository key that is not the journal's":
      update(methods({ atproto: OTHER_KEY })),
    "the signed update names a KEM key that is not the journal's": update(
      methods({ atproto_kem: OTHER_KEY }),
    ),
    "the signed update names another verification method": update(
      methods({ atproto_labeler: OTHER_KEY }),
    ),
    "the signed update names another service": update(
      service({ other: { type: "Other", endpoint: ELSEWHERE } }),
    ),
    "the signed update changed the rotation keys": update((facts) => ({
      ...facts,
      rotationKeys: [OTHER_KEY],
    })),
    "the signed update changed the handle": update((facts) => ({
      ...facts,
      alsoKnownAs: ["at://another-handle.example"],
    })),
    "there is no signed event": () =>
      db.remove(
        "custody_history",
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "there are two signed events": async () =>
      db.insert("custody_history", await signed()),
    "a host-reference row names the operation": () =>
      db.set("registration:host-references", OTHER_ACCOUNT, { operationId }),
    "an operation journal names the operation": () =>
      db.set("operations", `status:${OTHER_ACCOUNT}`, {
        authorityOperationId: operationId,
      }),
    "a pending refresh of another shape names the operation": () =>
      db.set("custody:refresh-pending", did, { error: "Other", operationId }),
    "the signed event is not Entryway's": () =>
      db.update(
        "custody_history",
        { provenance: "directory-observed-publication" },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "the signed event cites an observation": async () =>
      db.update(
        "custody_history",
        { supporting_observation_id: (await moveObservation()).id },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "the signed event is of another account": () =>
      db.update(
        "custody_history",
        { did: signups.two.did },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "an event of the account names the move without an observation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, operationId, "observed")),
        id: "extra-observed-event",
        supporting_observation_id: null,
      }),
    "an observation of another account names the move": () =>
      observationNaming(db, signups.two.did, operationId),
    "an observation's directory is not its row's": async () =>
      db.update(
        "custody_observations",
        { directory: "https://another-directory.example" },
        sql`id = ${(await moveObservation()).id}`,
      ),
  };
  const placed = {
    "the account row is on the source": () =>
      db.update("accounts", { pds_id: "one" }, sql`did = ${did}`),
    "the account's data names the source": account({ pdsId: "one" }),
    "the account's data names another revision": account({ pdsRevision: 2 }),
    "the account's data names another URL": account({ pdsUrl: ELSEWHERE }),
  };
  return {
    placement,
    later: {
      ...operationAndAttempts,
      ...journal,
      ...custody,
      ...placed,
    },
  };
}

test("after an owner-authorized move an unrelated host passes and the destination and the source are refused", async (t) => {
  const f = await moved(t, "one", "two");
  assert.equal((await f.db.list("migration:history")).length, 1);
  assert.equal((await f.db.list("migration:operations")).length, 1);
  assert.equal(f.history.value.authorization, undefined);
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
  // No account is placed on the source any more; it keeps the inactive copy.
  await assert.rejects(f.guard("one"), EXISTS);
});

test("after a drain-authorized move an unrelated host passes and the destination and the source are refused", async (t) => {
  // The drain runs only in the serving phase; the destination holds a KEM key.
  const f = await world(t, { moves: { kem: { one: true } }, activate: true });
  await f.moveDrained("two", "one");
  const { history } = await movedFacts(f.db, f.signups.two.did);
  assert.equal(history.value.authorization.kind, "host-drain");
  assert.equal(typeof history.value.authorization.drainId, "string");
  assert.equal(typeof history.value.kemKey, "string");
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a move's destination is a placement, its source keeps the inactive copy and the signup's host is the source", async (t) => {
  const f = await moved(t, "one", "two");
  const named = new Map();
  const reading = (decoder) => ({
    ...decoder,
    placement: (group, context) => {
      const references = decoder.placement(group, context);
      named.set(
        group.id,
        references.map(({ kind, hostId }) => [kind, hostId]),
      );
      return references;
    },
  });
  const registry = {
    byKind: new Map([
      ["create", reading(signupDecoder)],
      ["managed-migration", reading(moveDecoder)],
    ]),
    unreservedByKind: new Map(),
    undecoded: signupDecoder,
  };
  await f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
  assert.deepEqual(Object.fromEntries(named), {
    [f.signups.one.operationId]: [["retention", "one"]],
    [f.signups.two.operationId]: [["placement", "two"]],
    [f.operationId]: [
      ["placement", "two"],
      ["retention", "one"],
    ],
  });
});

test("a move to an empty host is the only reference to it", async (t) => {
  const f = await moved(t, "one", "three");
  // The proof alone: the guard would also refuse the account placed on it.
  await assert.rejects(f.proof("three"), EXISTS);
  await assert.rejects(f.proof("one"), EXISTS);
  await assert.rejects(f.proof("two"), EXISTS);
});

test("a handle change, a status change and a custody refresh after a move do not block an unrelated host", async (t) => {
  const f = await moved(t, "one", "two");
  const { did } = f.signups.one;
  await f.accounts.updateHandle(did, "renamed-user.example");
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.refreshCustodyObservation(did);
  assert.deepEqual(
    new Set((await f.db.read("authority_operations")).map((row) => row.kind)),
    new Set([
      "create",
      "managed-migration",
      "handle",
      "status",
      "custody-observe",
    ]),
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
  await assert.rejects(f.guard("one"), EXISTS);
});

test("one account moved and one not: an unrelated host passes and both hosts are refused", async (t) => {
  const f = await moved(t, "two", "one");
  const unmoved = (await f.db.read("accounts")).find(
    (row) => row.did === f.signups.one.did,
  );
  assert.equal(unmoved.pds_id, "one");
  await f.guard("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a move that failed once and was resumed is accepted with the trace of its failure", async (t) => {
  const failures = new Set();
  const f = await world(t, { moves: { failures } });
  const { did } = f.signups.one;
  // Lost after the signups, which also create accounts on `two`.
  failures.add("two/com.atproto.server.createAccount");
  await assert.rejects(f.moveOwned("one", "two"));
  // The operator authorizes the retry; the owner's retry completes the move.
  const lost = await f.accounts.ownership.pendingExternal(did);
  await f.accounts.ownership.approveRecovery({
    ...(lost.recovery
      ? {
          previousAuthorization: {
            id: lost.recovery.id,
            version: lost.recovery.version,
          },
        }
      : {}),
    operationId: lost.operationId,
    externalAttemptId: lost.id,
    executionAttemptId: lost.executionAttemptId,
    target: lost.target,
    action: "retry-if-safe",
    dispatcherIsolationReference: "fixture:completed-callback",
    upstreamDrainReference: "fixture:no-outstanding-transport",
  });
  await f.migration.importAccount(f.owner(did), { did, pdsId: "two" });
  const { history } = await movedFacts(f.db, did);
  assert.equal(history.value.phase, "complete");
  assert.equal(typeof history.value.lastErrorMessage, "string");
  await f.guard("three");
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a completed move altered in any piece is unmapped beside a valid signup", async (t) => {
  const f = await moved(t, "one", "two", { kem: { two: true } });
  assert.equal(typeof f.history.value.kemKey, "string");
  await f.guard("three");
  const { placement, later } = moveAlterations(f, f, "two");
  for (const [name, change] of Object.entries({ ...placement, ...later }))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("a move without a KEM key is altered in the pieces that a KEM key would have set", async (t) => {
  const f = await moved(t, "one", "two");
  assert.equal(f.history.value.kemKey, undefined);
  const { later } = moveAlterations(f, f, "two");
  for (const name of [
    "the journal's KEM key is not the record's",
    "the signed update names a KEM key that is not the journal's",
    "the KEM reservation's result names another key",
    "a second KEM reservation",
  ])
    await t.test(name, () => refusedThen(f, f.proof, later[name], UNMAPPED));
});

test("a move's own fields that no row reads are accepted, and so are a rejected probe, a recovery and the operation's phase", async (t) => {
  const f = await moved(t, "one", "two");
  const bookkeeping = async () => {
    for (const [namespace, key] of [
      ["migration:history", f.history.key],
      ["migration:operations", `migrate:${f.did}`],
    ])
      await f.db.set(namespace, key, {
        ...(await f.db.get(namespace, key)),
        lastError: "Error",
        lastErrorMessage: "a reply was lost",
        requestedPlcOp: f.history.value.plcOp,
      });
  };
  await t.test("bookkeeping and the requested update", () =>
    f.accepted(bookkeeping),
  );
  await t.test("a probe the destination turned down", () =>
    f.accepted(() =>
      f.db.update(
        "external_operation_attempts",
        { state: "rejected" },
        sql`operation_id = ${f.operationId} AND step = 'probe-target'`,
      ),
    ),
  );
  await t.test("an attempt that holds an operator's recovery", () =>
    f.accepted(() =>
      f.db.update(
        "external_operation_attempts",
        { recovery: JSON.stringify({ action: "retry-if-safe" }) },
        sql`operation_id = ${f.operationId} AND step LIKE 'create-target:%'`,
      ),
    ),
  );
  await t.test("an operation row in another phase", () =>
    f.accepted(() =>
      f.db.update(
        "authority_operations",
        { phase: "migration-complete" },
        sql`id = ${f.operationId}`,
      ),
    ),
  );
});

test("a move altered after its destination was read still answers a host reference first", async (t) => {
  const f = await moved(t, "one", "three", { kem: { three: true } });
  // The proof alone: the guard would first refuse the account placed on `three`.
  await assert.rejects(f.proof("three"), EXISTS);
  const { placement, later } = moveAlterations(f, f, "three");
  for (const [name, change] of Object.entries(placement))
    await t.test(`${name} is unmapped`, () =>
      refusedThen(f, f.proof, change, UNMAPPED),
    );
  for (const [name, change] of Object.entries(later))
    await t.test(`${name} is read after the reference`, () =>
      refusedThen(f, f.proof, change, EXISTS),
    );
});

test("the signup decoder is as strict as before for an account that has not moved", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const row = async (changes) => {
    const [account] = (await f.db.read("accounts")).filter(
      (item) => item.did === did,
    );
    return { ...JSON.parse(account.data), ...changes };
  };
  await t.test("its row is placed on another host with no move", () =>
    refusedThen(
      f,
      f.proof,
      () => f.db.update("accounts", { pds_id: "two" }, sql`did = ${did}`),
      UNMAPPED,
    ),
  );
  for (const changes of [
    { pdsId: "two" },
    { pdsRevision: 2 },
    { pdsUrl: "https://two.example/" },
  ])
    await t.test(`its data holds ${JSON.stringify(changes)}`, () =>
      refusedThen(
        f,
        f.proof,
        async () =>
          f.db.update(
            "accounts",
            { data: JSON.stringify(await row(changes)) },
            sql`did = ${did}`,
          ),
        UNMAPPED,
      ),
    );
});

test("a move that is unfinished, and one that ended refused, are still unmapped", async (t) => {
  await t.test("the destination's reply to the import is lost", async (sub) => {
    const failures = new Set(["two/com.atproto.repo.importRepo"]);
    const f = await world(sub, { moves: { failures } });
    await assert.rejects(f.moveOwned("one", "two"));
    const [history] = await f.db.list("migration:history");
    assert.notEqual(history.value.phase, "complete");
    await assert.rejects(f.guard("three"), UNMAPPED);
  });
  await t.test("the destination was draining at admission", async (sub) => {
    const f = await world(sub, { moves: {} });
    await f.seeded.lifecycle.transition("two", "drain", 1, 1, "drain-two");
    await assert.rejects(f.moveOwned("one", "two"));
    const [history] = await f.db.list("migration:history");
    assert.equal(history.value.placementRefused, true);
    await assert.rejects(f.guard("three"), UNMAPPED);
  });
});

test("a row of a move journal that names an operation that is no move is unmapped", async (t) => {
  const f = await world(t);
  const { operationId } = f.signups.one;
  for (const namespace of ["migration:history", "migration:operations"])
    await t.test(`a row of ${namespace} names a signup`, () =>
      f.rolledBack(
        () =>
          f.db.set(namespace, "entry", { authorityOperationId: operationId }),
        UNMAPPED,
      ),
    );
});

/** A candidate that no host reference names. */
const NOBODY = {
  id: "nobody",
  dids: new Set(),
  endpoints: new Set(),
  canonicalDid: (value) => value,
  canonicalEndpoint: (value) => value,
};

test("where an account is placed is read from its custody records and compared with its row", async (t) => {
  const f = await moved(t, "one", "two");
  // The signup decoder with nothing left of its evidence phase but that
  // comparison, and a move that is only placed: the shared function alone.
  const placedOnly = (did) => ({
    byKind: new Map([
      [
        "create",
        {
          ...signupDecoder,
          evidence: async (group, context) => {
            if (group.journals[0].value.did === did)
              assertAccountPlaced(context, did);
          },
        },
      ],
      [
        "managed-migration",
        { ...moveDecoder, operation: () => {}, evidence: async () => {} },
      ],
    ]),
    unreservedByKind: new Map(),
    undecoded: signupDecoder,
  });
  const check = (did) => () =>
    f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, placedOnly(did)));
  const { did } = f.signups.one;
  // Moved to `two`, placed by the move; the other account by its signup.
  await check(did)();
  await check(f.signups.two.did)();
  const [genesis] = (await f.db.read("custody_operations")).filter(
    (row) => row.did === did && JSON.parse(row.operation).prev === null,
  );
  const update = (await f.db.read("custody_operations")).find(
    (row) => row.did === did && row.cid === f.history.value.plcOpCid,
  );
  const refuses = (name, changed, change) =>
    t.test(name, () => refusedThen(f, check(changed), change, UNMAPPED));
  await refuses("its row is on the host it left", did, () =>
    f.db.update("accounts", { pds_id: "one" }, sql`did = ${did}`),
  );
  await refuses("its row names a host that was never its", did, () =>
    f.db.update("accounts", { pds_id: "three" }, sql`did = ${did}`),
  );
  for (const changes of [
    { pdsId: "one" },
    { pdsRevision: 2 },
    { pdsUrl: ELSEWHERE },
    { did: OTHER_ACCOUNT },
  ])
    await refuses(
      `its data holds ${JSON.stringify(changes)}`,
      did,
      async () => {
        const [account] = (await f.db.read("accounts")).filter(
          (row) => row.did === did,
        );
        await f.db.update(
          "accounts",
          { data: JSON.stringify({ ...JSON.parse(account.data), ...changes }) },
          sql`did = ${did}`,
        );
      },
    );
  await refuses(
    "its row is on another host with no move",
    f.signups.two.did,
    () =>
      f.db.update(
        "accounts",
        { pds_id: "one" },
        sql`did = ${f.signups.two.did}`,
      ),
  );
  await refuses("its records have two heads", did, async () => {
    await f.db.insert("custody_operations", { ...update, cid: "another-head" });
    await f.db.insert("custody_history", {
      ...(await historyEventOf(f.db, f.operationId, "signed")),
      id: "another-head-event",
      cid: "another-head",
    });
  });
  await refuses("its records have no head", did, () =>
    f.db.update(
      "custody_operations",
      { operation: JSON.stringify({ prev: update.cid }) },
      sql`did = ${did} AND cid = ${genesis.cid}`,
    ),
  );
});

import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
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
import { assertCompletedSignupReferences } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import * as moveProof from "../../dist/src/database/drizzle/pds-move-reference-proof.js";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import { createPlcOperations } from "../../dist/src/plc/operations.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "./database-fixture.mjs";
import { seedRegistry } from "./registry-fixture.mjs";
import { createAccountMigration } from "../../dist/src/features/pds-migration/move-between-pds.mjs";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createHostDrainer } from "../../dist/src/features/pds-registry/drain-hosts.js";

// Read through the namespace: a build without the decoder of a move refused at
// admission still loads this file, and its tests then fail one by one.
export const { moveDecoder, refusedMove } = moveProof;

export const UNMAPPED = /PdsEnrollmentReferencesUnmapped/;

export const EXISTS = /PdsEnrollmentReferencesExist/;

export const hosts = ["one", "two", "three"];

/**
 * The PDS double of each test context. A context gets one `https.request`
 * mock, however many worlds it builds: a second mock of the method in one
 * context is restored after the test to the first mock, not to Node's
 * function, which later files in the same process would then call. The world
 * built last answers, with its own signing key, as when each world installed
 * its own mock over the others.
 */
export const pdsDoubles = new WeakMap();

/**
 * Two real, completed and observed signups on hosts `one` and `two`, beside an
 * associated, empty host `three`. Built through the product registration path.
 * With `moves`, the hosts keep real repositories, so accounts can be moved
 * between them through the product's migration; `moves` names the hosts that
 * hold a KEM key and the requests that are lost after the host served them.
 */
export async function world(
  t,
  { moves, activate = false, wrapPlacement, empty } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-reference-proof-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // With `empty`, a fourth associated host no signup names.
  const seeded = await seedRegistry(
    db,
    (empty ? [...hosts, "four"] : hosts).map((id) => ({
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
    const kemKey = await P256Keypair.create();
    if (!pdsDoubles.has(t)) {
      const double = {};
      pdsDoubles.set(t, double);
      t.mock.method(https, "request", (url, _options, respond) => {
        const request = new EventEmitter();
        request.write = () => true;
        request.end = () =>
          queueMicrotask(() => {
            const { pathname } = new URL(url);
            let result = {};
            if (pathname.endsWith("reserveSigningKey"))
              result = { signingKey: double.signingKey.did() };
            else if (pathname.endsWith("reserveKemKey"))
              result = { kemKey: double.kemKey.did() };
            const response = Readable.from([JSON.stringify(result)]);
            response.statusCode = 200;
            response.headers = { "content-type": "application/json" };
            respond(response);
          });
        return request;
      });
    }
    pdsDoubles.get(t).signingKey = signingKey;
    pdsDoubles.get(t).kemKey = kemKey;
  }
  const accounts = await createAccounts({
    db,
    config: moves ? { ...config, issuer: "https://entryway.example" } : config,
    placement:
      wrapPlacement?.(seeded.placement(db), seeded) ?? seeded.placement(db),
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
  const f = {
    db,
    accounts,
    config,
    offline,
    signups,
    guard,
    proof,
    rolledBack,
    accepted,
    run,
    lifecycle: seeded.lifecycle,
  };
  return moves
    ? { ...f, ...(await movement(f, seeded, config, registryTransport)) }
    : f;
}

/**
 * The reference PDSs: each host keeps real repositories, as the migration
 * contract fixture's do, and answers the registry transport with a `Response`.
 * `kem` names the hosts that hold a KEM key (a 0.6.0-like PDS); a request in
 * `failures` is lost once, after the host served it.
 * `afterProbe` runs once a host answered a move's probe. `afterDirectory`
 * names a destination's `createAccount` requests that it fails after it
 * published the signed move and before it wrote the account.
 * Each key reservation allocates a new repository key, and the repository is
 * signed by the key its document names, as a PDS does; the host answers the
 * keys it holds for an account, and an import replaces the repository of the
 * account that asked, as a return needs.
 */
export async function referenceHosts({
  credentials,
  publish,
  head,
  kem = {},
  failures = new Set(),
  afterProbe,
  afterDirectory = new Set(),
}) {
  const reserved = new Map(); // host id: every repository key its reservations allocated
  const kemOf = new Map();
  for (const id of hosts) {
    reserved.set(id, []);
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
  const car = async (repo, storage) =>
    new Response(await blocksToCarFile(repo.cid, storage.blocks), {
      headers: { "content-type": "application/vnd.ipld.car" },
    });
  const adminCredential = (id) => {
    const encoded = Buffer.from(
      `admin:${credentials[id].adminPassword}`,
    ).toString("base64");
    return `Basic ${encoded}`;
  };
  // The account the bearer token names, once it is addressed to the host.
  const bearerSubject = (id, authorization) => {
    if (!authorization?.startsWith("Bearer ")) return undefined;
    const claims = JSON.parse(
      Buffer.from(authorization.slice(7).split(".")[1], "base64url").toString(),
    );
    if (claims.aud !== `did:web:${id}.example`)
      throw new Error("Wrong audience");
    return claims.sub;
  };
  const assertAdmin = ({ authorization, admin }) => {
    if (authorization !== admin) throw new Error("Not the admin credential");
  };
  const hostStatus = async ({ id, did, node }) => {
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
  const createHostedAccount = async ({ id, did, method, body }) => {
    const signup = body.plcOp.prev === null;
    // The destination publishes the signed move; the registration's genesis
    // is the directory's first entry.
    if (!signup) await publish(did, body.plcOp);
    if (afterDirectory.delete(`${id}/${method}`))
      throw new Error(
        "Simulated destination failure after the directory write, before its account record",
      );
    const key = reserved
      .get(id)
      .find((item) => item.did() === body.plcOp.verificationMethods.atproto);
    if (!key) throw new Error(`No key of ${id} was reserved for ${did}`);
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
        key,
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
      key,
      // The KEM key the account was created with, when its document names one.
      kem: body.plcOp.verificationMethods.atproto_kem,
    });
    if (signup) carried.set(did, new Set([blobCid]));
    return { accessJwt: "unused", handle: body.handle, did };
  };
  // One handler per PDS method. A handler returns a `Response` to answer
  // directly, or the JSON result that a request in `failures` may still lose.
  const hostHandlers = {
    "com.atproto.server.reserveSigningKey": async ({ id }) => {
      const key = await Secp256k1Keypair.create();
      reserved.get(id).push(key);
      return { signingKey: key.did() };
    },
    "com.atproto.server.reserveKemKey": ({ id, method }) => {
      const key = kemOf.get(id);
      if (!key)
        return json(
          {
            error: "InvalidRequest",
            message: `No service configured for ${method}`,
          },
          400,
        );
      return { kemKey: key.did() };
    },
    "com.atproto.server.createAccount": createHostedAccount,
    "com.atproto.repo.describeRepo": ({ did, node }) => ({
      handle: node()?.handle,
      did,
      didDoc: {},
    }),
    "com.atproto.identity.getRecommendedDidCredentials": ({ node }) => {
      // The keys the host holds for the account: its repository's and, when
      // it was created with one, its KEM key.
      if (!node()) return json({ error: "AccountNotFound" }, 404);
      return {
        verificationMethods: {
          atproto: node().key.did(),
          ...(node().kem ? { atproto_kem: node().kem } : {}),
        },
      };
    },
    "com.atproto.admin.getAccountInfo": async ({ id, did, node }) => {
      // Asked once the destination answered, whether or not it holds the actor.
      await afterProbe?.(id);
      if (!node()) return json({ error: "NotFound" }, 400);
      return { did, handle: node().handle };
    },
    "com.atproto.admin.updateSubjectStatus": (request) => {
      assertAdmin(request);
      if (!request.node()) return json({ error: "AccountNotFound" }, 404);
      request.node().active = !request.body.deactivated.applied;
    },
    "com.atproto.admin.deleteAccount": (request) => {
      assertAdmin(request);
      held.delete(`${request.id}/${request.did}`);
    },
    "com.atproto.admin.updateAccountHandle": ({ node, body }) => {
      node().handle = body.handle;
    },
    "com.atproto.server.checkAccountStatus": hostStatus,
    "com.atproto.sync.getRepo": ({ node }) => car(node().repo, node().storage),
    "com.atproto.admin.getSubjectStatus": ({ did, node, param }) => {
      const cid = param.get("blob");
      if (!node().blobs.has(cid)) return json({ error: "NotFound" }, 400);
      return {
        subject: { $type: "com.atproto.admin.defs#repoBlobRef", did, cid },
        takedown: { applied: false },
      };
    },
    "com.atproto.sync.listBlobs": ({ did }) => ({
      cids: [...carried.get(did)],
    }),
    "com.atproto.space.listSpaces": () =>
      json({ error: "MethodNotImplemented" }, 501),
    "com.atproto.sync.getBlob": ({ node, param }) => {
      const bytes = node().blobs.get(param.get("cid"));
      if (!bytes)
        return json(
          { error: "InvalidRequest", message: "Blob not found" },
          400,
        );
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    },
    "com.atproto.repo.importRepo": async ({ node, options }) => {
      // The authenticated account's repository: a move's new actor, or the
      // retained actor of a return.
      const current = node();
      const parsed = await readCarWithRoot(Buffer.from(options.body));
      current.storage = new MemoryBlockstore(parsed.blocks);
      current.repo = await Repo.load(current.storage, parsed.root);
      current.imported = true;
    },
    "com.atproto.repo.uploadBlob": async ({ node, options }) => {
      const bytes = Buffer.from(options.body);
      const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
      node().blobs.set(cid, bytes);
      return { blob: { ref: { $link: cid } } };
    },
    "com.atproto.repo.applyWrites": async ({ node, body }) => {
      if (body.swapCommit !== String(node().repo.cid))
        return json({ error: "InvalidSwap" }, 400);
      node().repo = await node().repo.applyWrites([], node().key);
    },
  };
  return async (input, options = {}) => {
    const url = new URL(input);
    const id = hosts.find((host) => `${host}.example` === url.hostname);
    if (!id) throw new Error(`No request may leave the hosts: ${url}`);
    const method = url.pathname.split("/").at(-1);
    const authorization = options.headers?.authorization;
    const param = url.searchParams;
    const bearer = bearerSubject(id, authorization);
    const body =
      typeof options.body === "string" ? JSON.parse(options.body) : undefined;
    const did =
      bearer ??
      body?.did ??
      body?.repo ??
      body?.subject?.did ??
      param.get("did") ??
      param.get("repo");
    const handler = Object.hasOwn(hostHandlers, method)
      ? hostHandlers[method]
      : undefined;
    if (!handler) throw new Error(`Unexpected request ${id}/${method}`);
    const reply = await handler({
      id,
      did,
      method,
      authorization,
      admin: adminCredential(id),
      body,
      options,
      param,
      node: () => held.get(`${id}/${did}`),
    });
    if (reply instanceof Response) return reply;
    if (failures.delete(`${id}/${method}`))
      throw new Error("Simulated connection loss after upstream commit");
    return json(reply ?? {});
  };
}

/**
 * The product's migration over the world's hosts, with a drain store: the
 * owner's move and a drain's move of one account, as the serving app makes them.
 */
export async function movement(
  { db, accounts, signups },
  seeded,
  config,
  transport,
) {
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
      chargeBlobCheck: async () => {},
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
  /** A drain run on `from` that admits its account's move to `to`, and that move's input. */
  const drain = async (from, to) => {
    const { did } = signups[from];
    const run = await drains.start(from, {
      revision: 1,
      expectedLifecycleVersion: (await seeded.registry.readHost(from))
        .lifecycleVersion,
      targetHostId: to,
      commandKey: `drain-${from}`,
    });
    await drains.recordAdmitted(run.id, did, "transfer-1");
    return {
      did,
      run,
      input: {
        did,
        sourcePdsId: from,
        targetPdsId: to,
        transferId: "transfer-1",
        drainId: run.id,
      },
    };
  };
  return {
    migration,
    seeded,
    owner,
    drains,
    moveOwned: (from, to) => {
      const { did } = signups[from];
      return migration.importAccount(owner(did), {
        did,
        pdsId: to,
        token: "migration-proof",
      });
    },
    drain,
    moveDrained: async (from, to) =>
      migration.moveForDrain((await drain(from, to)).input),
    /** One pass of the drain worker over `host`. It gives up the moves that a
     * cancelled run left unstarted, and starts nothing. */
    workerPass: (host) =>
      createHostDrainer({
        hosts: async () => [{ hostId: host }],
        drains,
        move: async () => {
          throw new Error("a pass over a cancelled run starts no move");
        },
        transferStatus: (id) => migration.transferStatus(id),
        abandon: (id) => migration.abandonUnstarted(id),
        sourceReadable: async () => false,
        destinationEligible: async () => false,
      })(),
  };
}

export const OTHER_ACCOUNT = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

export const STATUS_CHANGE = "com.atproto.admin.updateSubjectStatus";

/**
 * `change` is made, then `check`, the guard or the proof alone, must refuse
 * the host with `verdict`. The transaction is always rolled back.
 */
export const refusedThen = (f, check, change, verdict, host = "three") =>
  assert.rejects(
    f.db.transact(async () => {
      await change();
      await assert.rejects(check(host), verdict);
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );

/** A custody history event of a signup, to be copied for another operation. */
export const historyEventOf = async (db, operationId, kind) =>
  (await db.read("custody_history")).find(
    (row) => row.operation_id === operationId && row.kind === kind,
  );

/**
 * A copy of an account's custody observation: valid, recorded for another
 * account, under another id and naming another operation.
 */
export async function observationNamed(db, did, id, operationId) {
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
export async function inventoryPairing(db, did, id) {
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
export async function observedWithInventory(db, did, id, operationId) {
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
 * Change a stored custody record and every observed entry of its CID alike:
 * what a directory that published the changed operation would have observed.
 */
export async function publishedAlike(db, did, cid, change) {
  const record = (await db.read("custody_operations")).find(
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
export const otherHost = (facts) => ({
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
export async function observationNaming(db, did, operationId) {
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
 * A signature for an account's holder, driven through the product
 * `signPlcOperation` handler: the account's custody is observed first; a
 * request refused after that throws (`InvalidToken` or `InvalidPlcOperation`),
 * releasing the operation at `phase: "admitted"` with `last_error_code` and no
 * signed update; one that succeeds signs an update and records it as
 * Entryway's. The holder publishes the update, so nothing reaches a host or
 * the directory.
 */
export async function signedFor(f, did, request, { refused } = {}) {
  const before = new Set(
    (await f.db.read("authority_operations")).map((row) => row.id),
  );
  const plcOps = createPlcOperations({
    db: f.db,
    custody: f.accounts.custody,
    config: f.config,
    accounts: f.accounts,
    sendCode: async () => ({}),
    consumeCode: async (_purpose, _subject, code) => code === "valid-token",
    pdsCall: async () => {
      throw new Error("signPlcOperation must not call a PDS");
    },
  });
  const account = await f.accounts.get(did);
  assert.ok(account);
  let signedOperation;
  if (refused === "invalid-token") {
    await assert.rejects(
      plcOps.signPlcOperation(account, { token: "wrong-token", ...request }),
      /InvalidToken|Code is invalid/,
    );
  } else if (refused === "invalid-operation") {
    await assert.rejects(
      plcOps.signPlcOperation(account, { token: "valid-token", ...request }),
      /InvalidPlcOperation|invalid/,
    );
  } else {
    const result = await plcOps.signPlcOperation(account, {
      token: "valid-token",
      ...request,
    });
    assert.ok(result?.operation);
    signedOperation = result.operation;
  }
  const operation = (await f.db.read("authority_operations")).find(
    (row) => !before.has(row.id),
  );
  const history = (await f.db.read("custody_history")).filter(
    (row) => row.operation_id === operation.id,
  );
  const signed = history.find((row) => row.kind === "signed");
  const record = signed
    ? (await f.db.read("custody_operations")).find(
        (row) => row.did === did && row.cid === signed.cid,
      )
    : undefined;
  const observations = (await f.db.read("custody_observations")).filter(
    (row) => JSON.parse(row.value).operationId === operation.id,
  );
  return {
    operation,
    signed,
    signedOperation,
    record,
    events: history.filter((row) => row.kind === "observed"),
    nullifiedEvents: history.filter((row) => row.kind === "nullified"),
    observations,
  };
}

/** A completed owner-authorized move of the account of `from` to `to`. */
export async function moved(t, from, to, moves = {}) {
  const f = await world(t, { moves });
  await f.moveOwned(from, to);
  return { ...f, ...(await movedFacts(f.db, f.signups[from].did)) };
}

/** The journal row of the account's move in `migration:history`. */
export async function movedFacts(db, did) {
  const history = (await db.list("migration:history")).find(
    ({ value }) => value.did === did,
  );
  return { did, history, operationId: history.value.authorityOperationId };
}

/**
 * Replace the move's signed update by one made from its facts by `edit`, in
 * every row that holds it, so that the rows still agree about the update.
 */
export async function resigned({ db }, { did, history, operationId }, edit) {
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
  const oldStep = `create-target:${old}`;
  await db.update(
    "external_operation_attempts",
    { step: `create-target:${next}` },
    sql`operation_id = ${operationId} AND step = ${oldStep}`,
  );
}

export const ELSEWHERE = "https://elsewhere.example/";

export const OTHER_KEY =
  "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme";

/** A candidate that no host reference names. */
export const NOBODY = {
  id: "nobody",
  dids: new Set(),
  endpoints: new Set(),
  canonicalDid: (value) => value,
  canonicalEndpoint: (value) => value,
};

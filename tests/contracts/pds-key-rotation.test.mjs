import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { eq, gt } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  createPdsKeyRotationStore,
  openKeyRotation,
} from "../../dist/src/database/drizzle/pds-key-rotation.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import {
  parsePdsRegistryKeyring,
  decryptPdsCredential,
} from "../../dist/src/database/pds-registry-crypto.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createKeyRotator } from "../../dist/src/features/pds-registry/rotate-keys.js";
import { PlcError } from "../../dist/src/plc/errors.js";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const HOST = "host-a";
const ENDPOINT = "https://host-a.example.test";
const trust = {
  issuer: "https://entryway.example",
  serviceDid: "did:web:entryway.example",
  jwtPublicKeyHex: "fixture-public-key",
  plcRotationKeyDid: "did:key:fixture",
};
const hexOf = async (pair) => Buffer.from(await pair.export()).toString("hex");
const newKey = () => Secp256k1Keypair.create({ exportable: true });
const signerOf = async (pair) =>
  Secp256k1MigrationPlcSigner.fromHex(await hexOf(pair));

/** An in-memory PLC directory that applies the library's own fork rule. */
function createDirectory() {
  const logs = new Map();
  const entry = async (operation) => ({
    cid: await cidForCbor(operation),
    operation,
    createdAt: new Date(),
  });
  return {
    logs,
    async seed(operations) {
      const did = await plc.didForCreateOp(operations[0]);
      logs.set(did, await Promise.all(operations.map(entry)));
      return did;
    },
    head: (did) => logs.get(did).at(-1).operation,
    length: (did) => logs.get(did).length,
    async send(did, operation) {
      const log = logs.get(did);
      const { nullified } = await plc.assureValidNextOp(did, log, operation);
      const kept = log.filter(
        (item) => !nullified.some((cid) => cid.equals(item.cid)),
      );
      kept.push(await entry(operation));
      logs.set(did, kept);
    },
  };
}

async function genesis({ rotationKeys, signer, pds = ENDPOINT }) {
  const signingKey = await Secp256k1Keypair.create();
  return plc.signOperation(
    plc.formatAtprotoOp({
      signingKey: signingKey.did(),
      rotationKeys,
      handle: "user.example.test",
      pds,
      prev: null,
    }),
    signer,
  );
}

async function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-key-rotation-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const keyA = randomBytes(32).toString("base64");
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "a",
    keys: { a: keyA },
  });
  const now = await db.databaseTime();
  await db.insert("pds_hosts", {
    id: HOST,
    revision: 1,
    configured_order: 1,
    association: "associated",
    lifecycle: "enabled",
    active_revision: 1,
    staged_revision: 1,
    onboarding_mode: "existing-stock",
    import_state: "complete",
  });
  await db.insert("pds_host_revisions", {
    host_id: HOST,
    revision: 1,
    service_did: "did:web:host-a.example.test",
    public_url: ENDPOINT,
    internal_url: "https://host-a.internal",
    configured_order: 1,
  });
  await db.insert("pds_host_imports", {
    id: "import-1",
    host_id: HOST,
    revision: 1,
    export_digest: "a".repeat(64),
    expected_count: 0,
    state: "completed",
    command_key: "start",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: now,
  });
  const directoryOfPlc = createDirectory();
  const left = new Set();
  const hot = await newKey();
  const recovery = await newKey();
  const hotSigner = await signerOf(hot);
  const stores = [];
  const rotatorFor = (workerId, overrides = {}) => {
    const rotations = createPdsKeyRotationStore(db, keyring);
    stores.push(rotations);
    const ownership = createOperationOwnership({
      store: createOperationOwnershipStore(db),
      workerId,
    });
    return {
      rotations,
      ownership,
      rotate: createKeyRotator({
        rotations,
        endpointOf: async () => ENDPOINT,
        async pdsSigner(hostId, version) {
          const hex = await rotations.readKey(hostId, version);
          return hex ? Secp256k1MigrationPlcSigner.fromHex(hex) : undefined;
        },
        hotSigner,
        recoveryKey: recovery.did(),
        isOnHost: async (did) => !left.has(did),
        assertNoMigration: async () => {},
        readHead: async (did) => directoryOfPlc.head(did),
        send: (did, operation) => directoryOfPlc.send(did, operation),
        serialized: (did, perform, intent) =>
          ownership.accountStep(did, intent, perform),
        assertActive: () => ownership.assertActive(),
        ...overrides,
      }),
    };
  };
  /** Records the accounts as imported by the completed import, then opens the rotation. */
  const importAccounts = async (dids) => {
    if (dids.length === 0) return;
    await db.insert(
      "pds_host_import_items",
      dids.map((did) => ({
        import_id: "import-1",
        did,
        handle: `${did.slice(-6)}.example.test`,
        email: `${did.slice(-6)}@example.test`,
        email_confirmed: true,
        browser_bound: true,
        account_status: "active",
        outcome: "imported",
        payload_digest: "b".repeat(64),
        created_at: now,
      })),
    );
    await db.transact(() => openKeyRotation(db, HOST, now));
  };
  const items = async () =>
    Object.fromEntries(
      (await db.read("pds_host_key_rotation_items")).map((item) => [
        item.did,
        item,
      ]),
    );
  const everythingStored = async () =>
    JSON.stringify(
      await Promise.all(
        Object.keys(db.tables).map((name) => db.read(name).catch(() => [])),
      ),
      (_key, value) => (typeof value === "bigint" ? String(value) : value),
    );
  return {
    db,
    keyring,
    keyA,
    directory: directoryOfPlc,
    left,
    hot,
    recovery,
    rotatorFor,
    importAccounts,
    items,
    everythingStored,
    now,
  };
}

const setKey = async (rotations, pair) =>
  rotations.setKey(
    HOST,
    { privateKeyHex: await hexOf(pair), publicKey: pair.did() },
    null,
  );

test("a rotation adds recovery then hot to every account, keeps everything else, and deletes the key", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const other = await newKey();
  const dids = [];
  for (const rotationKeys of [
    [pds.did()],
    [pds.did(), other.did()],
    [other.did(), pds.did()],
  ])
    dids.push(
      await f.directory.seed([await genesis({ rotationKeys, signer: pds })]),
    );
  const before = dids.map((did) => plc.normalizeOp(f.directory.head(did)));
  await f.importAccounts(dids);
  const { rotations, rotate } = f.rotatorFor("worker-1");
  const privateKeyHex = await hexOf(pds);
  await rotations.setKey(
    HOST,
    { privateKeyHex, publicKey: pds.did() },
    "did:plc:admin",
  );
  assert.ok(
    !(await f.everythingStored()).includes(privateKeyHex),
    "the key is stored only sealed",
  );
  await rotate();

  dids.forEach((did, index) => {
    const after = plc.normalizeOp(f.directory.head(did));
    assert.deepEqual(after.rotationKeys, [
      ...before[index].rotationKeys,
      f.recovery.did(),
      f.hot.did(),
    ]);
    assert.deepEqual(
      { ...after, rotationKeys: null, prev: null, sig: null },
      { ...before[index], rotationKeys: null, prev: null, sig: null },
    );
  });
  const status = await rotations.status(HOST);
  assert.equal(status.state, "complete");
  assert.equal(status.keyStored, false);
  assert.equal(status.counts.verified, 3);
  const [row] = await f.db.read("pds_host_key_rotations");
  assert.deepEqual(
    [row.key_id, row.nonce, row.ciphertext, row.tag],
    [null, null, null, null],
  );
  assert.ok(!(await f.everythingStored()).includes(privateKeyHex));
});

test("the last outcome and the key deletion are one transaction", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const dids = [];
  for (let index = 0; index < 2; index += 1)
    dids.push(
      await f.directory.seed([
        await genesis({ rotationKeys: [pds.did()], signer: pds }),
      ]),
    );
  await f.importAccounts(dids);
  const { rotations } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  const outcome = { state: "verified", reason: null };
  assert.equal(await rotations.recordOutcome(HOST, dids[0], 1, outcome), true);
  assert.equal((await rotations.status(HOST)).keyStored, true);

  const update = f.db.update;
  let failed = false;
  f.db.update = async (table, value, where) => {
    if (table === "pds_host_key_rotations" && value.state === "complete") {
      failed = true;
      f.db.update = update;
      throw new Error("injected failure");
    }
    return update.call(f.db, table, value, where);
  };
  await assert.rejects(
    rotations.recordOutcome(HOST, dids[1], 1, outcome),
    /injected failure/,
  );
  assert.ok(failed);
  const midway = await rotations.status(HOST);
  assert.equal(midway.keyStored, true, "the key outlives a failed settlement");
  assert.equal(midway.counts.pending, 1, "the outcome was rolled back too");

  assert.equal(await rotations.recordOutcome(HOST, dids[1], 1, outcome), true);
  const done = await rotations.status(HOST);
  assert.equal(done.state, "complete");
  assert.equal(done.keyStored, false);
});

test("accounts that must not change are excluded and left as they were", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const extra = await Promise.all([newKey(), newKey(), newKey(), newKey()]);
  const elsewhere = await f.directory.seed([
    await genesis({
      rotationKeys: [pds.did()],
      signer: pds,
      pds: "https://other.example.test",
    }),
  ]);
  const crowded = await f.directory.seed([
    await genesis({
      rotationKeys: [pds.did(), ...extra.map((key) => key.did())],
      signer: pds,
    }),
  ]);
  const tombstoned = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const tombstone = await plc.signOperation(
    {
      type: "plc_tombstone",
      prev: String(await cidForCbor(f.directory.head(tombstoned))),
    },
    pds,
  );
  f.directory.logs.get(tombstoned).push({
    cid: await cidForCbor(tombstone),
    operation: tombstone,
    createdAt: new Date(),
  });
  const gone = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  f.left.add(gone);
  const web = "did:web:legacy.example.test";
  const fine = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const warn = t.mock.method(console, "warn", () => {});
  const lengths = new Map(
    [elsewhere, crowded, tombstoned, gone].map((did) => [
      did,
      f.directory.length(did),
    ]),
  );
  await f.importAccounts([elsewhere, crowded, tombstoned, gone, web, fine]);
  const { rotations, rotate } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  await rotate();
  await rotate();

  const items = await f.items();
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(items).map(([did, item]) => [did, item.reason]),
    ),
    {
      [elsewhere]: "points-elsewhere",
      [crowded]: "too-many-rotation-keys",
      [tombstoned]: "tombstoned",
      [gone]: "account-left-host",
      [web]: "not-did-plc",
      [fine]: null,
    },
  );
  for (const [did, length] of lengths)
    assert.equal(f.directory.length(did), length, "the log is unchanged");
  const status = await rotations.status(HOST);
  assert.equal(status.state, "complete");
  assert.equal(status.counts.excluded, 5);
  assert.equal(status.counts.verified, 1);
  assert.equal(status.exceptions.length, 5);
  // One line per excluded account, none for the verified one, and none again
  // for a second pass.
  const logged = warn.mock.calls.map(({ arguments: [line] }) =>
    JSON.parse(line),
  );
  assert.deepEqual(
    logged.map(({ did, reason }) => [did, reason]).sort(),
    [
      [elsewhere, "points-elsewhere"],
      [crowded, "too-many-rotation-keys"],
      [tombstoned, "tombstoned"],
      [gone, "account-left-host"],
      [web, "not-did-plc"],
    ].sort(),
  );
  for (const line of logged) {
    assert.deepEqual(Object.keys(line).sort(), [
      "did",
      "event",
      "hostId",
      "reason",
    ]);
    assert.equal(line.event, "pds-key-rotation.excluded");
    assert.equal(line.hostId, HOST);
  }
  // The file behind the page's download lists them all, not only 500.
  assert.deepEqual(
    (await rotations.listUnverified(HOST)).map(({ did }) => did),
    [elsewhere, crowded, tombstoned, gone, web].sort(),
  );
});

test("rotation status returns at most 500 entries with an error or reason in DID order", async (t) => {
  const f = await openFixture(t);
  const dids = Array.from(
    { length: 502 },
    (_, index) =>
      `did:web:legacy.example.test:account-${String(index).padStart(3, "0")}`,
  );
  await f.importAccounts(dids);
  const items = f.db.tables.pds_host_key_rotation_items;
  await f.db.update(
    "pds_host_key_rotation_items",
    { last_error: "PlcUnavailable" },
    gt(items.did, dids[1]),
  );
  await f.db.update(
    "pds_host_key_rotation_items",
    { state: "blocked", reason: "rotation-key-missing" },
    eq(items.did, dids[1]),
  );
  const { rotations } = f.rotatorFor("worker-1");

  const status = await rotations.status(HOST);
  assert.deepEqual(
    status.exceptions.map(({ did }) => did),
    dids.slice(1, 501),
  );
  assert.equal((await rotations.listUnverified(HOST)).length, dids.length);
});

test("a key that is not listed blocks and is kept; the right key finishes only what was blocked", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const other = await newKey();
  const x = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const y = await f.directory.seed([
    await genesis({ rotationKeys: [other.did()], signer: other }),
  ]);
  await f.importAccounts([x, y]);
  const { rotations, rotate } = f.rotatorFor("worker-1");

  await setKey(rotations, other);
  await rotate();
  let items = await f.items();
  assert.deepEqual(
    [items[x].state, items[x].reason],
    ["blocked", "rotation-key-not-listed"],
  );
  assert.equal(items[y].state, "verified");
  assert.equal(f.directory.length(x), 1, "the blocked account is unaltered");
  const blocked = await rotations.status(HOST);
  assert.equal(blocked.state, "open");
  assert.equal(blocked.keyStored, true, "the key is kept until replaced");

  const yLength = f.directory.length(y);
  await setKey(rotations, pds);
  await rotate();
  items = await f.items();
  assert.equal(items[x].state, "verified");
  assert.equal(f.directory.length(x), 2);
  assert.equal(
    f.directory.length(y),
    yLength,
    "a verified account is not touched",
  );
  const done = await rotations.status(HOST);
  assert.equal(done.state, "complete");
  assert.equal(done.keyStored, false);
});

test("without a key, accounts are blocked, except one that already lists both keys", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const needs = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const done = await f.directory.seed([
    await genesis({
      rotationKeys: [pds.did(), f.recovery.did(), f.hot.did()],
      signer: pds,
    }),
  ]);
  await f.importAccounts([needs, done]);
  const { rotations, rotate } = f.rotatorFor("worker-1");
  await rotate();
  const items = await f.items();
  assert.deepEqual(
    [items[needs].state, items[needs].reason],
    ["blocked", "rotation-key-missing"],
  );
  assert.equal(items[done].state, "verified");
  assert.equal(f.directory.length(needs), 1);
  assert.equal((await rotations.status(HOST)).state, "open");
});

test("a lost reply still verifies the account from the directory", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    async send(account, operation) {
      await f.directory.send(account, operation);
      throw new PlcError("CustodyEvidenceUnavailable", "reply lost");
    },
  });
  await setKey(rotations, pds);
  await rotate();
  assert.equal((await f.items())[did].state, "verified");
  assert.equal(f.directory.length(did), 2, "exactly one operation was added");
  assert.equal((await rotations.status(HOST)).state, "complete");
});

test("an outage leaves the account pending with a code, and a restart finishes it", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  const down = f.rotatorFor("worker-1", {
    async send() {
      throw new PlcError("CustodyEvidenceUnavailable", "directory down");
    },
  });
  await setKey(down.rotations, pds);
  await down.rotate();
  const item = (await f.items())[did];
  assert.equal(item.state, "pending");
  assert.equal(item.last_error, "PlcUnavailable");
  assert.ok(item.next_attempt_at > f.now, "the retry is delayed");
  assert.equal(f.directory.length(did), 1);

  await f.db.update(
    "pds_host_key_rotation_items",
    { next_attempt_at: 0 },
    eq(f.db.tables.pds_host_key_rotation_items.did, did),
  );
  const restarted = f.rotatorFor("worker-2");
  await restarted.rotate();
  assert.equal((await f.items())[did].state, "verified");
  assert.equal(f.directory.length(did), 2);
});

test("a 412 directory rejection backs off that account without pausing the rest of the batch", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const first = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const second = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  const [rejected, accepted] = [first, second].sort(
    (a, b) => Number(a > b) - Number(a < b),
  );
  await f.importAccounts([first, second]);
  let rejectedSends = 0;
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    async send(did, op) {
      if (did === rejected) {
        rejectedSends++;
        throw new plc.PlcClientError(
          412,
          { message: "DID not registered" },
          "Request failed with status code 412",
        );
      }
      await f.directory.send(did, op);
    },
  });
  await setKey(rotations, pds);
  await rotate();
  assert.equal(rejectedSends, 1);
  const items = await f.items();
  assert.equal(items[rejected].state, "pending");
  assert.equal(items[rejected].last_error, "PlcRejected");
  assert.ok(items[rejected].next_attempt_at > f.now);
  assert.equal(f.directory.length(rejected), 1);
  assert.equal(items[accepted].state, "verified");
  assert.equal(f.directory.length(accepted), 2);
});

test("a 412 stale-predecessor rejection still verifies when the rotation already landed", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  let sends = 0;
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    async send(account, operation) {
      sends++;
      await f.directory.send(account, operation);
      throw new plc.PlcClientError(
        412,
        { message: "If-Match does not match the most recent operation" },
        "Request failed with status code 412",
      );
    },
  });
  await setKey(rotations, pds);
  await rotate();
  assert.equal(sends, 1);
  assert.equal((await f.items())[did].state, "verified");
  assert.equal(f.directory.length(did), 2);
  assert.equal((await rotations.status(HOST)).state, "complete");
});

test("two workers at once add exactly one operation to each account", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const dids = [];
  for (let index = 0; index < 4; index += 1)
    dids.push(
      await f.directory.seed([
        await genesis({ rotationKeys: [pds.did()], signer: pds }),
      ]),
    );
  await f.importAccounts(dids);
  const first = f.rotatorFor("worker-1");
  const second = f.rotatorFor("worker-2");
  await setKey(first.rotations, pds);
  await Promise.all([first.rotate(), second.rotate()]);
  await first.rotate();
  for (const did of dids) assert.equal(f.directory.length(did), 2);
  assert.equal((await first.rotations.status(HOST)).state, "complete");
});

test("a stale batch cannot rotate an account whose owner removed the added keys after verification", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const accounts = [];
  for (let index = 0; index < 2; index += 1)
    accounts.push(
      await f.directory.seed([
        await genesis({ rotationKeys: [pds.did()], signer: pds }),
      ]),
    );
  await f.importAccounts(accounts);
  const first = f.rotatorFor("worker-1", { limit: 1 });
  const headReads = [];
  const second = f.rotatorFor("worker-2", {
    async readHead(did) {
      headReads.push(did);
      return f.directory.head(did);
    },
  });
  await setKey(first.rotations, pds);
  const dueAccounts = second.rotations.dueAccounts;
  let verifiedDid;
  let pendingDid;
  let ownerHead;
  let verifiedCid;
  t.mock.method(second.rotations, "dueAccounts", async (...args) => {
    const prefetched = await dueAccounts(...args);
    assert.equal(prefetched.length, 2);
    [verifiedDid, pendingDid] = prefetched;
    await first.rotate();
    const verified = (await f.items())[verifiedDid];
    assert.equal(verified.state, "verified");
    verifiedCid = verified.signed_cid;
    const { sig: _signature, ...facts } = f.directory.head(verifiedDid);
    ownerHead = await plc.signOperation(
      {
        ...facts,
        prev: String(await cidForCbor(f.directory.head(verifiedDid))),
        rotationKeys: [pds.did()],
      },
      pds,
    );
    await f.directory.send(verifiedDid, ownerHead);
    return prefetched;
  });
  await second.rotate();

  assert.deepEqual(headReads, [pendingDid, pendingDid]);
  assert.deepEqual(f.directory.head(verifiedDid), ownerHead);
  assert.equal((await f.items())[verifiedDid].signed_cid, verifiedCid);
  assert.equal((await f.items())[pendingDid].state, "verified");
});

test("recordSigned refuses a verified item while the rotation remains open", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const dids = ["did:plc:a", "did:plc:b"];
  await f.importAccounts(dids);
  const { rotations } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  await rotations.recordSigned(HOST, dids[0], 1, "verified-cid");
  assert.equal(
    await rotations.recordOutcome(HOST, dids[0], 1, {
      state: "verified",
      reason: null,
    }),
    true,
  );

  await assert.rejects(
    rotations.recordSigned(HOST, dids[0], 1, "stale-cid"),
    /PdsKeyRotationConflict/,
  );
  assert.equal((await f.items())[dids[0]].signed_cid, "verified-cid");
  assert.equal((await rotations.status(HOST)).state, "open");
});

test("a batch of busy accounts is deferred without errors so later due accounts can rotate", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const accounts = [];
  for (let index = 0; index < 3; index += 1)
    accounts.push(
      await f.directory.seed([
        await genesis({ rotationKeys: [pds.did()], signer: pds }),
      ]),
    );
  await f.importAccounts(accounts);
  const { rotations, rotate } = f.rotatorFor("worker-1", { limit: 2 });
  const { ownership } = f.rotatorFor("holder");
  await setKey(rotations, pds);
  const [first, second, available] = await rotations.dueAccounts(HOST, 3);
  const before = await f.items();
  const holds = [first, second].map((did) => {
    const started = Promise.withResolvers();
    const released = Promise.withResolvers();
    const held = ownership.accountStep(
      did,
      { kind: "handle-change", request: {} },
      async () => {
        started.resolve();
        await released.promise;
      },
    );
    held.catch(started.reject);
    return { started: started.promise, release: released.resolve, held };
  });
  try {
    await Promise.all(holds.map(({ started }) => started));
    await rotate();
    const after = await f.items();
    for (const did of [first, second]) {
      assert.equal(after[did].state, "pending");
      assert.equal(after[did].last_error, null);
      assert.equal(after[did].attempts, 0);
      assert.ok(after[did].next_attempt_at > before[did].next_attempt_at);
    }
    assert.equal(after[available].state, "pending");

    await rotate();
    const progressed = await f.items();
    assert.equal(progressed[available].state, "verified");
    assert.equal(progressed[first].state, "pending");
    assert.equal(progressed[second].state, "pending");
  } finally {
    for (const { release } of holds) release();
    await Promise.all(holds.map(({ held }) => held));
  }
});

test("an account that lists the hot key is rotated with it, so a late PDS-signed send cannot displace a later change", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did(), f.hot.did()], signer: pds }),
  ]);
  const first = f.directory.head(did);
  await f.importAccounts([did]);
  let captured;
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    async send(account, operation) {
      captured = operation;
      // A handle change signed by the hot key lands before the rotation does.
      const { sig: _signature, ...facts } = plc.normalizeOp(first);
      await f.directory.send(
        account,
        await plc.signOperation(
          {
            ...facts,
            prev: String(await cidForCbor(first)),
            alsoKnownAs: ["at://renamed.example.test"],
          },
          f.hot,
        ),
      );
      throw new PlcError("CustodyEvidenceUnavailable", "reply lost");
    },
  });
  await setKey(rotations, pds);
  await rotate();
  // The rotation carries the hot key's signature, so it cannot displace the change.
  await plc.assureValidSig([f.hot.did()], captured);
  await assert.rejects(f.directory.send(did, captured));
  assert.equal(f.directory.length(did), 2);
});

test("a discard between reading the head and signing sends nothing and leaves no key", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  let discard;
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    async readHead(account) {
      const head = f.directory.head(account);
      await discard?.();
      return head;
    },
  });
  await setKey(rotations, pds);
  discard = () => rotations.discard(HOST, "did:plc:admin");
  await rotate();
  assert.equal(f.directory.length(did), 1, "nothing was sent");
  const status = await rotations.status(HOST);
  assert.equal(status.state, "discarded");
  assert.equal(status.keyStored, false);
  assert.equal((await f.items())[did].reason, "rotation-discarded");
});

test("rewrapping the registry keyring moves the sealed key to the new key", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  const { rotations } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  assert.deepEqual(
    (await pdsRegistryKeyStatus(f.db, f.keyring)).referencedKeyIds,
    ["a"],
  );

  const keyB = randomBytes(32).toString("base64");
  const rotating = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { a: f.keyA, b: keyB },
  });
  await createPdsRegistry(f.db, rotating, () => trust).rewrapAll("b");
  assert.deepEqual(
    (await pdsRegistryKeyStatus(f.db, rotating)).referencedKeyIds,
    ["b"],
  );
  const onlyB = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { b: keyB },
  });
  assert.equal(
    await createPdsKeyRotationStore(f.db, onlyB).readKey(HOST, 1),
    await hexOf(pds),
  );
  const [row] = await f.db.read("pds_host_key_rotations");
  assert.throws(() =>
    decryptPdsCredential(
      parsePdsRegistryKeyring({ activeKeyId: "a", keys: { a: f.keyA } }),
      HOST,
      "plc-rotation",
      1,
      {
        keyId: "a",
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        tag: row.tag,
      },
    ),
  );
});

test("a key entered before the import completes survives a discard-and-store and applies once accounts exist", async (t) => {
  const f = await openFixture(t);
  await f.db.update(
    "pds_hosts",
    { import_state: "pending" },
    eq(f.db.tables.pds_hosts.id, HOST),
  );
  await f.db.update(
    "pds_host_imports",
    { state: "open", completed_at: null },
    eq(f.db.tables.pds_host_imports.id, "import-1"),
  );
  const pds = await newKey();
  const { rotations, rotate } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  assert.equal((await rotations.status(HOST)).keyStored, true);
  const discarded = await rotations.discard(HOST, null);
  assert.deepEqual([discarded.state, discarded.keyStored], ["open", false]);
  await setKey(rotations, pds);

  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(f.db.tables.pds_hosts.id, HOST),
  );
  await f.db.update(
    "pds_host_imports",
    { state: "completed", completed_at: f.now },
    eq(f.db.tables.pds_host_imports.id, "import-1"),
  );
  await f.importAccounts([did]);
  assert.equal((await f.items())[did].state, "pending");
  assert.equal((await rotations.status(HOST)).keyStored, true);
  await rotate();
  assert.equal((await f.items())[did].state, "verified");
  assert.equal((await rotations.status(HOST)).state, "complete");
});

test("a pass stops between accounts once the node is leaving", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const dids = [];
  for (let index = 0; index < 3; index += 1)
    dids.push(
      await f.directory.seed([
        await genesis({ rotationKeys: [pds.did()], signer: pds }),
      ]),
    );
  await f.importAccounts(dids);
  let sends = 0;
  let leaving = false;
  const { rotations, rotate } = f.rotatorFor("worker-1", {
    shouldStop: () => leaving,
    async send(account, operation) {
      sends += 1;
      leaving = true;
      await f.directory.send(account, operation);
    },
  });
  await setKey(rotations, pds);
  await rotate();
  assert.equal(sends, 1, "no account is started after the node leaves");
  assert.equal((await rotations.status(HOST)).counts.pending, 2);
});

test("a completed rotation does not stop another host from being enrolled", async (t) => {
  const f = await openFixture(t);
  const pds = await newKey();
  const did = await f.directory.seed([
    await genesis({ rotationKeys: [pds.did()], signer: pds }),
  ]);
  await f.importAccounts([did]);
  const { rotations, rotate } = f.rotatorFor("worker-1");
  await setKey(rotations, pds);
  await rotate();
  assert.equal((await rotations.status(HOST)).state, "complete");
  await f.db.insert("pds_hosts", {
    id: "host-b",
    revision: 1,
    configured_order: 2,
    association: "unassociated",
    lifecycle: "disabled",
    staged_revision: 1,
    onboarding_mode: "empty-stock",
    import_state: "none",
  });
  await f.db.insert("pds_host_revisions", {
    host_id: "host-b",
    revision: 1,
    service_did: "did:web:host-b.example.test",
    public_url: "https://host-b.example.test",
    internal_url: "https://host-b.internal",
    configured_order: 2,
  });
  await f.db.transact(() => assertNoPdsHostReferences(f.db, "host-b"));
});

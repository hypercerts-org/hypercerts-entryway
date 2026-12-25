import test from "node:test";
import assert from "node:assert/strict";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import {
  RECOVERY_DATA_LIMITS,
  applyPlcOperation,
  assertDidKey,
  assertHttpsOrigin,
  assertPlcOperationRejected,
  assertRotationKeyList,
  buildOperatorOfflineRecoveryOperation,
  buildRecoverySpaceBackupManifest,
  buildSupersedingOperation,
  buildUserRecoveryOperation,
  canonicalStringCompare,
  indexOperationLog,
  relocatedVerificationMethods,
  replacePrimaryHandle,
  sanitizeRecoveryReport,
  signCompetingOperation,
  verifyRecoveredDidState,
} from "./helpers/independent-recovery.mjs";

const PDS1 = "https://cluster1.atmosbox.test";
const PDS3 = "https://pds3.atmosbox.test";

async function createGenesisFixture({
  includeUserKey = true,
  includeKemKey = true,
  handle = "alice.entryway.atmosbox.test",
} = {}) {
  const userKey = await Secp256k1Keypair.create();
  const offlineKey = await Secp256k1Keypair.create();
  const hotKey = await Secp256k1Keypair.create();
  const sourceSigningKey = await Secp256k1Keypair.create();
  const sourceKemKey = includeKemKey ? await Secp256k1Keypair.create() : null;

  const rotationKeys = includeUserKey
    ? [userKey.did(), offlineKey.did(), hotKey.did()]
    : [offlineKey.did(), hotKey.did()];

  const unsignedGenesis = {
    type: "plc_operation",
    rotationKeys,
    verificationMethods: {
      atproto: sourceSigningKey.did(),
      ...(sourceKemKey ? { atproto_kem: sourceKemKey.did() } : {}),
    },
    alsoKnownAs: [`at://${handle}`],
    services: {
      atproto_pds: {
        type: "AtprotoPersonalDataServer",
        endpoint: PDS1,
      },
    },
    prev: null,
  };
  const genesisOp = await plc.signOperation(unsignedGenesis, hotKey);
  const did = await plc.didForCreateOp(genesisOp);
  const createdAt = new Date();
  const indexedOps = await indexOperationLog(did, [genesisOp], { createdAt });

  return {
    did,
    handle,
    genesisOp,
    genesisCid: String(await cidForCbor(genesisOp)),
    indexedOps,
    createdAt,
    userKey,
    offlineKey,
    hotKey,
    sourceSigningKey,
    sourceKemKey,
  };
}

test("user-key recovery repoints to pds3, drops former KEM key, rotates out managed keys, and rejects hot key afterward", async () => {
  const fixture = await createGenesisFixture({
    includeUserKey: true,
    includeKemKey: true,
  });
  const destSigningKey = await Secp256k1Keypair.create();
  const destRotationKey = await Secp256k1Keypair.create();

  const { operation, cid } = await buildUserRecoveryOperation({
    prevOp: fixture.genesisOp,
    signer: fixture.userKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [fixture.userKey.did(), destRotationKey.did()],
    handle: "alice.pds3.atmosbox.test",
    retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
  });

  const applied = await applyPlcOperation(
    fixture.did,
    fixture.indexedOps,
    operation,
  );
  assert.deepEqual(applied.nullifiedCids, []);
  assert.equal(String(await cidForCbor(applied.canonicalOps.at(-1))), cid);
  assert.deepEqual(applied.documentData.alsoKnownAs, [
    "at://alice.pds3.atmosbox.test",
  ]);

  const verified = verifyRecoveredDidState({
    did: fixture.did,
    documentData: applied.documentData,
    didDocument: applied.didDocument,
    expectedEndpoint: PDS3,
    expectedSigningKey: destSigningKey.did(),
    expectedKemKey: undefined,
    expectedRotationKeys: [fixture.userKey.did(), destRotationKey.did()],
    forbiddenRotationKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
    forbiddenVerificationKeys: [
      fixture.sourceSigningKey.did(),
      fixture.sourceKemKey.did(),
    ],
  });
  assert.equal(verified.endpoint, PDS3);
  assert.deepEqual(verified.verificationMethodIds, ["atproto"]);

  // Current PLC directories serve `Multikey` instead of the legacy encoding.
  const multikeyMethod = (key) => ({
    id: `${fixture.did}#atproto`,
    type: "Multikey",
    controller: fixture.did,
    publicKeyMultibase: key.did().slice("did:key:".length),
  });
  const withMethods = (verificationMethod) => ({
    ...applied.didDocument,
    verificationMethod,
  });
  const asMultikey = (key) => withMethods([multikeyMethod(key)]);
  const resolvedInput = {
    did: fixture.did,
    documentData: applied.documentData,
    expectedEndpoint: PDS3,
    expectedSigningKey: destSigningKey.did(),
    expectedKemKey: undefined,
    expectedRotationKeys: [fixture.userKey.did(), destRotationKey.did()],
  };
  verifyRecoveredDidState({
    ...resolvedInput,
    didDocument: asMultikey(destSigningKey),
  });
  for (const didDocument of [
    asMultikey(fixture.sourceSigningKey),
    withMethods([
      multikeyMethod(destSigningKey),
      multikeyMethod(fixture.sourceSigningKey),
    ]),
    withMethods([]),
    withMethods([
      { ...multikeyMethod(destSigningKey), publicKeyMultibase: "z-invalid" },
    ]),
  ]) {
    assert.throws(
      () => verifyRecoveredDidState({ ...resolvedInput, didDocument }),
      { message: "Resolved DID document #atproto key mismatch" },
    );
  }

  // Entryway's hot key is rejected by PLC after rotation.
  const staleHotAttempt = await signCompetingOperation({
    baseOp: operation,
    signer: fixture.hotKey,
    handle: "hijacked.entryway.atmosbox.test",
  });
  await assertPlcOperationRejected(
    fixture.did,
    applied.indexedOps,
    staleHotAttempt.operation,
    plc.InvalidSignatureError,
  );

  // Operator offline key is also rejected after rotation.
  const staleOfflineAttempt = await signCompetingOperation({
    baseOp: operation,
    signer: fixture.offlineKey,
    handle: "operator-hijack.entryway.atmosbox.test",
  });
  await assertPlcOperationRejected(
    fixture.did,
    applied.indexedOps,
    staleOfflineAttempt.operation,
    plc.InvalidSignatureError,
  );
});

test("user-key recovery installs destination #atproto_kem when destination supplies one", async () => {
  const fixture = await createGenesisFixture({
    includeUserKey: true,
    includeKemKey: true,
  });
  const destSigningKey = await Secp256k1Keypair.create();
  const destKemKey = await Secp256k1Keypair.create();

  const { operation } = await buildUserRecoveryOperation({
    prevOp: fixture.genesisOp,
    signer: fixture.userKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationKemKey: destKemKey.did(),
    destinationRotationKeys: [fixture.userKey.did()],
    retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
  });

  const applied = await applyPlcOperation(
    fixture.did,
    fixture.indexedOps,
    operation,
  );
  const verified = verifyRecoveredDidState({
    did: fixture.did,
    documentData: applied.documentData,
    didDocument: applied.didDocument,
    expectedEndpoint: PDS3,
    expectedSigningKey: destSigningKey.did(),
    expectedKemKey: destKemKey.did(),
    expectedRotationKeys: [fixture.userKey.did()],
    forbiddenRotationKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
    forbiddenVerificationKeys: [
      fixture.sourceSigningKey.did(),
      fixture.sourceKemKey.did(),
    ],
  });
  assert.deepEqual(verified.verificationMethodIds, ["atproto", "atproto_kem"]);
});

test("user-key recovery refuses retired keys left in rotationKeys or unauthorized signers", async () => {
  const fixture = await createGenesisFixture({ includeUserKey: true });
  const destSigningKey = await Secp256k1Keypair.create();
  const outsider = await Secp256k1Keypair.create();

  await assert.rejects(
    () =>
      buildUserRecoveryOperation({
        prevOp: fixture.genesisOp,
        signer: fixture.userKey,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [fixture.userKey.did(), fixture.hotKey.did()],
        retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
      }),
    { code: "RetiredKeyStillPresent" },
  );

  await assert.rejects(
    () =>
      buildUserRecoveryOperation({
        prevOp: fixture.genesisOp,
        signer: fixture.userKey,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [
          fixture.userKey.did(),
          fixture.offlineKey.did(),
        ],
        retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
      }),
    { code: "RetiredKeyStillPresent" },
  );

  await assert.rejects(
    () =>
      buildUserRecoveryOperation({
        prevOp: fixture.genesisOp,
        signer: outsider,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [outsider.did()],
      }),
    { code: "UnauthorizedRecoverySigner" },
  );
});

test("higher-priority user key supersedes and nullifies a competing Entryway hot-key op within recovery window", async () => {
  const fixture = await createGenesisFixture({
    includeUserKey: true,
    includeKemKey: true,
  });
  const destSigningKey = await Secp256k1Keypair.create();

  // Adversarial refusing Entryway uses its hot key (index 2) to publish a
  // competing operation attempting to strip the user's recovery key.
  const hotCompeting = await signCompetingOperation({
    baseOp: fixture.genesisOp,
    signer: fixture.hotKey,
    destinationRotationKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
    handle: "locked.entryway.atmosbox.test",
  });
  const afterHot = await applyPlcOperation(
    fixture.did,
    fixture.indexedOps,
    hotCompeting.operation,
  );
  assert.deepEqual(afterHot.documentData.rotationKeys, [
    fixture.offlineKey.did(),
    fixture.hotKey.did(),
  ]);

  // User key (index 0 in genesisOp) builds and submits a superseding operation
  // pointing prev at genesisOp, nullifying Entryway's hot-key op.
  const superseding = await buildSupersedingOperation({
    baseOp: fixture.genesisOp,
    disputedOp: hotCompeting.operation,
    signer: fixture.userKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [fixture.userKey.did()],
    retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
  });
  assert.equal(superseding.signerIndex, 0);
  assert.equal(superseding.disputedIndex, 2);
  assert.equal(superseding.supersededCid, hotCompeting.cid);

  const afterSupersede = await applyPlcOperation(
    fixture.did,
    afterHot.indexedOps,
    superseding.operation,
  );
  assert.deepEqual(afterSupersede.nullifiedCids, [hotCompeting.cid]);
  assert.equal(afterSupersede.canonicalOps.length, 2);

  verifyRecoveredDidState({
    did: fixture.did,
    documentData: afterSupersede.documentData,
    didDocument: afterSupersede.didDocument,
    expectedEndpoint: PDS3,
    expectedSigningKey: destSigningKey.did(),
    expectedKemKey: undefined,
    expectedRotationKeys: [fixture.userKey.did()],
    forbiddenRotationKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
    forbiddenVerificationKeys: [
      fixture.sourceSigningKey.did(),
      fixture.sourceKemKey.did(),
    ],
  });

  // After superseding, neither Entryway's hot key nor the operator offline key
  // can extend or supersede the user-signed operation.
  const hotAfterSupersede = await signCompetingOperation({
    baseOp: superseding.operation,
    signer: fixture.hotKey,
  });
  await assertPlcOperationRejected(
    fixture.did,
    afterSupersede.indexedOps,
    hotAfterSupersede.operation,
    plc.InvalidSignatureError,
  );

  const offlineForkAttempt = await signCompetingOperation({
    baseOp: fixture.genesisOp,
    signer: fixture.offlineKey,
    destinationRotationKeys: [fixture.offlineKey.did()],
  });
  await assertPlcOperationRejected(
    fixture.did,
    afterSupersede.indexedOps,
    offlineForkAttempt.operation,
    plc.InvalidSignatureError,
  );
});

test("operator offline key cannot override a higher-priority user key at index 0", async () => {
  const fixture = await createGenesisFixture({ includeUserKey: true });
  const destSigningKey = await Secp256k1Keypair.create();

  // User key (index 0) publishes a legitimate recovery operation.
  const userOp = await buildUserRecoveryOperation({
    prevOp: fixture.genesisOp,
    signer: fixture.userKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [fixture.userKey.did()],
    retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
  });
  const afterUser = await applyPlcOperation(
    fixture.did,
    fixture.indexedOps,
    userOp.operation,
  );

  // Helper itself rejects operator offline key (index 1) attempting to
  // supersede user key (index 0).
  await assert.rejects(
    () =>
      buildSupersedingOperation({
        baseOp: fixture.genesisOp,
        disputedOp: userOp.operation,
        signer: fixture.offlineKey,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [fixture.offlineKey.did()],
      }),
    { code: "InsufficientRecoveryPriority" },
  );

  // Even bypassing the helper, @did-plc/lib's assureValidNextOp rejects the
  // lower-priority operator offline key fork.
  const rawOfflineFork = await signCompetingOperation({
    baseOp: fixture.genesisOp,
    signer: fixture.offlineKey,
    destinationEndpoint: PDS1,
    destinationSigningKey: fixture.sourceSigningKey.did(),
    destinationRotationKeys: [fixture.offlineKey.did()],
  });
  await assertPlcOperationRejected(
    fixture.did,
    afterUser.indexedOps,
    rawOfflineFork.operation,
    plc.InvalidSignatureError,
  );
});

test("superseding helper rejects mismatched predecessor and PLC rejects expired recovery window", async () => {
  const fixture = await createGenesisFixture({ includeUserKey: true });
  const destSigningKey = await Secp256k1Keypair.create();
  const hotOp1 = await signCompetingOperation({
    baseOp: fixture.genesisOp,
    signer: fixture.hotKey,
    handle: "step1.entryway.atmosbox.test",
  });
  const hotOp2 = await signCompetingOperation({
    baseOp: hotOp1.operation,
    signer: fixture.hotKey,
    handle: "step2.entryway.atmosbox.test",
  });

  await assert.rejects(
    () =>
      buildSupersedingOperation({
        baseOp: fixture.genesisOp,
        disputedOp: hotOp2.operation,
        signer: fixture.userKey,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [fixture.userKey.did()],
      }),
    { code: "DisputedOperationMismatch" },
  );

  // Backdate the disputed hot-key op beyond PLC's 72-hour recovery window.
  const fourDaysAgo = new Date(Date.now() - 96 * 60 * 60 * 1000);
  const oldIndexed = await indexOperationLog(
    fixture.did,
    [fixture.genesisOp, hotOp1.operation],
    { createdAt: fourDaysAgo },
  );
  const lateSupersede = await buildSupersedingOperation({
    baseOp: fixture.genesisOp,
    disputedOp: hotOp1.operation,
    signer: fixture.userKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [fixture.userKey.did()],
    retiredKeys: [fixture.offlineKey.did(), fixture.hotKey.did()],
  });
  await assertPlcOperationRejected(
    fixture.did,
    oldIndexed,
    lateSupersede.operation,
    plc.LateRecoveryError,
  );
});

test("operator offline recovery succeeds for account without user key and reports absent user-key protection", async () => {
  const fixture = await createGenesisFixture({
    includeUserKey: false,
    includeKemKey: true,
    handle: "carol.entryway.atmosbox.test",
  });
  const destSigningKey = await Secp256k1Keypair.create();
  const replacementHotKey = await Secp256k1Keypair.create();

  const recovery = await buildOperatorOfflineRecoveryOperation({
    prevOp: fixture.genesisOp,
    offlineSigner: fixture.offlineKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [
      fixture.offlineKey.did(),
      replacementHotKey.did(),
    ],
    retiredHotKey: fixture.hotKey.did(),
  });
  assert.equal(recovery.signerIndex, 0);
  assert.equal(recovery.hasHigherPriorityUserKey, false);

  const applied = await applyPlcOperation(
    fixture.did,
    fixture.indexedOps,
    recovery.operation,
  );
  verifyRecoveredDidState({
    did: fixture.did,
    documentData: applied.documentData,
    didDocument: applied.didDocument,
    expectedEndpoint: PDS3,
    expectedSigningKey: destSigningKey.did(),
    expectedKemKey: undefined,
    expectedRotationKeys: [fixture.offlineKey.did(), replacementHotKey.did()],
    forbiddenRotationKeys: [fixture.hotKey.did()],
    forbiddenVerificationKeys: [
      fixture.sourceSigningKey.did(),
      fixture.sourceKemKey.did(),
    ],
  });

  // Old Entryway hot key is rejected after operator offline recovery.
  const oldHotAttempt = await signCompetingOperation({
    baseOp: recovery.operation,
    signer: fixture.hotKey,
  });
  await assertPlcOperationRejected(
    fixture.did,
    applied.indexedOps,
    oldHotAttempt.operation,
    plc.InvalidSignatureError,
  );

  // Operator offline recovery refuses keeping the retired hot key or using a
  // key absent from prevOp.
  await assert.rejects(
    () =>
      buildOperatorOfflineRecoveryOperation({
        prevOp: fixture.genesisOp,
        offlineSigner: fixture.offlineKey,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [
          fixture.offlineKey.did(),
          fixture.hotKey.did(),
        ],
        retiredHotKey: fixture.hotKey.did(),
      }),
    { code: "RetiredKeyStillPresent" },
  );

  const wrongOffline = await Secp256k1Keypair.create();
  await assert.rejects(
    () =>
      buildOperatorOfflineRecoveryOperation({
        prevOp: fixture.genesisOp,
        offlineSigner: wrongOffline,
        destinationEndpoint: PDS3,
        destinationSigningKey: destSigningKey.did(),
        destinationRotationKeys: [wrongOffline.did()],
      }),
    { code: "OperatorOfflineKeyAbsent" },
  );
});

test("operator offline recovery reports hasHigherPriorityUserKey when user key sits at index 0", async () => {
  const fixture = await createGenesisFixture({ includeUserKey: true });
  const destSigningKey = await Secp256k1Keypair.create();

  const recovery = await buildOperatorOfflineRecoveryOperation({
    prevOp: fixture.genesisOp,
    offlineSigner: fixture.offlineKey,
    destinationEndpoint: PDS3,
    destinationSigningKey: destSigningKey.did(),
    destinationRotationKeys: [fixture.userKey.did(), fixture.offlineKey.did()],
    retiredHotKey: fixture.hotKey.did(),
  });
  assert.equal(recovery.signerIndex, 1);
  assert.equal(recovery.hasHigherPriorityUserKey, true);
});

test("validation helpers and report sanitizer enforce strict contracts and block secrets", async () => {
  const key = (await Secp256k1Keypair.create()).did();
  assert.equal(assertDidKey(key), key);
  assert.throws(() => assertDidKey("did:web:example.com"));
  assert.throws(() => assertDidKey("did:key:not-a-valid-key"));

  assert.equal(assertHttpsOrigin(PDS3), PDS3);
  assert.throws(() => assertHttpsOrigin("http://pds3.atmosbox.test"));
  assert.throws(() => assertHttpsOrigin("https://pds3.atmosbox.test/path"));
  assert.throws(() =>
    assertHttpsOrigin("https://user:pass@pds3.atmosbox.test"),
  );

  assert.deepEqual(assertRotationKeyList([key]), [key]);
  assert.throws(() => assertRotationKeyList([]));
  assert.throws(() => assertRotationKeyList([key, key]));

  const secondKey = (await Secp256k1Keypair.create()).did();
  assert.deepEqual(
    relocatedVerificationMethods(
      { atproto: key, atproto_kem: key, custom: secondKey },
      { signingKey: secondKey },
    ),
    { atproto: secondKey, custom: secondKey },
  );

  assert.deepEqual(
    replacePrimaryHandle(
      ["at://old.example.test", "https://example.test/profile"],
      "new.example.test",
    ),
    ["at://new.example.test", "https://example.test/profile"],
  );

  assert.deepEqual(["b", "a", "c"].sort(canonicalStringCompare), [
    "a",
    "b",
    "c",
  ]);

  assert.deepEqual(RECOVERY_DATA_LIMITS.unavailableWithoutBackups, [
    "repository-records-and-commits",
    "repository-blobs",
    "unpublished-or-in-flight-source-writes",
    "appview-preferences",
    "spaces-data-without-external-star-and-blob-backups",
    "spaces-notify-registrations-and-deleted-space-tombstones",
  ]);

  const manifest = buildRecoverySpaceBackupManifest({
    authoritySpaces: [
      {
        space: "did:plc:spaceauth00000000000001",
        metaBytes: Buffer.from("meta-bytes"),
        repoBytes: Buffer.from("repo-bytes"),
        recordCount: 1,
        blobCids: ["bafkreiauth1"],
      },
    ],
    memberSpaces: [
      {
        space: "did:plc:spacemem000000000000002",
        repoBytes: Buffer.from("member-repo-bytes"),
        recordCount: 1,
        blobCids: ["bafkreimem1"],
      },
    ],
  });
  assert.equal(manifest.authoritySpaceCount, 1);
  assert.equal(manifest.memberSpaceCount, 1);
  assert.equal(manifest.recordCount, 2);
  assert.equal(manifest.blobCount, 2);

  const sanitized = sanitizeRecoveryReport({
    zField: "ok",
    aField: {
      did: "did:plc:abcdefghijklmnopqrstuvwx",
      publicKey: key,
      errorCode: "InvalidPlcOperation",
      httpStatus: 400,
      limits: RECOVERY_DATA_LIMITS,
      spaceBackupManifest: manifest,
    },
  });
  assert.deepEqual(Object.keys(sanitized), ["aField", "zField"]);

  for (const bad of [
    { plcRotationKeyHex: "abcd" },
    { nested: { password: "secret" } },
    { nested: { accessJwt: "eyJ..." } },
    { nested: { verificationCode: "12345678" } },
    { rawKeyMaterial: "a".repeat(64) },
  ]) {
    assert.throws(() => sanitizeRecoveryReport(bad), {
      code: "SecretMaterialInReport",
    });
  }
});

test("assertPlcOperationRejected requires a specific PLC error subclass", async () => {
  const fixture = await createGenesisFixture({ includeUserKey: true });
  const outsider = await Secp256k1Keypair.create();
  const forged = await signCompetingOperation({
    baseOp: fixture.genesisOp,
    signer: outsider,
  });
  await assert.rejects(
    () =>
      assertPlcOperationRejected(
        fixture.did,
        fixture.indexedOps,
        forged.operation,
      ),
    /requires a specific PLC error subclass/,
  );
  await assert.rejects(
    () =>
      assertPlcOperationRejected(
        fixture.did,
        fixture.indexedOps,
        forged.operation,
        plc.PlcError,
      ),
    /requires a specific PLC error subclass/,
  );
  await assertPlcOperationRejected(
    fixture.did,
    fixture.indexedOps,
    forged.operation,
    plc.InvalidSignatureError,
  );
});

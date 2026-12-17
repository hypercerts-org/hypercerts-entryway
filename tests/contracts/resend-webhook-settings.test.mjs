import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { createResendWebhookSettings } from "../../dist/src/database/drizzle/resend-webhook-settings.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";

const ADMIN_DID = "did:plc:seedadmin123456789012345";
const secret = () => `whsec_${randomBytes(24).toString("base64")}`;
const keyMaterial = () => randomBytes(32).toString("base64");

async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const keyA = keyMaterial();
  const keyB = keyMaterial();
  const before = parsePdsRegistryKeyring({
    activeKeyId: "a",
    keys: { a: keyA },
  });
  const rotating = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { a: keyA, b: keyB },
  });
  return { db, before, rotating };
}

test("the signing secret round-trips sealed under the active key and is exposed only while enabled", async (t) => {
  const { db, before } = await fixture(t);
  const store = createResendWebhookSettings(db, before);
  const signing = secret();
  assert.deepEqual(await store.status(), { enabled: false, configured: false });
  assert.equal(await store.readActiveSecret(), undefined);

  assert.deepEqual(
    await store.save({ enabled: true, secret: signing }, ADMIN_DID),
    { enabled: true, configured: true },
  );
  assert.equal(await store.readActiveSecret(), signing);
  assert.equal(await store.referencedKeyId(), "a");

  const [row] = await db.read("resend_webhook_settings");
  assert.equal(row.key_id, "a");
  assert.equal(row.updated_by_did, ADMIN_DID);
  assert.ok(!JSON.stringify(row).includes(signing));
  assert.ok(!JSON.stringify(row).includes(signing.slice("whsec_".length)));

  // Toggling keeps the sealed secret untouched; a disabled webhook yields none.
  const sealed = row.ciphertext;
  assert.deepEqual(await store.save({ enabled: false }, ADMIN_DID), {
    enabled: false,
    configured: true,
  });
  assert.equal(await store.readActiveSecret(), undefined);
  assert.equal(
    (await db.read("resend_webhook_settings"))[0].ciphertext,
    sealed,
  );

  // A replacement overwrites the single row.
  const replacement = secret();
  await store.save({ enabled: true, secret: replacement }, ADMIN_DID);
  assert.equal(await store.readActiveSecret(), replacement);
  assert.equal((await db.read("resend_webhook_settings")).length, 1);
});

test("saving needs a stored secret to toggle and a keyring to seal a new one", async (t) => {
  const { db, before } = await fixture(t);
  await assert.rejects(
    () =>
      createResendWebhookSettings(db, before).save(
        { enabled: true },
        ADMIN_DID,
      ),
    /ResendWebhookSecretRequired/,
  );
  await assert.rejects(
    () =>
      createResendWebhookSettings(db, undefined).save(
        { enabled: true, secret: secret() },
        ADMIN_DID,
      ),
    /PdsRegistryKeyUnavailable/,
  );
  assert.equal((await db.read("resend_webhook_settings")).length, 0);
});

test("the keyring rewrap re-seals the signing secret and key status accounts for it", async (t) => {
  const { db, before, rotating } = await fixture(t);
  const signing = secret();
  await createResendWebhookSettings(db, before).save(
    { enabled: true, secret: signing },
    ADMIN_DID,
  );

  // The old key is still referenced, so a keyring without it is not ready.
  assert.deepEqual(await pdsRegistryKeyStatus(db, before), {
    configured: true,
    ready: true,
    missingCount: 0,
    activeKeyId: "a",
    referencedKeyIds: ["a"],
  });
  const withoutOld = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { b: rotating.keys.get("b").toString("base64") },
  });
  assert.equal((await pdsRegistryKeyStatus(db, withoutOld)).missingCount, 1);

  // The registry's own rewrap, as run by `rewrapKeyring`, covers the secret.
  const registry = createPdsRegistry(db, rotating, () => ({}));
  const counts = await registry.rewrapAll("b");
  assert.deepEqual(counts, {
    rewrapped: 1,
    alreadyCurrent: 0,
    conflicts: 0,
    retiredReplays: 0,
  });
  const store = createResendWebhookSettings(db, rotating);
  assert.equal(await store.referencedKeyId(), "b");
  assert.equal(await store.readActiveSecret(), signing);

  // The retired key is no longer needed, and a repeat run changes nothing.
  assert.equal((await pdsRegistryKeyStatus(db, withoutOld)).missingCount, 0);
  const sealed = (await db.read("resend_webhook_settings"))[0];
  assert.equal((await registry.rewrapAll("b")).alreadyCurrent, 1);
  assert.deepEqual((await db.read("resend_webhook_settings"))[0], sealed);
  assert.equal(
    await createResendWebhookSettings(db, withoutOld).readActiveSecret(),
    signing,
  );
});

test("a secret sealed under a key the keyring lacks cannot be read", async (t) => {
  const { db, before, rotating } = await fixture(t);
  await createResendWebhookSettings(db, before).save(
    { enabled: true, secret: secret() },
    ADMIN_DID,
  );
  const withoutOld = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { b: rotating.keys.get("b").toString("base64") },
  });
  await assert.rejects(
    () => createResendWebhookSettings(db, withoutOld).readActiveSecret(),
    /PdsRegistryKeyUnavailable/,
  );
});

test("two first saves at once both succeed and leave one stored secret", async (t) => {
  const { db, before } = await fixture(t);
  const store = createResendWebhookSettings(db, before);
  const first = secret();
  const second = secret();
  await Promise.all([
    store.save({ enabled: true, secret: first }, ADMIN_DID),
    store.save({ enabled: true, secret: second }, ADMIN_DID),
  ]);
  assert.equal((await db.read("resend_webhook_settings")).length, 1);
  assert.ok([first, second].includes(await store.readActiveSecret()));
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  createRuntimeSettingsStore,
  isExactTrustedClientUrl,
} from "../../dist/src/database/drizzle/runtime-settings-store.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const ADMIN_DID = "did:plc:seedadmin123456789012345";
const CLIENT_A = "https://app-a.example.org/client-metadata.json";
const CLIENT_B = "https://app-b.example.org/oauth/client-metadata.json";

async function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-runtime-settings-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  t.after(() => db.close());
  return { db, store: createRuntimeSettingsStore(db), config };
}

test("trusted clients can be added, checked, listed, and removed", async (t) => {
  const { store } = await openFixture(t);
  assert.deepEqual(await store.listTrustedClients(), []);
  assert.equal(await store.isTrustedClient(CLIENT_A), false);

  const first = await store.addTrustedClient(CLIENT_A, ADMIN_DID);
  assert.equal(first.clientId, CLIENT_A);
  assert.equal(first.addedByDid, ADMIN_DID);
  assert.equal(await store.isTrustedClient(CLIENT_A), true);

  await store.addTrustedClient(CLIENT_B, ADMIN_DID);
  assert.deepEqual(
    (await store.listTrustedClients()).map((row) => row.clientId),
    [CLIENT_A, CLIENT_B],
  );

  await assert.rejects(
    () => store.addTrustedClient(CLIENT_A, ADMIN_DID),
    (err) => err?.code === "TrustedClientAlreadyExists",
  );

  const removed = await store.removeTrustedClient(CLIENT_A);
  assert.deepEqual(removed, { removed: true });
  assert.equal(await store.isTrustedClient(CLIENT_A), false);

  await assert.rejects(
    () => store.removeTrustedClient(CLIENT_A),
    (err) => err?.code === "TrustedClientNotFound",
  );
});

test("invalid trusted client URLs are rejected", async (t) => {
  const { store } = await openFixture(t);
  const badUrls = [
    "",
    "http://app.example.org/client-metadata.json",
    "https://app.example.org/",
    "https://app.example.org/client-metadata.json/",
    "https://user:pass@app.example.org/client-metadata.json",
    "https://app.example.org/client-metadata.json#frag",
    "https://APP.example.org/client-metadata.json",
    "not-a-url",
  ];
  for (const url of badUrls) {
    assert.equal(isExactTrustedClientUrl(url), false, url);
    assert.equal(await store.isTrustedClient(url), false, url);
    await assert.rejects(
      () => store.addTrustedClient(url, ADMIN_DID),
      (err) => err?.code === "InvalidTrustedClientUrl",
      url,
    );
  }
});

test("runtime settings support set, overwrite, list, and delete", async (t) => {
  const { store } = await openFixture(t);
  assert.equal(await store.getSetting("previewRoutesEnabled"), undefined);
  assert.deepEqual(await store.listSettings(), []);

  const created = await store.setSetting(
    "previewRoutesEnabled",
    true,
    ADMIN_DID,
  );
  assert.equal(created.key, "previewRoutesEnabled");
  assert.equal(created.value, true);
  assert.equal(created.updatedByDid, ADMIN_DID);
  assert.equal(await store.getSetting("previewRoutesEnabled"), true);

  await store.setSetting(
    "emailTemplateAllowedDomains",
    ["app.example.org"],
    ADMIN_DID,
  );
  await store.setSetting("previewRoutesEnabled", false, ADMIN_DID);

  assert.equal(await store.getSetting("previewRoutesEnabled"), false);
  assert.deepEqual(await store.getSetting("emailTemplateAllowedDomains"), [
    "app.example.org",
  ]);
  assert.deepEqual(
    (await store.listSettings()).map((row) => row.key),
    ["emailTemplateAllowedDomains", "previewRoutesEnabled"],
  );

  assert.deepEqual(await store.deleteSetting("previewRoutesEnabled"), {
    removed: true,
  });
  assert.equal(await store.getSetting("previewRoutesEnabled"), undefined);
  assert.deepEqual(await store.deleteSetting("previewRoutesEnabled"), {
    removed: false,
  });

  await assert.rejects(
    () => store.setSetting("bad key!", true, ADMIN_DID),
    (err) => err?.code === "InvalidRuntimeSettingKey",
  );

  for (const badValue of [
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
    { nested: Number.POSITIVE_INFINITY },
    [1, Number.NaN],
  ]) {
    await assert.rejects(
      () => store.setSetting("threshold", badValue, ADMIN_DID),
      (err) => err?.code === "InvalidRuntimeSettingValue",
    );
  }
});

test("updateSettings validates and applies patches atomically", async (t) => {
  const { store } = await openFixture(t);
  await store.setSetting("previewRoutesEnabled", true, ADMIN_DID);

  await assert.rejects(
    () =>
      store.updateSettings(
        { previewRoutesEnabled: null, "bad key!": true },
        ADMIN_DID,
      ),
    (err) => err?.code === "InvalidRuntimeSettingKey",
  );
  assert.equal(await store.getSetting("previewRoutesEnabled"), true);

  await assert.rejects(
    () =>
      store.updateSettings(
        {
          previewRoutesEnabled: false,
          threshold: Number.POSITIVE_INFINITY,
        },
        ADMIN_DID,
      ),
    (err) => err?.code === "InvalidRuntimeSettingValue",
  );
  assert.equal(await store.getSetting("previewRoutesEnabled"), true);

  const result = await store.updateSettings(
    {
      previewRoutesEnabled: false,
      threshold: 42,
    },
    ADMIN_DID,
  );
  assert.equal(result.updated.length, 2);
  assert.deepEqual(
    result.settings.map((row) => [row.key, row.value]),
    [
      ["previewRoutesEnabled", false],
      ["threshold", 42],
    ],
  );
});

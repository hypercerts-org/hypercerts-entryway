import { seedRegistry } from "../../../tests/support/registry-fixture.mjs";
import { openDatabase } from "../../../dist/src/database/connection.js";
import { testDatabaseConfiguration } from "../../../tests/support/database-fixture.mjs";

async function registryFixture(t, id) {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [
    { id, did: `did:web:${id}.test`, url: `https://${id}.test/` },
  ]);
  return {
    db,
    seeded,
    placement: seeded.placement(db),
    drain: async () => {
      const host = await seeded.registry.readHost(id);
      await seeded.lifecycle.transition(
        id,
        "drain",
        host.activeRevision,
        host.lifecycleVersion,
        "fixture-drain",
      );
    },
  };
}
import test from "node:test";
import assert from "node:assert/strict";
import { renderMigrationPanel } from "#entryway-ssr/pds-migration";
import { createMigrationProof } from "../../../dist/src/features/pds-migration/proof.mjs";
import { createSignupForm } from "../../../dist/src/features/account-registration/page.mjs";

test("registry forms require an eligible choice and retain saved destination", async (t) => {
  const { db, placement, drain } = await registryFixture(t, "other");
  const config = { handleDomains: ["test"] };
  const accounts = {
    placement,
    get: async () => null,
  };
  const form = createSignupForm({ db, config, accounts });
  let { body: html } = await form({}, {});
  assert.match(html, /Choose a data server/);
  assert.match(html, /https:\/\/other.test/);
  await drain();
  ({ body: html } = await form({}, {}));
  assert.match(html, /No data server is currently available/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);
  const panel = renderMigrationPanel({
    servers: [],
    pdsId: "source",
    csrf: "x",
    did: "did:plc:test",
    registry: true,
    recoveryRequired: false,
    migrationState: {
      targetPdsId: "retained",
      phase: "pending",
      updatedAt: new Date(),
    },
  }).body;
  assert.match(panel, /retained/);
  assert.match(panel, /Resume data server migration/);
});

test("a host absent from the registry is refused migration proof", async (t) => {
  const { placement } = await registryFixture(t, "target");
  let issued = 0;
  const proof = createMigrationProof({
    config: {},
    accounts: { placement },
    proofs: {
      principal: async () => ({ pdsId: "source", email: "x" }),
      issue: async () => {
        issued++;
      },
      consume: async () => {},
    },
  });
  await assert.rejects(proof.requestMigrationProof({}, { pdsId: "absent" }));
  await assert.rejects(proof.requestMigrationProof({}, { pdsId: "source" }));
  assert.equal(issued, 0);
  await proof.requestMigrationProof({}, { pdsId: "target" });
  assert.equal(issued, 1);
});

test("saved move continues after its target leaves the eligible list", async (t) => {
  const { placement, drain } = await registryFixture(t, "drained");
  await drain();
  const { createMigrationActions } =
    await import("../../../dist/src/features/pds-migration/actions.mjs");
  const saved = { targetPdsId: "drained", phase: "pending" };
  let dispatched = 0;
  const actions = createMigrationActions({
    config: {},
    accounts: { placement },
    console: { needed() {} },
    migration: {
      status: async () => saved,
      importAccount: async () => {
        dispatched++;
      },
      requestMigrationForBrowser: async () => {
        throw new Error("unexpected proof");
      },
    },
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
  const common = {
    res,
    account: { did: "did:plc:test", pdsId: "source" },
    browser: { csrf: "x" },
    principal: {},
    accountContext: { did: "did:plc:test" },
    value: (key) => (key === "pdsId" ? "drained" : ""),
    token: () => "code",
  };
  await assert.rejects(
    actions["migration-request"](common),
    /Choose an available/,
  );
  assert.equal(dispatched, 0);
  const html = await actions["migration-confirm"](common);
  assert.equal(dispatched, 1);
  assert.match(html, /drained/);
});

test("a completed move can be replayed", async () => {
  const { createMigrationActions } =
    await import("../../../dist/src/features/pds-migration/actions.mjs");
  let calls = 0;
  const actions = createMigrationActions({
    config: {},
    accounts: { placement: { choices: async () => [] } },
    console: { needed() {} },
    migration: {
      status: async () => ({ targetPdsId: "host", phase: "complete" }),
      importAccount: async () => {
        calls++;
      },
    },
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
  const input = {
    res,
    account: { did: "did:plc:test", pdsId: "host" },
    browser: { csrf: "x" },
    principal: {},
    accountContext: { did: "did:plc:test" },
    value: (key) => (key === "pdsId" ? "host" : ""),
    token: () => "code",
  };
  await assert.rejects(
    actions["migration-request"](input),
    /Choose an available/,
  );
  await actions["migration-confirm"](input);
  assert.equal(calls, 1);
});

test("migration challenges bind distinct server-side operation IDs", async () => {
  const data = [];
  const proof = createMigrationProof({
    accounts: { placement: { choices: async () => [{ id: "target" }] } },
    proofs: {
      principal: async () => ({
        did: "did:plc:test",
        pdsId: "source",
        email: "x",
      }),
      issue: async (_purpose, _row, _email, binding) => {
        data.push(binding);
        return {};
      },
      consume: async () => ({ data: data[0] }),
    },
  });
  await proof.requestMigrationProof({}, { pdsId: "target" });
  await proof.requestMigrationProof({}, { pdsId: "target" });
  assert.notEqual(data[0].operationId, data[1].operationId);
  assert.equal(
    (await proof.confirmMigrationProof({}, { pdsId: "target", token: "proof" }))
      .operationId,
    data[0].operationId,
  );
});

test("refused migration is not described as completed", () => {
  const panel = renderMigrationPanel({
    servers: [],
    pdsId: "source",
    csrf: "x",
    did: "did:plc:test",
    recoveryRequired: false,
    registry: true,
    migrationState: {
      id: "refused-id",
      targetPdsId: "target",
      phase: "refused",
      updatedAt: new Date(),
    },
  }).body;
  assert.match(panel, /migration to target\s+was refused/);
  assert.doesNotMatch(
    panel,
    /migration completed|Resume data server migration/,
  );
});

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
import { createMigrationProof } from "../../../dist/src/features/pds-migration/proof.mjs";
import { createMigrationActions } from "../../../dist/src/features/pds-migration/actions.mjs";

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

const response = {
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

function consoleAction(saved, accountPdsId) {
  const resumed = [];
  const actions = createMigrationActions({
    console: { needed() {} },
    migration: {
      status: async () => saved,
      resumeForBrowser: async (_principal, input) => {
        resumed.push(input);
      },
    },
  });
  return {
    resumed,
    confirm: (form) =>
      actions["migration-confirm"]({
        res: response,
        account: { did: "did:plc:test", pdsId: accountPdsId },
        browser: { csrf: "x" },
        principal: {},
        value: (key) => form[key] ?? "",
      }),
  };
}

test("the console continues only the saved move, never a submitted destination", async () => {
  const saved = { id: "op", targetPdsId: "saved", phase: "pending" };
  const f = consoleAction(saved, "source");
  await assert.rejects(f.confirm({ pdsId: "other", token: "c" }), {
    error: "OperationConflict",
  });
  assert.deepEqual(f.resumed, []);
  assert.match(await f.confirm({ operationId: "op", pdsId: "other" }), /saved/);
  assert.deepEqual(f.resumed, [
    { did: "did:plc:test", pdsId: "saved", operationId: "op" },
  ]);
});

test("a completed move can be replayed", async () => {
  const saved = { id: "op", targetPdsId: "host", phase: "complete" };
  const f = consoleAction(saved, "host");
  await f.confirm({ operationId: "op" });
  assert.equal(f.resumed.length, 1);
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

import assert from "node:assert/strict";
import { hostname } from "node:os";
import { test } from "node:test";
import {
  instanceStatus,
  operatorStatusAuthorized,
  readInstanceLocator,
} from "../../dist/src/http/instance-status.js";

test("instance status has exactly the ruled keys, with platform only when the locator has one", () => {
  const status = (locator) =>
    instanceStatus({
      instanceId: "id-a",
      deploymentMode: "multi-node",
      locator,
    });
  const base = { instanceId: "id-a", deploymentMode: "multi-node" };
  assert.deepEqual(status({ hostname: "host-a" }), {
    ...base,
    hostname: "host-a",
  });
  const platform = { replicaId: "replica-a", deploymentId: "deployment-a" };
  assert.deepEqual(status({ hostname: "host-a", platform }), {
    ...base,
    hostname: "host-a",
    platform,
  });
});

test("the locator includes each platform variable only when it is a non-empty string", () => {
  const host = hostname();
  for (const [env, expected] of [
    [{}, { hostname: host }],
    [{ RAILWAY_REPLICA_ID: "", RAILWAY_DEPLOYMENT_ID: "" }, { hostname: host }],
    [
      { RAILWAY_REPLICA_ID: "replica-1" },
      { hostname: host, platform: { replicaId: "replica-1" } },
    ],
    [
      { RAILWAY_REPLICA_ID: "", RAILWAY_DEPLOYMENT_ID: "deployment-1" },
      { hostname: host, platform: { deploymentId: "deployment-1" } },
    ],
  ])
    assert.deepEqual(readInstanceLocator(env), expected);
});

test("the locator copies nothing from the environment beyond the two allow-listed names", () => {
  const serialised = JSON.stringify(
    instanceStatus({
      instanceId: "id-c",
      deploymentMode: "multi-node",
      locator: readInstanceLocator({
        DATABASE_URL: "postgresql://fixture-user:fixture-secret@db.invalid/e",
        ADMIN_PASSWORD: "fixture-admin-password",
        RAILWAY_PRIVATE_DOMAIN: "fixture-private-domain",
        RAILWAY_REPLICA_ID: "replica-2",
        RAILWAY_DEPLOYMENT_ID: "deployment-2",
      }),
    }),
  );
  for (const leaked of [
    "fixture-secret",
    "db.invalid",
    "fixture-admin",
    "fixture-private",
  ])
    assert.equal(serialised.includes(leaked), false, leaked);
  assert.ok(
    serialised.includes("replica-2") && serialised.includes("deployment-2"),
  );
});

test("the operator status gate accepts only the administrator's Basic credentials", () => {
  const encode = (value) => Buffer.from(value).toString("base64");
  for (const [header, expected] of [
    [`Basic ${encode("admin:fixture")}`, true],
    [`basic ${encode("admin:fixture")}`, true],
    [`Basic ${encode("admin:wrong")}`, false],
    [`Basic ${encode("operator:fixture")}`, false],
    [undefined, false],
    [`Bearer ${encode("admin:fixture")}`, false],
  ])
    assert.equal(operatorStatusAuthorized(header, "fixture"), expected, header);
});

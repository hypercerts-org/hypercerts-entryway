import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { loadSpacesMigrationConfiguration } from "../../../dist/src/config.mjs";
import {
  createSpacesMigrationWorker,
  isHostSpacesMigrationEligible,
} from "../../../dist/src/features/spaces-migration/worker.js";
import { SpacesMigrationPdsError } from "../../../dist/src/pds/spaces-migration-client.js";

test("loadSpacesMigrationConfiguration validates defaults, bounds, and errors without echoing values", () => {
  assert.deepEqual(loadSpacesMigrationConfiguration({}), {
    enabled: true,
    publishIntervalMs: 4_500,
    jitterWindowMs: 86_400_000,
  });
  assert.deepEqual(
    loadSpacesMigrationConfiguration({
      SPACES_MIGRATION_PUBLISH_ENABLED: "false",
      SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "0",
      SPACES_MIGRATION_JITTER_WINDOW_MS: "0",
    }),
    { enabled: false, publishIntervalMs: 0, jitterWindowMs: 0 },
  );
  assert.deepEqual(
    loadSpacesMigrationConfiguration({
      SPACES_MIGRATION_PUBLISH_ENABLED: "true",
      SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "3600000",
      SPACES_MIGRATION_JITTER_WINDOW_MS: "604800000",
    }),
    {
      enabled: true,
      publishIntervalMs: 3_600_000,
      jitterWindowMs: 604_800_000,
    },
  );
  const badCases = [
    { SPACES_MIGRATION_PUBLISH_ENABLED: "1" },
    { SPACES_MIGRATION_PUBLISH_ENABLED: "yes" },
    { SPACES_MIGRATION_PUBLISH_ENABLED: "" },
    { SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "-1" },
    { SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "1.5" },
    { SPACES_MIGRATION_PUBLISH_INTERVAL_MS: "3600001" },
    { SPACES_MIGRATION_PUBLISH_INTERVAL_MS: " 100 " },
    { SPACES_MIGRATION_JITTER_WINDOW_MS: "604800001" },
    { SPACES_MIGRATION_JITTER_WINDOW_MS: "secret-token-value" },
  ];
  for (const env of badCases) {
    const raw = Object.values(env)[0];
    assert.throws(
      () => loadSpacesMigrationConfiguration(env),
      (err) =>
        err instanceof Error &&
        err.code === "InvalidSpacesMigrationConfiguration" &&
        err.message === "InvalidSpacesMigrationConfiguration" &&
        (!raw || !err.message.includes(raw)),
    );
  }
});

test("isHostSpacesMigrationEligible rejects absent, complete, and counter-omitted snapshots", () => {
  for (const ineligible of [
    null,
    undefined,
    {},
    { publisher: "complete" },
    { publisher: "complete", total: 5 },
    { publisher: "entryway" },
    { publisher: "entryway", total: Number.NaN },
  ]) {
    assert.equal(isHostSpacesMigrationEligible(ineligible), false);
  }
  assert.equal(
    isHostSpacesMigrationEligible({ publisher: "entryway", total: 5 }),
    true,
  );
  assert.equal(
    isHostSpacesMigrationEligible({ publisher: "entryway", total: 0 }),
    true,
  );
});

function fakeStore(claims) {
  const queue = [...claims];
  const calls = [];
  let backoffMs = 0;
  const globalState = () => ({
    publishStartAt: 0,
    nextPublishAt: null,
    backoffUntil: backoffMs || null,
    backoffMs,
    updatedAt: 0,
  });
  const rec =
    (tag) =>
    async (...args) => {
      calls.push([tag, ...args]);
      return true;
    };
  return {
    calls,
    store: {
      ensureGlobalState: async () => globalState(),
      seedPending: async () => 0,
      claimNext: async () => queue.shift() ?? null,
      recordPublished: (did) => rec("published")(did),
      clearGlobalBackoff: async () => {
        backoffMs = 0;
        calls.push(["clearBackoff"]);
      },
      park: (did) => rec("parked")(did),
      remove: (did) => rec("removed")(did),
      recordUnpublishable: (did, _o, reason) =>
        rec("unpublishable")(did, reason),
      recordRetryableFailure: ({ did, errorCode, delayMs }) =>
        rec("retry")(did, errorCode, delayMs),
      defer: (did, _o, delayMs) => rec("defer")(did, delayMs),
      recordGlobalBackoff: async ({ baseMs = 30_000, capMs = 3_600_000 }) => {
        backoffMs = Math.min(capMs, backoffMs > 0 ? backoffMs * 2 : baseMs);
        calls.push(["globalBackoff", backoffMs]);
        return globalState();
      },
    },
  };
}

const makeClaim = (did, attempts = 0) => ({
  did,
  pdsId: "host-a",
  priority: 0,
  attempts,
  leaseOwner: "w1",
  leaseExpiresAt: 60_000,
});

const baseWorkerDeps = (store, publishKem, overrides = {}) => ({
  store,
  publishKem,
  listAssociatedHostIds: async () => ["host-a"],
  readHostHealth: async () => ({
    spacesMigration: { publisher: "entryway", total: 2 },
  }),
  listActiveAccounts: async () => ({ accounts: [], next: null }),
  owner: "w1",
  enabled: true,
  publishIntervalMs: 0,
  jitterWindowMs: 0,
  ...overrides,
});

test("worker applies PLC global backoff, per-DID authority/PDS backoff, shouldStop, and coalesced wake", async () => {
  const { store, calls } = fakeStore([
    makeClaim("did:plc:auth0", 0),
    makeClaim("did:plc:auth11", 11),
    makeClaim("did:plc:pds", 1),
    makeClaim("did:plc:plc429", 0),
    makeClaim("did:plc:skipped", 0),
  ]);
  const outcomes = new Map([
    [
      "did:plc:auth0",
      async () => ({ status: "deferred", reason: "authority-not-delegated" }),
    ],
    [
      "did:plc:auth11",
      async () => ({ status: "deferred", reason: "authority-not-delegated" }),
    ],
    [
      "did:plc:pds",
      async () => {
        throw new SpacesMigrationPdsError(
          "upstream-transient",
          503,
          "UpstreamUnavailable",
          "pds busy",
        );
      },
    ],
    [
      "did:plc:plc429",
      async () => {
        throw Object.assign(new Error("rate limited"), { status: 429 });
      },
    ],
  ]);
  const worker = createSpacesMigrationWorker(
    baseWorkerDeps(store, (did) => outcomes.get(did)()),
  );
  await worker.runPass();
  assert.deepEqual(calls, [
    ["retry", "did:plc:auth0", "authority-not-delegated", 60_000],
    ["retry", "did:plc:auth11", "authority-not-delegated", 86_400_000],
    ["retry", "did:plc:pds", "UpstreamUnavailable", 60_000],
    ["globalBackoff", 30_000],
    ["defer", "did:plc:plc429", 30_000],
  ]);

  let stopNow = false;
  const seen = [];
  const stopFake = fakeStore([
    makeClaim("did:plc:one"),
    makeClaim("did:plc:two"),
  ]);
  let wakes = 0;
  const stopWorker = createSpacesMigrationWorker(
    baseWorkerDeps(
      stopFake.store,
      async (did) => {
        seen.push(did);
        stopNow = true;
        return {
          status: "published",
          kemKey: "did:key:z1",
          alreadyPublished: false,
          plcOpCid: "cid-1",
        };
      },
      { shouldStop: () => stopNow, onWake: () => wakes++ },
    ),
  );
  await stopWorker.runPass();
  assert.deepEqual(seen, ["did:plc:one"]);
  assert.deepEqual(stopFake.calls, [
    ["published", "did:plc:one"],
    ["clearBackoff"],
  ]);

  stopNow = false;
  const als = new AsyncLocalStorage();
  let observedStore = "unset";
  stopWorker.setWake(() => {
    wakes++;
    observedStore = als.getStore();
  });
  als.run("caller-tx", () => {
    stopWorker.wake();
    stopWorker.wake();
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(wakes, 1);
  assert.equal(observedStore, undefined);
  stopWorker.stop();
  stopWorker.wake();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(wakes, 1);
});

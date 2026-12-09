import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { call, json } from "../support/helpers/incoming-journey.mjs";
import {
  accountLabel,
  expectNoRepositoryForHandle,
  expectPlcHost,
  xrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  claimStagedArrival,
  finishStagedArrival,
} from "./support/staged-arrival-journey.mjs";

// Host drain on a staged destination holding a deactivated account with an
// unfinished incoming transfer, run by `./tests/local.sh incoming-staged-drain`,
// one phase at a time on the pinned staged capability build. Cross-phase state
// lives in one private file outside the artifact directory and is never printed.
const phase = process.env.REGISTRY_STAGED_DRAIN_PHASE;
const statePath = process.env.REGISTRY_STAGED_DRAIN_STATE;
const collection = "org.hypercerts.spike.note";
let access;
let config;
let state = {};

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  config = await readSandboxConfig();
  assert.ok(statePath?.startsWith("/run/"), "private staged-drain state path");
  assert.deepEqual(
    config.pds.map((host) => host.id),
    ["pds1", "pds2"],
  );
  if (phase !== "setup") state = JSON.parse(readFileSync(statePath, "utf8"));
});
test.afterAll(() => {
  if (phase) writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
});

const hostUrl = (id) => config.pds.find((host) => host.id === id).url;

async function activeHosts(did) {
  const holding = [];
  for (const { id } of config.pds) {
    const response = await call(hostUrl(id), "com.atproto.sync.getRepoStatus", {
      params: { did },
    });
    if (json(response).active === true) holding.push(id);
  }
  return holding;
}

if (phase === "setup") {
  test("pds1 holds one active account and one claimed deactivated staged arrival", async ({
    browser,
  }) => {
    const created = await xrpcSignup(config, access, {
      label: accountLabel("stagedown"),
      pdsId: "pds1",
    });
    expect({ status: created.status, error: created.error }).toEqual({
      status: 200,
      error: null,
    });
    const { did, accessJwt: token } = created.body;
    const text = `staged drain ${created.handle}`;
    const origin = hostUrl("pds1");
    const uploaded = await call(origin, "com.atproto.repo.uploadBlob", {
      token,
      bytes: Buffer.from(text),
      type: "text/plain",
    });
    expect(uploaded.status).toBe(200);
    const { blob } = json(uploaded);
    const record = await call(origin, "com.atproto.repo.createRecord", {
      token,
      body: {
        repo: did,
        collection,
        validate: false,
        record: { $type: collection, text, attachment: blob },
      },
    });
    expect(record.status).toBe(200);
    state.existing = {
      did,
      handle: created.handle,
      password: created.password,
      text,
      rkey: json(record).uri.split("/").at(-1),
      blob: blob.ref.$link,
    };
    state.arrival = await claimStagedArrival(
      browser,
      config,
      access,
      "stageddrain",
    );
  });
}

if (phase === "draining") {
  test("the draining staged destination refuses explicit placement and implicit placement lands on pds2", async () => {
    const refused = await xrpcSignup(config, access, {
      label: accountLabel("stagedref"),
      pdsId: "pds1",
    });
    expect({ status: refused.status, error: refused.error }).toEqual({
      status: 409,
      error: "PdsLifecycleIneligible",
    });
    await expectNoRepositoryForHandle(config, refused.handle, ["pds1", "pds2"]);

    const implicit = await xrpcSignup(config, access, {
      label: accountLabel("stagedimp"),
    });
    expect({ status: implicit.status, error: implicit.error }).toEqual({
      status: 200,
      error: null,
    });
    expect(await activeHosts(implicit.body.did)).toEqual(["pds2"]);
    await expectPlcHost(config, access, implicit.body.did, "pds2");
  });
}

if (phase === "recover") {
  test("the drained active account is served by pds2", async () => {
    const account = state.existing;
    expect(await activeHosts(account.did)).toEqual(["pds2"]);
    const origin = hostUrl("pds2");
    const record = await call(origin, "com.atproto.repo.getRecord", {
      params: { repo: account.did, collection, rkey: account.rkey },
    });
    expect({ status: record.status, text: json(record).value?.text }).toEqual({
      status: 200,
      text: account.text,
    });
    const blob = await call(origin, "com.atproto.sync.getBlob", {
      params: { did: account.did, cid: account.blob },
    });
    expect({ status: blob.status, bytes: blob.content.toString() }).toEqual({
      status: 200,
      bytes: account.text,
    });
    await expectPlcHost(config, access, account.did, "pds2");
  });

  test("the claimed staged arrival completes its pinned recovery path while pds1 stays draining", async () => {
    await finishStagedArrival(config, access, state.arrival);
  });
}

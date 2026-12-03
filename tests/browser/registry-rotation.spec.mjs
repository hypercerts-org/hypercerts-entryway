import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { call, json } from "../support/helpers/incoming-journey.mjs";
import {
  accountLabel,
  createSession,
  hostsHolding,
  xrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

// Account actions around the credential rotations of pds2, run by
// `./tests/local.sh registry-rotation`, one phase at a time. The controller
// rotates the secrets, restarts services and promotes revisions between
// phases. A handle change is an account-scoped call that follows the host's
// active revision, so after an outbound password rotation it only works with
// the new password; after a keyring rotation only if the stored credentials
// still decrypt. Cross-phase state (the seeded account's handle and password)
// lives in a private file outside the artifact directory, deleted by the
// controller; it is never printed.
const phase = process.env.REGISTRY_ROTATION_PHASE;
const statePath = process.env.REGISTRY_ROTATION_STATE;
let access;
let config;
let state = {};

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  config = await readSandboxConfig();
  assert.ok(statePath?.startsWith("/run/"), "private rotation state path");
  if (phase !== "seed") state = JSON.parse(readFileSync(statePath, "utf8"));
});
test.afterAll(() => {
  if (phase) writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
});

const pds2 = () => config.pds.find((host) => host.id === "pds2");

/** An explicit signup on pds2 that lands there. */
async function signUpOnSecondHost(prefix) {
  const created = await xrpcSignup(config, access, {
    label: accountLabel(prefix),
    pdsId: "pds2",
  });
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  expect(await hostsHolding(config, created.body.did)).toEqual(["pds2"]);
  return created;
}

/** The seeded account renames itself; pds2 then serves the new handle. */
async function changeSeededHandle() {
  const handle = `${accountLabel("rot")}${config.handleDomains[0]}`;
  const session = await createSession(config, state);
  expect(session.status).toBe(200);
  const changedHandle = await call(
    config.issuer,
    "com.atproto.identity.updateHandle",
    { token: session.accessJwt, body: { handle } },
  );
  expect(changedHandle.status, "updateHandle status").toBe(200);
  state.handle = handle;
  const description = await call(pds2().url, "com.atproto.repo.describeRepo", {
    params: { repo: state.did },
  });
  expect(description.status).toBe(200);
  expect(json(description).handle).toBe(handle);
}

if (phase === "seed") {
  test("an account is created explicitly on pds2", async () => {
    const created = await signUpOnSecondHost("rotseed");
    state = {
      did: created.body.did,
      handle: created.handle,
      password: created.password,
    };
  });
}

if (phase === "after-outbound") {
  test("with the new outbound password the account admin call works and a signup lands on pds2", async () => {
    await changeSeededHandle();
    await signUpOnSecondHost("rotout");
  });
}

if (phase === "after-keyring") {
  test("after the keyring rotation and a restart with only the new key a handle change works", async () => {
    await changeSeededHandle();
  });
}

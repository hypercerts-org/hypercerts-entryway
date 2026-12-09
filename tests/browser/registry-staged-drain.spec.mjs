import { test } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import {
  expectExplicitSignupRefused,
  expectImplicitSignup,
  expectServedBy,
  expectSignupOk,
  hostUrl,
  loadDrainSandbox,
  uploadTextRecord,
} from "./support/registry-drain-helpers.mjs";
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
let access;
let config;
let state = {};

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  ({ access, config } = await loadDrainSandbox(
    statePath,
    "private staged-drain state path",
  ));
  if (phase !== "setup") state = JSON.parse(readFileSync(statePath, "utf8"));
});

if (phase === "setup") {
  test("pds1 holds one active account and one claimed deactivated staged arrival", async ({
    browser,
  }) => {
    const created = await expectSignupOk(config, access, "stagedown", "pds1");
    const { did, accessJwt: token } = created.body;
    const text = `staged drain ${created.handle}`;
    const { rkey, blob } = await uploadTextRecord({
      origin: hostUrl(config, "pds1"),
      did,
      token,
      text,
    });
    const existing = {
      did,
      handle: created.handle,
      password: created.password,
      text,
      rkey,
      blob,
    };
    const arrival = await claimStagedArrival(
      browser,
      config,
      access,
      "stageddrain",
    );
    state = { existing, arrival };
    writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  });
}

if (phase === "draining") {
  test("the draining staged destination refuses explicit placement and implicit placement lands on pds2", async () => {
    await expectExplicitSignupRefused(config, access, "stagedref", "pds1");
    await expectImplicitSignup(config, access, "stagedimp", "pds2");
  });
}

if (phase === "recover") {
  test("the drained active account is served by pds2", async () => {
    await expectServedBy({
      config,
      access,
      account: state.existing,
      hostId: "pds2",
    });
  });

  test("the claimed staged arrival completes its pinned recovery path while pds1 stays draining", async () => {
    await finishStagedArrival(config, access, state.arrival);
  });
}

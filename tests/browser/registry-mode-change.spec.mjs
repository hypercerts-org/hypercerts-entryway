import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  call,
  createSourceAccount,
  expectDestinationServes,
  json,
  ok,
} from "../support/helpers/incoming-journey.mjs";
import {
  creationMethod,
  destinationRepoStatus,
  handoffMethod,
  incomingCall,
  inviteFields,
  plcAudit,
  plcHead,
  prepareIncoming,
  refreshAtEntryway,
  refusal,
  serviceAuth,
  signAtSource,
  signHandoff,
  transferAndActivate,
} from "../support/helpers/incoming-failures.mjs";
import {
  accountLabel,
  createSession,
  hostsHolding,
  xrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

// A real mode change of pds1 on stock hosts, run by
// `./tests/local.sh registry-mode-change`, one phase at a time. Between phases
// the controller stages a successor, restarts pds1, checks and promotes it with
// the operator's declaration and restarts Entryway (see the controller for the
// order). Incoming offers go to the first eligible host, which is pds1. A stock
// build never serves a staged claim, so staged offers are only prepared and
// refused here; the claim of a staged offer is local acceptance.
//
// With MODE_CHANGE_LIVE=1, `./tests/local.sh incoming-mode-change` runs the
// same mode change on the pinned capability build, where a staged claim is
// served. Its extra phases are `unclaimed` (an unclaimed stock offer),
// `staged-claim` (a staged offer claimed by createAccount and its repository
// imported, stopping before the PLC submission) and `staged-finish` (the saved
// staged contract resumed after an Entryway restart: signed from the saved
// PLC head, submitted, activated). The shell proves in between that a mode
// change is refused while the staged arrival is unfinished.
//
// Cross-phase state (source sessions, passwords, arrival codes, one signed
// handoff) lives in one private file outside the artifact directory, deleted by
// the controller. It is never printed.
const phase = process.env.REGISTRY_MODE_CHANGE_PHASE;
const statePath = process.env.REGISTRY_MODE_CHANGE_STATE;
const changed = { status: 409, error: "ArrivalDestinationChanged" };
let access;
let config;
let state = {};

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  config = await readSandboxConfig();
  assert.ok(statePath?.startsWith("/run/"), "private mode-change state path");
  if (!["prepare", "unclaimed"].includes(phase))
    state = JSON.parse(readFileSync(statePath, "utf8"));
});
test.afterAll(() => {
  if (phase) writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
});

// A stock offer carries the handoff to sign and names no mode; a staged offer
// names `migrationMode: "staged"` and has no handoff.
const modeOf = (prepared) => prepared.migrationMode ?? "stock";

const pds1Url = () => config.pds.find((host) => host.id === "pds1").url;

/** A standalone source account and its arrival, prepared in its own browser. */
async function newUser(browser, label) {
  const unique = randomUUID().replaceAll("-", "").slice(0, 14);
  const user = {
    sourceEmail: `${label}-source-${unique}@example.com`,
    destinationEmail: `${label}-arrival-${unique}@example.com`,
    destinationHandle: `d${unique}${config.handleDomains[0]}`,
    password: `Arrive-${randomUUID()}-${randomUUID()}`,
  };
  const created = await createSourceAccount(access, {
    unique,
    email: user.sourceEmail,
    password: randomUUID(),
    displayName: `Mode change ${label}`,
    shape: "blob-free",
  });
  expect(created.inventory.blobs).toEqual([]);
  user.source = created.source;
  user.records = created.inventory.records;
  const context = await browser.newContext();
  try {
    user.prepared = await prepareIncoming(await context.newPage(), config, {
      did: user.source.did,
      handle: user.destinationHandle,
      email: user.destinationEmail,
    });
  } finally {
    await context.close();
  }
  return user;
}

const asInventory = (user) => ({ records: user.records, blobs: [] });

/** A valid signed handoff for a stock offer, submitted: the offer is claimed. */
async function submitHandoff(user) {
  expect(modeOf(user.prepared)).toBe("stock");
  user.operation = await signHandoff(access, {
    source: user.source,
    sourceEmail: user.sourceEmail,
    handoff: user.prepared.handoff,
  });
  const submitted = await incomingCall(config, handoffMethod, {
    jwt: await serviceAuth(access, config, user.source, handoffMethod),
    code: user.prepared.arrivalCode,
    body: { operation: user.operation },
  });
  expect({ status: submitted.status, error: submitted.error }).toEqual({
    status: 200,
    error: null,
  });
}

/** createAccount, transfer, activation: the destination serves the account. */
async function finishMove(user) {
  const recoveryKey = (await Secp256k1Keypair.create()).did();
  const created = await incomingCall(config, creationMethod, {
    jwt: await serviceAuth(access, config, user.source, creationMethod),
    code: user.prepared.arrivalCode,
    body: {
      handle: user.destinationHandle,
      password: user.password,
      recoveryKey,
      ...(await inviteFields(config)),
    },
  });
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  expect(created.body.did).toBe(user.source.did);
  const exported = await call(access.sourceUrl, "com.atproto.sync.getRepo", {
    params: { did: user.source.did },
  });
  expect(exported.status, "source export status").toBe(200);
  const refreshed = await refreshAtEntryway(config, created.body.refreshJwt);
  expect(refreshed.status).toBe(200);
  await transferAndActivate({
    endpoint: user.prepared.destinationEndpoint,
    token: refreshed.body.accessJwt,
    car: exported.content,
    blobs: [],
  });
  await expectDestinationServes(access, {
    endpoint: user.prepared.destinationEndpoint,
    did: user.source.did,
    inventory: asInventory(user),
    handle: user.destinationHandle,
  });
  ok(
    await call(access.sourceUrl, "com.atproto.server.deactivateAccount", {
      token: user.source.accessJwt,
      body: {},
    }),
    "source deactivation",
  );
}

/** Nothing moved: the PLC head is the same and pds1 holds no repository. */
async function expectNothingArrived(user, headBefore) {
  expect(await plcHead(access, user.source.did)).toEqual(headBefore);
  expect(
    await destinationRepoStatus(pds1Url(), user.source.did),
    "no destination repository",
  ).toEqual({ status: 400, error: "RepoNotFound" });
}

if (phase === "unclaimed") {
  test("an unclaimed stock offer is prepared on the stock revision", async ({
    browser,
  }) => {
    state.unclaimed = await newUser(browser, "unclaimed");
    expect(modeOf(state.unclaimed.prepared)).toBe("stock");
  });
}

if (phase === "staged-claim") {
  test("a staged offer is claimed by createAccount and its repository imported, stopping before the PLC submission", async ({
    browser,
  }) => {
    const user = await newUser(browser, "stagedclaim");
    expect(modeOf(user.prepared)).toBe("staged");
    expect(user.prepared.handoff).toBeUndefined();
    user.recoveryKey = (await Secp256k1Keypair.create()).did();
    const claimed = await incomingCall(config, creationMethod, {
      jwt: await serviceAuth(access, config, user.source, creationMethod),
      code: user.prepared.arrivalCode,
      body: {
        did: user.source.did,
        handle: user.destinationHandle,
        password: user.password,
        recoveryKey: user.recoveryKey,
        ...(await inviteFields(config)),
      },
    });
    expect({ status: claimed.status, error: claimed.error }).toEqual({
      status: 200,
      error: null,
    });
    expect(claimed.body.did).toBe(user.source.did);
    expect(claimed.body.active).toBe(false);
    user.refreshJwt = claimed.body.refreshJwt;
    const endpoint = user.prepared.destinationEndpoint;
    const exported = await call(access.sourceUrl, "com.atproto.sync.getRepo", {
      params: { did: user.source.did },
    });
    expect(exported.status, "source export status").toBe(200);
    ok(
      await call(endpoint, "com.atproto.repo.importRepo", {
        token: claimed.body.accessJwt,
        bytes: exported.content,
        type: "application/vnd.ipld.car",
      }),
      "destination import",
    );
    const status = json(
      await call(endpoint, "com.atproto.server.checkAccountStatus", {
        token: claimed.body.accessJwt,
      }),
    );
    expect(status.activated).toBe(false);
    // The identity is still the source's: nothing is published yet.
    expect(await plcHead(access, user.source.did)).toBeTruthy();
    state.stagedClaimed = user;
  });
}

if (phase === "staged-finish") {
  test("the claimed staged arrival resumes under its saved contract and completes", async () => {
    const user = state.stagedClaimed;
    const { source, prepared } = user;
    const endpoint = prepared.destinationEndpoint;
    const refreshed = await refreshAtEntryway(config, user.refreshJwt);
    expect(refreshed.status).toBe(200);
    const token = refreshed.body.accessJwt;
    expect(
      json(
        await call(endpoint, "com.atproto.server.checkAccountStatus", {
          token,
        }),
      ).activated,
    ).toBe(false);
    const history = await plcAudit(access, source.did);
    // The operation is built on the head saved at preparation, which is still
    // the source's head: the staged contract was not touched by the restarts.
    expect(history.at(-1).cid).toBe(prepared.expectedPlcHead);
    const recommended = json(
      await call(
        endpoint,
        "com.atproto.identity.getRecommendedDidCredentials",
        {
          token,
        },
      ),
    );
    expect(recommended.services.atproto_pds.endpoint).toBe(endpoint);
    const sourceIdentity = history.at(-1).operation;
    const primaryHandle = sourceIdentity.alsoKnownAs.findIndex((alias) =>
      alias.startsWith("at://"),
    );
    const rotationKeys = [user.recoveryKey, ...prepared.approvedRotationKeys];
    const operation = await signAtSource(access, {
      source,
      sourceEmail: user.sourceEmail,
      fields: {
        ...recommended,
        alsoKnownAs: [
          `at://${user.destinationHandle}`,
          ...sourceIdentity.alsoKnownAs.filter(
            (_, index) => index !== primaryHandle,
          ),
        ],
        verificationMethods: {
          ...sourceIdentity.verificationMethods,
          atproto: recommended.verificationMethods.atproto,
        },
        services: { ...sourceIdentity.services, ...recommended.services },
        rotationKeys,
      },
    });
    expect(operation.prev).toBe(prepared.expectedPlcHead);
    ok(
      await call(endpoint, "com.atproto.identity.submitPlcOperation", {
        token,
        body: { operation },
      }),
      "destination submitPlcOperation",
    );
    ok(
      await call(endpoint, "com.atproto.server.activateAccount", { token }),
      "destination activateAccount",
    );
    expect(
      json(
        await call(endpoint, "com.atproto.server.checkAccountStatus", {
          token,
        }),
      ).activated,
    ).toBe(true);
    await expectDestinationServes(access, {
      endpoint,
      did: source.did,
      inventory: asInventory(user),
      handle: user.destinationHandle,
    });
    const session = await createSession(config, {
      handle: user.destinationHandle,
      password: user.password,
    });
    expect({ status: session.status, did: session.did }).toEqual({
      status: 200,
      did: source.did,
    });
    ok(
      await call(access.sourceUrl, "com.atproto.server.deactivateAccount", {
        token: source.accessJwt,
        body: {},
      }),
      "source deactivation",
    );
  });
}

if (phase === "prepare") {
  test("an unclaimed stock offer and a claimed one are prepared on the stock revision", async ({
    browser,
  }) => {
    state.unclaimed = await newUser(browser, "unclaimed");
    expect(modeOf(state.unclaimed.prepared)).toBe("stock");
    state.claimed = await newUser(browser, "claimed");
    await submitHandoff(state.claimed);
  });
}

if (phase === "finish-claimed") {
  test("the claimed move completes under its saved contract", async () => {
    await finishMove(state.claimed);
  });
}

if (phase === "after-staged") {
  test("the old stock offer is refused on a valid handoff, nothing moves", async () => {
    const { unclaimed } = state;
    const head = await plcHead(access, unclaimed.source.did);
    const operation = await signHandoff(access, {
      source: unclaimed.source,
      sourceEmail: unclaimed.sourceEmail,
      handoff: unclaimed.prepared.handoff,
    });
    const stale = await incomingCall(config, handoffMethod, {
      jwt: await serviceAuth(access, config, unclaimed.source, handoffMethod),
      code: unclaimed.prepared.arrivalCode,
      body: { operation },
    });
    expect(refusal(stale)).toEqual(changed);
    await expectNothingArrived(unclaimed, head);
  });

  test("a fresh preparation now offers the staged mode and is left unclaimed", async ({
    browser,
  }) => {
    state.staged = await newUser(browser, "staged");
    expect(modeOf(state.staged.prepared)).toBe("staged");
    expect(state.staged.prepared.handoff).toBeUndefined();
  });
}

if (phase === "after-stock") {
  test("the staged offer is refused on a valid createAccount, nothing moves", async () => {
    const { staged } = state;
    const head = await plcHead(access, staged.source.did);
    const stale = await incomingCall(config, creationMethod, {
      jwt: await serviceAuth(access, config, staged.source, creationMethod),
      code: staged.prepared.arrivalCode,
      body: {
        did: staged.source.did,
        handle: staged.destinationHandle,
        password: staged.password,
        recoveryKey: (await Secp256k1Keypair.create()).did(),
        ...(await inviteFields(config)),
      },
    });
    expect(refusal(stale)).toEqual(changed);
    await expectNothingArrived(staged, head);
  });

  test("a fresh stock arrival is prepared, claimed and completed after two promotions", async ({
    browser,
  }) => {
    const fresh = await newUser(browser, "fresh");
    expect(modeOf(fresh.prepared)).toBe("stock");
    await submitHandoff(fresh);
    await finishMove(fresh);
  });

  test("an implicit signup lands on pds1", async () => {
    const created = await xrpcSignup(config, access, {
      label: accountLabel("modech"),
    });
    expect({ status: created.status, error: created.error }).toEqual({
      status: 200,
      error: null,
    });
    expect(await hostsHolding(config, created.body.did)).toEqual(["pds1"]);
  });
}

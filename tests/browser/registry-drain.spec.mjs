import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, json } from "../support/helpers/incoming-journey.mjs";
import {
  plcAudit,
  signInByEmail,
} from "../support/helpers/incoming-failures.mjs";
import {
  accountLabel,
  createSession,
  expectNoRepositoryForHandle,
  expectPlcHost,
  xrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

// Host drain on a registry-enrolled sandbox, run by `./tests/local.sh
// registry-drain` and `registry-drain-cancel`, one phase at a time. The
// controller drains, stops and retires hosts between phases; a phase only
// asserts what the hosts and public pages show. Cross-phase state (accounts'
// handles and passwords) is one file per phase in a private directory the
// controller deletes; it is never printed.
const phase = process.env.REGISTRY_DRAIN_PHASE;
const stateDirectory = process.env.REGISTRY_DRAIN_STATE;
const collection = "org.hypercerts.spike.note";
let access;
let config;

const save = (name, value) =>
  writeFileSync(join(stateDirectory, `${name}.json`), JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
  });
const load = (name) =>
  JSON.parse(readFileSync(join(stateDirectory, `${name}.json`), "utf8"));
const hostUrl = (id) => config.pds.find((host) => host.id === id).url;

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  config = await readSandboxConfig();
  assert.ok(stateDirectory?.startsWith("/run/"), "private state directory");
  assert.deepEqual(
    config.pds.map((host) => host.id),
    ["pds1", "pds2"],
  );
});

/** A host's repository status for the DID; a retained source copy is deactivated. */
async function repoStatus(did, hostId) {
  const method = "com.atproto.sync.getRepoStatus";
  const response = await call(hostUrl(hostId), method, { params: { did } });
  return { status: response.status, ...json(response) };
}

async function activeHosts(did, skip = []) {
  const holding = [];
  for (const { id } of config.pds)
    if (!skip.includes(id) && (await repoStatus(did, id)).active === true)
      holding.push(id);
  return holding;
}

/** The PLC log's length and head, which "one operation added" is counted against. */
async function plcState(did) {
  const audit = await plcAudit(access, did);
  return { ops: audit.length, head: audit.at(-1).cid };
}

/** Only `hostId` holds the account, serves its record and blob, and the PLC document names it. */
async function expectServedBy(account, hostId) {
  expect(await activeHosts(account.did)).toEqual([hostId]);
  const origin = hostUrl(hostId);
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
  await expectPlcHost(config, access, account.did, hostId);
}

/** A signup that must succeed; without `pdsId` the service chooses the host. */
async function signup(prefix, pdsId) {
  const label = accountLabel(prefix);
  const created = await xrpcSignup(config, access, { label, pdsId });
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  return created;
}

/** An account on `hostId` with one record and one blob, as the account's own session writes them. */
async function seed(prefix, hostId) {
  const { handle, email, password, body } = await signup(prefix, hostId);
  const { did, accessJwt: token } = body;
  const text = `drain ${handle}`;
  const origin = hostUrl(hostId);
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
  const rkey = json(record).uri.split("/").at(-1);
  const account = {
    did,
    email,
    handle,
    password,
    text,
    rkey,
    blob: blob.ref.$link,
  };
  await expectServedBy(account, hostId);
  return { ...account, plc: await plcState(did) };
}

/** An implicit signup lands on exactly `hostId`. */
async function expectImplicitSignup(prefix, hostId) {
  const { did } = (await signup(prefix)).body;
  expect(await activeHosts(did)).toEqual([hostId]);
  await expectPlcHost(config, access, did, hostId);
  return { did };
}

/** Email-code sign-in with no session carried over, then the account's own DID on its home page. */
async function signIn(page, account) {
  await page.context().clearCookies();
  expect((await signInByEmail(page, config, account.email)).status).toBe(200);
  await page.goto(`${config.issuer}/account`);
  await expect(page.getByTestId("account-did")).toHaveText(account.did);
}

if (phase === "accounts" || phase === "cancel-accounts") {
  test("three accounts on pds1 hold a record and a blob each", async () => {
    test.setTimeout(300_000);
    const onSource = [];
    for (const prefix of ["one", "two", "three"])
      onSource.push(await seed(prefix, "pds1"));
    // The account already on pds2 is what a drain must leave alone.
    const own = phase === "accounts" ? await seed("own", "pds2") : undefined;
    save("accounts", {
      onSource,
      own: own && { ...own, rev: (await repoStatus(own.did, "pds2")).rev },
    });
  });
}

if (phase === "started") {
  test("a signup that names the draining host is refused and creates nothing", async () => {
    const refused = await xrpcSignup(config, access, {
      label: accountLabel("refused"),
      pdsId: "pds1",
    });
    expect({ status: refused.status, error: refused.error }).toEqual({
      status: 409,
      error: "PdsLifecycleIneligible",
    });
    await expectNoRepositoryForHandle(config, refused.handle, ["pds1", "pds2"]);
  });
}

if (phase === "moved") {
  test("each moved account signs in, is served by pds2 and gained exactly one PLC operation", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    for (const account of load("accounts").onSource) {
      await signIn(page, account);
      await expectServedBy(account, "pds2");
      const audit = await plcAudit(access, account.did);
      expect(audit).toHaveLength(account.plc.ops + 1);
      expect(audit[account.plc.ops - 1].cid).toBe(account.plc.head);
    }
  });

  test("the account that was already on pds2 kept its revision and PLC head", async () => {
    const { own } = load("accounts");
    expect((await repoStatus(own.did, "pds2")).rev).toBe(own.rev);
    expect(await plcState(own.did)).toEqual(own.plc);
    await expectServedBy(own, "pds2");
  });
}

if (phase === "guarded") {
  test("after retirement a new signup lands on pds2 and the moved accounts still sign in", async () => {
    test.setTimeout(240_000);
    await expectImplicitSignup("after", "pds2");
    for (const account of load("accounts").onSource) {
      const session = await createSession(config, account);
      expect({ status: session.status, did: session.did }).toEqual({
        status: 200,
        did: account.did,
      });
    }
  });
}

if (phase === "source-down") {
  // The controller stopped pds1 and held the run still for two worker intervals.
  test("the first account moved; the waiting ones are on the stopped source and pds2 never saw them", async () => {
    const { onSource } = load("accounts");
    const moved = [];
    for (const account of onSource) {
      const hosts = await activeHosts(account.did, ["pds1"]);
      if (hosts.length) moved.push(...hosts);
      else
        expect(await repoStatus(account.did, "pds2")).toMatchObject({
          status: 400,
          error: "RepoNotFound",
        });
    }
    expect(moved).toEqual(["pds2"]);
  });
}

if (phase === "cancelled") {
  test("after the cancel every account is on one host, the moved ones on pds2, and signs in", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const { onSource } = load("accounts");
    const homes = [];
    for (const account of onSource) {
      const hosts = await activeHosts(account.did);
      expect(hosts).toHaveLength(1);
      homes.push(hosts[0]);
    }
    expect([...new Set(homes)].sort()).toEqual(["pds1", "pds2"]);
    for (const [index, account] of onSource.entries()) {
      await expectServedBy(account, homes[index]);
      await signIn(page, account);
    }
  });
}

if (phase === "reenabled") {
  test("with pds1 enabled again a new signup lands on it", async () => {
    save("newcomer", await expectImplicitSignup("back", "pds1"));
  });
}

if (phase === "restarted") {
  test("the new run moved the remaining accounts and the new one", async () => {
    for (const account of load("accounts").onSource)
      await expectServedBy(account, "pds2");
    const { did } = load("newcomer");
    expect(await activeHosts(did)).toEqual(["pds2"]);
    await expectPlcHost(config, access, did, "pds2");
  });
}

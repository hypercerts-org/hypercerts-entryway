import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  plcAudit,
  signInByEmail,
} from "../support/helpers/incoming-failures.mjs";
import {
  createSession,
  expectPlcHost,
} from "../support/helpers/registry-gates.mjs";
import {
  activeHosts,
  expectExplicitSignupRefused,
  expectImplicitSignup,
  expectServedBy,
  expectSignupOk,
  hostUrl,
  loadDrainSandbox,
  repoStatus,
  uploadTextRecord,
} from "./support/registry-drain-helpers.mjs";

// Host drain on a registry-enrolled sandbox, run by `./tests/local.sh
// registry-drain` and `registry-drain-cancel`, one phase at a time. The
// controller drains, stops and retires hosts between phases; a phase only
// asserts what the hosts and public pages show. Cross-phase state (accounts'
// handles and passwords) is one file per phase in a private directory the
// controller deletes; it is never printed.
const phase = process.env.REGISTRY_DRAIN_PHASE;
const stateDirectory = process.env.REGISTRY_DRAIN_STATE;
let access;
let config;

const save = (name, value) =>
  writeFileSync(join(stateDirectory, `${name}.json`), JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
  });
const load = (name) =>
  JSON.parse(readFileSync(join(stateDirectory, `${name}.json`), "utf8"));

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  ({ access, config } = await loadDrainSandbox(
    stateDirectory,
    "private state directory",
  ));
});

/** The PLC log's length and head, which "one operation added" is counted against. */
async function plcState(did) {
  const audit = await plcAudit(access, did);
  return { ops: audit.length, head: audit.at(-1).cid };
}

/** An account on `hostId` with one record and one blob, as the account's own session writes them. */
async function seed(prefix, hostId) {
  const { handle, email, password, body } = await expectSignupOk(
    config,
    access,
    prefix,
    hostId,
  );
  const { did, accessJwt: token } = body;
  const text = `drain ${handle}`;
  const { rkey, blob } = await uploadTextRecord({
    origin: hostUrl(config, hostId),
    did,
    token,
    text,
  });
  const account = { did, email, handle, password, text, rkey, blob };
  await expectServedBy({ config, access, account, hostId });
  return { ...account, plc: await plcState(did) };
}

/** Email-code sign-in with no session carried over, then the account's own DID on its home page. */
async function signIn(page, account) {
  await page.context().clearCookies();
  expect((await signInByEmail(page, config, account.email)).status).toBe(303);
  await page.goto(`${config.issuer}/account`);
  await expect(page.getByTestId("account-did")).toHaveText(account.did);
}

// Six accounts give the worker's pace (one move per 30 s pass per node) room
// for the controller's timed steps; the second batch is the cancel's.
const batch = {
  accounts: "accounts",
  "cancel-accounts": "accounts",
  "second-accounts": "second",
}[phase];
if (batch) {
  test("six accounts on pds1 hold a record and a blob each", async () => {
    test.setTimeout(900_000);
    const onSource = [];
    for (let index = 0; index < 6; index++)
      onSource.push(await seed(`d${index}`, "pds1"));
    // The account already on pds2 is what a drain must leave alone.
    const own = phase === "accounts" ? await seed("own", "pds2") : undefined;
    save(batch, {
      onSource,
      own: own && {
        ...own,
        rev: (await repoStatus(config, own.did, "pds2")).rev,
      },
    });
  });
}

if (phase === "started") {
  test("a signup that names the draining host is refused and creates nothing", async () => {
    await expectExplicitSignupRefused(config, access, "refused", "pds1");
  });
}

if (phase === "moved") {
  test("each moved account signs in, is served by pds2 and gained exactly one PLC operation", async ({
    page,
  }) => {
    test.setTimeout(600_000);
    for (const account of load("accounts").onSource) {
      await signIn(page, account);
      await expectServedBy({ config, access, account, hostId: "pds2" });
      const audit = await plcAudit(access, account.did);
      expect(audit).toHaveLength(account.plc.ops + 1);
      expect(audit[account.plc.ops - 1].cid).toBe(account.plc.head);
    }
  });

  test("the account that was already on pds2 kept its revision and PLC head", async () => {
    const { own } = load("accounts");
    expect((await repoStatus(config, own.did, "pds2")).rev).toBe(own.rev);
    expect(await plcState(own.did)).toEqual(own.plc);
    await expectServedBy({ config, access, account: own, hostId: "pds2" });
  });
}

if (phase === "guarded") {
  test("after retirement a new signup lands on pds2 and the moved accounts still sign in", async () => {
    test.setTimeout(240_000);
    await expectImplicitSignup(config, access, "after", "pds2");
    for (const account of load("accounts").onSource) {
      const session = await createSession(config, account);
      expect({ status: session.status, did: session.did }).toEqual({
        status: 200,
        did: account.did,
      });
    }
  });
}

if (phase === "drained") {
  test("the run that continued after the source returned moved every account", async () => {
    for (const account of load("accounts").onSource)
      await expectServedBy({ config, access, account, hostId: "pds2" });
  });
}

if (phase === "cancelled") {
  test("after the cancel every account is on one host, the moved ones on pds2, and signs in", async ({
    page,
  }) => {
    test.setTimeout(600_000);
    const { onSource } = load("second");
    const homes = [];
    for (const account of onSource) {
      const hosts = await activeHosts(config, account.did);
      expect(hosts).toHaveLength(1);
      homes.push(hosts[0]);
    }
    expect([...new Set(homes)].sort()).toEqual(["pds1", "pds2"]);
    for (const [index, account] of onSource.entries()) {
      await expectServedBy({ config, access, account, hostId: homes[index] });
      await signIn(page, account);
    }
  });
}

if (phase === "reenabled") {
  test("with pds1 enabled again a new signup lands on it", async () => {
    save(
      "newcomer",
      await expectImplicitSignup(config, access, "back", "pds1"),
    );
  });
}

if (phase === "restarted") {
  test("the new run moved the remaining accounts and the new one", async () => {
    for (const account of load("second").onSource)
      await expectServedBy({ config, access, account, hostId: "pds2" });
    const { did } = load("newcomer");
    expect(await activeHosts(config, did)).toEqual(["pds2"]);
    await expectPlcHost(config, access, did, "pds2");
  });
}

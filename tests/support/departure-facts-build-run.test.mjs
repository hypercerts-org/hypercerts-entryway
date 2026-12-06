import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCOUNTS,
  ACCOUNT_STAGES,
  NOT_PROBED,
  bundleManifestViolations,
  groupCells,
  validateGroupReceipt,
} from "./helpers/departure-facts.mjs";
import { createTransport } from "./departure-facts-transport.mjs";
import {
  BuildDepartureFailedError,
  BuildPreconditionError,
  REQUIRED_GRANTS,
  runBuild,
} from "./departure-facts-build-run.mjs";
import {
  ACCESS,
  ORIGINS,
  PASSWORDS,
  PLC_TOKEN,
  createFakeClock,
  createFreshSandbox,
  identitiesFor,
  readPlcTokenFake,
} from "./departure-facts-fakes.mjs";

const nsidOf = (url) => new URL(url).pathname.replace("/xrpc/", "");

async function buildWorld(options = {}, identityChanges) {
  const clock = createFakeClock();
  const sandbox = createFreshSandbox({ clock, options });
  const transport = createTransport({
    fetchImpl: sandbox.fetch,
    access: ACCESS,
    clock,
    phase: "build",
  });
  const identities = identitiesFor(sandbox);
  identityChanges?.(identities);
  const dir = mkdtempSync(join(tmpdir(), "departure-build-"));
  const bundleDir = join(dir, "bundle");
  const receiptsDir = join(dir, "receipts");
  const lines = [];
  let error = null;
  let result = null;
  try {
    result = await runBuild({
      transport,
      identities,
      clock,
      readPlcToken: readPlcTokenFake,
      randomSecret: (() => {
        let n = 0;
        return () => `generated-secret-${(n += 1)}`;
      })(),
      bundleDir,
      receiptsDir,
      log: (line) => lines.push(line),
    });
  } catch (caught) {
    error = caught;
  }
  const read = (name, base = bundleDir) =>
    JSON.parse(readFileSync(join(base, name), "utf8"));
  return {
    clock,
    sandbox,
    transport,
    dir,
    bundleDir,
    receiptsDir,
    lines,
    error,
    result,
    read,
  };
}

const cleanup = (world) => rmSync(world.dir, { recursive: true, force: true });

test("the build seeds each account, banks the build cells, prepares five destinations and departs A and B only", async () => {
  const world = await buildWorld();
  try {
    assert.equal(world.error, null, world.error?.message);
    const { sandbox } = world;
    for (const key of ACCOUNTS) {
      assert.ok(sandbox.accounts[key].records >= 2, `${key} records`);
      assert.ok(sandbox.accounts[key].blobs >= 1, `${key} blobs`);
    }
    for (const key of ["A", "B", "W", "F4ii", "F4iii"])
      assert.equal(sandbox.accounts[key].destination, true, key);
    for (const key of ["C", "F4i"])
      assert.equal(sandbox.accounts[key].destination, false, key);
    const departed = Object.values(sandbox.accounts)
      .filter((a) => a.plcEndpoint === ORIGINS.pds3)
      .map((a) => a.key);
    assert.deepEqual(departed, ["A", "B"]);
    // The source stays active; nobody is deactivated or reactivated in the build.
    assert.ok(Object.values(sandbox.accounts).every((a) => a.sourceActive));
    assert.equal(
      sandbox.events.some((e) => e.type === "deactivated"),
      false,
    );
  } finally {
    cleanup(world);
  }
});

test("F7 and F9 (c) are sent after the grants exist and before any destination account is created", async () => {
  const world = await buildWorld();
  try {
    const nsids = world.sandbox.requests.map((request) => nsidOf(request.url));
    const firstCreate = nsids.indexOf("com.atproto.server.createAccount");
    const activations = nsids
      .map((nsid, index) => [nsid, index])
      .filter(([nsid]) => nsid === "com.atproto.server.activateAccount");
    assert.equal(activations.length, 3 + 2);
    const f7 = activations.slice(0, 3);
    assert.ok(f7.every(([, index]) => index < firstCreate));
    assert.ok(nsids.indexOf("com.atproto.space.listSpaces") < firstCreate);
    // The three F7 requests go to the three origins the cells name, with O.
    const origins = world.sandbox.requests
      .filter((request, index) => f7.some(([, at]) => at === index))
      .map((request) => new URL(request.url).origin);
    assert.deepEqual(origins, [ORIGINS.pds1, ORIGINS.entryway, ORIGINS.pds3]);
    for (const [, index] of f7)
      assert.match(
        world.sandbox.requests[index].headers.authorization,
        /^DPoP /,
      );
    // After the departure only the two cutovers activate anything, at pds3.
    for (const [, index] of activations.slice(3))
      assert.equal(
        new URL(world.sandbox.requests[index].url).origin,
        ORIGINS.pds3,
      );
    const rows = world.read("rows-build.json", world.receiptsDir).rows;
    validateGroupReceipt("build", rows);
    assert.equal(rows.length, groupCells("build").length);
    assert.ok(rows.every((row) => row.outcome !== NOT_PROBED));
    const f7Rows = rows.filter((row) => row.fact === "F7");
    assert.deepEqual(
      f7Rows.map((row) => [row.outcome, row.status, row.code]).slice(0, 2),
      [
        ["refused-auth", 403, "Forbidden"],
        ["refused-auth", 403, "Forbidden"],
      ],
    );
    assert.equal(f7Rows[2].status, 401);
    assert.equal(f7Rows[2].code, "invalid_token");
  } finally {
    cleanup(world);
  }
});

test("the facts the build writes are what the restore gate compares, as fixed tokens", async () => {
  const world = await buildWorld();
  try {
    const facts = world.read("facts.json");
    assert.deepEqual(Object.keys(facts).sort(), ["accountStages", "dids"]);
    assert.deepEqual(
      facts.accountStages,
      Object.fromEntries(
        ACCOUNTS.map((key) => [key, ACCOUNT_STAGES[key].stage]),
      ),
    );
    const manifest = {
      worktreeHead: "a".repeat(40),
      project: "hypercerts-entryway-x",
      aiabPin: "79ece7b",
      capturedAt: "2026-12-06T12:00:00.000Z",
      images: [
        { name: "plc", class: "pulled", id: `sha256:${"1".repeat(64)}` },
      ],
      volumes: [{ name: "entryway-data", digest: `sha256:${"2".repeat(64)}` }],
      accountStages: facts.accountStages,
      dids: facts.dids,
    };
    assert.deepEqual(bundleManifestViolations(manifest), []);
    assert.equal(JSON.stringify(facts).includes("did:key"), false);
    const summary = world.read("build-summary.json");
    assert.equal(summary.departure, "ok");
    assert.equal(summary.spacesEmpty, "yes");
    assert.deepEqual(summary.departed, ["A", "B"]);
  } finally {
    cleanup(world);
  }
});

test("the pre-departure identity material of A and B is recorded before their departure", async () => {
  const world = await buildWorld();
  try {
    const before = world.read("pre-departure.json");
    assert.deepEqual(Object.keys(before).sort(), ["A", "B"]);
    for (const key of ["A", "B"]) {
      assert.equal(before[key].atproto, `did:key:z-retained-${key}`);
      assert.equal(before[key].atprotoKem, `did:key:z-kem-retained-${key}`);
      assert.equal(before[key].endpoint, ORIGINS.pds1);
    }
  } finally {
    cleanup(world);
  }
});

test("the sidecar alone holds the passwords, app passwords and grants, at mode 0600", async () => {
  const world = await buildWorld();
  try {
    const path = join(world.bundleDir, "sidecar.json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const sidecar = world.read("sidecar.json");
    assert.equal(sidecar.version, 1);
    assert.equal(sidecar.accounts.A.password, PASSWORDS("A").password);
    assert.equal(typeof sidecar.accounts.A.appPassword, "string");
    assert.equal(typeof sidecar.accounts.B.appPassword, "string");
    assert.equal(sidecar.accounts.C.appPassword, undefined);
    assert.deepEqual(Object.keys(sidecar.accounts.A.grants).sort(), [
      "O",
      "O+",
    ]);
    assert.equal(sidecar.accounts.A.destination.password, "generated-secret-1");
    // Each grant carries the refresh token the server holds now: the build
    // rotated O's, and left O+'s as the browser collected it.
    const rotated = world.sandbox.accounts.A.grantCounters.O;
    assert.ok(rotated > 0);
    assert.equal(sidecar.accounts.A.grants.O.refreshToken, `rt:A:O:${rotated}`);
    assert.equal(sidecar.accounts.A.grants["O+"].refreshToken, "rt:A:O+:0");
    assert.notEqual(
      sidecar.accounts.A.destination.email,
      sidecar.accounts.A.email,
    );
    // Nothing the build prints or writes outside the sidecar holds a secret.
    const rest = [
      world.lines.join("\n"),
      JSON.stringify(world.transport.log),
      readFileSync(join(world.bundleDir, "facts.json"), "utf8"),
      readFileSync(join(world.bundleDir, "build-summary.json"), "utf8"),
      readFileSync(join(world.receiptsDir, "rows-build.json"), "utf8"),
    ].join("\n");
    for (const secret of [
      PASSWORDS("A").password,
      PASSWORDS("A").appPassword,
      "generated-secret-1",
      "rt:A:O:0",
      PLC_TOKEN,
      "sig_9f8e7d",
    ])
      assert.equal(rest.includes(secret), false, secret);
  } finally {
    cleanup(world);
  }
});

test("a departure that fails is a finding: the banked rows, the sidecar and the observed facts are written", async () => {
  const world = await buildWorld({ submitRefused: ["B"] });
  try {
    assert.ok(world.error instanceof BuildDepartureFailedError);
    assert.match(
      world.error.message,
      /^departure-facts build departure=failed$/,
    );
    assert.equal(world.read("build-summary.json").departure, "failed");
    assert.equal(world.read("build-summary.json").failedAccount, "B");
    validateGroupReceipt(
      "build",
      world.read("rows-build.json", world.receiptsDir).rows,
    );
    // The files a leg loads are written too (U2b-S1), with observed stages.
    assert.ok(existsSync(join(world.bundleDir, "sidecar.json")));
    const facts = world.read("facts.json");
    assert.equal(facts.accountStages.A, "departed");
    assert.equal(facts.accountStages.B, "destination-prepared");
    assert.equal(world.read("sidecar.json").version, 1);
    assert.equal(world.sandbox.accounts.A.plcEndpoint, ORIGINS.pds3);
    assert.equal(world.sandbox.accounts.B.plcEndpoint, ORIGINS.pds1);
  } finally {
    cleanup(world);
  }
});

test("a grant that lacks the scope the departure needs stops the build before any destination account exists", async () => {
  const world = await buildWorld({}, (identities) => {
    identities.A.grants.O.scope = "atproto";
  });
  try {
    assert.ok(world.error instanceof BuildPreconditionError);
    assert.doesNotMatch(world.error.message, /did:plc|secret|rt:/);
    assert.equal(
      world.sandbox.requests.some(
        (request) => nsidOf(request.url) === "com.atproto.server.createAccount",
      ),
      false,
    );
    assert.equal(
      world.sandbox.requests.some(
        (request) =>
          nsidOf(request.url) === "com.atproto.server.activateAccount",
      ),
      false,
    );
  } finally {
    cleanup(world);
  }
});

test("CR-5: an account without a grant the departure needs, or with a malformed one, stops the build before any request", async () => {
  const cases = [
    [
      "B without O",
      (identities) => {
        delete identities.B.grants.O;
      },
      "grant-missing",
    ],
    [
      "W without O+",
      (identities) => {
        delete identities.W.grants["O+"];
      },
      "grant-missing",
    ],
    [
      "F4iii without O",
      (identities) => {
        identities.F4iii.grants = {};
      },
      "grant-missing",
    ],
    [
      "A with an O that has no DPoP key",
      (identities) => {
        delete identities.A.grants.O.dpopJwk;
      },
      "grant-malformed",
    ],
    [
      "B with an O+ that has no refresh token",
      (identities) => {
        identities.B.grants["O+"].refreshToken = "";
      },
      "grant-malformed",
    ],
  ];
  for (const [name, change, token] of cases) {
    const world = await buildWorld({}, change);
    try {
      assert.ok(world.error instanceof BuildPreconditionError, name);
      assert.equal(world.error.message.endsWith(`=${token}`), true, name);
      assert.equal(world.sandbox.requests.length, 0, `${name}: requests`);
    } finally {
      cleanup(world);
    }
  }
});

test("CR-5: the required grants table is the one the browser part uses, and C needs none", () => {
  assert.deepEqual(REQUIRED_GRANTS, {
    A: ["O", "O+"],
    B: ["O", "O+"],
    W: ["O", "O+"],
    F4i: ["O"],
    F4ii: ["O"],
    F4iii: ["O"],
    C: [],
  });
});

test("an account that is not on the managed PDS at the start stops the build", async () => {
  const world = await buildWorld({}, () => {});
  cleanup(world);
  const moved = await (async () => {
    const clock = createFakeClock();
    const sandbox = createFreshSandbox({ clock, options: {} });
    sandbox.accounts.W.plcEndpoint = "https://elsewhere.test";
    const transport = createTransport({
      fetchImpl: sandbox.fetch,
      access: ACCESS,
      clock,
      phase: "build",
    });
    const dir = mkdtempSync(join(tmpdir(), "departure-build-"));
    try {
      await runBuild({
        transport,
        identities: identitiesFor(sandbox),
        clock,
        readPlcToken: readPlcTokenFake,
        randomSecret: () => "x-secret",
        bundleDir: join(dir, "bundle"),
        receiptsDir: join(dir, "receipts"),
        log: () => {},
      });
      return null;
    } catch (error) {
      return error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  assert.ok(moved instanceof BuildPreconditionError);
});

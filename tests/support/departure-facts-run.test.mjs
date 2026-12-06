import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NOT_PROBED,
  PROBE_MATRIX,
  RECEIPT_STATEMENTS,
  groupCells,
} from "./helpers/departure-facts.mjs";
import {
  DIFFERENCES,
  MIGRATION_SCOPE,
  O_PLUS_SCOPE,
  STEP_TABLE,
} from "./helpers/departure-facts-steps.mjs";
import { main } from "./departure-facts-run.mjs";
import { mergeReceipts } from "./departure-facts-merge.mjs";
import { createTransport } from "./departure-facts-transport.mjs";
import { runBuild } from "./departure-facts-build-run.mjs";
import {
  ACCESS,
  PASSWORDS,
  PLC_TOKEN,
  createFakeClock,
  createFreshSandbox,
  createRestoredSandbox,
  identitiesFor,
  makeBundle,
  readPlcTokenFake,
} from "./departure-facts-fakes.mjs";

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "departure-run-"));
  const bundle = join(dir, "bundle");
  const receipts = join(dir, "receipts");
  mkdirSync(bundle);
  mkdirSync(receipts);
  const accessPath = join(dir, "incoming-access.json");
  writeFileSync(accessPath, JSON.stringify(ACCESS));
  return { dir, bundle, receipts, accessPath };
}

function writeBundle(ws, bundle) {
  writeFileSync(
    join(ws.bundle, "sidecar.json"),
    JSON.stringify(bundle.sidecar),
    { mode: 0o600 },
  );
  writeFileSync(join(ws.bundle, "facts.json"), JSON.stringify(bundle.facts));
  writeFileSync(
    join(ws.bundle, "pre-departure.json"),
    JSON.stringify(bundle.preDeparture),
  );
  writeFileSync(
    join(ws.bundle, "build-summary.json"),
    JSON.stringify(bundle.summary),
  );
}

const digestOf = (dir) =>
  readdirSync(dir)
    .sort()
    .map(
      (name) =>
        `${name}:${createHash("sha256")
          .update(readFileSync(join(dir, name)))
          .digest("hex")}`,
    )
    .join("|");

async function runVerb(
  ws,
  verb,
  { options = {}, make = createRestoredSandbox } = {},
) {
  const clock = createFakeClock();
  const sandbox = make({ clock, options });
  const out = [];
  const err = [];
  const code = await main(
    [verb, ...(verb === "observe" ? [ws.bundle] : [ws.bundle, ws.receipts])],
    {
      env: { INCOMING_ACCESS_PATH: ws.accessPath },
      fetchImpl: sandbox.fetch,
      clock,
      readPlcToken: readPlcTokenFake,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  );
  return { code, out, err, sandbox, clock };
}

test("a leg reads the bundle without changing it and writes its rows and receipt", async () => {
  const ws = workspace();
  try {
    const clock = createFakeClock();
    writeBundle(ws, makeBundle(createRestoredSandbox({ clock })));
    const before = digestOf(ws.bundle);
    const { code, out, err } = await runVerb(ws, "A");
    assert.equal(code, 0, err.join("\n"));
    assert.equal(digestOf(ws.bundle), before);
    const rows = JSON.parse(
      readFileSync(join(ws.receipts, "rows-A.json"), "utf8"),
    );
    assert.equal(rows.group, "A");
    assert.equal(rows.rows.length, groupCells("A").length);
    const receipt = readFileSync(join(ws.receipts, "receipt-A.md"), "utf8");
    for (const statement of RECEIPT_STATEMENTS)
      assert.ok(receipt.includes(statement));
    const text = [...out, ...err, receipt, JSON.stringify(rows)].join("\n");
    for (const secret of [
      PASSWORDS("A").password,
      "rt:A",
      PLC_TOKEN,
      "sig_9f8e7d",
    ])
      assert.equal(text.includes(secret), false, secret);
    assert.ok(
      out.some((line) => /^departure-facts leg=A status=passed /.test(line)),
    );
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("a leg that could not send every cell still writes every cell and exits non-zero", async () => {
  const ws = workspace();
  try {
    const clock = createFakeClock();
    writeBundle(ws, makeBundle(createRestoredSandbox({ clock })));
    const { code, out } = await runVerb(ws, "A", {
      options: { networkDown: ["https://entryway.atmosbox.test"] },
    });
    assert.equal(code, 1);
    const rows = JSON.parse(
      readFileSync(join(ws.receipts, "rows-A.json"), "utf8"),
    ).rows;
    assert.equal(rows.length, groupCells("A").length);
    assert.ok(
      out.some((line) => /^departure-facts leg=A status=failed /.test(line)),
    );
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("a missing or malformed bundle, access file or verb stops with a fixed code and writes nothing", async () => {
  const ws = workspace();
  try {
    const empty = await runVerb(ws, "A");
    assert.equal(empty.code, 2);
    assert.ok(empty.err.some((line) => line === "code=DEPARTURE_FACTS_BUNDLE"));
    assert.deepEqual(readdirSync(ws.receipts), []);
    writeFileSync(
      join(ws.bundle, "sidecar.json"),
      "{not json " + PASSWORDS("A").password,
    );
    const broken = await runVerb(ws, "A");
    assert.equal(broken.code, 2);
    assert.equal(
      broken.err.join("\n").includes(PASSWORDS("A").password),
      false,
    );
    const code = await main(["Z", ws.bundle, ws.receipts], {
      env: { INCOMING_ACCESS_PATH: ws.accessPath },
      stdout() {},
      stderr() {},
    });
    assert.equal(code, 2);
    const noAccess = await main(["A", ws.bundle, ws.receipts], {
      env: {},
      stdout() {},
      stderr() {},
    });
    assert.equal(noAccess, 2);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("CR-12: a bundle whose summary does not say ok or failed is refused before any request", async () => {
  for (const summary of [{}, { departure: "unknown" }, { departure: null }]) {
    const ws = workspace();
    try {
      writeBundle(
        ws,
        makeBundle(createRestoredSandbox({ clock: createFakeClock() }), {
          summary,
        }),
      );
      const result = await runVerb(ws, "X");
      assert.equal(result.code, 2, JSON.stringify(summary));
      assert.deepEqual(result.err, ["code=DEPARTURE_FACTS_BUNDLE"]);
      assert.equal(result.sandbox.requests.length, 0);
      assert.deepEqual(readdirSync(ws.receipts), []);
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  }
});

test("observe reads each account's stage and heads from the restored project", async () => {
  const ws = workspace();
  try {
    const clock = createFakeClock();
    writeBundle(ws, makeBundle(createRestoredSandbox({ clock })));
    const { code } = await runVerb(ws, "observe");
    assert.equal(code, 0);
    const observed = JSON.parse(
      readFileSync(join(ws.bundle, "observed.json"), "utf8"),
    );
    const facts = JSON.parse(
      readFileSync(join(ws.bundle, "facts.json"), "utf8"),
    );
    assert.deepEqual(observed.accountStages, facts.accountStages);
    assert.deepEqual(Object.keys(observed).sort(), ["accountStages", "dids"]);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

async function produceAllReceipts(ws) {
  // The build, in a fresh project, writes its banked rows.
  const buildClock = createFakeClock();
  const buildSandbox = createFreshSandbox({ clock: buildClock });
  await runBuild({
    transport: createTransport({
      fetchImpl: buildSandbox.fetch,
      access: ACCESS,
      clock: buildClock,
      phase: "build",
    }),
    identities: identitiesFor(buildSandbox),
    clock: buildClock,
    readPlcToken: readPlcTokenFake,
    randomSecret: () => "generated-secret",
    bundleDir: join(ws.dir, "build-bundle"),
    receiptsDir: ws.receipts,
    log: () => {},
  });
  const clock = createFakeClock();
  writeBundle(ws, makeBundle(createRestoredSandbox({ clock })));
  for (const leg of ["A", "B", "X"]) {
    const result = await runVerb(ws, leg);
    assert.equal(result.code, 0, result.err.join("\n"));
  }
}

test("a failed build departure goes through leg X: F4 (i) and F6 on C are probed, every other cell is not probed", async () => {
  const ws = workspace();
  try {
    const buildClock = createFakeClock();
    const buildSandbox = createFreshSandbox({
      clock: buildClock,
      options: { submitRefused: ["B"] },
    });
    await assert.rejects(
      runBuild({
        transport: createTransport({
          fetchImpl: buildSandbox.fetch,
          access: ACCESS,
          clock: buildClock,
          phase: "build",
        }),
        identities: identitiesFor(buildSandbox),
        clock: buildClock,
        readPlcToken: readPlcTokenFake,
        randomSecret: () => "generated-secret",
        bundleDir: ws.bundle,
        receiptsDir: ws.receipts,
        log: () => {},
      }),
      { name: "BuildDepartureFailedError" },
    );
    const result = await runVerb(ws, "X", {
      make: ({ clock: c, options }) =>
        createRestoredSandbox({ clock: c, options }),
    });
    // A failed departure is a finding: the run exits non-zero.
    assert.equal(result.code, 1, result.err.join("\n"));
    const rows = ["X", "A", "B"].flatMap(
      (group) =>
        JSON.parse(
          readFileSync(join(ws.receipts, `rows-${group}.json`), "utf8"),
        ).rows,
    );
    const probed = rows.filter((row) => row.outcome !== NOT_PROBED);
    assert.ok(probed.length > 0);
    for (const row of probed)
      assert.ok(
        (row.fact === "F4-i" && row.account === "F4i") ||
          (row.fact === "F6" && row.account === "C"),
        `${row.fact} ${row.account}`,
      );
    assert.ok(probed.some((row) => row.fact === "F4-i"));
    assert.ok(probed.some((row) => row.fact === "F6" && row.account === "C"));
    // Nothing is omitted: the merge (with the banked build rows) covers the matrix.
    const merged = mergeReceipts({ receiptsDir: ws.receipts });
    assert.equal(merged.rows.length, PROBE_MATRIX.length);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("the merge covers the matrix exactly once and writes the receipt with the step and differences tables", async () => {
  const ws = workspace();
  try {
    await produceAllReceipts(ws);
    const merged = mergeReceipts({ receiptsDir: ws.receipts });
    assert.equal(merged.rows.length, PROBE_MATRIX.length);
    const receipt = readFileSync(join(ws.receipts, "receipt.md"), "utf8");
    for (const statement of RECEIPT_STATEMENTS)
      assert.ok(receipt.includes(statement));
    for (const step of STEP_TABLE)
      assert.ok(receipt.includes(step.id), step.id);
    for (const difference of DIFFERENCES)
      assert.ok(receipt.includes(difference.text), difference.id);
    // O and O+ are shown as separate grants, each with its exact scope.
    assert.ok(receipt.includes(MIGRATION_SCOPE));
    assert.ok(receipt.includes(O_PLUS_SCOPE));
    assert.match(receipt, /spaces-scope-granted/);
    // Around-probe reads of B and the expendable account's store changes.
    assert.match(receipt, /## Around-probe reads of B/);
    assert.match(receipt, /rev/);
    for (const secret of [
      PASSWORDS("B").password,
      "rt:",
      "generated-secret",
      PLC_TOKEN,
    ])
      assert.equal(receipt.includes(secret), false, secret);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("a missing leg, a repeated row or a stray row refuses the merge by count and writes no receipt", async () => {
  const ws = workspace();
  try {
    await produceAllReceipts(ws);
    const path = join(ws.receipts, "rows-B.json");
    const original = readFileSync(path, "utf8");
    rmSync(path);
    assert.throws(
      () => mergeReceipts({ receiptsDir: ws.receipts }),
      /group B missing/,
    );
    const parsed = JSON.parse(original);
    parsed.rows.push(parsed.rows[0]);
    writeFileSync(path, JSON.stringify(parsed));
    assert.throws(
      () => mergeReceipts({ receiptsDir: ws.receipts }),
      /repeated row/,
    );
    assert.equal(readdirSync(ws.receipts).includes("receipt.md"), false);
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

test("B6 the spare's merge refuses unless the build rows match the seal, and then still covers the matrix exactly once", async () => {
  const ws = workspace();
  try {
    await produceAllReceipts(ws);
    const rowsDigest = `sha256:${createHash("sha256")
      .update(readFileSync(join(ws.receipts, "rows-build.json")))
      .digest("hex")}`;
    const seal = (rowsBuild) => {
      const path = join(ws.dir, "seal.json");
      writeFileSync(path, JSON.stringify({ rowsBuild }));
      return path;
    };
    assert.throws(
      () =>
        mergeReceipts({
          receiptsDir: ws.receipts,
          sealPath: seal(`sha256:${"0".repeat(64)}`),
        }),
      /DEPARTURE_FACTS_RECEIPT_SEAL/,
    );
    assert.equal(readdirSync(ws.receipts).includes("receipt.md"), false);
    const merged = mergeReceipts({
      receiptsDir: ws.receipts,
      sealPath: seal(rowsDigest),
    });
    assert.equal(merged.rows.length, PROBE_MATRIX.length);
    rmSync(join(ws.receipts, "rows-A.json"));
    assert.throws(
      () =>
        mergeReceipts({ receiptsDir: ws.receipts, sealPath: seal(rowsDigest) }),
      /group A missing/,
    );
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
});

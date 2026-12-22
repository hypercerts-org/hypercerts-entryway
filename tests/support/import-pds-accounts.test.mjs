import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  computeManifestDigest,
  expectedAppPasswordSalt,
} from "../../scripts/export-pds-accounts.mjs";
import {
  buildCommandKey,
  buildCompleteCommandKey,
  chunkImportAccounts,
  parseImportArgs,
  parseRetryAfterMs,
  projectImportAccount,
  runImport,
  validateManifestPayload,
} from "../../scripts/import-pds-accounts.mjs";

const IMPORT_SCRIPT = resolve("scripts/import-pds-accounts.mjs");
const CREATED_AT = "2026-01-15T12:00:00.000Z";
const CONFIRMED_AT = "2026-01-15T12:05:00.000Z";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function makePlcDid(index) {
  let n = index;
  let suffix = "";
  for (let i = 0; i < 24; i += 1) {
    suffix = BASE32_ALPHABET[n % 32] + suffix;
    n = Math.floor(n / 32);
  }
  return `did:plc:${suffix}`;
}

function makeAccounts(count) {
  return Array.from({ length: count }, (_, idx) => ({
    did: makePlcDid(idx),
    handle: `user${idx}.example.test`,
    email: `user${idx}@example.test`,
    emailConfirmedAt: idx % 2 === 0 ? CONFIRMED_AT : null,
    status: idx === 3 ? "deactivated" : "active",
    createdAt: CREATED_AT,
  }));
}

function makeScryptHash(seed, saltOverride) {
  const salt =
    saltOverride ??
    createHash("sha256")
      .update(seed, "utf8")
      .digest()
      .subarray(0, 16)
      .toString("hex");
  const digestA = createHash("sha256")
    .update(`${seed}:a`, "utf8")
    .digest("hex");
  const digestB = createHash("sha256")
    .update(`${seed}:b`, "utf8")
    .digest("hex");
  return `${salt}:${digestA}${digestB}`;
}

function makeAppPasswords(did, count) {
  const salt = expectedAppPasswordSalt(did);
  return Array.from({ length: count }, (_, idx) => ({
    name: `app-${String(idx).padStart(2, "0")}`,
    passwordScrypt: makeScryptHash(`${did}:app:${idx}`, salt),
    createdAt: CREATED_AT,
    privileged: idx % 2 === 1,
  }));
}

function writeManifestFile(dir, name, accounts, digestOverride) {
  const filePath = join(dir, name);
  const manifestDigest = digestOverride ?? computeManifestDigest(accounts);
  writeFileSync(
    filePath,
    JSON.stringify({
      manifestVersion: 1,
      serviceDid: "did:web:pds.example.test",
      publicUrl: "https://pds.example.test",
      manifestDigest,
      accounts,
    }),
    "utf8",
  );
  return { filePath, manifestDigest };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function startMockEntryway(handler) {
  const server = http.createServer(handler);
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function runNodeCli(args, env = process.env) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

test("commandKey and completeCommandKey stay <= 128 chars even with max-length hostId", () => {
  const digest = "a".repeat(64);
  const shortKey = buildCommandKey("host-1", 2, digest);
  assert.equal(shortKey, `pds-import:host-1:2:${"a".repeat(16)}`);
  assert.equal(buildCompleteCommandKey(shortKey), `${shortKey}:complete`);

  const longHostId = "h".repeat(128);
  const boundedKey = buildCommandKey(longHostId, 99, digest);
  assert.ok(boundedKey.length <= 128);
  assert.equal(boundedKey, buildCommandKey(longHostId, 99, digest));

  const maxExplicitKey = "k".repeat(128);
  assert.equal(
    buildCommandKey("host-1", 1, digest, maxExplicitKey),
    maxExplicitKey,
  );
  const completeFromMax = buildCompleteCommandKey(maxExplicitKey);
  assert.ok(completeFromMax.length <= 128);
  assert.equal(completeFromMax, buildCompleteCommandKey(maxExplicitKey));

  assert.throws(() => buildCommandKey("host-1", 1, digest, "k".repeat(129)));
});

test("parseRetryAfterMs clamps seconds 1..60, handles HTTP-dates, and defaults to 1000ms", () => {
  assert.equal(parseRetryAfterMs(null), 1000);
  assert.equal(parseRetryAfterMs("invalid"), 1000);
  assert.equal(parseRetryAfterMs("0"), 1000);
  assert.equal(parseRetryAfterMs("7"), 7000);
  assert.equal(parseRetryAfterMs("180"), 60_000);

  const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const fiveSecondsLater = new Date(nowMs + 5000).toUTCString();
  assert.equal(parseRetryAfterMs(fiveSecondsLater, nowMs), 5000);
  const pastDate = new Date(nowMs - 5000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, nowMs), 1000);
});

test("chunkImportAccounts splits by batchSize and 56kb byte limit and rejects oversized single items", () => {
  const accounts = makeAccounts(5);
  const byCount = chunkImportAccounts({
    hostId: "host-1",
    importId: "11111111-1111-4111-8111-111111111111",
    dryRun: false,
    accounts,
    batchSize: 2,
  });
  assert.deepEqual(
    byCount.map((c) => c.length),
    [2, 2, 1],
  );

  const largeAccounts = Array.from({ length: 4 }, (_, idx) => ({
    did: accounts[idx].did,
    handle: `${"a".repeat(200)}.${idx}.example.test`,
    email: `${"e".repeat(20000)}-${idx}@example.test`,
    emailConfirmedAt: CONFIRMED_AT,
    status: "active",
    createdAt: CREATED_AT,
  }));
  const byBytes = chunkImportAccounts({
    hostId: "host-1",
    importId: "11111111-1111-4111-8111-111111111111",
    dryRun: false,
    accounts: largeAccounts,
    batchSize: 50,
  });
  assert.equal(byBytes.length, 2);
  for (const chunk of byBytes) {
    const bytes = Buffer.byteLength(
      JSON.stringify({
        hostId: "host-1",
        importId: "11111111-1111-4111-8111-111111111111",
        dryRun: false,
        accounts: chunk,
      }),
      "utf8",
    );
    assert.ok(bytes <= 56 * 1024);
  }

  const oversized = [
    {
      ...accounts[0],
      handle: `${"x".repeat(56 * 1024)}.example.test`,
    },
  ];
  assert.throws(() =>
    chunkImportAccounts({
      hostId: "host-1",
      importId: "11111111-1111-4111-8111-111111111111",
      dryRun: false,
      accounts: oversized,
      batchSize: 50,
    }),
  );

  const accountsWith50Apps = makeAccounts(10).map((acc, idx) => ({
    ...acc,
    passwordScrypt: makeScryptHash(`main-50-${idx}`),
    appPasswords: makeAppPasswords(acc.did, 50),
  }));
  const appChunks = chunkImportAccounts({
    hostId: "host-1",
    importId: "11111111-1111-4111-8111-111111111111",
    dryRun: false,
    accounts: accountsWith50Apps,
    batchSize: 50,
  });
  assert.ok(appChunks.length > 1);
  assert.equal(
    appChunks.reduce((sum, chunk) => sum + chunk.length, 0),
    10,
  );
  for (const chunk of appChunks) {
    const bytes = Buffer.byteLength(
      JSON.stringify({
        hostId: "host-1",
        importId: "11111111-1111-4111-8111-111111111111",
        dryRun: false,
        accounts: chunk,
      }),
      "utf8",
    );
    assert.ok(bytes <= 56 * 1024);
  }
});

test("CLI refuses manifest digest mismatch and zero-account manifests before any HTTP calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-refuse-test-"));
  let requestsSeen = 0;
  const server = await startMockEntryway((_req, res) => {
    requestsSeen += 1;
    res.writeHead(500);
    res.end();
  });

  try {
    const accounts = makeAccounts(2);
    const { filePath: badDigestFile } = writeManifestFile(
      dir,
      "bad-digest.json",
      accounts,
      "0".repeat(64),
    );
    const badRes = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        badDigestFile,
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-secret-password" },
    );
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr, /Manifest digest mismatch/);
    assert.equal(requestsSeen, 0);

    const { filePath: emptyFile } = writeManifestFile(dir, "empty.json", []);
    const emptyRes = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        emptyFile,
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-secret-password" },
    );
    assert.notEqual(emptyRes.status, 0);
    assert.match(emptyRes.stderr, /0 accounts/);
    assert.equal(requestsSeen, 0);

    const legacyBadSecret = "DO-NOT-SEND-IN-PHASE-3";
    const badPasswordAccounts = accounts.map((acc) => ({
      ...acc,
      passwordScrypt: legacyBadSecret,
    }));
    const { filePath: badPwFile } = writeManifestFile(
      dir,
      "bad-password.json",
      badPasswordAccounts,
      computeManifestDigest(accounts),
    );
    const badPwRes = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        badPwFile,
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-secret-password" },
    );
    assert.notEqual(badPwRes.status, 0);
    assert.match(badPwRes.stderr, /Invalid passwordScrypt hash/);
    assert.equal(badPwRes.stderr.includes(legacyBadSecret), false);
    assert.equal(requestsSeen, 0);

    const wrongSaltHash = makeScryptHash(
      "wrong-salt-app",
      expectedAppPasswordSalt(accounts[1].did),
    );
    const wrongSaltAccounts = [
      {
        ...accounts[0],
        appPasswords: [
          {
            name: "cli",
            passwordScrypt: wrongSaltHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      },
      accounts[1],
    ];
    const { filePath: wrongSaltFile } = writeManifestFile(
      dir,
      "wrong-salt-app.json",
      wrongSaltAccounts,
      computeManifestDigest(accounts),
    );
    const wrongSaltRes = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        wrongSaltFile,
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-secret-password" },
    );
    assert.notEqual(wrongSaltRes.status, 0);
    assert.match(wrongSaltRes.stderr, /Invalid appPasswords passwordScrypt/);
    assert.equal(wrongSaltRes.stderr.includes(wrongSaltHash), false);
    assert.equal(requestsSeen, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("projectImportAccount validates optional credentials, enforces bounds, and strips extra fields", () => {
  const [base, other] = makeAccounts(2);
  const validMainHash = makeScryptHash("valid-main");
  const validApps = makeAppPasswords(base.did, 2).map((app) => ({
    ...app,
    name: `  ${app.name}  `,
    extraAppField: "strip-me",
  }));

  const projected = projectImportAccount({
    ...base,
    passwordScrypt: validMainHash,
    appPasswords: validApps,
    extraField: "ignored",
  });
  assert.equal(projected.passwordScrypt, validMainHash);
  assert.equal("extraField" in projected, false);
  assert.deepEqual(
    projected.appPasswords,
    validApps.map(({ extraAppField: _ignored, name, ...rest }) => ({
      name: name.trim(),
      ...rest,
    })),
  );

  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        passwordScrypt: "DO-NOT-SEND-IN-PHASE-3",
      }),
    (err) =>
      err instanceof Error &&
      /Invalid passwordScrypt hash/.test(err.message) &&
      !err.message.includes("DO-NOT-SEND-IN-PHASE-3"),
  );

  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: makeAppPasswords(base.did, 51),
      }),
    /Invalid appPasswords list/,
  );

  const validApp = makeAppPasswords(base.did, 1)[0];
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [validApp, { ...validApp, name: `  ${validApp.name}  ` }],
      }),
    /Duplicate app password name/,
  );
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [{ ...validApp, name: "bad\nname" }],
      }),
    /Invalid app password name/,
  );
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [{ ...validApp, name: "a".repeat(65) }],
      }),
    /Invalid app password name/,
  );
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [{ ...validApp, privileged: 1 }],
      }),
    /privileged/,
  );
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [{ ...validApp, createdAt: "not-a-date" }],
      }),
    /createdAt/,
  );

  const wrongSaltHash = makeScryptHash(
    "other-did",
    expectedAppPasswordSalt(other.did),
  );
  assert.throws(
    () =>
      projectImportAccount({
        ...base,
        appPasswords: [{ ...validApp, passwordScrypt: wrongSaltHash }],
      }),
    (err) =>
      err instanceof Error &&
      /Invalid appPasswords passwordScrypt/.test(err.message) &&
      !err.message.includes(wrongSaltHash),
  );
});

test("CLI executes chunked live import, strips unknown fields, forwards optional credentials and trustUnconfirmedEmails, and prints safe stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-live-test-"));
  const accounts = makeAccounts(5);
  accounts[1] = { ...accounts[1], takenDown: true };
  const withCredentialsAndExtras = accounts.map((acc, idx) => ({
    ...acc,
    passwordScrypt: makeScryptHash(`main-${idx}`),
    ...(idx % 2 === 0
      ? {
          appPasswords: makeAppPasswords(acc.did, 2).map((app) => ({
            ...app,
            extraAppField: "ignored",
          })),
        }
      : {}),
    extraField: "ignored",
  }));
  const expectedDigest = computeManifestDigest(accounts);
  const { filePath } = writeManifestFile(
    dir,
    "export.json",
    withCredentialsAndExtras,
    expectedDigest,
  );

  const calls = [];
  const server = await startMockEntryway(async (req, res) => {
    const body = await readJsonBody(req);
    calls.push({
      url: req.url,
      auth: req.headers.authorization,
      body,
    });
    if (req.url === "/xrpc/org.hypercerts.entryway.admin.startPdsImport") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "22222222-2222-4222-8222-222222222222",
          state: "open",
        }),
      );
      return;
    }
    if (
      req.url === "/xrpc/org.hypercerts.entryway.admin.importPdsAccountBatch"
    ) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          dryRun: body.dryRun,
          verified: true,
          mismatches: [],
          importedCount: body.accounts.length,
          results: body.accounts.map((item, index) => ({
            index,
            did: item.did,
            outcome: "imported",
            emailConfirmed: item.emailConfirmedAt !== null,
            browserBound: true,
            errorCode: null,
          })),
        }),
      );
      return;
    }
    if (req.url === "/xrpc/org.hypercerts.entryway.admin.completePdsImport") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: body.importId,
          state: "completed",
          importedCount: 5,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const result = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "3",
        "--file",
        filePath,
        "--admin-password-env",
        "CUSTOM_ENTRYWAY_PW",
        "--batch-size",
        "2",
        "--trust-unconfirmed-emails",
      ],
      { ...process.env, CUSTOM_ENTRYWAY_PW: "super-secret-admin-pw" },
    );

    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.deepEqual(summary, {
      hostId: "host-1",
      revision: 3,
      importId: "22222222-2222-4222-8222-222222222222",
      dryRun: false,
      batches: 3,
      importedCount: 5,
      verified: true,
      state: "completed",
    });
    assert.equal(result.stdout.includes("@example.test"), false);
    assert.equal(result.stdout.includes(".example.test"), false);
    assert.equal(result.stdout.includes("super-secret-admin-pw"), false);
    assert.equal(
      result.stdout.includes(withCredentialsAndExtras[0].passwordScrypt),
      false,
    );
    assert.equal(
      result.stdout.includes(
        withCredentialsAndExtras[0].appPasswords[0].passwordScrypt,
      ),
      false,
    );

    assert.equal(calls.length, 5);
    assert.equal(
      calls[0].auth,
      `Basic ${Buffer.from("admin:super-secret-admin-pw").toString("base64")}`,
    );
    assert.deepEqual(calls[0].body, {
      hostId: "host-1",
      revision: 3,
      exportDigest: expectedDigest,
      expectedAccountCount: 5,
      trustUnconfirmedEmails: true,
      commandKey: `pds-import:host-1:3:${expectedDigest.slice(0, 16)}`,
    });

    const sentBatches = calls.slice(1, 4).map((c) => c.body.accounts);
    assert.deepEqual(
      sentBatches.map((b) => b.length),
      [2, 2, 1],
    );
    const forwardedByDid = new Map(
      sentBatches.flat().map((item) => [item.did, item]),
    );
    for (const [idx, source] of withCredentialsAndExtras.entries()) {
      const forwarded = forwardedByDid.get(source.did);
      assert.ok(forwarded);
      assert.equal("extraField" in forwarded, false);
      assert.equal(forwarded.passwordScrypt, source.passwordScrypt);
      if (idx === 1) assert.equal(forwarded.takenDown, true);
      else assert.equal("takenDown" in forwarded, false);
      if (idx % 2 === 0) {
        assert.deepEqual(
          forwarded.appPasswords,
          makeAppPasswords(source.did, 2),
        );
      } else {
        assert.equal("appPasswords" in forwarded, false);
      }
    }
    assert.deepEqual(calls[4].body, {
      hostId: "host-1",
      importId: "22222222-2222-4222-8222-222222222222",
      commandKey: `pds-import:host-1:3:${expectedDigest.slice(0, 16)}:complete`,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("dry-run skips completePdsImport on success and exits non-zero on verification or conflict failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-dryrun-test-"));
  const accounts = makeAccounts(2);
  const { filePath } = writeManifestFile(dir, "export.json", accounts);

  let mode = "clean";
  const calledPaths = [];
  const server = await startMockEntryway(async (req, res) => {
    calledPaths.push(req.url);
    const body = await readJsonBody(req);
    if (req.url === "/xrpc/org.hypercerts.entryway.admin.startPdsImport") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "33333333-3333-4333-8333-333333333333",
          state: "open",
        }),
      );
      return;
    }
    if (
      req.url === "/xrpc/org.hypercerts.entryway.admin.importPdsAccountBatch"
    ) {
      assert.equal(body.dryRun, true);
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "clean") {
        res.end(
          JSON.stringify({
            dryRun: true,
            verified: true,
            mismatches: [],
            importedCount: 0,
            results: accounts.map((a, index) => ({
              index,
              did: a.did,
              outcome: "imported",
              emailConfirmed: a.emailConfirmedAt !== null,
              browserBound: true,
              errorCode: null,
            })),
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            dryRun: true,
            verified: false,
            mismatches: [{ did: accounts[0].did, code: "PdsEmailMismatch" }],
            importedCount: 0,
            results: [],
          }),
        );
      }
      return;
    }
    res.writeHead(500);
    res.end();
  });

  try {
    const clean = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        filePath,
        "--dry-run",
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-password" },
    );
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(
      calledPaths.includes(
        "/xrpc/org.hypercerts.entryway.admin.completePdsImport",
      ),
      false,
    );
    const cleanSummary = JSON.parse(clean.stdout);
    assert.equal(cleanSummary.dryRun, true);
    assert.equal(cleanSummary.verified, true);
    assert.equal(cleanSummary.importedCount, 0);

    mode = "mismatch";
    const failed = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        filePath,
        "--dry-run",
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-password" },
    );
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /PdsEmailMismatch/);
    assert.equal(failed.stderr.includes("@example.test"), false);
    assert.equal(
      calledPaths.includes(
        "/xrpc/org.hypercerts.entryway.admin.completePdsImport",
      ),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("429 Retry-After retries work on startPdsImport, importPdsAccountBatch, and completePdsImport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-retry-test-"));
  try {
    const accounts = makeAccounts(2);
    const { filePath } = writeManifestFile(dir, "export.json", accounts);
    const attempts = new Map();
    const sleptMs = [];

    const result = await runImport({
      entrywayUrl: "https://entryway.example.test",
      hostId: "host-1",
      revision: 1,
      filePath,
      adminPassword: "admin-password",
      sleepImpl: async (ms) => {
        sleptMs.push(ms);
      },
      fetchImpl: async (url) => {
        const pathname = new URL(url).pathname;
        const count = (attempts.get(pathname) ?? 0) + 1;
        attempts.set(pathname, count);
        if (count === 1) {
          return new Response(
            JSON.stringify({
              error: "RateLimitExceeded",
              message: "Slow down",
            }),
            {
              status: 429,
              headers: {
                "retry-after": pathname.endsWith("startPdsImport") ? "2" : "",
              },
            },
          );
        }
        if (pathname.endsWith("startPdsImport")) {
          return new Response(
            JSON.stringify({
              id: "44444444-4444-4444-8444-444444444444",
              state: "open",
            }),
            { status: 200 },
          );
        }
        if (pathname.endsWith("importPdsAccountBatch")) {
          return new Response(
            JSON.stringify({
              dryRun: false,
              verified: true,
              mismatches: [],
              importedCount: 2,
              results: [],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: "44444444-4444-4444-8444-444444444444",
            state: "completed",
            importedCount: 2,
          }),
          { status: 200 },
        );
      },
    });

    assert.equal(result.state, "completed");
    assert.deepEqual(sleptMs, [2000, 1000, 1000]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("409 conflict exits non-zero without calling completePdsImport or leaking emails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-409-test-"));
  const accounts = makeAccounts(1);
  const { filePath } = writeManifestFile(dir, "export.json", accounts);
  let completeCalled = false;

  const server = await startMockEntryway(async (req, res) => {
    if (req.url === "/xrpc/org.hypercerts.entryway.admin.startPdsImport") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "55555555-5555-4555-8555-555555555555",
          state: "open",
        }),
      );
      return;
    }
    if (
      req.url === "/xrpc/org.hypercerts.entryway.admin.importPdsAccountBatch"
    ) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "PdsImportBatchConflict",
          message:
            "One or more accounts in the batch conflict with existing authority records",
          conflicts: [
            {
              did: accounts[0].did,
              code: "EmailNotAvailable",
              email: accounts[0].email,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/xrpc/org.hypercerts.entryway.admin.completePdsImport") {
      completeCalled = true;
    }
    res.writeHead(500);
    res.end();
  });

  try {
    const res = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        filePath,
      ],
      { ...process.env, ADMIN_PASSWORD: "admin-password" },
    );

    assert.notEqual(res.status, 0);
    assert.equal(completeCalled, false);
    assert.equal(res.stderr.includes("@example.test"), false);
    const parsedErr = JSON.parse(res.stderr);
    assert.equal(parsedErr.status, 409);
    assert.equal(parsedErr.error, "PdsImportBatchConflict");
    assert.deepEqual(parsedErr.conflicts, [
      { did: accounts[0].did, code: "EmailNotAvailable" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("parseImportArgs validates required flags, bounds, and boolean flags", () => {
  assert.throws(() => parseImportArgs(["--host-id", "host-1"]));
  assert.throws(() =>
    parseImportArgs([
      "--entryway-url",
      "https://entryway.test",
      "--host-id",
      "host-1",
      "--revision",
      "1",
      "--file",
      "export.json",
      "--batch-size",
      "51",
    ]),
  );
  const parsed = parseImportArgs([
    "--entryway-url=https://entryway.test",
    "--host-id",
    "host-1",
    "--revision",
    "2",
    "--file",
    "export.json",
    "--dry-run",
    "--trust-unconfirmed-emails",
  ]);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.trustUnconfirmedEmails, true);
  assert.equal(parsed.batchSize, 50);
  assert.equal(parsed.revision, 2);
});

test("validateManifestPayload rejects missing or unknown manifest versions", () => {
  const accounts = makeAccounts(1);
  const manifestDigest = computeManifestDigest(accounts);
  const make = (extra) =>
    JSON.stringify({ manifestDigest, accounts, ...extra });
  assert.equal(
    validateManifestPayload(make({ manifestVersion: 1 })).accounts.length,
    1,
  );
  for (const extra of [{}, { manifestVersion: 2 }, { manifestVersion: "1" }]) {
    assert.throws(
      () => validateManifestPayload(make(extra)),
      /Unsupported export manifestVersion/,
    );
  }
});

test("the takenDown mark is a manifest field the importer accepts only as true", () => {
  const [plain, marked] = makeAccounts(2);
  const accounts = [plain, { ...marked, takenDown: true }];
  const manifest = (list, digest) =>
    JSON.stringify({
      manifestVersion: 1,
      manifestDigest: digest ?? computeManifestDigest(list),
      accounts: list,
    });

  const parsed = validateManifestPayload(manifest(accounts));
  assert.equal("takenDown" in parsed.accounts[0], false);
  assert.equal(parsed.accounts[1].takenDown, true);
  assert.equal(
    projectImportAccount({ ...marked, takenDown: true }).takenDown,
    true,
  );
  assert.equal("takenDown" in projectImportAccount(marked), false);

  // The mark is covered by the digest, so it cannot be added or dropped.
  assert.throws(
    () =>
      validateManifestPayload(
        manifest(accounts, computeManifestDigest([plain, marked])),
      ),
    /Manifest digest mismatch/,
  );
  for (const takenDown of [false, "true", 1, null]) {
    const list = [plain, { ...marked, takenDown }];
    assert.throws(
      () => validateManifestPayload(manifest(list)),
      /invalid account record/,
      String(takenDown),
    );
  }
});

function startImportRoutes({ batchFailures = 0, startState = "open" } = {}) {
  const calls = [];
  let failuresLeft = batchFailures;
  return {
    calls,
    handler: async (req, res) => {
      const body = await readJsonBody(req);
      const method = req.url.split(".").pop();
      calls.push({ method, body });
      if (method === "startPdsImport") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "33333333-3333-4333-8333-333333333333",
            state: startState,
            importedCount: 3,
          }),
        );
      } else if (method === "importPdsAccountBatch") {
        if (
          calls.filter((c) => c.method === method).length === 2 &&
          failuresLeft > 0
        ) {
          failuresLeft -= 1;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Boom", message: "boom" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            verified: true,
            mismatches: [],
            importedCount: body.accounts.length,
            results: [],
          }),
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: body.importId,
            state: "completed",
            importedCount: 3,
          }),
        );
      }
    },
  };
}

test("re-running after a partial import resumes the same session and completes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-resume-test-"));
  const { filePath } = writeManifestFile(dir, "export.json", makeAccounts(3));
  const routes = startImportRoutes({ batchFailures: 1 });
  const server = await startMockEntryway(routes.handler);
  const args = [
    IMPORT_SCRIPT,
    "--entryway-url",
    server.url,
    "--host-id",
    "host-1",
    "--revision",
    "1",
    "--file",
    filePath,
    "--batch-size",
    "1",
  ];
  const env = { ...process.env, ADMIN_PASSWORD: "pw" };
  try {
    const first = await runNodeCli(args, env);
    assert.notEqual(first.status, 0);
    assert.equal(
      routes.calls.some((c) => c.method === "completePdsImport"),
      false,
    );
    const keys = routes.calls
      .filter((c) => c.method === "startPdsImport")
      .map((c) => c.body.commandKey);

    const second = await runNodeCli(args, env);
    assert.equal(second.status, 0, second.stderr);
    const starts = routes.calls.filter((c) => c.method === "startPdsImport");
    assert.equal(starts.length, 2);
    assert.equal(starts[1].body.commandKey, keys[0]);
    assert.equal(
      routes.calls.filter((c) => c.method === "completePdsImport").length,
      1,
    );
    assert.equal(JSON.parse(second.stdout).state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("re-running after completion reports success without sending batches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "import-rerun-test-"));
  const { filePath } = writeManifestFile(dir, "export.json", makeAccounts(3));
  const routes = startImportRoutes({ startState: "completed" });
  const server = await startMockEntryway(routes.handler);
  try {
    const result = await runNodeCli(
      [
        IMPORT_SCRIPT,
        "--entryway-url",
        server.url,
        "--host-id",
        "host-1",
        "--revision",
        "1",
        "--file",
        filePath,
      ],
      { ...process.env, ADMIN_PASSWORD: "pw" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      routes.calls.map((c) => c.method),
      ["startPdsImport"],
    );
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.state, "completed");
    assert.equal(summary.alreadyCompleted, true);
    assert.equal(summary.batches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

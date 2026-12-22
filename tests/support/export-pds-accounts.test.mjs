import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  canonicalJson,
  computeManifestDigest,
  expectedAppPasswordSalt,
  exportAccountsFromPdsHttp,
  exportAccountsFromSqlite,
  isValidImportDid,
  MANIFEST_FORMAT_VERSION,
  normalizeEmail,
  parseExportArgs,
  writeExportFileAtomic,
} from "../../scripts/export-pds-accounts.mjs";

const EXPORT_SCRIPT = resolve("scripts/export-pds-accounts.mjs");
const DID_ALICE = "did:plc:abcdefghijklmnopqrstuvwx";
const DID_BOB_1 = "did:plc:bcdefghijklmnopqrstuvwxy";
const DID_BOB_2 = "did:plc:cdefghijklmnopqrstuvwxyz";
const DID_CAROL = "did:plc:defghijklmnopqrstuvwxyza";
const DID_DAVE = "did:plc:efghijklmnopqrstuvwxyzab";
const DID_TAKEDOWN = "did:plc:fghijklmnopqrstuvwxyzabc";
const DID_DELETING = "did:plc:ghijklmnopqrstuvwxyzabcd";
const DID_INVALID_EMAIL = "did:plc:hijklmnopqrstuvwxyzabcde";
const DID_INVALID_HANDLE = "did:plc:ijklmnopqrstuvwxyzabcdef";
const DID_KEY_UNSUPPORTED =
  "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const DID_WEB_VALID = "did:web:pds.example.test";
const CREATED_AT = "2026-01-15T12:00:00.000Z";
const CONFIRMED_AT = "2026-01-15T12:05:00.000Z";
const DEACTIVATED_AT = "2026-02-01T00:00:00.000Z";

function createStockPdsSqlite(dbPath, rows) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE account (
      did TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      passwordScrypt TEXT NOT NULL,
      emailConfirmedAt TEXT,
      invitesDisabled INTEGER
    );
    CREATE TABLE actor (
      did TEXT PRIMARY KEY,
      handle TEXT,
      createdAt TEXT NOT NULL,
      takedownRef TEXT,
      deactivatedAt TEXT,
      deleteAfter TEXT
    );
  `);
  const insertAccount = db.prepare(
    "INSERT INTO account (did, email, passwordScrypt, emailConfirmedAt, invitesDisabled) VALUES (?, ?, ?, ?, 0)",
  );
  const insertActor = db.prepare(
    "INSERT INTO actor (did, handle, createdAt, takedownRef, deactivatedAt, deleteAfter) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insertAccount.run(
      row.did,
      row.email,
      row.passwordScrypt ?? "SCRYPT-DO-NOT-EXPORT",
      row.emailConfirmedAt ?? null,
    );
    insertActor.run(
      row.did,
      row.handle,
      row.createdAt ?? CREATED_AT,
      row.takedownRef ?? null,
      row.deactivatedAt ?? null,
      row.deleteAfter ?? null,
    );
  }
  db.close();
}

async function startMockServer(handler) {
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

/** Reads a file through one descriptor so mode and content describe the same file. */
function readPrivateFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return {
      mode: fstatSync(fd).mode & 0o777,
      text: readFileSync(fd, "utf8"),
    };
  } finally {
    closeSync(fd);
  }
}

test("canonicalJson and computeManifestDigest sort keys and ignore extra Plan 004 fields", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: null } }),
    '{"a":{"c":null,"d":2},"b":1}',
  );
  assert.throws(() => canonicalJson(undefined), TypeError);
  assert.throws(() => canonicalJson(1n), TypeError);

  const baseAccounts = [
    {
      did: DID_ALICE,
      handle: "alice.example.test",
      email: "alice@example.test",
      emailConfirmedAt: CONFIRMED_AT,
      status: "active",
      createdAt: CREATED_AT,
    },
  ];
  const withCredentialFields = [
    {
      ...baseAccounts[0],
      passwordScrypt: "00112233:44556677",
      appPasswords: [{ name: "cli", passwordScrypt: "aa:bb" }],
    },
  ];
  const digestA = computeManifestDigest(baseAccounts);
  const digestB = computeManifestDigest(withCredentialFields);
  assert.match(digestA, /^[0-9a-f]{64}$/);
  assert.equal(digestA, digestB);
});

test("normalizeEmail and isValidImportDid match Entryway rules", () => {
  assert.equal(normalizeEmail("  Alice@Example.Test "), "alice@example.test");
  assert.throws(() => normalizeEmail("not-an-email"));
  assert.throws(() => normalizeEmail(`${"a".repeat(250)}@b.test`));

  assert.equal(isValidImportDid(DID_ALICE), true);
  assert.equal(isValidImportDid(DID_WEB_VALID), true);
  assert.equal(isValidImportDid("did:web:example.test:users:alice"), true);
  assert.equal(isValidImportDid(DID_KEY_UNSUPPORTED), false);
  assert.equal(isValidImportDid("did:plc:TOOSHORT"), false);
  assert.equal(isValidImportDid("did:web:user:pass@example.test"), false);
  assert.equal(isValidImportDid("did:web:example.test:.."), false);
});

test("SQLite export includes every account state, including taken-down and pending-deletion, without secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-sqlite-test-"));
  try {
    const sqlitePath = join(dir, "account.sqlite");
    const outPath = join(dir, "nested", "export.json");
    createStockPdsSqlite(sqlitePath, [
      {
        did: DID_DAVE,
        handle: "Dave.Example.Test",
        email: "Dave-Unconfirmed@Example.Test",
        emailConfirmedAt: null,
      },
      {
        did: DID_ALICE,
        handle: "alice.example.test",
        email: "alice@example.test",
        emailConfirmedAt: CONFIRMED_AT,
      },
      {
        did: DID_BOB_2,
        handle: "bob2.example.test",
        email: "bob@example.test",
        emailConfirmedAt: CONFIRMED_AT,
      },
      {
        did: DID_BOB_1,
        handle: "bob1.example.test",
        email: "  BOB@Example.Test ",
        emailConfirmedAt: CONFIRMED_AT,
      },
      {
        did: DID_CAROL,
        handle: "carol.example.test",
        email: "carol@example.test",
        emailConfirmedAt: CONFIRMED_AT,
        deactivatedAt: DEACTIVATED_AT,
      },
      {
        did: DID_TAKEDOWN,
        handle: "takendown.example.test",
        email: "takendown@example.test",
        emailConfirmedAt: CONFIRMED_AT,
        takedownRef: "td-123",
      },
      {
        did: DID_DELETING,
        handle: "deleting.example.test",
        email: "deleting@example.test",
        emailConfirmedAt: CONFIRMED_AT,
        deactivatedAt: DEACTIVATED_AT,
        deleteAfter: "2026-12-31T00:00:00.000Z",
      },
    ]);

    const result = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      outPath,
    ]);

    assert.equal(result.status, 0, result.stderr);
    const stdoutSummary = JSON.parse(result.stdout);
    assert.equal(stdoutSummary.serviceDid, DID_WEB_VALID);
    assert.equal(stdoutSummary.publicUrl, "https://pds.example.test");
    assert.deepEqual(stdoutSummary.summary, {
      total: 7,
      active: 5,
      deactivated: 2,
      takenDown: 1,
      confirmed: 6,
      unconfirmed: 1,
    });

    assert.equal(result.stdout.includes("SCRYPT-DO-NOT-EXPORT"), false);
    assert.equal(result.stdout.includes("@example.test"), false);
    assert.equal(result.stdout.includes("alice.example.test"), false);

    const { mode: fileMode, text: rawFile } = readPrivateFile(outPath);
    assert.equal(fileMode, 0o600);

    assert.equal(rawFile.includes("SCRYPT-DO-NOT-EXPORT"), false);
    assert.equal(rawFile.includes("passwordScrypt"), false);

    const exported = JSON.parse(rawFile);
    assert.equal(exported.manifestDigest, stdoutSummary.manifestDigest);
    assert.equal(
      exported.manifestDigest,
      computeManifestDigest(exported.accounts),
    );
    assert.deepEqual(
      exported.accounts.map((a) => a.did),
      [
        DID_ALICE,
        DID_BOB_1,
        DID_BOB_2,
        DID_CAROL,
        DID_DAVE,
        DID_TAKEDOWN,
        DID_DELETING,
      ].sort(),
    );
    assert.deepEqual(Object.keys(exported.accounts[0]).sort(), [
      "createdAt",
      "did",
      "email",
      "emailConfirmedAt",
      "handle",
      "status",
    ]);
    const dave = exported.accounts.find((a) => a.did === DID_DAVE);
    assert.equal(dave.email, "dave-unconfirmed@example.test");
    assert.equal(dave.handle, "dave.example.test");
    assert.equal(dave.emailConfirmedAt, null);
    assert.equal(dave.status, "active");

    const carol = exported.accounts.find((a) => a.did === DID_CAROL);
    assert.equal(carol.status, "deactivated");

    // Only the taken-down account carries the mark, and the reference stays out.
    const marked = exported.accounts.filter((a) => "takenDown" in a);
    assert.deepEqual(
      marked.map((a) => [a.did, a.takenDown]),
      [[DID_TAKEDOWN, true]],
    );
    assert.equal(rawFile.includes("td-123"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite export refuses to drop an account Entryway cannot store and names it without its values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-unexportable-"));
  try {
    const sqlitePath = join(dir, "account.sqlite");
    const outPath = join(dir, "export.json");
    createStockPdsSqlite(sqlitePath, [
      {
        did: DID_ALICE,
        handle: "alice.example.test",
        email: "alice@example.test",
        emailConfirmedAt: CONFIRMED_AT,
      },
      {
        did: DID_INVALID_EMAIL,
        handle: "badmail.example.test",
        email: "not-an-email",
        emailConfirmedAt: CONFIRMED_AT,
      },
      {
        did: DID_INVALID_HANDLE,
        handle: "handle.invalid",
        email: "badhandle@example.test",
        emailConfirmedAt: "",
      },
    ]);

    const result = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      outPath,
    ]);

    assert.equal(result.status, 1);
    const { message } = JSON.parse(result.stderr);
    assert.ok(message.includes(`${DID_INVALID_EMAIL} (email)`));
    assert.ok(
      message.includes(`${DID_INVALID_HANDLE} (handle, emailConfirmedAt)`),
    );
    assert.equal(message.includes("@"), false);
    assert.equal(message.includes(DID_ALICE), false);
    assert.equal(existsSync(outPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite export fails cleanly when database file does not exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "export-missing-db-"));
  try {
    assert.throws(() =>
      exportAccountsFromSqlite({
        sqlitePath: join(dir, "missing.sqlite"),
        serviceDid: DID_WEB_VALID,
        publicUrl: "https://pds.example.test",
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test("HTTP --pds-url export paginates listRepos, chunks getAccountInfos by 100, and keeps taken-down accounts", async () => {
  const totalAccounts = 105;
  const generatedDids = Array.from({ length: totalAccounts }, (_, i) =>
    makePlcDid(i),
  );
  const getAccountInfoBatchSizes = [];
  const authHeaders = [];

  const server = await startMockServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname === "/xrpc/com.atproto.server.describeServer") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ did: DID_WEB_VALID }));
      return;
    }
    if (reqUrl.pathname === "/xrpc/com.atproto.sync.listRepos") {
      const cursor = reqUrl.searchParams.get("cursor");
      if (!cursor) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            cursor: "page-2",
            repos: [
              ...generatedDids
                .slice(0, 60)
                .map((did) => ({ did, active: true })),
              { did: DID_TAKEDOWN, active: false, status: "takendown" },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          repos: [
            // Duplicate DID from page 1 should be deduplicated
            { did: generatedDids[0], active: true },
            ...generatedDids.slice(60).map((did) => ({ did, active: true })),
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/xrpc/com.atproto.admin.getAccountInfos") {
      authHeaders.push(req.headers.authorization);
      const dids = reqUrl.searchParams.getAll("dids");
      getAccountInfoBatchSizes.push(dids.length);
      const infos = dids.map((did, idx) => ({
        did,
        handle: `user-${did.slice(-6)}.example.test`,
        email: `user-${did.slice(-6)}@example.test`,
        emailConfirmedAt: idx % 2 === 0 ? CONFIRMED_AT : null,
        indexedAt: CREATED_AT,
        deactivatedAt: idx === 0 ? DEACTIVATED_AT : null,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ infos }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const dir = mkdtempSync(join(tmpdir(), "export-http-test-"));
  try {
    const outPath = join(dir, "http-export.json");
    const result = await runNodeCli(
      [
        EXPORT_SCRIPT,
        "--pds-url",
        server.url,
        "--admin-password-env",
        "TEST_PDS_ADMIN_PW",
        "--public-url",
        "https://pds.example.test",
        "--out",
        outPath,
      ],
      { ...process.env, TEST_PDS_ADMIN_PW: "pds-secret-pw" },
    );
    assert.equal(result.status, 0, result.stderr);
    const stdoutSummary = JSON.parse(result.stdout);
    assert.equal(stdoutSummary.serviceDid, DID_WEB_VALID);
    assert.equal(stdoutSummary.publicUrl, "https://pds.example.test");
    assert.equal(
      JSON.parse(readFileSync(outPath, "utf8")).manifestVersion,
      MANIFEST_FORMAT_VERSION,
    );
    assert.deepEqual(getAccountInfoBatchSizes, [100, 6]);
    assert.equal(
      authHeaders[0],
      `Basic ${Buffer.from("admin:pds-secret-pw").toString("base64")}`,
    );
    assert.equal(stdoutSummary.summary.total, 106);
    assert.equal(stdoutSummary.summary.takenDown, 1);
    // Only the repo listRepos reports as takendown carries the mark.
    const accounts = JSON.parse(readFileSync(outPath, "utf8")).accounts;
    assert.deepEqual(
      accounts.filter((account) => account.takenDown).map(({ did }) => did),
      [DID_TAKEDOWN],
    );
    assert.equal(
      accounts.filter((account) => "takenDown" in account).length,
      1,
    );
    assert.equal(readPrivateFile(outPath).mode, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("HTTP export fails on a repeated cursor, a missing repos array or a repository without a DID", async () => {
  const exportWith = (listing) =>
    exportAccountsFromPdsHttp({
      pdsUrl: "https://pds-internal.example.test",
      adminPassword: "pw",
      serviceDid: DID_WEB_VALID,
      publicUrl: "https://public.example.test",
      fetchImpl: async (url) =>
        new URL(url).pathname === "/xrpc/com.atproto.sync.listRepos"
          ? Response.json(listing)
          : Response.json({ infos: [] }),
    });
  await assert.rejects(
    exportWith({ cursor: "same-cursor", repos: [{ did: DID_ALICE }] }),
    /repeated a cursor/,
  );
  await assert.rejects(exportWith({}), /no repos array/);
  await assert.rejects(exportWith({ repos: "nope" }), /no repos array/);
  await assert.rejects(
    exportWith({ repos: [{ did: DID_ALICE }, { active: true }] }),
    /without a DID/,
  );
});

test("HTTP export fails when a listed repository has no account info", async () => {
  await assert.rejects(
    exportAccountsFromPdsHttp({
      pdsUrl: "https://pds-internal.example.test",
      adminPassword: "pw",
      serviceDid: DID_WEB_VALID,
      publicUrl: "https://public.example.test",
      fetchImpl: async (url) =>
        new URL(url).pathname === "/xrpc/com.atproto.sync.listRepos"
          ? Response.json({ repos: [{ did: DID_ALICE, active: true }] })
          : Response.json({ infos: [] }),
    }),
    new RegExp(`${DID_ALICE} \\(no account info\\)`),
  );
});

test("parseExportArgs and writeExportFileAtomic enforce required flags and mode 0600", () => {
  assert.throws(() => parseExportArgs(["--out", "a.json"]));
  assert.throws(() =>
    parseExportArgs([
      "--sqlite",
      "a.db",
      "--pds-url",
      "https://x",
      "--out",
      "a.json",
    ]),
  );
  assert.throws(() => parseExportArgs(["--sqlite", "a.db", "--out", "a.json"]));
  assert.throws(
    () => parseExportArgs(["--pds-url", "https://x", "--out", "a.json"]),
    /requires --public-url/,
  );
  assert.throws(() =>
    parseExportArgs([
      "--sqlite",
      "a.db",
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.test",
      "--admin-password-env",
      "BAD",
      "--out",
      "a.json",
    ]),
  );

  const dir = mkdtempSync(join(tmpdir(), "atomic-write-test-"));
  try {
    const outPath = join(dir, "out.json");
    writeExportFileAtomic(outPath, { ok: true });
    assert.equal(readPrivateFile(outPath).mode, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

function createStockPdsSqliteWithAppPasswords(dbPath, rows, appRows) {
  createStockPdsSqlite(dbPath, rows);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE app_password (
      did TEXT NOT NULL,
      name TEXT NOT NULL,
      passwordScrypt TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      privileged INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (did, name)
    );
  `);
  const insertApp = db.prepare(
    "INSERT INTO app_password (did, name, passwordScrypt, createdAt, privileged) VALUES (?, ?, ?, ?, ?)",
  );
  for (const app of appRows) {
    insertApp.run(
      app.did,
      app.name,
      app.passwordScrypt,
      app.createdAt,
      app.privileged,
    );
  }
  db.close();
}

test("SQLite export supports --include-passwords and --include-app-passwords with 0/1 privileged mapping, 0600, stderr warning, identical manifestDigest, and zero stdout leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-credentials-test-"));
  try {
    const sqlitePath = join(dir, "account.sqlite");
    const aliceMainHash = makeScryptHash("alice-main");
    const bobMainHash = makeScryptHash("bob-main");
    const aliceAppSalt = expectedAppPasswordSalt(DID_ALICE);
    const aliceCliHash = makeScryptHash("alice-cli", aliceAppSalt);
    const aliceBotHash = makeScryptHash("alice-bot", aliceAppSalt);

    createStockPdsSqliteWithAppPasswords(
      sqlitePath,
      [
        {
          did: DID_ALICE,
          handle: "alice.example.test",
          email: "alice@example.test",
          emailConfirmedAt: CONFIRMED_AT,
          passwordScrypt: aliceMainHash,
        },
        {
          did: DID_BOB_1,
          handle: "bob.example.test",
          email: "bob@example.test",
          emailConfirmedAt: null,
          passwordScrypt: bobMainHash,
        },
      ],
      [
        {
          did: DID_ALICE,
          name: "  cli-app  ",
          passwordScrypt: aliceCliHash,
          createdAt: "2026-01-16T00:00:00.000Z",
          privileged: 1,
        },
        {
          did: DID_ALICE,
          name: "bot-app",
          passwordScrypt: aliceBotHash,
          createdAt: "2026-01-15T13:00:00.000Z",
          privileged: 0,
        },
      ],
    );

    const metadataOut = join(dir, "meta.json");
    const metaRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      metadataOut,
    ]);
    assert.equal(metaRes.status, 0, metaRes.stderr);
    assert.equal(metaRes.stderr, "");
    const metaExport = JSON.parse(readFileSync(metadataOut, "utf8"));

    const passwordsOut = join(dir, "passwords.json");
    const pwRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      passwordsOut,
      "--include-passwords",
    ]);
    assert.equal(pwRes.status, 0, pwRes.stderr);
    assert.match(pwRes.stderr, /0600/);
    assert.match(pwRes.stderr, /password hashes/i);
    assert.match(pwRes.stderr, /delete/i);
    const passwordsFile = readPrivateFile(passwordsOut);
    assert.equal(passwordsFile.mode, 0o600);
    assert.equal(pwRes.stdout.includes(aliceMainHash), false);
    assert.equal(pwRes.stdout.includes(bobMainHash), false);
    assert.equal(pwRes.stdout.includes("@example.test"), false);
    const pwExport = JSON.parse(passwordsFile.text);
    assert.equal(pwExport.manifestDigest, metaExport.manifestDigest);
    assert.equal(pwExport.accounts[0].passwordScrypt, aliceMainHash);
    assert.equal(pwExport.accounts[0].appPasswords, undefined);
    assert.equal(pwExport.accounts[1].passwordScrypt, bobMainHash);

    const appsOut = join(dir, "apps.json");
    const appRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      appsOut,
      "--include-app-passwords",
    ]);
    assert.equal(appRes.status, 0, appRes.stderr);
    assert.match(appRes.stderr, /0600/);
    const appsFile = readPrivateFile(appsOut);
    assert.equal(appsFile.mode, 0o600);
    assert.equal(appRes.stdout.includes(aliceCliHash), false);
    assert.equal(appRes.stdout.includes(aliceBotHash), false);
    assert.equal(appRes.stdout.includes("@example.test"), false);
    const appsExport = JSON.parse(appsFile.text);
    assert.equal(appsExport.manifestDigest, metaExport.manifestDigest);
    assert.equal(appsExport.accounts[0].passwordScrypt, undefined);
    assert.deepEqual(appsExport.accounts[0].appPasswords, [
      {
        name: "bot-app",
        passwordScrypt: aliceBotHash,
        createdAt: "2026-01-15T13:00:00.000Z",
        privileged: false,
      },
      {
        name: "cli-app",
        passwordScrypt: aliceCliHash,
        createdAt: "2026-01-16T00:00:00.000Z",
        privileged: true,
      },
    ]);
    assert.equal(appsExport.accounts[1].appPasswords, undefined);

    const bothOut = join(dir, "both.json");
    const bothRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      sqlitePath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      bothOut,
      "--include-passwords",
      "--include-app-passwords",
    ]);
    assert.equal(bothRes.status, 0, bothRes.stderr);
    assert.match(bothRes.stderr, /0600/);
    const bothFile = readPrivateFile(bothOut);
    assert.equal(bothFile.mode, 0o600);
    assert.equal(bothRes.stdout.includes(aliceMainHash), false);
    assert.equal(bothRes.stdout.includes(aliceCliHash), false);
    const bothExport = JSON.parse(bothFile.text);
    assert.equal(bothExport.manifestDigest, metaExport.manifestDigest);
    assert.equal(bothExport.accounts[0].passwordScrypt, aliceMainHash);
    assert.equal(bothExport.accounts[0].appPasswords.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseExportArgs and CLI refuse --include-passwords and --include-app-passwords with --pds-url", async () => {
  assert.throws(
    () =>
      parseExportArgs([
        "--pds-url",
        "https://pds.example.test",
        "--out",
        "a.json",
        "--include-passwords",
      ]),
    /--sqlite mode/,
  );
  assert.throws(
    () =>
      parseExportArgs([
        "--pds-url",
        "https://pds.example.test",
        "--out",
        "a.json",
        "--include-app-passwords",
      ]),
    /--sqlite mode/,
  );

  const parsed = parseExportArgs([
    "--sqlite",
    "a.db",
    "--service-did",
    DID_WEB_VALID,
    "--public-url",
    "https://pds.example.test",
    "--out",
    "a.json",
    "--include-passwords",
    "--include-app-passwords",
  ]);
  assert.equal(parsed.includePasswords, true);
  assert.equal(parsed.includeAppPasswords, true);

  const cliRes = await runNodeCli(
    [
      EXPORT_SCRIPT,
      "--pds-url",
      "https://pds.example.test",
      "--out",
      "a.json",
      "--include-passwords",
    ],
    { ...process.env, PDS_ADMIN_PASSWORD: "secret" },
  );
  assert.notEqual(cliRes.status, 0);
  assert.match(cliRes.stderr, /--sqlite mode/);
});

test("SQLite credential export rejects malformed hashes, wrong-salt app passwords, and invalid metadata without leaking hashes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-bad-creds-test-"));
  try {
    const malformedMainPath = join(dir, "bad-main.sqlite");
    const secretBadMain = "MALFORMED-MAIN-SECRET-HASH";
    createStockPdsSqlite(malformedMainPath, [
      {
        did: DID_ALICE,
        handle: "alice.example.test",
        email: "alice@example.test",
        emailConfirmedAt: CONFIRMED_AT,
        passwordScrypt: secretBadMain,
      },
    ]);
    const badMainRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      malformedMainPath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      join(dir, "out1.json"),
      "--include-passwords",
    ]);
    assert.notEqual(badMainRes.status, 0);
    assert.equal(badMainRes.stderr.includes(secretBadMain), false);
    assert.equal(badMainRes.stderr.includes("alice@example.test"), false);
    assert.equal(badMainRes.stdout, "");

    const wrongSaltPath = join(dir, "wrong-salt.sqlite");
    const wrongSaltHash = makeScryptHash(
      "alice-app",
      expectedAppPasswordSalt(DID_BOB_1),
    );
    createStockPdsSqliteWithAppPasswords(
      wrongSaltPath,
      [
        {
          did: DID_ALICE,
          handle: "alice.example.test",
          email: "alice@example.test",
          emailConfirmedAt: CONFIRMED_AT,
          passwordScrypt: makeScryptHash("alice-main"),
        },
      ],
      [
        {
          did: DID_ALICE,
          name: "cli",
          passwordScrypt: wrongSaltHash,
          createdAt: CREATED_AT,
          privileged: 0,
        },
      ],
    );
    const wrongSaltRes = await runNodeCli([
      EXPORT_SCRIPT,
      "--sqlite",
      wrongSaltPath,
      "--service-did",
      DID_WEB_VALID,
      "--public-url",
      "https://pds.example.test",
      "--out",
      join(dir, "out2.json"),
      "--include-app-passwords",
    ]);
    assert.notEqual(wrongSaltRes.status, 0);
    assert.equal(wrongSaltRes.stderr.includes(wrongSaltHash), false);
    assert.equal(wrongSaltRes.stderr.includes("alice@example.test"), false);

    const dupNamePath = join(dir, "dup-name.sqlite");
    const aliceSalt = expectedAppPasswordSalt(DID_ALICE);
    createStockPdsSqliteWithAppPasswords(
      dupNamePath,
      [
        {
          did: DID_ALICE,
          handle: "alice.example.test",
          email: "alice@example.test",
          emailConfirmedAt: CONFIRMED_AT,
        },
      ],
      [
        {
          did: DID_ALICE,
          name: "cli",
          passwordScrypt: makeScryptHash("one", aliceSalt),
          createdAt: CREATED_AT,
          privileged: 0,
        },
        {
          did: DID_ALICE,
          name: " cli ",
          passwordScrypt: makeScryptHash("two", aliceSalt),
          createdAt: "2026-01-15T12:01:00.000Z",
          privileged: 1,
        },
      ],
    );
    assert.throws(
      () =>
        exportAccountsFromSqlite({
          sqlitePath: dupNamePath,
          serviceDid: DID_WEB_VALID,
          publicUrl: "https://pds.example.test",
          includeAppPasswords: true,
        }),
      /Duplicate app password name/,
    );

    const ctrlNamePath = join(dir, "ctrl-name.sqlite");
    createStockPdsSqliteWithAppPasswords(
      ctrlNamePath,
      [
        {
          did: DID_ALICE,
          handle: "alice.example.test",
          email: "alice@example.test",
          emailConfirmedAt: CONFIRMED_AT,
        },
      ],
      [
        {
          did: DID_ALICE,
          name: "bad\x7fname",
          passwordScrypt: makeScryptHash("one", aliceSalt),
          createdAt: CREATED_AT,
          privileged: 0,
        },
      ],
    );
    assert.throws(
      () =>
        exportAccountsFromSqlite({
          sqlitePath: ctrlNamePath,
          serviceDid: DID_WEB_VALID,
          publicUrl: "https://pds.example.test",
          includeAppPasswords: true,
        }),
      /Invalid app password name/,
    );

    const badPrivPath = join(dir, "bad-priv.sqlite");
    createStockPdsSqliteWithAppPasswords(
      badPrivPath,
      [
        {
          did: DID_ALICE,
          handle: "alice.example.test",
          email: "alice@example.test",
          emailConfirmedAt: CONFIRMED_AT,
        },
      ],
      [
        {
          did: DID_ALICE,
          name: "cli",
          passwordScrypt: makeScryptHash("one", aliceSalt),
          createdAt: CREATED_AT,
          privileged: 2,
        },
      ],
    );
    assert.throws(
      () =>
        exportAccountsFromSqlite({
          sqlitePath: badPrivPath,
          serviceDid: DID_WEB_VALID,
          publicUrl: "https://pds.example.test",
          includeAppPasswords: true,
        }),
      /privileged/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite credential export refuses accounts Entryway cannot import, with messages that say what to change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-limits-test-"));
  try {
    const salt = expectedAppPasswordSalt(DID_ALICE);
    const account = {
      did: DID_ALICE,
      handle: "alice.example.test",
      email: "alice@example.test",
      emailConfirmedAt: CONFIRMED_AT,
    };
    const appRows = (count) =>
      Array.from({ length: count }, (_, index) => ({
        did: DID_ALICE,
        name: `app-${index}`,
        passwordScrypt: makeScryptHash(`secret-${index}`, salt),
        createdAt: CREATED_AT,
        privileged: 0,
      }));
    const exportFrom = (name, appPasswords) => {
      const sqlitePath = join(dir, name);
      createStockPdsSqliteWithAppPasswords(sqlitePath, [account], appPasswords);
      return () =>
        exportAccountsFromSqlite({
          sqlitePath,
          serviceDid: DID_WEB_VALID,
          publicUrl: "https://pds.example.test",
          includeAppPasswords: true,
        });
    };

    const atLimit = exportFrom("fifty.sqlite", appRows(50))();
    assert.equal(atLimit.accounts[0].appPasswords.length, 50);

    const tooMany = exportFrom("fifty-one.sqlite", appRows(51));
    assert.throws(tooMany, (error) => {
      assert.match(error.message, /has 51 app passwords/);
      assert.match(error.message, /at most 50/);
      assert.match(error.message, /Revoke .* then export again/);
      assert.equal(error.message.includes(salt), false);
      return true;
    });

    const tooLong = exportFrom("long-name.sqlite", [
      { ...appRows(1)[0], name: "n".repeat(65) },
    ]);
    assert.throws(tooLong, (error) => {
      assert.match(error.message, /Invalid app password name/);
      assert.match(error.message, /1 to 64 characters/);
      assert.match(error.message, /Rename or revoke .* then export again/);
      assert.equal(error.message.includes("n".repeat(65)), false);
      return true;
    });

    const collision = exportFrom("collision.sqlite", [
      { ...appRows(2)[0], name: "cli" },
      { ...appRows(2)[1], name: "  cli" },
    ]);
    assert.throws(collision, (error) => {
      assert.match(error.message, /Duplicate app password name/);
      assert.match(error.message, /Rename or revoke one .* then export again/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("takedowns change the digest only when present, and the mark is part of what the digest covers", () => {
  const account = {
    did: DID_ALICE,
    handle: "alice.example.test",
    email: "alice@example.test",
    emailConfirmedAt: CONFIRMED_AT,
    status: "active",
    createdAt: CREATED_AT,
  };
  // An export of a PDS without takedowns is byte-for-byte what it was.
  assert.equal(
    computeManifestDigest([account]),
    createHash("sha256")
      .update(canonicalJson([account]), "utf8")
      .digest("hex"),
  );
  assert.notEqual(
    computeManifestDigest([{ ...account, takenDown: true }]),
    computeManifestDigest([account]),
  );
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { ADMIN_SESSION_COOKIE } from "../../dist/src/features/admin/auth.js";
import { createTargetAccessTokenSigner } from "../../dist/src/pds/access-token.js";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

const LIVE = process.env.SPACES_UPGRADE_DRILL_LIVE === "1";
const PHASE = process.env.SPACES_UPGRADE_DRILL_PHASE ?? "";
const STATE_DIR = process.env.SPACES_UPGRADE_STATE_DIR ?? "";
const DB_PATH = "/entryway-data/account-authority.sqlite";
const REPORT_PATH = "/app/artifacts/spaces-upgrade-drill-report.json";
const HOST = "pds1";
const COUNTERS = [
  "total,storesMigrated,keysPublished,unpublishable",
  "deactivated,failing,sweepFailing",
]
  .join(",")
  .split(",");
const C = fs.constants;
const W_FLAGS = C.O_WRONLY | C.O_CREAT | C.O_TRUNC;

function rwJson(path, val) {
  const flags = (val === undefined ? C.O_RDONLY : W_FLAGS) | C.O_NOFOLLOW;
  const fd = fs.openSync(path, flags, 0o600);
  try {
    assert.ok(fs.fstatSync(fd).isFile(), `Expected file: ${path}`);
    if (val === undefined) return JSON.parse(fs.readFileSync(fd, "utf8"));
    fs.writeFileSync(fd, `${JSON.stringify(val, null, 2)}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

async function withDb(fn) {
  const db = await openDatabase({ backend: "sqlite", path: DB_PATH });
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function xrpc(origin, nsid, headers, body) {
  const isPost = body !== undefined;
  const ct = isPost ? { "content-type": "application/json" } : {};
  const res = await fetch(new URL(`/xrpc/${nsid}`, origin), {
    method: isPost ? "POST" : "GET",
    headers: { ...headers, ...ct },
    body: isPost ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function waitUntil(check, timeoutMs = 60_000, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastError ?? new Error("Timed out waiting for drill condition");
}

async function hostSm(ctx) {
  const nsid = `org.hypercerts.entryway.admin.getPdsHost?hostId=${HOST}`;
  const res = await xrpc(ctx.cfg.issuer, nsid, ctx.adm);
  assert.equal(res.status, 200);
  return res.body?.health?.spacesMigration ?? null;
}

async function adminHtml(ctx, did) {
  const pdsUrl = ctx.cfg.issuer;
  const s = await withDb((db) =>
    createAdminStore(db).createSession({ did, byEntryway: true, pdsUrl }),
  );
  const res = await fetch(new URL(`/admin/pds/${HOST}`, pdsUrl), {
    headers: { cookie: `${ADMIN_SESSION_COOKIE}=${s.id}` },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(res.status, 200);
  return res.text();
}

async function seedOne(ctx, jwtKey, plcKey, idx) {
  const { cfg, pds } = ctx;
  const tag = randomBytes(4).toString("hex");
  const handle = `drill${idx}-${tag}${cfg.handleDomains[0]}`;
  const email = `drill${idx}-${tag}@example.com`;
  const svc = async (lxm) => {
    const o = { iss: cfg.serviceDid, aud: pds.did, lxm, keypair: jwtKey };
    return { authorization: `Bearer ${await createServiceJwt(o)}` };
  };
  const rNsid = "com.atproto.server.reserveSigningKey";
  const r = await xrpc(pds.url, rNsid, await svc(rNsid), {});
  assert.equal(r.status, 200);
  const plcOp = await plc.signOperation(
    {
      type: "plc_operation",
      prev: null,
      rotationKeys: [cfg.plcRecoveryKeyDid, cfg.plcRotationKeyDid],
      verificationMethods: { atproto: r.body.signingKey },
      alsoKnownAs: [`at://${handle}`],
      services: {
        atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: pds.url },
      },
    },
    plcKey,
  );
  const did = await plc.didForCreateOp(plcOp);
  const cNsid = "com.atproto.server.createAccount";
  const c = await xrpc(pds.url, cNsid, await svc(cNsid), {
    did,
    handle,
    plcOp,
  });
  assert.equal(c.status, 200);
  const head = (await ctx.plc.getAuditableLog(did)).at(-1);
  assert.equal(head.operation.verificationMethods.atproto_kem, undefined);
  return { did, handle, email, initialCid: head.cid };
}

async function runSeedDisabled(ctx) {
  const jwtKey = await Secp256k1Keypair.import(
    Buffer.from(ctx.cfg.jwtJwk.d, "base64url"),
  );
  const plcKey = await Secp256k1Keypair.import(ctx.cfg.plcRotationKeyHex);
  const seeded = [
    await seedOne(ctx, jwtKey, plcKey, 1),
    await seedOne(ctx, jwtKey, plcKey, 2),
  ];
  await withDb(async (db) => {
    await db.remove("spaces_kem_migration_state");
    const store = createAccountStorage(db, async () => true);
    const pdsUrl = new URL(ctx.pds.url).toString();
    const base = { pdsId: HOST, pdsUrl, pdsRevision: 1, status: "active" };
    const createdAt = new Date().toISOString();
    for (const acc of seeded) {
      await store.insertAccount({ ...acc, ...base, createdAt });
    }
  });
  const admNsid = "org.hypercerts.entryway.admin.addAdmin";
  const admBody = { did: seeded[0].did };
  assert.equal(
    (await xrpc(ctx.cfg.issuer, admNsid, ctx.adm, admBody)).status,
    200,
  );
  const h = await xrpc(ctx.pds.url, "_health");
  const sm = h.body?.spacesMigration;
  assert.equal(h.status, 200);
  assert.equal(sm?.publisher, "entryway");
  assert.ok(sm.total >= 2 && sm.total - sm.keysPublished >= 2);
  const strip = ({ did, handle, initialCid }) => ({ did, handle, initialCid });
  const accounts = seeded.map(strip);
  rwJson(ctx.statePath, { hostId: HOST, accounts, disabledHealth: sm });
}

async function runObserveEnabled(ctx, state) {
  const sm = await waitUntil(async () => {
    const c = await hostSm(ctx);
    const active = c?.publisher === "entryway" && c.total >= 2;
    return active && c.keysPublished < c.total ? c : null;
  });
  const html = await adminHtml(ctx, state.accounts[0].did);
  assert.ok(html.includes('data-testid="pds-spaces-migration"'));
  assert.ok(html.includes(`Unpublished: ${sm.total - sm.keysPublished}`));
  assert.ok(!html.includes('data-testid="pds-spaces-complete"'));
  rwJson(ctx.statePath, { ...state, enabledHealth: sm });
}

async function checkAccount(ctx, signer, acc) {
  const head = (await ctx.plc.getAuditableLog(acc.did)).at(-1);
  const kem = head.operation.verificationMethods?.atproto_kem;
  if (head.cid === acc.initialCid || !kem?.startsWith("did:key:z")) return null;
  assert.equal(head.operation.prev, acc.initialCid);
  await plc.assureValidSig([ctx.cfg.plcRotationKeyDid], head.operation);
  const auth = { authorization: `Bearer ${await signer.sign(acc.did)}` };
  const nsid = "com.atproto.identity.getRecommendedDidCredentials";
  const creds = await xrpc(ctx.pds.url, nsid, auth);
  assert.equal(creds.status, 200);
  assert.equal(creds.body?.verificationMethods?.atproto_kem, kem);
  return head.cid;
}

async function runDrainAndConverge(ctx, state) {
  const signer = await ctx.makeSigner();
  const drained = await waitUntil(
    async () => {
      const cids = [];
      for (const acc of state.accounts) {
        const cid = await checkAccount(ctx, signer, acc);
        if (!cid) return null;
        cids.push(cid);
      }
      const sm = await hostSm(ctx);
      const ok =
        sm?.publisher === "entryway" &&
        sm.total >= 2 &&
        sm.keysPublished === sm.total &&
        sm.storesMigrated === sm.total &&
        sm.failing === 0 &&
        sm.sweepFailing === 0;
      return ok ? { sm, cids } : null;
    },
    90_000,
    2_000,
  );
  const { sm, cids } = drained;
  rwJson(ctx.statePath, { ...state, drainedHealth: sm, postDrainCids: cids });
}

async function runVerifyComplete(ctx, state) {
  const completeHealth = await waitUntil(async () => {
    const sm = await hostSm(ctx);
    const omitted = COUNTERS.every((k) => sm?.[k] === undefined);
    return sm?.publisher === "entryway" && omitted ? sm : null;
  });
  const did = state.accounts[0].did;
  const html = await adminHtml(ctx, did);
  assert.ok(html.includes('data-testid="pds-spaces-migration"'));
  assert.ok(html.includes('data-testid="pds-spaces-complete"'));
  const head = (await ctx.plc.getAuditableLog(did)).at(-1);
  const vm = { atproto: head.operation.verificationMethods.atproto };
  const uns = { ...head.operation, prev: head.cid, verificationMethods: vm };
  delete uns.sig;
  const plcKey = await Secp256k1Keypair.import(ctx.cfg.plcRotationKeyHex);
  const op = await plc.signOperation(uns, plcKey);
  const tok = await (await ctx.makeSigner()).sign(did);
  const auth = { authorization: `Bearer ${tok}` };
  const sub = "com.atproto.identity.submitPlcOperation";
  const rej = await xrpc(ctx.pds.url, sub, auth, { operation: op });
  assert.equal(rej.status, 400);
  assert.equal(rej.body?.error, "IncorrectKemKey");
  const list = await xrpc(ctx.pds.url, "com.atproto.space.listSpaces", auth);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body?.spaces));
  const { disabledHealth, enabledHealth, drainedHealth } = state;
  const dids = state.accounts.map((a) => a.did);
  const report = { hostId: HOST, dids, disabledHealth, enabledHealth };
  Object.assign(report, { drainedHealth, completeHealth });
  report.incorrectKemKey = { status: rej.status, error: rej.body?.error };
  report.listSpacesStatus = list.status;
  rwJson(REPORT_PATH, report);
}

const PHASES = {
  "seed-disabled": runSeedDisabled,
  "observe-enabled": runObserveEnabled,
  "drain-and-converge": runDrainAndConverge,
  "verify-complete": runVerifyComplete,
};
const run = LIVE ? test : test.skip;
run(
  `spaces upgrade drill (${PHASE || "live"})`,
  { timeout: 120_000 },
  async () => {
    const handler = PHASES[PHASE];
    assert.ok(handler && STATE_DIR, `Invalid phase/state: ${PHASE}`);
    const cfg = await readSandboxConfig();
    const pds = cfg.pds.find((h) => h.id === HOST);
    assert.ok(pds, `Missing ${HOST}`);
    const b64 = Buffer.from(`admin:${cfg.adminPassword}`).toString("base64");
    const makeSigner = () =>
      createTargetAccessTokenSigner({
        privateJwk: cfg.jwtJwk,
        issuer: cfg.serviceDid,
        audience: pds.did,
      });
    const ctx = {
      cfg,
      pds,
      adm: { authorization: `Basic ${b64}` },
      plc: new plc.Client(cfg.plcUrl),
      statePath: join(STATE_DIR, "phase-state.json"),
      makeSigner,
    };
    await handler(
      ctx,
      PHASE === "seed-disabled" ? null : rwJson(ctx.statePath),
    );
  },
);

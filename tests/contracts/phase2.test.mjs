import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  waitForMailpitCode,
  waitForMailpitSubject,
} from "../support/helpers/mailpit.mjs";

const integration = process.env.SERVICE_CONFIG_PATH ? test : test.skip;
let config, db, main, identity, adminAccount;
const password = `spike-${randomBytes(20).toString("hex")}`;
const unique = randomBytes(6).toString("hex");
const sms = (email) => {
  const row = db
    .prepare("SELECT value FROM key_value_state WHERE namespace=? AND key=?")
    .get("sms-outbox", email);
  return row && JSON.parse(row.value);
};
const bearer = (session) => `Bearer ${session.accessJwt}`;
const admin = (pds) =>
  `Basic ${Buffer.from(`admin:${pds?.adminPassword ?? config.adminPassword}`).toString("base64")}`;
async function request(
  origin,
  path,
  {
    body,
    auth,
    status = 200,
    strictJson = false,
    method = body === undefined ? "GET" : "POST",
  } = {},
) {
  const r = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = strictJson
    ? JSON.parse(await r.text())
    : await r.json().catch(() => ({}));
  assert.equal(
    r.status,
    status,
    `${method} ${path}: ${data.error ?? ""} ${data.message ?? ""}`,
  );
  return data;
}
const noInput = new Set([
  "server.refreshSession",
  "server.deleteSession",
  "server.requestEmailConfirmation",
  "server.requestEmailUpdate",
  "server.requestAccountDelete",
  "server.activateAccount",
  "identity.requestPlcOperationSignature",
]);
const call = (name, body, auth, options = {}) =>
  request(options.origin ?? config.issuer, `/xrpc/com.atproto.${name}`, {
    body: noInput.has(name) ? undefined : body,
    auth,
    ...(noInput.has(name) ? { method: "POST" } : {}),
    ...options,
  });
// The root `before` runs once when the contracts process starts, long before
// the late tests; legacy access tokens expire after 300 s
// (src/oauth/legacy-credentials.mjs), so those tests mint their own session.
const freshBearer = async (account) =>
  bearer(
    await call("server.createSession", { identifier: account.did, password }),
  );
async function signup(label, pdsId = "pds1", extra = {}) {
  const email = `api-${unique}-${label}@example.com`;
  const handle = `api-${randomBytes(6).toString("hex")}.entryway.atmosbox.test`;
  const since = Date.now();
  await request(
    config.issuer,
    "/xrpc/org.hypercerts.entryway.signup.requestCode",
    { body: { email } },
  );
  const verificationCode = (
    await waitForMailpitCode({ recipient: email, since })
  ).code;
  const session = await call("server.createAccount", {
    email,
    handle,
    pdsId,
    password,
    verificationCode,
    ...extra,
    ...(extra.verificationPhone
      ? { emailVerificationCode: verificationCode }
      : {}),
  });
  const binding = db
    .prepare("SELECT user_id FROM account_bindings WHERE did=?")
    .get(session.did);
  assert.ok(
    binding?.user_id,
    "verified signup must persist its original Better Auth owner",
  );
  const owner = db
    .prepare('SELECT email,"emailVerified" FROM "user" WHERE id=?')
    .get(binding.user_id);
  assert.equal(owner.email.toLowerCase(), email);
  assert.ok(owner.emailVerified);
  return {
    ...session,
    email,
    handle,
    pds: config.pds.find((p) => p.id === pdsId),
  };
}
before(async () => {
  if (!process.env.SERVICE_CONFIG_PATH) return;
  config = await readSandboxConfig();
  db = new DatabaseSync("/entryway-data/account-authority.sqlite", {
    readOnly: true,
  });
  main = await signup("legacy");
  identity = await signup("identity");
  adminAccount = await signup("admin", "pds2");
});
after(() => db?.close());

integration(
  "invalid signup password is rejected before proof consumption or account provisioning",
  async () => {
    const email = `api-${unique}-password-policy@example.com`;
    const handle = `api-${randomBytes(6).toString("hex")}.entryway.atmosbox.test`;
    const since = Date.now();
    await request(
      config.issuer,
      "/xrpc/org.hypercerts.entryway.signup.requestCode",
      { body: { email } },
    );
    const verificationCode = (
      await waitForMailpitCode({ recipient: email, since })
    ).code;
    const rejected = await call(
      "server.createAccount",
      { email, handle, verificationCode, password: "short" },
      undefined,
      { status: 400 },
    );
    assert.equal(rejected.error, "InvalidPassword");
    assert.equal(
      db.prepare("SELECT did FROM accounts WHERE email=?").get(email),
      undefined,
    );
    const accepted = await call("server.createAccount", {
      email,
      handle,
      verificationCode,
      password,
    });
    assert.ok(accepted.did.startsWith("did:plc:"));
  },
);

integration(
  "verified XRPC signup creates password credentials and legacy sessions on two stock PDSs",
  async () => {
    for (const a of [main, adminAccount]) {
      const session = await call(
        "server.createSession",
        { identifier: a.handle, password },
        undefined,
        { origin: a.pds.url },
      );
      assert.equal(session.did, a.did);
      assert.equal(session.emailConfirmed, true);
      const details = await call(
        "server.getSession",
        undefined,
        bearer(session),
        {
          origin: a.pds.url,
        },
      );
      assert.equal(details.did, a.did);
      const record = await call(
        "repo.createRecord",
        {
          repo: a.did,
          collection: "org.hypercerts.spike.note",
          validate: false,
          record: {
            $type: "org.hypercerts.spike.note",
            text: "Legacy credentials against stock PDS",
          },
        },
        bearer(session),
        { origin: a.pds.url },
      );
      assert.ok(record.uri.startsWith(`at://${a.did}/`));
      await call("server.getSession", undefined, bearer(session), {
        origin: config.pds.find((p) => p.id !== a.pds.id).url,
        status: 400,
      });
    }
  },
);
integration(
  "legacy refresh rotates through PDS and replay revokes its family; logout rejects refresh",
  async () => {
    const session = await call("server.createSession", {
      identifier: main.did,
      password,
    });
    const next = await call(
      "server.refreshSession",
      {},
      `Bearer ${session.refreshJwt}`,
      {
        origin: main.pds.url,
      },
    );
    assert.notEqual(next.refreshJwt, session.refreshJwt);
    await call("server.refreshSession", {}, `Bearer ${session.refreshJwt}`, {
      origin: main.pds.url,
      status: 400,
    });
    await call("server.refreshSession", {}, `Bearer ${next.refreshJwt}`, {
      status: 400,
    });
    const second = await call("server.createSession", {
      identifier: main.email,
      password,
    });
    await call("server.deleteSession", {}, `Bearer ${second.refreshJwt}`, {
      origin: main.pds.url,
    });
    await call("server.refreshSession", {}, `Bearer ${second.refreshJwt}`, {
      status: 400,
    });
  },
);
integration(
  "app-password lifecycle works through stock PDS and cannot escalate to account-password authority",
  async () => {
    const mainAuth = await freshBearer(main);
    const item = await call(
      "server.createAppPassword",
      { name: "phase2-bot", privileged: false },
      mainAuth,
      { origin: main.pds.url },
    );
    assert.match(item.password, /^[a-z]{4}(-[a-z]{4}){3}$/);
    const bot = await call(
      "server.createSession",
      { identifier: main.handle, password: item.password },
      undefined,
      { origin: main.pds.url },
    );
    const listed = await call(
      "server.listAppPasswords",
      undefined,
      bearer(bot),
      {
        origin: main.pds.url,
      },
    );
    assert.ok(
      listed.passwords.some((p) => p.name === item.name && !("password" in p)),
    );
    await call(
      "server.createAppPassword",
      { name: "escalation" },
      bearer(bot),
      {
        origin: main.pds.url,
        status: 400,
      },
    );
    await call(
      "server.createAppPassword",
      { name: "direct-escalation" },
      bearer(bot),
      {
        status: 403,
      },
    );
    // The PDS itself refuses an app password for these three, so a forwarded
    // call is refused at its source too.
    for (const name of [
      "server.requestAccountDelete",
      "server.activateAccount",
      "identity.requestPlcOperationSignature",
    ])
      await call(name, {}, bearer(bot), {
        origin: main.pds.url,
        status: 400,
      });
    await call("server.revokeAppPassword", { name: item.name }, mainAuth, {
      origin: main.pds.url,
    });
    await call("server.refreshSession", {}, `Bearer ${bot.refreshJwt}`, {
      status: 400,
    });
    await call(
      "server.createSession",
      { identifier: main.handle, password: item.password },
      undefined,
      { status: 401 },
    );
  },
);
integration(
  "email change verifies both addresses, preserves DID and invalidates prior credentials",
  async () => {
    const a = await signup("email");
    let since = Date.now();
    await call("server.requestEmailConfirmation", {}, bearer(a), {
      origin: a.pds.url,
    });
    const confirmationToken = (
      await waitForMailpitCode({ recipient: a.email, since })
    ).token;
    assert.ok(confirmationToken);
    await call(
      "server.confirmEmail",
      { email: a.email, token: confirmationToken },
      bearer(a),
      {
        origin: a.pds.url,
      },
    );
    await call(
      "server.confirmEmail",
      { email: a.email, token: confirmationToken },
      bearer(a),
      {
        status: 400,
      },
    );
    since = Date.now();
    const pending = await call("server.requestEmailUpdate", {}, bearer(a), {
      origin: a.pds.url,
    });
    assert.equal(pending.tokenRequired, true);
    const oldToken = (await waitForMailpitCode({ recipient: a.email, since }))
      .token;
    assert.ok(oldToken);
    const nextEmail = `api-${unique}-changed@example.com`;
    since = Date.now();
    await call(
      "server.updateEmail",
      { email: nextEmail, token: oldToken },
      bearer(a),
      {
        origin: a.pds.url,
      },
    );
    const before = await call("server.getSession", undefined, bearer(a), {
      origin: a.pds.url,
    });
    assert.equal(before.email, a.email);
    const newToken = (await waitForMailpitCode({ recipient: nextEmail, since }))
      .token;
    assert.ok(newToken);
    await call(
      "server.confirmEmail",
      { email: nextEmail, token: newToken },
      bearer(a),
      { origin: a.pds.url },
    );
    await call("server.refreshSession", {}, `Bearer ${a.refreshJwt}`, {
      status: 400,
    });
    const fresh = await call("server.createSession", {
      identifier: nextEmail,
      password,
    });
    assert.equal(fresh.did, a.did);
    assert.equal(fresh.email, nextEmail);
    assert.equal(fresh.emailConfirmed, true);
  },
);
integration(
  "password reset is purpose-bound, single use and revokes old sessions",
  async () => {
    const a = await signup("reset");
    const since = Date.now();
    await call("server.requestPasswordReset", { email: a.email }, undefined, {
      origin: a.pds.url,
    });
    const token = (
      await waitForMailpitCode({ recipient: a.email, since, timeoutMs: 45_000 })
    ).token;
    assert.ok(token);
    await call(
      "server.deleteAccount",
      { did: a.did, password, token },
      undefined,
      { status: 400 },
    );
    await call(
      "server.resetPassword",
      { token, password: `${password}-new` },
      undefined,
      {
        origin: a.pds.url,
      },
    );
    await call("server.resetPassword", { token, password }, undefined, {
      status: 400,
    });
    await call("server.refreshSession", {}, `Bearer ${a.refreshJwt}`, {
      status: 400,
    });
    const session = await call("server.createSession", {
      identifier: a.email,
      password: `${password}-new`,
    });
    assert.equal(session.did, a.did);
    await call(
      "server.createAppPassword",
      { name: "stale-after-reset" },
      bearer(a),
      {
        origin: a.pds.url,
        status: 403,
      },
    );
    const replacement = await call(
      "server.createAppPassword",
      { name: "fresh-direct-after-reset" },
      bearer(session),
    );
    assert.equal(replacement.name, "fresh-direct-after-reset");
  },
);
integration(
  "PLC signatures require email proof, verify cryptographically, and submit through stock PDS constraints",
  async () => {
    const identityAuth = await freshBearer(identity);
    const recovery = await Secp256k1Keypair.create();
    const current = await new plc.Client(config.plcUrl).getLastOp(identity.did);
    await call(
      "identity.signPlcOperation",
      {
        rotationKeys: [recovery.did(), ...current.rotationKeys],
        token: "wrong",
      },
      identityAuth,
      { origin: identity.pds.url, status: 400 },
    );
    const firstSince = Date.now();
    await call("identity.requestPlcOperationSignature", {}, identityAuth, {
      origin: identity.pds.url,
    });
    const token = (
      await waitForMailpitCode({ recipient: identity.email, since: firstSince })
    ).code;
    const { operation } = await call(
      "identity.signPlcOperation",
      { rotationKeys: [recovery.did(), ...current.rotationKeys], token },
      identityAuth,
      { origin: identity.pds.url },
    );
    assert.equal(
      await plc.assureValidSig(current.rotationKeys, operation),
      config.plcRotationKeyDid,
    );
    await call("identity.signPlcOperation", { token }, identityAuth, {
      status: 400,
    });
    await call("identity.submitPlcOperation", { operation }, identityAuth);
    const updated = await new plc.Client(config.plcUrl).getLastOp(identity.did);
    assert.deepEqual(updated.rotationKeys, operation.rotationKeys);
    const duplicate = await call(
      "identity.submitPlcOperation",
      { operation },
      identityAuth,
      { status: 400, strictJson: true },
    );
    assert.equal(duplicate.error, "InvalidRequest");
    assert.equal(
      duplicate.message,
      "If-Match does not match the most recent operation",
      "Duplicate must be refused by the directory's stale-predecessor check",
    );
    const secondSince = Date.now();
    await call("identity.requestPlcOperationSignature", {}, identityAuth);
    const migration = await call(
      "identity.signPlcOperation",
      {
        token: (
          await waitForMailpitCode({
            recipient: identity.email,
            since: secondSince,
          })
        ).code,
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: config.pds[1].url,
          },
        },
      },
      identityAuth,
    );
    assert.equal(
      migration.operation.services.atproto_pds.endpoint,
      config.pds[1].url,
    );
    // A hosting PDS must not accept a migration-away operation through its local submit API.
    const rejectedMigration = await call(
      "identity.submitPlcOperation",
      migration,
      identityAuth,
      { status: 400, strictJson: true },
    );
    assert.equal(rejectedMigration.error, "InvalidRequest");
    assert.equal(
      rejectedMigration.message,
      "Incorrect endpoint on atproto_pds service",
    );
    // Both definitively rejected requests preserve the next ordinary action.
    await call(
      "identity.requestPlcOperationSignature",
      undefined,
      identityAuth,
    );
    const afterRejections = await new plc.Client(config.plcUrl).getLastOp(
      identity.did,
    );
    assert.equal(
      JSON.stringify(afterRejections) === JSON.stringify(updated),
      true,
      "Both rejections preserve the published operation",
    );
  },
);
integration(
  "entryway resource-status and reserve-key APIs return actual PDS state",
  async () => {
    const identityAuth = await freshBearer(identity);
    const status = await call(
      "server.checkAccountStatus",
      undefined,
      identityAuth,
    );
    assert.equal(status.validDid, true);
    assert.equal(status.activated, true);
    assert.ok(status.repoBlocks > 0);
    assert.equal(typeof status.repoCommit, "string");
    const key = await call("server.reserveSigningKey", { pdsId: "pds2" });
    assert.ok(key.signingKey.startsWith("did:key:"));
    const rejected = await call(
      "server.reserveSigningKey",
      { pdsId: "untrusted" },
      undefined,
      { status: 409 },
    );
    assert.equal(rejected.error, "AccountUnavailable");
  },
);
integration(
  "admin mail/password/email operations authenticate and respect the selected PDS boundary",
  async () => {
    const deniedPassword = await call(
      "admin.updateAccountPassword",
      { did: adminAccount.did, password },
      admin(config.pds[0]),
      { status: 401 },
    );
    assert.equal(deniedPassword.error, "AuthRequired");
    const deniedForwardedPassword = await call(
      "admin.updateAccountPassword",
      { did: adminAccount.did, password: `${password}-admin` },
      admin(adminAccount.pds),
      { origin: adminAccount.pds.url, status: 401 },
    );
    assert.equal(deniedForwardedPassword.error, "AuthRequired");
    await call(
      "admin.updateAccountPassword",
      { did: adminAccount.did, password: `${password}-admin` },
      admin(),
    );
    const session = await call("server.createSession", {
      identifier: adminAccount.handle,
      password: `${password}-admin`,
    });
    assert.equal(session.did, adminAccount.did);
    const adminMailSince = Date.now();
    const deniedMail = await call(
      "admin.sendEmail",
      {
        recipientDid: adminAccount.did,
        senderDid: config.serviceDid,
        subject: "Denied fixture",
        content: "A denied local mail delivery test",
      },
      admin(config.pds[0]),
      { status: 401 },
    );
    assert.equal(deniedMail.error, "AuthRequired");
    await assert.rejects(
      waitForMailpitSubject({
        recipient: adminAccount.email,
        since: adminMailSince,
        subject: "Denied fixture",
        timeoutMs: 2_000,
      }),
      /Timed out/,
    );
    const result = await call(
      "admin.sendEmail",
      {
        recipientDid: adminAccount.did,
        senderDid: config.serviceDid,
        subject: "Spike fixture",
        content: "A local mail delivery test",
      },
      admin(adminAccount.pds),
      { origin: adminAccount.pds.url },
    );
    assert.equal(result.sent, true);
    const message = await waitForMailpitSubject({
      recipient: adminAccount.email,
      since: adminMailSince,
      subject: "Spike fixture",
    });
    assert.equal(message.Text.includes("A local mail delivery test"), true);
    const newEmail = `api-${unique}-admin-new@example.com`;
    const deniedForwardedEmail = await call(
      "admin.updateAccountEmail",
      { account: adminAccount.did, email: newEmail },
      admin(adminAccount.pds),
      { origin: adminAccount.pds.url, status: 401 },
    );
    assert.equal(deniedForwardedEmail.error, "AuthRequired");
    await call(
      "admin.updateAccountEmail",
      { account: adminAccount.did, email: newEmail },
      admin(),
    );
    const row = JSON.parse(
      db.prepare("SELECT data FROM accounts WHERE did=?").get(adminAccount.did)
        .data,
    );
    assert.equal(row.email, newEmail);
    assert.equal(row.emailVerified, false);
    await call("server.refreshSession", {}, `Bearer ${session.refreshJwt}`, {
      status: 400,
    });
  },
);
integration(
  "invite allocation/redemption, signup queue, phone proofs and scope references persist",
  async () => {
    const mainAuth = await freshBearer(main);
    const { code } = await call(
      "server.createInviteCode",
      { useCount: 1, forAccount: main.did },
      admin(),
    );
    const own = await call(
      "server.getAccountInviteCodes",
      undefined,
      mainAuth,
      {
        origin: main.pds.url,
      },
    );
    assert.ok(own.codes.some((c) => c.code === code && c.available === 1));
    const phone = "+12025550123";
    await call("temp.requestPhoneVerification", { phoneNumber: phone });
    const invited = await signup("invited", "pds1", {
      inviteCode: code,
      verificationPhone: phone,
      verificationCode: sms(phone).otp,
    });
    const used = await call(
      "server.getAccountInviteCodes",
      undefined,
      mainAuth,
    );
    assert.equal(
      used.codes.find((c) => c.code === code).uses[0].usedBy,
      invited.did,
    );
    const queue = await call(
      "temp.checkSignupQueue",
      undefined,
      bearer(invited),
      {
        origin: invited.pds.url,
      },
    );
    assert.equal(queue.activated, true);
    const { ref } = await request(
      config.issuer,
      "/xrpc/org.hypercerts.entryway.admin.registerScopeReference",
      {
        body: { scope: "atproto repo:org.hypercerts.spike.note?action=create" },
        auth: admin(),
      },
    );
    assert.ok(ref.startsWith("ref:b"));
    const expanded = await request(
      config.issuer,
      `/xrpc/com.atproto.temp.dereferenceScope?scope=${encodeURIComponent(ref)}`,
    );
    assert.equal(
      expanded.scope,
      "atproto repo:org.hypercerts.spike.note?action=create",
    );
    await request(
      config.issuer,
      "/xrpc/com.atproto.temp.dereferenceScope?scope=ref:missing",
      {
        status: 400,
      },
    );
  },
);
integration(
  "standard deactivation, reactivation and challenge-confirmed deletion call stock PDS admin lifecycle",
  async () => {
    const a = await signup("lifecycle");
    // Neither Entryway nor a PDS in front of it schedules a deletion for a
    // token; the account stays active and no date is saved.
    const deleteAfter = new Date(Date.now() + 7 * 86_400_000).toISOString();
    for (const origin of [config.issuer, a.pds.url]) {
      const refused = await call(
        "server.deactivateAccount",
        { deleteAfter },
        bearer(a),
        { origin, status: 400 },
      );
      assert.equal(refused.error, "InvalidRequest");
      if (origin === config.issuer)
        assert.ok(refused.message.includes(new URL("/account", origin).href));
    }
    const stored = JSON.parse(
      db.prepare("SELECT data FROM accounts WHERE did=?").get(a.did).data,
    );
    assert.equal(stored.status, "active");
    assert.equal(stored.deleteAfter, undefined);
    await call("server.deactivateAccount", {}, bearer(a), {
      origin: a.pds.url,
    });
    const deactivated = await call("server.createSession", {
      identifier: a.email,
      password,
    });
    assert.equal(deactivated.active, false);
    const activated = async () =>
      (
        await call(
          "server.checkAccountStatus",
          undefined,
          bearer(deactivated),
          { origin: a.pds.url },
        )
      ).activated;
    assert.equal(await activated(), false);
    await call("server.activateAccount", {}, bearer(deactivated), {
      origin: a.pds.url,
    });
    assert.equal(await activated(), true);
    const since = Date.now();
    await call("server.requestAccountDelete", {}, bearer(deactivated), {
      origin: a.pds.url,
    });
    const token = (await waitForMailpitCode({ recipient: a.email, since }))
      .token;
    assert.ok(token);
    await call(
      "server.deleteAccount",
      { did: a.did, token, password: "wrong-password" },
      undefined,
      { status: 403 },
    );
    await call(
      "server.deleteAccount",
      { did: a.did, token, password },
      undefined,
      {
        origin: a.pds.url,
      },
    );
    const row = JSON.parse(
      db.prepare("SELECT data FROM accounts WHERE did=?").get(a.did).data,
    );
    assert.equal(row.status, "deleted");
    await call(
      "server.createSession",
      { identifier: a.email, password },
      undefined,
      {
        status: 403,
      },
    );
  },
);

integration(
  "an operator deletes an account at Entryway and the stock PDS follows",
  async () => {
    const a = await signup("operator-delete");
    const plcClient = new plc.Client(config.plcUrl);
    const before = await plcClient.getLastOp(a.did);
    // Only Entryway's own administrator credential may delete.
    await call("admin.deleteAccount", { did: a.did }, admin(a.pds), {
      status: 401,
    });
    await call("admin.deleteAccount", { did: a.did }, admin());
    await call("admin.deleteAccount", { did: a.did }, admin());
    const info = await request(
      a.pds.url,
      `/xrpc/com.atproto.admin.getAccountInfo?did=${encodeURIComponent(a.did)}`,
      { auth: admin(a.pds), status: 400 },
    );
    assert.equal(info.error, "NotFound");
    await request(
      a.pds.url,
      `/xrpc/com.atproto.sync.getRepoStatus?did=${encodeURIComponent(a.did)}`,
      { status: 400 },
    );
    await call(
      "server.createSession",
      { identifier: a.email, password },
      undefined,
      { status: 403 },
    );
    await request(
      config.issuer,
      `/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(a.handle)}`,
      { status: 400 },
    );
    assert.deepEqual(await plcClient.getLastOp(a.did), before);
  },
);

integration(
  "XRPC createAccount migrates a managed DID and returns fresh target-PDS session credentials",
  async () => {
    const a = await signup("migrate-api");
    const record = await call(
      "repo.createRecord",
      {
        repo: a.did,
        collection: "org.hypercerts.spike.note",
        validate: false,
        record: {
          $type: "org.hypercerts.spike.note",
          text: "Migration through entryway XRPC",
        },
      },
      bearer(a),
      { origin: a.pds.url },
    );
    const since = Date.now();
    await request(
      config.issuer,
      "/xrpc/org.hypercerts.entryway.migration.requestMigration",
      {
        body: { pdsId: "pds2" },
        auth: bearer(a),
      },
    );
    const token = (await waitForMailpitCode({ recipient: a.email, since }))
      .token;
    assert.ok(token);
    await call(
      "server.createAccount",
      { did: identity.did, pdsId: "pds2", token },
      bearer(a),
      {
        status: 403,
      },
    );
    const moved = await call(
      "server.createAccount",
      { did: a.did, pdsId: "pds2", token },
      bearer(a),
    );
    assert.equal(moved.did, a.did);
    assert.equal(moved.migration.status, "complete");
    assert.equal(moved.migration.pdsId, "pds2");
    const session = await call("server.getSession", undefined, bearer(moved), {
      origin: config.pds[1].url,
    });
    assert.equal(session.did, a.did);
    const copy = await request(
      config.pds[1].url,
      `/xrpc/com.atproto.repo.getRecord?repo=${a.did}&collection=org.hypercerts.spike.note&rkey=${record.uri.split("/").at(-1)}`,
    );
    assert.equal(copy.cid, record.cid);
    const status = await request(
      config.issuer,
      "/xrpc/org.hypercerts.entryway.migration.getStatus",
      {
        body: {},
        auth: bearer(moved),
      },
    );
    assert.equal(status.phase, "complete");
    assert.equal(
      db.prepare("SELECT pds_id FROM accounts WHERE did=?").get(a.did).pds_id,
      "pds2",
    );
  },
);

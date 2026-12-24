import assert from "node:assert/strict";
import { test } from "node:test";
import { openTestDatabase } from "../../tests/support/database-fixture.mjs";
import {
  SHARED_PASSWORD_ACTOR,
  fleetAdmin,
} from "../../dist/src/accounts/admin-audit.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createAdminMessage } from "../../dist/src/mail/admin-message.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";

const recipient = "did:plc:recipientaaaaaaaaaaaaaaa";
const administrator = fleetAdmin("did:plc:administratoraaaaaaaaaaa");
const message = { subject: "Private subject", content: "Private content" };

async function fixture(t, status = "active") {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const auditOf = async () =>
    (await db.list("security:events")).map(({ value }) => value);
  const sends = [];
  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: {
      async deliver(sent) {
        sends.push({
          recipient: sent.recipient,
          subject: sent.subject,
          text: sent.text,
          recordedBefore: await auditOf(),
        });
      },
    },
  });
  const operation = await createAdminMessage({
    mail,
    db,
    config: { serviceDid: "did:web:entryway.example.test" },
    accounts: {
      get: async (did) =>
        did === recipient
          ? { did, email: "recipient@example.test", status, pdsId: "pds1" }
          : null,
    },
  });
  return { ...operation, sends, auditOf };
}

for (const [name, actor] of [
  ["a named administrator", administrator],
  ["the shared password", SHARED_PASSWORD_ACTOR],
])
  test(`mail from ${name} is recorded before it is sent, without its text`, async (t) => {
    const f = await fixture(t);
    assert.deepEqual(await f.sendAdminEmail(actor, recipient, message), {
      sent: true,
    });
    const [{ recordedBefore, ...sent }, ...others] = f.sends;
    assert.deepEqual(others, []);
    assert.deepEqual(sent, {
      recipient: "recipient@example.test",
      subject: message.subject,
      text: message.content,
    });
    const [{ at, ...record }, ...more] = recordedBefore;
    assert.deepEqual(more, []);
    assert.ok(at instanceof Date);
    // Exact: the subject or the content would be one more field.
    assert.deepEqual(record, {
      type: "admin-mail",
      did: recipient,
      actorDid: actor.did,
      actorRole: "fleet-admin",
    });
    assert.equal((await f.auditOf()).length, 1);
  });

test("a host-scoped caller without its check sends nothing", async (t) => {
  const f = await fixture(t);
  for (const [actor, scope] of [
    [administrator, { hostScoped: true }],
    [{ ...administrator, role: "pds-operator" }],
    [administrator, { authorizeHosts: async () => {} }],
  ])
    await assert.rejects(f.sendAdminEmail(actor, recipient, message, scope), {
      status: 403,
      error: "Forbidden",
    });
  assert.deepEqual(f.sends, []);
  assert.deepEqual(await f.auditOf(), []);
});

test("a caller who may not mail the account sends nothing and learns nothing of it", async (t) => {
  const f = await fixture(t);
  const asked = [];
  const refusal = new Error("not this account");
  const authorizeChange = async (...args) => {
    asked.push(args);
    throw refusal;
  };
  // The refusal comes before that of an unknown account or a bad message.
  for (const [did, sent] of [
    [recipient, message],
    [recipient, { ...message, content: "" }],
    ["did:plc:nobody", message],
  ])
    await assert.rejects(
      f.sendAdminEmail(administrator, did, sent, { authorizeChange }),
      (error) => error === refusal,
    );
  assert.deepEqual(asked, [
    ["admin-mail", recipient, "pds1"],
    ["admin-mail", recipient, "pds1"],
    ["admin-mail", "did:plc:nobody", undefined],
  ]);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(await f.auditOf(), []);
});

test("mail that is refused leaves no record", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.sendAdminEmail(administrator, "did:plc:nobody", message),
    { status: 404, error: "AccountNotFound" },
  );
  for (const refused of [
    { ...message, content: "" },
    { ...message, subject: "two\nlines" },
    // The stock method requires a sender; its route passes on what it got.
    { ...message, senderDid: undefined },
  ])
    await assert.rejects(f.sendAdminEmail(administrator, recipient, refused), {
      status: 400,
      error: "InvalidRequest",
    });
  assert.deepEqual(f.sends, []);
  assert.deepEqual(await f.auditOf(), []);
});

for (const status of ["deleted", "departed"])
  test(`a ${status} account gets no mail and leaves no record`, async (t) => {
    const f = await fixture(t, status);
    await assert.rejects(f.sendAdminEmail(administrator, recipient, message), {
      status: 404,
      error: "AccountNotFound",
    });
    assert.deepEqual(f.sends, []);
    assert.deepEqual(await f.auditOf(), []);
  });

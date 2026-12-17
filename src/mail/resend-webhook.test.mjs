import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import express from "express";
import {
  mailboxAddress,
  mountResendWebhook,
  recipientDomain,
} from "../../dist/src/mail/resend-webhook.js";
import { decodeResendWebhookSecret } from "../../dist/src/mail/resend-webhook-secret.js";

const SENDER = "Certified <No-Reply@certified.example>";
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
// 0xfb bytes encode to base64 with both "+" and "/", unlike base64url.
const key = Buffer.alloc(24, 0xfb);
const secret = `whsec_${key.toString("base64")}`;

function signature(id, timestamp, body, signingKey = key) {
  return `v1,${createHmac("sha256", signingKey)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64")}`;
}

function event(type, overrides = {}) {
  return {
    type,
    created_at: "2026-12-17T11:59:30.000Z",
    data: {
      email_id: "msg_123",
      from: "Certified <no-reply@CERTIFIED.example>",
      to: ["alice@example.org"],
      subject: "Your Certified code is 12345678",
      ...overrides,
    },
  };
}

async function receiver(
  t,
  {
    readSecret = async () => secret,
    sender = SENDER,
    sharedLogger = false,
  } = {},
) {
  const logs = [];
  const app = express();
  mountResendWebhook({
    app,
    sender,
    readSecret,
    ...(sharedLogger
      ? {}
      : { log: (level, fields) => logs.push({ level, ...fields }) }),
    now: () => NOW,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four arguments.
  app.use((error, _req, res, _next) =>
    res.status(error.status ?? 500).json({ error: error.error ?? "Error" }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/webhooks/resend`;
  const post = (body, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  const signed = (payload, { id = "msg_evt_1", at = NOW, extra = {} } = {}) => {
    const body =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    const timestamp = String(Math.floor(at / 1000));
    return post(body, {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signature(id, timestamp, body),
      ...extra,
    });
  };
  return { logs, post, signed };
}

test("the route does not exist while the webhook is disabled or unconfigured", async (t) => {
  const { logs, signed } = await receiver(t, { readSecret: async () => {} });
  assert.equal((await signed(event("email.delivered"))).status, 404);
  assert.deepEqual(logs, []);
});

test("a validly signed event from this sender is logged with the recipient's domain only", async (t) => {
  const { logs, signed } = await receiver(t);
  const response = await signed(event("email.delivered"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true });
  assert.deepEqual(logs, [
    {
      level: "info",
      event: "mail.provider-event",
      provider: "resend",
      eventId: "msg_evt_1",
      eventType: "delivered",
      occurredAt: "2026-12-17T11:59:30.000Z",
      messageId: "msg_123",
      recipientDomain: "example.org",
    },
  ]);
});

test("a recipient whose domain is not plain ASCII is still logged, without a domain", async (t) => {
  const { logs, signed } = await receiver(t);
  for (const to of ["alice@bücher.example", "Alice <alice@例え.jp>"]) {
    const response = await signed(event("email.delivered", { to: [to] }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true });
  }
  assert.equal(logs.length, 2);
  for (const entry of logs) {
    assert.equal(entry.eventType, "delivered");
    assert.ok(!("recipientDomain" in entry));
    assert.ok(!JSON.stringify(entry).includes("alice"));
  }
});

test("emitted log lines never contain the recipient address or the subject", async (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => lines.push(line));
  t.mock.method(console, "warn", (line) => lines.push(line));
  const { signed } = await receiver(t, { sharedLogger: true });
  // One event at each level, a refused one and a malformed one.
  assert.equal((await signed(event("email.delivered"))).status, 200);
  assert.equal((await signed(event("email.delivery_delayed"))).status, 200);
  assert.equal(
    (await signed(event("email.sent"), { id: "evt_bad", at: 0 })).status,
    401,
  );
  const output = lines.join("\n");
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).event),
    [
      "mail.provider-event",
      "mail.provider-event",
      "mail.provider-event.rejected",
    ],
  );
  assert.match(output, /"recipientDomain":"example.org"/);
  for (const secretValue of [
    "alice",
    "alice@example.org",
    "12345678",
    "Your Certified code",
  ])
    assert.ok(!output.includes(secretValue), secretValue);
});

test("a request over 64kb is refused before verification and a body just under it is accepted", async (t) => {
  const { logs, signed } = await receiver(t);
  const padded = (size) => ({
    ...event("email.delivered"),
    padding: "x".repeat(size),
  });
  const oversized = await signed(padded(65 * 1024));
  assert.equal(oversized.status, 413);
  assert.deepEqual(logs, []);
  assert.equal((await signed(padded(60 * 1024))).status, 200);
  assert.equal(logs.length, 1);
});

test("without a configured sender no event is logged", async (t) => {
  const { logs, signed } = await receiver(t, { sender: "" });
  const response = await signed(event("email.delivered"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true, ignored: true });
  assert.deepEqual(logs, []);
});

test("the signature covers the exact bytes received", async (t) => {
  const { logs, signed } = await receiver(t);
  const pretty = JSON.stringify(event("email.sent"), null, 4) + "\n";
  assert.equal((await signed(pretty)).status, 200);
  assert.equal(logs.length, 1);
});

test("a header listing several signatures is accepted when any v1 entry matches", async (t) => {
  const { logs, post } = await receiver(t);
  const body = JSON.stringify(event("email.sent"));
  const timestamp = String(Math.floor(NOW / 1000));
  const header = [
    signature("evt_a", timestamp, body, randomBytes(24)),
    "v2,AAAA",
    signature("evt_a", timestamp, body),
  ].join(" ");
  const response = await post(body, {
    "svix-id": "evt_a",
    "svix-timestamp": timestamp,
    "svix-signature": header,
  });
  assert.equal(response.status, 200);
  assert.equal(logs.length, 1);
  // A different secret alone, or only a non-v1 version, never matches.
  assert.equal(
    (
      await post(body, {
        "svix-id": "evt_a",
        "svix-timestamp": timestamp,
        "svix-signature": `v1,${Buffer.alloc(32).toString("base64")} v2,${signature("evt_a", timestamp, body).slice(3)}`,
      })
    ).status,
    401,
  );
});

test("a bad, tampered, missing or stale signature is refused with 401 and nothing is logged as an event", async (t) => {
  const { logs, post, signed } = await receiver(t);
  const body = JSON.stringify(event("email.delivered"));
  const timestamp = String(Math.floor(NOW / 1000));
  const refusals = [
    // wrong key
    post(body, {
      "svix-id": "evt_1",
      "svix-timestamp": timestamp,
      "svix-signature": signature("evt_1", timestamp, body, randomBytes(24)),
    }),
    // body changed after signing
    post(body.replace("alice", "mallory"), {
      "svix-id": "evt_1",
      "svix-timestamp": timestamp,
      "svix-signature": signature("evt_1", timestamp, body),
    }),
    // id changed after signing
    post(body, {
      "svix-id": "evt_2",
      "svix-timestamp": timestamp,
      "svix-signature": signature("evt_1", timestamp, body),
    }),
    // missing headers
    post(body),
    // non-numeric timestamp
    post(body, {
      "svix-id": "evt_1",
      "svix-timestamp": "yesterday",
      "svix-signature": signature("evt_1", "yesterday", body),
    }),
    // correctly signed but older than five minutes
    signed(body, { at: NOW - 5 * 60_000 - 1000 }),
    // correctly signed but too far in the future
    signed(body, { at: NOW + 5 * 60_000 + 1000 }),
  ];
  for (const response of await Promise.all(refusals))
    assert.equal(response.status, 401);
  assert.ok(
    logs.every((entry) => entry.event === "mail.provider-event.rejected"),
  );
  assert.ok(
    logs.every((entry) => entry.level === "warn" && !("subject" in entry)),
  );
  // Exactly five minutes of skew is still inside the window.
  assert.equal((await signed(body, { at: NOW - 5 * 60_000 })).status, 200);
});

test("events for another sender and unsupported event types are acknowledged without logging", async (t) => {
  const { logs, signed } = await receiver(t);
  const ignored = [
    event("email.delivered", { from: "Other <other@certified.example>" }),
    event("email.delivered", { from: "no-reply@certified.example.evil.test" }),
    event("email.clicked"),
    event("email.received"),
    { type: "domain.updated", data: { name: "certified.example" } },
  ];
  for (const payload of ignored) {
    const response = await signed(payload);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: true, ignored: true });
  }
  assert.deepEqual(logs, []);
});

test("a signed payload that is not a well-formed email event is refused", async (t) => {
  const { logs, signed } = await receiver(t);
  for (const payload of [
    "not json",
    "[]",
    "null",
    JSON.stringify({ data: {} }),
    JSON.stringify(event("email.sent", { to: [] })),
    JSON.stringify({ ...event("email.sent"), created_at: "never" }),
  ])
    assert.equal((await signed(payload)).status, 400);
  assert.ok(
    logs.every((entry) => entry.event === "mail.provider-event.rejected"),
  );
});

test("delayed, complained and suppressed events log at warn and the rest at info", async (t) => {
  const { logs, signed } = await receiver(t);
  const expected = {
    "email.sent": ["info", "sent"],
    "email.delivered": ["info", "delivered"],
    "email.delivery_delayed": ["warn", "delayed"],
    "email.opened": ["info", "opened"],
    "email.bounced": ["info", "bounced"],
    "email.failed": ["info", "failed"],
    "email.complained": ["warn", "complained"],
    "email.suppressed": ["warn", "suppressed"],
    "email.scheduled": ["info", "scheduled"],
  };
  for (const type of Object.keys(expected))
    assert.equal((await signed(event(type))).status, 200);
  assert.deepEqual(
    logs.map((entry) => [entry.level, entry.eventType]),
    Object.values(expected),
  );
});

test("the receiver is limited to 300 requests a minute per address", async (t) => {
  const { post } = await receiver(t, { readSecret: async () => {} });
  const statuses = [];
  for (let sent = 0; sent < 301; sent++)
    statuses.push((await post("{}")).status);
  assert.equal(statuses.filter((status) => status === 404).length, 300);
  assert.equal(statuses[300], 429);
});

test("the recipient is reduced to a lower-cased domain", () => {
  assert.equal(recipientDomain("alice@Example.ORG"), "example.org");
  assert.equal(recipientDomain("Alice <alice@Hotmail.com>"), "hotmail.com");
  assert.equal(recipientDomain("not an address"), undefined);
  assert.equal(recipientDomain("alice@exa mple.org"), undefined);
});

test("mailbox addresses compare by mailbox only", () => {
  assert.equal(
    mailboxAddress("Certified <No-Reply@Example.org>"),
    "no-reply@example.org",
  );
  assert.equal(mailboxAddress("a@b.example"), "a@b.example");
  assert.equal(mailboxAddress("not an address"), undefined);
  assert.equal(mailboxAddress("a@b.example, c@d.example"), undefined);
});

test("signing secrets must be whsec_ followed by canonical base64 of a usable key", () => {
  assert.deepEqual(decodeResendWebhookSecret(secret), key);
  for (const value of [
    "",
    "whsec_",
    "whsec_AAAA",
    `whsec_${key.toString("base64url")}`,
    `${key.toString("base64")}`,
    `whsec_${key.toString("base64")} `,
    `whsec_${randomBytes(200).toString("base64")}`,
    42,
  ])
    assert.equal(decodeResendWebhookSecret(value), undefined);
});

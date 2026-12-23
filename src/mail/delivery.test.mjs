import assert from "node:assert/strict";
import test from "node:test";
import { createMailFeature } from "../../dist/src/mail/delivery.js";
import {
  DEFAULT_SENDER_NAME,
  senderWithDisplayName,
} from "../../dist/src/mail/smtp.js";

/** An outbox that hands every claim to the caller, as the database one does. */
function memoryOutbox(entries = []) {
  return {
    entries,
    async enqueue(entry) {
      entries.push(entry);
    },
    async expire() {
      return 0;
    },
    async pruneTerminal() {
      return 0;
    },
    async listRetryable(_now, limit) {
      return entries.filter((row) => row.state === "queued").slice(0, limit);
    },
    async claimAttempt(id, workerId, _leaseMs, now) {
      const entry = entries.find(
        (row) => row.id === id && row.state === "queued",
      );
      if (!entry) return null;
      entry.state = "sending";
      return {
        id,
        workerId,
        attemptId: `${id}-1`,
        version: 1,
        leaseExpiresAt: now + 30_000,
        entry,
      };
    },
    async markDelivered(claim) {
      claim.entry.state = "delivered";
      return true;
    },
    async status(id) {
      const entry = entries.find((row) => row.id === id);
      return entry && { state: entry.state, expiresAt: entry.expiresAt };
    },
  };
}

function capturingTransport() {
  const messages = [];
  return {
    messages,
    async deliver(message) {
      messages.push(message);
    },
  };
}

test("each delivery carries a fresh threading reference that names neither the recipient nor the code", async () => {
  const transport = capturingTransport();
  const mail = createMailFeature({ outbox: memoryOutbox(), transport });
  await mail.sendOtp({
    email: "alice@example.org",
    otp: "12345678",
    type: "sign-in",
  });
  await mail.sendOtp({
    email: "alice@example.org",
    otp: "87654321",
    type: "sign-in",
  });
  await mail.sendAdmin({
    email: "ops@example.org",
    subject: "PDS health",
    text: "Host down",
  });
  assert.equal(transport.messages.length, 3);
  const [first, second, notice] = transport.messages;
  for (const message of [first, second]) {
    const id = message.headers["X-Entity-Ref-ID"];
    assert.match(id, /^<[0-9a-f-]{36}>$/);
    assert.doesNotMatch(id, /alice|12345678|87654321/);
  }
  assert.notEqual(
    first.headers["X-Entity-Ref-ID"],
    second.headers["X-Entity-Ref-ID"],
  );
  // Operator mail keeps its wording and its plain headers.
  assert.deepEqual(notice.headers, undefined);
  assert.equal(notice.subject, "PDS health");
});

test("a trusted client's name survives the queue for returning and new users", async () => {
  const transport = capturingTransport();
  const mail = createMailFeature({ outbox: memoryOutbox(), transport });
  for (const isNewUser of [false, true]) {
    await mail.sendOtp({
      email: "alice@example.org",
      otp: "12345678",
      type: "sign-in",
      branding: { isNewUser, appName: "Ma Earth" },
    });
  }
  const [returning, welcome] = transport.messages;
  assert.equal(returning.fromName, undefined);
  assert.match(
    returning.text,
    /Use this code to sign in with Certified and continue to Ma Earth\./,
  );
  assert.equal(returning.text.split("\n")[2], "12345678");
  assert.match(
    welcome.text,
    /create your Certified account and continue to Ma Earth\./,
  );
});

test("mail queued by the previous release is delivered as it was written", async () => {
  const transport = capturingTransport();
  const now = Date.now();
  const previous = (payload) => ({
    id: crypto.randomUUID(),
    recipient: "alice@example.org",
    purpose: "sign-in",
    payload,
    createdAt: now,
    expiresAt: now + 60_000,
    attemptCount: 0,
    nextAttemptAt: now,
    state: "queued",
  });
  const outbox = memoryOutbox([
    previous({ kind: "otp", code: "12345678" }),
    previous({
      kind: "otp",
      code: "23456789",
      subject: "Client code",
      text: "Client text",
      html: "<p>Client html</p>",
      fromName: "Client",
    }),
    previous({
      kind: "proof",
      token: "abcdefghijklmnopqrstuvwxyz012345.12345678",
    }),
  ]);
  const mail = createMailFeature({ outbox, transport });
  const { delivered } = await mail.retryPending();
  assert.equal(delivered, 3);
  const [plain, custom, proof] = transport.messages;
  assert.equal(plain.subject, "Your Certified sign-in code");
  assert.match(
    proof.text,
    /confirmation token is abcdefghijklmnopqrstuvwxyz012345\.12345678/,
  );
  assert.deepEqual(custom, {
    recipient: "alice@example.org",
    purpose: "sign-in",
    subject: "Client code",
    text: "Client text",
    html: "<p>Client html</p>",
    fromName: "Client",
    headers: custom.headers,
  });
});

test("a bare sender address is sent under the service's name and a configured one is kept", () => {
  assert.equal(
    senderWithDisplayName("entry@hypercerts.dev"),
    `"${DEFAULT_SENDER_NAME}" <entry@hypercerts.dev>`,
  );
  assert.equal(DEFAULT_SENDER_NAME, "Certified");
  assert.equal(
    senderWithDisplayName("Hypercerts <entry@hypercerts.dev>"),
    "Hypercerts <entry@hypercerts.dev>",
  );
  // Only a client with its own template lends its name to the sender.
  assert.equal(
    senderWithDisplayName("entry@hypercerts.dev", "Partner App"),
    `"Partner App" <entry@hypercerts.dev>`,
  );
  assert.equal(
    senderWithDisplayName(
      "Hypercerts <entry@hypercerts.dev>",
      "Partner\r\n<App>",
    ),
    `"Partner App" <entry@hypercerts.dev>`,
  );
  assert.equal(
    senderWithDisplayName("entry@hypercerts.dev", "<>\r\n"),
    `"${DEFAULT_SENDER_NAME}" <entry@hypercerts.dev>`,
  );
  // The webhook compares the configured mailbox, which the display name leaves alone.
  assert.equal(
    senderWithDisplayName("entry@hypercerts.dev").endsWith(
      "<entry@hypercerts.dev>",
    ),
    true,
  );
});

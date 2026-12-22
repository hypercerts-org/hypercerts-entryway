import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../dist/src/accounts/errors.js";
import { readImportAccountInfos } from "../../dist/src/pds/import-account-infos.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";

const host = {
  hostId: "stock-host-1",
  revision: 1,
  serviceDid: "did:web:pds.example.test",
  publicUrl: "https://pds.example.test/",
  internalUrl: "https://pds-internal.example.test/",
  readHostEligibility: async () => ({
    onboardingMode: "existing-stock",
    importState: "pending",
  }),
};

const adminPassword = "super-secret-admin-password";
const expectedBasicAuth = `Basic ${Buffer.from(`admin:${adminPassword}`).toString("base64")}`;

const registryVerifier = snapshotPdsRegistryVerifier({
  targets: new Map([
    [new URL(host.publicUrl).origin, ["127.0.0.1"]],
    [new URL(host.internalUrl).origin, ["127.0.0.1"]],
  ]),
  ca: Buffer.from("fixture-ca"),
});

function didFor(suffix) {
  return `did:plc:${suffix.repeat(24).slice(0, 24)}`;
}

const defaultAuthorized = {
  id: host.hostId,
  did: host.serviceDid,
  url: host.publicUrl,
  internalUrl: host.internalUrl,
  revision: host.revision,
};

const defaultMigration = {
  id: host.hostId,
  url: host.publicUrl,
  internalUrl: host.internalUrl,
  did: host.serviceDid,
  stagedIncomingMigration: false,
  adminPassword,
};

function makePlacement(options = {}) {
  const authorized =
    "authorized" in options ? options.authorized : defaultAuthorized;
  const migration =
    "migration" in options ? options.migration : defaultMigration;
  return {
    async resolveAuthenticated(hostId, revision, actualPolicy) {
      assert.equal(hostId, host.hostId);
      assert.equal(revision, host.revision);
      const policy = actualPolicy({
        publicUrl: host.publicUrl,
        internalUrl: host.internalUrl,
      });
      assert.equal(typeof policy, "string");
      assert.match(policy, /^[0-9a-f]{64}$/);
      return authorized;
    },
    async resolveMigration(hostId, revision) {
      assert.equal(hostId, host.hostId);
      assert.equal(revision, host.revision);
      return migration;
    },
  };
}

// `takedowns` maps a DID to what the PDS answers for its subject status: a
// boolean, or a Response for a failure. Those reads are recorded apart.
function makeTransport(handler, takedowns = new Map()) {
  const calls = [];
  const takedownCalls = [];
  let reading = 0;
  let mostReading = 0;
  const transport = async (url, options, verifier, maxBytes) => {
    if (url.pathname === "/xrpc/com.atproto.admin.getSubjectStatus") {
      const did = url.searchParams.get("did");
      takedownCalls.push({ url, options, verifier });
      reading += 1;
      mostReading = Math.max(mostReading, reading);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reading -= 1;
      const reply = takedowns.get(did) ?? false;
      return reply instanceof Response
        ? reply
        : jsonResponse({
            subject: { $type: "com.atproto.admin.defs#repoRef", did },
            takedown: { applied: reply },
          });
    }
    calls.push({ url, options, verifier, maxBytes });
    return handler(url, options, verifier, maxBytes);
  };
  return {
    transport,
    calls,
    takedownCalls,
    mostReading: () => mostReading,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("1. happy path verifies confirmed active, confirmed deactivated, and unconfirmed accounts over pinned internalUrl", async () => {
  const didActive = didFor("a");
  const didDeactivated = didFor("b");
  const didUnconfirmed = didFor("c");
  const confirmedAt = "2026-01-02T03:04:05.000Z";
  const deactivatedAt = "2026-01-03T04:05:06.000Z";

  const { transport, calls } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didActive,
          handle: "active.example.test",
          email: "active@example.test",
          emailConfirmedAt: confirmedAt,
          indexedAt: "2026-01-01T00:00:00.000Z",
          invitesDisabled: false,
        },
        {
          did: didDeactivated,
          handle: "deactivated.example.test",
          email: "deactivated@example.test",
          emailConfirmedAt: confirmedAt,
          deactivatedAt,
          indexedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          did: didUnconfirmed,
          handle: "unconfirmed.example.test",
          email: "unconfirmed@example.test",
          emailConfirmedAt: null,
          indexedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: didActive,
        handle: "active.example.test",
        email: "active@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didDeactivated,
        handle: "deactivated.example.test",
        email: "deactivated@example.test",
        emailConfirmedAt: confirmedAt,
        status: "deactivated",
      },
      {
        did: didUnconfirmed,
        handle: "unconfirmed.example.test",
        email: "unconfirmed@example.test",
        emailConfirmedAt: null,
        status: "active",
      },
    ],
  });

  assert.deepEqual(result, { ok: true, mismatches: [] });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url.origin, new URL(host.internalUrl).origin);
  assert.equal(call.url.pathname, "/xrpc/com.atproto.admin.getAccountInfos");
  assert.deepEqual(call.url.searchParams.getAll("dids"), [
    didActive,
    didDeactivated,
    didUnconfirmed,
  ]);
  assert.equal(call.options.method, "GET");
  assert.equal(call.options.headers.authorization, expectedBasicAuth);
  assert.equal(call.verifier, registryVerifier);
});

test("2. missing DID in PDS infos returns PdsAccountNotFound", async () => {
  const presentDid = didFor("a");
  const missingDid = didFor("b");
  const confirmedAt = "2026-01-02T03:04:05.000Z";

  const { transport } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: presentDid,
          handle: "present.example.test",
          email: "present@example.test",
          emailConfirmedAt: confirmedAt,
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: presentDid,
        handle: "present.example.test",
        email: "present@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: missingDid,
        handle: "missing.example.test",
        email: "missing@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
    ],
  });

  assert.deepEqual(result, {
    ok: false,
    mismatches: [{ did: missingDid, code: "PdsAccountNotFound" }],
  });
});

test("3. email mismatch reports PdsEmailMismatch while normalized case/whitespace matches pass", async () => {
  const didMatched = didFor("a");
  const didMismatched = didFor("b");
  const didMissingEmail = didFor("c");
  const confirmedAt = "2026-01-02T03:04:05.000Z";

  const { transport } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didMatched,
          handle: "matched.example.test",
          email: "  Alice.User@Example.TEST ",
          emailConfirmedAt: confirmedAt,
        },
        {
          did: didMismatched,
          handle: "mismatched.example.test",
          email: "other@example.test",
          emailConfirmedAt: confirmedAt,
        },
        {
          did: didMissingEmail,
          handle: "missing-email.example.test",
          emailConfirmedAt: confirmedAt,
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: didMatched,
        handle: "matched.example.test",
        email: "alice.user@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didMismatched,
        handle: "mismatched.example.test",
        email: "expected@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didMissingEmail,
        handle: "missing-email.example.test",
        email: "noemail@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
    ],
  });

  assert.deepEqual(result, {
    ok: false,
    mismatches: [
      { did: didMismatched, code: "PdsEmailMismatch" },
      { did: didMissingEmail, code: "PdsEmailMismatch" },
    ],
  });
});

test("4. email confirmation mismatch rejects divergence and passes equivalent ISO timestamps", async () => {
  const didEquivalent = didFor("a");
  const didUnexpectedTs = didFor("b");
  const didMissingTs = didFor("c");
  const didDifferentTs = didFor("d");
  const didUndefinedForUnconfirmed = didFor("e");

  const { transport } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didEquivalent,
          handle: "eq.example.test",
          email: "eq@example.test",
          emailConfirmedAt: "2026-01-02T03:04:05+00:00",
        },
        {
          did: didUnexpectedTs,
          handle: "unexp.example.test",
          email: "unexp@example.test",
          emailConfirmedAt: "2026-01-02T03:04:05.000Z",
        },
        {
          did: didMissingTs,
          handle: "missing.example.test",
          email: "missing@example.test",
          emailConfirmedAt: null,
        },
        {
          did: didDifferentTs,
          handle: "diff.example.test",
          email: "diff@example.test",
          emailConfirmedAt: "2026-01-02T03:04:06.000Z",
        },
        {
          did: didUndefinedForUnconfirmed,
          handle: "undef.example.test",
          email: "undef@example.test",
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: didEquivalent,
        handle: "eq.example.test",
        email: "eq@example.test",
        emailConfirmedAt: "2026-01-02T03:04:05.000Z",
        status: "active",
      },
      {
        did: didUnexpectedTs,
        handle: "unexp.example.test",
        email: "unexp@example.test",
        emailConfirmedAt: null,
        status: "active",
      },
      {
        did: didMissingTs,
        handle: "missing.example.test",
        email: "missing@example.test",
        emailConfirmedAt: "2026-01-02T03:04:05.000Z",
        status: "active",
      },
      {
        did: didDifferentTs,
        handle: "diff.example.test",
        email: "diff@example.test",
        emailConfirmedAt: "2026-01-02T03:04:05.000Z",
        status: "active",
      },
      {
        did: didUndefinedForUnconfirmed,
        handle: "undef.example.test",
        email: "undef@example.test",
        emailConfirmedAt: null,
        status: "active",
      },
    ],
  });

  assert.deepEqual(result, {
    ok: false,
    mismatches: [
      { did: didUnexpectedTs, code: "PdsEmailConfirmationMismatch" },
      { did: didMissingTs, code: "PdsEmailConfirmationMismatch" },
      { did: didDifferentTs, code: "PdsEmailConfirmationMismatch" },
    ],
  });
});

test("5. handle mismatch reports PdsHandleMismatch while case-insensitive trimmed match passes", async () => {
  const didMatched = didFor("a");
  const didMismatched = didFor("b");
  const didMissingHandle = didFor("c");
  const confirmedAt = "2026-01-02T03:04:05.000Z";

  const { transport } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didMatched,
          handle: "  Alice.Example.TEST ",
          email: "a@example.test",
          emailConfirmedAt: confirmedAt,
        },
        {
          did: didMismatched,
          handle: "bob.example.test",
          email: "b@example.test",
          emailConfirmedAt: confirmedAt,
        },
        {
          did: didMissingHandle,
          email: "c@example.test",
          emailConfirmedAt: confirmedAt,
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: didMatched,
        handle: "alice.example.test",
        email: "a@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didMismatched,
        handle: "carol.example.test",
        email: "b@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didMissingHandle,
        handle: "dave.example.test",
        email: "c@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
    ],
  });

  assert.deepEqual(result, {
    ok: false,
    mismatches: [
      { did: didMismatched, code: "PdsHandleMismatch" },
      { did: didMissingHandle, code: "PdsHandleMismatch" },
    ],
  });
});

test("6. status mismatch reports PdsStatusMismatch and rejects malformed deactivatedAt", async () => {
  const didLiveDeactivated = didFor("a");
  const didLiveActive = didFor("b");
  const confirmedAt = "2026-01-02T03:04:05.000Z";

  const { transport } = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didLiveDeactivated,
          handle: "a.example.test",
          email: "a@example.test",
          emailConfirmedAt: confirmedAt,
          deactivatedAt: "2026-01-03T00:00:00.000Z",
        },
        {
          did: didLiveActive,
          handle: "b.example.test",
          email: "b@example.test",
          emailConfirmedAt: confirmedAt,
          deactivatedAt: null,
        },
      ],
    }),
  );

  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      {
        did: didLiveDeactivated,
        handle: "a.example.test",
        email: "a@example.test",
        emailConfirmedAt: confirmedAt,
        status: "active",
      },
      {
        did: didLiveActive,
        handle: "b.example.test",
        email: "b@example.test",
        emailConfirmedAt: confirmedAt,
        status: "deactivated",
      },
    ],
  });

  assert.deepEqual(result, {
    ok: false,
    mismatches: [
      { did: didLiveDeactivated, code: "PdsStatusMismatch" },
      { did: didLiveActive, code: "PdsStatusMismatch" },
    ],
  });

  const malformed = makeTransport(() =>
    jsonResponse({
      infos: [
        {
          did: didLiveDeactivated,
          handle: "a.example.test",
          email: "a@example.test",
          emailConfirmedAt: confirmedAt,
          deactivatedAt: "not-an-iso-timestamp",
        },
      ],
    }),
  );

  await assert.rejects(
    readImportAccountInfos({
      placement: makePlacement(),
      registryVerifier,
      registryTransport: malformed.transport,
      ...host,
      accounts: [
        {
          did: didLiveDeactivated,
          handle: "a.example.test",
          email: "a@example.test",
          emailConfirmedAt: confirmedAt,
          status: "deactivated",
        },
      ],
    }),
    (error) =>
      error instanceof DomainError &&
      error.code === "AccountUnavailable" &&
      error.status === 502,
  );
});

test("7. credential-bearing or malformed PDS responses fail closed without leaking secrets or emails", async () => {
  const did = didFor("a");
  const secretEmail = "leaked-email@example.test";
  const secretHandle = "leaked-handle.example.test";
  const credentialPayloads = [
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          password: "secret-password-value",
        },
      ],
    },
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          nested: { adminPassword: "nested-admin-secret" },
        },
      ],
    },
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          tokens: [{ accessJwt: "jwt-token-value" }],
        },
      ],
    },
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          refreshJwt: "refresh-token-value",
        },
      ],
    },
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          signingSecret: "signing-secret-value",
        },
      ],
    },
    // Duplicate DID in response infos
    {
      infos: [
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          emailConfirmedAt: null,
        },
        {
          did,
          handle: secretHandle,
          email: secretEmail,
          emailConfirmedAt: null,
        },
      ],
    },
    // Invalid schema (missing infos array)
    { accounts: [] },
  ];

  for (const payload of credentialPayloads) {
    const { transport } = makeTransport(() => jsonResponse(payload));
    await assert.rejects(
      readImportAccountInfos({
        placement: makePlacement(),
        registryVerifier,
        registryTransport: transport,
        ...host,
        accounts: [
          {
            did,
            handle: secretHandle,
            email: secretEmail,
            emailConfirmedAt: null,
            status: "active",
          },
        ],
      }),
      (error) => {
        assert.ok(error instanceof DomainError);
        assert.equal(error.code, "AccountUnavailable");
        assert.equal(error.status, 502);
        assert.ok(!error.message.includes(secretEmail));
        assert.ok(!error.message.includes(secretHandle));
        assert.ok(!error.message.includes(adminPassword));
        assert.ok(!error.message.includes("secret-password-value"));
        assert.ok(!error.message.includes("nested-admin-secret"));
        assert.ok(!error.message.includes("jwt-token-value"));
        return true;
      },
    );
  }
});

test("8. empty, oversized (>100), or duplicate-DID batches reject with InvalidPdsImportRequest before network calls", async () => {
  const { transport, calls } = makeTransport(() => {
    throw new Error("transport should not be called");
  });

  const basePlacement = makePlacement();
  const uncalledPlacement = {
    async resolveAuthenticated() {
      throw new Error("placement should not be called");
    },
    async resolveMigration() {
      throw new Error("placement should not be called");
    },
  };

  // Empty batch
  await assert.rejects(
    readImportAccountInfos({
      placement: uncalledPlacement,
      registryVerifier,
      registryTransport: transport,
      ...host,
      accounts: [],
    }),
    (error) =>
      error instanceof Error &&
      error.message === "InvalidPdsImportRequest" &&
      error.code === "InvalidPdsImportRequest",
  );

  // Oversized batch (101 accounts)
  const oversized = Array.from({ length: 101 }, (_, i) => ({
    did: `did:plc:${String(i).padStart(24, "a")}`,
    handle: `user-${i}.example.test`,
    email: `user-${i}@example.test`,
    emailConfirmedAt: null,
    status: "active",
  }));
  await assert.rejects(
    readImportAccountInfos({
      placement: uncalledPlacement,
      registryVerifier,
      registryTransport: transport,
      ...host,
      accounts: oversized,
    }),
    (error) =>
      error instanceof Error &&
      error.message === "InvalidPdsImportRequest" &&
      error.code === "InvalidPdsImportRequest",
  );

  // Duplicate DID in batch
  const dupDid = didFor("a");
  await assert.rejects(
    readImportAccountInfos({
      placement: basePlacement,
      registryVerifier,
      registryTransport: transport,
      ...host,
      accounts: [
        {
          did: dupDid,
          handle: "one.example.test",
          email: "one@example.test",
          emailConfirmedAt: null,
          status: "active",
        },
        {
          did: dupDid,
          handle: "two.example.test",
          email: "two@example.test",
          emailConfirmedAt: null,
          status: "active",
        },
      ],
    }),
    (error) =>
      error instanceof Error &&
      error.message === "InvalidPdsImportRequest" &&
      error.code === "InvalidPdsImportRequest",
  );

  assert.equal(calls.length, 0);
});

test("9. policy or credential mismatch rejects fail-closed with PdsVerifierPolicyConflict or AccountUnavailable", async () => {
  const { transport, calls } = makeTransport(() => {
    throw new Error("transport should not be called");
  });
  const sampleAccounts = [
    {
      did: didFor("a"),
      handle: "a.example.test",
      email: "a@example.test",
      emailConfirmedAt: null,
      status: "active",
    },
  ];

  // Missing policy / unauthorized host
  await assert.rejects(
    readImportAccountInfos({
      placement: makePlacement({ authorized: undefined }),
      registryVerifier,
      registryTransport: transport,
      ...host,
      accounts: sampleAccounts,
    }),
    (error) =>
      error instanceof Error &&
      error.message === "PdsVerifierPolicyConflict" &&
      error.code === "PdsVerifierPolicyConflict",
  );

  // Authorized record URL/DID mismatch
  await assert.rejects(
    readImportAccountInfos({
      placement: makePlacement({
        authorized: {
          id: host.hostId,
          did: "did:web:other.example.test",
          url: host.publicUrl,
          internalUrl: host.internalUrl,
          revision: host.revision,
        },
      }),
      registryVerifier,
      registryTransport: transport,
      ...host,
      accounts: sampleAccounts,
    }),
    (error) =>
      error instanceof Error && error.code === "PdsVerifierPolicyConflict",
  );

  // Missing migration credentials or empty adminPassword
  for (const migration of [
    undefined,
    {
      id: host.hostId,
      url: host.publicUrl,
      internalUrl: "https://wrong-internal.example.test/",
      did: host.serviceDid,
      stagedIncomingMigration: false,
      adminPassword,
    },
    {
      id: host.hostId,
      url: host.publicUrl,
      internalUrl: host.internalUrl,
      did: host.serviceDid,
      stagedIncomingMigration: false,
      adminPassword: "",
    },
  ]) {
    await assert.rejects(
      readImportAccountInfos({
        placement: makePlacement({ migration }),
        registryVerifier,
        registryTransport: transport,
        ...host,
        accounts: sampleAccounts,
      }),
      (error) => {
        assert.ok(error instanceof DomainError);
        assert.equal(error.code, "AccountUnavailable");
        assert.equal(error.status, 502);
        assert.ok(!error.message.includes(adminPassword));
        return true;
      },
    );
  }

  assert.equal(calls.length, 0);
});

test("10. ineligible or missing hosts reject with PdsImportConflict before any admin call", async () => {
  const ineligible = [
    null,
    { onboardingMode: "new", importState: "pending" },
    { onboardingMode: "existing-stock", importState: "complete" },
    { onboardingMode: "existing-stock", importState: "none" },
  ];
  for (const state of ineligible) {
    const { transport, calls } = makeTransport(() => {
      throw new Error("transport must not be called");
    });
    let resolved = 0;
    const placement = makePlacement();
    const resolveMigration = placement.resolveMigration;
    placement.resolveMigration = async (...args) => {
      resolved += 1;
      return resolveMigration(...args);
    };
    await assert.rejects(
      readImportAccountInfos({
        placement,
        registryVerifier,
        registryTransport: transport,
        ...host,
        readHostEligibility: async () => state,
        accounts: [
          {
            did: didFor("a"),
            handle: "a.example.test",
            email: "a@example.test",
            emailConfirmedAt: null,
            status: "active",
          },
        ],
      }),
      (error) => error.code === "PdsImportConflict",
    );
    assert.equal(calls.length, 0);
    assert.equal(resolved, 0);
  }
});

test("11. non-success admin statuses fail closed as UpstreamUnavailable (5xx) or AccountUnavailable without upstream text", async () => {
  const did = didFor("a");
  const privateMessage = "private@example.test";
  const privateCode = "PrivateUpstreamCode";
  const account = {
    did,
    handle: "active.example.test",
    email: "active@example.test",
    emailConfirmedAt: null,
    status: "active",
  };
  const replies = [
    [
      () =>
        jsonResponse({ error: "UpstreamError", message: privateMessage }, 500),
      "UpstreamUnavailable",
      503,
    ],
    [
      () => jsonResponse({ error: privateCode, message: privateMessage }, 400),
      "AccountUnavailable",
      502,
    ],
    [
      () =>
        jsonResponse({ error: "AuthRequired", message: privateMessage }, 401),
      "AccountUnavailable",
      502,
    ],
    [
      () => jsonResponse({ message: privateMessage }, 404),
      "AccountUnavailable",
      502,
    ],
    [
      () => new Response(`${privateMessage} not json`, { status: 503 }),
      "UpstreamUnavailable",
      503,
    ],
    [() => jsonResponse({ infos: [] }, 500), "UpstreamUnavailable", 503],
  ];
  for (const [reply, code, status] of replies) {
    const { transport } = makeTransport(reply);
    await assert.rejects(
      readImportAccountInfos({
        placement: makePlacement(),
        registryVerifier,
        registryTransport: transport,
        ...host,
        accounts: [account],
      }),
      (error) => {
        assert.ok(error instanceof DomainError);
        assert.equal(error.code, code);
        assert.equal(error.status, status);
        const surfaced = JSON.stringify({
          message: error.message,
          code: error.code,
          error: error.error,
        });
        assert.ok(!surfaced.includes(privateMessage));
        assert.ok(!surfaced.includes(privateCode));
        assert.ok(!surfaced.includes(adminPassword));
        return true;
      },
    );
  }
});

const takedownInfo = (did, suffix) => ({
  did,
  handle: `${suffix}.example.test`,
  email: `${suffix}@example.test`,
  emailConfirmedAt: "2026-01-02T03:04:05.000Z",
});
const takedownAccount = (did, suffix, takenDown) => ({
  ...takedownInfo(did, suffix),
  status: "active",
  ...(takenDown === undefined ? {} : { takenDown }),
});

test("12. a takedown that differs between the export and the PDS is a mismatch in either direction", async () => {
  const [kept, exportOnly, pdsOnly, plain, broken] = [
    "a",
    "b",
    "c",
    "d",
    "e",
  ].map(didFor);
  const { transport, takedownCalls } = makeTransport(
    () =>
      jsonResponse({
        infos: [
          takedownInfo(kept, "kept"),
          takedownInfo(exportOnly, "exportonly"),
          takedownInfo(pdsOnly, "pdsonly"),
          takedownInfo(plain, "plain"),
          // Its email differs, so the takedown is never read for it.
          { ...takedownInfo(broken, "broken"), email: "other@example.test" },
        ],
      }),
    new Map([
      [kept, true],
      [pdsOnly, true],
    ]),
  );
  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: [
      takedownAccount(kept, "kept", true),
      takedownAccount(exportOnly, "exportonly", true),
      takedownAccount(pdsOnly, "pdsonly"),
      takedownAccount(plain, "plain", false),
      takedownAccount(broken, "broken", true),
    ],
  });
  assert.deepEqual(result, {
    ok: false,
    mismatches: [
      { did: broken, code: "PdsEmailMismatch" },
      { did: exportOnly, code: "PdsTakedownMismatch" },
      { did: pdsOnly, code: "PdsTakedownMismatch" },
    ],
  });
  assert.deepEqual(
    takedownCalls.map(({ url }) => url.searchParams.get("did")),
    [kept, exportOnly, pdsOnly, plain],
  );
  for (const call of takedownCalls) {
    assert.equal(call.url.origin, new URL(host.internalUrl).origin);
    assert.equal(call.options.method, "GET");
    assert.equal(call.options.headers.authorization, expectedBasicAuth);
    assert.equal(call.verifier, registryVerifier);
  }
});

test("13. takedowns are read ten at a time", async () => {
  const dids = Array.from({ length: 25 }, (_, index) =>
    didFor(String.fromCharCode(97 + index)),
  );
  const { transport, takedownCalls, mostReading } = makeTransport(() =>
    jsonResponse({
      infos: dids.map((did, index) => takedownInfo(did, `n${index}`)),
    }),
  );
  const result = await readImportAccountInfos({
    placement: makePlacement(),
    registryVerifier,
    registryTransport: transport,
    ...host,
    accounts: dids.map((did, index) => takedownAccount(did, `n${index}`)),
  });
  assert.deepEqual(result, { ok: true, mismatches: [] });
  assert.equal(takedownCalls.length, 25);
  assert.equal(mostReading(), 10);
});

test("14. a malformed or failed takedown read fails closed and surfaces no secret", async () => {
  const did = didFor("a");
  const privateMessage = "private-message-from-the-pds";
  const subject = { $type: "com.atproto.admin.defs#repoRef", did };
  const replies = [
    [jsonResponse({}), "AccountUnavailable", 502],
    [
      jsonResponse({ subject, takedown: { applied: "yes" } }),
      "AccountUnavailable",
      502,
    ],
    [
      jsonResponse({
        subject: { ...subject, did: didFor("b") },
        takedown: { applied: true },
      }),
      "AccountUnavailable",
      502,
    ],
    [
      jsonResponse({
        subject,
        takedown: { applied: true },
        password: "pw-in-reply",
      }),
      "AccountUnavailable",
      502,
    ],
    [jsonResponse({ message: privateMessage }, 400), "AccountUnavailable", 502],
    [
      new Response(`${privateMessage} not json`, { status: 503 }),
      "UpstreamUnavailable",
      503,
    ],
  ];
  for (const [reply, code, status] of replies) {
    const { transport } = makeTransport(
      () => jsonResponse({ infos: [takedownInfo(did, "a")] }),
      new Map([[did, reply]]),
    );
    await assert.rejects(
      readImportAccountInfos({
        placement: makePlacement(),
        registryVerifier,
        registryTransport: transport,
        ...host,
        accounts: [takedownAccount(did, "a")],
      }),
      (error) => {
        assert.ok(error instanceof DomainError);
        assert.equal(error.code, code);
        assert.equal(error.status, status);
        const surfaced = JSON.stringify({
          message: error.message,
          code: error.code,
        });
        assert.ok(!surfaced.includes(privateMessage));
        assert.ok(!surfaced.includes("pw-in-reply"));
        assert.ok(!surfaced.includes(adminPassword));
        return true;
      },
    );
  }
});

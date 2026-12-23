import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration } from "./database-fixture.mjs";
import { stubDomainRecords } from "./domain-records.mjs";
import {
  insertPlacedAccount as insertPlacedAccountThroughPlacement,
  seedRegistry,
} from "./registry-fixture.mjs";

export async function fixture(
  t,
  reply,
  {
    path = ":memory:",
    ownershipFactory,
    placement,
    placementFactory,
    registryVerifier,
  } = {},
) {
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcUrl: "https://plc.invalid",
    handleDomains: [".entryway.atmosbox.test"],
  };
  const calls = [];
  const remote = new Map();
  const plcHeads = new Map();
  const plcHistory = new Map();
  const previous = globalThis.fetch;
  const domains = stubDomainRecords();
  globalThis.fetch = async (url, init = {}) => {
    const method = new URL(url).pathname.split("/").at(-1);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, body });
    const response = await reply?.({ method, body, calls });
    if (response)
      return Response.json(response.body ?? {}, {
        status: response.status ?? 200,
      });
    if (method === "com.atproto.server.reserveSigningKey")
      return Response.json({
        signingKey: (await Secp256k1Keypair.create()).did(),
      });
    // A 0.5.36-like destination has no reserveKemKey route and answers with the
    // catch-all's pre-auth 400; a 0.6.0-like
    // fixture answers through `reply` with its reserved key.
    if (method === "com.atproto.server.reserveKemKey")
      return Response.json(
        {
          error: "InvalidRequest",
          message: "No service configured for com.atproto.server.reserveKemKey",
        },
        { status: 400 },
      );
    if (method === "com.atproto.server.createAccount") {
      remote.set(body.did, {
        did: body.did,
        handle: body.handle,
        active: true,
      });
      plcHeads.set(body.did, body.plcOp);
      plcHistory.set(body.did, [body.plcOp]);
    }
    if (method === "com.atproto.admin.updateSubjectStatus") {
      const row = remote.get(body.subject.did);
      if (body.deactivated) row.active = !body.deactivated.applied;
      if (body.takedown) {
        row.takedown = body.takedown.applied;
        row.takedownRef = body.takedown.ref;
      }
    }
    if (method === "com.atproto.admin.getSubjectStatus") {
      const did = new URL(url).searchParams.get("did");
      const row = remote.get(did);
      return row
        ? Response.json({
            subject: { $type: "com.atproto.admin.defs#repoRef", did },
            takedown: { applied: row.takedown === true },
            deactivated: { applied: !row.active },
          })
        : Response.json({ error: "NotFound" }, { status: 404 });
    }
    if (method === "com.atproto.admin.updateAccountHandle")
      remote.get(body.did).handle = body.handle;
    if (method === "com.atproto.identity.resolveHandle") {
      const handle = new URL(url).searchParams.get("handle");
      const did = domains.records.get(handle);
      return did
        ? Response.json({ did })
        : Response.json(
            { error: "InvalidRequest", message: "Unable to resolve handle" },
            { status: 400 },
          );
    }
    if (method === "com.atproto.admin.deleteAccount") remote.delete(body.did);
    if (
      [
        "com.atproto.repo.describeRepo",
        "com.atproto.admin.getAccountInfo",
      ].includes(method)
    ) {
      const parsed = new URL(url);
      const row = remote.get(
        parsed.searchParams.get("repo") ?? parsed.searchParams.get("did"),
      );
      return row
        ? Response.json({
            did: row.did,
            handle: row.handle,
            ...(row.active ? {} : { deactivatedAt: "2026-10-06T00:00:00Z" }),
          })
        : Response.json(
            {
              error: method.endsWith("getAccountInfo")
                ? "NotFound"
                : "RepoNotFound",
            },
            { status: 404 },
          );
    }
    return Response.json({});
  };
  let db = await openDatabase(await testDatabaseConfiguration(path));
  t.after(async () => {
    globalThis.fetch = previous;
    domains.restore();
    await db.close();
  });
  // Tests may supply a stub placement; otherwise the fixture seeds a real
  // registry host and composes the product over it through the controlled
  // registry transport above.
  const seedOptions = registryVerifier ? [{ verifier: registryVerifier }] : [];
  const seeded =
    placement || placementFactory
      ? undefined
      : await seedRegistry(db, [host], ...seedOptions);
  let accounts;
  const boot = async () => {
    accounts = await createAccounts({
      db,
      config,
      registryVerifier: registryVerifier ?? seeded?.verifier,
      placement: placementFactory?.(db) ?? placement ?? seeded?.placement(db),
      registryTransport: (url, options) => fetch(url, options),
      ...(ownershipFactory ? { ownership: ownershipFactory(db) } : {}),
    });
    accounts.plcClient.getLastOp = async (did) => plcHeads.get(did);
    accounts.plcClient.getAuditableLog = async (did) =>
      Promise.all(
        (plcHistory.get(did) ?? [plcHeads.get(did)]).map(async (operation) => ({
          did,
          operation,
          cid: String(await cidForCbor(operation)),
          nullified: false,
          createdAt: new Date().toISOString(),
        })),
      );
    accounts.plcClient.sendOperation = async (did, operation) => {
      plcHistory.set(did, [...(plcHistory.get(did) ?? []), operation]);
      plcHeads.set(did, operation);
    };
  };
  await boot();
  const recover = async (resource, action = "retry-if-safe") => {
    const attempt = await accounts.ownership.pendingExternal(resource);
    if (!attempt) throw new Error("Missing pending fixture attempt");
    // This controlled transport has already returned; there is no queued work.
    // Real process/upstream isolation is exercised separately by the AiaB drill.
    await accounts.ownership.approveRecovery({
      ...(attempt.recovery
        ? {
            previousAuthorization: {
              id: attempt.recovery.id,
              version: attempt.recovery.version,
            },
          }
        : {}),
      operationId: attempt.operationId,
      externalAttemptId: attempt.id,
      executionAttemptId: attempt.executionAttemptId,
      target: attempt.target,
      action,
      dispatcherIsolationReference: "fixture:completed-callback",
      upstreamDrainReference: "fixture:no-outstanding-transport",
    });
  };
  return {
    get db() {
      return db;
    },
    get accounts() {
      return accounts;
    },
    config,
    domains,
    hosts: [host],
    seeded,
    calls,
    recover,
    remote,
    plcHeads,
    async reopen() {
      await db.close();
      db = await openDatabase(await testDatabaseConfiguration(path));
      await boot();
    },
  };
}
export const alice = {
  email: "alice@example.com",
  handle: "alice.entryway.atmosbox.test",
  pdsId: "pds1",
};

/** Insert a synthetic account row through the real placement authority — the
 * claim, reservation and first dispatch that registration itself performs —
 * so the storage host guard admits a test-written row. */
export async function insertPlacedAccount(f, row) {
  await insertPlacedAccountThroughPlacement(
    {
      db: f.db,
      placement: f.accounts.placement,
      ownership: f.accounts.ownership,
      storage: f.accounts.storage,
    },
    row,
  );
}

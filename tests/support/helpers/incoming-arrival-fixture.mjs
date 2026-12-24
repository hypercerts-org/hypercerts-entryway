import { Secp256k1MigrationPlcSigner } from "../../../dist/src/plc/signing.js";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import {
  incomingHandoffMethod,
  incomingCreationMethod,
} from "../../../dist/src/features/external-migration/incoming-authorization.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  testDatabaseConfiguration,
  verifiedUser,
  query,
} from "../database-fixture.mjs";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { createLegacy } from "../../../dist/src/oauth/legacy-credentials.mjs";
import {
  composeIncomingArrival,
  createIncomingArrivalStorage,
} from "../../../dist/src/compose-incoming-arrival.mjs";
import {
  DEFAULT_RESERVED_HANDLES,
  isReservedHandle,
} from "../../../dist/src/accounts/reserved-handles.js";
import { HttpError } from "../../../dist/src/http/http-error.mjs";
import { createBrowserFlow } from "../../../dist/src/http/browser-flow.mjs";
import { createOperationOwnership } from "../../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../../dist/src/database/drizzle/operation-ownership.js";
import { createAccountStorage } from "../../../dist/src/database/drizzle/account-storage.js";
import { openDatabase } from "../../../dist/src/database/connection.js";
import {
  seedRegistry,
  placementClaimVerifier,
  registryAccountResources,
  withPlacedAccountWrite,
} from "../registry-fixture.mjs";

export const endpoint = "https://destination.example.test";
export const sourceEndpoint = "https://source.example.test";
export const email = "destination@example.test";
export const handle = "destination.example.test";

async function signPredecessor(mode, mutation, { source, recovery }) {
  if (mode === "legacy")
    return plc.deprecatedSignCreate(
      {
        type: "create",
        signingKey: source.did(),
        recoveryKey: recovery.did(),
        handle,
        service: sourceEndpoint,
        prev: null,
      },
      recovery,
    );
  const keys = [recovery.did(), source.did()];
  const extraKeys = { full: 3, "near-full": 2 }[mutation] ?? 0;
  for (let index = 0; index < extraKeys; index++)
    keys.push((await Secp256k1Keypair.create()).did());
  const facts = plc.formatAtprotoOp({
    signingKey: source.did(),
    handle: mutation === "distinct-handle" ? "source.example.test" : handle,
    pds: sourceEndpoint,
    rotationKeys: keys,
    prev: null,
  });
  // The previous host's own `#atproto_kem` key, which a move must never carry.
  if (mutation === "previous-kem")
    facts.verificationMethods.atproto_kem = (await P256Keypair.create()).did();
  return plc.signOperation(facts, recovery);
}

/** The directory's audit log for the predecessor, damaged as `mutation` asks. */
async function auditLog({ did, head, predecessor, mutation, source }) {
  const audit = [
    {
      did,
      cid: head,
      operation: predecessor,
      nullified: false,
      createdAt: new Date().toISOString(),
    },
  ];
  if (mutation === "wrong-did") audit[0].did = `did:plc:${"a".repeat(24)}`;
  if (mutation === "signature") {
    audit[0].operation = { ...predecessor, sig: "invalid" };
    audit[0].cid = String(await cidForCbor(audit[0].operation));
  }
  if (mutation === "cid") audit[0].cid = "wrong";
  if (mutation === "nullified") audit[0].nullified = true;
  if (mutation === "tombstone") {
    const operation = await plc.signOperation(
      { type: "plc_tombstone", prev: head },
      source,
    );
    audit.push({
      did,
      operation,
      cid: String(await cidForCbor(operation)),
      nullified: false,
      createdAt: new Date().toISOString(),
    });
  }
  return audit;
}

function getAccountInfoResponse({ backendState, did, handle }, options) {
  assert.match(options.headers.authorization, /^Basic /);
  if (backendState.mode === "network") throw new Error("network unavailable");
  if (backendState.mode === "malformed") return Response.json({ did });
  if (!backendState.exists)
    return Response.json({ error: "NotFound" }, { status: 404 });
  return Response.json({
    did: backendState.mode === "wrong-did" ? "did:plc:wrong" : did,
    handle,
    indexedAt: new Date().toISOString(),
    ...backendState.adminExtras,
    ...(backendState.deactivated
      ? { deactivatedAt: new Date().toISOString() }
      : {}),
  });
}

async function createAccountResponse(context, options) {
  const { backendState, audit, did, handle, repository } = context;
  backendState.creates++;
  const body = JSON.parse(options.body);
  const recorded = (
    await query(
      context.database(),
      "SELECT operation FROM arrival_signed_operations WHERE kind = 'destination-move'",
    )
  )[0];
  assert.deepEqual(body.plcOp, JSON.parse(recorded.operation));
  assert.equal((await context.arrivals.readArrivalAccess(did)).bound, false);
  assert.equal(body.handle, handle);
  assert.equal(body.did, did);
  assert.equal(body.plcOp.verificationMethods.atproto, repository.did());
  assert.equal(
    body.plcOp.services.atproto_pds.endpoint,
    context.expectedPlcEndpoint,
  );
  assert.equal(typeof body.plcOp.sig, "string");
  assert.ok(body.plcOp.sig.length > 0);
  backendState.exactMove = body.plcOp;
  if (backendState.mode === "creation-rejected")
    return Response.json({ error: "InvalidRequest" }, { status: 400 });
  if (backendState.mode !== "unchanged-head")
    audit.push({
      did,
      operation: body.plcOp,
      cid: String(await cidForCbor(body.plcOp)),
      nullified: false,
      createdAt: new Date().toISOString(),
    });
  if (backendState.mode === "malformed-head") audit.at(-1).cid = "invalid";
  if (backendState.mode !== "published-absent") backendState.exists = true;
  if (["creation-lost", "published-absent"].includes(backendState.mode))
    throw new Error("creation response lost");
  return Response.json({
    did,
    handle,
    accessJwt: "discarded-access",
    refreshJwt: "discarded-refresh",
  });
}

async function activationResponse({ backendState }, options) {
  backendState.activations++;
  assert.equal(options.headers.authorization.startsWith("Basic "), true);
  await backendState.onActivate?.();
  if (backendState.mode === "activation-dropped")
    throw new Error("activation request dropped");
  if (backendState.mode === "activation-rejected")
    return Response.json({ error: "InvalidRequest" }, { status: 400 });
  if (backendState.mode !== "activation-ignored")
    backendState.deactivated = false;
  if (backendState.mode === "activation-lost")
    throw new Error("activation response lost");
  return Response.json({});
}

async function pauseResponse({ backendState, did, arrivals }, options) {
  backendState.pauses++;
  assert.deepEqual(JSON.parse(options.body), {
    subject: { $type: "com.atproto.admin.defs#repoRef", did },
    deactivated: { applied: true },
  });
  assert.equal((await arrivals.readArrivalAccess(did)).bound, false);
  if (backendState.mode === "pause-rejected")
    return Response.json({ error: "InvalidRequest" }, { status: 400 });
  backendState.deactivated = true;
  if (backendState.mode === "pause-lost")
    throw new Error("pause response lost");
  return Response.json({});
}

async function reservationResponse(context, url, options) {
  const { backendState, did, repository, targetEndpoint } = context;
  context.onReservation();
  assert.equal(
    String(url),
    String(
      new URL("/xrpc/com.atproto.server.reserveSigningKey", targetEndpoint),
    ),
  );
  assert.deepEqual(JSON.parse(options.body), { did });
  assert.equal(options.headers.authorization, undefined);
  const rows = await query(
    context.database(),
    "SELECT * FROM arrival_reservations",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].signing_key, null);
  if (backendState.reservation === "lost")
    throw new Error("reservation response lost");
  if (backendState.reservation === "http")
    return new Response("{}", { status: 503 });
  return Response.json({ signingKey: repository.did() });
}

/** Stub of the destination PDS admin and XRPC endpoints, driven by
 * `context.backendState`. */
function backendFetch(context) {
  const { backendState } = context;
  return async (url, options) => {
    const parsedUrl = new URL(url);
    const route = parsedUrl.pathname;
    backendState.calls.push(route.split("/").at(-1));
    if (route.endsWith("importRepo")) {
      backendState.dataWrites++;
      return Response.json({});
    }
    if (route.endsWith("getAccountInfo"))
      return getAccountInfoResponse(context, options);
    if (route.endsWith("createAccount"))
      return createAccountResponse(context, options);
    if (route.endsWith("updateSubjectStatus")) {
      return JSON.parse(options.body).deactivated.applied === false
        ? activationResponse(context, options)
        : pauseResponse(context, options);
    }
    // A 0.5.36-like destination has no reserveKemKey; a test sets
    // `backendState.kemReply` to model a 0.6.0-like one or a failure.
    if (route.endsWith("reserveKemKey"))
      return backendState.kemReply
        ? Response.json(backendState.kemReply.body, {
            status: backendState.kemReply.status ?? 200,
          })
        : Response.json(
            {
              error: "InvalidRequest",
              message:
                "No service configured for com.atproto.server.reserveKemKey",
            },
            { status: 400 },
          );
    return reservationResponse(context, url, options);
  };
}

export async function fixture(
  t,
  mode = "modern",
  mutation = "",
  fault = "",
  options = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "arrival-preparation-"));
  const path = join(directory, "authority.sqlite");
  const targetEndpoint = options.targetEndpoint ?? endpoint;
  const open = async () => openDatabase(await testDatabaseConfiguration(path));
  let db = await open();
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const source = await Secp256k1Keypair.create();
  const recovery = await Secp256k1Keypair.create();
  const hot = await Secp256k1Keypair.create({ exportable: true });
  const repository = await Secp256k1Keypair.create();
  const predecessor = await signPredecessor(mode, mutation, {
    source,
    recovery,
  });
  const did = await plc.didForCreateOp(predecessor);
  const head = String(await cidForCbor(predecessor));
  const audit = await auditLog({ did, head, predecessor, mutation, source });
  // Registry staging normalizes host URLs; keep the configured entry identical
  // so the account storage host guard admits the placed account.
  const targetUrl = new URL(targetEndpoint).toString();
  // Expected DID document endpoint, derived independently of the product's own
  // policy helper so the stub stays a test oracle, not its mirror: the stock
  // path publishes the bare origin, a staged revision keeps its exact URL
  // including any path.
  const expectedPlcEndpoint =
    options.stagedIncomingMigration === true
      ? targetUrl
      : new URL(targetEndpoint).origin;
  const hosts = [
    {
      id: "pds1",
      url: targetUrl,
      internalUrl: targetUrl,
      did: "did:web:destination.example.test",
    },
    {
      id: "pds2",
      url: "https://other.example.test",
      did: "did:web:other.example.test",
    },
  ];
  // The destination host is a seeded, enabled registry host. Tests may supply
  // a stub placement instead; only its operator CLI path differs from this
  // fixture: an unassociated staged revision cannot pass the operator checks,
  // so a staged fixture seed writes the association rows directly (see
  // seedRegistry).
  const seeded = options.placement
    ? undefined
    : await seedRegistry(
        db,
        [
          {
            ...hosts[0],
            adminPassword: "fixture-admin-password",
            ...(options.stagedIncomingMigration === true
              ? { stagedIncomingMigration: true }
              : {}),
          },
          ...(options.includeOtherHost === true
            ? [
                {
                  ...hosts[1],
                  internalUrl: new URL(hosts[1].url).toString(),
                  url: new URL(hosts[1].url).toString(),
                  order: 1,
                  adminPassword: "fixture-other-admin-password",
                },
              ]
            : []),
        ],
        {
          ...(options.registryVerifier
            ? { verifier: options.registryVerifier }
            : {}),
          ...(options.registryPolicy ? { policy: options.registryPolicy } : {}),
        },
      );
  let placement = options.placement ?? seeded?.placement(db);
  if (seeded)
    options.onRegistry?.({
      lifecycle: seeded.lifecycle,
      registry: seeded.registry,
      placement,
      checks: seeded.checks,
      enrollment: seeded.enrollment,
      health: seeded.health,
      policyFor: seeded.policyFor,
      keys: seeded.keyring,
      trust: seeded.trust,
    });
  const storage = createAccountStorage(db, (row, state) =>
    placementClaimVerifier(placement, ownership)(row, state),
  );
  // The application's own arrival persistence, never a fixture copy.
  const arrivalStorage = () =>
    createIncomingArrivalStorage({
      db,
      accounts: { storage, placement },
    });
  const arrivals = arrivalStorage();
  await verifiedUser(db, "destination-user", email);
  const principal = {
    userId: "destination-user",
    email,
    emailVerified: true,
    sessionId: "session",
    kind: "better-auth",
    authenticatedAt: new Date(),
  };
  let verifications = 0;
  const sentCodes = [];
  const authentication = {
    requireSession: async () => principal,
    sendSignInCode: async (address) => {
      sentCodes.push(address);
    },
    verifySignInCode: async ({ email: destinationEmail, otp }) => {
      verifications++;
      assert.equal(destinationEmail, email);
      return {
        ok: otp === "fresh-otp",
        principal: {
          ...principal,
          ...(mutation === "wrong-user" ? { userId: "other-user" } : {}),
        },
      };
    },
  };
  const config = {
    inviteCodeRequired: true,
    issuer: "https://entryway.example.test",
    clientUrl: "https://client.example.test",
    serviceDid: "did:web:entryway.example.test",
    betterAuthSecret: "unit-test-secret",
    jwtJwk: generateKeyPairSync("ec", {
      namedCurve: "secp256k1",
    }).privateKey.export({ format: "jwk" }),
  };
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({
    store: {
      ...store,
      async checkpoint(...args) {
        if (fault === "before-checkpoint") throw new Error("checkpoint fault");
        await store.checkpoint(...args);
        if (fault === "after-checkpoint") throw new Error("checkpoint fault");
      },
    },
    heartbeatMs: 0,
  });
  let publicationMode = "normal";
  let directoryFault = "";
  // A stub placement has no seeded verifier. Composition requires one, so the
  // stub supplies a verifier that fails loudly if a test reaches host checks.
  const registryVerifier =
    options.registryVerifier ??
    seeded?.verifier ??
    new Proxy(
      {},
      {
        get: (_target, name) => () => {
          throw new Error(`Unexpected registry verification: ${String(name)}`);
        },
      },
    );
  let directoryReads = 0;
  let plcReads = 0;
  let credentialsIssued = 0;
  const publicationAttempts = [];
  const accounts = {
    placement,
    resourceFor: (row) => registryAccountResources(placement).resourceFor(row),
    associatedPds: () => placement.associatedResources(),
    registryVerifier: registryVerifier,
    ownership,
    storage,
    get: (value) => storage.getByDid(value),
    assertArrivalHandle: async (candidate) => {
      if (
        isReservedHandle(candidate, DEFAULT_RESERVED_HANDLES, [".example.test"])
      )
        throw new HttpError(
          409,
          "HandleNotAvailable",
          "This handle is reserved",
        );
    },
    plcSigner: await Secp256k1MigrationPlcSigner.fromHex(
      Buffer.from(await hot.export()).toString("hex"),
    ),
    plcClient: {
      url: "https://plc.example.test",
      getAuditableLog: async () => {
        plcReads++;
        if (directoryFault === "unavailable")
          throw Object.assign(new Error("PLC directory unavailable"), {
            status: 503,
          });
        if (
          backendState.mode === "directory-outage" &&
          backendState.creates > 0
        )
          throw new Error("directory unavailable");
        return structuredClone(audit);
      },
      getDocument: async () => {
        directoryReads++;
        plcReads++;
        if (directoryFault === "document")
          throw Object.assign(new Error("PLC directory unavailable"), {
            status: 503,
          });
        return plc.formatDidDoc({
          did,
          ...plc.normalizeOp(audit.at(-1).operation),
        });
      },
      sendOperation: async (subject, operation) => {
        assert.equal(subject, did);
        // A released arrival keeps its rows as history; only the active one counts.
        const admissions = await query(
          db,
          "SELECT r.* FROM arrival_replay r JOIN arrivals a ON a.operation_id = r.operation_id WHERE a.active = 1",
        );
        const signed = await query(
          db,
          "SELECT s.* FROM arrival_signed_operations s JOIN arrivals a ON a.operation_id = s.operation_id WHERE a.active = 1",
        );
        assert.equal(
          admissions.filter((item) => item.method === incomingHandoffMethod)
            .length,
          1,
        );
        assert.equal(signed.length, 1);
        assert.deepEqual(JSON.parse(signed[0].operation), operation);
        publicationAttempts.push(structuredClone(operation));
        if (publicationMode === "lost-unapplied")
          throw new Error("response lost");
        if (publicationMode === "precondition-failed")
          throw new plc.PlcClientError(
            412,
            { message: "DID not registered" },
            "Request failed with status code 412",
          );
        if (publicationMode === "stale-predecessor")
          throw new plc.PlcClientError(
            412,
            { message: "If-Match does not match the most recent operation" },
            "Request failed with status code 412",
          );
        audit.push({
          did,
          cid: String(await cidForCbor(operation)),
          operation: structuredClone(operation),
          nullified: false,
          createdAt: new Date().toISOString(),
        });
        if (publicationMode === "lost-applied")
          throw new Error("response lost");
      },
      getLastOp: async () => {
        plcReads++;
        if (directoryFault === "head-race")
          return { ...predecessor, sig: "changed" };
        return mutation === "race"
          ? { ...predecessor, sig: "changed" }
          : audit.at(-1).operation;
      },
    },
  };
  const browserFlow = createBrowserFlow({
    db,
    config,
    provider: {
      deviceManager: { load: async () => ({ deviceId: "browser" }) },
    },
  });
  const request = { headers: { origin: config.issuer }, body: {} };
  request.body.csrf = (await browserFlow.loadBrowser(request)).csrf;
  let reservations = 0;
  const backendState = {
    exists: false,
    deactivated: false,
    creates: 0,
    pauses: 0,
    activations: 0,
    dataWrites: 0,
    calls: [],
    onActivate: null,
    mode: "normal",
    reservation: mutation,
    exactMove: null,
    kemReply: null,
    adminExtras: {},
  };

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = backendFetch({
    backendState,
    audit,
    did,
    handle,
    repository,
    expectedPlcEndpoint,
    targetEndpoint,
    database: () => db,
    arrivals,
    onReservation: () => {
      reservations++;
    },
  });
  const legacy = await createLegacy({ db, config, accounts });
  const composed = await composeIncomingArrival({
    db,
    arrivals,
    config,
    accounts,
    legacy,
    authentication,
    browserFlow,
    // Registry destinations speak through the controlled transport; the
    // TLS atmosphere fixtures pass the pinned transport instead.
    registryTransport:
      options.registryTransport ?? ((url, request) => fetch(url, request)),
  });
  return {
    get db() {
      return db;
    },
    legacy,
    storage,
    insertPlacedAccount: (row, userId) =>
      withPlacedAccountWrite({ db, placement, ownership }, row, (placed) =>
        storage.insertAccount({ ...row, ...placed }, userId),
      ),
    get placement() {
      return placement;
    },
    registryVerifier: registryVerifier,
    arrivals,
    backendState,
    async reopen() {
      await db.close();
      db = await open();
      placement = options.placement ?? seeded?.placement(db);
      return arrivalStorage();
    },
    request,
    config,
    hosts,
    principal,
    ownership,
    store,
    audit,
    publicationAttempts,
    setPublicationMode: (value) => {
      publicationMode = value;
    },
    /** "unavailable" makes the audit read answer 503; "document" makes the
     * document read answer 503; "head-race" moves the head
     * between observation reads; "" restores normal behaviour. */
    setDirectoryFault: (value) => {
      directoryFault = value;
    },
    directoryReads: () => directoryReads,
    plcReads: () => plcReads,
    credentialsIssued: () => credentialsIssued,
    async credential(method = incomingHandoffMethod, overrides = {}) {
      credentialsIssued++;
      if (overrides.jti !== undefined) {
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(
          JSON.stringify({ typ: "JWT", alg: "ES256K" }),
        ).toString("base64url");
        const payload = Buffer.from(
          JSON.stringify({
            iss: did,
            aud: config.serviceDid,
            lxm: method,
            iat: now,
            exp: now + 120,
            ...overrides,
          }),
        ).toString("base64url");
        const bytes = `${header}.${payload}`;
        return `Bearer ${bytes}.${Buffer.from(await source.sign(Buffer.from(bytes))).toString("base64url")}`;
      }
      return `Bearer ${await createServiceJwt({ iss: did, aud: config.serviceDid, lxm: method, keypair: source, ...overrides })}`;
    },
    did,
    predecessor,
    head,
    source,
    recovery,
    hot,
    setPlcSigner: (signer) => {
      accounts.plcSigner = signer;
    },
    repository,
    composed,
    reservations: () => reservations,
    sentCodes,
    verifications: () => verifications,
    prepare: (otp = "fresh-otp") =>
      composed.prepareArrival(request, otp, { did, handle }),
  };
}

export async function admitProvisioning(f, interruptHandoff = false) {
  const prepared = await f.prepare();
  const operation = await plc.signOperation(prepared.handoff, f.source);
  const dispatch = f.ownership.dispatch;
  if (interruptHandoff)
    f.ownership.dispatch = async () => {
      throw new Error("interrupted before handoff dispatch");
    };
  const handoff = f.composed.admitIncoming(f.request, {
    operationId: prepared.operationId,
    method: incomingHandoffMethod,
    body: { operation },
    presentation: await f.credential(),
    arrivalCode: prepared.arrivalCode,
  });
  if (interruptHandoff)
    await assert.rejects(handoff, /interrupted before handoff dispatch/);
  else await handoff;
  f.ownership.dispatch = dispatch;
  const { createInvites } =
    await import("../../../dist/src/features/account-registration/invites.mjs");
  const invites = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null },
  });
  const { code } = await invites.createInviteCode({ useCount: 1 });
  await f.composed.admitIncoming(f.request, {
    operationId: prepared.operationId,
    method: incomingCreationMethod,
    body: { handle, inviteCode: code },
    presentation: await f.credential(incomingCreationMethod),
    arrivalCode: prepared.arrivalCode,
  });
  return { ...prepared, inviteCode: code };
}

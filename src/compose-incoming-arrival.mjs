import { didDocForSession } from "./plc/session-document.js";
import { createServiceJwt } from "@atproto/xrpc-server";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createDurableArrivalProvisioning } from "./features/external-migration/provision-arrival.js";
import { createOperationOwnershipStore } from "./database/drizzle/operation-ownership.js";
import { DomainError } from "./accounts/errors.js";
import { createArrivalAdmission } from "./database/arrival-admission.js";
import { createInvites } from "./features/account-registration/invites.mjs";
import { createIncomingPreparation } from "./features/external-migration/prepare-arrival.js";
import { createProtocolChallenges } from "./accounts/challenges.mjs";
import { createPdsAccountClient } from "./pds/account-client.mjs";
import { authorizeRegistryTarget } from "./pds/registry-policy.mjs";
import { registryPdsFetch } from "./pds/registry-transport.mjs";
import { ArrivalPdsClient } from "./pds/arrival-client.js";
import { createIncomingAuthorization } from "./features/external-migration/incoming-authorization.js";
import { createArrivalLifecycle } from "./features/external-migration/manage-arrival.js";
import { createAuthenticatedArrival } from "./features/external-migration/submit-handoff.js";
import { createArrivalCredentials } from "./features/external-migration/arrival-credentials.js";
import { createArrivalActivation } from "./features/external-migration/activate-arrival.js";
import { createToolAdmission } from "./features/external-migration/tool-admission.js";
import { summarizeArrival } from "./features/external-migration/arrival-summary.js";
import { createArrivalStorage } from "./database/drizzle/migration-arrival.js";

/** Production arrival persistence over the application's account storage. The
 * placed account, saved-user binding and the later `provisioning` -> `active`
 * flip all go through the reviewed account authority, in the arrival's own
 * transactions. */
export function createIncomingArrivalStorage({ db, accounts }) {
  if (!accounts.placement) throw new Error("RegistryServingUnavailable");
  const storage = accounts.storage;
  // The registry offer is the only host authority for an arrival.
  return createArrivalStorage(
    db,
    {
      readAccount: (did) => storage.getByDid(did),
      readBinding: (did) => storage.getVerifiedBinding(did),
      reserveEmailClaim: (...args) => storage.reserveEmail(...args),
      reserveHandleClaim: (...args) => storage.reserveHandle(...args),
      recordSavedUserBinding: (did, userId) =>
        storage.bindPlacedAccount(did, userId),
      activatePlacedAccount: (did) => storage.activatePlacedAccount(did),
      insertPlacedAccount: (input) =>
        storage.insertAccount(
          {
            did: input.did,
            email: input.email,
            emailVerified: true,
            handle: input.handle,
            pdsId: input.pdsId,
            pdsUrl: input.pdsUrl,
            pdsRevision: input.pdsRevision,
            status: "provisioning",
            createdAt: new Date().toISOString(),
          },
          input.userId,
        ),
      placeReturningAccount: (input) => storage.placeReturningAccount(input),
    },
    (hostId, revision) => accounts.placement.offer(hostId, revision),
  );
}

/** The application's incoming-arrival feature: production storage, the real
 * browser authentication/CSRF producers and the one composition below. */
export async function createIncomingArrival({
  db,
  config,
  accounts,
  legacy,
  oauth,
  registryTransport = registryPdsFetch,
  onArrivalActivated,
}) {
  return composeIncomingArrival({
    db,
    arrivals: createIncomingArrivalStorage({ db, config, accounts }),
    config,
    accounts,
    legacy,
    authentication: oauth,
    registryTransport,
    onArrivalActivated,
    browserFlow: {
      loadBrowser: (request) => oauth.loadBrowser(request, request.res),
      checkCsrf: oauth.checkCsrf,
    },
  });
}

export async function composeIncomingArrival({
  db,
  arrivals,
  config,
  accounts,
  legacy,
  authentication,
  browserFlow,
  registryTransport = registryPdsFetch,
  onArrivalActivated,
}) {
  const invitation = await createInvites({ db, config, accounts });
  const { rateLimit } = await createProtocolChallenges({
    db,
    config,
    accounts,
  });
  const { internalAccess } = await createPdsAccountClient({
    db,
    config,
    accounts,
    registryTransport,
  });
  if (!accounts.placement || !accounts.registryVerifier)
    throw new Error("RegistryServingUnavailable");
  const placement = async (pdsId, revision) => {
    if (!Number.isSafeInteger(revision) || revision < 1) return undefined;
    return accounts.placement.resolve(pdsId, revision);
  };
  const arrivalBackend = (saved) => {
    const activePlcKey = accounts.plcSigner.publicKey();
    if (
      (saved.staged && saved.staged.entrywayKey !== activePlcKey) ||
      (!saved.staged &&
        (!Array.isArray(saved.approvedRotationKeys) ||
          !saved.approvedRotationKeys.includes(activePlcKey)))
    )
      throw new DomainError(
        "OperationConflict",
        409,
        "Restore the approved Entryway rotation key to continue this arrival",
      );
    const host = async () => {
      if (
        !Number.isSafeInteger(saved.pdsRevision) ||
        saved.pdsRevision < 1 ||
        typeof saved.stagedIncomingMigration !== "boolean" ||
        Boolean(saved.staged) !== saved.stagedIncomingMigration
      )
        throw new DomainError(
          "OperationConflict",
          409,
          "Arrival placement changed",
        );
      const pds = await accounts.placement.resolveMigration(
        saved.pdsId,
        saved.pdsRevision,
      );
      if (
        !pds ||
        pds.url !== saved.endpoint ||
        pds.stagedIncomingMigration !== saved.stagedIncomingMigration
      )
        throw new DomainError(
          "OperationConflict",
          409,
          "Arrival placement changed",
        );
      await authorizeRegistryTarget(
        accounts.placement,
        accounts.registryVerifier,
        { ...pds, revision: saved.pdsRevision },
      );
      return pds;
    };
    const withClient = async (work) => {
      const pds = await host();
      const transport = new ArrivalPdsClient({
        endpoint: pds.internalUrl,
        did: saved.did,
        fetch: async (url, options) => {
          await authorizeRegistryTarget(
            accounts.placement,
            accounts.registryVerifier,
            { ...pds, revision: saved.pdsRevision },
          );
          return registryTransport(
            url,
            options,
            accounts.registryVerifier,
            1_000_000,
          );
        },
      });
      const authorization = () =>
        `Basic ${Buffer.from(`admin:${pds.adminPassword}`).toString("base64")}`;
      const serviceAuthorization = async (method) =>
        `Bearer ${await createServiceJwt({ iss: config.serviceDid, aud: pds.did, lxm: method, keypair: await Secp256k1Keypair.import(Buffer.from(config.jwtJwk.d, "base64url")) })}`;
      const bearer = async () =>
        `Bearer ${await internalAccess(saved, pds.did)}`;
      return work({
        pds,
        transport,
        authorization,
        serviceAuthorization,
        bearer,
      });
    };
    return {
      authorizeAttempt: async (_claim, descriptor, begin) =>
        db.transact(async () => {
          const current = await host();
          if (descriptor.target !== current.url)
            throw new DomainError(
              "OperationConflict",
              409,
              "Arrival placement changed",
            );
          return begin();
        }),
      validate: async () => {
        await host();
      },
      assertStagingEnabled: () => {
        if (saved.stagedIncomingMigration !== true)
          throw new DomainError(
            "OperationConflict",
            409,
            "The saved destination is not configured for staged creation",
          );
      },
      installedSigningKey: () =>
        withClient(async ({ transport, bearer }) =>
          transport.installedSigningKey(await bearer()),
        ),
      installedKemKey: () =>
        withClient(async ({ transport, bearer }) =>
          transport.installedKemKey(await bearer()),
        ),
      installedKeys: () =>
        withClient(async ({ transport, bearer }) =>
          transport.installedKeys(await bearer()),
        ),
      checkAccountStatus: () =>
        withClient(async ({ transport, bearer }) =>
          transport.checkAccountStatus(await bearer()),
        ),
      updateHandle: (handle) =>
        withClient(({ transport, authorization }) =>
          transport.updateAccountHandle(authorization, handle),
        ),
      checkStagedReadiness: (afterCutover) =>
        withClient(async ({ transport, bearer }) =>
          transport.checkStagedReadiness(
            await bearer(),
            saved.signingKey,
            afterCutover,
          ),
        ),
      inspect: () =>
        withClient(({ transport, authorization }) =>
          transport.getAccountInfo(authorization),
        ),
      create: (operation) =>
        withClient(async ({ transport, serviceAuthorization }) =>
          transport.createAccount({
            did: saved.did,
            handle: saved.handle,
            operation,
            ...(saved.staged
              ? {
                  authorization: await serviceAuthorization(
                    "com.atproto.server.createAccount",
                  ),
                }
              : {}),
          }),
        ),
      pause: () =>
        withClient(({ transport, authorization }) =>
          transport.pauseAccount(authorization),
        ),
      activate: () =>
        withClient(({ transport, authorization, serviceAuthorization }) =>
          transport.activateAccount(
            saved.staged
              ? () =>
                  serviceAuthorization("com.atproto.admin.updateSubjectStatus")
              : authorization,
          ),
        ),
      reserveKemKey: () =>
        withClient(({ transport }) => transport.reserveKemKey(saved.did)),
      reserveSigningKey: () =>
        withClient(({ transport }) => transport.reserveSigningKey(saved.did)),
    };
  };
  const prepareArrival = createIncomingPreparation({
    arrivals,
    authentication,
    checkCsrf: browserFlow.checkCsrf,
    loadBrowser: browserFlow.loadBrowser,
    rateLimit,
    offerPds: () => accounts.placement.offer(),
    assertArrivalHandle: accounts.assertArrivalHandle,
    plcClient: accounts.plcClient,
    entrywayKey: accounts.plcSigner.publicKey(),
    entrywayDid: config.serviceDid,
  });
  const lifecycle = createArrivalLifecycle({
    plcClient: accounts.plcClient,
    arrivals,
    ownership: accounts.ownership,
    authentication,
    checkCsrf: browserFlow.checkCsrf,
    loadBrowser: browserFlow.loadBrowser,
    rateLimit,
    onArrivalActivated,
  });
  const verify = createIncomingAuthorization({
    serviceDid: config.serviceDid,
    readDirectory: (did) => accounts.plcClient.getDocument(did),
  });
  const admission = createArrivalAdmission({ db, arrivals, invitation });
  const authenticated = createAuthenticatedArrival({
    arrivals,
    ownership: accounts.ownership,
    transact: (work) => db.transact(work),
    admitCreation: admission.admitCreation,
    assertStagingEnabled: (saved) =>
      arrivalBackend(saved).assertStagingEnabled(),
    checkStagedReadiness: (saved) =>
      arrivalBackend(saved).checkStagedReadiness(false),
    installedKemKey: (saved) => arrivalBackend(saved).installedKemKey(),
    provision: createDurableArrivalProvisioning({
      arrivals,
      ownership: accounts.ownership,
      receipts: createOperationOwnershipStore(db),
      client: accounts.plcClient,
      signer: accounts.plcSigner,
      bindPending: admission.bindPending,
      backend: arrivalBackend,
      placement: accounts.placement,
      readAccount: (did) => accounts.storage.getByDid(did),
    }),
    verify,
    client: accounts.plcClient,
    digestKey: config.betterAuthSecret,
    receipts: createOperationOwnershipStore(db),
    placement: accounts.placement,
    validateDestination: (saved) => arrivalBackend(saved).validate(),
    authorizeDestinationAttempt:
      (saved) => async (_claim, _descriptor, begin) =>
        db.transact(async () => {
          await arrivalBackend(saved).validate();
          return begin();
        }),
  });
  // Browser callables: browser authentication supplies the saved user, never
  // claim.resource or a user ID from the request body.
  const savedUser = async (request) => {
    const browser = await browserFlow.loadBrowser(request);
    browserFlow.checkCsrf(request, browser);
    const principal = await authentication.requireSession(request);
    if (!principal?.emailVerified)
      throw new DomainError(
        "AccountMismatch",
        403,
        "A verified saved browser owner is required",
      );
    return principal.userId;
  };
  const credentials = createArrivalCredentials({
    arrivals,
    ownership: accounts.ownership,
    transact: (work) => db.transact(work),
    signer: legacy.arrivalSessions,
    readAccount: (did) => accounts.storage.getByDid(did),
    readBinding: (did) => accounts.storage.getVerifiedBinding(did),
    readDocument: (did) => didDocForSession(accounts.plcClient, did),
    placement,
    authentication,
    checkCsrf: browserFlow.checkCsrf,
    loadBrowser: browserFlow.loadBrowser,
    rateLimit,
    onArrivalActivated,
  });
  // Tool surfaces carry no cookie. Accepted by both developers: the
  // current arrival code selects the arrival and its saved user (see
  // tool-admission.ts); browser surfaces below keep the browser-bound forms.
  const toolAdmission = createToolAdmission({
    arrivals,
    ownership: accounts.ownership,
    admit: authenticated.admit,
    continueCreation: authenticated.continueCreation,
    issueCreationSession: credentials.issueCreationSession,
    // An exact replay re-sends the same password, so an existing credential on
    // the arrival's own account is already this request's. The install itself
    // is conditional in one authority transaction, so concurrent replays and a
    // late installer after activation cannot overwrite or revoke anything.
    setArrivalPassword: async ({
      did,
      operationId,
      userId,
      password,
      owner,
      version,
    }) => {
      if (!(await legacy.hasPassword(did)))
        await legacy.installInitialPassword(did, password, {
          isPending: (account) =>
            accounts.storage.hasPendingExternalMigration(account.did),
          // Inside the install transaction: the arrival's claim fence and its
          // saved state must still be the ones this execution resumed.
          assertOwner: async () => {
            await db.assertOperationFence(owner);
            const current = await arrivals.readArrivalAggregate(
              operationId,
              userId,
            );
            if (
              !current ||
              current.arrival.version !== version ||
              current.arrival.cancelledAt !== null ||
              current.progress.completedAt !== null
            )
              throw new DomainError(
                "OperationLeaseLost",
                409,
                "The arrival changed; retry after reconciliation",
              );
          },
        });
    },
  });
  const activation = createArrivalActivation({
    arrivals,
    ownership: accounts.ownership,
    receipts: createOperationOwnershipStore(db),
    transact: (work) => db.transact(work),
    plcClient: accounts.plcClient,
    accounts: {
      getByDid: (did) => accounts.storage.getByDid(did),
      getVerifiedBinding: (did) => accounts.storage.getVerifiedBinding(did),
    },
    placement,
    backend: arrivalBackend,
    authorizeAccess: credentials.identifyArrivalAccess,
    identifyConfirmation: credentials.identifyActivationConfirmation,
    revokeFamilies: (ids) =>
      legacy.arrivalSessions.revoke(ids, "arrival-completed"),
    assertCredentialLive: (familyId) =>
      legacy.arrivalSessions.assertLive(familyId),
    authentication,
    checkCsrf: browserFlow.checkCsrf,
    loadBrowser: browserFlow.loadBrowser,
    rateLimit,
    onArrivalActivated,
  });
  return {
    ...admission,
    prepareArrival,
    submitIncomingHandoff: toolAdmission.submitHandoff,
    createIncomingAccount: toolAdmission.createAccount,
    /** Secret-free state for the saved user's own arrival; a read needs the
     * verified session but no CSRF token. Another user's arrival is not found. */
    describeArrival: async (request, operationId) => {
      const principal = await authentication.requireSession(request);
      if (!principal?.emailVerified)
        throw new DomainError(
          "AccountMismatch",
          403,
          "A verified saved browser owner is required",
        );
      const aggregate =
        typeof operationId === "string" && operationId.length <= 200
          ? await arrivals.readArrivalAggregate(operationId, principal.userId)
          : null;
      if (!aggregate)
        throw new DomainError("AccountNotFound", 404, "Arrival not found");
      return summarizeArrival(aggregate);
    },
    /** A fresh sign-in code for the saved user's own email, on the existing
     * challenge budget. */
    sendArrivalCode: async (request) => {
      const userId = await savedUser(request);
      const principal = await authentication.requireSession(request);
      await rateLimit(`incoming-code:${userId}`);
      await authentication.sendSignInCode(principal.email);
      return {};
    },
    // Tracked migration credentials and the one guarded activation.
    issueArrivalSession: async (request, operationId, expectedVersion) =>
      credentials.issueArrivalSession(
        await savedUser(request),
        operationId,
        expectedVersion,
      ),
    issueCreationSession: credentials.issueCreationSession,
    refreshArrivalSession: credentials.refreshArrivalSession,
    recoverArrivalSession: credentials.recoverArrivalSession,
    authorizeArrivalAccess: credentials.authorizeArrivalAccess,
    activateArrivalAsUser: activation.activateArrivalAsUser,
    activateArrivalWithCredential: activation.activateArrivalWithCredential,
    renewArrival: lifecycle.renew,
    reapproveArrival: lifecycle.reapprove,
    cancelArrival: lifecycle.cancel,
    admitIncoming: async (request, input) =>
      authenticated.admit({
        ...input,
        userId: await savedUser(request),
      }),
    reconcileArrival: async (request, operationId) =>
      authenticated.reconcile({
        operationId,
        userId: await savedUser(request),
      }),
    continueCreation: async (request, operationId) =>
      authenticated.continueCreation({
        operationId,
        userId: await savedUser(request),
      }),
    continueHandoff: async (request, operationId) =>
      authenticated.continueHandoff({
        operationId,
        userId: await savedUser(request),
      }),
  };
}

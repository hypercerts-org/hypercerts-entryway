import { noExternalResult } from "./operation-ownership.js";
import {
  ensureValidHandle,
  isValidDid,
  isValidHandle,
  isValidTld,
} from "@atproto/syntax";
import { validateHostedHandle } from "./input-schema.js";
import { isUnderHostedDomain } from "./hosted-domain.js";
import { domainNamesDid } from "./own-domain.js";
import { createRateLimit } from "./rate-limit.js";
import {
  DEFAULT_RESERVED_HANDLES,
  isReservedHandle,
} from "./reserved-handles.js";
import { HttpError } from "../http/http-error.mjs";
import { registryXrpc } from "../pds/client.mjs";
import { authorizeRegistryAttempt } from "../pds/registry-policy.mjs";
import { pdsVerifierPolicy } from "../pds/registry-targets.mjs";
import {
  registryPdsTarget,
  registryPdsFetch,
} from "../pds/registry-transport.mjs";

/** The failures whose name and message a PDS chose. */
const pdsRefusals = new WeakSet();

export function createAccountPrimitives({
  db,
  config,
  storage,
  ownership,
  placement,
  registryVerifier,
  registryTransport = registryPdsFetch,
  handleDomains = async () => config.handleDomains,
  reservedHandles = async () => DEFAULT_RESERVED_HANDLES,
}) {
  const claimHandle = async (handle, did) =>
    await storage.reserveHandle(handle, did);
  // Callers pass untrusted values (hostnames, JWT subjects, login input), so
  // anything that is neither a DID nor a handle is simply not found. Email is
  // the exception: one email can belong to several DIDs, so it fails loudly
  // without revealing whether any account exists; email callers use
  // storage.listByEmail and decide.
  const get = async (id) => {
    if (typeof id !== "string") return null;
    if (isValidDid(id)) return await storage.getByDid(id);
    if (isValidHandle(id)) return await storage.getByHandle(id);
    if (id.includes("@"))
      throw new HttpError(
        400,
        "InvalidRequest",
        "Identify the account by DID or handle, not an email address",
      );
    return null;
  };
  const list = async () => await storage.listAccounts();
  const save = async (row) => await storage.saveAccount(row);
  const pdsFor = async (row) => {
    if (!Number.isSafeInteger(row.pdsRevision) || row.pdsRevision < 1)
      throw new HttpError(
        409,
        "AccountUnavailable",
        "The saved data server is unavailable",
      );
    // A settled account follows its host's active revision.
    const pds = await placement.resolveAuthenticatedCurrent(
      row.pdsId,
      row.pdsRevision,
      (revision) => pdsVerifierPolicy(revision, registryVerifier),
    );
    if (!pds || row.pdsUrl !== pds.url)
      throw new HttpError(
        409,
        "AccountUnavailable",
        "The saved data server is unavailable",
      );
    return pds;
  };
  const rateLimit = createRateLimit(db);
  const pdsAdmin = async (row) => {
    const p = await pdsFor(row);
    const credentials = await placement.resolveMigration(row.pdsId, p.revision);
    if (
      !p ||
      !credentials ||
      credentials.url !== p.url ||
      credentials.internalUrl !== p.internalUrl
    )
      throw new HttpError(
        409,
        "AccountUnavailable",
        "The saved data server is unavailable",
      );
    const basicCredentials = Buffer.from(
      `admin:${credentials.adminPassword}`,
    ).toString("base64");
    const authorization = `Basic ${basicCredentials}`;
    const call = async (method, input) => {
      await pdsFor(row);
      try {
        return await registryXrpc(
          p.internalUrl,
          method,
          input,
          authorization,
          registryVerifier,
          registryTransport,
        );
      } catch (error) {
        if (error instanceof HttpError) pdsRefusals.add(error);
        throw error;
      }
    };
    return { p, call };
  };
  const admin = async (row, nsid, body, { previousHandle } = {}) => {
    const { p, call } = await pdsAdmin(row);
    registryPdsTarget(
      new URL(`/xrpc/${nsid}`, p.internalUrl),
      registryVerifier,
      1024 * 1024,
    );
    return ownership.dispatch(
      {
        step: nsid,
        target: p.url ?? p.internalUrl,
        method: nsid,
        intent: body,
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          p,
        ),
      },
      {
        ...noExternalResult,
        send: () => call(nsid, body),
        observe: async () => {
          let observed;
          try {
            observed = await call(
              `com.atproto.admin.getAccountInfo?did=${encodeURIComponent(row.did)}`,
              undefined,
            );
          } catch (error) {
            if (
              error.error === "NotFound" &&
              nsid === "com.atproto.admin.deleteAccount"
            )
              return { state: "applied", result: {} };
            throw error;
          }
          if (observed.did !== row.did) return { state: "diverged" };
          if (nsid === "com.atproto.admin.deleteAccount")
            return { state: "unapplied" };
          if (nsid === "com.atproto.admin.updateAccountHandle")
            return {
              state:
                observed.handle === body.handle
                  ? "applied"
                  : observed.handle === (previousHandle ?? row.handle)
                    ? "unapplied"
                    : "diverged",
              result: {},
            };
          if (nsid === "com.atproto.admin.updateSubjectStatus")
            return {
              state:
                Boolean(observed.deactivatedAt) === body.deactivated.applied
                  ? "applied"
                  : "unapplied",
              result: {},
            };
          return { state: "diverged" };
        },
      },
    );
  };
  const journal = async (event) =>
    await db.set("operations", event.id, {
      ...event,
      authorityOperationId: ownership.currentClaim.operationId,
    });
  /** Where an unfinished move takes the account, or null without one. */
  const unfinishedMoveTarget = async (did) => {
    const operation = await db.get("migration:operations", `migrate:${did}`);
    return operation && !["complete", "refused"].includes(operation.phase)
      ? operation.targetPdsId
      : null;
  };
  const assertNoMigration = async (did) => {
    const target = await unfinishedMoveTarget(did);
    const external = await storage.hasPendingExternalMigration(did);
    if (target !== null || external)
      throw new HttpError(
        409,
        "MigrationPending",
        "Finish the pending PDS migration before changing this account",
      );
  };
  // A reserved label cannot be newly taken; a handle its DID already holds or
  // has claimed stays valid, and import never calls this.
  const assertHandleNotReserved = async (
    handle,
    did,
    knownClaim,
    knownDomains,
  ) => {
    const claim =
      knownClaim === undefined
        ? await storage.getHandleClaim(handle)
        : knownClaim;
    if (did && claim === did) return;
    if (
      isReservedHandle(
        handle,
        await reservedHandles(),
        knownDomains ?? (await handleDomains()),
      )
    )
      throw new HttpError(409, "HandleNotAvailable", "This handle is reserved");
  };
  const assertHandleSyntax = (handle) => {
    if (typeof handle !== "string")
      throw new HttpError(400, "InvalidHandle", "Invalid handle");
    if (config.publicHandles && !config.publicHandles.includes(handle))
      throw new HttpError(
        400,
        "InvalidHandle",
        "Choose one of the configured tunnel handles",
      );
    if (handle !== handle.toLowerCase())
      throw new HttpError(400, "InvalidHandle", "Use a lowercase handle");
    try {
      ensureValidHandle(handle);
    } catch {
      throw new HttpError(400, "InvalidHandle", "Invalid handle");
    }
  };
  const assertUnclaimedHandlePolicy = (
    handle,
    domains,
    { hosted, ownDomain },
  ) => {
    if (!hosted && !ownDomain)
      throw new HttpError(
        400,
        "UnsupportedDomain",
        "This service does not host that handle domain",
      );
    if (!hosted && !isValidTld(handle))
      throw new HttpError(
        400,
        "InvalidHandle",
        "This top-level domain cannot be used in a handle",
      );
    if (!hosted) return;
    try {
      validateHostedHandle(handle, domains);
    } catch {
      throw new HttpError(
        400,
        "InvalidHandle",
        "Hosted handle labels must contain 3 to 18 characters",
      );
    }
  };
  const validateHandle = async (handle, did, { ownDomain = false } = {}) => {
    assertHandleSyntax(handle);
    const claim = await storage.getHandleClaim(handle);
    // One snapshot serves both checks, so the hosted-domain and reservation
    // decisions cannot see different lists.
    const domains = await handleDomains();
    const hosted = isUnderHostedDomain(handle, domains);
    const claimed = Boolean(did) && claim === did;
    // A handle this DID already holds was admitted earlier. Changing the domain
    // list must not strand it or a pending change that has claimed it.
    if (!claimed)
      assertUnclaimedHandlePolicy(handle, domains, { hosted, ownDomain });
    await assertHandleNotReserved(handle, did, claim, domains);
    if (claim && claim !== did)
      throw new HttpError(
        409,
        "HandleNotAvailable",
        "This handle is already reserved",
      );
    const existing = await get(handle);
    if (existing && existing.did !== did)
      throw new HttpError(
        409,
        "HandleNotAvailable",
        "This handle is already reserved",
      );
    return { hosted, claimed };
  };
  const assertDomainNames = async (handle, did) => {
    if (!(await domainNamesDid(handle, did)))
      throw new HttpError(
        400,
        "InvalidRequest",
        `The domain does not point to this account. Publish a DNS TXT record _atproto.${handle} with the value did=${did}, or serve ${did} at https://${handle}/.well-known/atproto-did`,
      );
  };
  const pdsCannotSeeDomain = () =>
    new HttpError(
      400,
      "InvalidRequest",
      "Your data server cannot see the domain's record yet. Nothing was changed. Try again later.",
    );
  /** What the caller is told when the PDS could not be asked about a domain, or
   * refused it. Nothing that the PDS says is in it. */
  const domainCheckFailure = (error) => {
    if (pdsRefusals.has(error)) {
      if (error.status === 400 || error.status === 409)
        return new HttpError(
          error.status,
          error.status === 400 ? "InvalidRequest" : "AccountUnavailable",
          "The data server refused this handle. Nothing was changed.",
        );
    } else if (
      (error instanceof HttpError && error.status === 409) ||
      error?.code === "PdsTargetNotAllowed"
    )
      return error;
    return new HttpError(
      503,
      "UpstreamUnavailable",
      "The data server did not answer",
    );
  };
  const assertPdsResolvesDomain = async (call, row, handle) => {
    let resolved;
    try {
      resolved = await call(
        `com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
        undefined,
      );
    } catch (error) {
      if (pdsRefusals.has(error) && error.status === 400)
        throw pdsCannotSeeDomain();
      throw domainCheckFailure(error);
    }
    if (resolved?.did !== row.did) throw pdsCannotSeeDomain();
  };
  /** Everything that must hold before a domain handle is signed: the domain names
   * the account, for Entryway and for its PDS. When `probePds` is true, the PDS
   * makes its own lookup and compares the DID document last. Normally the
   * document cannot name the handle yet, and that one refusal means the PDS will
   * accept it once it is published: the answer is `false`. When the document
   * already names the handle before the probe, callers pass `probePds: false` so
   * the PDS is checked read-only via `resolveHandle` before Entryway commits
   * durable pending state and dispatches the PDS write. */
  const proveOwnDomain = async (row, handle, { probePds = true } = {}) => {
    await rateLimit(`own-domain:${row.did}`, 10, 300_000);
    await assertDomainNames(handle, row.did);
    await ownership.assertActive();
    const { call } = await pdsAdmin(row);
    if (!probePds) {
      await assertPdsResolvesDomain(call, row, handle);
      return false;
    }
    try {
      await call("com.atproto.admin.updateAccountHandle", {
        did: row.did,
        handle,
      });
      return true;
    } catch (error) {
      if (pdsRefusals.has(error) && error.status === 400) {
        if (error.message === "Handle does not match DID doc") return false;
        if (error.message === "External handle did not resolve to DID")
          throw pdsCannotSeeDomain();
      }
      throw domainCheckFailure(error);
    }
  };
  // A migrating account meets the rules of a handle change. A handle the DID
  // still holds here from an earlier stay was proven or hosted then.
  const assertArrivalHandle = async (handle, did) => {
    const { hosted, claimed } = await validateHandle(handle, did, {
      ownDomain: true,
    });
    if (
      storage.hasForeignHandleReservation &&
      (await storage.hasForeignHandleReservation(handle, did))
    )
      throw new HttpError(
        409,
        "HandleNotAvailable",
        "This handle is already reserved",
      );
    if (!hosted && !claimed) await assertDomainNames(handle, did);
  };
  const serialized = (
    did,
    fn,
    intent = { kind: "account-local", request: {} },
  ) => ownership.accountStep(did, intent, fn);
  return {
    ownership,
    handleDomains,
    claimHandle,
    get,
    list,
    save,
    pdsFor,
    admin,
    journal,
    assertNoMigration,
    unfinishedMoveTarget,
    validateHandle,
    proveOwnDomain,
    assertArrivalHandle,
    serialized,
    storage,
  };
}

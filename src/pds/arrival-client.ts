import { parseDidKey } from "@atproto/crypto";
import { DomainError } from "../accounts/errors.js";
import {
  isReservedKemKey,
  reportsNoKemReservation,
  reserveKemKeyMethod,
} from "./xrpc-response.js";

/** A stock PDS holds the reserved repository private key. This client only ever
 * receives public key material and never persists a returned session. */
const responseLimit = 1_000_000;

const upstreamFailure = (method: string, status: number): DomainError =>
  new DomainError(
    "AccountUnavailable",
    502,
    `The selected PDS failed ${method} with status ${status}`,
  );

const invalidResponse = (method: string): DomainError =>
  new DomainError(
    "AccountUnavailable",
    502,
    `The selected PDS returned an invalid ${method} response`,
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Admin observations must not carry credentials, including in relatedRecords.
 * Stock public additive fields remain allowed; this is not a content scanner. */
function rejectAdminCredentials(value: unknown, method: string): void {
  const remaining: unknown[] = [value];
  const credentialFields = new Set([
    "privatekey",
    "privatekeys",
    "accessjwt",
    "refreshjwt",
    "signingsecret",
  ]);
  while (remaining.length > 0) {
    const current = remaining.pop();
    if (Array.isArray(current)) remaining.push(...current);
    else if (isRecord(current))
      for (const [field, child] of Object.entries(current)) {
        if (credentialFields.has(field.toLowerCase()))
          throw invalidResponse(method);
        remaining.push(child);
      }
  }
}

const supportedRepositoryKey = /^did:key:zQ3sh[1-9A-HJ-NP-Za-km-z]{44}$/;

/** Validate a reservation result as a supported public secp256k1 did:key. */
export function reservationSigningKey(value: unknown): string {
  const method = "com.atproto.server.reserveSigningKey";
  if (!isRecord(value) || typeof value.signingKey !== "string")
    throw invalidResponse(method);
  if (!supportedRepositoryKey.test(value.signingKey))
    throw invalidResponse(method);
  try {
    parseDidKey(value.signingKey);
  } catch {
    throw invalidResponse(method);
  }
  return value.signingKey;
}

async function readPublicJson(
  response: Response,
  method: string,
): Promise<unknown> {
  const content = await response.text().catch(() => "");
  if (!response.ok) throw upstreamFailure(method, response.status);
  if (content.length > responseLimit) throw invalidResponse(method);
  if (!content.trim()) return {};
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw invalidResponse(method);
  }
}

/** For arrival maintainers: stock transport creates with the saved signed move,
 * then inspects and pauses through composition's administrator authorization
 * callbacks without storing an administrator secret on this client. */
export class ArrivalPdsClient {
  public constructor(
    private readonly options: {
      readonly endpoint: string;
      readonly did: string;
      readonly fetch?: typeof fetch;
    },
  ) {}
  /** Configured administrator credentials stay in composition's signing closure. */
  public async getAccountInfo(
    authorization: () => string | Promise<string>,
  ): Promise<{ did: string; handle: string; deactivated: boolean } | null> {
    const method = "com.atproto.admin.getAccountInfo";
    const url = this.#url(method);
    url.searchParams.set("did", this.options.did);
    const response = await (this.options.fetch ?? fetch)(url, {
      headers: { authorization: await authorization() },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    // Stock NotFound is an authenticated XRPC InvalidRequest (400), not
    // necessarily HTTP 404. Neither transport errors nor other errors mean absent.
    if (response.status === 400 || response.status === 404) {
      const value: unknown = await response.json().catch(() => null);
      if (isRecord(value) && value.error === "NotFound") return null;
      throw upstreamFailure(method, response.status);
    }
    const value = await readPublicJson(response, method);
    rejectAdminCredentials(value, method);
    if (
      !isRecord(value) ||
      value.did !== this.options.did ||
      typeof value.handle !== "string" ||
      typeof value.indexedAt !== "string" ||
      !Number.isFinite(Date.parse(value.indexedAt)) ||
      (value.deactivatedAt !== undefined &&
        (typeof value.deactivatedAt !== "string" ||
          !Number.isFinite(Date.parse(value.deactivatedAt))))
    )
      throw invalidResponse(method);
    return {
      did: value.did,
      handle: value.handle,
      deactivated: value.deactivatedAt !== undefined,
    };
  }
  public async pauseAccount(authorization: () => string): Promise<void> {
    await this.#setDeactivated(authorization, true);
  }
  /** The existing lifecycle hook with `applied: false`; stock `activateAccount`
   * delegates to Entryway, so this administrator call is the one backend effect
   * of guarded activation. */
  public async activateAccount(
    authorization: () => string | Promise<string>,
  ): Promise<void> {
    await this.#setDeactivated(authorization, false);
  }
  /** Updates a retained deactivated actor's handle before returning to active
   * placement on the same managed PDS. */
  public async updateAccountHandle(
    authorization: () => string | Promise<string>,
    handle: string,
  ): Promise<void> {
    const method = "com.atproto.admin.updateAccountHandle";
    const response = await (this.options.fetch ?? fetch)(this.#url(method), {
      method: "POST",
      headers: {
        authorization: await authorization(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ did: this.options.did, handle }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    rejectAdminCredentials(await readPublicJson(response, method), method);
  }
  async #setDeactivated(
    authorization: () => string | Promise<string>,
    applied: boolean,
  ): Promise<void> {
    const method = "com.atproto.admin.updateSubjectStatus";
    const response = await (this.options.fetch ?? fetch)(this.#url(method), {
      method: "POST",
      headers: {
        authorization: await authorization(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: {
          $type: "com.atproto.admin.defs#repoRef",
          did: this.options.did,
        },
        deactivated: { applied },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    rejectAdminCredentials(await readPublicJson(response, method), method);
  }
  #url(method: string): URL {
    return new URL(`/xrpc/${method}`, this.options.endpoint);
  }
  /** Stock reservation is unauthenticated and echoes neither DID nor host: the
   * caller binds the result through its own durable intent, not this response. */
  public async reserveSigningKey(did: string): Promise<string> {
    const method = "com.atproto.server.reserveSigningKey";
    const response = await (this.options.fetch ?? fetch)(this.#url(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    return reservationSigningKey(await readPublicJson(response, method));
  }
  /** The destination's reserved `#atproto_kem` key, filed under the DID so
   * creation with the saved move finds it. Undefined only when the destination
   * definitively has no such method (it then holds no KEM key); any other
   * failure propagates so the move never silently omits a key it should name. */
  public async reserveKemKey(
    did: string,
    authorization?: string,
  ): Promise<string | undefined> {
    const method = reserveKemKeyMethod;
    const response = await (this.options.fetch ?? fetch)(this.#url(method), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ did }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      if (
        reportsNoKemReservation(
          response.status,
          isRecord(body) ? body.error : undefined,
          isRecord(body) ? body.message : undefined,
        )
      )
        return undefined;
      throw upstreamFailure(method, response.status);
    }
    const value = await readPublicJson(response, method);
    if (!isRecord(value) || !isReservedKemKey(value.kemKey))
      throw invalidResponse(method);
    return value.kemKey;
  }
  async #query(
    method: string,
    authorization: string,
    params?: URLSearchParams,
  ): Promise<Record<string, unknown>> {
    const url = this.#url(method);
    if (params) url.search = params.toString();
    const value = await readPublicJson(
      await (this.options.fetch ?? fetch)(url, {
        headers: { authorization },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }),
      method,
    );
    if (!isRecord(value)) throw invalidResponse(method);
    return value;
  }

  public async installedSigningKey(authorization: string): Promise<string> {
    return (await this.installedKeys(authorization)).signingKey;
  }

  /** The destination's reserved `#atproto_kem` key; undefined when its
   * recommended credentials name none. Any other failure propagates. The
   * reference handler names the key only when the account holds one and a
   * 0.5.x staged host holds none, so this is deliberately not the
   * `reserveKemKey` rule: a missing key is "none", not a failure. */
  public async installedKemKey(
    authorization: string,
  ): Promise<string | undefined> {
    return (await this.installedKeys(authorization)).kemKey;
  }

  public async installedKeys(
    authorization: string,
  ): Promise<{ signingKey: string; kemKey: string | undefined }> {
    const method = "com.atproto.identity.getRecommendedDidCredentials";
    const { verificationMethods } = await this.#query(method, authorization);
    if (
      !isRecord(verificationMethods) ||
      typeof verificationMethods.atproto !== "string" ||
      (verificationMethods.atproto_kem !== undefined &&
        typeof verificationMethods.atproto_kem !== "string")
    )
      throw invalidResponse(method);
    return {
      signingKey: verificationMethods.atproto,
      kemKey: verificationMethods.atproto_kem,
    };
  }

  public async checkAccountStatus(
    authorization: string,
  ): Promise<{ activated: boolean; validDid: boolean }> {
    const method = "com.atproto.server.checkAccountStatus";
    const status = await this.#query(method, authorization);
    if (
      typeof status.activated !== "boolean" ||
      typeof status.validDid !== "boolean"
    )
      throw invalidResponse(method);
    return { activated: status.activated, validDid: status.validDid };
  }

  /** The destination checks its own repository and PLC resolution. The client
   * independently compares the transferred data with its retained source. */
  public async checkStagedReadiness(
    authorization: string,
    signingKey: string,
    afterCutover: boolean,
  ): Promise<void> {
    const missing = "com.atproto.repo.listMissingBlobs";
    const [status, key, { blobs }] = await Promise.all([
      this.#query("com.atproto.server.checkAccountStatus", authorization),
      this.installedSigningKey(authorization),
      this.#query(missing, authorization, new URLSearchParams({ limit: "1" })),
    ]);
    if (!Array.isArray(blobs)) throw invalidResponse(missing);
    const incompleteBlobs =
      typeof status.expectedBlobs === "number" &&
      typeof status.importedBlobs === "number" &&
      status.importedBlobs < status.expectedBlobs;
    const emptyCommit =
      typeof status.repoCommit === "string" && status.repoCommit.length === 0;
    if (emptyCommit)
      throw new DomainError(
        "OperationConflict",
        409,
        "Destination repository data is missing (empty commit); import the repository before continuing",
      );
    if (blobs.length > 0 || incompleteBlobs)
      throw new DomainError(
        "OperationConflict",
        409,
        "Destination blob data is incomplete; upload missing blobs before continuing",
      );
    if (status.validDid !== afterCutover)
      throw new DomainError(
        "OperationConflict",
        409,
        afterCutover
          ? "Destination DID publication is still pending; wait for PLC resolution before continuing"
          : "Destination DID is already pointing at this host before cutover",
      );
    if (!afterCutover && status.activated !== false)
      throw new DomainError(
        "OperationConflict",
        409,
        "Destination account is already activated",
      );
    if (key !== signingKey)
      throw new DomainError(
        "OperationConflict",
        409,
        "Destination signing key does not match the prepared arrival",
      );
  }

  /** Stock creation consumes the PDS-local reservation, publishes the supplied
   * move and returns an active session. Only the public facts are retained. */
  public async createAccount(input: {
    did: string;
    handle: string;
    operation?: unknown;
    authorization?: string;
  }): Promise<{ did: string; handle: string }> {
    const method = "com.atproto.server.createAccount";
    const response = await (this.options.fetch ?? fetch)(this.#url(method), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(input.authorization ? { authorization: input.authorization } : {}),
      },
      body: JSON.stringify({
        did: input.did,
        handle: input.handle,
        plcOp: input.operation,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    const value = await readPublicJson(response, method);
    if (
      !isRecord(value) ||
      value.did !== input.did ||
      value.handle !== input.handle ||
      typeof value.accessJwt !== "string" ||
      typeof value.refreshJwt !== "string"
    )
      throw invalidResponse(method);
    return { did: value.did, handle: value.handle };
  }
}

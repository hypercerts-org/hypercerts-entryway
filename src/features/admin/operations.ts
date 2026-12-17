import { isValidDid } from "@atproto/syntax";
import type { AdminStore } from "../../database/admin-store.port.js";
import { isOtpCharset, isOtpLength } from "../../accounts/otp-policy.js";
import type { RuntimeSettingsStore } from "../../database/runtime-settings.port.js";
import type { ResendWebhookSettingsStore } from "../../database/resend-webhook-settings.port.js";
import type {
  PdsHost,
  PdsHostRevision,
  PdsRegistryStore,
} from "../../database/pds-registry.port.js";
import type {
  PdsOutboundReceipt,
  PdsVerifierPolicyStatus,
} from "../../database/pds-registry-checks.port.js";
import { isHandleMode } from "../../accounts/handle-mode.js";
import { HttpError } from "../../http/http-error.mjs";
import { createRegistryErrorMapper } from "../../http/registry-errors.js";
import { equalSecret } from "../../secret-equality.js";
import type { VerifierPolicyAction } from "./types.js";
import { isResendWebhookSecret } from "../../mail/resend-webhook-secret.js";

const RELEASE_COUNTS = [
  "retainedSources",
  "reservedKeys",
  "deletedAccounts",
] as const;

const RELEASE_ACKNOWLEDGEMENTS = [
  "returnNoLongerPossible",
  "operatorOwnsPdsDataAndBackups",
  "spacesDataNotCarried",
] as const;

const RELEASE_NOTE =
  "Released by the operator. Nothing was removed from any PDS; the retained copies and their backups stay with the operator.";

const HOST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_PATTERN = /^[0-9a-f-]{36}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export const mapAdminHttpError = createRegistryErrorMapper({
  responses: [
    [
      "PdsRetirementBlocked",
      [
        409,
        "PdsRetirementBlocked",
        "Something on this host blocks its retirement; inspect retirement blockers to see what remains",
      ],
    ],
    [
      "AdminAlreadyExists",
      [409, "AdminAlreadyExists", "That DID is already an administrator"],
    ],
    ["AdminNotFound", [404, "AdminNotFound", "Administrator not found"]],
    [
      "LastAdminCannotBeRemoved",
      [
        409,
        "LastAdminCannotBeRemoved",
        "Cannot remove the last remaining administrator",
      ],
    ],
    [
      "AdminNotAuthorized",
      [403, "Forbidden", "Account is not an administrator"],
    ],
    [
      "TrustedClientAlreadyExists",
      [
        409,
        "TrustedClientAlreadyExists",
        "That client_id is already whitelisted",
      ],
    ],
    [
      "TrustedClientNotFound",
      [404, "TrustedClientNotFound", "Whitelisted client_id not found"],
    ],
  ],
  invalidCodes: [
    "InvalidAdminDid",
    "InvalidTrustedClientUrl",
    "InvalidRuntimeSettingKey",
    "InvalidRuntimeSettingValue",
  ],
  invalidMessage: "Invalid admin request",
});

function invalid(message = "Invalid admin request"): HttpError {
  return new HttpError(400, "InvalidRequest", message);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isObjectRecord(value)) return false;
  const present = Object.keys(value);
  return (
    present.length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function assertHostId(value: unknown): string {
  if (typeof value !== "string" || !HOST_ID_PATTERN.test(value))
    throw invalid("Provide a valid hostId");
  return value;
}

function validReleasePayload(body: unknown): body is {
  expectedLifecycleVersion: number;
  expectedObligations: Record<(typeof RELEASE_COUNTS)[number], number>;
  acknowledgements: Record<(typeof RELEASE_ACKNOWLEDGEMENTS)[number], true>;
  commandKey: string;
} {
  if (
    !hasExactKeys(body, [
      "expectedLifecycleVersion",
      "expectedObligations",
      "acknowledgements",
      "commandKey",
    ])
  )
    return false;
  if (
    !Number.isSafeInteger(body.expectedLifecycleVersion) ||
    (body.expectedLifecycleVersion as number) < 0
  )
    return false;
  if (!hasExactKeys(body.expectedObligations, RELEASE_COUNTS)) return false;
  const obligations = body.expectedObligations as Record<string, unknown>;
  if (
    !RELEASE_COUNTS.every(
      (name) =>
        Number.isSafeInteger(obligations[name]) &&
        (obligations[name] as number) >= 0,
    )
  )
    return false;
  if (!hasExactKeys(body.acknowledgements, RELEASE_ACKNOWLEDGEMENTS))
    return false;
  const acks = body.acknowledgements as Record<string, unknown>;
  if (!RELEASE_ACKNOWLEDGEMENTS.every((name) => acks[name] === true))
    return false;
  return (
    typeof body.commandKey === "string" &&
    body.commandKey.length > 0 &&
    body.commandKey.length <= 128
  );
}

function verifierPolicyAction(
  host: PdsHost,
  policy: PdsVerifierPolicyStatus | null,
  last: PdsOutboundReceipt | null,
): VerifierPolicyAction | null {
  if (!policy?.current || !policy.intended) return null;
  const changed = policy.current.fingerprint !== policy.intended.fingerprint;
  if (host.association !== "associated")
    return changed || policy.current.revision !== policy.intended.revision
      ? "advance"
      : null;
  // Placement, authenticated calls, departures and health sampling all refuse
  // a retired host before they read its policy, so no step unblocks anything.
  if (host.lifecycle === "retired") return null;
  if (!changed && policy.authorized !== false) return null;
  // The transition, the serving check and reauthorization all refuse while a
  // successor is staged.
  if (host.stagedRevision !== host.activeRevision) return "resolve-successor";
  if (changed) return "advance";
  return last?.reason === "ok" &&
    !last.expired &&
    last.revision === host.activeRevision &&
    last.verifierPolicyGeneration === policy.current.generation
    ? "reauthorize"
    : "check";
}

export interface AdminOperationsDependencies {
  config: {
    issuer: string;
    serviceDid: string;
    jwtPublicHex: string;
    plcRotationKeyDid: string;
    adminPassword: string;
    adminSeedDid?: string;
  };
  adminStore: AdminStore;
  runtimeSettingsStore?: RuntimeSettingsStore;
  resendWebhook?: ResendWebhookSettingsStore;
  resolveHandle: (raw: unknown) => Promise<{ handle: string; did: string }>;
  trust: () => {
    issuer: string;
    serviceDid: string;
    jwtPublicKeyHex: string;
    plcRotationKeyDid: string;
  };
  keyring?: unknown;
  keyStatus: () => Promise<Record<string, unknown>>;
  registry: PdsRegistryStore & {
    readOutbound: (hostId: string, revision: number) => Promise<string>;
    revokeInbound: (hostId: string, revision: number) => Promise<unknown>;
    rewrapAll: (activeKeyId: string) => Promise<unknown>;
    stageHostWithCredentials: (
      input: unknown,
      expectedRevision: number,
      idempotencyKey: string,
    ) => Promise<PdsHostRevision>;
    readManifest: (hostId: string, revision: number) => Promise<unknown>;
  };
  checks?: {
    begin: (
      hostId: string,
      expectedRevision: number,
    ) => Promise<{ attemptId: string; revision: PdsHostRevision }>;
    complete: (
      hostId: string,
      revision: number,
      attemptId: string,
      observation: unknown,
    ) => Promise<unknown>;
    status: (
      hostId: string,
    ) => Promise<{ pending: boolean; last: PdsOutboundReceipt | null }>;
    policyStatus: (hostId: string) => Promise<PdsVerifierPolicyStatus>;
    transitionPolicy: (
      hostId: string,
      revision: number,
      expectedGeneration: number,
      fingerprint: string,
    ) => Promise<unknown>;
  };
  outboundCheck?: (
    revision: PdsHostRevision,
    password: string,
  ) => Promise<unknown>;
  enrollment?: {
    status: (hostId: string) => Promise<unknown>;
    successor: (
      hostId: string,
    ) => Promise<{ candidate: unknown; unfinished: unknown }>;
    attest: (hostId: string, body: unknown) => Promise<unknown>;
    associate: (hostId: string, body: unknown) => Promise<unknown>;
    promote: (hostId: string, body: unknown) => Promise<unknown>;
    withdraw: (hostId: string, body: unknown) => Promise<unknown>;
    reauthorize: (hostId: string, body: unknown) => Promise<unknown>;
  };
  health?: {
    status: (hostId: string) => Promise<unknown>;
  };
  incidents?: {
    status: (hostId: string) => Promise<unknown>;
  };
  retirement?: (hostId: string) => Promise<unknown>;
  retention?: {
    release: (
      hostId: string,
      body: unknown,
    ) => Promise<Record<string, unknown>>;
    status: (hostId: string) => Promise<unknown>;
  };
  drain?: {
    start: (hostId: string, body: unknown) => Promise<unknown>;
    status: (hostId: string) => Promise<unknown>;
    cancel: (
      hostId: string,
      drainId: string,
      expectedVersion: number,
    ) => Promise<unknown>;
  };
  phase?: {
    read: () => Promise<{ phase: string; generation: number }>;
    activate: (
      expectedGeneration: number,
      commandKey: string,
    ) => Promise<{ phase: string; generation: number }>;
    transitionPdsLifecycle: (
      hostId: string,
      command: string,
      revision: number,
      expectedLifecycleVersion: number,
      commandKey: string,
    ) => Promise<unknown>;
  };
}

// Value rules for runtime settings that features read. Keys without a rule are stored as given.
const RUNTIME_SETTING_RULES: Record<string, (value: unknown) => boolean> = {
  defaultHandleMode: isHandleMode,
  otpLength: isOtpLength,
  otpCharset: isOtpCharset,
};

export function createAdminOperations(deps: AdminOperationsDependencies) {
  const {
    config,
    adminStore,
    runtimeSettingsStore,
    resendWebhook,
    resolveHandle,
    trust,
    keyring,
    keyStatus,
    registry,
    checks,
    outboundCheck,
    enrollment,
    health,
    incidents,
    retirement,
    retention,
    drain,
    phase,
  } = deps;

  /**
   * Fleet rows tolerate a host restaged after listing, or saved manifests that
   * no longer match this node's trust settings; the host page reports those.
   */
  async function listedPolicyAction(host: PdsHost) {
    if (!checks) return null;
    const [policy, outbound] = await Promise.all([
      checks.policyStatus(host.hostId).catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message === "PdsHostRevisionConflict"
        )
          return null;
        throw error;
      }),
      checks.status(host.hostId),
    ]);
    return verifierPolicyAction(host, policy, outbound.last);
  }

  return {
    async getAuthorityPhase() {
      if (!phase)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Authority phase service is unavailable",
        );
      return phase.read();
    },

    async activateAuthority(body: unknown) {
      if (!phase)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Authority phase service is unavailable",
        );
      if (
        !hasExactKeys(body, ["expectedGeneration", "commandKey"]) ||
        !Number.isSafeInteger(body.expectedGeneration) ||
        typeof body.commandKey !== "string"
      )
        throw invalid("Provide expectedGeneration and commandKey");
      return phase.activate(body.expectedGeneration as number, body.commandKey);
    },

    getPublicTrust() {
      return trust();
    },

    async getKeyringStatus() {
      return keyStatus();
    },

    async rewrapKeyring(body: unknown) {
      if (!keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry keyring is not configured",
        );
      if (
        !hasExactKeys(body, ["activeKeyId"]) ||
        typeof body.activeKeyId !== "string" ||
        !body.activeKeyId ||
        body.activeKeyId.length > 256
      )
        throw invalid("Provide a valid activeKeyId");
      // The registry also re-wraps the Resend webhook signing secret.
      return registry.rewrapAll(body.activeKeyId);
    },

    async listPdsHosts() {
      const hosts: PdsHost[] = await registry.listHosts();
      const enriched = await Promise.all(
        hosts.map(async (host) => {
          const revNumber = host.activeRevision ?? host.stagedRevision;
          const [rev, hostHealth, hostIncident, hostDrain, policyAction] =
            await Promise.all([
              registry.readHostRevision(host.hostId, revNumber),
              health ? health.status(host.hostId) : Promise.resolve(null),
              incidents ? incidents.status(host.hostId) : Promise.resolve(null),
              drain ? drain.status(host.hostId) : Promise.resolve(null),
              listedPolicyAction(host),
            ]);
          return {
            ...host,
            serviceDid: rev?.serviceDid ?? null,
            publicUrl: rev?.publicUrl ?? null,
            internalUrl: rev?.internalUrl ?? null,
            stagedIncomingMigration: rev?.stagedIncomingMigration ?? false,
            hasPendingSuccessor:
              host.activeRevision !== null &&
              host.stagedRevision !== host.activeRevision,
            health: hostHealth,
            incident: hostIncident,
            drain: hostDrain,
            policyAction,
          };
        }),
      );
      return { hosts: enriched };
    },

    async getPdsHost(rawHostId: unknown) {
      const hostId = assertHostId(rawHostId);
      const host = await registry.readHost(hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      const successor = enrollment
        ? await enrollment.successor(host.hostId)
        : { candidate: null, unfinished: null };
      const [
        staged,
        active,
        hostRetirement,
        hostRetention,
        hostDrain,
        outbound,
        hostHealth,
        hostIncident,
        attestation,
        manifest,
        policy,
      ] = await Promise.all([
        registry.readHostRevision(host.hostId, host.stagedRevision),
        host.activeRevision === null
          ? Promise.resolve(null)
          : registry.readHostRevision(host.hostId, host.activeRevision),
        retirement ? retirement(host.hostId) : Promise.resolve(null),
        retention ? retention.status(host.hostId) : Promise.resolve(null),
        drain ? drain.status(host.hostId) : Promise.resolve(null),
        checks
          ? checks.status(host.hostId)
          : Promise.resolve({ pending: false, last: null }),
        health ? health.status(host.hostId) : Promise.resolve(null),
        incidents ? incidents.status(host.hostId) : Promise.resolve(null),
        enrollment ? enrollment.status(host.hostId) : Promise.resolve(null),
        registry.readManifest(host.hostId, host.stagedRevision),
        checks ? checks.policyStatus(host.hostId) : Promise.resolve(null),
      ]);
      return {
        host,
        staged,
        active,
        candidate: successor.candidate,
        unfinished: successor.unfinished,
        retirement: hostRetirement,
        retention: hostRetention,
        drain: hostDrain,
        outbound,
        inbound: "unproven",
        health: hostHealth,
        incident: hostIncident,
        attestation,
        manifest,
        policy,
        policyAction: verifierPolicyAction(host, policy, outbound.last),
      };
    },

    async stagePdsHost(body: unknown) {
      if (!keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry staging is not configured",
        );
      if (
        !hasExactKeys(body, [
          "host",
          "credentials",
          "expectedRevision",
          "idempotencyKey",
        ])
      )
        throw invalid("Invalid stage host payload");
      const hostInput = body.host;
      const credentialsInput = body.credentials;
      if (
        !(
          hasExactKeys(hostInput, [
            "hostId",
            "serviceDid",
            "publicUrl",
            "internalUrl",
            "order",
          ]) ||
          hasExactKeys(hostInput, [
            "hostId",
            "serviceDid",
            "publicUrl",
            "internalUrl",
            "order",
            "stagedIncomingMigration",
          ])
        ) ||
        (hostInput.stagedIncomingMigration !== undefined &&
          typeof hostInput.stagedIncomingMigration !== "boolean") ||
        !isObjectRecord(credentialsInput) ||
        !Object.keys(credentialsInput).every((key) =>
          ["outboundPassword", "inboundToken"].includes(key),
        ) ||
        ![
          hostInput.hostId,
          hostInput.serviceDid,
          hostInput.publicUrl,
          hostInput.internalUrl,
          body.idempotencyKey,
          ...Object.values(credentialsInput),
        ].every(
          (value) =>
            typeof value === "string" &&
            value.length > 0 &&
            value.length <= 2048,
        ) ||
        !HOST_ID_PATTERN.test(hostInput.hostId as string) ||
        !isValidDid(hostInput.serviceDid as string) ||
        !Number.isSafeInteger(hostInput.order) ||
        !Number.isSafeInteger(body.expectedRevision) ||
        (body.expectedRevision as number) < 0
      )
        throw invalid("Invalid host configuration or credentials");

      const outboundPassword = credentialsInput.outboundPassword as
        string | undefined;
      const inboundToken = credentialsInput.inboundToken as string | undefined;
      const reserved = [config.adminPassword].filter(
        (value) => typeof value === "string" && value.length > 0,
      );
      const supplied = [outboundPassword, inboundToken].filter(
        (value): value is string => value !== undefined,
      );
      if (
        (outboundPassword !== undefined &&
          inboundToken !== undefined &&
          equalSecret(outboundPassword, inboundToken)) ||
        reserved.some((value) =>
          supplied.some((secret) => equalSecret(value, secret)),
        )
      )
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry credential conflicts with existing authority",
        );

      const staged = await registry.stageHostWithCredentials(
        { host: hostInput, credentials: credentialsInput },
        body.expectedRevision as number,
        body.idempotencyKey as string,
      );
      return { staged };
    },

    async checkPdsHost(body: unknown) {
      if (!keyring || !checks || !outboundCheck)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      if (
        !hasExactKeys(body, ["hostId", "expectedRevision"]) ||
        !Number.isSafeInteger(body.expectedRevision) ||
        (body.expectedRevision as number) < 1
      )
        throw invalid("Provide hostId and expectedRevision");
      const hostId = assertHostId(body.hostId);
      const { attemptId, revision } = await checks.begin(
        hostId,
        body.expectedRevision as number,
      );
      const password = await registry.readOutbound(
        revision.hostId,
        revision.revision,
      );
      const observation = await outboundCheck(revision, password);
      const receipt = await checks.complete(
        revision.hostId,
        revision.revision,
        attemptId,
        observation,
      );
      return {
        outbound: { pending: false, last: receipt },
        inbound: "unproven",
        association:
          (await registry.readHost(revision.hostId))?.association ??
          "unassociated",
      };
    },

    async attestPdsHost(body: unknown) {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "revision",
          "receiptId",
          "idempotencyKey",
          "emptyStock",
          "manifestApplied",
          "callbackCredentialApplied",
          "restartedBeforeCheck",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128 ||
        typeof body.receiptId !== "string" ||
        !UUID_PATTERN.test(body.receiptId) ||
        ![
          body.emptyStock,
          body.manifestApplied,
          body.callbackCredentialApplied,
          body.restartedBeforeCheck,
        ].every((value) => value === true)
      )
        throw invalid(
          "All attestation confirmations and a valid receiptId are required",
        );
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return enrollment.attest(hostId, payload);
    },

    async associatePdsHost(body: unknown) {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "revision",
          "attestationId",
          "idempotencyKey",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128 ||
        typeof body.attestationId !== "string" ||
        !UUID_PATTERN.test(body.attestationId)
      )
        throw invalid(
          "Provide hostId, revision, attestationId, and idempotencyKey",
        );
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return enrollment.associate(hostId, payload);
    },

    async promotePdsHost(body: unknown) {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      const baseKeys = [
        "hostId",
        "revision",
        "receiptId",
        "idempotencyKey",
        "configurationApplied",
        "restartedBeforeCheck",
      ] as const;
      if (
        !(
          hasExactKeys(body, baseKeys) ||
          hasExactKeys(body, [...baseKeys, "modeDeclared"])
        ) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 2 ||
        typeof body.receiptId !== "string" ||
        !UUID_PATTERN.test(body.receiptId) ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128 ||
        body.configurationApplied !== true ||
        body.restartedBeforeCheck !== true ||
        (body.modeDeclared !== undefined && body.modeDeclared !== true)
      )
        throw invalid(
          "Provide valid successor promotion confirmations and receiptId",
        );
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return enrollment.promote(hostId, payload);
    },

    async withdrawPdsHost(body: unknown) {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      if (
        !hasExactKeys(body, ["hostId", "revision", "commandKey"]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 2 ||
        typeof body.commandKey !== "string" ||
        !body.commandKey ||
        body.commandKey.length > 128
      )
        throw invalid("Provide hostId, revision (>= 2), and commandKey");
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return enrollment.withdraw(hostId, payload);
    },

    async reauthorizePdsHost(body: unknown) {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "revision",
          "policyGeneration",
          "receiptId",
          "idempotencyKey",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        !Number.isSafeInteger(body.policyGeneration) ||
        (body.policyGeneration as number) < 1 ||
        typeof body.receiptId !== "string" ||
        !UUID_PATTERN.test(body.receiptId) ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128
      )
        throw invalid("Provide valid reauthorization parameters");
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return enrollment.reauthorize(hostId, payload);
    },

    async getPdsPolicy(rawHostId: unknown) {
      if (!checks)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      const hostId = assertHostId(rawHostId);
      return checks.policyStatus(hostId);
    },

    async transitionPdsPolicy(body: unknown) {
      if (!checks)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "revision",
          "expectedGeneration",
          "fingerprint",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        !Number.isSafeInteger(body.expectedGeneration) ||
        (body.expectedGeneration as number) < 0 ||
        typeof body.fingerprint !== "string" ||
        !SHA256_HEX_PATTERN.test(body.fingerprint)
      )
        throw invalid(
          "Provide hostId, revision, expectedGeneration, and sha256 fingerprint",
        );
      const hostId = assertHostId(body.hostId);
      return {
        policy: await checks.transitionPolicy(
          hostId,
          body.revision as number,
          body.expectedGeneration as number,
          body.fingerprint,
        ),
      };
    },

    async revokePdsCallback(body: unknown) {
      if (
        !hasExactKeys(body, ["hostId", "revision"]) ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1
      )
        throw invalid("Provide hostId and revision");
      const hostId = assertHostId(body.hostId);
      return registry.revokeInbound(hostId, body.revision as number);
    },

    async transitionPdsLifecycle(body: unknown) {
      if (!phase)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Authority phase service is unavailable",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "command",
          "revision",
          "expectedLifecycleVersion",
          "commandKey",
        ]) ||
        typeof body.command !== "string" ||
        !Number.isSafeInteger(body.revision) ||
        !Number.isSafeInteger(body.expectedLifecycleVersion) ||
        typeof body.commandKey !== "string"
      )
        throw invalid(
          "Provide hostId, command, revision, expectedLifecycleVersion, and commandKey",
        );
      const hostId = assertHostId(body.hostId);
      return phase.transitionPdsLifecycle(
        hostId,
        body.command,
        body.revision as number,
        body.expectedLifecycleVersion as number,
        body.commandKey,
      );
    },

    async getPdsDrain(rawHostId: unknown) {
      if (!drain)
        throw new HttpError(
          409,
          "OperationConflict",
          "Host draining is only available in registry-serving mode",
        );
      const hostId = assertHostId(rawHostId);
      if (!(await registry.readHost(hostId)))
        throw new HttpError(404, "NotFound", "Host not found");
      return drain.status(hostId);
    },

    async startPdsDrain(body: unknown) {
      if (!drain)
        throw new HttpError(
          409,
          "OperationConflict",
          "Host draining is only available in registry-serving mode",
        );
      if (
        !hasExactKeys(body, [
          "hostId",
          "revision",
          "expectedLifecycleVersion",
          "targetHostId",
          "commandKey",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        !Number.isSafeInteger(body.expectedLifecycleVersion) ||
        typeof body.targetHostId !== "string" ||
        !body.targetHostId ||
        typeof body.commandKey !== "string" ||
        !body.commandKey
      )
        throw invalid(
          "Provide hostId, revision, expectedLifecycleVersion, targetHostId, and commandKey",
        );
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      return drain.start(hostId, payload);
    },

    async cancelPdsDrain(body: unknown) {
      if (!drain)
        throw new HttpError(
          409,
          "OperationConflict",
          "Host draining is only available in registry-serving mode",
        );
      if (
        !hasExactKeys(body, ["hostId", "drainId", "expectedVersion"]) ||
        typeof body.drainId !== "string" ||
        !body.drainId ||
        !Number.isSafeInteger(body.expectedVersion) ||
        (body.expectedVersion as number) < 1
      )
        throw invalid("Provide hostId, drainId, and expectedVersion");
      const hostId = assertHostId(body.hostId);
      return drain.cancel(hostId, body.drainId, body.expectedVersion as number);
    },

    async getPdsRetirement(rawHostId: unknown) {
      if (!retention)
        throw new HttpError(
          409,
          "OperationConflict",
          "Retention status is only available in registry-serving mode",
        );
      const hostId = assertHostId(rawHostId);
      if (!(await registry.readHost(hostId)))
        throw new HttpError(404, "NotFound", "Host not found");
      return retention.status(hostId);
    },

    async releasePdsRetention(body: unknown) {
      if (!retention)
        throw new HttpError(
          409,
          "OperationConflict",
          "Retention release is only available in registry-serving mode",
        );
      if (!isObjectRecord(body))
        throw invalid("Provide a retention release object");
      const hostId = assertHostId(body.hostId);
      const { hostId: _ignored, ...payload } = body;
      if (!validReleasePayload(payload))
        throw invalid(
          "Provide valid retention counts, all acknowledgements, and commandKey",
        );
      return {
        ...(await retention.release(hostId, payload)),
        note: RELEASE_NOTE,
      };
    },

    async listAdmins() {
      return { admins: await adminStore.listAdmins() };
    },

    async addAdmin(body: unknown, actorDid: string | null) {
      if (!isObjectRecord(body))
        throw invalid("Provide a DID or AT Protocol handle");
      const keys = Object.keys(body);
      if (
        keys.length !== 1 ||
        (!Object.hasOwn(body, "did") && !Object.hasOwn(body, "handle"))
      )
        throw invalid("Provide exactly one of did or handle");
      let did: string;
      let resolvedHandle: string | null = null;
      if (Object.hasOwn(body, "did")) {
        if (typeof body.did !== "string" || !isValidDid(body.did.trim()))
          throw invalid("Provide a valid DID");
        did = body.did.trim();
      } else {
        const resolved = await resolveHandle(body.handle);
        did = resolved.did;
        resolvedHandle = resolved.handle;
      }
      const admin = await adminStore.addAdmin(did, actorDid);
      return { admin, resolvedHandle };
    },

    async removeAdmin(body: unknown) {
      if (
        !hasExactKeys(body, ["did"]) ||
        typeof body.did !== "string" ||
        !isValidDid(body.did.trim())
      )
        throw invalid("Provide a valid DID");
      return adminStore.removeAdmin(body.did.trim());
    },

    async resolveAtprotoHandle(rawHandle: unknown) {
      return resolveHandle(rawHandle);
    },

    async listTrustedClients() {
      if (!runtimeSettingsStore) return { clients: [] };
      return { clients: await runtimeSettingsStore.listTrustedClients() };
    },

    async addTrustedClient(body: unknown, actorDid: string | null) {
      if (!runtimeSettingsStore)
        throw new HttpError(
          409,
          "OperationConflict",
          "Runtime settings store is unavailable",
        );
      if (
        !hasExactKeys(body, ["clientId"]) ||
        typeof body.clientId !== "string"
      )
        throw invalid("Provide a valid clientId URL");
      const client = await runtimeSettingsStore.addTrustedClient(
        body.clientId.trim(),
        actorDid,
      );
      return { client };
    },

    async removeTrustedClient(body: unknown) {
      if (!runtimeSettingsStore)
        throw new HttpError(
          409,
          "OperationConflict",
          "Runtime settings store is unavailable",
        );
      if (
        !hasExactKeys(body, ["clientId"]) ||
        typeof body.clientId !== "string"
      )
        throw invalid("Provide a valid clientId URL");
      return runtimeSettingsStore.removeTrustedClient(body.clientId.trim());
    },

    async getRuntimeSettings() {
      const resendWebhookStatus = resendWebhook
        ? await resendWebhook.status()
        : { enabled: false, configured: false };
      if (!runtimeSettingsStore)
        return { settings: [], resendWebhook: resendWebhookStatus };
      return {
        settings: await runtimeSettingsStore.listSettings(),
        resendWebhook: resendWebhookStatus,
      };
    },

    /** Never echoes the secret, in the result or in an error. */
    async setResendWebhook(body: unknown, actorDid: string | null) {
      if (!resendWebhook)
        throw new HttpError(
          409,
          "OperationConflict",
          "Resend webhook settings are unavailable",
        );
      if (
        !isObjectRecord(body) ||
        !Object.keys(body).every(
          (key) => key === "enabled" || key === "secret",
        ) ||
        typeof body.enabled !== "boolean" ||
        (body.secret !== undefined && typeof body.secret !== "string")
      )
        throw invalid("Provide enabled and, optionally, a signing secret");
      const secret = body.secret === "" ? undefined : body.secret;
      if (secret !== undefined && !isResendWebhookSecret(secret))
        throw invalid("The signing secret must look like whsec_<base64>");
      if (secret !== undefined && !keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry keyring is not configured",
        );
      if (secret === undefined && !(await resendWebhook.status()).configured) {
        if (body.enabled)
          throw invalid("Provide the signing secret before enabling");
        return { enabled: false, configured: false };
      }
      return resendWebhook.save(
        { enabled: body.enabled, ...(secret === undefined ? {} : { secret }) },
        actorDid,
      );
    },

    async updateRuntimeSettings(body: unknown, actorDid: string | null) {
      if (!runtimeSettingsStore)
        throw new HttpError(
          409,
          "OperationConflict",
          "Runtime settings store is unavailable",
        );
      if (
        !isObjectRecord(body) ||
        !isObjectRecord(body.settings) ||
        Object.keys(body).length !== 1
      )
        throw invalid("Provide a settings object");
      for (const [key, value] of Object.entries(body.settings)) {
        const rule = RUNTIME_SETTING_RULES[key];
        if (rule && !rule(value)) throw invalid(`Invalid value for ${key}`);
      }
      return runtimeSettingsStore.updateSettings(body.settings, actorDid);
    },
  };
}

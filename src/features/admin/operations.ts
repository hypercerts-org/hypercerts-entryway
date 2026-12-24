import { isValidDid } from "@atproto/syntax";
import {
  ACCOUNT_ATTENTION,
  ACCOUNT_STATUSES,
  type AccountDirectory,
  type AccountSearch,
} from "../../database/account-directory.port.js";
import type {
  AdminScope,
  AdminStore,
} from "../../database/admin-store.port.js";
import type {
  ExternalAttempt,
  OperatorRecovery,
} from "../../database/operation-ownership.port.js";
import {
  ACCOUNT_LIST_CHANGED,
  accountCursor,
  accountSearchTerm,
  parseAccountLimit,
  parseAccountPosition,
  parseEmailSearch,
  queryText,
} from "../../accounts/account-query.js";
import {
  HAS_CONSOLE_ACCESS,
  outOfScope,
  refuseConsoleAccount,
  type AdminAuthority,
} from "../../accounts/admin-audit.js";
import { DomainError } from "../../accounts/errors.js";
import {
  MAX_APP_PASSWORDS,
  normalizeImportedAppPassword,
} from "../../accounts/app-password-rules.js";
import {
  HANDLE_DOMAINS_SETTING,
  isHandleDomains,
  removedHandleDomains,
  resolveHandleDomains,
} from "../../accounts/handle-domains.js";
import {
  RESERVED_HANDLES_SETTING,
  isReservedHandles,
} from "../../accounts/reserved-handles.js";
import { isOtpCharset, isOtpLength } from "../../accounts/otp-policy.js";
import {
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  isLegalUrl,
} from "../../accounts/legal-links.js";
import type { RuntimeSettingsStore } from "../../database/runtime-settings.port.js";
import type { PdsKeyRotationStore } from "../../database/pds-key-rotation.port.js";
import { storeOnboardingKey } from "../../plc/onboarding-key.js";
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
import {
  PdsImportError,
  type PdsImportAccountInput,
  type PdsImportAppPasswordInput,
  type PdsImportStore,
} from "../../database/pds-import.port.js";
import { isValidAtprotoScryptHash } from "../../authentication/password-crypto.mjs";
import type {
  ImportAccountVerifyItem,
  ReadImportAccountInfosResult,
} from "../../pds/import-account-infos.js";
import type { HandleDomainUsage } from "../../database/handle-domain-usage.port.js";
import type { OperatorGroupStore } from "../../database/operator-groups.port.js";
import {
  adminKeyDigest,
  newAdminKey,
} from "../../database/admin-key-digest.js";
import type {
  AdminKey,
  AdminKeyStore,
} from "../../database/admin-keys.port.js";
import {
  GATEWAY_COMMANDS,
  KEY_PRESETS,
  isGrantable,
  isKeyPreset,
} from "../../http/admin-gateway-commands.js";
import { writeContainer } from "../../http/ucan/container.js";
import { isSupportedDidKey } from "../../http/ucan/envelope.js";
import type { UcanRootSigner } from "../../http/ucan/root-signer.js";
import { isHandleMode } from "../../accounts/handle-mode.js";
import { HttpError } from "../../http/http-error.mjs";
import { createRegistryErrorMapper } from "../../http/registry-errors.js";
import { equalSecret } from "../../secret-equality.js";
import { normalizeHandleInput } from "./auth.js";
import type {
  AdminAccountActions,
  AdminAccountAttempt,
  AdminAccountCredentialCounts,
  AdminAccountDetail,
  AdminAccountListItem,
  AdminAccountMove,
  AdminCaller,
  AdminAccountMoveView,
  AdminHealthSummary,
  AdminIncidentSummary,
  AdminInvites,
  AdminKeyView,
  CreatedAdminKey,
  AdminPdsHostStatus,
  VerifierPolicyAction,
} from "./types.js";
import { MailDeliveryError } from "../../mail/create-mail.js";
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
// Of a key with a secret, or the CID of a root Delegation.
const KEY_ID_PATTERN = /^(?:[A-Za-z0-9_-]{22}|bafyrei[a-z2-7]{52})$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const MAX_IMPORT_BATCH_SIZE = 50;

const EMPTY_STOCK_ATTEST_KEYS = [
  "hostId",
  "revision",
  "receiptId",
  "idempotencyKey",
  "emptyStock",
  "manifestApplied",
  "callbackCredentialApplied",
  "restartedBeforeCheck",
] as const;

const EXISTING_STOCK_ATTEST_KEYS = [
  "hostId",
  "revision",
  "receiptId",
  "idempotencyKey",
  "onboardingMode",
  "exportDigest",
  "expectedAccountCount",
  "manifestApplied",
  "callbackCredentialApplied",
  "restartedBeforeCheck",
] as const;

const START_IMPORT_KEYS = [
  "hostId",
  "revision",
  "exportDigest",
  "expectedAccountCount",
  "commandKey",
] as const;

const IMPORT_ACCOUNT_KEYS = [
  "did",
  "handle",
  "email",
  "emailConfirmedAt",
  "status",
  "createdAt",
] as const;

const IMPORT_APP_PASSWORD_KEYS = [
  "name",
  "passwordScrypt",
  "createdAt",
  "privileged",
] as const;

const ROTATION_KEY_MESSAGE =
  "Provide a valid rotation key reference for this host. Check the server key directory and file permissions.";

export interface PdsImportDiagnosticItem {
  /** Null when the submitted item has no syntactically valid DID. */
  did: string | null;
  code: string;
  /** Position within the submitted batch; absent for live-verification mismatches. */
  index?: number | undefined;
}

class PdsImportConflictHttpError extends HttpError {
  readonly mismatches?: readonly PdsImportDiagnosticItem[] | undefined;
  readonly conflicts?: readonly PdsImportDiagnosticItem[] | undefined;

  constructor(
    error: "PdsImportVerificationFailed" | "PdsImportBatchConflict",
    message: string,
    extras: {
      mismatches?: readonly PdsImportDiagnosticItem[] | undefined;
      conflicts?: readonly PdsImportDiagnosticItem[] | undefined;
    },
  ) {
    super(409, error, message);
    if (extras.mismatches !== undefined) {
      this.mismatches = extras.mismatches;
    }
    if (extras.conflicts !== undefined) {
      this.conflicts = extras.conflicts;
    }
  }
}

/** What the operator has to fix, by registry error code. */
const REJECTED_INPUT = {
  InvalidPdsRegistryCredential:
    "Invalid registry credential: the inbound callback token must be 32 random bytes in base64url (43 characters, no padding), and a host that is not yet associated needs both the outbound password and the inbound token",
  InvalidPdsHost:
    "Provide a host ID, a service DID and a whole-number placement order",
  InvalidPdsHostUrl:
    "The public and internal URLs must be http or https URLs without a username, password, query or fragment",
  PdsHostRevisionUnchanged:
    "Nothing differs from the active revision; change the configuration or supply a new credential",
  PdsModeDeclarationMismatch:
    "Declare an incoming migration mode change only when the staged revision changes the mode",
};

const REFUSED_ACTION = {
  AuthorityIdentityConflict:
    "This database belongs to a different Entryway issuer or service DID; restore the matching authority configuration before starting",
  PdsInboundCredentialConflict:
    "The inbound token or outbound password is already used by a stored registry credential, or the token was revoked for this host; use newly generated values",
  PdsEnrollmentConflict:
    "The attestation or association was refused: the outbound check receipt has expired or no longer matches the staged revision (run the check again), or the revision has staged incoming migration turned on, which a new host cannot use",
  PdsEnrollmentReferencesExist:
    "Accounts or other retained records already refer to this authority or host, so it cannot be enrolled as an empty PDS",
  PdsEnrollmentAliasConflict:
    "Another PDS host already uses this service DID or one of these URLs",
  AuthorityPhaseEnrollmentRequired:
    "Associate at least one PDS host (outbound check, attest, associate) before activating registry serving",
  AuthorityPhaseConflict:
    "The authority phase changed or is already active; reload the page",
  RegistryServingUnavailable:
    "Registry serving cannot start with this node's configuration: check that PDS_REGISTRY_TARGETS and PDS_REGISTRY_CA_FILE are set, and check the signing, PLC, DPoP and session settings",
  RegistrySigningKeyConflict:
    "JWT_SIGNING_KEY_JWK and JWT_PUBLIC_KEY_HEX are not a usable matching secp256k1 key pair",
  PdsLifecycleIneligible:
    "This host is not eligible for placement: it needs a current association and recent healthy samples",
  PdsLifecycleModeConflict:
    "Activate registry serving before changing a host's lifecycle",
  PdsHostRevisionConflict:
    "This host changed since the page was loaded; reload it and try again",
};

function respondWith(
  status: number,
  error: string,
  messages: Record<string, string>,
) {
  return Object.entries(messages).map(
    ([code, message]) => [code, [status, error, message]] as const,
  );
}

const baseMapAdminHttpError = createRegistryErrorMapper({
  responses: [
    ...respondWith(400, "InvalidRequest", REJECTED_INPUT),
    ...respondWith(409, "OperationConflict", REFUSED_ACTION),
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
    ["NotFound", [404, "NotFound", "Unknown PDS host"]],
    ["AccountCursorNotFound", [400, "InvalidRequest", ACCOUNT_LIST_CHANGED]],
    [
      "OperatorGroupNotFound",
      [404, "OperatorGroupNotFound", "Operator group not found"],
    ],
    [
      "OperatorGroupNameTaken",
      [
        409,
        "OperatorGroupNameTaken",
        "Another operator group already has that name",
      ],
    ],
    [
      "OperatorGroupMemberExists",
      [
        409,
        "OperatorGroupMemberExists",
        "That DID is already a member of the group",
      ],
    ],
    [
      "OperatorGroupMemberNotFound",
      [
        404,
        "OperatorGroupMemberNotFound",
        "That DID is not a member of the group",
      ],
    ],
    [
      "OperatorGroupGrantExists",
      [
        409,
        "OperatorGroupGrantExists",
        "That PDS is already granted to the group",
      ],
    ],
    [
      "OperatorGroupGrantNotFound",
      [
        404,
        "OperatorGroupGrantNotFound",
        "That PDS is not granted to the group",
      ],
    ],
    ["PdsNotAdministered", [403, "Forbidden", outOfScope("pds").message]],
    ["AdminKeyNotFound", [404, "NotFound", "Unknown admin key"]],
    ...respondWith(409, "OperationConflict", {
      AdminKeyHostUnfit:
        "Admin keys need a PDS that is associated and not retired",
      AdminKeyLimitReached:
        "This PDS has 100 usable admin keys, the most it can have. Revoke one that is not needed, then create the key",
    }),
    [
      "AuthorityPhaseImportPending",
      [
        409,
        "AuthorityPhaseImportPending",
        "Complete pending PDS account imports before activating registry serving",
      ],
    ],
    [
      "PdsImportConflict",
      [
        409,
        "PdsImportConflict",
        "The PDS account import request conflicts with the host's current state",
      ],
    ],
    [
      "PdsImportDigestMismatch",
      [
        409,
        "PdsImportDigestMismatch",
        "The import parameters do not match the host's attested export digest, account count, or email trust policy",
      ],
    ],
    [
      "PdsImportCountExceeded",
      [
        409,
        "PdsImportCountExceeded",
        "The batch exceeds the host's attested expected account count",
      ],
    ],
    [
      "PdsImportIncomplete",
      [409, "PdsImportIncomplete", "The PDS account import is incomplete"],
    ],
    [
      "PdsRotationKeyRequired",
      [
        409,
        "PdsRotationKeyRequired",
        "Set the PDS rotation key reference on its host page, then run the import again to complete it",
      ],
    ],
    [
      "PdsKeyRotationConflict",
      [
        409,
        "PdsKeyRotationConflict",
        "The host has no rotation to change: a key is accepted only for an associated existing-stock host with accounts still to rotate",
      ],
    ],
    [
      "PdsImportCancelRefused",
      [
        409,
        "PdsImportCancelRefused",
        "An import session cannot be cancelled after accounts have been imported",
      ],
    ],
  ],
  invalidCodes: [
    "InvalidAdminDid",
    "InvalidTrustedClientUrl",
    "InvalidRuntimeSettingKey",
    "InvalidRuntimeSettingValue",
    "InvalidPdsImportRequest",
  ],
  invalidMessage: "Invalid admin request",
});

export function mapAdminHttpError(error: unknown): unknown {
  if (error instanceof DomainError)
    return new HttpError(error.status, error.code, error.message);
  // The outbox can fail after the mail server took the message.
  if (error instanceof MailDeliveryError)
    return new HttpError(
      error.status,
      error.code,
      "The mail service failed, and the mail may not have been sent. Check it before sending the mail again.",
    );
  if (
    error instanceof PdsImportError &&
    error.code === "PdsImportBatchConflict"
  ) {
    return new PdsImportConflictHttpError(
      "PdsImportBatchConflict",
      "One or more accounts in the batch conflict with existing authority records",
      {
        conflicts: (error.conflicts ?? []).map((item) => ({
          did: item.did,
          code: item.code,
          index: item.index,
        })),
      },
    );
  }
  return baseMapAdminHttpError(error);
}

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

// Also keeps LIKE wildcards out of the prefix; see AccountSearch.
const HANDLE_PREFIX_PATTERN = /^[a-z0-9][a-z0-9.-]{0,252}$/;
// The start of a DID is nearly always a valid DID itself, so only a DID of
// known length can be told from the start of a longer one.
const WHOLE_PLC_DID_PATTERN = /^did:plc:[a-z2-7]{24}$/;
const DID_PREFIX_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]{4,}$/;

// The refusal never repeats the term, which can be an email address.
const searchRefusal = () =>
  invalid(
    "Search by a DID, an email address, or the start of a DID, email address or handle",
  );

function parseDidSearch(term: string): AccountSearch {
  if (DID_PREFIX_PATTERN.test(term) && !WHOLE_PLC_DID_PATTERN.test(term))
    return { by: "didPrefix", prefix: term };
  if (!isValidDid(term)) throw searchRefusal();
  return { by: "did", did: term };
}

function parseAccountSearch(raw: string): AccountSearch {
  const term = accountSearchTerm(raw);
  if (term === null) throw searchRefusal();
  if (term.startsWith("did:")) return parseDidSearch(term);
  // A single leading "@" is the written form of a handle.
  if (term.lastIndexOf("@") <= 0) {
    const prefix = normalizeHandleInput(term);
    if (HANDLE_PREFIX_PATTERN.test(prefix))
      return { by: "handleOrEmail", prefix };
  }
  const search = parseEmailSearch(term);
  if (search === null) throw searchRefusal();
  return search;
}

const administers = ({ allowedHostIds }: AdminScope, hostId: string): boolean =>
  allowedHostIds === "all" || allowedHostIds.has(hostId);

/** The hosts to constrain a query to; undefined constrains nothing. */
const hostIdsOf = ({ allowedHostIds }: AdminScope): string[] | undefined =>
  allowedHostIds === "all" ? undefined : [...allowedHostIds];

/** The same answer for a host that exists and one that does not. */
function assertAdministers(scope: AdminScope, hostId: string): void {
  if (!administers(scope, hostId)) throw outOfScope("pds");
}

function moveInScope(
  move: AdminAccountMove | null,
  scope: AdminScope,
): AdminAccountMoveView | null {
  if (!move) return null;
  const { sourceHostId, targetHostId } = move;
  const [source, target] = [sourceHostId, targetHostId].map((hostId) =>
    administers(scope, hostId) ? hostId : null,
  ) as [string | null, string | null];
  // A move between two other hosts, from before the account came to this one.
  if (source === null && target === null) return null;
  return source !== null && target !== null
    ? move
    : { ...move, sourceHostId: source, targetHostId: target, otherPds: true };
}

/** URLs are compared as the stores compare them. */
const canonicalUrl = (value: string): string => URL.parse(value)?.href ?? value;

function oneOf<T extends string>(
  allowed: readonly T[],
  value: string,
  message: string,
): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) throw invalid(message);
  return found;
}

const MAX_DISABLED_INVITES = 500;

function textList(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_DISABLED_INVITES ||
    !value.every((item) => typeof item === "string")
  )
    throw invalid("Provide codes and accounts as lists of at most 500 strings");
  return value;
}

/** `admin` owns the codes that belong to no account. */
function assertInviteOwners(accounts: readonly unknown[]): void {
  if (
    !accounts.every(
      (account) =>
        account === "admin" ||
        (typeof account === "string" && isValidDid(account)),
    )
  )
    throw invalid("Name each account by its DID");
}

export const MAX_GROUP_NAME = 64;
export const MAX_GROUP_DESCRIPTION = 512;

function requireGroupId(value: unknown): string {
  if (!isUuid(value))
    throw invalid("Provide a valid groupId, a lowercase UUID");
  return value;
}

/** The text an administrator gives a group. */
function parseGroupText({ name, description }: Record<string, unknown>): {
  name: string;
  description: string | null;
} {
  const label = typeof name === "string" ? name.trim() : "";
  if (!label || label.length > MAX_GROUP_NAME || /\p{Cc}/u.test(label))
    throw invalid(
      "Provide a group name of 1 to 64 characters without control characters",
    );
  if (description !== undefined && typeof description !== "string")
    throw invalid("Provide the group description as text");
  // A form submits each line break as CRLF.
  const text = (description ?? "").replaceAll("\r\n", "\n").trim();
  if (text.length > MAX_GROUP_DESCRIPTION || /[^\P{Cc}\n]/u.test(text))
    throw invalid(
      "Provide a group description of at most 512 characters without control characters",
    );
  return { name: label, description: text || null };
}

/** Exactly the group and one of its members, or one of its hosts. */
function parseGroupItem(body: unknown, key: "did" | "hostId") {
  if (!hasExactKeys(body, ["groupId", key]))
    throw invalid(`Provide groupId and ${key}, and nothing else`);
  return { groupId: requireGroupId(body.groupId), item: body[key] };
}

export const MAX_KEY_LABEL = 128;
export const MAX_KEY_DAYS = 366;
const MAX_KEY_COMMANDS = 20;
const DAY_MS = 24 * 60 * 60_000;

function parseKeyCapabilities({
  preset,
  capabilities,
}: Record<string, unknown>): string[] {
  if (typeof preset === "string" && capabilities === undefined) {
    if (!isKeyPreset(preset))
      throw invalid(
        `Provide one of these presets: ${Object.keys(KEY_PRESETS).join(", ")}`,
      );
    return [...KEY_PRESETS[preset]];
  }
  if (
    preset !== undefined ||
    !Array.isArray(capabilities) ||
    capabilities.length < 1 ||
    capabilities.length > MAX_KEY_COMMANDS ||
    !capabilities.every(
      (command) => typeof command === "string" && isGrantable(command),
    )
  )
    throw invalid(
      "Provide either a preset, or capabilities as a list of 1 to 20 commands that cover a method",
    );
  return [...new Set(capabilities as string[])];
}

function parseKeyLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (!label || label.length > MAX_KEY_LABEL || /\p{Cc}/u.test(label))
    throw invalid(
      "Provide a label of 1 to 128 characters without control characters",
    );
  return label;
}

function parseDelegate(value: unknown): string {
  if (typeof value !== "string" || !isSupportedDidKey(value))
    throw invalid(
      "Provide the delegate as the did:key of an Ed25519, P-256 or secp256k1 key",
    );
  return value;
}

function parseKeyExpiry(value: unknown): number {
  const now = Date.now();
  if (
    !Number.isSafeInteger(value) ||
    (value as number) <= now ||
    (value as number) > now + MAX_KEY_DAYS * DAY_MS
  )
    throw invalid(
      "Provide when the key expires: in the future, and at most 366 days ahead",
    );
  return value as number;
}

/** A key as the caller may see it. Who the other administrators are, and their
 * groups, is not a PDS operator's to know. */
function adminKeyView(key: AdminKey, { did, role }: AdminCaller): AdminKeyView {
  if (role === "fleet-admin") return key;
  const isOwn = key.createdByDid === did;
  return {
    ...key,
    groupId: isOwn ? key.groupId : null,
    createdByDid: isOwn ? did : null,
    revokedByDid: key.revokedByDid === did ? did : null,
  };
}

/** Whether a code can be bound to the host. A disabled or draining host may
 * serve new accounts later; a retired one never does. */
const canBindInvite = (host: PdsHost | undefined): boolean =>
  host?.association === "associated" && host.lifecycle !== "retired";

/** Where an operation on the account is admitted. A sign-up is admitted under
 * its email address as well, but accounts can share an address and a sign-up
 * binds its DID when it creates the account, so the address is never asked. */
const accountResources = (did: string) => [did, `arrival:${did}`];

function accountAttemptView(
  resource: string,
  attempt: ExternalAttempt,
): AdminAccountAttempt {
  const { recovery } = attempt;
  return {
    resource,
    status:
      attempt.state === "recovery-approved"
        ? "recovery-authorized"
        : "recovery-required",
    operationId: attempt.operationId,
    externalAttemptId: attempt.id,
    executionAttemptId: attempt.executionAttemptId,
    workerId: attempt.workerId,
    step: attempt.step,
    method: attempt.method,
    target: attempt.target,
    authorization: recovery
      ? { id: recovery.id, version: recovery.version, action: recovery.action }
      : null,
  };
}

/** What an administrator types to confirm a change to this account. */
export function accountConfirmation({
  did,
  handle,
}: {
  did: string;
  handle: string;
}): string {
  return handle && handle !== "handle.invalid" ? handle : did;
}

function requireDid(did: unknown): string {
  if (typeof did !== "string" || !isValidDid(did))
    throw invalid("Provide a valid DID");
  return did;
}

function parsePreviousAuthorization(value: unknown) {
  if (
    !hasExactKeys(value, ["id", "version"]) ||
    typeof value.id !== "string" ||
    !value.id ||
    !isPositiveSafeInt(value.version)
  )
    throw invalid("Provide the exact prior authorization ID and version");
  return { id: value.id, version: value.version };
}

function parseAccountRecovery(body: unknown): {
  did: string;
  resource: string;
  recovery: OperatorRecovery;
} {
  if (!isObjectRecord(body)) throw invalid("Provide a recovery request");
  const did = requireDid(body.did);
  const { resource, action, previousAuthorization } = body;
  if (typeof resource !== "string" || !accountResources(did).includes(resource))
    throw invalid("The resource must be the account's DID or arrival:<did>");
  if (action !== "observe" && action !== "retry-if-safe")
    throw invalid("The action must be observe or retry-if-safe");
  const text = (name: string): string => {
    const value = body[name];
    if (typeof value !== "string" || !value)
      throw invalid(
        "Provide the exact pending attempt and both isolation and upstream-drain audit references",
      );
    return value;
  };
  return {
    did,
    resource,
    recovery: {
      operationId: text("operationId"),
      externalAttemptId: text("externalAttemptId"),
      executionAttemptId: text("executionAttemptId"),
      target: text("target"),
      dispatcherIsolationReference: text("dispatcherIsolationReference"),
      upstreamDrainReference: text("upstreamDrainReference"),
      action,
      ...(previousAuthorization === undefined
        ? {}
        : {
            previousAuthorization: parsePreviousAuthorization(
              previousAuthorization,
            ),
          }),
    },
  };
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isCommandKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

/** The account and the move that a request names. */
function parseMove(body: unknown): {
  did: string;
  transferId: string;
  targetHostId: unknown;
} {
  if (!isObjectRecord(body) || !isUuid(body.transferId))
    throw invalid("Provide a DID and the move's transferId, a lowercase UUID");
  const { transferId, targetHostId } = body;
  return { did: requireDid(body.did), transferId, targetHostId };
}

function hasOnlyAllowedKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(record, key)) &&
    Object.keys(record).every((key) => allowed.has(key))
  );
}

function hasValidAttestSharedFields(body: Record<string, unknown>): boolean {
  return (
    isPositiveSafeInt(body.revision) &&
    isUuid(body.receiptId) &&
    isCommandKey(body.idempotencyKey) &&
    body.manifestApplied === true &&
    body.callbackCredentialApplied === true &&
    body.restartedBeforeCheck === true
  );
}

function isValidEmptyStockAttest(body: Record<string, unknown>): boolean {
  return (
    hasOnlyAllowedKeys(body, EMPTY_STOCK_ATTEST_KEYS, ["onboardingMode"]) &&
    body.emptyStock === true
  );
}

function isValidExistingStockAttest(body: Record<string, unknown>): boolean {
  return (
    hasOnlyAllowedKeys(body, EXISTING_STOCK_ATTEST_KEYS, [
      "emptyStock",
      "trustUnconfirmedEmails",
    ]) &&
    (body.emptyStock === undefined || body.emptyStock === false) &&
    isSha256Hex(body.exportDigest) &&
    isPositiveSafeInt(body.expectedAccountCount) &&
    (body.trustUnconfirmedEmails === undefined ||
      typeof body.trustUnconfirmedEmails === "boolean")
  );
}

function parseAttestRequest(body: unknown): {
  hostId: string;
  payload: Record<string, unknown>;
} {
  if (!isObjectRecord(body) || !hasValidAttestSharedFields(body)) {
    throw invalid(
      "All attestation confirmations and a valid receiptId are required",
    );
  }
  const mode = body.onboardingMode;
  const isLegacy = mode === undefined || mode === "empty-stock";
  const validMode = isLegacy
    ? isValidEmptyStockAttest(body)
    : mode === "existing-stock" && isValidExistingStockAttest(body);
  if (!validMode) {
    throw invalid(
      "All attestation confirmations and a valid receiptId are required",
    );
  }
  const hostId = assertHostId(body.hostId);
  const { hostId: _ignored, ...payload } = body;
  return { hostId, payload };
}

function parseStartPdsImportRequest(body: unknown) {
  if (
    !isObjectRecord(body) ||
    !hasOnlyAllowedKeys(body, START_IMPORT_KEYS, ["trustUnconfirmedEmails"]) ||
    !isPositiveSafeInt(body.revision) ||
    !isSha256Hex(body.exportDigest) ||
    !isPositiveSafeInt(body.expectedAccountCount) ||
    (body.trustUnconfirmedEmails !== undefined &&
      typeof body.trustUnconfirmedEmails !== "boolean") ||
    !isCommandKey(body.commandKey)
  ) {
    throw invalid("Provide valid PDS import start parameters");
  }
  const hostId = assertHostId(body.hostId);
  return {
    hostId,
    input: {
      revision: body.revision,
      exportDigest: body.exportDigest,
      expectedAccountCount: body.expectedAccountCount,
      ...(body.trustUnconfirmedEmails !== undefined
        ? { trustUnconfirmedEmails: body.trustUnconfirmedEmails }
        : {}),
      commandKey: body.commandKey,
    },
  };
}

function parseOptionalPasswordScrypt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isValidAtprotoScryptHash(value)) {
    throw invalid("Provide valid account records for import batch");
  }
  return value;
}

function parseImportAppPasswordItem(
  did: string,
  app: unknown,
  seenNames: Set<string>,
): PdsImportAppPasswordInput {
  // The store validates `createdAt` as a timestamp and reports a bad one per
  // item; here it only has to be text.
  const parsed = hasExactKeys(app, IMPORT_APP_PASSWORD_KEYS)
    ? normalizeImportedAppPassword(
        did,
        app,
        seenNames,
        (value): value is string => typeof value === "string",
      )
    : null;
  if (!parsed) {
    throw invalid("Provide valid account records for import batch");
  }
  return parsed;
}

function parseOptionalAppPasswords(
  did: string,
  value: unknown,
): PdsImportAppPasswordInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_APP_PASSWORDS) {
    throw invalid("Provide valid account records for import batch");
  }
  const seenNames = new Set<string>();
  return value.map((app) => parseImportAppPasswordItem(did, app, seenNames));
}

function parseImportAccountItem(
  item: unknown,
  seenDids: Set<string>,
  seenHandles: Set<string>,
): PdsImportAccountInput {
  if (
    !isObjectRecord(item) ||
    !hasOnlyAllowedKeys(item, IMPORT_ACCOUNT_KEYS, [
      "passwordScrypt",
      "appPasswords",
      "takenDown",
    ]) ||
    (item.takenDown !== undefined && item.takenDown !== true) ||
    typeof item.did !== "string" ||
    typeof item.handle !== "string" ||
    typeof item.email !== "string" ||
    (item.emailConfirmedAt !== null &&
      typeof item.emailConfirmedAt !== "string") ||
    (item.status !== "active" && item.status !== "deactivated") ||
    typeof item.createdAt !== "string" ||
    !isValidDid(item.did)
  ) {
    throw invalid("Provide valid account records for import batch");
  }
  const normalizedHandle = item.handle.trim().toLowerCase();
  if (
    item.did.length === 0 ||
    seenDids.has(item.did) ||
    normalizedHandle.length === 0 ||
    seenHandles.has(normalizedHandle)
  ) {
    throw invalid(
      "Import batch accounts must have unique non-empty DIDs and handles",
    );
  }
  seenDids.add(item.did);
  seenHandles.add(normalizedHandle);
  const passwordScrypt = parseOptionalPasswordScrypt(item.passwordScrypt);
  const appPasswords = parseOptionalAppPasswords(item.did, item.appPasswords);
  return {
    did: item.did,
    handle: item.handle,
    email: item.email,
    emailConfirmedAt: item.emailConfirmedAt,
    status: item.status,
    createdAt: item.createdAt,
    ...(item.takenDown === true ? { takenDown: true as const } : {}),
    ...(passwordScrypt !== undefined ? { passwordScrypt } : {}),
    ...(appPasswords !== undefined ? { appPasswords } : {}),
  };
}

function parseImportBatchRequest(body: unknown) {
  if (
    !hasExactKeys(body, ["hostId", "importId", "dryRun", "accounts"]) ||
    !isUuid(body.importId) ||
    typeof body.dryRun !== "boolean" ||
    !Array.isArray(body.accounts) ||
    body.accounts.length < 1 ||
    body.accounts.length > MAX_IMPORT_BATCH_SIZE
  ) {
    throw invalid(
      `Provide hostId, importId, dryRun, and 1..${MAX_IMPORT_BATCH_SIZE} accounts`,
    );
  }
  const hostId = assertHostId(body.hostId);
  const seenDids = new Set<string>();
  const seenHandles = new Set<string>();
  const accounts = body.accounts.map((item) =>
    parseImportAccountItem(item, seenDids, seenHandles),
  );
  return {
    hostId,
    importId: body.importId,
    dryRun: body.dryRun,
    accounts,
  };
}

function parseImportCommandRequest(body: unknown) {
  if (
    !hasExactKeys(body, ["hostId", "importId", "commandKey"]) ||
    !isUuid(body.importId) ||
    !isCommandKey(body.commandKey)
  ) {
    throw invalid("Provide hostId, importId, and commandKey");
  }
  return {
    hostId: assertHostId(body.hostId),
    input: {
      importId: body.importId,
      commandKey: body.commandKey,
    },
  };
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
  activeTrustMatches = true,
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
  // A serving manifest whose Entryway signing trust is stale cannot be
  // checked, transitioned, or reauthorized until a "trust" successor revision
  // is staged and promoted.
  if (!activeTrustMatches) return null;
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
    plcRecoveryKeyDid?: string;
    pdsRotationKeyDir?: string;
    handleDomains?: string[];
  };
  handleDomainUsage?: HandleDomainUsage;
  /** Present where accounts are served. */
  accountActions?: AdminAccountActions;
  /** Present where accounts are served. */
  invites?: AdminInvites;
  accountDirectory: AccountDirectory;
  /** Present where accounts are served. */
  accountCredentials?: (did: string) => Promise<AdminAccountCredentialCounts>;
  /** Present where accounts are served. */
  pendingExternalAttempt?: (
    resource: string,
  ) => Promise<ExternalAttempt | null>;
  adminStore: AdminStore;
  operatorGroups: OperatorGroupStore;
  adminKeys: AdminKeyStore;
  /** Absent on a node without a UCAN signing key. */
  adminUcanSigner?: UcanRootSigner | undefined;
  runtimeSettingsStore?: RuntimeSettingsStore;
  resendWebhook?: ResendWebhookSettingsStore;
  keyRotation?: PdsKeyRotationStore;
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
    status: (hostId: string) => Promise<AdminHealthSummary | null>;
  };
  incidents?: {
    status: (hostId: string) => Promise<AdminIncidentSummary | null>;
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
  pdsImport?: PdsImportStore;
  verifyPdsImportBatch?: (input: {
    hostId: string;
    revision: number;
    serviceDid: string;
    publicUrl: string;
    internalUrl: string;
    accounts: readonly ImportAccountVerifyItem[];
  }) => Promise<ReadImportAccountInfosResult>;
}

// Below this many accounts the refusal to remove a handle domain lists handles.
const HANDLE_LIST_BELOW = 5;

// Value rules for runtime settings that features read. Keys without a rule are stored as given.
const RUNTIME_SETTING_RULES: Record<string, (value: unknown) => boolean> = {
  defaultHandleMode: isHandleMode,
  otpLength: isOtpLength,
  otpCharset: isOtpCharset,
  [HANDLE_DOMAINS_SETTING]: isHandleDomains,
  [RESERVED_HANDLES_SETTING]: isReservedHandles,
  [TERMS_OF_SERVICE_URL]: isLegalUrl,
  [PRIVACY_POLICY_URL]: isLegalUrl,
};

export function createAdminOperations(deps: AdminOperationsDependencies) {
  const {
    config,
    adminStore,
    operatorGroups,
    adminKeys,
    adminUcanSigner,
    runtimeSettingsStore,
    resendWebhook,
    keyRotation,
    handleDomainUsage,
    accountActions,
    invites,
    accountDirectory,
    accountCredentials,
    pendingExternalAttempt,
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
    pdsImport,
    verifyPdsImportBatch,
  } = deps;

  function requireKeyRotation(): PdsKeyRotationStore {
    if (!keyRotation)
      throw new HttpError(
        503,
        "InvalidRequest",
        "PDS key rotation service is unavailable",
      );
    return keyRotation;
  }

  function requireAccountActions(): AdminAccountActions {
    if (!accountActions)
      throw new HttpError(
        503,
        "InvalidRequest",
        "Account actions are unavailable",
      );
    return accountActions;
  }

  function requireInvites(): AdminInvites {
    if (!invites)
      throw new HttpError(
        503,
        "InvalidRequest",
        "Invite codes are unavailable until the authority is activated and Entryway is restarted",
      );
    return invites;
  }

  /** The DID that a request names, directly or by its handle. */
  async function resolveNamedDid(
    named: Record<string, unknown>,
  ): Promise<{ did: string; resolvedHandle: string | null }> {
    const keys = Object.keys(named);
    if (keys.length !== 1 || (keys[0] !== "did" && keys[0] !== "handle"))
      throw invalid("Provide exactly one of did or handle");
    if (keys[0] === "did") {
      if (typeof named.did !== "string" || !isValidDid(named.did.trim()))
        throw invalid("Provide a valid DID");
      return { did: named.did.trim(), resolvedHandle: null };
    }
    const { did, handle } = await resolveHandle(named.handle);
    return { did, resolvedHandle: handle };
  }

  /** The caller for the features that own the changes. A PDS operator's comes
   * with checks that read the roles and the grants on the transaction they are
   * called in, so one that was revoked since the request was authenticated
   * counts no more, and an account's own role that was given since counts. One
   * who was made a fleet administrator since is refused like one who was
   * revoked: that ended the session, and the new role needs a new sign-in. */
  function authorityOf(caller: AdminCaller): AdminAuthority {
    const { did, role } = caller;
    const actor = { did, role };
    if (role === "fleet-admin") return { actor };
    type Subject = Parameters<typeof outOfScope>[0];
    const operatorScope = async (subject: Subject) => {
      const scope = did === null ? null : await adminStore.scopeOf(did);
      if (scope?.role !== "pds-operator") throw outOfScope(subject);
      return scope;
    };
    const assertHolds = async (
      hostIds: readonly (string | undefined)[],
      subject: Subject,
    ) => {
      const { allowedHostIds } = await operatorScope(subject);
      if (!hostIds.every((id) => id !== undefined && allowedHostIds.has(id)))
        throw outOfScope(subject);
    };
    return {
      actor,
      hostScoped: true,
      async authorizeChange(change, account, hostId) {
        await assertHolds([hostId], "account");
        await refuseConsoleAccount(change, account, (subject) =>
          adminStore.consoleRoleOf(subject),
        );
      },
      authorizeHosts: assertHolds,
      async currentHostIds() {
        return [...(await operatorScope("pds")).allowedHostIds];
      },
    };
  }

  async function createGrant(
    input: {
      hostId: string;
      label: string;
      expiresAt: number;
      audienceDid: string;
    },
    commands: readonly string[],
    caller: AdminCaller,
  ): Promise<CreatedAdminKey> {
    if (!adminUcanSigner)
      throw new HttpError(
        409,
        "ConfigurationRequired",
        "Entryway needs ADMIN_UCAN_SIGNING_KEY to create a key for a did:key",
      );
    const { audienceDid, hostId, expiresAt } = input;
    // A Delegation has one command, so each command gets its own.
    const created = await adminKeys.createGrant(
      input,
      (groupId) =>
        Promise.all(
          commands.map(async (command) => ({
            command,
            ...(await adminUcanSigner.signRootDelegation({
              audienceDid,
              command,
              hostId,
              groupId,
              expiresAt,
            })),
          })),
        ),
      caller,
    );
    return {
      keys: created.map(({ key }) => adminKeyView(key, caller)),
      delegations: writeContainer(created.map(({ root }) => root.bytes)),
    };
  }

  /** An account that `scope` administers, with only the accounts of its hosts
   * among those that share the address. */
  async function requireAccount(did: string, scope: AdminScope) {
    const account = await accountDirectory.read(did, {
      hostIds: hostIdsOf(scope),
    });
    if (account) return account;
    if (scope.role === "fleet-admin")
      throw new HttpError(404, "AccountNotFound", "Account not found");
    // One answer for every DID, because an arrival that is not public yet and a
    // departed account are known here as well.
    throw outOfScope("account");
  }

  /** Refuses a PDS operator before a change can wait for, or tell of, another
   * operation on an account elsewhere. The transaction that makes the change
   * checks again. Every other caller learns there whether the account exists. */
  async function assertAccountInScope(
    did: string,
    caller: AdminCaller,
  ): Promise<void> {
    if (caller.role === "pds-operator") await requireAccount(did, caller);
  }

  /** The host of each URL of the active and staged revisions of the hosts. */
  async function hostUrls(
    hostIds: readonly string[],
  ): Promise<Map<string, string>> {
    const urls = new Map<string, string>();
    for (const hostId of hostIds) {
      const host = await registry.readHost(hostId);
      if (!host) continue;
      for (const number of new Set([
        host.activeRevision,
        host.stagedRevision,
      ])) {
        if (number === null) continue;
        const revision = await registry.readHostRevision(hostId, number);
        if (!revision) continue;
        urls.set(canonicalUrl(revision.publicUrl), hostId);
        urls.set(canonicalUrl(revision.internalUrl), hostId);
      }
    }
    return urls;
  }

  /** The uncertain attempts on an account, or null where none can be read. */
  async function readAttempts(
    did: string,
    scope: AdminScope,
  ): Promise<Pick<AdminAccountDetail, "attempts" | "attemptsHidden">> {
    if (!pendingExternalAttempt) return { attempts: null };
    const pending: [string, ExternalAttempt][] = [];
    for (const resource of accountResources(did)) {
      const attempt = await pendingExternalAttempt(resource);
      if (attempt) pending.push([resource, attempt]);
    }
    const hostIds = hostIdsOf(scope);
    let shown = pending;
    if (hostIds && pending.length) {
      const urls = await hostUrls(hostIds);
      shown = pending.filter(([, { target }]) =>
        urls.has(canonicalUrl(target)),
      );
    }
    return {
      attempts: shown.map(([resource, attempt]) =>
        accountAttemptView(resource, attempt),
      ),
      ...(shown.length < pending.length ? { attemptsHidden: true } : {}),
    };
  }

  async function hostStatus(
    host: PdsHost,
    { role }: AdminScope,
  ): Promise<AdminPdsHostStatus> {
    const { hostId, activeRevision, association, lifecycle } = host;
    const [active, hostHealth, incident] = await Promise.all([
      activeRevision === null
        ? null
        : registry.readHostRevision(hostId, activeRevision),
      health?.status(hostId) ?? null,
      incidents?.status(hostId) ?? null,
    ]);
    return {
      hostId,
      serviceDid: active?.serviceDid ?? null,
      publicUrl: active?.publicUrl ?? null,
      association,
      lifecycle,
      health: hostHealth,
      incident:
        incident && role === "pds-operator"
          ? {
              ...incident,
              notices: incident.notices.filter(
                (notice) => notice.role === "host",
              ),
            }
          : incident,
    };
  }

  function requirePdsImport(): PdsImportStore {
    if (!pdsImport) {
      throw new HttpError(
        503,
        "InvalidRequest",
        "PDS account import service is unavailable",
      );
    }
    return pdsImport;
  }

  // Runs just before the write, not in its transaction: sign-up reads the list
  // before it claims a handle, so one transaction would not close that gap.
  async function refuseRemovalOfDomainsInUse(
    settings: RuntimeSettingsStore,
    next: unknown,
  ): Promise<void> {
    const configured = config.handleDomains ?? [];
    const removed = removedHandleDomains(
      resolveHandleDomains(
        await settings.getSetting(HANDLE_DOMAINS_SETTING),
        configured,
      ),
      resolveHandleDomains(next, configured),
    );
    if (!removed.length) return;
    if (!handleDomainUsage)
      throw new HttpError(
        503,
        "InvalidRequest",
        "Handle domain usage is unavailable",
      );
    for (const domain of removed) {
      const usage = await handleDomainUsage.read(domain, HANDLE_LIST_BELOW);
      if (!usage.total) continue;
      const where = `${usage.total} account(s) on ${usage.hostIds.join(", ")}`;
      throw new HttpError(
        409,
        "HandleDomainInUse",
        usage.total < HANDLE_LIST_BELOW
          ? `${domain} is used by ${where}: ${usage.handles.join(", ")}. Change those handles first.`
          : `${domain} is used by ${where}. Change those handles first.`,
      );
    }
  }

  async function loadImportBatchTarget(
    store: PdsImportStore,
    hostId: string,
    importId: string,
  ): Promise<PdsHostRevision> {
    const host = await registry.readHost(hostId);
    if (!host) throw new HttpError(404, "NotFound", "Host not found");
    if (
      host.association !== "associated" ||
      host.lifecycle === "retired" ||
      host.onboardingMode !== "existing-stock" ||
      host.importState !== "pending" ||
      host.activeRevision === null
    ) {
      throw new HttpError(
        409,
        "PdsImportConflict",
        "The PDS account import request conflicts with the host's current state",
      );
    }
    const status = await store.status(hostId);
    if (
      !status.session ||
      status.session.id !== importId ||
      status.session.state !== "open" ||
      status.session.revision !== host.activeRevision
    ) {
      throw new HttpError(
        409,
        "PdsImportConflict",
        "The PDS account import request conflicts with the host's current state",
      );
    }
    const hostRevision = await registry.readHostRevision(
      hostId,
      status.session.revision,
    );
    if (!hostRevision) {
      throw new HttpError(
        409,
        "PdsImportConflict",
        "The PDS account import request conflicts with the host's current state",
      );
    }
    return hostRevision;
  }

  async function activeManifestMatchesTrust(host: PdsHost): Promise<boolean> {
    if (host.association !== "associated" || host.activeRevision === null)
      return true;
    let saved: unknown;
    try {
      saved = await registry.readManifest(host.hostId, host.activeRevision);
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.message === "InvalidPdsRegistryManifest"
      )
        return false;
      throw error;
    }
    if (!isObjectRecord(saved) || !isObjectRecord(saved.manifest)) return false;
    const savedTrust = saved.manifest.trust;
    if (!isObjectRecord(savedTrust)) return false;
    const expected = trust();
    return (
      savedTrust.issuer === expected.issuer &&
      savedTrust.serviceDid === expected.serviceDid &&
      savedTrust.jwtPublicKeyHex === expected.jwtPublicKeyHex &&
      savedTrust.plcRotationKeyDid === expected.plcRotationKeyDid
    );
  }

  /**
   * Fleet rows tolerate a host restaged after listing, or saved manifests that
   * no longer match this node's trust settings; the host page reports those.
   */
  async function listedPolicyAction(host: PdsHost) {
    if (!checks) return null;
    const [policy, outbound, trustMatches] = await Promise.all([
      checks.policyStatus(host.hostId).catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message === "PdsHostRevisionConflict"
        )
          return null;
        throw error;
      }),
      checks.status(host.hostId),
      activeManifestMatchesTrust(host),
    ]);
    return verifierPolicyAction(host, policy, outbound.last, trustMatches);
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
      const successor = (await enrollment?.successor(host.hostId)) ?? {
        candidate: null,
        unfinished: null,
      };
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
        importStatus,
        activeTrustMatches,
      ] = await Promise.all([
        registry.readHostRevision(host.hostId, host.stagedRevision),
        host.activeRevision === null
          ? Promise.resolve(null)
          : registry.readHostRevision(host.hostId, host.activeRevision),
        retirement?.(host.hostId) ?? Promise.resolve(null),
        retention?.status(host.hostId) ?? Promise.resolve(null),
        drain?.status(host.hostId) ?? Promise.resolve(null),
        checks?.status(host.hostId) ??
          Promise.resolve({ pending: false, last: null }),
        health?.status(host.hostId) ?? Promise.resolve(null),
        incidents?.status(host.hostId) ?? Promise.resolve(null),
        enrollment?.status(host.hostId) ?? Promise.resolve(null),
        registry.readManifest(host.hostId, host.stagedRevision),
        checks?.policyStatus(host.hostId) ?? Promise.resolve(null),
        pdsImport?.status(host.hostId) ?? Promise.resolve(null),
        activeManifestMatchesTrust(host),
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
        policyAction: verifierPolicyAction(
          host,
          policy,
          outbound.last,
          activeTrustMatches,
        ),
        importStatus,
      };
    },

    async listPdsHostStatuses(
      scope: AdminScope,
    ): Promise<{ hosts: AdminPdsHostStatus[] }> {
      const hosts = (await registry.listHosts()).filter(({ hostId }) =>
        administers(scope, hostId),
      );
      return {
        hosts: await Promise.all(hosts.map((host) => hostStatus(host, scope))),
      };
    },

    async getPdsHostStatus(
      rawHostId: unknown,
      scope: AdminScope,
    ): Promise<{ host: AdminPdsHostStatus }> {
      const hostId = assertHostId(rawHostId);
      assertAdministers(scope, hostId);
      const host = await registry.readHost(hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      return { host: await hostStatus(host, scope) };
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
      if (isObjectRecord(hostInput)) {
        if (
          typeof hostInput.hostId !== "string" ||
          !HOST_ID_PATTERN.test(hostInput.hostId)
        )
          throw invalid(
            "The host ID may contain only letters, digits, dots, underscores and hyphens",
          );
        if (
          typeof hostInput.serviceDid !== "string" ||
          !isValidDid(hostInput.serviceDid)
        )
          throw invalid(
            "The PDS service DID is not a valid DID, for example did:web:pds.example.org",
          );
        if (!Number.isSafeInteger(hostInput.order))
          throw invalid("The placement order must be a whole number");
      }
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
          "Registry checking is not configured: set PDS_REGISTRY_TARGETS and PDS_REGISTRY_CA_FILE on every Entryway node and restart them",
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
      const { hostId, payload } = parseAttestRequest(body);
      return enrollment.attest(hostId, payload);
    },

    async getPdsImport(rawHostId: unknown) {
      const store = requirePdsImport();
      const hostId = assertHostId(rawHostId);
      const host = await registry.readHost(hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      return store.status(hostId);
    },

    async getPdsKeyRotation(rawHostId: unknown) {
      const store = requireKeyRotation();
      const hostId = assertHostId(rawHostId);
      if (!(await registry.readHost(hostId)))
        throw new HttpError(404, "NotFound", "Host not found");
      return { rotation: await store.status(hostId) };
    },

    async listPdsKeyRotationExceptions(rawHostId: unknown) {
      const store = requireKeyRotation();
      const hostId = assertHostId(rawHostId);
      if (!(await registry.readHost(hostId)))
        throw new HttpError(404, "NotFound", "Host not found");
      return store.listUnverified(hostId);
    },

    /** Never echoes the key, in the result or in an error. */
    async setPdsRotationKey(body: unknown, actorDid: string | null) {
      const store = requireKeyRotation();
      if (
        !isObjectRecord(body) ||
        Object.keys(body).length !== 2 ||
        !("hostId" in body) ||
        !("keyRef" in body)
      )
        throw invalid(ROTATION_KEY_MESSAGE);
      const hostId = assertHostId(body.hostId);
      if (!keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry keyring is not configured",
        );
      const stored = await storeOnboardingKey(
        store,
        config,
        hostId,
        body.keyRef,
        actorDid,
      );
      if (stored.outcome === "own-key")
        throw invalid(
          "This is Entryway's own key; provide the PDS's rotation key",
        );
      if (stored.outcome === "invalid") throw invalid(ROTATION_KEY_MESSAGE);
      return { rotation: stored.rotation };
    },

    async discardPdsRotationKey(body: unknown, actorDid: string | null) {
      const store = requireKeyRotation();
      if (
        !isObjectRecord(body) ||
        Object.keys(body).length !== 1 ||
        !("hostId" in body)
      )
        throw invalid("Provide a hostId");
      return {
        rotation: await store.discard(assertHostId(body.hostId), actorDid),
      };
    },

    async listAccounts(
      rawQuery: unknown,
      scope: AdminScope,
    ): Promise<{ accounts: AdminAccountListItem[]; cursor?: string }> {
      if (!isObjectRecord(rawQuery)) throw invalid("Provide query parameters");
      const hostId = queryText(rawQuery, "hostId");
      if (hostId !== undefined) assertAdministers(scope, assertHostId(hostId));
      const hostIds = hostIdsOf(scope);
      const hostScoped = hostIds !== undefined;
      const cursor = queryText(rawQuery, "cursor");
      const status = queryText(rawQuery, "status");
      const attention = queryText(rawQuery, "attention");
      const emailConfirmed = queryText(rawQuery, "emailConfirmed");
      const search = queryText(rawQuery, "q");
      const page = await accountDirectory.list({
        limit: parseAccountLimit(queryText(rawQuery, "limit")),
        ...(cursor === undefined
          ? {}
          : parseAccountPosition(cursor, hostScoped)),
        ...(hostIds === undefined ? {} : { hostIds }),
        ...(hostId === undefined ? {} : { hostId }),
        ...(status === undefined
          ? {}
          : {
              status: oneOf(
                ACCOUNT_STATUSES,
                status,
                "Provide a known account status",
              ),
            }),
        ...(attention === undefined
          ? {}
          : {
              attention: oneOf(
                ACCOUNT_ATTENTION,
                attention,
                "Provide a known attention state",
              ),
            }),
        ...(emailConfirmed === undefined
          ? {}
          : {
              emailConfirmed:
                oneOf(
                  ["true", "false"],
                  emailConfirmed,
                  "Provide emailConfirmed as true or false",
                ) === "true",
            }),
        ...(search === undefined ? {} : { search: parseAccountSearch(search) }),
      });
      const nextCursor = accountCursor(page, hostScoped);
      return {
        accounts: page.accounts,
        ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
      };
    },

    async getAccount(
      rawDid: unknown,
      scope: AdminScope,
      options?: { resilientDiagnostics?: boolean },
    ): Promise<AdminAccountDetail> {
      const did = requireDid(rawDid);
      const { browserSessions, ...account } = await requireAccount(did, scope);
      let credentials: AdminAccountDetail["credentials"] = null;
      if (accountCredentials) {
        try {
          credentials = await accountCredentials(did);
        } catch (error) {
          if (!options?.resilientDiagnostics) throw error;
        }
      }
      let attempts: Awaited<ReturnType<typeof readAttempts>> = {
        attempts: null,
      };
      try {
        attempts = await readAttempts(did, scope);
      } catch (error) {
        if (!options?.resilientDiagnostics) throw error;
      }
      const move = (await accountActions?.moveStatus(did)) ?? null;
      const eligible = (await accountActions?.moveDestinations()) ?? [];
      return {
        ...account,
        ...(scope.role === "fleet-admin" ? { browserSessions } : {}),
        credentials,
        ...attempts,
        move: moveInScope(move, scope),
        moveDestinations: eligible.filter(
          (id) => id !== account.hostId && administers(scope, id),
        ),
      };
    },

    /** Why every protected change of the caller to the account is refused, or
     * null. For its page only: the change itself checks again. */
    async protectedChangeRefusal(
      did: string,
      { role }: AdminScope,
    ): Promise<string | null> {
      return role === "pds-operator" && (await adminStore.consoleRoleOf(did))
        ? HAS_CONSOLE_ACCESS
        : null;
    },

    async listHostIds(scope: AdminScope): Promise<string[]> {
      return (await registry.listHosts())
        .map((host) => host.hostId)
        .filter((hostId) => administers(scope, hostId));
    },

    /** Only a process that started after activation can change accounts. */
    accountActionsAvailable: accountActions !== undefined,

    /** Refuses unless `typed` names the account. The console asks before a
     * change that a click on the wrong page would make. */
    async confirmAccountTarget(
      rawDid: unknown,
      typed: string,
      scope: AdminScope,
    ): Promise<void> {
      const account = await requireAccount(requireDid(rawDid), scope);
      const expected = accountConfirmation(account);
      const byDid = expected === account.did;
      const confirmed = byDid
        ? typed === expected
        : normalizeHandleInput(typed) === normalizeHandleInput(expected);
      if (!confirmed)
        throw invalid(
          `Type the account's ${byDid ? "DID" : "handle"} exactly as shown to confirm.`,
        );
    },

    async updateAccountEmail(body: unknown, caller: AdminCaller) {
      if (
        !isObjectRecord(body) ||
        typeof body.email !== "string" ||
        body.email.length < 3 ||
        body.email.length > 320 ||
        /\p{Cc}/u.test(body.email)
      )
        throw invalid("Provide a DID and the new email address");
      const did = requireDid(body.did);
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      await actions.updateEmail(authorityOf(caller), did, body.email);
      return {};
    },

    async updateAccountPassword(body: unknown, caller: AdminCaller) {
      if (!isObjectRecord(body) || typeof body.password !== "string")
        throw invalid("Provide a DID and the new password");
      const did = requireDid(body.did);
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      await actions.updatePassword(authorityOf(caller), did, body.password);
      return {};
    },

    async sendAccountEmail(body: unknown, caller: AdminCaller) {
      if (
        !isObjectRecord(body) ||
        typeof body.content !== "string" ||
        (body.subject !== undefined && typeof body.subject !== "string")
      )
        throw invalid("Provide a DID, the content and optionally a subject");
      const did = requireDid(body.did);
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      const { sent } = await actions.sendEmail(authorityOf(caller), did, {
        content: body.content,
        ...(body.subject === undefined ? {} : { subject: body.subject }),
      });
      return { sent };
    },

    /** `changed` is false when the account already had the status. */
    async setAccountStatus(
      body: unknown,
      caller: AdminCaller,
    ): Promise<{ changed: boolean }> {
      if (!isObjectRecord(body)) throw invalid("Provide a DID and a status");
      const did = requireDid(body.did);
      const { status } = body;
      if (status !== "active" && status !== "deactivated")
        throw new HttpError(
          400,
          "InvalidStatus",
          "The status must be active or deactivated",
        );
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      return actions.setStatus(authorityOf(caller), did, status);
    },

    async revokeAccountSessions(body: unknown, caller: AdminCaller) {
      const did = requireDid(isObjectRecord(body) ? body.did : undefined);
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      await actions.revokeSessions(authorityOf(caller), did);
      return {};
    },

    /** The authority of a key refuses an account elsewhere by itself. */
    async revokeAccountSessionsWithKey(
      body: unknown,
      authority: AdminAuthority,
    ) {
      const did = requireDid(isObjectRecord(body) ? body.did : undefined);
      await requireAccountActions().revokeSessions(authority, did);
      return {};
    },

    async deleteAccount(body: unknown, caller: AdminCaller) {
      const did = requireDid(isObjectRecord(body) ? body.did : undefined);
      await assertAccountInScope(did, caller);
      const actions = requireAccountActions();
      await actions.deleteAccount(authorityOf(caller), did);
      return {};
    },

    async moveAccount(body: unknown, caller: AdminCaller) {
      const { did, transferId, targetHostId: rawHostId } = parseMove(body);
      const targetHostId = assertHostId(rawHostId);
      await requireAccount(did, caller);
      assertAdministers(caller, targetHostId);
      const actions = requireAccountActions();
      return actions.moveAccount(authorityOf(caller), did, {
        targetHostId,
        transferId,
      });
    },

    async getAccountMove(rawDid: unknown, scope: AdminScope) {
      const did = requireDid(rawDid);
      await requireAccount(did, scope);
      const actions = requireAccountActions();
      return { move: moveInScope(await actions.moveStatus(did), scope) };
    },

    async cancelAccountMove(body: unknown, caller: AdminCaller) {
      const { did, transferId } = parseMove(body);
      await requireAccount(did, caller);
      const actions = requireAccountActions();
      return {
        status: await actions.cancelMove(authorityOf(caller), did, transferId),
      };
    },

    async authorizeAccountRecovery(body: unknown, caller: AdminCaller) {
      const { did, resource, recovery } = parseAccountRecovery(body);
      await requireAccount(did, caller);
      const actions = requireAccountActions();
      // Binds the attempt to this account; the store checks the same
      // identifiers again in the transaction that authorizes the recovery.
      const attempt = await pendingExternalAttempt?.(resource);
      const hostIds = hostIdsOf(caller);
      let targetHostId: string | undefined;
      if (hostIds && attempt) {
        const urls = await hostUrls(hostIds);
        targetHostId = urls.get(canonicalUrl(attempt.target));
        // The account page says only that there is one, so its identifiers are
        // not compared.
        if (targetHostId === undefined) throw outOfScope("attempt");
      }
      if (
        attempt?.operationId !== recovery.operationId ||
        attempt.id !== recovery.externalAttemptId ||
        attempt.executionAttemptId !== recovery.executionAttemptId ||
        attempt.target !== recovery.target
      )
        throw new HttpError(
          409,
          "OperationConflict",
          "The attempt changed. Reload the account page.",
        );
      await actions.approveRecovery(
        authorityOf(caller),
        did,
        resource,
        recovery,
        targetHostId,
      );
      return { status: "recovery-authorized" };
    },

    async setAccountTakedown(body: unknown, caller: AdminCaller) {
      if (
        !isObjectRecord(body) ||
        typeof body.did !== "string" ||
        !isValidDid(body.did) ||
        typeof body.applied !== "boolean" ||
        (body.ref !== undefined &&
          (typeof body.ref !== "string" ||
            body.ref.length < 1 ||
            body.ref.length > 256))
      )
        throw invalid(
          "Provide a DID, whether to apply the takedown, and optionally a reference of 1 to 256 characters",
        );
      await assertAccountInScope(body.did, caller);
      const actions = requireAccountActions();
      return actions.setTakedown(authorityOf(caller), body.did, {
        applied: body.applied,
        ...(body.ref !== undefined ? { ref: body.ref } : {}),
      });
    },

    invitesAvailable: invites !== undefined,

    async listInviteHostIds(scope: AdminScope): Promise<string[]> {
      return (await registry.listHosts())
        .filter(
          (host) => canBindInvite(host) && administers(scope, host.hostId),
        )
        .map((host) => host.hostId);
    },

    async createInviteCodes(body: unknown, caller: AdminCaller) {
      // An ignored key would widen the request: a code meant for one host
      // would admit onto any.
      if (
        !isObjectRecord(body) ||
        !hasOnlyAllowedKeys(
          body,
          ["useCount"],
          ["codeCount", "forAccounts", "hostId"],
        )
      )
        throw invalid(
          "Provide useCount and optionally codeCount, forAccounts and hostId",
        );
      const { codeCount, useCount, forAccounts } = body;
      if (forAccounts !== undefined) {
        if (!Array.isArray(forAccounts))
          throw invalid("Provide forAccounts as a list of DIDs");
        assertInviteOwners(forAccounts);
      }
      const hostId =
        body.hostId === undefined ? undefined : assertHostId(body.hostId);
      if (hostId !== undefined) {
        assertAdministers(caller, hostId);
        if (!canBindInvite(await registry.readHost(hostId)))
          throw new HttpError(404, "NotFound", "Unknown PDS host");
      } else if (caller.role === "pds-operator")
        throw new HttpError(
          403,
          "Forbidden",
          "Name one of your PDSes. Only a fleet administrator can create a code for any PDS",
        );
      return requireInvites().create(authorityOf(caller), {
        useCount,
        ...(codeCount === undefined ? {} : { codeCount }),
        ...(forAccounts === undefined
          ? {}
          : { forAccounts: forAccounts as string[] }),
        ...(hostId === undefined ? {} : { hostId }),
      });
    },

    async listInviteCodes(rawQuery: unknown, caller: AdminCaller) {
      if (!isObjectRecord(rawQuery)) throw invalid("Provide query parameters");
      const hostId = queryText(rawQuery, "hostId");
      if (hostId !== undefined) assertAdministers(caller, assertHostId(hostId));
      const hostIds = hostId === undefined ? hostIdsOf(caller) : [hostId];
      const limit = queryText(rawQuery, "limit");
      const cursor = queryText(rawQuery, "cursor");
      const listed = await requireInvites().list({
        ...(hostIds === undefined ? {} : { hostIds }),
        // Anything but plain digits is out of the store's bounds.
        ...(limit === undefined
          ? {}
          : { limit: /^\d{1,3}$/.test(limit) ? Number(limit) : 0 }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (caller.role === "fleet-admin") return listed;
      // Who the other administrators are is not a PDS operator's to know.
      return {
        ...listed,
        codes: listed.codes.map((invite) =>
          invite.createdByDid === caller.did
            ? invite
            : { ...invite, createdByDid: null },
        ),
      };
    },

    async disableInviteCodes(body: unknown, caller: AdminCaller) {
      if (
        !isObjectRecord(body) ||
        !hasOnlyAllowedKeys(body, [], ["codes", "accounts"])
      )
        throw invalid("Provide codes, accounts or both, and nothing else");
      const codes = textList(body.codes);
      const accounts = textList(body.accounts);
      if (!codes.length && !accounts.length)
        throw invalid("Provide at least one code or account");
      assertInviteOwners(accounts);
      await requireInvites().disable(authorityOf(caller), { codes, accounts });
      return {};
    },

    async startPdsImport(body: unknown) {
      const store = requirePdsImport();
      const { hostId, input } = parseStartPdsImportRequest(body);
      return store.start(hostId, input);
    },

    async importPdsAccountBatch(body: unknown) {
      const store = requirePdsImport();
      if (!verifyPdsImportBatch) {
        throw new HttpError(
          503,
          "InvalidRequest",
          "PDS account import verification service is unavailable",
        );
      }
      const { hostId, importId, dryRun, accounts } =
        parseImportBatchRequest(body);
      const hostRevision = await loadImportBatchTarget(store, hostId, importId);
      const verification = await verifyPdsImportBatch({
        hostId,
        revision: hostRevision.revision,
        serviceDid: hostRevision.serviceDid,
        publicUrl: hostRevision.publicUrl,
        internalUrl: hostRevision.internalUrl,
        accounts: accounts.map(
          ({ did, handle, email, emailConfirmedAt, status, takenDown }) => ({
            did,
            handle,
            email,
            emailConfirmedAt,
            status,
            ...(takenDown === true ? { takenDown } : {}),
          }),
        ),
      });
      if (!verification.ok) {
        const mismatches = verification.mismatches.map(({ did, code }) => ({
          did,
          code,
        }));
        if (dryRun) {
          return {
            dryRun: true,
            verified: false,
            mismatches,
            importedCount: 0,
            results: [],
          };
        }
        throw new PdsImportConflictHttpError(
          "PdsImportVerificationFailed",
          "Live PDS account verification failed",
          { mismatches },
        );
      }
      const result = await store.importBatch(hostId, {
        importId,
        dryRun,
        accounts,
      });
      return { ...result, verified: true, mismatches: [] };
    },

    async completePdsImport(body: unknown) {
      const store = requirePdsImport();
      const { hostId, input } = parseImportCommandRequest(body);
      return store.complete(hostId, input);
    },

    async cancelPdsImport(body: unknown) {
      const store = requirePdsImport();
      const { hostId, input } = parseImportCommandRequest(body);
      return store.cancel(hostId, input);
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
      const { did, resolvedHandle } = await resolveNamedDid(body);
      const admin = await adminStore.addAdmin(did, actorDid);
      return { admin, resolvedHandle };
    },

    async removeAdmin(body: unknown, actorDid: string | null) {
      if (
        !hasExactKeys(body, ["did"]) ||
        typeof body.did !== "string" ||
        !isValidDid(body.did.trim())
      )
        throw invalid("Provide a valid DID");
      return adminStore.removeAdmin(body.did.trim(), actorDid);
    },

    async resolveAtprotoHandle(rawHandle: unknown) {
      return resolveHandle(rawHandle);
    },

    async listOperatorGroups() {
      return { groups: await operatorGroups.list() };
    },

    async getOperatorGroup(rawGroupId: unknown) {
      const group = await operatorGroups.read(requireGroupId(rawGroupId));
      if (!group) throw new Error("OperatorGroupNotFound");
      return { group };
    },

    async createOperatorGroup(body: unknown, actorDid: string | null) {
      if (
        !isObjectRecord(body) ||
        !hasOnlyAllowedKeys(body, ["name"], ["description"])
      )
        throw invalid("Provide name and optionally description");
      return {
        group: await operatorGroups.create(parseGroupText(body), actorDid),
      };
    },

    async updateOperatorGroup(body: unknown) {
      if (
        !isObjectRecord(body) ||
        !hasOnlyAllowedKeys(body, ["groupId", "name"], ["description"])
      )
        throw invalid("Provide groupId, name and optionally description");
      const groupId = requireGroupId(body.groupId);
      return {
        group: await operatorGroups.update(groupId, parseGroupText(body)),
      };
    },

    async deleteOperatorGroup(body: unknown, actorDid: string | null) {
      if (!hasExactKeys(body, ["groupId"]))
        throw invalid("Provide groupId, and nothing else");
      await operatorGroups.remove(requireGroupId(body.groupId), actorDid);
      return {};
    },

    async addOperatorGroupMember(body: unknown, actorDid: string | null) {
      if (!isObjectRecord(body))
        throw invalid("Provide groupId and a DID or AT Protocol handle");
      const { groupId: rawGroupId, ...named } = body;
      const groupId = requireGroupId(rawGroupId);
      const member = await resolveNamedDid(named);
      await operatorGroups.addMember(groupId, member.did, actorDid);
      return member;
    },

    async removeOperatorGroupMember(body: unknown, actorDid: string | null) {
      const { groupId, item } = parseGroupItem(body, "did");
      await operatorGroups.removeMember(groupId, requireDid(item), actorDid);
      return {};
    },

    async grantOperatorGroupPds(body: unknown, actorDid: string | null) {
      const { groupId, item } = parseGroupItem(body, "hostId");
      await operatorGroups.grantHost(groupId, assertHostId(item), actorDid);
      return {};
    },

    async revokeOperatorGroupPds(body: unknown, actorDid: string | null) {
      const { groupId, item } = parseGroupItem(body, "hostId");
      await operatorGroups.revokeHost(groupId, assertHostId(item), actorDid);
      return {};
    },

    /** What delegates of this Entryway need to know. */
    getAdminKeyService() {
      return {
        did: adminUcanSigner?.did() ?? null,
        commands: [...GATEWAY_COMMANDS],
      };
    },

    /** The secret or the Delegations leave Entryway here only. */
    async createAdminKey(
      body: unknown,
      caller: AdminCaller,
    ): Promise<CreatedAdminKey> {
      // An ignored key would hide that the request asked for less.
      if (
        !isObjectRecord(body) ||
        !hasOnlyAllowedKeys(
          body,
          ["hostId", "label", "expiresAt"],
          ["preset", "capabilities", "audienceDid"],
        )
      )
        throw invalid(
          "Provide hostId, label, expiresAt, either preset or capabilities, and optionally audienceDid, and nothing else",
        );
      const hostId = assertHostId(body.hostId);
      assertAdministers(caller, hostId);
      const input = {
        hostId,
        label: parseKeyLabel(body.label),
        expiresAt: parseKeyExpiry(body.expiresAt),
      };
      const capabilities = parseKeyCapabilities(body);
      const { audienceDid } = body;
      if (audienceDid !== undefined)
        return createGrant(
          { ...input, audienceDid: parseDelegate(audienceDid) },
          capabilities,
          caller,
        );
      const created = newAdminKey();
      const key = await adminKeys.create(
        {
          ...input,
          capabilities,
          id: created.id,
          secretDigest: adminKeyDigest(created),
        },
        caller,
      );
      return { key: adminKeyView(key, caller), secret: created.key };
    },

    async listAdminKeys(rawHostId: unknown, caller: AdminCaller) {
      const hostId = assertHostId(rawHostId);
      assertAdministers(caller, hostId);
      if (!(await registry.readHost(hostId))) throw new Error("NotFound");
      const listed = await adminKeys.listForHost(hostId);
      return { keys: listed.map((key) => adminKeyView(key, caller)) };
    },

    async revokeAdminKey(body: unknown, caller: AdminCaller) {
      if (
        !hasExactKeys(body, ["keyId"]) ||
        typeof body.keyId !== "string" ||
        !KEY_ID_PATTERN.test(body.keyId)
      )
        throw invalid("Provide a valid keyId, and nothing else");
      const key = await adminKeys.revoke(body.keyId, caller);
      return { key: adminKeyView(key, caller) };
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
        if (rule && value !== null && !rule(value))
          throw invalid(`Invalid value for ${key}`);
      }
      if (HANDLE_DOMAINS_SETTING in body.settings)
        await refuseRemovalOfDomainsInUse(
          runtimeSettingsStore,
          body.settings[HANDLE_DOMAINS_SETTING],
        );
      return runtimeSettingsStore.updateSettings(body.settings, actorDid);
    },
  };
}

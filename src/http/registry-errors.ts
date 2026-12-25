import { HttpError } from "./http-error.mjs";

/** Status, XRPC error name and safe message for one registry failure code. */
export type RegistryErrorResponse = readonly [
  status: number,
  error: string,
  message: string,
];

const mappedErrors: ReadonlyArray<readonly [string, RegistryErrorResponse]> = [
  [
    "PdsVerifierUnavailable",
    [503, "InvalidRequest", "Registry checking is not configured"],
  ],
  [
    "PdsRegistryKeyringMismatch",
    [
      409,
      "PdsRegistryKeyringMismatch",
      "This node's active registry key differs from the requested key",
    ],
  ],
  [
    "PdsRegistryKeyUnavailable",
    [
      503,
      "PdsRegistryKeyUnavailable",
      "This node's registry keyring lacks a key that a stored credential needs",
    ],
  ],
  [
    "PdsSuccessorIdentityChanged",
    [
      409,
      "PdsSuccessorIdentityChanged",
      "A successor revision cannot change the host's identity",
    ],
  ],
  [
    "PdsDrainConflict",
    [
      409,
      "PdsDrainConflict",
      "The drain request conflicts with the host's current state",
    ],
  ],
  [
    "PdsRetentionConflict",
    [
      409,
      "PdsRetentionConflict",
      "The release conflicts with the host's current state or an earlier release",
    ],
  ],
  [
    "PdsModeChangeBlocked",
    [
      409,
      "PdsModeChangeBlocked",
      "Unfinished work on this host blocks this change",
    ],
  ],
  [
    "PdsEnrollmentReferencesUnmapped",
    [
      409,
      "OperationConflict",
      "Retained records need reference reconciliation before changing this host",
    ],
  ],
];

const conflictCodes: readonly string[] = [
  "AuthorityIdentityConflict",
  "RegistrySigningKeyConflict",
  "RegistryServingUnavailable",
  "AuthorityPhaseConflict",
  "AuthorityPhaseEnrollmentRequired",
  "PdsLifecycleModeConflict",
  "PdsLifecycleConflict",
  "PdsLifecycleIneligible",
  "PdsHostRevisionConflict",
  "PdsHostIdempotencyConflict",
  "PdsInboundCredentialConflict",
  "PdsRegistryCredentialUnavailable",
  "PdsVerifierPolicyConflict",
  "PdsEnrollmentConflict",
  "PdsEnrollmentAliasConflict",
  "PdsEnrollmentModeConflict",
  "PdsEnrollmentReferencesExist",
  "PdsAssociatedHostRestageUnsupported",
];

const invalidRequestCodes: readonly string[] = [
  "InvalidAuthorityPhaseRequest",
  "InvalidPdsDrainRequest",
  "InvalidPdsLifecycleRequest",
  "InvalidPdsHost",
  "InvalidPdsHostUrl",
  "InvalidPdsHostRequest",
  "InvalidPdsRegistryCredential",
  "InvalidPdsEnrollmentRequest",
  "PdsEnrollmentIdentityInvalid",
  "PdsHostRevisionUnchanged",
  "PdsModeDeclarationMismatch",
];

/**
 * Builds the mapping from registry failure codes to HTTP errors shared by the
 * admin XRPC procedures and the legacy registry routes. Each surface adds its
 * own codes and wording; unknown failures pass through unchanged.
 */
export function createRegistryErrorMapper({
  responses = [],
  invalidCodes = [],
  invalidMessage,
}: {
  responses?: ReadonlyArray<readonly [string, RegistryErrorResponse]>;
  invalidCodes?: readonly string[];
  invalidMessage: string;
}): (error: unknown) => unknown {
  const mapped = new Map([...mappedErrors, ...responses]);
  const conflicts = new Set(conflictCodes);
  const invalid = new Set([...invalidRequestCodes, ...invalidCodes]);
  return (error) => {
    if (error instanceof HttpError) return error;
    const code = error instanceof Error ? error.message : "";
    const response = mapped.get(code);
    if (response) return new HttpError(...response);
    if (conflicts.has(code))
      return new HttpError(
        409,
        "OperationConflict",
        "Registry request conflicts with existing state",
      );
    if (invalid.has(code))
      return new HttpError(400, "InvalidRequest", invalidMessage);
    return error;
  };
}

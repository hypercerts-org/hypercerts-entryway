import {
  hasExpectedAtprotoAppSalt,
  isValidAtprotoScryptHash,
} from "../authentication/password-crypto.mjs";
import type { PdsImportAppPasswordInput } from "../database/pds-import.port.js";

/** Most app passwords one account may hold, created here or imported. */
export const MAX_APP_PASSWORDS = 50;
/** Longest app-password name Entryway stores, measured before trimming. */
export const MAX_APP_PASSWORD_NAME_LENGTH = 64;

export function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A name Entryway can store: non-blank, within the length limit, no control characters. */
export function isStorableAppPasswordName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.trim().length > 0 &&
    name.length <= MAX_APP_PASSWORD_NAME_LENGTH &&
    !hasControlChar(name)
  );
}

/**
 * Validates one imported app-password record: storable name that is unique
 * once trimmed, a boolean `privileged`, a valid `createdAt`, and an scrypt hash
 * carrying the deterministic salt of `did`. Returns the normalized record, or
 * null when any rule fails. `seenNames` carries the account's earlier names.
 */
export function normalizeImportedAppPassword(
  did: string,
  app: Record<string, unknown>,
  seenNames: Set<string>,
  isCreatedAt: (value: unknown) => value is string,
): PdsImportAppPasswordInput | null {
  const { name, createdAt, privileged, passwordScrypt } = app;
  if (
    !isStorableAppPasswordName(name) ||
    !isCreatedAt(createdAt) ||
    typeof privileged !== "boolean" ||
    !isValidAtprotoScryptHash(passwordScrypt) ||
    !hasExpectedAtprotoAppSalt(did, passwordScrypt)
  ) {
    return null;
  }
  const trimmedName = name.trim();
  if (seenNames.has(trimmedName)) {
    return null;
  }
  seenNames.add(trimmedName);
  return { name: trimmedName, passwordScrypt, createdAt, privileged };
}

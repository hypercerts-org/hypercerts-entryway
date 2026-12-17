import { randomInt } from "node:crypto";
import { ensureValidHandle } from "@atproto/syntax";
import { DomainError } from "./errors.js";
import { validateHostedHandle } from "./input-schema.js";

/** How a new account's handle is chosen: typed by the user, assigned at random,
 * or typed with a button that fills in a random one. */
export const VALID_HANDLE_MODES = [
  "picker",
  "random",
  "picker-with-random",
] as const;

export type HandleMode = (typeof VALID_HANDLE_MODES)[number];

export const DEFAULT_HANDLE_MODE: HandleMode = "picker-with-random";

export function isHandleMode(value: unknown): value is HandleMode {
  return (
    typeof value === "string" &&
    (VALID_HANDLE_MODES as readonly string[]).includes(value)
  );
}

/** The first valid mode wins, in precedence order: the authorize URL's
 * `epds_handle_mode`, the client metadata's `epds_handle_mode`, then the Admin
 * default. Unknown values fall through to the next source rather than failing
 * the sign-in. */
export function resolveHandleMode({
  queryParam,
  clientMetadataMode,
  configDefault,
}: {
  queryParam?: unknown;
  clientMetadataMode?: unknown;
  configDefault?: unknown;
}): HandleMode {
  for (const candidate of [queryParam, clientMetadataMode, configDefault])
    if (isHandleMode(candidate)) return candidate;
  return DEFAULT_HANDLE_MODE;
}

/** The shape of a generated label. The signup page script draws from the same
 * values, so the browser and the server generate alike. */
export const RANDOM_HANDLE = {
  leadingCharacters: "abcdefghijklmnopqrstuvwxyz",
  characters: "abcdefghijklmnopqrstuvwxyz0123456789",
  minLength: 12,
  maxLength: 16,
} as const;

/** A random lowercase alphanumeric label of 12 to 16 characters that starts
 * with a letter, drawn from the operating system's secure random source. It is
 * validated as a hosted handle under `handleDomain`. A domain that cannot host
 * any handle is an operator misconfiguration: it throws a `DomainError` coded
 * `InvalidHandleDomain` (status 500) that callers pass on, not show. */
export function generateRandomHandleLocalPart(handleDomain: string): string {
  const { leadingCharacters, characters, minLength, maxLength } = RANDOM_HANDLE;
  const domain = handleDomain.replace(/^\./, "");
  const length = randomInt(minLength, maxLength + 1);
  let label = leadingCharacters[randomInt(leadingCharacters.length)]!;
  while (label.length < length)
    label += characters[randomInt(characters.length)]!;
  const handle = `${label}.${domain}`;
  try {
    ensureValidHandle(handle);
    validateHostedHandle(handle, [domain]);
  } catch {
    throw new DomainError(
      "InvalidHandleDomain",
      500,
      "The hosted handle domain cannot host handles",
    );
  }
  return label;
}

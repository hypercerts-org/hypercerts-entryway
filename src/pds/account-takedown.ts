import { HttpError } from "../http/http-error.mjs";
import { registryXrpc } from "./client.mjs";
import {
  adminReadFailure,
  invalidAdminResponse,
  isRecord,
  pinnedAdminTargetOf,
  rejectAdminCredentials,
  type PinnedAdminDependencies,
  type PinnedAdminTarget,
  type PlacedPds,
} from "./pinned-admin-read.js";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const getSubjectStatusMethod = "com.atproto.admin.getSubjectStatus";
const updateSubjectStatusMethod = "com.atproto.admin.updateSubjectStatus";

/** A pinned, authorized admin target and the transport that reaches it. */
export interface TakedownTarget extends PinnedAdminTarget {
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
}

/** The stock PDS reports a missing account with the code `NotFound` (HTTP 400)
 * and a PDS behind a proxy may use 404 with it. A 404 without that code is some
 * other server's answer, such as a proxy while the PDS restarts, and says
 * nothing about the account. */
export function isAbsentSubject(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.status === 400 || error.status === 404) &&
    (error.error === "NotFound" || error.error === "AccountNotFound")
  );
}

/** Whether the PDS has the account taken down; null when it has no such
 * account. */
export async function readTakedown(
  target: TakedownTarget,
  did: string,
): Promise<boolean | null> {
  let raw: unknown;
  try {
    raw = await registryXrpc(
      target.internalUrl,
      `${getSubjectStatusMethod}?did=${encodeURIComponent(did)}`,
      undefined,
      target.authorization,
      target.registryVerifier,
      target.registryTransport ?? registryPdsFetch,
    );
  } catch (error: unknown) {
    if (isAbsentSubject(error)) return null;
    throw adminReadFailure(error, getSubjectStatusMethod);
  }
  rejectAdminCredentials(raw, getSubjectStatusMethod);
  if (
    !isRecord(raw) ||
    !isRecord(raw.subject) ||
    raw.subject.$type !== "com.atproto.admin.defs#repoRef" ||
    raw.subject.did !== did ||
    !isRecord(raw.takedown) ||
    typeof raw.takedown.applied !== "boolean"
  )
    throw invalidAdminResponse(getSubjectStatusMethod);
  return raw.takedown.applied;
}

/** Sets the PDS's takedown to `ref` (null reverses it). An account the PDS does
 * not have is ignored: there is nothing there to enforce. */
export async function writeTakedown(
  target: TakedownTarget,
  did: string,
  ref: string | null,
): Promise<void> {
  try {
    await registryXrpc(
      target.internalUrl,
      updateSubjectStatusMethod,
      {
        subject: { $type: "com.atproto.admin.defs#repoRef", did },
        takedown: ref === null ? { applied: false } : { applied: true, ref },
      },
      target.authorization,
      target.registryVerifier,
      target.registryTransport ?? registryPdsFetch,
    );
  } catch (error: unknown) {
    if (isAbsentSubject(error)) return;
    throw adminReadFailure(error, updateSubjectStatusMethod);
  }
}

export type TakedownPds = PlacedPds;

/** Pins the target of an account's host, then reads or writes its takedown. */
export function createTakedownClient(deps: PinnedAdminDependencies) {
  const target = async (pds: TakedownPds): Promise<TakedownTarget> => ({
    ...(await pinnedAdminTargetOf(deps, pds)),
    registryVerifier: deps.registryVerifier,
    registryTransport: deps.registryTransport,
  });
  return {
    read: async (pds: TakedownPds, did: string) =>
      readTakedown(await target(pds), did),
    write: async (pds: TakedownPds, did: string, ref: string | null) =>
      writeTakedown(await target(pds), did, ref),
  };
}

export type TakedownClient = ReturnType<typeof createTakedownClient>;

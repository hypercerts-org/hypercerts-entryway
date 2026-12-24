import { isValidCid } from "@atproto/common";
import { isAbsentSubject } from "./account-takedown.js";
import { registryXrpc } from "./client.mjs";
import {
  invalidAdminResponse,
  isRecord,
  pinnedAdminTargetOf,
  pinnedReadFailure,
  rejectAdminCredentials,
  type PinnedAdminDependencies,
  type PinnedAdminTarget,
  type PlacedPds,
} from "./pinned-admin-read.js";
import { registryPdsFetch } from "./registry-transport.mjs";

const GET = "com.atproto.admin.getSubjectStatus";
const UPDATE = "com.atproto.admin.updateSubjectStatus";

export const RECORD_REF = "com.atproto.repo.strongRef";
export const BLOB_REF = "com.atproto.admin.defs#repoBlobRef";

export interface RecordRef {
  $type: typeof RECORD_REF;
  uri: string;
  cid: string;
}
export interface BlobRef {
  $type: typeof BLOB_REF;
  did: string;
  cid: string;
}
export type ContentRef = RecordRef | BlobRef;

/** The longest reference that Entryway accepts for a takedown. One that was set
 * on the PDS directly can be longer, and is shortened. */
const MAX_REF_LENGTH = 256;

/** What a status is asked of: a record has one whatever its version is. */
export type ContentName = Pick<RecordRef, "uri"> | Omit<BlobRef, "$type">;

export interface Takedown {
  applied: boolean;
  ref?: string;
}
export interface ContentStatus {
  subject: ContentRef;
  takedown: Takedown;
}

/** The content that the answer is about, or null when it is not `name`. */
async function answeredRef(
  subject: unknown,
  name: ContentName,
): Promise<ContentRef | null> {
  if (!isRecord(subject)) return null;
  const { $type, uri, did, cid } = subject;
  if (typeof cid !== "string" || !(await isValidCid(cid))) return null;
  if ("uri" in name)
    return $type === RECORD_REF && uri === name.uri
      ? { $type, uri: name.uri, cid }
      : null;
  return $type === BLOB_REF && did === name.did && cid === name.cid
    ? { $type, did: name.did, cid }
    : null;
}

/** Reads and sets the takedown of one record or blob on the PDS, which alone
 * keeps it. */
export function createContentTakedownClient(deps: PinnedAdminDependencies) {
  /** The answer of the PDS, or null when it does not have the subject. */
  const ask = async (
    target: PinnedAdminTarget | PlacedPds,
    method: string,
    path: string,
    body?: object,
  ): Promise<unknown> => {
    let answer: unknown;
    try {
      const { internalUrl, authorization } =
        "authorization" in target
          ? target
          : await pinnedAdminTargetOf(deps, target);
      answer = await registryXrpc(
        internalUrl,
        path,
        body,
        authorization,
        deps.registryVerifier,
        deps.registryTransport ?? registryPdsFetch,
      );
    } catch (error) {
      if (isAbsentSubject(error)) return null;
      throw pinnedReadFailure(error, method);
    }
    rejectAdminCredentials(answer, method);
    return answer;
  };
  return {
    /** Pins the target once, for many reads in a row. */
    target: (pds: PlacedPds) => pinnedAdminTargetOf(deps, pds),
    /** Null when the PDS does not have the content. */
    async read(
      pds: PinnedAdminTarget | PlacedPds,
      name: ContentName,
    ): Promise<ContentStatus | null> {
      const query = new URLSearchParams(
        "uri" in name ? { uri: name.uri } : { did: name.did, blob: name.cid },
      );
      const answer = await ask(pds, GET, `${GET}?${query.toString()}`);
      if (answer === null) return null;
      if (!isRecord(answer) || !isRecord(answer.takedown))
        throw invalidAdminResponse(GET);
      const subject = await answeredRef(answer.subject, name);
      const { applied, ref } = answer.takedown;
      if (
        !subject ||
        typeof applied !== "boolean" ||
        (ref !== undefined && typeof ref !== "string")
      )
        throw invalidAdminResponse(GET);
      return {
        subject,
        takedown: {
          applied,
          ...(applied && ref !== undefined
            ? { ref: ref.slice(0, MAX_REF_LENGTH) }
            : {}),
        },
      };
    },
    /** Sets the whole state, so a repeat is safe. The PDS also accepts content
     * that it does not have: only `read` tells whether the state is in force. */
    async write(
      pds: PlacedPds,
      subject: ContentRef,
      takedown: Takedown,
    ): Promise<void> {
      await ask(pds, UPDATE, UPDATE, { subject, takedown });
    },
  };
}

export type ContentTakedownClient = ReturnType<
  typeof createContentTakedownClient
>;

import { isValidCid } from "@atproto/common";
import { AtUri, isAtUriString, isValidDid } from "@atproto/syntax";
import {
  adminAuditEvent,
  changeCheckOf,
  type AdminAuditEvent,
  type AdminAuthority,
  type AssertHost,
} from "../../accounts/admin-audit.js";
import { DomainError } from "../../accounts/errors.js";
import { isHosted } from "../../accounts/rules.js";
import type { AccountRow } from "../../accounts/types.js";
import { HttpError } from "../../http/http-error.mjs";
import {
  BLOB_REF,
  RECORD_REF,
  type ContentName,
  type ContentRef,
  type ContentStatus,
  type ContentTakedownClient,
} from "../../pds/content-takedown.js";
import type { PlacedPds } from "../../pds/pinned-admin-read.js";

const invalid = (message: string) =>
  new HttpError(400, "InvalidRequest", message);
/** Also the stock answer. */
const notFound = () => new HttpError(400, "NotFound", "Subject not found");

/** Content together with the account that it belongs to. */
interface Owned<T> {
  did: string;
  content: T;
}

function parseRecordUri(uri: unknown): {
  did: string;
  uri: string;
  isSpace: boolean;
} {
  const parsed =
    typeof uri === "string" && isAtUriString(uri) ? new AtUri(uri) : null;
  // A handle can name another account by the time that the PDS reads it.
  if (
    typeof uri !== "string" ||
    !parsed?.authorDid ||
    !parsed.collection ||
    !parsed.rkey ||
    parsed.search ||
    parsed.hash ||
    parsed.toString() !== uri
  )
    throw invalid("Name a record by its AT URI, with the DID of the account");
  return { did: parsed.authorDid, uri, isSpace: parsed.isSpace };
}

async function parseCid(cid: unknown): Promise<string> {
  if (typeof cid !== "string" || !(await isValidCid(cid)))
    throw invalid("Provide a valid CID");
  return cid;
}

function parseDid(did: unknown): string {
  if (typeof did !== "string" || !isValidDid(did))
    throw invalid("Provide the DID of the account that has the blob");
  return did;
}

/** The record or blob that a takedown names. */
export async function parseContentRef(
  subject: unknown,
): Promise<Owned<ContentRef>> {
  const given = (subject ?? {}) as Record<string, unknown>;
  if (given.$type === RECORD_REF) {
    const { did, uri, isSpace } = parseRecordUri(given.uri);
    // The words of the stock PDS, which refuses it too.
    if (isSpace) throw invalid("Space records cannot be taken down");
    const cid = await parseCid(given.cid);
    return { did, content: { $type: RECORD_REF, uri, cid } };
  }
  if (given.$type === BLOB_REF) {
    const did = parseDid(given.did);
    const cid = await parseCid(given.cid);
    return { did, content: { $type: BLOB_REF, did, cid } };
  }
  throw invalid("The subject must be an account, a record or a blob");
}

/** The record or blob that a status is asked of. The stock PDS reads a blob
 * first when the request names both. */
export async function parseContentName({
  did,
  uri,
  blob,
}: Record<string, unknown>): Promise<Owned<ContentName>> {
  if (!blob) {
    const record = parseRecordUri(uri);
    return { did: record.did, content: { uri: record.uri } };
  }
  const owner = parseDid(did);
  return {
    did: owner,
    content: { did: owner, cid: await parseCid(blob) },
  };
}

export interface ContentTakedownDeps {
  db: { transact<T>(operation: () => Promise<T>): Promise<T> };
  get(did: string): Promise<AccountRow | null>;
  /** The host the account is placed on, authenticated against the registry. */
  pdsFor(row: AccountRow): Promise<PlacedPds>;
  pds: ContentTakedownClient;
  /** Stores the audit record on the caller's transaction. */
  recordEvent(event: AdminAuditEvent): Promise<void>;
  /** The PDS an unfinished move takes the account to, or null without a move.
   * Read on the caller's transaction. */
  unfinishedMoveTarget(did: string): Promise<string | null>;
}

/** The takedown of single records and blobs. The PDS of the account alone keeps
 * it; Entryway decides who may ask, and records each request for a change. */
export function createContentTakedown(deps: ContentTakedownDeps) {
  const ownerOf = async (
    did: string,
    authorize: (hostId: string | undefined) => void | Promise<void>,
  ): Promise<AccountRow> => {
    const row = await deps.get(did);
    await authorize(row?.pdsId);
    if (!row || !isHosted(row)) throw notFound();
    return row;
  };
  return {
    /** The record is stored before the PDS is asked, so it is also there for a
     * change whose answer is lost. */
    async set(
      { did, content }: Owned<ContentRef>,
      {
        applied,
        ref,
        actor,
        hostScoped,
        authorizeChange,
      }: AdminAuthority & { applied: boolean; ref?: string | undefined },
    ): Promise<ContentStatus> {
      const takedown = {
        applied,
        ...(applied && ref !== undefined ? { ref } : {}),
      };
      const change = "admin-content-takedown";
      const authorize = changeCheckOf({ actor, hostScoped, authorizeChange });
      const row = await deps.db.transact(async () => {
        const owner = await ownerOf(did, (hostId) =>
          authorize?.(change, did, hostId),
        );
        // The move could not copy the blob and would leave the account
        // deactivated. A restore is what lets such a move go on.
        if (
          applied &&
          content.$type === BLOB_REF &&
          (await deps.unfinishedMoveTarget(did)) !== null
        )
          throw new HttpError(
            409,
            "MigrationPending",
            "An unfinished move takes this account to another PDS, and it cannot copy a blob that is taken down. Nothing was changed. Take the blob down when the move has ended",
          );
        await deps.recordEvent(
          adminAuditEvent(change, did, actor, {
            ...(content.$type === RECORD_REF
              ? { subjectType: "record", uri: content.uri }
              : { subjectType: "blob" }),
            cid: content.cid,
            applied,
            ref: takedown.ref ?? null,
          }),
        );
        return owner;
      });
      const pds = await deps.pdsFor(row);
      await deps.pds.write(pds, content, takedown);
      const observed = await deps.pds.read(pds, content);
      if (!observed) throw notFound();
      if (observed.takedown.applied !== applied)
        throw new DomainError(
          "UpstreamUnavailable",
          503,
          "The PDS did not confirm the takedown",
        );
      return { subject: content, takedown: observed.takedown };
    },
    async status(
      { did, content }: Owned<ContentName>,
      assertHost: AssertHost,
    ): Promise<ContentStatus> {
      const row = await ownerOf(did, assertHost);
      const status = await deps.pds.read(await deps.pdsFor(row), content);
      if (!status) throw notFound();
      return status;
    },
  };
}

export type ContentTakedown = ReturnType<typeof createContentTakedown>;

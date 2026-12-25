import type { StoredRow } from "../executor.js";
import { canonicalJson } from "../../plc/canonical.js";
import {
  custodyKey,
  object,
  only,
  revisionKey,
  unmapped,
  type HostReference,
  type ObservationEntry,
  type OperationGroup,
  type ProofContext,
  type StateEntry,
  type UnreservedDecoder,
  type Reservation,
} from "./pds-reference-proof.js";
import {
  assertJournal,
  historyReference,
} from "./pds-account-operation-proof.js";

/**
 * An observation a decoder accepts. Its row and value agree, it holds no
 * tombstone, every entry it holds is the stored custody record of the same
 * account, and the group holds exactly one event per entry that names the
 * observation, and no other event that names it. A nullified entry is refused
 * unless `nullified` is `"read"`: its event is then the directory's
 * nullification of that entry.
 */
export function assertObservation(
  group: OperationGroup,
  context: ProofContext,
  { row, observation }: ObservationEntry,
  { nullified = "refused" }: { nullified?: "refused" | "read" } = {},
): void {
  const named = group.history.filter(
    (event) => event.supporting_observation_id === row.id,
  );
  if (
    observation.id !== row.id ||
    observation.did !== row.did ||
    observation.directory !== row.directory ||
    observation.operationId !== group.id ||
    !observation.entries.length ||
    observation.snapshot.tombstone ||
    named.length !== observation.entries.length
  )
    unmapped();
  for (const entry of observation.entries) {
    const record = context.custodyByKey.get(custodyKey(row.did, entry.cid));
    const [event] = named.filter((item) => item.cid === entry.cid);
    const kind = entry.nullified ? "nullified" : "observed";
    const provenance = entry.nullified
      ? "directory-asserted-nullification"
      : "directory-observed-publication";
    if (
      (entry.nullified && nullified === "refused") ||
      !record ||
      canonicalJson(entry.operation) !== record.operation ||
      !event ||
      event.kind !== kind ||
      event.provenance !== provenance ||
      event.did !== row.did ||
      event.operation_id !== group.id
    )
      unmapped();
  }
}

/** The entries of every observation of the group, counted. */
export const entriesOf = (group: OperationGroup): number =>
  group.observations.reduce(
    (count, { observation }) => count + observation.entries.length,
    0,
  );

/**
 * Every history event, observation, journal and pending-refresh row of the
 * group is about one account. A change that only called its host is about
 * none.
 */
export function assertOneAccount(group: OperationGroup): void {
  const accounts = new Set<unknown>([
    ...group.history.map((event) => event.did),
    ...group.observations.map(({ row }) => row.did),
    ...group.journals.map(({ value }) => value.did),
    ...group.refreshPending.map(({ row }) => row.key),
  ]);
  if (accounts.size > 1) unmapped();
}

/**
 * A pending-refresh row in the shape the signup, handle and move decoders
 * accept: it only says custody evidence was unavailable.
 */
export function assertRefreshPending({ value }: StateEntry): void {
  if (
    !only(value, ["error", "operationId"]) ||
    value.error !== "CustodyEvidenceUnavailable"
  )
    unmapped();
}

/**
 * Following `prev` from a custody record of an account meets every record
 * once and ends at a record whose `prev` is null, the genesis.
 */
export function assertLeadsToGenesis(
  context: ProofContext,
  did: string,
  start: StoredRow<"custody_operations">,
): void {
  const seen = new Set([start.cid]);
  let facts = object(start.operation);
  while (facts.prev !== null) {
    const cid = facts.prev;
    if (typeof cid !== "string" || seen.has(cid)) unmapped();
    const earlier = context.custodyByKey.get(custodyKey(did, cid));
    if (!earlier) unmapped();
    seen.add(cid);
    facts = object(earlier.operation);
  }
}

/**
 * The reservation of the operation that placed an account, read from the
 * account's surviving custody records and from no clock. Nullified records
 * and unpublished `plc-sign` releases are not part of the surviving chain;
 * the remaining records form one line back to the genesis, so the head is
 * the one record no other surviving record of the account names as `prev`.
 * Walking back from the head, the first record that a signup or a managed
 * move signed names the operation: its reservation is the host the account
 * is placed on. Several heads, a cycle, or no such record are unmapped.
 */
function didHistoryIndex(context: ProofContext, did: string) {
  const nullified = new Set<string>();
  const observed = new Set<string>();
  const signedByCid = new Map<string, StoredRow<"custody_history">[]>();
  for (const event of context.history) {
    if (event.did !== did) continue;
    if (event.kind === "nullified") nullified.add(event.cid);
    else if (event.kind === "observed") observed.add(event.cid);
    else if (event.kind === "signed") {
      const bucket = signedByCid.get(event.cid);
      if (bucket === undefined) signedByCid.set(event.cid, [event]);
      else bucket.push(event);
    }
  }
  return { nullified, observed, signedByCid };
}

function isUnpublishedPlcSignEvent(
  context: ProofContext,
  event: StoredRow<"custody_history">,
): boolean {
  const kind =
    event.operation_id === null
      ? undefined
      : context.operationsById.get(event.operation_id)?.kind;
  return (
    event.operation_id !== null &&
    (kind === "plc-sign" || kind === "spaces-kem-publish") &&
    !context.reservationsByOperation.has(event.operation_id)
  );
}

function survivingCustodyRecords(
  context: ProofContext,
  did: string,
): StoredRow<"custody_operations">[] {
  const records = context.custodyByDid.get(did) ?? [];
  const { nullified, observed, signedByCid } = didHistoryIndex(context, did);
  const active = records.filter((record) => !nullified.has(record.cid));
  const namedByActive = new Set(
    active.map((record) => object(record.operation).prev),
  );
  return active.filter((record) => {
    if (observed.has(record.cid) || namedByActive.has(record.cid)) return true;
    const signed = signedByCid.get(record.cid);
    return !(
      signed &&
      signed.length > 0 &&
      signed.every((event) => isUnpublishedPlcSignEvent(context, event))
    );
  });
}

function placingReservation(context: ProofContext, did: string): Reservation {
  const surviving = survivingCustodyRecords(context, did);
  const survivingByCid = new Map(
    surviving.map((record) => [record.cid, record]),
  );
  const named = new Set(
    surviving.map((record) => object(record.operation).prev),
  );
  const heads = surviving.filter((record) => !named.has(record.cid));
  const seen = new Set<string>();
  let record = heads.length === 1 ? heads[0] : undefined;
  while (record && !seen.has(record.cid)) {
    seen.add(record.cid);
    const operationId = context.signedByKey.get(
      custodyKey(did, record.cid),
    )?.operation_id;
    const reservation =
      operationId == null
        ? undefined
        : context.reservationsByOperation.get(operationId);
    if (reservation) return reservation;
    const { prev } = object(record.operation);
    record = typeof prev === "string" ? survivingByCid.get(prev) : undefined;
  }
  return unmapped();
}

function hasManagedMoveAfterDeparture(
  context: ProofContext,
  did: string,
  reservation: Reservation,
  departureMoveCid: string,
): boolean {
  if (reservation.purpose === "registration") return false;
  // Walk backward from the current surviving head: if we hit the reservation's
  // signed custody record before reaching the departure move CID, a managed
  // move placed the account after that departure.
  const surviving = survivingCustodyRecords(context, did);
  const survivingByCid = new Map(
    surviving.map((record) => [record.cid, record]),
  );
  const named = new Set(
    surviving.map((record) => object(record.operation).prev),
  );
  const heads = surviving.filter((record) => !named.has(record.cid));
  const seen = new Set<string>();
  let record = heads.length === 1 ? heads[0] : undefined;
  while (record && !seen.has(record.cid)) {
    if (record.cid === departureMoveCid) return false;
    seen.add(record.cid);
    const operationId = context.signedByKey.get(
      custodyKey(did, record.cid),
    )?.operation_id;
    if (operationId === reservation.operation_id) return true;
    const { prev } = object(record.operation);
    record = typeof prev === "string" ? survivingByCid.get(prev) : undefined;
  }
  return false;
}

/**
 * The account row is on the host of the operation that placed the account,
 * with the revision and public target that operation reserved. When a decoded
 * historical departure receipt exists from an earlier hosting generation and
 * no subsequent managed move replaced it, the account returned publicly at a
 * higher generation and must still point to an associated host revision whose
 * saved fields agree.
 */
export function assertAccountPlaced(context: ProofContext, did: string): void {
  const reservation = placingReservation(context, did);
  const account = context.accountsByDid.get(did);
  const data = account && object(account.data);
  if (!account || !data || data.did !== did) unmapped();
  let latestHistoricalDeparture: StoredRow<"account_departures"> | undefined;
  for (const receipt of context.departures) {
    if (
      receipt.did !== did ||
      receipt.hosting_generation >= account.hosting_generation
    )
      continue;
    if (
      !latestHistoricalDeparture ||
      receipt.hosting_generation > latestHistoricalDeparture.hosting_generation
    )
      latestHistoricalDeparture = receipt;
  }
  if (
    latestHistoricalDeparture &&
    !hasManagedMoveAfterDeparture(
      context,
      did,
      reservation,
      latestHistoricalDeparture.move_cid,
    )
  ) {
    const revision =
      typeof data.pdsRevision === "number" &&
      Number.isSafeInteger(data.pdsRevision)
        ? context.revisionsByKey.get(
            revisionKey(account.pds_id, data.pdsRevision),
          )
        : undefined;
    if (
      !revision ||
      !context.associated.has(revisionKey(account.pds_id, revision.revision)) ||
      data.pdsId !== account.pds_id ||
      data.pdsUrl !== revision.public_url
    )
      unmapped();
    return;
  }
  if (
    account.pds_id !== reservation.host_id ||
    data.pdsId !== reservation.host_id ||
    data.pdsRevision !== reservation.revision ||
    data.pdsUrl !== reservation.public_target
  )
    unmapped();
}

/**
 * A host's role for an account: `placement` when a non-deleted, non-departed
 * account row is on it, otherwise `retention` (the host keeps a deleted
 * account's row, a departed account's inactive copy, or the inactive copy of
 * an account now placed elsewhere).
 */
export function hostRole(
  context: ProofContext,
  did: unknown,
  hostId: string,
): "placement" | "retention" {
  const account =
    typeof did === "string" ? context.accountsByDid.get(did) : undefined;
  return account?.pds_id === hostId &&
    account.status !== "deleted" &&
    account.status !== "departed"
    ? "placement"
    : "retention";
}

const PUBLISH_HANDLE = "publish-handle";
const UPDATE_ACCOUNT_HANDLE = "com.atproto.admin.updateAccountHandle";
const handleJournal = {
  kind: "handle",
  journal: ["handle", "previousHandle", "plcOp", "plcOpCid"],
};

/**
 * The hostname a URL names, without the one trailing dot that DNS ignores.
 * A target that is no URL is not read.
 */
export function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/\.$/, "");
  } catch {
    return unmapped();
  }
}

/**
 * The update Entryway signed for a handle change: Entryway authorized it, and
 * it equals the account's previous custody record apart from `prev` and the
 * handle. So it named no other host and changed no key, and so on back to the
 * genesis: following `prev` meets every record once and ends at a record whose
 * `prev` is null. A signed update is never without its publication attempt.
 */
function assertHandleUpdate(
  group: OperationGroup,
  context: ProofContext,
  event: StoredRow<"custody_history">,
): void {
  const stored = context.custodyByKey.get(custodyKey(event.did, event.cid));
  const update = stored && object(stored.operation);
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    !update ||
    typeof update.prev !== "string" ||
    !group.attempts.some((attempt) => attempt.step === PUBLISH_HANDLE)
  )
    unmapped();
  const previous = context.custodyByKey.get(custodyKey(event.did, update.prev));
  if (!previous) unmapped();
  const apart = (facts: Record<string, unknown>) => {
    const { prev, alsoKnownAs, ...rest } = facts;
    return canonicalJson(rest);
  };
  if (apart(update) !== apart(object(previous.operation))) unmapped();
  assertLeadsToGenesis(context, event.did, previous);
}

function knownHostNames(context: ProofContext): Set<string> {
  return new Set(
    context.revisions.flatMap((revision) =>
      [revision.public_url, revision.internal_url].map(hostname),
    ),
  );
}

/**
 * A handle change: Entryway signed an update that changed only the handle,
 * published it to the directory, observed the account's custody and told the
 * host. The parts are read one by one, so an operation that did only part of
 * the work is still read. Only the call to the host names a host.
 */
const handleChange: UnreservedDecoder = {
  references: (group, context): HostReference[] => {
    const { operation, attempts } = group;
    if (
      !operation ||
      operation.kind !== "handle" ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    // The directory is no host: its hostname is none of a stored revision's.
    const hosts = knownHostNames(context);
    const calls = attempts.filter((attempt) => attempt.step !== PUBLISH_HANDLE);
    for (const attempt of attempts)
      if (
        attempt.step === PUBLISH_HANDLE &&
        (attempt.state !== "acknowledged" ||
          attempt.method !== "plc.sendOperation" ||
          hosts.has(hostname(attempt.target)))
      )
        unmapped();
    return calls.length
      ? [historyReference({ attempts: calls }, UPDATE_ACCOUNT_HANDLE, context)]
      : [];
  },
  evidence: async (group, context) => {
    const { history, hostReferences } = group;
    if (hostReferences.length) unmapped();
    assertOneAccount(group);
    const signed = history.filter((event) => event.kind === "signed");
    if (
      signed.length > 1 ||
      (group.attempts.some((attempt) => attempt.step === PUBLISH_HANDLE) &&
        signed.length !== 1)
    )
      unmapped();
    for (const event of signed) assertHandleUpdate(group, context, event);
    for (const entry of group.observations)
      assertObservation(group, context, entry);
    // History is the signed update, if any, plus one observed event per entry.
    if (history.length !== signed.length + entriesOf(group)) unmapped();
    assertJournal(group, handleJournal, "complete");
    for (const entry of group.refreshPending) assertRefreshPending(entry);
  },
};

/**
 * An operator's custody refresh: observations of one account's custody and
 * nothing else. It names no host.
 */
const custodyRefresh: UnreservedDecoder = {
  references: ({ operation }): HostReference[] => {
    if (
      !operation ||
      operation.kind !== "custody-observe" ||
      operation.state !== "complete" ||
      operation.pending
    )
      unmapped();
    return [];
  },
  evidence: async (group, context) => {
    const { history, attempts, journals, hostReferences, refreshPending } =
      group;
    if (
      !group.observations.length ||
      attempts.length ||
      journals.length ||
      hostReferences.length ||
      refreshPending.length ||
      // History is one observed event per entry of the observations.
      history.length !== entriesOf(group)
    )
      unmapped();
    assertOneAccount(group);
    for (const entry of group.observations)
      assertObservation(group, context, entry);
  },
};

const PUBLISH_KEM = "publish-kem-key";
const PUBLISH_KEM_RETRY = "publish-kem-key:1";
const PREPARE_SPACES_MIGRATION = "internal.pds.prepareSpacesMigration";
const COMPLETE_SPACES_MIGRATION = "internal.pds.completeSpacesMigration";
const kemJournal = {
  kind: "spaces-kem-publish",
  journal: ["kemKey", "plcOp", "plcOpCid", "dispatchStep"],
};

const isPublishKemStep = (step: string): boolean =>
  step === PUBLISH_KEM || step === PUBLISH_KEM_RETRY;

function assertKemJournal(
  group: OperationGroup,
  hasPdsCalls: boolean,
  hasPlcSteps: boolean,
): void {
  const journal = group.journals[0]?.value;
  const dispatchStep = journal?.dispatchStep;
  if (
    dispatchStep !== undefined &&
    (typeof dispatchStep !== "string" || !isPublishKemStep(dispatchStep))
  )
    unmapped();
  const rawPhase = journal?.phase;
  const journalPhase =
    rawPhase === "pds-pending" ||
    (rawPhase === "superseded" && !hasPdsCalls && hasPlcSteps)
      ? rawPhase
      : "complete";
  assertJournal(group, kemJournal, journalPhase);
}

function assertKemUpdate(
  group: OperationGroup,
  context: ProofContext,
  event: StoredRow<"custody_history">,
): void {
  const stored = context.custodyByKey.get(custodyKey(event.did, event.cid));
  const update = stored && object(stored.operation);
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    !update ||
    typeof update.prev !== "string" ||
    !group.attempts.some((attempt) => isPublishKemStep(attempt.step))
  )
    unmapped();
  const previous = context.custodyByKey.get(custodyKey(event.did, update.prev));
  if (!previous) unmapped();
  const withoutKemAndPrev = (facts: Record<string, unknown>) => {
    const { prev: _prev, verificationMethods, ...rest } = facts;
    if (
      typeof verificationMethods !== "object" ||
      verificationMethods === null ||
      Array.isArray(verificationMethods)
    )
      unmapped();
    const { atproto_kem: _kem, ...otherMethods } =
      verificationMethods as Record<string, unknown>;
    return canonicalJson({ ...rest, verificationMethods: otherMethods });
  };
  if (
    withoutKemAndPrev(update) !== withoutKemAndPrev(object(previous.operation))
  )
    unmapped();
  const methods = update.verificationMethods as Record<string, unknown>;
  if (typeof methods.atproto_kem !== "string" || !methods.atproto_kem)
    unmapped();
  assertLeadsToGenesis(context, event.did, previous);
}

const spacesKemPublish: UnreservedDecoder = {
  references: (group, context): HostReference[] => {
    const { operation, attempts } = group;
    if (
      !operation ||
      operation.kind !== "spaces-kem-publish" ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    const hosts = knownHostNames(context);
    const pdsCalls = attempts.filter(
      (attempt) => !isPublishKemStep(attempt.step),
    );
    for (const attempt of attempts)
      if (
        isPublishKemStep(attempt.step) &&
        (attempt.state !== "acknowledged" ||
          attempt.method !== "plc.sendOperation" ||
          hosts.has(hostname(attempt.target)))
      )
        unmapped();
    if (!pdsCalls.length) return [];
    const byMethod = new Map<string, typeof pdsCalls>();
    for (const attempt of pdsCalls) {
      if (
        attempt.step !== PREPARE_SPACES_MIGRATION &&
        attempt.step !== COMPLETE_SPACES_MIGRATION
      )
        unmapped();
      const bucket = byMethod.get(attempt.step) ?? [];
      bucket.push(attempt);
      byMethod.set(attempt.step, bucket);
    }
    const refs = [...byMethod.entries()].map(([method, groupAttempts]) =>
      historyReference({ attempts: groupAttempts }, method, context),
    );
    const [first] = refs;
    if (!first || new Set(refs.map((ref) => ref.hostId)).size !== 1) unmapped();
    return [first];
  },
  evidence: async (group, context) => {
    const { history, hostReferences, attempts } = group;
    if (hostReferences.length) unmapped();
    assertOneAccount(group);
    const plcSteps = new Set(
      attempts
        .filter((attempt) => isPublishKemStep(attempt.step))
        .map((attempt) => attempt.step),
    );
    const signed = history.filter((event) => event.kind === "signed");
    if (signed.length > 2 || signed.length !== plcSteps.size) unmapped();
    for (const event of signed) assertKemUpdate(group, context, event);
    for (const entry of group.observations)
      assertObservation(group, context, entry);
    if (history.length !== signed.length + entriesOf(group)) unmapped();
    const pdsCalls = attempts.filter(
      (attempt) => !isPublishKemStep(attempt.step),
    );
    assertKemJournal(group, pdsCalls.length > 0, plcSteps.size > 0);
    for (const entry of group.refreshPending) assertRefreshPending(entry);
  },
};

/** Handle changes, custody refreshes and Spaces KEM publications, by operation kind. */
export const custodyOperationDecoders: ReadonlyMap<string, UnreservedDecoder> =
  new Map([
    ["handle", handleChange],
    ["custody-observe", custodyRefresh],
    ["spaces-kem-publish", spacesKemPublish],
  ]);

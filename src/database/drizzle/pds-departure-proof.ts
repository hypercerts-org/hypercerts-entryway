import type { StoredRow } from "../executor.js";
import { canonicalJson } from "../../plc/canonical.js";
import {
  assertLeadsToGenesis,
  assertObservation,
  assertOneAccount,
  entriesOf,
} from "./pds-custody-proof.js";
import {
  custodyKey,
  object,
  revisionKey,
  unmapped,
  type HostReference,
  type ObservationEntry,
  type OperationGroup,
  type ProofContext,
  type UnreservedDecoder,
} from "./pds-reference-proof.js";

/** These operations call no host, keep no journal and reserve nothing: both
 * read the directory and local storage only. */
function assertNoHostWork(group: OperationGroup): void {
  if (
    group.attempts.length ||
    group.journals.length ||
    group.hostReferences.length ||
    group.moveHistory.length ||
    group.moveOperations.length
  )
    unmapped();
}

/**
 * The update Entryway signed for an account: authorized by Entryway, with no
 * observation behind it, equal to the account's stored custody record, and
 * following the account's previous record, which leads back to the genesis.
 */
function assertSignedRelease(
  group: OperationGroup,
  context: ProofContext,
  event: StoredRow<"custody_history">,
): void {
  const stored = context.custodyByKey.get(custodyKey(event.did, event.cid));
  const released = stored && object(stored.operation);
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    event.operation_id !== group.id ||
    !released ||
    typeof released.prev !== "string"
  )
    unmapped();
  const previous = context.custodyByKey.get(
    custodyKey(event.did, released.prev),
  );
  if (!previous) unmapped();
  assertLeadsToGenesis(context, event.did, previous);
}

/**
 * A signature for an account's holder. Entryway first observes the account's
 * custody; when the request then succeeds, it signs one update. A refused or
 * abandoned request has the observation and no signed update. Nothing is sent
 * to a host, so the operation names none: the account's own row is what names
 * its host.
 */
const plcSign: UnreservedDecoder = {
  references: ({ operation }): HostReference[] => {
    if (
      !operation ||
      operation.kind !== "plc-sign" ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    return [];
  },
  evidence: async (group, context) => {
    assertNoHostWork(group);
    // A receipt belongs to the settlement that wrote it, never to a signature.
    if (group.departures.length || group.refreshPending.length) unmapped();
    assertOneAccount(group);
    const signed = group.history.filter((event) => event.kind === "signed");
    if (signed.length > 1) unmapped();
    for (const event of signed) assertSignedRelease(group, context, event);
    for (const entry of group.observations)
      assertObservation(group, context, entry);
    // History is the signed update, if any, plus one observed event per entry.
    if (group.history.length !== signed.length + entriesOf(group)) unmapped();
    // A signature is never given without the custody observed before it.
    if (signed.length && !group.observations.length) unmapped();
  },
};

/**
 * The custody observed for a settlement. As the shared observation check,
 * except that a nullified entry is read with its nullification: a departure
 * is settled on the entries the directory did not nullify, and the observed
 * lineage may hold a superseded branch.
 */
function assertObservedLineage(
  group: OperationGroup,
  context: ProofContext,
  { row, observation }: ObservationEntry,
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
    if (
      !record ||
      canonicalJson(entry.operation) !== record.operation ||
      !event ||
      event.kind !== (entry.nullified ? "nullified" : "observed") ||
      event.provenance !==
        (entry.nullified
          ? "directory-asserted-nullification"
          : "directory-observed-publication") ||
      event.did !== row.did ||
      event.operation_id !== group.id
    )
      unmapped();
  }
}

/**
 * A settled public departure. The receipt names the source host, which keeps
 * the account's inactive copy: a retention reference. Its observation is the
 * lineage the departure was settled on, and its move is the update a
 * signature operation of the same account released. The settlement called no
 * host and kept no journal; an attempt that did not settle wrote nothing and
 * names no host.
 */
const departureSettlement: UnreservedDecoder = {
  references: (group, context): HostReference[] => {
    const { operation } = group;
    if (
      !operation ||
      operation.kind !== "account-departure" ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    const [receipt] = group.departures;
    if (!receipt) unmapped();
    const revision = context.revisionsByKey.get(
      revisionKey(receipt.source_host_id, receipt.source_effective_revision),
    );
    if (!revision) unmapped();
    return [{ kind: "retention", hostId: receipt.source_host_id, revision }];
  },
  evidence: async (group, context) => {
    assertNoHostWork(group);
    if (group.refreshPending.length) unmapped();
    const [receipt] = group.departures;
    if (!receipt || group.departures.length !== 1) unmapped();
    assertOneAccount(group);
    const did = receipt.did;
    if (group.observations.length !== 1) unmapped();
    const [entry] = group.observations;
    if (!entry) unmapped();
    assertObservedLineage(group, context, entry);
    // History is one observed or nullified event per entry of the observation.
    if (group.history.length !== entriesOf(group)) unmapped();
    const { snapshot } = entry.observation;
    if (
      entry.row.did !== did ||
      receipt.observation_id !== entry.row.id ||
      receipt.head_before_cid !== snapshot.headCid ||
      receipt.head_after_cid !== snapshot.headCid ||
      ![
        receipt.placement_anchor_cid,
        receipt.predecessor_cid,
        receipt.move_cid,
      ].every((cid) => snapshot.chain.includes(cid))
    )
      unmapped();
    const signing = context.operations.find(
      (row) => row.id === receipt.signing_operation_id,
    );
    const release = context.history.find(
      (row) => row.id === receipt.signing_event_id,
    );
    if (
      signing?.kind !== "plc-sign" ||
      release?.kind !== "signed" ||
      release.did !== did ||
      release.cid !== receipt.move_cid ||
      release.operation_id !== signing.id
    )
      unmapped();
  },
};

/** A signature for an account's holder and a settled public departure, by
 * operation kind. */
export const departureOperationDecoders: ReadonlyMap<
  string,
  UnreservedDecoder
> = new Map([
  ["plc-sign", plcSign],
  ["account-departure", departureSettlement],
]);

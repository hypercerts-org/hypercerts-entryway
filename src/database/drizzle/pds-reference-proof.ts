import { and, notInArray, sql, type SQL } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { validateCustodyObservation } from "../../plc/custody-observation.js";
import { validateCustodyInventory } from "../../plc/custody.js";
import { canonicalJson } from "../../plc/canonical.js";

type Rows<K extends Parameters<DatabaseExecutor["read"]>[0]> = StoredRow<K>[];
export type Reservation = StoredRow<"pds_placement_reservations">;
export type HostRevision = StoredRow<"pds_host_revisions">;
export type StateRow = StoredRow<"key_value_state">;
export type Candidate = {
  id: string;
  dids: Set<string>;
  endpoints: Set<string>;
  canonicalDid: (value: string) => string;
  canonicalEndpoint: (value: string) => string;
  /** The kinds of reference that refuse the candidate. Every kind refuses
   * when absent: associating a host asks it so. */
  refusing?: ReadonlySet<ReferenceKind> | undefined;
  /** Optional configured managed PLC rotation keys (current + historical)
   * supplied by callers that have runtime configuration. */
  managedRotationKeys?: readonly string[] | undefined;
};
type Evidence = {
  reservations: Rows<"pds_placement_reservations">;
  operations: Rows<"authority_operations">;
  attempts: Rows<"external_operation_attempts">;
  admissions: Rows<"operation_admissions">;
  history: Rows<"custody_history">;
  custody: Rows<"custody_operations">;
  observations: Rows<"custody_observations">;
  inventories: Rows<"migration_custody_inventory">;
  states: Rows<"key_value_state">;
  accounts: Rows<"accounts">;
  departures: Rows<"account_departures">;
  departureHolds: Rows<"account_departure_holds">;
  revisions: Rows<"pds_host_revisions">;
  associations: Rows<"pds_host_enrollment_events">;
};
type Indexes = {
  revisionsByKey: Map<string, HostRevision>;
  associated: Set<string>;
  accountsByDid: Map<string, StoredRow<"accounts">>;
  operationsById: Map<string, StoredRow<"authority_operations">>;
  historyById: Map<string, StoredRow<"custody_history">>;
  observationsById: Map<string, StoredRow<"custody_observations">>;
  custodyByKey: Map<string, StoredRow<"custody_operations">>;
  custodyByDid: Map<string, StoredRow<"custody_operations">[]>;
  /** The signed history event of each custody record, by `custodyKey`. */
  signedByKey: Map<string, StoredRow<"custody_history">>;
  reservationsByOperation: Map<string, Reservation>;
};
/** What a decoder may use: the evidence and how to compare identities and endpoints. */
export type ProofContext = Evidence &
  Indexes & {
    canonicalDid: (value: string) => string;
    canonicalEndpoint: (value: string) => string;
    managedRotationKeys?: readonly string[] | undefined;
  };
type CustodyObservation = ReturnType<typeof validateCustodyObservation>;
type CustodyInventory = ReturnType<typeof validateCustodyInventory>;

/** A decoded state row: its stored row and the JSON object it holds. */
export type StateEntry = { row: StateRow; value: Record<string, unknown> };
export type ObservationEntry = {
  row: StoredRow<"custody_observations">;
  observation: CustodyObservation;
};
export type InventoryEntry = {
  row: StoredRow<"migration_custody_inventory">;
  inventory: CustodyInventory;
};

/** Everything the authority keeps about one authority operation. */
export type OperationGroup = {
  id: string;
  operation: StoredRow<"authority_operations"> | undefined;
  reservation: Reservation | undefined;
  attempts: Rows<"external_operation_attempts">;
  history: Rows<"custody_history">;
  /** Custody records of the group's signed events. */
  custody: Rows<"custody_operations">;
  /** Journal rows of the `operations` namespace (`authorityOperationId`). */
  journals: StateEntry[];
  /** Rows of `registration:host-references` (`operationId`). */
  hostReferences: StateEntry[];
  /** Rows of `custody:refresh-pending` (`operationId`). */
  refreshPending: StateEntry[];
  /** Rows of `migration:history` (`authorityOperationId`), one per move. */
  moveHistory: StateEntry[];
  /** Rows of `migration:operations` (`authorityOperationId`), one per account. */
  moveOperations: StateEntry[];
  observations: ObservationEntry[];
  /** Inventories whose snapshot names one of the group's observations. */
  inventories: InventoryEntry[];
  /** Departure receipts (`settlement_operation_id`), one per settled departure. */
  departures: StoredRow<"account_departures">[];
  /** Persisted departure holds (`operation_id`), one per held departure. */
  departureHolds: StoredRow<"account_departure_holds">[];
};
export type ReservedGroup = OperationGroup & { reservation: Reservation };

/**
 * A host that one operation's evidence names. A `placement` is where the
 * operation put an account or a key, or reserved the host for one. A
 * `retention` is a host that keeps the inactive copy of an account that is
 * placed elsewhere. A `history` is a host the operation dealt with and left
 * nothing on.
 */
export type HostReference = {
  kind: "placement" | "retention" | "history";
  hostId: string;
  revision: HostRevision;
};
export type ReferenceKind = HostReference["kind"];

/** Every kind of reference. */
export const allReferenceKinds: ReadonlySet<ReferenceKind> = new Set([
  "placement",
  "retention",
  "history",
]);

/**
 * Decodes one kind of authority operation. The phases run at different points
 * of the proof so the order of refusals stays what it was before operations
 * were decoded one at a time: `placement` and `operation` run in reservation
 * order, `evidence` only after every reservation passed both.
 */
export type OperationDecoder = {
  /** Reservation checks; returns the hosts the reservation names. */
  placement(group: ReservedGroup, context: ProofContext): HostReference[];
  /** The operation row, its target steps and its attempts. */
  operation(group: ReservedGroup, context: ProofContext): void;
  /** Journal, host reference, custody history, observations, own state. */
  evidence(group: ReservedGroup, context: ProofContext): Promise<void>;
};

/**
 * Decodes one kind of authority operation that has no placement reservation.
 * `references` runs once every reservation passed, `evidence` once the
 * candidate was compared with every host the operation names. An operation
 * without a reservation whose kind has no decoder here is accepted only when
 * it names no host.
 */
export type UnreservedDecoder = {
  /** The operation row and its attempts; returns the hosts they name. */
  references(group: OperationGroup, context: ProofContext): HostReference[];
  /** Journal, host reference, custody history, observations, own state. */
  evidence(group: OperationGroup, context: ProofContext): Promise<void>;
};
export type DecoderRegistry = {
  byKind: ReadonlyMap<string, OperationDecoder>;
  /** By operation kind, for an operation that has no reservation. */
  unreservedByKind: ReadonlyMap<string, UnreservedDecoder>;
  /**
   * Decoder for a reservation whose operation has no registered decoder (or no
   * operation row). It still reads the host the reservation names, so a
   * candidate it references is refused as referenced, and then refuses.
   */
  undecoded: OperationDecoder;
};

export const revisionKey = (host: string, revision: number) =>
  JSON.stringify([host, revision]);
export const custodyKey = (did: string, cid: string) =>
  JSON.stringify([did, cid]);

/** The reservation's host revision is an associated, non-staged stock revision. */
export function associatedRevision(
  context: ProofContext,
  reservation: Reservation,
) {
  const { canonicalEndpoint } = context;
  const key = revisionKey(reservation.host_id, reservation.revision);
  const revision = context.revisionsByKey.get(key);
  if (
    !revision ||
    !context.associated.has(key) ||
    revision.staged_incoming_migration ||
    canonicalEndpoint(revision.public_url) !==
      canonicalEndpoint(reservation.public_target) ||
    canonicalEndpoint(revision.internal_url) !==
      canonicalEndpoint(reservation.target)
  )
    unmapped();
  return revision;
}

export function unmapped(): never {
  throw new Error("PdsEnrollmentReferencesUnmapped");
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function parsedObject(value: string): Record<string, unknown> | undefined {
  try {
    const result: unknown = JSON.parse(value);
    if (isRecord(result)) return result;
  } catch {
    /* Invalid records are not evidence. */
  }
  return undefined;
}
export function object(value: string): Record<string, unknown> {
  return parsedObject(value) ?? unmapped();
}
export function only(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
export function encodedDate(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    only(value, ["$date"]) &&
    typeof value.$date === "string" &&
    Number.isFinite(Date.parse(value.$date))
  );
}

async function readEvidence(db: DatabaseExecutor): Promise<Evidence> {
  // Sequential on purpose: the proof reads one transaction snapshot in a fixed order.
  const reservations = await db.read("pds_placement_reservations");
  const operations = await db.read("authority_operations");
  const attempts = await db.read("external_operation_attempts");
  const admissions = await db.read("operation_admissions");
  const history = await db.read("custody_history");
  const custody = await db.read("custody_operations");
  const observations = await db.read("custody_observations");
  const inventories = await db.read("migration_custody_inventory");
  const states = await db.read("key_value_state", {
    where: outsideHostFreeState(db),
  });
  const accounts = await db.read("accounts");
  const departures = await db.read("account_departures");
  const departureHolds = await db.read("account_departure_holds");
  const revisions = await db.read("pds_host_revisions");
  const associations = await db.read("pds_host_enrollment_events");
  return {
    reservations,
    operations,
    attempts,
    admissions,
    history,
    custody,
    observations,
    inventories,
    states,
    accounts,
    departures,
    departureHolds,
    revisions,
    associations,
  };
}

function indexEvidence(evidence: Evidence): Indexes {
  const custodyByDid = new Map<string, Rows<"custody_operations">>();
  for (const row of evidence.custody) {
    const bucket = custodyByDid.get(row.did);
    if (bucket === undefined) custodyByDid.set(row.did, [row]);
    else bucket.push(row);
  }
  return {
    revisionsByKey: new Map(
      evidence.revisions.map((row) => [
        revisionKey(row.host_id, row.revision),
        row,
      ]),
    ),
    associated: new Set(
      evidence.associations
        .filter((row) => row.kind === "associate" || row.kind === "promote")
        .map((row) => revisionKey(row.host_id, row.revision)),
    ),
    accountsByDid: new Map(evidence.accounts.map((row) => [row.did, row])),
    operationsById: new Map(evidence.operations.map((row) => [row.id, row])),
    historyById: new Map(evidence.history.map((row) => [row.id, row])),
    observationsById: new Map(
      evidence.observations.map((row) => [row.id, row]),
    ),
    custodyByKey: new Map(
      evidence.custody.map((row) => [custodyKey(row.did, row.cid), row]),
    ),
    custodyByDid,
    signedByKey: new Map(
      evidence.history
        .filter((event) => event.kind === "signed")
        .map((event) => [custodyKey(event.did, event.cid), event]),
    ),
    reservationsByOperation: new Map(
      evidence.reservations.map((row) => [row.operation_id, row]),
    ),
  };
}

/** State namespaces whose rows name the authority operation they belong to. */
const operationState = {
  operations: { operationKey: "authorityOperationId", bucket: "journals" },
  "registration:host-references": {
    operationKey: "operationId",
    bucket: "hostReferences",
  },
  "custody:refresh-pending": {
    operationKey: "operationId",
    bucket: "refreshPending",
  },
  "migration:history": {
    operationKey: "authorityOperationId",
    bucket: "moveHistory",
  },
  "migration:operations": {
    operationKey: "authorityOperationId",
    bucket: "moveOperations",
  },
} as const;

type Partition = {
  groups: Map<string, OperationGroup>;
  /** State rows that belong to no operation. */
  otherState: StateRow[];
  /** Some row could not be assigned to any operation. */
  stray: boolean;
};

/** The group of an operation id, made the first time the id is named. */
type GroupFor = (id: string) => OperationGroup;

/** Reservations, and the operations they belong to. */
function placeReservations(evidence: Evidence, groupFor: GroupFor): void {
  for (const reservation of evidence.reservations) {
    const group = groupFor(reservation.operation_id);
    if (group.reservation) unmapped();
    group.reservation = reservation;
  }
  for (const operation of evidence.operations)
    groupFor(operation.id).operation = operation;
}

function placeAttempts(evidence: Evidence, groupFor: GroupFor): void {
  for (const attempt of evidence.attempts)
    groupFor(attempt.operation_id).attempts.push(attempt);
}

/**
 * Custody history events, and the custody records their events cite. A record
 * that no signed, observed or nullified event cites belongs to no operation.
 * `group.custody` holds the records of the group's signed events.
 */
function placeCustody(
  evidence: Evidence,
  indexes: Indexes,
  groupFor: GroupFor,
): boolean {
  const claimed = new Set<StoredRow<"custody_operations">>();
  let stray = false;
  for (const event of evidence.history) {
    if (event.operation_id === null) {
      stray = true;
      continue;
    }
    const group = groupFor(event.operation_id);
    group.history.push(event);
    const record = indexes.custodyByKey.get(custodyKey(event.did, event.cid));
    if (record) {
      if (
        event.kind === "signed" ||
        event.kind === "observed" ||
        event.kind === "nullified"
      )
        claimed.add(record);
      if (event.kind === "signed" && !group.custody.includes(record))
        group.custody.push(record);
    }
  }
  if (evidence.custody.some((row) => !claimed.has(row))) stray = true;
  return stray;
}

/**
 * Observations, each in the group of the operation its value names. Returns
 * the operation of every observation it placed, which its inventory names.
 */
function placeObservations(
  evidence: Evidence,
  groupFor: GroupFor,
): { observationOwner: Map<string, string>; stray: boolean } {
  const observationOwner = new Map<string, string>();
  let stray = false;
  for (const row of evidence.observations) {
    let observation: CustodyObservation;
    try {
      observation = validateCustodyObservation(object(row.value));
    } catch {
      stray = true;
      continue;
    }
    if (!observation.operationId) {
      stray = true;
      continue;
    }
    observationOwner.set(row.id, observation.operationId);
    groupFor(observation.operationId).observations.push({ row, observation });
  }
  return { observationOwner, stray };
}

/**
 * Inventories, each in the group of the observation it names. One that names
 * no observation placed before it belongs to no operation.
 */
function placeInventories(
  evidence: Evidence,
  observationOwner: ReadonlyMap<string, string>,
  groupFor: GroupFor,
): boolean {
  let stray = false;
  for (const row of evidence.inventories) {
    let inventory: CustodyInventory;
    try {
      inventory = validateCustodyInventory(object(row.value));
    } catch {
      stray = true;
      continue;
    }
    const owner = inventory.observation
      ? observationOwner.get(inventory.observation.eventId)
      : undefined;
    if (owner === undefined) stray = true;
    else groupFor(owner).inventories.push({ row, inventory });
  }
  return stray;
}

/**
 * State rows. A row of an operation namespace goes to the operation its value
 * names; every other is returned, for the check after the partition.
 */
function placeState(
  evidence: Evidence,
  groupFor: GroupFor,
): { otherState: StateRow[]; stray: boolean } {
  const otherState: StateRow[] = [];
  let stray = false;
  for (const row of evidence.states) {
    if (!Object.hasOwn(operationState, row.namespace)) {
      otherState.push(row);
      continue;
    }
    const { operationKey, bucket } =
      operationState[row.namespace as keyof typeof operationState];
    const value = parsedObject(row.value);
    const operationId = value?.[operationKey];
    if (!value || typeof operationId !== "string") stray = true;
    else groupFor(operationId)[bucket].push({ row, value });
  }
  return { otherState, stray };
}

/**
 * Departure receipts. Each belongs to the operation that settled its
 * departure, as its `settlement_operation_id` names.
 */
function placeDepartures(evidence: Evidence, groupFor: GroupFor): void {
  for (const row of evidence.departures)
    groupFor(row.settlement_operation_id).departures.push(row);
}

/**
 * Persisted departure holds. Each belongs to the account-departure operation
 * that recorded it, as its `operation_id` names.
 */
function placeDepartureHolds(evidence: Evidence, groupFor: GroupFor): void {
  for (const row of evidence.departureHolds)
    groupFor(row.operation_id).departureHolds.push(row);
}

/**
 * Group the evidence by authority operation id. Never refuses what it cannot
 * place: a row that belongs to no operation is reported in `stray`, and the
 * caller refuses it only after every reservation was checked, as before.
 * A second reservation for one operation is the one refusal made here; it was
 * the first check of the authority-wide proof.
 *
 * One step per source of rows. The steps run in a fixed order, and a group is
 * made the first time its operation is named, so that order is also the order
 * in which the groups are checked after this.
 */
function partitionEvidence(evidence: Evidence, indexes: Indexes): Partition {
  const groups = new Map<string, OperationGroup>();
  const groupFor = (id: string): OperationGroup => {
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        operation: undefined,
        reservation: undefined,
        attempts: [],
        history: [],
        custody: [],
        journals: [],
        hostReferences: [],
        refreshPending: [],
        moveHistory: [],
        moveOperations: [],
        observations: [],
        inventories: [],
        departures: [],
        departureHolds: [],
      };
      groups.set(id, group);
    }
    return group;
  };
  placeReservations(evidence, groupFor);
  placeAttempts(evidence, groupFor);
  let stray = placeCustody(evidence, indexes, groupFor);
  const observations = placeObservations(evidence, groupFor);
  const inventoryStray = placeInventories(
    evidence,
    observations.observationOwner,
    groupFor,
  );
  const state = placeState(evidence, groupFor);
  placeDepartures(evidence, groupFor);
  placeDepartureHolds(evidence, groupFor);
  stray = stray || observations.stray || inventoryStray || state.stray;
  return { groups, otherState: state.otherState, stray };
}

function referencesCandidate(
  reference: HostReference,
  candidate: Candidate,
): boolean {
  if (!(candidate.refusing ?? allReferenceKinds).has(reference.kind))
    return false;
  return (
    reference.hostId === candidate.id ||
    candidate.dids.has(
      candidate.canonicalDid(reference.revision.service_did),
    ) ||
    candidate.endpoints.has(
      candidate.canonicalEndpoint(reference.revision.public_url),
    ) ||
    candidate.endpoints.has(
      candidate.canonicalEndpoint(reference.revision.internal_url),
    )
  );
}

/**
 * An inventory of a group names one observation of the same account in that
 * group, with an equal snapshot. The converse is not required: the inventory
 * is one row per account, which each new observation takes over.
 */
function assertInventoryPairs(group: OperationGroup): void {
  for (const { row, inventory } of group.inventories) {
    if (inventory.did !== row.did || !inventory.observation) unmapped();
    const observed = group.observations.find(
      (item) =>
        item.row.id === inventory.observation?.eventId &&
        item.row.did === row.did,
    );
    if (
      !observed ||
      canonicalJson(observed.observation.snapshot) !==
        canonicalJson(inventory.observation)
    )
      unmapped();
  }
}

/**
 * State namespaces whose rows cannot, on their own, place an account on a host,
 * keep an operation open on a host, or stand as custody evidence for a host.
 * Where a row copies a host value, every reader compares it with the account's
 * current placement or the registry before acting. The reference proof does
 * not read rows of these namespaces, and never parses or shape-checks them.
 * Any namespace that is not here, and is not one of the operation namespaces
 * in `operationState`, is unmapped.
 */
export const hostFreeState = {
  exact: {
    browser: "Browser CSRF token per device; no account or host field.",
    "auth-flows":
      "Sign-in flow of one browser device: request, client, email and DID of the person; no host field.",
    "otp-limits": "Rate-limit counter for sign-in mail; a bare number.",
    events: "Audit record of an OAuth authorization: type, DID, client, time.",
    "sms-outbox": "Queued SMS code: phone number, code, purpose, time.",
    "service-replay":
      "Replay guard for service credentials; the key holds the caller's service DID, which may be a managed host's, but nothing acts on it as a host.",
    "entryway:challenges":
      "Extra-code challenge: digest, attempts, expiry, DID and security version.",
    "entryway:invites":
      "Invite code, capacity, the DIDs that used it and, optionally, the host it is bound to. The host only gates the code and can suggest a host for a new account, which placement checks against the registry.",
    "entryway:invite-reservations":
      "Invite held for a signup email and, later, the DID that used it; no host field.",
    "entryway:invites-disabled":
      "Whether an account may be given new invite codes, with the note and the administrator of the change; no host field.",
    "entryway:limits": "Rate-limit counter: count and expiry.",
    "entryway:scopes":
      "Scope text behind a reference; a client-supplied audience in it is displayed, never used for placement.",
    "security:challenges":
      "Proof challenge; the migration proof holds the requested host id, which only gates the proof and is re-checked by placement when a move is admitted.",
    "security:events":
      "Audit record of an email change, a recovery, or an administrator's takedown of an account, a record or a blob, status change, session revocation, deletion, email change, handle change, password set, mail, change of whether an account may be given invite codes, move or recovery authorization; names accounts and administrators. The record of a move also copies the ids of its two hosts, which nothing reads; the move's journal in `migration:history` is what names them.",
    "security:limits": "Rate-limit counter; a bare number.",
    "security:pending-email":
      "Pending email change: addresses, expiry and security version; no host field.",
    "security:revoked-at": "Time of the last credential revocation.",
    "security:versions": "Security version of an account; a bare number.",
    "account:reconfirm":
      "Browser session that confirmed itself by email code: user and time.",
    "migration:snapshots":
      "The bytes and the size of the copy a managed move kept of a repository or a blob; no host value. The move's journal in `migration:history` is what names hosts.",
  },
  prefixes: {
    "oauth:":
      "OAuth provider storage, and which admin Invocations were used; the account's host is read live from placement for every token, never from a row.",
    "legacy:":
      "Password-session storage; a family's service DID is compared with the account's current host on every use.",
    "client:":
      "State of the synthetic test client that only the sandbox mounts: its signing keys, browser flows and notes. Entryway never reads it as authority.",
  },
} as const satisfies {
  exact: Record<string, string>;
  prefixes: Record<string, string>;
};

/**
 * The `key_value_state` rows the proof reads: every namespace but the host-free
 * ones. A managed move stores each repository and blob it copies as a row, so
 * reading every row made associating or retiring a host load every copy ever
 * kept, for nothing. The comparisons are exact and case-sensitive in both
 * dialects, as the check after the read is; `LIKE` is not, since SQLite ignores
 * ASCII case.
 */
const outsideHostFreeState = (db: DatabaseExecutor): SQL | undefined => {
  const { namespace } = db.tables.key_value_state;
  return and(
    notInArray(namespace, Object.keys(hostFreeState.exact)),
    ...Object.keys(hostFreeState.prefixes).map(
      (prefix) => sql`substr(${namespace}, 1, ${prefix.length}) <> ${prefix}`,
    ),
  );
};

const reserved = (group: OperationGroup): group is ReservedGroup =>
  group.reservation !== undefined;

/**
 * An operation nobody reserved for that names no host: it completed, nothing
 * is pending on it, and its group holds nothing at all. Its kind is not read,
 * so an account action that wrote nothing about a host passes, whatever kind
 * it is. An operation that is running or pending is never one of these; its
 * admission row refuses the proof as well.
 */
function namesNoHost(group: OperationGroup): boolean {
  const { operation } = group;
  return Boolean(
    operation &&
    operation.state === "complete" &&
    !operation.pending &&
    group.attempts.length === 0 &&
    group.history.length === 0 &&
    group.custody.length === 0 &&
    group.observations.length === 0 &&
    group.inventories.length === 0 &&
    group.journals.length === 0 &&
    group.hostReferences.length === 0 &&
    group.moveHistory.length === 0 &&
    group.moveOperations.length === 0 &&
    group.refreshPending.length === 0 &&
    group.departures.length === 0 &&
    group.departureHolds.length === 0,
  );
}

/**
 * The decoder registered for the kind of an operation without a reservation.
 * An operation that names no host gets none: nothing is read for it, whatever
 * its kind.
 */
function unreservedDecoder(
  group: OperationGroup,
  registry: DecoderRegistry,
): UnreservedDecoder | undefined {
  const { operation } = group;
  if (!operation || namesNoHost(group)) return undefined;
  return registry.unreservedByKind.get(operation.kind);
}

/** Refuse a candidate that an operation without a reservation names. */
function assertUnreservedReferences(
  group: OperationGroup,
  candidate: Candidate,
  context: ProofContext,
  registry: DecoderRegistry,
): void {
  const decoder = unreservedDecoder(group, registry);
  if (!decoder) return;
  for (const reference of decoder.references(group, context))
    if (referencesCandidate(reference, candidate))
      throw new Error("PdsEnrollmentReferencesExist");
}

/**
 * Evidence of an operation without a reservation: the decoder of its kind
 * reads it, and when it has none there must be none.
 */
async function assertUnreservedEvidence(
  group: OperationGroup,
  context: ProofContext,
  registry: DecoderRegistry,
): Promise<void> {
  const decoder = unreservedDecoder(group, registry);
  if (decoder) await decoder.evidence(group, context);
  else if (!namesNoHost(group)) unmapped();
}

/**
 * Whether `next` extends `previous`: every surviving entry of `previous`
 * (including its head) is either retained or nullified in `next`, and every
 * nullification of `previous` is preserved in `next`. Matches
 * `validateObservationExtension` in `migration-custody.ts`.
 */
function extendsSnapshot(
  previous: CustodyObservation["snapshot"],
  next: CustodyObservation["snapshot"],
): boolean {
  const retainsOrNullifies = (cid: string): boolean =>
    next.chain.includes(cid) || next.nullified.includes(cid);
  return (
    retainsOrNullifies(previous.headCid) &&
    previous.nullified.every((cid) => next.nullified.includes(cid)) &&
    previous.chain.every(retainsOrNullifies)
  );
}

/**
 * The inventory is one row per account: every account with an observation has
 * one, and it names an observation that extends every recorded observation of
 * that account (including when a recovery nullified a longer branch). An
 * observation is recorded only when it extends the previous one, and the
 * inventory is saved with it, so an equivalent snapshot may be an older one.
 */
function collectObservationSnapshots(groups: Map<string, OperationGroup>) {
  const byId = new Map<string, CustodyObservation["snapshot"]>();
  const byDid = new Map<string, CustodyObservation["snapshot"][]>();
  for (const { observations } of groups.values())
    for (const { row, observation } of observations) {
      byId.set(row.id, observation.snapshot);
      const bucket = byDid.get(row.did);
      if (bucket === undefined) byDid.set(row.did, [observation.snapshot]);
      else bucket.push(observation.snapshot);
    }
  return { byId, byDid };
}

function assertInventories(
  evidence: Evidence,
  groups: Map<string, OperationGroup>,
): void {
  const inventoried = new Set(evidence.inventories.map((row) => row.did));
  if (evidence.observations.some(({ did }) => !inventoried.has(did)))
    unmapped();
  const { byId, byDid } = collectObservationSnapshots(groups);
  const allInventories = [...groups.values()].flatMap(
    (group) => group.inventories,
  );
  for (const { row, inventory } of allInventories) {
    const named =
      inventory.observation && byId.get(inventory.observation.eventId);
    const all = byDid.get(row.did) ?? [];
    if (!named || !all.every((snapshot) => extendsSnapshot(snapshot, named)))
      unmapped();
  }
}

/** The kind of authority operation that moves an account between hosts. */
export const managedMoveKind = "managed-migration";

/** The kind of authority operation that settles a public departure. */
export const departureSettlementKind = "account-departure";

/**
 * Rows of the move journals belong to a managed move and to no other kind of
 * operation; only the decoder of a move reads them.
 */
function assertMoveJournalsOwned(group: OperationGroup): void {
  if (
    (group.moveHistory.length || group.moveOperations.length) &&
    group.operation?.kind !== managedMoveKind
  )
    unmapped();
}

/**
 * Departure receipts belong to an unreserved account-departure settlement and
 * to no other kind of operation; only the departure decoder reads them.
 */
function assertDeparturesOwned(group: OperationGroup): void {
  if (
    group.departures.length > 0 &&
    (group.reservation !== undefined ||
      group.operation?.kind !== departureSettlementKind)
  )
    unmapped();
}

/**
 * Persisted departure holds belong to an unreserved account-departure
 * operation and to no other kind of operation; only the departure decoder
 * reads them.
 */
function assertDepartureHoldsOwned(group: OperationGroup): void {
  if (
    group.departureHolds.length > 0 &&
    (group.reservation !== undefined ||
      group.operation?.kind !== departureSettlementKind)
  )
    unmapped();
}

function assertAccountDepartureReceipts(
  account: StoredRow<"accounts">,
  receipts: readonly StoredRow<"account_departures">[],
): void {
  const data = object(account.data);
  if (
    receipts.some(
      (receipt) => receipt.hosting_generation > account.hosting_generation,
    )
  )
    unmapped();
  const current = receipts.filter(
    (receipt) => receipt.hosting_generation === account.hosting_generation,
  );
  if (account.status === "departed" || data.status === "departed") {
    if (
      account.status !== "departed" ||
      data.status !== "departed" ||
      current.length !== 1 ||
      current[0]?.source_host_id !== account.pds_id
    )
      unmapped();
    return;
  }
  if (current.length !== 0) unmapped();
}

/**
 * Every departed account row has a matching decoded departure receipt for its
 * current hosting generation and source host, and its JSON payload agrees.
 * Returned accounts may keep historical receipts from earlier generations
 * (`receipt.hosting_generation < account.hosting_generation`).
 */
function assertDepartedAccountsDecoded(evidence: Evidence): void {
  const receiptsByDid = new Map<string, StoredRow<"account_departures">[]>();
  for (const receipt of evidence.departures) {
    const bucket = receiptsByDid.get(receipt.did);
    if (bucket === undefined) receiptsByDid.set(receipt.did, [receipt]);
    else bucket.push(receipt);
  }
  for (const account of evidence.accounts)
    assertAccountDepartureReceipts(
      account,
      receiptsByDid.get(account.did) ?? [],
    );
}

/**
 * Prove, one authority operation at a time, that the authority holds nothing
 * the registered decoders cannot account for, and that no host reference
 * names the candidate. Everything else stays unmapped. Callers hold the
 * authority transaction.
 */
export async function assertOperationsDecoded(
  db: DatabaseExecutor,
  candidate: Candidate,
  registry: DecoderRegistry,
): Promise<void> {
  const evidence = await readEvidence(db);
  const indexes = indexEvidence(evidence);
  const context: ProofContext = {
    ...evidence,
    ...indexes,
    canonicalDid: candidate.canonicalDid,
    canonicalEndpoint: candidate.canonicalEndpoint,
    managedRotationKeys: candidate.managedRotationKeys,
  };
  const { groups, otherState, stray } = partitionEvidence(evidence, indexes);
  const all = [...groups.values()];
  const withoutReservation = all.filter((group) => !group.reservation);
  // An operation nobody reserved for that is neither of a decoded kind nor
  // free of evidence, and a reservation whose operation row is missing, must
  // balance. Each gap is refused below, but only in the reservation's own
  // turn, after the candidate check made for it.
  if (
    withoutReservation.filter(
      (group) =>
        group.operation &&
        !namesNoHost(group) &&
        !unreservedDecoder(group, registry),
    ).length !==
    all.filter((group) => group.reservation && !group.operation).length
  )
    unmapped();
  for (const reservation of evidence.reservations) {
    const group = groups.get(reservation.operation_id);
    if (!group || !reserved(group)) return unmapped();
    const decoder =
      (group.operation && registry.byKind.get(group.operation.kind)) ||
      registry.undecoded;
    for (const reference of decoder.placement(group, context))
      if (referencesCandidate(reference, candidate))
        throw new Error("PdsEnrollmentReferencesExist");
    decoder.operation(group, context);
  }
  for (const group of withoutReservation)
    assertUnreservedReferences(group, candidate, context, registry);
  if (stray || evidence.admissions.length !== 0) unmapped();
  for (const group of groups.values()) {
    assertMoveJournalsOwned(group);
    assertDeparturesOwned(group);
    assertDepartureHoldsOwned(group);
    if (reserved(group)) {
      // Evidence of a reservation's operation belongs to the decoder of its kind.
      if (!group.operation) return unmapped();
      const decoder =
        registry.byKind.get(group.operation.kind) ?? registry.undecoded;
      await decoder.evidence(group, context);
    } else await assertUnreservedEvidence(group, context, registry);
    assertInventoryPairs(group);
  }
  assertInventories(evidence, groups);
  assertDepartedAccountsDecoded(evidence);
  // Rows of a host-free namespace are skipped, unparsed; any other is unmapped.
  for (const { namespace } of otherState)
    if (
      !Object.hasOwn(hostFreeState.exact, namespace) &&
      !Object.keys(hostFreeState.prefixes).some((prefix) =>
        namespace.startsWith(prefix),
      )
    )
      unmapped();
}

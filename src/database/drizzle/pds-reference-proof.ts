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
  revisions: Rows<"pds_host_revisions">;
  associations: Rows<"pds_host_enrollment_events">;
};
type Indexes = {
  revisionsByKey: Map<string, HostRevision>;
  associated: Set<string>;
  accountsByDid: Map<string, StoredRow<"accounts">>;
  custodyByKey: Map<string, StoredRow<"custody_operations">>;
};
/** What a decoder may use: the evidence and how to compare endpoints. */
export type ProofContext = Evidence &
  Indexes & { canonicalEndpoint: (value: string) => string };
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
  observations: ObservationEntry[];
  /** Inventories whose snapshot names one of the group's observations. */
  inventories: InventoryEntry[];
};
export type ReservedGroup = OperationGroup & { reservation: Reservation };

/** A host that one operation's evidence ties an account or a key to. */
export type HostReference = {
  kind: "placement";
  hostId: string;
  revision: HostRevision;
};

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
export type DecoderRegistry = {
  byKind: ReadonlyMap<string, OperationDecoder>;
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
  const states = await db.read("key_value_state");
  const accounts = await db.read("accounts");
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
    revisions,
    associations,
  };
}

function indexEvidence(evidence: Evidence): Indexes {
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
    custodyByKey: new Map(
      evidence.custody.map((row) => [custodyKey(row.did, row.cid), row]),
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
} as const;

type Partition = {
  groups: Map<string, OperationGroup>;
  /** State rows that belong to no operation. */
  otherState: StateRow[];
  /** Some row could not be assigned to any operation. */
  stray: boolean;
};

/**
 * Group the evidence by authority operation id. Never refuses what it cannot
 * place: a row that belongs to no operation is reported in `stray`, and the
 * caller refuses it only after every reservation was checked, as before.
 * A second reservation for one operation is the one refusal made here; it was
 * the first check of the authority-wide proof.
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
        observations: [],
        inventories: [],
      };
      groups.set(id, group);
    }
    return group;
  };
  let stray = false;
  for (const reservation of evidence.reservations) {
    const group = groupFor(reservation.operation_id);
    if (group.reservation) unmapped();
    group.reservation = reservation;
  }
  for (const operation of evidence.operations)
    groupFor(operation.id).operation = operation;
  for (const attempt of evidence.attempts)
    groupFor(attempt.operation_id).attempts.push(attempt);
  const claimed = new Set<StoredRow<"custody_operations">>();
  for (const event of evidence.history) {
    if (event.operation_id === null) {
      stray = true;
      continue;
    }
    const group = groupFor(event.operation_id);
    group.history.push(event);
    const record =
      event.kind === "signed"
        ? indexes.custodyByKey.get(custodyKey(event.did, event.cid))
        : undefined;
    if (record) {
      claimed.add(record);
      if (!group.custody.includes(record)) group.custody.push(record);
    }
  }
  if (evidence.custody.some((row) => !claimed.has(row))) stray = true;
  const observationOwner = new Map<string, string>();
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
  const otherState: StateRow[] = [];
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
  return { groups, otherState, stray };
}

function referencesCandidate(
  reference: HostReference,
  candidate: Candidate,
): boolean {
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

/** Inventories and observations of one operation name each other. */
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
  if (
    group.observations.some(
      ({ row }) => !group.inventories.some((item) => item.row.did === row.did),
    )
  )
    unmapped();
}

const allStrings = (value: Record<string, unknown>, keys: string[]) =>
  keys.every((key) => typeof value[key] === "string");

type StateShape = (
  value: Record<string, unknown>,
  row: StateRow,
  context: ProofContext,
) => boolean;

/** Structure of each unrelated state namespace a completed registration leaves. */
const stateShapes: Record<string, StateShape> = {
  browser: (value) =>
    only(value, ["csrf", "createdAt"]) &&
    typeof value.csrf === "string" &&
    encodedDate(value.createdAt),
  "auth-flows": (value, row) =>
    only(value, ["id", "deviceId", "createdAt"]) &&
    value.id === row.key &&
    typeof value.deviceId === "string" &&
    encodedDate(value.createdAt),
  "oauth:devices": (value) =>
    only(value, ["ipAddress", "lastSeenAt", "sessionId", "userAgent"]) &&
    allStrings(value, ["sessionId", "ipAddress", "userAgent"]) &&
    encodedDate(value.lastSeenAt),
  "oauth:device-accounts": (value, row, context) =>
    only(value, [
      "createdAt",
      "updatedAt",
      "deviceId",
      "did",
      "membershipId",
    ]) &&
    typeof value.did === "string" &&
    typeof value.deviceId === "string" &&
    typeof value.membershipId === "string" &&
    encodedDate(value.createdAt) &&
    encodedDate(value.updatedAt) &&
    row.key === `${value.deviceId}/${value.did}` &&
    context.accountsByDid.has(value.did),
};

function assertOtpLimit(row: StateRow): void {
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    unmapped();
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    unmapped();
}

function assertOtherState(rows: StateRow[], context: ProofContext): void {
  for (const row of rows) {
    if (row.namespace === "otp-limits") {
      assertOtpLimit(row);
      continue;
    }
    const value = object(row.value);
    const shape = Object.hasOwn(stateShapes, row.namespace)
      ? stateShapes[row.namespace]
      : undefined;
    if (!shape?.(value, row, context)) unmapped();
  }
}

const reserved = (group: OperationGroup): group is ReservedGroup =>
  group.reservation !== undefined;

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
    canonicalEndpoint: candidate.canonicalEndpoint,
  };
  const { groups, otherState, stray } = partitionEvidence(evidence, indexes);
  const all = [...groups.values()];
  const withoutReservation = all.filter((group) => !group.reservation);
  // An operation nobody reserved for and a reservation whose operation row is
  // missing must balance. Each gap is refused below, but only in the
  // reservation's own turn, after the candidate check made for it.
  if (
    withoutReservation.filter((group) => group.operation).length !==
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
  if (stray || evidence.admissions.length !== 0) unmapped();
  for (const group of groups.values()) {
    // Evidence of an operation nobody reserved for belongs to no decoder.
    if (!reserved(group) || !group.operation) return unmapped();
    const decoder =
      registry.byKind.get(group.operation.kind) ?? registry.undecoded;
    await decoder.evidence(group, context);
    assertInventoryPairs(group);
  }
  assertOtherState(otherState, context);
}

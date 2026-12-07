import { cidForCbor } from "@atproto/common";
import type { StoredRow } from "../executor.js";
import { registryProtectedResource } from "../../pds/registry-resource.js";
import { canonicalJson } from "../../plc/canonical.js";
import {
  associatedRevision,
  custodyKey,
  encodedDate,
  isRecord,
  object,
  only,
  revisionKey,
  unmapped,
  type HostReference,
  type HostRevision,
  type OperationDecoder,
  type OperationGroup,
  type ProofContext,
  type ReservedGroup,
  type StateEntry,
  type UnreservedDecoder,
} from "./pds-reference-proof.js";
import {
  assertAccountPlaced,
  assertLeadsToGenesis,
  assertObservation,
  assertOneAccount,
  assertRefreshPending,
  entriesOf,
  hostRole,
} from "./pds-custody-proof.js";

/** How a move ended, as the phase of its journal says: it moved the account, or it did not. */
type MoveEnd = "complete" | "refused";

type Attempt = StoredRow<"external_operation_attempts">;
type Journal = Record<string, unknown>;

const STATUS_CHANGE = "com.atproto.admin.updateSubjectStatus";

/**
 * Every step a managed move records, with its method, the host it calls and
 * whether its name carries a `:<key>` suffix. The table is the move's own
 * (`move-between-pds.mjs`) and the placement's (`pds-placement.ts`).
 */
const steps: ReadonlyMap<
  string,
  { method: string; host: "destination" | "source"; keyed: boolean }
> = new Map(
  (
    [
      [
        "probe-target",
        "com.atproto.admin.getAccountInfo",
        "destination",
        false,
      ],
      [
        "reserve-target-key",
        "com.atproto.server.reserveSigningKey",
        "destination",
        true,
      ],
      [
        "reserve-target-kem-key",
        "com.atproto.server.reserveKemKey",
        "destination",
        true,
      ],
      [
        "create-target",
        "com.atproto.server.createAccount",
        "destination",
        true,
      ],
      [
        "import-repository",
        "com.atproto.repo.importRepo",
        "destination",
        false,
      ],
      ["import-blob", "com.atproto.repo.uploadBlob", "destination", true],
      [
        "resign-imported-root",
        "com.atproto.repo.applyWrites",
        "destination",
        false,
      ],
      ["source-freeze", STATUS_CHANGE, "source", false],
      ["target-freeze", STATUS_CHANGE, "destination", false],
      ["target-activate", STATUS_CHANGE, "destination", false],
      ["source-retain", STATUS_CHANGE, "source", false],
    ] as const
  ).map(
    ([name, method, host, keyed]) => [name, { method, host, keyed }] as const,
  ),
);

/** An attempt's step: the table's entry for its name, and its key if it has one. */
function parsedStep(step: string) {
  const [name, key, ...rest] = step.split(":");
  const spec = steps.get(name ?? "");
  if (!spec || rest.length || (spec.keyed ? !key : key !== undefined))
    return unmapped();
  return { name: name ?? "", key, spec };
}

/** The journal row of the move's history: one, in the phase a move ends in. */
function historyRow(group: OperationGroup, phase: MoveEnd): StateEntry {
  const [entry] = group.moveHistory;
  if (group.moveHistory.length !== 1 || !entry || entry.value.phase !== phase)
    return unmapped();
  return entry;
}

/** That row of a move that had a reservation: for the reservation's host. */
function historyEntry(group: ReservedGroup, phase: MoveEnd): StateEntry {
  const entry = historyRow(group, phase);
  if (entry.value.targetPdsId !== group.reservation.host_id) unmapped();
  return entry;
}

/** The stored revision of the source host that the journal names, field by field. */
function sourceRevision(journal: Journal, context: ProofContext): HostRevision {
  const { sourcePdsId, sourcePdsRevision } = journal;
  const revision =
    typeof sourcePdsId === "string" && typeof sourcePdsRevision === "number"
      ? context.revisionsByKey.get(revisionKey(sourcePdsId, sourcePdsRevision))
      : undefined;
  if (
    !revision ||
    journal.sourcePdsUrl !== revision.public_url ||
    journal.sourcePdsDid !== revision.service_did
  )
    return unmapped();
  return revision;
}

/** The endpoint a stored revision publishes, as the move's journal names it. */
const publishedEndpoint = (revision: HostRevision): string =>
  registryProtectedResource(
    revision.public_url,
    revision.staged_incoming_migration,
  );

/**
 * A managed-move reservation on an associated stock revision. Dispatched, it
 * is a completed move: the destination is the account's host and the source
 * keeps its inactive copy. Released, it is a move abandoned before it started,
 * which left nothing on either host. Any other state is not decoded.
 */
function movePlacement(
  group: ReservedGroup,
  context: ProofContext,
): HostReference[] {
  const { reservation } = group;
  if (reservation.purpose !== "managed-migration") unmapped();
  if (reservation.state === "released") {
    const { value } = historyEntry(group, "refused");
    const destination = associatedRevision(context, reservation);
    if (value.targetPlcEndpoint !== publishedEndpoint(destination)) unmapped();
    return [destination, sourceRevision(value, context)].map((revision) => ({
      kind: "history" as const,
      hostId: revision.host_id,
      revision,
    }));
  }
  if (reservation.state !== "dispatched") unmapped();
  const { value } = historyEntry(group, "complete");
  return [
    associatedRevision(context, reservation),
    sourceRevision(value, context),
  ].map((revision) => ({
    kind: hostRole(context, value.did, revision.host_id),
    hostId: revision.host_id,
    revision,
  }));
}

/** The attempt settled, or a probe the destination turned down. */
function settled({ state, step }: Attempt): boolean {
  return (
    state === "acknowledged" ||
    (state === "rejected" && parsedStep(step).name === "probe-target")
  );
}

/**
 * The operation row of a move and the steps of its reservation: complete,
 * nothing pending, and the one step list a managed move has.
 */
function assertMoveOperationRow({
  operation,
  reservation,
}: ReservedGroup): void {
  if (
    !operation ||
    operation.state !== "complete" ||
    operation.pending ||
    reservation.target_steps !== JSON.stringify(["managed-migration:v1"])
  )
    unmapped();
}

/**
 * The operation row, the reservation's steps and every attempt: a step of the
 * table, with its method, settled, to a URL of the host it calls.
 */
function assertMoveOperation(
  group: ReservedGroup,
  context: ProofContext,
): void {
  assertMoveOperationRow(group);
  const { reservation } = group;
  const source = sourceRevision(historyEntry(group, "complete").value, context);
  const urls = {
    destination: [reservation.target, reservation.public_target],
    source: [source.public_url, source.internal_url],
  };
  for (const attempt of group.attempts) {
    const { spec } = parsedStep(attempt.step);
    if (
      attempt.method !== spec.method ||
      !settled(attempt) ||
      !urls[spec.host].includes(attempt.target)
    )
      unmapped();
  }
}

/**
 * The operation row, the reservation's steps and every attempt of a move
 * abandoned before it started: no attempt but a probe of the destination that
 * settled. Any other attempt may have left an obligation on a PDS.
 */
function assertAbandonedOperation(group: ReservedGroup): void {
  assertMoveOperationRow(group);
  const targets = [group.reservation.target, group.reservation.public_target];
  for (const attempt of group.attempts) {
    const { name, spec } = parsedStep(attempt.step);
    if (
      name !== "probe-target" ||
      attempt.method !== spec.method ||
      !settled(attempt) ||
      !targets.includes(attempt.target)
    )
      unmapped();
  }
}

const journalKeys = {
  // Present, and compared with a table row or checked for its shape.
  required: [
    "id",
    "did",
    "authorityOperationId",
    "phase",
    "targetPdsId",
    "sourcePdsId",
    "sourcePdsRevision",
    "sourcePdsUrl",
    "sourcePdsDid",
    "targetPlcEndpoint",
    "plcOp",
    "plcOpCid",
    "signingKey",
    "sourceSigningKey",
    "handle",
    "originalStatus",
    "authorizedAt",
    "completedAt",
  ],
  // Compared with a table row when present.
  compared: ["kemKey", "authorization", "requestedPlcOp"],
  // Bookkeeping that names no host and is not read.
  ignored: [
    "updatedAt",
    "lastError",
    "lastErrorMessage",
    "snapshot",
    "importedBlobs",
    "targetBeforeImport",
    "targetStatus",
    "retainedSource",
  ],
};

/** A move journal's closed shape: the keys it may hold, must hold, and that are dates. */
type JournalShape = { allowed: string[]; required: string[]; dates: string[] };

const completedJournal: JournalShape = {
  allowed: Object.values(journalKeys).flat(),
  required: journalKeys.required,
  dates: ["authorizedAt", "completedAt"],
};

/** What a move's journal holds from its admission on, however it ended. */
const admitted = [
  "id",
  "did",
  "handle",
  "sourcePdsId",
  "sourcePdsUrl",
  "sourcePdsDid",
  "sourcePdsRevision",
  "targetPlcEndpoint",
  "targetPdsId",
  "authorizedAt",
  "originalStatus",
  "authorityOperationId",
  "phase",
  "updatedAt",
];

/** A move the destination refused at admission: nothing followed the admission. */
const refusedJournal: JournalShape = {
  allowed: [...admitted, "placementRefused", "authorization"],
  required: [...admitted, "placementRefused"],
  dates: ["authorizedAt"],
};

/**
 * A move abandoned before it started: the destination may have refused it
 * after the admission, and the move may have read a copy there or failed.
 */
const abandonedJournal: JournalShape = {
  allowed: [
    ...refusedJournal.allowed,
    "abandoned",
    "returnIntent",
    "lastError",
    "lastErrorMessage",
  ],
  required: [...admitted, "abandoned"],
  dates: ["authorizedAt"],
};

/** A drain's authorization of the move, the only one there is. */
function assertAuthorization(authorization: unknown): void {
  if (authorization === undefined) return;
  if (
    !isRecord(authorization) ||
    !only(authorization, ["kind", "drainId"]) ||
    authorization.kind !== "host-drain" ||
    typeof authorization.drainId !== "string"
  )
    unmapped();
}

/** The closed shape of a journal row, and the facts about the row itself. */
function assertJournalShape(
  context: ProofContext,
  { row, value }: StateEntry,
  { allowed, required, dates }: JournalShape,
): string {
  const { did } = value;
  if (
    !only(value, allowed) ||
    !required.every((key) => Object.hasOwn(value, key)) ||
    row.key !== value.id ||
    typeof did !== "string" ||
    !context.accountsByDid.has(did) ||
    typeof value.handle !== "string" ||
    typeof value.originalStatus !== "string" ||
    !dates.every((key) => encodedDate(value[key]))
  )
    return unmapped();
  assertAuthorization(value.authorization);
  return did;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : unmapped();

/**
 * The update Entryway signed. It is the journal's `plcOp` less its signature,
 * and its CID is `plcOpCid`. It equals the record it names as `prev` apart
 * from `prev`, the repository key and the KEM key the journal names, and the
 * PDS endpoint published for the reservation's revision; so it names no other
 * host, and it leads back to the genesis. That `prev` record was served from
 * the source the journal names. Returns the CID of that `prev`.
 */
async function assertSignedUpdate(
  group: ReservedGroup,
  context: ProofContext,
  journal: Journal,
  did: string,
): Promise<string> {
  const signed = group.history.filter((event) => event.kind === "signed");
  const [event] = signed;
  const stored = event && context.custodyByKey.get(custodyKey(did, event.cid));
  const { plcOp, plcOpCid } = journal;
  if (
    signed.length !== 1 ||
    !event ||
    !stored ||
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    event.did !== did ||
    event.cid !== plcOpCid ||
    !isRecord(plcOp) ||
    String(await cidForCbor(plcOp)) !== plcOpCid
  )
    return unmapped();
  const { sig: _signature, ...unsigned } = plcOp;
  const update = object(stored.operation);
  const { prev } = update;
  const previous =
    typeof prev === "string"
      ? context.custodyByKey.get(custodyKey(did, prev))
      : undefined;
  if (
    !previous ||
    canonicalJson(unsigned) !== stored.operation ||
    (journal.requestedPlcOp !== undefined &&
      canonicalJson(journal.requestedPlcOp) !== canonicalJson(plcOp))
  )
    return unmapped();
  assertLeadsToGenesis(context, did, stored);
  const before = object(previous.operation);
  const endpoint = registryProtectedResource(
    group.reservation.public_target,
    false,
  );
  const methods = recordOf(before.verificationMethods);
  const services = recordOf(before.services);
  const served = recordOf(services.atproto_pds);
  const expected = {
    ...before,
    prev,
    services: { ...services, atproto_pds: { ...served, endpoint } },
    verificationMethods: {
      ...methods,
      atproto: journal.signingKey,
      ...(journal.kemKey === undefined ? {} : { atproto_kem: journal.kemKey }),
    },
  };
  if (
    canonicalJson(update) !== canonicalJson(expected) ||
    journal.targetPlcEndpoint !== endpoint ||
    journal.sourceSigningKey !== methods.atproto ||
    served.endpoint !== publishedEndpoint(sourceRevision(journal, context))
  )
    unmapped();
  return previous.cid;
}

/**
 * The keyed steps are read where a stored row confirms their key: the key
 * reservations name the record the update was signed over, the creation names
 * the update. More than one reservation or creation is a repaired move, which
 * is not decoded here. A blob's key names no host, and no row confirms it.
 */
function assertKeyedAttempts(
  attempts: Attempt[],
  journal: Journal,
  prev: string,
): void {
  const named = (step: string) =>
    attempts
      .map(({ step: name, result }) => ({ ...parsedStep(name), result }))
      .filter(({ name }) => name === step);
  const [reserved, ...extraKeys] = named("reserve-target-key");
  const [created, ...extraCreations] = named("create-target");
  const kemKeys = named("reserve-target-kem-key");
  if (
    !reserved ||
    !created ||
    extraKeys.length ||
    extraCreations.length ||
    kemKeys.length > 1 ||
    [reserved, ...kemKeys].some(({ key }) => key !== prev) ||
    created.key !== journal.plcOpCid ||
    object(reserved.result ?? "").signingKey !== journal.signingKey ||
    kemKeys.some(
      ({ result }) => object(result ?? "").kemKey !== (journal.kemKey ?? null),
    )
  )
    unmapped();
}

/** The account's current move, when it is this one, is the journal's row. */
function assertCurrentMove(group: OperationGroup, { value }: StateEntry): void {
  const [entry] = group.moveOperations;
  if (group.moveOperations.length > 1) unmapped();
  if (
    entry &&
    (entry.row.key !== `migrate:${String(value.did)}` ||
      canonicalJson(entry.value) !== canonicalJson(value))
  )
    unmapped();
}

async function assertMoveEvidence(
  group: ReservedGroup,
  context: ProofContext,
): Promise<void> {
  const entry = historyEntry(group, "complete");
  const did = assertJournalShape(context, entry, completedJournal);
  const prev = await assertSignedUpdate(group, context, entry.value, did);
  assertKeyedAttempts(group.attempts, entry.value, prev);
  assertCurrentMove(group, entry);
  for (const observation of group.observations)
    assertObservation(group, context, observation);
  // History is the signed update plus one observed event per entry.
  if (group.history.length !== 1 + entriesOf(group)) unmapped();
  assertOneAccount(group);
  if (group.hostReferences.length || group.journals.length) unmapped();
  for (const entry of group.refreshPending) {
    if (entry.row.key !== did) unmapped();
    assertRefreshPending(entry);
  }
  assertAccountPlaced(context, did);
}

/**
 * An abandoned move's evidence: its journal says so, and nothing survives of
 * the move but the observations it recorded before it would have reserved a
 * key. Nothing was signed, and the account is where it was.
 */
async function assertAbandonedEvidence(
  group: ReservedGroup,
  context: ProofContext,
): Promise<void> {
  const entry = historyEntry(group, "refused");
  const did = assertJournalShape(context, entry, abandonedJournal);
  if (entry.value.abandoned !== true) unmapped();
  assertCurrentMove(group, entry);
  for (const observation of group.observations)
    assertObservation(group, context, observation);
  // History is one observed event per entry, all about the journal's account.
  if (
    group.history.some(
      (event) => event.kind === "signed" || event.did !== did,
    ) ||
    group.history.length !== entriesOf(group) ||
    group.observations.some(({ row }) => row.did !== did) ||
    group.hostReferences.length ||
    group.journals.length
  )
    unmapped();
  for (const entry of group.refreshPending) {
    if (entry.row.key !== did) unmapped();
    assertRefreshPending(entry);
  }
}

/**
 * A move the destination refused at admission. It has no reservation: a
 * completed operation whose journal names the source and the destination,
 * both as history, and nothing else in its group.
 */
export const refusedMove: UnreservedDecoder = {
  references: (group, context): HostReference[] => {
    const { operation } = group;
    if (!operation || operation.state !== "complete" || operation.pending)
      return unmapped();
    const { value } = historyRow(group, "refused");
    // No reservation names the destination's revision: the journal's endpoint does.
    const destinations = context.revisions.filter(
      (revision) =>
        revision.host_id === value.targetPdsId &&
        publishedEndpoint(revision) === value.targetPlcEndpoint,
    );
    if (!destinations.length) unmapped();
    return [...destinations, sourceRevision(value, context)].map(
      (revision) => ({
        kind: "history" as const,
        hostId: revision.host_id,
        revision,
      }),
    );
  },
  evidence: async (group, context) => {
    const entry = historyRow(group, "refused");
    if (entry.value.placementRefused !== true) unmapped();
    assertJournalShape(context, entry, refusedJournal);
    assertCurrentMove(group, entry);
    if (
      group.attempts.length ||
      group.history.length ||
      group.custody.length ||
      group.observations.length ||
      group.inventories.length ||
      group.hostReferences.length ||
      group.refreshPending.length ||
      group.journals.length
    )
      unmapped();
  },
};

/**
 * A managed move by its reservation: completed when the reservation is
 * dispatched, abandoned before it started when the reservation is released.
 */
export const moveDecoder: OperationDecoder = {
  placement: movePlacement,
  operation: (group, context) =>
    group.reservation.state === "released"
      ? assertAbandonedOperation(group)
      : assertMoveOperation(group, context),
  evidence: (group, context) =>
    group.reservation.state === "released"
      ? assertAbandonedEvidence(group, context)
      : assertMoveEvidence(group, context),
};

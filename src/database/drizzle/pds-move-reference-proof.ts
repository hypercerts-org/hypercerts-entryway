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
  hostname,
  hostRole,
} from "./pds-custody-proof.js";

/** How a move ended, as the phase of its journal says: it moved the account, or it did not. */
type MoveEnd = "complete" | "refused";

/** How a completed move reached its destination, as its journal says: the
 * ordinary move, a return to a host the account had left, or a destination
 * creation that was repaired. */
type MoveShape = "ordinary" | "return" | "repaired";

type Attempt = StoredRow<"external_operation_attempts">;
type Journal = Record<string, unknown>;

const STATUS_CHANGE = "com.atproto.admin.updateSubjectStatus";

/** One step of the table, and the shapes of completed move that record it. */
type Step = {
  method: string;
  host: "destination" | "source" | "directory";
  keyed: boolean;
  shapes: readonly MoveShape[];
};

const everyShape: readonly MoveShape[] = ["ordinary", "return", "repaired"];
/** The shapes that created an account on the destination. */
const creating: readonly MoveShape[] = ["ordinary", "repaired"];

/**
 * Every step a managed move records, with its method, the host it calls,
 * whether its name carries a `:<key>` suffix and the shapes of completed move
 * that record it. The table is the move's own (`move-between-pds.mjs`) and the
 * placement's (`pds-placement.ts`). A return reserves no key and creates no
 * account: the host it returns to kept the account's actor. It publishes its
 * update itself, to the directory, which is no host.
 */
const steps: ReadonlyMap<string, Step> = new Map(
  (
    [
      [
        "probe-target",
        "com.atproto.admin.getAccountInfo",
        "destination",
        false,
        everyShape,
      ],
      [
        "reserve-target-key",
        "com.atproto.server.reserveSigningKey",
        "destination",
        true,
        creating,
      ],
      [
        "reserve-target-kem-key",
        "com.atproto.server.reserveKemKey",
        "destination",
        true,
        creating,
      ],
      [
        "create-target",
        "com.atproto.server.createAccount",
        "destination",
        true,
        creating,
      ],
      [
        "import-repository",
        "com.atproto.repo.importRepo",
        "destination",
        false,
        everyShape,
      ],
      [
        "import-blob",
        "com.atproto.repo.uploadBlob",
        "destination",
        true,
        everyShape,
      ],
      [
        "import-space-meta",
        "com.atproto.space.importSpaceMeta",
        "destination",
        true,
        everyShape,
      ],
      [
        "import-space-repo",
        "com.atproto.space.importRepo",
        "destination",
        true,
        everyShape,
      ],
      [
        "import-space-blob",
        "com.atproto.repo.uploadBlob",
        "destination",
        true,
        everyShape,
      ],
      [
        "publish-retained-return",
        "plc.sendOperation",
        "directory",
        true,
        ["return"],
      ],
      [
        "resign-imported-root",
        "com.atproto.repo.applyWrites",
        "destination",
        false,
        everyShape,
      ],
      ["source-freeze", STATUS_CHANGE, "source", false, everyShape],
      ["target-freeze", STATUS_CHANGE, "destination", false, creating],
      ["target-activate", STATUS_CHANGE, "destination", false, everyShape],
      ["source-retain", STATUS_CHANGE, "source", false, everyShape],
    ] as const
  ).map(
    ([name, method, host, keyed, shapes]) =>
      [name, { method, host, keyed, shapes }] as const,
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

/** The hostnames of every URL a stored revision names. The directory is none of them. */
const storedHostnames = (context: ProofContext): Set<string> =>
  new Set(
    context.revisions.flatMap((revision) =>
      [revision.public_url, revision.internal_url].map(hostname),
    ),
  );

/**
 * A completed move and its shape, chosen here by its journal: a return intent
 * makes a return to a host the account had left, superseded operations make a
 * repaired destination creation, and neither is the ordinary move. A journal
 * with both takes the return's shape, whose closed keys refuse the other's.
 */
function completedMove(group: ReservedGroup): {
  shape: MoveShape;
  value: Journal;
} {
  const { value } = historyEntry(group, "complete");
  if (value.returnIntent !== undefined) return { shape: "return", value };
  if (value.previousPlcOps !== undefined) return { shape: "repaired", value };
  return { shape: "ordinary", value };
}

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
 * table that the move's shape records, with its method, settled, to a URL of
 * the host it calls, or for the directory to a URL that is no stored host's.
 */
function assertMoveOperation(
  group: ReservedGroup,
  context: ProofContext,
): void {
  assertMoveOperationRow(group);
  const { reservation } = group;
  const { shape, value } = completedMove(group);
  const source = sourceRevision(value, context);
  const urls = {
    destination: [reservation.target, reservation.public_target],
    source: [source.public_url, source.internal_url],
  };
  const hosts = storedHostnames(context);
  for (const attempt of group.attempts) {
    const { spec } = parsedStep(attempt.step);
    const aimed =
      spec.host === "directory"
        ? !hosts.has(hostname(attempt.target))
        : urls[spec.host].includes(attempt.target);
    if (
      attempt.method !== spec.method ||
      !settled(attempt) ||
      !spec.shapes.includes(shape) ||
      !aimed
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
    "importedSpaceMeta",
    "importedSpaceRepos",
    "importedSpaceBlobs",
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

/**
 * A return's journal: the completed move's, with the intent it recorded before
 * it changed anything and the publication it then made itself.
 */
const returnJournal: JournalShape = {
  allowed: [
    ...completedJournal.allowed,
    "returnIntent",
    "retainedPublicationCid",
  ],
  required: [
    ...completedJournal.required,
    "returnIntent",
    "retainedPublicationCid",
  ],
  dates: completedJournal.dates,
};

/**
 * A repaired creation's journal: the completed move's, with the operations its
 * later creations superseded. Its `plcOp`, `plcOpCid` and `signingKey` are the
 * last operation's.
 */
const repairedJournal: JournalShape = {
  allowed: [...completedJournal.allowed, "previousPlcOps"],
  required: [...completedJournal.required, "previousPlcOps"],
  dates: completedJournal.dates,
};

/** The closed keys of the journal of each shape of completed move. */
const completedJournals: Record<MoveShape, JournalShape> = {
  ordinary: completedJournal,
  return: returnJournal,
  repaired: repairedJournal,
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
];

/**
 * A move the destination refused at admission: nothing followed the admission.
 * `updatedAt` is bookkeeping, allowed and not read, as for a completed move.
 */
const refusedJournal: JournalShape = {
  allowed: [...admitted, "placementRefused", "authorization", "updatedAt"],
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

/**
 * Who authorized the move instead of the owner: a drain run or an
 * administrator. Neither names a host. An owner's move has none.
 */
function assertAuthorization(authorization: unknown): void {
  if (authorization === undefined) return;
  if (!isRecord(authorization)) unmapped();
  const { kind, drainId, actorDid, actorRole } = authorization;
  const byDrain =
    kind === "host-drain" &&
    only(authorization, ["kind", "drainId"]) &&
    typeof drainId === "string";
  const byAdministrator =
    kind === "admin" &&
    only(authorization, ["kind", "actorDid", "actorRole"]) &&
    (actorDid === null || typeof actorDid === "string") &&
    typeof actorRole === "string";
  if (!byDrain && !byAdministrator) unmapped();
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

/** One update Entryway signed for a move: the record it published, that record's stored custody row, and its CID. */
type Update = {
  record: Record<string, unknown>;
  stored: StoredRow<"custody_operations">;
  cid: string;
};

/** What the evidence of a completed move is read with. */
type MoveFacts = { value: Journal; did: string; destination: HostRevision };

/** An operation as its record stands: without the signature Entryway put on it. */
function unsigned(op: Record<string, unknown>): Record<string, unknown> {
  const { sig: _signature, ...record } = op;
  return record;
}

/** The repository key an update's record names. */
const repositoryKey = (update: Update): unknown =>
  recordOf(update.record.verificationMethods).atproto;

/**
 * The updates Entryway signed for a completed move, in the order it signed
 * them: `ops`, of which the last is the journal's `plcOp`. Each has one signed
 * event, `entryway-authorized`, without a supporting observation, about the
 * journal's account, and the stored custody record of that event is the
 * operation less its signature. The journal's requested update, when it kept
 * one, is its update.
 */
async function signedUpdates(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
  value: Journal,
  ops: unknown[],
): Promise<Update[]> {
  const events = group.history.filter((event) => event.kind === "signed");
  if (!ops.length || events.length !== ops.length) unmapped();
  const updates: Update[] = [];
  for (const op of ops) {
    if (!isRecord(op)) unmapped();
    const cid = String(await cidForCbor(op));
    const ofOperation = events.filter((event) => event.cid === cid);
    const stored = context.custodyByKey.get(custodyKey(did, cid));
    const [event] = ofOperation;
    if (
      !stored ||
      ofOperation.length !== 1 ||
      !event ||
      event.provenance !== "entryway-authorized" ||
      event.supporting_observation_id !== null ||
      event.did !== did ||
      canonicalJson(unsigned(op)) !== stored.operation
    )
      unmapped();
    updates.push({ record: unsigned(op), stored, cid });
  }
  if (updates.at(-1)?.cid !== value.plcOpCid) unmapped();
  if (
    value.requestedPlcOp !== undefined &&
    canonicalJson(value.requestedPlcOp) !== canonicalJson(value.plcOp)
  )
    unmapped();
  return updates;
}

/**
 * The verification methods an update names: the earlier record's without its
 * KEM key, with the repository key, and the journal's `kemKey` when it has one.
 */
function relocated(
  methods: Record<string, unknown>,
  repository: unknown,
  kemKey: unknown,
): Record<string, unknown> {
  // The previous host's KEM key is never carried: the destination's is named
  // or none is.
  const { atproto_kem: _earlier, ...rest } = methods;
  return {
    ...rest,
    atproto: repository,
    ...(kemKey === undefined ? {} : { atproto_kem: kemKey }),
  };
}

/**
 * The first update of a completed move against the record it was signed over.
 * It is that record moved to the endpoint published for the destination, with
 * the repository key it was signed with and the KEM key the journal names, or
 * no KEM key when it names none, and nothing else changed; so it names no
 * other host. The earlier record was
 * served from the source the journal names, whose repository key the journal
 * names as the source's.
 */
function assertRelocated(
  value: Journal,
  destination: HostRevision,
  source: HostRevision,
  update: Update,
  previous: StoredRow<"custody_operations">,
): void {
  const before = object(previous.operation);
  const { prev } = update.record;
  const methods = recordOf(before.verificationMethods);
  const services = recordOf(before.services);
  const served = recordOf(services.atproto_pds);
  const endpoint = publishedEndpoint(destination);
  const expected = {
    ...before,
    prev,
    services: { ...services, atproto_pds: { ...served, endpoint } },
    verificationMethods: relocated(
      methods,
      repositoryKey(update),
      value.kemKey,
    ),
  };
  if (
    canonicalJson(update.record) !== canonicalJson(expected) ||
    value.targetPlcEndpoint !== endpoint ||
    value.sourceSigningKey !== methods.atproto ||
    served.endpoint !== publishedEndpoint(source)
  )
    unmapped();
}

/** An update without the two things a repair changes: its `prev` and its repository key. */
const apartFromRepair = (update: Update): string => {
  const { prev: _previous, verificationMethods, ...rest } = update.record;
  const { atproto: _repository, ...methods } = recordOf(verificationMethods);
  return canonicalJson({ ...rest, verificationMethods: methods });
};

/**
 * The updates of a completed move, read as one chain. Each was signed over the
 * one before it, and the first over the account's earlier record, which the
 * source the journal names served. A later update, which only a repair signs,
 * changed nothing but its `prev` and its repository key. Following `prev` from
 * the last leads back to the genesis. Returns each update's CID and repository
 * key, and the CID of the record the first was signed over.
 */
async function assertUpdateChain(
  group: ReservedGroup,
  context: ProofContext,
  { value, did, destination }: MoveFacts,
  ops: unknown[],
): Promise<{ updates: { cid: string; key: unknown }[]; prev: unknown }> {
  const chain = await signedUpdates(group, context, did, value, ops);
  const [first] = chain;
  const { prev } = first?.record ?? {};
  const previous =
    typeof prev === "string"
      ? context.custodyByKey.get(custodyKey(did, prev))
      : undefined;
  if (!first || !previous) unmapped();
  assertRelocated(
    value,
    destination,
    sourceRevision(value, context),
    first,
    previous,
  );
  for (const [index, later] of chain.entries()) {
    const before = chain[index - 1];
    if (!index || !before) continue;
    // A later update names the one before it, and is that record under another key.
    if (
      later.record.prev !== before.cid ||
      apartFromRepair(later) !== apartFromRepair(before)
    )
      unmapped();
  }
  assertLeadsToGenesis(context, did, chain.at(-1)?.stored ?? unmapped());
  return {
    updates: chain.map((update) => ({
      cid: update.cid,
      key: repositoryKey(update),
    })),
    prev,
  };
}

/** An operation of the move: the record it was signed over and the key its record names. */
type Operation = { cid: string; prev: unknown; key: unknown };

/**
 * The keyed steps are read where a stored row confirms their key. For each
 * operation the move signed, a key reservation names the record that operation
 * was signed over and holds the repository key its record names, and a
 * creation names the operation. A creation that made the account is
 * acknowledged as `created`; the ones a repair superseded, as published
 * without an account. The KEM key reservation names the first operation's
 * `prev` and holds the journal's KEM key, or null. A blob's key names no host,
 * and no row confirms it.
 */
function assertKeyedAttempts(
  attempts: Attempt[],
  operations: Operation[],
  kemKey: unknown,
): void {
  const of = (step: string) =>
    attempts
      .map(({ step: name, result }) => ({ ...parsedStep(name), result }))
      .filter(({ name }) => name === step);
  const [kem, ...moreKem] = of("reserve-target-kem-key");
  const reserved = of("reserve-target-key");
  const created = of("create-target");
  if (
    moreKem.length ||
    reserved.length !== operations.length ||
    created.length !== operations.length ||
    (kem &&
      (kem.key !== operations[0]?.prev ||
        object(kem.result ?? "").kemKey !== (kemKey ?? null)))
  )
    unmapped();
  for (const [index, { cid, prev, key }] of operations.entries()) {
    const [reservation, ...again] = reserved.filter(
      ({ key: suffix }) => suffix === prev,
    );
    const [creation, ...twice] = created.filter(
      ({ key: suffix }) => suffix === cid,
    );
    const last = index === operations.length - 1;
    if (
      again.length ||
      twice.length ||
      !reservation ||
      !creation ||
      object(reservation.result ?? "").signingKey !== key ||
      creation.result !==
        JSON.stringify(last ? "created" : "plc-published-actor-absent")
    )
      unmapped();
  }
}

/** An ordinary move: one update, for which a key was reserved and an account created. */
async function assertOrdinaryMove(
  group: ReservedGroup,
  context: ProofContext,
  facts: MoveFacts,
): Promise<void> {
  const { value } = facts;
  const { updates, prev } = await assertUpdateChain(group, context, facts, [
    value.plcOp,
  ]);
  const [update] = updates;
  if (value.signingKey !== update?.key) unmapped();
  assertKeyedAttempts(
    group.attempts,
    [{ cid: String(value.plcOpCid), prev, key: update?.key }],
    value.kemKey,
  );
}

/** The fields of a return's intent; the last is there only when the former host holds a KEM key. */
const intentKeys = [
  "priorOperationId",
  "targetPdsId",
  "targetPdsUrl",
  "targetPdsDid",
  "targetPdsRevision",
  "repoCommit",
  "signingKey",
  "kemKey",
];

/** The object a JSON row holds, or undefined when it holds none. */
function parsedObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The intent a return recorded before it changed anything, confirmed field by
 * field. The host it names is the reservation's stored revision. The move it
 * departed by is the `migration:history` row its id keys: a completed move of
 * the same account, with a dispatched move reservation, whose source is that
 * host. Its key is the one the return was signed with and the one the account
 * left the host with; its repository commit is the one the earlier move kept
 * there, and its KEM key the journal's.
 */
function assertReturnIntent(
  context: ProofContext,
  { value, did, destination }: MoveFacts,
): void {
  const intent = recordOf(value.returnIntent);
  const departed = context.states.find(
    (row) =>
      row.namespace === "migration:history" &&
      row.key === intent.priorOperationId,
  );
  const prior = departed && parsedObject(departed.value);
  const reservation =
    prior && typeof prior.authorityOperationId === "string"
      ? context.reservationsByOperation.get(prior.authorityOperationId)
      : undefined;
  const retained =
    prior && isRecord(prior.retainedSource) ? prior.retainedSource : {};
  if (
    !only(intent, intentKeys) ||
    !intentKeys.slice(0, -1).every((key) => Object.hasOwn(intent, key)) ||
    typeof intent.repoCommit !== "string" ||
    intent.targetPdsId !== destination.host_id ||
    intent.targetPdsRevision !== destination.revision ||
    intent.targetPdsUrl !== destination.public_url ||
    intent.targetPdsDid !== destination.service_did ||
    intent.signingKey !== value.signingKey ||
    intent.kemKey !== value.kemKey ||
    !prior ||
    prior.id !== departed?.key ||
    prior.phase !== "complete" ||
    prior.did !== did ||
    !reservation ||
    reservation.purpose !== "managed-migration" ||
    reservation.state !== "dispatched" ||
    prior.sourcePdsId !== destination.host_id ||
    prior.sourcePdsRevision !== destination.revision ||
    prior.sourcePdsUrl !== destination.public_url ||
    prior.sourcePdsDid !== destination.service_did ||
    prior.sourceSigningKey !== intent.signingKey ||
    retained.repoCommit !== intent.repoCommit
  )
    unmapped();
}

/**
 * A return to a host the account had left. That host kept the account's actor
 * with its keys, so the move reserved no key and created no account, and it
 * published its update to the directory itself: once, and the journal says so.
 */
async function assertReturn(
  group: ReservedGroup,
  context: ProofContext,
  facts: MoveFacts,
): Promise<void> {
  const { value } = facts;
  const { updates } = await assertUpdateChain(group, context, facts, [
    value.plcOp,
  ]);
  if (value.signingKey !== updates[0]?.key) unmapped();
  const publications = group.attempts.filter(
    ({ step }) => parsedStep(step).name === "publish-retained-return",
  );
  if (
    publications.length !== 1 ||
    publications[0]?.step !==
      `publish-retained-return:${String(value.plcOpCid)}` ||
    value.retainedPublicationCid !== value.plcOpCid
  )
    unmapped();
  assertReturnIntent(context, facts);
}

/**
 * A repaired destination creation: the destination published the move's update
 * and then failed to create the account, so the move reserved a second key,
 * signed a second update over its own and created the account with that. The
 * journal's `plcOp`, `plcOpCid` and `signingKey` are the last operation's; for
 * each operation a key reservation and a creation are read by their keys.
 */
async function assertRepairedCreation(
  group: ReservedGroup,
  context: ProofContext,
  facts: MoveFacts,
): Promise<void> {
  const { value } = facts;
  const superseded = value.previousPlcOps;
  if (!Array.isArray(superseded) || !superseded.length) unmapped();
  const { updates, prev } = await assertUpdateChain(group, context, facts, [
    ...superseded,
    value.plcOp,
  ]);
  if (value.signingKey !== updates.at(-1)?.key) unmapped();
  assertKeyedAttempts(
    group.attempts,
    updates.map((update, index) => ({
      ...update,
      prev: index ? updates[index - 1]?.cid : prev,
    })),
    value.kemKey,
  );
}

/** The evidence of each shape of completed move: its updates, and the attempts whose key a stored row confirms. */
const evidenceOf: Record<
  MoveShape,
  (
    group: ReservedGroup,
    context: ProofContext,
    facts: MoveFacts,
  ) => Promise<void>
> = {
  ordinary: assertOrdinaryMove,
  return: assertReturn,
  repaired: assertRepairedCreation,
};

async function assertMoveEvidence(
  group: ReservedGroup,
  context: ProofContext,
): Promise<void> {
  const entry = historyEntry(group, "complete");
  const { shape, value } = completedMove(group);
  const did = assertJournalShape(context, entry, completedJournals[shape]);
  await evidenceOf[shape](group, context, {
    value,
    did,
    destination: associatedRevision(context, group.reservation),
  });
  assertCurrentMove(group, entry);
  for (const observation of group.observations)
    assertObservation(group, context, observation);
  // History is the signed updates plus one observed event per entry.
  const signed = group.history.filter(
    (event) => event.kind === "signed",
  ).length;
  if (group.history.length !== signed + entriesOf(group)) unmapped();
  assertOneAccount(group);
  if (group.hostReferences.length || group.journals.length) unmapped();
  for (const entry of group.refreshPending) {
    if (entry.row.key !== did) unmapped();
    assertRefreshPending(entry);
  }
  assertAccountPlaced(context, did);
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

/**
 * An abandoned move's evidence: its journal says so, and nothing survives of
 * the move but the observations it recorded before it would have reserved a
 * key. Nothing was signed, and the account is where it was.
 */
function assertAbandonedEvidence(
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
  return Promise.resolve();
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

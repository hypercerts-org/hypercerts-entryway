import {
  only,
  unmapped,
  type HostReference,
  type HostRevision,
  type OperationGroup,
  type ProofContext,
  type UnreservedDecoder,
} from "./pds-reference-proof.js";

/**
 * An account action that is one administrator call to the host serving the
 * account. The action reserves nothing, so nothing of the operation keeps the
 * account on that host; the call's target is history the host carries.
 */
type AccountAction = {
  /** Kind of the authority operation and first half of its journal key. */
  kind: string;
  /** XRPC name, which is the step and the method of every attempt. */
  method: string;
  /** Journal fields the writer sets besides `id`, `kind`, `did`, `phase`, `at`. */
  journal: string[];
  /**
   * The writer can refuse after its journal write without recording an
   * attempt, and then ends the operation complete with the journal still at
   * `pds-pending`. Nothing was sent to a host, so the operation names none.
   */
  canEndUncalled: boolean;
};

/** A journal row's kind and the fields its writer sets. */
export type JournalShape = Pick<AccountAction, "kind" | "journal">;

const accountActions: AccountAction[] = [
  {
    kind: "status",
    method: "com.atproto.admin.updateSubjectStatus",
    journal: ["status", "deleteAfter"],
    canEndUncalled: true,
  },
  {
    kind: "delete",
    method: "com.atproto.admin.deleteAccount",
    journal: [],
    canEndUncalled: false,
  },
];

/** The stored host revisions whose public or internal URL is the target. */
function revisionsAt(target: string, context: ProofContext): HostRevision[] {
  let endpoint: string;
  try {
    endpoint = context.canonicalEndpoint(target);
  } catch {
    // A target that is not a URL is no host's.
    return unmapped();
  }
  return context.revisions.filter(
    (revision) =>
      context.canonicalEndpoint(revision.public_url) === endpoint ||
      context.canonicalEndpoint(revision.internal_url) === endpoint,
  );
}

/**
 * Every attempt is an acknowledged call of `method` to one host, which is
 * returned as the history the operation left there.
 */
export function historyReference(
  { attempts }: Pick<OperationGroup, "attempts">,
  method: string,
  context: ProofContext,
): HostReference {
  const hosts = new Set<string>();
  let revision: HostRevision | undefined;
  for (const attempt of attempts) {
    if (
      attempt.step !== method ||
      attempt.method !== method ||
      attempt.state !== "acknowledged"
    )
      unmapped();
    const reached = revisionsAt(attempt.target, context);
    if (!reached.length) unmapped();
    for (const { host_id } of reached) hosts.add(host_id);
    revision ??= reached[0];
  }
  if (!attempts.length || hosts.size !== 1 || !revision) unmapped();
  return { kind: "history", hostId: revision.host_id, revision };
}

/**
 * The journal phase a complete operation of this kind must show. An operation
 * without an attempt is read only when its action can end uncalled; the
 * journal it still holds is then at `pds-pending`.
 */
function journalPhase(
  { attempts }: OperationGroup,
  action: AccountAction,
): string | undefined {
  if (!attempts.length)
    return action.canEndUncalled ? "pds-pending" : undefined;
  return "complete";
}

/**
 * The journal is one row per account and kind, so only the latest operation of
 * that kind for an account has one; an earlier operation has none.
 */
export function assertJournal(
  { id, journals }: Pick<OperationGroup, "id" | "journals">,
  action: JournalShape,
  phase: string | undefined,
): void {
  if (phase === undefined) unmapped();
  const [entry] = journals;
  if (!entry) return;
  const { row, value } = entry;
  const { did } = value;
  const { kind } = action;
  if (
    journals.length !== 1 ||
    !only(value, [
      "id",
      "kind",
      "did",
      ...action.journal,
      "phase",
      "at",
      "authorityOperationId",
    ]) ||
    value.kind !== kind ||
    value.phase !== phase ||
    typeof did !== "string" ||
    row.key !== `${kind}:${did}` ||
    value.id !== row.key ||
    value.authorityOperationId !== id
  )
    unmapped();
}

const administratorCall = (action: AccountAction): UnreservedDecoder => {
  const references = (
    group: OperationGroup,
    context: ProofContext,
  ): HostReference[] => {
    const { operation } = group;
    if (
      !operation ||
      operation.kind !== action.kind ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    if (!group.attempts.length) {
      // The action ended before it called a host, so it left no history there.
      if (!action.canEndUncalled || !group.journals.length) return unmapped();
      return [];
    }
    return [historyReference(group, action.method, context)];
  };
  const evidence = (group: OperationGroup): Promise<void> => {
    const {
      history,
      custody,
      observations,
      inventories,
      hostReferences,
      refreshPending,
    } = group;
    if (
      history.length ||
      custody.length ||
      observations.length ||
      inventories.length ||
      hostReferences.length ||
      refreshPending.length
    )
      unmapped();
    if (!group.attempts.length && !group.journals.length) unmapped();
    assertJournal(group, action, journalPhase(group, action));
    return Promise.resolve();
  };
  return { references, evidence };
};

/** Status changes and account deletions, by operation kind. */
export const accountOperationDecoders: ReadonlyMap<string, UnreservedDecoder> =
  new Map(
    accountActions.map(
      (action) => [action.kind, administratorCall(action)] as const,
    ),
  );

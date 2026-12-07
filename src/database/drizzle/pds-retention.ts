import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type {
  PdsRetentionRelease,
  PdsRetentionRequest,
  PdsRetentionStore,
  PdsRetirementReferences,
} from "../pds-retention.port.js";
import type { ReferenceKind } from "./pds-reference-proof.js";
import { assertNoPdsHostReferences } from "./pds-registry-enrollment-guard.js";
import {
  hasOpenWork,
  readRetirementState,
  retirementRefusals,
} from "./pds-retirement-blockers.js";

function record(
  row: Pick<
    StoredRow<"pds_host_retention_releases">,
    | "host_id"
    | "created_at"
    | "retained_sources"
    | "reserved_keys"
    | "deleted_accounts"
  >,
): PdsRetentionRelease {
  return {
    hostId: row.host_id,
    releasedBy: "operator",
    releasedAt: row.created_at,
    obligations: {
      retainedSources: row.retained_sources,
      reservedKeys: row.reserved_keys,
      deletedAccounts: row.deleted_accounts,
    },
  };
}

const proofOutcomes = new Map<string, PdsRetirementReferences>([
  ["PdsEnrollmentReferencesExist", "blocked"],
  ["PdsEnrollmentReferencesUnmapped", "unmapped"],
]);

export function createPdsRetention(db: DatabaseExecutor): PdsRetentionStore {
  const hosts = db.tables.pds_hosts,
    releases = db.tables.pds_host_retention_releases;
  /** The report of a host in the serving phase that is associated and idle at
   * the request's lifecycle version; anything else is a conflict. */
  async function readReleasable(hostId: string, request: PdsRetentionRequest) {
    const phases = await db.read("authority_phase");
    if (
      phases.length !== 1 ||
      phases[0]?.phase !== "registry-serving" ||
      phases[0].generation !== 2
    )
      throw new Error("PdsLifecycleModeConflict");
    const [host] = await db.read("pds_hosts", { where: eq(hosts.id, hostId) });
    if (
      host?.association !== "associated" ||
      !["draining", "disabled"].includes(host.lifecycle) ||
      host.lifecycle_version !== request.expectedLifecycleVersion
    )
      throw new Error("PdsRetentionConflict");
    return readRetirementState(db, hostId);
  }
  /** The reference proof for retirement, as the outcome the status names. */
  async function proof(
    hostId: string,
    refusing: ReadonlySet<ReferenceKind>,
  ): Promise<PdsRetirementReferences> {
    try {
      await assertNoPdsHostReferences(db, hostId, refusing);
      return "mapped";
    } catch (error) {
      const outcome =
        error instanceof Error ? proofOutcomes.get(error.message) : undefined;
      if (!outcome) throw error;
      return outcome;
    }
  }
  return {
    async release(hostId, request) {
      const { retainedSources, reservedKeys, deletedAccounts } =
        request.expectedObligations;
      const exact = JSON.stringify([
        request.expectedLifecycleVersion,
        retainedSources,
        reservedKeys,
        deletedAccounts,
      ]);
      return db.transact(async () => {
        const [prior] = await db.read("pds_host_retention_releases", {
          where: and(
            eq(releases.host_id, hostId),
            eq(releases.command_key, request.commandKey),
          ),
        });
        if (prior) {
          if (prior.request !== exact) throw new Error("PdsRetentionConflict");
          return record(prior);
        }
        const { report, digest } = await readReleasable(hostId, request);
        if (
          hasOpenWork(report) ||
          report.retention.retainedSources !== retainedSources ||
          report.retention.reservedKeys !== reservedKeys ||
          report.deletedAccounts !== deletedAccounts
        )
          throw new Error("PdsRetentionConflict");
        const [latest] = await db.read("pds_host_retention_releases", {
          where: eq(releases.host_id, hostId),
          orderBy: [desc(releases.created_at)],
          limit: 1,
        });
        const row = {
          id: randomUUID(),
          host_id: hostId,
          command_key: request.commandKey,
          request: exact,
          retained_sources: retainedSources,
          reserved_keys: reservedKeys,
          deleted_accounts: deletedAccounts,
          digest,
          // Strictly after the host's last release, so "latest" is unambiguous.
          created_at: Math.max(
            await db.databaseTime(),
            (latest?.created_at ?? 0) + 1,
          ),
        };
        await db.insert("pds_host_retention_releases", row);
        return record(row);
      });
    },
    async status(hostId) {
      return db.transact(async () => {
        const { report } = await readRetirementState(db, hostId);
        const references = await proof(hostId, retirementRefusals(report));
        return { report, references };
      });
    },
  };
}

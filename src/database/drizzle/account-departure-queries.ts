import { and, asc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { registryPlcEndpoint } from "../../plc/policy.js";
import type { AuthorityDatabase } from "../connection.js";

const inArrayChunkSize = 500;

async function readInChunks<T, R>(
  items: readonly T[],
  query: (chunk: T[]) => Promise<R[]>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += inArrayChunkSize) {
    results.push(
      ...(await query(items.slice(offset, offset + inArrayChunkSize))),
    );
  }
  return results;
}

export type CooperativeSignedRelease = {
  id: string;
  did: string;
  cid: string;
  operationId: string;
};

export type PreSignObservationRow = {
  id: string;
  did: string;
  directory: string;
  value: string;
};

export type AccountDepartureQueries = {
  databaseTime(): Promise<number>;
  readRegistrationHostReference(did: string): Promise<unknown>;
  readActiveManagedPlcEndpoint(did: string): Promise<string | null>;
  listCooperativeDepartureCandidates(): Promise<string[]>;
  listCompletedPlcSignReleases(
    did: string,
  ): Promise<CooperativeSignedRelease[]>;
  listPreSignObservations(
    did: string,
    directoryUrl: string,
  ): Promise<PreSignObservationRow[]>;
};

export async function hasBlockingTransfer(
  db: AuthorityDatabase,
  did: string,
): Promise<boolean> {
  const t = db.tables;
  const [transfer] = await db.read("active_did_transfers", {
    where: eq(t.active_did_transfers.did, did),
    limit: 1,
  });
  if (transfer) return true;
  const [arrival] = await db.read("arrivals", {
    where: eq(t.arrivals.did_root, did),
    limit: 1,
  });
  if (arrival) return true;
  const [reservation] = await db.read("migration_reservations", {
    where: and(
      eq(t.migration_reservations.did, did),
      ne(t.migration_reservations.state, "complete"),
    ),
    limit: 1,
  });
  if (reservation) return true;
  const [workflow] = await db.read("migration_workflow", {
    where: eq(t.migration_workflow.active_did, did),
    limit: 1,
  });
  return Boolean(workflow);
}

/** Read-only Drizzle queries supporting cooperative departure nomination and
 * verification. Confined to account-departure composition. */
export function createAccountDepartureQueries(
  db: AuthorityDatabase,
): AccountDepartureQueries {
  const t = db.tables;

  return {
    databaseTime: () => db.databaseTime(),
    readRegistrationHostReference: (did) =>
      db.get("registration:host-references", did),

    /** Read-only check returning the expected managed PLC endpoint for an
     * unheld active/deactivated account with no active transfer, or null when
     * the account is not eligible for an opportunistic departure probe. */
    async readActiveManagedPlcEndpoint(did: string): Promise<string | null> {
      const [row] = await db.read("accounts", {
        where: eq(t.accounts.did, did),
        limit: 1,
      });
      if (!row || (row.status !== "active" && row.status !== "deactivated"))
        return null;
      const [hold] = await db.read("account_departure_holds", {
        where: and(
          eq(t.account_departure_holds.did, did),
          eq(
            t.account_departure_holds.hosting_generation,
            row.hosting_generation,
          ),
        ),
        limit: 1,
      });
      if (hold || (await hasBlockingTransfer(db, did))) return null;
      const [host] = await db.read("pds_hosts", {
        where: eq(t.pds_hosts.id, row.pds_id),
        limit: 1,
      });
      if (
        host?.association !== "associated" ||
        host.lifecycle === "retired" ||
        host.active_revision === null
      )
        return null;
      const [revision] = await db.read("pds_host_revisions", {
        where: and(
          eq(t.pds_host_revisions.host_id, row.pds_id),
          eq(t.pds_host_revisions.revision, host.active_revision),
        ),
        limit: 1,
      });
      if (!revision) return null;
      return registryPlcEndpoint(
        revision.public_url,
        revision.staged_incoming_migration,
      );
    },

    /** Select distinct DIDs of active or deactivated accounts that already have
     * a completed Entryway-authorized plc-sign release event and no active
     * departure hold for their current hosting generation (never a fleet scan). */
    async listCooperativeDepartureCandidates(): Promise<string[]> {
      const completedPlcSignOps = await db.read("authority_operations", {
        where: and(
          eq(t.authority_operations.kind, "plc-sign"),
          eq(t.authority_operations.state, "complete"),
          eq(t.authority_operations.pending, false),
        ),
      });
      const operationIds = completedPlcSignOps.map((operation) => operation.id);
      if (operationIds.length === 0) return [];

      const releases = await readInChunks(operationIds, (chunk) =>
        db.read("custody_history", {
          where: and(
            eq(t.custody_history.kind, "signed"),
            eq(t.custody_history.provenance, "entryway-authorized"),
            isNull(t.custody_history.supporting_observation_id),
            inArray(t.custody_history.operation_id, chunk),
          ),
        }),
      );
      const releasedDids = [
        ...new Set(releases.map((event) => event.did)),
      ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      if (releasedDids.length === 0) return [];

      const accounts = await readInChunks(releasedDids, (chunk) =>
        db.read("accounts", {
          where: and(
            inArray(t.accounts.did, chunk),
            inArray(t.accounts.status, ["active", "deactivated"]),
          ),
          orderBy: [asc(t.accounts.did)],
        }),
      );
      if (accounts.length === 0) return [];

      const accountDids = accounts.map((row) => row.did);
      const holds = await readInChunks(accountDids, (chunk) =>
        db.read("account_departure_holds", {
          where: inArray(t.account_departure_holds.did, chunk),
        }),
      );
      const holdOperationIds = [
        ...new Set(holds.map((hold) => hold.operation_id)),
      ];
      const completedHoldOps =
        holdOperationIds.length === 0
          ? []
          : await readInChunks(holdOperationIds, (chunk) =>
              db.read("authority_operations", {
                where: and(
                  inArray(t.authority_operations.id, chunk),
                  eq(t.authority_operations.state, "complete"),
                  eq(t.authority_operations.pending, false),
                ),
              }),
            );
      const completedHoldOpIds = new Set(
        completedHoldOps.map((operation) => operation.id),
      );
      const heldKeys = new Set(
        holds
          .filter((hold) => completedHoldOpIds.has(hold.operation_id))
          .map((hold) => `${hold.did}\0${hold.hosting_generation}`),
      );
      return accounts
        .filter((row) => !heldKeys.has(`${row.did}\0${row.hosting_generation}`))
        .map((row) => row.did);
    },

    async listCompletedPlcSignReleases(
      did: string,
    ): Promise<CooperativeSignedRelease[]> {
      const events = await db.read("custody_history", {
        where: and(
          eq(t.custody_history.did, did),
          eq(t.custody_history.kind, "signed"),
          eq(t.custody_history.provenance, "entryway-authorized"),
          isNull(t.custody_history.supporting_observation_id),
          isNotNull(t.custody_history.operation_id),
        ),
      });
      const operationIds = [
        ...new Set(
          events.flatMap((event) =>
            event.operation_id === null ? [] : [event.operation_id],
          ),
        ),
      ];
      if (operationIds.length === 0) return [];

      const completedPlcSignOps = await readInChunks(operationIds, (chunk) =>
        db.read("authority_operations", {
          where: and(
            inArray(t.authority_operations.id, chunk),
            eq(t.authority_operations.kind, "plc-sign"),
            eq(t.authority_operations.state, "complete"),
            eq(t.authority_operations.pending, false),
          ),
        }),
      );
      const completedIds = new Set(
        completedPlcSignOps.map((operation) => operation.id),
      );
      return events.flatMap((event) =>
        event.operation_id !== null && completedIds.has(event.operation_id)
          ? [
              {
                id: event.id,
                did: event.did,
                cid: event.cid,
                operationId: event.operation_id,
              },
            ]
          : [],
      );
    },

    async listPreSignObservations(
      did: string,
      directoryUrl: string,
    ): Promise<PreSignObservationRow[]> {
      const rows = await db.read("custody_observations", {
        where: and(
          eq(t.custody_observations.did, did),
          eq(t.custody_observations.directory, directoryUrl),
        ),
      });
      return rows.map(({ id, did: rowDid, directory, value }) => ({
        id,
        did: rowDid,
        directory,
        value,
      }));
    },
  };
}

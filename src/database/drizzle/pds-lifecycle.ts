import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { revokeAdminKeys } from "./admin-keys.js";
import {
  hasPdsPolicyEvidence,
  replaySavedHost,
} from "./pds-registry-enrollment.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type { PdsLifecycleStore } from "../pds-lifecycle.port.js";
import type { PdsHealthStore } from "../pds-health.port.js";
import type {
  PdsHost,
  PdsHostRevision,
  PdsRegistryStore,
  PdsCredentialRegistryStore,
} from "../pds-registry.port.js";
import {
  pdsRegistryManifest,
  type PdsRegistryPublicTrust,
} from "../pds-registry-manifest.js";
import {
  assertNoPdsAuthorityReferences,
  assertNoPdsHostReferences,
} from "./pds-registry-enrollment-guard.js";
import {
  blocksRetirement,
  readRetirementState,
  retirementRefusals,
} from "./pds-retirement-blockers.js";

function validTransition(
  hostId: string,
  command: string,
  expectedRevision: number,
  expectedLifecycleVersion: number,
  commandKey: string,
): boolean {
  return (
    ["enable", "drain", "retire"].includes(command) &&
    Boolean(hostId) &&
    Boolean(commandKey) &&
    commandKey.length <= 128 &&
    Number.isSafeInteger(expectedRevision) &&
    expectedRevision >= 1 &&
    Number.isSafeInteger(expectedLifecycleVersion) &&
    expectedLifecycleVersion >= 0 &&
    expectedLifecycleVersion < Number.MAX_SAFE_INTEGER
  );
}

export function createPdsLifecycle(
  db: DatabaseExecutor,
  registry: PdsRegistryStore & PdsCredentialRegistryStore,
  health: PdsHealthStore,
  publicTrust: () => PdsRegistryPublicTrust,
  verifierPolicy: (revision: PdsHostRevision) => string | undefined,
): PdsLifecycleStore {
  const hosts = db.tables.pds_hosts,
    policies = db.tables.pds_host_verifier_policies,
    commands = db.tables.pds_host_lifecycle_events,
    drains = db.tables.pds_host_drains;
  async function trusted(row: StoredRow<"pds_hosts">): Promise<boolean> {
    if (row.association !== "associated" || row.active_revision === null)
      return false;
    const revision = await registry.readHostRevision(
      row.id,
      row.active_revision,
    );
    const saved = await registry.readManifest(row.id, row.active_revision);
    if (!revision || !saved) return false;
    const current = pdsRegistryManifest(revision, publicTrust());
    if (
      saved.fingerprint !== current.fingerprint ||
      JSON.stringify(saved.manifest) !== JSON.stringify(current.manifest)
    )
      return false;
    const [policy] = await db.read("pds_host_verifier_policies", {
      where: eq(policies.host_id, row.id),
    });
    if (
      !policy ||
      policy.revision !== row.active_revision ||
      policy.fingerprint !== verifierPolicy(revision)
    )
      return false;
    return hasPdsPolicyEvidence(
      db,
      row.id,
      row.active_revision,
      saved.fingerprint,
      policy,
    );
  }
  async function eligible(
    row: StoredRow<"pds_hosts">,
    requireBothPass: boolean,
  ): Promise<boolean> {
    if (!(await trusted(row))) return false;
    const status = await health.status(row.id);
    return Boolean(
      status &&
      status.revision === row.active_revision &&
      status.fresh &&
      status.state === "healthy" &&
      (!requireBothPass || (status.publicOk && status.internalOk)),
    );
  }
  async function readHost(id: string): Promise<PdsHost> {
    const result = await registry.readHost(id);
    if (!result) throw new Error("PdsLifecycleConflict");
    return result;
  }
  /** The lifecycle a command moves an associated host to, or the refusal. */
  async function nextLifecycle(
    host: StoredRow<"pds_hosts">,
    command: string,
  ): Promise<PdsHost["lifecycle"]> {
    const idle = ["disabled", "draining"].includes(host.lifecycle);
    if (command === "enable") {
      // A release is the point of no return: the only step after it is retire.
      const [released] = await db.read("pds_host_retention_releases", {
        where: eq(db.tables.pds_host_retention_releases.host_id, host.id),
        limit: 1,
      });
      if (released) throw new Error("PdsRetentionConflict");
      // Placement returns only once no drain run is active on the host. A
      // cancelled run does not hold it back, whatever moves it still finishes.
      const [running] = await db.read("pds_host_drains", {
        where: and(eq(drains.host_id, host.id), eq(drains.state, "active")),
        limit: 1,
      });
      if (running) throw new Error("PdsDrainConflict");
      if (!idle) throw new Error("PdsLifecycleIneligible");
      if (host.import_state === "pending")
        throw new Error("PdsImportIncomplete");
      if (!(await eligible(host, true)))
        throw new Error("PdsLifecycleIneligible");
      return "enabled";
    }
    if (command === "drain") {
      if (host.lifecycle !== "enabled") throw new Error("PdsLifecycleConflict");
      return "draining";
    }
    if (!idle) throw new Error("PdsLifecycleConflict");
    await assertNoReferencesForRetirement(host.id);
    return "retired";
  }
  /**
   * Retirement in the serving phase: refused while the report shows anything
   * the host must keep or finish that no current release covers, and while a
   * `placement` reference, or a `retention` reference a current release does
   * not cover, names it. A `history` reference, which only says the host was
   * once called, does not refuse. Runs in the transition's transaction.
   */
  async function assertRetirable(hostId: string): Promise<void> {
    const { report } = await readRetirementState(db, hostId);
    if (blocksRetirement(report)) throw new Error("PdsRetirementBlocked");
    try {
      await assertNoPdsHostReferences(db, hostId, retirementRefusals(report));
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "PdsEnrollmentReferencesExist"
      )
        throw new Error("PdsRetirementBlocked");
      throw error;
    }
  }
  async function assertNoReferencesForRetirement(
    hostId: string,
  ): Promise<void> {
    const phases = await db.read("authority_phase");
    const phase = phases.length === 1 ? phases[0] : undefined;
    if (
      phase?.id === 1 &&
      phase.phase === "bootstrap" &&
      phase.generation === 1
    )
      await assertNoPdsAuthorityReferences(db, true);
    else if (
      phase?.id === 1 &&
      phase.phase === "registry-serving" &&
      phase.generation === 2
    )
      await assertRetirable(hostId);
    else throw new Error("PdsLifecycleModeConflict");
  }
  return {
    async hasTrustedAssociation() {
      return db.transact(async () => {
        for (const host of await db.read("pds_hosts")) {
          if (host.lifecycle !== "retired" && (await trusted(host)))
            return true;
        }
        return false;
      });
    },
    async transition(
      hostId,
      command,
      expectedRevision,
      expectedLifecycleVersion,
      commandKey,
    ) {
      if (
        !validTransition(
          hostId,
          command,
          expectedRevision,
          expectedLifecycleVersion,
          commandKey,
        )
      )
        throw new Error("InvalidPdsLifecycleRequest");
      const request = JSON.stringify([
        command,
        expectedRevision,
        expectedLifecycleVersion,
      ]);
      return db.transact(async () => {
        const [prior] = await db.read("pds_host_lifecycle_events", {
          where: and(
            eq(commands.host_id, hostId),
            eq(commands.command_key, commandKey),
          ),
        });
        if (prior) {
          if (prior.request !== request)
            throw new Error("PdsLifecycleConflict");
          return replaySavedHost(prior.result);
        }
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.active_revision !== expectedRevision ||
          host.lifecycle_version !== expectedLifecycleVersion
        )
          throw new Error("PdsLifecycleConflict");
        const next = await nextLifecycle(host, command);
        const changed = await db.update(
          "pds_hosts",
          { lifecycle: next, lifecycle_version: expectedLifecycleVersion + 1 },
          and(
            eq(hosts.id, hostId),
            eq(hosts.active_revision, expectedRevision),
            eq(hosts.lifecycle_version, expectedLifecycleVersion),
          )!,
        );
        if (changed !== 1) throw new Error("PdsLifecycleConflict");
        // The transition does not know who asked for it.
        if (next === "retired")
          await revokeAdminKeys(
            db,
            eq(db.tables.delegated_admin_keys.host_id, hostId),
            null,
          );
        const result = await readHost(hostId);
        await db.insert("pds_host_lifecycle_events", {
          id: randomUUID(),
          host_id: hostId,
          command_key: commandKey,
          request,
          result: JSON.stringify(result),
          created_at: await db.databaseTime(),
        });
        return result;
      });
    },
    async candidates(requestedHostId) {
      if (
        requestedHostId !== undefined &&
        (typeof requestedHostId !== "string" || !requestedHostId)
      )
        throw new Error("PdsLifecycleIneligible");
      return db.transact(async () => {
        const rows = await db.read("pds_hosts", {
          orderBy: [asc(hosts.configured_order), asc(hosts.id)],
        });
        const selected: PdsHost[] = [];
        for (const row of rows) {
          if (requestedHostId && row.id !== requestedHostId) continue;
          if (row.lifecycle === "enabled" && (await eligible(row, false)))
            selected.push(await readHost(row.id));
        }
        if (requestedHostId && !selected.length)
          throw new Error("PdsLifecycleIneligible");
        return selected;
      });
    },
    async readable(hostId) {
      return db.transact(async () => {
        const [row] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (!row || row.lifecycle === "retired") return false;
        return eligible(row, true);
      });
    },
  };
}

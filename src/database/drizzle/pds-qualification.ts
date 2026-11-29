import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, or } from "drizzle-orm";
import { equalSecret } from "../../secret-equality.js";
import {
  controllerQualificationWriteScopeSchema,
  qualificationDeployment,
  type ControllerBinding,
  type ControllerQualificationWriteRequest,
  type ControllerQualificationWriteScope,
} from "../../pds/deployment-controller-contract.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type { PdsQualificationStore } from "../pds-qualification.port.js";
import type {
  PdsCredentialRegistryStore,
  PdsRegistryStore,
} from "../pds-registry.port.js";
import {
  pdsRegistryManifest,
  type PdsRegistryPublicTrust,
} from "../pds-registry-manifest.js";

const denied = () => new Error("PdsQualificationDenied");
const conflict = () => new Error("PdsQualificationConflict");
const digest = (grant: string) =>
  createHash("sha256").update(grant).digest("hex");
function projection(row: StoredRow<"pds_qualification_attempts">, now: number) {
  return {
    scope: controllerQualificationWriteScopeSchema.parse(
      JSON.parse(row.scope) as unknown,
    ),
    expiresAt: row.expires_at,
    state:
      row.consumed_at !== null
        ? ("possibly-dispatched" as const)
        : row.expires_at <= now
          ? ("expired" as const)
          : ("issued" as const),
  };
}

export function createPdsQualificationStore(
  db: DatabaseExecutor,
  registry: PdsRegistryStore & PdsCredentialRegistryStore,
  publicTrust: () => PdsRegistryPublicTrust,
): PdsQualificationStore {
  const attempts = db.tables.pds_qualification_attempts;
  async function find(
    hostId: string,
    request: ControllerQualificationWriteRequest,
    now: number,
  ) {
    const [row] = await db.read("pds_qualification_attempts", {
      where: and(
        eq(attempts.host_id, hostId),
        eq(attempts.request_key, request.requestKey),
      ),
    });
    if (!row) return undefined;
    const previous = projection(row, now);
    if (
      previous.scope.revision !== request.revision ||
      previous.scope.method !== request.method ||
      previous.scope.intentDigest !== request.intentDigest
    )
      throw conflict();
    return previous;
  }
  async function candidate(hostId: string, revision: number) {
    const host = await registry.readHost(hostId);
    if (
      !host ||
      host.association !== "unassociated" ||
      host.lifecycle !== "disabled" ||
      host.activeRevision !== null ||
      host.stagedRevision !== revision
    )
      throw conflict();
    const saved = await registry.readManifest(hostId, revision);
    if (
      !saved?.manifest.stagedIncomingMigration ||
      saved.fingerprint !==
        pdsRegistryManifest(saved.manifest, publicTrust()).fingerprint
    )
      throw conflict();
    return {
      serviceDid: saved.manifest.serviceDid,
      publicEndpoint: saved.manifest.publicUrl,
      manifestDigest: `sha256:${saved.fingerprint}`,
    };
  }
  async function assertDeployment(
    scope: ControllerQualificationWriteScope,
    binding: ControllerBinding,
    now: number,
  ) {
    const { manifestDigest, publicEndpoint, serviceDid } = await candidate(
      scope.deployment.hostId,
      scope.revision,
    );
    if (
      scope.manifestDigest !== manifestDigest ||
      scope.deployment.revision !== scope.revision ||
      scope.deployment.publicEndpoint !== publicEndpoint ||
      scope.deployment.serviceDid !== serviceDid ||
      JSON.stringify(scope.deployment) !==
        JSON.stringify(qualificationDeployment(binding)) ||
      binding.expiresAt <= now
    )
      throw conflict();
  }
  async function check(
    scope: ControllerQualificationWriteScope,
    grant: string,
    now: number,
  ) {
    const [row] = await db.read("pds_qualification_attempts", {
      where: eq(attempts.id, scope.attemptId),
    });
    if (
      !row ||
      !equalSecret(digest(grant), row.grant_digest) ||
      row.scope !== JSON.stringify(scope) ||
      row.consumed_at !== null ||
      row.expires_at <= now
    )
      throw denied();
    return row;
  }
  return {
    find: (hostId, request) =>
      db.transact(async () => find(hostId, request, await db.databaseTime())),
    candidate: (hostId, revision) =>
      db.transact(() => candidate(hostId, revision)),
    issue: (scope, binding) =>
      db.transact(async () => {
        const hostId = scope.deployment.hostId;
        const now = await db.databaseTime();
        const previous = await find(hostId, scope, now);
        if (previous) return previous;
        await assertDeployment(scope, binding, now);
        const [existing] = await db.read("pds_qualification_attempts", {
          where: and(
            eq(attempts.host_id, hostId),
            eq(attempts.method, scope.method),
            eq(attempts.intent_digest, scope.intentDigest),
            or(isNotNull(attempts.consumed_at), gt(attempts.expires_at, now)),
          ),
          limit: 1,
        });
        const issuedAt = await db.databaseTime();
        if (existing || binding.expiresAt <= issuedAt) throw conflict();
        const grant = `ewq_${randomBytes(32).toString("base64url")}`;
        const row = {
          id: scope.attemptId,
          host_id: hostId,
          request_key: scope.requestKey,
          method: scope.method,
          intent_digest: scope.intentDigest,
          scope: JSON.stringify(scope),
          grant_digest: digest(grant),
          issued_at: issuedAt,
          expires_at: binding.expiresAt,
          consumed_at: null,
        };
        await db.insert("pds_qualification_attempts", row);
        return { ...projection(row, issuedAt), grant };
      }),
    async check(scope, grant) {
      await db.transact(async () => {
        await check(scope, grant, await db.databaseTime());
      });
    },
    consume: (scope, grant, binding) =>
      db.transact(async () => {
        const now = await db.databaseTime();
        const row = await check(scope, grant, now);
        await assertDeployment(scope, binding, now);
        const consumedAt = await db.databaseTime();
        if (
          binding.expiresAt <= consumedAt ||
          (await db.update(
            "pds_qualification_attempts",
            { consumed_at: consumedAt },
            and(
              eq(attempts.id, row.id),
              isNull(attempts.consumed_at),
              gt(attempts.expires_at, consumedAt),
            )!,
          )) !== 1
        )
          throw denied();
        return projection({ ...row, consumed_at: consumedAt }, consumedAt);
      }),
  };
}

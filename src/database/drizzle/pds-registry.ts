import { and, asc, eq, isNull } from "drizzle-orm";
import { equalSecret } from "../../secret-equality.js";
import { createPdsKeyRotationStore } from "./pds-key-rotation.js";
import { createResendWebhookSettings } from "./resend-webhook-settings.js";
import {
  assertNoAssociatedPdsAlias,
  assertNoUnfinishedImport,
  assertNoUnfinishedModeWork,
  sameHostInboundDigest,
} from "./pds-registry-enrollment-guard.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import {
  pdsRegistryManifest,
  type PdsRegistryPublicTrust,
} from "../pds-registry-manifest.js";
import {
  decryptPdsCredential,
  encryptPdsCredential,
  equalPdsDigest,
  pdsInboundDigest,
  pdsStageDigest,
  type PdsRegistryKeyring,
} from "../pds-registry-crypto.js";
import type {
  PdsHost,
  PdsHostConfiguration,
  PdsHostRevision,
  PdsImportState,
  PdsOnboardingMode,
  PdsRegistryStore,
  PdsCredentialRegistryStore,
} from "../pds-registry.port.js";

function host(row: StoredRow<"pds_hosts">): PdsHost {
  if (
    !["unassociated", "associated"].includes(row.association) ||
    !["disabled", "enabled", "draining", "retired"].includes(row.lifecycle) ||
    !["empty-stock", "existing-stock"].includes(row.onboarding_mode) ||
    !["none", "pending", "complete"].includes(row.import_state) ||
    row.staged_revision === null
  )
    throw new Error("InvalidPdsHostState");
  return {
    hostId: row.id,
    revision: row.revision,
    order: row.configured_order,
    association: row.association as "unassociated" | "associated",
    lifecycle: row.lifecycle as PdsHost["lifecycle"],
    lifecycleVersion: row.lifecycle_version,
    activeRevision: row.active_revision,
    stagedRevision: row.staged_revision,
    onboardingMode: row.onboarding_mode as PdsOnboardingMode,
    importState: row.import_state as PdsImportState,
  };
}
function revision(row: StoredRow<"pds_host_revisions">): PdsHostRevision {
  return {
    hostId: row.host_id,
    revision: row.revision,
    serviceDid: row.service_did,
    publicUrl: row.public_url,
    internalUrl: row.internal_url,
    stagedIncomingMigration: row.staged_incoming_migration,
    order: row.configured_order,
  };
}
function normalize(
  input: PdsHostConfiguration,
): PdsHostConfiguration & { stagedIncomingMigration: boolean } {
  if (
    !input.hostId ||
    !input.serviceDid ||
    !Number.isSafeInteger(input.order) ||
    (input.stagedIncomingMigration !== undefined &&
      typeof input.stagedIncomingMigration !== "boolean")
  )
    throw new Error("InvalidPdsHost");
  const urls = [input.publicUrl, input.internalUrl].map((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("InvalidPdsHostUrl");
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error("InvalidPdsHostUrl");
    return parsed.toString();
  });
  return {
    hostId: input.hostId,
    serviceDid: input.serviceDid,
    publicUrl: urls[0]!,
    internalUrl: urls[1]!,
    stagedIncomingMigration: input.stagedIncomingMigration === true,
    order: input.order,
  };
}
/** Runs inside the stage transaction for an associated host. It validates the
 * successor against the active revision and returns the writer that records
 * the successor's manifest, credentials and replay row once it is numbered. */
type StageSuccessor = (
  active: PdsHostRevision,
) => Promise<(created: PdsHostRevision) => Promise<void>>;
function validStageRequest(
  expectedRevision: number,
  idempotencyKey: string,
): boolean {
  return (
    Number.isSafeInteger(expectedRevision) &&
    expectedRevision >= 0 &&
    expectedRevision !== Number.MAX_SAFE_INTEGER &&
    Boolean(idempotencyKey)
  );
}
export function createPdsRegistry(
  db: DatabaseExecutor,
  keyring?: PdsRegistryKeyring,
  publicTrust?: () => PdsRegistryPublicTrust,
): PdsRegistryStore & PdsCredentialRegistryStore {
  const hosts = db.tables.pds_hosts,
    revisions = db.tables.pds_host_revisions,
    requests = db.tables.pds_host_stage_requests;
  async function readHostRevision(hostId: string, version: number) {
    if (!Number.isSafeInteger(version) || version < 1) return undefined;
    const rows = await db.read("pds_host_revisions", {
      where: and(
        eq(revisions.host_id, hostId),
        eq(revisions.revision, version),
      ),
    });
    return rows[0] && revision(rows[0]);
  }
  async function replayedStage(
    hostId: string,
    idempotencyKey: string,
    request: string,
  ) {
    const rows = await db.read("pds_host_stage_requests", {
      where: and(
        eq(requests.host_id, hostId),
        eq(requests.idempotency_key, idempotencyKey),
      ),
    });
    if (!rows[0]) return undefined;
    if (rows[0].request !== request)
      throw new Error("PdsHostIdempotencyConflict");
    const prior = await readHostRevision(hostId, rows[0].revision);
    if (!prior) throw new Error("InvalidPdsHostRequestState");
    return prior;
  }
  /** Restage of an associated host: the successor callback runs in the stage transaction. */
  async function stageSuccessor(
    existingHost: StoredRow<"pds_hosts">,
    value: PdsHostConfiguration,
    expectedRevision: number,
    successor: StageSuccessor | undefined,
  ) {
    if (!successor) throw new Error("PdsAssociatedHostRestageUnsupported");
    if (existingHost.lifecycle === "retired")
      throw new Error("PdsLifecycleConflict");
    if (existingHost.revision !== expectedRevision)
      throw new Error("PdsHostRevisionConflict");
    const active =
      existingHost.active_revision === null
        ? undefined
        : await readHostRevision(value.hostId, existingHost.active_revision);
    if (!active) throw new Error("InvalidPdsHostState");
    // Endpoint, service identity and order identify the host; changing
    // them is a different host, not a successor.
    if (
      value.serviceDid !== active.serviceDid ||
      value.publicUrl !== active.publicUrl ||
      value.internalUrl !== active.internalUrl ||
      value.order !== active.order
    )
      throw new Error("PdsSuccessorIdentityChanged");
    return successor(active);
  }
  async function stageHost(
    input: PdsHostConfiguration,
    expectedRevision: number,
    idempotencyKey: string,
    onReplay?: (result: PdsHostRevision) => Promise<void>,
    onCreated?: (result: PdsHostRevision) => Promise<void>,
    successor?: StageSuccessor,
  ): Promise<PdsHostRevision> {
    const value = normalize(input);
    if (!validStageRequest(expectedRevision, idempotencyKey))
      throw new Error("InvalidPdsHostRequest");
    const request = JSON.stringify({ ...value, expectedRevision });
    const replay = () => replayedStage(value.hostId, idempotencyKey, request);
    return db.transact(async () => {
      const prior = await replay();
      if (prior) {
        await onReplay?.(prior);
        return prior;
      }
      const existingHost = (
        await db.read("pds_hosts", { where: eq(hosts.id, value.hostId) })
      )[0];
      let finish = onCreated;
      if (existingHost?.association === "associated")
        finish = await stageSuccessor(
          existingHost,
          value,
          expectedRevision,
          successor,
        );
      await assertNoAssociatedPdsAlias(db, value);
      if (expectedRevision === 0)
        await db.insert(
          "pds_hosts",
          {
            id: value.hostId,
            revision: 0,
            configured_order: value.order,
            association: "unassociated",
            lifecycle: "disabled",
            active_revision: null,
            staged_revision: null,
          },
          { ignoreConflict: true },
        );
      const next = expectedRevision + 1;
      const changed = await db.update(
        "pds_hosts",
        {
          revision: next,
          configured_order: value.order,
          staged_revision: next,
        },
        and(eq(hosts.id, value.hostId), eq(hosts.revision, expectedRevision))!,
      );
      if (!changed) {
        const retried = await replay();
        if (retried) {
          await onReplay?.(retried);
          return retried;
        }
        throw new Error("PdsHostRevisionConflict");
      }
      // A concurrent request may have committed this key while the host update waited.
      // Rechecking under the host write lock turns key reuse into a stable conflict.
      const concurrent = await replay();
      if (concurrent) throw new Error("PdsHostIdempotencyConflict");
      await db.insert("pds_host_revisions", {
        host_id: value.hostId,
        revision: next,
        service_did: value.serviceDid,
        public_url: value.publicUrl,
        internal_url: value.internalUrl,
        staged_incoming_migration: value.stagedIncomingMigration,
        configured_order: value.order,
      });
      await db.insert("pds_host_stage_requests", {
        host_id: value.hostId,
        idempotency_key: idempotencyKey,
        request,
        revision: next,
      });
      const result = { ...value, revision: next };
      await finish?.(result);
      return result;
    });
  }
  const credentials = db.tables.pds_host_credentials;
  const credentialRequests = db.tables.pds_host_credential_requests;
  function configuredKeyring(): PdsRegistryKeyring {
    if (!keyring) throw new Error("PdsRegistryKeyUnavailable");
    return keyring;
  }
  async function credentialRow(hostId: string, version: number) {
    const rows = await db.read("pds_host_credentials", {
      where: and(
        eq(credentials.host_id, hostId),
        eq(credentials.revision, version),
      ),
    });
    if (!rows[0]) throw new Error("PdsRegistryCredentialUnavailable");
    return rows[0];
  }
  async function readManifest(hostId: string, version: number) {
    const rows = await db.read("pds_host_manifests", {
      where: and(
        eq(db.tables.pds_host_manifests.host_id, hostId),
        eq(db.tables.pds_host_manifests.revision, version),
      ),
    });
    if (!rows[0]) return undefined;
    const revision = await readHostRevision(hostId, version);
    if (!revision) throw new Error("InvalidPdsRegistryManifest");
    try {
      const saved: unknown = JSON.parse(rows[0].manifest);
      if (
        !saved ||
        typeof saved !== "object" ||
        Array.isArray(saved) ||
        !("trust" in saved) ||
        !saved.trust ||
        typeof saved.trust !== "object" ||
        Array.isArray(saved.trust)
      )
        throw new Error("InvalidPdsRegistryManifest");
      const trustRecord = saved.trust as Record<string, unknown>;
      if (
        Object.keys(trustRecord).length !== 4 ||
        !["issuer", "serviceDid", "jwtPublicKeyHex", "plcRotationKeyDid"].every(
          (key) => typeof trustRecord[key] === "string",
        )
      )
        throw new Error("InvalidPdsRegistryManifest");
      const trust = {
        issuer: trustRecord.issuer as string,
        serviceDid: trustRecord.serviceDid as string,
        jwtPublicKeyHex: trustRecord.jwtPublicKeyHex as string,
        plcRotationKeyDid: trustRecord.plcRotationKeyDid as string,
      };
      const result = pdsRegistryManifest(revision, trust);
      if (
        rows[0].fingerprint !== result.fingerprint ||
        rows[0].manifest !== JSON.stringify(result.manifest)
      )
        throw new Error("InvalidPdsRegistryManifest");
      return result;
    } catch {
      throw new Error("InvalidPdsRegistryManifest");
    }
  }
  async function readHost(hostId: string) {
    const rows = await db.read("pds_hosts", { where: eq(hosts.id, hostId) });
    return rows[0] && host(rows[0]);
  }
  async function rewrapCredential(
    hostId: string,
    version: number,
    expectedKeyId: string,
  ) {
    const keys = configuredKeyring();
    return db.transact(async () => {
      const row = await credentialRow(hostId, version);
      if (row.key_id !== expectedKeyId) return "conflict";
      const plaintext = decryptPdsCredential(
        keys,
        hostId,
        "outbound-admin",
        version,
        {
          keyId: row.key_id,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          tag: row.tag,
        },
      );
      if (row.key_id === keys.activeKeyId) return "already-current";
      const next = encryptPdsCredential(
        keys,
        hostId,
        "outbound-admin",
        version,
        plaintext,
      );
      const changed = await db.update(
        "pds_host_credentials",
        {
          key_id: next.keyId,
          nonce: next.nonce,
          ciphertext: next.ciphertext,
          tag: next.tag,
        },
        and(
          eq(credentials.host_id, hostId),
          eq(credentials.revision, version),
          eq(credentials.key_id, row.key_id),
          eq(credentials.nonce, row.nonce),
          eq(credentials.ciphertext, row.ciphertext),
          eq(credentials.tag, row.tag),
        )!,
      );
      return changed ? "rewrapped" : "conflict";
    });
  }
  return {
    stageHost,
    readManifest,
    async stageHostWithCredentials(input, expectedRevision, idempotencyKey) {
      const keys = configuredKeyring();
      const hostInput = normalize(input.host);
      const outboundPassword = input.credentials.outboundPassword ?? null;
      const inboundToken = input.credentials.inboundToken ?? null;
      if (
        (outboundPassword !== null &&
          (typeof outboundPassword !== "string" ||
            !outboundPassword ||
            Buffer.from(outboundPassword, "utf8").toString("utf8") !==
              outboundPassword)) ||
        (inboundToken !== null &&
          (typeof inboundToken !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(inboundToken) ||
            Buffer.from(inboundToken, "base64url").length !== 32 ||
            Buffer.from(inboundToken, "base64url").toString("base64url") !==
              inboundToken))
      )
        throw new Error("InvalidPdsRegistryCredential");
      // Association is never undone, so a host seen as associated here is a
      // successor in the stage transaction too; anything else needs both secrets.
      if (
        (outboundPassword === null || inboundToken === null) &&
        (await readHost(hostInput.hostId))?.association !== "associated"
      )
        throw new Error("InvalidPdsRegistryCredential");
      const requestFor = (trust: PdsRegistryPublicTrust) => [
        1,
        hostInput.hostId,
        hostInput.serviceDid,
        hostInput.publicUrl,
        hostInput.internalUrl,
        hostInput.order,
        hostInput.stagedIncomingMigration === true,
        trust.issuer,
        trust.serviceDid,
        trust.jwtPublicKeyHex,
        trust.plcRotationKeyDid,
        expectedRevision,
        outboundPassword,
        inboundToken,
      ];
      /** The secrets a new revision stores: supplied here or carried forward. */
      interface RevisionSecrets {
        outboundPassword: string;
        inboundDigest: string;
        inboundRevokedAt: number | null;
      }
      const record = async (
        result: PdsHostRevision,
        secrets: RevisionSecrets,
      ) => {
        if (!publicTrust) throw new Error("PdsTrustConfigurationUnavailable");
        const trust = publicTrust();
        // Enforce a single shared authority identity across all hosts inside
        // the staging transaction, even when staging a brand-new host.
        const existingManifests = await db.read("pds_host_manifests");
        for (const existing of existingManifests) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(existing.manifest);
          } catch {
            throw new Error("InvalidPdsRegistryManifest");
          }
          const savedTrust =
            parsed &&
            typeof parsed === "object" &&
            "trust" in parsed &&
            parsed.trust &&
            typeof parsed.trust === "object"
              ? (parsed.trust as Record<string, unknown>)
              : null;
          if (
            !savedTrust ||
            typeof savedTrust.issuer !== "string" ||
            typeof savedTrust.serviceDid !== "string"
          )
            throw new Error("InvalidPdsRegistryManifest");
          if (
            savedTrust.issuer !== trust.issuer ||
            savedTrust.serviceDid !== trust.serviceDid
          )
            throw new Error("AuthorityIdentityConflict");
        }
        const encrypted = encryptPdsCredential(
          keys,
          result.hostId,
          "outbound-admin",
          result.revision,
          secrets.outboundPassword,
        );
        const { manifest, fingerprint } = pdsRegistryManifest(result, trust);
        await db.insert("pds_host_manifests", {
          host_id: result.hostId,
          revision: result.revision,
          manifest: JSON.stringify(manifest),
          fingerprint,
        });
        await db.insert("pds_host_credentials", {
          host_id: result.hostId,
          revision: result.revision,
          key_id: encrypted.keyId,
          nonce: encrypted.nonce,
          ciphertext: encrypted.ciphertext,
          tag: encrypted.tag,
          inbound_digest: secrets.inboundDigest,
          inbound_revoked_at: secrets.inboundRevokedAt,
        });
        await db.insert("pds_host_credential_requests", {
          host_id: result.hostId,
          idempotency_key: idempotencyKey,
          key_id: keys.activeKeyId,
          digest: pdsStageDigest(
            keys,
            keys.activeKeyId,
            requestFor(trust),
          ).toString("base64"),
          revision: result.revision,
        });
      };
      /** Supplied secrets may not collide with any stored credential, nor revive
       * an inbound token revoked on any revision of the same host. */
      const assertSuppliedUnique = async (hostId: string) => {
        // The enclosing authority transaction serializes writers across nodes.
        for (const existing of await db.read("pds_host_credentials")) {
          const existingInbound = Buffer.from(
            existing.inbound_digest,
            "base64",
          );
          const existingOutbound = decryptPdsCredential(
            keys,
            existing.host_id,
            "outbound-admin",
            existing.revision,
            {
              keyId: existing.key_id,
              nonce: existing.nonce,
              ciphertext: existing.ciphertext,
              tag: existing.tag,
            },
          );
          if (
            (inboundToken !== null &&
              ((existing.host_id !== hostId &&
                equalPdsDigest(
                  existingInbound,
                  pdsInboundDigest(existing.host_id, inboundToken),
                )) ||
                equalSecret(existingOutbound, inboundToken))) ||
            (outboundPassword !== null &&
              equalPdsDigest(
                existingInbound,
                pdsInboundDigest(existing.host_id, outboundPassword),
              ))
          )
            throw new Error("PdsInboundCredentialConflict");
        }
        if (inboundToken !== null) {
          // A token revoked on any revision of this host stays revoked.
          const sameToken = await db.read("pds_host_credentials", {
            where: sameHostInboundDigest(
              db,
              hostId,
              pdsInboundDigest(hostId, inboundToken).toString("base64"),
            ),
          });
          if (sameToken.some((row) => row.inbound_revoked_at !== null))
            throw new Error("PdsInboundCredentialConflict");
        }
      };
      return stageHost(
        hostInput,
        expectedRevision,
        idempotencyKey,
        async (result) => {
          const rows = await db.read("pds_host_credential_requests", {
            where: and(
              eq(credentialRequests.host_id, hostInput.hostId),
              eq(credentialRequests.idempotency_key, idempotencyKey),
            ),
          });
          const row = rows[0];
          const saved = await readManifest(result.hostId, result.revision);
          if (
            !row ||
            !saved ||
            row.revision !== result.revision ||
            !equalPdsDigest(
              Buffer.from(row.digest, "base64"),
              pdsStageDigest(
                keys,
                row.key_id,
                requestFor(saved.manifest.trust),
              ),
            )
          )
            throw new Error("PdsHostIdempotencyConflict");
        },
        async (result) => {
          await assertSuppliedUnique(result.hostId);
          await record(result, {
            outboundPassword: outboundPassword!,
            inboundDigest: pdsInboundDigest(
              result.hostId,
              inboundToken!,
            ).toString("base64"),
            inboundRevokedAt: null,
          });
        },
        async (active) => {
          const activeCredential = await credentialRow(
            active.hostId,
            active.revision,
          );
          const activeOutbound = decryptPdsCredential(
            keys,
            active.hostId,
            "outbound-admin",
            active.revision,
            {
              keyId: activeCredential.key_id,
              nonce: activeCredential.nonce,
              ciphertext: activeCredential.ciphertext,
              tag: activeCredential.tag,
            },
          );
          const inboundDigest =
            inboundToken === null
              ? activeCredential.inbound_digest
              : pdsInboundDigest(active.hostId, inboundToken).toString(
                  "base64",
                );
          const activeManifest = await readManifest(
            active.hostId,
            active.revision,
          );
          if (!activeManifest) throw new Error("PdsHostRevisionConflict");
          if (!publicTrust) throw new Error("PdsTrustConfigurationUnavailable");
          const liveTrust = publicTrust();
          if (
            activeManifest.manifest.trust.issuer !== liveTrust.issuer ||
            activeManifest.manifest.trust.serviceDid !== liveTrust.serviceDid
          )
            throw new Error("AuthorityIdentityConflict");
          const trustChanged =
            activeManifest.manifest.trust.jwtPublicKeyHex !==
              liveTrust.jwtPublicKeyHex ||
            activeManifest.manifest.trust.plcRotationKeyDid !==
              liveTrust.plcRotationKeyDid;
          const changes = [
            ...(hostInput.stagedIncomingMigration !==
            active.stagedIncomingMigration
              ? ["mode"]
              : []),
            ...(outboundPassword !== null &&
            !equalSecret(outboundPassword, activeOutbound)
              ? ["outbound"]
              : []),
            ...(inboundDigest !== activeCredential.inbound_digest
              ? ["inbound"]
              : []),
            ...(trustChanged ? ["trust"] : []),
          ];
          if (!changes.length) throw new Error("PdsHostRevisionUnchanged");
          // Early refusal; promotion checks again under its own transaction.
          if (changes.includes("mode"))
            await assertNoUnfinishedModeWork(db, active.hostId);
          else await assertNoUnfinishedImport(db, active.hostId);
          return async (result) => {
            await assertSuppliedUnique(result.hostId);
            await record(result, {
              outboundPassword: outboundPassword ?? activeOutbound,
              inboundDigest,
              inboundRevokedAt:
                inboundToken === null
                  ? activeCredential.inbound_revoked_at
                  : null,
            });
          };
        },
      );
    },
    async readOutbound(hostId, version) {
      const row = await credentialRow(hostId, version);
      return decryptPdsCredential(
        configuredKeyring(),
        hostId,
        "outbound-admin",
        version,
        {
          keyId: row.key_id,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          tag: row.tag,
        },
      );
    },
    async verifyInbound(hostId, version, token) {
      const row = await credentialRow(hostId, version);
      const matches = equalPdsDigest(
        Buffer.from(row.inbound_digest, "base64"),
        pdsInboundDigest(hostId, token),
      );
      return matches && row.inbound_revoked_at === null;
    },
    async revokeInbound(hostId, version) {
      if (!hostId || !Number.isSafeInteger(version) || version < 1)
        throw new Error("InvalidPdsRegistryCredential");
      return db.transact(async () => {
        const row = await credentialRow(hostId, version);
        const revokedAt = await db.databaseTime();
        // Revocation is token-level within a host: every revision carrying this
        // digest (active, pending or superseded) is revoked together, so the
        // token is never valid again on any revision of the host.
        await db.update(
          "pds_host_credentials",
          { inbound_revoked_at: revokedAt },
          and(
            sameHostInboundDigest(db, hostId, row.inbound_digest),
            isNull(credentials.inbound_revoked_at),
          )!,
        );
        return { revoked: true };
      });
    },
    rewrap: rewrapCredential,
    async rewrapAll(expectedActiveKeyId) {
      const keys = configuredKeyring();
      if (keys.activeKeyId !== expectedActiveKeyId)
        throw new Error("PdsRegistryKeyringMismatch");
      const counts = {
        rewrapped: 0,
        alreadyCurrent: 0,
        conflicts: 0,
        retiredReplays: 0,
      };
      // One transaction per row: a failure part-way leaves every finished row
      // valid under either key, and a repeat or concurrent run continues.
      for (const row of await db.read("pds_host_credentials")) {
        const outcome = await rewrapCredential(
          row.host_id,
          row.revision,
          row.key_id,
        );
        if (outcome === "rewrapped") counts.rewrapped++;
        else if (outcome === "already-current") counts.alreadyCurrent++;
        else counts.conflicts++;
      }
      // The Resend webhook signing secret is sealed under the same keyring.
      const webhook = await createResendWebhookSettings(db, keys).rewrap();
      counts.rewrapped += webhook.rewrapped;
      counts.alreadyCurrent += webhook.alreadyCurrent;
      counts.conflicts += webhook.conflicts;
      // So is the PDS rotation key held while a PLC key rotation is open.
      const rotation = await createPdsKeyRotationStore(db, keys).rewrap();
      counts.rewrapped += rotation.rewrapped;
      counts.alreadyCurrent += rotation.alreadyCurrent;
      counts.conflicts += rotation.conflicts;
      for (const row of await db.read("pds_host_credential_requests")) {
        if (row.key_id === keys.activeKeyId) continue;
        // The inbound token is not stored, so the original request digest
        // cannot be recomputed under the new key. The row keeps its idempotency
        // key burned and an exact replay of the old request fails closed.
        const changed = await db.transact(() =>
          db.update(
            "pds_host_credential_requests",
            {
              key_id: keys.activeKeyId,
              digest: pdsStageDigest(keys, keys.activeKeyId, [
                "retired-replay",
                1,
                row.host_id,
                row.idempotency_key,
                row.revision,
              ]).toString("base64"),
            },
            and(
              eq(credentialRequests.host_id, row.host_id),
              eq(credentialRequests.idempotency_key, row.idempotency_key),
              eq(credentialRequests.key_id, row.key_id),
              eq(credentialRequests.digest, row.digest),
            )!,
          ),
        );
        if (changed === 1) counts.retiredReplays++;
        else counts.conflicts++;
      }
      return counts;
    },
    readHost,
    async listHosts() {
      return (
        await db.read("pds_hosts", {
          orderBy: [asc(hosts.configured_order), asc(hosts.id)],
        })
      ).map(host);
    },
    readHostRevision,
  };
}

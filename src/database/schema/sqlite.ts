import {
  sqliteTable as table,
  text,
  integer,
  primaryKey,
  foreignKey,
  unique,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type {
  ExternalEmailReservationState,
  StoredEmailClaimPurpose,
} from "../../accounts/types.js";
const time = (name: string) => integer(name, { mode: "timestamp_ms" });
const boolean = (name: string) => integer(name, { mode: "boolean" });
const count = integer;
export const authority_phase = table("authority_phase", {
  id: integer("id").primaryKey(),
  phase: text("phase").notNull(),
  generation: count("generation").notNull(),
});
export const authority_phase_events = table("authority_phase_events", {
  command_key: text("command_key").primaryKey(),
  expected_generation: count("expected_generation").notNull(),
  phase: text("phase").notNull(),
  generation: count("generation").notNull(),
  principal_class: text("principal_class").notNull(),
  created_at: count("created_at").notNull(),
});
// Explicit Better Auth 1.7.3 core schema; emailOTP persists proofs in verification.
export const user = table(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("emailVerified").notNull().default(false),
    image: text("image"),
    createdAt: time("createdAt").notNull(),
    updatedAt: time("updatedAt").notNull(),
  },
  (t) => [uniqueIndex("user_email_ci").on(sql`lower(${t.email})`)],
);
export const session = table(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: time("expiresAt").notNull(),
    token: text("token").notNull().unique(),
    createdAt: time("createdAt").notNull(),
    updatedAt: time("updatedAt").notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user_id").on(t.userId)],
);
export const account = table(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("accountId").notNull(),
    providerId: text("providerId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: time("accessTokenExpiresAt"),
    refreshTokenExpiresAt: time("refreshTokenExpiresAt"),
    scope: text("scope"),
    password: text("password"),
    createdAt: time("createdAt").notNull(),
    updatedAt: time("updatedAt").notNull(),
  },
  (t) => [index("provider_account_user_id").on(t.userId)],
);
export const verification = table(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: time("expiresAt").notNull(),
    createdAt: time("createdAt").notNull(),
    updatedAt: time("updatedAt").notNull(),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);
export const accounts = table(
  "accounts",
  {
    did: text("did").notNull().primaryKey(),
    email: text("email").notNull(),
    handle: text("handle").notNull(),
    pds_id: text("pds_id").notNull(),
    status: text("status").notNull(),
    data: text("data").notNull(),
    sequence: count("sequence").notNull().unique(),
    hosting_generation: count("hosting_generation").notNull().default(1),
    // Null unless taken down. Written only by the takedown functions, never by
    // an account save, so a save that started earlier cannot clear it.
    takedown_ref: text("takedown_ref"),
    takedown_sync_pending: boolean("takedown_sync_pending")
      .notNull()
      .default(false),
  },
  (t) => [
    index("accounts_email_ci").on(sql`lower(${t.email})`),
    uniqueIndex("accounts_handle_ci").on(sql`lower(${t.handle})`),
    index("accounts_pds_status").on(t.pds_id, t.status),
    check(
      "accounts_hosting_generation",
      sql`typeof(${t.hosting_generation}) = 'integer' and ${t.hosting_generation} between 1 and 9007199254740991`,
    ),
  ],
);
export const handle_claims = table(
  "handle_claims",
  {
    handle: text("handle").primaryKey(),
    did: text("did")
      .notNull()
      .references(() => accounts.did),
  },
  (t) => [uniqueIndex("handle_claims_ci").on(sql`lower(${t.handle})`)],
);
export const email_claims = table(
  "email_claims",
  {
    email: text("email").notNull(),
    did: text("did")
      .notNull()
      .references(() => accounts.did),
    purpose: text("purpose").$type<StoredEmailClaimPurpose>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.email, t.did] }),
    uniqueIndex("email_claims_exclusive_ci")
      .on(sql`lower(${t.email})`)
      .where(sql`${t.purpose} IN ('backup','pending')`),
  ],
);
export const account_bindings = table(
  "account_bindings",
  {
    did: text("did")
      .primaryKey()
      .references(() => accounts.did),
    user_id: text("user_id")
      .notNull()
      .references(() => user.id),
  },
  (t) => [index("account_bindings_user_id").on(t.user_id)],
);
export const backup_emails = table(
  "backup_emails",
  {
    email: text("email").primaryKey(),
    did: text("did")
      .notNull()
      .references(() => accounts.did),
    created_at: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("backup_emails_ci").on(sql`lower(${t.email})`)],
);
export const migration_reservations = table(
  "migration_reservations",
  {
    workflow_id: text("workflow_id").notNull().primaryKey(),
    did: text("did").notNull(),
    handle: text("handle").notNull(),
    email: text("email").notNull(),
    user_id: text("user_id").notNull(),
    session_id: text("session_id").notNull(),
    target_pds_id: text("target_pds_id").notNull(),
    target_pds_url: text("target_pds_url").notNull(),
    target_pds_revision: integer("target_pds_revision"),
    state: text("state").$type<ExternalEmailReservationState>().notNull(),
    created_at: text("created_at").notNull(),
  },
  (t) => [
    index("migration_email_ci").on(sql`lower(${t.email})`),
    index("migration_user_id").on(t.user_id),
    uniqueIndex("migration_active_did")
      .on(t.did)
      .where(sql`${t.state} <> 'complete'`),
    uniqueIndex("migration_handle_ci")
      .on(sql`lower(${t.handle})`)
      .where(sql`${t.state} <> 'complete'`),
    check(
      "migration_reservation_state",
      sql`${t.state} IN ('reserved','placed','complete')`,
    ),
  ],
);
// Immutable arrival tuple and secret-safe lifecycle; only its hash reaches
// arrival_code. An unclaimed preparation (claim_operation_id and did_root NULL)
// holds nothing; one per user may be live. A claim sets did_root, which retains
// one active arrival per DID while completed rows become history.
export const arrivals = table(
  "arrivals",
  {
    operation_id: text("operation_id").primaryKey(),
    did: text("did").notNull(),
    did_root: text("did_root"),
    claim_operation_id: text("claim_operation_id"),
    active: integer("active").notNull(),
    user_id: text("user_id").notNull(),
    email: text("email").notNull(),
    handle: text("handle").notNull(),
    pds_id: text("pds_id").notNull(),
    pds_revision: count("pds_revision"),
    staged_incoming_migration: boolean("staged_incoming_migration")
      .notNull()
      .default(false),
    endpoint: text("endpoint").notNull(),
    plc_endpoint: text("plc_endpoint"),
    source_plc_head: text("source_plc_head").notNull(),
    source_endpoint: text("source_endpoint"),
    canonical_handoff_cid: text("canonical_handoff_cid"),
    source_predecessor: text("source_predecessor").notNull(),
    source_facts: text("source_facts").notNull(),
    approved_rotation_keys: text("approved_rotation_keys").notNull(),
    recovery_key: text("recovery_key"),
    version: count("version").notNull(),
    generation: count("generation").notNull(),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
    cancelled_at: count("cancelled_at"),
    provisioned_at: count("provisioned_at"),
    deactivated_at: count("deactivated_at"),
    bound_at: count("bound_at"),
    activation_method: text("activation_method"),
    activation_at: count("activation_at"),
    activation_receipt_hash: text("activation_receipt_hash"),
    completed_at: count("completed_at"),
  },
  (t) => [
    uniqueIndex("arrivals_did_active").on(t.did_root),
    uniqueIndex("arrivals_user_unclaimed")
      .on(t.user_id)
      .where(sql`${t.active} = 1 AND ${t.claim_operation_id} IS NULL`),
    index("arrivals_did").on(t.did, t.created_at),
    index("arrivals_user").on(t.user_id, t.created_at),
    index("arrivals_email").on(sql`lower(${t.email})`),
    uniqueIndex("arrivals_handle_active")
      .on(sql`lower(${t.handle})`)
      .where(
        sql`${t.did_root} IS NOT NULL AND ${t.cancelled_at} IS NULL AND ${t.provisioned_at} IS NULL`,
      ),
    index("arrivals_handle").on(sql`lower(${t.handle})`, t.created_at),
    check("arrival_active", sql`${t.active} IN (0, 1)`),
    check(
      "arrival_tuple",
      sql`(${t.active} = 1 AND ${t.claim_operation_id} IS NOT NULL AND ${t.did_root} IS NOT NULL AND ${t.did_root} = ${t.did}) OR (${t.active} = 1 AND ${t.claim_operation_id} IS NULL AND ${t.did_root} IS NULL) OR (${t.active} = 0 AND ${t.did_root} IS NULL)`,
    ),
    check(
      "arrival_cancel",
      sql`(${t.cancelled_at} IS NULL) OR (${t.cancelled_at} IS NOT NULL AND ${t.active} = 0)`,
    ),
    check(
      "arrival_bound",
      sql`(${t.bound_at} IS NULL) OR (${t.bound_at} IS NOT NULL AND ${t.deactivated_at} IS NOT NULL)`,
    ),
    check(
      "arrival_complete",
      sql`(${t.completed_at} IS NULL) OR (${t.completed_at} IS NOT NULL AND ${t.bound_at} IS NOT NULL AND ${t.activation_method} IS NOT NULL)`,
    ),
  ],
);
export const arrival_code = table(
  "arrival_code",
  {
    operation_id: text("operation_id")
      .primaryKey()
      .references(() => arrivals.operation_id),
    code_hash: text("code_hash").notNull(),
    generation: count("generation").notNull(),
    issued_at: count("issued_at").notNull(),
    expires_at: count("expires_at").notNull(),
  },
  (t) => [
    check("arrival_code_lifetime", sql`${t.expires_at} > ${t.issued_at}`),
    check(
      "arrival_code_ceiling",
      sql`${t.expires_at} <= ${t.issued_at} + 86400000`,
    ),
  ],
);
export const arrival_reservations = table(
  "arrival_reservations",
  {
    operation_id: text("operation_id")
      .primaryKey()
      .references(() => arrivals.operation_id),
    signing_key: text("signing_key"),
    // The destination's reserved #atproto_kem key; null when it holds none.
    kem_key: text("kem_key"),
    uncertain_reason: text("uncertain_reason"),
    uncertain_at: count("uncertain_at"),
    recorded_at: count("recorded_at"),
  },
  (t) => [
    check(
      "arrival_reservation_evidence",
      sql`(${t.uncertain_reason} IS NULL AND ${t.uncertain_at} IS NULL) OR (${t.uncertain_reason} IS NOT NULL AND ${t.uncertain_at} IS NOT NULL)`,
    ),
    check(
      "arrival_reservation_key",
      sql`(${t.signing_key} IS NULL) OR ${t.signing_key} LIKE 'did:key:z%'`,
    ),
    check(
      "arrival_reservation_kem_key",
      sql`(${t.kem_key} IS NULL) OR (${t.signing_key} IS NOT NULL AND ${t.kem_key} LIKE 'did:key:z%')`,
    ),
  ],
);
// Signed public PLC bytes for one arrival and signature kind. Private keys never
// reach this table; an operation or CID is immutable once recorded.
export const arrival_signed_operations = table(
  "arrival_signed_operations",
  {
    operation_id: text("operation_id")
      .notNull()
      .references(() => arrivals.operation_id),
    kind: text("kind").notNull(),
    did: text("did").notNull(),
    cid: text("cid").notNull(),
    operation: text("operation").notNull(),
    kind_operation_cid: text("kind_operation_cid").notNull(),
    recorded_at: count("recorded_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.operation_id, t.kind] }),
    uniqueIndex("arrival_signed_kind_cid").on(
      t.operation_id,
      t.kind_operation_cid,
    ),
    check(
      "arrival_signed_kind",
      sql`${t.kind} IN ('handoff','destination-move')`,
    ),
    check("arrival_signed_did", sql`${t.did} LIKE 'did:%'`),
    check("arrival_signed_cid", sql`${t.cid} LIKE 'baf%'`),
  ],
);
export const arrival_replay = table(
  "arrival_replay",
  {
    operation_id: text("operation_id").notNull(),
    method: text("method").notNull(),
    did: text("did").notNull(),
    user_id: text("user_id").notNull(),
    credential_issuer: text("credential_issuer").notNull(),
    credential_jti: text("credential_jti").notNull(),
    request_digest: text("request_digest").notNull(),
    generation: count("generation").notNull(),
    accepted_at: count("accepted_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.operation_id, t.method] }),
    uniqueIndex("arrival_replay_credential").on(
      t.credential_issuer,
      t.credential_jti,
    ),
    check("arrival_replay_digest", sql`length(${t.request_digest}) = 64`),
  ],
);
export const arrival_attempts = table(
  "arrival_attempts",
  {
    attempt_binding: text("attempt_binding").primaryKey(),
    ownership_operation_id: text("ownership_operation_id").notNull(),
    attempt_id: text("attempt_id").notNull(),
    operation_id: text("operation_id")
      .notNull()
      .references(() => arrivals.operation_id),
    reason: text("reason").notNull(),
    recorded_at: count("recorded_at").notNull(),
    fence: count("fence").notNull(),
  },
  (t) => [index("arrival_attempt_operation").on(t.operation_id)],
);
export const arrival_families = table(
  "arrival_families",
  {
    family_id: text("family_id").primaryKey(),
    operation_id: text("operation_id")
      .notNull()
      .references(() => arrivals.operation_id),
    pds_id: text("pds_id").notNull(),
    created_at: count("created_at").notNull(),
    revoked_at: count("revoked_at"),
  },
  (t) => [index("arrival_family_operation").on(t.operation_id, t.revoked_at)],
);
export const key_value_state = table(
  "key_value_state",
  {
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.key] }),
    index("oauth_device_account_did_idx")
      .on(sql`json_extract(${t.value},'$.did')`, t.key)
      .where(sql`${t.namespace}='oauth:device-accounts'`),
    index("oauth_device_account_device_id_idx")
      .on(sql`json_extract(${t.value},'$.deviceId')`, t.key)
      .where(sql`${t.namespace}='oauth:device-accounts'`),
  ],
);
export const migration_workflow = table(
  "migration_workflow",
  {
    id: text("id").primaryKey(),
    did: text("did").notNull(),
    active_did: text("active_did").unique(),
    authority_operation_id: text("authority_operation_id")
      .notNull()
      .unique()
      .references(() => authority_operations.id),
    version: integer("version").notNull(),
    value: text("value").notNull(),
  },
  (t) => [
    check(
      "migration_workflow_active_did",
      sql`${t.active_did} IS NULL OR ${t.active_did} = ${t.did}`,
    ),
  ],
);
export const migration_checkpoint = table(
  "migration_checkpoint",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workflow_id: text("workflow_id")
      .notNull()
      .references(() => migration_workflow.id),
    phase: text("phase").notNull(),
    command_id: text("command_id").notNull(),
    created_at: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("migration_checkpoint_command").on(
      t.workflow_id,
      t.phase,
      t.command_id,
    ),
    index("migration_checkpoint_workflow_idx").on(t.workflow_id, t.id),
  ],
);
export const migration_snapshot_manifest = table(
  "migration_snapshot_manifest",
  {
    workflow_id: text("workflow_id")
      .primaryKey()
      .references(() => migration_workflow.id),
    manifest: text("manifest").notNull(),
  },
  () => [],
);
export const migration_custody_inventory = table(
  "migration_custody_inventory",
  {
    did: text("did").primaryKey(),
    value: text("value").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  () => [],
);
// Immutable unsigned facts are separate from release-authorization events.
export const custody_operations = table(
  "custody_operations",
  {
    did: text("did").notNull(),
    cid: text("cid").notNull(),
    operation: text("operation").notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.cid] })],
);
// Retain the supporting directory evidence even after the snapshot advances.
export const custody_observations = table(
  "custody_observations",
  {
    id: text("id").primaryKey(),
    did: text("did").notNull(),
    directory: text("directory").notNull(),
    value: text("value").notNull(),
  },
  (t) => [unique("custody_observations_did_id").on(t.did, t.id)],
);
export const custody_history = table(
  "custody_history",
  {
    id: text("id").primaryKey(),
    did: text("did").notNull(),
    cid: text("cid").notNull(),
    kind: text("kind").notNull(),
    supporting_observation_id: text("supporting_observation_id").references(
      () => custody_observations.id,
    ),
    operation_id: text("operation_id"),
    provenance: text("provenance").notNull(),
    at: text("at").notNull(),
  },
  (t) => [
    index("custody_history_did").on(t.did),
    unique("custody_history_did_id").on(t.did, t.id),
  ],
);
export const authority_operations = table(
  "authority_operations",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    request_digest: text("request_digest").notNull(),
    state: text("state").notNull(),
    worker_id: text("worker_id"),
    attempt_id: text("attempt_id"),
    fence: count("fence").notNull(),
    attempt_count: count("attempt_count").notNull(),
    lease_expires_at: count("lease_expires_at"),
    pending: boolean("pending").notNull(),
    phase: text("phase").notNull(),
    expected_state: text("expected_state"),
    last_error_code: text("last_error_code"),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [index("authority_operation_lease").on(t.state, t.lease_expires_at)],
);
export const operation_admissions = table(
  "operation_admissions",
  {
    resource: text("resource").primaryKey(),
    operation_id: text("operation_id")
      .notNull()
      .references(() => authority_operations.id),
  },
  (t) => [index("operation_admission_id").on(t.operation_id)],
);
export const external_operation_attempts = table(
  "external_operation_attempts",
  {
    id: text("id").primaryKey(),
    operation_id: text("operation_id")
      .notNull()
      .references(() => authority_operations.id),
    step: text("step").notNull(),
    execution_attempt_id: text("execution_attempt_id").notNull(),
    worker_id: text("worker_id").notNull(),
    fence: count("fence").notNull(),
    target: text("target").notNull(),
    method: text("method").notNull(),
    intent_digest: text("intent_digest").notNull(),
    state: text("state").notNull(),
    result: text("result"),
    recovery: text("recovery"),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [
    index("external_operation_step").on(t.operation_id, t.step, t.created_at),
  ],
);
export const mail_outbox = table(
  "mail_outbox",
  {
    id: text("id").primaryKey(),
    recipient: text("recipient").notNull(),
    purpose: text("purpose").notNull(),
    code: text("code"),
    subject: text("subject"),
    text: text("text"),
    html: text("html"),
    from_name: text("from_name"),
    message_kind: text("message_kind").notNull(),
    proof_token: text("proof_token"),
    state: text("state").notNull(),
    last_error_code: text("last_error_code"),
    created_at: count("created_at").notNull(),
    expires_at: count("expires_at").notNull(),
    attempt_count: count("attempt_count").notNull(),
    next_attempt_at: count("next_attempt_at").notNull(),
    delivered_at: count("delivered_at"),
    claim_owner: text("claim_owner"),
    claim_attempt: text("claim_attempt"),
    claim_version: count("claim_version").notNull().default(0),
    lease_expires_at: count("lease_expires_at"),
    delivery_uncertain: boolean("delivery_uncertain").notNull().default(false),
  },
  (t) => [
    index("mail_outbox_retry_idx").on(t.state, t.next_attempt_at, t.expires_at),
    index("mail_outbox_supersede_idx").on(
      t.recipient,
      t.purpose,
      t.state,
      t.created_at,
    ),
    check(
      "mail_message_kind",
      sql`${t.message_kind} IN ('otp','proof','admin')`,
    ),
    check(
      "mail_attempts",
      sql`${t.attempt_count} >= 0 AND ((${t.purpose} = 'pds-health' AND ${t.message_kind} = 'admin') OR ${t.attempt_count} <= 3)`,
    ),
    check(
      "mail_state",
      sql`${t.state} IN ('queued','sending','delivered','failed','expired')`,
    ),
    check(
      "mail_claim",
      sql`(${t.state}='sending' AND ${t.claim_owner} IS NOT NULL AND ${t.claim_attempt} IS NOT NULL AND ${t.lease_expires_at} IS NOT NULL) OR (${t.state}!='sending' AND ${t.claim_owner} IS NULL AND ${t.claim_attempt} IS NULL AND ${t.lease_expires_at} IS NULL)`,
    ),
    check("mail_expiry", sql`${t.expires_at}>${t.created_at}`),
    check(
      "mail_delivery",
      sql`(${t.state}='delivered' AND ${t.delivered_at} IS NOT NULL AND ${t.code} IS NULL) OR (${t.state}!='delivered' AND ${t.delivered_at} IS NULL)`,
    ),
  ],
);

export const pds_hosts = table(
  "pds_hosts",
  {
    id: text("id").primaryKey(),
    revision: count("revision").notNull(),
    configured_order: count("configured_order").notNull(),
    association: text("association").notNull(),
    lifecycle: text("lifecycle").notNull(),
    lifecycle_version: count("lifecycle_version").notNull().default(0),
    active_revision: count("active_revision"),
    staged_revision: count("staged_revision"),
    onboarding_mode: text("onboarding_mode").notNull().default("empty-stock"),
    import_state: text("import_state").notNull().default("none"),
  },
  (t) => [
    check(
      "pds_host_onboarding_mode",
      sql`${t.onboarding_mode} IN ('empty-stock', 'existing-stock')`,
    ),
    check(
      "pds_host_import_state",
      sql`${t.import_state} IN ('none', 'pending', 'complete')`,
    ),
    check(
      "pds_host_import_requires_existing_stock",
      sql`${t.onboarding_mode} = 'existing-stock' OR ${t.import_state} = 'none'`,
    ),
  ],
);
export const pds_host_revisions = table(
  "pds_host_revisions",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    service_did: text("service_did").notNull(),
    public_url: text("public_url").notNull(),
    internal_url: text("internal_url").notNull(),
    staged_incoming_migration: boolean("staged_incoming_migration")
      .notNull()
      .default(false),
    configured_order: count("configured_order").notNull(),
  },
  (t) => [primaryKey({ columns: [t.host_id, t.revision] })],
);
export const pds_host_stage_requests = table(
  "pds_host_stage_requests",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    idempotency_key: text("idempotency_key").notNull(),
    request: text("request").notNull(),
    revision: count("revision").notNull(),
  },
  (t) => [primaryKey({ columns: [t.host_id, t.idempotency_key] })],
);

export const pds_host_credentials = table(
  "pds_host_credentials",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    key_id: text("key_id").notNull(),
    nonce: text("nonce").notNull(),
    ciphertext: text("ciphertext").notNull(),
    tag: text("tag").notNull(),
    inbound_digest: text("inbound_digest").notNull(),
    inbound_revoked_at: count("inbound_revoked_at"),
  },
  (t) => [primaryKey({ columns: [t.host_id, t.revision] })],
);
export const pds_host_credential_requests = table(
  "pds_host_credential_requests",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    idempotency_key: text("idempotency_key").notNull(),
    key_id: text("key_id").notNull(),
    digest: text("digest").notNull(),
    revision: count("revision").notNull(),
  },
  (t) => [primaryKey({ columns: [t.host_id, t.idempotency_key] })],
);

export const pds_host_checks = table("pds_host_checks", {
  host_id: text("host_id")
    .primaryKey()
    .references(() => pds_hosts.id),
  attempt_id: text("attempt_id"),
  generation: count("generation").notNull(),
  attempt_revision: count("attempt_revision"),
  expires_at: count("expires_at"),
  started_at: count("started_at"),
  last_revision: count("last_revision"),
  last_receipt_id: text("last_receipt_id"),
  manifest_fingerprint: text("manifest_fingerprint"),
  verifier_version: count("verifier_version"),
  verifier_policy_fingerprint: text("verifier_policy_fingerprint"),
  verifier_policy_generation: count("verifier_policy_generation"),
  completed_at: count("completed_at"),
  receipt_expires_at: count("receipt_expires_at"),
  observed_at: count("observed_at"),
  public_did_ok: boolean("public_did_ok"),
  internal_did_ok: boolean("internal_did_ok"),
  public_metadata_ok: boolean("public_metadata_ok"),
  internal_metadata_ok: boolean("internal_metadata_ok"),
  admin_attempted: boolean("admin_attempted"),
  admin_ok: boolean("admin_ok"),
  reason: text("reason"),
});

export const pds_host_manifests = table(
  "pds_host_manifests",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    manifest: text("manifest").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [primaryKey({ columns: [t.host_id, t.revision] })],
);

export const pds_host_verifier_policies = table("pds_host_verifier_policies", {
  host_id: text("host_id")
    .primaryKey()
    .references(() => pds_hosts.id),
  revision: count("revision").notNull(),
  generation: count("generation").notNull(),
  fingerprint: text("fingerprint").notNull(),
});

export const pds_host_enrollment_events = table(
  "pds_host_enrollment_events",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    kind: text("kind").notNull(),
    principal_class: text("principal_class").notNull(),
    idempotency_key: text("idempotency_key").notNull(),
    request: text("request").notNull(),
    receipt_id: text("receipt_id").notNull(),
    attestation_id: text("attestation_id").notNull(),
    generation: count("generation").notNull(),
    policy_generation: count("policy_generation").notNull(),
    manifest_fingerprint: text("manifest_fingerprint").notNull(),
    receipt_snapshot: text("receipt_snapshot").notNull(),
    expires_at: count("expires_at").notNull(),
    created_at: count("created_at").notNull(),
    result: text("result").notNull(),
  },
  (t) => [
    uniqueIndex("pds_host_enrollment_idempotency").on(
      t.host_id,
      t.kind,
      t.idempotency_key,
    ),
  ],
);

export const pds_host_imports = table(
  "pds_host_imports",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    export_digest: text("export_digest").notNull(),
    expected_count: count("expected_count").notNull(),
    imported_count: count("imported_count").notNull().default(0),
    trust_unconfirmed_emails: boolean("trust_unconfirmed_emails")
      .notNull()
      .default(false),
    state: text("state").notNull(),
    command_key: text("command_key").notNull(),
    request: text("request").notNull(),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
    completed_at: count("completed_at"),
  },
  (t) => [
    uniqueIndex("pds_host_import_command").on(t.host_id, t.command_key),
    uniqueIndex("pds_host_import_open")
      .on(t.host_id)
      .where(sql`${t.state} = 'open'`),
    foreignKey({
      name: "pds_host_imports_revision_fk",
      columns: [t.host_id, t.revision],
      foreignColumns: [pds_host_revisions.host_id, pds_host_revisions.revision],
    }),
    check("pds_host_import_digest", sql`length(${t.export_digest}) = 64`),
    check("pds_host_import_expected_count", sql`${t.expected_count} >= 0`),
    check(
      "pds_host_import_imported_count",
      sql`${t.imported_count} >= 0 AND ${t.imported_count} <= ${t.expected_count}`,
    ),
    check(
      "pds_host_import_state_check",
      sql`${t.state} IN ('open', 'completed', 'cancelled')`,
    ),
  ],
);

export const pds_host_import_items = table(
  "pds_host_import_items",
  {
    import_id: text("import_id")
      .notNull()
      .references(() => pds_host_imports.id),
    did: text("did").notNull(),
    handle: text("handle").notNull(),
    email: text("email").notNull(),
    email_confirmed: boolean("email_confirmed").notNull(),
    browser_bound: boolean("browser_bound").notNull(),
    account_status: text("account_status").notNull(),
    outcome: text("outcome").notNull(),
    error_code: text("error_code"),
    payload_digest: text("payload_digest").notNull(),
    created_at: count("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.import_id, t.did] }),
    index("pds_host_import_items_outcome").on(t.import_id, t.outcome),
    check(
      "pds_host_import_item_account_status",
      sql`${t.account_status} IN ('active', 'deactivated')`,
    ),
    check(
      "pds_host_import_item_outcome",
      sql`${t.outcome} IN ('imported', 'conflict', 'invalid')`,
    ),
    check("pds_host_import_item_digest", sql`length(${t.payload_digest}) = 64`),
  ],
);

/** One PLC key rotation per existing-stock host. The PDS's rotation key is
 * sealed under the registry keyring and present only while the state is open. */
export const pds_host_key_rotations = table(
  "pds_host_key_rotations",
  {
    host_id: text("host_id")
      .primaryKey()
      .references(() => pds_hosts.id),
    state: text("state").notNull(),
    key_version: count("key_version").notNull(),
    public_key: text("public_key"),
    key_id: text("key_id"),
    nonce: text("nonce"),
    ciphertext: text("ciphertext"),
    tag: text("tag"),
    updated_by_did: text("updated_by_did"),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
    completed_at: count("completed_at"),
  },
  (t) => [
    check(
      "pds_host_key_rotation_state",
      sql`${t.state} IN ('open', 'complete', 'discarded')`,
    ),
    check(
      "pds_host_key_rotation_sealed",
      sql`(${t.key_id} IS NULL AND ${t.nonce} IS NULL AND ${t.ciphertext} IS NULL AND ${t.tag} IS NULL) OR (${t.state} = 'open' AND ${t.key_id} IS NOT NULL AND ${t.nonce} IS NOT NULL AND ${t.ciphertext} IS NOT NULL AND ${t.tag} IS NOT NULL)`,
    ),
  ],
);

export const pds_host_key_rotation_items = table(
  "pds_host_key_rotation_items",
  {
    host_id: text("host_id")
      .notNull()
      .references(() => pds_host_key_rotations.host_id),
    did: text("did").notNull(),
    state: text("state").notNull(),
    reason: text("reason"),
    signed_cid: text("signed_cid"),
    attempts: count("attempts").notNull(),
    next_attempt_at: count("next_attempt_at").notNull(),
    last_error: text("last_error"),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.host_id, t.did] }),
    index("pds_host_key_rotation_items_due").on(
      t.host_id,
      t.state,
      t.next_attempt_at,
    ),
    check(
      "pds_host_key_rotation_item_state",
      sql`${t.state} IN ('pending', 'verified', 'excluded', 'blocked')`,
    ),
  ],
);

export const pds_host_health = table("pds_host_health", {
  host_id: text("host_id")
    .primaryKey()
    .references(() => pds_hosts.id),
  revision: count("revision").notNull(),
  generation: count("generation").notNull(),
  claim_id: text("claim_id"),
  claim_expires_at: count("claim_expires_at"),
  claim_started_at: count("claim_started_at"),
  next_sample_at: count("next_sample_at"),
  policy_generation: count("policy_generation").notNull(),
  policy_fingerprint: text("policy_fingerprint").notNull(),
  observed_at: count("observed_at"),
  monitor_observed_at: count("monitor_observed_at"),
  completed_at: count("completed_at"),
  public_ok: boolean("public_ok"),
  internal_ok: boolean("internal_ok"),
  failures: count("failures").notNull(),
  successes: count("successes").notNull(),
  state: text("state").notNull(),
  spaces_migration: text("spaces_migration"),
});

export const pds_health_incidents = table(
  "pds_health_incidents",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    generation: count("generation").notNull(),
    cause: text("cause").notNull(),
    opened_at: count("opened_at").notNull(),
    closed_at: count("closed_at"),
    state: text("state").notNull(),
  },
  (t) => [
    uniqueIndex("pds_health_incident_generation").on(t.host_id, t.generation),
    uniqueIndex("pds_health_open_incident")
      .on(t.host_id)
      .where(sql`${t.state} = 'open'`),
  ],
);
export const pds_health_notices = table(
  "pds_health_notices",
  {
    id: text("id").primaryKey(),
    incident_id: text("incident_id")
      .notNull()
      .references(() => pds_health_incidents.id),
    phase: text("phase").notNull(),
    role: text("role").notNull(),
    recipient: text("recipient"),
    outbox_id: text("outbox_id"),
    created_at: count("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("pds_health_notice_role").on(t.incident_id, t.phase, t.role),
  ],
);

export const pds_health_sweep = table("pds_health_sweep", {
  id: integer("id").primaryKey(),
  generation: count("generation").notNull(),
  claim_id: text("claim_id"),
  lease_expires_at: count("lease_expires_at"),
  last_clock: count("last_clock").notNull(),
  cursor: text("cursor").notNull(),
});

export const pds_host_lifecycle_events = table(
  "pds_host_lifecycle_events",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    command_key: text("command_key").notNull(),
    request: text("request").notNull(),
    result: text("result").notNull(),
    created_at: count("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("pds_host_lifecycle_command").on(t.host_id, t.command_key),
  ],
);

export const pds_host_retention_releases = table(
  "pds_host_retention_releases",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    command_key: text("command_key").notNull(),
    request: text("request").notNull(),
    retained_sources: count("retained_sources").notNull(),
    reserved_keys: count("reserved_keys").notNull(),
    deleted_accounts: count("deleted_accounts").notNull(),
    digest: text("digest").notNull(),
    created_at: count("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("pds_host_retention_release_command").on(
      t.host_id,
      t.command_key,
    ),
  ],
);

export const pds_host_drains = table(
  "pds_host_drains",
  {
    id: text("id").primaryKey(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    target_host_id: text("target_host_id").references(() => pds_hosts.id),
    state: text("state").notNull(),
    version: count("version").notNull(),
    command_key: text("command_key").notNull(),
    request: text("request").notNull(),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
    ended_at: count("ended_at"),
  },
  (t) => [
    uniqueIndex("pds_host_drain_command").on(t.host_id, t.command_key),
    uniqueIndex("pds_host_drain_active")
      .on(t.host_id)
      .where(sql`${t.state} = 'active'`),
  ],
);

export const pds_host_drain_items = table(
  "pds_host_drain_items",
  {
    drain_id: text("drain_id")
      .notNull()
      .references(() => pds_host_drains.id),
    did: text("did").notNull(),
    state: text("state").notNull(),
    transfer_id: text("transfer_id"),
    last_error_code: text("last_error_code"),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.drain_id, t.did] }),
    uniqueIndex("pds_host_drain_transfer")
      .on(t.transfer_id)
      .where(sql`${t.transfer_id} IS NOT NULL`),
  ],
);

export const pds_placement_reservations = table(
  "pds_placement_reservations",
  {
    id: text("id").primaryKey(),
    operation_id: text("operation_id").notNull(),
    purpose: text("purpose").notNull(),
    intent: text("intent").notNull(),
    requested_host_id: text("requested_host_id"),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    revision: count("revision").notNull(),
    target: text("target").notNull(),
    public_target: text("public_target").notNull(),
    target_steps: text("target_steps").notNull(),
    state: text("state").notNull(),
    dispatch_input: text("dispatch_input"),
    first_attempt_id: text("first_attempt_id"),
    created_at: count("created_at").notNull(),
  },
  (t) => [uniqueIndex("pds_placement_operation").on(t.operation_id)],
);

export const active_did_transfers = table("active_did_transfers", {
  did: text("did").primaryKey(),
  operation_id: text("operation_id").notNull(),
  transfer_kind: text("transfer_kind").notNull(),
});

// Historical projection for settled public departures (cooperative PLC signing
// and user-key-signed departures) with admin.getAccountInfo deactivation proof.
// The generation is not a reference to the account's current placement.
export const account_departures = table(
  "account_departures",
  {
    did: text("did")
      .notNull()
      .references(() => accounts.did),
    hosting_generation: count("hosting_generation").notNull(),
    custody_kind: text("custody_kind")
      .notNull()
      .default("cooperative-plc-sign"),
    signer_key: text("signer_key"),
    source_host_id: text("source_host_id").notNull(),
    source_saved_revision: count("source_saved_revision").notNull(),
    source_effective_revision: count("source_effective_revision").notNull(),
    source_service_did: text("source_service_did").notNull(),
    source_plc_endpoint: text("source_plc_endpoint").notNull(),
    inactive_request_origin: text("inactive_request_origin").notNull(),
    verifier_policy_generation: count("verifier_policy_generation").notNull(),
    verifier_policy_fingerprint: text("verifier_policy_fingerprint").notNull(),
    inactive_deactivated_at: text("inactive_deactivated_at").notNull(),
    placement_anchor_cid: text("placement_anchor_cid").notNull(),
    predecessor_cid: text("predecessor_cid").notNull(),
    move_cid: text("move_cid").notNull(),
    registration_operation_id: text("registration_operation_id")
      .notNull()
      .references(() => authority_operations.id),
    signing_operation_id: text("signing_operation_id").references(
      () => authority_operations.id,
    ),
    settlement_operation_id: text("settlement_operation_id")
      .notNull()
      .references(() => authority_operations.id),
    signing_event_id: text("signing_event_id"),
    pre_sign_observation_id: text("pre_sign_observation_id"),
    observation_id: text("observation_id").notNull(),
    head_before_cid: text("head_before_cid").notNull(),
    head_after_cid: text("head_after_cid").notNull(),
    before_read_at_ms: count("before_read_at_ms").notNull(),
    inactive_read_at_ms: count("inactive_read_at_ms").notNull(),
    after_read_at_ms: count("after_read_at_ms").notNull(),
    settlement_attempt_id: text("settlement_attempt_id").notNull(),
    settlement_fence: count("settlement_fence").notNull(),
    cutoff_at_ms: count("cutoff_at_ms").notNull(),
    proof_version: count("proof_version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.hosting_generation] }),
    index("account_departures_source_host").on(t.source_host_id),
    foreignKey({
      name: "departure_source_saved_revision_fk",
      columns: [t.source_host_id, t.source_saved_revision],
      foreignColumns: [pds_host_revisions.host_id, pds_host_revisions.revision],
    }),
    foreignKey({
      name: "departure_source_effective_revision_fk",
      columns: [t.source_host_id, t.source_effective_revision],
      foreignColumns: [pds_host_revisions.host_id, pds_host_revisions.revision],
    }),
    foreignKey({
      name: "departure_placement_anchor_cid_fk",
      columns: [t.did, t.placement_anchor_cid],
      foreignColumns: [custody_operations.did, custody_operations.cid],
    }),
    foreignKey({
      name: "departure_predecessor_cid_fk",
      columns: [t.did, t.predecessor_cid],
      foreignColumns: [custody_operations.did, custody_operations.cid],
    }),
    foreignKey({
      name: "departure_move_cid_fk",
      columns: [t.did, t.move_cid],
      foreignColumns: [custody_operations.did, custody_operations.cid],
    }),
    foreignKey({
      name: "departure_signing_event_id_fk",
      columns: [t.did, t.signing_event_id],
      foreignColumns: [custody_history.did, custody_history.id],
    }),
    foreignKey({
      name: "departure_pre_sign_observation_id_fk",
      columns: [t.did, t.pre_sign_observation_id],
      foreignColumns: [custody_observations.did, custody_observations.id],
    }),
    foreignKey({
      name: "departure_observation_id_fk",
      columns: [t.did, t.observation_id],
      foreignColumns: [custody_observations.did, custody_observations.id],
    }),
    check(
      "departure_custody_kind",
      sql`${t.custody_kind} IN ('cooperative-plc-sign', 'user-key-signed')`,
    ),
    check(
      "departure_custody_provenance",
      sql`(${t.custody_kind} = 'cooperative-plc-sign' AND ${t.signing_operation_id} IS NOT NULL AND ${t.signing_event_id} IS NOT NULL AND ${t.pre_sign_observation_id} IS NOT NULL AND ${t.signer_key} IS NULL) OR (${t.custody_kind} = 'user-key-signed' AND ${t.signing_operation_id} IS NULL AND ${t.signing_event_id} IS NULL AND ${t.pre_sign_observation_id} IS NULL AND ${t.signer_key} IS NOT NULL AND ${t.signer_key} <> '')`,
    ),
    check(
      "departure_hosting_generation",
      sql`typeof(${t.hosting_generation}) = 'integer' and ${t.hosting_generation} between 1 and 9007199254740991`,
    ),
    check(
      "departure_verifier_policy_generation",
      sql`typeof(${t.verifier_policy_generation}) = 'integer' and ${t.verifier_policy_generation} between 1 and 9007199254740991`,
    ),
    check(
      "departure_settlement_fence",
      sql`typeof(${t.settlement_fence}) = 'integer' and ${t.settlement_fence} between 1 and 9007199254740991`,
    ),
    check(
      "departure_proof_version",
      sql`typeof(${t.proof_version}) = 'integer' and ${t.proof_version} between 1 and 9007199254740991`,
    ),
    check(
      "departure_sample_order",
      sql`typeof(${t.before_read_at_ms}) = 'integer' and typeof(${t.inactive_read_at_ms}) = 'integer' and typeof(${t.after_read_at_ms}) = 'integer' and typeof(${t.cutoff_at_ms}) = 'integer' and 0 <= ${t.before_read_at_ms} and ${t.before_read_at_ms} <= ${t.inactive_read_at_ms} and ${t.inactive_read_at_ms} <= ${t.after_read_at_ms} and ${t.after_read_at_ms} <= ${t.cutoff_at_ms} and ${t.cutoff_at_ms} <= 9007199254740991`,
    ),
  ],
);

// Persisted D-8 departure hold for an account whose observed departure signal
// did not qualify for local settlement. Excluded from host drains and blocks
// host retirement as a placement reference until an operator reconciles it.
export const account_departure_holds = table(
  "account_departure_holds",
  {
    did: text("did")
      .notNull()
      .references(() => accounts.did),
    hosting_generation: count("hosting_generation").notNull(),
    source_host_id: text("source_host_id").notNull(),
    source_revision: count("source_revision").notNull(),
    operation_id: text("operation_id")
      .notNull()
      .references(() => authority_operations.id),
    reason: text("reason").notNull(),
    observed_head_cid: text("observed_head_cid"),
    created_at_ms: count("created_at_ms").notNull(),
    updated_at_ms: count("updated_at_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.hosting_generation] }),
    index("account_departure_holds_source_host").on(t.source_host_id),
    foreignKey({
      name: "departure_hold_source_revision_fk",
      columns: [t.source_host_id, t.source_revision],
      foreignColumns: [pds_host_revisions.host_id, pds_host_revisions.revision],
    }),
    check(
      "departure_hold_hosting_generation",
      sql`typeof(${t.hosting_generation}) = 'integer' and ${t.hosting_generation} between 1 and 9007199254740991`,
    ),
    check(
      "departure_hold_timestamps",
      sql`typeof(${t.created_at_ms}) = 'integer' and typeof(${t.updated_at_ms}) = 'integer' and 0 <= ${t.created_at_ms} and ${t.created_at_ms} <= ${t.updated_at_ms} and ${t.updated_at_ms} <= 9007199254740991`,
    ),
  ],
);

export const admins = table("admins", {
  did: text("did").primaryKey(),
  added_by_did: text("added_by_did"),
  created_at: count("created_at").notNull(),
});

export const admin_seed_state = table(
  "admin_seed_state",
  {
    id: integer("id").primaryKey(),
    seed_did: text("seed_did").notNull(),
    seeded_at: count("seeded_at").notNull(),
  },
  (t) => [check("admin_seed_state_singleton", sql`${t.id} = 1`)],
);

export const admin_sessions = table(
  "admin_sessions",
  {
    id: text("id").primaryKey(),
    did: text("did").notNull(),
    handle: text("handle"),
    csrf: text("csrf").notNull(),
    created_at: count("created_at").notNull(),
    expires_at: count("expires_at").notNull(),
  },
  (t) => [index("admin_sessions_did").on(t.did)],
);

export const admin_oauth_store = table(
  "admin_oauth_store",
  {
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    expires_at: count("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.key] }),
    check("admin_oauth_store_kind", sql`${t.kind} IN ('state','session')`),
  ],
);

/** A named set of operators. A group binds its members to its PDS hosts. */
export const operator_groups = table(
  "operator_groups",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    created_by_did: text("created_by_did"),
    created_at: count("created_at").notNull(),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [uniqueIndex("operator_groups_name_ci").on(sql`lower(${t.name})`)],
);

export const operator_group_members = table(
  "operator_group_members",
  {
    group_id: text("group_id")
      .notNull()
      .references(() => operator_groups.id, { onDelete: "cascade" }),
    did: text("did").notNull(),
    added_by_did: text("added_by_did"),
    created_at: count("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.group_id, t.did] }),
    index("operator_group_members_did").on(t.did),
  ],
);

export const operator_group_pds_grants = table(
  "operator_group_pds_grants",
  {
    group_id: text("group_id")
      .notNull()
      .references(() => operator_groups.id, { onDelete: "cascade" }),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    granted_by_did: text("granted_by_did"),
    created_at: count("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.group_id, t.host_id] })],
);

// `group_id` has no foreign key: a deleted group leaves its revoked keys as
// history, and a cleared id would read as the key of a fleet administrator.
export const delegated_admin_keys = table(
  "delegated_admin_keys",
  {
    id: text("id").primaryKey(),
    label: text("label").notNull(),
    host_id: text("host_id")
      .notNull()
      .references(() => pds_hosts.id),
    group_id: text("group_id"),
    created_by_did: text("created_by_did"),
    audience_did: text("audience_did"),
    capabilities: text("capabilities").notNull(),
    secret_hash: text("secret_hash"),
    created_at: count("created_at").notNull(),
    expires_at: count("expires_at").notNull(),
    last_used_at: count("last_used_at"),
    revoked_at: count("revoked_at"),
    revoked_by_did: text("revoked_by_did"),
  },
  (t) => [
    index("delegated_admin_keys_host").on(t.host_id),
    check(
      "delegated_admin_keys_kind",
      sql`(${t.secret_hash} IS NULL) <> (${t.audience_did} IS NULL)`,
    ),
  ],
);

export const trusted_clients = table("trusted_clients", {
  client_id: text("client_id").primaryKey(),
  added_by_did: text("added_by_did"),
  created_at: count("created_at").notNull(),
});

export const runtime_settings = table("runtime_settings", {
  key: text("key").primaryKey(),
  value_json: text("value_json").notNull(),
  updated_by_did: text("updated_by_did"),
  updated_at: count("updated_at").notNull(),
});

// The Resend webhook signing secret, sealed under the registry keyring so a
// keyring rotation can re-wrap it like any other stored credential.
export const resend_webhook_settings = table(
  "resend_webhook_settings",
  {
    id: text("id").primaryKey(),
    enabled: boolean("enabled").notNull(),
    key_id: text("key_id").notNull(),
    nonce: text("nonce").notNull(),
    ciphertext: text("ciphertext").notNull(),
    tag: text("tag").notNull(),
    updated_by_did: text("updated_by_did"),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [check("resend_webhook_settings_singleton", sql`${t.id} = 'default'`)],
);

export const spaces_kem_migrations = table(
  "spaces_kem_migrations",
  {
    did: text("did")
      .primaryKey()
      .references(() => accounts.did),
    pds_id: text("pds_id").notNull(),
    state: text("state").notNull(),
    priority: count("priority").notNull().default(0),
    attempts: count("attempts").notNull().default(0),
    next_attempt_at: count("next_attempt_at"),
    lease_owner: text("lease_owner"),
    lease_expires_at: count("lease_expires_at"),
    last_error: text("last_error"),
    unpublishable_reason: text("unpublishable_reason"),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [
    index("spaces_kem_migrations_due").on(
      t.state,
      t.priority,
      t.next_attempt_at,
    ),
    index("spaces_kem_migrations_host").on(t.pds_id, t.state),
    check(
      "spaces_kem_migrations_state",
      sql`${t.state} IN ('pending', 'published', 'unpublishable', 'parked')`,
    ),
    check("spaces_kem_migrations_priority", sql`${t.priority} IN (0, 1)`),
  ],
);

export const spaces_kem_migration_state = table(
  "spaces_kem_migration_state",
  {
    id: integer("id").primaryKey(),
    publish_start_at: count("publish_start_at"),
    next_publish_at: count("next_publish_at"),
    backoff_until: count("backoff_until"),
    backoff_ms: count("backoff_ms").notNull().default(0),
    updated_at: count("updated_at").notNull(),
  },
  (t) => [check("spaces_kem_migration_state_singleton", sql`${t.id} = 1`)],
);

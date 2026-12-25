CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"accountId" text NOT NULL,
	"providerId" text NOT NULL,
	"userId" text NOT NULL,
	"accessToken" text,
	"refreshToken" text,
	"idToken" text,
	"accessTokenExpiresAt" bigint,
	"refreshTokenExpiresAt" bigint,
	"scope" text,
	"password" text,
	"createdAt" bigint NOT NULL,
	"updatedAt" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_bindings" (
	"did" text PRIMARY KEY,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_departure_holds" (
	"did" text,
	"hosting_generation" bigint,
	"source_host_id" text NOT NULL,
	"source_revision" bigint NOT NULL,
	"operation_id" text NOT NULL,
	"reason" text NOT NULL,
	"observed_head_cid" text,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL,
	CONSTRAINT "account_departure_holds_pkey" PRIMARY KEY("did","hosting_generation"),
	CONSTRAINT "departure_hold_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_hold_timestamps" CHECK (0 <= "created_at_ms" and "created_at_ms" <= "updated_at_ms" and "updated_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "account_departures" (
	"did" text,
	"hosting_generation" bigint,
	"custody_kind" text DEFAULT 'cooperative-plc-sign' NOT NULL,
	"signer_key" text,
	"source_host_id" text NOT NULL,
	"source_saved_revision" bigint NOT NULL,
	"source_effective_revision" bigint NOT NULL,
	"source_service_did" text NOT NULL,
	"source_plc_endpoint" text NOT NULL,
	"inactive_request_origin" text NOT NULL,
	"verifier_policy_generation" bigint NOT NULL,
	"verifier_policy_fingerprint" text NOT NULL,
	"inactive_deactivated_at" text NOT NULL,
	"placement_anchor_cid" text NOT NULL,
	"predecessor_cid" text NOT NULL,
	"move_cid" text NOT NULL,
	"registration_operation_id" text NOT NULL,
	"signing_operation_id" text,
	"settlement_operation_id" text NOT NULL,
	"signing_event_id" text,
	"pre_sign_observation_id" text,
	"observation_id" text NOT NULL,
	"head_before_cid" text NOT NULL,
	"head_after_cid" text NOT NULL,
	"before_read_at_ms" bigint NOT NULL,
	"inactive_read_at_ms" bigint NOT NULL,
	"after_read_at_ms" bigint NOT NULL,
	"settlement_attempt_id" text NOT NULL,
	"settlement_fence" bigint NOT NULL,
	"cutoff_at_ms" bigint NOT NULL,
	"proof_version" bigint NOT NULL,
	CONSTRAINT "account_departures_pkey" PRIMARY KEY("did","hosting_generation"),
	CONSTRAINT "departure_custody_kind" CHECK ("custody_kind" IN ('cooperative-plc-sign', 'user-key-signed')),
	CONSTRAINT "departure_custody_provenance" CHECK (("custody_kind" = 'cooperative-plc-sign' AND "signing_operation_id" IS NOT NULL AND "signing_event_id" IS NOT NULL AND "pre_sign_observation_id" IS NOT NULL AND "signer_key" IS NULL) OR ("custody_kind" = 'user-key-signed' AND "signing_operation_id" IS NULL AND "signing_event_id" IS NULL AND "pre_sign_observation_id" IS NULL AND "signer_key" IS NOT NULL AND "signer_key" <> '')),
	CONSTRAINT "departure_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_verifier_policy_generation" CHECK ("verifier_policy_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_settlement_fence" CHECK ("settlement_fence" between 1 and 9007199254740991),
	CONSTRAINT "departure_proof_version" CHECK ("proof_version" between 1 and 9007199254740991),
	CONSTRAINT "departure_sample_order" CHECK (0 <= "before_read_at_ms" and "before_read_at_ms" <= "inactive_read_at_ms" and "inactive_read_at_ms" <= "after_read_at_ms" and "after_read_at_ms" <= "cutoff_at_ms" and "cutoff_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"did" text PRIMARY KEY,
	"email" text NOT NULL,
	"handle" text NOT NULL,
	"pds_id" text NOT NULL,
	"status" text NOT NULL,
	"data" text NOT NULL,
	"sequence" bigint NOT NULL UNIQUE,
	"hosting_generation" bigint DEFAULT 1 NOT NULL,
	"takedown_ref" text,
	"takedown_sync_pending" boolean DEFAULT false NOT NULL,
	CONSTRAINT "accounts_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "active_did_transfers" (
	"did" text PRIMARY KEY,
	"operation_id" text NOT NULL,
	"transfer_kind" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_oauth_store" (
	"kind" text,
	"key" text,
	"value" text NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "admin_oauth_store_pkey" PRIMARY KEY("kind","key"),
	CONSTRAINT "admin_oauth_store_kind" CHECK ("kind" IN ('state','session'))
);
--> statement-breakpoint
CREATE TABLE "admin_seed_state" (
	"id" integer PRIMARY KEY,
	"seed_did" text NOT NULL,
	"seeded_at" bigint NOT NULL,
	CONSTRAINT "admin_seed_state_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "admin_sessions" (
	"id" text PRIMARY KEY,
	"did" text NOT NULL,
	"handle" text,
	"csrf" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admins" (
	"did" text PRIMARY KEY,
	"added_by_did" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "arrival_attempts" (
	"attempt_binding" text PRIMARY KEY,
	"ownership_operation_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"reason" text NOT NULL,
	"recorded_at" bigint NOT NULL,
	"fence" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "arrival_code" (
	"operation_id" text PRIMARY KEY,
	"code_hash" text NOT NULL,
	"generation" bigint NOT NULL,
	"issued_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "arrival_code_lifetime" CHECK ("expires_at" > "issued_at"),
	CONSTRAINT "arrival_code_ceiling" CHECK ("expires_at" <= "issued_at" + 86400000)
);
--> statement-breakpoint
CREATE TABLE "arrival_families" (
	"family_id" text PRIMARY KEY,
	"operation_id" text NOT NULL,
	"pds_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"revoked_at" bigint
);
--> statement-breakpoint
CREATE TABLE "arrival_replay" (
	"operation_id" text,
	"method" text,
	"did" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_issuer" text NOT NULL,
	"credential_jti" text NOT NULL,
	"request_digest" text NOT NULL,
	"generation" bigint NOT NULL,
	"accepted_at" bigint NOT NULL,
	CONSTRAINT "arrival_replay_pkey" PRIMARY KEY("operation_id","method"),
	CONSTRAINT "arrival_replay_digest" CHECK (length("request_digest") = 64)
);
--> statement-breakpoint
CREATE TABLE "arrival_reservations" (
	"operation_id" text PRIMARY KEY,
	"signing_key" text,
	"kem_key" text,
	"uncertain_reason" text,
	"uncertain_at" bigint,
	"recorded_at" bigint,
	CONSTRAINT "arrival_reservation_evidence" CHECK (("uncertain_reason" IS NULL AND "uncertain_at" IS NULL) OR ("uncertain_reason" IS NOT NULL AND "uncertain_at" IS NOT NULL)),
	CONSTRAINT "arrival_reservation_key" CHECK (("signing_key" IS NULL) OR "signing_key" LIKE 'did:key:z%'),
	CONSTRAINT "arrival_reservation_kem_key" CHECK (("kem_key" IS NULL) OR ("signing_key" IS NOT NULL AND "kem_key" LIKE 'did:key:z%'))
);
--> statement-breakpoint
CREATE TABLE "arrival_signed_operations" (
	"operation_id" text,
	"kind" text,
	"did" text NOT NULL,
	"cid" text NOT NULL,
	"operation" text NOT NULL,
	"kind_operation_cid" text NOT NULL,
	"recorded_at" bigint NOT NULL,
	CONSTRAINT "arrival_signed_operations_pkey" PRIMARY KEY("operation_id","kind"),
	CONSTRAINT "arrival_signed_kind" CHECK ("kind" IN ('handoff','destination-move')),
	CONSTRAINT "arrival_signed_did" CHECK ("did" LIKE 'did:%'),
	CONSTRAINT "arrival_signed_cid" CHECK ("cid" LIKE 'baf%')
);
--> statement-breakpoint
CREATE TABLE "arrivals" (
	"operation_id" text PRIMARY KEY,
	"did" text NOT NULL,
	"did_root" text,
	"claim_operation_id" text,
	"active" integer NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"handle" text NOT NULL,
	"pds_id" text NOT NULL,
	"pds_revision" bigint,
	"staged_incoming_migration" boolean DEFAULT false NOT NULL,
	"endpoint" text NOT NULL,
	"plc_endpoint" text,
	"source_plc_head" text NOT NULL,
	"source_endpoint" text,
	"canonical_handoff_cid" text,
	"source_predecessor" text NOT NULL,
	"source_facts" text NOT NULL,
	"approved_rotation_keys" text NOT NULL,
	"recovery_key" text,
	"version" bigint NOT NULL,
	"generation" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"cancelled_at" bigint,
	"provisioned_at" bigint,
	"deactivated_at" bigint,
	"bound_at" bigint,
	"activation_method" text,
	"activation_at" bigint,
	"activation_receipt_hash" text,
	"completed_at" bigint,
	CONSTRAINT "arrival_active" CHECK ("active" IN (0, 1)),
	CONSTRAINT "arrival_tuple" CHECK (("active" = 1 AND "claim_operation_id" IS NOT NULL AND "did_root" IS NOT NULL AND "did_root" = "did") OR ("active" = 1 AND "claim_operation_id" IS NULL AND "did_root" IS NULL) OR ("active" = 0 AND "did_root" IS NULL)),
	CONSTRAINT "arrival_cancel" CHECK (("cancelled_at" IS NULL) OR ("cancelled_at" IS NOT NULL AND "active" = 0)),
	CONSTRAINT "arrival_bound" CHECK (("bound_at" IS NULL) OR ("bound_at" IS NOT NULL AND "deactivated_at" IS NOT NULL)),
	CONSTRAINT "arrival_complete" CHECK (("completed_at" IS NULL) OR ("completed_at" IS NOT NULL AND "bound_at" IS NOT NULL AND "activation_method" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "authority_operations" (
	"id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"request_digest" text NOT NULL,
	"state" text NOT NULL,
	"worker_id" text,
	"attempt_id" text,
	"fence" bigint NOT NULL,
	"attempt_count" bigint NOT NULL,
	"lease_expires_at" bigint,
	"pending" boolean NOT NULL,
	"phase" text NOT NULL,
	"expected_state" text,
	"last_error_code" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "authority_phase" (
	"id" integer PRIMARY KEY,
	"phase" text NOT NULL,
	"generation" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "authority_phase_events" (
	"command_key" text PRIMARY KEY,
	"expected_generation" bigint NOT NULL,
	"phase" text NOT NULL,
	"generation" bigint NOT NULL,
	"principal_class" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backup_emails" (
	"email" text PRIMARY KEY,
	"did" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custody_history" (
	"id" text PRIMARY KEY,
	"did" text NOT NULL,
	"cid" text NOT NULL,
	"kind" text NOT NULL,
	"supporting_observation_id" text,
	"operation_id" text,
	"provenance" text NOT NULL,
	"at" text NOT NULL,
	CONSTRAINT "custody_history_did_id" UNIQUE("did","id")
);
--> statement-breakpoint
CREATE TABLE "custody_observations" (
	"id" text PRIMARY KEY,
	"did" text NOT NULL,
	"directory" text NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "custody_observations_did_id" UNIQUE("did","id")
);
--> statement-breakpoint
CREATE TABLE "custody_operations" (
	"did" text,
	"cid" text,
	"operation" text NOT NULL,
	CONSTRAINT "custody_operations_pkey" PRIMARY KEY("did","cid")
);
--> statement-breakpoint
CREATE TABLE "delegated_admin_keys" (
	"id" text PRIMARY KEY,
	"label" text NOT NULL,
	"host_id" text NOT NULL,
	"group_id" text,
	"created_by_did" text,
	"audience_did" text,
	"capabilities" text NOT NULL,
	"secret_hash" text,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"last_used_at" bigint,
	"revoked_at" bigint,
	"revoked_by_did" text,
	CONSTRAINT "delegated_admin_keys_kind" CHECK (("secret_hash" IS NULL) <> ("audience_did" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "email_claims" (
	"email" text,
	"did" text,
	"purpose" text NOT NULL,
	CONSTRAINT "email_claims_pkey" PRIMARY KEY("email","did")
);
--> statement-breakpoint
CREATE TABLE "external_operation_attempts" (
	"id" text PRIMARY KEY,
	"operation_id" text NOT NULL,
	"step" text NOT NULL,
	"execution_attempt_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"fence" bigint NOT NULL,
	"target" text NOT NULL,
	"method" text NOT NULL,
	"intent_digest" text NOT NULL,
	"state" text NOT NULL,
	"result" text,
	"recovery" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "handle_claims" (
	"handle" text PRIMARY KEY,
	"did" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "key_value_state" (
	"namespace" text,
	"key" text,
	"value" text NOT NULL,
	CONSTRAINT "key_value_state_pkey" PRIMARY KEY("namespace","key")
);
--> statement-breakpoint
CREATE TABLE "mail_outbox" (
	"id" text PRIMARY KEY,
	"recipient" text NOT NULL,
	"purpose" text NOT NULL,
	"code" text,
	"subject" text,
	"text" text,
	"html" text,
	"from_name" text,
	"message_kind" text NOT NULL,
	"proof_token" text,
	"state" text NOT NULL,
	"last_error_code" text,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"attempt_count" bigint NOT NULL,
	"next_attempt_at" bigint NOT NULL,
	"delivered_at" bigint,
	"claim_owner" text,
	"claim_attempt" text,
	"claim_version" bigint DEFAULT 0 NOT NULL,
	"lease_expires_at" bigint,
	"delivery_uncertain" boolean DEFAULT false NOT NULL,
	CONSTRAINT "mail_message_kind" CHECK ("message_kind" IN ('otp','proof','admin')),
	CONSTRAINT "mail_attempts" CHECK ("attempt_count" >= 0 AND (("purpose" = 'pds-health' AND "message_kind" = 'admin') OR "attempt_count" <= 3)),
	CONSTRAINT "mail_state" CHECK ("state" IN ('queued','sending','delivered','failed','expired')),
	CONSTRAINT "mail_claim" CHECK (("state"='sending' AND "claim_owner" IS NOT NULL AND "claim_attempt" IS NOT NULL AND "lease_expires_at" IS NOT NULL) OR ("state"!='sending' AND "claim_owner" IS NULL AND "claim_attempt" IS NULL AND "lease_expires_at" IS NULL)),
	CONSTRAINT "mail_expiry" CHECK ("expires_at">"created_at"),
	CONSTRAINT "mail_delivery" CHECK (("state"='delivered' AND "delivered_at" IS NOT NULL AND "code" IS NULL) OR ("state"!='delivered' AND "delivered_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "migration_checkpoint" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "migration_checkpoint_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"workflow_id" text NOT NULL,
	"phase" text NOT NULL,
	"command_id" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_custody_inventory" (
	"did" text PRIMARY KEY,
	"value" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_reservations" (
	"workflow_id" text PRIMARY KEY,
	"did" text NOT NULL,
	"handle" text NOT NULL,
	"email" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"target_pds_id" text NOT NULL,
	"target_pds_url" text NOT NULL,
	"target_pds_revision" integer,
	"state" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "migration_reservation_state" CHECK ("state" IN ('reserved','placed','complete'))
);
--> statement-breakpoint
CREATE TABLE "migration_snapshot_manifest" (
	"workflow_id" text PRIMARY KEY,
	"manifest" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_workflow" (
	"id" text PRIMARY KEY,
	"did" text NOT NULL,
	"active_did" text UNIQUE,
	"authority_operation_id" text NOT NULL UNIQUE,
	"version" integer NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "migration_workflow_active_did" CHECK ("active_did" IS NULL OR "active_did" = "did")
);
--> statement-breakpoint
CREATE TABLE "operation_admissions" (
	"resource" text PRIMARY KEY,
	"operation_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operator_group_members" (
	"group_id" text,
	"did" text,
	"added_by_did" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "operator_group_members_pkey" PRIMARY KEY("group_id","did")
);
--> statement-breakpoint
CREATE TABLE "operator_group_pds_grants" (
	"group_id" text,
	"host_id" text,
	"granted_by_did" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "operator_group_pds_grants_pkey" PRIMARY KEY("group_id","host_id")
);
--> statement-breakpoint
CREATE TABLE "operator_groups" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"description" text,
	"created_by_did" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_health_incidents" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"generation" bigint NOT NULL,
	"cause" text NOT NULL,
	"opened_at" bigint NOT NULL,
	"closed_at" bigint,
	"state" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_health_notices" (
	"id" text PRIMARY KEY,
	"incident_id" text NOT NULL,
	"phase" text NOT NULL,
	"role" text NOT NULL,
	"recipient" text,
	"outbox_id" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_health_sweep" (
	"id" integer PRIMARY KEY,
	"generation" bigint NOT NULL,
	"claim_id" text,
	"lease_expires_at" bigint,
	"last_clock" bigint NOT NULL,
	"cursor" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_host_checks" (
	"host_id" text PRIMARY KEY,
	"attempt_id" text,
	"generation" bigint NOT NULL,
	"attempt_revision" bigint,
	"expires_at" bigint,
	"started_at" bigint,
	"last_revision" bigint,
	"last_receipt_id" text,
	"manifest_fingerprint" text,
	"verifier_version" bigint,
	"verifier_policy_fingerprint" text,
	"verifier_policy_generation" bigint,
	"completed_at" bigint,
	"receipt_expires_at" bigint,
	"observed_at" bigint,
	"public_did_ok" boolean,
	"internal_did_ok" boolean,
	"public_metadata_ok" boolean,
	"internal_metadata_ok" boolean,
	"admin_attempted" boolean,
	"admin_ok" boolean,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE "pds_host_credential_requests" (
	"host_id" text,
	"idempotency_key" text,
	"key_id" text NOT NULL,
	"digest" text NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "pds_host_credential_requests_pkey" PRIMARY KEY("host_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "pds_host_credentials" (
	"host_id" text,
	"revision" bigint,
	"key_id" text NOT NULL,
	"nonce" text NOT NULL,
	"ciphertext" text NOT NULL,
	"tag" text NOT NULL,
	"inbound_digest" text NOT NULL,
	"inbound_revoked_at" bigint,
	CONSTRAINT "pds_host_credentials_pkey" PRIMARY KEY("host_id","revision")
);
--> statement-breakpoint
CREATE TABLE "pds_host_drain_items" (
	"drain_id" text,
	"did" text,
	"state" text NOT NULL,
	"transfer_id" text,
	"last_error_code" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "pds_host_drain_items_pkey" PRIMARY KEY("drain_id","did")
);
--> statement-breakpoint
CREATE TABLE "pds_host_drains" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"target_host_id" text,
	"state" text NOT NULL,
	"version" bigint NOT NULL,
	"command_key" text NOT NULL,
	"request" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"ended_at" bigint
);
--> statement-breakpoint
CREATE TABLE "pds_host_enrollment_events" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"kind" text NOT NULL,
	"principal_class" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request" text NOT NULL,
	"receipt_id" text NOT NULL,
	"attestation_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"policy_generation" bigint NOT NULL,
	"manifest_fingerprint" text NOT NULL,
	"receipt_snapshot" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"result" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_host_health" (
	"host_id" text PRIMARY KEY,
	"revision" bigint NOT NULL,
	"generation" bigint NOT NULL,
	"claim_id" text,
	"claim_expires_at" bigint,
	"claim_started_at" bigint,
	"next_sample_at" bigint,
	"policy_generation" bigint NOT NULL,
	"policy_fingerprint" text NOT NULL,
	"observed_at" bigint,
	"monitor_observed_at" bigint,
	"completed_at" bigint,
	"public_ok" boolean,
	"internal_ok" boolean,
	"failures" bigint NOT NULL,
	"successes" bigint NOT NULL,
	"state" text NOT NULL,
	"spaces_migration" text
);
--> statement-breakpoint
CREATE TABLE "pds_host_import_items" (
	"import_id" text,
	"did" text,
	"handle" text NOT NULL,
	"email" text NOT NULL,
	"email_confirmed" boolean NOT NULL,
	"browser_bound" boolean NOT NULL,
	"account_status" text NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"payload_digest" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "pds_host_import_items_pkey" PRIMARY KEY("import_id","did"),
	CONSTRAINT "pds_host_import_item_account_status" CHECK ("account_status" IN ('active', 'deactivated')),
	CONSTRAINT "pds_host_import_item_outcome" CHECK ("outcome" IN ('imported', 'conflict', 'invalid')),
	CONSTRAINT "pds_host_import_item_digest" CHECK (length("payload_digest") = 64)
);
--> statement-breakpoint
CREATE TABLE "pds_host_imports" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"export_digest" text NOT NULL,
	"expected_count" bigint NOT NULL,
	"imported_count" bigint DEFAULT 0 NOT NULL,
	"trust_unconfirmed_emails" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"command_key" text NOT NULL,
	"request" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"completed_at" bigint,
	CONSTRAINT "pds_host_import_digest" CHECK (length("export_digest") = 64),
	CONSTRAINT "pds_host_import_expected_count" CHECK ("expected_count" >= 0),
	CONSTRAINT "pds_host_import_imported_count" CHECK ("imported_count" >= 0 AND "imported_count" <= "expected_count"),
	CONSTRAINT "pds_host_import_state_check" CHECK ("state" IN ('open', 'completed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "pds_host_key_rotation_items" (
	"host_id" text,
	"did" text,
	"state" text NOT NULL,
	"reason" text,
	"signed_cid" text,
	"attempts" bigint NOT NULL,
	"next_attempt_at" bigint NOT NULL,
	"last_error" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "pds_host_key_rotation_items_pkey" PRIMARY KEY("host_id","did"),
	CONSTRAINT "pds_host_key_rotation_item_state" CHECK ("state" IN ('pending', 'verified', 'excluded', 'blocked'))
);
--> statement-breakpoint
CREATE TABLE "pds_host_key_rotations" (
	"host_id" text PRIMARY KEY,
	"state" text NOT NULL,
	"key_version" bigint NOT NULL,
	"public_key" text,
	"key_id" text,
	"nonce" text,
	"ciphertext" text,
	"tag" text,
	"updated_by_did" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"completed_at" bigint,
	CONSTRAINT "pds_host_key_rotation_state" CHECK ("state" IN ('open', 'complete', 'discarded')),
	CONSTRAINT "pds_host_key_rotation_sealed" CHECK (("key_id" IS NULL AND "nonce" IS NULL AND "ciphertext" IS NULL AND "tag" IS NULL) OR ("state" = 'open' AND "key_id" IS NOT NULL AND "nonce" IS NOT NULL AND "ciphertext" IS NOT NULL AND "tag" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "pds_host_lifecycle_events" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"command_key" text NOT NULL,
	"request" text NOT NULL,
	"result" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_host_manifests" (
	"host_id" text,
	"revision" bigint,
	"manifest" text NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "pds_host_manifests_pkey" PRIMARY KEY("host_id","revision")
);
--> statement-breakpoint
CREATE TABLE "pds_host_retention_releases" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"command_key" text NOT NULL,
	"request" text NOT NULL,
	"retained_sources" bigint NOT NULL,
	"reserved_keys" bigint NOT NULL,
	"deleted_accounts" bigint NOT NULL,
	"digest" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_host_revisions" (
	"host_id" text,
	"revision" bigint,
	"service_did" text NOT NULL,
	"public_url" text NOT NULL,
	"internal_url" text NOT NULL,
	"staged_incoming_migration" boolean DEFAULT false NOT NULL,
	"configured_order" bigint NOT NULL,
	CONSTRAINT "pds_host_revisions_pkey" PRIMARY KEY("host_id","revision")
);
--> statement-breakpoint
CREATE TABLE "pds_host_stage_requests" (
	"host_id" text,
	"idempotency_key" text,
	"request" text NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "pds_host_stage_requests_pkey" PRIMARY KEY("host_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "pds_host_verifier_policies" (
	"host_id" text PRIMARY KEY,
	"revision" bigint NOT NULL,
	"generation" bigint NOT NULL,
	"fingerprint" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pds_hosts" (
	"id" text PRIMARY KEY,
	"revision" bigint NOT NULL,
	"configured_order" bigint NOT NULL,
	"association" text NOT NULL,
	"lifecycle" text NOT NULL,
	"lifecycle_version" bigint DEFAULT 0 NOT NULL,
	"active_revision" bigint,
	"staged_revision" bigint,
	"onboarding_mode" text DEFAULT 'empty-stock' NOT NULL,
	"import_state" text DEFAULT 'none' NOT NULL,
	CONSTRAINT "pds_host_onboarding_mode" CHECK ("onboarding_mode" IN ('empty-stock', 'existing-stock')),
	CONSTRAINT "pds_host_import_state" CHECK ("import_state" IN ('none', 'pending', 'complete')),
	CONSTRAINT "pds_host_import_requires_existing_stock" CHECK ("onboarding_mode" = 'existing-stock' OR "import_state" = 'none')
);
--> statement-breakpoint
CREATE TABLE "pds_placement_reservations" (
	"id" text PRIMARY KEY,
	"operation_id" text NOT NULL,
	"purpose" text NOT NULL,
	"intent" text NOT NULL,
	"requested_host_id" text,
	"host_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"target" text NOT NULL,
	"public_target" text NOT NULL,
	"target_steps" text NOT NULL,
	"state" text NOT NULL,
	"dispatch_input" text,
	"first_attempt_id" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resend_webhook_settings" (
	"id" text PRIMARY KEY,
	"enabled" boolean NOT NULL,
	"key_id" text NOT NULL,
	"nonce" text NOT NULL,
	"ciphertext" text NOT NULL,
	"tag" text NOT NULL,
	"updated_by_did" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "resend_webhook_settings_singleton" CHECK ("id" = 'default')
);
--> statement-breakpoint
CREATE TABLE "runtime_settings" (
	"key" text PRIMARY KEY,
	"value_json" text NOT NULL,
	"updated_by_did" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expiresAt" bigint NOT NULL,
	"token" text NOT NULL UNIQUE,
	"createdAt" bigint NOT NULL,
	"updatedAt" bigint NOT NULL,
	"ipAddress" text,
	"userAgent" text,
	"userId" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spaces_kem_migration_state" (
	"id" integer PRIMARY KEY,
	"publish_start_at" bigint,
	"next_publish_at" bigint,
	"backoff_until" bigint,
	"backoff_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "spaces_kem_migration_state_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "spaces_kem_migrations" (
	"did" text PRIMARY KEY,
	"pds_id" text NOT NULL,
	"state" text NOT NULL,
	"priority" bigint DEFAULT 0 NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"next_attempt_at" bigint,
	"lease_owner" text,
	"lease_expires_at" bigint,
	"last_error" text,
	"unpublishable_reason" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "spaces_kem_migrations_state" CHECK ("state" IN ('pending', 'published', 'unpublishable', 'parked')),
	CONSTRAINT "spaces_kem_migrations_priority" CHECK ("priority" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "trusted_clients" (
	"client_id" text PRIMARY KEY,
	"added_by_did" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"emailVerified" boolean DEFAULT false NOT NULL,
	"image" text,
	"createdAt" bigint NOT NULL,
	"updatedAt" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expiresAt" bigint NOT NULL,
	"createdAt" bigint NOT NULL,
	"updatedAt" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "provider_account_user_id" ON "account" ("userId");--> statement-breakpoint
CREATE INDEX "account_bindings_user_id" ON "account_bindings" ("user_id");--> statement-breakpoint
CREATE INDEX "account_departure_holds_source_host" ON "account_departure_holds" ("source_host_id");--> statement-breakpoint
CREATE INDEX "account_departures_source_host" ON "account_departures" ("source_host_id");--> statement-breakpoint
CREATE INDEX "accounts_email_ci" ON "accounts" (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_handle_ci" ON "accounts" (lower("handle"));--> statement-breakpoint
CREATE INDEX "accounts_pds_status" ON "accounts" ("pds_id","status");--> statement-breakpoint
CREATE INDEX "admin_sessions_did" ON "admin_sessions" ("did");--> statement-breakpoint
CREATE INDEX "arrival_attempt_operation" ON "arrival_attempts" ("operation_id");--> statement-breakpoint
CREATE INDEX "arrival_family_operation" ON "arrival_families" ("operation_id","revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "arrival_replay_credential" ON "arrival_replay" ("credential_issuer","credential_jti");--> statement-breakpoint
CREATE UNIQUE INDEX "arrival_signed_kind_cid" ON "arrival_signed_operations" ("operation_id","kind_operation_cid");--> statement-breakpoint
CREATE UNIQUE INDEX "arrivals_did_active" ON "arrivals" ("did_root");--> statement-breakpoint
CREATE UNIQUE INDEX "arrivals_user_unclaimed" ON "arrivals" ("user_id") WHERE "active" = 1 AND "claim_operation_id" IS NULL;--> statement-breakpoint
CREATE INDEX "arrivals_did" ON "arrivals" ("did","created_at");--> statement-breakpoint
CREATE INDEX "arrivals_user" ON "arrivals" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "arrivals_email" ON "arrivals" (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "arrivals_handle_active" ON "arrivals" (lower("handle")) WHERE "did_root" IS NOT NULL AND "cancelled_at" IS NULL AND "provisioned_at" IS NULL;--> statement-breakpoint
CREATE INDEX "arrivals_handle" ON "arrivals" (lower("handle"),"created_at");--> statement-breakpoint
CREATE INDEX "authority_operation_lease" ON "authority_operations" ("state","lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "backup_emails_ci" ON "backup_emails" (lower("email"));--> statement-breakpoint
CREATE INDEX "custody_history_did" ON "custody_history" ("did");--> statement-breakpoint
CREATE INDEX "delegated_admin_keys_host" ON "delegated_admin_keys" ("host_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_claims_exclusive_ci" ON "email_claims" (lower("email")) WHERE "purpose" IN ('backup','pending');--> statement-breakpoint
CREATE INDEX "external_operation_step" ON "external_operation_attempts" ("operation_id","step","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "handle_claims_ci" ON "handle_claims" (lower("handle"));--> statement-breakpoint
CREATE INDEX "oauth_device_account_did_idx" ON "key_value_state" (("value"::jsonb ->> 'did'),"key") WHERE "namespace"='oauth:device-accounts';--> statement-breakpoint
CREATE INDEX "oauth_device_account_device_id_idx" ON "key_value_state" (("value"::jsonb ->> 'deviceId'),"key") WHERE "namespace"='oauth:device-accounts';--> statement-breakpoint
CREATE INDEX "mail_outbox_retry_idx" ON "mail_outbox" ("state","next_attempt_at","expires_at");--> statement-breakpoint
CREATE INDEX "mail_outbox_supersede_idx" ON "mail_outbox" ("recipient","purpose","state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_checkpoint_command" ON "migration_checkpoint" ("workflow_id","phase","command_id");--> statement-breakpoint
CREATE INDEX "migration_checkpoint_workflow_idx" ON "migration_checkpoint" ("workflow_id","id");--> statement-breakpoint
CREATE INDEX "migration_email_ci" ON "migration_reservations" (lower("email"));--> statement-breakpoint
CREATE INDEX "migration_user_id" ON "migration_reservations" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_active_did" ON "migration_reservations" ("did") WHERE "state" <> 'complete';--> statement-breakpoint
CREATE UNIQUE INDEX "migration_handle_ci" ON "migration_reservations" (lower("handle")) WHERE "state" <> 'complete';--> statement-breakpoint
CREATE INDEX "operation_admission_id" ON "operation_admissions" ("operation_id");--> statement-breakpoint
CREATE INDEX "operator_group_members_did" ON "operator_group_members" ("did");--> statement-breakpoint
CREATE UNIQUE INDEX "operator_groups_name_ci" ON "operator_groups" (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "pds_health_incident_generation" ON "pds_health_incidents" ("host_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_health_open_incident" ON "pds_health_incidents" ("host_id") WHERE "state" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "pds_health_notice_role" ON "pds_health_notices" ("incident_id","phase","role");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_drain_transfer" ON "pds_host_drain_items" ("transfer_id") WHERE "transfer_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_drain_command" ON "pds_host_drains" ("host_id","command_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_drain_active" ON "pds_host_drains" ("host_id") WHERE "state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_enrollment_idempotency" ON "pds_host_enrollment_events" ("host_id","kind","idempotency_key");--> statement-breakpoint
CREATE INDEX "pds_host_import_items_outcome" ON "pds_host_import_items" ("import_id","outcome");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_import_command" ON "pds_host_imports" ("host_id","command_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_import_open" ON "pds_host_imports" ("host_id") WHERE "state" = 'open';--> statement-breakpoint
CREATE INDEX "pds_host_key_rotation_items_due" ON "pds_host_key_rotation_items" ("host_id","state","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_lifecycle_command" ON "pds_host_lifecycle_events" ("host_id","command_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_retention_release_command" ON "pds_host_retention_releases" ("host_id","command_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_placement_operation" ON "pds_placement_reservations" ("operation_id");--> statement-breakpoint
CREATE INDEX "session_user_id" ON "session" ("userId");--> statement-breakpoint
CREATE INDEX "spaces_kem_migrations_due" ON "spaces_kem_migrations" ("state","priority","next_attempt_at");--> statement-breakpoint
CREATE INDEX "spaces_kem_migrations_host" ON "spaces_kem_migrations" ("pds_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_ci" ON "user" (lower("email"));--> statement-breakpoint
CREATE INDEX "verification_identifier" ON "verification" ("identifier");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_userId_user_id_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_bindings" ADD CONSTRAINT "account_bindings_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "account_bindings" ADD CONSTRAINT "account_bindings_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "account_departure_holds_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "account_departure_holds_yiAiekuPOEoq_fkey" FOREIGN KEY ("operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "departure_hold_source_revision_fk" FOREIGN KEY ("source_host_id","source_revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_dym56cn8hi06_fkey" FOREIGN KEY ("registration_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_tUT1l6CuXaDM_fkey" FOREIGN KEY ("signing_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_jctE6r8MqWCU_fkey" FOREIGN KEY ("settlement_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_source_saved_revision_fk" FOREIGN KEY ("source_host_id","source_saved_revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_source_effective_revision_fk" FOREIGN KEY ("source_host_id","source_effective_revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_placement_anchor_cid_fk" FOREIGN KEY ("did","placement_anchor_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_predecessor_cid_fk" FOREIGN KEY ("did","predecessor_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_move_cid_fk" FOREIGN KEY ("did","move_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_signing_event_id_fk" FOREIGN KEY ("did","signing_event_id") REFERENCES "custody_history"("did","id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_pre_sign_observation_id_fk" FOREIGN KEY ("did","pre_sign_observation_id") REFERENCES "custody_observations"("did","id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_observation_id_fk" FOREIGN KEY ("did","observation_id") REFERENCES "custody_observations"("did","id");--> statement-breakpoint
ALTER TABLE "arrival_attempts" ADD CONSTRAINT "arrival_attempts_operation_id_arrivals_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "arrivals"("operation_id");--> statement-breakpoint
ALTER TABLE "arrival_code" ADD CONSTRAINT "arrival_code_operation_id_arrivals_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "arrivals"("operation_id");--> statement-breakpoint
ALTER TABLE "arrival_families" ADD CONSTRAINT "arrival_families_operation_id_arrivals_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "arrivals"("operation_id");--> statement-breakpoint
ALTER TABLE "arrival_reservations" ADD CONSTRAINT "arrival_reservations_operation_id_arrivals_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "arrivals"("operation_id");--> statement-breakpoint
ALTER TABLE "arrival_signed_operations" ADD CONSTRAINT "arrival_signed_operations_lgIMaTRt2yjc_fkey" FOREIGN KEY ("operation_id") REFERENCES "arrivals"("operation_id");--> statement-breakpoint
ALTER TABLE "backup_emails" ADD CONSTRAINT "backup_emails_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "custody_history" ADD CONSTRAINT "custody_history_Hb73d4yN25nV_fkey" FOREIGN KEY ("supporting_observation_id") REFERENCES "custody_observations"("id");--> statement-breakpoint
ALTER TABLE "delegated_admin_keys" ADD CONSTRAINT "delegated_admin_keys_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "email_claims" ADD CONSTRAINT "email_claims_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "external_operation_attempts" ADD CONSTRAINT "external_operation_attempts_zQEprueDkA33_fkey" FOREIGN KEY ("operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "handle_claims" ADD CONSTRAINT "handle_claims_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "migration_checkpoint" ADD CONSTRAINT "migration_checkpoint_workflow_id_migration_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "migration_workflow"("id");--> statement-breakpoint
ALTER TABLE "migration_snapshot_manifest" ADD CONSTRAINT "migration_snapshot_manifest_MV6jDrceH3um_fkey" FOREIGN KEY ("workflow_id") REFERENCES "migration_workflow"("id");--> statement-breakpoint
ALTER TABLE "migration_workflow" ADD CONSTRAINT "migration_workflow_LnmUuHX2epdb_fkey" FOREIGN KEY ("authority_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "operation_admissions" ADD CONSTRAINT "operation_admissions_operation_id_authority_operations_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "operator_group_members" ADD CONSTRAINT "operator_group_members_group_id_operator_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "operator_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "operator_group_pds_grants" ADD CONSTRAINT "operator_group_pds_grants_group_id_operator_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "operator_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "operator_group_pds_grants" ADD CONSTRAINT "operator_group_pds_grants_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_health_incidents" ADD CONSTRAINT "pds_health_incidents_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_health_notices" ADD CONSTRAINT "pds_health_notices_incident_id_pds_health_incidents_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "pds_health_incidents"("id");--> statement-breakpoint
ALTER TABLE "pds_host_checks" ADD CONSTRAINT "pds_host_checks_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_credential_requests" ADD CONSTRAINT "pds_host_credential_requests_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_credentials" ADD CONSTRAINT "pds_host_credentials_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_drain_items" ADD CONSTRAINT "pds_host_drain_items_drain_id_pds_host_drains_id_fkey" FOREIGN KEY ("drain_id") REFERENCES "pds_host_drains"("id");--> statement-breakpoint
ALTER TABLE "pds_host_drains" ADD CONSTRAINT "pds_host_drains_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_drains" ADD CONSTRAINT "pds_host_drains_target_host_id_pds_hosts_id_fkey" FOREIGN KEY ("target_host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_enrollment_events" ADD CONSTRAINT "pds_host_enrollment_events_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_health" ADD CONSTRAINT "pds_host_health_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_import_items" ADD CONSTRAINT "pds_host_import_items_import_id_pds_host_imports_id_fkey" FOREIGN KEY ("import_id") REFERENCES "pds_host_imports"("id");--> statement-breakpoint
ALTER TABLE "pds_host_imports" ADD CONSTRAINT "pds_host_imports_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_imports" ADD CONSTRAINT "pds_host_imports_revision_fk" FOREIGN KEY ("host_id","revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "pds_host_key_rotation_items" ADD CONSTRAINT "pds_host_key_rotation_items_9QwLys67YWlP_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_host_key_rotations"("host_id");--> statement-breakpoint
ALTER TABLE "pds_host_key_rotations" ADD CONSTRAINT "pds_host_key_rotations_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_lifecycle_events" ADD CONSTRAINT "pds_host_lifecycle_events_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_manifests" ADD CONSTRAINT "pds_host_manifests_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_retention_releases" ADD CONSTRAINT "pds_host_retention_releases_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_revisions" ADD CONSTRAINT "pds_host_revisions_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_stage_requests" ADD CONSTRAINT "pds_host_stage_requests_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_verifier_policies" ADD CONSTRAINT "pds_host_verifier_policies_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_placement_reservations" ADD CONSTRAINT "pds_placement_reservations_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_userId_user_id_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spaces_kem_migrations" ADD CONSTRAINT "spaces_kem_migrations_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");
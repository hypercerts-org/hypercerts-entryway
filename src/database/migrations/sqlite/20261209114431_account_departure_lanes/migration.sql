ALTER TABLE `account_departures` ADD `custody_kind` text DEFAULT 'cooperative-plc-sign' NOT NULL;--> statement-breakpoint
ALTER TABLE `account_departures` ADD `signer_key` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_account_departures` (
	`did` text NOT NULL,
	`hosting_generation` integer NOT NULL,
	`custody_kind` text DEFAULT 'cooperative-plc-sign' NOT NULL,
	`signer_key` text,
	`source_host_id` text NOT NULL,
	`source_saved_revision` integer NOT NULL,
	`source_effective_revision` integer NOT NULL,
	`source_service_did` text NOT NULL,
	`source_plc_endpoint` text NOT NULL,
	`inactive_request_origin` text NOT NULL,
	`verifier_policy_generation` integer NOT NULL,
	`verifier_policy_fingerprint` text NOT NULL,
	`inactive_deactivated_at` text NOT NULL,
	`placement_anchor_cid` text NOT NULL,
	`predecessor_cid` text NOT NULL,
	`move_cid` text NOT NULL,
	`registration_operation_id` text NOT NULL,
	`signing_operation_id` text,
	`settlement_operation_id` text NOT NULL,
	`signing_event_id` text,
	`pre_sign_observation_id` text,
	`observation_id` text NOT NULL,
	`head_before_cid` text NOT NULL,
	`head_after_cid` text NOT NULL,
	`before_read_at_ms` integer NOT NULL,
	`inactive_read_at_ms` integer NOT NULL,
	`after_read_at_ms` integer NOT NULL,
	`settlement_attempt_id` text NOT NULL,
	`settlement_fence` integer NOT NULL,
	`cutoff_at_ms` integer NOT NULL,
	`proof_version` integer NOT NULL,
	CONSTRAINT `account_departures_pk` PRIMARY KEY(`did`, `hosting_generation`),
	CONSTRAINT `fk_account_departures_did_accounts_did_fk` FOREIGN KEY (`did`) REFERENCES `accounts`(`did`),
	CONSTRAINT `fk_account_departures_registration_operation_id_authority_operations_id_fk` FOREIGN KEY (`registration_operation_id`) REFERENCES `authority_operations`(`id`),
	CONSTRAINT `fk_account_departures_signing_operation_id_authority_operations_id_fk` FOREIGN KEY (`signing_operation_id`) REFERENCES `authority_operations`(`id`),
	CONSTRAINT `fk_account_departures_settlement_operation_id_authority_operations_id_fk` FOREIGN KEY (`settlement_operation_id`) REFERENCES `authority_operations`(`id`),
	CONSTRAINT `departure_source_saved_revision_fk` FOREIGN KEY (`source_host_id`,`source_saved_revision`) REFERENCES `pds_host_revisions`(`host_id`,`revision`),
	CONSTRAINT `departure_source_effective_revision_fk` FOREIGN KEY (`source_host_id`,`source_effective_revision`) REFERENCES `pds_host_revisions`(`host_id`,`revision`),
	CONSTRAINT `departure_placement_anchor_cid_fk` FOREIGN KEY (`did`,`placement_anchor_cid`) REFERENCES `custody_operations`(`did`,`cid`),
	CONSTRAINT `departure_predecessor_cid_fk` FOREIGN KEY (`did`,`predecessor_cid`) REFERENCES `custody_operations`(`did`,`cid`),
	CONSTRAINT `departure_move_cid_fk` FOREIGN KEY (`did`,`move_cid`) REFERENCES `custody_operations`(`did`,`cid`),
	CONSTRAINT `departure_signing_event_id_fk` FOREIGN KEY (`did`,`signing_event_id`) REFERENCES `custody_history`(`did`,`id`),
	CONSTRAINT `departure_pre_sign_observation_id_fk` FOREIGN KEY (`did`,`pre_sign_observation_id`) REFERENCES `custody_observations`(`did`,`id`),
	CONSTRAINT `departure_observation_id_fk` FOREIGN KEY (`did`,`observation_id`) REFERENCES `custody_observations`(`did`,`id`),
	CONSTRAINT "departure_custody_kind" CHECK("custody_kind" IN ('cooperative-plc-sign', 'user-key-signed')),
	CONSTRAINT "departure_custody_provenance" CHECK(("custody_kind" = 'cooperative-plc-sign' AND "signing_operation_id" IS NOT NULL AND "signing_event_id" IS NOT NULL AND "pre_sign_observation_id" IS NOT NULL AND "signer_key" IS NULL) OR ("custody_kind" = 'user-key-signed' AND "signing_operation_id" IS NULL AND "signing_event_id" IS NULL AND "pre_sign_observation_id" IS NULL AND "signer_key" IS NOT NULL AND "signer_key" <> '')),
	CONSTRAINT "departure_hosting_generation" CHECK(typeof("hosting_generation") = 'integer' and "hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_verifier_policy_generation" CHECK(typeof("verifier_policy_generation") = 'integer' and "verifier_policy_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_settlement_fence" CHECK(typeof("settlement_fence") = 'integer' and "settlement_fence" between 1 and 9007199254740991),
	CONSTRAINT "departure_proof_version" CHECK(typeof("proof_version") = 'integer' and "proof_version" between 1 and 9007199254740991),
	CONSTRAINT "departure_sample_order" CHECK(typeof("before_read_at_ms") = 'integer' and typeof("inactive_read_at_ms") = 'integer' and typeof("after_read_at_ms") = 'integer' and typeof("cutoff_at_ms") = 'integer' and 0 <= "before_read_at_ms" and "before_read_at_ms" <= "inactive_read_at_ms" and "inactive_read_at_ms" <= "after_read_at_ms" and "after_read_at_ms" <= "cutoff_at_ms" and "cutoff_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
INSERT INTO `__new_account_departures`(`did`, `hosting_generation`, `source_host_id`, `source_saved_revision`, `source_effective_revision`, `source_service_did`, `source_plc_endpoint`, `inactive_request_origin`, `verifier_policy_generation`, `verifier_policy_fingerprint`, `inactive_deactivated_at`, `placement_anchor_cid`, `predecessor_cid`, `move_cid`, `registration_operation_id`, `signing_operation_id`, `settlement_operation_id`, `signing_event_id`, `pre_sign_observation_id`, `observation_id`, `head_before_cid`, `head_after_cid`, `before_read_at_ms`, `inactive_read_at_ms`, `after_read_at_ms`, `settlement_attempt_id`, `settlement_fence`, `cutoff_at_ms`, `proof_version`) SELECT `did`, `hosting_generation`, `source_host_id`, `source_saved_revision`, `source_effective_revision`, `source_service_did`, `source_plc_endpoint`, `inactive_request_origin`, `verifier_policy_generation`, `verifier_policy_fingerprint`, `inactive_deactivated_at`, `placement_anchor_cid`, `predecessor_cid`, `move_cid`, `registration_operation_id`, `signing_operation_id`, `settlement_operation_id`, `signing_event_id`, `pre_sign_observation_id`, `observation_id`, `head_before_cid`, `head_after_cid`, `before_read_at_ms`, `inactive_read_at_ms`, `after_read_at_ms`, `settlement_attempt_id`, `settlement_fence`, `cutoff_at_ms`, `proof_version` FROM `account_departures`;--> statement-breakpoint
DROP TABLE `account_departures`;--> statement-breakpoint
ALTER TABLE `__new_account_departures` RENAME TO `account_departures`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `account_departures_source_host` ON `account_departures` (`source_host_id`);
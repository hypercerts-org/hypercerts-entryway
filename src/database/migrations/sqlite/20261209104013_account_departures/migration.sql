CREATE TABLE `account_departures` (
	`did` text NOT NULL,
	`hosting_generation` integer NOT NULL,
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
	`signing_operation_id` text NOT NULL,
	`settlement_operation_id` text NOT NULL,
	`signing_event_id` text NOT NULL,
	`pre_sign_observation_id` text NOT NULL,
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
	CONSTRAINT "departure_hosting_generation" CHECK(typeof("hosting_generation") = 'integer' and "hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_verifier_policy_generation" CHECK(typeof("verifier_policy_generation") = 'integer' and "verifier_policy_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_settlement_fence" CHECK(typeof("settlement_fence") = 'integer' and "settlement_fence" between 1 and 9007199254740991),
	CONSTRAINT "departure_proof_version" CHECK(typeof("proof_version") = 'integer' and "proof_version" between 1 and 9007199254740991),
	CONSTRAINT "departure_sample_order" CHECK(typeof("before_read_at_ms") = 'integer' and typeof("inactive_read_at_ms") = 'integer' and typeof("after_read_at_ms") = 'integer' and typeof("cutoff_at_ms") = 'integer' and 0 <= "before_read_at_ms" and "before_read_at_ms" <= "inactive_read_at_ms" and "inactive_read_at_ms" <= "after_read_at_ms" and "after_read_at_ms" <= "cutoff_at_ms" and "cutoff_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE `accounts` ADD `hosting_generation` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_accounts` (
	`did` text PRIMARY KEY,
	`email` text NOT NULL,
	`handle` text NOT NULL,
	`pds_id` text NOT NULL,
	`status` text NOT NULL,
	`data` text NOT NULL,
	`sequence` integer NOT NULL UNIQUE,
	`hosting_generation` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "accounts_hosting_generation" CHECK(typeof("hosting_generation") = 'integer' and "hosting_generation" between 1 and 9007199254740991)
);
--> statement-breakpoint
INSERT INTO `__new_accounts`(`did`, `email`, `handle`, `pds_id`, `status`, `data`, `sequence`) SELECT `did`, `email`, `handle`, `pds_id`, `status`, `data`, `sequence` FROM `accounts`;--> statement-breakpoint
DROP TABLE `accounts`;--> statement-breakpoint
ALTER TABLE `__new_accounts` RENAME TO `accounts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_custody_history` (
	`id` text PRIMARY KEY,
	`did` text NOT NULL,
	`cid` text NOT NULL,
	`kind` text NOT NULL,
	`supporting_observation_id` text,
	`operation_id` text,
	`provenance` text NOT NULL,
	`at` text NOT NULL,
	CONSTRAINT `fk_custody_history_supporting_observation_id_custody_observations_id_fk` FOREIGN KEY (`supporting_observation_id`) REFERENCES `custody_observations`(`id`),
	CONSTRAINT `custody_history_did_id` UNIQUE(`did`,`id`)
);
--> statement-breakpoint
INSERT INTO `__new_custody_history`(`id`, `did`, `cid`, `kind`, `supporting_observation_id`, `operation_id`, `provenance`, `at`) SELECT `id`, `did`, `cid`, `kind`, `supporting_observation_id`, `operation_id`, `provenance`, `at` FROM `custody_history`;--> statement-breakpoint
DROP TABLE `custody_history`;--> statement-breakpoint
ALTER TABLE `__new_custody_history` RENAME TO `custody_history`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_custody_observations` (
	`id` text PRIMARY KEY,
	`did` text NOT NULL,
	`directory` text NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT `custody_observations_did_id` UNIQUE(`did`,`id`)
);
--> statement-breakpoint
INSERT INTO `__new_custody_observations`(`id`, `did`, `directory`, `value`) SELECT `id`, `did`, `directory`, `value` FROM `custody_observations`;--> statement-breakpoint
DROP TABLE `custody_observations`;--> statement-breakpoint
ALTER TABLE `__new_custody_observations` RENAME TO `custody_observations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `accounts_email_ci` ON `accounts` (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_handle_ci` ON `accounts` (lower("handle"));--> statement-breakpoint
CREATE INDEX `accounts_pds_status` ON `accounts` (`pds_id`,`status`);--> statement-breakpoint
CREATE INDEX `custody_history_did` ON `custody_history` (`did`);--> statement-breakpoint
CREATE INDEX `account_departures_source_host` ON `account_departures` (`source_host_id`);
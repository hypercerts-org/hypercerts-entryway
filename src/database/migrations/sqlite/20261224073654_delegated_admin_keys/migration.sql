CREATE TABLE `delegated_admin_keys` (
	`id` text PRIMARY KEY,
	`label` text NOT NULL,
	`host_id` text NOT NULL,
	`group_id` text,
	`created_by_did` text,
	`audience_did` text,
	`capabilities` text NOT NULL,
	`secret_hash` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`revoked_by_did` text,
	CONSTRAINT `fk_delegated_admin_keys_host_id_pds_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `pds_hosts`(`id`),
	CONSTRAINT "delegated_admin_keys_kind" CHECK(("secret_hash" IS NULL) <> ("audience_did" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `delegated_admin_keys_host` ON `delegated_admin_keys` (`host_id`);
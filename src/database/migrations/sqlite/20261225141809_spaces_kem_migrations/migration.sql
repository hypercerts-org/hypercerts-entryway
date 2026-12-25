CREATE TABLE `spaces_kem_migration_state` (
	`id` integer PRIMARY KEY,
	`publish_start_at` integer,
	`next_publish_at` integer,
	`backoff_until` integer,
	`backoff_ms` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "spaces_kem_migration_state_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
CREATE TABLE `spaces_kem_migrations` (
	`did` text PRIMARY KEY,
	`pds_id` text NOT NULL,
	`state` text NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`lease_owner` text,
	`lease_expires_at` integer,
	`last_error` text,
	`unpublishable_reason` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_spaces_kem_migrations_did_accounts_did_fk` FOREIGN KEY (`did`) REFERENCES `accounts`(`did`),
	CONSTRAINT "spaces_kem_migrations_state" CHECK("state" IN ('pending', 'published', 'unpublishable', 'parked')),
	CONSTRAINT "spaces_kem_migrations_priority" CHECK("priority" IN (0, 1))
);
--> statement-breakpoint
ALTER TABLE `pds_host_health` ADD `spaces_migration` text;--> statement-breakpoint
CREATE INDEX `spaces_kem_migrations_due` ON `spaces_kem_migrations` (`state`,`priority`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `spaces_kem_migrations_host` ON `spaces_kem_migrations` (`pds_id`,`state`);
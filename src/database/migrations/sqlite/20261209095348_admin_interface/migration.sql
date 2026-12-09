CREATE TABLE `admin_oauth_store` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT `admin_oauth_store_pk` PRIMARY KEY(`kind`, `key`),
	CONSTRAINT "admin_oauth_store_kind" CHECK("kind" IN ('state','session'))
);
--> statement-breakpoint
CREATE TABLE `admin_seed_state` (
	`id` integer PRIMARY KEY,
	`seed_did` text NOT NULL,
	`seeded_at` integer NOT NULL,
	CONSTRAINT "admin_seed_state_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
CREATE TABLE `admin_sessions` (
	`id` text PRIMARY KEY,
	`did` text NOT NULL,
	`handle` text,
	`csrf` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `admins` (
	`did` text PRIMARY KEY,
	`added_by_did` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `admin_sessions_did` ON `admin_sessions` (`did`);
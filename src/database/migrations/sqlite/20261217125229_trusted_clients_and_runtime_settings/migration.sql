CREATE TABLE `runtime_settings` (
	`key` text PRIMARY KEY,
	`value_json` text NOT NULL,
	`updated_by_did` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `trusted_clients` (
	`client_id` text PRIMARY KEY,
	`added_by_did` text,
	`created_at` integer NOT NULL
);

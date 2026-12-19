CREATE TABLE `pds_host_import_items` (
	`import_id` text NOT NULL,
	`did` text NOT NULL,
	`handle` text NOT NULL,
	`email` text NOT NULL,
	`email_confirmed` integer NOT NULL,
	`browser_bound` integer NOT NULL,
	`account_status` text NOT NULL,
	`outcome` text NOT NULL,
	`error_code` text,
	`payload_digest` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `pds_host_import_items_pk` PRIMARY KEY(`import_id`, `did`),
	CONSTRAINT `fk_pds_host_import_items_import_id_pds_host_imports_id_fk` FOREIGN KEY (`import_id`) REFERENCES `pds_host_imports`(`id`),
	CONSTRAINT "pds_host_import_item_account_status" CHECK("account_status" IN ('active', 'deactivated')),
	CONSTRAINT "pds_host_import_item_outcome" CHECK("outcome" IN ('imported', 'conflict', 'invalid')),
	CONSTRAINT "pds_host_import_item_digest" CHECK(length("payload_digest") = 64)
);
--> statement-breakpoint
CREATE TABLE `pds_host_imports` (
	`id` text PRIMARY KEY,
	`host_id` text NOT NULL,
	`revision` integer NOT NULL,
	`export_digest` text NOT NULL,
	`expected_count` integer NOT NULL,
	`imported_count` integer DEFAULT 0 NOT NULL,
	`trust_unconfirmed_emails` integer DEFAULT false NOT NULL,
	`state` text NOT NULL,
	`command_key` text NOT NULL,
	`request` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer,
	CONSTRAINT `fk_pds_host_imports_host_id_pds_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `pds_hosts`(`id`),
	CONSTRAINT `pds_host_imports_revision_fk` FOREIGN KEY (`host_id`,`revision`) REFERENCES `pds_host_revisions`(`host_id`,`revision`),
	CONSTRAINT "pds_host_import_digest" CHECK(length("export_digest") = 64),
	CONSTRAINT "pds_host_import_expected_count" CHECK("expected_count" >= 0),
	CONSTRAINT "pds_host_import_imported_count" CHECK("imported_count" >= 0 AND "imported_count" <= "expected_count"),
	CONSTRAINT "pds_host_import_state_check" CHECK("state" IN ('open', 'completed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE `pds_hosts` ADD `onboarding_mode` text DEFAULT 'empty-stock' NOT NULL;--> statement-breakpoint
ALTER TABLE `pds_hosts` ADD `import_state` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_pds_hosts` (
	`id` text PRIMARY KEY,
	`revision` integer NOT NULL,
	`configured_order` integer NOT NULL,
	`association` text NOT NULL,
	`lifecycle` text NOT NULL,
	`lifecycle_version` integer DEFAULT 0 NOT NULL,
	`active_revision` integer,
	`staged_revision` integer,
	`onboarding_mode` text DEFAULT 'empty-stock' NOT NULL,
	`import_state` text DEFAULT 'none' NOT NULL,
	CONSTRAINT "pds_host_onboarding_mode" CHECK("onboarding_mode" IN ('empty-stock', 'existing-stock')),
	CONSTRAINT "pds_host_import_state" CHECK("import_state" IN ('none', 'pending', 'complete'))
);
--> statement-breakpoint
INSERT INTO `__new_pds_hosts`(`id`, `revision`, `configured_order`, `association`, `lifecycle`, `lifecycle_version`, `active_revision`, `staged_revision`) SELECT `id`, `revision`, `configured_order`, `association`, `lifecycle`, `lifecycle_version`, `active_revision`, `staged_revision` FROM `pds_hosts`;--> statement-breakpoint
DROP TABLE `pds_hosts`;--> statement-breakpoint
ALTER TABLE `__new_pds_hosts` RENAME TO `pds_hosts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `pds_host_import_items_outcome` ON `pds_host_import_items` (`import_id`,`outcome`);--> statement-breakpoint
CREATE UNIQUE INDEX `pds_host_import_command` ON `pds_host_imports` (`host_id`,`command_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `pds_host_import_open` ON `pds_host_imports` (`host_id`) WHERE "pds_host_imports"."state" = 'open';
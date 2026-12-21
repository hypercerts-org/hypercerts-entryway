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
	CONSTRAINT "pds_host_import_state" CHECK("import_state" IN ('none', 'pending', 'complete')),
	CONSTRAINT "pds_host_import_requires_existing_stock" CHECK("onboarding_mode" = 'existing-stock' OR "import_state" = 'none')
);
--> statement-breakpoint
INSERT INTO `__new_pds_hosts`(`id`, `revision`, `configured_order`, `association`, `lifecycle`, `lifecycle_version`, `active_revision`, `staged_revision`, `onboarding_mode`, `import_state`) SELECT `id`, `revision`, `configured_order`, `association`, `lifecycle`, `lifecycle_version`, `active_revision`, `staged_revision`, `onboarding_mode`, `import_state` FROM `pds_hosts`;--> statement-breakpoint
DROP TABLE `pds_hosts`;--> statement-breakpoint
ALTER TABLE `__new_pds_hosts` RENAME TO `pds_hosts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
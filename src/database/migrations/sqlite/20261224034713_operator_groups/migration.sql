CREATE TABLE `operator_group_members` (
	`group_id` text NOT NULL,
	`did` text NOT NULL,
	`added_by_did` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `operator_group_members_pk` PRIMARY KEY(`group_id`, `did`),
	CONSTRAINT `fk_operator_group_members_group_id_operator_groups_id_fk` FOREIGN KEY (`group_id`) REFERENCES `operator_groups`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `operator_group_pds_grants` (
	`group_id` text NOT NULL,
	`host_id` text NOT NULL,
	`granted_by_did` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `operator_group_pds_grants_pk` PRIMARY KEY(`group_id`, `host_id`),
	CONSTRAINT `fk_operator_group_pds_grants_group_id_operator_groups_id_fk` FOREIGN KEY (`group_id`) REFERENCES `operator_groups`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_operator_group_pds_grants_host_id_pds_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `pds_hosts`(`id`)
);
--> statement-breakpoint
CREATE TABLE `operator_groups` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`description` text,
	`created_by_did` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `operator_group_members_did` ON `operator_group_members` (`did`);--> statement-breakpoint
CREATE UNIQUE INDEX `operator_groups_name_ci` ON `operator_groups` (lower("name"));
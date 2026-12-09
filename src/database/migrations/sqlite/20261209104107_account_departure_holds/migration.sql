CREATE TABLE `account_departure_holds` (
	`did` text NOT NULL,
	`hosting_generation` integer NOT NULL,
	`source_host_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`operation_id` text NOT NULL,
	`reason` text NOT NULL,
	`observed_head_cid` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	CONSTRAINT `account_departure_holds_pk` PRIMARY KEY(`did`, `hosting_generation`),
	CONSTRAINT `fk_account_departure_holds_did_accounts_did_fk` FOREIGN KEY (`did`) REFERENCES `accounts`(`did`),
	CONSTRAINT `fk_account_departure_holds_operation_id_authority_operations_id_fk` FOREIGN KEY (`operation_id`) REFERENCES `authority_operations`(`id`),
	CONSTRAINT `departure_hold_source_revision_fk` FOREIGN KEY (`source_host_id`,`source_revision`) REFERENCES `pds_host_revisions`(`host_id`,`revision`),
	CONSTRAINT "departure_hold_hosting_generation" CHECK(typeof("hosting_generation") = 'integer' and "hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_hold_timestamps" CHECK(typeof("created_at_ms") = 'integer' and typeof("updated_at_ms") = 'integer' and 0 <= "created_at_ms" and "created_at_ms" <= "updated_at_ms" and "updated_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
CREATE INDEX `account_departure_holds_source_host` ON `account_departure_holds` (`source_host_id`);
ALTER TABLE `accounts` ADD `takedown_ref` text;--> statement-breakpoint
ALTER TABLE `accounts` ADD `takedown_sync_pending` integer DEFAULT false NOT NULL;
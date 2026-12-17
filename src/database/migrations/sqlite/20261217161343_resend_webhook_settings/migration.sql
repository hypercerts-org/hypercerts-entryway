CREATE TABLE `resend_webhook_settings` (
	`id` text PRIMARY KEY,
	`enabled` integer NOT NULL,
	`key_id` text NOT NULL,
	`nonce` text NOT NULL,
	`ciphertext` text NOT NULL,
	`tag` text NOT NULL,
	`updated_by_did` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT "resend_webhook_settings_singleton" CHECK("id" = 'default')
);

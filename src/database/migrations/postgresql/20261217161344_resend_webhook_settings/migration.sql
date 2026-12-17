CREATE TABLE "resend_webhook_settings" (
	"id" text PRIMARY KEY,
	"enabled" boolean NOT NULL,
	"key_id" text NOT NULL,
	"nonce" text NOT NULL,
	"ciphertext" text NOT NULL,
	"tag" text NOT NULL,
	"updated_by_did" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "resend_webhook_settings_singleton" CHECK ("id" = 'default')
);

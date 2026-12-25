CREATE TABLE "spaces_kem_migration_state" (
	"id" integer PRIMARY KEY,
	"publish_start_at" bigint,
	"next_publish_at" bigint,
	"backoff_until" bigint,
	"backoff_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "spaces_kem_migration_state_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "spaces_kem_migrations" (
	"did" text PRIMARY KEY,
	"pds_id" text NOT NULL,
	"state" text NOT NULL,
	"priority" bigint DEFAULT 0 NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"next_attempt_at" bigint,
	"lease_owner" text,
	"lease_expires_at" bigint,
	"last_error" text,
	"unpublishable_reason" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "spaces_kem_migrations_state" CHECK ("state" IN ('pending', 'published', 'unpublishable', 'parked')),
	CONSTRAINT "spaces_kem_migrations_priority" CHECK ("priority" IN (0, 1))
);
--> statement-breakpoint
ALTER TABLE "pds_host_health" ADD COLUMN "spaces_migration" text;--> statement-breakpoint
CREATE INDEX "spaces_kem_migrations_due" ON "spaces_kem_migrations" ("state","priority","next_attempt_at");--> statement-breakpoint
CREATE INDEX "spaces_kem_migrations_host" ON "spaces_kem_migrations" ("pds_id","state");--> statement-breakpoint
ALTER TABLE "spaces_kem_migrations" ADD CONSTRAINT "spaces_kem_migrations_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");
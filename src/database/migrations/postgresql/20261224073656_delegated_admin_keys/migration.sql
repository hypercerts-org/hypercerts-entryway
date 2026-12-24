CREATE TABLE "delegated_admin_keys" (
	"id" text PRIMARY KEY,
	"label" text NOT NULL,
	"host_id" text NOT NULL,
	"group_id" text,
	"created_by_did" text,
	"audience_did" text,
	"capabilities" text NOT NULL,
	"secret_hash" text,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"last_used_at" bigint,
	"revoked_at" bigint,
	"revoked_by_did" text,
	CONSTRAINT "delegated_admin_keys_kind" CHECK (("secret_hash" IS NULL) <> ("audience_did" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "delegated_admin_keys_host" ON "delegated_admin_keys" ("host_id");--> statement-breakpoint
ALTER TABLE "delegated_admin_keys" ADD CONSTRAINT "delegated_admin_keys_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");
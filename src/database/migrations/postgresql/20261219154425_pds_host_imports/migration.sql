CREATE TABLE "pds_host_import_items" (
	"import_id" text,
	"did" text,
	"handle" text NOT NULL,
	"email" text NOT NULL,
	"email_confirmed" boolean NOT NULL,
	"browser_bound" boolean NOT NULL,
	"account_status" text NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"payload_digest" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "pds_host_import_items_pkey" PRIMARY KEY("import_id","did"),
	CONSTRAINT "pds_host_import_item_account_status" CHECK ("account_status" IN ('active', 'deactivated')),
	CONSTRAINT "pds_host_import_item_outcome" CHECK ("outcome" IN ('imported', 'conflict', 'invalid')),
	CONSTRAINT "pds_host_import_item_digest" CHECK (length("payload_digest") = 64)
);
--> statement-breakpoint
CREATE TABLE "pds_host_imports" (
	"id" text PRIMARY KEY,
	"host_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"export_digest" text NOT NULL,
	"expected_count" bigint NOT NULL,
	"imported_count" bigint DEFAULT 0 NOT NULL,
	"trust_unconfirmed_emails" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"command_key" text NOT NULL,
	"request" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"completed_at" bigint,
	CONSTRAINT "pds_host_import_digest" CHECK (length("export_digest") = 64),
	CONSTRAINT "pds_host_import_expected_count" CHECK ("expected_count" >= 0),
	CONSTRAINT "pds_host_import_imported_count" CHECK ("imported_count" >= 0 AND "imported_count" <= "expected_count"),
	CONSTRAINT "pds_host_import_state_check" CHECK ("state" IN ('open', 'completed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "pds_hosts" ADD COLUMN "onboarding_mode" text DEFAULT 'empty-stock' NOT NULL;--> statement-breakpoint
ALTER TABLE "pds_hosts" ADD COLUMN "import_state" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
CREATE INDEX "pds_host_import_items_outcome" ON "pds_host_import_items" ("import_id","outcome");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_import_command" ON "pds_host_imports" ("host_id","command_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pds_host_import_open" ON "pds_host_imports" ("host_id") WHERE "state" = 'open';--> statement-breakpoint
ALTER TABLE "pds_host_import_items" ADD CONSTRAINT "pds_host_import_items_import_id_pds_host_imports_id_fkey" FOREIGN KEY ("import_id") REFERENCES "pds_host_imports"("id");--> statement-breakpoint
ALTER TABLE "pds_host_imports" ADD CONSTRAINT "pds_host_imports_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");--> statement-breakpoint
ALTER TABLE "pds_host_imports" ADD CONSTRAINT "pds_host_imports_revision_fk" FOREIGN KEY ("host_id","revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "pds_hosts" ADD CONSTRAINT "pds_host_onboarding_mode" CHECK ("onboarding_mode" IN ('empty-stock', 'existing-stock'));--> statement-breakpoint
ALTER TABLE "pds_hosts" ADD CONSTRAINT "pds_host_import_state" CHECK ("import_state" IN ('none', 'pending', 'complete'));
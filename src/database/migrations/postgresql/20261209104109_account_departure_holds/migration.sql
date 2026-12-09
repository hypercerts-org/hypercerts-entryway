CREATE TABLE "account_departure_holds" (
	"did" text,
	"hosting_generation" bigint,
	"source_host_id" text NOT NULL,
	"source_revision" bigint NOT NULL,
	"operation_id" text NOT NULL,
	"reason" text NOT NULL,
	"observed_head_cid" text,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL,
	CONSTRAINT "account_departure_holds_pkey" PRIMARY KEY("did","hosting_generation"),
	CONSTRAINT "departure_hold_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_hold_timestamps" CHECK (0 <= "created_at_ms" and "created_at_ms" <= "updated_at_ms" and "updated_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
CREATE INDEX "account_departure_holds_source_host" ON "account_departure_holds" ("source_host_id");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "account_departure_holds_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "account_departure_holds_yiAiekuPOEoq_fkey" FOREIGN KEY ("operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departure_holds" ADD CONSTRAINT "departure_hold_source_revision_fk" FOREIGN KEY ("source_host_id","source_revision") REFERENCES "pds_host_revisions"("host_id","revision");
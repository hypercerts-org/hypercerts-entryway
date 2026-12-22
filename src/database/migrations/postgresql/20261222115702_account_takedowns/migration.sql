ALTER TABLE "accounts" ADD COLUMN "takedown_ref" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "takedown_sync_pending" boolean DEFAULT false NOT NULL;
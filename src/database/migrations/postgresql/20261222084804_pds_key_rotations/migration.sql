CREATE TABLE "pds_host_key_rotation_items" (
	"host_id" text,
	"did" text,
	"state" text NOT NULL,
	"reason" text,
	"signed_cid" text,
	"attempts" bigint NOT NULL,
	"next_attempt_at" bigint NOT NULL,
	"last_error" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "pds_host_key_rotation_items_pkey" PRIMARY KEY("host_id","did"),
	CONSTRAINT "pds_host_key_rotation_item_state" CHECK ("state" IN ('pending', 'verified', 'excluded', 'blocked'))
);
--> statement-breakpoint
CREATE TABLE "pds_host_key_rotations" (
	"host_id" text PRIMARY KEY,
	"state" text NOT NULL,
	"key_version" bigint NOT NULL,
	"public_key" text,
	"key_id" text,
	"nonce" text,
	"ciphertext" text,
	"tag" text,
	"updated_by_did" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"completed_at" bigint,
	CONSTRAINT "pds_host_key_rotation_state" CHECK ("state" IN ('open', 'complete', 'discarded')),
	CONSTRAINT "pds_host_key_rotation_sealed" CHECK (("key_id" IS NULL AND "nonce" IS NULL AND "ciphertext" IS NULL AND "tag" IS NULL) OR ("state" = 'open' AND "key_id" IS NOT NULL AND "nonce" IS NOT NULL AND "ciphertext" IS NOT NULL AND "tag" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "pds_host_key_rotation_items_due" ON "pds_host_key_rotation_items" ("host_id","state","next_attempt_at");--> statement-breakpoint
ALTER TABLE "pds_host_key_rotation_items" ADD CONSTRAINT "pds_host_key_rotation_items_9QwLys67YWlP_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_host_key_rotations"("host_id");--> statement-breakpoint
ALTER TABLE "pds_host_key_rotations" ADD CONSTRAINT "pds_host_key_rotations_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");
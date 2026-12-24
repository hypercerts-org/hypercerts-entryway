CREATE TABLE "operator_group_members" (
	"group_id" text,
	"did" text,
	"added_by_did" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "operator_group_members_pkey" PRIMARY KEY("group_id","did")
);
--> statement-breakpoint
CREATE TABLE "operator_group_pds_grants" (
	"group_id" text,
	"host_id" text,
	"granted_by_did" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "operator_group_pds_grants_pkey" PRIMARY KEY("group_id","host_id")
);
--> statement-breakpoint
CREATE TABLE "operator_groups" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"description" text,
	"created_by_did" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "operator_group_members_did" ON "operator_group_members" ("did");--> statement-breakpoint
CREATE UNIQUE INDEX "operator_groups_name_ci" ON "operator_groups" (lower("name"));--> statement-breakpoint
ALTER TABLE "operator_group_members" ADD CONSTRAINT "operator_group_members_group_id_operator_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "operator_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "operator_group_pds_grants" ADD CONSTRAINT "operator_group_pds_grants_group_id_operator_groups_id_fkey" FOREIGN KEY ("group_id") REFERENCES "operator_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "operator_group_pds_grants" ADD CONSTRAINT "operator_group_pds_grants_host_id_pds_hosts_id_fkey" FOREIGN KEY ("host_id") REFERENCES "pds_hosts"("id");
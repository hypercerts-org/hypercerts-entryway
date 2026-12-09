CREATE TABLE "account_departures" (
	"did" text,
	"hosting_generation" bigint,
	"source_host_id" text NOT NULL,
	"source_saved_revision" bigint NOT NULL,
	"source_effective_revision" bigint NOT NULL,
	"source_service_did" text NOT NULL,
	"source_plc_endpoint" text NOT NULL,
	"inactive_request_origin" text NOT NULL,
	"verifier_policy_generation" bigint NOT NULL,
	"verifier_policy_fingerprint" text NOT NULL,
	"inactive_deactivated_at" text NOT NULL,
	"placement_anchor_cid" text NOT NULL,
	"predecessor_cid" text NOT NULL,
	"move_cid" text NOT NULL,
	"registration_operation_id" text NOT NULL,
	"signing_operation_id" text NOT NULL,
	"settlement_operation_id" text NOT NULL,
	"signing_event_id" text NOT NULL,
	"pre_sign_observation_id" text NOT NULL,
	"observation_id" text NOT NULL,
	"head_before_cid" text NOT NULL,
	"head_after_cid" text NOT NULL,
	"before_read_at_ms" bigint NOT NULL,
	"inactive_read_at_ms" bigint NOT NULL,
	"after_read_at_ms" bigint NOT NULL,
	"settlement_attempt_id" text NOT NULL,
	"settlement_fence" bigint NOT NULL,
	"cutoff_at_ms" bigint NOT NULL,
	"proof_version" bigint NOT NULL,
	CONSTRAINT "account_departures_pkey" PRIMARY KEY("did","hosting_generation"),
	CONSTRAINT "departure_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_verifier_policy_generation" CHECK ("verifier_policy_generation" between 1 and 9007199254740991),
	CONSTRAINT "departure_settlement_fence" CHECK ("settlement_fence" between 1 and 9007199254740991),
	CONSTRAINT "departure_proof_version" CHECK ("proof_version" between 1 and 9007199254740991),
	CONSTRAINT "departure_sample_order" CHECK (0 <= "before_read_at_ms" and "before_read_at_ms" <= "inactive_read_at_ms" and "inactive_read_at_ms" <= "after_read_at_ms" and "after_read_at_ms" <= "cutoff_at_ms" and "cutoff_at_ms" <= 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "hosting_generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "custody_history" ADD CONSTRAINT "custody_history_did_id" UNIQUE("did","id");--> statement-breakpoint
ALTER TABLE "custody_observations" ADD CONSTRAINT "custody_observations_did_id" UNIQUE("did","id");--> statement-breakpoint
CREATE INDEX "account_departures_source_host" ON "account_departures" ("source_host_id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_did_accounts_did_fkey" FOREIGN KEY ("did") REFERENCES "accounts"("did");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_dym56cn8hi06_fkey" FOREIGN KEY ("registration_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_tUT1l6CuXaDM_fkey" FOREIGN KEY ("signing_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "account_departures_jctE6r8MqWCU_fkey" FOREIGN KEY ("settlement_operation_id") REFERENCES "authority_operations"("id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_source_saved_revision_fk" FOREIGN KEY ("source_host_id","source_saved_revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_source_effective_revision_fk" FOREIGN KEY ("source_host_id","source_effective_revision") REFERENCES "pds_host_revisions"("host_id","revision");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_placement_anchor_cid_fk" FOREIGN KEY ("did","placement_anchor_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_predecessor_cid_fk" FOREIGN KEY ("did","predecessor_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_move_cid_fk" FOREIGN KEY ("did","move_cid") REFERENCES "custody_operations"("did","cid");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_signing_event_id_fk" FOREIGN KEY ("did","signing_event_id") REFERENCES "custody_history"("did","id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_pre_sign_observation_id_fk" FOREIGN KEY ("did","pre_sign_observation_id") REFERENCES "custody_observations"("did","id");--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_observation_id_fk" FOREIGN KEY ("did","observation_id") REFERENCES "custody_observations"("did","id");--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_hosting_generation" CHECK ("hosting_generation" between 1 and 9007199254740991);
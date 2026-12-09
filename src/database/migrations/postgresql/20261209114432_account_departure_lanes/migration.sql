ALTER TABLE "account_departures" ADD COLUMN "custody_kind" text DEFAULT 'cooperative-plc-sign' NOT NULL;--> statement-breakpoint
ALTER TABLE "account_departures" ADD COLUMN "signer_key" text;--> statement-breakpoint
ALTER TABLE "account_departures" ALTER COLUMN "signing_operation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account_departures" ALTER COLUMN "signing_event_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account_departures" ALTER COLUMN "pre_sign_observation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_custody_kind" CHECK ("custody_kind" IN ('cooperative-plc-sign', 'user-key-signed'));--> statement-breakpoint
ALTER TABLE "account_departures" ADD CONSTRAINT "departure_custody_provenance" CHECK (("custody_kind" = 'cooperative-plc-sign' AND "signing_operation_id" IS NOT NULL AND "signing_event_id" IS NOT NULL AND "pre_sign_observation_id" IS NOT NULL AND "signer_key" IS NULL) OR ("custody_kind" = 'user-key-signed' AND "signing_operation_id" IS NULL AND "signing_event_id" IS NULL AND "pre_sign_observation_id" IS NULL AND "signer_key" IS NOT NULL AND "signer_key" <> ''));
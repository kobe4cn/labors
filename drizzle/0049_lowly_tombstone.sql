CREATE TABLE "warranty_recovery_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"claim_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"cause" text NOT NULL,
	"source" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "warranty_recovery_events_worker_id_idx" ON "warranty_recovery_events" USING btree ("worker_id");
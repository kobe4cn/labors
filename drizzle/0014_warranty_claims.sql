CREATE TABLE "warranty_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"assignment_id" text NOT NULL,
	"job_id" text NOT NULL,
	"requester_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"description" jsonb NOT NULL,
	"status" text NOT NULL,
	"raised_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	"repair_submitted_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	CONSTRAINT "warranty_claims_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
ALTER TABLE "warranty_claims" ADD CONSTRAINT "warranty_claims_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "warranty_claims_assignment_id_idx" ON "warranty_claims" USING btree ("assignment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "warranty_claims_one_open_per_assignment" ON "warranty_claims" USING btree ("assignment_id") WHERE status in ('open', 'accepted', 'repairSubmitted');
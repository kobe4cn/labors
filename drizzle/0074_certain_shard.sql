CREATE TABLE "warranty_disputes" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"claim_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"job_id" text NOT NULL,
	"raised_by" text NOT NULL,
	"raised_at" timestamp with time zone NOT NULL,
	"statement" jsonb NOT NULL,
	"photo_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"verdict_kind" text,
	"amount_cents" bigint,
	"submitted_by" text,
	"submitted_at" timestamp with time zone,
	"confirmed_by" text,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "warranty_disputes_seq_unique" UNIQUE("seq"),
	CONSTRAINT "warranty_disputes_claim_id_unique" UNIQUE("claim_id"),
	CONSTRAINT "warranty_disputes_verdict_kind_check" CHECK ("warranty_disputes"."verdict_kind" in ('refund', 'reject'))
);
--> statement-breakpoint
ALTER TABLE "warranty_disputes" ADD CONSTRAINT "warranty_disputes_claim_id_warranty_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."warranty_claims"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warranty_disputes" ADD CONSTRAINT "warranty_disputes_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;
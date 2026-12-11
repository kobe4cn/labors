CREATE TABLE "disputes" (
	"assignment_id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"job_id" text NOT NULL,
	"raised_by" text,
	"statement" jsonb,
	"photo_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rework_ordered_by" text,
	"rework_ordered_at" timestamp with time zone,
	"verdict_kind" text,
	"worker_bps" integer,
	"submitted_by" text,
	"submitted_at" timestamp with time zone,
	"confirmed_by" text,
	"confirmed_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "disputes_seq_unique" UNIQUE("seq"),
	CONSTRAINT "disputes_verdict_kind_check" CHECK ("disputes"."verdict_kind" in ('payWorker', 'refundRequester', 'split', 'rework'))
);
--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;
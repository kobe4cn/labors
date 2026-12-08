CREATE TABLE "assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"job_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"requester_id" text NOT NULL,
	"status" text NOT NULL,
	"grabbed_at" timestamp with time zone NOT NULL,
	"checked_in_at" timestamp with time zone,
	"before_photo_ref" text,
	"evidence" jsonb,
	"variations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"accepted_at" timestamp with time zone,
	CONSTRAINT "assignments_seq_unique" UNIQUE("seq"),
	CONSTRAINT "assignments_job_id_unique" UNIQUE("job_id")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"requester_id" text NOT NULL,
	"title" text NOT NULL,
	"description" jsonb NOT NULL,
	"price" bigint NOT NULL,
	"time_window_start" timestamp with time zone NOT NULL,
	"time_window_end" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "jobs_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"from_account" text NOT NULL,
	"to_account" text NOT NULL,
	"amount" bigint NOT NULL,
	"job_id" text,
	"memo" text NOT NULL,
	CONSTRAINT "ledger_entries_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"operator_id" text NOT NULL,
	"lines" jsonb NOT NULL,
	CONSTRAINT "payouts_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
CREATE TABLE "system_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"last_advanced_at" timestamp with time zone NOT NULL,
	CONSTRAINT "system_state_singleton" CHECK ("system_state"."id" = 1)
);

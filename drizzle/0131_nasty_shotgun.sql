CREATE TABLE "refund_dispatch_attempts" (
	"ledger_entry_id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error_kind" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "refund_dispatch_attempts" ADD CONSTRAINT "refund_dispatch_attempts_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refund_dispatch_attempts_job_id_next_attempt_at_idx" ON "refund_dispatch_attempts" USING btree ("job_id","next_attempt_at");
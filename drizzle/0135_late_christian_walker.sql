CREATE TABLE "gateway_refund_replay_holds" (
	"ledger_entry_id" text PRIMARY KEY NOT NULL,
	"refund_id" text NOT NULL,
	"alerted_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"attempts" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gateway_refund_replay_holds" ADD CONSTRAINT "gateway_refund_replay_holds_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;
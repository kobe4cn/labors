CREATE TABLE "gateway_refund_shortfalls" (
	"ledger_entry_id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"payment_intent_id" text NOT NULL,
	"entry_amount" bigint NOT NULL,
	"refunded_amount" bigint NOT NULL,
	"shortfall" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gateway_refund_shortfalls" ADD CONSTRAINT "gateway_refund_shortfalls_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;
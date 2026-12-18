CREATE TABLE "gateway_refund_parts" (
	"ledger_entry_id" text NOT NULL,
	"job_id" text NOT NULL,
	"payment_intent_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"reference" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "gateway_refund_parts_ledger_entry_id_payment_intent_id_pk" PRIMARY KEY("ledger_entry_id","payment_intent_id")
);
--> statement-breakpoint
ALTER TABLE "gateway_refund_parts" ADD CONSTRAINT "gateway_refund_parts_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;
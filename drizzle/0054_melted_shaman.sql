CREATE TABLE "payout_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"payout_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"worker_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"recovered" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"account_name" text NOT NULL,
	"account_number" text NOT NULL,
	"payable_entry_ids" jsonb NOT NULL,
	CONSTRAINT "payout_lines_payout_id_line_no_unique" UNIQUE("payout_id","line_no"),
	CONSTRAINT "payout_lines_status_check" CHECK ("payout_lines"."status" in ('pending', 'paid', 'failed')),
	CONSTRAINT "payout_lines_amount_check" CHECK ("payout_lines"."amount" > 0),
	CONSTRAINT "payout_lines_recovered_check" CHECK ("payout_lines"."recovered" >= 0),
	CONSTRAINT "payout_lines_payable_entry_ids_check" CHECK (jsonb_typeof("payout_lines"."payable_entry_ids") = 'array')
);
--> statement-breakpoint
ALTER TABLE "payout_lines" ADD CONSTRAINT "payout_lines_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_lines" ADD CONSTRAINT "payout_lines_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
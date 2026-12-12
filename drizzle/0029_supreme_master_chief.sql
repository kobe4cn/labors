CREATE TABLE "job_payments" (
	"job_id" text PRIMARY KEY NOT NULL,
	"payment_intent_id" text,
	"price" bigint NOT NULL,
	"fee" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "job_payments_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "job_payments_status_check" CHECK ("job_payments"."status" in ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "job_payments" ADD CONSTRAINT "job_payments_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "job_payments" ADD COLUMN "customer_id" text;--> statement-breakpoint
ALTER TABLE "job_payments" ADD COLUMN "payment_method_id" text;--> statement-breakpoint
ALTER TABLE "job_payments" ADD COLUMN "failure_reason" text;
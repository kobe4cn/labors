ALTER TABLE "job_payments" ADD COLUMN "payment_fee" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "top_ups" ADD COLUMN "payment_fee" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "job_payments" ADD CONSTRAINT "job_payments_payment_fee_check" CHECK ("job_payments"."payment_fee" >= 0);--> statement-breakpoint
ALTER TABLE "top_ups" ADD CONSTRAINT "top_ups_payment_fee_check" CHECK ("top_ups"."payment_fee" >= 0);
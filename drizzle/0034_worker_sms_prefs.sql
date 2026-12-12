ALTER TABLE "worker_profiles" ADD COLUMN "quiet_start" text;--> statement-breakpoint
ALTER TABLE "worker_profiles" ADD COLUMN "quiet_end" text;--> statement-breakpoint
ALTER TABLE "worker_profiles" ADD COLUMN "daily_sms_limit" integer;
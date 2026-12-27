ALTER TABLE "job_open_phases" ADD COLUMN "favorite_pushed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_open_phases" ADD COLUMN "priority_pushed_at" timestamp with time zone;--> statement-breakpoint
UPDATE "job_open_phases" SET "favorite_pushed_at" = "favorite_until" WHERE "favorite_until" <= now();--> statement-breakpoint
UPDATE "job_open_phases" SET "priority_pushed_at" = "priority_until" WHERE "priority_until" <= now();

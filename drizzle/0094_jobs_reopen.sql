ALTER TABLE "jobs" ADD COLUMN "reopened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "original_time_window_end" timestamp with time zone;
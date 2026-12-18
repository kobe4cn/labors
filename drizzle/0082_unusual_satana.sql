ALTER TABLE "disputes" ADD COLUMN "escalated_by" text;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "escalated_at" timestamp with time zone;
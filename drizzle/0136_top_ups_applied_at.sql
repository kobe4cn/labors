ALTER TABLE "top_ups" ADD COLUMN "applied_at" timestamp with time zone;--> statement-breakpoint
UPDATE "top_ups" SET "applied_at" = "updated_at" WHERE "status" = 'applied';

ALTER TABLE "assignments" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "assignments_job_id_active_unique" ON "assignments" USING btree ("job_id") WHERE abandoned_at IS NULL;--> statement-breakpoint
ALTER TABLE "assignments" DROP CONSTRAINT "assignments_job_id_unique";

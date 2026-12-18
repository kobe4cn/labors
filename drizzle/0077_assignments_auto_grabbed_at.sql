ALTER TABLE "assignments" ADD COLUMN "auto_grabbed_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "assignments_auto_grabbed_at_idx" ON "assignments" USING btree ("auto_grabbed_at") WHERE auto_grabbed_at IS NOT NULL;
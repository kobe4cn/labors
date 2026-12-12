DROP INDEX "notifications_user_id_idx";--> statement-breakpoint
CREATE INDEX "notifications_user_id_seq_idx" ON "notifications" USING btree ("user_id","seq");
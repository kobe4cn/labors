CREATE INDEX "notifications_user_id_seq_idx" ON "notifications" USING btree ("user_id","seq");--> statement-breakpoint
DROP INDEX "notifications_user_id_idx";
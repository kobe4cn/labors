CREATE INDEX "jobs_open_time_window_start_idx" ON "jobs" USING btree ("time_window_start") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "jobs_pending_payment_seq_idx" ON "jobs" USING btree ("seq") WHERE status = 'pendingPayment';--> statement-breakpoint
CREATE INDEX "jobs_open_unpushed_seq_idx" ON "jobs" USING btree ("seq") WHERE status = 'open' AND new_job_pushed_at IS NULL;
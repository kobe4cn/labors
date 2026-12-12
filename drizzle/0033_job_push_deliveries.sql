CREATE TABLE "job_push_deliveries" (
	"job_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"day_key" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	CONSTRAINT "job_push_deliveries_job_id_worker_id_pk" PRIMARY KEY("job_id","worker_id")
);
--> statement-breakpoint
ALTER TABLE "job_push_deliveries" ADD CONSTRAINT "job_push_deliveries_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_push_deliveries" ADD CONSTRAINT "job_push_deliveries_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_push_deliveries_worker_day_idx" ON "job_push_deliveries" USING btree ("worker_id","day_key");
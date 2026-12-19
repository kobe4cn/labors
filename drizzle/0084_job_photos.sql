CREATE TABLE "job_photos" (
	"job_id" text NOT NULL,
	"ref" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "job_photos_job_id_position_pk" PRIMARY KEY("job_id","position"),
	CONSTRAINT "job_photos_ref_unique" UNIQUE("ref")
);
--> statement-breakpoint
ALTER TABLE "job_photos" ADD CONSTRAINT "job_photos_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;
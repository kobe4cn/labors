CREATE TABLE "job_refunded_notices" (
	"job_id" text NOT NULL,
	"last_entry_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "job_refunded_notices_job_id_last_entry_id_pk" PRIMARY KEY("job_id","last_entry_id")
);

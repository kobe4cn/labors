CREATE TABLE "dispute_loss_events" (
	"assignment_id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"worker_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "dispute_loss_events_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
ALTER TABLE "dispute_loss_events" ADD CONSTRAINT "dispute_loss_events_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dispute_loss_events_worker_id_idx" ON "dispute_loss_events" USING btree ("worker_id");
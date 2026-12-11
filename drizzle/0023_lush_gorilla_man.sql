CREATE TABLE "ratings" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"assignment_id" text NOT NULL,
	"rater_side" text NOT NULL,
	"rater_id" text NOT NULL,
	"ratee_id" text NOT NULL,
	"score" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ratings_seq_unique" UNIQUE("seq"),
	CONSTRAINT "ratings_assignment_rater_side_unique" UNIQUE("assignment_id","rater_side"),
	CONSTRAINT "ratings_rater_side_check" CHECK ("ratings"."rater_side" in ('worker', 'requester')),
	CONSTRAINT "ratings_score_check" CHECK ("ratings"."score" between 1 and 5)
);
--> statement-breakpoint
ALTER TABLE "ratings" ADD CONSTRAINT "ratings_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ratings_ratee_id_idx" ON "ratings" USING btree ("ratee_id");
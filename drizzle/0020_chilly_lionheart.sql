CREATE TABLE "warranty_repairs" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"claim_id" text NOT NULL,
	"job_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"fee" bigint NOT NULL,
	"status" text NOT NULL,
	"assigned_by" text NOT NULL,
	"assigned_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "warranty_repairs_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
ALTER TABLE "warranty_repairs" ADD CONSTRAINT "warranty_repairs_claim_id_warranty_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."warranty_claims"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "warranty_repairs_claim_id_idx" ON "warranty_repairs" USING btree ("claim_id");--> statement-breakpoint
CREATE UNIQUE INDEX "warranty_repairs_one_active_per_claim" ON "warranty_repairs" USING btree ("claim_id") WHERE status in ('assigned', 'submitted');
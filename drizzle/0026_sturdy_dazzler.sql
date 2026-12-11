CREATE TABLE "worker_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"worker_id" text NOT NULL,
	"type_id" text NOT NULL,
	"licence_number" text NOT NULL,
	"photo_ref" text NOT NULL,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"submitted_at" timestamp with time zone NOT NULL,
	"seq" bigserial NOT NULL,
	CONSTRAINT "worker_credentials_seq_unique" UNIQUE("seq"),
	CONSTRAINT "worker_credentials_status_check" CHECK ("worker_credentials"."status" in ('pending', 'verified', 'rejected')),
	CONSTRAINT "worker_credentials_verified_needs_expiry" CHECK ("worker_credentials"."status" <> 'verified' OR "worker_credentials"."expires_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "worker_credentials" ADD CONSTRAINT "worker_credentials_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_credentials" ADD CONSTRAINT "worker_credentials_type_id_credential_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."credential_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_credentials_worker_id_idx" ON "worker_credentials" USING btree ("worker_id");--> statement-breakpoint
CREATE UNIQUE INDEX "worker_credentials_one_pending_per_type" ON "worker_credentials" USING btree ("worker_id","type_id") WHERE status = 'pending';
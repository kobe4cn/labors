CREATE TABLE "worker_identity_verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"worker_id" text NOT NULL,
	"document_type" text NOT NULL,
	"expires_on" date NOT NULL,
	"id_photo_ref" text NOT NULL,
	"selfie_ref" text NOT NULL,
	"status" text NOT NULL,
	"reject_reason" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"submitted_at" timestamp with time zone NOT NULL,
	"id_photo_deleted_at" timestamp with time zone,
	"legal_name_enc" text,
	"id_number_enc" text,
	"seq" bigserial NOT NULL,
	CONSTRAINT "worker_identity_verifications_seq_unique" UNIQUE("seq"),
	CONSTRAINT "worker_identity_verifications_document_type_check" CHECK ("worker_identity_verifications"."document_type" in ('nz_driver_licence', 'passport')),
	CONSTRAINT "worker_identity_verifications_status_check" CHECK ("worker_identity_verifications"."status" in ('pending', 'verified', 'rejected')),
	CONSTRAINT "worker_identity_verifications_verified_needs_ciphertext" CHECK ("worker_identity_verifications"."status" <> 'verified' OR ("worker_identity_verifications"."legal_name_enc" IS NOT NULL AND "worker_identity_verifications"."id_number_enc" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD CONSTRAINT "worker_identity_verifications_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_identity_verifications_worker_id_seq_idx" ON "worker_identity_verifications" USING btree ("worker_id","seq");--> statement-breakpoint
CREATE INDEX "worker_identity_verifications_id_photo_ref_idx" ON "worker_identity_verifications" USING btree ("id_photo_ref");--> statement-breakpoint
CREATE INDEX "worker_identity_verifications_selfie_ref_idx" ON "worker_identity_verifications" USING btree ("selfie_ref");--> statement-breakpoint
CREATE INDEX "worker_identity_verifications_id_photo_not_deleted_idx" ON "worker_identity_verifications" USING btree ("id_photo_deleted_at") WHERE id_photo_deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "worker_identity_verifications_one_pending_per_worker" ON "worker_identity_verifications" USING btree ("worker_id") WHERE status = 'pending';
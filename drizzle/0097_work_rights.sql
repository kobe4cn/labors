ALTER TABLE "worker_identity_verifications" ADD COLUMN "work_rights_type" text;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "passport_country" text;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "work_rights_proof_ref" text;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "work_rights_proof_deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "visa_expires_on" date;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "visa_number_enc" text;--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD COLUMN "work_rights_expiry_notified_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "worker_identity_verifications_work_rights_proof_ref_idx" ON "worker_identity_verifications" USING btree ("work_rights_proof_ref");--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD CONSTRAINT "worker_identity_verifications_work_rights_type_check" CHECK ("worker_identity_verifications"."work_rights_type" IS NULL OR "worker_identity_verifications"."work_rights_type" in ('citizen', 'resident_visa', 'open_work_visa'));--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD CONSTRAINT "worker_identity_verifications_passport_country_check" CHECK ("worker_identity_verifications"."passport_country" IS NULL OR ("worker_identity_verifications"."document_type" = 'passport' AND "worker_identity_verifications"."passport_country" in ('nz', 'au', 'other')));--> statement-breakpoint
ALTER TABLE "worker_identity_verifications" ADD CONSTRAINT "worker_identity_verifications_work_rights_visa_fields_check" CHECK (("worker_identity_verifications"."work_rights_type" in ('citizen', 'resident_visa') AND "worker_identity_verifications"."visa_expires_on" IS NULL AND "worker_identity_verifications"."visa_number_enc" IS NULL)
          OR ("worker_identity_verifications"."work_rights_type" = 'open_work_visa' AND ("worker_identity_verifications"."status" <> 'verified' OR ("worker_identity_verifications"."visa_expires_on" IS NOT NULL AND "worker_identity_verifications"."visa_number_enc" IS NOT NULL)))
          OR "worker_identity_verifications"."work_rights_type" IS NULL);
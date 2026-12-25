ALTER TABLE "warranty_claims" ADD COLUMN "repair_note" jsonb;--> statement-breakpoint
ALTER TABLE "warranty_claims" ADD COLUMN "repair_photo_refs" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "categories" ADD COLUMN "fee_follows_global" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "categories" SET "fee_follows_global" = true WHERE "fee_bps" = 500 AND "fee_fixed" = 30

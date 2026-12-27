ALTER TABLE "categories" ADD COLUMN "payment_fee_mode" text DEFAULT 'global' NOT NULL;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "payment_fee_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "payment_fee_fixed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_payment_fee_mode_check" CHECK ("categories"."payment_fee_mode" in ('global', 'custom', 'off'));--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_payment_fee_bps_check" CHECK ("categories"."payment_fee_bps" >= 0);--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_payment_fee_fixed_check" CHECK ("categories"."payment_fee_fixed" >= 0);
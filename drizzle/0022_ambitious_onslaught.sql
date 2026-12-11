ALTER TABLE "jobs" ADD COLUMN "dropoff_street" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "dropoff_suburb" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "dropoff_city" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "dropoff_postcode" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pickup_reference" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cargo_size" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cargo_weight_kg" integer;
CREATE TABLE "worker_profiles" (
	"user_id" text PRIMARY KEY NOT NULL,
	"home_suburb" text NOT NULL,
	"home_city" text NOT NULL,
	"radius_km" integer NOT NULL,
	"category_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"equipment" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "worker_profiles_radius_check" CHECK ("worker_profiles"."radius_km" > 0)
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "required_equipment" jsonb;--> statement-breakpoint
ALTER TABLE "worker_profiles" ADD CONSTRAINT "worker_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
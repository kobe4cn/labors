CREATE TABLE "auto_grab_rules" (
	"user_id" text PRIMARY KEY NOT NULL,
	"category_ids" jsonb NOT NULL,
	"area_mode" text NOT NULL,
	"max_distance_km" integer,
	"min_price_cents" integer NOT NULL,
	"days" jsonb NOT NULL,
	"start_time" text NOT NULL,
	"end_time" text NOT NULL,
	"daily_cap" integer NOT NULL,
	"min_interval_minutes" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auto_grab_rules_area_mode_check" CHECK ("auto_grab_rules"."area_mode" in ('serviceArea', 'maxDistance')),
	CONSTRAINT "auto_grab_rules_min_price_check" CHECK ("auto_grab_rules"."min_price_cents" >= 0),
	CONSTRAINT "auto_grab_rules_daily_cap_check" CHECK ("auto_grab_rules"."daily_cap" >= 0),
	CONSTRAINT "auto_grab_rules_min_interval_check" CHECK ("auto_grab_rules"."min_interval_minutes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "auto_grab_rules" ADD CONSTRAINT "auto_grab_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
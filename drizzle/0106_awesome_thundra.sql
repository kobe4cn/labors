CREATE TABLE "worker_availability" (
	"user_id" text PRIMARY KEY NOT NULL,
	"weekly" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unavailable_dates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auto_grab_rules" ADD COLUMN "slot_mode" text DEFAULT 'custom' NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_availability" ADD CONSTRAINT "worker_availability_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auto_grab_rules" ADD CONSTRAINT "auto_grab_rules_slot_mode_check" CHECK ("auto_grab_rules"."slot_mode" in ('custom', 'availability'));
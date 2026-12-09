CREATE TABLE "organization_members" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"seq" bigserial NOT NULL,
	CONSTRAINT "organization_members_seq_unique" UNIQUE("seq"),
	CONSTRAINT "organization_members_org_user_unique" UNIQUE("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"name" text NOT NULL,
	"nzbn" text NOT NULL,
	"gst_number" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "organizations_seq_unique" UNIQUE("seq")
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "published_by" text;
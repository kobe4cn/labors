CREATE TABLE "otp_challenges" (
	"phone" text PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_sent_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"phone" text NOT NULL,
	"role" text NOT NULL,
	"lang" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "users_seq_unique" UNIQUE("seq"),
	CONSTRAINT "users_phone_unique" UNIQUE("phone")
);

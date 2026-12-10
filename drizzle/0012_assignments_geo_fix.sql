ALTER TABLE "assignments" ADD COLUMN "check_in_lat" double precision;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "check_in_lng" double precision;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "check_in_accuracy_m" integer;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "check_in_located_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "evidence_lat" double precision;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "evidence_lng" double precision;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "evidence_accuracy_m" integer;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "evidence_located_at" timestamp with time zone;
CREATE TABLE "top_ups" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"job_id" text NOT NULL,
	"kind" text NOT NULL,
	"assignment_id" text,
	"variation_index" integer,
	"new_price" bigint,
	"amount" bigint NOT NULL,
	"fee" bigint NOT NULL,
	"payment_intent_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"refund_reference" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "top_ups_seq_unique" UNIQUE("seq"),
	CONSTRAINT "top_ups_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "top_ups_status_check" CHECK ("top_ups"."status" in ('pending', 'applied', 'void', 'refunded')),
	CONSTRAINT "top_ups_kind_shape_check" CHECK (("top_ups"."kind" = 'price_change' and "top_ups"."assignment_id" is null and "top_ups"."variation_index" is null and "top_ups"."new_price" is not null) or ("top_ups"."kind" = 'variation' and "top_ups"."assignment_id" is not null and "top_ups"."variation_index" is not null and "top_ups"."new_price" is null)),
	CONSTRAINT "top_ups_amount_check" CHECK ("top_ups"."amount" > 0 and "top_ups"."fee" >= 0 and ("top_ups"."new_price" is null or "top_ups"."new_price" > 0) and ("top_ups"."variation_index" is null or "top_ups"."variation_index" >= 0))
);
--> statement-breakpoint
ALTER TABLE "top_ups" ADD CONSTRAINT "top_ups_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "top_ups" ADD CONSTRAINT "top_ups_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "top_ups_price_change_pending_unique" ON "top_ups" USING btree ("job_id") WHERE kind = 'price_change' and status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "top_ups_variation_pending_unique" ON "top_ups" USING btree ("assignment_id","variation_index") WHERE kind = 'variation' and status = 'pending';
CREATE TABLE "gateway_refund_events" (
	"refund_id" text PRIMARY KEY NOT NULL,
	"payment_intent_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"origin" text NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "gateway_refund_events_origin_check" CHECK ("gateway_refund_events"."origin" in ('platform', 'external')),
	CONSTRAINT "gateway_refund_events_status_check" CHECK ("gateway_refund_events"."status" in ('succeeded', 'pending', 'failed', 'canceled', 'requires_action'))
);

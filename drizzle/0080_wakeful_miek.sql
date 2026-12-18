CREATE TABLE "gateway_refund_registrations" (
	"id" text PRIMARY KEY NOT NULL,
	"ledger_entry_id" text NOT NULL,
	"job_id" text NOT NULL,
	"payment_intent_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"refund_id" text NOT NULL,
	"reason" text NOT NULL,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "gateway_refund_registrations_refund_id_unique" UNIQUE("refund_id")
);
--> statement-breakpoint
ALTER TABLE "gateway_refund_registrations" ADD CONSTRAINT "gateway_refund_registrations_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- gateway_refund_registrations 只允许插入（网关外退款登记是 Operator
-- 对已发生的退款做的审计记录，#1995，写法同 0047 的 recovery_actions）：
-- 任何改动或移除既有记录的尝试都会中断当前事务。全表清空不会触发行级
-- 触发器，所以测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION gateway_refund_registrations_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'gateway_refund_registrations is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER gateway_refund_registrations_append_only_trigger
BEFORE UPDATE OR DELETE ON gateway_refund_registrations
FOR EACH ROW
EXECUTE FUNCTION gateway_refund_registrations_append_only();

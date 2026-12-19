CREATE TABLE "gateway_refund_voids" (
	"id" text PRIMARY KEY NOT NULL,
	"ledger_entry_id" text NOT NULL,
	"refund_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"refunded_at" timestamp with time zone NOT NULL,
	"operator_id" text NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gateway_refunds" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gateway_refund_voids" ADD CONSTRAINT "gateway_refund_voids_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- drizzle-kit 拿不到主键名，删主键的那句它生成为注释，下面手写（约束名
-- 是 0000 建表时的默认名）。顺序：先接上部分唯一索引再拆旧主键，未作废
-- 的行仍然每个分录至多一条，唯一性全程不落空（写法同 0030；这条语句的
-- 放行见 app/db/migration-safety.ts 的白名单）。
CREATE UNIQUE INDEX "gateway_refunds_active_entry_unique" ON "gateway_refunds" USING btree ("ledger_entry_id") WHERE voided_at is null;--> statement-breakpoint
ALTER TABLE "gateway_refunds" DROP CONSTRAINT "gateway_refunds_pkey";--> statement-breakpoint
-- gateway_refund_voids 只允许插入（作废记录是对已发生作废的审计，#2342，
-- 写法同 0080 的 gateway_refund_registrations）：任何改动或移除既有记录
-- 的尝试都会中断当前事务。全表清空不会触发行级触发器，所以测试清数据
-- 不受影响（app/db/test-db.ts）。
CREATE FUNCTION gateway_refund_voids_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'gateway_refund_voids is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER gateway_refund_voids_append_only_trigger
BEFORE UPDATE OR DELETE ON gateway_refund_voids
FOR EACH ROW
EXECUTE FUNCTION gateway_refund_voids_append_only();

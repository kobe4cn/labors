ALTER TABLE "gateway_refund_parts" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
-- drizzle-kit 拿不到主键名，删主键的那句它生成为注释并排在最前，下面
-- 手写并调整顺序（约束名是 0078 建表时 drizzle 的默认名）。顺序：先接上部分唯一
-- 索引再拆旧主键，未作废的行仍然每个 (分录, PaymentIntent) 至多一条，
-- 唯一性全程不落空（写法同 0085；这条语句的放行见
-- app/db/migration-safety.ts 的白名单）。
CREATE UNIQUE INDEX "gateway_refund_parts_active_unique" ON "gateway_refund_parts" USING btree ("ledger_entry_id","payment_intent_id") WHERE voided_at is null;--> statement-breakpoint
ALTER TABLE "gateway_refund_parts" DROP CONSTRAINT "gateway_refund_parts_ledger_entry_id_payment_intent_id_pk";

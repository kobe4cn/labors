CREATE TABLE "guarantee_offline_transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"ledger_entry_id" text NOT NULL,
	"job_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"transfer_date" date NOT NULL,
	"bank_reference" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "guarantee_offline_transfers_ledger_entry_id_unique" UNIQUE("ledger_entry_id"),
	CONSTRAINT "guarantee_offline_transfers_amount_check" CHECK (amount > 0)
);
--> statement-breakpoint
ALTER TABLE "guarantee_offline_transfers" ADD CONSTRAINT "guarantee_offline_transfers_ledger_entry_id_ledger_entries_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Guarantee 线下转账登记只允许插入（#3055：登记是财务的最终确认，改动
-- 或移除既有登记会破坏「已线下转账」的互斥判定；写法同
-- drizzle/0107_lean_black_cat.sql 的 audit_log）：任何 UPDATE / DELETE
-- 都会中断当前事务。全表清空不会触发行级触发器，测试清数据不受影响
-- （app/db/test-db.ts）。
CREATE FUNCTION guarantee_offline_transfers_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'guarantee_offline_transfers is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guarantee_offline_transfers_append_only_trigger
BEFORE UPDATE OR DELETE ON guarantee_offline_transfers
FOR EACH ROW
EXECUTE FUNCTION guarantee_offline_transfers_append_only();
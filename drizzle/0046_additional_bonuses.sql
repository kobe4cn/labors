CREATE TABLE "additional_bonuses" (
	"id" text PRIMARY KEY NOT NULL,
	"worker_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"reason" text NOT NULL,
	"operator_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "additional_bonuses_amount_check" CHECK ("additional_bonuses"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "additional_bonuses" ADD CONSTRAINT "additional_bonuses_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "additional_bonuses" ADD CONSTRAINT "additional_bonuses_operator_id_users_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- additional_bonuses 只允许插入（Additional Bonus 是已发生的资金动作的
-- 审计记录，写法同 drizzle/0001_ledger_append_only.sql）：任何改动或
-- 移除既有记录的尝试都会中断当前事务。全表清空不会触发行级触发器，
-- 所以测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION additional_bonuses_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'additional_bonuses is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER additional_bonuses_append_only_trigger
BEFORE UPDATE OR DELETE ON additional_bonuses
FOR EACH ROW
EXECUTE FUNCTION additional_bonuses_append_only();

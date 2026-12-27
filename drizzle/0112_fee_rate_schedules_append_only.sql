-- fee_rate_schedules 只允许插入（费率历史是「当时收多少」的唯一依据，
-- 写法同 drizzle/0046_additional_bonuses.sql）：任何改动或移除既有记录
-- 的尝试都会中断当前事务。全表清空不会触发行级触发器，所以测试清数据
-- 不受影响（scripts/reuse-db.ts 的 resetFeeRateSchedules 靠这一点清表）。
CREATE FUNCTION fee_rate_schedules_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'fee_rate_schedules is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fee_rate_schedules_append_only_trigger
BEFORE UPDATE OR DELETE ON fee_rate_schedules
FOR EACH ROW
EXECUTE FUNCTION fee_rate_schedules_append_only();

-- 账本只允许插入（app/core/ledger.ts「账本只追加」、ADR 0004）：
-- 任何改动或移除既有条目的尝试都会中断当前事务。
-- 全表清空不会触发行级触发器，所以测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION ledger_entries_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only_trigger
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW
EXECUTE FUNCTION ledger_entries_append_only();

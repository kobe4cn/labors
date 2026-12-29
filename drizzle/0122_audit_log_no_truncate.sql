-- audit_log 挡全表清空（AUD-014，#3315）：0107 的行级触发器只挂在改写与
-- 移除上，清空全表不触发行级触发器，会绕过只追加保护。这里补一条语句级
-- 触发器，报错文本沿用 audit_log is append-only。不选撤销权限：应用、迁移
-- 和测试用的是同一个属主角色，撤销权限对属主无效（人在票上决定「A」）。
CREATE FUNCTION audit_log_no_truncate() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate_trigger BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_no_truncate();--> statement-breakpoint
-- 表注释同步（0107 写的注释只提了改写与移除）
COMMENT ON TABLE audit_log IS '统一审计记录：谁对谁的什么数据做了什么，只存 ID 和动作、不复制数据内容，只追加（触发器拒绝改写、移除与清空）。保存 7 年；到期删除不在首发范围。';

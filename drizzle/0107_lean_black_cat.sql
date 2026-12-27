CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"action" text NOT NULL,
	"subject_type" text,
	"subject_id" text,
	"object_type" text,
	"object_id" text,
	"scope_organization_id" text,
	"reason" text,
	CONSTRAINT "audit_log_actor_kind_check" CHECK ("audit_log"."actor_kind" in ('user', 'system')),
	CONSTRAINT "audit_log_actor_check" CHECK (("audit_log"."actor_kind" = 'system' and "audit_log"."actor_user_id" is null) or ("audit_log"."actor_kind" = 'user' and "audit_log"."actor_user_id" is not null)),
	CONSTRAINT "audit_log_subject_type_check" CHECK ("audit_log"."subject_type" is null or "audit_log"."subject_type" in ('user', 'organization')),
	CONSTRAINT "audit_log_subject_check" CHECK (("audit_log"."subject_type" is null and "audit_log"."subject_id" is null) or ("audit_log"."subject_type" is not null and "audit_log"."subject_id" is not null))
);
--> statement-breakpoint
CREATE INDEX "audit_log_occurred_at_idx" ON "audit_log" USING btree ("occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_log_actor_user_id_occurred_at_idx" ON "audit_log" USING btree ("actor_user_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_log_subject_id_occurred_at_idx" ON "audit_log" USING btree ("subject_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_log_action_occurred_at_idx" ON "audit_log" USING btree ("action","occurred_at" DESC NULLS LAST);--> statement-breakpoint
-- audit_log 只允许插入（ADR 0027「Audit Log」：审计记录只追加、不能修
-- 改，用于追责和隐私问询；写法同 drizzle/0073_worker_ban_events.sql）：
-- 任何改动或移除既有记录的尝试都会中断当前事务。全表清空不会触发行级
-- 触发器，测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only_trigger
BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW
EXECUTE FUNCTION audit_log_append_only();--> statement-breakpoint
-- 保存期限写在表注释里（ADR 0027：审计要长期保存）
COMMENT ON TABLE audit_log IS '统一审计记录：谁对谁的什么数据做了什么，只存 ID 和动作、不复制数据内容，只追加（触发器拒绝 UPDATE / DELETE）。保存 7 年；到期删除不在首发范围。';

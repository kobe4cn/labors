CREATE TABLE "worker_ban_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"worker_id" text NOT NULL,
	"action" text NOT NULL,
	"operator_id" text NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "worker_ban_events_action_check" CHECK ("worker_ban_events"."action" in ('ban', 'unban'))
);
--> statement-breakpoint
ALTER TABLE "worker_ban_events" ADD CONSTRAINT "worker_ban_events_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_ban_events_worker_id_seq_idx" ON "worker_ban_events" USING btree ("worker_id","seq");--> statement-breakpoint
-- worker_ban_events 只允许插入（下 Ban 与解除是审计记录，GLOSSARY
-- 「Ban」：下和解除都留记录，状态由最后一条事件推出，不靠删或改旧
-- 事件；写法同 drizzle/0057_bad_faith_flag_events.sql）：任何改动或
-- 移除既有记录的尝试都会中断当前事务。全表清空不会触发行级触发器，
-- 测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION worker_ban_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'worker_ban_events is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER worker_ban_events_append_only_trigger
BEFORE UPDATE OR DELETE ON worker_ban_events
FOR EACH ROW
EXECUTE FUNCTION worker_ban_events_append_only();
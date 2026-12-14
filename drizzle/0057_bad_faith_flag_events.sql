CREATE TABLE "bad_faith_flag_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"requester_id" text NOT NULL,
	"action" text NOT NULL,
	"assignment_id" text,
	"operator_id" text NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "bad_faith_flag_events_action_check" CHECK ("bad_faith_flag_events"."action" in ('flag', 'revoke'))
);
--> statement-breakpoint
CREATE INDEX "bad_faith_flag_events_requester_id_seq_idx" ON "bad_faith_flag_events" USING btree ("requester_id","seq");--> statement-breakpoint
-- bad_faith_flag_events 只允许插入（打标记与撤销是审计记录，GLOSSARY
-- 「Bad-faith Flag」：打和撤都留记录，撤不靠删或改旧事件；写法同
-- drizzle/0047_recovery_actions.sql）：任何改动或移除既有记录的尝试都会
-- 中断当前事务。全表清空不会触发行级触发器，测试清数据不受影响
-- （app/db/test-db.ts）。
CREATE FUNCTION bad_faith_flag_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'bad_faith_flag_events is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER bad_faith_flag_events_append_only_trigger
BEFORE UPDATE OR DELETE ON bad_faith_flag_events
FOR EACH ROW
EXECUTE FUNCTION bad_faith_flag_events_append_only();

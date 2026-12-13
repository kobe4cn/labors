CREATE TABLE "recovery_actions" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"worker_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint,
	"reason" text NOT NULL,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "recovery_actions_seq_unique" UNIQUE("seq"),
	CONSTRAINT "recovery_actions_kind_check" CHECK ("recovery_actions"."kind" in ('write_off', 'collection', 'collecting')),
	CONSTRAINT "recovery_actions_amount_check" CHECK (("recovery_actions"."kind" = 'collecting' and "recovery_actions"."amount" is null) or ("recovery_actions"."kind" in ('write_off', 'collection') and "recovery_actions"."amount" is not null and "recovery_actions"."amount" > 0))
);
--> statement-breakpoint
ALTER TABLE "recovery_actions" ADD CONSTRAINT "recovery_actions_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_actions" ADD CONSTRAINT "recovery_actions_operator_id_users_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- recovery_actions 只允许插入（处理记录是已发生的资金动作的审计记录，
-- ADR 0012，写法同 drizzle/0001_ledger_append_only.sql）：任何改动或
-- 移除既有记录的尝试都会中断当前事务。全表清空不会触发行级触发器，
-- 所以测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION recovery_actions_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'recovery_actions is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER recovery_actions_append_only_trigger
BEFORE UPDATE OR DELETE ON recovery_actions
FOR EACH ROW
EXECUTE FUNCTION recovery_actions_append_only();

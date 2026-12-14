CREATE TABLE "payout_line_results" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"payout_line_id" text NOT NULL,
	"outcome" text NOT NULL,
	"bank_reference" text,
	"reason" text,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "payout_line_results_seq_unique" UNIQUE("seq"),
	CONSTRAINT "payout_line_results_outcome_check" CHECK ("payout_line_results"."outcome" in ('paid', 'failed')),
	CONSTRAINT "payout_line_results_reason_check" CHECK (("payout_line_results"."outcome" = 'paid' and "payout_line_results"."reason" is null) or ("payout_line_results"."outcome" = 'failed' and "payout_line_results"."reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "payout_line_results" ADD CONSTRAINT "payout_line_results_payout_line_id_payout_lines_id_fk" FOREIGN KEY ("payout_line_id") REFERENCES "public"."payout_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_line_results" ADD CONSTRAINT "payout_line_results_operator_id_users_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- payout_line_results 只允许插入（转账结果登记是已发生的资金动作的审计
-- 记录，ADR 0015，写法同 drizzle/0047_recovery_actions.sql）：任何改动或
-- 移除既有记录的尝试都会中断当前事务。全表清空不会触发行级触发器，
-- 所以测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION payout_line_results_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payout_line_results is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payout_line_results_append_only_trigger
BEFORE UPDATE OR DELETE ON payout_line_results
FOR EACH ROW
EXECUTE FUNCTION payout_line_results_append_only();

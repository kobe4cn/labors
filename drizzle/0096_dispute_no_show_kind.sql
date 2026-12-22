CREATE TABLE "no_show_verdict_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"assignment_id" text NOT NULL,
	"verdict_kind" text NOT NULL,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "no_show_verdict_events_verdict_kind_check" CHECK ("no_show_verdict_events"."verdict_kind" in ('noShowOverturned', 'noShowUpheld'))
);
--> statement-breakpoint
ALTER TABLE "disputes" DROP CONSTRAINT "disputes_verdict_kind_check";--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "kind" text DEFAULT 'rejection' NOT NULL;--> statement-breakpoint
ALTER TABLE "no_show_verdict_events" ADD CONSTRAINT "no_show_verdict_events_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "no_show_verdict_events_assignment_id_seq_idx" ON "no_show_verdict_events" USING btree ("assignment_id","seq");--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_kind_check" CHECK ("disputes"."kind" in ('rejection', 'noShow'));--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_verdict_kind_check" CHECK ("disputes"."verdict_kind" in ('payWorker', 'refundRequester', 'split', 'rework', 'noShowOverturned', 'noShowUpheld'));--> statement-breakpoint
-- no_show_verdict_events 只允许插入（#2559：No-show 裁定的审计记录，
-- 写法同 drizzle/0088_graceful_black_bolt.sql）：任何改动或移除既有留痕
-- 的尝试都会中断当前事务。全表清空不会触发行级触发器，测试清数据不受
-- 影响（app/db/test-db.ts）。
CREATE FUNCTION no_show_verdict_events_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'no_show_verdict_events is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER no_show_verdict_events_append_only_trigger
BEFORE UPDATE OR DELETE ON no_show_verdict_events
FOR EACH ROW
EXECUTE FUNCTION no_show_verdict_events_append_only();

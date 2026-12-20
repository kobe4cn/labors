CREATE TABLE "dispute_verdict_rejections" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"assignment_id" text NOT NULL,
	"verdict_kind" text NOT NULL,
	"worker_bps" integer,
	"submitted_by" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"rejected_by" text NOT NULL,
	"rejected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dispute_verdict_rejections_verdict_kind_check" CHECK ("dispute_verdict_rejections"."verdict_kind" in ('payWorker', 'refundRequester', 'split', 'rework')),
	CONSTRAINT "dispute_verdict_rejections_worker_bps_check" CHECK ("dispute_verdict_rejections"."worker_bps" is null or "dispute_verdict_rejections"."worker_bps" between 1 and 9999)
);
--> statement-breakpoint
ALTER TABLE "dispute_verdict_rejections" ADD CONSTRAINT "dispute_verdict_rejections_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dispute_verdict_rejections_assignment_id_seq_idx" ON "dispute_verdict_rejections" USING btree ("assignment_id","seq");--> statement-breakpoint
-- dispute_verdict_rejections 只允许插入（#2395：驳回留痕是审计记录，
-- #433 决定只存不显示，写法同 drizzle/0057_bad_faith_flag_events.sql）：
-- 任何改动或移除既有留痕的尝试都会中断当前事务。全表清空不会触发行级
-- 触发器，测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION dispute_verdict_rejections_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'dispute_verdict_rejections is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER dispute_verdict_rejections_append_only_trigger
BEFORE UPDATE OR DELETE ON dispute_verdict_rejections
FOR EACH ROW
EXECUTE FUNCTION dispute_verdict_rejections_append_only();

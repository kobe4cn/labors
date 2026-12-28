CREATE TABLE "warranty_dispute_verdict_rejections" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"dispute_id" text NOT NULL,
	"claim_id" text NOT NULL,
	"verdict_kind" text NOT NULL,
	"amount_cents" bigint,
	"submitted_by" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"rejected_by" text NOT NULL,
	"rejected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "warranty_dispute_verdict_rejections_verdict_kind_check" CHECK ("warranty_dispute_verdict_rejections"."verdict_kind" in ('refund', 'reject')),
	CONSTRAINT "warranty_dispute_verdict_rejections_amount_cents_check" CHECK (("warranty_dispute_verdict_rejections"."verdict_kind" = 'refund' and "warranty_dispute_verdict_rejections"."amount_cents" is not null) or ("warranty_dispute_verdict_rejections"."verdict_kind" = 'reject' and "warranty_dispute_verdict_rejections"."amount_cents" is null))
);
--> statement-breakpoint
ALTER TABLE "warranty_dispute_verdict_rejections" ADD CONSTRAINT "warranty_dispute_verdict_rejections_dispute_id_warranty_disputes_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."warranty_disputes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "warranty_dispute_verdict_rejections_claim_id_seq_idx" ON "warranty_dispute_verdict_rejections" USING btree ("claim_id","seq");--> statement-breakpoint
-- warranty_dispute_verdict_rejections 只允许插入（#3242：驳回留痕是那次
-- 提交唯一的留痕去处，写法同 dispute_verdict_rejections 的 0088）：
-- 任何改动或移除既有留痕的尝试都会中断当前事务。全表清空不会触发行级
-- 触发器，测试清数据不受影响（app/db/test-db.ts）。
CREATE FUNCTION warranty_dispute_verdict_rejections_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'warranty_dispute_verdict_rejections is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER warranty_dispute_verdict_rejections_append_only_trigger
BEFORE UPDATE OR DELETE ON warranty_dispute_verdict_rejections
FOR EACH ROW
EXECUTE FUNCTION warranty_dispute_verdict_rejections_append_only();

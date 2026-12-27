CREATE TABLE "category_fee_changes" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"category_id" text NOT NULL,
	"field" text NOT NULL,
	"old_value" jsonb NOT NULL,
	"new_value" jsonb NOT NULL,
	"operator_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "category_fee_changes_field_check" CHECK ("category_fee_changes"."field" in ('service_fee', 'payment_fee'))
);
--> statement-breakpoint
ALTER TABLE "category_fee_changes" ADD CONSTRAINT "category_fee_changes_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "category_fee_changes_category_id_seq_idx" ON "category_fee_changes" USING btree ("category_id","seq");--> statement-breakpoint
-- category_fee_changes 只允许插入（#3053，写法照 drizzle/0047）：费率
-- 修改记录是已发生的配置变更的历史，任何改写或移除既有记录的尝试都会
-- 中断当前事务。全表清空不会触发行级触发器，所以测试清数据不受影响
-- （app/db/test-db.ts）。
CREATE FUNCTION category_fee_changes_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'category_fee_changes is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER category_fee_changes_append_only_trigger
BEFORE UPDATE OR DELETE ON category_fee_changes
FOR EACH ROW
EXECUTE FUNCTION category_fee_changes_append_only();

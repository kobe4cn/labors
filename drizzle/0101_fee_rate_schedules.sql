CREATE TABLE "fee_rate_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"service_fee_bps" integer NOT NULL,
	"service_fee_fixed" integer NOT NULL,
	"payment_fee_bps" integer NOT NULL,
	"payment_fee_fixed" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "fee_rate_schedules_service_fee_bps_check" CHECK ("fee_rate_schedules"."service_fee_bps" >= 0),
	CONSTRAINT "fee_rate_schedules_service_fee_fixed_check" CHECK ("fee_rate_schedules"."service_fee_fixed" >= 0),
	CONSTRAINT "fee_rate_schedules_payment_fee_bps_check" CHECK ("fee_rate_schedules"."payment_fee_bps" >= 0),
	CONSTRAINT "fee_rate_schedules_payment_fee_fixed_check" CHECK ("fee_rate_schedules"."payment_fee_fixed" >= 0)
);
--> statement-breakpoint
CREATE INDEX "fee_rate_schedules_effective_from_created_at_idx" ON "fee_rate_schedules" USING btree ("effective_from","created_at");
--> statement-breakpoint
-- 全局费率初始值（#2883）：数值必须与代码常量 DEFAULT_FEE_RATES
-- （app/core/fee-rates.ts）完全一致；与 open_phase_config 一样是迁移
-- 写入的配置，不进 truncateAll。迁移由 drizzle 的迁移记录保证只跑
-- 一次（普通 INSERT 重放会撞 id 主键）。created_by 为 NULL 表示
-- 初始行由系统写入（无操作人），Audit Log（ADR 0027）上线后再补写。
INSERT INTO "fee_rate_schedules" ("id","effective_from","service_fee_bps","service_fee_fixed","payment_fee_bps","payment_fee_fixed","created_by","created_at") VALUES ('initial', '1970-01-01T00:00:00Z'::timestamptz, 500, 0, 270, 30, NULL, '1970-01-01T00:00:00Z'::timestamptz);

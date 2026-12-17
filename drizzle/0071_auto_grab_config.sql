CREATE TABLE "auto_grab_config" (
	"id" integer PRIMARY KEY NOT NULL,
	"manual_grab_minutes" integer NOT NULL,
	"daily_cap" integer NOT NULL,
	"min_interval_minutes" integer NOT NULL,
	"min_reliability" integer NOT NULL,
	CONSTRAINT "auto_grab_config_singleton" CHECK ("auto_grab_config"."id" = 1),
	CONSTRAINT "auto_grab_config_manual_grab_minutes_check" CHECK ("auto_grab_config"."manual_grab_minutes" >= 0),
	CONSTRAINT "auto_grab_config_daily_cap_check" CHECK ("auto_grab_config"."daily_cap" >= 0),
	CONSTRAINT "auto_grab_config_min_interval_minutes_check" CHECK ("auto_grab_config"."min_interval_minutes" >= 0),
	CONSTRAINT "auto_grab_config_min_reliability_check" CHECK ("auto_grab_config"."min_reliability" >= 0 AND "auto_grab_config"."min_reliability" <= 100)
);
--> statement-breakpoint
-- 自动抢单默认配置（#1894）：数值必须与代码常量 DEFAULT_AUTO_GRAB_CONFIG
-- （app/core/ports/open-phase.ts）完全一致；与 open_phase_config 一样是
-- 迁移写入的配置，不进 truncateAll。迁移由 drizzle 的迁移记录保证只跑
-- 一次（普通 INSERT 重放会撞 id 主键）。
INSERT INTO "auto_grab_config" ("id","manual_grab_minutes","daily_cap","min_interval_minutes","min_reliability") VALUES (1, 2, 3, 60, 60);

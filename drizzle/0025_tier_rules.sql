CREATE TABLE "tier_rules" (
	"tier" text PRIMARY KEY NOT NULL,
	"min_completed_jobs" integer NOT NULL,
	"min_average_rating" numeric(2, 1),
	"requires_credential" boolean NOT NULL,
	"max_concurrent_assignments" integer NOT NULL,
	CONSTRAINT "tier_rules_tier_check" CHECK ("tier_rules"."tier" in ('newcomer', 'skilled', 'senior', 'certified')),
	CONSTRAINT "tier_rules_min_completed_jobs_check" CHECK ("tier_rules"."min_completed_jobs" >= 0),
	CONSTRAINT "tier_rules_min_average_rating_check" CHECK ("tier_rules"."min_average_rating" is null or "tier_rules"."min_average_rating" between 1 and 5),
	CONSTRAINT "tier_rules_max_concurrent_assignments_check" CHECK ("tier_rules"."max_concurrent_assignments" >= 1)
);
--> statement-breakpoint
-- 四档 Tier 的默认规则（#481）：数值必须与代码常量 DEFAULT_TIER_RULES
-- （app/core/tier.ts）完全一致；Tier 是条件全部满足的最高一档（newcomer
-- 恒满足），Operator 之后可在配置页改（后续子票）。与 categories 一样
-- 是迁移写入的配置，不进 truncateAll；迁移器保证本文件只跑一次，
-- INSERT 没有 ON CONFLICT，重放会撞 tier 主键直接报错（不会重复插入）。
INSERT INTO "tier_rules" ("tier", "min_completed_jobs", "min_average_rating", "requires_credential", "max_concurrent_assignments") VALUES
	('newcomer', 0, NULL, false, 3),
	('skilled', 10, 4.0, false, 5),
	('senior', 50, 4.5, false, 8),
	('certified', 50, 4.5, true, 10);

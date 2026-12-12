CREATE TABLE "job_open_phases" (
	"job_id" text PRIMARY KEY NOT NULL,
	"favorite_until" timestamp with time zone NOT NULL,
	"priority_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "open_phase_config" (
	"id" integer PRIMARY KEY NOT NULL,
	"favorite_minutes" integer NOT NULL,
	"priority_minutes" integer NOT NULL,
	CONSTRAINT "open_phase_config_singleton" CHECK ("open_phase_config"."id" = 1),
	CONSTRAINT "open_phase_config_favorite_minutes_check" CHECK ("open_phase_config"."favorite_minutes" >= 0),
	CONSTRAINT "open_phase_config_priority_minutes_check" CHECK ("open_phase_config"."priority_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "requester_worker_marks" (
	"owner_id" text NOT NULL,
	"worker_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "requester_worker_marks_kind_check" CHECK ("requester_worker_marks"."kind" in ('favorite', 'block'))
);
--> statement-breakpoint
ALTER TABLE "job_open_phases" ADD CONSTRAINT "job_open_phases_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requester_worker_marks" ADD CONSTRAINT "requester_worker_marks_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "requester_worker_marks_owner_worker_unique" ON "requester_worker_marks" USING btree ("owner_id","worker_id");--> statement-breakpoint
-- 开放阶段默认配置（#735）：数值必须与代码常量 DEFAULT_OPEN_PHASE_CONFIG
-- （app/core/ports/open-phase.ts）完全一致；与 tier_rules 一样是迁移
-- 写入的配置，不进 truncateAll。迁移由 drizzle 的迁移记录保证只跑
-- 一次（普通 INSERT 重放会撞 id 主键）。
INSERT INTO "open_phase_config" ("id","favorite_minutes","priority_minutes") VALUES (1, 30, 10);

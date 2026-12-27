ALTER TABLE "job_open_phases" ADD COLUMN "favorite_pushed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_open_phases" ADD COLUMN "priority_pushed_at" timestamp with time zone;--> statement-breakpoint
-- 存量行回填（#3151）：边界已过的视为已推（旧逻辑按 lastAdvancedAt 窗口
-- 推过），不补推；边界未到的保持 NULL，跨过时照常推。
UPDATE "job_open_phases" SET "favorite_pushed_at" = "favorite_until" WHERE "favorite_until" <= now();--> statement-breakpoint
UPDATE "job_open_phases" SET "priority_pushed_at" = "priority_until" WHERE "priority_until" <= now();

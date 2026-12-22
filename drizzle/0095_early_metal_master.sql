-- drizzle-kit 对「改名 + 改 WHERE」的索引生成先删后建，下面手动调整
-- 顺序（写法同 0030/0085/0086）：先建 assignments_job_id_live_unique
-- 再删旧索引，在岗 Assignment（abandoned_at 与 no_show_at 都为空）的
-- 唯一性全程不落空；新条件只比旧条件多一项 no_show_at IS NULL，只放宽
-- 到 No-show 行（#2555；这条语句的放行见 app/db/migration-safety.ts
-- 的白名单）。只建 / 删索引，不改任何行。
CREATE UNIQUE INDEX "assignments_job_id_live_unique" ON "assignments" USING btree ("job_id") WHERE abandoned_at IS NULL AND no_show_at IS NULL;--> statement-breakpoint
DROP INDEX "assignments_job_id_active_unique";

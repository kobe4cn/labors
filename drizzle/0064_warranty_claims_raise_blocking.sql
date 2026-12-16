-- 重建 warranty_claims_one_open_per_assignment（#1685）：挡住发起的状态
-- 集合从「未结」（open / accepted / repairSubmitted）扩到加上 reassigned。
-- 只重建索引、不改数据；已有数据同一 Assignment 有多张挡住发起的 Claim
-- 时 CREATE UNIQUE INDEX 会失败，DO 守卫先把原因讲清楚（drizzle-kit
-- migrate 撞索引只返回 exit 1、不打印原因），处理办法见
-- docs/runbook.md「迁移 0064 前的预检」。
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "warranty_claims"
     WHERE "status" IN ('open', 'accepted', 'repairSubmitted', 'reassigned')
     GROUP BY "assignment_id"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'warranty_claims 有同一 Assignment 多张挡住发起的 Claim（open/accepted/repairSubmitted/reassigned），先按 docs/runbook.md「迁移 0064 前的预检」处理';
  END IF;
END $$;--> statement-breakpoint
DROP INDEX "warranty_claims_one_open_per_assignment";--> statement-breakpoint
CREATE UNIQUE INDEX "warranty_claims_one_open_per_assignment" ON "warranty_claims" USING btree ("assignment_id") WHERE status in ('open', 'accepted', 'repairSubmitted', 'reassigned');
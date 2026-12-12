import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { forbiddenIn } from "./migration-safety";

/**
 * 迁移的安全底线（验收标准）：只新建表，不删除、不改写数据。
 * 不连数据库，直接扫描 drizzle/ 下的 SQL 文本。扫描逻辑（含 #629
 * 决定 A 的精确白名单）在 ./migration-safety.ts，白名单的精确性也
 * 在本文件单测锁住。
 */
function migrationFiles(): string[] {
  return readdirSync("drizzle")
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

describe("迁移 SQL 只新建、不删除不改写数据", () => {
  it("drizzle 目录里至少有一个迁移文件", () => {
    expect(migrationFiles().length).toBeGreaterThan(0);
  });

  for (const file of migrationFiles()) {
    it(`${file} 不含破坏性语句`, () => {
      const violations = forbiddenIn(
        file,
        readFileSync(`drizzle/${file}`, "utf8"),
      );
      expect(violations, violations.join("；")).toEqual([]);
    });
  }
});

describe("迁移白名单只放行 0030 的那一句 DROP CONSTRAINT（#629 决定 A）", () => {
  const whitelistedSql = [
    'ALTER TABLE "assignments" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint',
    'CREATE UNIQUE INDEX "assignments_job_id_active_unique" ON "assignments" USING btree ("job_id") WHERE abandoned_at IS NULL;--> statement-breakpoint',
    'ALTER TABLE "assignments" DROP CONSTRAINT "assignments_job_id_unique";',
  ].join("\n");

  it("白名单句子在 0030_ 文件里放行（先建索引后删约束）", () => {
    expect(forbiddenIn("0030_anything.sql", whitelistedSql)).toEqual([]);
  });

  it("同一句换一个文件名就失败", () => {
    const violations = forbiddenIn("0031_next_one.sql", whitelistedSql);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join("；")).toContain("DROP");
  });

  it("换一个约束名就失败", () => {
    const sql = whitelistedSql.replace(
      "assignments_job_id_unique",
      "jobs_requester_id_unique",
    );
    expect(
      forbiddenIn("0030_anything.sql", sql).length,
    ).toBeGreaterThan(0);
  });

  it("白名单文件里另有一条 DROP 也失败", () => {
    const sql = `${whitelistedSql}\n--> statement-breakpoint\nALTER TABLE "jobs" DROP CONSTRAINT "jobs_pkey";`;
    expect(forbiddenIn("0030_anything.sql", sql).length).toBeGreaterThan(0);
  });

  it("真实的 0030 迁移确实依赖白名单：换个文件名扫就报违规", () => {
    const files = migrationFiles().filter((name) =>
      name.startsWith("0030_"),
    );
    expect(files, "drizzle/ 下应有且只有一个 0030_ 迁移").toHaveLength(1);
    const sql = readFileSync(`drizzle/${files[0]}`, "utf8");
    expect(forbiddenIn(files[0], sql)).toEqual([]);
    // 同一内容换成别的文件名就必须报违规——去掉白名单逻辑时这条变红
    expect(
      forbiddenIn("0099_not_whitelisted.sql", sql).length,
    ).toBeGreaterThan(0);
  });
});

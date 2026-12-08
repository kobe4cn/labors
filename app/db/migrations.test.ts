import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 迁移的安全底线（验收标准）：只新建表，不删除、不改写数据。
 * 不连数据库，直接扫描 drizzle/ 下的 SQL 文本。
 */
const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["DROP", /\bDROP\b/i],
  ["DELETE FROM", /\bDELETE\s+FROM\b/i],
  ["TRUNCATE", /\bTRUNCATE\b/i],
  ["UPDATE <表> SET", /\bUPDATE\s+\w+\s+SET\b/i],
  ["ALTER … DROP", /\bALTER\b[\s\S]*?\bDROP\b/i],
];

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
      const sql = readFileSync(`drizzle/${file}`, "utf8");
      for (const [label, pattern] of FORBIDDEN) {
        expect(sql, `${file} 里出现 ${label}`).not.toMatch(pattern);
      }
    });
  }
});

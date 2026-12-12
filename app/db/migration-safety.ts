/**
 * 迁移安全底线的扫描逻辑（app/db/migrations.test.ts 对真实迁移用它，
 * 白名单的精确性也单测它）：只新建，不删除、不改写数据。
 * 抽成纯函数（不碰文件系统）是为了能用合成的文件名 / SQL 单测白名单。
 */

const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["DROP", /\bDROP\b/i],
  ["DELETE FROM", /\bDELETE\s+FROM\b/i],
  ["TRUNCATE", /\bTRUNCATE\b/i],
  ["UPDATE <表> SET", /\bUPDATE\s+\w+\s+SET\b/i],
  ["ALTER … DROP", /\bALTER\b[\s\S]*?\bDROP\b/i],
];

/**
 * 精确白名单（#629，人已在本票评论决定「A」）：只放行 0030 迁移里
 * 这一句删除 assignments.job_id 旧唯一约束的 DDL。删约束不删数据：
 * 同一迁移先建 WHERE abandoned_at IS NULL 的部分唯一索引再删旧约束，
 * 未放弃的 Assignment 仍然每个 Job 至多一条，中途也没有失去唯一约束
 * 的窗口。整句完全相等才放行（文件名、约束名、大小写、多一句都不行），
 * 以后要放行别的语句仍需人来决定、改这里并过 review。
 */
const WHITELIST_FILE_PREFIX = "0030_";
const WHITELIST_STATEMENT =
  'ALTER TABLE "assignments" DROP CONSTRAINT "assignments_job_id_unique"';

/** 归一成可与白名单比较的一条语句：去首尾空白和句尾分号。 */
function normalizeStatement(statement: string): string {
  const trimmed = statement.trim();
  return trimmed.endsWith(";")
    ? trimmed.slice(0, -1).trim()
    : trimmed;
}

/**
 * 扫描一个迁移文件的内容，返回违反底线的说明（空数组 = 通过）。
 * 先按 `--> statement-breakpoint` 切分语句（drizzle migrate 也按它切），
 * 剔除命中白名单的那一句再逐条跑 FORBIDDEN——必须先剔除：
 * `ALTER … DROP` 规则会跨语句匹配，不剔除的话放行的句子之后紧跟的
 * 合法语句也会被它扫出来。
 */
export function forbiddenIn(file: string, sql: string): string[] {
  const violations: string[] = [];
  for (const raw of sql.split("--> statement-breakpoint")) {
    if (raw.trim().length === 0) {
      continue;
    }
    if (
      file.startsWith(WHITELIST_FILE_PREFIX) &&
      normalizeStatement(raw) === WHITELIST_STATEMENT
    ) {
      continue;
    }
    for (const [label, pattern] of FORBIDDEN) {
      if (pattern.test(raw)) {
        violations.push(`${file} 里出现 ${label}`);
      }
    }
  }
  return violations;
}

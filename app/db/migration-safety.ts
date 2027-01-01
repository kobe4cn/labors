/**
 * 迁移安全底线的扫描逻辑（app/db/migrations.test.ts 对真实迁移用它，
 * 白名单的精确性也单测它）：只新建，不删除、不改写数据。
 * 抽成纯函数（不碰文件系统）是为了能用合成的文件名 / SQL 单测白名单。
 */

const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["DROP", /\bDROP\b/i],
  ["DELETE FROM", /\bDELETE\s+FROM\b/i],
  ["TRUNCATE", /\bTRUNCATE\b/i],
  // 表名带引号（UPDATE "users" SET）和不带引号在 PostgreSQL 里等价，
  // 两种写法都要认出来，只认不带引号的会被引号绕过。
  ["UPDATE <表> SET", /\bUPDATE\s+"?\w+"?\s+SET\b/i],
  ["ALTER … DROP", /\bALTER\b[\s\S]*?\bDROP\b/i],
];

/**
 * 精确白名单：每条只在指定前缀的迁移文件里放行一句 DDL，整句完全相等才
 * 放行（文件名、对象名、大小写、多一句都不行）。以后要放行别的语句仍需人
 * 来决定、在这里加一条并过 review。
 *
 * - 0030（#629，人在本票评论决定「A」）：删除 assignments.job_id 旧唯一
 *   约束。删约束不删数据：同一迁移先建 WHERE abandoned_at IS NULL 的部分
 *   唯一索引再删旧约束，未放弃的 Assignment 仍然每个 Job 至多一条，中途也
 *   没有失去唯一约束的窗口。
 * - 0031（#653，人在 PR #780 决定「A」）：删除 notifications(user_id) 旧
 *   单列索引。删索引不删数据：同一迁移先建 (user_id, seq) 复合索引再删旧
 *   索引，复合索引的最左列覆盖旧索引的全部用途。
 * - 0032（#584，用户决定去掉繁体、存量 zh-TW 按简体显示）：把 users.lang
 *   的旧值 'zh-TW' 改写成 'zh-CN'。这是改写已有数据的 UPDATE，本来不在
 *   「只新建」的底线内，例外只放行这一句、只在 0032_ 文件里生效。
 * - 0037（#183 / #717，预置决定见票正文）：给四个持牌类预置 Category
 *   写「接单所需 Credential」（locksmith→police-vetting、plumbing→
 *   plumber、electrical→electrician、gasfitting→gasfitter）。列是
 *   0035 新加的可空列，只在仍为 NULL 时写（不覆盖已人工设置的值），
 *   四句逐条精确放行、只在 0037_ 文件里生效。
 * - 0063（#1379 拆 1/2；删明文列是 #1329 验收要求的 contract 步骤）：
 *   删除 worker_bank_accounts.account_number 明文列。删列本身丢数据，
 *   但同一迁移的前一句守卫（DO $$ … RAISE EXCEPTION）保证还有未加密
 *   的行（密文列或掩码列为 NULL）时整批中止，跑得到 DROP 就说明每行
 *   都已有密文和掩码；轮换 CLI 与守卫文案见 #1645、#1669。
 * - 0067（#1762，做法照 0063）：删除 payout_lines.account_number 明文列
 *   （#1723 拆 3/4）。删列本身丢数据，但同一迁移的前一句守卫（DO $$ …
 *   RAISE EXCEPTION）保证还有未加密或缺掩码的行（密文列或掩码列为 NULL
 *   或空串）时整批中止，跑得到 DROP 就说明每行都已有密文和掩码；回填与
 *   守卫文案见 #1721、#1763。
 * - 0064（#1685 验收：「新迁移按新状态集合重建部分唯一索引」，状态集合
 *   已在 #1483、#1622 拍板）：删除旧的 warranty_claims_one_open_per_assignment
 *   部分唯一索引，紧接着同名重建、WHERE 多加 reassigned。删索引不删数据；
 *   新索引的状态集合是旧集合的超集，约束只收紧不放宽；前一句 DO 守卫在
 *   数据冲突时整批中止，同一事务里重建失败也会回滚、不会留下无索引状态。
 * - 0085（#2342，票面决定 Q1=b）：删除 gateway_refunds 的主键
 *   （ledger_entry_id）。删约束不删数据：作废功能要求同一分录在作旧退
 *   款后能再写新行，主键要换成 WHERE voided_at IS NULL 的部分唯一索引。
 *   同一迁移先建部分唯一索引再删旧主键（写法同 0030），未作废的行仍然
 *   每个分录至多一条，中途也没有失去唯一约束的窗口。
 * - 0086（#2343，#2276 的 sandcastle:decided 拆分路径选 A）：删除
 *   gateway_refund_parts 的复合主键 (ledger_entry_id, payment_intent_id)。
 *   删约束不删数据：parts 作废（Top-up 拆分路径的 refund.failed）要求
 *   同一分录、同一笔付款在作旧 part 后能再写新行，主键要换成 WHERE
 *   voided_at IS NULL 的部分唯一索引。同一迁移先建部分唯一索引再删旧
 *   主键（写法同 0085），未作废的行仍然每个 (分录, PI) 至多一条，中途
 *   也没有失去唯一约束的窗口。
 * - 0095（#2555，#2533 的 sandcastle:decided D3）：删除 assignments 的
 *   assignments_job_id_active_unique 部分唯一索引。删索引不删数据：
 *   No-show（#2546）后的 Job 要求能被别的 Worker 再 Grab，被判 No-show
 *   的行（no_show_at 非空、abandoned_at 为空）不能继续占位，索引换成
 *   assignments_job_id_live_unique。同一迁移先建新索引再删旧索引
 *   （写法同 0030/0085/0086），中途没有失去唯一约束的窗口；新条件只比
 *   旧条件多一项 no_show_at IS NULL，只放宽到 No-show 行。
 * - 0096（#2559，#2533 问题 3 人在票里决定允许放宽）：删除 disputes 的
 *   disputes_verdict_kind_check，同名 ADD 六个取值的超集（#2559 新增
 *   No-show 裁定 noShowOverturned / noShowUpheld，已有四种不动）。改
 *   CHECK 必须先 DROP 同名约束再 ADD（PostgreSQL 不支持直接改 CHECK 的
 *   取值），两条语句在同一迁移里、放在一个事务里执行（DROP 在 ADD 之
 *   前，中间隔着 drizzle 生成的加列 / 建索引语句），提交前不会出现
 *   无约束窗口；只新增取值、不改已有行，已有行的 verdict 都在旧集合里、
 *   仍在超集内，不会迁移失败。
 * - 0102（#2884，#2876 票面 2026-12-25 用户拍板）：仍是旧预置默认费率
 *   （fee_bps = 500 且 fee_fixed = 30）的 Category 改为「跟随全局」
 *   （fee_follows_global = true，ADR 0033）。这是改写已有数据的 UPDATE，
 *   本来不在「只新建」的底线内，例外只放行这一句、只在 0102_ 文件里
 *   生效；WHERE 条件两个都查（只留 fee_bps 会把改过固定额的行也标成
 *   跟随全局），被改过任一项的保持单独设置。
 * - 0113（#3151，票面验收标准「存量行迁移时：边界已过的回填为边界时刻
 *   （视为已推，不补推）」）：给 job_open_phases 同一迁移新加的可空列
 *   favorite_pushed_at / priority_pushed_at 回填。旧逻辑按 lastAdvancedAt
 *   窗口已推过这些边界，不回填的话上线后第一轮会给所有边界已过的 open
 *   Job 补推一次。只写本迁移新加的列（原值全是 NULL，不改写已有数据），
 *   只写边界 ≤ now() 的行；边界未到的保持 NULL、跨过时照常推。两句逐条
 *   精确放行、只在 0113_ 文件里生效。
 * - 0136（#3779，#3685 拆 1，票面验收标准「已有 status='applied' 的行回填
 *   applied_at = updated_at」）：给 top_ups 同一迁移新加的可空列 applied_at
 *   （补付生效时间）回填。资金来源改按 applied_at 认定已生效，存量已生效
 *   的行不回填的话上线后会从资金来源里消失、退不出去。只写本迁移新加的
 *   列（原值全是 NULL，不改写已有数据），只写 status = 'applied' 的行；
 *   pending / void / refunded 的保持 NULL。精确放行这一句、只在 0136_
 *   文件里生效。
 * - 0122（#3315，AUD-014，人在票评论决定「A」）：audit_log 加挡全表清空
 *   （TRUNCATE）的语句级触发器。触发器的事件语法 BEFORE TRUNCATE ON
 *   本身含有 TRUNCATE 这个词，会被上面第二条规则扫出；语句只新建触发器、
 *   不碰任何数据，精确放行这一句、只在 0122_ 文件里生效。
 */
const WHITELIST: ReadonlyArray<{ filePrefix: string; statement: string }> = [
  {
    filePrefix: "0030_",
    statement:
      'ALTER TABLE "assignments" DROP CONSTRAINT "assignments_job_id_unique"',
  },
  {
    filePrefix: "0031_",
    statement: 'DROP INDEX "notifications_user_id_idx"',
  },
  {
    filePrefix: "0032_",
    statement:
      'UPDATE "users" SET "lang" = \'zh-CN\' WHERE "lang" = \'zh-TW\'',
  },
  {
    filePrefix: "0037_",
    statement:
      "UPDATE \"categories\" SET \"required_credential\" = 'police-vetting' WHERE \"id\" = 'locksmith' AND \"required_credential\" IS NULL",
  },
  {
    filePrefix: "0037_",
    statement:
      "UPDATE \"categories\" SET \"required_credential\" = 'plumber' WHERE \"id\" = 'plumbing' AND \"required_credential\" IS NULL",
  },
  {
    filePrefix: "0037_",
    statement:
      "UPDATE \"categories\" SET \"required_credential\" = 'electrician' WHERE \"id\" = 'electrical' AND \"required_credential\" IS NULL",
  },
  {
    filePrefix: "0037_",
    statement:
      "UPDATE \"categories\" SET \"required_credential\" = 'gasfitter' WHERE \"id\" = 'gasfitting' AND \"required_credential\" IS NULL",
  },
  {
    filePrefix: "0063_",
    statement:
      'ALTER TABLE "worker_bank_accounts" DROP COLUMN "account_number"',
  },
  {
    filePrefix: "0067_",
    statement: 'ALTER TABLE "payout_lines" DROP COLUMN "account_number"',
  },
  {
    filePrefix: "0064_",
    statement: 'DROP INDEX "warranty_claims_one_open_per_assignment"',
  },
  {
    filePrefix: "0085_",
    statement:
      'ALTER TABLE "gateway_refunds" DROP CONSTRAINT "gateway_refunds_pkey"',
  },
  {
    filePrefix: "0086_",
    statement:
      'ALTER TABLE "gateway_refund_parts" DROP CONSTRAINT "gateway_refund_parts_ledger_entry_id_payment_intent_id_pk"',
  },
  {
    filePrefix: "0095_",
    statement: 'DROP INDEX "assignments_job_id_active_unique"',
  },
  {
    filePrefix: "0096_",
    statement:
      'ALTER TABLE "disputes" DROP CONSTRAINT "disputes_verdict_kind_check"',
  },
  {
    filePrefix: "0102_",
    statement:
      'UPDATE "categories" SET "fee_follows_global" = true WHERE "fee_bps" = 500 AND "fee_fixed" = 30',
  },
  {
    filePrefix: "0113_",
    statement:
      'UPDATE "job_open_phases" SET "favorite_pushed_at" = "favorite_until" WHERE "favorite_until" <= now()',
  },
  {
    filePrefix: "0113_",
    statement:
      'UPDATE "job_open_phases" SET "priority_pushed_at" = "priority_until" WHERE "priority_until" <= now()',
  },
  {
    filePrefix: "0136_",
    statement:
      'UPDATE "top_ups" SET "applied_at" = "updated_at" WHERE "status" = \'applied\'',
  },
  {
    filePrefix: "0122_",
    statement:
      "CREATE TRIGGER audit_log_no_truncate_trigger BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_no_truncate()",
  },
];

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
    const statement = normalizeStatement(raw);
    if (
      WHITELIST.some(
        (entry) =>
          file.startsWith(entry.filePrefix) && statement === entry.statement,
      )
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

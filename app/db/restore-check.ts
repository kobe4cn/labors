// db:restore-check 的纯查询层（#1803，父票 #1759）：照 docs/runbook.md
//「恢复后核对清单」原文跑全部只读 SQL，供 restore-check-main 注入连接后
// 按节取结果。只读靠只读事务（withReadOnly 的 BEGIN READ ONLY）：写语句
// 被 PostgreSQL 拒绝（SQLSTATE 25006），不依赖单独的只读数据库角色，
// 也不提供交互入口（#1759 的决定，runbook 写明核对阶段不许改数据）。
// 接口取最小结构类型（query / release / connect / end）：pg 的 Pool 与
// PoolClient 天然满足，测试用假实现也不用类型断言。表名是固定常量，
// 不是用户输入；--key-version 的版本号走查询参数拼 LIKE 前缀，不进 SQL 文本。

/** 一节核对结果：rows 是 pg 原样返回的行（bigint / numeric 是字符串）。 */
export interface RestoreCheckSection {
  title: string;
  rows: RestoreCheckRow[];
}

export type RestoreCheckRow = Record<string, unknown>;

/** 一次查询的最小接口（pg PoolClient 满足）。 */
export interface RestoreCheckClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: RestoreCheckRow[] }>;
  release(): void;
}

/** 连接池的最小接口（pg Pool 满足）。 */
export interface RestoreCheckPool {
  connect(): Promise<RestoreCheckClient>;
  end(): Promise<void>;
}

/** runRestoreCheck 的可选项：maxSeq 限定账本两节，keyVersion 加旧版本一节。 */
export interface RestoreCheckOptions {
  maxSeq?: number;
  keyVersion?: number;
}

/** 行数核对的 16 张表，照 runbook「恢复后核对清单」第 1 步原文，固定顺序。 */
const ROW_COUNT_TABLES = [
  "users",
  "jobs",
  "assignments",
  "ledger_entries",
  "payouts",
  "payout_lines",
  "payout_line_results",
  "job_payments",
  "gateway_refunds",
  "gateway_refund_shortfalls",
  "gateway_refund_parts",
  "gateway_refund_voids",
  "recovery_actions",
  "additional_bonuses",
  "worker_bank_accounts",
  "top_ups",
] as const;

/** 节标题照 runbook 各步的叫法；第 4 项「应用能读」不是 SQL，不进命令。 */
const SECTION_TITLES = {
  rowCount: "行数核对",
  ledgerPrefix: "账本前缀",
  accountBalance: "账户余额",
  pendingRefund: "待派发退款",
  oldVersionRows: "旧版本行数",
} as const;

/**
 * 在只读事务里跑 run：BEGIN READ ONLY → run → 一律 ROLLBACK（只读不产生
 * 改动，回滚即结束事务）。run 抛错也先回滚再上抛——连接池不回收停在
 * 事务里的连接，不回滚会把池里的连接留在 aborted 状态。
 */
export async function withReadOnly<T>(
  pool: RestoreCheckPool,
  run: (client: RestoreCheckClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    let result: T;
    try {
      result = await run(client);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    await client.query("ROLLBACK");
    return result;
  } finally {
    client.release();
  }
}

/**
 * 跑完全部核对查询，按 runbook 顺序返回各节：行数核对 → 账本前缀 →
 * 账户余额 → 待派发退款，带 keyVersion 时末尾多一节旧版本行数。
 * maxSeq / keyVersion 都走查询参数；maxSeq 限定账本前缀与账户余额两节
 * （runbook 第 2、3 步在旧库上「只数到新库的 max(seq) 为止」）。
 */
export async function runRestoreCheck(
  client: RestoreCheckClient,
  options: RestoreCheckOptions = {},
): Promise<RestoreCheckSection[]> {
  const sections: RestoreCheckSection[] = [];
  const maxSeq = options.maxSeq;
  const maxSeqWhere = maxSeq === undefined ? "" : " WHERE seq <= $1";
  const maxSeqParams = maxSeq === undefined ? [] : [maxSeq];

  // 第 1 步：行数核对（16 张表 UNION ALL，ORDER BY t）。
  const rowCountSql =
    ROW_COUNT_TABLES.map(
      (table, index) =>
        `${index === 0 ? "SELECT" : "UNION ALL SELECT"} '${table}' AS t, count(*) AS count FROM ${table}`,
    ).join(" ") + " ORDER BY t";
  sections.push({
    title: SECTION_TITLES.rowCount,
    rows: (await client.query(rowCountSql)).rows,
  });

  // 第 2 步：账本前缀（max(seq) / count / sum(amount)，带 maxSeq 只数到它）。
  sections.push({
    title: SECTION_TITLES.ledgerPrefix,
    rows: (
      await client.query(
        `SELECT max(seq) AS max_seq, count(*) AS entry_count, sum(amount) AS amount_sum FROM ledger_entries${maxSeqWhere}`,
        maxSeqParams,
      )
    ).rows,
  });

  // 第 3 步：账户余额（movements CTE，from_account 记 -amount、to_account
  // 记 +amount；带 maxSeq 时两个分支都限定，照 runbook 原文）。
  sections.push({
    title: SECTION_TITLES.accountBalance,
    rows: (
      await client.query(
        `WITH movements AS (SELECT from_account AS account, -amount AS delta FROM ledger_entries${maxSeqWhere} UNION ALL SELECT to_account AS account, amount AS delta FROM ledger_entries${maxSeqWhere}) SELECT account, sum(delta) AS balance FROM movements GROUP BY account ORDER BY account`,
        maxSeqParams,
      )
    ).rows,
  });

  // 「恢复后的外部资金对账」第 1 类：待派发的退款分录（无未作废的网关
  // 退款、无差额记录、按资金来源拆的未作废 parts 合计不满额——拆满额即整条已处理，
  // 只拆一部分的还在续退，仍算待派发），按 seq 排序，照 runbook 原文。
  // from 账户口径与 PG 的 listPendingRefundEntries 同一口径（含
  // PAYMENT_FEE，#2966），改这里要同步改适配器。
  sections.push({
    title: SECTION_TITLES.pendingRefund,
    rows: (
      await client.query(
        `SELECT e.id, e.job_id, e.amount, e.at FROM ledger_entries e WHERE e.job_id IS NOT NULL AND e.to_account LIKE 'REQUESTER:%' AND (e.from_account LIKE 'SECURED:%' OR e.from_account = 'FEE' OR e.from_account = 'PAYMENT_FEE') AND NOT EXISTS (SELECT 1 FROM gateway_refunds r WHERE r.ledger_entry_id = e.id AND r.voided_at IS NULL) AND NOT EXISTS (SELECT 1 FROM gateway_refund_shortfalls s WHERE s.ledger_entry_id = e.id) AND (SELECT coalesce(sum(p.amount),0) FROM gateway_refund_parts p WHERE p.ledger_entry_id = e.id AND p.voided_at IS NULL) < e.amount ORDER BY e.seq`,
      )
    ).rows,
  });

  // 密钥轮换第 5 步：两张表的旧版本密文行数（worker_bank_accounts、
  // payout_lines；payout_lines 含 IS NULL 兜底）。只出 count，不读密文。
  if (options.keyVersion !== undefined) {
    sections.push({
      title: SECTION_TITLES.oldVersionRows,
      rows: (
        await client.query(
          `SELECT 'worker_bank_accounts' AS t, count(*) AS count FROM worker_bank_accounts WHERE account_number_ciphertext NOT LIKE 'v' || $1::text || ':%' UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines WHERE account_number_ciphertext IS NULL OR account_number_ciphertext NOT LIKE 'v' || $1::text || ':%' ORDER BY t`,
          [String(options.keyVersion)],
        )
      ).rows,
    });
  }

  return sections;
}

// restore-check.ts 的 PG 测试（#1803）：插一套测试数据后，命令每一节的
// 输出与照 docs/runbook.md「恢复后核对清单」原文手写的 SQL 结果逐一
// toEqual（两边都经 pg 驱动，类型一致）；只读事务里执行写语句被数据库
// 拒绝（SQLSTATE 25006）。连接写法照 postgres-repository.test.ts 的
// checkDatabase 用例。
import { Pool } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { runRestoreCheck, withReadOnly } from "./restore-check";
import { describePg, pgTestUrl, truncateAll } from "./test-db";

const pool = new Pool({ connectionString: pgTestUrl() });

/**
 * 一套有各节都有非空结果的测试数据：两个 Job 的托管与完工、两条待派发
 * 退款（SECURED / FEE 来源各一）、有网关退款与差额记录的退款（不算待
 * 派发）、打款与奖励分录，两张表的密文行 v2 / v3 各一条。账本行数 10，
 * seq 由 RESTART IDENTITY 后的 bigserial 依次给出。
 */
async function insertFixture(): Promise<void> {
  await pool.query(`
    INSERT INTO users (id, phone, role, created_at) VALUES
      ('rc-w1', '+64210000901', 'worker', '2026-12-01T10:00:00Z'),
      ('rc-w2', '+64210000902', 'worker', '2026-12-01T10:00:00Z'),
      ('rc-r1', '+64210000903', 'requester', '2026-12-01T10:00:00Z'),
      ('rc-op1', '+64210000904', 'operator', '2026-12-01T10:00:00Z');
    INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at) VALUES
      ('rc-j1', 'rc-r1', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open', '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z'),
      ('rc-j2', 'rc-r1', '修门', '{"text":"修门","lang":"zh-CN"}', 8000, 'open', '2026-12-03T09:00:00Z', '2026-12-03T12:00:00Z', '2026-12-01T10:06:00Z');
    INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at) VALUES
      ('rc-a1', 'rc-j1', 'rc-w1', 'rc-r1', 'accepted', '2026-12-01T11:00:00Z');
    INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo) VALUES
      ('rc-e1', '2026-12-01T10:10:00Z', 'REQUESTER:rc-r1', 'SECURED:rc-j1', 11000, 'rc-j1', '托管 j1'),
      ('rc-e2', '2026-12-01T12:00:00Z', 'SECURED:rc-j1', 'PAYABLE:rc-w1', 10000, 'rc-j1', '完工'),
      ('rc-e3', '2026-12-01T12:00:00Z', 'SECURED:rc-j1', 'FEE', 1000, 'rc-j1', '服务费'),
      ('rc-e4', '2026-12-02T10:10:00Z', 'REQUESTER:rc-r1', 'SECURED:rc-j2', 9300, 'rc-j2', '托管 j2'),
      ('rc-e5', '2026-12-02T12:00:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 8800, 'rc-j2', '过期退款（待派发）'),
      ('rc-e6', '2026-12-02T12:01:00Z', 'FEE', 'REQUESTER:rc-r1', 300, 'rc-j1', '费用退款（已登记网关退款）'),
      ('rc-e7', '2026-12-02T12:02:00Z', 'SECURED:rc-j2', 'REQUESTER:rc-r1', 500, 'rc-j2', '退款差额（已登记 shortfall）'),
      ('rc-e8', '2026-12-03T09:00:00Z', 'PAYABLE:rc-w1', 'PAIDOUT:rc-w1', 4000, NULL, '打款'),
      ('rc-e9', '2026-12-03T09:00:00Z', 'BONUS', 'PAYABLE:rc-w2', 200, NULL, '奖励'),
      ('rc-e10', '2026-12-03T09:01:00Z', 'FEE', 'REQUESTER:rc-r1', 100, 'rc-j2', '费用退款（待派发）');
    INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES
      ('rc-e6', 'rc-j1', 'pi_rc_1', 300, 're_rc_1', '2026-12-02T13:00:00Z');
    INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at) VALUES
      ('rc-e7', 'rc-j2', 'pi_rc_2', 500, 300, 200, '2026-12-02T13:01:00Z');
    INSERT INTO payouts (id, at, operator_id, lines) VALUES ('rc-p1', '2026-12-03T08:00:00Z', 'rc-op1', '[]');
    INSERT INTO payout_lines (id, payout_id, line_no, worker_id, amount, account_name, account_number_ciphertext, account_number_masked, payable_entry_ids) VALUES
      ('rc-pl1', 'rc-p1', 1, 'rc-w1', 4000, 'W One', 'v2:iv:tag:ct', '…1234', '["rc-e2"]'),
      ('rc-pl2', 'rc-p1', 2, 'rc-w2', 200, 'W Two', 'v3:iv:tag:ct', '…5678', '[]');
    INSERT INTO payout_line_results (id, at, payout_line_id, outcome, operator_id) VALUES
      ('rc-plr1', '2026-12-03T09:30:00Z', 'rc-pl1', 'paid', 'rc-op1');
    INSERT INTO recovery_actions (id, at, worker_id, kind, reason, operator_id) VALUES
      ('rc-ra1', '2026-12-03T09:40:00Z', 'rc-w2', 'collecting', '催收中', 'rc-op1');
    INSERT INTO additional_bonuses (id, created_at, worker_id, amount, reason, operator_id) VALUES
      ('rc-ab1', '2026-12-03T09:45:00Z', 'rc-w2', 200, '好评奖励', 'rc-op1');
    INSERT INTO worker_bank_accounts (user_id, account_name, account_number_ciphertext, account_number_masked, updated_at) VALUES
      ('rc-w1', 'W One', 'v2:iv:tag:ct', '…1234', '2026-12-01T10:01:00Z'),
      ('rc-w2', 'W Two', 'v3:iv:tag:ct', '…5678', '2026-12-01T10:02:00Z');
  `);
}

/** rc-e6 的 seq：--max-seq 取它，让它前面的分录（1–6 行）落入限定范围。 */
async function fixtureMaxSeq(): Promise<number> {
  const { rows } = await pool.query(
    "SELECT seq FROM ledger_entries WHERE id = 'rc-e6'",
  );
  // 裸 pg 查询的 bigserial 回来是字符串，这里转成数字再传给 runRestoreCheck。
  const seq = Number(rows[0]?.seq);
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new Error("夹具缺 rc-e6 分录");
  }
  return seq;
}

/** 照 runbook 原文手写的第 1 步：13 张表行数。 */
function handwrittenRowCounts(): Promise<{ rows: unknown[] }> {
  return pool.query(
    "SELECT 'users' AS t, count(*) AS count FROM users " +
      "UNION ALL SELECT 'jobs', count(*) FROM jobs " +
      "UNION ALL SELECT 'assignments', count(*) FROM assignments " +
      "UNION ALL SELECT 'ledger_entries', count(*) FROM ledger_entries " +
      "UNION ALL SELECT 'payouts', count(*) FROM payouts " +
      "UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines " +
      "UNION ALL SELECT 'payout_line_results', count(*) FROM payout_line_results " +
      "UNION ALL SELECT 'job_payments', count(*) FROM job_payments " +
      "UNION ALL SELECT 'gateway_refunds', count(*) FROM gateway_refunds " +
      "UNION ALL SELECT 'gateway_refund_shortfalls', count(*) FROM gateway_refund_shortfalls " +
      "UNION ALL SELECT 'recovery_actions', count(*) FROM recovery_actions " +
      "UNION ALL SELECT 'additional_bonuses', count(*) FROM additional_bonuses " +
      "UNION ALL SELECT 'worker_bank_accounts', count(*) FROM worker_bank_accounts " +
      "ORDER BY t",
  );
}

/** 照 runbook 原文手写的第 2、3 步（带 seq <= max 限定，max 为空查全量）。 */
async function handwrittenLedgerSections(
  max: number | undefined,
): Promise<{ prefix: unknown[]; balances: unknown[] }> {
  const where = max === undefined ? "" : ` WHERE seq <= ${max}`;
  const prefix = await pool.query(
    `SELECT max(seq) AS max_seq, count(*) AS entry_count, sum(amount) AS amount_sum FROM ledger_entries${where}`,
  );
  const balances = await pool.query(
    `WITH movements AS (SELECT from_account AS account, -amount AS delta FROM ledger_entries${where} UNION ALL SELECT to_account AS account, amount AS delta FROM ledger_entries${where}) SELECT account, sum(delta) AS balance FROM movements GROUP BY account ORDER BY account`,
  );
  return { prefix: prefix.rows, balances: balances.rows };
}

/** 照 runbook 原文手写的待派发退款查询。 */
function handwrittenPendingRefunds(): Promise<{ rows: unknown[] }> {
  return pool.query(
    "SELECT e.id, e.job_id, e.amount, e.at FROM ledger_entries e " +
      "WHERE e.job_id IS NOT NULL AND e.to_account LIKE 'REQUESTER:%' " +
      "AND (e.from_account LIKE 'SECURED:%' OR e.from_account = 'FEE') " +
      "AND NOT EXISTS (SELECT 1 FROM gateway_refunds r WHERE r.ledger_entry_id = e.id) " +
      "AND NOT EXISTS (SELECT 1 FROM gateway_refund_shortfalls s WHERE s.ledger_entry_id = e.id) " +
      "ORDER BY e.seq",
  );
}

/** 照 runbook「密钥轮换」第 5 步手写的旧版本行数（v3）。 */
function handwrittenOldVersionRows(): Promise<{ rows: unknown[] }> {
  return pool.query(
    "SELECT 'worker_bank_accounts' AS t, count(*) AS count FROM worker_bank_accounts " +
      "WHERE account_number_ciphertext NOT LIKE 'v3:%' " +
      "UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines " +
      "WHERE account_number_ciphertext IS NULL OR account_number_ciphertext NOT LIKE 'v3:%' " +
      "ORDER BY t",
  );
}

describePg("runRestoreCheck：每一节与 runbook 手写 SQL 一致", () => {
  beforeEach(async () => {
    await truncateAll(pool);
    await insertFixture();
  });

  it("不带选项：四节，逐节等于手写 SQL 的结果", async () => {
    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client),
    );

    expect(sections.map((section) => section.title)).toEqual([
      "行数核对",
      "账本前缀",
      "账户余额",
      "待派发退款",
    ]);

    // 行数核对：13 行，测试数据涉及到的表行数非零（先验地断言几行，
    // 防 toEqual 与同样空的手写 SQL 空过）。
    expect(sections[0].rows).toEqual((await handwrittenRowCounts()).rows);
    const counts = Object.fromEntries(
      sections[0].rows.map((row) => [row.t, row.count]),
    );
    expect(counts).toMatchObject({
      users: "4",
      jobs: "2",
      assignments: "1",
      ledger_entries: "10",
      payout_lines: "2",
      gateway_refunds: "1",
    });

    // 账本前缀（全量）：10 条；合计是金额列的代数和（全是正数），
    // 不是 0——runbook 写明「合计不是 0 是正常的，平衡看下一步」。
    const { prefix, balances } = await handwrittenLedgerSections(undefined);
    expect(sections[1].rows).toEqual(prefix);
    expect(sections[1].rows[0]).toMatchObject({
      max_seq: "10",
      entry_count: "10",
      amount_sum: "45200",
    });

    // 账户余额：托管、打款、费用等账户逐一与手写 SQL 一致。
    expect(sections[2].rows).toEqual(balances);
    const balanceOf = Object.fromEntries(
      sections[2].rows.map((row) => [row.account, row.balance]),
    );
    expect(balanceOf).toMatchObject({
      "SECURED:rc-j1": "0",
      "PAYABLE:rc-w1": "6000",
      "PAIDOUT:rc-w1": "4000",
      "REQUESTER:rc-r1": "-10600",
    });

    // 待派发退款：只有没登记网关退款 / 差额的两条（rc-e5、rc-e10）。
    expect(sections[3].rows).toEqual((await handwrittenPendingRefunds()).rows);
    expect(sections[3].rows.map((row) => row.id)).toEqual(["rc-e5", "rc-e10"]);
  });

  it("带 --max-seq 与 --key-version：五节，账本两节按 seq 限定、旧版本按 v3 前缀", async () => {
    const maxSeq = await fixtureMaxSeq();
    const sections = await withReadOnly(pool, (client) =>
      runRestoreCheck(client, { maxSeq, keyVersion: 3 }),
    );

    expect(sections.map((section) => section.title)).toEqual([
      "行数核对",
      "账本前缀",
      "账户余额",
      "待派发退款",
      "旧版本行数",
    ]);

    // 行数与待派发退款不随 maxSeq 限定；账本两节只数到 rc-e6 的 seq。
    expect(sections[0].rows).toEqual((await handwrittenRowCounts()).rows);
    expect(sections[3].rows).toEqual((await handwrittenPendingRefunds()).rows);
    const { prefix, balances } = await handwrittenLedgerSections(maxSeq);
    expect(sections[1].rows).toEqual(prefix);
    expect(sections[1].rows[0]).toMatchObject({ entry_count: "6" });
    expect(sections[2].rows).toEqual(balances);
    // 前缀里 rc-e7～rc-e10 不计入：REQUESTER 余额只剩前 6 条的进出。
    const limitedBalanceOf = Object.fromEntries(
      sections[2].rows.map((row) => [row.account, row.balance]),
    );
    expect(limitedBalanceOf).toMatchObject({ "REQUESTER:rc-r1": "-11200" });
    expect(Object.keys(limitedBalanceOf)).not.toContain("PAIDOUT:rc-w1");

    // 旧版本行数（v3）：两张表各 1 行 v2 密文；payout_lines 无 NULL 行。
    expect(sections[4].rows).toEqual((await handwrittenOldVersionRows()).rows);
    const oldVersions = Object.fromEntries(
      sections[4].rows.map((row) => [row.t, row.count]),
    );
    expect(oldVersions).toEqual({
      payout_lines: "1",
      worker_bank_accounts: "1",
    });
  });

  it("只读事务里执行 INSERT 被数据库拒绝（SQLSTATE 25006），且没有写入", async () => {
    await expect(
      withReadOnly(pool, async (client) => {
        await client.query(
          "INSERT INTO ledger_entries (id, from_account, to_account, amount, memo) VALUES ('rc-x', 'A', 'B', 1, '写')",
        );
      }),
    ).rejects.toMatchObject({ code: "25006" });

    const { rows } = await pool.query(
      "SELECT count(*) AS count FROM ledger_entries",
    );
    expect(rows[0].count).toBe("10");
  });

  it("withReadOnly 返回 run 的结果；run 抛错时原样上抛、连接归还后池仍可用", async () => {
    await expect(
      withReadOnly(pool, async (client) => {
        const { rows } = await client.query("SELECT 1 AS one");
        return rows[0].one;
      }),
    ).resolves.toBe(1);

    await expect(
      withReadOnly(pool, async () => {
        throw new Error("boom-1803");
      }),
    ).rejects.toThrow("boom-1803");

    // run 抛错后事务已回滚、连接已归还：同一个池还能正常跑查询。
    await expect(pool.query("SELECT 1 AS one")).resolves.toBeTruthy();
    const { rows } = await pool.query(
      "SELECT count(*) AS count FROM ledger_entries",
    );
    expect(rows[0].count).toBe("10");
  });
});

afterAll(async () => {
  await pool.end();
});

// refund-backfill.ts 的 PostgreSQL 测试（#1826，父票 #1806）：真库上逐项
// 校验拒绝（两张退款表行数不变）与预演 / confirm 的写入结果（逐列断言）。
// 放在连测试库的 describePg 里（#129）；夹具照 postgres-repository.test.ts
// 的 runRestoreCheck 用例直接 INSERT。
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { describe, it } from "vitest";

import { backfillRefund } from "./refund-backfill";
import { describePg, pgTestUrl, truncateAll } from "./test-db";

const REFUND_AT = new Date("2026-12-17T03:04:05.000Z");

describePg("backfillRefund：逐项校验与写入", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: pgTestUrl() });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateAll(pool);
    await pool.query(`
      INSERT INTO users (id, phone, role, created_at) VALUES
        ('rb-r1', '+64210000911', 'requester', '2026-12-01T10:00:00Z');
      INSERT INTO jobs (id, requester_id, title, description, price, status, time_window_start, time_window_end, published_at) VALUES
        ('rb-j1', 'rb-r1', '搬桌子', '{"text":"搬桌子","lang":"zh-CN"}', 10000, 'open', '2026-12-02T09:00:00Z', '2026-12-02T12:00:00Z', '2026-12-01T10:05:00Z'),
        ('rb-j2', 'rb-r1', '修门', '{"text":"修门","lang":"zh-CN"}', 8000, 'open', '2026-12-03T09:00:00Z', '2026-12-03T12:00:00Z', '2026-12-01T10:06:00Z'),
        ('rb-j3', 'rb-r1', '修窗', '{"text":"修窗","lang":"zh-CN"}', 5000, 'open', '2026-12-04T09:00:00Z', '2026-12-04T12:00:00Z', '2026-12-01T10:07:00Z');
      INSERT INTO job_payments (job_id, payment_intent_id, price, fee, status, created_at) VALUES
        ('rb-j1', 'pi_rb_1', 10000, 1000, 'succeeded', '2026-12-01T10:05:30Z'),
        ('rb-j2', NULL, 8000, 700, 'pending', '2026-12-01T10:06:30Z');
      INSERT INTO ledger_entries (id, at, from_account, to_account, amount, job_id, memo) VALUES
        ('rb-e1', '2026-12-02T10:00:00Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 11000, 'rb-j1', '取消退款（可补录）'),
        ('rb-e2', '2026-12-02T10:01:00Z', 'SECURED:rb-j2', 'PAYABLE:rb-w1', 8000, 'rb-j2', '完工打款（不是退款分录）'),
        ('rb-e3', '2026-12-02T10:02:00Z', 'FEE', 'REQUESTER:rb-r1', 1000, 'rb-j2', '费用退款（付款记录没有 intent）'),
        ('rb-e4', '2026-12-02T10:03:00Z', 'SECURED:rb-j3', 'REQUESTER:rb-r1', 5000, 'rb-j3', '过期退款（没有付款记录）'),
        ('rb-e5', '2026-12-02T10:04:00Z', 'PAYABLE:rb-w1', 'REQUESTER:rb-r1', 2000, 'rb-j1', 'from_account 不是 SECURED:/FEE（不是退款分录，该单有 intent）'),
        ('rb-e6', '2026-12-02T10:05:00Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 3000, NULL, 'job_id 为空（不是退款分录）'),
        ('rb-e8', '2026-12-02T10:05:30Z', 'SECURED:rb-j1', 'REQUESTER:rb-r1', 3000, '', 'job_id 是空串（不是退款分录）'),
        ('rb-e7', '2026-12-02T10:06:00Z', 'FEE', 'REQUESTER:rb-r1', 1000, 'rb-j1', '费用退款（可补录，该单有 intent）');
    `);
  });

  /** 两张退款表的行数：拒绝用例断言它不变。 */
  async function refundRowCounts(): Promise<{ refunds: number; shortfalls: number }> {
    const refunds = Number(
      (await pool.query("SELECT count(*) AS c FROM gateway_refunds")).rows[0].c,
    );
    const shortfalls = Number(
      (await pool.query("SELECT count(*) AS c FROM gateway_refund_shortfalls")).rows[0].c,
    );
    return { refunds, shortfalls };
  }

  it.each([
    ["分录不存在", "rb-missing", 11000],
    ["分录不是退款分录（to_account 是 PAYABLE:）", "rb-e2", 8000],
    ["分录不是退款分录（from_account 不是 SECURED:/FEE）", "rb-e5", 2000],
    ["分录不是退款分录（job_id 为空）", "rb-e6", 3000],
    ["没有付款记录", "rb-e4", 5000],
    ["付款记录还没有 payment_intent_id", "rb-e3", 1000],
    ["金额为 0", "rb-e1", 0],
    ["金额超过分录金额", "rb-e1", 11001],
    ["金额为负", "rb-e1", -1],
    ["金额不是整数", "rb-e1", 1.5],
  ] as const)(
    "拒绝（%s）：退出原因正确，两张退款表行数不变",
    async (_name, entryId, amount) => {
      const before = await refundRowCounts();

      const result = await backfillRefund(
        pool,
        { ledgerEntryId: entryId, refundId: "re_test_reject", amount, refundedAt: REFUND_AT },
        { confirm: true },
      );

      // 具体原因由下一组用例逐项锁；这里锁「被拒且两张表没写」。
      expect(result).toEqual({ ok: false, reason: expect.any(String) });
      expect(await refundRowCounts()).toEqual(before);
    },
  );

  // 前一组锁「被拒且没写」，这一组逐项锁具体拒绝原因：改坏某一项校验
  // （例如删掉 notRefundEntry 判断）只有对应的用例会变红。
  it.each([
    // 金额逐行写明，不按 reason 推：金额 0 与超过分录金额各自锁一条。
    ["分录不存在 → entryNotFound", "rb-missing", 1, "entryNotFound"],
    ["不是退款分录 → notRefundEntry", "rb-e2", 1, "notRefundEntry"],
    ["没有付款记录 → paymentMissing", "rb-e4", 1, "paymentMissing"],
    ["没有 intent → paymentIntentMissing", "rb-e3", 1, "paymentIntentMissing"],
    ["金额 0 → amountOutOfRange", "rb-e1", 0, "amountOutOfRange"],
    ["金额超过分录 → amountOutOfRange", "rb-e1", 11001, "amountOutOfRange"],
  ] as const)("拒绝原因逐项对应（%s）", async (_name, entryId, amount, reason) => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: entryId, refundId: "re_test_reason", amount, refundedAt: REFUND_AT },
      { confirm: true },
    );
    expect(result).toEqual({ ok: false, reason });
  });

  // to_account 是 REQUESTER: 时，只靠 from_account 与 job_id 两个条件挡下：
  // 改坏其中任一判断（例如把 from_account 判断换成 false、删掉 job_id
  // 为空的判断）这里会变红。rb-e5 的单有 intent、金额在范围内，没有
  // 别的校验能替它挡。
  it.each([
    ["from_account 既不以 SECURED: 开头也不是 FEE", "rb-e5", 2000],
    ["job_id 为空", "rb-e6", 3000],
    // NULL 由 typeof 挡下，空串才锁得住 jobId.length === 0 这一条。
    ["job_id 是空串", "rb-e8", 3000],
  ] as const)(
    "不是退款分录（%s）：notRefundEntry，两张退款表行数不变",
    async (_name, entryId, amount) => {
      const before = await refundRowCounts();

      const result = await backfillRefund(
        pool,
        { ledgerEntryId: entryId, refundId: "re_test_notrefund", amount, refundedAt: REFUND_AT },
        { confirm: true },
      );

      expect(result).toEqual({ ok: false, reason: "notRefundEntry" });
      expect(await refundRowCounts()).toEqual(before);
    },
  );

  it("from_account 是 FEE 的费用退款：confirm 后写入 gateway_refunds", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e7", refundId: "re_test_fee", amount: 1000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e7",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 1000,
        reference: "re_test_fee",
        createdAt: REFUND_AT,
      },
    });
    const refunds = (
      await pool.query("SELECT ledger_entry_id, amount, reference FROM gateway_refunds")
    ).rows;
    expect(refunds).toEqual([{ ledger_entry_id: "rb-e7", amount: "1000", reference: "re_test_fee" }]);
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 0 });
  });

  it("已有 gateway_refunds 记录：拒绝且不再新写", async () => {
    await pool.query(
      "INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 're_old_1', '2026-12-16T00:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dup", amount: 11000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "alreadyInGatewayRefunds" });
    expect(await refundRowCounts()).toEqual(before);
  });

  it("已有 gateway_refund_shortfalls 记录：拒绝且不再新写", async () => {
    await pool.query(
      "INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at) VALUES ('rb-e1', 'rb-j1', 'pi_rb_1', 11000, 6000, 5000, '2026-12-16T00:00:00Z')",
    );
    const before = await refundRowCounts();

    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dup", amount: 6000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({ ok: false, reason: "alreadyInShortfalls" });
    expect(await refundRowCounts()).toEqual(before);
  });

  it("预演（不带 confirm）全额：返回将写入的一行，两张表行数不变", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dry", amount: 11000, refundedAt: REFUND_AT },
      { confirm: false },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 11000,
        reference: "re_test_dry",
        createdAt: REFUND_AT,
      },
    });
    expect(await refundRowCounts()).toEqual({ refunds: 0, shortfalls: 0 });
  });

  it("预演（不带 confirm）部分退款：返回将写入的两行，两张表行数不变", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_dry2", amount: 6000, refundedAt: REFUND_AT },
      { confirm: false },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      refund: expect.objectContaining({ amount: 6000, reference: "re_test_dry2" }),
      shortfall: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        entryAmount: 11000,
        refundedAmount: 6000,
        shortfall: 5000,
        createdAt: REFUND_AT,
      },
    });
    expect(await refundRowCounts()).toEqual({ refunds: 0, shortfalls: 0 });
  });

  it("confirm 全额：只写 gateway_refunds 一行，逐列与入参一致", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_full", amount: 11000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      shortfall: undefined,
      refund: {
        ledgerEntryId: "rb-e1",
        jobId: "rb-j1",
        paymentIntentId: "pi_rb_1",
        amount: 11000,
        reference: "re_test_full",
        createdAt: REFUND_AT,
      },
    });

    const refunds = (
      await pool.query(
        "SELECT ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at FROM gateway_refunds",
      )
    ).rows;
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toEqual({
      ledger_entry_id: "rb-e1",
      job_id: "rb-j1",
      payment_intent_id: "pi_rb_1",
      // pg 对 bigint 返回字符串
      amount: "11000",
      reference: "re_test_full",
      created_at: REFUND_AT,
    });
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 0 });
  });

  it("confirm 部分退款：gateway_refunds 与 gateway_refund_shortfalls 各一行，shortfall 是差额、created_at 都是退款时间", async () => {
    const result = await backfillRefund(
      pool,
      { ledgerEntryId: "rb-e1", refundId: "re_test_part", amount: 6000, refundedAt: REFUND_AT },
      { confirm: true },
    );

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      refund: expect.objectContaining({ amount: 6000 }),
      shortfall: expect.objectContaining({ shortfall: 5000 }),
    });

    const refunds = (await pool.query("SELECT amount, reference, created_at FROM gateway_refunds")).rows;
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(6000);
    expect(refunds[0].reference).toBe("re_test_part");
    expect((refunds[0].created_at as Date).toISOString()).toBe(REFUND_AT.toISOString());

    const shortfalls = (
      await pool.query(
        "SELECT ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at FROM gateway_refund_shortfalls",
      )
    ).rows;
    expect(shortfalls).toHaveLength(1);
    expect(shortfalls[0]).toEqual({
      ledger_entry_id: "rb-e1",
      job_id: "rb-j1",
      payment_intent_id: "pi_rb_1",
      entry_amount: "11000",
      refunded_amount: "6000",
      shortfall: "5000",
      created_at: REFUND_AT,
    });
    expect(await refundRowCounts()).toEqual({ refunds: 1, shortfalls: 1 });
  });
});

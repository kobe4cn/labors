// 对账纯函数 reconcile（#1445，#1313 第一片）：把账本余额和 Payout 批次行
// 逐项对上，四组数据（PAYOUT_PENDING、PAIDOUT、Guarantee、Recovery）各有
// 账本值、对照值和差异（整数分）。数据手写（写法照
// app/core/payout-summary.test.ts），不走 Repository：这里测的是纯函数的
// 口径，不测存取。
// 覆盖：空输入四组都是 0；正常数据（建批、登记已转账、登记失败带扣回
// 反记、老批次、Guarantee 赔付、另派返修、核销、平台外收款都走一遍）
// 四组差异都是 0；每组各一例不一致数据——只有本组有差异，其他组仍为 0；
// Guarantee 组另附已赔付给发单方合计 paidToRequesters（Σ GUARANTEE →
// `REQUESTER:*`，#3039）：有赔付、无赔付两种情况都断言；合计之内按单条
// 赔付分录的退款状态分两列（refundedToRequesters / pendingToRequesters，
// #3403）：已退成功（succeeded、线下转账已登记、存量分录）与处理中 /
// 失败（failed、还没派发、差额记录）各有用例，两列之和恒等于合计；
// 按 Worker 比较取账本和批次行两边 workerId 的并集，按 workerId 的码点
// 顺序排、和 locale 无关（#1497）；Recovery 组逐个 Worker 标出
// `RECOVERY:<w>` 余额为正的（overRecovered，#1497）——一个人的多扣抵掉
// 另一个人的欠款时，守恒式对得上，只看汇总发现不了；缺银行账户的待付
//（#1448）：只列名单里 PAYABLE 余额 > 0 的 Worker，金额是账本快照里的
// PAYABLE 余额，不传名单是空组。
import { describe, expect, it } from "vitest";

import { balances, type LedgerEntry } from "./ledger";
import { GUARANTEE_PAYOUT_MEMO_PREFIX, LEGACY_OPERATOR_MARKER } from "./guarantee-refund";
import type {
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
  GuaranteeOfflineTransfer,
} from "./ports/ledger";
import type {
  Payout,
  PayoutBatchLine,
  PayoutLine,
  PayoutLineStatus,
} from "./ports/payout";
import { reconcile } from "./reconciliation";
import type { GuaranteeRefundOutcomes } from "../requester/guarantee-refund";
import { guaranteePayoutStatusOf } from "../requester/guarantee-refund";
import type { GuaranteePayoutStatus, Reconciliation, ReconRow } from "./reconciliation";
import { EXTERNAL_RECEIPT_ACCOUNT, WRITEOFF_ACCOUNT } from "./recovery-actions";

const NOW = new Date("2026-12-08T08:00:00.000Z");

function entry(from: string, to: string, amount: number): LedgerEntry {
  return { id: crypto.randomUUID(), at: NOW, from, to, amount, memo: "test" };
}

let lineSeq = 0;

/** 批次行（payout_lines）：对账只看 workerId、amount、recovered、status。 */
function batchLine(
  workerId: string,
  amount: number,
  status: PayoutLineStatus,
  recovered = 0,
): PayoutBatchLine {
  lineSeq += 1;
  return {
    id: `line-${lineSeq}`,
    payoutId: "po-1",
    lineNo: lineSeq,
    workerId,
    amount,
    recovered,
    status,
    accountName: "Worker",
    accountNumberMasked: "12-••••-•••••23-00",
    payableEntryIds: [],
  };
}

/** Payout 批次记录（payouts）：lines 是 jsonb lines，老批次才有内容。 */
function payout(id: string, lines: PayoutLine[]): Payout {
  return { id, seq: 1, at: NOW, operatorId: "operator-1", lines };
}

/** 对得上的一组：账本值、对照值、差异都是 0。 */
const ZERO: ReconRow = { ledger: 0, expected: 0, diff: 0 };

/** 对得上的 Guarantee 组（#3039）：余额对 0，没有已赔付给发单方的分录。 */
const GUARANTEE_ZERO = {
  ...ZERO,
  paidToRequesters: 0,
  refundedToRequesters: 0,
  pendingToRequesters: 0,
};

/**
 * 现有用例的退款状态回调（#3403 之前的口径）：一律返回 null——这些用例
 * 的分录 memo 不是新格式（存量），状态本来就是 null，全部归「已退成功」。
 * 按状态分列的用例各自绑定真实判断，见下面的 describe。
 */
const statusAllLegacy = (): GuaranteePayoutStatus => null;

/** 对得上的 Recovery 组（多出四个分项；没有余额为正的 `RECOVERY:<w>`）。 */
const RECOVERY_ZERO = {
  ...ZERO,
  recovered: 0,
  writeOff: 0,
  externalReceipt: 0,
  outstanding: 0,
  overRecovered: [],
};

/** 缺银行账户的待付是空组（#1448）：没有行、合计 0。 */
const MISSING_ZERO: Reconciliation["missingBankAccount"] = {
  byWorker: [],
  total: 0,
};

/** 整份结果都没有差异：四组全 0，没有按 Worker 的行。 */
const ALL_CLEAR: Reconciliation = {
  payoutPending: { total: ZERO, byWorker: [] },
  paidOut: ZERO,
  guarantee: GUARANTEE_ZERO,
  recovery: RECOVERY_ZERO,
  missingBankAccount: MISSING_ZERO,
};

describe("reconcile（#1445：账本对 Payout 批次行）", () => {
  it("空输入（空账本、无批次行、无批次）：四组都是 0，不抛错", () => {
    expect(reconcile([], [], [], [], statusAllLegacy)).toEqual(ALL_CLEAR);
  });

  it("PAYOUT_PENDING：按 Worker 逐个比，取账本和批次行两边 workerId 的并集、按 workerId 排序；只在一边出现的 Worker 也列出来", () => {
    // 输入故意乱序（账本 w3、w2；批次行 w4、w1、w2、w4），输出仍按 workerId 排。
    const entries = [
      // 账本里有待转账的钱、却没有待转账行：只在账本这一边
      entry("PAYABLE:w3", "PAYOUT_PENDING:w3", 7_000),
      entry("PAYABLE:w2", "PAYOUT_PENDING:w2", 5_000),
    ];
    const lines = [
      batchLine("w4", 2_000, "pending"),
      // 有待转账行、账本里没有：只在批次行这一边
      batchLine("w1", 3_000, "pending"),
      batchLine("w2", 5_000, "pending"),
      // 同一 Worker 两行：对照值是两行合计
      batchLine("w4", 1_000, "pending"),
    ];

    const result = reconcile(entries, lines, [], [], statusAllLegacy);

    expect(result.payoutPending).toEqual({
      total: { ledger: 12_000, expected: 11_000, diff: 1_000 },
      byWorker: [
        { workerId: "w1", ledger: 0, expected: 3_000, diff: -3_000 },
        { workerId: "w2", ledger: 5_000, expected: 5_000, diff: 0 },
        { workerId: "w3", ledger: 7_000, expected: 0, diff: 7_000 },
        { workerId: "w4", ledger: 0, expected: 3_000, diff: -3_000 },
      ],
    });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("PAYOUT_PENDING：按 workerId 的码点顺序排、和 locale 无关——大小写混排、带重音字母的 workerId 也是", () => {
    // 码点顺序只看编码：大写（0x41 起）< 小写（0x61 起）< 带重音的字母
    // （0xC9 起），所以 ANDRÉ < Alpha（第二个字符 N < l）< bob < zoe < Émile
    // < élise。localeCompare 按字母的读音排（Alpha < ANDRÉ < bob < élise <
    // Émile < zoe），和码点顺序不一样。输入两边的顺序都故意打乱。
    const entries = [
      entry("PAYABLE:zoe", "PAYOUT_PENDING:zoe", 6_000),
      entry("PAYABLE:ANDRÉ", "PAYOUT_PENDING:ANDRÉ", 1_000),
      entry("PAYABLE:élise", "PAYOUT_PENDING:élise", 5_000),
      entry("PAYABLE:bob", "PAYOUT_PENDING:bob", 3_000),
      entry("PAYABLE:Émile", "PAYOUT_PENDING:Émile", 4_000),
      entry("PAYABLE:Alpha", "PAYOUT_PENDING:Alpha", 2_000),
    ];
    const lines = [
      batchLine("Alpha", 2_000, "pending"),
      batchLine("Émile", 4_000, "pending"),
      batchLine("ANDRÉ", 1_000, "pending"),
      batchLine("zoe", 6_000, "pending"),
      batchLine("élise", 5_000, "pending"),
      batchLine("bob", 3_000, "pending"),
    ];

    const result = reconcile(entries, lines, [], [], statusAllLegacy);

    expect(result.payoutPending).toEqual({
      total: { ledger: 21_000, expected: 21_000, diff: 0 },
      byWorker: [
        { workerId: "ANDRÉ", ledger: 1_000, expected: 1_000, diff: 0 },
        { workerId: "Alpha", ledger: 2_000, expected: 2_000, diff: 0 },
        { workerId: "bob", ledger: 3_000, expected: 3_000, diff: 0 },
        { workerId: "zoe", ledger: 6_000, expected: 6_000, diff: 0 },
        { workerId: "Émile", ledger: 4_000, expected: 4_000, diff: 0 },
        { workerId: "élise", ledger: 5_000, expected: 5_000, diff: 0 },
      ],
    });
  });

  it("PAYOUT_PENDING：登记结果后余额为 0 的 Worker 不列——已转账、已失败的行退出这一组", () => {
    const entries = [
      // w1 登记已转账：PAYOUT_PENDING 清零，钱进了 PAIDOUT
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 10_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 10_000),
      // w2 登记失败：PAYOUT_PENDING 清零，钱退回 PAYABLE
      entry("PAYABLE:w2", "PAYOUT_PENDING:w2", 4_000),
      entry("PAYOUT_PENDING:w2", "PAYABLE:w2", 4_000),
    ];
    const lines = [
      batchLine("w1", 10_000, "paid"),
      batchLine("w2", 4_000, "failed"),
    ];

    const result = reconcile(entries, lines, [], [], statusAllLegacy);

    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual({ ledger: 10_000, expected: 10_000, diff: 0 });
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("不一致（PAYOUT_PENDING）：批次行是 pending、账本里却没有对应的 PAYOUT_PENDING 条目——这一行和总计都有差异，其他组仍为 0", () => {
    // 钱还停在 PAYABLE，没有记 PAYABLE → PAYOUT_PENDING
    const entries = [entry("SECURED:job-1", "PAYABLE:w1", 10_000)];

    const result = reconcile(entries, [batchLine("w1", 10_000, "pending")], [], [], statusAllLegacy);

    expect(result.payoutPending).toEqual({
      total: { ledger: 0, expected: 10_000, diff: -10_000 },
      byWorker: [{ workerId: "w1", ledger: 0, expected: 10_000, diff: -10_000 }],
    });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("PAIDOUT：账本对 paid 行金额之和；老批次（jsonb lines 不为空）按已转账计入，取行上扣回后的实付", () => {
    const entries = [
      // 新批次：w1 建批后登记已转账
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 10_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 10_000),
      // 老批次（#1307 之前）：先记扣回，再直接记 PAYABLE → PAIDOUT
      entry("GUARANTEE", "REQUESTER:r1", 4_000),
      entry("RECOVERY:w2", "GUARANTEE", 4_000),
      entry("PAYABLE:w2", "RECOVERY:w2", 4_000),
      entry("PAYABLE:w2", "PAIDOUT:w2", 6_000),
    ];
    const lines = [batchLine("w1", 10_000, "paid")];
    const payouts = [
      payout("po-legacy", [
        { workerId: "w2", amount: 6_000, recovered: 4_000, reference: "ref-1" },
      ]),
    ];

    const result = reconcile(entries, lines, payouts, [], statusAllLegacy);

    expect(result.paidOut).toEqual({ ledger: 16_000, expected: 16_000, diff: 0 });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    // 老批次数据里那笔 GUARANTEE → REQUESTER:r1 的 4_000 计进已赔付给发单方
    expect(result.guarantee).toEqual({ ledger: 0, expected: 0, diff: 0, paidToRequesters: 4_000, refundedToRequesters: 4_000, pendingToRequesters: 0 });
    expect(result.recovery).toEqual({
      ledger: 4_000,
      expected: 4_000,
      diff: 0,
      recovered: 4_000,
      writeOff: 0,
      externalReceipt: 0,
      outstanding: 0,
      overRecovered: [],
    });
  });

  it("PAIDOUT：payouts 里混着新批次（jsonb lines 是空数组）时，明细只按批次行计一次", () => {
    const entries = [
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 10_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 10_000),
      entry("PAYABLE:w2", "PAIDOUT:w2", 7_000),
    ];
    const lines = [batchLine("w1", 10_000, "paid")];
    // 调用方可以直接传 listPayouts() 的全部批次：新批次的明细在批次行里
    const payouts = [
      payout("po-new", []),
      payout("po-legacy", [
        { workerId: "w2", amount: 7_000, reference: "ref-2" },
      ]),
    ];

    const result = reconcile(entries, lines, payouts, [], statusAllLegacy);

    expect(result.paidOut).toEqual({ ledger: 17_000, expected: 17_000, diff: 0 });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("不一致（PAIDOUT）：行登记了已转账、账本里却没记 PAIDOUT——本组有差异，其他组仍为 0", () => {
    const entries = [entry("SECURED:job-1", "PAYABLE:w1", 10_000)];

    const result = reconcile(entries, [batchLine("w1", 10_000, "paid")], [], [], statusAllLegacy);

    expect(result.paidOut).toEqual({ ledger: 0, expected: 10_000, diff: -10_000 });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("不一致（PAIDOUT）：老批次记进 PAIDOUT 的金额比 jsonb 行多——本组有差异，其他组仍为 0", () => {
    const entries = [entry("PAYABLE:w1", "PAIDOUT:w1", 7_000)];
    const payouts = [
      payout("po-legacy", [{ workerId: "w1", amount: 6_000, reference: "ref-1" }]),
    ];

    const result = reconcile(entries, [], payouts, [], statusAllLegacy);

    expect(result.paidOut).toEqual({ ledger: 7_000, expected: 6_000, diff: 1_000 });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("登记失败：failed 行不进任何一组的对照值，扣回反记后 Recovery 恢复到建批前", () => {
    const entries = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000),
      // Guarantee 赔付：w1 欠 3_000
      entry("GUARANTEE", "REQUESTER:r1", 3_000),
      entry("RECOVERY:w1", "GUARANTEE", 3_000),
      // 建批：扣回 3_000，待转账 7_000
      entry("PAYABLE:w1", "RECOVERY:w1", 3_000),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 7_000),
      // 登记失败：7_000 退回 PAYABLE，扣回的 3_000 反记回去
      entry("PAYOUT_PENDING:w1", "PAYABLE:w1", 7_000),
      entry("RECOVERY:w1", "PAYABLE:w1", 3_000),
    ];
    const lines = [batchLine("w1", 7_000, "failed", 3_000)];

    const result = reconcile(entries, lines, [], [], statusAllLegacy);

    expect(result).toEqual({
      payoutPending: { total: ZERO, byWorker: [] },
      paidOut: ZERO,
      // 赔付给 r1 的 3_000 还没扣回：守恒式照旧对得上，合计里读得到这笔垫付
      guarantee: { ledger: 0, expected: 0, diff: 0, paidToRequesters: 3_000, refundedToRequesters: 3_000, pendingToRequesters: 0 },
      recovery: {
        ledger: 3_000,
        expected: 3_000,
        diff: 0,
        recovered: 0,
        writeOff: 0,
        externalReceipt: 0,
        outstanding: 3_000,
        overRecovered: [],
      },
      // 不传名单：空组
      missingBankAccount: MISSING_ZERO,
    });
  });

  it("正常数据：建批、登记已转账、登记失败带扣回反记、老批次、Guarantee 赔付、另派返修、核销、平台外收款都走一遍，四组差异都是 0", () => {
    const entries = [
      // Acceptance：w1 40_000、w2 20_000、w3 30_000、w4 8_000 进入应付
      entry("SECURED:job-1", "PAYABLE:w1", 40_000),
      entry("SECURED:job-2", "PAYABLE:w2", 20_000),
      entry("SECURED:job-3", "PAYABLE:w3", 30_000),
      entry("SECURED:job-4", "PAYABLE:w4", 8_000),
      // Guarantee 赔付：w1、w4 各产生等额 Recovery
      entry("GUARANTEE", "REQUESTER:r1", 30_000),
      entry("RECOVERY:w1", "GUARANTEE", 30_000),
      entry("GUARANTEE", "REQUESTER:r2", 12_000),
      entry("RECOVERY:w4", "GUARANTEE", 12_000),
      // 另派返修：返修费 9_000 由平台出资付给 w5，原 Worker w2 产生等额 Recovery
      entry("GUARANTEE", "PAYABLE:w5", 9_000),
      entry("RECOVERY:w2", "GUARANTEE", 9_000),
      // 建批（planPayout：每次最多扣应付的一半）：w1 扣回 20_000、实付
      // 20_000；w2 扣回 9_000、实付 11_000；w3 没有欠款、实付 30_000；
      // w4 扣回 4_000、实付 4_000；w5 没有欠款、实付 9_000
      entry("PAYABLE:w1", "RECOVERY:w1", 20_000),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 20_000),
      entry("PAYABLE:w2", "RECOVERY:w2", 9_000),
      entry("PAYABLE:w2", "PAYOUT_PENDING:w2", 11_000),
      entry("PAYABLE:w3", "PAYOUT_PENDING:w3", 30_000),
      entry("PAYABLE:w4", "RECOVERY:w4", 4_000),
      entry("PAYABLE:w4", "PAYOUT_PENDING:w4", 4_000),
      entry("PAYABLE:w5", "PAYOUT_PENDING:w5", 9_000),
      // 登记已转账：w1、w3、w5
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 20_000),
      entry("PAYOUT_PENDING:w3", "PAIDOUT:w3", 30_000),
      entry("PAYOUT_PENDING:w5", "PAIDOUT:w5", 9_000),
      // 登记失败：w2 的 11_000 退回应付，扣回的 9_000 反记回去
      entry("PAYOUT_PENDING:w2", "PAYABLE:w2", 11_000),
      entry("RECOVERY:w2", "PAYABLE:w2", 9_000),
      // 核销 6_000、平台外收款 4_000：w1 剩下的 10_000 结清
      entry(WRITEOFF_ACCOUNT, "RECOVERY:w1", 6_000),
      entry(EXTERNAL_RECEIPT_ACCOUNT, "RECOVERY:w1", 4_000),
      // 老批次：w6 直接记进 PAIDOUT
      entry("SECURED:job-6", "PAYABLE:w6", 7_000),
      entry("PAYABLE:w6", "PAIDOUT:w6", 7_000),
    ];
    const lines = [
      batchLine("w1", 20_000, "paid", 20_000),
      batchLine("w2", 11_000, "failed", 9_000),
      batchLine("w3", 30_000, "paid"),
      batchLine("w4", 4_000, "pending", 4_000),
      batchLine("w5", 9_000, "paid"),
    ];
    const payouts = [
      payout("po-legacy", [
        { workerId: "w6", amount: 7_000, reference: "ref-1" },
      ]),
    ];

    expect(reconcile(entries, lines, payouts, [], statusAllLegacy)).toEqual({
      // 不传名单：空组
      missingBankAccount: MISSING_ZERO,
      // 只剩 w4 一行待转账；登记过结果的 Worker 余额为 0，不列
      payoutPending: {
        total: { ledger: 4_000, expected: 4_000, diff: 0 },
        byWorker: [{ workerId: "w4", ledger: 4_000, expected: 4_000, diff: 0 }],
      },
      // paid 行 20_000 + 30_000 + 9_000，加老批次 7_000
      paidOut: { ledger: 66_000, expected: 66_000, diff: 0 },
      // 赔付给 r1、r2 的合计 42_000；另派返修走 GUARANTEE → PAYABLE:w5，不计
      guarantee: { ledger: 0, expected: 0, diff: 0, paidToRequesters: 42_000, refundedToRequesters: 42_000, pendingToRequesters: 0 },
      // Guarantee 产生的 Recovery：w1 30_000 + w2 9_000 + w4 12_000
      recovery: {
        ledger: 51_000,
        expected: 51_000,
        diff: 0,
        // 扣回 20_000 + 9_000 + 4_000，减去失败反记的 9_000
        recovered: 24_000,
        writeOff: 6_000,
        externalReceipt: 4_000,
        // 未结：w2 9_000 + w4 8_000（w1 已结清）
        outstanding: 17_000,
        // 没有 `RECOVERY:<w>` 余额为正的 Worker：没有人被多扣
        overRecovered: [],
      },
    });
  });

  it("不一致（Guarantee）：赔付只记了 GUARANTEE 出账、没记配对的 Recovery——本组有差异，其他组仍为 0", () => {
    const entries = [entry("GUARANTEE", "REQUESTER:r1", 8_000)];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.guarantee).toEqual({
      ledger: -8_000,
      expected: 0,
      diff: -8_000,
      // 赔付出账了就算：有差异也不影响这一合计
      paidToRequesters: 8_000,
      refundedToRequesters: 8_000,
      pendingToRequesters: 0,
    });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.recovery).toEqual(RECOVERY_ZERO);
  });

  it("已赔付给发单方只计 GUARANTEE 出资：普通退款（SECURED / FEE / PAYMENT_FEE → REQUESTER）不计入（#3039）", () => {
    const entries = [
      entry("SECURED:j1", "REQUESTER:r1", 20_000),
      entry("FEE", "REQUESTER:r1", 1_000),
      entry("PAYMENT_FEE", "REQUESTER:r1", 500),
      entry("GUARANTEE", "REQUESTER:r1", 3_000),
      entry("RECOVERY:w1", "GUARANTEE", 3_000),
    ];

    expect(reconcile(entries, [], [], [], statusAllLegacy).guarantee).toEqual({ ...GUARANTEE_ZERO, paidToRequesters: 3_000, refundedToRequesters: 3_000 });
  });

  it("不一致（Guarantee）：只记了 Recovery 记回 GUARANTEE、没有出账——本组有差异，其他组仍为 0", () => {
    const entries = [entry("RECOVERY:w1", "GUARANTEE", 8_000)];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.guarantee).toEqual({ ledger: 8_000, expected: 0, diff: 8_000, paidToRequesters: 0, refundedToRequesters: 0, pendingToRequesters: 0 });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    // Recovery 组自己对得上：产生的 8_000 都还没扣回
    expect(result.recovery).toEqual({
      ledger: 8_000,
      expected: 8_000,
      diff: 0,
      recovered: 0,
      writeOff: 0,
      externalReceipt: 0,
      outstanding: 8_000,
      overRecovered: [],
    });
  });

  it("不一致（Recovery）：一条 Recovery 记错了科目（转到 GUARANTEE 以外的账户）——四项之和与 Guarantee 产生的总额对不上，其他组仍为 0", () => {
    const entries = [
      entry("GUARANTEE", "REQUESTER:r1", 8_000),
      entry("RECOVERY:w1", "GUARANTEE", 8_000),
      // 应该记 WRITEOFF → RECOVERY:w1，记成了从 RECOVERY:w1 转出
      entry("RECOVERY:w1", "FEE", 500),
    ];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.recovery).toEqual({
      ledger: 8_000,
      expected: 8_500,
      diff: -500,
      recovered: 0,
      writeOff: 0,
      externalReceipt: 0,
      outstanding: 8_500,
      overRecovered: [],
    });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual({ ledger: 0, expected: 0, diff: 0, paidToRequesters: 8_000, refundedToRequesters: 8_000, pendingToRequesters: 0 });
  });

  it("不一致（Recovery）：核销的钱没有记进 Recovery 账户——本组有差异，其他组仍为 0", () => {
    // 核销专户出了 500，RECOVERY:<w> 却没有收到：未结没有相应减少
    const entries = [entry(WRITEOFF_ACCOUNT, "FEE", 500)];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.recovery).toEqual({
      ledger: 0,
      expected: 500,
      diff: -500,
      recovered: 0,
      writeOff: 500,
      externalReceipt: 0,
      outstanding: 0,
      overRecovered: [],
    });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual(GUARANTEE_ZERO);
  });

  it("Recovery：一个 Worker 的 RECOVERY 余额为正、另一个为负、两者相抵——守恒式照样对得上（diff 是 0），overRecovered 恰好列出余额为正的 Worker 和金额", () => {
    // w1：Guarantee 赔付 5_000，还没扣回，欠 5_000（余额为负）
    // w2：没有欠款却被扣回 5_000（多扣），余额为正
    const entries = [
      entry("GUARANTEE", "REQUESTER:r1", 5_000),
      entry("RECOVERY:w1", "GUARANTEE", 5_000),
      entry("PAYABLE:w2", "RECOVERY:w2", 5_000),
    ];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.recovery).toEqual({
      ledger: 5_000,
      expected: 5_000,
      diff: 0,
      recovered: 5_000,
      writeOff: 0,
      externalReceipt: 0,
      // w2 的多扣抵掉了 w1 的欠款：合计是 0，只看合计发现不了
      outstanding: 0,
      overRecovered: [{ workerId: "w2", amount: 5_000 }],
    });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual({ ledger: 0, expected: 0, diff: 0, paidToRequesters: 5_000, refundedToRequesters: 5_000, pendingToRequesters: 0 });
  });

  it("Recovery：overRecovered 按同一种码点顺序排（和 locale 无关）；余额为负（还欠着）和余额为 0 的 Worker 不列", () => {
    // 账户按第一次出现的顺序进快照，这里故意不是码点顺序：Émile（0xC9）
    // 排在 zoe（0x7A）前面
    const entries = [
      // Émile、zoe 没有欠款却被扣回：各多扣了
      entry("PAYABLE:Émile", "RECOVERY:Émile", 5_000),
      entry("PAYABLE:zoe", "RECOVERY:zoe", 3_000),
      // Bob：赔付 8_000 产生欠款，还没扣回
      entry("GUARANTEE", "REQUESTER:r1", 8_000),
      entry("RECOVERY:Bob", "GUARANTEE", 8_000),
      // Alpha：扣回 2_000 后登记失败又反记回去，余额回到 0
      entry("PAYABLE:Alpha", "RECOVERY:Alpha", 2_000),
      entry("RECOVERY:Alpha", "PAYABLE:Alpha", 2_000),
    ];

    const result = reconcile(entries, [], [], [], statusAllLegacy);

    expect(result.recovery).toEqual({
      ledger: 8_000,
      expected: 8_000,
      diff: 0,
      // 扣回 5_000 + 3_000 + 2_000，减去失败反记的 2_000
      recovered: 8_000,
      writeOff: 0,
      externalReceipt: 0,
      // Bob 欠的 8_000 正好被 Émile、zoe 多扣的抵掉
      outstanding: 0,
      overRecovered: [
        { workerId: "zoe", amount: 3_000 },
        { workerId: "Émile", amount: 5_000 },
      ],
    });
    expect(result.payoutPending).toEqual({ total: ZERO, byWorker: [] });
    expect(result.paidOut).toEqual(ZERO);
    expect(result.guarantee).toEqual({ ledger: 0, expected: 0, diff: 0, paidToRequesters: 8_000, refundedToRequesters: 8_000, pendingToRequesters: 0 });
  });
});

describe("reconcile：Guarantee 赔付按退款状态分两列（#3403）", () => {
  // 空的网关结果与线下转账：派发器还没跑时的默认状态。
  const EMPTY_OUTCOMES: GuaranteeRefundOutcomes = { refunds: [], shortfalls: [] };

  // 新格式的 Guarantee 赔付分录（warranty-claim.ts 的写入口径）：状态按
  // entry.id 对回网关记录；每条赔付配一条等额的 Recovery 记回，GUARANTEE
  // 净额与 Recovery 守恒式照旧成立，别的组不受影响。
  const payoutEntry = (id: string, amount = 10_000): LedgerEntry => ({
    id,
    at: NOW,
    from: "GUARANTEE",
    to: "REQUESTER:r1",
    amount,
    jobId: "job-1",
    memo: GUARANTEE_PAYOUT_MEMO_PREFIX + "claim-1",
  });
  const paired = (payouts: LedgerEntry[]): LedgerEntry[] => [
    ...payouts,
    ...payouts.map((payout) => entry("RECOVERY:w1", "GUARANTEE", payout.amount)),
  ];

  // 与对账页同源的绑定：路由里就是
  // (e) => guaranteePayoutStatusOf(e, outcomes, transfers)，这里也用真实
  // 函数——另写一份回调，测试和实现就各说各话了。
  const statusOf =
    (
      outcomes: GuaranteeRefundOutcomes = EMPTY_OUTCOMES,
      transfers: readonly Pick<GuaranteeOfflineTransfer, "ledgerEntryId">[] = [],
    ) =>
    (e: LedgerEntry): GuaranteePayoutStatus =>
      guaranteePayoutStatusOf(e, outcomes, transfers);

  const refund = (
    ledgerEntryId: string,
    overrides?: Partial<Omit<GatewayRefundRecord, "ledgerEntryId">>,
  ): GatewayRefundRecord => ({
    ledgerEntryId,
    jobId: "job-1",
    paymentIntentId: "pi_1",
    amount: 10_000,
    reference: "re_1",
    ...overrides,
  });
  const shortfall = (
    ledgerEntryId: string,
    overrides?: Partial<Omit<GatewayRefundShortfallRecord, "ledgerEntryId">>,
  ): GatewayRefundShortfallRecord => ({
    ledgerEntryId,
    jobId: "job-1",
    paymentIntentId: "pi_1",
    entryAmount: 10_000,
    refundedAmount: 0,
    shortfall: 10_000,
    ...overrides,
  });

  /** 逐用例断言两列之和恒等于 paidToRequesters（每条分录必落一边）。 */
  const expectSumPaid = (guarantee: Reconciliation["guarantee"]) => {
    expect(guarantee.refundedToRequesters + guarantee.pendingToRequesters).toBe(
      guarantee.paidToRequesters,
    );
  };

  it("网关退款 succeeded：已退成功", () => {
    const result = reconcile(
      paired([payoutEntry("e1")]),
      [],
      [],
      [],
      statusOf({ refunds: [refund("e1", { gatewayStatus: "succeeded" })], shortfalls: [] }),
    );

    expect(result.guarantee).toEqual({
      ledger: 0,
      expected: 0,
      diff: 0,
      paidToRequesters: 10_000,
      refundedToRequesters: 10_000,
      pendingToRequesters: 0,
    });
    expectSumPaid(result.guarantee);
  });

  it("网关退款 failed：处理中 / 失败；同一分录登记线下转账后移到已退成功，paidToRequesters 不变", () => {
    const failed = {
      refunds: [refund("e1", { gatewayStatus: "failed" })],
      shortfalls: [],
    };

    const before = reconcile(paired([payoutEntry("e1")]), [], [], [], statusOf(failed));

    expect(before.guarantee.pendingToRequesters).toBe(10_000);
    expect(before.guarantee.refundedToRequesters).toBe(0);
    expectSumPaid(before.guarantee);

    // 登记后 listGatewayRefundOutcomes 仍会返回原 failed 记录（#3059）：
    // 线下转账优先，整条移到已退成功，合计不动。
    const after = reconcile(
      paired([payoutEntry("e1")]),
      [],
      [],
      [],
      statusOf(failed, [{ ledgerEntryId: "e1" }]),
    );

    expect(after.guarantee.pendingToRequesters).toBe(0);
    expect(after.guarantee.refundedToRequesters).toBe(10_000);
    expect(after.guarantee.paidToRequesters).toBe(before.guarantee.paidToRequesters);
    expectSumPaid(after.guarantee);
  });

  it("存量分录（memo 带「 by operator 」，#3035 之前）没有退款状态：归已退成功", () => {
    const legacy: LedgerEntry = {
      id: "legacy-1",
      at: NOW,
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 7_000,
      jobId: "job-1",
      memo: GUARANTEE_PAYOUT_MEMO_PREFIX + "claim-old" + LEGACY_OPERATOR_MARKER + "operator-1",
    };

    const result = reconcile(
      [legacy, entry("RECOVERY:w1", "GUARANTEE", 7_000)],
      [],
      [],
      [],
      statusOf(),
    );

    expect(result.guarantee).toEqual({
      ledger: 0,
      expected: 0,
      diff: 0,
      paidToRequesters: 7_000,
      refundedToRequesters: 7_000,
      pendingToRequesters: 0,
    });
    expectSumPaid(result.guarantee);
  });

  it("差额记录（shortfall）：整条分录金额计入处理中 / 失败，不按差额拆", () => {
    const result = reconcile(
      paired([payoutEntry("e1")]),
      [],
      [],
      [],
      statusOf({
        refunds: [],
        // 退出去 4_000、差额 6_000：这里按整条 10_000 计，已退成功不拆 4_000
        shortfalls: [
          shortfall("e1", { entryAmount: 10_000, refundedAmount: 4_000, shortfall: 6_000 }),
        ],
      }),
    );

    expect(result.guarantee.pendingToRequesters).toBe(10_000);
    expect(result.guarantee.refundedToRequesters).toBe(0);
    expectSumPaid(result.guarantee);
  });

  it("派发器还没跑（新格式分录没有网关记录）：处理中 / 失败", () => {
    const result = reconcile(paired([payoutEntry("e1")]), [], [], [], statusOf());

    expect(result.guarantee.pendingToRequesters).toBe(10_000);
    expect(result.guarantee.refundedToRequesters).toBe(0);
    expectSumPaid(result.guarantee);
  });

  it("多条分录两列并存：合计是各行之和，两列之和等于合计", () => {
    const entries = [
      payoutEntry("e1"), // succeeded → 已退成功
      payoutEntry("e2", 2_500), // failed → 处理中 / 失败
      payoutEntry("e3", 4_000), // 派发器还没跑 → 处理中 / 失败
    ];

    const result = reconcile(
      paired(entries),
      [],
      [],
      [],
      statusOf({
        refunds: [
          refund("e1", { gatewayStatus: "succeeded" }),
          refund("e2", { amount: 2_500, gatewayStatus: "failed" }),
        ],
        shortfalls: [],
      }),
    );

    expect(result.guarantee).toEqual({
      ledger: 0,
      expected: 0,
      diff: 0,
      paidToRequesters: 16_500,
      refundedToRequesters: 10_000,
      pendingToRequesters: 6_500,
    });
    expectSumPaid(result.guarantee);
  });
});

describe("reconcile：缺银行账户的待付（#1448）", () => {
  // 应付入账：Acceptance 后 Job 价格从 SECURED 转进 PAYABLE。
  const payable = (workerId: string, amount: number) =>
    entry(`SECURED:job-${workerId}`, `PAYABLE:${workerId}`, amount);

  it("名单里、PAYABLE 余额 > 0 的 Worker 各一行：金额是 PAYABLE 余额，合计是各行之和；四组对账结果不受名单影响", () => {
    const entries = [payable("w1", 12_000), payable("w2", 7_500)];

    const result = reconcile(entries, [], [], ["w2", "w1"], statusAllLegacy);

    expect(result.missingBankAccount).toEqual({
      byWorker: [
        { workerId: "w1", amount: 12_000 },
        { workerId: "w2", amount: 7_500 },
      ],
      total: 19_500,
    });
    expect(result).toEqual({
      ...ALL_CLEAR,
      missingBankAccount: result.missingBankAccount,
    });
  });

  it("金额是留在 PAYABLE 的应付（扣回 Recovery 之前），不是打款时的实付", () => {
    // w1 应付 12_000、欠 Recovery 2_000：能入批的话实付是 10_000。
    const entries = [
      payable("w1", 12_000),
      entry("RECOVERY:w1", "GUARANTEE", 2_000),
    ];

    const result = reconcile(entries, [], [], ["w1"], statusAllLegacy);

    expect(result.missingBankAccount).toEqual({
      byWorker: [{ workerId: "w1", amount: 12_000 }],
      total: 12_000,
    });
  });

  it("PAYABLE 余额为 0（已经入批）和为负的 Worker 不列，即使他在名单里", () => {
    const entries = [
      payable("zero", 5_000),
      entry("PAYABLE:zero", "PAYOUT_PENDING:zero", 5_000),
      // 没有应付却被扣回：PAYABLE 余额是负的
      entry("PAYABLE:neg", "RECOVERY:neg", 300),
      payable("w1", 1_000),
    ];

    const result = reconcile(entries, [], [], ["zero", "neg", "w1"], statusAllLegacy);

    // 先确认过滤的对象确实有 PAYABLE 账户（否则「不列」空过）。
    expect(balances(entries).get("PAYABLE:zero")).toBe(0);
    expect(balances(entries).get("PAYABLE:neg")).toBe(-300);
    expect(result.missingBankAccount).toEqual({
      byWorker: [{ workerId: "w1", amount: 1_000 }],
      total: 1_000,
    });
  });

  it("不在名单里的 Worker（有银行账户）不列，合计也不含他的应付", () => {
    const entries = [payable("w1", 12_000), payable("w2", 5_500)];

    const result = reconcile(entries, [], [], ["w2"], statusAllLegacy);

    expect(result.missingBankAccount).toEqual({
      byWorker: [{ workerId: "w2", amount: 5_500 }],
      total: 5_500,
    });
  });

  it("按 workerId 的码点顺序排（和 locale 无关）：名单的顺序、重复的 id 都不影响输出", () => {
    // 码点顺序 ANDRÉ < Alpha < bob < zoe < Émile < élise（同 PAYOUT_PENDING
    // 那条）；localeCompare 会排成 Alpha < ANDRÉ < bob < élise < Émile < zoe。
    // 账户按第一次出现的顺序进快照，这里也故意打乱。
    const entries = [
      payable("zoe", 6_000),
      payable("Émile", 4_000),
      payable("Alpha", 2_000),
      payable("élise", 5_000),
      payable("ANDRÉ", 1_000),
      payable("bob", 3_000),
    ];

    const result = reconcile(
      entries,
      [],
      [],
      ["bob", "zoe", "ANDRÉ", "zoe", "élise", "Alpha", "Émile"],
      statusAllLegacy,
    );

    expect(result.missingBankAccount).toEqual({
      byWorker: [
        { workerId: "ANDRÉ", amount: 1_000 },
        { workerId: "Alpha", amount: 2_000 },
        { workerId: "bob", amount: 3_000 },
        { workerId: "zoe", amount: 6_000 },
        { workerId: "Émile", amount: 4_000 },
        { workerId: "élise", amount: 5_000 },
      ],
      total: 21_000,
    });
  });

  it("不传名单：空组——有应付的 Worker 也不列，没有行、合计是 0", () => {
    expect(reconcile([], [], [], [], statusAllLegacy).missingBankAccount).toEqual(MISSING_ZERO);
    expect(
      reconcile([payable("w1", 12_000)], [], [], [], statusAllLegacy)
        .missingBankAccount,
    ).toEqual(MISSING_ZERO);
  });
});

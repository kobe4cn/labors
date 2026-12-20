// app/operator/dispute-verdict-form.ts 的纯函数（#1293，Dispute 8b/10；
// #1294 加 Rework 选项的出现判定与「Rework 后终裁」提示的推断）：
// 百分比输入 → bps 的解析（parseWorkerPercent，恶意输入类别必须全拒）、
// 拆分预览的金额拆法（splitPreview，对照 core 的 disputeSettlementEntries
// ——页面预览与确认时落账本是同一条规则）、可提交判定
//（canSubmitVerdict，disputed 且未裁决才出表单）、能否要求 Rework
//（canOrderRework，没下过才允许）、Rework 后两种来源的提示
//（escalatedAfterRework 只认 escalate 留痕，reworkExpiredToOperator
//认返工超时退回，都按 reworkOrdered 加 escalatedAt 有无区分，不新增
//字段，#2398）。
// 路由接线与门禁在 app/routes/operator.disputes.$assignmentId.test.ts。
import { describe, expect, it } from "vitest";

import {
  disputeSettlementEntries,
  type DisputeRecord,
  parseWorkerBps,
} from "../core/dispute";
import { parseWorkerPercent, splitPreview } from "./dispute-verdict-form";
import {
  canOrderRework,
  canSubmitVerdict,
  escalatedAfterRework,
  reworkExpiredToOperator,
  rulingSettlement,
} from "./dispute-verdict-form";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
} from "../test/malicious-inputs";
import type { Assignment, Job } from "../core/ports";

const NOW = new Date("2026-12-14T08:00:00.000Z");

function buildJob(price: number): Job {
  return {
    id: "job-1",
    requesterId: "req-1",
    title: "Fix the fence",
    description: { text: "Fix the fence", lang: "en" },
    price,
    timeWindow: { start: NOW, end: new Date(NOW.getTime() + 3_600_000) },
    status: "grabbed",
    publishedAt: NOW,
  };
}

function buildAssignment(variations: Assignment["variations"]) {
  return {
    id: "asg-1",
    jobId: "job-1",
    workerId: "wk-1",
    requesterId: "req-1",
    status: "disputed" as const,
    grabbedAt: NOW,
    variations,
    rejections: [],
  } satisfies Assignment;
}

describe("parseWorkerPercent", () => {
  it("合法百分比换算成整数 bps：30 → 3000、12.34 → 1234、0.01 → 1、99.99 → 9999", () => {
    expect(parseWorkerPercent("30")).toBe(3_000);
    expect(parseWorkerPercent("12.34")).toBe(1_234);
    expect(parseWorkerPercent("0.01")).toBe(1);
    expect(parseWorkerPercent("99.99")).toBe(9_999);
    expect(parseWorkerPercent("30.5")).toBe(3_050);
    expect(parseWorkerPercent("30.50")).toBe(3_050);
  });

  it.each([
    { label: "0（应改用全退）", value: "0" },
    { label: "0.00（等于 0）", value: "0.00" },
    { label: "100（应改用全付）", value: "100" },
    { label: "100.00（等于 100）", value: "100.00" },
    { label: "负数 -1", value: "-1" },
    { label: "超出上限 100.01", value: "100.01" },
    { label: "三位小数 1.234", value: "1.234" },
    { label: "全角数字 ３０", value: "３０" },
    { label: "全角小数点 ３０．５", value: "３０．５" },
  ])("非法百分比返回 null：$label", ({ value }) => {
    expect(parseWorkerPercent(value)).toBeNull();
  });

  it.each(controlChars)("$label：null", ({ value }) => {
    expect(parseWorkerPercent(value)).toBeNull();
  });

  it.each(nonAsciiLookalikes)("$label：null", ({ value }) => {
    expect(parseWorkerPercent(value)).toBeNull();
  });

  it.each(emptyAndLong)("$label：null", ({ value }) => {
    expect(parseWorkerPercent(value)).toBeNull();
  });

  // nonStrings 是为字符串字段设计的用例集：全部原样使用（parseWorkerPercent
  // 的入参是 unknown，表单层拿不到非字符串，但纯函数必须自己挡）。
  it.each(nonStrings)("$label：null", ({ value }) => {
    expect(parseWorkerPercent(value)).toBeNull();
  });

  // 去掉检查就变红：typeof 挡非字符串、parseNzdToCents 挡格式、
  // parseWorkerBps 挡范围——三段任一删掉都有对应用例变红。
  it("0 / 10000 的范围检查来自 parseWorkerBps（1–9999）", () => {
    expect(parseWorkerBps(1)).toBe(1);
    expect(parseWorkerBps(9_999)).toBe(9_999);
  });
});

describe("splitPreview", () => {
  // 预览与确认时落账本同一条拆法：同一基数与比例下，splitPreview 的
  // Worker / Requester 金额必须等于 disputeSettlementEntries 里
  // PAYABLE / REQUESTER 两条分录（金额为 0 的分录不输出，见各用例）。
  function entriesFor(base: number, bps: number) {
    return disputeSettlementEntries({
      kind: "split",
      workerBps: bps,
      job: buildJob(base),
      assignment: buildAssignment([]),
      at: NOW,
    });
  }

  it("22000 × 30%：Worker 6600、Requester 15400，与账本分录一致", () => {
    const preview = splitPreview(22_000, 3_000);
    expect(preview).toEqual({ workerCents: 6_600, requesterCents: 15_400 });

    const entries = entriesFor(22_000, 3_000);
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYABLE:wk-1", 6_600],
      ["REQUESTER:req-1", 15_400],
    ]);
  });

  it("向下取整到分、余数归 Requester：1 bps × 22000 → Worker 2、Requester 21998", () => {
    const preview = splitPreview(22_000, 1);
    expect(preview).toEqual({ workerCents: 2, requesterCents: 21_998 });

    const entries = entriesFor(22_000, 1);
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYABLE:wk-1", 2],
      ["REQUESTER:req-1", 21_998],
    ]);
  });

  it("小数部分 ≥ 0.5 也向下取整（不是四舍五入）：3 bps × 22000 = 6.6 → Worker 6、Requester 21994", () => {
    const preview = splitPreview(22_000, 3);
    expect(preview).toEqual({ workerCents: 6, requesterCents: 21_994 });

    const entries = entriesFor(22_000, 3);
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYABLE:wk-1", 6],
      ["REQUESTER:req-1", 21_994],
    ]);
  });

  it("恰好 .5 也向下取整：50% × 99 = 49.5 → Worker 49、Requester 50", () => {
    const preview = splitPreview(99, 5_000);
    expect(preview).toEqual({ workerCents: 49, requesterCents: 50 });

    const entries = entriesFor(99, 5_000);
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYABLE:wk-1", 49],
      ["REQUESTER:req-1", 50],
    ]);
  });

  it("Worker 份额取整为 0 时预览照实显示 0（落账本时该分录不输出）", () => {
    // 基数 99 × 1 bps：floor(99/10000) = 0，core 只输出给 Requester 的
    // 那条；预览把 0 照实显示出来，两边合计仍等于基数。
    const preview = splitPreview(99, 1);
    expect(preview).toEqual({ workerCents: 0, requesterCents: 99 });

    const entries = entriesFor(99, 1);
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["REQUESTER:req-1", 99],
    ]);
  });

  it("含已批准 Variation 的基数：拆分基数含已批准的补付", () => {
    const base = 22_000 + 2_550;
    const preview = splitPreview(base, 5_000);
    expect(preview).toEqual({
      workerCents: Math.floor(base / 2),
      requesterCents: base - Math.floor(base / 2),
    });

    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps: 5_000,
      job: buildJob(22_000),
      assignment: buildAssignment([
        {
          amount: 2_550,
          status: "approved",
          note: { text: "Extra room", lang: "en" },
          proposedAt: NOW,
          respondedAt: NOW,
        },
      ]),
      at: NOW,
    });
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      ["PAYABLE:wk-1", 12_275],
      ["REQUESTER:req-1", 12_275],
    ]);
  });
});

describe("canSubmitVerdict", () => {
  function record(fields: Partial<DisputeRecord> = {}): DisputeRecord {
    return { assignmentId: "asg-1", jobId: "job-1", photoRefs: [], ...fields };
  }

  it("disputed 且未裁决：true（Rework 后经 escalate 回到 disputed、仍未裁决也是 true）", () => {
    expect(canSubmitVerdict("disputed", "none")).toBe(true);
  });

  it("disputed 但已有裁决（待确认 / 已结案 / 已要求 Rework）：false", () => {
    expect(canSubmitVerdict("disputed", "pendingFinance")).toBe(false);
    expect(canSubmitVerdict("disputed", "resolved")).toBe(false);
    expect(canSubmitVerdict("disputed", "reworkOrdered")).toBe(false);
  });

  it("未裁决但 Assignment 不是 disputed：false", () => {
    for (const status of [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "rejected",
      "accepted",
      "withdrawn",
    ] as const) {
      expect(canSubmitVerdict(status, "none")).toBe(false);
    }
  });
});

describe("canOrderRework", () => {
  it("disputed 且未裁决且没下过 Rework：true（general 和 finance 都能下，#22 决定 2A）", () => {
    expect(canOrderRework("disputed", "none", false)).toBe(true);
  });

  // 每个 Dispute 只能下一次 Rework（#659 / #660）：escalate 回 disputed
  // 后 canSubmitVerdict 仍是 true，但 Rework 选项必须消失，终裁只出
  // 资金类选项。
  it("下过 Rework 后 escalate 回 disputed（仍 none）：false", () => {
    expect(canOrderRework("disputed", "none", true)).toBe(false);
  });

  it("已有裁决或不在 disputed：false（先满足 canSubmitVerdict）", () => {
    expect(canOrderRework("disputed", "pendingFinance", false)).toBe(false);
    expect(canOrderRework("disputed", "resolved", false)).toBe(false);
    expect(canOrderRework("disputed", "reworkOrdered", false)).toBe(false);
    for (const status of [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "rejected",
      "accepted",
      "withdrawn",
    ] as const) {
      expect(canOrderRework(status, "none", false)).toBe(false);
    }
  });
});

describe("escalatedAfterRework", () => {
  // #2398 起只认 Requester 交终裁的留痕（#1349 写入的 escalatedAt）：
  // escalatedAt 为空的单子（返工超时自动退回、老数据）不显示交终裁
  // 提示，归 reworkExpiredToOperator。escalatedAt 传页面下发的显示串，
  // 没 escalate 过为 null。
  it("disputed 但没下过 Rework：false（两次打回自动进 Dispute）", () => {
    expect(escalatedAfterRework("disputed", false, null)).toBe(false);
    expect(escalatedAfterRework("disputed", false, "14 Dec, 16:05")).toBe(
      false,
    );
  });

  // 提示条件只看「disputed + 下过 Rework + 有 escalate 留痕」，不看
  // 裁决状态：资金裁决提交后、待财务确认期间（status 是 pendingFinance）
  // 提示不消失。
  it("disputed 且下过 Rework：escalatedAt 有值 true、为空 false（空的是返工超时退回）", () => {
    expect(escalatedAfterRework("disputed", true, "14 Dec, 16:05")).toBe(true);
    expect(escalatedAfterRework("disputed", true, null)).toBe(false);
  });

  it("下了 Rework 但 Assignment 还在 rejected：false（留痕有无都一样）", () => {
    expect(escalatedAfterRework("rejected", true, "14 Dec, 16:05")).toBe(false);
    expect(escalatedAfterRework("rejected", true, null)).toBe(false);
  });

  it("其他状态（已结案等）：false", () => {
    for (const status of [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "accepted",
      "withdrawn",
    ] as const) {
      expect(escalatedAfterRework(status, true, "14 Dec, 16:05")).toBe(false);
    }
  });
});

describe("reworkExpiredToOperator（#2398 返工超时退回的提示）", () => {
  // autoDisputeDue 把 Rework 满 48 小时未重交的 Assignment 退回
  // disputed、Dispute 记录一个字段都不写：disputed + 下过 Rework +
  // escalatedAt 为空即是返工超时退回。与 escalatedAfterRework 互斥。
  it("disputed 且下过 Rework 且 escalatedAt 为空：true", () => {
    expect(reworkExpiredToOperator("disputed", true, null)).toBe(true);
  });

  it("escalatedAt 有值：false（Requester 交终裁，提示归 escalatedAfterRework）", () => {
    expect(reworkExpiredToOperator("disputed", true, "14 Dec, 16:05")).toBe(
      false,
    );
  });

  it("disputed 但没下过 Rework：false（两次打回自动进 Dispute）", () => {
    expect(reworkExpiredToOperator("disputed", false, null)).toBe(false);
  });

  it("下了 Rework 但还在 rejected（返工中，还没到期）：false", () => {
    expect(reworkExpiredToOperator("rejected", true, null)).toBe(false);
    expect(reworkExpiredToOperator("rejected", true, "14 Dec, 16:05")).toBe(
      false,
    );
  });

  it("其他状态（已结案等）：false", () => {
    for (const status of [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "accepted",
      "withdrawn",
    ] as const) {
      expect(reworkExpiredToOperator(status, true, null)).toBe(false);
    }
  });
});

describe("rulingSettlement（#1295 财务确认入口展示的资金去向）", () => {
  // 确认入口与弹窗给财务看的两行金额，必须与确认时落账本的
  // disputeSettlementEntries 逐条一致：同一种裁决、同一基数下，Worker /
  // Requester 的合计等于 PAYABLE / REQUESTER 分录（金额为 0 的一侧不输出
  // 分录，合计为 0）。
  function expectMatchesLedger(
    kind: Parameters<typeof rulingSettlement>[0],
    workerBps: number | null,
    base: number,
  ) {
    const settlement = rulingSettlement(kind, workerBps, base);
    expect(settlement).toBeDefined();
    if (settlement === undefined) return;
    const entries = disputeSettlementEntries({
      kind,
      workerBps,
      job: buildJob(base),
      assignment: buildAssignment([]),
      at: NOW,
    });
    const sum = (prefix: string) =>
      entries
        .filter((entry) => entry.to.startsWith(prefix))
        .reduce((total, entry) => total + entry.amount, 0);
    expect({ workerCents: sum("PAYABLE:"), requesterCents: sum("REQUESTER:") }).toEqual(
      settlement,
    );
    // 两侧合计等于基数：钱不多不少，全在裁决范围内分配。
    expect(settlement.workerCents + settlement.requesterCents).toBe(base);
  }

  it("全付 Worker：工人得到基数，发单方 0", () => {
    expect(rulingSettlement("payWorker", null, 22_000)).toEqual({
      workerCents: 22_000,
      requesterCents: 0,
    });
    expectMatchesLedger("payWorker", null, 22_000);
  });

  it("全退 Requester：发单方得到基数，工人 0", () => {
    expect(rulingSettlement("refundRequester", null, 22_000)).toEqual({
      workerCents: 0,
      requesterCents: 22_000,
    });
    expectMatchesLedger("refundRequester", null, 22_000);
  });

  it.each([
    [22_000, 3_000, 6_600],
    [22_000, 1_234, 2_714],
    // 向下取整让工人份额不足一分时为 0，全部退给发单方。
    [1, 5_000, 0],
    // 最小拆分：工人 1 分。
    [2, 5_000, 1],
  ])("拆分 %i × %i bps：工人 %i，余数归发单方，与账本分录一致", (base, bps, worker) => {
    expect(rulingSettlement("split", bps, base)).toEqual({
      workerCents: worker,
      requesterCents: base - worker,
    });
    expectMatchesLedger("split", bps, base);
  });

  it("拆分缺比例、或非资金类裁决：undefined（算不出金额，确认入口不出现）", () => {
    expect(rulingSettlement("split", null, 22_000)).toBeUndefined();
    expect(rulingSettlement("rework", null, 22_000)).toBeUndefined();
  });
});

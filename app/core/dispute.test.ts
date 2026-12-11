import { describe, expect, it } from "vitest";

import { emptyAndLong, nonStrings } from "../test/malicious-inputs";
import { balances, type LedgerEntry } from "./ledger";
import {
  DisputeVerdictError,
  disputeSettlementEntries,
  parseWorkerBps,
} from "./dispute";
import type { Assignment, Job } from "./ports";

describe("parseWorkerBps", () => {
  it("放行 1–9999 的整数", () => {
    expect(parseWorkerBps(1)).toBe(1);
    expect(parseWorkerBps(5_000)).toBe(5_000);
    expect(parseWorkerBps(9_999)).toBe(9_999);
  });

  it.each([
    { label: "0（应改用全退）", value: 0 },
    { label: "10000（应改用全付）", value: 10_000 },
    { label: "负数", value: -1 },
    { label: "小数", value: 1.5 },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
    { label: "超大数", value: 9_007_199_254_740_991 },
  ])("拒绝越界与非整数的数值：$label", ({ value }) => {
    expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
  });

  // nonStrings 是为「字符串字段」设计的用例集，其中的数字 42 对数字
  // 字段是合法值（验收标准：1–9999 的整数放行），滤掉后其余用例
  // （null、undefined、对象、数组、Symbol）都必须拒。
  it.each(nonStrings.filter((c) => typeof c.value !== "number"))(
    "拒绝非数值：$label",
    ({ value }) => {
      expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
    },
  );

  it.each(emptyAndLong)("拒绝字符串（含空串与超长串）：$label", ({ value }) => {
    expect(() => parseWorkerBps(value)).toThrow(DisputeVerdictError);
  });
});

describe("disputeSettlementEntries", () => {
  const NOW = new Date("2026-12-11T08:00:00.000Z");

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

  it("全付 Worker：SECURED 全额转入 PAYABLE，基数含已批准 Variation", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([
      { amount: 2_000, status: "approved" },
      { amount: 3_000, status: "pending" },
      { amount: 4_000, status: "rejected" },
    ]);
    expect(
      disputeSettlementEntries({ kind: "payWorker", job, assignment, at: NOW }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "PAYABLE:wk-1",
        amount: 12_000,
        jobId: "job-1",
        memo: "Dispute: Pay Worker",
      },
    ]);
  });

  it("全退 Requester：SECURED 全额退回，不产生任何 FEE 分录（#22 决定 1A）", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "refundRequester",
      job,
      assignment,
      at: NOW,
    });
    expect(entries).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "Dispute: Refund Requester",
      },
    ]);
    expect(entries.some((e) => e.from === "FEE" || e.to === "FEE")).toBe(false);
  });

  it("拆分：两条分录，Worker 向下取整到分，余数归 Requester，合计等于基数", () => {
    const job = buildJob(10_001);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps: 5_000,
      job,
      assignment,
      at: NOW,
    });
    expect(entries).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "PAYABLE:wk-1",
        amount: 5_000,
        jobId: "job-1",
        memo: "Dispute: Split Worker Share",
      },
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 5_001,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it.each([
    { label: "bps=1", workerBps: 1, expectedWorker: 1 },
    { label: "bps=9999", workerBps: 9_999, expectedWorker: 9_999 },
  ])("拆分边界：基数 10000、$label 时 Worker 份额为 $expectedWorker", ({
    workerBps,
    expectedWorker,
  }) => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps,
      job,
      assignment,
      at: NOW,
    });
    expect(entries.map((e) => [e.to, e.amount])).toEqual([
      ["PAYABLE:wk-1", expectedWorker],
      ["REQUESTER:req-1", 10_000 - expectedWorker],
    ]);
  });

  it("拆分向下取整让 Worker 份额为 0 时，只输出给 Requester 的那一条", () => {
    const job = buildJob(99);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({
        kind: "split",
        workerBps: 1,
        job,
        assignment,
        at: NOW,
      }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 99,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it("拆分基数只有 1 分且向下取整归零时，不输出金额为 0 的分录", () => {
    const job = buildJob(1);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({
        kind: "split",
        workerBps: 9_999,
        job,
        assignment,
        at: NOW,
      }),
    ).toEqual([
      {
        at: NOW,
        from: "SECURED:job-1",
        to: "REQUESTER:req-1",
        amount: 1,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ]);
  });

  it("拆分缺 workerBps 或不合法时抛 DisputeVerdictError", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    expect(() =>
      disputeSettlementEntries({ kind: "split", job, assignment, at: NOW }),
    ).toThrow(DisputeVerdictError);
    expect(() =>
      disputeSettlementEntries({
        kind: "split",
        workerBps: 0,
        job,
        assignment,
        at: NOW,
      }),
    ).toThrow(DisputeVerdictError);
  });

  it("Rework 不动钱，返回空数组", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    expect(
      disputeSettlementEntries({ kind: "rework", job, assignment, at: NOW }),
    ).toEqual([]);
  });

  it("全退与拆分结算后 FEE 余额不变、SECURED 正好清零", () => {
    const job = buildJob(10_000);
    const assignment = buildAssignment([]);
    // 发布时的两条入账：Secured Amount 与 Service Fee（marketplace.ts）
    const funding: LedgerEntry[] = [
      {
        id: "l-0",
        at: NOW,
        from: "REQUESTER:req-1",
        to: "SECURED:job-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "l-1",
        at: NOW,
        from: "REQUESTER:req-1",
        to: "FEE",
        amount: 600,
        jobId: "job-1",
        memo: "Service Fee",
      },
    ];
    for (const kind of ["refundRequester", "split"] as const) {
      const settled = disputeSettlementEntries({
        kind,
        workerBps: 5_000,
        job,
        assignment,
        at: NOW,
      }).map((e, i) => ({ ...e, id: `d-${i}` }));
      const after = balances([...funding, ...settled]);
      expect(after.get("FEE")).toBe(600);
      expect(after.get("SECURED:job-1")).toBe(0);
    }
  });
});

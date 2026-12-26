import { describe, expect, it } from "vitest";

import { netForJob, refundEntriesForJob } from "./job-refund";
import type { LedgerEntry } from "./ledger";
import type { Job } from "./ports";

const REFUND_AT = new Date("2026-12-10T09:00:00.000Z");

function jobFixture(id = "job-1"): Job {
  return {
    id,
    requesterId: "requester-1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    timeWindow: {
      start: new Date("2026-12-11T08:00:00.000Z"),
      end: new Date("2026-12-11T12:00:00.000Z"),
    },
    status: "open",
    publishedAt: new Date("2026-12-10T08:00:00.000Z"),
  };
}

/** 发布时的两笔（同 marketplace.publishJob 的写法）加上任意后续调整。 */
function ledgerOf(...entries: LedgerEntry[]): LedgerEntry[] {
  return entries;
}

function publishEntries(job: Job, fee: number): LedgerEntry[] {
  return [
    {
      id: "e-secured",
      at: job.publishedAt,
      from: `REQUESTER:${job.requesterId}`,
      to: `SECURED:${job.id}`,
      amount: job.price,
      jobId: job.id,
      memo: "Secured Amount",
    },
    {
      id: "e-fee",
      at: job.publishedAt,
      from: `REQUESTER:${job.requesterId}`,
      to: "FEE",
      amount: fee,
      jobId: job.id,
      memo: "Service Fee",
    },
  ];
}

function entryOf(
  id: string,
  from: string,
  to: string,
  amount: number,
  jobId?: string,
): LedgerEntry {
  return { id, at: REFUND_AT, from, to, amount, jobId, memo: `adjust ${id}` };
}

describe("netForJob（该 Job 在账本里的净额，#390 抽出供改价复用）", () => {
  it("SECURED 与 FEE 各算各的净额：进的减去的，只认该 Job 的分录", () => {
    const job = jobFixture("job-1");
    const other = jobFixture("job-2");
    const net = netForJob(
      job.id,
      ledgerOf(
        ...publishEntries(job, 530),
        entryOf("e-out-secured", `SECURED:${job.id}`, "REQUESTER:requester-1", 2_000, job.id),
        entryOf("e-out-fee", "FEE", "REQUESTER:requester-1", 30, job.id),
        // 支付手续费（PAYMENT_FEE）：进 375 出 5，净额 370
        entryOf("e-pfee", "REQUESTER:requester-1", "PAYMENT_FEE", 375, job.id),
        entryOf("e-out-pfee", "PAYMENT_FEE", "REQUESTER:requester-1", 5, job.id),
        // 别的 Job / 无 jobId 的账目不算
        entryOf("o-fee", "REQUESTER:requester-1", "FEE", 88_888, other.id),
        entryOf("n-fee", "PLATFORM", "FEE", 7_777),
      ),
    );

    expect(net).toEqual({ securedNet: 8_000, feeNet: 500, paymentFeeNet: 370 });
  });

  it("没有任何分录时三个净额都是 0", () => {
    expect(netForJob("job-1", [])).toEqual({
      securedNet: 0,
      feeNet: 0,
      paymentFeeNet: 0,
    });
  });
});

describe("refundEntriesForJob（Grab 前整单退款，#389）", () => {
  it("按账本净额生成两笔退款：SECURED 与 FEE 各退给 Requester，金额、方向、memo、jobId、at 都对", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(...publishEntries(job, 530)),
      REFUND_AT,
    );

    expect(entries).toEqual([
      {
        at: REFUND_AT,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: 10_000,
        jobId: job.id,
        memo: "Refund Secured Amount",
      },
      {
        at: REFUND_AT,
        from: "FEE",
        to: "REQUESTER:requester-1",
        amount: 530,
        jobId: job.id,
        memo: "Refund Service Fee",
      },
    ]);
  });

  it("净额为 0 的那笔不生成：零 Service Fee 的 Job 只退 Secured Amount 一笔", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(entryOf("e-secured", "REQUESTER:requester-1", `SECURED:${job.id}`, 10_000, job.id)),
      REFUND_AT,
    );

    expect(entries).toEqual([
      {
        at: REFUND_AT,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: 10_000,
        jobId: job.id,
        memo: "Refund Secured Amount",
      },
    ]);
  });

  it("只按该 Job 的分录算净额：别的 Job / 无 jobId 的账目不进来", () => {
    const job = jobFixture("job-1");
    const other = jobFixture("job-2");
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(
        ...publishEntries(job, 530),
        // 别的 Job 的托管与 Service Fee，不影响 job-1 的净额
        entryOf("o-secured", "REQUESTER:requester-1", `SECURED:${other.id}`, 99_999, other.id),
        entryOf("o-fee", "REQUESTER:requester-1", "FEE", 88_888, other.id),
        // 无 jobId 的账目（FEE 上别的进账）同样不算
        entryOf("n-fee", "PLATFORM", "FEE", 7_777),
      ),
      REFUND_AT,
    );

    expect(entries.map((e) => [e.from, e.amount])).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 530],
    ]);
  });

  it("账户上已有出账时按净额退：进 10000 出 3000 就退 7000（改价多退少补后的形态）", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(
        ...publishEntries(job, 530),
        entryOf("e-out-secured", `SECURED:${job.id}`, "REQUESTER:requester-1", 3_000, job.id),
        entryOf("e-out-fee", "FEE", "REQUESTER:requester-1", 130, job.id),
      ),
      REFUND_AT,
    );

    expect(entries.map((e) => [e.from, e.amount])).toEqual([
      [`SECURED:${job.id}`, 7_000],
      ["FEE", 400],
    ]);
  });

  it("有 PAYMENT_FEE 净额时多一笔 Refund Payment Fee 退给 Requester（ADR 0033 §6：退 Service Fee 一并退支付手续费）", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(
        ...publishEntries(job, 530),
        entryOf("e-pfee", `REQUESTER:${job.requesterId}`, "PAYMENT_FEE", 370, job.id),
      ),
      REFUND_AT,
    );

    expect(entries.map((e) => [e.from, e.to, e.amount, e.memo])).toEqual([
      [`SECURED:${job.id}`, "REQUESTER:requester-1", 10_000, "Refund Secured Amount"],
      ["FEE", "REQUESTER:requester-1", 530, "Refund Service Fee"],
      ["PAYMENT_FEE", "REQUESTER:requester-1", 370, "Refund Payment Fee"],
    ]);
  });

  it("PAYMENT_FEE 净额为 0 不生成这笔：没收过支付手续费或已全额退过（进 370 出 370）就只有前两笔", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(
        ...publishEntries(job, 530),
        entryOf("e-pfee", `REQUESTER:${job.requesterId}`, "PAYMENT_FEE", 370, job.id),
        entryOf("e-out-pfee", "PAYMENT_FEE", `REQUESTER:${job.requesterId}`, 370, job.id),
      ),
      REFUND_AT,
    );

    expect(entries.map((e) => e.from)).toEqual([`SECURED:${job.id}`, "FEE"]);
  });

  it("两个账户净额都是 0：不生成任何分录（已全额退过的 Job）", () => {
    const job = jobFixture();
    const entries = refundEntriesForJob(
      job,
      job.requesterId,
      ledgerOf(
        ...publishEntries(job, 530),
        entryOf("e-out-secured", `SECURED:${job.id}`, "REQUESTER:requester-1", 10_000, job.id),
        entryOf("e-out-fee", "FEE", "REQUESTER:requester-1", 530, job.id),
      ),
      REFUND_AT,
    );

    expect(entries).toEqual([]);
  });
});

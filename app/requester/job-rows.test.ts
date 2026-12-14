// requesterJobRows 的业务规则（#142）：别人的 Job 被过滤；有 Assignment 时
// 用其状态；Service Fee 取账本的 FEE 条目，不按任何费率算出来的值时也照
// 账本显示；最新的排在最前面；isDelivery 按 Category 快照判断（#958 拆 3）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment, Job, JobPayment } from "../core/ports";
import { requesterJobRows } from "./job-rows";

function job(overrides: Partial<Job> & { id: string }): Job {
  return {
    requesterId: "requester-1",
    title: `Job ${overrides.id}`,
    description: { text: "desc", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
    ...overrides,
  };
}

function assignment(overrides: Partial<Assignment> & { jobId: string }): Assignment {
  return {
    id: `assignment-${overrides.jobId}`,
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "grabbed",
    grabbedAt: new Date("2027-01-02T00:00:00Z"),
    variations: [],
    rejections: [],
    ...overrides,
  };
}

describe("requesterJobRows", () => {
  it("只保留当前 Requester 的 Job，别人的不出现", () => {
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1" }), job({ id: "job-2", requesterId: "requester-2" })],
      [],
      [],
    );

    expect(rows.map((row) => row.id)).toEqual(["job-1"]);
  });

  it("有 Assignment 时状态取 Assignment 的，否则取 Job 的", () => {
    const rows = requesterJobRows(
      "requester-1",
      [
        job({ id: "job-1", status: "grabbed" }),
        job({ id: "job-2", status: "open" }),
      ],
      [
        assignment({ jobId: "job-1", status: "evidenceSubmitted" }),
        assignment({ jobId: "别人的", status: "accepted" }),
      ],
      [],
    );

    expect(rows.find((row) => row.id === "job-1")?.status).toBe(
      "evidenceSubmitted",
    );
    expect(rows.find((row) => row.id === "job-2")?.status).toBe("open");
  });

  it("isDelivery 按 Category 快照判断：delivery 为真，其他类与旧单为假（#958 拆 3）", () => {
    // 与 Worker 详情页同一判断（job.category?.categoryId === "delivery"）；
    // 迁移前的旧 Job 没有 category 键，按非送货处理。
    const deliveryCategory = snapshotOf(
      PRESET_CATEGORIES.find((c) => c.id === "delivery")!,
    );
    const otherCategory = snapshotOf(
      PRESET_CATEGORIES.find((c) => c.id === "moving")!,
    );
    const rows = requesterJobRows(
      "requester-1",
      [
        job({ id: "job-1", category: deliveryCategory }),
        job({ id: "job-2", category: otherCategory }),
        job({ id: "job-3" }),
      ],
      [],
      [],
    );

    expect(rows.find((row) => row.id === "job-1")?.isDelivery).toBe(true);
    expect(rows.find((row) => row.id === "job-2")?.isDelivery).toBe(false);
    expect(rows.find((row) => row.id === "job-3")?.isDelivery).toBe(false);
  });

  it("Job cancelled 且 Assignment withdrawn（Grab 后取消，#632）：状态显示 cancelled", () => {
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", status: "cancelled" })],
      [assignment({ jobId: "job-1", status: "withdrawn" })],
      [],
    );

    expect(rows.find((row) => row.id === "job-1")?.status).toBe("cancelled");
  });

  it("Job grabbed 且 Assignment withdrawn（#402 免责退出）：照旧显示 withdrawn", () => {
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", status: "grabbed" })],
      [assignment({ jobId: "job-1", status: "withdrawn" })],
      [],
    );

    expect(rows.find((row) => row.id === "job-1")?.status).toBe("withdrawn");
  });

  it("已放弃的 Assignment（abandonedAt 有值）不算数：Job 回 open 时显示 open", () => {
    // #629 之后一张 Job 可能有多条 Assignment：取状态时只看未放弃的
    // 那条，已放弃的不该再决定展示状态（和 cancelJob 的找法一致）。
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", status: "open" })],
      [
        assignment({
          jobId: "job-1",
          status: "withdrawn",
          abandonedAt: new Date("2027-01-03T00:00:00Z"),
        }),
      ],
      [],
    );

    expect(rows.find((row) => row.id === "job-1")?.status).toBe("open");
  });

  it("Service Fee 取账本里该 Job 的 FEE 条目金额", () => {
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", price: 12000 })],
      [],
      [
        {
          id: "entry-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "SECURED:job-1",
          amount: 12000,
          jobId: "job-1",
          memo: "Secured Amount",
        },
        {
          id: "entry-2",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: 900,
          jobId: "job-1",
          memo: "Service Fee",
        },
      ],
    );

    expect(rows[0]!.jobPriceCents).toBe(12000);
    expect(rows[0]!.serviceFeeCents).toBe(900);
  });

  it("Service Fee 是账本净额：from FEE 的分录要扣掉（退款后不再虚高）", () => {
    // #394：改价 / 取消会写 from FEE 的退款分录（如降价的差额退款），
    // 显示毛额会把已退的 Service Fee 算成还在收。
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", price: 12000 })],
      [],
      [
        {
          id: "entry-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: 900,
          jobId: "job-1",
          memo: "Service Fee",
        },
        {
          id: "entry-2",
          at: new Date("2027-01-02T00:00:00Z"),
          from: "FEE",
          to: "REQUESTER:requester-1",
          amount: 100,
          jobId: "job-1",
          memo: "Refund Service Fee",
        },
      ],
    );

    expect(rows[0]!.serviceFeeCents).toBe(800);
  });

  it("Service Fee 不等于按任何费率算出的值时，照账本显示，不重算", () => {
    // 777 / 15000 ≈ 5.18%，不是任何整费率；以账本为准。
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", price: 15000 })],
      [],
      [
        {
          id: "entry-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: 777,
          jobId: "job-1",
          memo: "Service Fee",
        },
      ],
    );

    expect(rows[0]!.serviceFeeCents).toBe(777);
  });

  it("别的 Job / 别的账户的账本条目不计入 Service Fee；没有 FEE 条目时为 0", () => {
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1" }), job({ id: "job-2" })],
      [],
      [
        {
          id: "entry-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-2",
          to: "FEE",
          amount: 500,
          jobId: "job-9",
          memo: "Service Fee",
        },
        {
          id: "entry-2",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "SECURED:job-1",
          amount: 12000,
          jobId: "job-1",
          memo: "Secured Amount",
        },
      ],
    );

    expect(rows.find((row) => row.id === "job-1")?.serviceFeeCents).toBe(0);
    expect(rows.find((row) => row.id === "job-2")?.serviceFeeCents).toBe(0);
  });

  describe("金额取付款记录（#695 决定 Q1=A）", () => {
    // 付款记录里的金额与 job.price、账本分录都故意写成不同的值：
    // 每一格的断言都能分清金额取自哪里（去掉改动时变红）。
    const paymentFor = (jobId: string, status: JobPayment["status"]): JobPayment => ({
      jobId,
      price: 23456,
      fee: 789,
      status,
      createdAt: new Date("2027-01-02T00:00:00Z"),
    });
    const feeEntry = (jobId: string, amount: number): LedgerEntry => ({
      id: `fee-${jobId}`,
      at: new Date("2027-01-02T00:00:00Z"),
      from: "REQUESTER:requester-1",
      to: "FEE",
      amount,
      jobId,
      memo: "Service Fee",
    });

    it("待付款的单还没记账：Job 价格与 Service Fee 取付款记录", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "pendingPayment", price: 12000 })],
        [],
        [],
        new Map([["job-1", paymentFor("job-1", "pending")]]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.jobPriceCents).toBe(23456);
      expect(rows[0]!.serviceFeeCents).toBe(789);
      expect(rows[0]!.status).toBe("pendingPayment");
    });

    it("支付失败的单同样取付款记录", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "paymentFailed", price: 12000 })],
        [],
        [],
        new Map([["job-1", paymentFor("job-1", "failed")]]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.jobPriceCents).toBe(23456);
      expect(rows[0]!.serviceFeeCents).toBe(789);
      expect(rows[0]!.status).toBe("paymentFailed");
    });

    it("待付款 / 支付失败但没有付款记录的旧单：照旧取 job.price 和账本 FEE 净额", () => {
      const rows = requesterJobRows(
        "requester-1",
        [
          job({ id: "job-1", status: "pendingPayment", price: 12000 }),
          job({ id: "job-2", status: "paymentFailed", price: 8000 }),
        ],
        [],
        [feeEntry("job-1", 900), feeEntry("job-2", 100)],
        // 只有别的 Job 的付款记录，这两张都查不到。
        new Map([["job-9", paymentFor("job-9", "pending")]]),
      );

      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === "job-1")).toMatchObject({
        jobPriceCents: 12000,
        serviceFeeCents: 900,
      });
      expect(rows.find((row) => row.id === "job-2")).toMatchObject({
        jobPriceCents: 8000,
        serviceFeeCents: 100,
      });
    });

    it("不传付款记录（默认空 Map）时，待付款的单也回落到 job.price 和账本", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "pendingPayment", price: 12000 })],
        [],
        [feeEntry("job-1", 900)],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.jobPriceCents).toBe(12000);
      expect(rows[0]!.serviceFeeCents).toBe(900);
    });

    it("open 的单即使留着付款记录（乱序 recover 回 open，#859）也仍取账本", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "open", price: 12000 })],
        [],
        [feeEntry("job-1", 900)],
        new Map([["job-1", paymentFor("job-1", "succeeded")]]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.jobPriceCents).toBe(12000);
      expect(rows[0]!.serviceFeeCents).toBe(900);
    });
  });

  it("按发布时间倒序，最新的在最前面", () => {
    const rows = requesterJobRows(
      "requester-1",
      [
        job({ id: "job-old", publishedAt: new Date("2027-01-01T00:00:00Z") }),
        job({ id: "job-new", publishedAt: new Date("2027-02-01T00:00:00Z") }),
      ],
      [],
      [],
    );

    expect(rows.map((row) => row.id)).toEqual(["job-new", "job-old"]);
  });
});

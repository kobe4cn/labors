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

  it("行带上当前 Assignment 的 id（#3651：loader 批量查 Dispute 结案用），没有 Assignment 的行不带", () => {
    const rows = requesterJobRows(
      "requester-1",
      [
        job({ id: "job-1", status: "grabbed" }),
        job({ id: "job-2", status: "open" }),
      ],
      [
        assignment({ jobId: "job-1", status: "disputed" }),
        // 别人的 Assignment 不该指到本 Requester 的行上
        assignment({ jobId: "别人的", status: "accepted" }),
      ],
      [],
    );

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === "job-1")?.currentAssignmentId).toBe(
      "assignment-job-1",
    );
    expect(rows.find((row) => row.id === "job-2")?.currentAssignmentId).toBeUndefined();
  });

  it("No-show 旧行已重新放出又被 Grab（#2661）：currentAssignmentId 指向当前 Assignment，不是已判 No-show 的那条", () => {
    // A1 已判 No-show 且 Job 回 open 放出，又被 A2 Grab：行的展示状态与
    // currentAssignmentId 都取 A2（结案判定按当前 Assignment 查，#3651）
    const rows = requesterJobRows(
      "requester-1",
      [job({ id: "job-1", status: "grabbed" })],
      [
        assignment({
          id: "assignment-a1",
          jobId: "job-1",
          status: "withdrawn",
          noShowAt: new Date("2027-01-03T00:00:00Z"),
        }),
        assignment({
          id: "assignment-a2",
          jobId: "job-1",
          status: "disputed",
          workerId: "worker-2",
          grabbedAt: new Date("2027-01-04T00:00:00Z"),
        }),
      ],
      [],
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("disputed");
    expect(rows[0]!.currentAssignmentId).toBe("assignment-a2");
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

  // #2661：No-show 判定后一条 Job 可能同时有 withdrawn + noShowAt 的
  // 旧行（A1）和新 Grab 行（A2）。行的「当前 Assignment」与详情 loader
  // 的 currentAssignmentForJob 同口径，只在 Job 回 open（重新放出、
  // 还没人再 Grab）或放出后过期（expired，REF-012）时把 A1 当没有。
  describe("No-show 之后的当前 Assignment（#2661）", () => {
    const noShowA1 = {
      status: "withdrawn" as const,
      noShowAt: new Date("2027-01-03T00:00:00Z"),
    };

    it("只判了 No-show、还没重新放出（Job 仍 grabbed）：行仍指向 A1，状态 withdrawn", () => {
      // 详情页的 No-show 卡片与取消入口按这一状态下发（cancelNoShow），
      // 这里改错它们就没了。
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "grabbed" })],
        [assignment({ id: "a-1", jobId: "job-1", ...noShowA1 })],
        [],
      );

      expect(rows.find((row) => row.id === "job-1")?.status).toBe("withdrawn");
    });

    it("已重新放出（Job 回 open、还没人再 Grab）：不按 A1 显示 withdrawn，按 open", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "open" })],
        [assignment({ id: "a-1", jobId: "job-1", ...noShowA1 })],
        [],
      );

      expect(rows.find((row) => row.id === "job-1")?.status).toBe("open");
    });

    it("重新放出后没人再 Grab、Job 过期（REF-012）：不按 A1 显示 withdrawn，按 Job 的 expired", () => {
      // 过期规则只处理 open 的 Job，expired 只可能来自重新放出后到点
      // 没人 Grab——A1 同样不该再决定行的展示状态。
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "expired" })],
        [assignment({ id: "a-1", jobId: "job-1", ...noShowA1 })],
        [],
      );

      expect(rows.find((row) => row.id === "job-1")?.status).toBe("expired");
    });

    it("Job expired 但当前 Assignment 没有 noShowAt：照旧取 Assignment 的状态（排除只认 No-show 行）", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "expired" })],
        [assignment({ id: "a-1", jobId: "job-1", status: "withdrawn" })],
        [],
      );

      expect(rows.find((row) => row.id === "job-1")?.status).toBe("withdrawn");
    });

    it("重新放出后又被另一个 Worker Grab：行指向 A2，状态取 A2 的 grabbed", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "grabbed" })],
        [
          assignment({ id: "a-1", jobId: "job-1", ...noShowA1 }),
          assignment({
            id: "a-2",
            jobId: "job-1",
            workerId: "worker-2",
            grabbedAt: new Date("2027-01-04T00:00:00Z"),
          }),
        ],
        [],
      );

      // A1 是 withdrawn：只有取到 A2 这个状态才可能是 grabbed。
      expect(rows.find((row) => row.id === "job-1")?.status).toBe("grabbed");
    });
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
      paymentFee: 0,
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

  describe("支付手续费（#2994）", () => {
    // 三个来源的金额故意写成不同的值，断言分得清每一格取自哪里
    //（去掉改动时变红）。
    const paymentWithFee = (jobId: string): JobPayment => ({
      jobId,
      price: 12000,
      fee: 600,
      paymentFee: 370,
      status: "pending",
      createdAt: new Date("2027-01-02T00:00:00Z"),
    });
    const paymentFeeEntry = (
      id: string,
      jobId: string,
      amount: number,
      memo = "Payment Fee",
      at = "2027-01-03T00:00:00Z",
    ): LedgerEntry => ({
      id,
      at: new Date(at),
      from: "REQUESTER:requester-1",
      to: "PAYMENT_FEE",
      amount,
      jobId,
      memo,
    });

    it("待付款的单还没记账：支付手续费取付款记录的 paymentFee", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "pendingPayment", price: 12000 })],
        [],
        [],
        new Map([["job-1", paymentWithFee("job-1")]]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.paymentFeeCents).toBe(370);
    });

    it("已入账的单：支付手续费取账本 Payment Fee 分录之和，不是付款记录", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "open", price: 12000 })],
        [],
        [paymentFeeEntry("pf-1", "job-1", 340)],
        new Map([["job-1", paymentWithFee("job-1")]]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.paymentFeeCents).toBe(340);
    });

    it("改价 Top-up 到账的同名 Payment Fee 分录计入：求和（#3007）", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "open", price: 13000 })],
        [],
        [
          paymentFeeEntry("pf-1", "job-1", 340),
          // 改价 Top-up 到账时又写一笔同名分录（#2964）。
          paymentFeeEntry("pf-2", "job-1", 10, "Payment Fee", "2027-01-04T00:00:00Z"),
        ],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.paymentFeeCents).toBe(350);
    });

    it("Variation Payment Fee（追加补付，memo 不同）与退款分录（方向从 PAYMENT_FEE 出）不计入", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "grabbed", price: 14500 })],
        [],
        [
          paymentFeeEntry("pf-1", "job-1", 340),
          // 追加补付的支付手续费 memo 是 "Variation Payment Fee"
          //（#2965），精确比对排除；它比首条晚。
          paymentFeeEntry("pf-2", "job-1", 71, "Variation Payment Fee"),
          // 整单退款路径的支付手续费退回（job-refund）：方向从
          // PAYMENT_FEE 出，不是收入，不计入。
          {
            ...paymentFeeEntry("pf-3", "job-1", 500, "Refund Payment Fee"),
            from: "PAYMENT_FEE",
            to: "REQUESTER:requester-1",
          },
        ],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.paymentFeeCents).toBe(340);
    });

    it("别的 Job 的 Payment Fee 分录不计入；没有分录时为 0（旧快照为 0 不记账）", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "open", price: 12000 })],
        [],
        [paymentFeeEntry("pf-9", "job-9", 340)],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.paymentFeeCents).toBe(0);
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

  describe("取消、过期单的金额与详情页退款区同口径（#1872）", () => {
    // 发布时的入账两笔与整单退款两笔（金额与净额故意可区分：退款后
    // FEE 净额是 0，退款分录是当初收的 630——去掉同口径改动这格会变回 0）。
    const fundedLedger = (priceDrop: Array<[number, number]> = []): LedgerEntry[] => {
      const ledger: LedgerEntry[] = [
        {
          id: "fund-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "SECURED:job-1",
          amount: 12000,
          jobId: "job-1",
          memo: "Secured Amount",
        },
        {
          id: "fee-1",
          at: new Date("2027-01-01T00:00:00Z"),
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: 630,
          jobId: "job-1",
          memo: "Service Fee",
        },
      ];
      for (const [price, fee] of priceDrop) {
        ledger.push(
          {
            id: `drop-price-${ledger.length}`,
            at: new Date("2027-01-02T00:00:00Z"),
            from: "SECURED:job-1",
            to: "REQUESTER:requester-1",
            amount: price,
            jobId: "job-1",
            memo: "Refund Secured Amount",
          },
          {
            id: `drop-fee-${ledger.length}`,
            at: new Date("2027-01-02T00:00:00Z"),
            from: "FEE",
            to: "REQUESTER:requester-1",
            amount: fee,
            jobId: "job-1",
            memo: "Refund Service Fee",
          },
        );
      }
      return ledger;
    };
    const fullRefund = (price: number, fee: number): LedgerEntry[] => [
      {
        id: "refund-price",
        at: new Date("2027-01-03T00:00:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: price,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      },
      {
        id: "refund-fee",
        at: new Date("2027-01-03T00:00:00Z"),
        from: "FEE",
        to: "REQUESTER:requester-1",
        amount: fee,
        jobId: "job-1",
        memo: "Refund Service Fee",
      },
    ];

    it("已付款后 Grab 前取消的单：两格显示当初付的 Job price 与 Service Fee，不是退款后的净额", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "cancelled", price: 12000 })],
        [],
        [...fundedLedger(), ...fullRefund(12000, 630)],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("cancelled");
      expect(rows[0]!.jobPriceCents).toBe(12000);
      expect(rows[0]!.serviceFeeCents).toBe(630);
    });

    it("无人 Grab 过期的单：同样显示当初付的两笔金额", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "expired", price: 12000 })],
        [],
        [...fundedLedger(), ...fullRefund(12000, 630)],
      );

      expect(rows[0]!.status).toBe("expired");
      expect(rows[0]!.jobPriceCents).toBe(12000);
      expect(rows[0]!.serviceFeeCents).toBe(630);
    });

    it("No-show 取消的单：两格也显示当初付的两笔金额（#2603，当前 Assignment 带 noShowAt 不算数）", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "cancelled", price: 12000 })],
        [
          assignment({
            jobId: "job-1",
            status: "withdrawn",
            noShowAt: new Date("2027-01-02T03:00:00Z"),
          }),
        ],
        [...fundedLedger(), ...fullRefund(12000, 630)],
      );

      // 状态照旧 Job 的 cancelled；金额是当初付的（退掉后账本净额是 0，
      // 不再显示 0——refundCardAmounts 把 noShowAt 行视为非当前 Assignment）。
      expect(rows[0]!.status).toBe("cancelled");
      expect(rows[0]!.jobPriceCents).toBe(12000);
      expect(rows[0]!.serviceFeeCents).toBe(630);
    });

    it("降过价的单：取最后一条退款分录（过期那笔），不把同 memo 的加总", () => {
      // 降价到 11000：先退价差 1000 与 Service Fee 差额 50；加总会是
      // 13000 / 680，最后一条才是 11000 / 580。
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "expired", price: 11000 })],
        [],
        [
          ...fundedLedger([
            [1000, 50],
            [12000, 630],
          ]),
          ...fullRefund(11000, 580),
        ],
      );

      expect(rows[0]!.jobPriceCents).toBe(11000);
      expect(rows[0]!.serviceFeeCents).toBe(580);
    });

    it("Grab 后取消（Job cancelled 且有未放弃的 Assignment）：两格照旧取价格与账本净额，退款卡不适用", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "cancelled", price: 12000 })],
        [assignment({ jobId: "job-1", status: "withdrawn" })],
        [
          {
            id: "fund-1",
            at: new Date("2027-01-01T00:00:00Z"),
            from: "REQUESTER:requester-1",
            to: "SECURED:job-1",
            amount: 12000,
            jobId: "job-1",
            memo: "Secured Amount",
          },
          {
            id: "fee-1",
            at: new Date("2027-01-01T00:00:00Z"),
            from: "REQUESTER:requester-1",
            to: "FEE",
            amount: 900,
            jobId: "job-1",
            memo: "Service Fee",
          },
          {
            id: "refund-1",
            at: new Date("2027-01-03T00:00:00Z"),
            from: "SECURED:job-1",
            to: "REQUESTER:requester-1",
            amount: 2000,
            jobId: "job-1",
            memo: "Refund",
          },
          {
            id: "callout-1",
            at: new Date("2027-01-03T00:00:00Z"),
            from: "SECURED:job-1",
            to: "PAYABLE:worker-1",
            amount: 10000,
            jobId: "job-1",
            memo: "Call-out Fee",
          },
        ],
      );

      expect(rows[0]!.status).toBe("cancelled");
      expect(rows[0]!.jobPriceCents).toBe(12000);
      // Service Fee 不退（ADR 0004）：净额 900，不是按整单退款卡算出的 0。
      expect(rows[0]!.serviceFeeCents).toBe(900);
    });

    it("待付款的单照旧取付款记录（#695），账本里的退款分录不改变它", () => {
      const rows = requesterJobRows(
        "requester-1",
        [job({ id: "job-1", status: "pendingPayment", price: 12000 })],
        [],
        [...fundedLedger(), ...fullRefund(12000, 630)],
        new Map([
          [
            "job-1",
            {
              jobId: "job-1",
              price: 23456,
              fee: 789,
              paymentFee: 0,
              status: "pending" as const,
              createdAt: new Date("2027-01-02T00:00:00Z"),
            },
          ],
        ]),
      );

      expect(rows[0]!.jobPriceCents).toBe(23456);
      expect(rows[0]!.serviceFeeCents).toBe(789);
    });
  });
});

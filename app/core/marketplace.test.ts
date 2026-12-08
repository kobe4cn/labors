import { describe, expect, it } from "vitest";

import { balances } from "./ledger";
import type { Cents } from "./money";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeTranslator,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { createMarketplace } from "./marketplace";

const NOW = new Date("2026-12-08T08:00:00.000Z");

function setup(options?: { serviceFeePolicy?: (price: Cents) => Cents }) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const payments = new FakePaymentGateway();
  const notifier = new FakeNotifier();
  const photos = new InMemoryPhotoStore();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    translator: new FakeTranslator(),
    photos,
    serviceFeePolicy: options?.serviceFeePolicy ?? (() => 0),
  });
  return { clock, repo, payments, notifier, photos, marketplace };
}

function validTimeWindow() {
  return {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T12:00:00.000Z"),
  };
}

function publishInput(requesterId: string) {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    timeWindow: validTimeWindow(),
  };
}

describe("publishJob", () => {
  it("账本分开记下 Secured Amount（= Job 价格）与 Service Fee 两笔", async () => {
    const { payments, marketplace } = setup({
      serviceFeePolicy: (price) => Math.floor(price * 0.1),
    });

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "搬一台冰箱下楼", lang: "zh-Hans" },
      price: 10_000,
      timeWindow: validTimeWindow(),
    });

    expect(job.status).toBe("open");

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      from: "REQUESTER:r1",
      to: `SECURED:${job.id}`,
      amount: 10_000,
      jobId: job.id,
    });
    expect(entries[1]).toMatchObject({
      from: "REQUESTER:r1",
      to: "FEE",
      amount: 1_000,
    });

    // 付款一笔收 Job 价格 + Service Fee
    expect(payments.charges).toEqual([
      { requesterId: "r1", amount: 11_000 },
    ]);
    // 两笔条目都在发布时刻记账
    expect(entries.map((e) => e.at.getTime())).toEqual([
      NOW.getTime(),
      NOW.getTime(),
    ]);
  });

  it("非整数金额被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = setup();

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 100.5,
        timeWindow: validTimeWindow(),
      }),
    ).rejects.toThrow(/integer cents/);

    expect(payments.charges).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("负数金额被拒", async () => {
    const { payments, marketplace } = setup();

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: -100,
        timeWindow: validTimeWindow(),
      }),
    ).rejects.toThrow(/>= 0/);

    expect(payments.charges).toEqual([]);
  });

  it("Service Fee 策略返回非法金额时被拒", async () => {
    const { payments, marketplace } = setup({
      serviceFeePolicy: () => 0.5,
    });

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: validTimeWindow(),
      }),
    ).rejects.toThrow(/integer cents/);

    expect(payments.charges).toEqual([]);
  });

  it("开始时间晚于发布时刻 60 天时被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = setup();
    const day = 24 * 60 * 60 * 1000;
    const start = new Date(NOW.getTime() + 61 * day);

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
      }),
    ).rejects.toThrow(/60 days/);

    expect(payments.charges).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("开始时间早于发布时刻时被拒，不扣款、不写账本、不保存 Job", async () => {
    const { repo, payments, marketplace } = setup();
    const start = new Date(NOW.getTime() - 60 * 60 * 1000);

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
      }),
    ).rejects.toThrow(/in the past/);

    expect(payments.charges).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("开始时间等于发布时刻时可发布（边界）", async () => {
    const { marketplace } = setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: {
        start: NOW,
        end: new Date(NOW.getTime() + 4 * 60 * 60 * 1000),
      },
    });

    expect(job.status).toBe("open");
  });

  it("开始时间不晚于发布时刻 60 天时可发布（边界）", async () => {
    const { marketplace } = setup();
    const day = 24 * 60 * 60 * 1000;
    const start = new Date(NOW.getTime() + 60 * day);

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
    });

    expect(job.status).toBe("open");
  });

  it("开始不早于结束时被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = setup();
    const start = validTimeWindow().start;

    for (const end of [start, new Date(start.getTime() - 1)]) {
      await expect(
        marketplace.publishJob({
          requesterId: "r1",
          title: "Move a fridge",
          description: { text: "Fridge move", lang: "en" },
          price: 10_000,
          timeWindow: { start, end },
        }),
      ).rejects.toThrow(/start.*before.*end/);
    }

    expect(payments.charges).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });
});

/** 把 Promise 的成功 / 失败都变成值，供 Promise.all 里同时观察两次 Grab 的结果。 */
function capture<T>(
  p: Promise<T>,
): Promise<
  { ok: true; value: T } | { ok: false; error: unknown }
> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

describe("listOpenJobs / grab", () => {
  it("listOpenJobs 列出已发布的 open Job", async () => {
    const { marketplace } = setup();
    const a = await marketplace.publishJob(publishInput("r1"));
    const b = await marketplace.publishJob(publishInput("r2"));

    const open = await marketplace.listOpenJobs();
    expect(open).toHaveLength(2);
    expect(open.map((j) => j.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("两个 Worker 并发 Grab 同一 Job（Promise.all）只有一人成功", async () => {
    const { marketplace } = setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const [first, second] = await Promise.all([
      capture(marketplace.grab("w1", job.id)),
      capture(marketplace.grab("w2", job.id)),
    ]);

    if (!first.ok || second.ok) {
      throw new Error("expected exactly one grab to succeed");
    }
    expect(first.value.workerId).toBe("w1");
    expect(second.error).toBeInstanceOf(Error);
    expect(second.error).toMatchObject({ message: expect.stringMatching(/no longer open/) });
  });

  it("Grab 成功后 Job 不再出现在 listOpenJobs，getAssignment 查到成功者的 Assignment", async () => {
    const { marketplace, notifier } = setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const assignment = await marketplace.grab("w1", job.id);

    expect(await marketplace.listOpenJobs()).toEqual([]);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    const found = await marketplace.getAssignment(assignment.id);
    expect(found?.status).toBe("grabbed");
    expect(found?.workerId).toBe("w1");
    expect(found?.jobId).toBe(job.id);
    expect(notifier.notifications).toEqual([
      { userId: "r1", message: expect.stringContaining(job.id) },
    ]);
  });
});

describe("checkIn / submitCompletionEvidence / accept", () => {
  /** 发布 → Grab，返回 job 与 Assignment（status = grabbed）。 */
  async function grabbedAssignment() {
    const ctx = setup();
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const assignment = await ctx.marketplace.grab("w1", job.id);
    return { ...ctx, job, assignment };
  }

  /** 发布 → Grab → Check-in → 提交 Completion Evidence（status = evidenceSubmitted）。 */
  async function submittedAssignment() {
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhoto: "before-photo-bytes",
    });
    await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
      photos: ["after-photo-bytes"],
      note: { text: "Fridge moved.", lang: "en" },
    });
    return ctx;
  }

  /** 发布后的账本条数（Secured Amount + Service Fee 两笔）。 */
  const LEDGER_AFTER_PUBLISH = 2;

  it("正常路径：grabbed → checkedIn → evidenceSubmitted → accepted 逐步推进", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    expect(assignment.status).toBe("grabbed");

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhoto: "before-photo-bytes",
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.beforePhotoRef).toBe("photo-1");
    expect(checkedIn.workerId).toBe("w1");

    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: ["after-photo-bytes-1", "after-photo-bytes-2"],
        note: { text: "Fridge moved downstairs.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence).toEqual({
      photoRefs: ["photo-2", "photo-3"],
      note: { text: "Fridge moved downstairs.", lang: "en" },
      submittedAt: NOW,
    });
    expect(submitted.beforePhotoRef).toBe("photo-1");

    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.status).toBe("accepted");
    // 之前的字段不被覆盖
    expect(accepted.beforePhotoRef).toBe("photo-1");
    expect(accepted.evidence?.note).toEqual({
      text: "Fridge moved downstairs.",
      lang: "en",
    });
  });

  it("每步的时间戳来自时钟：checkedInAt / submittedAt / acceptedAt 递增", async () => {
    const { marketplace, clock, assignment } = await grabbedAssignment();
    const minute = 60 * 1000;

    clock.advance(minute);
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhoto: "before-photo-bytes",
    });
    expect(checkedIn.checkedInAt?.getTime()).toBe(NOW.getTime() + minute);

    clock.advance(minute);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: ["after-photo-bytes"],
        note: { text: "Done", lang: "en" },
      },
    );
    expect(submitted.evidence?.submittedAt.getTime()).toBe(
      NOW.getTime() + 2 * minute,
    );

    clock.advance(minute);
    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.acceptedAt?.getTime()).toBe(NOW.getTime() + 3 * minute);
  });

  it("跳步被拒：grabbed 时直接 accept，状态不变、不上传照片、不记账", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(marketplace.accept("r1", assignment.id)).rejects.toThrow(
      /cannot be accepted/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("跳步被拒：grabbed 时提交 Completion Evidence，状态不变、不上传照片", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: ["after-photo-bytes"],
        note: { text: "Done", lang: "en" },
      }),
    ).rejects.toThrow(/completion evidence/);

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("跳步被拒：checkedIn 时再 check-in 一次，状态不变", async () => {
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhoto: "before-photo-bytes",
    });

    await expect(
      ctx.marketplace.checkIn("w1", ctx.assignment.id, {
        beforePhoto: "another-before-photo",
      }),
    ).rejects.toThrow(/cannot be checked in/);

    const stored = await ctx.marketplace.getAssignment(ctx.assignment.id);
    expect(stored?.status).toBe("checkedIn");
    // 第二张照片没被上传
    expect(ctx.photos.puts).toHaveLength(1);
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      LEDGER_AFTER_PUBLISH,
    );
  });

  it("不是该 Assignment 的 Worker 来 check-in 被拒，状态不变", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(
      marketplace.checkIn("w2", assignment.id, {
        beforePhoto: "before-photo-bytes",
      }),
    ).rejects.toThrow(/cannot be checked in/);

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
  });

  it("不是该 Job 的 Requester 来 accept 被拒，状态不变、不记账", async () => {
    const { marketplace, assignment } = await submittedAssignment();

    await expect(marketplace.accept("r2", assignment.id)).rejects.toThrow(
      /cannot be accepted/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
  });

  it("找不到 Assignment 时抛错", async () => {
    const { marketplace } = setup();
    await expect(
      marketplace.checkIn("w1", "missing", { beforePhoto: "x" }),
    ).rejects.toThrow(/not found/);
  });

  it("Acceptance 后 Secured Amount 全额记入 PAYABLE，不扣 Retention、不触发 Payout", async () => {
    const { marketplace, payments, notifier, job, assignment } =
      await submittedAssignment();

    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.status).toBe("accepted");

    const entries = await marketplace.getLedger();
    const acceptance = entries.filter((e) => e.memo === "Acceptance");
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 10_000,
      jobId: job.id,
      at: accepted.acceptedAt,
    });

    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("PAYABLE:w1")).toBe(10_000);

    // Payout 是按周汇总的转账（#38），Acceptance 不触发
    expect(payments.payouts).toEqual([]);
    // 通知发给 Worker，账号可查
    expect(notifier.notifications).toContainEqual({
      userId: "w1",
      message: expect.stringContaining(job.id),
    });
  });

  it("Job 状态仍是 grabbed：Acceptance 不改 Job", async () => {
    const { marketplace, job, assignment } = await submittedAssignment();

    await marketplace.accept("r1", assignment.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("并发 accept 两次（Promise.all）只有一次成功，账本只有一条 Acceptance", async () => {
    const { marketplace, assignment } = await submittedAssignment();

    const [first, second] = await Promise.all([
      capture(marketplace.accept("r1", assignment.id)),
      capture(marketplace.accept("r1", assignment.id)),
    ]);

    if (first.ok === second.ok) {
      throw new Error("expected exactly one accept to succeed");
    }
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
  });
});

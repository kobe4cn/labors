import { describe, expect, it } from "vitest";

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
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier: new FakeNotifier(),
    translator: new FakeTranslator(),
    photos: new InMemoryPhotoStore(),
    serviceFeePolicy: options?.serviceFeePolicy ?? (() => 0),
  });
  return { clock, repo, payments, marketplace };
}

function validTimeWindow() {
  return {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T12:00:00.000Z"),
  };
}

describe("publishJob", () => {
  it("账本分开记下 Secured Amount（= Job 价格）与 Service Fee 两笔", async () => {
    const { repo, payments, marketplace } = setup({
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

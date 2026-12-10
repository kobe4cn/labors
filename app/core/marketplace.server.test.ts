// 服务端 Marketplace 组装（#168）：懒建单例、依赖齐全（旧指引漏过 sms），
// 以及红线行为——生产环境的支付网关是惰性的（#235，#49 人的决定 A1）：
// 组装成功（grab 等不动钱的命令在生产可用），但 charge / payout 一旦被
// 调用就抛「支付网关尚未接入」（真实支付未接，静默回退到 fake 会把
// 动钱的路径跑在假网关上）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "./fakes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  production: false,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("./fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../photos/photo-store.server", async () => {
  const { InMemoryPhotoStore } = await import("./fakes");
  return { getServerPhotoStore: () => new InMemoryPhotoStore() };
});

vi.mock("../env.server", async () => ({
  isProduction: () => state.production,
}));

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.production = false;
  vi.resetModules();
});

describe("getServerMarketplace", () => {
  it("非生产环境：能组装并跑通 publishJob（含 Service Fee 记账）", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      categoryId: "general-repair",
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });
    expect(job.status).toBe("open");
    const fee = (await marketplace.getLedger()).find(
      (entry) => entry.to === "FEE",
    );
    expect(fee?.amount).toBe(780);
  });

  it("同一次进程内复用单例", async () => {
    const { getServerMarketplace } = await import("./marketplace.server");
    expect(getServerMarketplace()).toBe(getServerMarketplace());
  });

  it("生产环境：组装成功，grab 等不动钱的命令照常可用（#49 人的决定 A1）", async () => {
    state.production = true;
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 15000,
      timeWindow: {
        start: new Date(Date.now() + 24 * 3600 * 1000),
        end: new Date(Date.now() + 26 * 3600 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
    });

    const assignment = await marketplace.grab("worker-1", job.id);

    expect(assignment.status).toBe("grabbed");
  });

  it("生产环境：charge / payout 抛「支付网关尚未接入」，且不写库", async () => {
    state.production = true;
    const { getServerMarketplace } = await import("./marketplace.server");
    const marketplace = getServerMarketplace();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    // charge：publishJob 在扣款一步调网关。
    await expect(
      marketplace.publishJob({
        requesterId: "requester-1",
        title: "Garden tidy-up",
        description: { text: "Mow the lawn", lang: "en" },
        price: 15000,
        categoryId: "general-repair",
        timeWindow: {
          start: new Date(Date.now() + 24 * 3600 * 1000),
          end: new Date(Date.now() + 26 * 3600 * 1000),
        },
      }),
    ).rejects.toThrow(/支付网关尚未接入/);
    // 扣款失败的单不落库（先转账后记账，两步都没走）。
    expect(await state.repo!.listJobs()).toEqual([]);

    // payout：先在账本造一笔 PAYABLE 余额，runPayout 转账时调网关。
    await state.repo!.appendLedgerEntry({
      at: new Date(),
      from: "SECURED:job-1",
      to: "PAYABLE:worker-1",
      amount: 1000,
      jobId: "job-1",
      memo: "Acceptance",
    });
    await expect(marketplace.runPayout("operator-1")).rejects.toThrow(
      /支付网关尚未接入/,
    );
  });
});

describe("isPaymentGatewayAvailable（打回 3：支付入口的开关）", () => {
  it("非生产环境 true；生产环境 false（真实网关接入后改按配置判断）", async () => {
    const { isPaymentGatewayAvailable } = await import("./marketplace.server");
    expect(isPaymentGatewayAvailable()).toBe(true);
    state.production = true;
    expect(isPaymentGatewayAvailable()).toBe(false);
  });
});

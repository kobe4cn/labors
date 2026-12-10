// Worker 路由测试（#235）共用的夹具：mock 的共享状态与工厂、种子账号 /
// Job、loader 抛出值捕获。vi.mock 只在各测试文件里声明（vitest 只提升
// 测试文件自己的 vi.mock），但工厂体、beforeEach 重置与种子数据都从
// 这里来——worker.jobs / worker.jobs.$jobId / worker.assignments.$jobId
// 三个测试文件不各抄一份（写法源自 app/routes/requester.jobs.new.test.ts）。
import { vi } from "vitest";

import {
  FakeClock,
  FakePaymentGateway,
  InMemoryRepository,
} from "../core/fakes";
import type { Job } from "../core/ports";

/** repository.server / marketplace.server 两个 mock 共享的状态。 */
export const workerRouteState = {
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  // 网关提到共享 state：需要断言「跨站 POST 不扣款」时读 charges。
  gateway: undefined as FakePaymentGateway | undefined,
};

/** beforeEach 用：换一套干净的 repo / 时钟 / 网关。 */
export function resetWorkerRouteState(): void {
  workerRouteState.repo = new InMemoryRepository();
  // 时钟取明天开始的窗口附近：publishJob / grab 的校验都要求时间窗不早于现在。
  workerRouteState.clock = new FakeClock(new Date("2027-01-10T08:00:00Z"));
  workerRouteState.gateway = new FakePaymentGateway();
}

/** repository.server 的 mock 工厂（各测试文件的 vi.mock 里包一层）。 */
export async function workerRouteRepositoryModule() {
  return {
    getServerRepository: () =>
      (workerRouteState.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
}

/** marketplace.server 的 mock 工厂：内存 fake 组 Marketplace，与生产里
 * commandsFor(user, getServerMarketplace()) 同构。 */
export async function workerRouteMarketplaceModule() {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    FakeTranslator,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  const { PLACEHOLDER_SERVICE_FEE_POLICY } = await import("../core/service-fee");
  return {
    getServerMarketplace: () =>
      createMarketplace({
        clock: (workerRouteState.clock ??= new FakeClock(new Date())),
        repo: (workerRouteState.repo ??= new InMemoryRepository()),
        payments: (workerRouteState.gateway ??= new FakePaymentGateway()),
        notifier: new FakeNotifier(),
        translator: new FakeTranslator(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        serviceFeePolicy: PLACEHOLDER_SERVICE_FEE_POLICY,
      }),
    // worker 路由不读这个开关；给个与实现同形的占位。
    isPaymentGatewayAvailable: () => true,
  };
}

/** 四个测试账号：worker-1 / worker-2 / requester-1 / operator-1（财务）。 */
export async function seedWorkerRouteUsers(
  repo: InMemoryRepository,
): Promise<void> {
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
  });
  await repo.createUser({
    id: "worker-2",
    phone: "+64210000003",
    role: "worker",
  });
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  await repo.createUser({
    id: "operator-1",
    phone: "+64210000004",
    role: "operator",
    operatorPermission: "finance",
  });
}

/**
 * 一张可抢的 Job（requester-1 发布）：时间窗 2027-01-11T20:00–22:00Z
 * （新西兰本地 12 Jan 2027, 9:00 am – 11:00 am，NZDT +13）。地址四字段
 * 齐全——Street / Postcode 是受限字段，Worker 视角不该见到。
 */
export async function seedOpenJob(repo: InMemoryRepository): Promise<Job> {
  return repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-10T08:00:00Z"),
    addressStreet: "12 Main Street",
    addressSuburb: "Mt Wellington",
    addressCity: "Auckland",
    addressPostcode: "1060",
  });
}

/** loader / action 抛出的重定向与 403 / 404 捕下来，返回抛出的值。 */
export async function catchThrown(fn: () => Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 动态导入某个路由模块（先 vi.resetModules，让 mock 每次重建单例）。 */
export async function importRoute(modulePath: string): Promise<unknown> {
  vi.resetModules();
  return import(modulePath);
}

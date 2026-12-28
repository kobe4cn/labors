// Operator Payout 路由测试共用的夹具（#374 / #375 / #1309 / #1310）：mock
// 的共享状态与工厂、账号 / 批次数据。vi.mock 只在各测试文件里声明
//（vitest 只提升测试文件自己的 vi.mock），工厂体、beforeEach 重置与种子
// 数据从这里来——operator.payouts 与 operator.payouts.$payoutId 两个测试
// 文件不各抄一份（写法同 app/test/worker-routes.ts）。
import { vi } from "vitest";

import { InMemoryAuditLog } from "../core/audit-log";
import { PRESET_CATEGORIES } from "../core/category";
import {
  FakeClock,
  FakePaymentGateway,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import type { Marketplace } from "../core/marketplace";
import { atCheckInOpen, saveWorkerBankAccountFixture } from "./worker-routes";

/** repository.server / marketplace.server / audit-log.server 三个 mock 共享
 *  的状态。 */
export const payoutRouteState = {
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  // 网关提到共享 state：网关中途失败的用例用 spy 注入 reject。
  gateway: undefined as FakePaymentGateway | undefined,
  // 审计（#3268）提到共享 state：路由测试直接读它断言写入的记录，
  // record 抛错的用例用 spy 注入 reject；发生时刻用同一只时钟。
  auditLog: undefined as InMemoryAuditLog | undefined,
};

/** loader / action 抛出的重定向与 403 / 404 的捕获，沿用 Worker 路由夹具里那份。 */
export { catchThrown } from "./worker-routes";

export const PAYOUT_ROUTE_NOW = new Date("2026-12-08T08:00:00.000Z");

/** 零费率测试 Category（写法同 app/core/marketplace.test.ts 的 setup）。 */
export const ZERO_FEE_CATEGORY_ID = "test-zero-fee";

/** beforeEach 用：换一套干净的 repo / 时钟 / 网关 / 审计，并装入零费率 Category。 */
export function resetPayoutRouteState(): void {
  payoutRouteState.repo = new InMemoryRepository();
  payoutRouteState.clock = new FakeClock(PAYOUT_ROUTE_NOW);
  payoutRouteState.gateway = new FakePaymentGateway();
  payoutRouteState.auditLog = new InMemoryAuditLog({
    now: () => payoutRouteState.clock!.now(),
  });
  const generalRepair = PRESET_CATEGORIES.find(
    (category) => category.id === "general-repair",
  );
  if (generalRepair === undefined) {
    throw new Error("preset category general-repair is required");
  }
  void payoutRouteState.repo.saveCategory({
    ...generalRepair,
    id: ZERO_FEE_CATEGORY_ID,
    serviceFeeRate: { bps: 0, fixed: 0 },
    // 预置带「跟随全局」（#2884），要 0 费率必须显式单独设置（#2940）。
    feeFollowsGlobal: false,
  });
}

/** repository.server 的 mock 工厂（各测试文件的 vi.mock 里包一层）。 */
export async function payoutRouteRepositoryModule() {
  return {
    getServerRepository: () =>
      (payoutRouteState.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
}

/** marketplace.server 的 mock 工厂：内存 fake 组 Marketplace，与生产里
 * commandsFor(user, getServerMarketplace()) 同构。 */
export async function payoutRouteMarketplaceModule() {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    getServerMarketplace: () =>
      withInstantPayment(createMarketplace({
        clock: (payoutRouteState.clock ??= new FakeClock(new Date())),
        repo: (payoutRouteState.repo ??= new InMemoryRepository()),
        payments: (payoutRouteState.gateway ??= new FakePaymentGateway()),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      })),
  };
}

/** audit-log.server 的 mock 工厂（各测试文件的 vi.mock 里包一层）：与
 *  生产同构的共享 InMemoryAuditLog，测试直读 state.auditLog 断言。 */
export function payoutRouteAuditLogModule() {
  return {
    getServerAuditLog: () =>
      (payoutRouteState.auditLog ??= new InMemoryAuditLog({
        now: () => payoutRouteState.clock!.now(),
      })),
  };
}

/** 建一个非 Operator 账号并登录，返回 Cookie。 */
export async function createUserAndLogin(
  id: string,
  phone: string,
  role: "worker" | "requester",
): Promise<string> {
  await payoutRouteState.repo!.createUser({ id, phone, role });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 给 Worker 建账号并存银行账户：runPayout 只给有银行账户的 Worker 建批
 *  （#1308，ADR 0015），要走真 runPayout 的用例先调它。 */
export async function bankedWorker(workerId: string, phone: string) {
  await payoutRouteState.repo!.createUser({ id: workerId, phone, role: "worker" });
  await saveWorkerBankAccountFixture(payoutRouteState.repo!, workerId);
}

/** 建一个 Operator 账号（权限按入参，undefined = 不设权限列）。 */
export async function createOperator(
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await payoutRouteState.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 权限列的脏值与空值：大小写不同、带空白、未知值、null。 */
export const DIRTY_PERMISSIONS: ReadonlyArray<readonly [string, string | null]> = [
  ["\"Finance\"（大小写不对）", "Finance"],
  ["\" finance \"（带空白）", " finance "],
  ["\"admin\"（非法值）", "admin"],
  ["null（空值）", null],
];

/** 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
 *  不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
 *  数据）。requireOperator 必须严格比较 "finance"，大小写 / 空白 /
 *  其他值 / null 都按最小权限处理。 */
export function dirtyOperatorPermission(
  repo: InMemoryRepository,
  permission: string | null,
) {
  const getUser = repo.getUser.bind(repo);
  vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
    const user = await getUser(id);
    return user === undefined
      ? user
      : { ...user, operatorPermission: permission as never };
  });
}

/**
 * 测试照片统一带拍摄时间（#666）：取 state 时钟的当前时刻，一定在
 * [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内；故意越界的用例
 * 自带对象形式，不走这里。
 */
export const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: payoutRouteState.clock!.now(),
});

/** 在共享的 fake marketplace 上把一单从发布推进到 Acceptance。 */
export async function acceptedJob(
  marketplace: Marketplace,
  workerId = "w1",
  price = 10_000,
) {
  const job = await marketplace.publishJob({
    requesterId: "r1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price,
    categoryId: ZERO_FEE_CATEGORY_ID,
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  });
  const assignment = await marketplace.grab(workerId, job.id);
  // #1617：签到拨到开放时刻（Time Window 开始前 1 小时），签完拨回，
  // 后面的凭证 / accept 仍走 PAYOUT_ROUTE_NOW。
  await atCheckInOpen(payoutRouteState.clock!, job, () =>
    marketplace.checkIn(workerId, assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    }),
  );
  await marketplace.submitCompletionEvidence(workerId, assignment.id, {
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
    note: { text: "Fridge moved.", lang: "en" },
  });
  await marketplace.accept("r1", assignment.id);
}

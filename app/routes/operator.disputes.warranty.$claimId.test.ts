// /operator/disputes/warranty/:claimId 的 loader 与 action 契约（#2025，
// 质保 3a/3；#2107 加裁决表单的 action）：运营后台的质保期 Dispute 证据
// 页。两种权限的 Operator 都放行（ADR 0006：非资金功能不区分档位）；未
// 登录 302 到登录页、Worker / Requester 403（页面、.data 与 POST 都挡）；
// claimId 不存在、或形状非法（控制字符、反斜杠、非 ASCII 近形、空串、
// 超长串）404 而不是 500——必须先过 isPlausibleId，不能拿 %00 查库；
// Claim 在但还没发起 Dispute 也 404。页面以 claimId 为键，
// /operator/disputes/warranty/<claimId> 要命中本路由而不是
// :assignmentId。区块渲染（dt/dd、img src、状态兜底）在本文件底部按
// 元素断言；数据拼装口径在 app/operator/warranty-dispute-evidence.test.ts。
// mock 与夹具照 operator.warranty-claims.$claimId.test.tsx，造数据照
// photos.test.ts 的 raise → refuse → raiseDispute。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, matchRoutes, type RouteObject } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.disputes.warranty.$claimId";
import OperatorWarrantyDisputeEvidencePage from "./operator.disputes.warranty.$claimId";
import routesConfig from "../routes";
import { snapshotOf, PRESET_CATEGORIES } from "../core/category";
import type { AuditRecord } from "../core/audit-log";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import {
  GuaranteeAmountError,
  InMemoryWarrantyClaimStore,
  type WarrantyDispute,
} from "../core/warranty-claim";
import { formatDateTime } from "../i18n/datetime";
import { PNG_BYTES } from "../test/photo-bytes";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";

const NOW = new Date("2026-12-08T08:00:00.000Z");

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerWarrantyClaims 与测试共用的 store：懒建挂到 state——vi.mock
  // 工厂的结果跨 resetModules 缓存，不能在工厂体里建；beforeEach 清掉即
  // 与 repo 同轮换新（写法同 operator.warranty-claims.$claimId.test.tsx）。
  claimStore: undefined as InMemoryWarrantyClaimStore | undefined,
  // 审计（#3239）：同上懒建，断言读它。
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
  tick: 0,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// 审计（#3239）：mock 成共享的 InMemoryAuditLog，不连库（写法照
// operator.audit-log.test.ts）。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(NOW.getTime() + state.tick++ * 1000),
      })),
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供本路由用的四个取数口：内存组装（与生产同构：单例、共用 repo；
// action 经 commandsFor 还要 getServerMarketplace，写法照
// operator.warranty-claims.$claimId.test.tsx）。
vi.mock("../core/marketplace.server", async () => {
  const { createWarrantyClaims } = await import("../core/warranty-claim");
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
  } = await import("../core/fakes");
  return {
    getServerWarrantyClaims: () =>
      createWarrantyClaims({
        clock: new FakeClock(NOW),
        repo: state.repo!,
        store: claimStore(),
        photos: new InMemoryPhotoStore(),
      }),
    getServerWarrantyClaimStore: () => claimStore(),
    getServerMarketplace: () =>
      createMarketplace({
        clock: new FakeClock(NOW),
        repo: state.repo!,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

/** 测试与 getServerWarrantyClaims 共用的 claim store：懒建。 */
function claimStore(): InMemoryWarrantyClaimStore {
  return (state.claimStore ??= new InMemoryWarrantyClaimStore(state.repo));
}

/**
 * 路由模块在 resetModules 之后重新导入；建账号、登录、造数据都在它之后
 * 做（commitLogin 与路由用的是同一份 session 模块）。
 */
async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.disputes.warranty.$claimId");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

/** 造数据用的门面：走 mock 的单例（与 loader 共用同一份 store），不 reset。 */
async function warrantyFacade() {
  const { getServerWarrantyClaims } = await import("../core/marketplace.server");
  return getServerWarrantyClaims();
}

function loaderArgs(
  claimId: string,
  headers: Record<string, string> = {},
  // params 携带原始值（框架会把 %00 解码成 NUL），URL 用占位保持可解析。
  url?: string,
): Route.LoaderArgs {
  return {
    request: new Request(
      url ?? `http://x/operator/disputes/warranty/claim-id-placeholder`,
      { headers },
    ),
    params: { claimId },
    context: {},
  } as Route.LoaderArgs;
}

const DATA_URL = "http://x/operator/disputes/warranty/claim-id-placeholder.data";

/** 把 loader 抛出的重定向 / 403 / 404 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 给已有的账号签会话，返回 Cookie。 */
async function loginExisting(id: string): Promise<string> {
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一个 Operator 账号（权限按入参，undefined = 不设权限列）。 */
async function createOperator(
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/**
 * 造一条带 1 张照片的质保期 Dispute：Job 带质保品类的快照
 *（carpet-cleaning，7 天质保），acceptedAt 与门面时钟同为 NOW，恒在质保
 * 期内；Requester 发起 Claim → 原 Worker refuse → Requester 带照片发起
 * Dispute。返回 Claim id 与 Dispute 记录（照片 ref、发起时间给断言用）。
 */
/**
 * 造到「有 Claim、原 Worker 已拒绝、还没有 Dispute」为止：loader 与
 * action 的 404 用例（#2108 拆 5c-1）都用这一层。
 */
async function seedWarrantyClaim(): Promise<{ claimId: string }> {
  const repo = state.repo!;
  await repo.createUser({ id: "requester-1", phone: "+64210000001", role: "requester" });
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
    displayName: "Alice Worker",
  });
  const job = await repo.saveJob({
    requesterId: "requester-1",
    title: "Fridge move",
    description: { text: "Move the fridge downstairs", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: NOW,
    category: snapshotOf(
      PRESET_CATEGORIES.find((c) => c.id === "carpet-cleaning")!,
    ),
  });
  const claimed = await repo.claimJob(job.id, "worker-1", NOW);
  if (claimed === undefined) {
    throw new Error("seedWarrantyDispute: claimJob failed");
  }
  const accepted = await repo.transitionAssignment(
    { ...claimed, status: "accepted", acceptedAt: NOW },
    {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    },
  );
  if (accepted === undefined) {
    throw new Error("seedWarrantyDispute: transitionAssignment failed");
  }
  const warranty = await warrantyFacade();
  const claim = await warranty.raise("requester-1", accepted.id, {
    text: "Tap leaking again",
    lang: "en",
  });
  await warranty.refuse("worker-1", claim.id);
  return { claimId: claim.id };
}

/** seedWarrantyClaim 之上再由 Requester 带 1 张照片发起质保期 Dispute。 */
async function seedWarrantyDispute(): Promise<{
  claimId: string;
  dispute: WarrantyDispute;
}> {
  const warranty = await warrantyFacade();
  const { claimId } = await seedWarrantyClaim();
  const dispute = await warranty.raiseDispute("requester-1", claimId, {
    statement: { text: "Worker refused to fix it.\nPlease reassign.", lang: "en" },
    photos: [PNG_BYTES],
  });
  return { claimId, dispute };
}

/**
 * WAR-015 场景：同一 Job（价格 12000，单次上限 120.00）的第一张 Claim
 * 已另派返修费 30.00 并被 Requester 确认（平台出资 GUARANTEE → PAYABLE
 * 30.00），随后同一 Assignment 再开第二张 Claim（refused）并发起质保期
 * Dispute。返回第二张 Claim 的 id——提交退款超过剩余额度（90.00）要
 * 在路由层 400 金额字段错误。
 */
async function seedWarrantyDisputeAfterRepairFee(): Promise<{ claimId: string }> {
  const warranty = await warrantyFacade();
  const { claimId: firstClaimId } = await seedWarrantyClaim();
  await state.repo!.createUser({
    id: "worker-2",
    phone: "+64210000003",
    role: "worker",
  });
  await warranty.assignRepair("operator-1", firstClaimId, "worker-2", "30.00");
  await warranty.submitAssignedRepair("worker-2", firstClaimId);
  await warranty.confirm("requester-1", firstClaimId);
  const firstClaim = await claimStore().get(firstClaimId);
  if (firstClaim === undefined) {
    throw new Error("seedWarrantyDisputeAfterRepairFee: first claim missing");
  }
  const second = await warranty.raise("requester-1", firstClaim.assignmentId, {
    text: "Tap leaking again",
    lang: "en",
  });
  await warranty.refuse("worker-1", second.id);
  await warranty.raiseDispute("requester-1", second.id, {
    statement: { text: "Worker refused to fix it.\nPlease reassign.", lang: "en" },
    photos: [PNG_BYTES],
  });
  return { claimId: second.id };
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.claimStore = undefined;
  state.audit = undefined;
  state.tick = 0;
});

/** 当前审计记录（经 mocked 的 getServerAuditLog；筛选全开、按页取回）。 */
async function auditRows(): Promise<AuditRecord[]> {
  // 本轮没调过 getServerAuditLog（在 runAudited 之前就被拒）即 0 条。
  if (state.audit === undefined) return [];
  return (await state.audit.list({}, { page: 1, pageSize: 50 })).rows;
}

describe("/operator/disputes/warranty/:claimId loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fdisputes%2Fwarranty%2F…", async () => {
    const { route } = await loadRoute();
    await seedWarrantyDispute();

    // request.url 携带的是本路径（params 只是框架解码后的参数），重定向
    // 按页面地址回落，锁住 redirectTo 指回本页。
    const caught = await catchThrown(() =>
      route.loader(
        loaderArgs("some-claim", {}, "http://x/operator/disputes/warranty/some-claim"),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fdisputes%2Fwarranty%2Fsome-claim",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();
    await seedWarrantyDispute();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("some-claim", {}, DATA_URL)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await loginExisting("worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(claimId, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await loginExisting("requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(claimId, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 门禁先于 claimId 校验：非 Operator 带未知或非法 claimId 也是 403，
  // 不能靠 404 / 403 的差别探测 claimId 是否存在。
  it("Worker / Requester 带未知或非法 claimId：仍是 403，不是 404", async () => {
    const { route } = await loadRoute();
    // 造一条真实数据只为建好账号；下面用的 claimId 都不是它。
    await seedWarrantyDispute();

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await loginExisting(userId);
      for (const claimId of ["no-such-claim", "\u0000"]) {
        const caught = await catchThrown(() =>
          route.loader(loaderArgs(claimId, { Cookie: cookie })),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    }
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await loginExisting(userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs(claimId, { Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：放行，下发 Claim 与 Dispute 的各字段", async () => {
    const { route } = await loadRoute();
    const { claimId, dispute } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));

    expect(data.lang).toBe("en");
    expect(data.claimId).toBe(claimId);
    expect(data.description).toBe("Tap leaking again");
    // 原 Worker 按 displayName → 种子预置名 → id 取（#1689 口径）。
    expect(data.workerName).toBe("Alice Worker");
    expect(data.statusLabel).toBe("Refused");
    expect(data.statement).toBe("Worker refused to fix it.\nPlease reassign.");
    // 照片只下发 /photos/<ref> 的 src（写法同 operator.disputes.
    // $assignmentId），不下发原始 ref。
    expect(data.photos).toEqual([{ src: `/photos/${dispute.photoRefs[0]}` }]);
    expect(data.raisedAt).toBe(formatDateTime(dispute.raisedAt, "en"));
    // 下发的字段集合锁死：多带一个字段（raisedBy、assignmentId、原始
    // ref 等）就要先改这里。
    expect(Object.keys(data).sort()).toEqual(
      [
        "canConfirm",
        "canReject",
        "claimId",
        "confirmBlockedReason",
        "description",
        "lang",
        "selfSubmitted",
        "photos",
        "raisedAt",
        "statement",
        "statusLabel",
        "submittedAtIso",
        "verdict",
        "workerName",
      ].sort(),
    );
    // 裁决只下发状态、种类与格式化好的金额，不带经手人 id（#2106）。
    expect(data.verdict).toEqual({ status: "pending", kind: null, amount: null });
  });

  // ADR 0006：非资金功能不区分档位，财务同样放行（裁决表单在 #1338）。
  it("finance Operator：同样放行", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator(
      "operator-finance",
      "+64210000006",
      "finance",
    );

    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));

    expect(data.description).toBe("Tap leaking again");
    expect(data.statusLabel).toBe("Refused");
  });

  it("zh-CN Operator：状态与发起时间按 zh-CN 拼好", async () => {
    const { route } = await loadRoute();
    const { claimId, dispute } = await seedWarrantyDispute();
    await state.repo!.createUser({
      id: "operator-zh",
      phone: "+64210000007",
      role: "operator",
      operatorPermission: "general",
      lang: "zh-CN",
    });
    const cookie = await loginExisting("operator-zh");

    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));

    expect(data.lang).toBe("zh-CN");
    expect(data.statusLabel).toBe("已拒绝");
    expect(data.raisedAt).toBe(formatDateTime(dispute.raisedAt, "zh-CN"));
  });
});

describe("/operator/disputes/warranty/:claimId loader：404", () => {
  it("不存在的 claimId：404", async () => {
    const { route } = await loadRoute();
    await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-claim", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 形状非法的 claimId 与「不存在」同一个 404：NUL 一类的字节进 PG 的
  // store 会抛 500，必须被 isPlausibleId 挡在查库之前。用同一份共用
  // 用例集，每个类别一个 it.each。
  it.each(
    [...controlChars, ...slashBackslash].map(({ label, value }) => [label, value] as const),
  )("非法 claimId（%s）：404 不是 500", async (_label, value) => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(value, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it.each(
    [...nonAsciiLookalikes, ...emptyAndLong].map(({ label, value }) => [label, value] as const),
  )("非法 claimId（%s）：404 不是 500", async (_label, value) => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(value, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 形状非法的 claimId 必须挡在查库之前（去掉路由里的 isPlausibleId 这条
  // 会红）：NUL 一类的字节进 PG 的 store 会抛 invalid byte sequence 的
  // 500，光断言 404 挡不住「进了查库但内存替身碰巧返回 undefined」。
  it("形状非法的 claimId 不进查库", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const store = claimStore();
    const orig = store.get.bind(store);
    const looked: string[] = [];
    store.get = async (id) => {
      looked.push(id);
      return orig(id);
    };

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("\u0000", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(looked).toEqual([]);
  });

  // Claim 在但还没发起 Dispute：路由取不到 Dispute，同样 404。
  it("Claim 在但还没有 Dispute：404", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyClaim();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(claimId, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("路由登记：/operator/disputes/warranty/<claimId> 命中新路由", () => {
  // 框架的真实匹配（matchRoutes 的排名）：四段的 warranty 路径要命中
  // 本路由，不能落进三段的 :assignmentId（assignmentId="warranty" 的
  // 更长路径它根本匹配不上，这里锁住登记本身）。matchRoutes 只读
  // path / index / children，RouteConfigEntry 运行时形状满足，类型上
  // 收窄成 RouteObject 是测试专用断言。
  function filesFor(pathname: string): string[] {
    const matches = matchRoutes(
      routesConfig as unknown as RouteObject[],
      pathname,
    );
    expect(matches).not.toBeNull();
    return matches!.map(
      (match) => (match.route as { file?: string }).file ?? "",
    );
  }

  it("/operator/disputes/warranty/<claimId> 命中 warranty.$claimId，不命中 :assignmentId", () => {
    const files = filesFor("/operator/disputes/warranty/claim-1");
    expect(files.at(-1)).toBe("routes/operator.disputes.warranty.$claimId.tsx");
    expect(files).not.toContain("routes/operator.disputes.$assignmentId.tsx");
  });

  // /operator/disputes/warranty 本身（没有 claimId）落进 :assignmentId
  // 路由并 404，是预期行为（票面 Watch out）：锁住它仍是旧路由。
  it("/operator/disputes/warranty 本身落进 :assignmentId 路由", () => {
    const files = filesFor("/operator/disputes/warranty");
    expect(files.at(-1)).toBe("routes/operator.disputes.$assignmentId.tsx");
  });
});

// ---- 渲染（loaderData 手造、不碰库；写法照 operator.warranty-claims.
// render.test.tsx）：字段按元素断言（<dt>/<dd>、<p>、<img>），不在整段
// HTML 里搜字。

const VIEW = {
  lang: "en" as string,
  claimId: "c-1",
  description: "Tap leaking again",
  workerName: "Alice Worker",
  statusLabel: "Refused" as string | null,
  statement: "Worker refused to fix it.",
  photos: [{ src: "/photos/p-1" }],
  raisedAt: "11 Dec 2026, 8:30 pm",
  verdict: {
    status: "pending" as "pending" | "awaitingConfirmation" | "resolved",
    kind: null as "refund" | "reject" | null,
    amount: null as string | null,
  },
  submittedAtIso: null as string | null,
  canConfirm: false,
  canReject: false,
  selfSubmitted: false,
  confirmBlockedReason: null as "claimNotRefundable" | null,
};

function renderPage(
  overrides: Partial<typeof VIEW> = {},
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.disputes.warranty.$claimId",
      path: "/operator/disputes/warranty/:claimId",
      Component: OperatorWarrantyDisputeEvidencePage,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/operator/disputes/warranty/c-1"],
      hydrationData: {
        loaderData: {
          "routes/operator.disputes.warranty.$claimId": { ...VIEW, ...overrides },
        },
        ...(actionData === undefined
          ? {}
          : {
              actionData: {
                "routes/operator.disputes.warranty.$claimId": actionData,
              },
            }),
      },
    }),
  );
}

/** 去标签文本。 */
function text(html: string): string {
  return html.replace(/<[^>]+>/g, "");
}

/** 定义列表的 [标签, 值]，按出现顺序（多张卡片连在一起）。 */
function definitionRows(html: string): Array<[string, string]> {
  return [
    ...html.matchAll(
      /<dt[^>]*>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g,
    ),
  ].map((match) => [text(match[1]), text(match[2])]);
}

/** 用户内容段落（whitespace-pre-line 的 <p>）的内部文本。 */
function userTexts(html: string): string[] {
  return [...html.matchAll(/<p class="whitespace-pre-line text-sm">([\s\S]*?)<\/p>/g)].map(
    (match) => match[1],
  );
}

/**
 * Field 渲染的说明 / 错误段落（<p id="<input id>-help|error">）内部
 * 文本：按元素断言文案，不整页搜字（#1101）。
 */
function fieldParagraphOf(html: string, inputTag: string, kind: "help" | "error"): string | null {
  const inputId = inputTag.match(/id="([^"]+)"/)?.[1];
  if (inputId === undefined) return null;
  return (
    html.match(
      new RegExp(`<p id="${inputId}-${kind}"[^>]*>([\\s\\S]*?)</p>`),
    )?.[1]?.replace(/<[^>]+>/g, "") ?? null
  );
}

/** 金额输入框的标签（不存在时 null）：按 name 从服务端渲染 HTML 里抽。 */
function amountInputOf(html: string): string | null {
  return html.match(/<input[^>]*name="amount"[^>]*>/)?.[0] ?? null;
}

describe("/operator/disputes/warranty/:claimId 渲染", () => {
  it("en：标题、Claim 说明、原工人、状态、Dispute 说明、照片与发起时间按元素断言", () => {
    const html = renderPage();

    expect(html).toContain(">Warranty dispute</h1>");
    // 用户内容各成一个 <p>，说明与 Dispute 说明分开。
    expect(userTexts(html)).toEqual(["Tap leaking again", "Worker refused to fix it."]);
    expect(definitionRows(html)).toEqual(
      expect.arrayContaining([
        ["Original Worker", "Alice Worker"],
        ["Claim status", "Refused"],
        ["Raised", "11 Dec 2026, 8:30 pm"],
      ]),
    );
    // 照片按 <img> 断言：src 是 /photos/<ref>，一张。
    const imgs = [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(imgs).toEqual(["/photos/p-1"]);
  });

  it("状态没有文案时出兜底文案，不空着", () => {
    const html = renderPage({ statusLabel: null });

    expect(definitionRows(html)).toEqual(
      expect.arrayContaining([["Claim status", "Other status"]]),
    );
    expect(definitionRows(html)).not.toEqual(
      expect.arrayContaining([["Claim status", ""]]),
    );
  });

  it("没有照片：显示占位，不出 <img>", () => {
    const html = renderPage({ photos: [] });

    expect(html).not.toContain("<img");
  });

  it("zh-CN：标题、字段标签与状态按 zh-CN 渲染", () => {
    const html = renderPage({
      lang: "zh-CN",
      statusLabel: "已拒绝",
      raisedAt: "2026/12/11 20:30",
    });

    expect(html).toContain(">质保期 Dispute</h1>");
    expect(definitionRows(html)).toEqual(
      expect.arrayContaining([
        ["原工人", "Alice Worker"],
        ["返修申请状态", "已拒绝"],
        ["发起时间", "2026/12/11 20:30"],
      ]),
    );
    expect(userTexts(html)).toEqual(["Tap leaking again", "Worker refused to fix it."]);
  });
});

// ---- 裁决状态区块（#2106，质保 5a）：裁决用 core 门面造（与命令层
// submitWarrantyDisputeVerdict / confirmWarrantyDisputeVerdict 同一段
// 逻辑），loader 的返回值直接喂给渲染，区块内按 <dt>/<dd> 断言。

/** 裁决区块：先断言恰好一个，再返回它的 HTML（否定断言不空过）。 */
function verdictBlock(html: string): string {
  const blocks = [
    ...html.matchAll(
      /<section[^>]*data-testid="warranty-verdict"[^>]*>([\s\S]*?)<\/section>/g,
    ),
  ];
  expect(blocks).toHaveLength(1);
  return blocks[0][1];
}

/** 跑 loader 再把它的返回值渲染成页面。 */
async function loadAndRender(claimId: string, cookie: string): Promise<string> {
  const { route } = await loadRoute();
  const loaderData = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
  return renderPage(loaderData as unknown as Partial<typeof VIEW>);
}

/** 区块内的金额行：退款裁决才有。 */
function hasAmountRow(block: string, label: string): boolean {
  return definitionRows(block).some(([dt]) => dt === label);
}

describe("/operator/disputes/warranty/:claimId 裁决状态区块", () => {
  it("待裁：区块唯一，状态「Not ruled」，没有种类与金额行", async () => {
    await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const block = verdictBlock(await loadAndRender(claimId, cookie));

    expect(definitionRows(block)).toEqual([["Status", "Not ruled"]]);
  });

  it("提交退款 10.00 后：Pending finance confirmation、Refund、NZ$10.00", async () => {
    await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    await (await warrantyFacade()).submitDisputeVerdict("operator-1", claimId, {
      kind: "refund",
      amount: "10.00",
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const block = verdictBlock(await loadAndRender(claimId, cookie));

    expect(definitionRows(block)).toEqual([
      ["Status", "Pending finance confirmation"],
      ["Ruling", "Refund"],
      ["Refund amount", "NZ$10.00"],
    ]);
  });

  it("提交驳回后：Pending finance confirmation、Reject，不显示金额", async () => {
    await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    await (await warrantyFacade()).submitDisputeVerdict("operator-1", claimId, {
      kind: "reject",
      amount: undefined,
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const block = verdictBlock(await loadAndRender(claimId, cookie));

    expect(definitionRows(block)).toEqual([
      ["Status", "Pending finance confirmation"],
      ["Ruling", "Reject"],
    ]);
    expect(hasAmountRow(block, "Refund amount")).toBe(false);
    expect(block).not.toContain("NZ$");
  });

  // 四眼原则：提交人 operator-1，另一名财务 finance-2 确认。
  it("财务确认后：Resolved", async () => {
    await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const warranty = await warrantyFacade();
    await warranty.submitDisputeVerdict("operator-1", claimId, {
      kind: "reject",
      amount: undefined,
    });
    await warranty.confirmDisputeVerdict("finance-2", claimId, NOW);
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const block = verdictBlock(await loadAndRender(claimId, cookie));

    expect(definitionRows(block)).toEqual([
      ["Status", "Resolved"],
      ["Ruling", "Reject"],
    ]);
  });

  it("loader 下发的裁决只有状态、种类与格式化好的金额，不带经手人 id（#2116 代理验收）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const warranty = await warrantyFacade();
    await warranty.submitDisputeVerdict("operator-1", claimId, {
      kind: "refund",
      amount: "10.00",
    });
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );
    const submitted = await route.loader(
      loaderArgs(claimId, { Cookie: cookie }),
    );
    expect(submitted.verdict).toStrictEqual({
      status: "awaitingConfirmation",
      kind: "refund",
      amount: "NZ$10.00",
    });

    await warranty.confirmDisputeVerdict("finance-2", claimId, NOW);
    const resolved = await route.loader(
      loaderArgs(claimId, { Cookie: cookie }),
    );
    expect(resolved.verdict).toStrictEqual({
      status: "resolved",
      kind: "refund",
      amount: "NZ$10.00",
    });
    // 经手人 id 一个字都不进页面数据。
    expect(JSON.stringify(resolved)).not.toContain("operator-1");
    expect(JSON.stringify(resolved)).not.toContain("finance-2");
  });

  it("zh-CN：未裁决 / 待财务确认 / 退款 / 驳回 / 已结案按 zh-CN 渲染", () => {
    expect(
      definitionRows(verdictBlock(renderPage({ lang: "zh-CN" }))),
    ).toEqual([["状态", "未裁决"]]);
    expect(
      definitionRows(
        verdictBlock(
          renderPage({
            lang: "zh-CN",
            verdict: {
              status: "awaitingConfirmation",
              kind: "refund",
              amount: "NZ$10.00",
            },
          }),
        ),
      ),
    ).toEqual([
      ["状态", "待财务确认"],
      ["裁决内容", "退款"],
      ["退款金额", "NZ$10.00"],
    ]);
    expect(
      definitionRows(
        verdictBlock(
          renderPage({
            lang: "zh-CN",
            verdict: { status: "resolved", kind: "reject", amount: null },
          }),
        ),
      ),
    ).toEqual([
      ["状态", "已结案"],
      ["裁决内容", "驳回"],
    ]);
  });

  // 查库次数不变（#1101）：裁决从已读到的 Dispute 推导，已结案与待裁
  // 走同样的 store 调用，getDisputeByClaim 只调一次。
  it("loader 查库次数不变：已结案与待裁的 store / 用户查询调用相同", async () => {
    await loadRoute();
    const pending = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    async function countCalls(claimId: string): Promise<Record<string, number>> {
      const store = claimStore() as unknown as Record<string, unknown>;
      const repo = state.repo! as unknown as Record<string, unknown>;
      const calls: Record<string, number> = {};
      const restore: Array<() => void> = [];
      const targets: Array<[string, Record<string, unknown>, object]> = [
        ["store", store, InMemoryWarrantyClaimStore.prototype],
        ["repo", repo, InMemoryRepository.prototype],
      ];
      for (const [prefix, obj, proto] of targets) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          const fn = obj[name];
          if (name === "constructor" || typeof fn !== "function") continue;
          obj[name] = (...args: unknown[]) => {
            const key = `${prefix}.${name}`;
            calls[key] = (calls[key] ?? 0) + 1;
            return (fn as (...a: unknown[]) => unknown).apply(obj, args);
          };
          restore.push(() => {
            delete obj[name];
          });
        }
      }
      try {
        const { route } = await loadRoute();
        await route.loader(loaderArgs(claimId, { Cookie: cookie }));
      } finally {
        restore.forEach((undo) => undo());
      }
      return calls;
    }

    const before = await countCalls(pending.claimId);
    const warranty = await warrantyFacade();
    await warranty.submitDisputeVerdict("operator-1", pending.claimId, {
      kind: "reject",
      amount: undefined,
    });
    await warranty.confirmDisputeVerdict("finance-2", pending.claimId, NOW);
    const after = await countCalls(pending.claimId);

    expect(after).toEqual(before);
    expect(after["store.getDisputeByClaim"]).toBe(1);
  });
});

// ---- 裁决表单的 action（#2107，#1338 拆 2/4）：general / finance 都能
// 提交「退款（填金额）」或「驳回」，提交只留痕（账本不变）。金额与种类
// 先在路由层挡（字段错误 400、不落库），状态类错误映射 409，外站 /
// 非 Operator 挡在门禁。PRG：成功 302 回本页。

describe("/operator/disputes/warranty/:claimId action：提交裁决", () => {
  /** action 的请求参数：POST 表单，Origin 默认同站（写法同 operator.disputes.$assignmentId）。 */
  function actionArgs(
    claimId: string,
    body: BodyInit,
    headers: Record<string, string> = {},
    options: { url?: string; noOrigin?: boolean } = {},
  ): Route.ActionArgs {
    const base: Record<string, string> = options.noOrigin
      ? {}
      : { Origin: "http://x" };
    return {
      request: new Request(
        options.url ?? `http://x/operator/disputes/warranty/${claimId}`,
        { method: "post", body, headers: { ...base, ...headers } },
      ),
      params: { claimId },
      context: {},
    } as Route.ActionArgs;
  }

  /**
   * 裁决表单：默认退款 + 金额 10.00。kind / intent 传 null 表示整个
   * 字段缺失；重复键在用例里直接用 append 拼。
   */
  function verdictForm(
    fields: { intent?: string | null; kind?: string | null; amount?: string } = {},
  ): FormData {
    const form = new FormData();
    if (fields.intent !== null) {
      form.append("intent", fields.intent ?? "submitVerdict");
    }
    if (fields.kind !== null) {
      form.append("kind", fields.kind ?? "refund");
    }
    if (fields.amount !== undefined) {
      form.append("amount", fields.amount);
    }
    return form;
  }

  /** 当前 Dispute 记录（经 mocked 的 getServerWarrantyClaimStore）。 */
  async function disputeOf(claimId: string) {
    const { getServerWarrantyClaimStore } = await import(
      "../core/marketplace.server"
    );
    return getServerWarrantyClaimStore().getDisputeByClaim(claimId);
  }

  /** 当前 Claim 状态（同一 store；409 用例断言状态不变）。 */
  async function claimStatusOf(claimId: string) {
    const { getServerWarrantyClaimStore } = await import(
      "../core/marketplace.server"
    );
    return (await getServerWarrantyClaimStore().get(claimId))?.status;
  }

  it("general 退款 10.00：302 回本页，记录种类 / 金额 / 提交人，账本不变，loader 变待财务确认", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: "10.00" }), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/warranty/${claimId}`,
    );
    const record = await disputeOf(claimId);
    expect(record?.verdictKind).toBe("refund");
    expect(record?.amountCents).toBe(1000);
    expect(record?.submittedBy).toBe("operator-2");
    expect(record?.submittedAt).toBeDefined();
    expect(record?.confirmedBy).toBeUndefined();
    expect(record?.resolvedAt).toBeUndefined();
    // 提交只留痕（ADR 0006）：账本一条不多。
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    // loader 重跑：待财务确认 + 退款 + NZ$10.00（组件据 status 收起表单）。
    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(data.verdict).toStrictEqual({
      status: "awaitingConfirmation",
      kind: "refund",
      amount: "NZ$10.00",
    });
  });

  it("提交成功补写一条审计（#3239）：操作人 operator-2、动作码 warrantyDispute.submitVerdict、数据主体原 Worker、对象 Claim、平台范围、无理由", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    await route.action(
      actionArgs(claimId, verdictForm({ amount: "10.00" }), { Cookie: cookie }),
    );

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      occurredAt: expect.any(Date),
      actor: { kind: "user", userId: "operator-2" },
      action: "warrantyDispute.submitVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "warrantyClaim", id: claimId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  it("提交被拒不写审计（#3239）：已提交过再 POST 409，审计 0 条", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    await route.action(
      actionArgs(claimId, verdictForm({ amount: "10.00" }), { Cookie: cookie }),
    );
    expect(await auditRows()).toHaveLength(1);

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: "10.00" }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(409);
    expect(await auditRows()).toHaveLength(1);
  });

  it("finance 驳回（不带金额）：verdictKind=reject、amountCents 空", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-1", "+64210000004", "finance");

    const response = await route.action(
      actionArgs(
        claimId,
        verdictForm({ kind: "reject" }),
        { Cookie: cookie },
      ),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    const record = await disputeOf(claimId);
    expect(record?.verdictKind).toBe("reject");
    expect(record?.amountCents).toBeUndefined();
    expect(record?.submittedBy).toBe("operator-1");
    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(data.verdict).toStrictEqual({
      status: "awaitingConfirmation",
      kind: "reject",
      amount: null,
    });
  });

  it("驳回时表单仍带着金额字段（先填金额再改选驳回）：金额被忽略，驳回照常落库（#2132 代理验收补充）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const response = await route.action(
      actionArgs(claimId, verdictForm({ kind: "reject", amount: "10.00" }), {
        Cookie: cookie,
      }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    const record = await disputeOf(claimId);
    expect(record?.verdictKind).toBe("reject");
    expect(record?.amountCents).toBeUndefined();
  });

  it("已提交过再 POST：409，记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    await route.action(
      actionArgs(claimId, verdictForm({ amount: "10.00" }), { Cookie: cookie }),
    );
    const before = await disputeOf(claimId);

    const response = await route.action(
      actionArgs(claimId, verdictForm({ kind: "reject" }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(409);
    expect(response).toMatchObject({ data: { error: "conflict" } });
    expect(await disputeOf(claimId)).toStrictEqual(before);
  });

  it.each(controlChars)("金额控制字符（$label）：400 金额字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(
        claimId,
        verdictForm({ amount: value }),
        { Cookie: cookie },
      ),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "amount" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("金额近形字符（$label）：400 金额字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: value }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "amount" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it.each(emptyAndLong)("金额空串 / 超长串（$label）：400 金额字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: value }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "amount" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("金额 0、-1、120.01（种子 Job 价格 12000，上限 120.00）：400 金额字段错误，不落库；超上限的报错带剩余额度（#3320）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    // 0 与负数在格式校验（> 0）就被挡：不带剩余额度
    for (const amount of ["0", "-1"]) {
      const response = await route.action(
        actionArgs(claimId, verdictForm({ amount }), { Cookie: cookie }),
      );
      expect((response as { init?: ResponseInit }).init?.status).toBe(400);
      expect(response).toMatchObject({ data: { error: "amount" } });
      expect(
        (response as { data?: { remainingCents?: unknown } }).data
          ?.remainingCents,
      ).toBeUndefined();
    }
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
    expect(await auditRows()).toHaveLength(0);

    // 120.01 超上限：累计检查挡下，同一个 400 金额错误但带剩余额度
    // 120.00（#3320，与格式错误同一个字段错误、不同文案）
    const overCap = await route.action(
      actionArgs(claimId, verdictForm({ amount: "120.01" }), {
        Cookie: cookie,
      }),
    );
    expect((overCap as { init?: ResponseInit }).init?.status).toBe(400);
    expect(overCap).toMatchObject({
      data: { error: "amount", remainingCents: 12_000 },
    });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
    expect(await auditRows()).toHaveLength(0);
  });

  it("金额恰为上限 120.00：成功，amountCents=12000", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: "120.00" }), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((await disputeOf(claimId))?.amountCents).toBe(12000);
  });

  it("WAR-015：同 Job 已出资返修费 30.00 时提交 90.01（超剩余额度）：400 金额字段错误、裁决不落库、账本不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDisputeAfterRepairFee();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: "90.01" }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    // 报错带剩余额度（#3320）：120.00 − 已出资返修费 30.00 = 90.00
    expect(response).toMatchObject({
      data: { error: "amount", remainingCents: 9_000 },
    });
    // 回显上次提交所选的种类与已填金额（#2137，#3447 补断言）：裁决不
    // 落库，但表单要保住运营已选的「退款」与 90.01。
    expect(response).toMatchObject({
      data: { echo: { kind: "refund", amount: "90.01" } },
    });
    // 裁决未落库：Dispute 还没有提交人、种类与金额
    const record = await disputeOf(claimId);
    expect(record?.submittedAt).toBeUndefined();
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.amountCents).toBeUndefined();
    // 不写账
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await auditRows()).toHaveLength(0);
  });

  it("WAR-015：恰等于剩余额度 90.00（120.00 − 已出资返修费 30.00）可提交", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDisputeAfterRepairFee();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ amount: "90.00" }), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    const record = await disputeOf(claimId);
    expect(record?.verdictKind).toBe("refund");
    expect(record?.amountCents).toBe(9000);
    expect(record?.submittedAt).not.toBeUndefined();
  });

  it.each(controlChars)("种类控制字符（$label）：400 种类字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ kind: value }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "kind" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("种类近形字符（$label）：400 种类字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ kind: value }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "kind" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it.each(emptyAndLong)("种类空串 / 超长串（$label）：400 种类字段错误，不落库", async ({
    value,
  }) => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const response = await route.action(
      actionArgs(claimId, verdictForm({ kind: value }), { Cookie: cookie }),
    );

    expect((response as { init?: ResponseInit }).init?.status).toBe(400);
    expect(response).toMatchObject({ data: { error: "kind" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("种类不 trim、不改大小写：Refund / refund 带空白都是 400 种类字段错误", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    for (const kind of ["Refund", " refund", "reject ", "REFUND"]) {
      const response = await route.action(
        actionArgs(claimId, verdictForm({ kind }), { Cookie: cookie }),
      );
      expect((response as { init?: ResponseInit }).init?.status).toBe(400);
      expect(response).toMatchObject({ data: { error: "kind" } });
    }
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("种类字段缺失 / 重复键：400 种类字段错误，不落库", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const missing = await route.action(
      actionArgs(claimId, verdictForm({ kind: null }), { Cookie: cookie }),
    );
    expect((missing as { init?: ResponseInit }).init?.status).toBe(400);
    expect(missing).toMatchObject({ data: { error: "kind" } });

    const duplicated = new FormData();
    duplicated.append("intent", "submitVerdict");
    duplicated.append("kind", "refund");
    duplicated.append("kind", "reject");
    duplicated.append("amount", "10.00");
    const duplicate = await route.action(
      actionArgs(claimId, duplicated, { Cookie: cookie }),
    );
    expect((duplicate as { init?: ResponseInit }).init?.status).toBe(400);
    expect(duplicate).toMatchObject({ data: { error: "kind" } });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
    expect(await auditRows()).toHaveLength(0);
  });

  // #2142 代理验收补充：action 带回的 echo 本身也要锁住——渲染单测直接
  // 喂 actionData，action 回显未过白名单的原值时挡不住
  it("400 带回显：退款加非法金额回显 refund 与金额原文；恶意种类回显 null；重复金额键回显空串（#2142 代理验收补充）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const badAmount = await route.action(
      actionArgs(claimId, verdictForm({ amount: "<b>abc</b>" }), {
        Cookie: cookie,
      }),
    );
    expect((badAmount as { init?: ResponseInit }).init?.status).toBe(400);
    expect((badAmount as { data: unknown }).data).toEqual({
      error: "amount",
      echo: { kind: "refund", amount: "<b>abc</b>" },
    });

    const badKind = await route.action(
      actionArgs(claimId, verdictForm({ kind: "refund\u0000", amount: "5" }), {
        Cookie: cookie,
      }),
    );
    expect((badKind as { data: unknown }).data).toEqual({
      error: "kind",
      echo: { kind: null, amount: "5" },
    });

    const duplicated = verdictForm({ amount: "5" });
    duplicated.append("amount", "6");
    const dupAmount = await route.action(
      actionArgs(claimId, duplicated, { Cookie: cookie }),
    );
    expect((dupAmount as { init?: ResponseInit }).init?.status).toBe(400);
    expect((dupAmount as { data: unknown }).data).toEqual({
      error: "amount",
      echo: { kind: "refund", amount: "" },
    });
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("intent 缺失、重复键：400 种类字段错误，不写库", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const missing = await route.action(
      actionArgs(claimId, verdictForm({ intent: null }), { Cookie: cookie }),
    );
    expect((missing as { init?: ResponseInit }).init?.status).toBe(400);
    expect(missing).toMatchObject({ data: { error: "kind" } });

    const duplicated = new FormData();
    duplicated.append("intent", "submitVerdict");
    duplicated.append("intent", "submitVerdict");
    duplicated.append("kind", "refund");
    duplicated.append("amount", "10.00");
    const duplicate = await route.action(
      actionArgs(claimId, duplicated, { Cookie: cookie }),
    );
    expect((duplicate as { init?: ResponseInit }).init?.status).toBe(400);
    expect(duplicate).toMatchObject({ data: { error: "kind" } });

    const record = await disputeOf(claimId);
    expect(record?.submittedAt).toBeUndefined();
    expect(record?.confirmedBy).toBeUndefined();
  });

  it("外站 Origin：抛出 403，不写库", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          claimId,
          verdictForm({ amount: "10.00" }),
          { Cookie: cookie, Origin: "http://evil" },
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("Requester / Worker POST：403", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();

    for (const userId of ["requester-1", "worker-1"]) {
      const cookie = await loginExisting(userId);
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(claimId, verdictForm(), { Cookie: cookie }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("claimId 未知或形状非法：404（不存在与非法同一个 404）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const unknown = await catchThrown(() =>
      route.action(
        actionArgs("no-such-claim", verdictForm(), { Cookie: cookie }),
      ),
    );
    expect((unknown as { init?: ResponseInit }).init?.status).toBe(404);

    const malformed = await catchThrown(() =>
      route.action(
        actionArgs("\u0000", verdictForm(), {
          Cookie: cookie,
        }),
      ),
    );
    expect((malformed as { init?: ResponseInit }).init?.status).toBe(404);
    // 真 Claim 不受影响，仍未裁决。
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("Claim 在但还没有 Dispute：action 与 loader 同一个 404，不写库（#2108 拆 5c-1）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyClaim();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    // 表单带金额提交（看起来像一次合法的退款裁决）也是 404：预检挡在
    // 读表单与命令层之前。
    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, verdictForm({ amount: "10.00" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 没有留下 Dispute 记录，账本一条不多。
    expect(await disputeOf(claimId)).toBeUndefined();
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
  });

  // ---- 财务确认裁决（#2138，#2108 拆 5c-2）：四眼原则——提交人 operator-1
  // 由 core 门面造，确认人是另一名财务 finance-2（或下面的 finance-3）。

  /** 确认表单：隐藏的 intent 与页面读到的 submittedAt（null = 字段缺失）。 */
  function confirmForm(submittedAt?: string | null): FormData {
    const form = new FormData();
    form.append("intent", "confirmVerdict");
    if (submittedAt !== null) {
      form.append("submittedAt", submittedAt ?? NOW.toISOString());
    }
    return form;
  }

  /** 抛出物的状态码：Response 或 data() 的 DataWithResponseInit。 */
  function thrownStatus(caught: unknown): number | undefined {
    if (caught instanceof Response) {
      return caught.status;
    }
    return (caught as { init?: ResponseInit } | undefined)?.init?.status;
  }

  /** 造到「operator-1（finance）已提交裁决、待财务确认」为止。 */
  async function seedSubmittedVerdict(
    verdict: { kind: "refund"; amount: string } | { kind: "reject" },
  ): Promise<{ claimId: string }> {
    const { claimId } = await seedWarrantyDispute();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "finance",
    });
    await (await warrantyFacade()).submitDisputeVerdict("operator-1", claimId, {
      kind: verdict.kind,
      amount: verdict.kind === "refund" ? verdict.amount : undefined,
    });
    return { claimId };
  }

  it("loader 顶层下发 canConfirm / selfSubmitted：非提交人的 finance 能确认；general、提交人本人不能；提交人本人 selfSubmitted；已结案后都为 false", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const finance = await createOperator("finance-2", "+64210000006", "finance");
    const general = await createOperator("operator-2", "+64210000005", "general");
    const submitter = await loginExisting("operator-1");

    const asFinance = await route.loader(loaderArgs(claimId, { Cookie: finance }));
    expect(asFinance.canConfirm).toBe(true);
    // 驳回与确认同一四眼规则（#3186）
    expect(asFinance.canReject).toBe(true);
    expect(asFinance.selfSubmitted).toBe(false);
    // 待确认时下发页面读到的那次提交时刻（确认表单带回，#3185 2/2）
    expect(asFinance.submittedAtIso).toBe(NOW.toISOString());

    const asGeneral = await route.loader(loaderArgs(claimId, { Cookie: general }));
    expect(asGeneral.canConfirm).toBe(false);
    expect(asGeneral.canReject).toBe(false);
    expect(asGeneral.selfSubmitted).toBe(false);

    const asSubmitter = await route.loader(loaderArgs(claimId, { Cookie: submitter }));
    expect(asSubmitter.canConfirm).toBe(false);
    expect(asSubmitter.canReject).toBe(false);
    expect(asSubmitter.selfSubmitted).toBe(true);
    // 提交人 id 不进页面数据（只在服务端比较）。
    expect(JSON.stringify(asSubmitter)).not.toContain("operator-1");

    await (await warrantyFacade()).confirmDisputeVerdict("finance-2", claimId, NOW);
    for (const cookie of [finance, submitter]) {
      const resolved = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
      expect(resolved.canConfirm).toBe(false);
      expect(resolved.canReject).toBe(false);
      expect(resolved.selfSubmitted).toBe(false);
      // 已结案不再回传提交时刻（确认表单已收起）
      expect(resolved.submittedAtIso).toBe(null);
    }
  });

  it("待裁（还没提交裁决）：finance 的 canConfirm / selfSubmitted 都为 false", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const finance = await createOperator("finance-2", "+64210000006", "finance");

    const loaded = await route.loader(loaderArgs(claimId, { Cookie: finance }));
    expect(loaded.canConfirm).toBe(false);
    expect(loaded.selfSubmitted).toBe(false);
    expect(loaded.submittedAtIso).toBe(null);
  });

  it.each([
    ["null（空值）", null],
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（未知值）', "admin"],
  ] as const)("权限列为 %s 的 Operator：canConfirm 为 false，POST 确认 403，账本与 Dispute 记录不变", async (_label, permission) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("operator-dirty", "+64210000009");
    // 写法同 operator.disputes.$assignmentId.test.ts：InMemoryRepository 走
    // 类型约束，脏值经 getUser 的 spy 注入。
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });
    const ledgerBefore = await repo.listLedgerEntries();
    const before = await disputeOf(claimId);

    const loaded = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(loaded.canConfirm).toBe(false);
    // 驳回同口径（#3186）：脏值权限按最小权限，不出驳回按钮
    expect(loaded.canReject).toBe(false);
    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );
    expect(thrownStatus(caught)).toBe(403);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  // PERM-015（#3304）：门禁在 confirmVerdict 函数开头、submittedAt 的
  // 400 之前——无权限提交缺字段的确认一律 403，不能靠缺字段把 403 换
  // 成 400（把函数开头的门禁删掉，这组回到 400，用例变红）。拒绝无副
  // 作用：账本与 Dispute 记录逐字段不变。
  it.each(
    (["page", "data"] as const).map((via) => [via] as const),
  )("general POST 确认（缺 submittedAt，%s 请求）：403 不是 400，账本与 Dispute 记录不变", async (via) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, confirmForm(null), { Cookie: cookie }, {
          url:
            via === "data"
              ? `http://x/operator/disputes/warranty/${claimId}.data`
              : undefined,
        }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
  });

  it.each([
    ["null（空值）", null],
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（未知值）', "admin"],
  ] as const)("权限列为 %s 的 Operator POST 确认（缺 submittedAt）：403 不是 400，账本与 Dispute 记录不变", async (_label, permission) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("operator-dirty", "+64210000009");
    // 写法同上面的合法表单用例：InMemoryRepository 走类型约束，脏值经
    // getUser 的 spy 注入。
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });
    const ledgerBefore = await repo.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(null), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it("finance 确认退款 10.00：302 回本页，记下 confirmedBy / resolvedAt，账本多两条 Guarantee 分录，Claim 变 guaranteed，loader 变已结案", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/warranty/${claimId}`,
    );
    const record = await disputeOf(claimId);
    expect(record?.confirmedBy).toBe("finance-2");
    expect(record?.resolvedAt).toEqual(NOW);
    const ledgerAfter = await state.repo!.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 2);
    const added = ledgerAfter.slice(ledgerBefore.length);
    expect(added).toEqual([
      expect.objectContaining({ from: "GUARANTEE", to: "REQUESTER:requester-1", amount: 1000 }),
      expect.objectContaining({ from: "RECOVERY:worker-1", to: "GUARANTEE", amount: 1000 }),
    ]);
    expect((await claimStore().get(claimId))?.status).toBe("guaranteed");
    const loaded = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(loaded.verdict.status).toBe("resolved");
    expect(loaded.canConfirm).toBe(false);
  });

  it("确认成功补写一条审计（#3239）：操作人 finance-2、动作码 warrantyDispute.confirmVerdict、数据主体原 Worker、对象 Claim、平台范围、无理由", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");

    await route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie }));

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      occurredAt: expect.any(Date),
      actor: { kind: "user", userId: "finance-2" },
      action: "warrantyDispute.confirmVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "warrantyClaim", id: claimId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  it("general 确认被财务门禁挡下不写审计（#3239）：抛出 403，审计 0 条", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });

  it("finance 确认驳回：302 回本页，记下 confirmedBy / resolvedAt，账本与 Claim 状态不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const claimBefore = await claimStore().get(claimId);

    const response = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/warranty/${claimId}`,
    );
    const record = await disputeOf(claimId);
    expect(record?.confirmedBy).toBe("finance-2");
    expect(record?.resolvedAt).toEqual(NOW);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect((await claimStore().get(claimId))?.status).toBe(claimBefore?.status);
    expect(claimBefore?.status).not.toBe("guaranteed");
  });

  it.each(
    (["refund", "reject"] as const).flatMap((kind) =>
      (["page", "data"] as const).map((via) => [kind, via] as const),
    ),
  )("general POST 确认（%s，%s 请求）：403，账本与 Dispute 记录不变", async (kind, via) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict(
      kind === "refund" ? { kind, amount: "10.00" } : { kind },
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, confirmForm(), { Cookie: cookie }, {
          url:
            via === "data"
              ? `http://x/operator/disputes/warranty/${claimId}.data`
              : undefined,
        }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
  });

  it("提交人本人（finance）POST 确认：403（四眼原则），账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await loginExisting("operator-1");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);
    const auditBefore = (await auditRows()).length;

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
    expect(await auditRows()).toHaveLength(auditBefore);
  });

  // 提交人不明的旧记录（#2145）：loader 读到 submittedBy 为空的记录时
  // canConfirm 必须 false（旧实现误判为 true，一点就进 core 的 403
  // 错误页）；服务端门禁不变——直接 POST 仍是 403，账本与记录不动。
  it("提交人不明的旧记录：loader 的 canConfirm false，POST 确认仍 403，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({
      kind: "refund",
      amount: "10.00",
    });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const before = await disputeOf(claimId);
    const ledgerBefore = await state.repo!.listLedgerEntries();
    // loader 走同一条读路径：把读到的记录改成 submittedBy 为空。
    const store = claimStore();
    const getDisputeByClaim = store.getDisputeByClaim.bind(store);
    const spy = vi
      .spyOn(store, "getDisputeByClaim")
      .mockImplementation(async (id) => {
        const dispute = await getDisputeByClaim(id);
        return dispute === undefined
          ? dispute
          : { ...dispute, submittedBy: undefined };
      });

    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));

    expect(data.canConfirm).toBe(false);
    expect(data.canReject).toBe(false);
    expect(data.selfSubmitted).toBe(false);
    expect(data.confirmBlockedReason).toBeNull();
    // 提交人 id 不进页面数据（本来就在服务端比较）。
    expect(JSON.stringify(data)).not.toContain("operator-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    // spy 复原后再比对记录：spied 读路径会剥掉 submittedBy，比对要在
    // 原始记录上进行。
    spy.mockRestore();
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
  });

  // 退款裁决但 Claim 已不在可赔付状态（#2145）：loader 不出确认按钮、
  // 下发 claimNotRefundable；服务端门禁不变——直接 POST 仍 409 冲突，
  // 账本与 Dispute 记录不动。
  it("退款裁决但 Claim 已 guaranteed：loader canConfirm false 且下发 claimNotRefundable，POST 确认仍 409，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({
      kind: "refund",
      amount: "10.00",
    });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const store = claimStore();
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (id) => {
      const claim = await get(id);
      return claim === undefined
        ? claim
        : { ...claim, status: "guaranteed" as const };
    });

    const data = await route.loader(loaderArgs(claimId, { Cookie: cookie }));

    expect(data.canConfirm).toBe(false);
    // 驳回不受 claimNotRefundable 影响（#3186）：Claim 不可赔付时驳回
    // 退回重填是唯一出路。
    expect(data.canReject).toBe(true);
    expect(data.selfSubmitted).toBe(false);
    expect(data.confirmBlockedReason).toBe("claimNotRefundable");
    // 原始 Claim 状态值不进页面数据（状态文案的 label 除外，那是给
    // 页面显示的）。
    expect(JSON.stringify(data)).not.toContain("guaranteed");

    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const result = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  // 驳回裁决的四眼原则（#2145）：reject 不走 Claim 状态检查，403 直接
  // 来自四眼原则；提交人本人确认被拒且无副作用。
  it("驳回裁决由提交人本人 POST 确认：403（四眼原则），账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await loginExisting("operator-1");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
  });

  // Claim 不可达（#2145）：action 预检走 getDisputeByClaim（不动），
  // core 的 confirmDisputeVerdict 再 get 时读不到，抛
  // WarrantyClaimAccessError，路由映射 404——不是 500。
  it("Claim 不可达（WarrantyClaimAccessError）POST 确认：404，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({
      kind: "refund",
      amount: "10.00",
    });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);
    vi.spyOn(claimStore(), "get").mockResolvedValue(undefined);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, confirmForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(404);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.confirmedBy).toBeUndefined();
  });

  it("已结案后另一位财务再确认：409 冲突，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    await createOperator("finance-2", "+64210000006", "finance");
    await (await warrantyFacade()).confirmDisputeVerdict("finance-2", claimId, NOW);
    const cookie = await createOperator("finance-3", "+64210000007", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const result = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it("还没提交裁决时 finance POST 确认：409 冲突，不写库", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect((await disputeOf(claimId))?.resolvedAt).toBeUndefined();
  });

  // 页面过期时确认退款：Claim 已不在 refused / timedOut（core 的快速检查
  // 抛 WarrantyClaimStateError），或累计上限在存储层原子写入里被越过
  //（GuaranteeAmountError）。两者都映射成 409 冲突，不能冒成 500
  //（#2148 代理验收补充）。
  it.each([
    [
      "Claim 已不在可赔付状态",
      () => {
        const store = claimStore();
        const get = store.get.bind(store);
        vi.spyOn(store, "get").mockImplementation(async (id) => {
          const claim = await get(id);
          return claim === undefined
            ? claim
            : { ...claim, status: "guaranteed" as const };
        });
      },
    ],
    [
      "累计上限在原子写入里被越过",
      () => {
        vi.spyOn(claimStore(), "confirmDispute").mockRejectedValue(
          new GuaranteeAmountError("exceeds cumulative cap"),
        );
      },
    ],
  ] as const)(
    "确认退款时%s：409，账本与 Dispute 记录不变（额度不足是 overCap，mock 的错误没带剩余额度就不带金额）",
    async (_label, arrange) => {
      const { route } = await loadRoute();
      const { claimId } = await seedSubmittedVerdict({
        kind: "refund",
        amount: "10.00",
      });
      const cookie = await createOperator(
        "finance-2",
        "+64210000006",
        "finance",
      );
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeOf(claimId);
      arrange();

      const result = await route.action(
        actionArgs(claimId, confirmForm(), { Cookie: cookie }),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(409);
      // 额度不足（GuaranteeAmountError）映射成 overCap（#3186）；mock
      // 的错误没带 remainingCents，data 里就没有金额键。
      expect(result).toMatchObject({
        data:
          _label === "累计上限在原子写入里被越过"
            ? { error: "overCap", remainingCents: undefined }
            : { error: "conflict" },
      });
      expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
      expect(await disputeOf(claimId)).toEqual(before);
    },
  );

  it("外站 Origin POST 确认：403，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, confirmForm(), { Cookie: cookie, Origin: "http://evil" }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  // ---- 财务驳回退回重填（#3122 拆 1/3）：清裁决四列回待提交。表单要
  // 带回页面读到的 submittedAt（core 拿它防 ABA）；页面按钮由 #3186 接
  // 上，这里直接 POST。

  /** 驳回表单：隐藏的 intent 与页面读到的 submittedAt（null = 字段缺失）。 */
  function rejectForm(submittedAt?: string | null): FormData {
    const form = new FormData();
    form.append("intent", "rejectVerdict");
    if (submittedAt !== null) {
      form.append("submittedAt", submittedAt ?? NOW.toISOString());
    }
    return form;
  }

  it("finance 按页面读到的 submittedAt POST 驳回：302 回本页，裁决四列清空回待提交；重新提交后另一位财务确认结案（验收标准 1）", async () => {
    const { route } = await loadRoute();
    // 提交的是 refund 裁决（带金额）：驳回要连金额一起清掉。
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const response = await route.action(
      actionArgs(claimId, rejectForm(), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      `/operator/disputes/warranty/${claimId}`,
    );
    // 逐条断言：只清裁决四列，回待提交
    const record = await disputeOf(claimId);
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.amountCents).toBeUndefined();
    expect(record?.submittedBy).toBeUndefined();
    expect(record?.submittedAt).toBeUndefined();
    expect(record?.confirmedBy).toBeUndefined();
    expect(record?.resolvedAt).toBeUndefined();
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    // loader 重跑：区块回「待提交」
    const loaded = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(loaded.verdict.status).toBe("pending");
    // 回到待提交：原提交人重新提交、另一位财务（驳回人，非提交人）确认结案
    await (await warrantyFacade()).submitDisputeVerdict("operator-1", claimId, {
      kind: "reject",
    });
    const confirmed = await (await warrantyFacade()).confirmDisputeVerdict(
      "finance-2",
      claimId,
      NOW,
    );
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("finance-2");
    expect(confirmed.resolvedAt).toEqual(NOW);
  });

  it("驳回成功补写一条审计（#3240）：操作人 finance-2、动作码 warrantyDispute.rejectVerdict、数据主体原 Worker、对象 Claim、平台范围、无理由", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");

    await route.action(actionArgs(claimId, rejectForm(), { Cookie: cookie }));

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      occurredAt: expect.any(Date),
      actor: { kind: "user", userId: "finance-2" },
      action: "warrantyDispute.rejectVerdict",
      subject: { type: "user", id: "worker-1" },
      object: { type: "warrantyClaim", id: claimId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  it("提交人本人（finance）POST 驳回：403（四眼原则），裁决四列保留", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await loginExisting("operator-1");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, rejectForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    expect(before?.submittedAt).not.toBeUndefined();
    // 被拒不写审计（#3240）。
    expect(await auditRows()).toEqual([]);
  });

  it.each(
    (["page", "data"] as const).map((via) => [via] as const),
  )("general POST 驳回（%s 请求）：403，裁决四列保留", async (via) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, rejectForm(), { Cookie: cookie }, {
          url:
            via === "data"
              ? `http://x/operator/disputes/warranty/${claimId}.data`
              : undefined,
        }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    // 被拒不写审计（#3240）。
    expect(await auditRows()).toEqual([]);
  });

  it.each([
    ["null（空值）", null],
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（未知值）', "admin"],
  ] as const)("权限列为 %s 的 Operator：POST 驳回 403，裁决四列保留", async (_label, permission) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("operator-dirty", "+64210000009");
    // 写法同 POST 确认的脏值用例：InMemoryRepository 走类型约束，脏值经
    // getUser 的 spy 注入。
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });
    const ledgerBefore = await repo.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, rejectForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  // PERM-015（#3304）：驳回同口径——缺 submittedAt 的 400 排在门禁之后，
  // 无权限一律 403；账本与 Dispute 记录逐字段不变。
  it("general POST 驳回（缺 submittedAt）：403 不是 400，账本与 Dispute 记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, rejectForm(null), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it.each([
    ["null（空值）", null],
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（未知值）', "admin"],
  ] as const)("权限列为 %s 的 Operator POST 驳回（缺 submittedAt）：403 不是 400，账本与 Dispute 记录不变", async (_label, permission) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("operator-dirty", "+64210000009");
    // 写法同上面的合法表单用例：InMemoryRepository 走类型约束，脏值经
    // getUser 的 spy 注入。
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });
    const ledgerBefore = await repo.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, rejectForm(null), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it.each(
    (["worker-1", "requester-1"] as const).flatMap((userId) =>
      (["page", "data"] as const).map((via) => [userId, via] as const),
    ),
  )("Worker / Requester POST 驳回（%s，%s 请求）：403，裁决四列保留", async (userId, via) => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await loginExisting(userId);
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, rejectForm(), { Cookie: cookie }, {
          url:
            via === "data"
              ? `http://x/operator/disputes/warranty/${claimId}.data`
              : undefined,
        }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it.each([
    ["缺失", undefined],
    ["空串", ""],
    ["只有空白", "   "],
    ["不是日期的串", "not-a-date"],
    ["月份与时刻越界", "2026-13-45T99:00:00Z"],
    ["NUL 控制字符", "\u0000"],
  ] as const)(
    "submittedAt %s：400 字段错误挡在命令层之前，裁决四列保留",
    async (_label, value) => {
      const { route } = await loadRoute();
      const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
      const cookie = await createOperator("finance-2", "+64210000006", "finance");
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeOf(claimId);

      const result = await route.action(
        actionArgs(
          claimId,
          rejectForm(value === undefined ? null : value),
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect(result).toMatchObject({ data: { error: "conflict" } });
      expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
      expect(await disputeOf(claimId)).toEqual(before);
    },
  );

  it("submittedAt 重复键 / 是 File：400 字段错误，裁决四列保留", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const before = await disputeOf(claimId);

    const duplicated = rejectForm();
    duplicated.append("submittedAt", NOW.toISOString());
    const file = rejectForm();
    file.append("submittedAt", new File(["x"], "x.txt"));

    for (const form of [duplicated, file]) {
      const result = await route.action(
        actionArgs(claimId, form, { Cookie: cookie }),
      );
      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    }
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it("submittedAt 与库里提交时刻对不上：409 冲突，裁决四列保留（防 ABA，#3122 拆 1/3）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    const result = await route.action(
      actionArgs(
        claimId,
        rejectForm("2026-12-08T07:00:00.000Z"),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
    // 被拒不写审计（#3240）。
    expect(await auditRows()).toEqual([]);
  });

  it.each([
    ["缺失", undefined],
    ["空串", ""],
    ["只有空白", "   "],
    ["不是日期的串", "not-a-date"],
    ["月份与时刻越界", "2026-13-45T99:00:00Z"],
    ["NUL 控制字符", "\u0000"],
  ] as const)(
    "确认 submittedAt %s：400 字段错误挡在命令层之前，裁决保留、账本不变（#3185 2/2）",
    async (_label, value) => {
      const { route } = await loadRoute();
      const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
      const cookie = await createOperator("finance-2", "+64210000006", "finance");
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const before = await disputeOf(claimId);

      const result = await route.action(
        actionArgs(
          claimId,
          confirmForm(value === undefined ? null : value),
          { Cookie: cookie },
        ),
      );

      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
      expect(result).toMatchObject({ data: { error: "conflict" } });
      expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
      expect(await disputeOf(claimId)).toEqual(before);
    },
  );

  it("确认 submittedAt 重复键 / 是 File：400 字段错误，裁决保留", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const before = await disputeOf(claimId);

    const duplicated = confirmForm();
    duplicated.append("submittedAt", NOW.toISOString());
    const file = confirmForm();
    file.append("submittedAt", new File(["x"], "x.txt"));

    for (const form of [duplicated, file]) {
      const result = await route.action(
        actionArgs(claimId, form, { Cookie: cookie }),
      );
      expect((result as { init?: ResponseInit }).init?.status).toBe(400);
    }
    expect(await disputeOf(claimId)).toEqual(before);
  });

  it("确认 POST 的 submittedAt 与库里提交时刻对不上（页面开着时被驳回重提）：409 冲突，裁决仍待确认、Claim 状态与账本不变（防 ABA，#3185 2/2）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);

    // 时钟固定在 NOW：重提不改 submittedAt，这里 POST 一个过时的时刻串造冲突。
    const result = await route.action(
      actionArgs(
        claimId,
        confirmForm("2026-12-08T07:00:00.000Z"),
        { Cookie: cookie },
      ),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    // Dispute 仍待确认（金额与提交时刻都没动）
    expect(await disputeOf(claimId)).toEqual(before);
    // Claim 状态不变（refund 确认会把它结成 guaranteed，这里必须不是）
    expect(await claimStatusOf(claimId)).toBe("refused");
    // 账本条数不变（refund 结案会写 Guarantee 两条账）
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    // 被拒不写审计（#3239）。
    expect(await auditRows()).toEqual([]);
  });

  it("已结案后 POST 驳回：409 冲突，结案记录不变", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    await createOperator("finance-2", "+64210000006", "finance");
    await (await warrantyFacade()).confirmDisputeVerdict("finance-2", claimId, NOW);
    const resolved = await disputeOf(claimId);
    const cookie = await createOperator("finance-3", "+64210000007", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(claimId, rejectForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await disputeOf(claimId)).toEqual(resolved);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("还没提交裁决时 finance POST 驳回：409 冲突，不写库", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedWarrantyDispute();
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(claimId, rejectForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({ data: { error: "conflict" } });
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect((await disputeOf(claimId))?.submittedAt).toBeUndefined();
  });

  it("Claim 不可达（WarrantyClaimAccessError）POST 驳回：404，裁决四列保留", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "reject" });
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const before = await disputeOf(claimId);
    vi.spyOn(claimStore(), "get").mockResolvedValue(undefined);

    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, rejectForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(404);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeOf(claimId)).toEqual(before);
  });

  // ---- 确认因累计 Guarantee 额度不足被拒（#3186）：409 + overCap +
  // 剩余额度，与「已被裁决或已结案」的 conflict 分开提示。core 被拒不
  // 结案、不写账；审计一条不落（#3239：runAudited 的 fn 抛错不落）。

  it("提交与确认之间同一 Job 又出资使额度不足：确认 409 { error: overCap, remainingCents }，Dispute 不结案、审计不落（验收标准 2）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "10.00" });
    const claim = await claimStore().get(claimId);
    if (claim === undefined) throw new Error("setup: claim missing");
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const repo = state.repo!;
    // 提交后同 Job 又出资 115.00（并发下另一张 Claim 落的账；直接落同
    // 形状的出资分录——Claim 有未结案 Dispute 时 assignRepair 不放行）：
    // 上限 120.00 − 已占用 115.00 = 剩余 5.00 < 裁决的 10.00，确认被拒。
    await repo.appendLedgerEntries([
      {
        at: NOW,
        from: "GUARANTEE",
        to: "PAYABLE:worker-1",
        amount: 11_500,
        jobId: claim.jobId,
        memo: "Concurrent platform-funded repair",
      },
    ]);
    const ledgerBefore = await repo.listLedgerEntries();
    const before = await disputeOf(claimId);
    const auditBefore = await auditRows();

    const result = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(result).toMatchObject({
      data: { error: "overCap", remainingCents: 500 },
    });
    // Dispute 不结案、账本不再新增、审计一条不落（被拒不写）
    expect(await disputeOf(claimId)).toEqual(before);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await auditRows()).toEqual(auditBefore);
    // loader 重跑：裁决仍是待确认（提示不跟着结案消失）
    const loaded = await route.loader(loaderArgs(claimId, { Cookie: cookie }));
    expect(loaded.verdict.status).toBe("awaitingConfirmation");
    expect(loaded.canReject).toBe(true);
  });

  it("额度不足但金额恰好等于剩余：照常确认结案（remainingCents 只在被拒时才有意义）", async () => {
    const { route } = await loadRoute();
    const { claimId } = await seedSubmittedVerdict({ kind: "refund", amount: "5.00" });
    const claim = await claimStore().get(claimId);
    if (claim === undefined) throw new Error("setup: claim missing");
    const cookie = await createOperator("finance-2", "+64210000006", "finance");
    const repo = state.repo!;
    await repo.appendLedgerEntries([
      {
        at: NOW,
        from: "GUARANTEE",
        to: "PAYABLE:worker-1",
        amount: 11_500,
        jobId: claim.jobId,
        memo: "Concurrent platform-funded repair",
      },
    ]);

    const response = await route.action(
      actionArgs(claimId, confirmForm(), { Cookie: cookie }),
    );

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(302);
    expect((await disputeOf(claimId))?.resolvedAt).toEqual(NOW);
    expect((await claimStore().get(claimId))?.status).toBe("guaranteed");
  });
});

// ---- 裁决表单的渲染（#2107）：静态渲染按元素断言表单的存在与收起。

describe("/operator/disputes/warranty/:claimId 裁决表单渲染", () => {
  it("待裁：区块后出表单——隐藏 intent、两个选项、提交按钮；金额框常驻且不带 required（不开 JS 可用，#2108 拆 5c-1），默认都不选中", () => {
    const html = renderPage();

    expect(html.match(/data-testid="warranty-verdict-form"/g)).toHaveLength(1);
    expect(html).toContain('name="intent" value="submitVerdict"');
    // 两个选项各是一个 radio，默认都不选。
    const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(radios).toHaveLength(2);
    expect(radios.join("\n")).toContain('value="refund"');
    expect(radios.join("\n")).toContain('value="reject"');
    expect(radios.join("\n")).not.toContain("checked");
    expect(html).toContain(">Submit ruling</button>");
    // 单选组的 legend 是「Ruling」（zh-CN 由裁决区块的渲染用例覆盖）。
    expect(html).toContain(">Ruling</legend>");
    // 金额框服务端渲染的 HTML 里就有、不带 required（不开 JS 时选
    // 「驳回」提交不被浏览器校验挡住，#2108 拆 5c-1）。字段说明按元素
    // 断言（WAR-015：上限是剩余 Guarantee 额度，不是应付工人的金额）。
    const amountInput = amountInputOf(html);
    expect(amountInput).not.toBeNull();
    expect(amountInput!).not.toContain("required");
    expect(
      fieldParagraphOf(html, amountInput!, "help"),
    ).toBe(
      "More than NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted). Rejections carry no amount.",
    );
    expect(html).not.toContain("aria-invalid");
  });

  it("action 返回 400 金额错误带回显：退款 radio 选中、金额原样回显、金额字段错误出现（#2108 拆 5c-1）", () => {
    const html = renderPage(
      {},
      { error: "amount", echo: { kind: "refund", amount: "abc" } },
    );

    // 两个 radio 都在（否定断言前先断言存在），退款的选中、驳回的不选。
    const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(radios).toHaveLength(2);
    expect(radios.find((tag) => tag.includes('value="refund"'))).toContain(
      "checked",
    );
    expect(radios.find((tag) => tag.includes('value="reject"'))).not.toContain(
      "checked",
    );
    // 金额回显字符串原文，交给 React 转义；字段错误标在金额框上。
    const amountInput = amountInputOf(html);
    expect(amountInput).toContain('value="abc"');
    expect(amountInput).toContain('aria-invalid="true"');
    // 金额错误文案按元素断言（金额字段的错误 <p>，WAR-015：上限是
    // 该 Job 剩余的 Guarantee 额度，已扣除已赔付与返修费）。
    expect(
      fieldParagraphOf(html, amountInput!, "error"),
    ).toBe(
      "Enter a refund amount above NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted).",
    );
  });

  it.each(
    [...controlChars, ...nonAsciiLookalikes, ...emptyAndLong, ...nonStrings],
  )("echo.kind 恶意值（$label）：两个 radio 都不选中（#2108 拆 5c-1）", ({
    value,
  }) => {
    const html = renderPage(
      {},
      { error: "kind", echo: { kind: value, amount: "" } },
    );

    const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(radios).toHaveLength(2);
    expect(radios.join("\n")).not.toContain("checked");
  });

  it.each(nonStrings)(
    "echo.amount 非字符串（$label）：金额框回显为空，退款 radio 仍选中（#2108 拆 5c-1）",
    ({ value }) => {
      const html = renderPage(
        {},
        { error: "amount", echo: { kind: "refund", amount: value } },
      );

      const amountInput = amountInputOf(html);
      expect(amountInput).not.toBeNull();
      expect(amountInput!.match(/value="([^"]*)"/)?.[1] ?? "").toBe("");
      const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(
        (match) => match[0],
      );
      expect(radios).toHaveLength(2);
      expect(radios.find((tag) => tag.includes('value="refund"'))).toContain(
        "checked",
      );
    },
  );

  it("action 返回 409 / 种类错误：表单顶部出冲突提示、单选组下出种类错误；键外值不出提示（#2132 代理验收补充）", () => {
    const conflict = renderPage({}, { error: "conflict" });
    expect(text(conflict)).toContain(
      "This dispute has already been ruled on or resolved. Reload the page to see the current state.",
    );
    expect(text(conflict)).not.toContain("Choose one of the ruling options.");

    const kind = renderPage({}, { error: "kind" });
    expect(text(kind)).toContain("Choose one of the ruling options.");
    expect(text(kind)).not.toContain("already been ruled on");

    const bogus = renderPage({}, { error: "nope" });
    expect(text(bogus)).not.toContain("Choose one of the ruling options.");
    expect(text(bogus)).not.toContain("already been ruled on");
  });

  it("zh-CN：表单标题、两个选项与提交按钮用中文（#2132 代理验收补充）", () => {
    const html = renderPage({ lang: "zh-CN" });
    expect(html).toContain(">裁决</legend>");
    expect(html).toContain("<span>退款</span>");
    expect(html).toContain("<span>驳回</span>");
    expect(html).toContain(">提交裁决</button>");
  });

  it("待财务确认 / 已结案：表单不再出现", () => {
    for (const verdict of [
      {
        status: "awaitingConfirmation" as const,
        kind: "refund" as const,
        amount: "NZ$10.00",
      },
      { status: "resolved" as const, kind: "reject" as const, amount: null },
    ]) {
      const html = renderPage({ verdict });
      expect(verdictBlock(html)).toBeDefined();
      expect(html).not.toContain('data-testid="warranty-verdict-form"');
      expect(html).not.toContain('type="radio"');
    }
  });

  // ---- 财务确认按钮（#2138）：按 canConfirm / selfSubmitted 渲染。

  const AWAITING = {
    status: "awaitingConfirmation" as const,
    kind: "refund" as const,
    amount: "NZ$10.00",
  };

  /** 确认表单：数出现次数，否定断言前先确认裁决区块唯一。 */
  function confirmForms(html: string): string[] {
    return [
      ...html.matchAll(
        /<form[^>]*data-testid="warranty-verdict-confirm"[^>]*>([\s\S]*?)<\/form>/g,
      ),
    ].map((match) => match[1]);
  }

  it("canConfirm：出纯 POST 表单——隐藏 intent=confirmVerdict 与「Confirm ruling」提交按钮", () => {
    const html = renderPage({ verdict: AWAITING, canConfirm: true });
    verdictBlock(html);
    const forms = confirmForms(html);
    expect(forms).toHaveLength(1);
    const formTag = html.match(/<form[^>]*data-testid="warranty-verdict-confirm"[^>]*>/);
    expect(formTag?.[0]).toContain('method="post"');
    expect(forms[0]).toContain(
      '<input type="hidden" name="intent" value="confirmVerdict"/>',
    );
    expect(forms[0]).toMatch(/<button[^>]*type="submit"[^>]*>Confirm ruling<\/button>/);
  });

  it("canConfirm：隐藏 submittedAt 的 value 是页面读到的那次提交时刻 ISO 串，且恰好一个（#3185 2/2）", () => {
    const iso = "2026-12-11T12:30:00.456Z";
    const html = renderPage({
      verdict: AWAITING,
      canConfirm: true,
      submittedAtIso: iso,
    });
    verdictBlock(html);
    const forms = confirmForms(html);
    // 先断言表单存在且唯一，否定断言才不会空过
    expect(forms).toHaveLength(1);
    const values = [
      ...forms[0].matchAll(
        /<input type="hidden" name="submittedAt" value="([^"]*)"/g,
      ),
    ].map((match) => match[1]);
    expect(values).toEqual([iso]);
    // loader 没下发（不在待确认状态）时不渲染该字段
    const without = renderPage({
      verdict: AWAITING,
      canConfirm: true,
      submittedAtIso: null,
    });
    expect(confirmForms(without)).toHaveLength(1);
    expect(confirmForms(without)[0]).not.toContain('name="submittedAt"');
  });

  it("zh-CN：按钮是「确认裁决」，提交人本人的提示用中文", () => {
    const confirm = renderPage({ lang: "zh-CN", verdict: AWAITING, canConfirm: true });
    expect(confirmForms(confirm)[0]).toMatch(/<button[^>]*>确认裁决<\/button>/);
    const self = renderPage({ lang: "zh-CN", verdict: AWAITING, selfSubmitted: true });
    expect(text(self)).toContain("你提交的裁决须由另一位财务确认。");
  });

  it("general（canConfirm=false）与已结案：没有确认按钮，也没有 confirmVerdict 隐藏域", () => {
    for (const verdict of [
      AWAITING,
      { status: "resolved" as const, kind: "refund" as const, amount: "NZ$10.00" },
    ]) {
      const html = renderPage({ verdict, canConfirm: false });
      verdictBlock(html);
      expect(confirmForms(html)).toHaveLength(0);
      expect(html).not.toContain("confirmVerdict");
      expect(html).not.toContain("Confirm ruling");
    }
  });

  it("selfSubmitted：出「须由另一位财务确认」提示，没有确认按钮", () => {
    const html = renderPage({ verdict: AWAITING, selfSubmitted: true });
    verdictBlock(html);
    expect(text(html)).toContain(
      "A ruling you submitted must be confirmed by another finance operator.",
    );
    expect(confirmForms(html)).toHaveLength(0);
    const other = renderPage({ verdict: AWAITING, canConfirm: true });
    expect(text(other)).not.toContain("must be confirmed by another finance operator");
  });

  // 确认不了的原因说明（#2145）：退款裁决的 Claim 已不在可赔付状态时，
  // 出这一行说明而不是没有出路的确认按钮；优先于 selfSubmitted 提示，
  // 两个原因同时成立时只显示挡住确认的那条（与 core 判定顺序一致）。
  it("confirmBlockedReason：出 claimNotRefundable 说明（唯一）、没有确认按钮，selfSubmitted 提示被它压住", () => {
    const html = renderPage({
      verdict: AWAITING,
      confirmBlockedReason: "claimNotRefundable",
    });
    verdictBlock(html);
    // 按元素断言存在且唯一：说明是唯一的那个 muted <p>。撇号在静态
    // HTML 里是转义后的 &#x27;（React 转义，不经过 text() 反转义）。
    const notes = [
      ...html.matchAll(
        /<p class="text-sm text-muted-foreground">([^<]*)<\/p>/g,
      ),
    ].map((match) => match[1]);
    expect(notes).toEqual([
      "This refund verdict can&#x27;t be confirmed: the claim is no longer refused or timed out (e.g. already guaranteed or reassigned).",
    ]);
    expect(confirmForms(html)).toHaveLength(0);
    expect(html).not.toContain("Confirm ruling");
    const both = renderPage({
      verdict: AWAITING,
      selfSubmitted: true,
      confirmBlockedReason: "claimNotRefundable",
    });
    expect(text(both)).not.toContain(
      "must be confirmed by another finance operator",
    );
  });

  it("zh-CN：claimNotRefundable 说明用中文", () => {
    const html = renderPage({
      lang: "zh-CN",
      verdict: AWAITING,
      confirmBlockedReason: "claimNotRefundable",
    });
    expect(text(html)).toContain(
      "这张退款裁决无法确认：返修申请已不在拒绝或超时状态（例如已由 Guarantee 赔付或已另派）。",
    );
    expect(confirmForms(html)).toHaveLength(0);
  });

  it("确认返回 409：待财务确认 / 已结案时也出冲突提示（不随按钮收起）", () => {
    for (const verdict of [
      AWAITING,
      { status: "resolved" as const, kind: "refund" as const, amount: "NZ$10.00" },
    ]) {
      const html = renderPage({ verdict }, { error: "conflict" });
      verdictBlock(html);
      expect(text(html)).toContain(
        "This dispute has already been ruled on or resolved. Reload the page to see the current state.",
      );
    }
    const none = renderPage({ verdict: AWAITING });
    expect(text(none)).not.toContain("already been ruled on");
  });

  // ---- 驳回按钮（#3186）：同一四眼规则（finance 非提交人），但不受
  // claimNotRefundable 影响；纯 POST 表单、不开 JS 可用，写法照确认按钮。

  /** 驳回表单：数出现次数，否定断言前先确认裁决区块唯一。 */
  function rejectForms(html: string): string[] {
    return [
      ...html.matchAll(
        /<form[^>]*data-testid="warranty-verdict-reject"[^>]*>([\s\S]*?)<\/form>/g,
      ),
    ].map((match) => match[1]);
  }

  it("canReject：出纯 POST 表单——隐藏 intent=rejectVerdict、页面读到的 submittedAt 与「Return for resubmission」按钮，与确认按钮并排", () => {
    const iso = "2026-12-11T12:30:00.456Z";
    const html = renderPage({
      verdict: AWAITING,
      canConfirm: true,
      canReject: true,
      submittedAtIso: iso,
    });
    verdictBlock(html);
    const forms = rejectForms(html);
    expect(forms).toHaveLength(1);
    const formTag = html.match(
      /<form[^>]*data-testid="warranty-verdict-reject"[^>]*>/,
    );
    expect(formTag?.[0]).toContain('method="post"');
    expect(forms[0]).toContain(
      '<input type="hidden" name="intent" value="rejectVerdict"/>',
    );
    const values = [
      ...forms[0].matchAll(
        /<input type="hidden" name="submittedAt" value="([^"]*)"/g,
      ),
    ].map((match) => match[1]);
    expect(values).toEqual([iso]);
    expect(forms[0]).toMatch(
      /<button[^>]*type="submit"[^>]*>Return for resubmission<\/button>/,
    );
    // 财务非提交人：确认与驳回两个按钮都在（待确认裁决旁）
    expect(confirmForms(html)).toHaveLength(1);
  });

  it("canReject=false（general / 提交人本人 / 已结案）：没有驳回按钮，也没有 rejectVerdict 隐藏域", () => {
    for (const overrides of [
      { verdict: AWAITING, canReject: false },
      {
        verdict: {
          status: "resolved" as const,
          kind: "refund" as const,
          amount: "NZ$10.00",
        },
        canReject: false,
      },
    ]) {
      const html = renderPage(overrides);
      verdictBlock(html);
      expect(rejectForms(html)).toHaveLength(0);
      expect(html).not.toContain("rejectVerdict");
      expect(html).not.toContain("Return for resubmission");
    }
  });

  it("claimNotRefundable（canConfirm=false、canReject=true）：只有驳回按钮，说明与驳回并存（Claim 不可赔付时驳回是唯一出路）", () => {
    const html = renderPage({
      verdict: AWAITING,
      canReject: true,
      confirmBlockedReason: "claimNotRefundable",
    });
    verdictBlock(html);
    expect(rejectForms(html)).toHaveLength(1);
    expect(confirmForms(html)).toHaveLength(0);
    expect(text(html)).toContain(
      "This refund verdict can&#x27;t be confirmed: the claim is no longer refused or timed out (e.g. already guaranteed or reassigned).",
    );
  });

  it("zh-CN：驳回按钮用中文", () => {
    const html = renderPage({
      lang: "zh-CN",
      verdict: AWAITING,
      canReject: true,
    });
    expect(rejectForms(html)[0]).toMatch(/<button[^>]*>退回重填<\/button>/);
  });

  // ---- 确认失败的 409 提示（#3186）：额度不足单独一条（含剩余额度），
  // 不再显示「已被裁决或已结案」。

  /** destructive Alert：数出现次数并取内部文本。 */
  function destructiveAlerts(html: string): string[] {
    return [...html.matchAll(/<div[^>]*role="alert"[^>]*>([\s\S]*?)<\/div>/g)].map(
      (match) => text(match[1]),
    );
  }

  it("overCap：额度不足提示含剩余额度 NZ$5.00，不出现「已被裁决或已结案」（验收标准 2）", () => {
    const html = renderPage(
      { verdict: AWAITING, canConfirm: true, canReject: true },
      { error: "overCap", remainingCents: 500 },
    );
    verdictBlock(html);
    const alerts = destructiveAlerts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toBe(
      "Amount exceeds the Job&#x27;s remaining Guarantee of NZ$5.00. Return it for resubmission.",
    );
    // 完整文案断言已排除 conflict 文案；测试钩子唯一
    expect(html.match(/data-testid="warranty-verdict-overcap"/g)).toHaveLength(1);
  });

  it("overCap：remainingCents 形状不对（负数 / 非整数 / 字符串 / 缺键）不带金额，仍是 overCap 提示", () => {
    for (const remainingCents of [-1, 1.5, "500"]) {
      const html = renderPage(
        { verdict: AWAITING, canConfirm: true },
        { error: "overCap", remainingCents },
      );
      const alerts = destructiveAlerts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toBe(
        "Amount exceeds the Job&#x27;s remaining Guarantee of . Return it for resubmission.",
      );
    }
    const missing = renderPage(
      { verdict: AWAITING, canConfirm: true },
      { error: "overCap" },
    );
    expect(destructiveAlerts(missing)[0]).toBe(
      "Amount exceeds the Job&#x27;s remaining Guarantee of . Return it for resubmission.",
    );
  });

  it("zh-CN：额度不足提示用中文并含金额", () => {
    const html = renderPage(
      { lang: "zh-CN", verdict: AWAITING, canConfirm: true },
      { error: "overCap", remainingCents: 7000 },
    );
    expect(destructiveAlerts(html)).toEqual([
      "金额超过本单剩余 Guarantee 额度 NZ$70.00，请退回重填",
    ]);
  });

  it("conflict（非额度不足）：仍是「已被裁决或已结案」提示，不出 overCap 钩子", () => {
    const html = renderPage(
      { verdict: AWAITING, canConfirm: true },
      { error: "conflict" },
    );
    const alerts = destructiveAlerts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("already been ruled on");
    expect(html).not.toContain('data-testid="warranty-verdict-overcap"');
  });
});

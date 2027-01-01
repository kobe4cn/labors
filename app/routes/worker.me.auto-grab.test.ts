// /worker/me/auto-grab 的 loader / action 契约（#1907，#1113 拆 3/5；
// 启停开关与资格 #1908；时段模式跟随可工作时间 #3114）：未登录 302 到
// /login、Requester / Operator（general、finance 两档）页面与 .data 请求
// 403、POST 403 且不写库；跨站 POST 抛 403 不写库（#226）。loader 下发
// 当前规则（没存过为默认值：跟随模式、不选 Category、Service Area、
// 最低价格 0、周一至五 09:00–17:00、上限与间隔取平台参数）、按语言拼好
// 的可工作时间摘要 weekly、启用资格与「已暂停」标志，Category 选项只列
// 已获资格的；合法保存写库（enabled 按开关）并 redirect 回 ?saved=1，
// 非法输入 400 落字段、回填输入、库里保持旧值。规则内容的逐字段校验
// 在 app/worker/auto-grab-rule-form（#1906）测过，这里只测路由契约。
// 夹具与 mock 见 app/test/worker-routes.ts（写法同 worker.me.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/worker.me.auto-grab";
import type { AutoGrabEligibility } from "../core/auto-grab-eligibility";
import { DEFAULT_TIER_RULES } from "../core/tier";
import type { AutoGrabRule } from "../core/ports/worker-profile";
// serializeLangCookie 在测试内动态 import（写法同 login.test.ts：静态
// import 会打乱本文件顶部 vi.mock 的提升）。
type Lang = Parameters<
  typeof import("../i18n/lang.server")["serializeLangCookie"]
>[0];
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import { descriptionByLabel } from "../test/markup";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
// #1908：loader / action 算启用资格走 marketplace（getReliability）。
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

const PAGE_URL = "http://x/worker/me/auto-grab";

async function loadPage() {
  vi.resetModules();
  const route = await import("./worker.me.auto-grab");
  const { commitLogin } = await import("../auth/session.server");
  return {
    loader: route.loader,
    action: route.action,
    Page: route.default,
    commitLogin,
  };
}

function loaderArgs(
  headers: Record<string, string> = {},
  url = PAGE_URL,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的 args：POST 到页面自身，Origin 默认同站（跨站用例另传）。 */
function actionArgs(
  fd: FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request(PAGE_URL, {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/**
 * 两个测试 Category（不依赖预置与种子 Credential）：一个无 Credential
 * 门槛（Worker 恒有资格），一个要求 electrician（没有效证就没资格）。
 */
async function seedCategories(): Promise<void> {
  const base = {
    callOutFee: 0,
    minPhotos: 1,
    warrantyDays: 30,
    serviceFeeRate: { bps: 500, fixed: 0 },
    evidenceType: "before-after" as const,
    active: true,
  };
  await workerRouteState.repo!.saveCategory({
    ...base,
    id: "test-open",
    sortOrder: 901,
    names: { en: "Open category" },
  });
  await workerRouteState.repo!.saveCategory({
    ...base,
    id: "test-licensed",
    sortOrder: 902,
    requiredCredential: "electrician",
    names: { en: "Licensed category" },
  });
}

/** 一份合法表单（可再 set / append 覆盖）：与页面真实提交同形，
 * categoryIds / days 多值 append、其余单值 set。默认跟随（#3114：页面
 * 没存过规则时 radio 就在这个值上）。 */
function validForm(): FormData {
  const fd = new FormData();
  fd.append("categoryIds", "test-open");
  fd.set("areaMode", "serviceArea");
  fd.set("minPrice", "12.50");
  fd.set("slotMode", "availability");
  fd.append("days", "1");
  fd.append("days", "2");
  fd.set("startTime", "09:00");
  fd.set("endTime", "17:00");
  fd.set("dailyCap", "2");
  fd.set("minIntervalMinutes", "90");
  return fd;
}

/** 一条规则（种「已存过」的用例；可再覆盖字段）。 */
function ruleFor(
  workerId: string,
  overrides: Partial<AutoGrabRule> = {},
): AutoGrabRule {
  return {
    workerId,
    categoryIds: ["test-open"],
    areaMode: "serviceArea",
    minPriceCents: 1250,
    days: [1, 2, 3, 4, 5],
    startTime: "09:00",
    endTime: "17:00",
    dailyCap: 2,
    minIntervalMinutes: 90,
    enabled: false,
    // 读回总是带值（#3110）：存量规则迁移后都是 custom。
    slotMode: "custom",
    ...overrides,
  };
}

/** action 直接调用的返回形状（data() 的 TypedResponse）。 */
type ActionData = {
  data: {
    errors?: Record<string, string>;
    values?: Record<string, string | string[]>;
  } | null;
  init?: ResponseInit;
};

/** loader 下发数据在测试里断言的形状（宽串）。 */
type LoaderData = {
  lang: string;
  saved: boolean;
  categories: { id: string; name: string }[];
  values: Record<string, string | string[]>;
  /** 库里规则上限高于平台当前值时的原设置，否则 null（#3310）。 */
  dailyCapClamped: number | null;
  weekly: string[];
  config: { dailyCap: number; minIntervalMinutes: number };
  enabled: boolean;
  eligibility: AutoGrabEligibility;
  paused: boolean;
  score: number;
  minReliability: number;
  serviceArea: { suburb: string; radiusKm: number } | null;
};

/** 假时钟组共用的基准时刻（与 workerRouteState.clock 同一时刻）。 */
const T0 = new Date("2027-01-10T08:00:00Z");

/** 把 skilled 档降为 0 单 / 无评分门槛：worker-1（0 单）升为 skilled，
 * 从而有启用资格（种子 Worker 全是 newcomer）。 */
async function makeWorker1Eligible(): Promise<void> {
  const changed = DEFAULT_TIER_RULES.map((rule) => ({ ...rule }));
  for (const rule of changed) {
    if (rule.tier === "skilled") {
      rule.minCompletedJobs = 0;
      rule.minAverageRating = null;
    }
  }
  await workerRouteState.repo!.saveTierRules(changed);
}

/** 三条 Dispute 败诉桩（写法照 worker.me.test.ts）：worker-1 的
 * Reliability 40 分，低于默认门槛 60。 */
function stubReliability40(): void {
  workerRouteState.disputesStub = {
    get: async () => undefined,
    listReworkExpiring: async () => [],
    lossEventsForWorker: async (workerId) =>
      workerId === "worker-1"
        ? Array.from({ length: 3 }, (_, i) => ({
            workerId,
            assignmentId: `disputed-${i}`,
            at: T0,
          }))
        : [],
  };
}

/** 平台门槛改为给定值（资格正好等于门槛的用例用）。 */
async function setMinReliability(minReliability: number): Promise<void> {
  const config = await workerRouteState.repo!.getAutoGrabConfig();
  await workerRouteState.repo!.saveAutoGrabConfig({
    ...config,
    minReliability,
  });
}

/** 平台每天上限改为给定值（#3310：平台上限调严后已存规则的显示）。 */
async function setPlatformDailyCap(dailyCap: number): Promise<void> {
  const config = await workerRouteState.repo!.getAutoGrabConfig();
  await workerRouteState.repo!.saveAutoGrabConfig({
    ...config,
    dailyCap,
  });
}

/**
 * 给 worker-1 下一条生效中的 Ban（#1963）。路由里的 clock 是模块内的
 * 真实时钟，不是 workerRouteState.clock，所以下 Ban 时刻取真实当前时间。
 */
async function banWorker1(): Promise<void> {
  await workerRouteState.repo!.banWorker({
    workerId: "worker-1",
    operatorId: "operator-1",
    reason: "Repeated no-shows after acceptance",
    expiresAt: null,
    at: new Date(),
  });
}

/** createRoutesStub 渲染整页（hydrationData 注入 loaderData / actionData）。 */
function renderPage(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/me/auto-grab", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/me/auto-grab"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined
          ? {}
          : { actionData: { page: actionData } }),
      },
    }),
  );
}

describe("/worker/me/auto-grab：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Fworker%2Fme%2Fauto-grab", async () => {
    const { loader } = await loadPage();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fworker%2Fme%2Fauto-grab",
    );
  });

  it("Requester / Operator（finance、general 两档）：页面请求 403", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // general 档要另建（seedWorkerRouteUsers 的 operator-1 是 finance）。
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });

    for (const userId of ["requester-1", "operator-1", "operator-general"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(loaderArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Requester / Operator 两档用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });

    for (const userId of ["requester-1", "operator-1", "operator-general"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(
          loaderArgs({ Cookie: cookie }, `${PAGE_URL}.data`),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("Requester / Operator 两档 POST：403 且不写库", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });

    for (const userId of ["requester-1", "operator-1", "operator-general"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        action(actionArgs(validForm(), { Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
    // 都被挡下：谁的规则都没写进去（requireRole 失效时会写成发请求者
    // 自己的规则，逐个查）。
    for (const userId of [
      "worker-1",
      "requester-1",
      "operator-1",
      "operator-general",
    ]) {
      expect(
        await workerRouteState.repo!.getAutoGrabRule(userId),
      ).toBeUndefined();
    }
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写库（#226）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 403 是 throw 给 ErrorBoundary 的（#226），不是 return。
    const caught = await catchThrown(() =>
      action(
        actionArgs(validForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
  });

  it("未登录 POST：302 到登录页，不写库", async () => {
    const { action } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    const caught = await catchThrown(() => action(actionArgs(validForm())));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fworker%2Fme%2Fauto-grab",
    );
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
  });
});

describe("/worker/me/auto-grab loader：当前规则与可选 Category", () => {
  it("没存过：下发默认值（跟随模式、Service Area、最低价格 0、周一至五 09:00–17:00、上限与间隔取平台参数；weekly 空数组）（验收标准 1、3）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.values).toEqual({
      // 没存过规则：时段模式默认「跟随」（#3114）。
      slotMode: "availability",
      categoryIds: [],
      areaMode: "serviceArea",
      maxDistanceKm: "",
      minPrice: "0",
      days: ["1", "2", "3", "4", "5"],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: "3",
      minIntervalMinutes: "60",
    });
    // worker-1 没设置可工作时间：weekly 空数组（页面显示「未设置」提示）。
    expect(result.weekly).toEqual([]);
    expect(result.config).toMatchObject({
      dailyCap: 3,
      minIntervalMinutes: 60,
    });
    // Service Area 说明：suburb 与半径来自本人资料（种子是 Ōtāhuhu / 50）。
    expect(result.serviceArea).toEqual({ suburb: "Ōtāhuhu", radiusKm: 50 });
    expect(result.saved).toBe(false);
  });

  it("已设置可工作时间：weekly 下发按语言拼好的摘要（周一优先、同日多段按开始时间排序连接）（验收标准 3）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveWorkerAvailability({
      workerId: "worker-1",
      weekly: [
        { day: 0, start: "09:00", end: "11:00" },
        { day: 1, start: "13:00", end: "17:00" },
        { day: 1, start: "08:00", end: "12:00" },
      ],
      unavailableDates: [],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    // 周一排第一、周日最后；同一天两段按开始时间排序、", " 连接。
    expect(result.weekly).toEqual([
      "Monday 08:00–12:00, 13:00–17:00",
      "Sunday 09:00–11:00",
    ]);
  });

  it("Category 选项只列已获资格的：无证只有无门槛那个，有有效 electrician 证后两个都列（验收标准 1）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 没有证：要求 Credential 的 Category 不在选项里（含要求 electrician
    // 的预置 plumbing）；无门槛的（预置 + 自建 test-open）都在。
    const before = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    const beforeIds = before.categories.map((c) => c.id);
    expect(beforeIds).toContain("test-open");
    expect(beforeIds).toContain("delivery");
    expect(beforeIds).not.toContain("plumbing");
    expect(beforeIds).not.toContain("test-licensed");

    // 一条已核验、未过期的 electrician 证（远未过期）：
    // 资格集合带上 electrician，两个自建 Category 都可选。loader 按真实
    // 时钟判过期，到期日放远期（原来写 2027-06-01，真实日期一过就失效）。
    await workerRouteState.repo!.createWorkerCredential({
      id: crypto.randomUUID(),
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW 123456",
      photoRef: "photo-secret-ref",
      status: "verified",
      submittedAt: new Date("2026-12-01T08:00:00Z"),
      reviewedAt: new Date("2026-12-02T08:00:00Z"),
      expiresAt: new Date("2099-06-01T08:00:00Z"),
    });
    const after = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    const afterIds = after.categories.map((c) => c.id);
    expect(afterIds).toContain("test-open");
    expect(afterIds).toContain("test-licensed");
  });

  it("已存过：回显库里的规则（最低价格转回输入串、days 排序、maxDistance 带距离）（验收标准 1）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", {
        categoryIds: ["test-licensed", "test-open"],
        areaMode: "maxDistance",
        maxDistanceKm: 30,
        minPriceCents: 5000,
        days: [6, 0],
        startTime: "06:30",
        endTime: "12:00",
        dailyCap: 1,
        minIntervalMinutes: 120,
        enabled: true,
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.values).toEqual({
      // 存量规则（迁移后 slotMode 都是 custom）打开就是「自定义」（#3114）。
      slotMode: "custom",
      // categoryIds 按字符串排序稳定下发（与勾选顺序无关）。
      categoryIds: ["test-licensed", "test-open"],
      areaMode: "maxDistance",
      maxDistanceKm: "30",
      minPrice: "50",
      days: ["0", "6"],
      startTime: "06:30",
      endTime: "12:00",
      dailyCap: "1",
      minIntervalMinutes: "120",
    });
  });

  it("已存规则上限 3、平台上限调为 2：values.dailyCap 下发生效值 \"2\"，dailyCapClamped 下发原设置 3（验收标准 3）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { dailyCap: 3 }),
    );
    await setPlatformDailyCap(2);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    // 输入框初值按实际生效值（与 autoGrabLimitReached 的 Math.min 口径
    // 一致）：工人改别的字段保存不会再撞 aboveCap。
    expect(result.values.dailyCap).toBe("2");
    expect(result.dailyCapClamped).toBe(3);
  });

  it("库里规则上限不高于平台上限：dailyCapClamped 为 null（无调严标注）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.values.dailyCap).toBe("2");
    expect(result.dailyCapClamped).toBeNull();
  });

  it("?saved=1：saved 为 true（保存成功提示的标记）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?saved=1`),
    )) as LoaderData;

    expect(result.saved).toBe(true);
  });
});

describe("/worker/me/auto-grab action：合法保存", () => {
  it("合法表单（跟随）：写库、redirect 回 ?saved=1、星期时段取默认窗口忽略表单值（没存过）（验收标准 1、2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/worker/me/auto-grab?saved=1",
    );
    const saved = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(saved).toEqual({
      workerId: "worker-1",
      categoryIds: ["test-open"],
      areaMode: "serviceArea",
      minPriceCents: 1250,
      // 跟随保存（#3114）：表单只带 days 1/2，没存过规则时星期取
      // DEFAULT_AUTO_GRAB_WINDOW 的周一至五、时间 09:00–17:00。
      days: [1, 2, 3, 4, 5],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: 2,
      minIntervalMinutes: 90,
      enabled: false,
      // slotMode 按表单存成 availability。
      slotMode: "availability",
    });
    // serviceArea 模式成功的 rule 不带 maxDistanceKm 键（与 PG 读回 NULL
    // 的形态一致，#1906 的约定）。
    expect(Object.keys(saved!)).not.toContain("maxDistanceKm");
  });

  it("跟随保存忽略表单里的非法时段：start>end、非法星期照样成功，规则保留原有星期时段（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", {
        days: [0, 6],
        startTime: "06:30",
        endTime: "12:00",
      }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 表单时段故意不合法：开始 18:00 晚于结束 08:00、星期 9 不存在；
    // 跟随模式下这些字段不参与校验、不写入（#3114）。
    const fd = validForm();
    fd.set("startTime", "18:00");
    fd.set("endTime", "08:00");
    fd.delete("days");
    fd.append("days", "9");
    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toMatchObject({
      slotMode: "availability",
      days: [0, 6],
      startTime: "06:30",
      endTime: "12:00",
    });
  });

  it("自定义模式：星期时段按表单写入、slotMode 存 custom（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("slotMode", "custom");
    fd.delete("days");
    fd.append("days", "0");
    fd.append("days", "6");
    fd.set("startTime", "06:30");
    fd.set("endTime", "12:00");
    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toMatchObject({
      slotMode: "custom",
      days: [0, 6],
      startTime: "06:30",
      endTime: "12:00",
    });
  });

  it("自定义模式校验不变：开始晚于结束仍然 400 startNotBeforeEnd（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("slotMode", "custom");
    fd.set("startTime", "18:00");
    fd.set("endTime", "08:00");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    // startNotBeforeEnd 只挂 endTime（错误码约定见 auto-grab-rule-form）。
    expect(result.data?.errors).toMatchObject({ endTime: "startNotBeforeEnd" });
    expect(result.init?.status).toBe(400);
    // 没写库。
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
  });

  it("开关按表单保存：库里开着、表单不带 enabled 变 false；再带 enabled=on 变 true（#1908 新语义）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 合法表单不带 enabled（checkbox 没勾的提交形态）：开 → 关。
    await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(false);

    // 带 enabled=on：关 → 开。
    const fd = validForm();
    fd.set("enabled", "on");
    await catchThrown(() => action(actionArgs(fd, { Cookie: cookie })));
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(true);
  });

  it("Worker A 保存只写 A 的规则：worker-2 的不变（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-2", { minPriceCents: 5000, dailyCap: 1 }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 表单里塞别人的 workerId：服务端只认会话里的 user.id。
    const fd = validForm();
    fd.set("workerId", "worker-2");
    await catchThrown(() => action(actionArgs(fd, { Cookie: cookie })));

    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-2"),
    ).toMatchObject({ workerId: "worker-2", minPriceCents: 5000, dailyCap: 1 });
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(false);
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toMatchObject({ workerId: "worker-1", minPriceCents: 1250 });
  });

  it("maxDistance 模式：距离写进 rule.maxDistanceKm", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("areaMode", "maxDistance");
    fd.set("maxDistanceKm", "30");
    await catchThrown(() => action(actionArgs(fd, { Cookie: cookie })));

    const saved = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(saved!.areaMode).toBe("maxDistance");
    expect(saved!.maxDistanceKm).toBe(30);
  });
});

describe("/worker/me/auto-grab 启停开关与资格（#1908）", () => {
  it("newcomer 直接 POST enabled=on：400 notEligible，库里 enabled 仍是 false（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    // 种子 worker-1（newcomer）已存一条关闭的规则：直接提交启用。
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ enabled: "notEligible" });
    const stored = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(stored!.enabled).toBe(false);
    // 库里保持旧值：其他字段也没被这次提交改掉。
    expect(stored).toMatchObject({ workerId: "worker-1", minPriceCents: 1250 });
  });

  it("没存过规则的 newcomer 直接 POST enabled=on：400 notEligible，库里仍没有规则（#1908 验收补）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ enabled: "notEligible" });
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
  });

  it("Reliability 不足直接 POST enabled=on：400 notEligible，库里 enabled 仍是 false（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    stubReliability40();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ enabled: "notEligible" });
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(false);
  });

  it("有资格：enabled=on 启用成功（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(true);
  });

  it("有资格：不带 enabled 停用成功（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(false);
  });

  it("Reliability 正好等于门槛（skilled + 40 分，门槛 40）：能启用（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    stubReliability40();
    await setMinReliability(40);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(true);
  });

  it("已暂停（库里开着 + Reliability 不足）不带 enabled 保存：enabled 变 false、不再暂停（验收标准 2）", async () => {
    const { action, commitLogin, loader } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    stubReliability40();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect(
      (await workerRouteState.repo!.getAutoGrabRule("worker-1"))?.enabled,
    ).toBe(false);
    // 停用后资格仍不足（tier 没变），但规则没启用 → 不再显示已暂停。
    const after = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(after.paused).toBe(false);
  });

  it("已暂停带 enabled=on 保存其他字段：规则保持启用、其他字段已更新（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    stubReliability40();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("minPrice", "50");
    fd.set("enabled", "on");

    const caught = await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    const stored = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(stored!.enabled).toBe(true);
    expect(stored!.minPriceCents).toBe(5000);
  });

  it("enabled 提交 \"true\"（不是 \"on\"）：400 invalid，库里不变（#1908）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "true");

    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ enabled: "invalid" });
    const stored = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(stored).toMatchObject({ workerId: "worker-1", minPriceCents: 1250 });
  });

  it("loader 下发资格与已暂停：newcomer 不可启用、paused false；有资格 ok；掉分且开着 → paused true（验收标准 1、2）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 种子 worker-1：newcomer、Reliability 100 ≥ 60，但 newcomer 不能启用。
    const newcomer = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(newcomer.eligibility).toEqual({ ok: false, reason: "newcomer" });
    expect(newcomer.enabled).toBe(false);
    expect(newcomer.paused).toBe(false);
    expect(newcomer.score).toBe(100);
    expect(newcomer.minReliability).toBe(60);

    // 升为 skilled：资格 ok。
    await makeWorker1Eligible();
    const eligible = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(eligible.eligibility).toEqual({ ok: true });

    // 启用后 Reliability 掉到 40（< 60）：资格不足且开着 → paused。
    stubReliability40();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const paused = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(paused.eligibility).toEqual({ ok: false, reason: "reliabilityLow" });
    expect(paused.enabled).toBe(true);
    expect(paused.paused).toBe(true);
    expect(paused.score).toBe(40);
    expect(paused.minReliability).toBe(60);

    // 有资格且开着（门槛降到 40）：paused false。
    await setMinReliability(40);
    const resumed = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(resumed.eligibility).toEqual({ ok: true });
    expect(resumed.paused).toBe(false);
  });

  it("每次请求只读一次 Tier 规则（listTierRules 的 spy 计数为 1，#1160 同款）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const reads = vi.spyOn(workerRouteState.repo!, "listTierRules");
    try {
      await loader(loaderArgs({ Cookie: cookie }));
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });
  it("被 Ban：loader 下发 eligibility banned、规则开着 → paused true；newcomer 被 Ban 也报 banned（#1963 验收标准 2）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    await banWorker1();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 种子 worker-1 是 newcomer：Ban 优先，只报 banned。
    const newcomer = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(newcomer.eligibility).toEqual({ ok: false, reason: "banned" });

    // 升为 skilled 且 Reliability 掉到 40：仍只报 banned，规则开着 → 已暂停。
    await makeWorker1Eligible();
    stubReliability40();
    const banned = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(banned.eligibility).toEqual({ ok: false, reason: "banned" });
    expect(banned.enabled).toBe(true);
    expect(banned.paused).toBe(true);
    // 规则配置保留：库里仍是启用的同一条规则。
    expect(await workerRouteState.repo!.getAutoGrabRule("worker-1")).toEqual(
      ruleFor("worker-1", { enabled: true }),
    );
  });

  it("Ban 已到期（expiresAt 早于当前时间）：回到原来的判定，ok 且不暂停（#1963 验收标准 1）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const now = Date.now();
    await workerRouteState.repo!.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: new Date(now - 60 * 60 * 1000),
      at: new Date(now - 2 * 60 * 60 * 1000),
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(data.eligibility).toEqual({ ok: true });
    expect(data.paused).toBe(false);
  });

  it("Ban 解除后：回到原来的判定（skilled → ok；newcomer → newcomer）（#1963 验收标准 1）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    await banWorker1();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const before = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    expect(before.eligibility).toEqual({ ok: false, reason: "banned" });

    await workerRouteState.repo!.unbanWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Appeal accepted",
      at: new Date(),
    });
    const newcomer = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(newcomer.eligibility).toEqual({ ok: false, reason: "newcomer" });

    await makeWorker1Eligible();
    const resumed = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;
    expect(resumed.eligibility).toEqual({ ok: true });
    expect(resumed.paused).toBe(false);
    expect(resumed.enabled).toBe(true);
  });

  it("被 Ban 时直接 POST enabled=on：400 notEligible，库里 enabled 仍是 false（#1963）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await makeWorker1Eligible();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    await banWorker1();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const fd = validForm();
    fd.set("enabled", "on");

    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ enabled: "notEligible" });
    expect(await workerRouteState.repo!.getAutoGrabRule("worker-1")).toEqual(
      ruleFor("worker-1"),
    );
  });

  it("每次请求只查一次 Ban（activeBanFor 的 spy 计数为 1，查库次数是常数）（#1963 验收标准 2）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await banWorker1();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const reads = vi.spyOn(workerRouteState.repo!, "activeBanFor");
    try {
      await loader(loaderArgs({ Cookie: cookie }));
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0]![0]).toBe("worker-1");
    } finally {
      reads.mockRestore();
    }
  });
});

describe("/worker/me/auto-grab action：非法输入 400 不写库", () => {
  it("dailyCap 超平台上限（99 > 3）：400 aboveCap，回填输入，库里仍是旧规则（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("dailyCap", "99");
    fd.set("minPrice", "50");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ dailyCap: "aboveCap" });
    // 400 回填用户刚填的值（minPrice 是字符串不是分）。
    expect(result.data?.values).toMatchObject({
      dailyCap: "99",
      minPrice: "50",
      categoryIds: ["test-open"],
    });
    // 不写库：仍是种子值。
    const stored = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(stored).toMatchObject({ workerId: "worker-1", dailyCap: 2 });
  });

  it("dailyCap -1：400 outOfRange，渲染字段错误文案「Daily limit must be a whole number from 1 to 3.」（验收标准 1）", async () => {
    const { action, loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("dailyCap", "-1");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ dailyCap: "outOfRange" });
    expect(result.data?.values).toMatchObject({ dailyCap: "-1" });
    // 不写库。
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
    // 字段错误落在 dailyCap 下：帮助文字 + dailyCapOutOfRange 专用文案
    // （填入平台上限 3）整句精确比对，不是通用 outOfRange 那句。
    const data = (await loader(loaderArgs({ Cookie: cookie }))) as LoaderData;
    const html = renderPage(Page, data, result.data);
    expect(descriptionByLabel(html, "Daily auto-grab cap")).toBe(
      "At most this many auto-grabs per day; the platform limit is 3. " +
        "Daily limit must be a whole number from 1 to 3.",
    );
    // 中文界面同一文案走 zh 字典。
    const zhHtml = renderPage(Page, { ...data, lang: "zh-CN" }, result.data);
    expect(descriptionByLabel(zhHtml, "每天自动抢单上限")).toBe(
      "每天最多自动抢这么多单；平台上限是 3。 每天上限需为 1 到 3 的整数。",
    );
  });

  it("没存过时非法输入：400，库里仍是 undefined", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("dailyCap", "99");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(
      await workerRouteState.repo!.getAutoGrabRule("worker-1"),
    ).toBeUndefined();
  });

  it("选了没资格的 Category：400 notQualified，不写库（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1"));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.append("categoryIds", "test-licensed");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ categoryIds: "notQualified" });
    const stored = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(stored!.categoryIds).toEqual(["test-open"]);
  });
});

describe("/worker/me/auto-grab 组件渲染", () => {
  /** 用真实 loader 数据渲染整页（可选覆盖 saved / lang / 造数场景）。 */
  async function renderWithLoader(
    overrides: {
      saved?: boolean;
      lang?: string;
      /** 升为 skilled（有启用资格）。 */
      eligibleTier?: boolean;
      /** 三条败诉桩：Reliability 40 分。 */
      reliability40?: boolean;
      /** 预存一条规则（enabled 用给定值）。 */
      storedEnabled?: boolean;
      /** 预存规则的每天上限（#3310）。 */
      storedDailyCap?: number;
      /** 平台每天上限（#3310）。 */
      platformDailyCap?: number;
      minReliability?: number;
      /** 给 worker-1 下一条生效中的 Ban（#1963）。 */
      banned?: boolean;
    } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    if (overrides.eligibleTier) {
      await makeWorker1Eligible();
    }
    if (overrides.reliability40) {
      stubReliability40();
    }
    if (overrides.minReliability !== undefined) {
      await setMinReliability(overrides.minReliability);
    }
    if (overrides.storedEnabled !== undefined || overrides.storedDailyCap !== undefined) {
      await workerRouteState.repo!.saveAutoGrabRule(
        ruleFor("worker-1", {
          ...(overrides.storedEnabled !== undefined
            ? { enabled: overrides.storedEnabled }
            : {}),
          ...(overrides.storedDailyCap !== undefined
            ? { dailyCap: overrides.storedDailyCap }
            : {}),
        }),
      );
    }
    if (overrides.platformDailyCap !== undefined) {
      await setPlatformDailyCap(overrides.platformDailyCap);
    }
    if (overrides.banned) {
      await banWorker1();
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as Record<string, unknown>;
    return renderPage(Page, {
      ...data,
      ...(overrides.lang === undefined ? {} : { lang: overrides.lang }),
      saved: overrides.saved,
    });
  }

  it("平台上限调严（库里规则 3、平台 2）：上限输入框显示生效值 2，帮助文字按 help 元素标注原设置 3（验收标准 3）", async () => {
    const html = await renderWithLoader({
      storedDailyCap: 3,
      platformDailyCap: 2,
    });

    // 输入框初值是实际生效值（较小者），不是库里存的 3。
    const capInputs = html.match(/<input[^>]*name="dailyCap"[^>]*>/g);
    expect(capInputs).toHaveLength(1);
    expect(capInputs![0]).toContain('value="2"');
    // 帮助文字按 Field 的 help 元素断言（descriptionByLabel）：换成调严
    // 标注，标注里带原设置 3 与平台上限 2。
    expect(descriptionByLabel(html, "Daily auto-grab cap")).toBe(
      "The platform limit is now 2; your previous setting of 3 now applies as 2.",
    );
  });

  it("默认值：上限 3、间隔 60、周一至五勾选、Service Area 选中、跟随模式选中且显示未设置提示、无字段错误（验收标准 1、3）", async () => {
    const html = await renderWithLoader();

    // 上限与间隔输入框的值 = 平台参数（按元素断言，不搜整段 HTML）。
    expect(html).toContain('name="dailyCap"');
    expect(html).toContain('value="3"');
    expect(html).toContain('value="60"');
    // 周一至五勾选、周日 / 周六不勾（React SSR 里 checked 在 value 前）。
    expect(html.match(/name="days" checked="" value="1"/g)).toHaveLength(1);
    expect(html.match(/name="days" checked=""/g)).toHaveLength(5);
    expect(html).not.toContain('name="days" checked="" value="0"');
    // 地区方式选中 Service Area。
    expect(html).toContain('name="areaMode" checked="" value="serviceArea"');
    // 没存过规则：最低价格显示 0。
    expect(html).toContain('name="minPrice" value="0"');
    // 时段模式：跟随选中（#3114），自定义的单选也在但没选中。
    expect(
      html.match(/name="slotMode" checked="" value="availability"/g),
    ).toHaveLength(1);
    expect(html).toContain('name="slotMode" value="custom"');
    expect(html).not.toContain('name="slotMode" checked="" value="custom"');
    // 没设置可工作时间：显示「未设置」提示（不是摘要列表）。renderToStaticMarkup
    // 把文案里的 ' 转义成 &#x27;（同 requester.organizations.$orgId.members）。
    expect(html).toContain(
      "You haven&#x27;t set your availability yet; while following, there is no time restriction.",
    );
    // SSR 阶段自定义的星期与起止时间仍然渲染（无 JS 时可见）。
    expect(html).toContain('name="days" value="6"');
    expect(html).toContain('name="startTime"');
    expect(html).not.toContain('aria-invalid="true"');
    expect(html).not.toContain('role="status"');
  });

  it("已存过 custom 规则：自定义单选选中，无未设置提示（验收标准 1）", async () => {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(ruleFor("worker-1", {}));
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as Record<string, unknown>;
    const html = renderPage(Page, data);

    // 存量规则是 custom：自定义选中、跟随的单选在但没选中。
    expect(html.match(/name="slotMode" checked="" value="custom"/g)).toHaveLength(1);
    expect(html).toContain('name="slotMode" value="availability"');
    expect(html).not.toContain(
      'name="slotMode" checked="" value="availability"',
    );
    // 跟随块整体不渲染：没有未设置提示、没有修改链接（先断言存在过的
    // 元素再取反，#1101；文案是转义后的 &#x27; 形态）。
    expect(html).toContain('name="slotMode"');
    expect(html).not.toContain("You haven&#x27;t set your availability yet");
    expect(html).not.toContain('href="/worker/me/availability"');
  });

  it.each([
    {
      lang: "en" as const,
      mondayLine: "Monday 08:00–12:00, 13:00–17:00",
    },
    {
      lang: "zh-CN" as const,
      mondayLine: "周一 08:00–12:00、13:00–17:00",
    },
  ])(
    "跟随 + 已设置可工作时间：显示按周摘要与「修改」链接（$lang）（验收标准 3）",
    async ({ lang, mondayLine }) => {
      const { loader, commitLogin, Page } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedCategories();
      await workerRouteState.repo!.saveWorkerAvailability({
        workerId: "worker-1",
        weekly: [
          { day: 1, start: "13:00", end: "17:00" },
          { day: 1, start: "08:00", end: "12:00" },
        ],
        unavailableDates: [],
      });
      await workerRouteState.repo!.saveAutoGrabRule(
        ruleFor("worker-1", { slotMode: "availability" }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      // 摘要与连接符在 loader 里拼，语言跟请求走（lang cookie）。
      const { serializeLangCookie } = await import("../i18n/lang.server");
      const data = (await loader(
        loaderArgs({
          Cookie: `${cookie}; ${await serializeLangCookie(lang)}`,
        }),
      )) as Record<string, unknown>;
      const html = renderPage(Page, data);

      // 同一天两段按开始时间排序、连接符随语言；摘要下面有去设置页的链接。
      expect(html).toContain(mondayLine);
      expect(html).toContain('href="/worker/me/availability"');
    },
  );

  it("Category 复选框只列已获资格的：有资格的存在且唯一，要求 Credential 的不出现（验收标准 1）", async () => {
    const html = await renderWithLoader();

    // 有资格的自建 Category 恰好一个复选框；无门槛的预置也在。
    expect(
      html.match(/name="categoryIds" value="test-open"/g),
    ).toHaveLength(1);
    expect(html).toContain('name="categoryIds" value="delivery"');
    // 要求 electrician 的（自建 test-licensed 与预置 plumbing）不在。
    expect(html).not.toContain('value="test-licensed"');
    expect(html).not.toContain('value="plumbing"');
  });

  it("saved=true：出现 role=status 的保存成功提示；否则不出现（验收标准 1）", async () => {
    const saved = await renderWithLoader({ saved: true });
    expect(saved.match(/role="status"/g)).toHaveLength(1);
    expect(saved).toContain("Auto-Grab Rule saved.");

    const fresh = await renderWithLoader();
    expect(fresh).not.toContain('role="status"');
  });

  it("保存成功后（?saved=1）再提交非法值 400：只显示字段错误，不显示保存成功提示（#1907 浏览器验收）", async () => {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 表单提交到当前 URL（仍带 ?saved=1），4xx 后 loader 数据里 saved 仍为 true。
    const data = (await loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?saved=1`),
    )) as LoaderData;
    expect(data.saved).toBe(true);

    const html = renderPage(Page, data, {
      errors: { dailyCap: "aboveCap" },
      values: { ...data.values, dailyCap: "99" },
    });

    expect(html).toContain(
      "The daily cap cannot exceed the platform limit.",
    );
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain("Auto-Grab Rule saved.");
  });

  it("zh-CN：Auto-Grab Rule 按 terms.ts 保留英文（标题与保存成功提示），不译成「自动抢单规则」；时段模式文案为中文（验收标准 3）", async () => {
    const html = await renderWithLoader({ saved: true, lang: "zh-CN" });
    expect(html).toContain("<h1");
    expect(html).toContain("Auto-Grab Rule 已保存。");
    expect(html).not.toContain("自动抢单规则");
    // 时段模式（#3114）：单选与未设置提示走 zh 字典。
    expect(html).toContain("跟随我的可工作时间");
    expect(html).toContain("自定义");
    expect(html).toContain("你还没设置可工作时间，跟随时不限时段");
  });

  it.each([
    {
      lang: "en",
      capLabel: "Daily auto-grab cap",
      intervalLabel: "Minimum interval between auto-grabs (minutes)",
      capHelp: "At most this many auto-grabs per day; the platform limit is 5.",
      intervalHelp:
        "At least this many minutes between two auto-grabs; the platform minimum is 30.",
    },
    {
      lang: "zh-CN",
      capLabel: "每天自动抢单上限",
      intervalLabel: "两单最低间隔（分钟）",
      capHelp: "每天最多自动抢这么多单；平台上限是 5。",
      intervalHelp: "两单自动抢单至少间隔这么多分钟；平台最低值是 30。",
    },
  ])(
    "$lang：每天上限与最小间隔的帮助文字是字典整句，填入平台当前值（非默认 5 / 30）",
    async ({ lang, capLabel, intervalLabel, capHelp, intervalHelp }) => {
      const { Page } = await loadPage();
      const html = renderPage(Page, {
        lang,
        saved: false,
        categories: [{ id: "test-open", name: "Open category" }],
        values: {
          categoryIds: [],
          areaMode: "serviceArea",
          maxDistanceKm: "",
          minPrice: "0",
          days: ["1"],
          startTime: "09:00",
          endTime: "17:00",
          dailyCap: "5",
          minIntervalMinutes: "30",
        },
        config: { dailyCap: 5, minIntervalMinutes: 30 },
        enabled: false,
        eligibility: { ok: true },
        paused: false,
        score: 100,
        minReliability: 60,
        serviceArea: { suburb: "Ōtāhuhu", radiusKm: 50 },
        weekly: [],
        dailyCapClamped: null,
      });

      expect(descriptionByLabel(html, capLabel)).toBe(capHelp);
      expect(descriptionByLabel(html, intervalLabel)).toBe(intervalHelp);
    },
  );

  it("400：错误文案落在对应字段下（aria-invalid 只挂出错控件），回填刚填的值", async () => {
    const { Page } = await loadPage();
    const loaderData = {
      lang: "en",
      saved: false,
      categories: [{ id: "test-open", name: "Open category" }],
      values: {
        categoryIds: ["test-open"],
        areaMode: "serviceArea",
        maxDistanceKm: "",
        minPrice: "0",
        days: ["1"],
        startTime: "09:00",
        endTime: "17:00",
        dailyCap: "3",
        minIntervalMinutes: "60",
      },
      config: { dailyCap: 3, minIntervalMinutes: 60 },
      enabled: false,
      eligibility: { ok: true },
      paused: false,
      score: 100,
      minReliability: 60,
      serviceArea: { suburb: "Ōtāhuhu", radiusKm: 50 },
      weekly: [],
      dailyCapClamped: null,
    };

    const html = renderPage(
      Page,
      loaderData,
      {
        errors: { dailyCap: "aboveCap", minPrice: "negative" },
        values: {
          ...loaderData.values,
          dailyCap: "99",
          minPrice: "-5",
        },
      },
    );

    // 每个出错字段一条错误文案（字典里的完整固定文案）。
    expect(html).toContain(
      "The daily cap cannot exceed the platform limit.",
    );
    expect(html).toContain("The minimum price cannot be negative.");
    // aria-invalid 只挂到出错的两个控件。
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(2);
    // 回填刚填的值（400 的 values）。
    expect(html).toContain('name="dailyCap" value="99"');
    expect(html).toContain('name="minPrice" value="-5"');
  });

  // ---- 启停开关与「已暂停」（#1908）：开关、资格原因、已暂停区域 ----

  /**
   * 整页 HTML 里 name="enabled" 的开关 input 标签。React SSR 把
   * disabled="" 放在 name 之前、checked="" 放在 name 之后，整段提取
   * 才能按元素断言两个状态（不依赖属性顺序）。
   */
  function enabledInputs(html: string): string[] {
    return (
      html.match(/<input type="checkbox"[^>]*name="enabled"[^>]*\/>/g) ?? []
    );
  }

  /** 「已暂停」区域整段（data-testid 定位；没有时是空串）。 */
  function pausedSection(html: string): string {
    return (
      html.match(
        /<section data-testid="auto-grab-paused"[\s\S]*?<\/section>/,
      )?.[0] ?? ""
    );
  }

  it("newcomer（没资格且未启用）：开关 disabled，旁边显示 newcomer 原因（验收标准 1）", async () => {
    const html = await renderWithLoader();

    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).toContain('disabled=""');
    expect(pausedSection(html)).toBe("");
    // 原因文案按元素断言（完整固定文案， newcomer 一种）。
    expect(html).toContain(
      "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
    );
    expect(html).not.toContain("Your Reliability is below the platform threshold");
  });

  it("Reliability 不足（有 Tier、未启用）：开关 disabled，旁边显示 Reliability 原因（验收标准 1）", async () => {
    const html = await renderWithLoader({ eligibleTier: true, reliability40: true });

    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).toContain('disabled=""');
    expect(html).toContain(
      "Your Reliability is below the platform threshold, so Auto-Grab cannot be enabled yet.",
    );
    expect(html).not.toContain(
      "Newcomers cannot enable Auto-Grab yet",
    );
  });

  it("已暂停（开着 + Reliability 不足）：显示已暂停区域（标题、当前分数、门槛按元素断言），开关不 disabled（验收标准 2）", async () => {
    const html = await renderWithLoader({
      eligibleTier: true,
      reliability40: true,
      storedEnabled: true,
    });

    // 区域存在且唯一（先断言存在，再断言内容）。
    const paused = pausedSection(html);
    expect(html.match(/data-testid="auto-grab-paused"/g)).toHaveLength(1);
    // 标题与说明按元素断言完整文案：分数 40、门槛 60 都在。
    expect(paused).toContain(
      '<h2 id="auto-grab-paused-title" class="text-base font-semibold text-destructive">Paused</h2>',
    );
    expect(paused).toContain(
      "Your rule is enabled but paused: your Reliability is 40, below the threshold of 60. It takes effect again automatically once your Reliability recovers.",
    );
    // 开关仍可操作（disabled 会随表单丢提交，误把规则关掉）。
    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).not.toContain('disabled=""');
    // 开关开着时原因只在已暂停区域里说，开关旁不再写「暂时不能启用」
    // （与勾选状态矛盾，#1908 验收）。
    expect(html).not.toContain("so Auto-Grab cannot be enabled yet");
  });

  it("已暂停掉回 newcomer（开着 + Tier 回落）：已暂停区域显示 newcomer 原因（验收标准 2）", async () => {
    const html = await renderWithLoader({ storedEnabled: true });

    const paused = pausedSection(html);
    expect(html.match(/data-testid="auto-grab-paused"/g)).toHaveLength(1);
    expect(paused).toContain("Paused");
    expect(paused).toContain(
      "Your rule is enabled but paused: your tier is Newcomer. It takes effect again automatically once you reach a higher tier.",
    );
    // 分数插值不出现在 newcomer 说明里。
    expect(paused).not.toContain("below the threshold of");
    // 开关不 disabled。
    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).not.toContain('disabled=""');
    expect(html).not.toContain("Newcomers cannot enable Auto-Grab yet");
  });

  it("有资格且已启用：先断言开关存在且唯一、可操作，再断言没有已暂停区域（验收标准 2）", async () => {
    const html = await renderWithLoader({
      eligibleTier: true,
      storedEnabled: true,
    });

    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).not.toContain('disabled=""');
    // React SSR 里选中的 checkbox 渲染 checked=""。
    expect(toggle[0]).toContain('checked=""');
    expect(pausedSection(html)).toBe("");
    expect(html).not.toContain("Paused");
  });

  it.each([
    {
      lang: "en" as const,
      title: "Paused",
      body: "Your rule is enabled but paused: your Reliability is 40, below the threshold of 60.",
    },
    {
      lang: "zh-CN" as const,
      title: "已暂停",
      body: "规则已启用，但已暂停：你的 Reliability 是 40，低于门槛 60。",
    },
  ])(
    "$lang：已暂停区域有标题与原因说明（{score}、{min} 插值）（验收标准 2）",
    async ({ lang, title, body }) => {
      const html = await renderWithLoader({
        lang,
        eligibleTier: true,
        reliability40: true,
        storedEnabled: true,
      });

      const paused = pausedSection(html);
      expect(html.match(/data-testid="auto-grab-paused"/g)).toHaveLength(1);
      expect(
        paused.match(new RegExp(`<h2 id="auto-grab-paused-title"[^>]*>${title}</h2>`)),
      ).toHaveLength(1);
      expect(paused).toContain(body);
    },
  );

  it.each([
    {
      lang: "en" as const,
      label: "Enable Auto-Grab Rule",
      newcomerReason:
        "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
    },
    {
      lang: "zh-CN" as const,
      label: "启用 Auto-Grab Rule",
      newcomerReason: "新人还不能启用自动抢单：先完成工单升到更高的 Tier。",
    },
  ])(
    "$lang：开关标签与不可启用原因有文案（newcomer 场景）（验收标准 1）",
    async ({ lang, label, newcomerReason }) => {
      const html = await renderWithLoader({ lang });

      // 开关按元素存在且 disabled，标签与原因都是字典整句。
      const toggle = enabledInputs(html);
      expect(toggle).toHaveLength(1);
      expect(toggle[0]).toContain('disabled=""');
      expect(html).toContain(label);
      expect(html).toContain(newcomerReason);
    },
  );

  it.each([
    {
      lang: "en" as const,
      title: "Paused",
      // #3307：与 Job 详情页 grabRejected.banned 同一套 paused 口径。
      body: "You&#x27;ve been paused from grabbing new jobs.",
      newcomer: "your tier is Newcomer",
    },
    {
      lang: "zh-CN" as const,
      title: "已暂停",
      body: "你的账号已被平台暂停接单。",
      newcomer: "你的 Tier 还是新人",
    },
  ])(
    "$lang：已启用规则被 Ban → 已暂停区域显示标题与 Ban 说明，不落进 newcomer / Reliability 文案（#1963 验收标准 2）",
    async ({ lang, title, body, newcomer }) => {
      const html = await renderWithLoader({
        lang,
        eligibleTier: true,
        storedEnabled: true,
        banned: true,
      });

      const paused = pausedSection(html);
      expect(html.match(/data-testid="auto-grab-paused"/g)).toHaveLength(1);
      expect(
        paused.match(
          new RegExp(`<h2 id="auto-grab-paused-title"[^>]*>${title}</h2>`),
        ),
      ).toHaveLength(1);
      expect(
        paused.match(
          new RegExp(`<p id="auto-grab-paused-body"[^>]*>${body}</p>`),
        ),
      ).toHaveLength(1);
      expect(paused).not.toContain(newcomer);
      // 开关仍可操作（已暂停时能停用规则），且仍是开着的。
      const toggle = enabledInputs(html);
      expect(toggle).toHaveLength(1);
      expect(toggle[0]).not.toContain('disabled=""');
      expect(toggle[0]).toContain('checked=""');
    },
  );

  it("被 Ban 且规则未启用：开关 disabled，旁边显示 Ban 说明而不是 newcomer 原因（#1963）", async () => {
    const html = await renderWithLoader({ banned: true });

    const toggle = enabledInputs(html);
    expect(toggle).toHaveLength(1);
    expect(toggle[0]).toContain('disabled=""');
    expect(pausedSection(html)).toBe("");
    expect(
      html.match(
        /<p class="mt-1\.5 text-\[13px\] text-muted-foreground">You&#x27;ve been paused from grabbing new jobs\.<\/p>/g,
      ),
    ).toHaveLength(1);
    expect(html).not.toContain("Newcomers cannot enable Auto-Grab yet");
  });
});

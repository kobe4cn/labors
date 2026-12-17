// /worker/me/auto-grab 的 loader / action 契约（#1907，#1113 拆 3/5）：
// 未登录 302 到 /login、Requester / Operator（general、finance 两档）
// 页面与 .data 请求 403、POST 403 且不写库；跨站 POST 抛 403 不写库
//（#226）。loader 下发当前规则（没存过为默认值：不选 Category、
// Service Area、最低价格 0、周一至五 09:00–17:00、上限与间隔取平台
// 参数），Category 选项只列已获资格的；合法保存写库（enabled 保持
// 原值）并 redirect 回 ?saved=1，非法输入 400 落字段、回填输入、库
// 里保持旧值。规则内容的逐字段校验在 app/worker/auto-grab-rule-form
// （#1906）测过，这里只测路由契约。
// 夹具与 mock 见 app/test/worker-routes.ts（写法同 worker.me.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/worker.me.auto-grab";
import type { AutoGrabRule } from "../core/ports/worker-profile";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import { descriptionByLabel } from "../test/markup";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());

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
 * categoryIds / days 多值 append、其余单值 set。 */
function validForm(): FormData {
  const fd = new FormData();
  fd.append("categoryIds", "test-open");
  fd.set("areaMode", "serviceArea");
  fd.set("minPrice", "12.50");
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
  config: { dailyCap: number; minIntervalMinutes: number };
  serviceArea: { suburb: string; radiusKm: number } | null;
};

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
  it("没存过：下发默认值（Service Area、最低价格 0、周一至五 09:00–17:00、上限与间隔取平台参数）（验收标准 1）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.values).toEqual({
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
    expect(result.config).toMatchObject({
      dailyCap: 3,
      minIntervalMinutes: 60,
    });
    // Service Area 说明：suburb 与半径来自本人资料（种子是 Ōtāhuhu / 50）。
    expect(result.serviceArea).toEqual({ suburb: "Ōtāhuhu", radiusKm: 50 });
    expect(result.saved).toBe(false);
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
    // 资格集合带上 electrician，两个自建 Category 都可选。
    await workerRouteState.repo!.createWorkerCredential({
      id: crypto.randomUUID(),
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW 123456",
      photoRef: "photo-secret-ref",
      status: "verified",
      submittedAt: new Date("2026-12-01T08:00:00Z"),
      reviewedAt: new Date("2026-12-02T08:00:00Z"),
      expiresAt: new Date("2027-06-01T08:00:00Z"),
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
  it("合法表单：写库、redirect 回 ?saved=1、enabled 保持 false（没存过）（验收标准 1）", async () => {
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
      days: [1, 2],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: 2,
      minIntervalMinutes: 90,
      enabled: false,
    });
    // serviceArea 模式成功的 rule 不带 maxDistanceKm 键（与 PG 读回 NULL
    // 的形态一致，#1906 的约定）。
    expect(Object.keys(saved!)).not.toContain("maxDistanceKm");
  });

  it("enabled 保持库里原值：先存一条 enabled: true 的规则再保存，仍为 true（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-1", { enabled: true }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    const saved = await workerRouteState.repo!.getAutoGrabRule("worker-1");
    expect(saved!.enabled).toBe(true);
  });

  it("Worker A 保存只写 A 的规则：worker-2 的不变（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    await workerRouteState.repo!.saveAutoGrabRule(
      ruleFor("worker-2", { minPriceCents: 5000, dailyCap: 1 }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 表单里塞别人的 workerId 与 enabled：服务端只认会话里的 user.id，
    // enabled 保留库里原值（没存过为 false）。
    const fd = validForm();
    fd.set("workerId", "worker-2");
    fd.set("enabled", "true");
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
  /** 用真实 loader 数据渲染整页（可选覆盖 saved）。 */
  async function renderWithLoader(
    overrides: { saved?: boolean; lang?: string } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedCategories();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as Record<string, unknown>;
    return renderPage(Page, { ...data, ...overrides });
  }

  it("默认值：上限 3、间隔 60、周一至五勾选、Service Area 选中、无字段错误", async () => {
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
    expect(html).not.toContain('aria-invalid="true"');
    expect(html).not.toContain('role="status"');
  });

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

  it("zh-CN：Auto-Grab Rule 按 terms.ts 保留英文（标题与保存成功提示），不译成「自动抢单规则」（验收标准 3）", async () => {
    const html = await renderWithLoader({ saved: true, lang: "zh-CN" });
    expect(html).toContain("<h1");
    expect(html).toContain("Auto-Grab Rule 已保存。");
    expect(html).not.toContain("自动抢单规则");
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
        serviceArea: { suburb: "Ōtāhuhu", radiusKm: 50 },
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
      serviceArea: { suburb: "Ōtāhuhu", radiusKm: 50 },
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
});

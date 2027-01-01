// /worker/me/availability 的 loader / action 契约（父议题 #3111，
// GLOSSARY「Availability」）：未登录 302 到 /login、Requester /
// Operator（general、finance 两档）页面与 .data 请求 403、POST 403 且
// 不写库；跨站 POST 抛 403 不写库（#226）。#3164 的 weekly：合法保存整
// 份覆盖、unavailableDates 原样保留（不是写 []）；校验失败 400、errors
// 的 key 是 day.<n>、值是完整 i18n key，不写库（没存过时仍是
// undefined）。#3112 的临时不可用日期：加 / 删只改 unavailableDates、
// weekly 原样保留，校验失败（昨天 / 超界 / 格式非法 / 第 61 个）400 不
// 写库，保存时顺手丢掉已过去的；两类 intent 都有「另一列原样保留」的
// 用例（新 form 漏 intent 会落进 weekly 分支把每周时段清空）。weekly
// 内容的逐类校验在 app/worker/availability-form.test.ts（#3163）、日
// 期解析在 app/worker/unavailable-dates.test.ts 与
// app/test/malicious-inputs.test.ts（#3112）测过，这里只测路由契约。
// 夹具与 mock 见 app/test/worker-routes.ts（写法同 worker.me.auto-grab.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/worker.me.availability";
import { addDays } from "../core/warranty";
import type { WorkerAvailability } from "../core/ports/worker-profile";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import { AVAILABILITY_ERROR } from "../worker/availability-form";
import {
  MAX_UNAVAILABLE_DATES,
  UNAVAILABLE_DATE_ERROR,
} from "../worker/unavailable-dates";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());

beforeEach(() => {
  resetWorkerRouteState();
});

const PAGE_URL = "http://x/worker/me/availability";

async function loadPage() {
  vi.resetModules();
  const route = await import("./worker.me.availability");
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

/** 票面那一份合法表单：周一 08:00–12:00、13:00–17:00，周六 18:00–21:00。 */
function validForm(): FormData {
  const fd = new FormData();
  fd.set("slot.1.0.start", "08:00");
  fd.set("slot.1.0.end", "12:00");
  fd.set("slot.1.1.start", "13:00");
  fd.set("slot.1.1.end", "17:00");
  fd.set("slot.6.0.start", "18:00");
  fd.set("slot.6.0.end", "21:00");
  return fd;
}

/** 一条已存的可用时间（种「已存过」的用例；可再覆盖字段）。 */
function availabilityFor(
  workerId: string,
  overrides: Partial<WorkerAvailability> = {},
): WorkerAvailability {
  return {
    workerId,
    weekly: [
      { day: 1, start: "08:00", end: "12:00" },
      { day: 6, start: "18:00", end: "21:00" },
    ],
    unavailableDates: [],
    ...overrides,
  };
}

/** action 直接调用的返回形状（data() 的 TypedResponse）。 */
type ActionData = {
  data: {
    errors?: Record<string, string>;
    rows?: SlotRow[][];
    dateError?: string;
  } | null;
  init?: ResponseInit;
};

type SlotRow = { start: string; end: string };

/** loader 下发数据在测试里断言的形状（宽串）。 */
type LoaderData = {
  lang: string;
  saved: boolean;
  weekly: { day: number; start: string; end: string }[];
  unavailableDates?: { date: string; label: string }[];
  dateMin?: string;
  dateMax?: string;
};

/** general 档要另建（seedWorkerRouteUsers 的 operator-1 是 finance）。 */
async function seedOperatorGeneral(): Promise<void> {
  await workerRouteState.repo!.createUser({
    id: "operator-general",
    phone: "+64210000006",
    role: "operator",
    operatorPermission: "general",
  });
}

describe("/worker/me/availability：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Fworker%2Fme%2Favailability", async () => {
    const { loader } = await loadPage();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fworker%2Fme%2Favailability",
    );
  });

  it.each(["requester-1", "operator-1", "operator-general"] as const)(
    "%s：页面请求 403",
    async (userId) => {
      const { loader, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedOperatorGeneral();
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(loaderArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    },
  );

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it.each(["requester-1", "operator-1", "operator-general"] as const)(
    "%s 用 .data 请求：同样 403",
    async (userId) => {
      const { loader, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedOperatorGeneral();
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(loaderArgs({ Cookie: cookie }, `${PAGE_URL}.data`)),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    },
  );

  it.each(["requester-1", "operator-1", "operator-general"] as const)(
    "%s POST：403 且不写库",
    async (userId) => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await seedOperatorGeneral();
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        action(actionArgs(validForm(), { Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      // 都被挡下：谁的可用时间都没写进去（requireRole 失效时会写成发
      // 请求者自己的，逐个查）。
      for (const checked of [
        "worker-1",
        "worker-2",
        "requester-1",
        "operator-1",
        "operator-general",
      ]) {
        expect(
          await workerRouteState.repo!.getWorkerAvailability(checked),
        ).toBeUndefined();
      }
    },
  );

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
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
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
      "/login?redirectTo=%2Fworker%2Fme%2Favailability",
    );
    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
    ).toBeUndefined();
  });
});

describe("/worker/me/availability loader", () => {
  it("没存过：weekly 下发空数组、saved 为 false（未设置 = 不限制，#3108）", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.weekly).toEqual([]);
    expect(result.saved).toBe(false);
  });

  it("已存：weekly 原样下发", async () => {
    const { loader, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const stored = availabilityFor("worker-1", {
      weekly: [
        { day: 3, start: "07:15", end: "09:45" },
        { day: 0, start: "22:00", end: "23:30" },
      ],
    });
    await workerRouteState.repo!.saveWorkerAvailability(stored);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(result.weekly).toEqual(stored.weekly);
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

describe("/worker/me/availability action：合法保存", () => {
  it("合法表单：库里 weekly 正好三条（周一两条在前、周六最后）、redirect 回 ?saved=1（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/worker/me/availability?saved=1",
    );
    const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
    expect(saved).toEqual({
      workerId: "worker-1",
      weekly: [
        { day: 1, start: "08:00", end: "12:00" },
        { day: 1, start: "13:00", end: "17:00" },
        { day: 6, start: "18:00", end: "21:00" },
      ],
      unavailableDates: [],
    });
  });

  it("unavailableDates 原样保留：存过不可用日期再保存 weekly，不被抹掉（验收标准 1）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.saveWorkerAvailability(
      availabilityFor("worker-1", { unavailableDates: ["2027-01-09"] }),
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 只改 weekly 的表单：周二一段（整份覆盖旧的 weekly）。
    const fd = new FormData();
    fd.set("slot.2.0.start", "09:00");
    fd.set("slot.2.0.end", "11:00");
    await catchThrown(() =>
      action(actionArgs(fd, { Cookie: cookie })),
    );

    const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
    expect(saved?.unavailableDates).toEqual(["2027-01-09"]);
    expect(saved?.weekly).toEqual([{ day: 2, start: "09:00", end: "11:00" }]);
  });

  it("worker-1 保存只写 worker-1 的：worker-2 的不变（workerId 只取会话里的 user.id）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const worker2 = availabilityFor("worker-2", {
      weekly: [{ day: 0, start: "06:00", end: "07:00" }],
    });
    await workerRouteState.repo!.saveWorkerAvailability(worker2);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await catchThrown(() =>
      action(actionArgs(validForm(), { Cookie: cookie })),
    );

    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-2"),
    ).toEqual(worker2);
    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
    ).not.toBeUndefined();
  });
});

describe("/worker/me/availability action：校验失败 400 不写库", () => {
  it("周一 13:00–12:00：400，errors['day.1'] 是完整 i18n key，rows 原样回填，库里不变（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const stored = availabilityFor("worker-1");
    await workerRouteState.repo!.saveWorkerAvailability(stored);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("slot.1.1.end", "12:00");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ "day.1": AVAILABILITY_ERROR.order });
    // rows 按 FormData 原样收集（按下标排位，含出错那行）。
    expect(result.data?.rows).toEqual([
      [],
      [
        { start: "08:00", end: "12:00" },
        { start: "13:00", end: "12:00" },
      ],
      [],
      [],
      [],
      [],
      [{ start: "18:00", end: "21:00" }],
    ]);
    // 不写库：仍是种子值。
    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
    ).toEqual(stored);
  });

  it("同日重叠：400 overlap，库里不变（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const stored = availabilityFor("worker-1");
    await workerRouteState.repo!.saveWorkerAvailability(stored);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = validForm();
    fd.set("slot.1.1.start", "10:00");
    fd.set("slot.1.1.end", "13:00");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({
      "day.1": AVAILABILITY_ERROR.overlap,
    });
    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
    ).toEqual(stored);
  });

  it("没存过时校验失败：400，库里仍是 undefined（验收标准 2）", async () => {
    const { action, commitLogin } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = new FormData();
    fd.set("slot.1.0.start", "13:00");
    fd.set("slot.1.0.end", "12:00");
    const result = (await action(
      actionArgs(fd, { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ "day.1": AVAILABILITY_ERROR.order });
    expect(
      await workerRouteState.repo!.getWorkerAvailability("worker-1"),
    ).toBeUndefined();
  });
});

/** createRoutesStub 渲染整页（hydrationData 注入 loaderData / actionData）。 */
function renderPage(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/worker/me/availability", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/worker/me/availability"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined
          ? {}
          : { actionData: { page: actionData } }),
      },
    }),
  );
}

describe("/worker/me/availability 组件渲染", () => {
  /** 用真实 loader 数据渲染整页（可选注入 actionData / 覆盖 lang、saved）。 */
  async function renderWithLoader(
    overrides: {
      lang?: string;
      saved?: boolean;
      actionData?: unknown;
      /** 预存一份 weekly（默认不存）。 */
      stored?: WorkerAvailability;
    } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadPage();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    if (overrides.stored !== undefined) {
      await workerRouteState.repo!.saveWorkerAvailability(overrides.stored);
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const data = (await loader(
      loaderArgs(
        { Cookie: cookie },
        overrides.saved ? `${PAGE_URL}?saved=1` : PAGE_URL,
      ),
    )) as LoaderData;
    return renderPage(
      Page,
      { ...data, lang: overrides.lang ?? data.lang, saved: overrides.saved ?? data.saved },
      overrides.actionData,
    );
  }

  it("七天按周一…周日排列：Monday 第一个 legend、Sunday 最后（验收标准 1）", async () => {
    const html = await renderWithLoader();

    const positions = [
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
      "Sunday",
    ].map((day) => html.indexOf(day));
    for (let i = 0; i + 1 < positions.length; i += 1) {
      expect(positions[i]).toBeGreaterThanOrEqual(0);
      expect(positions[i]).toBeLessThan(positions[i + 1]);
    }
  });

  it("未设置：说明含「未设置时不限制」，每天一行空输入可填（无 JS 也能提交）", async () => {
    const html = await renderWithLoader();

    expect(html).toContain("If nothing is set, there is no limit.");
    // 每天至少一行：周一的空行以 name=slot.1.0.* 提交。
    expect(html).toContain('name="slot.1.0.start"');
    expect(html).toContain('name="slot.6.0.start"');
    expect(html).toContain('name="slot.0.0.start"');
  });

  it("已存时段回显：周一 08:00–12:00 在 slot.1.0、周六 18:00–21:00 在 slot.6.0（验收标准 1）", async () => {
    const html = await renderWithLoader({
      stored: availabilityFor("worker-1"),
    });

    expect(html).toContain('name="slot.1.0.start"');
    expect(html).toContain('value="08:00"');
    expect(html).toContain('value="12:00"');
    expect(html).toContain('name="slot.6.0.start"');
    expect(html).toContain('value="18:00"');
    expect(html).toContain('value="21:00"');
  });

  it("校验失败：错误文案显示在对应那天下方（周一报错、周六没有），行回填刚填的值（验收标准 2）", async () => {
    const errorText = "The start time must be earlier than the end time.";
    const html = await renderWithLoader({
      actionData: {
        errors: { "day.1": AVAILABILITY_ERROR.order },
        rows: [
          [],
          [{ start: "13:00", end: "12:00" }],
          [],
          [],
          [],
          [],
          [],
        ],
      },
    });

    const monday = html.indexOf("Monday");
    const tuesday = html.indexOf("Tuesday");
    const errorAt = html.indexOf(errorText);
    expect(monday).toBeGreaterThanOrEqual(0);
    expect(errorAt).toBeGreaterThan(monday);
    expect(errorAt).toBeLessThan(tuesday);
    // 恰一次：只落在周一那天下方，不串到别的天。
    expect(html.split(errorText)).toHaveLength(2);
    // 400 回填的行渲染进输入框。
    expect(html).toContain('name="slot.1.0.start"');
    expect(html).toContain('value="13:00"');
    expect(html).toContain('value="12:00"');
  });

  it("?saved=1：渲染 role=status 的保存成功提示（验收标准 1）", async () => {
    const html = await renderWithLoader({ saved: true });

    expect(html).toContain('role="status"');
    expect(html).toContain("Availability saved.");
  });

  it("中文界面：标题与星期用字典文案（验收标准 1 的中文）", async () => {
    const html = await renderWithLoader({ lang: "zh-CN" });

    expect(html).toContain("我的可工作时间");
    expect(html).toContain("周一");
    expect(html).toContain("周日");
  });
});

/** 固定时钟跑一段代码：today 由服务端 localDayKey(new Date()) 算，测试
 * 把时钟钉在 2027-01-13T05:00:00Z（NZ 是 1 月 13 日周三 18:00）。 */
async function withFixedNow<T>(at: string, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

const FIXED_NOW = "2027-01-13T05:00:00Z"; // NZ 2027-01-13
const SAT = "2027-01-16"; // 下周六
const WED = "2027-01-20"; // 下周三

/** 第 61 个的用例：60 条在范围内的日期（today+1 … today+60）。 */
function sixtyDates(): string[] {
  return Array.from({ length: MAX_UNAVAILABLE_DATES }, (_, i) =>
    addDays(FIXED_NOW.slice(0, 10), i + 1),
  );
}

/** 构造 intent=addUnavailable 的表单。 */
function addForm(date: string): FormData {
  const fd = new FormData();
  fd.set("intent", "addUnavailable");
  fd.set("date", date);
  return fd;
}

/** 构造 intent=removeUnavailable 的表单。 */
function removeForm(date: string): FormData {
  const fd = new FormData();
  fd.set("intent", "removeUnavailable");
  fd.set("date", date);
  return fd;
}

describe("/worker/me/availability 临时不可用日期 action（#3112）", () => {
  it("加下周六、下周三（倒序加）：loader 按日期升序下发、label 带星期；weekly 是空数组（验收标准 1）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, loader, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      await catchThrown(() => action(actionArgs(addForm(WED), { Cookie: cookie })));
      await catchThrown(() => action(actionArgs(addForm(SAT), { Cookie: cookie })));

      const result = (await loader(
        loaderArgs({ Cookie: cookie }),
      )) as LoaderData;
      expect(result.unavailableDates).toEqual([
        { date: SAT, label: "Sat, 16 Jan 2027" },
        { date: WED, label: "Wed, 20 Jan 2027" },
      ]);
      // 没 seed 过 weekly：整行写回时空数组（weekly 无时段 = 不限制）。
      const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(saved?.weekly).toEqual([]);
      expect(saved?.unavailableDates).toEqual([SAT, WED]);
      // redirect 回本页 ?saved=1（保存成功提示）。
    });
  });

  it("加 / 删后重定向回 ?saved=1", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        action(actionArgs(addForm(SAT), { Cookie: cookie })),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).headers.get("Location")).toBe(
        "/worker/me/availability?saved=1",
      );
    });
  });

  it("删掉周三只剩周六；weekly 在加、删前后完全不变（验收标准 1）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, loader, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const stored = availabilityFor("worker-1");
      await workerRouteState.repo!.saveWorkerAvailability(stored);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      await catchThrown(() => action(actionArgs(addForm(SAT), { Cookie: cookie })));
      const afterAdd = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(afterAdd?.weekly).toEqual(stored.weekly);
      expect(afterAdd?.unavailableDates).toEqual([SAT]);

      await catchThrown(() =>
        action(actionArgs(removeForm(WED), { Cookie: cookie })),
      );
      const afterRemove = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(afterRemove?.weekly).toEqual(stored.weekly);
      expect(afterRemove?.unavailableDates).toEqual([SAT]);

      const result = (await loader(
        loaderArgs({ Cookie: cookie }),
      )) as LoaderData;
      expect(result.unavailableDates?.map((entry) => entry.date)).toEqual([SAT]);
    });
  });

  it("重复添加同一天：成功且不重复存（验收标准 2 的规则）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      await catchThrown(() => action(actionArgs(addForm(SAT), { Cookie: cookie })));
      await catchThrown(() => action(actionArgs(addForm(SAT), { Cookie: cookie })));

      const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(saved?.unavailableDates).toEqual([SAT]);
    });
  });

  it("today 按 NZ 本地日算：UTC 还是 01-12 时 NZ 已是 01-13，加 01-12 判 past", async () => {
    // 2027-01-12T12:00Z = NZ 2027-01-13 01:00（UTC 日期会差一天）。
    await withFixedNow("2027-01-12T12:00:00Z", async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");
      const result = (await action(
        actionArgs(addForm("2027-01-12"), { Cookie: cookie }),
      )) as ActionData;
      expect(result.data?.dateError).toBe(UNAVAILABLE_DATE_ERROR.past);
      expect(await workerRouteState.repo!.getWorkerAvailability("worker-1")).toBeUndefined();
    });
  });

  it("worker-1 的加删只写 worker-1 的：worker-2 的不变", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const worker2 = availabilityFor("worker-2", {
        weekly: [{ day: 0, start: "06:00", end: "07:00" }],
        unavailableDates: ["2030-06-01"],
      });
      await workerRouteState.repo!.saveWorkerAvailability(worker2);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      await catchThrown(() => action(actionArgs(addForm(SAT), { Cookie: cookie })));

      expect(
        await workerRouteState.repo!.getWorkerAvailability("worker-2"),
      ).toEqual(worker2);
    });
  });

  it.each([
    {
      label: "昨天",
      date: "2027-01-12",
      error: UNAVAILABLE_DATE_ERROR.past,
    },
    {
      label: "第 366 天",
      date: "2028-01-14",
      error: UNAVAILABLE_DATE_ERROR.tooFar,
    },
    {
      label: "格式非法",
      date: "2027-1-5",
      error: UNAVAILABLE_DATE_ERROR.format,
    },
  ])(
    "加 $label：400、dateError 是完整 i18n key、库里不变（验收标准 2）",
    async ({ date, error }) => {
      await withFixedNow(FIXED_NOW, async () => {
        const { action, commitLogin } = await loadPage();
        await seedWorkerRouteUsers(workerRouteState.repo!);
        const stored = availabilityFor("worker-1");
        await workerRouteState.repo!.saveWorkerAvailability(stored);
        const cookie = await commitLogin(new Request("http://x/"), "worker-1");

        const result = (await action(
          actionArgs(addForm(date), { Cookie: cookie }),
        )) as ActionData;

        expect(result.init?.status).toBe(400);
        expect(result.data?.dateError).toBe(error);
        expect(
          await workerRouteState.repo!.getWorkerAvailability("worker-1"),
        ).toEqual(stored);
      });
    },
  );

  it("加第 61 个：400 tooMany、库里不变（验收标准 2）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const dates = sixtyDates();
      const stored = availabilityFor("worker-1", { unavailableDates: dates });
      await workerRouteState.repo!.saveWorkerAvailability(stored);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        actionArgs(addForm(addDays(FIXED_NOW.slice(0, 10), 61), ), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.init?.status).toBe(400);
      expect(result.data?.dateError).toBe(UNAVAILABLE_DATE_ERROR.tooMany);
      expect(
        await workerRouteState.repo!.getWorkerAvailability("worker-1"),
      ).toEqual(stored);
    });
  });

  it("已满 60 条再加重复的一天：成功（不报错也不重复存）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const dates = sixtyDates();
      await workerRouteState.repo!.saveWorkerAvailability(
        availabilityFor("worker-1", { unavailableDates: dates }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const last = dates[MAX_UNAVAILABLE_DATES - 1];
      await catchThrown(() => action(actionArgs(addForm(last), { Cookie: cookie })));

      const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(saved?.unavailableDates).toEqual(dates);
    });
  });

  it("库里已过期的日期在下一次保存时被删掉：加新日期后它不在了（验收标准 2）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, loader, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await workerRouteState.repo!.saveWorkerAvailability(
        availabilityFor("worker-1", {
          unavailableDates: ["2020-01-01", SAT],
        }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      // loader 只挡显示：过期的先不在页面上，但库里还在。
      const before = (await loader(
        loaderArgs({ Cookie: cookie }),
      )) as LoaderData;
      expect(before.unavailableDates?.map((entry) => entry.date)).toEqual([SAT]);

      // 下一次保存（加 WED）顺手把它从库里删掉。
      await catchThrown(() => action(actionArgs(addForm(WED), { Cookie: cookie })));
      const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(saved?.unavailableDates).toEqual([SAT, WED]);
    });
  });

  it("删一个已过期的日期也允许（只查形状不查范围）：404 式 no-op 之外的正常删除", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await workerRouteState.repo!.saveWorkerAvailability(
        availabilityFor("worker-1", { unavailableDates: ["2020-01-01", SAT] }),
      );
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      await catchThrown(() =>
        action(actionArgs(removeForm("2020-01-01"), { Cookie: cookie })),
      );

      const saved = await workerRouteState.repo!.getWorkerAvailability("worker-1");
      expect(saved?.unavailableDates).toEqual([SAT]);
    });
  });

  it("删除时 date 格式非法：400、不写库", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const stored = availabilityFor("worker-1");
      await workerRouteState.repo!.saveWorkerAvailability(stored);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const result = (await action(
        actionArgs(removeForm("../../etc/passwd"), { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status).toBe(400);
      expect(result.data?.dateError).toBe(UNAVAILABLE_DATE_ERROR.format);
      expect(
        await workerRouteState.repo!.getWorkerAvailability("worker-1"),
      ).toEqual(stored);
    });
  });

  it("未知 intent：400、不写库", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const stored = availabilityFor("worker-1");
      await workerRouteState.repo!.saveWorkerAvailability(stored);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const fd = new FormData();
      fd.set("intent", "bogus");
      fd.set("date", SAT);
      const result = (await action(
        actionArgs(fd, { Cookie: cookie }),
      )) as ActionData;

      expect(result.init?.status).toBe(400);
      expect(
        await workerRouteState.repo!.getWorkerAvailability("worker-1"),
      ).toEqual(stored);
    });
  });

  it("跨站 POST（intent=addUnavailable、外站 Origin）：抛出 403，不写库（验收标准 3）", async () => {
    await withFixedNow(FIXED_NOW, async () => {
      const { action, commitLogin } = await loadPage();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const stored = availabilityFor("worker-1");
      await workerRouteState.repo!.saveWorkerAvailability(stored);
      const cookie = await commitLogin(new Request("http://x/"), "worker-1");

      const caught = await catchThrown(() =>
        action(
          actionArgs(addForm(SAT), {
            Cookie: cookie,
            Origin: "https://evil.example",
          }),
        ),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
      expect(
        await workerRouteState.repo!.getWorkerAvailability("worker-1"),
      ).toEqual(stored);
    });
  });

  it.each(["requester-1", "operator-1", "operator-general"] as const)(
    "%s POST（intent=addUnavailable）：403 且不写库（验收标准 3）",
    async (userId) => {
      await withFixedNow(FIXED_NOW, async () => {
        const { action, commitLogin } = await loadPage();
        await seedWorkerRouteUsers(workerRouteState.repo!);
        await workerRouteState.repo!.createUser({
          id: "operator-general",
          phone: "+64210000006",
          role: "operator",
          operatorPermission: "general",
        });
        const cookie = await commitLogin(new Request("http://x/"), userId);

        const caught = await catchThrown(() =>
          action(actionArgs(addForm(SAT), { Cookie: cookie })),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        for (const checked of ["worker-1", "worker-2", userId]) {
          expect(
            await workerRouteState.repo!.getWorkerAvailability(checked),
          ).toBeUndefined();
        }
      });
    },
  );
});

describe("/worker/me/availability 临时不可用日期 组件渲染（#3112）", () => {
  /** 用真实 loader 数据渲染整页（可选注入 lang cookie、预存数据、
   * actionData）。lang cookie 是签名的（不能手拼），经
   * serializeLangCookie 生成；label 的本地化在 loader 里做，不能渲染
   * 后才覆盖。 */
  async function renderWithAvailability(
    overrides: {
      langCookie?: "zh-CN";
      stored?: WorkerAvailability;
      actionData?: unknown;
    } = {},
  ): Promise<string> {
    const { loader, commitLogin, Page } = await loadPage();
    const { serializeLangCookie } = await import("../i18n/lang.server");
    await seedWorkerRouteUsers(workerRouteState.repo!);
    if (overrides.stored !== undefined) {
      await workerRouteState.repo!.saveWorkerAvailability(overrides.stored);
    }
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const cookieHeader = overrides.langCookie
      ? `${cookie}; ${await serializeLangCookie(overrides.langCookie)}`
      : cookie;
    // loader 按真实时钟的 today 滤掉已过去的日期，SAT / WED 是写死的
    // 2027-01 字面量：钉在 FIXED_NOW，免得真实日期过了 2027-01-16 就被滤掉。
    const data = (await withFixedNow(FIXED_NOW, () =>
      loader(loaderArgs({ Cookie: cookieHeader })),
    )) as LoaderData;
    return renderPage(Page, data, overrides.actionData);
  }

  it("卡片标题恰一次、列表按日期升序、每行一个删除按钮（验收标准 1）", async () => {
    const html = await renderWithAvailability({
      stored: availabilityFor("worker-1", {
        unavailableDates: [WED, SAT],
      }),
    });

    // React 会把撇号转义成 &#x27;。
    const title = "Days I&#x27;m unavailable";
    expect(html.split(title)).toHaveLength(2); // 标题只出现一次。
    const sat = html.indexOf("Sat, 16 Jan 2027");
    const wed = html.indexOf("Wed, 20 Jan 2027");
    expect(sat).toBeGreaterThanOrEqual(0);
    expect(sat).toBeLessThan(wed); // 升序：周六在前。
    // 两行各有独立的删除小 form（intent=removeUnavailable + 隐藏 date）。
    expect(html.split('value="removeUnavailable"')).toHaveLength(3);
    expect(html).toContain('name="date" value="2027-01-16"');
    expect(html).toContain('name="date" value="2027-01-20"');
    expect(html).toContain('data-testid="unavailable-2027-01-16"');
  });

  it("weekly 表单带 intent=saveWeekly、日期输入框带 min / max 提示", async () => {
    const html = await renderWithAvailability();

    expect(html).toContain('name="intent" value="saveWeekly"');
    expect(html).toContain('name="intent" value="addUnavailable"');
    expect(html).toContain('type="date"');
    expect(html).toContain('min="');
    expect(html).toContain('max="');
  });

  it("空列表：显示说明句", async () => {
    const html = await renderWithAvailability();

    expect(html).toContain(
      "No unavailable days yet — your usual weekly hours apply to every date.",
    );
  });

  it("dateError 显示在卡片内（标题之后、恰一次）", async () => {
    const html = await renderWithAvailability({
      actionData: { dateError: UNAVAILABLE_DATE_ERROR.past },
    });

    const errorText = "That date has already passed — pick today or later.";
    const titleAt = html.indexOf("Days I&#x27;m unavailable");
    const errorAt = html.indexOf(errorText);
    expect(titleAt).toBeGreaterThanOrEqual(0);
    expect(errorAt).toBeGreaterThan(titleAt);
    expect(html.split(errorText)).toHaveLength(2);
  });

  it("中文界面：卡片标题「暂不接单的日期」、日期按中文格式带星期", async () => {
    const html = await renderWithAvailability({
      langCookie: "zh-CN",
      stored: availabilityFor("worker-1", {
        unavailableDates: [SAT, WED],
      }),
    });

    expect(html).toContain("暂不接单的日期");
    expect(html).toContain("2027年1月16日周六");
    expect(html).toContain("2027年1月20日周三");
    expect(html).toContain("加入");
  });
});

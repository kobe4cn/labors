// /operator/categories/new 的 loader / action 契约（#364）：新增
// Category。general / finance Operator 都能提交，302 回列表且
// createCategory 建出 active: true、sortOrder 排最后、names 只含填了
// 语言的行；新建的类目马上能被 publishJob 选中发布（Core 读同一张表），
// 发布页 loader 下发填写的名称而不是 key。未登录 302 到登录页、Worker /
// Requester 403（页面与 .data 请求都挡，#339）、跨站 POST 403；重复 id
// 400 且不覆盖已有行（createCategory 只插入）；非法字段 400、错误落在
// 对应字段、不建任何行（含非法 evidenceType——应用层先挡，不落 CHECK
// 约束的 23514）。Service Fee 费率字段只有财务能提交（#3480 照编辑页
// #3045 收紧：普通运营带任何费率键一律 403、不建行——#2937 的「整体
// 忽略」作废），普通运营的合法提交不带费率键（newFormWithoutFee）。
// id / 名称的恶意输入矩阵在 app/operator/new-category-form.test.ts，
// 这里只测路由接线。mock 写法照 app/routes/operator.categories.$categoryId.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.categories.new";
import type { Route as RequesterRoute } from "./+types/requester.jobs.new";
import { InMemoryAuditLog } from "../core/audit-log";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import { createMarketplace } from "../core/marketplace";
import { serializeLangCookie } from "../i18n/lang.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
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

// 审计走内存实现（写法照 operator.credential-types.test.ts）：换掉 PG
// 单例，不连库。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(NOW_MS + state.tick++ * 1000),
      })),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.categories.new");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/categories/new",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

// body 收宽到 BodyInit：除了表单，还要能发畸形请求体的原始字节（#326）。
function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  // .data POST 与页面 POST 走同一个 action（#2545 / #339 门禁用例）。
  url = "http://x/operator/categories/new",
): Route.ActionArgs {
  return {
    request: new Request(url, {
      method: "post",
      body,
      headers: { Origin: "http://x", ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 一份全部合法的新增表单：id、两种名称、八个参数字段 + 财务的费率单选。 */
function newForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set("id", "test-hvac");
  form.set("name.en", "Garden care");
  form.set("name.zh-CN", "园艺");
  form.set("callOutFee", "90");
  form.set("minPhotos", "3");
  form.set("priceGuideMin", "50");
  form.set("priceGuideMax", "100");
  form.set("warrantyDays", "30");
  form.set("feeMode", "custom");
  form.set("feePercent", "5.25");
  form.set("feeFixed", "0.50");
  form.set("evidenceType", "before-after");
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/**
 * 不带费率键的新增表单（#3480）：普通运营的页面本来就不渲染费率输入框，
 * 合法提交不带 feeMode / feePercent / feeFixed——带上就是伪造提交，action
 * 403（#3480）。overrides 在删键之后应用，伪造用例可以借此只带一个费率
 * 键；财务用例要设完整费率时用 newForm 自己加。
 */
function newFormWithoutFee(overrides: Record<string, string> = {}): FormData {
  const form = newForm();
  form.delete("feeMode");
  form.delete("feePercent");
  form.delete("feeFixed");
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/** 建 Operator 并登录，返回会话 cookie。 */
async function loginOperator(
  commitLogin: (request: Request, userId: string) => Promise<string>,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id: "operator-test",
    phone: "+64210000005",
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  return commitLogin(new Request("http://x/"), "operator-test");
}

/** loader / action 抛出的重定向 / 403 / 404 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

beforeEach(() => {
  state.tick = 0;
  state.repo = new InMemoryRepository();
  // 直接建 InMemoryAuditLog（写法照 operator.credential-types.test.ts）：
  // 单例不能等 getServerAuditLog 首次调用才创建，mock 里的 ??= 与这里
  // 共用同一份。
  state.audit = new InMemoryAuditLog({
    now: () => new Date(Date.parse("2026-12-27T05:00:00Z") + state.tick++ * 1000),
  });
});

/**
 * 用路由同一个 InMemory repo 建 marketplace（照编辑页测试）：创建走真实
 * action 写库，publishJob 走真实 Core 读库，断言「新建的类目马上能发布」。
 */
function marketplaceFor(repo: InMemoryRepository) {
  return withInstantPayment(createMarketplace({
    clock: new FakeClock(new Date("2026-12-08T08:00:00.000Z")),
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules: [],
  }));
}

describe("/operator/categories/new action：合法提交", () => {
  // 费率按权限分叉（#2937 / #3480）：财务按 feeMode=custom 用表单费率
  // （无跟随标记）；普通运营不带费率键（页面本来就不渲染），新建的一律
  // 跟随全局、费率用全局当前值占位（InMemory 无排期 → DEFAULT_FEE_RATES
  // 500/0）。
  it.each([
    {
      label: "普通运营（general）",
      permission: "general" as const,
      form: newFormWithoutFee(),
      expected: {
        feeFollowsGlobal: true,
        serviceFeeRate: { bps: 500, fixed: 0 },
      },
    },
    {
      label: "财务（finance）",
      permission: "finance" as const,
      form: newForm(),
      expected: {
        serviceFeeRate: { bps: 525, fixed: 50 },
      },
    },
  ])(
    "$label 提交：302 回列表，新行 active: true、sortOrder 排最后、names 只含填了的语言",
    async ({ permission, form, expected }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, permission);
      const before = await state.repo!.listCategories();
      const maxSortOrder = Math.max(...before.map((c) => c.sortOrder));

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/operator/categories");
      expect(await state.repo!.getCategory("test-hvac")).toEqual({
        id: "test-hvac",
        sortOrder: maxSortOrder + 1,
        active: true,
        names: { en: "Garden care", "zh-CN": "园艺" },
        callOutFee: 9000,
        minPhotos: 3,
        priceGuide: { min: 5000, max: 10000 },
        warrantyDays: 30,
        evidenceType: "before-after",
        // 表单还没有这个入口（#2545 接上），新建落默认 30（#2544）。
        noShowGraceMinutes: 30,
        ...expected,
      });
    },
  );

  it("只填一种语言：names 只含该语言，同样 302", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const form = newFormWithoutFee({ "name.en": "" });

    const response = (await route.action(actionArgs(form, { Cookie: cookie }))) as Response;

    expect(response.status).toBe(302);
    expect(await state.repo!.getCategory("test-hvac")).toMatchObject({
      names: { "zh-CN": "园艺" },
    });
  });

  // 财务按表单费率建（feeMode=custom）：快照是表单参数（#2937 后普通
  // 运营建的费率是全局占位，见下面 Service Fee describe 的读回用例）。
  it("财务新建后用该 Category 调 publishJob：发布成功，快照是表单参数", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const marketplace = marketplaceFor(state.repo!);

    const response = (await route.action(
      actionArgs(newForm(), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Trim the hedge.", lang: "en" },
      price: 12000,
      categoryId: "test-hvac",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00Z"),
        end: new Date("2026-12-09T12:00:00Z"),
      },
    });
    expect(job.category).toMatchObject({
      categoryId: "test-hvac",
      callOutFee: 9000,
      minPhotos: 3,
      warrantyDays: 30,
      serviceFeeRate: { bps: 525, fixed: 50 },
      evidenceType: "before-after",
    });
    expect((await state.repo!.listJobs()).length).toBe(1);
  });

  // 财务新建（feeMode=custom）：名称断言与费率无关，但这里顺带断言表单
  // 费率原样下发（#2937 后普通运营建的行是全局占位费率，不走这里）。
  it("发布页 loader 下发新 Category 的名称：是填写的名称，不是 key（#362 取名顺序）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const response = (await route.action(
      actionArgs(newForm(), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    // 同一个 mock repo：requester.jobs.new 的 loader 读到的就是新建的行。
    vi.resetModules();
    const requesterRoute = await import("./requester.jobs.new");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requesterCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    // loader 的参数类型带着各自路由的 loaderData，不能复用上面的
    // loaderArgs（operator 路由的 LoaderArgs 塞不进 requester 的）。
    const requesterLoaderArgs = (
      headers: Record<string, string> = {},
    ): RequesterRoute.LoaderArgs =>
      ({
        request: new Request("http://x/requester/jobs/new", { headers }),
        context: {},
      }) as RequesterRoute.LoaderArgs;

    const data = await requesterRoute.loader(
      requesterLoaderArgs({ Cookie: requesterCookie }),
    );
    const created = data.categories.find((c) => c.id === "test-hvac");
    expect(created).toMatchObject({
      id: "test-hvac",
      name: "Garden care",
      serviceFeeRate: { bps: 525, fixed: 50 },
    });

    // zh-CN 界面取 names 的中文名，同样不是 key。
    const zh = await requesterRoute.loader(
      requesterLoaderArgs({
        Cookie: `${requesterCookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );
    expect(zh.categories.find((c) => c.id === "test-hvac")!.name).toBe("园艺");
  });
});

describe("/operator/categories/new action：重复 id", () => {
  it("用已有 id（plumbing）提交：400，错误落在 id = duplicate，原行不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const result = (await route.action(
      actionArgs(newFormWithoutFee({ id: "plumbing" }), { Cookie: cookie }),
    )) as {
      data: { errors: { id?: string }; values: { id?: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.id).toBe("duplicate");
    expect(result.data.values.id).toBe("plumbing");
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });
});

/**
 * Service Fee 只许财务设（#2937，ADR 0033 第 7 条，照编辑页 #2935）：
 * 普通运营（含未设权限的 Operator）提交带任何费率字段（含 feeMode=off）
 * 一律 403、不建行（#3480，取代「整体忽略、302」）；不带费率键的合法
 * 提交照常新建、一律跟随全局、费率用全局当前值占位；财务按 feeMode 三档
 * 单选写入（global / custom / off，off 存单独设置 0/0 不带跟随标记，
 * #3426 方案 A）。
 */
describe("/operator/categories/new action：Service Fee 只许财务设（#2937 / #3480）", () => {
  it("普通运营带 feeMode=custom + 越界费率提交：403，不建任何行（检查在解析之前，#3480）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.listCategories();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          newForm({ feeMode: "custom", feePercent: "999", feeFixed: "-1" }),
          { Cookie: cookie },
        ),
      ),
    );

    // 403、什么都不建：越界费率不落 400（检查在解析之前），其余合法参数
    // 也不保存——去掉路由的 hasAnyFeeField 检查，本用例会按旧口径 302
    // 并建出跟随全局的行，变红。
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
    expect((await state.repo!.listCategories()).map((c) => c.id)).toEqual(
      before.map((c) => c.id),
    );
  });

  it("没有 operatorPermission 的 Operator 不带费率键提交：302，新建跟随全局（页面本来就不渲染费率输入框）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin);

    const response = (await route.action(
      actionArgs(newFormWithoutFee(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved?.id).toBe("test-hvac");
    expect(saved?.feeFollowsGlobal).toBe(true);
    expect(saved?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
  });

  it("财务选「单独设置 6% + $0」：302，读回单独设置（无 feeFollowsGlobal、费率 600/0）（验收 2）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        newForm({ feeMode: "custom", feePercent: "6", feeFixed: "0" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved?.feeFollowsGlobal).not.toBe(true);
    expect(saved?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
    expect(saved?.callOutFee).toBe(9000);
  });

  it("财务选「跟随全局」（不带费率输入框）：302，读回跟随全局、费率 500/0（验收 2）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    // 页面 global 模式根本不渲染两个输入框：删掉字段模拟真实提交。
    const form = newForm({ feeMode: "global" });
    form.delete("feePercent");
    form.delete("feeFixed");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    // 先确认行真的建出来了：不建行时 feeFollowsGlobal / serviceFeeRate
    // 读回 undefined，单看会假通过。
    expect(saved?.id).toBe("test-hvac");
    expect(saved?.feeFollowsGlobal).toBe(true);
    expect(saved?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
  });

  // 「不收」三档（#3426 / #3480）：存储沿用单独设置 0/0 不带跟随标记，
  // off 不读费率输入框（塞脏值也不校验），读回对象上没有 feeFollowsGlobal 键。
  it("财务选「不收」：302，读回 0/0 且无 feeFollowsGlobal 键；费率输入框塞脏值也不校验（off 不读）（验收 2）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        newForm({ feeMode: "off", feePercent: "abc", feeFixed: "-1" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved).not.toHaveProperty("feeFollowsGlobal");
    expect(saved?.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });
  });

  it("财务新建「不收」类目后用该 Category 调 publishJob：快照费率 0/0，平台服务费 NZ$0.00（验收 2）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const marketplace = marketplaceFor(state.repo!);

    const response = (await route.action(
      actionArgs(newForm({ feeMode: "off" }), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Trim the hedge.", lang: "en" },
      price: 12000,
      categoryId: "test-hvac",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00Z"),
        end: new Date("2026-12-09T12:00:00Z"),
      },
    });
    // 0/0 费率：快照原样带出，平台服务费为 0（不收，#3426 存储口径）。
    expect(job.category).toMatchObject({
      categoryId: "test-hvac",
      serviceFeeRate: { bps: 0, fixed: 0 },
    });
  });

  it("财务缺 feeMode（旧表单 / 手搓请求）：400 错误落在 feeMode，不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const form = newForm();
    form.delete("feeMode");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as {
      data: { errors: Record<string, string> };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.feeMode).toBe("invalid");
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });
});

/**
 * 全局费率排过新值后（#2937 review）：占位费率必须是「全局当前值」，
 * 不是 DEFAULT_FEE_RATES 的 500/0（publishJob 的快照读的就是这一列）。
 * 默认空排期下当前值恰好等于 500/0，测试分不出两者，所以这里先追加一条
 * 已生效的 450/25，再追加一条未来才生效的 480/40，确认取的不是待生效值。
 */
describe("/operator/categories/new：全局费率排过新值时用全局当前 Service Fee（#2937）", () => {
  const CURRENT_SERVICE_FEE = { bps: 450, fixed: 25 };

  beforeEach(async () => {
    const past = new Date("2026-01-01T00:00:00.000Z");
    await state.repo!.appendFeeRateSchedule({
      effectiveFrom: past,
      rates: {
        serviceFee: CURRENT_SERVICE_FEE,
        paymentFee: { bps: 290, fixed: 30 },
      },
      createdAt: past,
    });
    await state.repo!.appendFeeRateSchedule({
      effectiveFrom: new Date("2099-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { bps: 480, fixed: 40 },
        paymentFee: { bps: 290, fixed: 30 },
      },
      createdAt: past,
    });
  });

  it("普通运营不带费率键新建：读回跟随全局、费率是全局当前 450/25", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(newFormWithoutFee(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved?.id).toBe("test-hvac");
    expect(saved?.feeFollowsGlobal).toBe(true);
    expect(saved?.serviceFeeRate).toEqual(CURRENT_SERVICE_FEE);
  });

  it("财务选「跟随全局」新建：读回跟随全局、费率是全局当前 450/25", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const form = newForm({ feeMode: "global" });
    form.delete("feePercent");
    form.delete("feeFixed");

    const response = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved?.id).toBe("test-hvac");
    expect(saved?.feeFollowsGlobal).toBe(true);
    expect(saved?.serviceFeeRate).toEqual(CURRENT_SERVICE_FEE);
  });

  it("loader 下发的 globalServiceFee 是全局当前 450/25（不是待生效值）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.globalServiceFee).toEqual(CURRENT_SERVICE_FEE);
  });
});

describe("/operator/categories/new action：门禁", () => {
  it("Worker 登录：403，不建任何行", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(newForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(newForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("跨站 POST：403，且不产生任何副作用（不建行）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(newForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    // throw 的是裸 Response（不是 data()），直接读 .status。
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });
});

/**
 * 普通运营带任何费率字段一律 403、不建任何行（#3480，照编辑页 #3045）：
 * 检查在解析之前，值是什么（越界、脏值、合法值）都算——六个键逐个测、
 * 全部一起测；.data POST 与页面 POST 走同一个 action，两种请求都测。
 * 权限列为空值和脏值（大小写不同、带空格、未知值）都按最小权限（普通
 * 运营）处理，同样 403（造脏值 as never 绕类型即可，InMemory 只拦非
 * Operator 带权限）。
 */
describe("/operator/categories/new action：非财务带费率字段 403（#3480）", () => {
  const FEE_FIELD_NAMES = [
    "feeMode",
    "feePercent",
    "feeFixed",
    "paymentFeeMode",
    "paymentFeePercent",
    "paymentFeeFixed",
  ] as const;

  /** 断言 403 且库里没有任何新行（合法参数也不保存）。 */
  async function expectForbiddenAndNoRow(
    caught: unknown,
    before: Array<{ id: string }>,
  ) {
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
    expect((await state.repo!.listCategories()).map((c) => c.id)).toEqual(
      before.map((c) => c.id),
    );
  }

  it.each(FEE_FIELD_NAMES.map((name) => ({ name })))(
    "普通运营提交带 $name：403，不建任何行",
    async ({ name }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const before = await state.repo!.listCategories();

      // 值给 "999"：检查用 form.has，在解析之前，值是什么都算。
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(newFormWithoutFee({ [name]: "999" }), { Cookie: cookie }),
        ),
      );

      await expectForbiddenAndNoRow(caught, before);
    },
  );

  it("普通运营带全部六个费率键：403，不建任何行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.listCategories();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          newFormWithoutFee({
            feeMode: "off",
            feePercent: "5",
            feeFixed: "0.30",
            paymentFeeMode: "custom",
            paymentFeePercent: "3",
            paymentFeeFixed: "0.50",
          }),
          { Cookie: cookie },
        ),
      ),
    );

    await expectForbiddenAndNoRow(caught, before);
  });

  it("普通运营提交 feeMode=off：403，不建任何行（不能借「不收」设费率，验收 2）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.listCategories();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(newForm({ feeMode: "off" }), { Cookie: cookie }),
      ),
    );

    await expectForbiddenAndNoRow(caught, before);
  });

  it("普通运营用 .data POST 带 feeMode=off：同样 403，不建任何行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.listCategories();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          newForm({ feeMode: "off" }),
          { Cookie: cookie },
          "http://x/operator/categories/new.data",
        ),
      ),
    );

    await expectForbiddenAndNoRow(caught, before);
  });

  it.each([
    ["空（未设权限）", undefined],
    ["大小写不同（Finance）", "Finance"],
    ["带空格（ finance ）", " finance "],
    ["未知值（admin）", "admin"],
  ] as const)(
    "Operator 权限列为$label：提交 feeMode=off 按最小权限 403，不建任何行",
    async (_label, permission) => {
      const { route, commitLogin } = await loadRoute();
      // 库里写不进脏值（createUser 按白名单校验），脏值只能出现在读回：
      // 照 operator.audit-log.test.ts 的写法 spy getUser 注入，未设权限的
      // 用例不注入（默认无键）。
      await state.repo!.createUser({
        id: "operator-test",
        phone: "+64210000005",
        role: "operator",
      });
      if (permission !== undefined) {
        const repo = state.repo!;
        const getUser = repo.getUser.bind(repo);
        vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
          const user = await getUser(id);
          return user === undefined
            ? user
            : { ...user, operatorPermission: permission as never };
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), "operator-test");
      const before = await state.repo!.listCategories();

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(newForm({ feeMode: "off" }), { Cookie: cookie }),
        ),
      );

      await expectForbiddenAndNoRow(caught, before);
    },
  );
});

describe("/operator/categories/new action：非法输入", () => {
  // 普通运营的合法提交不带费率键（#3480）：表单用 newFormWithoutFee。
  it("非法 evidenceType：400，错误落在 evidenceType，不建行（不落 CHECK 约束 23514）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(
        newFormWithoutFee({ evidenceType: "sinister-photo" }),
        { Cookie: cookie },
      ),
    )) as {
      data: { errors: { evidenceType?: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.evidenceType).toBe("invalid");
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });

  it("负数金额：400，错误落在 callOutFee，输入原样回填，不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newFormWithoutFee({ callOutFee: "-5" }), { Cookie: cookie }),
    )) as {
      data: {
        errors: { callOutFee?: string };
        values: { callOutFee?: string };
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.callOutFee).toBe("invalid");
    expect(result.data.values.callOutFee).toBe("-5");
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });

  it("非法 id（大写）：400，错误落在 id = invalid，不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newFormWithoutFee({ id: "Plumbing" }), { Cookie: cookie }),
    )) as {
      data: { errors: { id?: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.id).toBe("invalid");
    expect(await state.repo!.getCategory("Plumbing")).toBeUndefined();
  });
});

describe("/operator/categories/new action：畸形请求体（#326）", () => {
  it("Content-Type: application/json：400（不是 500），不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs('{"id":"test-hvac"}', {
          Cookie: cookie,
          "Content-Type": "application/json",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });
});

describe("/operator/categories/new loader", () => {
  it("Operator：返回界面语言", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.lang).toBe("en");
    // 费率区块（#2937）：普通运营按只读渲染，全局费率当前值下发
    // （InMemory 无排期 → DEFAULT_FEE_RATES 500/0）。
    expect(data.isFinance).toBe(false);
    expect(data.globalServiceFee).toEqual({ bps: 500, fixed: 0 });
  });

  it("finance Operator：同样放行（维护 Category 不区分权限），下发 isFinance", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const data = await route.loader(
      loaderArgs({
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );

    expect(data.lang).toBe("zh-CN");
    expect(data.isFinance).toBe(true);
    expect(data.globalServiceFee).toEqual({ bps: 500, fixed: 0 });
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcategories%2Fnew", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories%2Fnew",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs(
            { Cookie: cookie },
            "http://x/operator/categories/new.data",
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

/**
 * 财务的费率校验与 400 回显（#2937 审核补测）：脏值 / 越界 / 非数字落在
 * 对应字段；任何 400 都不原样回显没读过、没校验过的费率字段（照编辑页
 * #2943 的做法）。
 */
describe("/operator/categories/new action：费率校验与 400 回显（#2937）", () => {
  type Result400 = {
    data: { errors: Record<string, string>; values: Record<string, string> };
    init: ResponseInit;
  };

  async function submit(
    permission: "general" | "finance" | undefined,
    form: FormData,
  ): Promise<Result400> {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, permission);
    return (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Result400;
  }

  it.each([
    ["feeMode 脏值", { feeMode: "CUSTOM" }, "feeMode", "invalid"],
    ["比例超过上限", { feePercent: "30.01" }, "feePercent", "outOfRange"],
    ["比例非数字", { feePercent: "abc" }, "feePercent", "invalid"],
    ["固定额非数字", { feeFixed: "1e3" }, "feeFixed", "invalid"],
  ] as const)("财务 %s：400，错误落在 %s，不建行", async (_label, overrides, field, code) => {
    const result = await submit("finance", newForm(overrides));

    expect(result.init.status).toBe(400);
    expect(result.data.errors[field]).toBe(code);
    expect(await state.repo!.getCategory("test-hvac")).toBeUndefined();
  });

  it("财务 feeMode 脏值且其他字段非法：400，费率原文不回显", async () => {
    const result = await submit(
      "finance",
      newForm({ feeMode: "CUSTOM", feePercent: "<x>", feeFixed: "<y>", callOutFee: "-5" }),
    );

    expect(result.init.status).toBe(400);
    expect(result.data.values.feePercent).toBe("");
    expect(result.data.values.feeFixed).toBe("");
  });

  it("财务选「跟随全局」而 id 非法：400，残留费率输入不回显", async () => {
    const result = await submit(
      "finance",
      newForm({ id: "Bad Id", feeMode: "global", feePercent: "<x>", feeFixed: "<y>" }),
    );

    expect(result.init.status).toBe(400);
    expect(result.data.errors.id).toBe("invalid");
    expect(result.data.values.feeMode).toBe("global");
    expect(result.data.values.feePercent).toBe("");
    expect(result.data.values.feeFixed).toBe("");
  });

  it("财务选「跟随全局」而参数非法：400，残留费率输入不回显", async () => {
    const result = await submit(
      "finance",
      newForm({ feeMode: "global", feePercent: "<x>", feeFixed: "<y>", callOutFee: "-5" }),
    );

    expect(result.init.status).toBe(400);
    expect(result.data.errors.callOutFee).toBe("invalid");
    expect(result.data.values.feePercent).toBe("");
    expect(result.data.values.feeFixed).toBe("");
  });

  // 普通运营的合法提交不带费率键（带键已被路由 403，#3480）：400 回显
  // 里费率字段与 feeMode 自然是空串（未读未校验，照 #2935 不回显原文）。
  it.each([["general"], [undefined]] as const)(
    "普通运营（permission=%s）id 非法 / 参数非法：400，费率字段与 feeMode 都不回显",
    async (permission) => {
      for (const overrides of [{ id: "Bad Id" }, { callOutFee: "-5" }] as Record<string, string>[]) {
        state.repo = new InMemoryRepository();
        const result = await submit(
          permission,
          newFormWithoutFee(overrides),
        );

        expect(result.init.status).toBe(400);
        expect(result.data.values.feeMode).toBe("");
        expect(result.data.values.feePercent).toBe("");
        expect(result.data.values.feeFixed).toBe("");
      }
    },
  );

  it("财务 custom 而其他字段非法：400，已校验的费率原样回填", async () => {
    const result = await submit("finance", newForm({ callOutFee: "-5" }));

    expect(result.init.status).toBe(400);
    expect(result.data.values.feePercent).toBe("5.25");
    expect(result.data.values.feeFixed).toBe("0.50");
  });
});

// 审计（#3103，ADR 0027）：成功与写库同一事务（内存实现只保留成功后
// 追加的顺序语义）；审计只记对象 id，不复制配置数值。
describe("/operator/categories/new action：审计（#3103）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("新建成功：恰好一条 category.create，整条字段与票面一致，不含配置数值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(newFormWithoutFee(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].action).toBe("category.create");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "category", id: "test-hvac" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("校验失败（400）：审计 0 条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newFormWithoutFee({ callOutFee: "-5" }), { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });

  it("重复 id：400，不写审计（已有行没动，不算配置变更）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(newForm(), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    // 已有的 test-hvac 再建一次：createCategory 返回 duplicate-id，落
    // 回表单 400，不写审计。
    const result = (await route.action(
      actionArgs(newForm(), { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    // 只有第一次成功的写入留了审计：第二次（400）不追加。
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("category.create");
    expect(rows[0].object).toEqual({ type: "category", id: "test-hvac" });
  });
});

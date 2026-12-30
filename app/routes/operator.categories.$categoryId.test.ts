// /operator/categories/:categoryId 的 loader / action 契约（#180）：编辑
// Category 参数。general / finance Operator 都能保存，302 回列表且
// getCategory 读回新值；费率只有财务能改（#2935，ADR 0033 第 7 条；
// #3045 起支付手续费同规则且收紧）：财务按 feeMode / paymentFeeMode
// 单选写，非财务提交带任何费率字段一律 403、什么都不写；
// 保存前已有 Job 的 category 快照不变（快照由发布
// 时写入，之后参数怎么改都不影响）；未登录 302 到登录页、Worker /
// Requester 403（页面与 .data 请求都挡，#339）、跨站 POST
// 403、不存在的 id 404 且不写库；非法参数 400、错误落在对应字段、库里
// 不变（含非法 evidenceType——应用层先挡，不落到 CHECK 约束的 23514，
// #180 评论）。恶意输入矩阵在 app/operator/category-form.test.ts，这里
// 只测路由接线。mock 写法照 app/routes/operator.categories.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.categories.$categoryId";
import { InMemoryAuditLog } from "../core/audit-log";
import { snapshotOf } from "../core/category";
import { DEFAULT_FEE_RATES } from "../core/fee-rates";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import {
  createMarketplace,
  PublishJobRejectedError,
} from "../core/marketplace";
import { serializeLangCookie } from "../i18n/lang.server";
import { countingProxy } from "../test/counting-proxy";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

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
  const route = await import("./operator.categories.$categoryId");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  categoryId: string,
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），params 不变。
  url = `http://x/operator/categories/${categoryId}`,
): Route.LoaderArgs {
  return {
    request: new Request(url, {
      headers,
    }),
    params: { categoryId },
    context: {},
  } as Route.LoaderArgs;
}

// body 收宽到 BodyInit：除了表单，还要能发畸形请求体的原始字节（#326）。
function actionArgs(
  categoryId: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  // 保存表单的 .data POST 同样走本 action（#2545 门禁用例）。
  url = `http://x/operator/categories/${categoryId}`,
): Route.ActionArgs {
  return {
    request: new Request(url, {
      method: "post",
      body,
      headers: { Origin: "http://x", ...headers },
    }),
    params: { categoryId },
    context: {},
  } as Route.ActionArgs;
}

/** 一份合法的编辑表单：改 plumbing 的全套参数，并清空 Price Guide。 */
function editForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set("callOutFee", "90");
  form.set("minPhotos", "3");
  form.set("priceGuideMin", "");
  form.set("priceGuideMax", "");
  form.set("warrantyDays", "30");
  // #3045 起普通运营提交任何费率键（含 feeMode）一律 403——缺省表单
  // 不带费率键；财务用例要设费率时用 overrides 自己加（:782 等先例）。
  form.set("evidenceType", "before-after");
  form.set("noShowGraceMinutes", "45");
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

/** 停用 / 启用表单：只有一个 intent 键（#337），不带参数编辑字段。 */
function intentForm(value: string | File): FormData {
  const form = new FormData();
  form.set("intent", value);
  return form;
}

/**
 * 用路由同一个 InMemory repo 建 marketplace（#337 端到端）：停用走真实
 * action 写库，publishJob 走真实 Core 读库，断言「停用后 Core 拒绝发布」。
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

describe("/operator/categories/:categoryId action：停用 / 启用（intent）", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 点「停用」：302 回列表，getCategory 读回 active: false（其余参数不变）",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, operatorPermission);
      const before = await state.repo!.getCategory("plumbing");

      const response = (await route.action(
        actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/operator/categories");
      expect(await state.repo!.getCategory("plumbing")).toEqual({
        ...before,
        active: false,
      });
    },
  );

  it("已停用的 Category 点「启用」：302 回列表，getCategory 读回 active: true", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");
    await state.repo!.saveCategory({ ...before!, active: false });

    const response = (await route.action(
      actionArgs("plumbing", intentForm("activate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/operator/categories");
    expect(await state.repo!.getCategory("plumbing")).toEqual({
      ...before,
      active: true,
    });
  });

  it("停用后用该 Category 调 publishJob：抛 categoryUnavailable，不保存 Job", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const marketplace = marketplaceFor(state.repo!);

    await route.action(
      actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
    );

    await expect(
      marketplace.publishJob({
        requesterId: "requester-1",
        title: "Leaky tap",
        description: { text: "Fix the tap", lang: "en" },
        price: 12000,
        categoryId: "plumbing",
        timeWindow: {
          start: new Date("2026-12-09T08:00:00Z"),
          end: new Date("2026-12-09T12:00:00Z"),
        },
      }),
    ).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(
      marketplace.publishJob({
        requesterId: "requester-1",
        title: "Leaky tap",
        description: { text: "Fix the tap", lang: "en" },
        price: 12000,
        categoryId: "plumbing",
        timeWindow: {
          start: new Date("2026-12-09T08:00:00Z"),
          end: new Date("2026-12-09T12:00:00Z"),
        },
      }),
    ).rejects.toMatchObject({ field: "categoryId", code: "categoryUnavailable" });
    expect(await state.repo!.listJobs()).toEqual([]);
  });

  it("停用前已发布的 Job：category 快照不变（停用只改 active，不回写旧 Job）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const before = await state.repo!.getCategory("plumbing");
    const job = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Leaky tap",
      description: { text: "Fix the tap", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
      category: snapshotOf(before!),
    });

    await route.action(
      actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
    );

    const after = await state.repo!.getJob(job.id);
    expect(after!.category).toEqual(snapshotOf(before!));
  });
});

describe("/operator/categories/:categoryId action：合法保存", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 提交合法参数：302 回列表，getCategory 读回新值（Price Guide 清空不留旧值）",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, operatorPermission);

      const response = (await route.action(
        actionArgs(
          "plumbing",
          // 费率只许财务改（#2935）：财务按 feeMode=custom 带费率键；
          // 普通运营的表单不带任何费率键（#3045 起带了就 403）。
          editForm(
            operatorPermission === "finance"
              ? { feeMode: "custom", feePercent: "5.25", feeFixed: "0.50" }
              : {},
          ),
          { Cookie: cookie },
        ),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/operator/categories");
      const saved = await state.repo!.getCategory("plumbing");
      // 财务按表单写入单独费率；普通运营不带费率键，保持库里现值、
      // 仍是「跟随全局」（不带 feeFollowsGlobal 键就会在整对象覆盖时
      // 被重置成单独设置）。
      expect(saved).toEqual({
        id: "plumbing",
        sortOrder: 13,
        active: true,
        callOutFee: 9000,
        minPhotos: 3,
        warrantyDays: 30,
        ...(operatorPermission === "finance"
          ? { serviceFeeRate: { bps: 525, fixed: 50 } }
          : {
              serviceFeeRate: { bps: 500, fixed: 30 },
              feeFollowsGlobal: true,
            }),
        evidenceType: "before-after",
        // 预置的接单门槛（#717）：编辑表单不碰这个字段，保存后保留。
        requiredCredential: "plumber",
        // 预置回填 30（#2544），表单改成 45（#2545）。
        noShowGraceMinutes: 45,
      });

      // 重新打开编辑页：输入框回填 45。
      const reopened = (await route.loader(
        loaderArgs("plumbing", { Cookie: cookie }),
      )) as { values: Record<string, string> };
      expect(reopened.values.noShowGraceMinutes).toBe("45");
    },
  );

  it("编辑保存不带 noShowGraceMinutes：保留已有值不重置回默认（#2544，表单入口 #2545 接上）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({ ...before, noShowGraceMinutes: 60 });
    // 旧表单 / 新建页不提交这个键（#2545 decided A）。
    const form = editForm();
    form.delete("noShowGraceMinutes");

    const response = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(
      (await state.repo!.getCategory("plumbing"))?.noShowGraceMinutes,
    ).toBe(60);
  });

  it("保存参数保留已有的 names：不被写成空（#361 遗留、#362）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    const names = { en: "HVAC", "zh-CN": "暖通空调" };
    await state.repo!.saveCategory({ ...plumbing, id: "test-hvac", names });

    const response = (await route.action(
      actionArgs("test-hvac", editForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    // 参数更新为表单值，names 原样保留（表单里没有 names 字段）。
    const saved = await state.repo!.getCategory("test-hvac");
    expect(saved!.callOutFee).toBe(9000);
    expect(saved!.names).toEqual(names);
  });

  it("保存参数保留已有的 requiredCredential：不被清掉（#716）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-gasfitting",
      requiredCredential: "plumber",
    });

    const response = (await route.action(
      actionArgs("test-gasfitting", editForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    // 参数更新为表单值，接单门槛原样保留（编辑表单里还没有这个字段）。
    const saved = await state.repo!.getCategory("test-gasfitting");
    expect(saved!.callOutFee).toBe(9000);
    expect(saved!.requiredCredential).toBe("plumber");
  });

  it("保存前已存在的 Job：category 快照不变（saveCategory 不回写旧 Job）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const before = await state.repo!.getCategory("plumbing");
    const job = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Leaky tap",
      description: { text: "Fix the tap", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
      category: snapshotOf(before!),
    });

    await route.action(actionArgs("plumbing", editForm(), { Cookie: cookie }));

    const after = await state.repo!.getJob(job.id);
    expect(after!.category).toEqual(snapshotOf(before!));
    expect(after!.category!.callOutFee).toBe(8000);
  });
});

describe("/operator/categories/:categoryId action：门禁", () => {
  it("Worker 登录：403，不写库", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(actionArgs("plumbing", editForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await state.repo!.getCategory("plumbing"))!.callOutFee).toBe(8000);
    // 宽限分钟数（#2545）同样不变：表单里的 45 没有写进去。
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    expect(before!.noShowGraceMinutes).toBe(30);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(actionArgs("plumbing", editForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    expect(before!.noShowGraceMinutes).toBe(30);
  });

  it("未登录：302 到登录页，Category 不变（#2545）", async () => {
    const { route } = await loadRoute();
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(actionArgs("plumbing", editForm())),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories%2Fplumbing",
    );
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    expect(before!.noShowGraceMinutes).toBe(30);
  });

  // 保存表单的 .data POST 与页面 POST 走同一个 action，门禁不能只挡页面。
  it.each([
    { role: "worker", id: "worker-1", phone: "+64210000002" },
    { role: "requester", id: "requester-1", phone: "+64210000001" },
  ] as const)("$role 用 .data POST 保存：403，Category 不变（#2545）", async ({ role, id, phone }) => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({ id, phone, role });
    const cookie = await commitLogin(new Request("http://x/"), id);
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          "plumbing",
          editForm(),
          { Cookie: cookie },
          "http://x/operator/categories/plumbing.data",
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    expect(before!.noShowGraceMinutes).toBe(30);
  });

  it("跨站 POST：403，且不产生任何副作用（Category 不变）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", editForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    // throw 的是裸 Response（不是 data()），直接读 .status。
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await state.repo!.getCategory("plumbing"))!.callOutFee).toBe(8000);
  });

  it("不存在的 categoryId：404，不写库（saveCategory 是 upsert，不能落到它）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(actionArgs("no-such-id", editForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await state.repo!.getCategory("no-such-id")).toBeUndefined();
  });

  // 含 NUL 等控制字符的 id 在 PG 侧是 invalid byte sequence 的 500（#325），
  // repository 层按「不存在」挡下后这里应与上面走同一个 404。
  it.each(controlChars)(
    "控制字符的 categoryId POST（$label）：同样 404，不写库",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const caught = await catchThrown(() =>
        route.action(actionArgs(value, editForm(), { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      expect(await state.repo!.getCategory("no-such-id")).toBeUndefined();
    },
  );

  // 停用 / 启用走同一个 action，同样的门禁对 intent 表单也成立（#337）。
  it("Worker 用 intent 表单：403，active 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await state.repo!.getCategory("plumbing"))!.active).toBe(true);
  });

  it("Requester 用 intent 表单：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("跨站 POST 用 intent 表单：403，且不产生任何副作用（active 不变）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", intentForm("deactivate"), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    // throw 的是裸 Response（不是 data()），直接读 .status。
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await state.repo!.getCategory("plumbing"))!.active).toBe(true);
  });
});

/**
 * 非法 intent（#337）：值必须严格等于 deactivate / activate。每条都带一份
 * 完整合法的编辑表单——如果 intent 校验缺失、表单落回参数编辑分支，这些
 * 用例会 302 写库变红，挡住「合法编辑字段 + 伪造 intent 被静默当改参数
 * 保存」的回归。恶意输入类别照 app/test/malicious-inputs.ts。
 */
describe("/operator/categories/:categoryId action：非法 intent", () => {
  // 传数组时每个元素 append 一次，构造重复键表单（nonStrings 的「数组」类）。
  async function expectRejected(
    intentValue: string | File | readonly (string | File)[],
  ) {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");
    const form = editForm();
    form.delete("intent");
    for (const v of Array.isArray(intentValue) ? intentValue : [intentValue]) {
      form.append("intent", v);
    }

    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  }

  it.each(controlChars)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(slashBackslash)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(protocolAndAt)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(nonAsciiLookalikes)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(emptyAndLong)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(fullWidthDigits)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each(invisibleAndBidi)("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  // nonStrings 类别在表单里的对应物：File 值，以及用重复键表示的数组
  // （form.get 只取第一个值，合法值打头也必须整体拒绝）。null / undefined /
  // 数字 / 对象 / Symbol 进 FormData 前会被转成字符串（"null"、"42"、
  // "[object Object]" 等），已被上面的字符串类与未知值用例覆盖。
  it.each<{ label: string; value: string | File | (string | File)[] }>([
    { label: "File 值", value: new File(["evil"], "intent.txt") },
    { label: "重复键 deactivate + deactivate", value: ["deactivate", "deactivate"] },
    { label: "重复键 deactivate + delete", value: ["deactivate", "delete"] },
    { label: "重复键 activate + x", value: ["activate", "x"] },
    { label: '数组 ["/"]（单值，非法）', value: ["/"] },
  ])("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });

  it.each([
    { label: "大小写变体 Deactivate", value: "Deactivate" },
    { label: "带前导空格「 activate」", value: " activate" },
    { label: "未知值 delete", value: "delete" },
  ])("$label：400，不写库", async ({ value }) => {
    await expectRejected(value);
  });
});

describe("/operator/categories/:categoryId action：非法宽限分钟数（#2545）", () => {
  // 每类挑代表值验证路由接线；逐类别的完整矩阵在 category-form.test.ts。
  it.each([
    { label: "负数 -5", value: "-5", code: "invalid" },
    { label: "小数 4.5", value: "4.5", code: "invalid" },
    { label: "超上限 241", value: "241", code: "outOfRange" },
    { label: "控制字符 4<TAB>5", value: "4\t5", code: "invalid" },
    { label: "全角数字 ４５", value: "４５", code: "invalid" },
    { label: "空串", value: "", code: "invalid" },
    { label: "只有空白", value: " ", code: "invalid" },
    { label: "超长串", value: "4".repeat(10_000), code: "invalid" },
  ] as const)("$label：400，错误落在 noShowGraceMinutes，Category 不变", async ({ value, code }) => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ noShowGraceMinutes: value }), {
        Cookie: cookie,
      }),
    )) as { data: { errors: Record<string, string>; values: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({ noShowGraceMinutes: code });
    expect(result.data.values.noShowGraceMinutes).toBe(value);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  it("只有一个合法值的数组（同名键 45 提交两次）：400，Category 不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");
    const form = editForm();
    form.append("noShowGraceMinutes", "45");

    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors).toEqual({ noShowGraceMinutes: "invalid" });
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });
});

describe("/operator/categories/:categoryId action：非法参数", () => {
  it("非法 evidenceType：400，错误落在 evidenceType，库里不变（不落 CHECK 约束 23514）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ evidenceType: "sinister-photo" }), {
        Cookie: cookie,
      }),
    )) as {
      data: { errors: { evidenceType?: string } };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.evidenceType).toBe("invalid");
    expect((await state.repo!.getCategory("plumbing"))!.evidenceType).toBe(
      "before-after",
    );
  });

  it("负数金额：400，错误落在 callOutFee，输入原样回填，库里不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ callOutFee: "-5" }), {
        Cookie: cookie,
      }),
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
    expect((await state.repo!.getCategory("plumbing"))!.callOutFee).toBe(8000);
  });
});

/**
 * Service Fee 只许财务改（#2935，ADR 0033 第 7 条）：财务用「跟随全局 /
 * 单独设置」单选（feeMode），普通运营提交的费率字段（含 feeMode 切换）
 * 服务端整体忽略——不能只靠前端隐藏；saveCategory 整对象覆盖，feeFollowsGlobal
 * 必须每次显式写回，否则保存一次就从跟随全局重置成单独设置。
 */
describe("/operator/categories/:categoryId action：Service Fee 只许财务改（#2935）", () => {
  it("财务选「单独设置 6% + $0」保存：302，读回单独设置（feeFollowsGlobal 不为 true、费率 600/0）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "custom", feePercent: "6", feeFixed: "0" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.feeFollowsGlobal).not.toBe(true);
    expect(saved?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
  });

  it("财务改回「跟随全局」保存（费率字段残留单独设置的值）：读回 feeFollowsGlobal true，费率保留库里现值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    // 先切成单独设置 600/0，再改回跟随全局。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "custom", feePercent: "6", feeFixed: "0" }),
        { Cookie: cookie },
      ),
    );
    // 表单残留旧输入（页面 global 时根本不渲染输入框，手搓请求带什么都行）。
    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", feePercent: "6", feeFixed: "0" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.feeFollowsGlobal).toBe(true);
    // 跟随全局只改标记：费率保留库里现值，不吞表单残留值。
    expect(saved?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
  });

  it("财务选「跟随全局」时费率输入框不要求也不校验：塞脏值也 302，费率与标记按 global 写回", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", feePercent: "abc", feeFixed: "-1" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.feeFollowsGlobal).toBe(true);
    expect(saved?.serviceFeeRate).toEqual({ bps: 500, fixed: 30 });
  });

  // 「不收」（#3426）：decided 口径——存储沿用 feeFollowsGlobal=false +
  // serviceFeeRate 0/0（不加迁移），读回时 loader 判成 off。与支付手续费
  // off 同款：输入框塞脏值也不校验（off 不读），读回对象上没有
  // feeFollowsGlobal 键。
  it("财务选「不收」保存：302，读回 0/0 且无 feeFollowsGlobal 键；费率输入框塞脏值也不校验（off 不读）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "off", feePercent: "abc", feeFixed: "-1" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved).not.toHaveProperty("feeFollowsGlobal");
    expect(saved?.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });
  });

  it("财务从不收切回「跟随全局」保存：读回 feeFollowsGlobal true，费率保留库里现值 0/0（loader 回显 global）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    // 先切成不收，再改回跟随全局（表单残留输入框值也不吞）。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "off", feePercent: "abc", feeFixed: "-1" }),
        { Cookie: cookie },
      ),
    );

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", feePercent: "6", feeFixed: "0" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.feeFollowsGlobal).toBe(true);
    // 跟随全局只改标记：费率保留库里现值（此时是 0/0），回显按跟随全局。
    expect(saved?.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });
  });

  it("普通运营提交 feeMode=off：403，服务费不变（不能借「不收」改费率，#3426）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", editForm({ feeMode: "off" }), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  // overrides 显式标注 Record<string, string>：各用例的键不同，推断出的
  // 联合类型会带 `feeFixed?: undefined`，过不了 editForm 的参数类型。
  it.each<
    { label: string; overrides: Record<string, string>; field: "feePercent" | "feeFixed"; code: "outOfRange" | "invalid" }
  >([
    {
      label: "比例超过 30%（feePercent=30.01）",
      overrides: { feeMode: "custom", feePercent: "30.01" },
      field: "feePercent" as const,
      code: "outOfRange" as const,
    },
    {
      label: "固定额超过 $10（feeFixed=10.01）",
      overrides: { feeMode: "custom", feeFixed: "10.01" },
      field: "feeFixed" as const,
      code: "outOfRange" as const,
    },
    {
      label: "比例不是数字（feePercent=abc）",
      overrides: { feeMode: "custom", feePercent: "abc" },
      field: "feePercent" as const,
      code: "invalid" as const,
    },
  ])(
    "财务选「单独设置」+ $label：400 落在 $field，不写库",
    async ({ overrides, field, code }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "finance");

      const result = (await route.action(
        actionArgs("plumbing", editForm(overrides), { Cookie: cookie }),
      )) as { data: { errors: Record<string, string> }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.errors[field]).toBe(code);
      const saved = await state.repo!.getCategory("plumbing");
      // 库里不变：仍是预置的跟随全局 500/30。
      expect(saved?.feeFollowsGlobal).toBe(true);
      expect(saved?.serviceFeeRate).toEqual({ bps: 500, fixed: 30 });
    },
  );

  it.each([
    { label: "缺失", set: false, value: "" },
    { label: "大小写不同（Global）", set: true, value: "Global" },
    { label: "空串", set: true, value: "" },
  ])("财务 feeMode $label：400 落在 feeMode，不写库", async ({ set, value }) => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    // editForm 缺省带 feeMode=custom：缺失用例删掉这个键。
    const form = editForm();
    if (set) {
      form.set("feeMode", value);
    } else {
      form.delete("feeMode");
    }

    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.feeMode).toBe("invalid");
    expect((await state.repo!.getCategory("plumbing"))?.feeFollowsGlobal).toBe(true);
  });

  it("财务选跟随全局 + Credential 非法：400 不回显未校验的费率原文（普通运营带费率键已在路由层 403，#3045）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const result = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          feePercent: "<b>x1</b>",
          feeFixed: "<b>x2</b>",
          requiredCredential: "no-such-type",
        }),
        { Cookie: cookie },
      ),
    )) as { data: { values: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(JSON.stringify(result.data)).not.toContain("<b>");
  });

  it("普通运营提交带费率字段的表单（feeMode=custom + 越界费率）：403，什么都不写（#3045 取代「忽略照存」）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          "plumbing",
          editForm({ feeMode: "custom", feePercent: "999", feeFixed: "-1" }),
          { Cookie: cookie },
        ),
      ),
    );

    // 权限口径（Owner 2026-12-26 确认）：带任何费率字段一律 403、什么都不
    // 写——越界费率也不落 400（解析之前就挡下），其余合法参数不照存。
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  it("普通运营不带费率字段保存「单独设置」的 Category：302，费率仍是原值、不带跟随标记，其余字段照常保存", async () => {
    const { route, commitLogin } = await loadRoute();
    const financeCookie = await loginOperator(commitLogin, "finance");
    // 先由财务把 plumbing 改成单独设置 600/0。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "custom", feePercent: "6", feeFixed: "0" }),
        { Cookie: financeCookie },
      ),
    );
    // 另一位普通运营按页面实际提交的表单保存（不带费率键）。
    await state.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });
    const generalCookie = await commitLogin(
      new Request("http://x/"),
      "operator-general",
    );

    const response = (await route.action(
      actionArgs("plumbing", editForm(), { Cookie: generalCookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
    expect(saved?.feeFollowsGlobal).not.toBe(true);
    expect(saved?.callOutFee).toBe(9000);
  });

  it("普通运营不带费率字段保存「跟随全局」的 Category 后读回仍是 true（重置 bug 不回归）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs("plumbing", editForm(), { Cookie: cookie }),
    )) as Response;

    // 先确认真的保存了：403 / 400 不写库时标记同样是 true，单看读回会假通过。
    expect(response.status).toBe(302);
    expect((await state.repo!.getCategory("plumbing"))?.feeFollowsGlobal).toBe(true);
  });
});

/**
 * 支付手续费与平台服务费同一权限口径（#3045，Owner 2026-12-26 议题评论
 * 确认）：非财务提交带任何费率字段（两组区块的六个键）一律 403、什么都
 * 不写——取代 #2935 的「忽略费率字段照存」，忽略会训练调用方以为字段
 * 生效。检查在 readFormData 之后、解析之前：越界 / 脏值也 403 不落 400。
 * intent（停用 / 启用）表单只带 intent 键，不受影响（#337 用例不回归）。
 * .data POST 与页面 POST 走同一个 action，两种请求都测（#339 先例）。
 */
describe("/operator/categories/:categoryId action：非财务带费率字段 403（#3045）", () => {
  const FEE_FIELD_NAMES = [
    "feeMode",
    "feePercent",
    "feeFixed",
    "paymentFeeMode",
    "paymentFeePercent",
    "paymentFeeFixed",
  ] as const;

  it.each(FEE_FIELD_NAMES.map((name) => ({ name })))(
    "普通运营提交带 $name：403，什么都不写",
    async ({ name }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const before = await state.repo!.getCategory("plumbing");

      // 值给 "999"：检查用 form.has，在解析之前，值是什么都算。
      const caught = await catchThrown(() =>
        route.action(
          actionArgs("plumbing", editForm({ [name]: "999" }), {
            Cookie: cookie,
          }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      // 什么都不写：表单里其余合法参数（callOutFee 90）也不写进去。
      expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    },
  );

  it("普通运营带全部六个费率键：403，什么都不写", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          "plumbing",
          editForm({
            feeMode: "custom",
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

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  // 页面 POST 与 .data POST 走同一个 action（#2545 门禁先例），不能只挡页面。
  it.each(FEE_FIELD_NAMES.map((name) => ({ name })))(
    "普通运营用 .data POST 带 $name：403，什么都不写",
    async ({ name }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const before = await state.repo!.getCategory("plumbing");

      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            "plumbing",
            editForm({ [name]: "999" }),
            { Cookie: cookie },
            "http://x/operator/categories/plumbing.data",
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(await state.repo!.getCategory("plumbing")).toEqual(before);
    },
  );

  it("财务带费率键不受影响：302 照常保存（同一表单为对照）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "custom",
          feePercent: "6",
          feeFixed: "0",
          paymentFeeMode: "off",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
    expect(saved?.paymentFeeMode).toBe("off");
  });
});

/**
 * 支付手续费（#3045）：财务用「跟随全局 / 自定义 / 关闭」单选
 * （paymentFeeMode），写 Category.paymentFeeMode / paymentFeeRate。列语义：
 * 没有键 = 跟随全局（与 feeFollowsGlobal 的「没有键 = 单独设置」方向相反）；
 * custom 时费率与模式必须成对写，saveCategory 整对象覆盖，模式键缺失
 * （旧表单）按 existing 写回防重置。与平台服务费的跟随/单独设置互不影响。
 */
describe("/operator/categories/:categoryId action：支付手续费（#3045）", () => {
  it("财务选「自定义 3% + $0.50」保存：302，读回 paymentFeeMode custom + paymentFeeRate {300,50}，平台服务费不动", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          // 页面的两组单选总是一起提交：feeMode 照预置的跟随全局带键。
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.paymentFeeMode).toBe("custom");
    expect(saved?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
    // 与平台服务费互不影响：没带 feeMode 键之外的费率改动，预置的
    // 跟随全局 500/30 原样保留。
    expect(saved?.serviceFeeRate).toEqual({ bps: 500, fixed: 30 });
    expect(saved?.feeFollowsGlobal).toBe(true);
  });

  it("财务选「跟随全局」保存：302，读回对象上没有 paymentFeeMode / paymentFeeRate 键（表单残留输入不吞）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    // 先切成自定义 300/50，再改回跟随全局。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    );

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "global",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    // 没键 = 跟随全局（列语义），整对象覆盖正好落回默认。
    expect(saved).not.toHaveProperty("paymentFeeMode");
    expect(saved).not.toHaveProperty("paymentFeeRate");
  });

  it("财务选「关闭」保存：302，读回 paymentFeeMode off；费率输入框塞脏值也不校验（off 不读）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "off",
          paymentFeePercent: "abc",
          paymentFeeFixed: "-1",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.paymentFeeMode).toBe("off");
    expect(saved).not.toHaveProperty("paymentFeeRate");
  });

  it("财务选「自定义」但两个输入框缺失：400 落在 paymentFeePercent / paymentFeeFixed，不写库", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const before = await state.repo!.getCategory("plumbing");

    const result = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", paymentFeeMode: "custom" }),
        { Cookie: cookie },
      ),
    )) as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.paymentFeePercent).toBe("invalid");
    expect(result.data.errors.paymentFeeFixed).toBe("invalid");
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  // overrides 显式标注 Record<string, string>：各用例的键不同，推断出的
  // 联合类型会带 `paymentFeeFixed?: undefined`，过不了 editForm 的参数类型
  //（Service Fee 一节的同款注释）。
  it.each<
    { label: string; overrides: Record<string, string>; field: "paymentFeePercent" | "paymentFeeFixed"; code: "outOfRange" | "invalid" }
  >([
    {
      label: "比例超过 30%（paymentFeePercent=30.01）",
      overrides: { feeMode: "global", paymentFeeMode: "custom", paymentFeePercent: "30.01" },
      field: "paymentFeePercent" as const,
      code: "outOfRange" as const,
    },
    {
      label: "固定额超过 $10（paymentFeeFixed=10.01）",
      overrides: { feeMode: "global", paymentFeeMode: "custom", paymentFeeFixed: "10.01" },
      field: "paymentFeeFixed" as const,
      code: "outOfRange" as const,
    },
    {
      label: "比例不是数字（paymentFeePercent=abc）",
      overrides: { feeMode: "global", paymentFeeMode: "custom", paymentFeePercent: "abc" },
      field: "paymentFeePercent" as const,
      code: "invalid" as const,
    },
    // 输入框上限与平台服务费共用一套（MAX_FEE_RATE_BPS / MAX_FEE_RATE_FIXED_CENTS），
    // 400 错误码也一致（outOfRange）。
  ])(
    "财务选「自定义」+ $label：400 落在 $field，不写库",
    async ({ overrides, field, code }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "finance");

      const result = (await route.action(
        actionArgs("plumbing", editForm(overrides), { Cookie: cookie }),
      )) as { data: { errors: Record<string, string> }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data.errors[field]).toBe(code);
      // 库里不变：仍是预置的跟随全局（没有 paymentFeeMode 键）。
      const saved = await state.repo!.getCategory("plumbing");
      expect(saved).not.toHaveProperty("paymentFeeMode");
    },
  );

  it.each([
    { label: "大小写不同（Custom）", value: "Custom" },
    { label: "空串", value: "" },
  ])("财务 paymentFeeMode $label：400 落在 paymentFeeMode，不写库", async ({ value }) => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const result = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: value,
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    )) as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.paymentFeeMode).toBe("invalid");
  });

  it.each([
    { label: "File 值" },
    { label: "重复键 custom + off" },
  ])("财务 paymentFeeMode $label：400（单值且字符串规则，nonStrings 先例），不写库", async ({ label }) => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const form = editForm({
      feeMode: "global",
      paymentFeeMode: "custom",
      paymentFeePercent: "3",
      paymentFeeFixed: "0.50",
    });
    if (label === "File 值") {
      form.set("paymentFeeMode", new File(["evil"], "mode.txt"));
    } else {
      form.append("paymentFeeMode", "off");
    }

    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { data: { errors: Record<string, string> }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.errors.paymentFeeMode).toBe("invalid");
  });

  it("paymentFeeMode 键缺失（编辑页旧表单）：302，已有自定义费率原样保留不被重置", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    // 先切成自定义 300/50。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    );

    // 不带任何 payment 键的保存（旧版页面 / 脚本）——saveCategory 整对象
    // 覆盖，漏带会把自定义费率清掉，parse 按 existing 写回。feeMode 照常
    // 提交（页面总带这个键）。
    const response = (await route.action(
      actionArgs("plumbing", editForm({ feeMode: "global" }), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved?.paymentFeeMode).toBe("custom");
    expect(saved?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
  });

  it.each(["custom", "off"] as const)(
    "普通运营不带费率键保存 paymentFeeMode=%s 的 Category：302，支付手续费设置原样保留不被重置",
    async (mode) => {
      const { route, commitLogin } = await loadRoute();
      const financeCookie = await loginOperator(commitLogin, "finance");
      await route.action(
        actionArgs(
          "plumbing",
          mode === "custom"
            ? editForm({
                feeMode: "global",
                paymentFeeMode: "custom",
                paymentFeePercent: "3",
                paymentFeeFixed: "0.50",
              })
            : editForm({ feeMode: "global", paymentFeeMode: "off" }),
          { Cookie: financeCookie },
        ),
      );
      await state.repo!.createUser({
        id: "operator-general",
        phone: "+64210000006",
        role: "operator",
        operatorPermission: "general",
      });
      const generalCookie = await commitLogin(
        new Request("http://x/"),
        "operator-general",
      );

      const response = (await route.action(
        actionArgs("plumbing", editForm(), { Cookie: generalCookie }),
      )) as Response;

      expect(response.status).toBe(302);
      const saved = await state.repo!.getCategory("plumbing");
      expect(saved?.paymentFeeMode).toBe(mode);
      if (mode === "custom") {
        expect(saved?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
      }
      // 确认真的保存了（403 不写库时读回同样不变，会假通过）。
      expect(saved?.callOutFee).toBe(9000);
    },
  );

  // 互不影响的另一个方向（验收标准 1）：平台服务费改成单独设置、再改回
  // 跟随全局，已有的支付手续费 custom / off 都不能被改掉。
  it.each(["custom", "off"] as const)(
    "财务把平台服务费改成单独设置再改回跟随全局：已有的 paymentFeeMode=%s 原样保留",
    async (mode) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "finance");
      const paymentFields: Record<string, string> =
        mode === "custom"
          ? {
              paymentFeeMode: "custom",
              paymentFeePercent: "3",
              paymentFeeFixed: "0.50",
            }
          : { paymentFeeMode: "off" };

      const seeded = (await route.action(
        actionArgs(
          "plumbing",
          editForm({ feeMode: "global", ...paymentFields }),
          { Cookie: cookie },
        ),
      )) as Response;
      expect(seeded.status).toBe(302);
      const before = await state.repo!.getCategory("plumbing");
      expect(before?.paymentFeeMode).toBe(mode);

      const toCustom = (await route.action(
        actionArgs(
          "plumbing",
          editForm({
            feeMode: "custom",
            feePercent: "6",
            feeFixed: "0",
            ...paymentFields,
          }),
          { Cookie: cookie },
        ),
      )) as Response;

      expect(toCustom.status).toBe(302);
      const afterCustom = await state.repo!.getCategory("plumbing");
      expect(afterCustom?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });
      expect(afterCustom).not.toHaveProperty("feeFollowsGlobal");
      expect(afterCustom?.paymentFeeMode).toBe(before?.paymentFeeMode);
      expect(afterCustom?.paymentFeeRate).toEqual(before?.paymentFeeRate);
      if (mode === "custom") {
        expect(afterCustom?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
      }

      const toGlobal = (await route.action(
        actionArgs(
          "plumbing",
          editForm({ feeMode: "global", ...paymentFields }),
          { Cookie: cookie },
        ),
      )) as Response;

      expect(toGlobal.status).toBe(302);
      const afterGlobal = await state.repo!.getCategory("plumbing");
      expect(afterGlobal?.feeFollowsGlobal).toBe(true);
      expect(afterGlobal?.paymentFeeMode).toBe(before?.paymentFeeMode);
      expect(afterGlobal?.paymentFeeRate).toEqual(before?.paymentFeeRate);
    },
  );
});

// 费率修改记录（#3054，ADR 0033）：财务保存时经 diffCategoryFees 比对
// 保存前后，经 saveCategoryWithFeeChanges 同一事务追加；只财务可见——
// loader 只在 isFinance 时下发格式化好的 feeChanges，普通运营连键都没有。
describe("/operator/categories/:categoryId 费率修改记录（#3054）", () => {
  /** 读 plumbing 当前的修改记录（存储按 seq 升序返回）。 */
  const changesOf = () => state.repo!.listCategoryFeeChanges("plumbing");

  it("财务只改支付手续费为自定义 3% + $0.50：追加一行 payment_fee（跟随全局 → 自定义），feeMode 照页面一起提交但平台服务费不变不出行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const changes = await changesOf();
    expect(changes).toHaveLength(1);
    expect(changes[0]!.field).toBe("payment_fee");
    expect(changes[0]!.categoryId).toBe("plumbing");
    expect(changes[0]!.operatorId).toBe("operator-test");
    expect(changes[0]!.at).toBeInstanceOf(Date);
    // global 不带 bps / fixed 键（存储口径，读回比较按 toEqual）。
    expect(changes[0]!.oldValue).toEqual({ mode: "global" });
    expect(changes[0]!.newValue).toEqual({
      mode: "custom",
      bps: 300,
      fixed: 50,
    });
  });

  it("财务两项同时改：两行，平台服务费在前（diff 的固定顺序）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "custom",
          feePercent: "6",
          feeFixed: "0",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    );

    const changes = await changesOf();
    expect(changes.map((change) => change.field)).toEqual([
      "service_fee",
      "payment_fee",
    ]);
    expect(changes[0]!.oldValue).toEqual({ mode: "global" });
    expect(changes[0]!.newValue).toEqual({
      mode: "custom",
      bps: 600,
      fixed: 0,
    });
    expect(changes[1]!.oldValue).toEqual({ mode: "global" });
    expect(changes[1]!.newValue).toEqual({
      mode: "custom",
      bps: 300,
      fixed: 50,
    });
  });

  it("保存无费率变化（只改参数，两组单选照页面预置提交）：零行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", paymentFeeMode: "global" }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    // 参数确实保存了（callOutFee 80 → 90），但没有费率变化就不写记录。
    expect((await state.repo!.getCategory("plumbing"))!.callOutFee).toBe(9000);
    expect(await changesOf()).toHaveLength(0);
  });

  it("停用（intent 表单）：302 且零行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const form = new FormData();
    form.set("intent", "deactivate");

    const response = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getCategory("plumbing"))?.active).toBe(false);
    expect(await changesOf()).toHaveLength(0);
  });

  it("启用（intent 表单）：302 且零行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const before = await state.repo!.getCategory("plumbing");
    await state.repo!.saveCategory({ ...before!, active: false });

    const response = (await route.action(
      actionArgs("plumbing", intentForm("activate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getCategory("plumbing"))?.active).toBe(true);
    expect(await changesOf()).toHaveLength(0);
  });

  it("财务保存校验失败（自定义但缺输入框）：400 且零行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    const form = editForm({ feeMode: "global", paymentFeeMode: "custom" });
    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(result.init.status).toBe(400);
    expect(await changesOf()).toHaveLength(0);
  });

  it("普通运营：不带费率键成功保存零行，带费率键 403 同样零行", async () => {
    const { route, commitLogin } = await loadRoute();
    const generalCookie = await loginOperator(commitLogin, "general");

    const saved = (await route.action(
      actionArgs("plumbing", editForm(), { Cookie: generalCookie }),
    )) as Response;
    expect(saved.status).toBe(302);

    const forbidden = (await catchThrown(() =>
      route.action(
        actionArgs(
          "plumbing",
          editForm({
            feeMode: "global",
            paymentFeeMode: "custom",
            paymentFeePercent: "3",
            paymentFeeFixed: "0.50",
          }),
          { Cookie: generalCookie },
        ),
      ),
    )) as { init?: ResponseInit };
    expect(forbidden.init?.status).toBe(403);

    expect(await changesOf()).toHaveLength(0);
  });

  it("财务 loader：feeChanges 按 seq 倒序（最新在最上），项目、旧值 → 新值、操作人名字都格式化成串下发", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");
    await state.repo!.updateUserDisplayName("operator-test", "Alice");
    // 造两条记录：先改自定义 3% + 0.50，再改关闭。
    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    );
    await route.action(
      actionArgs(
        "plumbing",
        editForm({ feeMode: "global", paymentFeeMode: "off" }),
        { Cookie: cookie },
      ),
    );

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as {
      feeChanges?: Array<{
        seq: number;
        field: string;
        change: string;
        operator: string;
      }>;
    };

    expect(data.feeChanges).toHaveLength(2);
    const [latest, earliest] = data.feeChanges!;
    expect(latest!.seq).toBeGreaterThan(earliest!.seq);
    expect(latest!.field).toBe("Payment Fee");
    expect(latest!.change).toBe(
      "Custom: 3% + NZ$0.50 → Not charged (covered by the platform)",
    );
    expect(latest!.operator).toBe("Alice");
    expect(earliest!.change).toBe("Follows global → Custom: 3% + NZ$0.50");
  });

  // 「不收」在记录里的显示（#3480）：服务费 custom 0/0 是 #3426 方案 A
  // 的存储形态，展示端判出「不收」——不能显示成「自定义 0% + NZ$0.00」；
  // 表只追加，#3478 之后已有的 custom 0/0 旧行同样按值判出。
  it("财务把服务费改成「不收」：记录显示 Follows global → Not charged，不是 Custom: 0% + NZ$0.00", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs("plumbing", editForm({ feeMode: "off" }), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as {
      feeChanges: Array<{ field: string; change: string }>;
    };
    expect(data.feeChanges).toHaveLength(1);
    expect(data.feeChanges[0]!.field).toBe("Service Fee");
    expect(data.feeChanges[0]!.change).toBe("Follows global → Not charged");
  });

  it("zh-CN 界面：服务费改成「不收」的记录显示「跟随全局 → 不收」", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs("plumbing", editForm({ feeMode: "off" }), { Cookie: cookie }),
    )) as Response;
    expect(response.status).toBe(302);

    const data = (await route.loader(
      loaderArgs("plumbing", {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { feeChanges: Array<{ field: string; change: string }> };
    expect(data.feeChanges[0]!.field).toBe("平台服务费");
    expect(data.feeChanges[0]!.change).toBe("跟随全局 → 不收");
  });

  it("支付手续费 custom 0/0 的记录不受影响：仍显示 Custom: 0% + NZ$0.00（off 文案只归平台承担）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "0",
          paymentFeeFixed: "0",
        }),
        { Cookie: cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as { feeChanges: Array<{ field: string; change: string }> };
    expect(data.feeChanges).toHaveLength(1);
    expect(data.feeChanges[0]!.field).toBe("Payment Fee");
    expect(data.feeChanges[0]!.change).toBe(
      "Follows global → Custom: 0% + NZ$0.00",
    );
  });

  it("财务 loader 无记录：feeChanges 是空数组（页面据此显示空态）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as { feeChanges?: unknown[] };

    expect(data.feeChanges).toEqual([]);
  });

  it("操作人没设 displayName（id 是 UUID）：操作人列显缩短 id（#3306）", async () => {
    const { route, commitLogin } = await loadRoute();
    const uuid = "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d";
    await state.repo!.createUser({
      id: uuid,
      phone: "+64210000007",
      role: "operator",
      operatorPermission: "finance",
    });
    const uuidCookie = await commitLogin(new Request("http://x/"), uuid);

    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: uuidCookie },
      ),
    );

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: uuidCookie }),
    )) as { feeChanges?: Array<{ operator: string }> };

    expect(data.feeChanges).toHaveLength(1);
    expect(data.feeChanges![0]!.operator).toBe("0f1e2d3c…");
  });

  it("普通运营 loader：有记录也不下发——数据里没有 feeChanges 键", async () => {
    const { route, commitLogin } = await loadRoute();
    const financeCookie = await loginOperator(commitLogin, "finance");
    await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: financeCookie },
      ),
    );
    await state.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });
    const generalCookie = await commitLogin(
      new Request("http://x/"),
      "operator-general",
    );

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: generalCookie }),
    )) as Record<string, unknown>;

    // 先断言 loader 数据本身存在，再断言不含这个键（否定断言先立目标）。
    expect(data.id).toBe("plumbing");
    expect("feeChanges" in data).toBe(false);
  });

  it("查库次数固定：0 条和 3 条记录时财务 loader 的 Repository 调用表相同，名字一次批量查；普通运营不查记录与名字", async () => {
    const { route, commitLogin } = await loadRoute();
    const financeCookie = await loginOperator(commitLogin, "finance");
    await state.repo!.createUser({
      id: "operator-general",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "general",
    });
    const generalCookie = await commitLogin(
      new Request("http://x/"),
      "operator-general",
    );
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const countLoader = async (cookie: string) => {
      // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表。
      counted.reset();
      const data = (await route.loader(
        loaderArgs("plumbing", { Cookie: cookie }),
      )) as { feeChanges?: unknown[] };
      return { calls: { ...counted.calls }, rows: data.feeChanges?.length };
    };

    const withNone = await countLoader(financeCookie);
    for (const [mode, percent, fixed] of [
      ["custom", "3", "0.50"],
      ["custom", "4", "0.60"],
      ["off", "", ""],
    ] as const) {
      await route.action(
        actionArgs(
          "plumbing",
          editForm({
            feeMode: "global",
            paymentFeeMode: mode,
            paymentFeePercent: percent,
            paymentFeeFixed: fixed,
          }),
          { Cookie: financeCookie },
        ),
      );
    }
    const withThree = await countLoader(financeCookie);

    expect(withThree.rows).toBe(3);
    expect(withThree.calls).toEqual(withNone.calls);

    // 普通运营：不查修改记录、也不查名字（数据不下发）。
    await countLoader(generalCookie);
    expect(counted.calls.listCategoryFeeChanges ?? 0).toBe(0);
    expect(counted.calls.getUsersByIds ?? 0).toBe(0);
  });
});

/**
 * 接单所需 Credential（#719）：编辑页下拉的服务端接线。合法保存 /
 * 清空走 parseRequiredCredential；非法值 400、固定文案、不带回输入原文、
 * 不保存其他参数；当前值引用的类型已停用时原样提交放行（decided
 * 第 2 条）；缺字段保留旧值由上面「保存参数保留已有的
 * requiredCredential」用例继续验证（decided 第 1 条）。
 */
describe("/operator/categories/:categoryId action：接单所需 Credential（#719）", () => {
  it("保存新值：302，getCategory 读回新值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "police-vetting" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getCategory("plumbing"))!.requiredCredential).toBe(
      "police-vetting",
    );
  });

  it("选「不要求」保存：302，读回对象上没有 requiredCredential 键", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await state.repo!.getCategory("plumbing");
    expect(saved).not.toHaveProperty("requiredCredential");
    // 其他参数照常保存。
    expect(saved!.callOutFee).toBe(9000);
  });

  it("未知 id：400，库里不变，响应不含输入原文", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "no-such-type" }), {
        Cookie: cookie,
      }),
    )) as {
      data: { requiredCredentialError?: boolean };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.requiredCredentialError).toBe(true);
    expect(JSON.stringify(result.data)).not.toContain("no-such-type");
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  it("已停用类型的 id：400，库里不变，响应不含输入原文", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    // 停用 gasfitter：它不是 plumbing 的当前值（plumber），提交它没有
    // decided 第 2 条的例外，必须 400。
    const gasfitter = (await state.repo!.getCredentialType("gasfitter"))!;
    await state.repo!.saveCredentialType({ ...gasfitter, active: false });
    const before = await state.repo!.getCategory("plumbing");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "gasfitter" }), {
        Cookie: cookie,
      }),
    )) as {
      data: { requiredCredentialError?: boolean };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(result.data.requiredCredentialError).toBe(true);
    expect(JSON.stringify(result.data)).not.toContain("gasfitter");
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  it("同名字段提交多个值（合法值打头）：400，库里不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCategory("plumbing");
    const form = editForm();
    form.append("requiredCredential", "plumber");
    form.append("requiredCredential", "police-vetting");

    const result = (await route.action(
      actionArgs("plumbing", form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await state.repo!.getCategory("plumbing")).toEqual(before);
  });

  it("当前值引用的类型已停用、原样提交：放行（decided 第 2 条）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumber = (await state.repo!.getCredentialType("plumber"))!;
    await state.repo!.saveCredentialType({ ...plumber, active: false });

    const response = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "plumber" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getCategory("plumbing"))!.requiredCredential).toBe(
      "plumber",
    );
  });

  it("改值后：已发布 Job 的 requiredCredentials 与 category 快照不变，之后新发布的 Job 用新值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const marketplace = marketplaceFor(state.repo!);
    const publish = () =>
      marketplace.publishJob({
        requesterId: "requester-1",
        title: "Leaky tap",
        description: { text: "Fix the tap", lang: "en" },
        price: 12000,
        categoryId: "plumbing",
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
      });
    // 改值前发布：预置的 plumber 并进 Job（#717）。
    const before = await publish();

    const response = (await route.action(
      actionArgs("plumbing", editForm({ requiredCredential: "police-vetting" }), {
        Cookie: cookie,
      }),
    )) as Response;
    expect(response.status).toBe(302);

    const oldJob = await state.repo!.getJob(before.id);
    expect(oldJob!.requiredCredentials).toEqual(["plumber"]);
    expect(oldJob!.category!.requiredCredential).toBe("plumber");

    const after = await publish();
    expect(after.requiredCredentials).toEqual(["police-vetting"]);
    expect(after.category!.requiredCredential).toBe("police-vetting");
  });
});

describe("/operator/categories/:categoryId action：畸形请求体（#326）", () => {
  it("Content-Type: application/json：400（不是 500），库里不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs("plumbing", '{"callOutFee":"90"}', {
          Cookie: cookie,
          "Content-Type": "application/json",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect((await state.repo!.getCategory("plumbing"))!.callOutFee).toBe(8000);
  });
});

describe("/operator/categories/:categoryId loader", () => {
  it("Operator：返回当前参数的表单串（金额两位小数、bps 转百分比）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(loaderArgs("plumbing", { Cookie: cookie }))) as {
      active: boolean;
      values: Record<string, string>;
    };

    expect(data.active).toBe(true);
    expect(data.values).toEqual({
      callOutFee: "80.00",
      minPhotos: "2",
      priceGuideMin: "",
      priceGuideMax: "",
      warrantyDays: "90",
      // 预置类别跟随全局（#2884）：单选回填 global；输入框仍是库里那份
      // 费率（财务切「单独设置」时的回填值）。
      feeMode: "global",
      feePercent: "5",
      feeFixed: "0.30",
      // 支付手续费（#3045）：预置类别没有 paymentFeeMode 键 = 跟随全局，
      // 输入框回填当前生效的全局支付手续费（财务切「自定义」时的起点）。
      paymentFeeMode: "global",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
      evidenceType: "before-after",
      // 预置类别由迁移回填 30（#2544）。
      noShowGraceMinutes: "30",
    });
  });

  it("loader 返回费率区块数据（#2935）：普通运营 isFinance false，globalServiceFee 为当前生效的全局 Service Fee", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as {
      isFinance: boolean;
      globalServiceFee: { bps: number; fixed: number };
      categoryServiceFee: { bps: number; fixed: number };
    };

    expect(data.isFinance).toBe(false);
    // 内存仓储的初始排期就是默认费率（#2883）。
    expect(data.globalServiceFee).toEqual(DEFAULT_FEE_RATES.serviceFee);
    // 库里这份费率是财务切「单独设置」时的回填值。
    expect(data.categoryServiceFee).toEqual({ bps: 500, fixed: 30 });
  });

  // 服务费三态读回（#3426）：off 按 decided 口径从值判出——单独设置且
  // 0/0 判「不收」，不加迁移；单独设置非零仍是 custom，跟随全局仍是
  // global。values.feeMode 是普通运营只读文案与财务单选回填的共同来源。
  it.each([
    {
      label: "跟随全局（费率残留 0/0 也不算不收）",
      save: { feeFollowsGlobal: true, serviceFeeRate: { bps: 0, fixed: 0 } },
      mode: "global" as const,
    },
    {
      label: "单独设置 0/0（不收）",
      save: { feeFollowsGlobal: false, serviceFeeRate: { bps: 0, fixed: 0 } },
      mode: "off" as const,
    },
    {
      label: "单独设置 600/0（自定义）",
      save: { feeFollowsGlobal: false, serviceFeeRate: { bps: 600, fixed: 0 } },
      mode: "custom" as const,
    },
  ])(
    "loader：$label——values.feeMode 回填 $mode",
    async ({ save, mode }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      // false 存后读回无键 = 单独设置（列语义，contract 同款写法）。
      await state.repo!.saveCategory({ ...plumbing, ...save });

      const data = (await route.loader(
        loaderArgs("plumbing", { Cookie: cookie }),
      )) as { values: Record<string, string> };

      expect(data.values.feeMode).toBe(mode);
    },
  );

  // 支付手续费（#3045）：loader 下发全局当前值、当前模式与生效值；
  // 普通运营只读文案与财务单选/输入框回填都用这份。
  it("loader 返回支付手续费区块数据（#3045）：globalPaymentFee 为当前全局值，没键归一成 paymentFeeMode global、生效值即全局值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as {
      globalPaymentFee: { bps: number; fixed: number };
      paymentFeeMode: "global" | "custom" | "off";
      effectivePaymentFee: { bps: number; fixed: number };
    };

    expect(data.globalPaymentFee).toEqual(DEFAULT_FEE_RATES.paymentFee);
    expect(data.paymentFeeMode).toBe("global");
    expect(data.effectivePaymentFee).toEqual(DEFAULT_FEE_RATES.paymentFee);
  });

  it.each([
    {
      label: "自定义 300/50",
      overrides: {
        paymentFeeMode: "custom" as const,
        paymentFeeRate: { bps: 300, fixed: 50 },
      },
      mode: "custom" as const,
      effective: { bps: 300, fixed: 50 },
      percent: "3",
      fixed: "0.50",
    },
    {
      label: "关闭（不收）",
      overrides: { paymentFeeMode: "off" as const },
      mode: "off" as const,
      effective: { bps: 0, fixed: 0 },
      percent: "0",
      fixed: "0.00",
    },
  ])(
    "loader：$label 的 Category——paymentFeeMode 与生效值按覆盖模式读，values 输入框回填生效值",
    async ({ overrides, mode, effective, percent, fixed }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const plumbing = (await state.repo!.getCategory("plumbing"))!;
      await state.repo!.saveCategory({ ...plumbing, ...overrides });

      const data = (await route.loader(
        loaderArgs("plumbing", { Cookie: cookie }),
      )) as {
        paymentFeeMode: "global" | "custom" | "off";
        effectivePaymentFee: { bps: number; fixed: number };
        values: Record<string, string>;
      };

      expect(data.paymentFeeMode).toBe(mode);
      expect(data.effectivePaymentFee).toEqual(effective);
      expect(data.values.paymentFeeMode).toBe(mode);
      expect(data.values.paymentFeePercent).toBe(percent);
      expect(data.values.paymentFeeFixed).toBe(fixed);
    },
  );

  it("返回 credentialTypes（启用中的，按 sortOrder）与当前值（#719）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(loaderArgs("plumbing", { Cookie: cookie }))) as {
      credentialTypes: { id: string; name: string; active: boolean }[];
      requiredCredential: string;
    };

    // 预置的五个类型全部启用（#492 的列出顺序）。
    expect(data.credentialTypes).toEqual([
      { id: "electrician", name: "Licensed Electrician", active: true },
      { id: "plumber", name: "Licensed Plumber", active: true },
      { id: "gasfitter", name: "Licensed Gasfitter", active: true },
      { id: "police-vetting", name: "Police Vetting", active: true },
      { id: "public-liability", name: "Public Liability Insurance", active: true },
    ]);
    // 预置 plumbing → plumber（GLOSSARY「Category」）。
    expect(data.requiredCredential).toBe("plumber");
  });

  it("当前值引用的类型已停用：仍列出（active: false，decided 第 2 条）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumber = (await state.repo!.getCredentialType("plumber"))!;
    await state.repo!.saveCredentialType({ ...plumber, active: false });

    const data = (await route.loader(loaderArgs("plumbing", { Cookie: cookie }))) as {
      credentialTypes: { id: string; active: boolean }[];
      requiredCredential: string;
    };

    expect(data.credentialTypes).toEqual([
      { id: "electrician", name: "Licensed Electrician", active: true },
      { id: "plumber", name: "Licensed Plumber", active: false },
      { id: "gasfitter", name: "Licensed Gasfitter", active: true },
      { id: "police-vetting", name: "Police Vetting", active: true },
      { id: "public-liability", name: "Public Liability Insurance", active: true },
    ]);
    expect(data.requiredCredential).toBe("plumber");
  });

  it("停用且不是当前值的类型不列出；名称按当前语言取（#719）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const gasfitter = (await state.repo!.getCredentialType("gasfitter"))!;
    await state.repo!.saveCredentialType({ ...gasfitter, active: false });

    const data = (await route.loader(
      loaderArgs("plumbing", {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { credentialTypes: { id: string; name: string; active: boolean }[] };

    // gasfitter 已停用、plumbing 当前值是 plumber：不出现在下拉里。
    expect(data.credentialTypes).toEqual([
      { id: "electrician", name: "持牌电工", active: true },
      { id: "plumber", name: "持牌水管工", active: true },
      { id: "police-vetting", name: "Police Vetting", active: true },
      { id: "public-liability", name: "公众责任险", active: true },
    ]);
  });

  it("带 Price Guide 的 Category：两端转成表单串", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      priceGuide: { min: 5000, max: 10000 },
    });

    const data = (await route.loader(loaderArgs("plumbing", { Cookie: cookie }))) as {
      values: Record<string, string>;
    };

    expect(data.values.priceGuideMin).toBe("50.00");
    expect(data.values.priceGuideMax).toBe("100.00");
  });

  it("后台新增的 test- 类目：name 按语言取 names，缺的语言回落另一种（#362）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const plumbing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-hvac",
      names: { en: "HVAC", "zh-CN": "暖通空调" },
    });
    await state.repo!.saveCategory({
      ...plumbing,
      id: "test-painting",
      names: { "zh-CN": "油漆粉刷" },
    });

    const en = (await route.loader(
      loaderArgs("test-hvac", { Cookie: cookie }),
    )) as { name: string };
    expect(en.name).toBe("HVAC");
    const painting = (await route.loader(
      loaderArgs("test-painting", { Cookie: cookie }),
    )) as { name: string };
    // 当前语言没有名称时回落到另一种语言，不显示裸 key。
    expect(painting.name).toBe("油漆粉刷");

    const zh = (await route.loader(
      loaderArgs("test-hvac", {
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    )) as { name: string };
    expect(zh.name).toBe("暖通空调");
  });

  it("不存在的 categoryId：404", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-id", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 同 action 侧（#325）：页面请求与 .data 请求走同一个 loader。
  it.each(controlChars)(
    "控制字符的 categoryId（$label）：同样 404",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const caught = await catchThrown(() =>
        route.loader(loaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("plumbing", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcategories%2Fplumbing", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs("plumbing")));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories%2Fplumbing",
    );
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
      route.loader(loaderArgs("plumbing", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("finance Operator：放行（页面配置不区分权限，费率只许财务改——见 action 用例），loader 带 isFinance", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const data = (await route.loader(
      loaderArgs("plumbing", { Cookie: cookie }),
    )) as {
      id: string;
      values: Record<string, string>;
      isFinance: boolean;
      feeFollowsGlobal: boolean;
    };

    expect(data.id).toBe("plumbing");
    expect(data.values.callOutFee).toBe("80.00");
    expect(data.isFinance).toBe(true);
    // 预置类别跟随全局（#2884）。
    expect(data.feeFollowsGlobal).toBe(true);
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
          loaderArgs("plumbing", { Cookie: cookie }, "http://x/operator/categories/plumbing.data"),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

// 审计（#3103，ADR 0027）：成功与写库同一事务（内存实现只保留成功后
// 追加的顺序语义）；审计只记对象 id，不复制参数数值。
describe("/operator/categories/:categoryId action：审计（#3103）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("编辑保存成功：恰好一条 category.update，整条字段与票面一致，不含参数数值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs("plumbing", editForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].action).toBe("category.update");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "category", id: "plumbing" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("停用成功：恰好一条 category.deactivate，object 是该类目 id", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs("plumbing", intentForm("deactivate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].action).toBe("category.deactivate");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "category", id: "plumbing" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("启用成功：恰好一条 category.activate，object 是该类目 id", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const existing = (await state.repo!.getCategory("plumbing"))!;
    await state.repo!.saveCategory({ ...existing, active: false });

    const response = (await route.action(
      actionArgs("plumbing", intentForm("activate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("category.activate");
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].object).toEqual({ type: "category", id: "plumbing" });
    expect(rows[0].subject).toBeNull();
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("财务改费率保存：费率修改记录照常追加，审计仍恰好一条 category.update", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(
        "plumbing",
        editForm({
          feeMode: "global",
          paymentFeeMode: "custom",
          paymentFeePercent: "3",
          paymentFeeFixed: "0.50",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    expect(await state.repo!.listCategoryFeeChanges("plumbing")).toHaveLength(1);
    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(["category.update"]);
    expect(rows[0].object).toEqual({ type: "category", id: "plumbing" });
    expect(rows[0].reason).toBeNull();
  });

  it("普通运营带费率字段保存：403，审计 0 条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(
          "plumbing",
          editForm({ feeMode: "custom", feePercent: "5", feeFixed: "0" }),
          { Cookie: cookie },
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });

  it("参数校验失败（400）：审计 0 条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs("plumbing", editForm({ callOutFee: "-5" }), { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });
});

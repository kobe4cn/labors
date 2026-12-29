// /requester/organizations/:orgId/payment-method 的 loader / 页面契约
// （#1316，#1124 拆 1/5）：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general / 空权限 / 脏权限）、同一 Organization 的普通
//    Member、非成员 Requester、不存在的 orgId、恶意 orgId 都是 403；
//    收款开关关闭（paymentCollectionStatus().available === false）时
//    管理员 loader 返回 503（去掉开关检查用例变红）。
// 2. 掩码显示：未绑定时 loader 返回 paymentMethod: null，页面显示
//    「尚未绑定付款方式」/「No payment method saved yet」；已绑定卡或
//    NZ 银行账户时只下发与显示 type / brand? / last4，HTML 和 .data
//    响应里均不出现 pm_ / cus_ id 或 orgId。
// 3. action（#1319，#1124 拆 4/5；解绑 #1390；失败留在本页 #1923）：同源校验
//    与角色门禁在前；intent=start 先看收款开关（关闭时 503，不建 Customer /
//    SetupIntent）再调命令层，返回体只有 clientSecret；intent=confirm 成功
//    返回 { ok: true }；intent=remove 成功返回 { removeSuccess: true }——库里
//    的 PaymentMethod 清空（Customer id 保留）、网关 detach；remove 撞上并发
//    替换时 409 { paymentMethodChanged: true }（#1389），库保持并发方的值。
//    #1923 起：start / confirm 撞上网关幂等冲突回 409 { retryLater: true }，
//    confirm 被命令层拒绝（400 / 403）或网关故障（500）回 { bindFailed:
//    true }——这些失败都留在本页，不再抛进错误页。响应与 loader 都不含
//    pm_ / cus_ id，clientSecret 只出现在 start 的响应里；网关故障时日志只
//    记错误名（文案里带付款方式 id），不记 message。detach 失败只记日志、
//    命令照样成功（#1243，#1943 按 sandcastle:decided 收窄不改）。
// 4. 解绑入口（#1943）：点「解绑」先弹确认框（SSR 关闭态也输出），确认后才
//    提交 intent=remove，页面不再有解绑表单；解绑成功（removeSuccess）后
//    替换表单关掉（setupSecret 清掉），409 只提示、不关表单——映射在纯函数
//    removeOutcome 里测，effect 只调它。
import { randomUUID } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FakePaymentGateway } from "../core/fakes";
import {
  GatewayIdempotencyConflictError,
  type OperatorPermission,
  type PaymentMethodSummary,
  type User,
} from "../core/ports";
import type { Lang } from "../i18n";
import { allMaliciousStrings } from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.organizations.$orgId.payment-method";

import { commitLogin } from "../auth/session.server";
import { getServerOrganizations } from "../core/marketplace.server";
import * as route from "./requester.organizations.$orgId.payment-method";

let collectionStatus = { available: true, testMode: true };

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", async () => ({
  ...(await workerRouteMarketplaceModule()),
  paymentCollectionStatus: () => collectionStatus,
}));

beforeEach(() => {
  resetWorkerRouteState();
  collectionStatus = { available: true, testMode: true };
});

async function loadRoute() {
  return {
    action: route.action,
    loader: route.loader,
    meta: route.meta,
    Page: route.default,
    commitLogin,
    organizations: getServerOrganizations(),
  };
}

function loaderArgs(
  orgId: string,
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  const encoded = encodeURIComponent(orgId);
  return {
    request: new Request(
      `http://x/requester/organizations/${encoded}/payment-method${suffix}`,
      { headers },
    ),
    params: { orgId },
    context: {},
  } as Route.LoaderArgs;
}

/** 建演示 Organization：requester-1 为 admin，另加一个普通 Member 与一个非成员 Requester。 */
async function seedOrgActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  });
  await repo.createUser({
    id: "requester-member",
    phone: "+64210000011",
    role: "requester",
  });
  await repo.createUser({
    id: "requester-outsider",
    phone: "+64210000012",
    role: "requester",
  });
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Harbour Trades Ltd",
      nzbn: "9429035681278",
      createdAt: new Date("2026-06-01T08:00:00Z"),
    },
    "requester-1",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "requester-member",
    role: "member",
  });
  return org;
}

/**
 * 照 app/core/organization.test.ts 的 completedSetup：用 Fake 网关完成一次
 * SetupIntent 并经 confirmPaymentMethodSetup 落库绑定，返回绑定后的真实 id
 * 供测试确认「库里确实有 cus_ / pm_，但页面和 .data 绝不泄露」。
 */
async function bindPaymentMethod(
  organizations: Awaited<ReturnType<typeof loadRoute>>["organizations"],
  orgId: string,
  paymentMethod?: Parameters<FakePaymentGateway["completeSetupIntent"]>[1],
): Promise<{ customerId: string; paymentMethodId: string }> {
  const admin = (await workerRouteState.repo!.getUser("requester-1")) as User;
  const gateway = workerRouteState.gateway!;
  await organizations.startPaymentMethodSetup(admin, orgId);
  const intentId = [...gateway.setupIntents.keys()].at(-1)!;
  await gateway.completeSetupIntent(intentId, paymentMethod);
  await organizations.confirmPaymentMethodSetup(admin, orgId, intentId);
  const stored = await workerRouteState.repo!.getOrganization(orgId);
  expect(stored?.paymentMethod).toBeDefined();
  return stored!.paymentMethod!;
}

function renderPage(
  Page: ComponentType,
  orgId: string,
  hydration: {
    lang: Lang;
    paymentMethod: PaymentMethodSummary | null;
    publishableKey?: string;
  },
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/organizations/:orgId/payment-method",
      Component: Page,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [`/requester/organizations/${orgId}/payment-method`],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

describe("/requester/organizations/:orgId/payment-method loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])(
    "未登录（$label）：302 到 /login，Location 带回跳地址",
    async ({ dataRequest }) => {
      const { loader } = await loadRoute();
      const org = await seedOrgActors();

      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, {}, { dataRequest })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      // .data 请求回跳地址会去掉 .data 后缀，登录后回到页面本身。
      expect(response.headers.get("Location")).toContain(
        encodeURIComponent(
          `/requester/organizations/${org.id}/payment-method`,
        ),
      );
    },
  );

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
    { label: "同一 Organization 的普通 Member", userId: "requester-member" },
    { label: "非成员 Requester", userId: "requester-outsider" },
  ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), userId);

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );

      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });

  it("Operator 权限列为空值或脏值（大小写 / 空格 / 未知值）：页面与 .data 请求均为 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "op-empty",
      phone: "+64210000021",
      role: "operator",
    });
    const emptyCookie = await commitLogin(new Request("http://x/"), "op-empty");
    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: emptyCookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    // 模拟数据库存在绕过校验的脏权限列值（大小写不同 / 带空格 / 未知值）。
    const baseOp = (await repo.getUser("operator-1"))!;
    const opCookie = await commitLogin(new Request("http://x/"), "operator-1");
    const dirtyValues = ["FINANCE", " finance ", "superadmin"];
    for (const dirty of dirtyValues) {
      const spy = vi.spyOn(repo, "getUser").mockResolvedValue({
        ...baseOp,
        operatorPermission: dirty as OperatorPermission,
      });
      try {
        for (const dataRequest of [false, true]) {
          const caught = await catchThrown(() =>
            loader(loaderArgs(org.id, { Cookie: opCookie }, { dataRequest })),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("不存在的 orgId（合法 UUID）：管理员请求页面与 .data 均为 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    await seedOrgActors();
    const missingId = randomUUID();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(missingId, { Cookie: cookie }, { dataRequest })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it.each(allMaliciousStrings)(
    "恶意 orgId（%s）：403 且不查组织表（碰库前挡下）",
    async ({ value }) => {
      const { loader, commitLogin } = await loadRoute();
      await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const getOrg = vi.spyOn(workerRouteState.repo!, "getOrganization");
      const getMember = vi.spyOn(
        workerRouteState.repo!,
        "getOrganizationMember",
      );

      const caught = await catchThrown(() =>
        loader(loaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(getOrg).not.toHaveBeenCalled();
      expect(getMember).not.toHaveBeenCalled();
    },
  );

  it("收款开关关闭（available=false）：管理员页面与 .data 均返回 503 且不碰组织与网关（去掉开关检查会变红）", async () => {
    const { loader, commitLogin, organizations } = await loadRoute();
    const org = await seedOrgActors();
    await bindPaymentMethod(organizations, org.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 开关打开时同一管理员正常返回 200，对照证明下面 503 来自开关门禁。
    const okData = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(okData.paymentMethod?.last4).toBe("4242");

    // 关掉收款开关：必须抛 503 且不再调用 getOrganization / 网关。
    collectionStatus = { available: false, testMode: false };
    const getOrg = vi.spyOn(workerRouteState.repo!, "getOrganization");
    const getSummary = vi.spyOn(
      workerRouteState.gateway!,
      "getPaymentMethodSummary",
    );

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(503);
    }
    expect(getOrg).not.toHaveBeenCalled();
    expect(getSummary).not.toHaveBeenCalled();
  });

  it("收款开关关闭时仍先走角色门禁：未登录 302，Worker / Operator 403", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    collectionStatus = { available: false, testMode: false };

    const anon = await catchThrown(() => loader(loaderArgs(org.id)));
    expect(anon).toBeInstanceOf(Response);
    expect((anon as Response).status).toBe(302);

    for (const userId of ["worker-1", "operator-1", "operator-2"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        loader(loaderArgs(org.id, { Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/requester/organizations/:orgId/payment-method：掩码数据与页面渲染", () => {
  it("未绑定付款方式：loader 返回 null，zh-CN / en 渲染标题与未绑定提示，不含 pm_ / cus_", async () => {
    const { loader, Page, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data).toEqual({
      lang: "en",
      paymentMethod: null,
      publishableKey: undefined,
    });
    const serialized = JSON.stringify(data);
    expect(serialized).toContain('"paymentMethod":null');
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");
    expect(serialized).not.toContain(org.id);

    const zhHtml = renderPage(Page, org.id, {
      lang: "zh-CN",
      paymentMethod: data.paymentMethod,
    });
    expect(zhHtml).toMatch(/<h1[^>]*>付款方式<\/h1>/);
    expect(zhHtml).toContain("尚未绑定付款方式");
    expect(zhHtml).not.toContain("pm_");
    expect(zhHtml).not.toContain("cus_");

    const enHtml = renderPage(Page, org.id, {
      lang: "en",
      paymentMethod: data.paymentMethod,
    });
    expect(enHtml).toMatch(/<h1[^>]*>Payment method<\/h1>/);
    expect(enHtml).toContain("No payment method saved yet");
    expect(enHtml).not.toContain("pm_");
    expect(enHtml).not.toContain("cus_");
  });

  it("已绑定银行卡：.data 只下发 type / brand / last4，HTML 只渲染掩码信息，不泄露 pm_ / cus_ id", async () => {
    const { loader, Page, commitLogin, organizations } = await loadRoute();
    const org = await seedOrgActors();
    const saved = await bindPaymentMethod(organizations, org.id, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    expect(saved.customerId).toMatch(/^cus_/);
    expect(saved.paymentMethodId).toMatch(/^pm_/);

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = await loader(
      loaderArgs(org.id, { Cookie: cookie }, { dataRequest: true }),
    );

    expect(data.paymentMethod).toEqual({
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    expect(Object.keys(data.paymentMethod!)).toEqual(["type", "brand", "last4"]);
    const serialized = JSON.stringify(data);
    expect(serialized).toContain("4242");
    expect(serialized).toContain("visa");
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");
    expect(serialized).not.toContain(saved.paymentMethodId);
    expect(serialized).not.toContain(saved.customerId);
    expect(serialized).not.toContain(org.id);

    const zhHtml = renderPage(Page, org.id, {
      lang: "zh-CN",
      paymentMethod: data.paymentMethod,
    });
    expect(zhHtml).toMatch(/<h1[^>]*>付款方式<\/h1>/);
    expect(zhHtml).toMatch(/<dt[^>]*>类型<\/dt>/);
    expect(zhHtml).toMatch(/<dd[^>]*>银行卡<\/dd>/);
    expect(zhHtml).toMatch(/<dt[^>]*>品牌<\/dt>/);
    expect(zhHtml).toMatch(/<dd[^>]*>visa<\/dd>/);
    expect(zhHtml).toMatch(/<dt[^>]*>后 4 位<\/dt>/);
    expect(zhHtml).toMatch(/<dd[^>]*>4242<\/dd>/);
    expect(zhHtml).not.toContain("尚未绑定付款方式");
    expect(zhHtml).not.toContain("pm_");
    expect(zhHtml).not.toContain("cus_");
    expect(zhHtml).not.toContain(saved.paymentMethodId);
    expect(zhHtml).not.toContain(saved.customerId);

    const enHtml = renderPage(Page, org.id, {
      lang: "en",
      paymentMethod: data.paymentMethod,
    });
    expect(enHtml).toMatch(/<h1[^>]*>Payment method<\/h1>/);
    expect(enHtml).toMatch(/<dt[^>]*>Type<\/dt>/);
    expect(enHtml).toMatch(/<dd[^>]*>Card<\/dd>/);
    expect(enHtml).toMatch(/<dt[^>]*>Brand<\/dt>/);
    expect(enHtml).toMatch(/<dd[^>]*>visa<\/dd>/);
    expect(enHtml).toMatch(/<dt[^>]*>Last 4 digits<\/dt>/);
    expect(enHtml).toMatch(/<dd[^>]*>4242<\/dd>/);
    expect(enHtml).not.toContain("No payment method saved yet");
    expect(enHtml).not.toContain("pm_");
    expect(enHtml).not.toContain("cus_");
  });

  it("已绑定 NZ 银行账户：无 brand 字段，页面显示新西兰银行账户与后 4 位、不渲染品牌行，不含 pm_ / cus_", async () => {
    const { loader, Page, commitLogin, organizations } = await loadRoute();
    const org = await seedOrgActors();
    const saved = await bindPaymentMethod(organizations, org.id, {
      type: "nz_bank_account",
      last4: "0000",
    });
    expect(saved.customerId).toMatch(/^cus_/);
    expect(saved.paymentMethodId).toMatch(/^pm_/);

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(data.paymentMethod).toEqual({
      type: "nz_bank_account",
      last4: "0000",
    });
    expect("brand" in data.paymentMethod!).toBe(false);
    const serialized = JSON.stringify(data);
    expect(serialized).toContain("0000");
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");

    const zhHtml = renderPage(Page, org.id, {
      lang: "zh-CN",
      paymentMethod: data.paymentMethod,
    });
    expect(zhHtml).toMatch(/<dt[^>]*>类型<\/dt>/);
    expect(zhHtml).toMatch(/<dd[^>]*>新西兰银行账户<\/dd>/);
    expect(zhHtml).toMatch(/<dt[^>]*>后 4 位<\/dt>/);
    expect(zhHtml).toMatch(/<dd[^>]*>0000<\/dd>/);
    expect(zhHtml).not.toContain("品牌");
    expect(zhHtml).not.toContain("pm_");
    expect(zhHtml).not.toContain("cus_");

    const enHtml = renderPage(Page, org.id, {
      lang: "en",
      paymentMethod: data.paymentMethod,
    });
    expect(enHtml).toMatch(/<dt[^>]*>Type<\/dt>/);
    expect(enHtml).toMatch(/<dd[^>]*>NZ bank account<\/dd>/);
    expect(enHtml).toMatch(/<dt[^>]*>Last 4 digits<\/dt>/);
    expect(enHtml).toMatch(/<dd[^>]*>0000<\/dd>/);
    expect(enHtml).not.toContain("Brand");
  });

  it("纵深防御：即使网关摘要对象携带额外敏感键，loader 白名单过滤仍不下发 pm_ / cus_", async () => {
    const { loader, commitLogin, organizations } = await loadRoute();
    const org = await seedOrgActors();
    await bindPaymentMethod(organizations, org.id);
    const leakySummary = {
      type: "card" as const,
      brand: "mastercard",
      last4: "5555",
      id: "pm_should_not_leak",
      customerId: "cus_should_not_leak",
    };
    vi.spyOn(
      workerRouteState.gateway!,
      "getPaymentMethodSummary",
    ).mockResolvedValueOnce(leakySummary);

    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(data.paymentMethod).toEqual({
      type: "card",
      brand: "mastercard",
      last4: "5555",
    });
    const serialized = JSON.stringify(data);
    expect(serialized).toContain("5555");
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");
  });

  it("按用户语言偏好返回 lang，meta 随语言切换并缺省回落 en", async () => {
    const { loader, meta, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.lang).toBe("zh-CN");

    const metaArgs = (
      loaderData: Route.MetaArgs["loaderData"] | undefined,
    ): Route.MetaArgs =>
      ({
        loaderData,
        location: { pathname: "", search: "", hash: "", state: null, key: "" },
        params: { orgId: org.id },
        matches: [],
      }) as unknown as Route.MetaArgs;

    expect(meta(metaArgs({ lang: "zh-CN", paymentMethod: null, publishableKey: undefined }))).toEqual([
      { title: "付款方式 · Worko" },
    ]);
    expect(meta(metaArgs({ lang: "en", paymentMethod: null, publishableKey: undefined }))).toEqual([
      { title: "Payment method · Worko" },
    ]);
    expect(meta(metaArgs(undefined))).toEqual([
      { title: "Payment method · Worko" },
    ]);
  });
});

describe("/requester/organizations/:orgId/payment-method loader：Stripe 公钥（#1319）", () => {
  it("没配 STRIPE_PUBLISHABLE_KEY 时 publishableKey 为 undefined，配了下发（页面据此决定能否渲染 Payment Element）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    expect(
      (await loader(loaderArgs(org.id, { Cookie: cookie }))).publishableKey,
    ).toBeUndefined();

    workerRouteState.stripePublishableKey = "pk_test_1319";
    expect(
      (await loader(loaderArgs(org.id, { Cookie: cookie }))).publishableKey,
    ).toBe("pk_test_1319");
  });
});

describe("/requester/organizations/:orgId/payment-method 页面：绑定 / 替换 / 解绑入口（#1319、#1390；解绑确认框 #1943）", () => {
  it.each([
    { lang: "en" as const, bound: false, button: "Add payment method" },
    { lang: "zh-CN" as const, bound: false, button: "绑定付款方式" },
    { lang: "en" as const, bound: true, button: "Replace payment method" },
    { lang: "zh-CN" as const, bound: true, button: "替换付款方式" },
  ])(
    "$lang（已绑定=$bound）：恰好一个「$button」按钮；初始不渲染 Payment Element，也不带上一次的提示",
    async ({ lang, bound, button }) => {
      const { Page } = await loadRoute();
      const html = renderPage(
        Page,
        "00000000-0000-4000-8000-000000000131",
        {
          lang,
          paymentMethod: bound
            ? { type: "card", brand: "visa", last4: "4242" }
            : null,
          publishableKey: "pk_test_setup",
        },
      );

      // 先断言入口存在且唯一，下面的「不包含」才不是空过（#1101）。
      // 已绑定时多「解绑」触发按钮（#1390）与确认框的取消 / 确认按钮
      //（#1943，原生 <dialog> 在 SSR 关闭态也输出），绑定 / 替换按钮照旧
      // 恰好一个。
      expect(html.match(/<button/g)).toHaveLength(bound ? 4 : 1);
      expect(html).toMatch(
        new RegExp(`<button[^>]*type="button"[^>]*>${button}</button>`),
      );
      const dialogTitle =
        lang === "en"
          ? "Remove payment method?"
          : "确认解绑付款方式？";
      const dialogBody =
        lang === "en"
          ? "After removing, this Organization will have no payment method."
          : "解绑后这个企业就没有付款方式了。";
      const dialogConfirmLabel = lang === "en" ? "Remove" : "解绑";
      if (bound) {
        const removeLabel = lang === "en" ? "Remove" : "解绑";
        // 解绑不再直接提交（#1943）：触发按钮是 type=button，提交移进确认
        // 框的 onConfirm；页面不再有 intent=remove 的表单。
        expect(html).toMatch(
          new RegExp(`<button[^>]*type="button"[^>]*>${removeLabel}</button>`),
        );
        expect(html).not.toMatch(/type="submit"/);
        expect(html.match(/<dialog/g)).toHaveLength(1);
        const dialog = html.match(/<dialog[\s\S]*?<\/dialog>/)![0];
        // 关闭态不带 open 属性（带 open 会变成非模态并水合不一致）。
        expect(dialog.slice(0, dialog.indexOf(">"))).not.toContain("open");
        expect(dialog).toContain(dialogTitle);
        expect(dialog).toContain(dialogBody);
        expect(dialog).toMatch(
          new RegExp(`<button[^>]*>${dialogConfirmLabel}</button>`),
        );
      } else {
        expect(html).not.toMatch(/解绑/);
        expect(html).not.toMatch(/>Remove</);
        expect(html).not.toContain(dialogTitle);
        expect(html.match(/<dialog/g)).toBeNull();
      }
      // 绑定表单只在拿到 clientSecret 之后才渲染；解绑（#1943）不再有自己的
      // 表单，两种状态 SSR 里都没有 <form>。提示只在 action 返回后出现。
      expect(html.match(/<form/g) ?? []).toHaveLength(0);
      expect(html).not.toMatch(/name="intent"[^>]*value="remove"/);
      expect(html).not.toContain("seti_");
      expect(html).not.toContain("Payment method saved.");
      expect(html).not.toContain("Payment method removed.");
      expect(html).not.toContain("Payment method was changed.");
      expect(html).not.toContain("付款方式已被更改");
      expect(html).not.toContain("Payment gateway is not configured.");
      expect(html).not.toContain("Payment collection is not enabled.");
      // #1923 的两条新提示同样只在 action 返回后出现，SSR 标记里没有。
      expect(html).not.toContain("请稍后重试");
      expect(html).not.toContain("Please try again later.");
      expect(html).not.toContain("绑定失败");
      expect(html).not.toContain("Could not save payment method.");
    },
  );
});

// ───────────────────── action（#1319；解绑 #1390；#1923）─────────────────────
// 契约：intent=start 返回 { clientSecret }（响应头 private, no-store）或
// 503 { paymentsUnavailable: true }；intent=confirm 带 setupIntentId，
// 成功返回 { ok: true }；intent=remove 成功返回 { removeSuccess: true }，
// 撞上并发替换是 409 { paymentMethodChanged: true }。#1923 起：start /
// confirm 撞上网关幂等冲突是 409 { retryLater: true }，confirm 被命令层
// 拒（400 / 403）或网关故障（500）是 { bindFailed: true }——都按返回体
// 回、留在本页。这些返回体都不带 pm_ / cus_ id，clientSecret 只出现在
// start 的响应里。
/** action 里 data() 的返回（DataWithResponseInit）：读返回体与响应 init
 * （状态、头），写法同 login.test.ts。#1923 起也接 actionResult 带回的
 * 返回体（unknown——抛出的 Response 在调用处先按 instanceof 分流）。 */
function dataOf(result: unknown): {
  data: unknown;
  init: ResponseInit | null | undefined;
} {
  if (typeof result !== "object" || result === null || !("data" in result)) {
    throw new Error("预期返回 data()，实际是 Response");
  }
  const payload = result as { data: unknown; init?: ResponseInit };
  return { data: payload.data, init: payload.init };
}

/** 返回体必须是以 key 为键的对象，取出这个字段（顺带把 unknown 收窄）。 */
function fieldOf(result: { data: unknown }, key: string): unknown {
  if (
    typeof result.data === "object" &&
    result.data !== null &&
    key in result.data
  ) {
    return (result.data as Record<string, unknown>)[key];
  }
  throw new Error(`返回体里没有 ${key}：${JSON.stringify(result.data)}`);
}

/** 以管理员身份发起绑定，返回 Fake 网关的 SetupIntent id。 */
async function startSetupId(
  action: typeof route.action,
  orgId: string,
  cookie: string,
): Promise<string> {
  return setupIntentIdOf(
    fieldOf(await action(actionArgs(orgId, START, { cookie })), "clientSecret"),
  );
}

function actionArgs(
  orgId: string,
  body: URLSearchParams | FormData,
  options: {
    cookie?: string;
    /** null 表示不带 Origin（「拿不到同源证据」的用例）；默认同站 http://x。 */
    origin?: string | null;
    dataRequest?: boolean;
  } = {},
): Route.ActionArgs {
  const suffix = options.dataRequest ? ".data" : "";
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers.Cookie = options.cookie;
  }
  if (options.origin !== null) {
    headers.Origin = options.origin ?? "http://x";
  }
  return {
    request: new Request(
      `http://x/requester/organizations/${encodeURIComponent(orgId)}/payment-method${suffix}`,
      { method: "post", body, headers },
    ),
    params: { orgId },
    context: {},
  } as Route.ActionArgs;
}

const START = new URLSearchParams({ intent: "start" });
const REMOVE = new URLSearchParams({ intent: "remove" });

function confirmForm(setupIntentId: string): URLSearchParams {
  return new URLSearchParams({ intent: "confirm", setupIntentId });
}

/** Fake 网关的 clientSecret 以 intent id 开头、以 _secret_fake 结尾（与 Stripe 同形）。 */
function setupIntentIdOf(clientSecret: unknown): string {
  if (
    typeof clientSecret !== "string" ||
    !/^seti_fake_[0-9a-f-]+_secret_fake$/.test(clientSecret)
  ) {
    throw new Error(`不是 Fake 网关的 clientSecret：${String(clientSecret)}`);
  }
  return clientSecret.slice(0, -"_secret_fake".length);
}

function statusOf(caught: unknown): number | undefined {
  return (caught as { init?: ResponseInit }).init?.status;
}

/** action 抛出的（Response / DataWithResponseInit）捕下来；正常返回的
 * （#1923 起 confirm 的 409 / 400 / 403 / 500 按返回体回）原样带回。 */
async function actionResult(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (error) {
    return error;
  }
}

async function loginAdmin(): Promise<{
  cookie: string;
}> {
  return { cookie: await commitLogin(new Request("http://x/"), "requester-1") };
}

describe("/requester/organizations/:orgId/payment-method action：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])("未登录（$label）：302 到 /login，不碰网关", async ({ dataRequest }) => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const createCustomer = vi.spyOn(gateway, "createCustomer");

    for (const body of [START, REMOVE, confirmForm("seti_fake_1319")]) {
      const caught = await catchThrown(() =>
        action(actionArgs(org.id, body, { dataRequest })),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(302);
      expect((caught as Response).headers.get("Location")).toMatch(
        /\/login\?redirectTo=/,
      );
    }
    expect(createCustomer).not.toHaveBeenCalled();
    expect(gateway.setupIntents.size).toBe(0);
  });

  it.each([
    { userId: "worker-1", label: "Worker", confirmBindFailed: false },
    {
      userId: "operator-1",
      label: "Operator（finance）",
      confirmBindFailed: false,
    },
    {
      userId: "operator-2",
      label: "Operator（general）",
      confirmBindFailed: false,
    },
    {
      userId: "requester-member",
      label: "本 Organization 的普通 Member",
      confirmBindFailed: true,
    },
    {
      userId: "requester-outsider",
      label: "非成员 Requester",
      confirmBindFailed: true,
    },
  ])(
    "$label：start、confirm 与 remove 都是 403，不建 Customer / SetupIntent、不清已绑定的付款方式（页面与 .data）",
    async ({ userId, confirmBindFailed }) => {
      const { action, commitLogin, organizations } = await loadRoute();
      const repo = workerRouteState.repo!;
      const org = await seedOrgActors();
      // 先绑一张卡：remove 的 403 要证明它没被顺手清掉、网关没 detach。
      const saved = await bindPaymentMethod(organizations, org.id);
      const gateway = workerRouteState.gateway!;
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const customersBefore = gateway.customers.size;
      const intentsBefore = gateway.setupIntents.size;
      const createCustomer = vi.spyOn(gateway, "createCustomer");
      const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");
      const detach = vi.spyOn(gateway, "detachPaymentMethod");

      const confirmBody = confirmForm("seti_fake_1319");
      for (const dataRequest of [false, true]) {
        for (const body of [START, REMOVE, confirmBody]) {
          // 留在本页的 confirm 拒绝必须是返回体；其余拒绝必须仍是抛出——
          // 用 catchThrown（没抛就拿到 undefined 变红）区分两者。
          const returnsBindFailed = body === confirmBody && confirmBindFailed;
          const result = dataOf(
            returnsBindFailed
              ? await action(actionArgs(org.id, body, { cookie, dataRequest }))
              : await catchThrown(() =>
                  action(actionArgs(org.id, body, { cookie, dataRequest })),
                ),
          );
          // 都是 403。Worker / Operator 与 start / remove 的拒绝照旧抛出
          // （命令层 data(null, …)，返回体 null）；Member / 非成员 Requester
          // 的 confirm 被命令层拒，#1923 起按返回体回 { bindFailed: true }，
          // 留在本页不抛出。
          expect(result.init?.status).toBe(403);
          if (returnsBindFailed) {
            expect(result.data).toEqual({ bindFailed: true });
          } else {
            expect(result.data).toBeNull();
          }
        }
      }
      expect(createCustomer).not.toHaveBeenCalled();
      expect(getSetupIntent).not.toHaveBeenCalled();
      expect(detach).not.toHaveBeenCalled();
      expect(gateway.customers.size).toBe(customersBefore);
      expect(gateway.setupIntents.size).toBe(intentsBefore);
      expect((await repo.getOrganization(org.id))!.paymentMethod).toEqual(
        saved,
      );
    },
  );

  it.each([
    { label: "外站 Origin", origin: "https://evil.example" },
    { label: "Origin: null", origin: "null" },
    { label: "没有任何同源证据的头", origin: null },
  ])("跨站 POST（$label）：403 Response，管理员身份也不碰网关、不清已绑定的付款方式", async ({ origin }) => {
    const { action, organizations } = await loadRoute();
    const repo = workerRouteState.repo!;
    const org = await seedOrgActors();
    // 先绑一张卡：remove 被同源校验挡下时，绑定不能跟着被清掉。
    const saved = await bindPaymentMethod(organizations, org.id);
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const createCustomer = vi.spyOn(gateway, "createCustomer");
    const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    for (const body of [START, REMOVE, confirmForm("seti_fake_1319")]) {
      const caught = await catchThrown(() =>
        action(actionArgs(org.id, body, { cookie, origin })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(403);
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
    expect(createCustomer).not.toHaveBeenCalled();
    expect(getSetupIntent).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    expect(gateway.setupIntents.size).toBe(1);
    expect((await repo.getOrganization(org.id))!.paymentMethod).toEqual(saved);
  });
});

describe("/requester/organizations/:orgId/payment-method action：收款开关", () => {
  it("开关关闭（available=false）：start 返回 503 paymentsUnavailable，不建 Customer / SetupIntent（去掉开关检查会变红）", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();

    // 开关打开时同一管理员正常拿到 clientSecret：对照证明下面 503 来自开关门禁。
    const okStart = dataOf(
      await action(actionArgs(org.id, START, { cookie })),
    );
    expect(okStart.init?.status).toBeUndefined();
    expect(setupIntentIdOf(fieldOf(okStart, "clientSecret"))).toMatch(
      /^seti_fake_/,
    );
    const customersBefore = gateway.customers.size;
    const intentsBefore = gateway.setupIntents.size;
    expect(customersBefore).toBeGreaterThan(0);
    expect(intentsBefore).toBeGreaterThan(0);

    collectionStatus = { available: false, testMode: false };
    const createCustomer = vi.spyOn(gateway, "createCustomer");
    const createSetupIntent = vi.spyOn(gateway, "createSetupIntent");

    for (const dataRequest of [false, true]) {
      const blocked = dataOf(
        await action(actionArgs(org.id, START, { cookie, dataRequest })),
      );
      expect(blocked.init?.status).toBe(503);
      expect(blocked.data).toEqual({ paymentsUnavailable: true });
    }
    expect(createCustomer).not.toHaveBeenCalled();
    expect(createSetupIntent).not.toHaveBeenCalled();
    expect(gateway.customers.size).toBe(customersBefore);
    expect(gateway.setupIntents.size).toBe(intentsBefore);
  });

  it("开关关闭时仍先走门禁：未登录 302、Worker 403，不落到 503", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    collectionStatus = { available: false, testMode: false };

    const anon = await catchThrown(() => action(actionArgs(org.id, START)));
    expect(anon).toBeInstanceOf(Response);
    expect((anon as Response).status).toBe(302);

    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const worker = await catchThrown(() =>
      action(actionArgs(org.id, START, { cookie })),
    );
    expect(statusOf(worker)).toBe(403);
  });
});

describe("/requester/organizations/:orgId/payment-method action：绑定流程", () => {
  it("管理员 start → confirm：先绑定 NZ BECS，再替换成卡；actionData 与 loader 都不含 pm_ / cus_，confirm 的响应不带 clientSecret", async () => {
    const { action, loader } = await loadRoute();
    const repo = workerRouteState.repo!;
    const org = await seedOrgActors();
    const { cookie } = await loginAdmin();
    expect((await repo.getOrganization(org.id))!.paymentMethod).toBeUndefined();

    const round = async (
      paymentMethod: Parameters<FakePaymentGateway["completeSetupIntent"]>[1],
      expected: { type: string; brand?: string; last4: string },
    ) => {
      const started = dataOf(
        await action(actionArgs(org.id, START, { cookie })),
      );
      // 响应体只有 clientSecret 这一个键，且禁止缓存（clientSecret 是付款要素）。
      expect(started.init?.status).toBeUndefined();
      expect(started.init?.headers).toEqual({
        "Cache-Control": "private, no-store",
      });
      const clientSecret = String(fieldOf(started, "clientSecret"));
      const setupIntentId = setupIntentIdOf(clientSecret);
      expect(Object.keys(started.data as object).sort()).toEqual([
        "clientSecret",
      ]);

      await workerRouteState.gateway!.completeSetupIntent(
        setupIntentId,
        paymentMethod,
      );
      const confirmed = dataOf(
        await action(actionArgs(org.id, confirmForm(setupIntentId), { cookie })),
      );
      expect(confirmed.init?.status).toBeUndefined();
      expect(Object.keys(confirmed.data as object)).toEqual(["ok"]);

      // 库里确实存了 Stripe 的 id（否则下面的「不泄露」是空过）。
      const stored = (await repo.getOrganization(org.id))!.paymentMethod!;
      expect(stored.customerId).toMatch(/^cus_/);
      expect(stored.paymentMethodId).toMatch(/^pm_/);

      // 两个响应加起来只出现 clientSecret 里的 seti_，没有任何 pm_ / cus_；
      // clientSecret 本身只在 start 的响应里。
      const actionData = JSON.stringify({
        started: started.data,
        confirmed: confirmed.data,
      });
      expect(actionData).not.toContain(stored.customerId);
      expect(actionData).not.toContain(stored.paymentMethodId);
      expect(actionData).not.toContain("pm_");
      expect(actionData).not.toContain("cus_");
      // clientSecret 是完整串（seti_…_secret_fake），确认响应里连前缀都没有。
      expect(clientSecret).toMatch(/^seti_fake_.*_secret_fake$/);
      expect(JSON.stringify(confirmed.data)).not.toContain(clientSecret);
      expect(JSON.stringify(confirmed.data)).not.toContain("seti_");

      // confirm 后 loader 下发新的掩码，同样不含 id、orgId 和 clientSecret。
      const loaded = await loader(loaderArgs(org.id, { Cookie: cookie }));
      expect(loaded.paymentMethod).toEqual(expected);
      const loaderData = JSON.stringify(loaded);
      expect(loaderData).not.toContain(stored.customerId);
      expect(loaderData).not.toContain(stored.paymentMethodId);
      expect(loaderData).not.toContain("pm_");
      expect(loaderData).not.toContain("cus_");
      expect(loaderData).not.toContain("seti_");
      expect(loaderData).not.toContain(org.id);
    };

    await round(
      { type: "nz_bank_account", last4: "5555" },
      { type: "nz_bank_account", last4: "5555" },
    );
    await round(undefined, { type: "card", brand: "visa", last4: "4242" });
  });

  it("管理员 intent=remove：库里 PaymentMethod 清空（Customer id 保留）、网关 detach，页面显示「解绑」按钮且解绑后回到未绑定；actionData 与 loader 都不含 pm_ / cus_", async () => {
    const { action, loader, Page, organizations } = await loadRoute();
    const repo = workerRouteState.repo!;
    const gateway = workerRouteState.gateway!;
    const org = await seedOrgActors();
    const saved = await bindPaymentMethod(organizations, org.id, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    const { cookie } = await loginAdmin();

    // 解绑前：loader 下发掩码，页面恰好一个「解绑」按钮（zh 与 en 各一次，
    // 按元素断言）。
    const boundData = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(boundData.paymentMethod).toEqual({
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    for (const [lang, removeLabel] of [
      ["zh-CN", "解绑"],
      ["en", "Remove"],
    ] as const) {
      const html = renderPage(Page, org.id, {
        lang,
        paymentMethod: boundData.paymentMethod,
      });
      expect(html).toMatch(/<dd[^>]*>4242<\/dd>/);
      // 确认框（#1943）的标题、正文、确认按钮也带「解绑 / Remove」，整段
      // HTML 计数会把别的元素算进来：入口按钮与确认框元素各自按元素断言。
      expect(
        html.match(
          new RegExp(`<button[^>]*type="button"[^>]*>${removeLabel}</button>`, "g"),
        ),
      ).toHaveLength(1);
      const dialog = html.match(/<dialog[\s\S]*?<\/dialog>/)![0];
      expect(dialog).toContain(
        removeLabel === "解绑" ? "确认解绑付款方式？" : "Remove payment method?",
      );
      expect(dialog).toContain(
        removeLabel === "解绑"
          ? "解绑后这个企业就没有付款方式了。"
          : "After removing, this Organization will have no payment method.",
      );
      // 未绑定的空状态和这条提示都只在解绑后出现。
      expect(html).not.toContain("尚未绑定付款方式");
      expect(html).not.toContain("No payment method saved yet");
    }

    const removed = dataOf(
      await action(actionArgs(org.id, REMOVE, { cookie })),
    );
    expect(removed.init?.status).toBeUndefined();
    expect(removed.data).toEqual({ removeSuccess: true });

    // 库里确实清了：PaymentMethod 删掉，Customer id 保留（解绑不清 Customer）。
    expect((await repo.getOrganization(org.id))!.paymentMethod).toBeUndefined();
    expect(await repo.getOrganizationStripeCustomerId(org.id)).toBe(
      saved.customerId,
    );
    // 网关上 detach（去掉 detach 或换成只在库里清空时这里变红）。
    expect(
      await gateway.getPaymentMethodCustomerId(saved.paymentMethodId),
    ).toBeUndefined();

    // loader 回到未绑定，页面渲染空状态。
    const loaded = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(loaded.paymentMethod).toBeNull();
    const html = renderPage(Page, org.id, {
      lang: "zh-CN",
      paymentMethod: loaded.paymentMethod,
    });
    expect(html).toContain("尚未绑定付款方式");
    expect(html).not.toMatch(new RegExp(`<button[^>]*>解绑</button>`));

    // actionData 与 loader 响应都不含 pm_ / cus_。
    const actionData = JSON.stringify(removed.data);
    expect(actionData).not.toContain("pm_");
    expect(actionData).not.toContain("cus_");
    const loaderData = JSON.stringify(loaded);
    expect(loaderData).not.toContain(saved.paymentMethodId);
    expect(loaderData).not.toContain(saved.customerId);
    expect(loaderData).not.toContain("pm_");
    expect(loaderData).not.toContain("cus_");
  });

  it("解绑撞上并发替换（#1389）：action 返回 409 { paymentMethodChanged: true }，库保持并发方的值、并发方的 pm 仍挂在 Customer 上；页面提示刷新重试（zh 与 en），响应不含 pm_ / cus_", async () => {
    const { action, organizations } = await loadRoute();
    const repo = workerRouteState.repo!;
    const gateway = workerRouteState.gateway!;
    const org = await seedOrgActors();
    // 照 commands.test.ts「解绑撞上并发替换」的造法：先绑定第一张并留下旧
    // 快照，并发方完成第二个 SetupIntent，解绑命令读到的仍是旧快照。
    const first = await bindPaymentMethod(organizations, org.id, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    const stale = await repo.getOrganization(org.id);
    const admin = (await repo.getUser("requester-1")) as User;
    await organizations.startPaymentMethodSetup(admin, org.id);
    const secondIntentId = [...gateway.setupIntents.keys()].at(-1)!;
    await gateway.completeSetupIntent(secondIntentId, {
      type: "card",
      brand: "visa",
      last4: "0002",
    });
    const second = gateway.setupIntents.get(secondIntentId)!.paymentMethodId!;
    expect(second).not.toBe(first.paymentMethodId);
    // 并发方带着同一个旧值先写了库；action 里 core removePaymentMethod 的
    // 第一次 getOrganization 就落在这次 spy 上，mock 一次够。
    vi.spyOn(repo, "getOrganization").mockImplementationOnce(async () => {
      await repo.setOrganizationPaymentMethod(
        org.id,
        second,
        first.paymentMethodId,
      );
      return stale;
    });
    const { cookie } = await loginAdmin();

    // 409 由 action 按标记返回（不抛出）；实现若改回原样再抛，这里直接
    // 变红。
    const conflict = await action(actionArgs(org.id, REMOVE, { cookie }));

    // 409，返回体只有 paymentMethodChanged 标记（不是 500，也不静默成功）。
    expect(statusOf(conflict)).toBe(409);
    expect(dataOf(conflict).data).toEqual({ paymentMethodChanged: true });
    const serialized = JSON.stringify(dataOf(conflict).data);
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");

    // 库是并发方的值，它仍挂在 Customer 上；第一张没被顺手 detach。
    const customerId = await repo.getOrganizationStripeCustomerId(org.id);
    expect((await repo.getOrganization(org.id))?.paymentMethod).toEqual({
      customerId,
      paymentMethodId: second,
    });
    expect(await gateway.getPaymentMethodCustomerId(second)).toBe(customerId);
    expect(
      await gateway.getPaymentMethodCustomerId(first.paymentMethodId),
    ).toBeDefined();

    // 页面提示按验收标准原文（zh 与 en 各一次，role="alert" 恰好一个）。
    for (const [lang, changedText] of [
      ["zh-CN", "付款方式已被更改，请刷新后重试"],
      ["en", "Payment method was changed. Please refresh and try again."],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(route.NoticeAlert, {
          notice: "paymentMethodChanged",
          lang,
        }),
      );
      expect(html.match(/role="alert"/g)).toHaveLength(1);
      expect(html).toContain(changedText);
    }
  });

  it("confirm 被命令层拒绝：按返回体 { bindFailed: true } 留在本页（没成功 400、别的 Organization 的 400、形状不对 403），状态原样返回，不落库", async () => {
    const { action } = await loadRoute();
    const repo = workerRouteState.repo!;
    const gateway = workerRouteState.gateway!;
    const org = await seedOrgActors();
    // 第二个 Organization，同一位管理员：它的 SetupIntent 不是本 org 的。
    const otherOrg = await repo.createOrganizationWithAdmin(
      {
        name: "Second Org Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-06-01T08:00:00Z"),
      },
      "requester-1",
    );
    const { cookie } = await loginAdmin();
    const startFor = (orgId: string): Promise<string> =>
      startSetupId(action, orgId, cookie);
    const pendingId = await startFor(org.id);
    const otherOrgIntentId = await startFor(otherOrg.id);
    await gateway.completeSetupIntent(otherOrgIntentId);
    // #1923 起不再抛出：返回体只有 bindFailed 标记，状态原样带回。
    const confirmStatus = async (
      setupIntentId: string,
    ): Promise<number | undefined> => {
      const result = dataOf(
        await action(
          actionArgs(org.id, confirmForm(setupIntentId), { cookie }),
        ),
      );
      expect(result.data).toEqual({ bindFailed: true });
      return result.init?.status;
    };

    // SetupIntent 还没成功（客户端没在 Stripe 那边完成）。
    expect(await confirmStatus(pendingId)).toBe(400);
    // 成功了，但属于另一个 Organization 的 Customer。
    expect(await confirmStatus(otherOrgIntentId)).toBe(400);

    // 形状不像 SetupIntent id：命令层在碰网关之前挡下。
    const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");
    for (const value of [
      "",
      "seti_",
      "SETI_123",
      "seti_123\n",
      "pm_fake_1",
      `seti_${"a".repeat(200)}`,
    ]) {
      expect(await confirmStatus(value)).toBe(403);
    }
    expect(getSetupIntent).not.toHaveBeenCalled();
    expect((await repo.getOrganization(org.id))!.paymentMethod).toBeUndefined();
  });

  it.each(allMaliciousStrings)(
    "setupIntentId 恶意输入（$label）：按返回体回 403 { bindFailed: true }，不碰网关",
    async ({ value }) => {
      const { action } = await loadRoute();
      const org = await seedOrgActors();
      const gateway = workerRouteState.gateway!;
      const { cookie } = await loginAdmin();
      const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");

      const result = dataOf(
        await action(actionArgs(org.id, confirmForm(value), { cookie })),
      );

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ bindFailed: true });
      expect(getSetupIntent).not.toHaveBeenCalled();
    },
  );

  it("未知 intent、请求体不是表单：400，不碰网关", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const createCustomer = vi.spyOn(gateway, "createCustomer");
    const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");

    const notForm = new Request(
      "http://x/requester/organizations/" +
        encodeURIComponent(org.id) +
        "/payment-method",
      {
        method: "post",
        body: "{}",
        headers: { "Content-Type": "application/json", Origin: "http://x", Cookie: cookie },
      },
    );
    const bodies: Array<
      URLSearchParams | FormData | { request: Request }
    > = [
      new URLSearchParams(),
      new URLSearchParams({ intent: "" }),
      new URLSearchParams({ intent: "Start" }),
      { request: notForm },
    ];
    let index = 0;
    for (const body of bodies) {
      const caught = await catchThrown(() =>
        "request" in body
          ? action({ request: body.request, context: {} } as Route.ActionArgs)
          : action(actionArgs(org.id, body, { cookie })),
      );
      expect(statusOf(caught), `第 ${index} 个请求体`).toBe(400);
      index += 1;
    }
    expect(createCustomer).not.toHaveBeenCalled();
    expect(getSetupIntent).not.toHaveBeenCalled();
    expect(gateway.setupIntents.size).toBe(0);
  });

  // #3309：缺 setupIntentId 或值不是字符串（格式错误）不再抛 400——
  // fetcher 抛错落进错误边界，页面上没有本页提示；改按 400 返回
  // { bindFailed: true }，页面留在原地提示「绑定失败」。
  it.each([
    { label: "缺 setupIntentId", body: new URLSearchParams({ intent: "confirm" }) },
    {
      label: "setupIntentId 不是字符串",
      body: (() => {
        const withFile = new FormData();
        withFile.set("intent", "confirm");
        withFile.set(
          "setupIntentId",
          new File(["x"], "pm.txt", { type: "text/plain" }),
        );
        return withFile;
      })(),
    },
  ])(
    "confirm $label：400 { bindFailed: true }，留在本页提示，不碰网关",
    async ({ body }) => {
      const { action } = await loadRoute();
      const org = await seedOrgActors();
      const gateway = workerRouteState.gateway!;
      const { cookie } = await loginAdmin();
      const createCustomer = vi.spyOn(gateway, "createCustomer");
      const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");

      const result = dataOf(
        await action(actionArgs(org.id, body, { cookie })),
      );

      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ bindFailed: true });
      expect(createCustomer).not.toHaveBeenCalled();
      expect(getSetupIntent).not.toHaveBeenCalled();
      expect(gateway.setupIntents.size).toBe(0);
    },
  );
});

describe("/requester/organizations/:orgId/payment-method action：网关故障只记错误名", () => {
  // console.error 的 spy 必须还原：留到后面的用例会吞掉它们的输出，
  // 再次 spy 时拿到的还是同一个 mock，调用次数会累加。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("start 时网关报错（文案带 cus_ id）：500，日志恰好一条、只有错误名", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(gateway, "createSetupIntent").mockRejectedValueOnce(
      new Error("customer not found: cus_x"),
    );

    const caught = await catchThrown(() =>
      action(actionArgs(org.id, START, { cookie })),
    );

    expect(statusOf(caught)).toBe(500);
    // 先断言调用次数再比对完整参数：记 message、打整个 error 对象或多打
    // 一条都变红（#1096）。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      ["organization payment method action failed", "Error"],
    ]);
  });

  // #1943（按 2026-12-17 的 sandcastle:decided 评论收窄）：#1243 定下 detach
  // 失败只记日志、命令照样成功，不改行为；remove 的 500 分支由下一条
  // 「仓库写入抛错」覆盖。
  it("remove 时网关 detach 抛错（文案带 pm_ id）：仍返回 200 { removeSuccess: true }、库已清空，日志恰好一条、只记错误名", async () => {
    const { action, organizations } = await loadRoute();
    const repo = workerRouteState.repo!;
    const org = await seedOrgActors();
    const saved = await bindPaymentMethod(organizations, org.id, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    const { cookie } = await loginAdmin();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(
      workerRouteState.gateway!,
      "detachPaymentMethod",
    ).mockRejectedValueOnce(new Error(`detach failed for ${saved.paymentMethodId}`));

    const result = dataOf(
      await action(actionArgs(org.id, REMOVE, { cookie })),
    );

    // remove 不掉进错误页（改回 detach 失败抛 500 这条就变红），返回 200。
    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toEqual({ removeSuccess: true });
    // 库里的在用值已经清掉了，网关侧失败不回滚。
    expect((await repo.getOrganization(org.id))!.paymentMethod).toBeUndefined();
    // 文案带付款方式 id：只记错误名，记 message、多打一条都变红（#1096）。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      [`payment method detach ${org.id}: Error`],
    ]);
  });

  it("remove 时仓库写入抛错（文案带 pm_ id）：action 抛 500，日志恰好一条、只有错误名", async () => {
    const { action, organizations } = await loadRoute();
    const org = await seedOrgActors();
    await bindPaymentMethod(organizations, org.id, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    const { cookie } = await loginAdmin();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(
      workerRouteState.repo!,
      "setOrganizationPaymentMethod",
    ).mockRejectedValueOnce(new Error("write failed for pm_x"));

    const caught = await catchThrown(() =>
      action(actionArgs(org.id, REMOVE, { cookie })),
    );

    expect(statusOf(caught)).toBe(500);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      ["organization payment method action failed", "Error"],
    ]);
  });

  it("confirm 时网关抛的不是 Error（字符串带 pm_ id）：按返回体回 500 { bindFailed: true } 留在本页，日志只记类型名", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const setupIntentId = await startSetupId(action, org.id, cookie);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(gateway, "getSetupIntent").mockRejectedValueOnce(
      "stripe unavailable for pm_y",
    );

    const result = dataOf(
      await action(actionArgs(org.id, confirmForm(setupIntentId), { cookie })),
    );

    expect(result.init?.status).toBe(500);
    expect(result.data).toEqual({ bindFailed: true });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      ["organization payment method action failed", "string"],
    ]);
  });

  it("命令层定好的状态（Member 403、SetupIntent 没成功 400）不是故障：不记日志", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const adminCookie = await loginAdmin();
    const setupIntentId = await startSetupId(
      action,
      org.id,
      adminCookie.cookie,
    );
    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const forbidden = await catchThrown(() =>
      action(actionArgs(org.id, START, { cookie: memberCookie })),
    );
    // confirm 被命令层拒（400）自 #1923 起按返回体回，不再抛出。
    const rejected = dataOf(
      await action(
        actionArgs(org.id, confirmForm(setupIntentId), {
          cookie: adminCookie.cookie,
        }),
      ),
    );

    expect(statusOf(forbidden)).toBe(403);
    expect(rejected.init?.status).toBe(400);
    expect(rejected.data).toEqual({ bindFailed: true });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(gateway.setupIntents.size).toBe(1);
  });

  it("start 撞上网关幂等冲突（#1923）：返回 409 { retryLater: true } 留在本页，日志恰好一条、只有错误名", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(gateway, "createSetupIntent").mockRejectedValueOnce(
      new GatewayIdempotencyConflictError(),
    );

    // 直接 await（不经 actionResult）：409 必须是返回体，退化成 throw 会
    // 掉进错误页——那样这里直接抛错变红。
    const result: unknown = await action(actionArgs(org.id, START, { cookie }));

    // 409 而不是 500：识别逻辑去掉（或改成按 error.name / statusCode 识别）
    // 这条就变红。
    expect(statusOf(result)).toBe(409);
    const payload = dataOf(result);
    expect(payload.data).toEqual({ retryLater: true });
    // 返回体只带标记：网关与命令层的报错文案带 cus_ / seti_ id，不能下发。
    const serialized = JSON.stringify(payload.data);
    expect(serialized).not.toContain("cus_");
    expect(serialized).not.toContain("seti_");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      [
        "organization payment method action failed",
        "GatewayIdempotencyConflictError",
      ],
    ]);
  });

  it("confirm 撞上网关幂等冲突（#1923）：返回 409 { retryLater: true } 留在本页，日志恰好一条、只有错误名", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const setupIntentId = await startSetupId(action, org.id, cookie);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(gateway, "getSetupIntent").mockRejectedValueOnce(
      new GatewayIdempotencyConflictError(),
    );

    // 直接 await：409 必须是返回体，不能是抛出（同上一条）。
    const result: unknown = await action(
      actionArgs(org.id, confirmForm(setupIntentId), { cookie }),
    );

    expect(statusOf(result)).toBe(409);
    const payload = dataOf(result);
    expect(payload.data).toEqual({ retryLater: true });
    expect(JSON.stringify(payload.data)).not.toContain("seti_");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls).toEqual([
      [
        "organization payment method action failed",
        "GatewayIdempotencyConflictError",
      ],
    ]);
  });

  it("start 时抛的普通 Error 就算 name 相同（不是端口的错误类型）：仍抛 500，不按 error.name 识别", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();
    const gateway = workerRouteState.gateway!;
    const { cookie } = await loginAdmin();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // 网关自己的故障偶尔会顶着一个相同的 name：只有 instanceof 端口错误
    // 才算幂等冲突，其他照旧 500（按 name 字符串识别这条就变红）。
    const imposter = new Error("customer not found: cus_x");
    imposter.name = "GatewayIdempotencyConflictError";
    vi.spyOn(gateway, "createSetupIntent").mockRejectedValueOnce(imposter);

    const caught = await catchThrown(() =>
      action(actionArgs(org.id, START, { cookie })),
    );

    expect(statusOf(caught)).toBe(500);
    expect(errorSpy.mock.calls).toEqual([
      [
        "organization payment method action failed",
        "GatewayIdempotencyConflictError",
      ],
    ]);
  });
});

describe("/requester/organizations/:orgId/payment-method 页面：action 返回体 → 提示（#1923）", () => {
  it("noticeFromActionData：retryLater / bindFailed / ok / 其余标记的映射，无标记与 undefined 时页面不动", () => {
    expect(route.noticeFromActionData({ retryLater: true })).toBe("retryLater");
    expect(route.noticeFromActionData({ bindFailed: true })).toBe("bindFailed");
    expect(route.noticeFromActionData({ ok: true })).toBe("bindSuccess");
    expect(route.noticeFromActionData({ paymentsUnavailable: true })).toBe(
      "paymentsUnavailable",
    );
    expect(route.noticeFromActionData({ paymentMethodChanged: true })).toBe(
      "paymentMethodChanged",
    );
    expect(route.noticeFromActionData({ removeSuccess: true })).toBe(
      "removeSuccess",
    );
    // start 成功的返回体不是提示（它要打开表单，由页面单独处理）。
    expect(
      route.noticeFromActionData({ clientSecret: "seti_x_secret_fake" }),
    ).toBeUndefined();
    expect(route.noticeFromActionData(undefined)).toBeUndefined();
    expect(route.noticeFromActionData("not an object")).toBeUndefined();
    expect(route.noticeFromActionData({ ok: false })).toBeUndefined();
  });

  it("removeOutcome（#1943）：removeSuccess 要关掉替换表单；paymentMethodChanged 只提示、不关表单；undefined 与无标记返回体什么都不变", () => {
    // 解绑成功：提示 + 关表单（去掉 closeSetupForm 这条就变红）。
    expect(route.removeOutcome({ removeSuccess: true })).toEqual({
      notice: "removeSuccess",
      closeSetupForm: true,
    });
    // 409：提示刷新重试，表单留给刷新后按新状态处理。
    expect(route.removeOutcome({ paymentMethodChanged: true })).toEqual({
      notice: "paymentMethodChanged",
      closeSetupForm: false,
    });
    // remove 的 403 / 500 是抛出的（错误页接住），到不了 effect；fetcher
    // 未提交过（undefined）与没有可识别标记的返回体什么都不变。
    expect(route.removeOutcome(undefined)).toEqual({
      notice: undefined,
      closeSetupForm: false,
    });
    expect(route.removeOutcome("not an object")).toEqual({
      notice: undefined,
      closeSetupForm: false,
    });
    // 只有 removeSuccess 关表单：confirm 成功（{ ok: true }）不在 remove
    // fetcher 的返回体里，就算混进来也不关表单。
    expect(route.removeOutcome({ ok: true })).toEqual({
      notice: "bindSuccess",
      closeSetupForm: false,
    });
  });

  it("NoticeAlert：409 的「请稍后重试」与 confirm 失败的「绑定失败」按元素显示（zh 与 en，role=alert 恰好一个）", () => {
    for (const [notice, lang, text] of [
      ["retryLater", "zh-CN", "有另一个请求正在处理，请稍后重试"],
      [
        "retryLater",
        "en",
        "Another request is in progress. Please try again later.",
      ],
      ["bindFailed", "zh-CN", "绑定失败，请核对信息后重试。"],
      [
        "bindFailed",
        "en",
        "Could not save payment method. Please check your details and try again.",
      ],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(route.NoticeAlert, { notice, lang }),
      );
      expect(html.match(/role="alert"/g)).toHaveLength(1);
      expect(html).toContain(text);
    }
  });
});

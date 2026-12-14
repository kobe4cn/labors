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
import { randomUUID } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakePaymentGateway } from "../core/fakes";
import type { OperatorPermission, PaymentMethodSummary, User } from "../core/ports";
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
    expect(data).toEqual({ lang: "en", paymentMethod: null });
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

    expect(meta(metaArgs({ lang: "zh-CN", paymentMethod: null }))).toEqual([
      { title: "付款方式 · Labors" },
    ]);
    expect(meta(metaArgs({ lang: "en", paymentMethod: null }))).toEqual([
      { title: "Payment method · Labors" },
    ]);
    expect(meta(metaArgs(undefined))).toEqual([
      { title: "Payment method · Labors" },
    ]);
  });
});

// /requester/organizations（「我的 Organization」列表，#2177）的 loader 与页面：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general / 空权限 / 脏权限）403。
// 2. 列表：只列本人所属的 Organization，每行名称 + 本人角色（管理员 /
//    Member）；不属于任何 Organization 时显示空状态。loader 只调一次按用户
//    查成员关系的仓库方法，不随 Organization 数量增长。
// 3. 每一行都有指向该 Organization 工单页 /requester/organizations/<id>/jobs
//    的「工单」链接（#2182，全体 Member 可见）；管理员行再有成员页、
//    工人标记页（#3918）与付款方式页链接，Member 行没有这三个链接。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { OperatorPermission } from "../core/ports";
import { linkHrefsByName } from "../test/markup";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.organizations";

import { commitLogin } from "../auth/session.server";
import * as route from "./requester.organizations";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

function loaderArgs(
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  return {
    request: new Request(`http://x/requester/organizations${suffix}`, {
      headers,
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** requester-1 是 Demo Organization Ltd 的管理员，requester-member 是 Member，requester-outsider 不属于任何 Organization。 */
async function seedActors() {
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
      name: "Demo Organization Ltd",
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

async function cookieFor(userId: string): Promise<string> {
  return commitLogin(new Request("http://x/"), userId);
}

type LoaderData = Awaited<ReturnType<typeof route.loader>>;

function renderPage(hydration: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/organizations",
      Component: route.default as ComponentType,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/requester/organizations"],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

/** 列表行：带 data-organization-row 的 <li> 整段。 */
function rows(html: string): string[] {
  return html.match(/<li[^>]*data-organization-row[^>]*>.*?<\/li>/g) ?? [];
}

describe("/requester/organizations loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])("未登录（$label）：302 到 /login，带回跳地址", async ({ dataRequest }) => {
    await seedActors();
    const caught = await catchThrown(() =>
      route.loader(loaderArgs({}, { dataRequest })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/organizations"),
    );
  });

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
    await seedActors();
    const cookie = await cookieFor(userId);

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, { dataRequest })),
      );
      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });

  it("Operator 权限列为空值或脏值（大小写 / 空格 / 未知值）：页面与 .data 请求均为 403", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "op-empty",
      phone: "+64210000021",
      role: "operator",
    });
    const emptyCookie = await cookieFor("op-empty");
    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: emptyCookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    const baseOp = (await repo.getUser("operator-1"))!;
    const opCookie = await cookieFor("operator-1");
    for (const dirty of ["FINANCE", " finance ", "superadmin"]) {
      const spy = vi.spyOn(repo, "getUser").mockResolvedValue({
        ...baseOp,
        operatorPermission: dirty as OperatorPermission,
      });
      try {
        for (const dataRequest of [false, true]) {
          const caught = await catchThrown(() =>
            route.loader(loaderArgs({ Cookie: opCookie }, { dataRequest })),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });
});

describe("/requester/organizations：列表与空状态", () => {
  it.each([
    { lang: "zh-CN" as const, roleLabel: "管理员" },
    { lang: "en" as const, roleLabel: "Admin" },
  ])(
    "$lang：requester-1 看到唯一一行「Demo Organization Ltd · $roleLabel」，.data 只带 orgId / name / role",
    async ({ lang, roleLabel }) => {
      const org = await seedActors();
      await workerRouteState.repo!.updateUserLang("requester-1", lang);
      const cookie = await cookieFor("requester-1");

      const pageData = await route.loader(loaderArgs({ Cookie: cookie }));
      const dataReq = await route.loader(
        loaderArgs({ Cookie: cookie }, { dataRequest: true }),
      );
      expect(pageData).toEqual({
        lang,
        organizations: [
          { orgId: org.id, name: "Demo Organization Ltd", role: "admin" },
        ],
      });
      expect(dataReq).toEqual(pageData);

      const html = renderPage(pageData);
      const all = rows(html);
      expect(all).toHaveLength(1);
      expect(all[0]).toContain("Demo Organization Ltd");
      expect(all[0]).toMatch(
        new RegExp(`<span[^>]*data-organization-role[^>]*>${roleLabel}</span>`),
      );
    },
  );

  it("Member 看到同一行，角色是 Member", async () => {
    await seedActors();
    const cookie = await cookieFor("requester-member");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    const all = rows(html);
    expect(all).toHaveLength(1);
    expect(all[0]).toContain("Demo Organization Ltd");
    expect(all[0]).toMatch(
      /<span[^>]*data-organization-role[^>]*>Member<\/span>/,
    );
  });

  it.each([
    { lang: "zh-CN" as const, empty: "你还没有加入任何企业" },
    {
      lang: "en" as const,
      empty: "You haven&#x27;t joined any Organization yet",
    },
  ])(
    "$lang：不属于任何 Organization 的 Requester 看到空状态，没有列表行",
    async ({ lang, empty }) => {
      await seedActors();
      await workerRouteState.repo!.updateUserLang("requester-outsider", lang);
      const cookie = await cookieFor("requester-outsider");
      const data = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(data.organizations).toEqual([]);

      const html = renderPage(data);
      expect(html).toMatch(new RegExp(`<p[^>]*>${empty}</p>`));
      expect(rows(html)).toHaveLength(0);
    },
  );

  it("有列表时不显示空状态", async () => {
    await seedActors();
    const cookie = await cookieFor("requester-1");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));
    expect(rows(html)).toHaveLength(1);
    expect(html).not.toContain("joined any Organization");
  });

  it("查库次数固定：1 个与 4 个 Organization 时成员关系都只查一次，不逐个查组织或成员", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");
    const spies = [
      "getOrganization",
      "isOrganizationMember",
      "getOrganizationMember",
      "listOrganizationMembers",
    ]
      .filter(
        (name) =>
          typeof (repo as unknown as Record<string, unknown>)[name] ===
          "function",
      )
      .map((name) =>
        vi.spyOn(repo as unknown as Record<string, () => unknown>, name),
      );

    for (const extra of [0, 3]) {
      for (let i = 0; i < extra; i++) {
        await repo.createOrganizationWithAdmin(
          {
            name: `Extra ${i} Ltd`,
            nzbn: `942903568120${i}`,
            createdAt: new Date("2026-06-02T08:00:00Z"),
          },
          "requester-1",
        );
      }
      const memberships = vi.spyOn(repo, "listOrganizationMembershipsForUser");
      const data = await route.loader(loaderArgs({ Cookie: cookie }));
      expect(data.organizations).toHaveLength(1 + extra);
      expect(memberships).toHaveBeenCalledTimes(1);
      expect(memberships).toHaveBeenCalledWith("requester-1");
      memberships.mockRestore();
    }
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});

describe("/requester/organizations：付款方式链接只给管理员", () => {
  it("管理员行有指向 /requester/organizations/<id>/payment-method 的「付款方式」链接", async () => {
    const org = await seedActors();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const cookie = await cookieFor("requester-1");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    const all = rows(html);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatch(
      new RegExp(
        `<a[^>]*href="/requester/organizations/${org.id}/payment-method"[^>]*>付款方式</a>`,
      ),
    );
    // 管理员的行还有指向成员页的「成员」链接（#2179）。
    expect(all[0]).toMatch(
      new RegExp(
        `<a[^>]*href="/requester/organizations/${org.id}/members"[^>]*>成员</a>`,
      ),
    );
  });

  it("Member 行存在且唯一，但没有付款方式、成员与工人标记链接", async () => {
    const org = await seedActors();
    const cookie = await cookieFor("requester-member");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    const all = rows(html);
    expect(all).toHaveLength(1);
    expect(all[0]).toContain("Demo Organization Ltd");
    expect(all[0]).not.toContain("payment-method");
    expect(html).not.toContain(
      `/requester/organizations/${org.id}/payment-method`,
    );
    // 成员页只对管理员放行，Member 的行同样不给这个必然 403 的入口（#2179）。
    expect(all[0]).not.toContain("/members");
    expect(html).not.toContain(`/requester/organizations/${org.id}/members`);
    // 工人标记页同样只对管理员放行（#3918）。
    expect(all[0]).not.toContain("/worker-marks");
    expect(html).not.toContain(`/requester/organizations/${org.id}/worker-marks`);
    // 页头有「注册 Organization」入口链接（#2178）；Member 行只有工单链接。
    expect(html).toContain("/requester/organizations/new");
  });

  it("管理员行和 Member 行都有指向 /requester/organizations/<id>/jobs 的「工单」链接（#2182）", async () => {
    const org = await seedActors();
    const repo = workerRouteState.repo!;
    // 管理员看中文、Member 看英文：链接文案随语言，地址相同。
    await repo.updateUserLang("requester-1", "zh-CN");
    const linkPattern = (label: string) =>
      new RegExp(
        `<a[^>]*href="/requester/organizations/${org.id}/jobs"[^>]*>${label}</a>`,
      );

    for (const [userId, label] of [
      ["requester-1", "工单"],
      ["requester-member", "Jobs"],
    ] as const) {
      const cookie = await cookieFor(userId);
      const html = renderPage(
        await route.loader(loaderArgs({ Cookie: cookie })),
      );

      const all = rows(html);
      expect(all, userId).toHaveLength(1);
      // 工单链接按 <a> 元素断言，每个角色的行上恰好一个。
      expect(all[0]).toMatch(linkPattern(label));
      // 管理员行另有成员页（#2179）、工人标记页（#3918）与付款方式链接；
      // Member 行只有工单这一个（#2182 代理验收补充）。
      expect(all[0]!.match(/<a\b/g), userId).toHaveLength(
        userId === "requester-1" ? 4 : 1,
      );
    }
  });
});

describe("/requester/organizations：工人标记链接只给管理员（#3918）", () => {
  it("管理员行有指向 /requester/organizations/<id>/worker-marks 的「工人标记」链接，与「成员」「付款方式」并列", async () => {
    const org = await seedActors();
    await workerRouteState.repo!.updateUserLang("requester-1", "zh-CN");
    const cookie = await cookieFor("requester-1");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    const all = rows(html);
    expect(all).toHaveLength(1);
    // 按 getByRole("link") 的口径断言（linkHrefsByName）：恰好一个，地址是
    // 这家企业的工人标记管理页。
    expect(linkHrefsByName(all[0]!, "工人标记")).toEqual([
      `/requester/organizations/${org.id}/worker-marks`,
    ]);
    expect(linkHrefsByName(all[0]!, "成员")).toEqual([
      `/requester/organizations/${org.id}/members`,
    ]);
    expect(linkHrefsByName(all[0]!, "付款方式")).toEqual([
      `/requester/organizations/${org.id}/payment-method`,
    ]);
  });

  it("Member 行存在且唯一、有「Jobs」链接，但没有「Worker marks」链接，整页也没有这个地址", async () => {
    const org = await seedActors();
    const cookie = await cookieFor("requester-member");
    const html = renderPage(await route.loader(loaderArgs({ Cookie: cookie })));

    const all = rows(html);
    // 先证明这一行渲染出来了、行上的链接按可访问名找得到（否定断言的对照）。
    expect(all).toHaveLength(1);
    expect(all[0]).toContain("Demo Organization Ltd");
    expect(linkHrefsByName(all[0]!, "Jobs")).toEqual([
      `/requester/organizations/${org.id}/jobs`,
    ]);
    // 管理页只对管理员放行：Member 的行不给这个必然 403 的入口。
    expect(linkHrefsByName(html, "Worker marks")).toEqual([]);
    expect(html).not.toContain(`/requester/organizations/${org.id}/worker-marks`);
  });
});

describe("/requester/organizations meta", () => {
  it("标题随语言切换，缺省回落 en", () => {
    const title = (lang: unknown) =>
      (
        route.meta({
          loaderData: lang === undefined ? undefined : { lang },
        } as never) as {
          title?: string;
        }[]
      )[0]?.title;
    expect(title("zh-CN")).toBe("我的企业 · Worko");
    expect(title("en")).toBe("My Organizations · Worko");
    expect(title(undefined)).toBe("My Organizations · Worko");
  });
});

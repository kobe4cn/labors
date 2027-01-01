// /requester/organizations/:orgId/members 的 loader / action / 页面契约
//（#2179，#1478 拆 3/7）：
// 1. 门禁（页面与 .data 请求）：未登录 302 到 /login；Worker、Operator
//    （finance / general / 空权限 / 脏权限）、同一 Organization 的普通
//    Member、非成员 Requester、不存在的 orgId、恶意 orgId 都是 403（不
//    区分不存在与无权）。只有管理员能打开（人已拍板 2026-12-19）。
// 2. 名单：管理员看到每个成员的显示名（没有显示名的显示「未设置名称」）、
//    完整手机号与组织角色；查库次数固定，不随成员数增长。
// 3. action（intent=add）：同源校验与角色门禁在前，拒绝不写库；管理员按
//    手机号把已注册 Requester 加为 Member（本地写法 021… 同样命中）；
//    已是成员 409 提示「已是成员」，手机号未注册 / 格式非法 / 对方不是
//    Requester 统一提示且同为 404——失败都留在本页、成员
//    数不变；恶意输入逐类拒绝且不查用户表。
// 4. action（intent=remove，#2180，#1478 拆 4/7）：管理员移除成员行，成功
//    后该成员的「我的 Organization」列表页不再有这家组织；移除最后一个
//    管理员（含管理员移除自己）409 提示「不能移除最后一个管理员」，还
//    有别的管理员时可以移除自己；非管理员 403、成员不存在 404，成员数
//    都不变；恶意 userId 在命令层挡下且不碰库。
import { randomUUID } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryAuditLog } from "../core/audit-log";
import type { OperatorPermission } from "../core/ports";
import { MAX_PAYMENT_LIMIT_CENTS } from "../core/payment-limit";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.organizations.$orgId.members";
import type { Route as OrganizationsRoute } from "./+types/requester.organizations";

import { commitLogin } from "../auth/session.server";
import * as organizationsRoute from "./requester.organizations";
import * as route from "./requester.organizations.$orgId.members";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

// #3105（Audit Log 8/11）：成员页审计断言用内存实现（不连库，写法同
// operator.audit-log.test.ts 的 vi.hoisted state）。tick 递进让每条记录
// 发生时刻互不相同，与 PG 单条 INSERT 里 now() 全行相同对齐。
const auditState = vi.hoisted(() => {
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    nowMs: NOW_MS,
    audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
    tick: 0,
  };
});

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (auditState.audit ??= new InMemoryAuditLog({
        now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
      })),
  };
});

beforeEach(() => {
  resetWorkerRouteState();
  // 每个用例一份全新审计：单例不能等 getServerAuditLog 首次调用才创建
  //（mock 里的 ??= 与这里共用同一份，写法同 operator.audit-log.test.ts）。
  auditState.tick = 0;
  auditState.audit = new InMemoryAuditLog({
    now: () => new Date(auditState.nowMs + auditState.tick++ * 1000),
  });
});

async function loadRoute() {
  return {
    loader: route.loader,
    action: route.action,
    Page: route.default,
    commitLogin,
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
      `http://x/requester/organizations/${encoded}/members${suffix}`,
      { headers },
    ),
    params: { orgId },
    context: {},
  } as Route.LoaderArgs;
}

function actionArgs(
  orgId: string,
  body: URLSearchParams | FormData,
  options: {
    cookie?: string;
    /** null 表示不带 Origin（「拿不到同源证据」的用例）；默认同站 http://x。 */
    origin?: string | null;
  } = {},
): Route.ActionArgs {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers.Cookie = options.cookie;
  }
  if (options.origin !== null) {
    headers.Origin = options.origin ?? "http://x";
  }
  return {
    request: new Request(
      `http://x/requester/organizations/${encodeURIComponent(orgId)}/members`,
      { method: "post", body, headers },
    ),
    params: { orgId },
    context: {},
  } as Route.ActionArgs;
}

function addForm(phone: string): URLSearchParams {
  return new URLSearchParams({ intent: "add", phone });
}

function removeForm(userId: string): URLSearchParams {
  return new URLSearchParams({ intent: "remove", userId });
}

/** 「我的 Organization」列表页 loader（#2180 用它断言被移除成员的名单变化）。 */
function organizationsLoaderArgs(
  cookie: string,
): OrganizationsRoute.LoaderArgs {
  return {
    request: new Request("http://x/requester/organizations", {
      headers: { Cookie: cookie },
    }),
    params: {},
    context: {},
  } as OrganizationsRoute.LoaderArgs;
}

/** 建演示 Organization：requester-1 为 admin，另加普通 Member 与非成员 Requester。 */
async function seedOrgActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  await repo.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
    operatorPermission: "general",
  });
  // 显示名只在 requester-member 上设置：页面「未设置名称」的回落有对照。
  await repo.createUser({
    id: "requester-member",
    phone: "+64210000011",
    role: "requester",
    displayName: "有名字的成员",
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

/** 组织当前成员数（加人用例的「成员数不变」断言）。 */
async function memberCount(orgId: string): Promise<number> {
  return (await workerRouteState.repo!.listOrganizationMembers(orgId)).length;
}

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

type LoaderData = Awaited<ReturnType<typeof route.loader>>;

function renderPage(
  orgId: string,
  hydration: LoaderData,
  actionData?: route.MembersActionData,
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/requester/organizations/:orgId/members",
      Component: route.default as ComponentType,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [
        `/requester/organizations/${encodeURIComponent(orgId)}/members`,
      ],
      hydrationData: {
        loaderData: { page: hydration },
        ...(actionData === undefined
          ? {}
          : { actionData: { page: actionData } }),
      },
    }),
  );
}

describe("/requester/organizations/:orgId/members loader：门禁", () => {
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
      expect(response.headers.get("Location")).toContain(
        encodeURIComponent(`/requester/organizations/${org.id}/members`),
      );
    },
  );

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
    { label: "非成员 Requester", userId: "requester-outsider" },
    // 成员页与工单页（#2182）的关键差别：普通 Member 也不能看名单。
    { label: "普通 Member（非管理员）", userId: "requester-member" },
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
    expect(await memberCount(org.id)).toBe(2);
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
    for (const dirty of ["FINANCE", " finance ", "superadmin"]) {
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
    "恶意 orgId $label：403 且不查成员关系（碰库前挡下）",
    async ({ value }: MaliciousCase<string>) => {
      const { loader, commitLogin } = await loadRoute();
      await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const getMember = vi.spyOn(
        workerRouteState.repo!,
        "getOrganizationMember",
      );

      const caught = await catchThrown(() =>
        loader(loaderArgs(value, { Cookie: cookie })),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(getMember).not.toHaveBeenCalled();
    },
  );

  it("管理员能打开：loader 返回全部成员（角色与身份）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.members.map((row) => [row.userId, row.role])).toEqual([
      ["requester-1", "admin"],
      ["requester-member", "member"],
    ]);
    // 身份只带显示名与完整手机号（人已拍板的显示决定），外加付款上限
    //（#2181，未授权为 null），不含别的字段。
    expect(data.members[1]).toEqual({
      userId: "requester-member",
      role: "member",
      displayName: "有名字的成员",
      phone: "+64210000011",
      paymentLimitCents: null,
    });
  });
});

describe("/requester/organizations/:orgId/members：名单内容", () => {
  it("每行显示显示名（没有的显示「未设置名称」）、完整手机号与角色徽章", async () => {
    const { loader, commitLogin, Page } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const hydration = await loader(loaderArgs(org.id, { Cookie: cookie }));

    const html = renderPage(org.id, hydration);

    // 表头按元素断言（#1101）：三列齐全（th 带 DataTable 的样式类）。
    expect(html).toContain(">Member</th>");
    expect(html).toContain(">Phone</th>");
    expect(html).toContain(">Role</th>");
    // 成员身份：显示名 / 回落、完整手机号原样出现（只有管理员能看）。
    expect(html).toContain("有名字的成员");
    expect(html).toContain("No name set");
    expect(html).toContain("+64210000001");
    expect(html).toContain("+64210000011");
    // 角色徽章按属性断言，两行各一次（admin / member 各一）；#3305 双
    // 布局后卡片里还有一份，数数限定在表格段落。
    expect(tablePart(html).split('data-member-role="admin"').length - 1).toBe(1);
    expect(tablePart(html).split('data-member-role="member"').length - 1).toBe(
      1,
    );
    expect(Page).toBeDefined();
  });

  // 手机号掩码不按界面语言变化（#3307，I18N-007）：同一成员的手机号
  // 单元格在 en 与 zh-CN 下文字完全相同（企业成员页按设计显示完整
  // 手机号，人已拍板的显示决定）。若将来按语言做掩码（如 ***7230），
  // 这个断言会变红，提醒先统一口径。
  it("en 与 zh-CN 下手机号单元格文字相同（掩码格式不按语言变化，I18N-007）", async () => {
    // 动态引入：本文件顶部有 vi.mock 工厂，lang.server 的静态 import
    // 会被提升到 mock 初始化前（写法同 login.test.ts）。
    const { serializeLangCookie } = await import("../i18n/lang.server");
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const enHtml = renderPage(org.id, await loader(loaderArgs(org.id, { Cookie: cookie })));
    const zhHtml = renderPage(
      org.id,
      await loader(
        loaderArgs(org.id, {
          Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
        }),
      ),
    );
    // 两次渲染确实用了不同界面语言（表头是各语言的整句，#1101：先证
    // 明对比双方成立）。
    expect(enHtml).toContain(">Phone</th>");
    expect(zhHtml).toContain(">手机号</th>");

    // 含手机号的整个单元格（DataTable 的 <td>）连标签一起比对。
    const phoneCell = (html: string, phone: string): string => {
      const cell = (html.match(/<td\b[^>]*>[\s\S]*?<\/td>/g) ?? []).find((td) =>
        td.includes(phone),
      );
      expect(cell).toBeDefined();
      return cell as string;
    };
    for (const phone of ["+64210000001", "+64210000011"]) {
      expect(phoneCell(zhHtml, phone)).toBe(phoneCell(enHtml, phone));
    }
  });

  it("角色徽章不折行：带 whitespace-nowrap，手机宽度下中文「管理员」「成员」不会一字一行竖排（#3032）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    // #3305 双布局：表格与手机卡片各渲染一份徽章，两处都不折行。
    for (const part of [tablePart(html), cardList(html)]) {
      const badges = [
        ...part.matchAll(/<span data-member-role="[a-z]+" class="([^"]*)"/g),
      ];
      expect(badges).toHaveLength(2);
      for (const [, className] of badges) {
        expect(className!.split(/\s+/)).toContain("whitespace-nowrap");
      }
    }
  });
});

describe("/requester/organizations/:orgId/members：移除按钮与提示（#2180）", () => {
  it("每行一个「Remove」触发按钮：type=button、行内没有直接提交的 remove 表单，表头多一列（ORG-011）", async () => {
    const { loader, commitLogin, Page } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const hydration = await loader(loaderArgs(org.id, { Cookie: cookie }));

    const html = renderPage(org.id, hydration);

    // #3305 双布局后卡片里还有一份移除按钮，数数限定在表格段落。
    expect(tablePart(html)).toContain(">Actions</th>");
    expect(tablePart(html).split(">Remove</button>").length - 1).toBe(2);
    // ORG-011：移除先过确认框，行内按钮只是触发器——显式 type="button"，
    // 不再有直接提交的 remove 表单（隐藏字段 intent=remove 随表单一起
    // 消失；Member 行的上限表单 intent 是 setLimit / revokeLimit，#2181，
    // 不受影响）。管理员行也有按钮：最后一个管理员的 409 提示走它。
    for (const userId of ["requester-1", "requester-member"]) {
      const row = rowHtml(html, userId);
      const trigger = /<button[^>]*type="button"[^>]*>Remove<\/button>/.exec(
        row,
      );
      expect(
        trigger,
        `${userId} 行内是 type="button" 的 Remove 触发按钮`,
      ).not.toBeNull();
      expect(row).not.toContain('value="remove"');
    }
    // 管理员行没有上限表单（#2181 只对 Member 行）：移除不再包表单后，
    // 整行没有 <form>。
    expect(rowHtml(html, "requester-1")).not.toContain("<form");
    expect(Page).toBeDefined();
  });

  it("确认框外壳始终输出：不带 open 的 <dialog>，含标题、后果文案与取消 / 确认按钮，en 与 zh-CN（ORG-011）", async () => {
    // 动态引入：本文件顶部有 vi.mock 工厂，lang.server 的静态 import
    // 会被提升到 mock 初始化前（写法同上面 I18N-007 那条）。
    const { serializeLangCookie } = await import("../i18n/lang.server");
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const enHtml = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );
    const zhHtml = renderPage(
      org.id,
      await loader(
        loaderArgs(org.id, {
          Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
        }),
      ),
    );

    // 两次渲染确实用了不同界面语言（#1101：先证明对比双方成立）。
    expect(enHtml).toContain("Remove member?");
    expect(zhHtml).toContain("移除成员？");

    for (const { html, consequence, cancel, confirm } of [
      {
        html: enHtml,
        consequence:
          "After removal, they will no longer be able to publish Jobs or view Organization Jobs on behalf of this Organization.",
        cancel: ">Cancel</button>",
        confirm: ">Remove member</button>",
      },
      {
        html: zhHtml,
        consequence: "移除后，对方将不能再以这个企业的名义发单、查看企业工单。",
        cancel: ">取消</button>",
        confirm: ">移除成员</button>",
      },
    ]) {
      // SSR / 关闭态输出不带 open（带 open 会变成非模态并水合不一致）：
      // 外壳整段都在 HTML 里，点击后由 showModal() 变模态。
      expect(html).toContain("<dialog");
      expect(html).not.toContain("<dialog open");
      // 后果文案不带占位，SSR（pendingRemove 为 null）就能完整输出；
      // 带 {name} 的那句只在点开确认框后填名字，不在这里断言。
      expect(html).toContain(consequence);
      // 取消在确认前是 ConfirmDialog 的固定顺序，这里只按文案断言两者在。
      expect(html).toContain(cancel);
      expect(html).toContain(confirm);
    }
    // 确认按钮与行内触发按钮不同名（en）：行内是「Remove」，整页恰好
    // 4 个（表格 2 + 卡片 2），确认框的「Remove member」不混进计数。
    expect(enHtml.split(">Remove</button>").length - 1).toBe(4);
  });

  it("409 lastAdmin：页面显示「不能移除最后一个管理员」", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const hydration = await loader(loaderArgs(org.id, { Cookie: cookie }));

    const html = renderPage(org.id, hydration, { lastAdmin: true });

    // renderToStaticMarkup 把文案里的 ' 转义成 &#x27;，比对前还原。
    expect(html.replaceAll("&#x27;", "'")).toContain(
      "Can't remove the last admin of this Organization",
    );
  });

  it("移除成功：页面显示「Member removed」；移除失败（403 / 404）显示统一提示", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const hydration = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(renderPage(org.id, hydration, { removed: true })).toContain(
      "Member removed",
    );
    expect(renderPage(org.id, hydration, { removeFailed: true })).toContain(
      "Couldn't remove this member.".replace(/'/g, "&#x27;"),
    );
  });
});

describe("/requester/organizations/:orgId/members action：门禁", () => {
  it("未登录：302 到 /login，不写库", async () => {
    const { action } = await loadRoute();
    const org = await seedOrgActors();

    const caught = await catchThrown(() =>
      action(actionArgs(org.id, addForm("+64210000012"))),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toMatch(
      /\/login\?redirectTo=/,
    );
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label：403，不写库", async ({ userId }) => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), userId);

    const caught = await catchThrown(() =>
      action(actionArgs(org.id, addForm("+64210000012"), { cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each([
    { label: "普通 Member（非管理员）", userId: "requester-member" },
    { label: "非成员 Requester", userId: "requester-outsider" },
  ])(
    "$label 提交合法号码：403 addFailed 留在本页，不写库",
    async ({ userId }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const result = dataOf(
        await action(actionArgs(org.id, addForm("+64210000012"), { cookie })),
      );

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ addFailed: true });
      expect(await memberCount(org.id)).toBe(2);
    },
  );

  it.each([
    { label: "外站 Origin", origin: "https://evil.example" },
    { label: "Origin: null", origin: "null" },
    { label: "没有任何同源证据的头", origin: null },
  ])(
    "跨站 POST（$label）：403 Response，管理员身份也不写库",
    async ({ origin }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        action(actionArgs(org.id, addForm("+64210000012"), { cookie, origin })),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(403);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(await memberCount(org.id)).toBe(2);
    },
  );

  it("intent 不是 add / remove（含缺失）：400，不写库", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const body of [
      new URLSearchParams({ intent: "update", phone: "+64210000012" }),
      new URLSearchParams({ phone: "+64210000012" }),
    ]) {
      const caught = await catchThrown(() =>
        action(actionArgs(org.id, body, { cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    }
    expect(await memberCount(org.id)).toBe(2);
  });
});

describe("/requester/organizations/:orgId/members action：添加成员", () => {
  it("管理员按手机号加已注册的 Requester：返回 added，名单多一行 Member（021 本地写法同一人）", async () => {
    const { loader, action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(actionArgs(org.id, addForm("+64210000012"), { cookie })),
    );
    // 成功路径不带显式状态码，只认标记本身。
    expect(result.data).toEqual({ added: true });

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.members.map((row) => [row.userId, row.role])).toEqual([
      ["requester-1", "admin"],
      ["requester-member", "member"],
      ["requester-outsider", "member"],
    ]);

    // 本地写法（021 …）归一化后命中同一个人：不重复加（已是成员 409 在
    // 下面单独测），这里只证明两条写法指向同一个号码。
    const local = dataOf(
      await action(actionArgs(org.id, addForm("021 000 0012"), { cookie })),
    );
    expect(local.init?.status).toBe(409);
    expect(await memberCount(org.id)).toBe(3);
  });

  it("已是成员：409 alreadyMember 提示留在本页，成员数不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(actionArgs(org.id, addForm("+64210000011"), { cookie })),
    );

    expect(result.init?.status).toBe(409);
    expect(result.data).toEqual({ alreadyMember: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each([
    {
      label: "手机号未注册（合法格式）",
      phone: "+6499999999",
    },
    {
      label: "格式非法",
      phone: "not-a-phone",
    },
    {
      label: "phone 键缺失",
      phone: null,
    },
  ])(
    "$label：404 统一提示 addFailed 留在本页，成员数不变",
    async ({ phone }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const body = new URLSearchParams({ intent: "add" });
      if (typeof phone === "string") {
        body.set("phone", phone);
      }
      const result = dataOf(await action(actionArgs(org.id, body, { cookie })));

      expect(result.init?.status).toBe(404);
      expect(result.data).toEqual({ addFailed: true });
      expect(await memberCount(org.id)).toBe(2);
    },
  );

  it("对方不是 Requester（Worker 的手机号）：与未注册同为 404 addFailed，成员数不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(actionArgs(org.id, addForm("+64210000002"), { cookie })),
    );

    // #2288 代理验收：状态码与「未注册」一致，不能凭它探测号码是不是 Worker。
    expect(result.init?.status).toBe(404);
    expect(result.data).toEqual({ addFailed: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it("表单里 phone 是 File（非字符串经 HTTP 可达的形态）：404 addFailed，成员数不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const form = new FormData();
    form.set("intent", "add");
    form.set("phone", new File(["evil"], "evil.txt", { type: "text/plain" }));
    const result = dataOf(await action(actionArgs(org.id, form, { cookie })));

    expect(result.init?.status).toBe(404);
    expect(result.data).toEqual({ addFailed: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each(allMaliciousStrings)(
    "恶意手机号 $label：404 addFailed、不查用户表、成员数不变",
    async ({ value }: MaliciousCase<string>) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const getByPhone = vi.spyOn(workerRouteState.repo!, "getUserByPhone");

      const result = dataOf(
        await action(actionArgs(org.id, addForm(value), { cookie })),
      );

      expect(result.init?.status).toBe(404);
      expect(result.data).toEqual({ addFailed: true });
      // 格式非法在 normalizePhone 挡下，不该拿输入去探测注册表。
      expect(getByPhone).not.toHaveBeenCalled();
      expect(await memberCount(org.id)).toBe(2);
    },
  );
});

describe("/requester/organizations/:orgId/members action：移除成员（#2180）", () => {
  it("管理员移除 Member：返回 removed，名单少一行，该用户的「我的 Organization」不再有这家组织", async () => {
    const { loader, action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );
    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );

    // 移除前先断言列表页确实有这家组织，后面的「不再有」不是空过。
    const before = await organizationsRoute.loader(
      organizationsLoaderArgs(memberCookie),
    );
    expect(before.organizations.map((row) => row.orgId)).toEqual([org.id]);

    const result = dataOf(
      await action(
        actionArgs(org.id, removeForm("requester-member"), {
          cookie: adminCookie,
        }),
      ),
    );
    // 成功路径不带显式状态码，只认标记本身。
    expect(result.data).toEqual({ removed: true });

    const data = await loader(loaderArgs(org.id, { Cookie: adminCookie }));
    expect(data.members.map((row) => [row.userId, row.role])).toEqual([
      ["requester-1", "admin"],
    ]);
    const after = await organizationsRoute.loader(
      organizationsLoaderArgs(memberCookie),
    );
    expect(after.organizations).toEqual([]);
    expect(await memberCount(org.id)).toBe(1);
  });

  it("移除最后一个管理员（管理员移除自己）：409 lastAdmin 留在本页，名单与成员数不变", async () => {
    const { loader, action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(actionArgs(org.id, removeForm("requester-1"), { cookie })),
    );

    expect(result.init?.status).toBe(409);
    expect(result.data).toEqual({ lastAdmin: true });

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
    expect(data.members.map((row) => [row.userId, row.role])).toEqual([
      ["requester-1", "admin"],
      ["requester-member", "member"],
    ]);
    expect(await memberCount(org.id)).toBe(2);
  });

  it("还有别的管理员时，管理员可以移除自己：跳回「我的 Organization」列表，自己从名单消失（#2311 代理验收）", async () => {
    const { loader, action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const repo = workerRouteState.repo!;
    // 命令层没有提升角色的命令，直接在仓库里补第二个管理员。
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "requester-outsider",
      role: "admin",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = await action(
      actionArgs(org.id, removeForm("requester-1"), { cookie }),
    );

    // 移除自己后不留在本页（loader 会 403），跳回「我的 Organization」。
    expect(result).toBeInstanceOf(Response);
    const response = result as unknown as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/requester/organizations");
    // 自己已不是成员：再打开成员页是 403（门禁实时查成员关系），名单
    // 从仓库看——剩下的两行里自己不在。
    const caught = await catchThrown(() =>
      loader(loaderArgs(org.id, { Cookie: cookie })),
    );
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(
      (await repo.listOrganizationMembers(org.id)).map((row) => [
        row.userId,
        row.role,
      ]),
    ).toEqual([
      ["requester-member", "member"],
      ["requester-outsider", "admin"],
    ]);
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each([
    { label: "普通 Member（非管理员）", userId: "requester-member" },
    { label: "非成员 Requester", userId: "requester-outsider" },
  ])(
    "$label 提交移除：403 removeFailed 留在本页，成员数不变",
    async ({ userId }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const result = dataOf(
        await action(actionArgs(org.id, removeForm("requester-1"), { cookie })),
      );

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ removeFailed: true });
      expect(await memberCount(org.id)).toBe(2);
    },
  );

  it("移除不存在的成员（id 形状合法但不是成员）：404 removeFailed，成员数不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, removeForm("requester-nobody"), { cookie }),
      ),
    );

    expect(result.init?.status).toBe(404);
    expect(result.data).toEqual({ removeFailed: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it("intent=remove 但 userId 键缺失：403 removeFailed，成员数不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, new URLSearchParams({ intent: "remove" }), {
          cookie,
        }),
      ),
    );

    expect(result.init?.status).toBe(403);
    expect(result.data).toEqual({ removeFailed: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each(allMaliciousStrings)(
    "恶意 userId $label：403 removeFailed、不查成员关系、成员数不变",
    async ({ value }: MaliciousCase<string>) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const removeMember = vi.spyOn(
        workerRouteState.repo!,
        "removeOrganizationMember",
      );

      const result = dataOf(
        await action(actionArgs(org.id, removeForm(value), { cookie })),
      );

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ removeFailed: true });
      // 形状非法在命令层挡下，不该拿输入去碰成员表。
      expect(removeMember).not.toHaveBeenCalled();
      expect(await memberCount(org.id)).toBe(2);
    },
  );

  it.each([
    { label: "外站 Origin", origin: "https://evil.example" },
    { label: "Origin: null", origin: "null" },
    { label: "没有任何同源证据的头", origin: null },
  ])(
    "跨站 POST 移除（$label）：403 Response，管理员身份也不写库",
    async ({ origin }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        action(
          actionArgs(org.id, removeForm("requester-member"), {
            cookie,
            origin,
          }),
        ),
      );

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(403);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(await memberCount(org.id)).toBe(2);
    },
  );
});

describe("/requester/organizations/:orgId/members：查库次数固定", () => {
  it("2 个与 5 个成员时，成员关系、名单与身份批量取回各只查一次", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const repo = workerRouteState.repo!;
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const total of [2, 5]) {
      // 本组织补到 total 个成员；号码避开夹具里已用的号段。
      let n = 30;
      while ((await memberCount(org.id)) < total) {
        const phone = `+642100${String(n).padStart(5, "0")}`;
        await repo.createUser({
          id: `requester-extra-${n}`,
          phone,
          role: "requester",
        });
        await repo.addOrganizationMember({
          orgId: org.id,
          userId: `requester-extra-${n}`,
          role: "member",
        });
        n += 1;
      }

      const spies = [
        "getOrganizationMember",
        "listOrganizationMembers",
        "getUsersByIds",
      ].map((name) =>
        vi.spyOn(repo as unknown as Record<string, () => unknown>, name),
      );
      try {
        const data = await loader(loaderArgs(org.id, { Cookie: cookie }));
        expect(data.members).toHaveLength(total);
        for (const spy of spies) {
          expect(spy).toHaveBeenCalledTimes(1);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    }
  });
});

describe("成员页响应头（#2288 代理验收）", () => {
  it("页面下发完整手机号：headers 声明 private, no-store", async () => {
    const { headers } =
      await import("./requester.organizations.$orgId.members");
    expect(headers()).toEqual({ "Cache-Control": "private, no-store" });
  });
});

// 5. 单人付款上限（#2181，#1478 拆 5/7；ADR 0010）：管理员在 Member 行按
//    NZD 设置上限（换算成分交给 setOrganizationMemberPaymentLimit）、撤销
//    回「未授权」；管理员行没有上限表单。非法输入 400 limitInvalid，非管理
//    员 403，对管理员设上限 400——几种失败上限都不变。
function setLimitForm(userId: string, limit: string): URLSearchParams {
  return new URLSearchParams({ intent: "setLimit", userId, limit });
}

function revokeLimitForm(userId: string): URLSearchParams {
  return new URLSearchParams({ intent: "revokeLimit", userId });
}

/** 成员当前的上限（分）；没有键（未授权）时 undefined。 */
async function limitOf(
  orgId: string,
  userId: string,
): Promise<number | undefined> {
  const member = await workerRouteState.repo!.getOrganizationMember(
    orgId,
    userId,
  );
  if (member === undefined) {
    throw new Error(`预期 ${userId} 是成员`);
  }
  return Object.hasOwn(member, "paymentLimitCents")
    ? member.paymentLimitCents
    : undefined;
}

/** 预先给 requester-member 设 NZ$300.00：失败用例断言「上限不变」时有非空的对照值。 */
async function seedOrgWithLimit() {
  const org = await seedOrgActors();
  await workerRouteState.repo!.setOrganizationMemberPaymentLimit(
    org.id,
    "requester-member",
    30_000,
  );
  return org;
}

// #3305 起双布局：同一份名单在表格（hidden md:block）与手机卡片
//（md:hidden）各渲染一次，整页 HTML 数元素会翻倍——表格断言用
// tablePart（卡片列表之前的段落），卡片断言用 cardList（列表不存在时
// 断言失败，不会空过）。

/** 卡片列表（md:hidden）之前的整段 HTML：PageHeader、提示与表格容器。 */
function tablePart(html: string): string {
  return html.split('<ul class="flex flex-col gap-3 md:hidden">')[0]!;
}

/** md:hidden 卡片列表的内容；列表不存在时断言失败。 */
function cardList(html: string): string {
  const ul =
    /<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/.exec(html);
  expect(ul, "md:hidden 卡片列表存在").not.toBeNull();
  return ul![1];
}

/** 表格里 data-member-row 为 userId 的那一行（tr）的 HTML。 */
function rowHtml(html: string, userId: string): string {
  const marker = `data-member-row="${userId}"`;
  const parts = tablePart(html).split(marker);
  expect(parts.length - 1).toBe(1);
  return parts[1]!.split("</tr>")[0]!;
}

describe("/requester/organizations/:orgId/members：手机卡片列表与桌面表格（#3305）", () => {
  it("两种布局都渲染：表格包在 hidden md:block 里，卡片列表是 md:hidden", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    expect(tablePart(html)).toContain('<div class="hidden md:block">');
    expect(tablePart(html)).toContain("<table");
    expect(html).toContain('<ul class="flex flex-col gap-3 md:hidden">');
  });

  it("Member 卡片：名字、手机号、角色徽章、上限、设置 / 撤销表单与移除按钮都在；输入框占满剩余宽度（stretch）", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    const cards = cardList(html);
    // 名字与完整手机号（只有管理员能看），按本行标记定位。
    expect(cards).toContain('data-member-row="requester-member"');
    expect(cards).toContain("有名字的成员");
    expect(cards).toContain("+64210000011");
    // 角色徽章与上限标签（与表格同一组件）。
    expect(cards).toContain('data-member-role="member"');
    expect(cards).toContain('data-payment-limit="30000"');
    // 上限表单：intent、userId、输入框与「设置上限」「撤销」按钮。
    // stretch：外层 flex-1 min-w-0、输入框 w-full——手机宽度下按钮完整
    // 可点、金额能输全（LAY-011）。
    expect(cards).toContain('name="intent" value="setLimit"');
    expect(cards).toContain('name="userId" value="requester-member"');
    expect(cards).toContain("w-full min-w-0");
    expect(cards).toContain("min-w-0 flex-1");
    expect(cards).toContain(">Set limit</button>");
    expect(cards).toContain('name="intent" value="revokeLimit"');
    expect(cards).toContain(">Revoke</button>");
    // 移除按钮在卡片里（本行 userId 的表单恰好一份在卡片、一份在表格）。
    expect(cards).toContain(">Remove</button>");
  });

  it("管理员卡片：没有上限表单，移除按钮在", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    // 按本行标记切开：只看管理员的卡片，别把 Member 卡片的表单算进来。
    const adminCard = cardList(html).split('data-member-row="requester-1"')[1]!
      .split("</li>")[0]!;
    expect(adminCard).toContain('data-member-role="admin"');
    expect(adminCard).not.toContain('name="intent" value="setLimit"');
    expect(adminCard).not.toContain('name="limit"');
    expect(adminCard).not.toContain('name="intent" value="revokeLimit"');
    // 否定断言先确认目标存在：管理员的卡片有移除按钮。
    expect(adminCard).toContain(">Remove</button>");
  });
});

describe("/requester/organizations/:orgId/members：付款上限的显示与表单（#2181）", () => {
  it("loader 每行下发 paymentLimitCents：设了的是分，没设的与管理员是 null", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(
      data.members.map((row) => [row.userId, row.paymentLimitCents]),
    ).toEqual([
      ["requester-1", null],
      ["requester-member", 30_000],
    ]);
  });

  it("Member 行显示上限与「设置上限」「撤销」表单；管理员行存在且唯一，但没有上限表单", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    expect(html).toContain(">Payment limit</th>");
    const member = rowHtml(html, "requester-member");
    expect(member).toContain('data-payment-limit="30000"');
    expect(member).toContain(">NZ$300.00</span>");
    expect(member).toContain('name="intent" value="setLimit"');
    expect(member).toContain('name="limit"');
    expect(member).toContain(">Set limit</button>");
    expect(member).toContain('name="intent" value="revokeLimit"');
    expect(member).toContain(">Revoke</button>");

    const admin = rowHtml(html, "requester-1");
    expect(admin).toContain('data-member-role="admin"');
    expect(admin).not.toContain("setLimit");
    expect(admin).not.toContain("revokeLimit");
    expect(admin).not.toContain('name="limit"');
  });

  it("没设上限的 Member 显示「Not authorised」，没有撤销按钮", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );

    const member = rowHtml(html, "requester-member");
    expect(member).toContain('data-payment-limit="none"');
    expect(member).toContain(">Not authorised</span>");
    expect(member).toContain('name="intent" value="setLimit"');
    expect(member).not.toContain("revokeLimit");
  });

  it("提示：设置 / 撤销成功、上限非法、管理员不受限、操作失败各有文案", async () => {
    const { loader, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const hydration = await loader(loaderArgs(org.id, { Cookie: cookie }));

    expect(renderPage(org.id, hydration, { limitSet: true })).toContain(
      ">Payment limit updated</div>",
    );
    expect(renderPage(org.id, hydration, { limitRevoked: true })).toContain(
      ">Payment limit revoked</div>",
    );
    expect(renderPage(org.id, hydration, { limitInvalid: true })).toContain(
      ">Enter an amount in NZD between NZ$0.01 and NZ$2,000,000.00, with at most 2 decimal places</div>",
    );
    // 撤销目标是管理员时不走金额格式文案（#2316 代理验收）：完整固定
    // 文案断言，与 limitInvalid 那句互不包含。
    const adminNotice = renderPage(org.id, hydration, { limitAdmin: true });
    expect(adminNotice).toContain(
      ">Admins are not subject to a payment limit</div>",
    );
    expect(adminNotice).not.toContain(">Enter an amount in NZD");
    expect(renderPage(org.id, hydration, { limitFailed: true })).toContain(
      ">Couldn&#x27;t update this member&#x27;s payment limit.</div>",
    );
  });
});

describe("/requester/organizations/:orgId/members action：设置与撤销付款上限（#2181）", () => {
  it.each([
    { input: "500", cents: 50_000 },
    { input: "500.50", cents: 50_050 },
    { input: "500.5", cents: 50_050 },
    { input: "0.01", cents: 1 },
  ])(
    "管理员给 Member 设 $input NZD：limitSet，上限变成 $cents 分，页面这一行显示该上限",
    async ({ input, cents }) => {
      const { action, loader, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = dataOf(
        await action(
          actionArgs(org.id, setLimitForm("requester-member", input), {
            cookie,
          }),
        ),
      );

      expect(result.init?.status ?? 200).toBe(200);
      expect(result.data).toEqual({ limitSet: true });
      expect(await limitOf(org.id, "requester-member")).toBe(cents);
      const html = renderPage(
        org.id,
        await loader(loaderArgs(org.id, { Cookie: cookie })),
      );
      expect(rowHtml(html, "requester-member")).toContain(
        `data-payment-limit="${cents}"`,
      );
    },
  );

  it("管理员撤销：limitRevoked，上限键消失，页面这一行变回「Not authorised」", async () => {
    const { action, loader, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, revokeLimitForm("requester-member"), { cookie }),
      ),
    );

    expect(result.data).toEqual({ limitRevoked: true });
    expect(await limitOf(org.id, "requester-member")).toBeUndefined();
    const html = renderPage(
      org.id,
      await loader(loaderArgs(org.id, { Cookie: cookie })),
    );
    expect(rowHtml(html, "requester-member")).toContain(
      ">Not authorised</span>",
    );
  });

  it.each([
    { label: "设置", form: () => setLimitForm("requester-member", "500") },
    { label: "撤销", form: () => revokeLimitForm("requester-member") },
  ])(
    "非管理员（同组织的普通 Member）$label：403 limitFailed，上限不变",
    async ({ form }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgWithLimit();
      const cookie = await commitLogin(
        new Request("http://x/"),
        "requester-member",
      );

      const result = dataOf(await action(actionArgs(org.id, form(), { cookie })));

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ limitFailed: true });
      expect(await limitOf(org.id, "requester-member")).toBe(30_000);
    },
  );

  it.each([
    { label: "设置", form: () => setLimitForm("requester-member", "500") },
    { label: "撤销", form: () => revokeLimitForm("requester-member") },
  ])(
    "非成员 Requester $label：403 limitFailed，上限不变",
    async ({ form }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgWithLimit();
      const cookie = await commitLogin(
        new Request("http://x/"),
        "requester-outsider",
      );

      const result = dataOf(await action(actionArgs(org.id, form(), { cookie })));

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ limitFailed: true });
      expect(await limitOf(org.id, "requester-member")).toBe(30_000);
    },
  );

  it("Worker 提交设置：403（角色门禁），上限不变", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        actionArgs(org.id, setLimitForm("requester-member", "500"), {
          cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await limitOf(org.id, "requester-member")).toBe(30_000);
  });

  it.each([
    {
      label: "设置",
      form: () => setLimitForm("requester-1", "500"),
      expected: { limitInvalid: true },
    },
    {
      label: "撤销",
      form: () => revokeLimitForm("requester-1"),
      expected: { limitAdmin: true },
    },
  ])(
    "对管理员 $label 上限：400，管理员仍没有上限键（#2316 代理验收：撤销回 limitAdmin 不是金额格式）",
    async ({ form, expected }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgActors();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = dataOf(await action(actionArgs(org.id, form(), { cookie })));

      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual(expected);
      expect(await limitOf(org.id, "requester-1")).toBeUndefined();
    },
  );

  it.each([
    { label: "负数", limit: "-1" },
    { label: "空串", limit: "" },
    { label: "超过两位小数", limit: "1.001" },
  ])(
    "非管理员（同组织的普通 Member）提交非法上限（$label）：先挡权限 403 limitFailed，上限不变（#2316 代理验收）",
    async ({ limit }) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgWithLimit();
      const cookie = await commitLogin(
        new Request("http://x/"),
        "requester-member",
      );

      const result = dataOf(
        await action(
          actionArgs(org.id, setLimitForm("requester-member", limit), {
            cookie,
          }),
        ),
      );

      expect(result.init?.status).toBe(403);
      expect(result.data).toEqual({ limitFailed: true });
      expect(await limitOf(org.id, "requester-member")).toBe(30_000);
    },
  );

  it.each([
    { label: "设置", form: () => setLimitForm("requester-b-member", "500") },
    { label: "撤销", form: () => revokeLimitForm("requester-b-member") },
  ])(
    "A 组织管理员在 A 的成员页对 B 组织的 Member $label 上限：404 limitFailed，B 那一行上限不变（#2316 代理验收）",
    async ({ form }) => {
      const { action, commitLogin } = await loadRoute();
      const orgA = await seedOrgActors();
      const repo = workerRouteState.repo!;
      await repo.createUser({
        id: "requester-b-member",
        phone: "+64219923161",
        role: "requester",
      });
      const orgB = await repo.createOrganizationWithAdmin(
        {
          name: "Other Trades Ltd",
          nzbn: "9429041234567",
          createdAt: new Date("2026-06-02T08:00:00Z"),
        },
        "requester-outsider",
      );
      await repo.addOrganizationMember({
        orgId: orgB.id,
        userId: "requester-b-member",
        role: "member",
      });
      await repo.setOrganizationMemberPaymentLimit(
        orgB.id,
        "requester-b-member",
        30_000,
      );
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const result = dataOf(
        await action(actionArgs(orgA.id, form(), { cookie })),
      );

      expect(result.init?.status).toBe(404);
      expect(result.data).toEqual({ limitFailed: true });
      expect(await limitOf(orgB.id, "requester-b-member")).toBe(30_000);
    },
  );

  it("给不是成员的用户设上限：404 limitFailed，不新增成员", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, setLimitForm("requester-outsider", "500"), {
          cookie,
        }),
      ),
    );

    expect(result.init?.status).toBe(404);
    expect(result.data).toEqual({ limitFailed: true });
    expect(await memberCount(org.id)).toBe(2);
  });

  it.each([
    { label: "外站 Origin", origin: "https://evil.example" },
    { label: "没有任何同源证据的头", origin: null },
  ])("跨站 POST 设置上限（$label）：403 Response，上限不变", async ({ origin }) => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      action(
        actionArgs(org.id, setLimitForm("requester-member", "500"), {
          cookie,
          origin,
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await limitOf(org.id, "requester-member")).toBe(30_000);
  });
});

describe("/requester/organizations/:orgId/members action：非法上限输入（#2181）", () => {
  async function expectRejected(body: URLSearchParams | FormData) {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const write = vi.spyOn(
      workerRouteState.repo!,
      "setOrganizationMemberPaymentLimit",
    );

    const result = dataOf(await action(actionArgs(org.id, body, { cookie })));

    expect(result.init?.status).toBe(400);
    expect(result.data).toEqual({ limitInvalid: true });
    expect(write).not.toHaveBeenCalled();
    expect(await limitOf(org.id, "requester-member")).toBe(30_000);
  }

  const reject = ({ value }: MaliciousCase<string>) =>
    expectRejected(setLimitForm("requester-member", value));

  it.each(controlChars)("控制字符 $label：400，上限不变", reject);
  it.each(slashBackslash)("反斜杠和斜杠组合 $label：400，上限不变", reject);
  it.each(protocolAndAt)("协议和 @ 形式 $label：400，上限不变", reject);
  it.each(nonAsciiLookalikes)("非 ASCII 近形字符 $label：400，上限不变", reject);
  it.each(fullWidthDigits)("全角数字 $label：400，上限不变", reject);
  it.each(emptyAndLong)("空串 / 空白 / 超长串 $label：400，上限不变", reject);
  it.each([
    { label: "// 开头", value: "//500" },
    { label: "数字里夹控制字符", value: "50\t0" },
    { label: "全角 ５００", value: "５００" },
    { label: "首尾空白", value: " 500 " },
    { label: "负数", value: "-1" },
    { label: "0", value: "0" },
    { label: "0.00", value: "0.00" },
    { label: "超过两位小数", value: "500.505" },
    { label: "超过 MAX_PAYMENT_LIMIT_CENTS（多 1 分）", value: "2000000.01" },
    { label: "指数写法", value: "5e2" },
    { label: "超长数字串", value: "9".repeat(10_000) },
  ])("$label：400，上限不变", reject);

  it("limit 键缺失：400，上限不变", async () => {
    await expectRejected(
      new URLSearchParams({ intent: "setLimit", userId: "requester-member" }),
    );
  });

  it("limit 是 File（非字符串经 HTTP 可达的形态）：400，上限不变", async () => {
    const form = new FormData();
    form.set("intent", "setLimit");
    form.set("userId", "requester-member");
    form.set("limit", new File(["500"], "limit.txt", { type: "text/plain" }));
    await expectRejected(form);
  });

  it("limit 重复出现（数组形态，哪怕只有一个合法值）：400，上限不变", async () => {
    const body = setLimitForm("requester-member", "500");
    body.append("limit", "600");
    await expectRejected(body);
  });

  it("恰好等于 MAX_PAYMENT_LIMIT_CENTS（NZ$2,000,000.00）：放行", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, setLimitForm("requester-member", "2000000"), {
          cookie,
        }),
      ),
    );

    expect(result.data).toEqual({ limitSet: true });
    expect(await limitOf(org.id, "requester-member")).toBe(
      MAX_PAYMENT_LIMIT_CENTS,
    );
  });
});

describe("/requester/organizations/:orgId/members action：上限表单的恶意 userId（#2181）", () => {
  it.each(allMaliciousStrings)(
    "恶意 userId $label：设置与撤销都 403 limitFailed、不写库、上限不变",
    async ({ value }: MaliciousCase<string>) => {
      const { action, commitLogin } = await loadRoute();
      const org = await seedOrgWithLimit();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      const write = vi.spyOn(
        workerRouteState.repo!,
        "setOrganizationMemberPaymentLimit",
      );

      for (const body of [setLimitForm(value, "500"), revokeLimitForm(value)]) {
        const result = dataOf(await action(actionArgs(org.id, body, { cookie })));
        expect(result.init?.status).toBe(403);
        expect(result.data).toEqual({ limitFailed: true });
      }
      expect(write).not.toHaveBeenCalled();
      expect(await limitOf(org.id, "requester-member")).toBe(30_000);
    },
  );
});

// #3105（Audit Log 8/11）：成员页 4 个写操作成功后各写一条审计，范围是
// 本 Organization、理由一律留空（ADR 0027「记什么」：Organization Role
// 变更与 Member 以组织身份的操作都要记）；被拒不写。正例比对完整字段。
describe("/requester/organizations/:orgId/members action：审计（#3105）", () => {
  function auditList() {
    return auditState.audit!.list({}, { page: 1, pageSize: 50 });
  }

  it("管理员加成员：写 1 条 organizationMember.add，数据主体是被加成员，对象与范围都是本组织", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(actionArgs(org.id, addForm("+64210000012"), { cookie })),
    );

    expect(result.data).toEqual({ added: true });
    const { rows, total } = await auditList();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      actor: { kind: "user", userId: "requester-1" },
      action: "organizationMember.add",
      subject: { type: "user", id: "requester-outsider" },
      object: { type: "organization", id: org.id },
      scopeOrganizationId: org.id,
      reason: null,
    });
    expect(rows[0].occurredAt).toBeInstanceOf(Date);
  });

  it("被拒的加人（已是成员 409、非管理员 403、手机号未注册 404）：一条都不写", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const already = dataOf(
      await action(
        actionArgs(org.id, addForm("+64210000011"), { cookie: adminCookie }),
      ),
    );
    expect(already.init?.status).toBe(409);
    const outsiderCookie = await commitLogin(
      new Request("http://x/"),
      "requester-outsider",
    );
    const forbidden = dataOf(
      await action(
        actionArgs(org.id, addForm("+64210000002"), { cookie: outsiderCookie }),
      ),
    );
    expect(forbidden.init?.status).toBe(403);
    const unregistered = dataOf(
      await action(
        actionArgs(org.id, addForm("+6499999999"), { cookie: adminCookie }),
      ),
    );
    expect(unregistered.init?.status).toBe(404);

    expect(await memberCount(org.id)).toBe(2);
    const { rows, total } = await auditList();
    expect(total).toBe(0);
    expect(rows).toEqual([]);
  });

  it("管理员移除成员：写 1 条 organizationMember.remove，数据主体是被移成员", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, removeForm("requester-member"), { cookie }),
      ),
    );

    expect(result.data).toEqual({ removed: true });
    const { rows, total } = await auditList();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      actor: { kind: "user", userId: "requester-1" },
      action: "organizationMember.remove",
      subject: { type: "user", id: "requester-member" },
      object: { type: "organization", id: org.id },
      scopeOrganizationId: org.id,
      reason: null,
    });
  });

  it("被拒的移除（成员不存在 404、非管理员 403）：一条都不写", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const missing = dataOf(
      await action(
        actionArgs(org.id, removeForm("requester-nobody"), {
          cookie: adminCookie,
        }),
      ),
    );
    expect(missing.init?.status).toBe(404);
    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );
    const forbidden = dataOf(
      await action(
        actionArgs(org.id, removeForm("requester-1"), { cookie: memberCookie }),
      ),
    );
    expect(forbidden.init?.status).toBe(403);

    expect(await memberCount(org.id)).toBe(2);
    expect((await auditList()).total).toBe(0);
  });

  it("管理员设上限：写 1 条 organizationMember.setLimit，数据主体是该成员", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgActors();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, setLimitForm("requester-member", "500"), { cookie }),
      ),
    );

    expect(result.data).toEqual({ limitSet: true });
    const { rows, total } = await auditList();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      actor: { kind: "user", userId: "requester-1" },
      action: "organizationMember.setLimit",
      subject: { type: "user", id: "requester-member" },
      object: { type: "organization", id: org.id },
      scopeOrganizationId: org.id,
      reason: null,
    });
  });

  it("管理员撤销上限：写 1 条 organizationMember.revokeLimit，数据主体是该成员", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = dataOf(
      await action(
        actionArgs(org.id, revokeLimitForm("requester-member"), { cookie }),
      ),
    );

    expect(result.data).toEqual({ limitRevoked: true });
    const { rows, total } = await auditList();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      actor: { kind: "user", userId: "requester-1" },
      action: "organizationMember.revokeLimit",
      subject: { type: "user", id: "requester-member" },
      object: { type: "organization", id: org.id },
      scopeOrganizationId: org.id,
      reason: null,
    });
  });

  it("被拒的上限操作（非管理员 403、上限不合法 400）：一条都不写", async () => {
    const { action, commitLogin } = await loadRoute();
    const org = await seedOrgWithLimit();
    const adminCookie = await commitLogin(
      new Request("http://x/"),
      "requester-1",
    );

    const invalid = dataOf(
      await action(
        actionArgs(org.id, setLimitForm("requester-member", "0"), {
          cookie: adminCookie,
        }),
      ),
    );
    expect(invalid.init?.status).toBe(400);
    const memberCookie = await commitLogin(
      new Request("http://x/"),
      "requester-member",
    );
    const forbidden = dataOf(
      await action(
        actionArgs(org.id, setLimitForm("requester-member", "500"), {
          cookie: memberCookie,
        }),
      ),
    );
    expect(forbidden.init?.status).toBe(403);

    expect(await limitOf(org.id, "requester-member")).toBe(30_000);
    expect((await auditList()).total).toBe(0);
  });
});

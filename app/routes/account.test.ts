// /account 的 loader / action 契约（#1030，ADR 0013）：三个角色都能进，
// 未登录 302 到 /login；姓名只在本页 loader 下发给本人；action 跨站 POST
// 抛 403 不写库（#226），校验只走 parseDisplayName，非法输入 400 只带
// 错误码、不回显姓名原文；空串清空（库里变回 NULL，读回不带 displayName
// 键），不含控制字符的纯空白报 blank、不再当成清空（#3696）。
// repository.server 换成内存 fake（写法
// 同 app/routes/lang.test.ts）；恶意输入用例集照 app/test/malicious-inputs
// 的 parseDisplayName 那组接，每类一个 it.each。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/account";
import { InMemoryRepository } from "../core/fakes";
import type { UserRole } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  invisibleFormatting,
  type MaliciousCase,
} from "../test/malicious-inputs";
import { t, type Lang } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";
import { catchThrown } from "../test/worker-routes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadRoute() {
  vi.resetModules();
  const account = await import("./account");
  const { commitLogin } = await import("../auth/session.server");
  return { ...account, commitLogin, Page: account.default };
}

function loaderArgs(
  headers: Record<string, string> = {},
  url = "http://x/account",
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
    request: new Request("http://x/account", {
      method: "post",
      headers: { Origin: "http://x", ...headers },
      body: fd,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 一份单字段表单，可再 append 造重复字段。 */
function nameForm(value: string): FormData {
  const fd = new FormData();
  fd.set("displayName", value);
  return fd;
}

/** createRoutesStub 渲染整页（Link / Form 需要 router 上下文），写法同
 * worker.me.test.ts 的 renderMe；actionData 传 400 载荷渲染错误提示。 */
function renderPage(
  Page: ComponentType,
  loaderData: unknown,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    { id: "page", path: "/account", Component: Page },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/account"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData !== undefined
          ? { actionData: { page: actionData } }
          : {}),
      },
    }),
  );
}

/** 种子手机号（同 app/db/seed.ts 的预置账号）。 */
const PHONES = {
  "worker-1": "+64210000002",
  "requester-1": "+64210000001",
  "operator-1": "+64210000004",
} as const;

async function seedUser(
  id: keyof typeof PHONES,
  role: "worker" | "requester" | "operator",
) {
  return state.repo!.createUser({ id, phone: PHONES[id], role });
}

/** 种子用户先写入旧姓名，非法输入的用例都断言这个旧值原样保留。 */
const OLD_NAME = "Aroha Smith";

async function seedWithName(
  id: keyof typeof PHONES,
  role: "worker" | "requester" | "operator",
) {
  await seedUser(id, role);
  await state.repo!.updateUserDisplayName(id, OLD_NAME);
}

/** action 直接调用的返回形状（data() 的 TypedResponse）。成功不带 init
 * （框架按 200 处理），400 带 status。 */
type ActionData = {
  data: ActionPayload | undefined;
  init?: ResponseInit;
};

/** 载荷：400 只带错误码（ADR 0013），成功带 saved。 */
type ActionPayload =
  | { error: "invalidCharacters" | "tooLong" | "invalid" | "blank" }
  | { saved: true };

/** 400 用例的载荷视图：data.error 直接可读。 */
type ErrorActionData = {
  data:
    | { error: "invalidCharacters" | "tooLong" | "invalid" | "blank" }
    | undefined;
  init?: ResponseInit;
};

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

// 各角色外壳独有的导航 href（以 app/ui/role-navs.ts 为准）：Worker 底栏
// 「我的」、Requester 发布项、Operator 侧栏资质审核。外壳选错时本角色
// 标志缺失、别的角色标志出现，用例变红。角色无效的用例（#3873）也用它
// 断言「哪个角色的外壳都没出现」。
const SHELL_MARKS = {
  worker: 'href="/worker/me"',
  requester: 'href="/requester/jobs/new"',
  operator: 'href="/operator/credentials"',
} as const;

/** 外壳顶栏权限标签（app/ui/shell-operator.tsx 里只放标签文字的那个 span）
 * 出现的次数：按完整元素计数，不在整页文本里搜字。 */
function permissionBadgeCount(html: string, label: string): number {
  return html.match(new RegExp(`<span[^>]*>${label}</span>`, "g"))?.length ?? 0;
}

describe("/account loader：三个角色都能进，姓名只发给本人", () => {
  it.each([
    ["worker-1", "worker"],
    ["requester-1", "requester"],
    ["operator-1", "operator"],
  ] as const)("%s GET：200，看到自己的姓名与角色外壳", async (id, role) => {
    const { loader, Page, commitLogin } = await loadRoute();
    await seedWithName(id, role);
    const cookie = await commitLogin(new Request("http://x/"), id);

    const data = await loader(loaderArgs({ Cookie: cookie }));

    expect(data.displayName).toBe(OLD_NAME);
    expect(data.role).toBe(role);

    // 各角色外壳都能渲染出姓名输入框（值来自 loader）。
    const html = renderPage(Page, data);
    expect(html).toContain('name="displayName"');
    expect(html).toContain(`value="${OLD_NAME}"`);

    // 外壳是本角色的：本角色导航标志在，另外两个角色的标志都不在。
    for (const [shellRole, mark] of Object.entries(SHELL_MARKS)) {
      if (shellRole === role) expect(html).toContain(mark);
      else expect(html).not.toContain(mark);
    }
  });

  it("姓名为空（列为 NULL）：displayName 是空串，输入框为空", async () => {
    const { loader, Page, commitLogin } = await loadRoute();
    await seedUser("requester-1", "requester");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await loader(loaderArgs({ Cookie: cookie }));

    expect(data.displayName).toBe("");
    // 渲染出的输入框值为空（value=""，不回填旧提交）。
    expect(renderPage(Page, data)).toContain('value=""');
  });

  it("未登录 GET：302 到登录页", async () => {
    const { loader } = await loadRoute();
    await seedUser("requester-1", "requester");

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Faccount",
    );
  });
});

// Operator 外壳顶栏的名字口径（#1536 3/3）：loader 用 userDisplayName 取
//（displayName → 种子预置名 → id），外壳只负责显示。名字在外壳 header 的
// span.min-w-0.truncate 元素里，输入框的 value 也带姓名，不能全页搜字。
function headerNameSpan(html: string): string {
  const matches = [
    ...html.matchAll(
      /<span class="min-w-0 truncate font-medium">([^<]*)<\/span>/g,
    ),
  ];
  expect(matches).toHaveLength(1);
  return matches[0][1];
}

describe("/account Operator 外壳：顶栏名字口径（#1536 3/3）", () => {
  it("Operator 有 displayName：外壳顶栏显示显示名", async () => {
    const { loader, Page, commitLogin } = await loadRoute();
    await seedWithName("operator-1", "operator");
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const data = await loader(loaderArgs({ Cookie: cookie }));
    const html = renderPage(Page, data);

    expect(headerNameSpan(html)).toBe(OLD_NAME);
  });

  it("Operator 非种子账号没有显示名：外壳顶栏显示 id 本身，不是 Unknown user", async () => {
    const { loader, Page, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "operator-zzz",
      phone: "+64210000009",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-zzz");

    const data = await loader(loaderArgs({ Cookie: cookie }));
    const html = renderPage(Page, data);

    expect(headerNameSpan(html)).toBe("operator-zzz");
    expect(html).not.toContain("Unknown user");
  });
});

// Operator 两档都走 operator 分支（#3873 把「其余全部兜底进运营外壳」改成
// 显式白名单）：general、finance 各自进运营端外壳，权限标签与财务专属入口
// 按档位给。下面角色无效的用例要断言「这些标志不在」，前提是这里确认过
// 它们在 Operator 的页面上存在且唯一（#1101）。
describe("/account Operator：general 与 finance 两档都进运营端外壳（#3873）", () => {
  it.each([
    ["general", "en", false],
    ["general", "zh-CN", false],
    ["finance", "en", true],
    ["finance", "zh-CN", true],
  ] as const)(
    "%s（%s）：isFinance 对应档位，运营导航与权限标签在场且唯一",
    async (tier, lang, isFinance) => {
      const { loader, Page, commitLogin } = await loadRoute();
      // 权限没设（undefined）的 Operator 按 general（最小权限，ADR 0006）。
      await state.repo!.createUser({
        id: "operator-1",
        phone: PHONES["operator-1"],
        role: "operator",
        ...(isFinance ? { operatorPermission: "finance" as const } : {}),
      });
      const cookie = await commitLogin(new Request("http://x/"), "operator-1");
      const data = await loader(
        loaderArgs({
          Cookie: `${cookie}; ${await serializeLangCookie(lang)}`,
        }),
      );

      expect(data.invalidRole).toBe(false);
      expect(data.role).toBe("operator");
      expect(data.isFinance).toBe(isFinance);

      const html = renderPage(Page, data);
      expect(
        html.split(`aria-label="${t(lang, "operator.shell.navLabel")}"`).length -
          1,
      ).toBe(1);
      expect(html.split(SHELL_MARKS.operator).length - 1).toBe(1);
      expect(
        permissionBadgeCount(
          html,
          t(lang, `common.operator.permission.${tier}`),
        ),
      ).toBe(1);
      const otherTier = isFinance ? "general" : "finance";
      expect(
        permissionBadgeCount(
          html,
          t(lang, `common.operator.permission.${otherTier}`),
        ),
      ).toBe(0);
      // 财务专属入口只对 finance 显示：isFinance 接到了外壳的导航上。
      expect(html.includes('href="/operator/payouts"')).toBe(isFinance);
      // 姓名表单照旧。
      expect(html).toContain('name="displayName"');
    },
  );
});

// 角色无效的已登录账号（#3873；AUTH-039 / #3824 处理过 / 、/login 与顶栏，
// 这里是 /account）：users.role 是没有 CHECK 的 text 列，库里可能有白名单外
// 的脏值。之前这类账号打开 /account 时 worker / requester 分支都不命中，落进
// 默认分支渲染 OperatorShell（运营导航与权限标签）。现在 loader 只下发
// invalidRole 布尔、不下发脏 role 原值，页面渲染与 / 、/login 一致的异常
// 说明与退出登录。
describe("/account 角色无效的已登录账号（#3873）", () => {
  // 白名单外的脏值各代表一类：未知值、大小写不同、带空格、空串。
  const DIRTY_ROLES = [
    ["未知值", "supervisor"],
    ["大小写不同", "Operator"],
    ["带空格", "operator "],
    ["空串", ""],
  ] as const;

  /** 造脏值账号：repo.createUser 的类型只收 UserRole，脏值绕过类型传入
   * （InMemory 仓库原样存储、不校验白名单；写法同 app/root.test.ts 的 #3824
   * 用例）。 */
  async function seedDirtyRole(role: unknown): Promise<void> {
    await state.repo!.createUser({
      id: "dirty-role-1",
      phone: "+64210000007",
      role: role as UserRole,
    });
  }

  // 页面请求与 .data 请求走同一个 loader（#339），两种都只回语言与
  // invalidRole。
  it.each([
    ["页面请求", "http://x/account"],
    [".data 请求", "http://x/account.data"],
  ] as const)(
    "%s：角色是未知值 supervisor 时只回 lang 与 invalidRole，没有脏 role 原值",
    async (_kind, url) => {
      const { loader, commitLogin } = await loadRoute();
      await seedDirtyRole("supervisor");
      const cookie = await commitLogin(new Request("http://x/"), "dirty-role-1");

      const data = await loader(loaderArgs({ Cookie: cookie }, url));

      expect(data.invalidRole).toBe(true);
      expect(data.lang).toBe("en");
      // 键集合精确：不带 role、userId、isFinance、displayName。
      expect(Object.keys(data).sort()).toEqual(["invalidRole", "lang"]);
      expect(JSON.stringify(data)).not.toContain("supervisor");
    },
  );

  it.each(DIRTY_ROLES)(
    "角色是%s（%j）：同样标 invalidRole，不下发 role",
    async (_label, role) => {
      const { loader, commitLogin } = await loadRoute();
      await seedDirtyRole(role);
      const cookie = await commitLogin(new Request("http://x/"), "dirty-role-1");

      const data = await loader(loaderArgs({ Cookie: cookie }));

      expect(data.invalidRole).toBe(true);
      expect(data.lang).toBe("en");
      expect(Object.keys(data).sort()).toEqual(["invalidRole", "lang"]);
    },
  );

  it.each([{ lang: "en" as Lang }, { lang: "zh-CN" as Lang }])(
    "$lang：只有异常说明与退出登录，没有运营端外壳、权限标签和姓名表单",
    async ({ lang }) => {
      const { loader, Page, commitLogin } = await loadRoute();
      await seedDirtyRole("supervisor");
      const cookie = await commitLogin(new Request("http://x/"), "dirty-role-1");
      const data = await loader(
        loaderArgs({
          Cookie: `${cookie}; ${await serializeLangCookie(lang)}`,
        }),
      );
      expect(data.invalidRole).toBe(true);

      const html = renderPage(Page, data);

      // 说明标题按元素断言且唯一（#1101）：与 / 、/login 给这类账号看的是
      // 同一条。
      const title = t(lang, "common.home.invalidRole.title");
      expect(html.match(new RegExp(`<h1[^>]*>${title}</h1>`))?.length).toBe(1);
      expect(html).toContain(t(lang, "common.home.invalidRole.body"));
      // 退出登录入口：原生 form 整页 POST /logout（/logout 是 resource
      // route），恰好一个。静态标记里 action 排在 method 前（同
      // app/routes/home.test.tsx）。
      expect(html.split('<form action="/logout" method="post">').length - 1).toBe(
        1,
      );
      // 按钮按元素断言：zh-CN 的说明正文里也有「退出登录」四个字，整页
      // 搜字会多数一个。
      expect(
        html.match(
          new RegExp(`<button[^>]*>${t(lang, "common.ui.signOut")}</button>`, "g"),
        )?.length,
      ).toBe(1);

      // 哪个角色的外壳都没出现：三个角色的导航标志、运营侧栏的 aria-label、
      // 两档权限标签都不在（上面 Operator 两档的用例确认过运营端的这些
      // 标志存在且唯一）。
      for (const mark of Object.values(SHELL_MARKS)) {
        expect(html).not.toContain(mark);
      }
      expect(html).not.toContain('href="/operator/jobs"');
      expect(
        html.split(`aria-label="${t(lang, "operator.shell.navLabel")}"`).length -
          1,
      ).toBe(0);
      expect(
        permissionBadgeCount(html, t(lang, "common.operator.permission.general")),
      ).toBe(0);
      expect(
        permissionBadgeCount(html, t(lang, "common.operator.permission.finance")),
      ).toBe(0);
      // 不是账号页的姓名表单。
      expect(html).not.toContain('name="displayName"');
    },
  );

  // 页面自己也认白名单，不依赖 loader 已经按 invalidRole 拦过（同
  // 「权限判断不依赖路由层查过」）：loader 侧的判断哪天被改坏，白名单外的
  // role 带着 invalidRole: false 到达页面时，也不能回落到运营端外壳。
  // 所以绕过 loader、直接把这样的数据交给页面渲染。
  it.each([
    ["未知值", "supervisor"],
    ["大小写不同", "Operator"],
  ] as const)(
    "页面自己认白名单：loader 数据里的角色是%s 却没标 invalidRole 时，同样只给异常说明，不进运营端外壳",
    async (_label, role) => {
      const { Page } = await loadRoute();
      const html = renderPage(Page, {
        lang: "en",
        invalidRole: false,
        role: role as unknown as UserRole,
        userId: "dirty-role-1",
        isFinance: false,
        displayName: "Ada Lovelace",
      });

      // 先断言说明在场且唯一，后面的否定断言才不空过（#1101）。
      expect(
        html.match(
          new RegExp(`<h1[^>]*>${t("en", "common.home.invalidRole.title")}</h1>`),
        )?.length,
      ).toBe(1);
      expect(html.split('<form action="/logout" method="post">').length - 1).toBe(
        1,
      );
      for (const mark of Object.values(SHELL_MARKS)) {
        expect(html).not.toContain(mark);
      }
      expect(
        html.split(`aria-label="${t("en", "operator.shell.navLabel")}"`).length -
          1,
      ).toBe(0);
      expect(
        permissionBadgeCount(html, t("en", "common.operator.permission.general")),
      ).toBe(0);
      expect(
        permissionBadgeCount(html, t("en", "common.operator.permission.finance")),
      ).toBe(0);
      // 姓名原值不进这种异常说明页。
      expect(html).not.toContain('name="displayName"');
      expect(html).not.toContain("Ada Lovelace");
    },
  );
});

describe("/account action：保存与清空", () => {
  it("写入新姓名：200 带 saved，写库，loader 读到新值（验收标准 1）", async () => {
    const { loader, action, commitLogin } = await loadRoute();
    await seedUser("requester-1", "requester");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const result = (await action(
      actionArgs(nameForm("Ngāire Wilson"), { Cookie: cookie }),
    )) as ActionData;

    // 不再 302：成功直接带数据返回（页面据此显示「已保存」提示），
    // 不带 init 即框架按 200 处理。
    expect(result.data).toEqual({ saved: true });
    expect(result.init?.status).toBeUndefined();
    expect((await state.repo!.getUser("requester-1"))?.displayName).toBe(
      "Ngāire Wilson",
    );
    // 重新走 loader 读到新值（框架重验证 loader，输入框拿到新姓名）。
    const data = await loader(loaderArgs({ Cookie: cookie }));
    expect(data.displayName).toBe("Ngāire Wilson");
  });

  it("表单夹带别人的 userId 等多余字段：只改会话本人，别人的姓名不变", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedUser("requester-1", "requester");
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const fd = nameForm("Ngāire Wilson");
    fd.set("userId", "worker-1");
    fd.set("id", "worker-1");

    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as ActionData;

    expect(result.data).toEqual({ saved: true });
    expect(result.init?.status).toBeUndefined();
    expect((await state.repo!.getUser("requester-1"))?.displayName).toBe(
      "Ngāire Wilson",
    );
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });

  it.each([
    ["空串", ""],
  ] as const)("%s：清空，读回的对象没有 displayName 键", async (_label, value) => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      actionArgs(nameForm(value), { Cookie: cookie }),
    )) as ActionData;

    expect(result.data).toEqual({ saved: true });
    expect(result.init?.status).toBeUndefined();
    // 库里变回 NULL：读回不带 displayName 键（与 PG 读回形状一致）。
    expect(await state.repo!.getUser("worker-1")).toEqual({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      sessionVersion: expect.any(Number),
      createdAt: expect.any(Date),
    });
  });

  it("缺字段（空表单）：400 invalid，不是清空，姓名不变", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      actionArgs(new FormData(), { Cookie: cookie }),
    )) as ErrorActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("invalid");
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });

  it("重复字段：400 invalid，姓名不变", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = nameForm("Ngāire Wilson");
    fd.append("displayName", "Second Value");
    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as ErrorActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("invalid");
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });

  it("File 字段（非字符串）：400 invalid，姓名不变", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const fd = new FormData();
    fd.append("displayName", new File(["Zq"], "name.txt", { type: "text/plain" }));
    const result = (await action(actionArgs(fd, { Cookie: cookie }))) as ErrorActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("invalid");
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });
});

describe("/account action：跨站与登录", () => {
  it("跨站 POST（外站 Origin）：抛出 403，姓名不变（#226）", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      action(
        actionArgs(nameForm("Ngāire Wilson"), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });

  it("未登录 POST：302 到登录页，不写库", async () => {
    const { action } = await loadRoute();
    await seedWithName("worker-1", "worker");

    const caught = await catchThrown(() => action(actionArgs(nameForm("Ngāire Wilson"))));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Faccount",
    );
    expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
  });
});

/** 400、错误码、库里姓名原样——恶意输入用例每条都走这三条断言。 */
async function expectRejected(
  value: string,
  error: "invalidCharacters" | "tooLong" | "blank",
): Promise<void> {
  const { action, commitLogin } = await loadRoute();
  await seedWithName("worker-1", "worker");
  const cookie = await commitLogin(new Request("http://x/"), "worker-1");

  const result = (await action(
    actionArgs(nameForm(value), { Cookie: cookie }),
  )) as ErrorActionData;

  expect(result.init?.status).toBe(400);
  expect(result.data?.error).toBe(error);
  expect((await state.repo!.getUser("worker-1"))?.displayName).toBe(OLD_NAME);
}

describe("/account action：恶意输入（#1030 验收标准 2）", () => {
  /** 单独代理字符（写法同 app/core/warranty-claim.test.ts）：表单走
   * multipart UTF-8 编码时会被替换成 U+FFFD（可见字符、核心校验放行），
   * 到不了路由层；「原串拒绝」的覆盖在核心侧
   * （app/test/malicious-inputs.test.ts 的 parseDisplayName 那组）。 */
  function hasLoneSurrogate(value: string): boolean {
    return /[\uD800-\uDFFF]/.test(value);
  }

  it.each(controlChars)("$label：400 invalidCharacters，姓名不变", ({ value }) =>
    expectRejected(value, "invalidCharacters"),
  );

  it.each(invisibleAndBidi.filter(({ value }) => !hasLoneSurrogate(value)))(
    "$label：400 invalidCharacters，姓名不变",
    ({ value }) => expectRejected(value, "invalidCharacters"),
  );

  it.each(invisibleFormatting)(
    "$label：400 invalidCharacters，姓名不变",
    ({ value }) => expectRejected(value, "invalidCharacters"),
  );

  // emptyAndLong 里只有超长的条目按 tooLong 拒；空串与「只有空白」的
  // 语义不同（前者清空、后者含 TAB 按控制字符拒），已在上面单独覆盖。
  const tooLong = emptyAndLong.filter((item: MaliciousCase<string>) =>
    item.label.includes("超长"),
  );
  it.each(tooLong)("$label：400 tooLong，姓名不变", ({ value }) =>
    expectRejected(value, "tooLong"),
  );

  it("只有空白（TAB 属控制字符，不算清空）：400 invalidCharacters", async () => {
    const onlyWhitespace = emptyAndLong.find((item) => item.label === "只有空白");
    await expectRejected(onlyWhitespace!.value, "invalidCharacters");
  });

  // 不含控制字符的纯空白（trim 去得掉、又不在 NAME_INVISIBLE 里）：
  // 按非法处理报 blank，不再当成清空（#3696）。
  it.each([
    ["半角空格", "   "],
    ["全角空格 U+3000", "\u3000"],
  ] as const)("%s：400 blank，姓名不变", (_label, value) =>
    expectRejected(value, "blank"),
  );
});

describe("/account action 400：不回显提交的姓名原文（ADR 0013）", () => {
  // 提交值用 90 个字符的 Zq（超长，触 tooLong），与种子旧值互不重叠。
  const submitted = "Zq".repeat(45);
  const tooLongText = "The name is limited to 80 characters.";

  it("actionData 只带错误码，响应数据不含提交串", async () => {
    const { action, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await action(
      actionArgs(nameForm(submitted), { Cookie: cookie }),
    )) as ErrorActionData;

    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("tooLong");
    expect(JSON.stringify(result.data)).not.toContain(submitted);
    expect(JSON.stringify(result.data)).not.toContain(OLD_NAME);
  });

  it("渲染出的错误提示存在且唯一，页面不含提交串", async () => {
    const { loader, action, Page, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const loaderData = await loader(loaderArgs({ Cookie: cookie }));
    // 用 action 真实返回的载荷渲染：action 若把提交值塞进 400 载荷、页面
    // 又拿它回填，这里会变红。
    const result = (await action(
      actionArgs(nameForm(submitted), { Cookie: cookie }),
    )) as ErrorActionData;

    const html = renderPage(Page, loaderData, result.data);

    // 错误提示存在且唯一（按字典固定文案计数，不在整页里碰运气）。
    expect(html).toContain("aria-live=\"polite\"");
    expect(html.split(tooLongText).length).toBe(2);
    // 400 不算保存成功：没有「已保存」提示（验收标准 2，正向断言在
    // 下一个 describe）。
    expect(html).not.toContain('role="status"');
    // 页面（含输入框的 value）不含提交的原文，只回到 loader 的旧值。
    expect(html).not.toContain(submitted);
    expect(html).toContain(`value="${OLD_NAME}"`);
  });
});

describe("/account action 400 blank：提示存在且唯一（#3696）", () => {
  // 提交值用纯空格，与种子旧值互不重叠；en、zh-CN 各按字典固定文案
  // 计数（不在整页里碰运气）。撇号在静态标记里转义成 &#x27;
  //（写法同 root.render.test.tsx）。
  const submitted = "   ";
  const blankTextEnHtml =
    "The name can&#x27;t be only spaces. Leave it empty to clear it.";
  const blankTextZh = "姓名不能只有空白；留空保存即清除。";

  it("en：blank 提示恰好一处，页面不含提交串，输入框回到旧值", async () => {
    const { loader, action, Page, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    const loaderData = await loader(loaderArgs({ Cookie: cookie }));
    const result = (await action(
      actionArgs(nameForm(submitted), { Cookie: cookie }),
    )) as ErrorActionData;
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("blank");

    const html = renderPage(Page, loaderData, result.data);

    expect(html).toContain('aria-live="polite"');
    expect(html.split(blankTextEnHtml).length).toBe(2);
    // 400 不算保存成功：没有「已保存」提示。
    expect(html).not.toContain('role="status"');
    // 页面（含输入框的 value）不含提交的空白串，只回到 loader 的旧值。
    expect(html).toContain(`value="${OLD_NAME}"`);
  });

  it("zh-CN：blank 提示恰好一处，且不出现英文文案", async () => {
    const { loader, action, Page, commitLogin } = await loadRoute();
    await seedWithName("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 种子用户没设 users.lang，语言走 lang cookie。
    const loaderData = await loader(
      loaderArgs({
        // lang cookie 按 /lang 的写入方式构造（值是签名的，不能手拼），
        // 与会话 cookie 拼在同一个头里（写法同 operator.categories.new.test.ts）。
        Cookie: `${cookie}; ${await serializeLangCookie("zh-CN")}`,
      }),
    );
    const result = (await action(
      actionArgs(nameForm(submitted), { Cookie: cookie }),
    )) as ErrorActionData;
    expect(result.data?.error).toBe("blank");

    const html = renderPage(Page, loaderData, result.data);

    expect(html).toContain('aria-live="polite"');
    expect(html.split(blankTextZh).length).toBe(2);
    expect(html).not.toContain(blankTextEnHtml);
  });
});

describe("/account 保存成功：显示「已保存」提示（#2832 验收标准 1）", () => {
  it("渲染成功响应：role=status 的 Saved. 恰好一个，输入框是重验证后的新姓名", async () => {
    const { loader, action, Page, commitLogin } = await loadRoute();
    await seedUser("worker-1", "worker");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 用 action 真实返回的载荷渲染；loaderData 用重验证（重新走 loader）
    // 后的结果——框架在 data() 响应后照常重验证，输入框拿到新姓名。
    const result = (await action(
      actionArgs(nameForm("Ngāire Wilson"), { Cookie: cookie }),
    )) as ActionData;
    const reloaded = await loader(loaderArgs({ Cookie: cookie }));

    const html = renderPage(Page, reloaded, result.data);

    // 「已保存」提示存在且唯一：role="status" 恰好 1 个、文案是字典的
    // "Saved."（按元素渲染计数，不在整页里碰运气）。
    expect(html.split('role="status"').length).toBe(2);
    expect(html).toContain(">Saved.</p>");
    // 输入框显示新保存的姓名；没有错误提示。
    expect(html).toContain('value="Ngāire Wilson"');
    expect(html).not.toContain('aria-live="polite"');
  });
});

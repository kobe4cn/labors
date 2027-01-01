// root loader 契约（#155）：除界面语言外返回 homePath——错误页「回到首页」
// 按角色指向本角色首页（Requester → /requester/jobs、Worker → /worker/jobs、
// Operator → /operator/jobs，与 app/auth/role-home.ts 的 roleHomePath 同一份；
// 未登录回 /）。repository.server 换成内存 fake，写法照
// app/routes/requester.jobs.test.ts；在 app/ 根下，mock 与 import 路径不带
// routes/ 前缀。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/root";
import { InMemoryRepository } from "./core/fakes";
import type { UserRole } from "./core/ports/user";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("./db/repository.server", async () => {
  const { InMemoryRepository } = await import("./core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadRoot() {
  vi.resetModules();
  const root = await import("./root");
  const { commitLogin } = await import("./auth/session.server");
  return { root, commitLogin };
}

function getLoaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("root loader：homePath 按角色指向本角色首页", () => {
  it("Requester 登录：/requester/jobs，lang 仍是用户偏好", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      lang: "zh-CN",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.homePath).toBe("/requester/jobs");
    expect(data.lang).toBe("zh-CN");
  });

  it("Worker 登录：/worker/jobs", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.homePath).toBe("/worker/jobs");
  });

  it("Operator 登录：/operator/jobs", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.homePath).toBe("/operator/jobs");
  });

  it("未登录：回 /，不抛（每个页面都会跑 root loader）", async () => {
    const { root } = await loadRoot();

    const data = await root.loader(getLoaderArgs());

    expect(data.homePath).toBe("/");
    expect(data.lang).toBe("en");
  });

  it("已登录请求只读一次用户：lang 与 homePath 基于同一个 user（#252）", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
      lang: "zh-CN",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // commitLogin 自己会调一次 getUser（session.server.ts），spy 要在这之后装，
    // 否则登录那一次也被数进去。
    const getUser = vi.spyOn(state.repo!, "getUser");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(getUser).toHaveBeenCalledTimes(1);
    expect(data.lang).toBe("zh-CN");
    expect(data.homePath).toBe("/requester/jobs");
  });

  it("未登录请求不读用户（#252）", async () => {
    const { root } = await loadRoot();
    const getUser = vi.spyOn(state.repo!, "getUser");

    await root.loader(getLoaderArgs());

    expect(getUser).not.toHaveBeenCalled();
  });
});

describe("root loader：loggedIn 布尔（#1030）", () => {
  const expectedKeys = ["homePath", "invalidRole", "lang", "loggedIn"].sort();

  it("已登录：true、invalidRole false；返回对象的键正好是 lang、homePath、loggedIn、invalidRole（不下发 user、姓名、手机号、role）", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.updateUserDisplayName("requester-1", "Aroha Smith");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.loggedIn).toBe(true);
    expect(data.invalidRole).toBe(false);
    expect(Object.keys(data).sort()).toEqual(expectedKeys);
    // 姓名只进 /account 自己的 loader，不进 root 的 hydration 数据。
    expect(JSON.stringify(data)).not.toContain("Aroha Smith");
    expect(JSON.stringify(data)).not.toContain("+64210000001");
  });

  it("未登录：false，键集合相同", async () => {
    const { root } = await loadRoot();

    const data = await root.loader(getLoaderArgs());

    expect(data.loggedIn).toBe(false);
    expect(data.invalidRole).toBe(false);
    expect(Object.keys(data).sort()).toEqual(expectedKeys);
  });

  it("已登录但角色是白名单外的脏值：loggedIn true、invalidRole true（#3824）", async () => {
    const { root, commitLogin } = await loadRoot();
    // users.role 是没有 CHECK 的 text 列，脏值只能绕过 UserRole 类型造
    // （InMemory 仓库原样存储，不校验白名单）。
    await state.repo!.createUser({
      id: "dirty-role-1",
      phone: "+64210000007",
      role: "supervisor" as unknown as UserRole,
    });
    const cookie = await commitLogin(new Request("http://x/"), "dirty-role-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.loggedIn).toBe(true);
    expect(data.invalidRole).toBe(true);
    expect(data.homePath).toBe("/");
    // role 原值不进 hydration 数据。
    expect(JSON.stringify(data)).not.toContain("supervisor");
  });
});

// shouldRevalidate（#3133 网络中断）：叶子路由的 action 中断时 root loader
//（lang / homePath / loggedIn）默认仍会重读——中断还在时这条 .data GET
// 也失败、整页跳 500。中断结果不重读；其余照默认（登录后靠重读更新导航）。
describe("root shouldRevalidate：网络中断不重读（#3133）", () => {
  const base = {
    defaultShouldRevalidate: false,
  } as Parameters<typeof import("./root").shouldRevalidate>[0];

  it("中断结果不重读（即使默认要重读）", async () => {
    const { shouldRevalidate } = await import("./root");

    expect(
      shouldRevalidate({
        ...base,
        actionResult: { networkError: true },
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
  });

  it("其余情况照默认", async () => {
    const { shouldRevalidate } = await import("./root");

    expect(shouldRevalidate({ ...base })).toBe(false);
    expect(shouldRevalidate({ ...base, defaultShouldRevalidate: true })).toBe(
      true,
    );
  });
});

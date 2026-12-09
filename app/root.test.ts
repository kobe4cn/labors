// root loader 契约（#155）：除界面语言外返回 homePath——错误页「回到首页」
// 按角色指向本角色首页（Requester → /requester/jobs；Worker、Operator 还没有
// 首页，和未登录一样回 /）。repository.server 换成内存 fake，写法照
// app/routes/requester.jobs.test.ts；在 app/ 根下，mock 与 import 路径不带
// routes/ 前缀。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/root";
import { InMemoryRepository } from "./core/fakes";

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

  it("Worker 登录：还没有首页，回 /", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.homePath).toBe("/");
  });

  it("Operator 登录：还没有首页，回 /", async () => {
    const { root, commitLogin } = await loadRoot();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const data = await root.loader(getLoaderArgs({ Cookie: cookie }));

    expect(data.homePath).toBe("/");
  });

  it("未登录：回 /，不抛（每个页面都会跑 root loader）", async () => {
    const { root } = await loadRoot();

    const data = await root.loader(getLoaderArgs());

    expect(data.homePath).toBe("/");
    expect(data.lang).toBe("en");
  });
});

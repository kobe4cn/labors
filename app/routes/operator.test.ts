// /operator 布局 loader 的权限契约（#179）：未登录 302，非 Operator 403；
// isFinance 只看 user.operatorPermission === "finance"——未设权限与 general
// 都是 false（不要用 requireOperator(request, "general") 区分，效果与不传一样）。
// repository.server 换成内存 fake（写法同 app/routes/requester.jobs.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator";
import { InMemoryRepository } from "../core/fakes";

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

async function loadLayout() {
  vi.resetModules();
  const operatorLayout = await import("./operator");
  const { commitLogin } = await import("../auth/session.server");
  return { operatorLayout, commitLogin };
}

function getLoaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/operator/categories", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 建 Operator 并登录，返回会话 cookie；permission 为 undefined 表示未设权限。 */
async function loginOperator(
  commitLogin: (request: Request, userId: string) => Promise<string>,
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined
      ? {}
      : { operatorPermission }),
  });
  return commitLogin(new Request("http://x/"), id);
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/operator 布局 loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcategories", async () => {
    const { operatorLayout } = await loadLayout();

    const caught = await catchThrown(() => operatorLayout.loader(getLoaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories",
    );
  });

  it("Requester 登录：403", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      operatorLayout.loader(getLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Worker 登录：同样 403", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      operatorLayout.loader(getLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("general Operator：放行，isFinance 为 false", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    const cookie = await loginOperator(
      commitLogin,
      "operator-general",
      "+64210000005",
      "general",
    );

    const data = (await operatorLayout.loader(
      getLoaderArgs({ Cookie: cookie }),
    )) as { operatorName: string; isFinance: boolean };

    // operator-general 不是种子账号也没有 displayName：外壳名回落到 id。
    expect(data.operatorName).toBe("operator-general");
    expect(data.isFinance).toBe(false);
  });

  it("未设权限的 Operator：放行，isFinance 同样为 false（按 General 展示）", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    const cookie = await loginOperator(
      commitLogin,
      "operator-unset",
      "+64210000006",
    );

    const data = (await operatorLayout.loader(
      getLoaderArgs({ Cookie: cookie }),
    )) as { isFinance: boolean };

    expect(data.isFinance).toBe(false);
    // 同一 loader 结果喂给导航拼装，也不出财务专属的 Recovery 入口（#1027）。
    const { operatorNavItems } = await import("../ui/role-navs");
    expect(
      operatorNavItems("en", data.isFinance).some(
        (item) => item.key === "recoveries",
      ),
    ).toBe(false);
  });

  it("finance Operator：放行，isFinance 为 true", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    const cookie = await loginOperator(
      commitLogin,
      "operator-finance",
      "+64210000007",
      "finance",
    );

    const data = (await operatorLayout.loader(
      getLoaderArgs({ Cookie: cookie }),
    )) as { operatorName: string; isFinance: boolean };

    // operator-finance 同样是非种子账号：外壳名回落到 id 本身。
    expect(data.operatorName).toBe("operator-finance");
    expect(data.isFinance).toBe(true);
  });
});

describe("/operator 布局 loader：外壳名字口径（#1536 3/3）", () => {
  it("Operator 有 displayName：operatorName 下发显示名", async () => {
    const { operatorLayout, commitLogin } = await loadLayout();
    await state.repo!.createUser({
      id: "operator-named",
      phone: "+64210000008",
      role: "operator",
    });
    await state.repo!.updateUserDisplayName("operator-named", "Ops Alice");
    const cookie = await commitLogin(new Request("http://x/"), "operator-named");

    const data = (await operatorLayout.loader(
      getLoaderArgs({ Cookie: cookie }),
    )) as { operatorName: string };

    expect(data.operatorName).toBe("Ops Alice");
  });
});

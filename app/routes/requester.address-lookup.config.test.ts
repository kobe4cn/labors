// 凭据配置对 action 的行为（#829，#938 验收后续项）：不 mock
// address-lookup.server，用真模块 + vi.stubEnv 验证——全不配时两个 intent
// 都 unavailable（200，发布页退回手动输入）；只配一个时请求要走到
// getServerAddressLookup() 并让它抛错（不能先用 isAddressLookupConfigured()
// 预判，那会在生产环境静默关掉补全）。写法照
// app/address/address-lookup.server.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/requester.address-lookup";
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

// 两个变量都 stub 成非 undefined（不配就 stub 成 ""）：留 undefined 的话
// 真模块的 readAddressEnv 会从宿主机 .env 读值（写法同
// app/address/address-lookup.server.test.ts），沙箱 .env 里有
// DATABASE_URL 等无关变量、也可能有真 Key。
function stubAddressEnv(key: string, secret: string): void {
  vi.stubEnv("ADDRESSFINDER_KEY", key);
  vi.stubEnv("ADDRESSFINDER_SECRET", secret);
}

async function loadRoutes() {
  vi.resetModules();
  const route = await import("./requester.address-lookup");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function actionArgs(body: BodyInit, cookie: string): Route.ActionArgs {
  return {
    request: new Request("http://x/requester/address-lookup", {
      method: "post",
      body,
      headers: { Origin: "http://x", Cookie: cookie },
    }),
    context: {},
  } as Route.ActionArgs;
}

function lookupForm(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.set(name, value);
  }
  return form;
}

async function loginRequester() {
  const { route, commitLogin } = await loadRoutes();
  await state.repo!.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const cookie = await commitLogin(new Request("http://x/"), "requester-1");
  return { route, cookie };
}

/** action 里 data() 的返回（DataWithResponseInit）。 */
type ActionResult = { data: unknown; init: ResponseInit };

/** 抛出的错误捕下来，返回抛出的值。 */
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
  state.repo = new InMemoryRepository();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // 动态 import 拿的是当前模块表里的实例（与 action 用的是同一个），
  // 清单例避免用例间串（写法同 address-lookup.server.test.ts）。
  const { closeServerAddressLookup } = await import(
    "../address/address-lookup.server"
  );
  closeServerAddressLookup();
});

describe("/requester/address-lookup：凭据配置（真 address-lookup.server）", () => {
  it("全不配：suggest 与 resolve 都返回 {status:\"unavailable\"}（200）", async () => {
    stubAddressEnv("", "");
    const { route, cookie } = await loginRequester();

    const suggest = (await route.action(
      actionArgs(lookupForm({ intent: "suggest", q: "Queen St" }), cookie),
    )) as unknown as ActionResult;
    const resolve = (await route.action(
      actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), cookie),
    )) as unknown as ActionResult;

    expect(suggest.init.status).toBe(200);
    expect(suggest.data).toEqual({ status: "unavailable" });
    expect(resolve.init.status).toBe(200);
    expect(resolve.data).toEqual({ status: "unavailable" });
  });

  it("只配 KEY：action 抛错，不吞成 unavailable", async () => {
    stubAddressEnv("fake-key", "");
    const { route, cookie } = await loginRequester();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(lookupForm({ intent: "suggest", q: "Queen St" }), cookie),
      ),
    );

    expect(caught).toBeInstanceOf(Error);
    // 只报缺的变量名，不带值（凭据不进日志）。
    expect((caught as Error).message).toContain("ADDRESSFINDER_SECRET");
    expect((caught as Error).message).not.toContain("fake-key");
  });

  it("只配 SECRET：同样抛错", async () => {
    stubAddressEnv("", "fake-secret");
    const { route, cookie } = await loginRequester();

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(lookupForm({ intent: "resolve", id: "pxid-1" }), cookie),
      ),
    );

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("ADDRESSFINDER_KEY");
    expect((caught as Error).message).not.toContain("fake-secret");
  });
});

// 凭据配置对 action 的行为（#829，#938 验收后续项；#1360 改）：不 mock
// address-lookup.server，用真模块 + vi.stubEnv 验证——凭据缺任何一个
//（全不配、只配 KEY、只配 SECRET）时两个 intent 都抛错并点名缺的变量，
// 不吞成 unavailable：「全不配就关掉补全、退回手填」的退路已去掉，补全
// 恒开启（#1360，ADR 0016）。缺 key 的进程在启动挂点就起不来，这里测的
// 是不经启动挂点的调用方（测试、脚本）拿到的兜底。写法照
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
  // missing：报错里点名的变量（名单里的顺序）；values：stub 进去的值，
  // 断言它们不出现在报错里（凭据不进日志）。
  const cases = [
    {
      label: "全不配",
      key: "",
      secret: "",
      missing: "ADDRESSFINDER_KEY, ADDRESSFINDER_SECRET",
      values: [] as string[],
    },
    {
      label: "只配 KEY",
      key: "fake-key",
      secret: "",
      missing: "ADDRESSFINDER_SECRET",
      values: ["fake-key"],
    },
    {
      label: "只配 SECRET",
      key: "",
      secret: "fake-secret",
      missing: "ADDRESSFINDER_KEY",
      values: ["fake-secret"],
    },
  ];

  it.each(cases)(
    "$label：suggest 与 resolve 都抛错，完整文案只点名缺的变量",
    async ({ key, secret, missing, values }) => {
      stubAddressEnv(key, secret);
      const { route, cookie } = await loginRequester();

      const forms: Record<string, string>[] = [
        { intent: "suggest", q: "Queen St" },
        { intent: "resolve", id: "pxid-1" },
      ];
      for (const fields of forms) {
        const caught = await catchThrown(() =>
          route.action(actionArgs(lookupForm(fields), cookie)),
        );

        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe(
          `地址补全配置缺：${missing}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`,
        );
        for (const value of values) {
          expect((caught as Error).message).not.toContain(value);
        }
      }
    },
  );
});

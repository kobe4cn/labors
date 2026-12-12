// /healthz 的 loader 契约（#791，父票 #567/#560）：Web 只读健康检查。
// 不带 cookie 也能访问（不读 session，响应不带 Set-Cookie），响应体只有
// ok / advanceLagSeconds 两个键，不含任何业务字段或错误信息；库连不上
//（含语句超时被打断）503，调度推进滞后只报 ok:false 仍 200——Web 自己
// 是好的，别让负载均衡把 Web 摘掉。判定纯函数复用 app/scheduler-health.ts
//（#790 的命令行健康检查同一份）。repository.server 换成只桩
// getSystemState 的假仓库（写法同 app/routes/logout.test.ts）：不需要库，
// 还能断言传给 getSystemState 的语句超时参数。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/healthz";
import type { SystemState } from "../core/ports/system";

type GetSystemState = (options?: {
  statementTimeoutMs?: number;
}) => Promise<SystemState | undefined>;

const state = vi.hoisted(() => ({
  getSystemState: undefined as GetSystemState | undefined,
}));

vi.mock("../db/repository.server", () => ({
  getServerRepository: () => ({
    getSystemState: (options?: { statementTimeoutMs?: number }) =>
      state.getSystemState?.(options),
  }),
}));

async function loadRoute() {
  vi.resetModules();
  return import("./healthz");
}

/** 不带 cookie 的 GET（健康检查不要求登录）。 */
function getHealthz(): Route.LoaderArgs {
  return {
    request: new Request("http://x/healthz"),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
  // 本地 .env 里的阈值不干扰：按未设置走默认 600000ms。
  vi.stubEnv("ADVANCE_STALE_AFTER_MS", undefined);
  state.getSystemState = vi.fn(async () => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("/healthz loader：只读健康检查", () => {
  it("不带 cookie：200，响应体恰好 ok / advanceLagSeconds 两个键，no-store、无 Set-Cookie，getSystemState 带语句超时", async () => {
    state.getSystemState = vi.fn(async () => ({
      lastAdvancedAt: new Date("2026-12-12T11:59:59.000Z"),
    }));
    const healthz = await loadRoute();

    const response = (await healthz.loader(getHealthz())) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["ok", "advanceLagSeconds"]);
    expect(body).toEqual({ ok: true, advanceLagSeconds: 1 });
    expect(state.getSystemState).toHaveBeenCalledWith({
      statementTimeoutMs: 2000,
    });
  });

  it("距上次推进超过阈值：ok:false 但仍 200（不把 Web 摘掉）", async () => {
    state.getSystemState = vi.fn(async () => ({
      lastAdvancedAt: new Date("2026-12-12T11:49:59.000Z"),
    }));
    const healthz = await loadRoute();

    const response = (await healthz.loader(getHealthz())) as Response;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, advanceLagSeconds: 601 });
  });

  it("从未推进：ok:false、advanceLagSeconds:null", async () => {
    state.getSystemState = vi.fn(async () => undefined);
    const healthz = await loadRoute();

    const response = (await healthz.loader(getHealthz())) as Response;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: false,
      advanceLagSeconds: null,
    });
  });

  it("getSystemState reject（语句超时一类的库错误）：503，响应体只有这两个键、不含错误信息", async () => {
    state.getSystemState = vi.fn(() =>
      Promise.reject(new Error("canceling statement due to statement timeout")),
    );
    const healthz = await loadRoute();

    const response = (await healthz.loader(getHealthz())) as Response;

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["ok", "advanceLagSeconds"]);
    expect(body).toEqual({ ok: false, advanceLagSeconds: null });
    expect(JSON.stringify(body)).not.toContain("canceling");
  });

  it("ADVANCE_STALE_AFTER_MS 非法：loader 抛错（配置错误是 500，不吞成 503），且没碰库", async () => {
    vi.stubEnv("ADVANCE_STALE_AFTER_MS", "bogus");
    const healthz = await loadRoute();

    await expect(healthz.loader(getHealthz())).rejects.toThrow(
      /ADVANCE_STALE_AFTER_MS/,
    );
    expect(state.getSystemState).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * getServerAuditLog 的组装（#3173）：懒加载单例，与 Repository 共享
 * getServerPool 的同一个连接池。getServerPool 与 PostgresAuditLog 都用
 * mock（poolCalls 计数写法同 marketplace.server.test.ts）：不用连库就
 * 能断言传给适配器的是同一个 pool。
 */
const state = vi.hoisted(() => ({
  poolCalls: 0,
  pools: [] as unknown[],
  stores: [] as { pool: unknown }[],
}));

vi.mock("../db/repository.server", () => ({
  getServerPool: () => {
    state.poolCalls += 1;
    const pool = { end: async () => {} };
    state.pools.push(pool);
    return pool;
  },
}));

vi.mock("../db/postgres-audit-log", () => ({
  PostgresAuditLog: class {
    pool: unknown;
    constructor(pool: unknown) {
      this.pool = pool;
      state.stores.push(this);
    }
  },
}));

describe("getServerAuditLog（#3173）", () => {
  beforeEach(() => {
    // 单例在模块里：每个用例 resetModules 后重新 import，拿到全新单例
    vi.resetModules();
    state.poolCalls = 0;
    state.pools = [];
    state.stores = [];
  });

  it("两次调用拿到同一个实例，传进去的是 getServerPool 的同一个 pool", async () => {
    const { getServerAuditLog } = await import("./audit-log.server");
    expect(state.poolCalls).toBe(0);
    const first = getServerAuditLog();
    // 第一次调用才建池（懒加载，import 模块不能建池）
    expect(state.poolCalls).toBe(1);
    const second = getServerAuditLog();
    expect(state.poolCalls).toBe(1);
    expect(second).toBe(first);
    expect(state.stores).toHaveLength(1);
    expect(state.stores[0]!.pool).toBe(state.pools[0]!);
  });
});

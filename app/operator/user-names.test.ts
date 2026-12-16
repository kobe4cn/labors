// user-names 的单元测试（#1689）：取名顺序 displayName → 种子账号预置名
// → id 本身（空串 displayName 不算名字，照打款页 #1396 的写法回落）；
// loadUserNames 把一页的 id 去重后只调一次 getUsersByIds，查不到的 id
// 回落到 id 本身。仓库用内存 fake（同 loader 测试），业务规则不碰 PG。
import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { countingProxy } from "../test/counting-proxy";
import { loadUserNames, userDisplayName } from "./user-names";

/** 记录每次 getUsersByIds 收到的 id（断言去重用）。 */
function spyUserIds(repo: InMemoryRepository) {
  const seen: string[][] = [];
  return {
    seen,
    repo: {
      getUsersByIds: async (ids: readonly string[]) => {
        seen.push([...ids]);
        return repo.getUsersByIds(ids);
      },
    },
  };
}

describe("userDisplayName：取名顺序", () => {
  it("有 displayName：显示 displayName（种子账号也一样）", () => {
    expect(userDisplayName("en", "worker-1", "王大锤")).toBe("王大锤");
    expect(userDisplayName("en", "w-other", "Alice")).toBe("Alice");
  });

  it("displayName 是空串：种子账号显示预置名，非种子账号显示 id 本身", () => {
    expect(userDisplayName("en", "worker-1", "")).toBe("Worker 1");
    expect(userDisplayName("en", "w-other", "")).toBe("w-other");
  });

  it("没有 displayName：种子账号显示预置名（zh-CN 中文），非种子账号显示 id 本身", () => {
    expect(userDisplayName("zh-CN", "worker-2")).toBe("工人 2");
    expect(userDisplayName("en", "w-other")).toBe("w-other");
  });
});

describe("loadUserNames：批量取名", () => {
  it("有 displayName 显示 displayName；空串回落（种子预置名 / id 本身）", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
    await repo.createUser({ id: "w-3", phone: "+64210000003", role: "worker" });
    await repo.createUser({ id: "w-4", phone: "+64210000004", role: "worker" });
    await repo.updateUserDisplayName("worker-1", "王大锤");
    await repo.updateUserDisplayName("w-3", "Alice");
    await repo.updateUserDisplayName("w-4", "");

    const nameOf = await loadUserNames(
      repo,
      ["worker-1", "w-3", "w-4", "w-missing"],
      "en",
    );

    expect(nameOf("worker-1")).toBe("王大锤");
    expect(nameOf("w-3")).toBe("Alice");
    expect(nameOf("w-4")).toBe("w-4");
  });

  it("查不到的用户：种子账号仍显示预置名，非种子账号显示 id 本身", async () => {
    const repo = new InMemoryRepository();

    const nameOf = await loadUserNames(repo, ["worker-1", "w-missing"], "en");

    expect(nameOf("worker-1")).toBe("Worker 1");
    expect(nameOf("w-missing")).toBe("w-missing");
  });

  it("一页只调一次 getUsersByIds，id 去重后传入，不随行数增长", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
    const counted = countingProxy(repo);
    const { seen, repo: spied } = spyUserIds(counted.proxy);

    const nameOf = await loadUserNames(
      spied,
      ["worker-1", "w-2", "worker-1", "w-2", "worker-1"],
      "en",
    );

    expect(nameOf("worker-1")).toBe("Worker 1");
    expect(seen).toEqual([["worker-1", "w-2"]]);
    expect(counted.calls.getUsersByIds).toBe(1);
  });

  it("空集合也可以调（getUsersByIds 只调一次），取名函数回落到 id 本身", async () => {
    const repo = new InMemoryRepository();
    const counted = countingProxy(repo);

    const nameOf = await loadUserNames(counted.proxy, [], "en");

    expect(nameOf("w-missing")).toBe("w-missing");
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

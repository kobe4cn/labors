// seed 的生产环境保护契约（#91）：生产构建或生产模式下 seed 一律拒绝，
// 且不写任何数据；开发 / 测试环境保持幂等。判断用 isProduction()
// （app/env.server），stub 写法同 app/dev-guard.server.test.ts。
// 连测试库的 PostgreSQL 版用例在 app/db/postgres-repository.test.ts
// （#129：连库用例只允许放那一个文件，守卫见 pg-test-isolation.test.ts）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { ACCOUNTS, seed } from "./seed";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** 断言仓库里没有任何种子账号。 */
async function expectSeededNothing(repo: InMemoryRepository) {
  for (const account of ACCOUNTS) {
    expect(await repo.getUser(account.id)).toBeUndefined();
  }
}

/** 断言 4 个种子账号都在，角色与手机号正确。 */
async function expectAccountsSeeded(repo: InMemoryRepository) {
  for (const account of ACCOUNTS) {
    const user = await repo.getUser(account.id);
    expect(user, account.id).toBeDefined();
    expect(user?.phone).toBe(account.phone);
    expect(user?.role).toBe(account.role);
  }
}

describe("seed", () => {
  it("生产构建（PROD=true）下抛错说明原因，且不写任何账号", async () => {
    vi.stubEnv("PROD", true);
    const repo = new InMemoryRepository();
    const createUser = vi.spyOn(repo, "createUser");

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    await expectSeededNothing(repo);
    expect(createUser).not.toHaveBeenCalled();
  });

  it("生产模式（NODE_ENV=production）下也抛错，且不写任何账号", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repo = new InMemoryRepository();
    const createUser = vi.spyOn(repo, "createUser");

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    await expectSeededNothing(repo);
    expect(createUser).not.toHaveBeenCalled();
  });

  it("开发 / 测试环境下建出 4 个账号，重复执行幂等", async () => {
    const repo = new InMemoryRepository();

    await seed(repo);
    await expectAccountsSeeded(repo);

    // 第二遍按 id 跳过，不报错、不重复建。
    await seed(repo);
    await expectAccountsSeeded(repo);
  });
});

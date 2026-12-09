// seed 的生产环境保护契约（#91）：生产构建或生产模式下 seed 一律拒绝，
// 且不写任何数据；开发 / 测试环境保持幂等。判断用 isProduction()
// （app/env.server），stub 写法同 app/dev-guard.server.test.ts。
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { PostgresRepository } from "./postgres-repository";
import { runMigrations } from "./migrate";
import { ACCOUNTS, seed } from "./seed";
import { describePg, pgTestUrl, truncateAll } from "./test-db";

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
async function expectAccountsSeeded(repo: InMemoryRepository | PostgresRepository) {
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

describePg("seed（PostgreSQL）", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("生产模式下抛错，users 表没有任何写入", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repo = new PostgresRepository(pool);

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    const result = await pool.query<{ count: string }>(
      "SELECT count(*) FROM users",
    );
    expect(result.rows[0].count).toBe("0");
  });

  it("开发 / 测试环境下建出 4 个账号，重复执行幂等", async () => {
    const repo = new PostgresRepository(pool);

    await seed(repo);
    await seed(repo);

    await expectAccountsSeeded(repo);
    const result = await pool.query<{ count: string }>(
      "SELECT count(*) FROM users",
    );
    expect(result.rows[0].count).toBe("4");
  });
});

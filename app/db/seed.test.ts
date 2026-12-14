// seed 的生产环境保护契约（#91）：生产构建或生产模式下 seed 一律拒绝，
// 且不写任何数据；开发 / 测试环境保持幂等。判断用 isProduction()
// （app/env.server），stub 写法同 app/dev-guard.server.test.ts。
// 连测试库的 PostgreSQL 版用例在 app/db/postgres-repository.test.ts
// （#129：连库用例只允许放那一个文件，守卫见 pg-test-isolation.test.ts）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { PRESET_CATEGORIES } from "../core/category";
import { EQUIPMENT_IDS } from "../core/equipment";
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

/** 断言 5 个种子账号都在，角色、手机号与 Operator 权限正确。 */
async function expectAccountsSeeded(repo: InMemoryRepository) {
  for (const account of ACCOUNTS) {
    const user = await repo.getUser(account.id);
    expect(user, account.id).toBeDefined();
    expect(user?.phone).toBe(account.phone);
    expect(user?.role).toBe(account.role);
  }
  // Operator 权限（#179）：operator-1 财务、operator-2 普通运营，
  // 其余账号不带 operatorPermission。
  expect((await repo.getUser("operator-1"))?.operatorPermission).toBe("finance");
  expect((await repo.getUser("operator-2"))?.operatorPermission).toBe("general");
  for (const id of ["requester-1", "worker-1", "worker-2"]) {
    expect((await repo.getUser(id))?.operatorPermission, id).toBeUndefined();
  }
}

/** 断言两个 Worker 都有资料（#387）：全部 Category / Equipment、常驻
 * Ōtāhuhu / Auckland、半径 50km；非 Worker 账号没有资料。 */
async function expectWorkerProfilesSeeded(repo: InMemoryRepository) {
  for (const id of ["worker-1", "worker-2"]) {
    await expect(repo.getWorkerProfile(id), id).resolves.toMatchObject({
      userId: id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
  }
  await expect(repo.getWorkerProfile("requester-1")).resolves.toBeUndefined();
  await expect(repo.getWorkerProfile("operator-1")).resolves.toBeUndefined();
}

/** 断言演示 Organization 已建且 requester-1 是唯一的 admin（#1316）。 */
async function expectDemoOrganizationSeeded(repo: InMemoryRepository) {
  const orgs = await repo.listOrganizationsForUser("requester-1");
  expect(orgs).toHaveLength(1);
  expect(orgs[0].nzbn).toMatch(/^[0-9]{13}$/);
  const member = await repo.getOrganizationMember(orgs[0].id, "requester-1");
  expect(member).toEqual({
    orgId: orgs[0].id,
    userId: "requester-1",
    role: "admin",
  });
  return orgs[0];
}

describe("seed", () => {
  it("生产构建（PROD=true）下抛错说明原因，且不写任何账号", async () => {
    vi.stubEnv("PROD", true);
    const repo = new InMemoryRepository();
    const createUser = vi.spyOn(repo, "createUser");

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    await expectSeededNothing(repo);
    expect(createUser).not.toHaveBeenCalled();
    expect(await repo.listOrganizationsForUser("requester-1")).toEqual([]);
  });

  it("生产模式（NODE_ENV=production）下也抛错，且不写任何账号", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repo = new InMemoryRepository();
    const createUser = vi.spyOn(repo, "createUser");

    await expect(seed(repo)).rejects.toThrow(/生产环境禁止运行 seed/);

    await expectSeededNothing(repo);
    expect(createUser).not.toHaveBeenCalled();
    expect(await repo.listOrganizationsForUser("requester-1")).toEqual([]);
  });

  it("开发 / 测试环境下建出 5 个账号，Worker 带资料，requester-1 为唯一演示 Organization 的 admin，重复执行幂等（#387 / #1316）", async () => {
    const repo = new InMemoryRepository();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await seed(repo);
      await expectAccountsSeeded(repo);
      await expectWorkerProfilesSeeded(repo);
      const firstOrg = await expectDemoOrganizationSeeded(repo);
      const expectedPath = `/requester/organizations/${firstOrg.id}/payment-method`;
      expect(
        logSpy.mock.calls.some(([msg]) =>
          String(msg).includes(expectedPath),
        ),
      ).toBe(true);

      logSpy.mockClear();

      // 第二遍按 id 跳过，不报错、不重复建；资料覆盖写、仍是一份；
      // 演示 Organization 仍只有一个且为同一个 id，日志仍输出页面路径。
      await seed(repo);
      await expectAccountsSeeded(repo);
      await expectWorkerProfilesSeeded(repo);
      const secondOrg = await expectDemoOrganizationSeeded(repo);
      expect(secondOrg.id).toBe(firstOrg.id);
      expect(
        logSpy.mock.calls.some(([msg]) =>
          String(msg).includes(expectedPath),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("号码经过 normalizePhone 后再写库：本地写法写成 E.164（#114）", async () => {
    const repo = new InMemoryRepository();

    await seed(repo, [{ id: "extra-1", phone: "021 000 0009", role: "worker" }]);

    // 与发码 / 验码同一套规范化：同一个号码的写法不同也只有一个账号。
    const user = await repo.getUser("extra-1");
    expect(user?.phone).toBe("+64210000009");
    // 只建传入的账号，不夹带默认账号，也不建演示 Organization。
    expect(await repo.getUser("requester-1")).toBeUndefined();
    expect(await repo.listOrganizationsForUser("requester-1")).toEqual([]);
  });

  it("不合法的手机号抛错退出，且在任何写入之前失败（#114）", async () => {
    const repo = new InMemoryRepository();
    const createUser = vi.spyOn(repo, "createUser");

    await expect(
      seed(repo, [
        { id: "worker-1", phone: "+64210000002", role: "worker" },
        { id: "bad-1", phone: "021\t0000001", role: "worker" },
      ]),
    ).rejects.toThrow(/手机号不合法/);

    // 排在坏号码前面的合法账号也没写入：不留半截种子数据。
    expect(createUser).not.toHaveBeenCalled();
    expect(await repo.getUser("worker-1")).toBeUndefined();
    expect(await repo.getUser("bad-1")).toBeUndefined();
  });
});

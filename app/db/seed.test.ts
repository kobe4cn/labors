// seed 的生产环境保护契约（#91）：生产构建或生产模式下 seed 一律拒绝，
// 且不写任何数据；开发 / 测试环境保持幂等。判断用 isProduction()
// （app/env.server），stub 写法同 app/dev-guard.server.test.ts。
// 连测试库的 PostgreSQL 版用例在 app/db/postgres-repository.test.ts
// （#129：连库用例只允许放那一个文件，守卫见 pg-test-isolation.test.ts）。
import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { PRESET_CATEGORIES } from "../core/category";
import { EQUIPMENT_IDS } from "../core/equipment";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import { ID_NUMBER_ENC, LEGAL_NAME_ENC } from "../core/identity-verification-contract";
import { localDayKey } from "../i18n/datetime";
import { ACCOUNTS, seed } from "./seed";
import type { SeedIdentity } from "./seed-identity";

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

  it("传入 SeedIdentity：worker 各得一条 verified、未过期、带公民工作权利且证件照已删的记录，requester / operator 不写，重复执行幂等（#2518、#2756）", async () => {
    const repo = new InMemoryRepository();
    const store = new InMemoryIdentityVerificationStore();
    // 记录 markIdPhotoDeleted 的调用：只在「提交并通过」之后发生，
    // 调用次数与参数由此反推出每个 Worker 恰好一条记录、第二遍不再写。
    const deleted: { recordId: string; at: Date }[] = [];
    const identity: SeedIdentity = {
      store,
      markIdPhotoDeleted: async (recordId, at) => {
        deleted.push({ recordId, at });
      },
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const now = new Date();
      await seed(repo, ACCOUNTS, identity);
      await seed(repo, ACCOUNTS, identity);

      const today = localDayKey(now);
      const worker1 = await store.latestFor("worker-1");
      const worker2 = await store.latestFor("worker-2");
      // 两遍合计恰好 2 次 = 首遍每个 Worker 写一条、第二遍幂等跳过。
      expect(deleted).toHaveLength(2);
      expect(worker1?.status).toBe("verified");
      expect(worker2?.status).toBe("verified");
      // #2756：工作权利写入的是新西兰公民，否则会被抢单门槛拦下。
      expect(worker1?.workRightsType).toBe("citizen");
      expect(worker2?.workRightsType).toBe("citizen");
      // 到期日是今天加 5 年，晚于今天（未过期）。
      expect(worker1 && worker1.expiresOn > today).toBe(true);
      expect(worker2 && worker2.expiresOn > today).toBe(true);
      // 批量判定恰好两个种子 Worker 通过：requester / operator 没有记录。
      expect(
        await store.verifiedWorkerIds(
          ["worker-1", "worker-2", "requester-1", "operator-1", "operator-2"],
          today,
        ),
      ).toEqual(new Set(["worker-1", "worker-2"]));
      // #2756：工作权利门槛同样放行两个种子 Worker。
      expect(
        await store.currentWorkRights(
          ["worker-1", "worker-2", "requester-1", "operator-1", "operator-2"],
          today,
        ),
      ).toEqual(
        new Map([
          ["worker-1", { type: "citizen", visaExpiresOn: null }],
          ["worker-2", { type: "citizen", visaExpiresOn: null }],
        ]),
      );
      expect(await store.latestFor("requester-1")).toBeUndefined();
      expect(await store.latestFor("operator-1")).toBeUndefined();
      // 置证件照已删用的正是这两条记录的 id。
      expect(deleted.map((call) => call.recordId).sort()).toEqual(
        [worker1?.id, worker2?.id].sort(),
      );
      expect(await store.listPending()).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("已有 verified 但工作权利为空的存量记录：seed 补一条带公民工作权利的新记录（#2756）", async () => {
    const repo = new InMemoryRepository();
    const store = new InMemoryIdentityVerificationStore();
    // 先造存量：worker-1 身份核验已通过、工作权利列为空（#2756 读作
    // 「未提交」，会被抢单门槛拦下）。
    const submitted = await store.submit({
      id: "iv-worker-1-legacy",
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2099-06-30",
      idPhotoRef: "legacy-id-photo",
      selfieRef: "legacy-selfie",
      submittedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(submitted.ok).toBe(true);
    const reviewed = await store.review("iv-worker-1-legacy", {
      verified: true,
      reviewerId: "operator-1",
      at: new Date("2026-01-01T01:00:00.000Z"),
      legalNameEnc: LEGAL_NAME_ENC,
      idNumberEnc: ID_NUMBER_ENC,
    });
    expect(reviewed.ok).toBe(true);

    const deleted: { recordId: string; at: Date }[] = [];
    const identity: SeedIdentity = {
      store,
      markIdPhotoDeleted: async (recordId, at) => {
        deleted.push({ recordId, at });
      },
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const now = new Date();
      const today = localDayKey(now);
      // 补之前 worker-1 不在工作权利名单里。
      expect(
        (await store.currentWorkRights(["worker-1"], today)).has("worker-1"),
      ).toBe(false);

      await seed(repo, ACCOUNTS, identity);

      // worker-1 的最新记录变成 seed 补写的一条：verified、带公民工作
      // 权利、未过期，门槛放行；worker-2 照常走首遍种子。
      const latest = await store.latestFor("worker-1");
      expect(latest?.id).not.toBe("iv-worker-1-legacy");
      expect(latest?.status).toBe("verified");
      expect(latest?.workRightsType).toBe("citizen");
      expect(latest && latest.expiresOn >= today).toBe(true);
      expect(
        (await store.currentWorkRights(["worker-1", "worker-2"], today)).get(
          "worker-1",
        ),
      ).toEqual({ type: "citizen", visaExpiresOn: null });
      // 补写与 worker-2 的首遍种子都走完整提交 + 审核，各置一次证件照
      // 已删；再跑一遍幂等跳过，不再增加。
      const worker2 = await store.latestFor("worker-2");
      expect(deleted.map((call) => call.recordId).sort()).toEqual(
        [latest?.id, worker2?.id].sort(),
      );
      await seed(repo, ACCOUNTS, identity);
      expect(deleted).toHaveLength(2);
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

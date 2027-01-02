// /operator/audit-log 的 loader 契约（#3177，Audit Log 10b/11）：审计
// 记录列表。两档 Operator 都放行（ADR 0006）；general 的 rows、total、
// .data 响应都不含资金类动作（FINANCE_AUDIT_ACTIONS 在存储层排除，
// #3107「已决定」）；operatorPermission 为空值 / 脏值时按 general（仍
// 放行、仍排除资金类）。门禁用例照 operator.workers.test.ts；脏权限值
// 照 operator.jobs.test.ts；audit-log 的 mock 写法照同文件的 vi.hoisted
// state（InMemoryAuditLog 在 core/audit-log，只在测试里用）。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.audit-log";
import type { AuditAction, AuditActor, AuditEntry } from "../core/audit-log";
import { FINANCE_AUDIT_ACTIONS, InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";

const PAGE_URL = "http://x/operator/audit-log";
// .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
const DATA_URL = "http://x/operator/audit-log.data";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
  // 每次 record() 时刻 +1s：一次测试里写入的记录发生时刻互不相同，
  // 「按时间倒序」的断言才有确定结果。
  tick: 0,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(NOW_MS + state.tick++ * 1000),
      })),
  };
});

/** 时钟基点：2026-12-27T05:00Z；记录逐条 +1s。 */
const NOW_MS = Date.parse("2026-12-27T05:00:00Z");

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.audit-log");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  url = PAGE_URL,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

type LoaderData = {
  lang: string;
  rows: Array<{
    id: string;
    occurredAtLabel: string;
    actorUserId: string | null;
    actorLabel: string;
    actionLabel: string;
    subjectId: string | null;
    subjectLabel: string;
    objectId: string | null;
    objectLabel: string;
    scopeLabel: string;
    reasonLabel: string;
  }>;
  page: number;
  total: number;
  pageSize: number;
  active: Record<
    "actor" | "subject" | "action" | "from" | "to",
    string | undefined
  >;
  activeActorName: string | null;
  activeSubjectName: string | null;
  actionOptions: Array<{ value: string; label: string }>;
};

/** 建 Operator 并登录，返回会话 cookie。 */
async function loginOperator(
  commitLogin: (request: Request, userId: string) => Promise<string>,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id: "operator-test",
    phone: "+64210000005",
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  return commitLogin(new Request("http://x/"), "operator-test");
}

/** 建 Worker / Requester 各一名（门禁用例用）。 */
async function seedNonOperators(repo: InMemoryRepository): Promise<void> {
  await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
}

/** loader / 门禁抛出的重定向 / 403 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

type SeedEntry = Partial<Omit<AuditEntry, "action">> & { action: AuditAction };

/** 逐条写审计记录（一次一条，发生时刻逐条 +1s，倒序断言有确定结果）。 */
async function seedAuditEntries(entries: readonly SeedEntry[]): Promise<void> {
  for (const entry of entries) {
    await state.audit!.record([
      {
        actor: { kind: "system" },
        subject: null,
        object: null,
        scopeOrganizationId: null,
        reason: null,
        ...entry,
      },
    ]);
  }
}

/** 资金类 + 非资金类各若干条（动作码取自 AUDIT_ACTIONS 清单）。 */
async function seedFinanceAndRegular(): Promise<void> {
  await seedAuditEntries([
    // 非：最早，general 也看得到。
    { action: "worker.ban", reason: "恶意行为" },
    // 资金类两条（FINANCE_AUDIT_ACTIONS），只给 finance。
    { action: "payout.run", reason: null },
    { action: "recovery.writeOff", reason: "无法追回" },
    // 非资金类收尾（最新的两条，排在最前）。
    { action: "credential.approve" },
    { action: "identity.reject", reason: "照片模糊" },
  ]);
}

beforeEach(() => {
  state.tick = 0;
  state.repo = new InMemoryRepository();
  // 直接建 InMemoryAuditLog：种数据发生在 loader 之前，单例不能等
  // getServerAuditLog 首次调用才创建（mock 里的 ??= 与这里共用同一份）。
  state.audit = new InMemoryAuditLog({
    now: () => new Date(NOW_MS + state.tick++ * 1000),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 冷导入与转译挪到这里（#4007）：用例里 vi.resetModules() 后再 import 时
// 转译结果已缓存，单条用例不再承担冷导入耗时；这里不调 helper，避免 reset 与状态副作用。
beforeAll(async () => {
  await import("../core/fakes");
  await import("../core/audit-log");
  await import("./operator.audit-log");
  await import("../auth/session.server");
}, 60_000);

describe("/operator/audit-log loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Faudit-log", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Faudit-log",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedNonOperators(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedNonOperators(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedNonOperators(state.repo!);

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it.each(["general", "finance"] as const)(
    "%s Operator：放行，返回各自的列表数据",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      await seedFinanceAndRegular();
      const cookie = await loginOperator(commitLogin, operatorPermission);

      const data = (await route.loader(
        loaderArgs({ Cookie: cookie }),
      )) as LoaderData;

      expect(data.page).toBe(1);
      // general 排除资金类后剩 3 条，finance 看全部 5 条。
      expect(data.total).toBe(operatorPermission === "finance" ? 5 : 3);
    },
  );
});

describe("/operator/audit-log loader：资金类过滤", () => {
  it("general Operator：rows 与 total 都不含资金类动作，按时间倒序", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.total).toBe(3);
    expect(data.rows.map((row) => row.actionLabel)).toEqual([
      "Identity verification rejected",
      "Credential approved",
      "Worker banned",
    ]);
    // 整份下发数据都不含资金类动作码。
    expect(JSON.stringify(data)).not.toContain("payout.run");
    expect(JSON.stringify(data)).not.toContain("recovery.writeOff");
  });

  it("general Operator 用 .data 请求：同样不含资金类", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, DATA_URL),
    )) as LoaderData;

    expect(data.total).toBe(3);
    expect(JSON.stringify(data)).not.toContain("payout.run");
    expect(JSON.stringify(data)).not.toContain("recovery.writeOff");
  });

  it("finance Operator：看到全部记录（含资金类），total 不排除", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "finance");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.total).toBe(5);
    expect(data.rows.map((row) => row.actionLabel)).toEqual([
      "Identity verification rejected",
      "Credential approved",
      "Recovery written off",
      "Payout run",
      "Worker banned",
    ]);
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。脏值按 general 处理：放行，且资金类仍被服务端排除。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator 请求 %s：放行，rows 与 total 不含资金类",
    async (_label, url, permission) => {
      const { route, commitLogin } = await loadRoute();
      await seedFinanceAndRegular();
      const cookie = await loginOperator(commitLogin);
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });

      const data = (await route.loader(
        loaderArgs({ Cookie: cookie }, url),
      )) as LoaderData;

      expect(data.total).toBe(3);
      expect(JSON.stringify(data)).not.toContain("payout.run");
    },
  );
});

describe("/operator/audit-log loader：分页", () => {
  /** 造 count 条非资金类 + countFinance 条资金类（交替写入）。 */
  async function seedMany(count: number, countFinance: number): Promise<void> {
    const entries: SeedEntry[] = [];
    for (let i = 0; i < count; i++) {
      entries.push({ action: "credential.approve" });
    }
    for (let i = 0; i < countFinance; i++) {
      entries.push({ action: "payout.run" });
    }
    await seedAuditEntries(entries);
  }

  it("每页 50 条：general 第 1 页拿 50 条，total 是排除后的 55", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedMany(55, 2);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.rows).toHaveLength(50);
    expect(data.total).toBe(55);
    expect(data.pageSize).toBe(50);
    expect(data.page).toBe(1);
  });

  it("?page=2：拿剩下的 5 条，页码以请求为准", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedMany(55, 0);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?page=2`),
    )) as LoaderData;

    expect(data.rows).toHaveLength(5);
    expect(data.page).toBe(2);
    expect(data.total).toBe(55);
  });

  it("越界页（?page=999）：压回最后一页再取，不返回空页", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedMany(55, 0);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?page=999`),
    )) as LoaderData;

    expect(data.page).toBe(2);
    expect(data.rows).toHaveLength(5);
  });
});

describe("/operator/audit-log loader：行显示", () => {
  it("系统写入显示 System，user 操作人显示名字；理由为空显示 —", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "operator-hank",
      phone: "+64210000021",
      role: "operator",
      displayName: "Hank",
    });
    await seedAuditEntries([
      { action: "worker.ban", reason: "恶意行为" },
      {
        action: "identity.reject",
        actor: { kind: "user", userId: "operator-hank" },
        reason: null,
      },
    ]);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    // 倒序：operator-hank 的记录（后写）在前，系统写入（先写）在后。
    expect(data.rows.map((row) => [row.actorLabel, row.reasonLabel])).toEqual([
      ["Hank", "—"],
      ["System", "恶意行为"],
    ]);
  });

  it("数据主体为空显示 —，有名字的主体只显示名字不拼 id；范围为空显示 Platform，有 Organization 显示名称", async () => {
    const { route, commitLogin } = await loadRoute();
    const repo = state.repo!;
    await repo.createUser({
      id: "worker-subject",
      phone: "+64210000022",
      role: "worker",
      displayName: "Sue",
    });
    const org = await repo.createOrganization({
      name: "Auckland Builders",
      nzbn: "1234567890123",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await seedAuditEntries([
      // 主体为空、平台范围。
      { action: "worker.ban" },
      {
        action: "identity.reject",
        subject: { type: "user", id: "worker-subject" },
      },
      {
        action: "organizationMember.add",
        subject: { type: "organization", id: org.id },
        scopeOrganizationId: org.id,
      },
    ]);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.rows.map((row) => row.subjectLabel)).toEqual([
      "Auckland Builders",
      "Sue",
      "—",
    ]);
    expect(data.rows.map((row) => row.scopeLabel)).toEqual([
      "Auckland Builders",
      "Platform",
      "Platform",
    ]);
  });

  it("数据主体取不到名字（user / organization 都查不到）：显示缩短 id（#3306），activeSubjectName 仍回落 id 本身供标签缩短", async () => {
    const { route, commitLogin } = await loadRoute();
    const ghost = "00000000-0000-4000-8000-000000003246";
    await seedAuditEntries([
      { action: "identity.reject", subject: { type: "user", id: ghost } },
      { action: "organizationMember.add", subject: { type: "organization", id: ghost } },
    ]);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?subject=${ghost}`),
    )) as LoaderData;

    expect(data.rows.map((row) => row.subjectLabel)).toEqual([
      "00000000…",
      "00000000…",
    ]);
    expect(data.activeSubjectName).toBe(ghost);
  });

  it("对象为空显示 —，有对象显示「类型 缩短id」：短 id 原样，UUID 缩短（#3306）", async () => {
    const { route, commitLogin } = await loadRoute();
    const uuid = "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d";
    await seedAuditEntries([
      {
        action: "dispute.orderRework",
        object: { type: "assignment", id: "asg-9" },
        reason: "工艺不合格",
      },
      {
        action: "dispute.orderRework",
        object: { type: "assignment", id: uuid },
        reason: "工艺不合格",
      },
      { action: "credential.approve" },
    ]);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.rows.map((row) => row.objectLabel)).toEqual([
      "—",
      "assignment 0f1e2d3c…",
      "assignment asg-9",
    ]);
    // 完整 id 另带一行，供单元格 title 用。
    expect(data.rows.map((row) => row.objectId)).toEqual([
      null,
      uuid,
      "asg-9",
    ]);
  });

  it("查库次数固定：50 条记录的名字查询只有一次 getUsersByIds，Organization 去重后只查一次", async () => {
    const { route, commitLogin } = await loadRoute();
    const repo = state.repo!;
    const actors: AuditActor[] = [];
    for (let i = 0; i < 5; i++) {
      // 12 位以内的短 id：显示原样（超长的会被 #3306 缩成前 8 位，分不出轮换）。
      const id = `op-bulk-${i}`;
      await repo.createUser({
        id,
        phone: `+6421100000${i}`,
        role: "operator",
      });
      actors.push({ kind: "user", userId: id });
    }
    const org = await repo.createOrganization({
      name: "Bulk Org",
      nzbn: "1234567890123",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    const entries: SeedEntry[] = [];
    for (let i = 0; i < 50; i++) {
      entries.push({
        action: "worker.ban",
        actor: actors[i % actors.length],
        subject: { type: "organization", id: org.id },
        scopeOrganizationId: org.id,
      });
    }
    await seedAuditEntries(entries);
    const cookie = await loginOperator(commitLogin, "general");
    const getUsersByIds = vi.spyOn(repo, "getUsersByIds");
    const getOrganization = vi.spyOn(repo, "getOrganization");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as LoaderData;

    expect(data.rows).toHaveLength(50);
    // 一次批量查回全部名字（查库次数不随行数增长，#1101）。
    expect(getUsersByIds).toHaveBeenCalledTimes(1);
    // Organization 没有批量方法：去重后逐个查，次数是页内去重后的
    // 数量（这里 1 个），不随行数增长。
    expect(getOrganization).toHaveBeenCalledTimes(1);
    expect(getOrganization).toHaveBeenCalledWith(org.id);
    // 倒序 + 操作人轮换：第 j 行是第 49-j 条写入，操作人是其 i%5。
    expect(data.rows.map((row) => row.actorLabel)).toEqual(
      Array.from({ length: 50 }, (_, j) => `op-bulk-${(49 - j) % 5}`),
    );
  });
});

describe("/operator/audit-log loader：筛选（#3178）", () => {
  /** 两名操作人各写一条 user 操作人的记录。 */
  async function seedTwoActors(): Promise<void> {
    const repo = state.repo!;
    await repo.createUser({
      id: "operator-a",
      phone: "+64210000031",
      role: "operator",
      displayName: "Alice",
    });
    await repo.createUser({
      id: "operator-b",
      phone: "+64210000032",
      role: "operator",
    });
    await seedAuditEntries([
      { action: "identity.reject", actor: { kind: "user", userId: "operator-a" } },
      { action: "credential.approve", actor: { kind: "user", userId: "operator-b" } },
    ]);
  }

  it("general 带 ?action=payout.run：列表为空、total 0，页面与 .data 都不含资金类码", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?action=payout.run`),
    )) as LoaderData;
    const dataData = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${DATA_URL}?action=payout.run`),
    )) as LoaderData;

    expect(data.rows).toEqual([]);
    expect(data.total).toBe(0);
    // 回显丢掉资金类 action：标签、链接、下拉框选中值都不出现。
    expect(data.active).toEqual({});
    // 下拉框不列资金类动作。
    expect(data.actionOptions.map((option) => option.value)).not.toContain(
      "payout.run",
    );
    expect(JSON.stringify(data)).not.toContain("payout.run");
    expect(dataData.rows).toEqual([]);
    expect(dataData.total).toBe(0);
    expect(JSON.stringify(dataData)).not.toContain("payout.run");
  });

  it("general 带 ?action=payout.run 之外还带 actor：资金类动作被排除，actor 筛选仍生效（不是看全部）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedTwoActors();
    const cookie = await loginOperator(commitLogin, "general");

    // operator-a 没写过资金类记录：action=payout.run 与排除集相交 → 空页，
    // 而不是丢掉 action 后显示 operator-a 的全部记录。
    const data = (await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?action=payout.run&actor=operator-a`,
      ),
    )) as LoaderData;

    expect(data.rows).toEqual([]);
    expect(data.total).toBe(0);
    expect(data.active).toEqual({ actor: "operator-a" });
  });

  it("finance 带同样的 ?action=payout.run：只看到该动作的记录，下拉框含全部动作", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "finance");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?action=payout.run`),
    )) as LoaderData;

    expect(data.total).toBe(1);
    expect(data.rows[0]!.actionLabel).toBe("Payout run");
    expect(data.active).toEqual({ action: "payout.run" });
    expect(data.actionOptions.map((option) => option.value)).toContain(
      "payout.run",
    );
  });

  it.each(
    FINANCE_AUDIT_ACTIONS.flatMap((code) => [
      [code, "general"] as const,
      [code, "finance"] as const,
    ]),
  )(
    "14 个资金类码逐个：?action=%s，%s 运营（general 页面与 .data 都为空、total 0；finance 看得到）",
    async (code, permission) => {
      const { route, commitLogin } = await loadRoute();
      await seedAuditEntries([{ action: code }, { action: "worker.ban" }]);
      const cookie = await loginOperator(commitLogin, permission);
      for (const url of [PAGE_URL, DATA_URL]) {
        const data = (await route.loader(
          loaderArgs({ Cookie: cookie }, `${url}?action=${code}`),
        )) as LoaderData;
        if (permission === "general") {
          expect(data.rows).toEqual([]);
          expect(data.total).toBe(0);
          expect(JSON.stringify(data)).not.toContain(code);
        } else {
          expect(data.total).toBe(1);
          expect(data.active.action).toBe(code);
        }
      }
    },
  );

  it("actor 筛选：只看该操作人的记录，显示名服务端拼好", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedTwoActors();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?actor=operator-a`),
    )) as LoaderData;

    expect(data.total).toBe(1);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.actorUserId).toBe("operator-a");
    expect(data.rows[0]!.actorLabel).toBe("Alice");
    expect(data.active).toEqual({ actor: "operator-a" });
    expect(data.activeActorName).toBe("Alice");
  });

  it("subject 筛选：organization 主体按 id 筛到，显示名回落为组织名称", async () => {
    const { route, commitLogin } = await loadRoute();
    const repo = state.repo!;
    const org = await repo.createOrganization({
      name: "Auckland Builders",
      nzbn: "1234567890123",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await repo.createUser({
      id: "worker-subject",
      phone: "+64210000033",
      role: "worker",
    });
    await seedAuditEntries([
      { action: "organizationMember.add", subject: { type: "organization", id: org.id } },
      { action: "identity.reject", subject: { type: "user", id: "worker-subject" } },
    ]);
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?subject=${org.id}`),
    )) as LoaderData;

    expect(data.total).toBe(1);
    expect(data.rows[0]!.subjectId).toBe(org.id);
    expect(data.active).toEqual({ subject: org.id });
    expect(data.activeSubjectName).toBe("Auckland Builders");
  });

  it("from / to 筛选：按新西兰日界，to 当天包含", async () => {
    const { route, commitLogin } = await loadRoute();
    // 时钟基点 2026-12-27T05:00Z = NZ 2026-12-27 18:00：写入的 5 条记录
    // 都落在 NZ 的 12-27 当天。
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "general");

    const sameDay = (await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?from=2026-12-27&to=2026-12-27`,
      ),
    )) as LoaderData;
    expect(sameDay.total).toBe(3);

    const previousDay = (await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?from=2026-12-26&to=2026-12-26`,
      ),
    )) as LoaderData;
    expect(previousDay.total).toBe(0);

    const active = sameDay.active;
    expect(active).toEqual({ from: "2026-12-27", to: "2026-12-27" });
  });

  it("非法筛选参数不 500：全部回落为不筛选（第 1 页）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedFinanceAndRegular();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?actor=%09&subject=%00&action=zzz&from=not-a-date&to=2026-02-30&page=abc`,
      ),
    )) as LoaderData;

    expect(data.total).toBe(3);
    expect(data.page).toBe(1);
    expect(data.active).toEqual({});
    expect(data.activeActorName).toBeNull();
    expect(data.activeSubjectName).toBeNull();
  });

  it("查库次数固定：actor / subject 筛选不增加名字查询，仍只有一次 getUsersByIds", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedTwoActors();
    const cookie = await loginOperator(commitLogin, "general");
    const repo = state.repo!;
    const getUsersByIds = vi.spyOn(repo, "getUsersByIds");

    await route.loader(
      loaderArgs(
        { Cookie: cookie },
        `${PAGE_URL}?actor=operator-a&subject=operator-a`,
      ),
    );

    expect(getUsersByIds).toHaveBeenCalledTimes(1);
  });
});

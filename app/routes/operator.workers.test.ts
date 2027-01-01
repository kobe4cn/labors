// /operator/workers 的 loader 与 action 契约（#2013、#2014，Ban 1c /
// #1939 拆 1/3、2/3）：列表页 + 行内下 Ban / 解除表单。普通运营与财务都
// 放行（ADR 0006）；未登录 302 到登录页，Worker / Requester 403（页面
// 与 .data 请求都挡，#339）。列表一次查回（listWorkersWithBan 一条
// SQL），不逐个补查用户（getUsersByIds 0 次，查库次数不随 Worker 数增
// 长）；loader 只下发姓名与拼好的展示串，不下发手机号（ADR 0013）。
// ?q= 搜索（#3806）：q 过 parseWorkerSearch 后分流到 searchWorkersWithBan
// / listWorkersWithBan，各查一次；空 q、非法 q 回落成不筛选。
// action 的门禁与拒绝用例照 app/routes/operator.credentials.test.ts；
// 到期日的恶意输入类别照 app/test/malicious-inputs.test.ts。Ban 历史
// 详情页在 #2015。marketplace 写法照 operator.recoveries.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.workers";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import { countingProxy } from "../test/counting-proxy";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";
import { serializeLangCookie } from "../i18n/lang.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  audit: undefined as InMemoryAuditLog | undefined,
  // 审计时钟逐条 +1s：一次测试里写多条时发生时刻互不相同。
  tick: 0,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// 审计走共享 InMemoryAuditLog（写法同 operator.audit-log.test.ts）：
// beforeEach 里现建，mock 的 ??= 与它共用同一份，测试直接读 state.audit
// 断言写入的记录；时钟固定 AUDIT_NOW、逐条 +1s，发生时刻有确定值。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(AUDIT_NOW_MS + state.tick++ * 1000),
      })),
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    getServerMarketplace: () =>
      createMarketplace({
        // clock 固定到 NOW：listWorkersWithBan 按读取时刻判定「生效中」。
        clock: { now: () => NOW },
        repo: (state.repo ??= new InMemoryRepository()),
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.workers");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/workers",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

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

/** 两个种子 Worker（e2e 主流程用 worker-1，这里不下 Ban 它）。 */
async function seedWorkers(repo: InMemoryRepository): Promise<void> {
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
  });
  await repo.createUser({
    id: "worker-2",
    phone: "+64210000003",
    role: "worker",
  });
}

/** 给 worker-2 下一条 Ban 事件（repo 层直写，造数不算查库）。 */
async function seedBan(
  repo: InMemoryRepository,
  overrides: {
    workerId?: string;
    expiresAt?: Date | null;
    at?: Date;
  } = {},
): Promise<void> {
  const written = await repo.banWorker({
    workerId: overrides.workerId ?? "worker-2",
    operatorId: "operator-test",
    reason: "测试 Ban",
    expiresAt:
      overrides.expiresAt === undefined
        ? new Date("2026-12-20T11:00:00Z")
        : overrides.expiresAt,
    at: overrides.at ?? new Date("2026-12-10T05:00:00Z"),
  });
  expect(written).toBe(true);
}

type Row = {
  id: string;
  name: string;
  banned: boolean;
  statusLabel: string;
  expiresLabel: string;
};

// 最近一次 loadRows 拿到的整份 loader 返回值：手机号断言要覆盖整份
// 下发数据，而不只是 rows（以后顶层多一个字段也查得到）。
let lastLoaderData: unknown;

async function loadRows(
  operatorPermission: "general" | "finance",
  lang?: "zh-CN",
): Promise<Row[]> {
  const { route, commitLogin } = await loadRoute();
  await loginOperator(commitLogin, operatorPermission);
  const cookie = await commitLogin(new Request("http://x/"), "operator-test");
  const cookieHeader =
    lang === undefined
      ? cookie
      : `${cookie}; ${await serializeLangCookie(lang)}`;
  const data = (await route.loader(
    loaderArgs({ Cookie: cookieHeader }),
  )) as { rows: Row[] };
  lastLoaderData = data;
  return data.rows;
}

// fake timers 固定到 NZ 2026-12-11（NZDT +13）：Ban 到期 2026-12-20T11:00Z
// 是「最后有效日 2026-12-20 次日的 NZ 00:00」，到期日的显示有确定结果。
const NOW = new Date("2026-12-11T05:00:00Z");

// 审计时钟基点（与 fake timers 的 NOW 无关，单独固定）：逐条 +1s。
const AUDIT_NOW_MS = Date.parse("2026-12-27T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
  state.tick = 0;
  // 现建单例：mock 里的 ??= 与这里共用同一份（写法同 operator.audit-log.test.ts）。
  state.audit = new InMemoryAuditLog({
    now: () => new Date(AUDIT_NOW_MS + state.tick++ * 1000),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/operator/workers loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fworkers", async () => {
    const { route } = await loadRoute();
    await seedWorkers(state.repo!);

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fworkers",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs({ Cookie: cookie }, "http://x/operator/workers.data"),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/workers loader：列表内容", () => {
  it("general Operator：按 id 升序列出全部 Worker，行字段已拼好，不下发手机号", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("general");

    // 行存在且唯一（顺序断言），再断言手机号不在下发数据里。
    expect(rows.map((row) => row.id)).toEqual(["worker-1", "worker-2"]);
    // worker-1 未 Ban；worker-2 被 Ban，到期 2026-12-20T11:00Z 是「最后
    // 有效日 2026-12-20 次日的 NZ 00:00」，显示 Operator 定的那一天。
    expect(rows).toEqual([
      {
        id: "worker-1",
        name: "Worker 1",
        banned: false,
        statusLabel: "Not banned",
        expiresLabel: "—",
      },
      {
        id: "worker-2",
        name: "Worker 2",
        banned: true,
        statusLabel: "Banned",
        expiresLabel: "2026-12-20",
      },
    ]);
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000002");
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000003");
  });

  it("finance Operator：同样放行，看到同一份数据（不区分权限档位）", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("finance");

    expect(rows).toEqual([
      {
        id: "worker-1",
        name: "Worker 1",
        banned: false,
        statusLabel: "Not banned",
        expiresLabel: "—",
      },
      {
        id: "worker-2",
        name: "Worker 2",
        banned: true,
        statusLabel: "Banned",
        expiresLabel: "2026-12-20",
      },
    ]);
  });

  it("被 Ban 且无到期日：状态已被 Ban，到期日列显示无到期日", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!, { expiresAt: null });

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.statusLabel).toBe("Banned");
    expect(row!.expiresLabel).toBe("No expiry");
  });

  it("Ban 已到期：读取时刻起算已不生效，状态回到未被 Ban", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!, {
      at: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
      expiresAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.statusLabel).toBe("Not banned");
    // 未被 Ban 的行到期日列显示占位符，不与「无到期日」混淆。
    expect(row!.expiresLabel).toBe("—");
  });

  it("有 displayName 的 Worker：行显示 displayName，不再是种子预置名", async () => {
    await seedWorkers(state.repo!);
    await state.repo!.updateUserDisplayName("worker-2", "Alice");

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.name).toBe("Alice");
  });

  it("zh-CN 界面：Worker 名与 Ban 状态都是中文", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("general", "zh-CN");

    expect(rows.map((row) => row.id)).toEqual(["worker-1", "worker-2"]);
    expect(rows[0]!.name).toBe("工人 1");
    expect(rows[0]!.statusLabel).toBe("未被 Ban");
    expect(rows[1]!.name).toBe("工人 2");
    expect(rows[0]!.expiresLabel).toBe("—");
    expect(rows[1]!.statusLabel).toBe("已被 Ban");
    expect(rows[1]!.expiresLabel).toBe("2026-12-20");
  });

  it("查库次数固定：listWorkersWithBan 1 次、getUsersByIds 0 次，不随 Worker 数增长", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    // 多加两个 Worker：调用次数仍不随人数增长。
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "worker-4",
      phone: "+64210000007",
      role: "worker",
    });
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: Row[] };

    expect(data.rows).toHaveLength(4);
    expect(counted.calls.listWorkersWithBan).toBe(1);
    // countingProxy 只给调用过的方法记键：没调过就是 undefined。
    expect(counted.calls.getUsersByIds ?? 0).toBe(0);
    // 不带 q 不走搜索（#3806）：搜索命令一次都不调。
    expect(counted.calls.searchWorkersWithBan ?? 0).toBe(0);
  });
});

// ===== ?q= 搜索（#3806，#3736 拆 3/3）=====
//
// 列表页接上搜索框：q 先过 parseWorkerSearch（规范化失败回落 null =
// 不筛选），非 null 调 searchWorkersWithBan，否则照旧 listWorkersWithBan。
// 规则本身（显示名子串 / 手机号后缀）由 app/core/worker-ban-contract.ts
// 在两个仓库实现上覆盖，这里只测路由的接线：分流、回显、查库次数、
// .data 与页面一致、不下发手机号。用的是 InMemory fake。

/** 带 ?q= 时 loader 的整份返回值：rows 之外多一个回显的 q。 */
type SearchLoaderData = { rows: Row[]; q: string };

/**
 * 登录 Operator 并把 repo 换成计数代理：造数必须在调用之前做完。
 * 返回的 route / cookie / counted 给 runSearchLoader 用；同一测试里要跑
 * 多次 loader（页面与 .data 对比）时复用这一份，operator-test 只建一次。
 */
async function prepareSearchLoader(
  operatorPermission: "general" | "finance" = "general",
) {
  const { route, commitLogin } = await loadRoute();
  const cookie = await loginOperator(commitLogin, operatorPermission);
  const counted = countingProxy(state.repo!);
  state.repo = counted.proxy;
  return { route, cookie, counted };
}

/**
 * 带 ?q=<rawQ> 跑 loader。rawQ 是用户在搜索框 / 地址栏里提交的原始串，
 * 经 URLSearchParams 编码（控制字符、空格百分号转义后原样到达 loader），
 * 不手拼 URL。suffix 传 ".data" 走单页路由的数据请求（#339）。
 */
async function runSearchLoader(
  route: Awaited<ReturnType<typeof loadRoute>>["route"],
  cookie: string,
  args: { rawQ: string; suffix?: string },
): Promise<SearchLoaderData> {
  const query = new URLSearchParams({ q: args.rawQ }).toString();
  const data = (await route.loader(
    loaderArgs(
      { Cookie: cookie },
      `http://x/operator/workers${args.suffix ?? ""}?${query}`,
    ),
  )) as SearchLoaderData;
  lastLoaderData = data;
  return data;
}

describe("/operator/workers loader：?q= 搜索（#3806）", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator：?q= 按显示名匹配，只返回显示名含搜索词的 Worker（大小写不同也命中）",
    async (operatorPermission) => {
      await seedWorkers(state.repo!);
      await state.repo!.updateUserDisplayName("worker-2", "Alice Ngata");
      // 没存显示名、名字里不含搜索词的 Worker 都被筛掉。
      await state.repo!.createUser({
        id: "worker-3",
        phone: "+64210000006",
        role: "worker",
      });
      const { route, cookie, counted } = await prepareSearchLoader(operatorPermission);

      const data = await runSearchLoader(route, cookie, { rawQ: "alice" });

      // 整行全等：搜索路径拼行的口径（姓名、状态、到期日）与列表路径一致。
      expect(data.rows).toEqual([
        {
          id: "worker-2",
          name: "Alice Ngata",
          banned: false,
          statusLabel: "Not banned",
          expiresLabel: "—",
        },
      ]);
      expect(data.q).toBe("alice");
      expect(counted.calls.searchWorkersWithBan).toBe(1);
      // countingProxy 只给调用过的方法记键：没调过就是 undefined。
      expect(counted.calls.listWorkersWithBan ?? 0).toBe(0);

      // 不随 Worker 数增长（#1101）：多两个名字同样命中的 Worker 再搜一次，
      // 命中行从 1 行变 3 行，仓储上的整张调用表不变（搜索后没有逐行补查）。
      // 造数也经过计数代理：清零后再跑 loader。
      const callsWithOneMatch = { ...counted.calls };
      for (const [id, phone, displayName] of [
        ["worker-4", "+64210000007", "Alice Cooper"],
        ["worker-5", "+64210000008", "Malice"],
      ] as const) {
        await state.repo!.createUser({ id, phone, role: "worker", displayName });
      }
      counted.reset();
      const wider = await runSearchLoader(route, cookie, { rawQ: "alice" });
      expect(wider.rows.map((row) => row.id)).toEqual([
        "worker-2",
        "worker-4",
        "worker-5",
      ]);
      expect(counted.calls).toEqual(callsWithOneMatch);
    },
  );

  it("回显规范化后的值：首尾空白被去掉，用户输入的原始串不回写到页面", async () => {
    await seedWorkers(state.repo!);
    await state.repo!.updateUserDisplayName("worker-2", "Alice");
    const { route, cookie } = await prepareSearchLoader();

    const data = await runSearchLoader(route, cookie, { rawQ: "  Alice  " });

    expect(data.rows.map((row) => row.id)).toEqual(["worker-2"]);
    expect(data.q).toBe("Alice");
  });

  it("?q= 按手机号后缀匹配：003 只命中对应 Worker，Ban 状态照常拼好；整份下发数据不带手机号", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const { route, cookie, counted } = await prepareSearchLoader();

    const data = await runSearchLoader(route, cookie, { rawQ: "003" });

    expect(data.rows).toEqual([
      {
        id: "worker-2",
        name: "Worker 2",
        banned: true,
        statusLabel: "Banned",
        expiresLabel: "2026-12-20",
      },
    ]);
    expect(data.q).toBe("003");
    expect(counted.calls.searchWorkersWithBan).toBe(1);
    expect(counted.calls.listWorkersWithBan ?? 0).toBe(0);
    // 否定断言前先确认整份数据非空且含这一行（ADR 0013：手机号只在
    // 服务端匹配，不下发）。
    const serialized = JSON.stringify(data);
    expect(serialized).toContain("worker-2");
    expect(serialized).not.toContain("+64210000003");
    // 不带 + 的 E.164 与纯数字国内写法里都有这一段。
    expect(serialized).not.toContain("10000003");
    // 没命中的 Worker 连行都没有。
    expect(serialized).not.toContain("+64210000002");
  });

  it("页面请求与 .data 请求结果一致：有 q、规范化失败回落为空 q 时各比一次", async () => {
    await seedWorkers(state.repo!);
    await state.repo!.updateUserDisplayName("worker-2", "Alice");
    const { route, cookie } = await prepareSearchLoader();

    for (const rawQ of ["Alice", "", "\t"]) {
      const page = await runSearchLoader(route, cookie, { rawQ });
      const dataRequest = await runSearchLoader(route, cookie, {
        rawQ,
        suffix: ".data",
      });

      expect(dataRequest).toEqual(page);
    }
  });

  // 非法 q 一律回落成「不筛选」：列出全部、走 listWorkersWithBan、回显
  // 空串。空串 / 只有空白 / 超长取自共用用例集的 emptyAndLong，控制
  // 字符取 controlChars 整类（含夹在路径、手机号中间的形态）。
  describe("空 q 与非法 q：列出全部", () => {
    const fallsBackCases: Array<{ label: string; rawQ: string }> = [
      // 「只有空白」那条共用用例带 TAB，走的是控制字符分支；纯空格
      // 与 Unicode 空白才走「trim 之后为空」分支，这里补两例。
      { label: "只有普通空格", rawQ: "   " },
      { label: "只有全角空格与不换行空格", rawQ: "\u3000\u00A0" },
      ...emptyAndLong.map((entry) => ({ label: entry.label, rawQ: entry.value })),
      ...controlChars.map((entry) => ({ label: entry.label, rawQ: entry.value })),
    ];
    // 用例名只写 label：超长串原样打印会撑爆输出。
    it.each(fallsBackCases)("$label：回落成不筛选", async ({ label, rawQ }) => {
      await seedWorkers(state.repo!);
      await seedBan(state.repo!);
      const { route, cookie, counted } = await prepareSearchLoader();

      const data = await runSearchLoader(route, cookie, { rawQ });

      expect(data.rows.map((row) => row.id), label).toEqual([
        "worker-1",
        "worker-2",
      ]);
      expect(data.rows[1]!.statusLabel, label).toBe("Banned");
      expect(data.q, label).toBe("");
      // 没有拿非法 q 去调搜索命令（仓库对非法 q 抛 RangeError → 500）。
      expect(counted.calls.listWorkersWithBan, label).toBe(1);
      expect(counted.calls.searchWorkersWithBan ?? 0, label).toBe(0);
    });
  });

  // 斜杠 / 反斜杠、协议与 @、非 ASCII 近形字符、全角数字：parseWorkerSearch
  // 不拒它们（只拒控制字符、空白、超长），都是普通的字面量搜索词——只
  // 用来匹配显示名与手机号后缀，不当路径、链接或号码用。路由照常走搜索：
  // 不抛错（不 500）、不回落成列出全部、回显原样。种子里没有 Worker 的名字
  // 含这些串，结果是空列表。末尾一例是 worker-2 手机号后缀的全角写法：
  // 只有 ASCII 数字才算手机号后缀，全角数字不得命中它（存储层的规则由
  // app/core/worker-ban-contract.ts 覆盖，这里锁的是路由原样透传）。
  describe("字面量搜索词（斜杠、协议、非 ASCII 近形、全角数字）：照常走搜索，不 500、不回落成全部", () => {
    const literalCases: Array<{ label: string; rawQ: string }> = [
      ...slashBackslash,
      ...protocolAndAt,
      ...nonAsciiLookalikes,
      ...fullWidthDigits,
      { label: "全角数字 ０００３（worker-2 手机号后缀的全角写法）", value: "０００３" },
    ].map((entry) => ({ label: entry.label, rawQ: entry.value }));

    it.each(literalCases)(
      "$label：搜索结果为空、回显原样",
      async ({ label, rawQ }) => {
        await seedWorkers(state.repo!);
        await state.repo!.updateUserDisplayName("worker-2", "Alice Ngata");
        const { route, cookie, counted } = await prepareSearchLoader();

        const data = await runSearchLoader(route, cookie, { rawQ });

        expect(data.rows, label).toEqual([]);
        expect(data.q, label).toBe(rawQ);
        expect(counted.calls.searchWorkersWithBan, label).toBe(1);
        expect(counted.calls.listWorkersWithBan ?? 0, label).toBe(0);
      },
    );
  });
});

// ===== action（#2014）：行内下 Ban / 解除 =====

const TODAY_NZ = "2026-12-11"; // NOW = 2026-12-11T05:00Z，NZDT +13。
const TOMORROW_NZ = "2026-12-12";
// 到期日 D 的到期时刻 = D 次日的 NZ 00:00（2026-12-12 → UTC 12T11:00Z）。
const TOMORROW_EXPIRY = new Date("2026-12-12T11:00:00Z");

/** action 请求：POST 到页面 URL，默认带同源 Origin（credentials.test.ts 同款）。 */
function actionArgs(
  body: FormData,
  headers: Record<string, string> = {},
  url = "http://x/operator/workers",
): Route.ActionArgs {
  return {
    request: new Request(url, {
      method: "post",
      body,
      headers: { Origin: "http://x", ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 下 Ban 表单：理由默认合法；expiresOn 不传 = 字段缺失（非法，见拒绝用例）。 */
function banForm(
  workerId: string,
  overrides: { reason?: string; expiresOn?: string | File } = {},
): FormData {
  const form = new FormData();
  form.set("workerId", workerId);
  form.set("intent", "ban");
  form.set("reason", overrides.reason ?? "测试 Ban");
  if (overrides.expiresOn !== undefined) {
    form.set("expiresOn", overrides.expiresOn);
  }
  return form;
}

/** 解除表单。 */
function unbanForm(workerId: string, reason = "解除测试"): FormData {
  const form = new FormData();
  form.set("workerId", workerId);
  form.set("intent", "unban");
  form.set("reason", reason);
  return form;
}

/** 某 Worker 的 Ban 历史事件（repo 层直读，审计断言不算查库）。 */
function banHistory(workerId: string): Promise<unknown[]> {
  return state.repo!.listWorkerBanEvents(workerId) as Promise<unknown[]>;
}

type BanActionData = {
  data: { workerId: string; error: string };
  init: ResponseInit;
};

/**
 * 提交下 Ban（目标 worker-1 未 Ban、理由合法）并断言到期日被 400 挡下、
 * 历史不写入：校验若被删掉，Ban 会写进去，条数断言变红。
 */
async function expectExpiryRejected(expiresOn: string | File): Promise<void> {
  const { route, commitLogin } = await loadRoute();
  await seedWorkers(state.repo!);
  const cookie = await loginOperator(commitLogin, "general");

  const result = (await route.action(
    actionArgs(banForm("worker-1", { expiresOn }), { Cookie: cookie }),
  )) as BanActionData;

  expect(result.init.status).toBe(400);
  expect(result.data).toEqual({
    workerId: "worker-1",
    error: "invalid_expires_at",
  });
  expect(await banHistory("worker-1")).toHaveLength(0);
}

describe("/operator/workers action：下 Ban 放行（#2014）", () => {
  it("general Operator 下 Ban（理由 + 到期日）：302 回列表，历史记当前 Operator，重跑 loader 该行已更新", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(
        banForm("worker-2", { reason: "违规操作", expiresOn: TOMORROW_NZ }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/workers");

    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    // 操作人是会话里的 Operator，不是表单可伪造的字段。
    expect(events[0]).toMatchObject({
      operatorId: "operator-test",
      action: "ban",
      reason: "违规操作",
      expiresAt: TOMORROW_EXPIRY,
    });

    const rows = ((await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: Row[] }).rows;
    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toMatchObject({
      banned: true,
      statusLabel: "Banned",
      expiresLabel: TOMORROW_NZ,
    });
  });

  it("general Operator 下 Ban 严格空串到期日：按不填处理，无到期日（持续到解除）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { expiresOn: "" }), { Cookie: cookie }),
    )) as Response;

    expect(result.status).toBe(302);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operatorId: "operator-test",
      action: "ban",
      expiresAt: null,
    });
    const rows = ((await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: Row[] }).rows;
    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toMatchObject({ banned: true, statusLabel: "Banned" });
    expect(row!.expiresLabel).toBe("No expiry");
  });

  it("finance Operator 下 Ban：同样放行（ADR 0006 两档都不挡）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "finance");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(result.status).toBe(302);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operatorId: "operator-test",
      action: "ban",
    });
  });
});

describe("/operator/workers action：解除放行（#2014）", () => {
  it("general Operator 解除已被 Ban 的 Worker：302 回列表，历史记 unban 事件，该行回到未被 Ban", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(unbanForm("worker-2", "复核后解除"), { Cookie: cookie }),
    )) as Response;

    expect(result.status).toBe(302);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      operatorId: "operator-test",
      action: "unban",
      reason: "复核后解除",
    });

    const rows = ((await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: Row[] }).rows;
    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toMatchObject({
      banned: false,
      statusLabel: "Not banned",
      expiresLabel: "—",
    });
  });

  it("finance Operator 解除：同样放行（ADR 0006 两档都不挡）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "finance");

    const result = (await route.action(
      actionArgs(unbanForm("worker-2"), { Cookie: cookie }),
    )) as Response;

    expect(result.status).toBe(302);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ operatorId: "operator-test", action: "unban" });
  });
});

describe("/operator/workers action：业务拒绝（不写入）（#2014）", () => {
  // 理由校验在 core（parseBanReason）：空 / 纯空白 / 控制字符 / 超长都拒。
  it.each([
    { label: "空串", value: "" },
    { label: "纯空白", value: "   " },
    { label: "含 TAB", value: "违规\t操作" },
    {
      label: `超长（${MAX_REJECTION_REASON_LENGTH + 1} 字符）`,
      value: "a".repeat(MAX_REJECTION_REASON_LENGTH + 1),
    },
  ])("理由 $label：400 invalid_reason，历史条数不变", async ({ value }) => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { reason: value, expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ workerId: "worker-2", error: "invalid_reason" });
    expect(await banHistory("worker-2")).toHaveLength(0);
  });

  it.each([
    { label: "NZ 今天", value: TODAY_NZ },
    { label: "NZ 昨天", value: "2026-12-10" },
  ])("到期日是 $label：400 invalid_expires_at，不写入", async ({ value }) => {
    await expectExpiryRejected(value);
  });

  it("已被 Ban 的再下 Ban：409 already_banned，历史仍只有 seedBan 一条", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ workerId: "worker-2", error: "already_banned" });
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "ban", reason: "测试 Ban" });
  });

  it("未被 Ban 的解除：409 not_banned，历史条数不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(unbanForm("worker-2"), { Cookie: cookie }),
    )) as BanActionData;

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ workerId: "worker-2", error: "not_banned" });
    expect(await banHistory("worker-2")).toHaveLength(0);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("目标 Worker 不存在：400 invalid_worker（不 500），不写入", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-999", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      workerId: "worker-999",
      error: "invalid_worker",
    });
    expect(await banHistory("worker-2")).toHaveLength(0);
  });

  it("目标是 Requester：400 invalid_worker，不写入（#2044 验收）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-x",
      phone: "+64210002015",
      role: "requester",
    });
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("requester-x", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      workerId: "requester-x",
      error: "invalid_worker",
    });
    expect(await banHistory("requester-x")).toHaveLength(0);
  });

  it.each([
    ["缺失", (form: FormData) => form.delete("workerId")],
    ["重复键", (form: FormData) => form.append("workerId", "worker-2")],
    [
      "File",
      (form: FormData) => form.set("workerId", new File(["worker-1"], "w.txt")),
    ],
  ])("workerId %s：400，不写入（#2044 验收）", async (_label, mutate) => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = banForm("worker-1", { expiresOn: TOMORROW_NZ });
    mutate(form);

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(await banHistory("worker-1")).toHaveLength(0);
    expect(await banHistory("worker-2")).toHaveLength(0);
  });

  it("表单夹带 operatorId 不生效：历史记的是会话里的 Operator（#2044 验收）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = banForm("worker-2", { expiresOn: TOMORROW_NZ });
    form.set("operatorId", "operator-evil");

    const result = await route.action(actionArgs(form, { Cookie: cookie }));

    expect((result as Response).status).toBe(302);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operatorId: "operator-test" });
  });

  it.each([
    { label: "空串", value: "" },
    { label: "纯空白", value: "   " },
  ])("解除理由$label：400 invalid_reason，状态与审计都不变（#3694）", async ({
    value,
  }) => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(unbanForm("worker-2", value), { Cookie: cookie }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ workerId: "worker-2", error: "invalid_reason" });
    expect(await banHistory("worker-2")).toHaveLength(1);
    // 状态不变：seedBan（到期 2026-12-20）在 NOW（2026-12-11）仍生效中，
    // 被拒的解除不把它变成未 Ban。
    expect(await state.repo!.activeBanFor("worker-2", NOW)).not.toBeNull();
    // 没有审计记录：审计与事件同事务追加（#3241），core 拒绝时整条不写。
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(
      0,
    );
  });

  it("到期日是 File：400 invalid_expires_at（singleString 得 null），不写入", async () => {
    await expectExpiryRejected(
      new File(["evil"], "evil.txt", { type: "text/plain" }),
    );
  });

  it("到期日重复键：400 invalid_expires_at，不写入", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = banForm("worker-1", { expiresOn: TOMORROW_NZ });
    form.append("expiresOn", "2027-01-01");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      workerId: "worker-1",
      error: "invalid_expires_at",
    });
    expect(await banHistory("worker-1")).toHaveLength(0);
  });
});

describe("/operator/workers action：Ban / 解除 Ban 补写审计（#3241）", () => {
  /** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库）。 */
  function auditRows() {
    return state.audit!.list({}, { page: 1, pageSize: 50 });
  }

  it("下 Ban 成功：恰好 1 条审计，操作人是会话 Operator、动作 worker.ban、主体与对象都是该 Worker、平台范围、理由 = 所填 Ban 理由", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(
        banForm("worker-2", { reason: "违规操作", expiresOn: TOMORROW_NZ }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(result.status).toBe(302);
    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // 整条记录逐字段断言：多写 / 少写字段、动作码或主体错都会变红。
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-test" },
      action: "worker.ban",
      subject: { type: "user", id: "worker-2" },
      object: { type: "worker", id: "worker-2" },
      scopeOrganizationId: null,
      reason: "违规操作",
      occurredAt: new Date(AUDIT_NOW_MS),
    });
  });

  it("解除 Ban 成功：恰好 1 条审计，动作 worker.unban、理由 = 所填解除理由", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(unbanForm("worker-2", "解除测试"), { Cookie: cookie }),
    )) as Response;

    expect(result.status).toBe(302);
    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-test" },
      action: "worker.unban",
      subject: { type: "user", id: "worker-2" },
      object: { type: "worker", id: "worker-2" },
      scopeOrganizationId: null,
      reason: "解除测试",
      occurredAt: new Date(AUDIT_NOW_MS),
    });
  });

  it("已被 Ban 的再下 Ban（409 already_banned）：不写审计", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ workerId: "worker-2", error: "already_banned" });
    expect((await auditRows()).total).toBe(0);
  });

  it("目标 Worker 不存在（400 invalid_worker）：不写审计", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-missing", { expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      workerId: "worker-missing",
      error: "invalid_worker",
    });
    expect((await auditRows()).total).toBe(0);
  });

  it("Ban 理由为空（400 invalid_reason）：不写审计", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(banForm("worker-2", { reason: "", expiresOn: TOMORROW_NZ }), {
        Cookie: cookie,
      }),
    )) as BanActionData;

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({ workerId: "worker-2", error: "invalid_reason" });
    expect(await banHistory("worker-2")).toHaveLength(0);
    expect((await auditRows()).total).toBe(0);
  });
});

describe("/operator/workers action：门禁（#2014）", () => {
  it("Worker 登录（页面与 .data）：403，历史不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [
      "http://x/operator/workers",
      "http://x/operator/workers.data",
    ]) {
      const caught = await catchThrown(() =>
        route.action(actionArgs(banForm("worker-2"), { Cookie: cookie }, url)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(await banHistory("worker-2")).toHaveLength(0);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
    }
  });

  it("Requester 登录：同样 403，历史不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(banForm("worker-2"), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(await banHistory("worker-2")).toHaveLength(0);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("跨站 POST：403，且不产生任何副作用（历史仍是 seedBan 那条）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(banForm("worker-1", { expiresOn: TOMORROW_NZ }), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    const events = await banHistory("worker-2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "ban", reason: "测试 Ban" });
    expect(await banHistory("worker-1")).toHaveLength(0);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("伪造 intent 值：400，历史不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = new FormData();
    form.set("workerId", "worker-2");
    form.set("intent", "delete");
    form.set("reason", "测试 Ban");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await banHistory("worker-2")).toHaveLength(0);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("重复的 intent 键（ban + unban）：400，历史不变", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = banForm("worker-2", { expiresOn: TOMORROW_NZ });
    form.append("intent", "unban");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await banHistory("worker-2")).toHaveLength(0);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });
});

describe("/operator/workers action：到期日恶意输入（#2014）", () => {
  // 各类别都提交一遍：非法 → 400 invalid_expires_at、历史不写入。目标
  // worker-1 未 Ban——校验被删掉时 Ban 会写进去，条数断言变红。
  it.each(controlChars)("$label：到期日错误，不写入", async (c) => {
    await expectExpiryRejected(c.value);
  });

  it.each(slashBackslash)("$label：到期日错误，不写入", async (c) => {
    await expectExpiryRejected(c.value);
  });

  it.each(protocolAndAt)("$label：到期日错误，不写入", async (c) => {
    await expectExpiryRejected(c.value);
  });

  it.each(nonAsciiLookalikes)("$label：到期日错误，不写入", async (c) => {
    await expectExpiryRejected(c.value);
  });

  // 全角数字日期：形状像 2026-12-12，但不是 ASCII 数字，必须被拒。
  it.each(fullWidthDigits)("$label：到期日错误，不写入", async (c) => {
    await expectExpiryRejected(c.value);
  });

  it.each(emptyAndLong)("$label", async (c) => {
    if (c.value === "") {
      // 严格空串是唯一放行分支：按「不填」处理，Ban 成功且无到期日。
      const { route, commitLogin } = await loadRoute();
      await seedWorkers(state.repo!);
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(banForm("worker-2", { expiresOn: c.value }), {
          Cookie: cookie,
        }),
      )) as Response;

      expect(result.status).toBe(302);
      const events = await banHistory("worker-2");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: "ban", expiresAt: null });
    } else {
      await expectExpiryRejected(c.value);
    }
  });
});

describe("banExpiresAtOf：表单值 → 到期时刻（#2014）", () => {
  it("严格空串返回 null（不填），null（缺失键 / File / 重复键）返回 invalid", async () => {
    const { route } = await loadRoute();
    expect(route.banExpiresAtOf("")).toBeNull();
    expect(route.banExpiresAtOf(null)).toBe("invalid");
  });

  it("合法日期返回次日的 NZ 00:00；NZ 今天或更早、带空白、非整串返回 invalid", async () => {
    const { route } = await loadRoute();
    expect(route.banExpiresAtOf(TOMORROW_NZ)).toEqual(TOMORROW_EXPIRY);
    expect(route.banExpiresAtOf(TODAY_NZ)).toBe("invalid");
    expect(route.banExpiresAtOf("2026-12-10")).toBe("invalid");
    expect(route.banExpiresAtOf(" 2026-12-12 ")).toBe("invalid");
    expect(route.banExpiresAtOf("2026/12/12")).toBe("invalid");
    expect(route.banExpiresAtOf("2026-13-01")).toBe("invalid");
  });

  // FormData 里放不进非字符串（会成 File / 重复键，singleString 得
  // null），nonStrings 类别直接测本函数：一律 invalid，不强转放行。
  it.each(nonStrings)("$label：返回 invalid", async ({ value }) => {
    const { route } = await loadRoute();
    expect(route.banExpiresAtOf(value)).toBe("invalid");
  });
});

describe("banFormKeyOf：行内表单按 Ban 状态重挂（#2014 浏览器验收）", () => {
  // 非受控 textarea：下 Ban 成功后同一行换成解除表单，key 不变的话刚填的
  // Ban 理由会留在解除表单里，不清空直接点解除就用它解除了（反之亦然）。
  // 仓库没有客户端渲染环境，表单 key 抽成纯函数锁住：状态变了 key 必须变，
  // 状态没变（400 / 409 回显错误）key 不变、保留已填内容。
  it("同一行下 Ban 前后 key 不同，状态不变时 key 稳定", async () => {
    const { route } = await loadRoute();
    const before = route.banFormKeyOf({ id: "worker-2", banned: false });
    const after = route.banFormKeyOf({ id: "worker-2", banned: true });

    expect(after).not.toBe(before);
    expect(route.banFormKeyOf({ id: "worker-2", banned: false })).toBe(before);
    expect(route.banFormKeyOf({ id: "worker-2", banned: true })).toBe(after);
  });
});

describe("shouldRevalidate：409 时强制重读列表（#2044 验收）", () => {
  it("409（别处已改了 Ban 状态）重跑 loader，其余按默认", async () => {
    const { route } = await loadRoute();
    const base = {
      defaultShouldRevalidate: false,
    } as Parameters<typeof route.shouldRevalidate>[0];
    expect(route.shouldRevalidate({ ...base, actionStatus: 409 })).toBe(true);
    expect(route.shouldRevalidate({ ...base, actionStatus: 400 })).toBe(false);
    expect(
      route.shouldRevalidate({
        ...base,
        actionStatus: 200,
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});

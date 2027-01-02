// /operator/recoveries 的 loader / action 契约（#1026，ADR 0012）：财务
// 门禁（ADR 0006——未登录 302 到登录页，Worker / Requester / general
// Operator / 未设权限的 Operator 403，页面与 .data 请求都挡）、列表数据
//（欠款余额与最新处理）与三个处理 action（核销 / 收回 / 催收中）。拒绝
// 路径一律不写库（withoutWrite 同时回归账本与处理记录）；金额与余额的
// 判断在 core 的打款锁内做，路由层先做原因的清洗（parseStrictText，与
// core 的 parseRecoveryReason 同一判定，#3125 起两层规则一致）。
// repository.server / marketplace.server 换成内存 fake（写法同
// operator.payouts.test.ts，本文件单独持有 state）。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.recoveries";
import { InMemoryAuditLog } from "../core/audit-log";
import {
  FakeClock,
  FakePaymentGateway,
  InMemoryRepository,
} from "../core/fakes";
import { PRESET_CATEGORIES } from "../core/category";
import { countingProxy } from "../test/counting-proxy";
import { withoutIds } from "../test/without-ids";
import { formatDateTime } from "../i18n/datetime";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  gateway: undefined as FakePaymentGateway | undefined,
  // 审计（#3282）：路由测试直接读它断言写入的记录，发生时刻用同一只时钟。
  auditLog: undefined as InMemoryAuditLog | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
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
        clock: (state.clock ??= new FakeClock(new Date())),
        repo: (state.repo ??= new InMemoryRepository()),
        payments: (state.gateway ??= new FakePaymentGateway()),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

// 审计（#3282，写法同 app/test/payout-routes.ts 的 payoutRouteAuditLogModule）：
// 与生产同构的共享 InMemoryAuditLog，测试直读 state.auditLog 断言。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.auditLog ??= new InMemoryAuditLog({
        now: () => state.clock!.now(),
      })),
  };
});

const NOW = new Date("2026-12-08T08:00:00.000Z");

async function loadRoutes() {
  vi.resetModules();
  const operatorRecoveries = await import("./operator.recoveries");
  const { commitLogin } = await import("../auth/session.server");
  return { operatorRecoveries, commitLogin };
}

function recoveriesLoaderArgs(
  headers: Record<string, string> = {},
  url = PAGE_URL,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的请求参数：POST 表单，Origin 默认同站；noOrigin 供「只带外站
 *  Referer」的用例去掉它（headers 展开只能覆盖不能删除）。 */
function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { url?: string; noOrigin?: boolean } = {},
): Route.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? PAGE_URL, {
      method: "post",
      body,
      headers: { ...base, ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 把 loader / action 抛出的重定向 / 403 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 拒绝路径的写库回归网：跑完一次调用，账本与处理记录都没写（防回归
 *  成先写库后判权限 / 先记账后拒绝）。 */
async function withoutWrite(fn: () => Promise<unknown>) {
  const ledger = await state.repo!.listLedgerEntries();
  const actions = await state.repo!.listRecoveryActions();
  await fn();
  expect(await state.repo!.listLedgerEntries()).toEqual(ledger);
  expect(await state.repo!.listRecoveryActions()).toEqual(actions);
}

const PAGE_URL = "http://x/operator/recoveries";
const DATA_URL = "http://x/operator/recoveries.data";

/** 造欠款（e2e / #334 同款直记账本）：worker-1 欠 NZ$50.00。 */
async function seedDebt(
  workerId = "worker-1",
  amount = 5_000,
): Promise<void> {
  await state.repo!.appendLedgerEntry({
    at: NOW,
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Recovery (test fixture)",
  });
}

/** 建一个非 Operator 账号并登录，返回 Cookie。 */
async function createUserAndLogin(
  id: string,
  phone: string,
  role: "worker" | "requester",
): Promise<string> {
  await state.repo!.createUser({ id, phone, role });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一个 Operator 账号（权限按入参，undefined = 不设权限列）。 */
async function createOperator(
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

async function financeCookie(): Promise<string> {
  return createOperator("operator-1", "+64210000004", "finance");
}

/** 一份核销表单（默认全合法）：workerId 指向有欠款的 worker-1。 */
function recoveryForm(
  fields: {
    workerId?: string;
    amount?: string;
    reason?: string;
    intent?: string;
  } = {},
): FormData {
  const form = new FormData();
  form.set("workerId", fields.workerId ?? "worker-1");
  form.set("intent", fields.intent ?? "write_off");
  form.set("amount", fields.amount ?? "20.00");
  form.set("reason", fields.reason ?? "协商减免");
  return form;
}

/** 催收中表单：页面上没有金额输入框，正常不带 amount 字段。 */
function collectingForm(fields: { workerId?: string; reason?: string } = {}) {
  const form = new FormData();
  form.set("workerId", fields.workerId ?? "worker-1");
  form.set("intent", "collecting");
  form.set("reason", fields.reason ?? "已发催款函");
  return form;
}

type ActionData = { data: unknown; init?: ResponseInit };

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.clock = new FakeClock(NOW);
  state.gateway = new FakePaymentGateway();
  state.auditLog = new InMemoryAuditLog({
    now: () => state.clock!.now(),
  });
  const generalRepair = PRESET_CATEGORIES.find(
    (category) => category.id === "general-repair",
  );
  if (generalRepair === undefined) {
    throw new Error("preset category general-repair is required");
  }
  void state.repo.saveCategory({
    ...generalRepair,
    id: "test-zero-fee",
    serviceFeeRate: { bps: 0, fixed: 0 },
    // 预置带「跟随全局」（#2884），要 0 费率必须显式单独设置（#2940）。
    feeFollowsGlobal: false,
  });
});

// 冷导入与转译挪到这里（#4007）：用例里 vi.resetModules() 后再 import 时
// 转译结果已缓存，单条用例不再承担冷导入耗时；这里不调 helper，避免 reset 与状态副作用。
beforeAll(async () => {
  await import("../core/fakes");
  await import("../core/marketplace");
  await import("../core/audit-log");
  await import("./operator.recoveries");
  await import("../auth/session.server");
  await import("../core/marketplace.server");
}, 60_000);

describe("/operator/recoveries loader：财务门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Frecoveries", async () => {
    const { operatorRecoveries } = await loadRoutes();

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(recoveriesLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Frecoveries",
    );
  });

  it("Worker 登录：403", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(recoveriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await createUserAndLogin(
      "requester-1",
      "+64210000001",
      "requester",
    );

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(recoveriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { operatorRecoveries } = await loadRoutes();

    for (const [id, phone, role] of [
      ["worker-1", "+64210000002", "worker"],
      ["requester-1", "+64210000001", "requester"],
    ] as const) {
      const cookie = await createUserAndLogin(id, phone, role);
      const caught = await catchThrown(() =>
        operatorRecoveries.loader(
          recoveriesLoaderArgs({ Cookie: cookie }, DATA_URL),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：403（Recovery 处理只归财务，ADR 0006）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(recoveriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未设权限的 Operator：同样 403（按最小权限处理）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await createOperator("operator-none", "+64219941099");

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(recoveriesLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("general Operator 用 .data 请求：同样 403", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      operatorRecoveries.loader(
        recoveriesLoaderArgs({ Cookie: cookie }, DATA_URL),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("finance Operator：放行，没有欠款时 rows 为空（空状态）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toEqual([]);
    expect(data.lang).toBe("en");
  });
});

describe("/operator/recoveries loader：列表数据", () => {
  it("有欠款的 Worker 一行一条：欠款余额与显示名，从未处理过时没有 latest", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();
    await seedDebt();

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({
      workerId: "worker-1",
      workerName: "Worker 1",
      outstanding: 5_000,
      latest: null,
    });
    // 不显示手机号等隐私字段（票面 Watch out）。
    expect(JSON.stringify(data)).not.toContain("+64210000002");
  });

  it("最新处理显示类型 / 时间 / 原因；余额为 0 的 Worker 不出现在列表", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();
    await seedDebt();
    const { getServerMarketplace } = await import("../core/marketplace.server");
    // 一条已落的处理记录（核销 NZ$20.00）
    await getServerMarketplace().processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "20.00",
      reason: "协商减免",
      operatorId: "operator-1",
    });

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.outstanding).toBe(3_000);
    expect(data.rows[0]!.latest).toEqual({
      kind: "write_off",
      amount: 2_000,
      reason: "协商减免",
      at: formatDateTime(NOW, "en"),
    });
  });

  // 名字口径（#1689）：displayName → 种子预置名 → id 本身，与打款页
  // 共用 helper（app/operator/user-names.ts）。
  it("有 displayName 的 Worker：行显示 displayName，不再是种子预置名", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();
    await state.repo!.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    await state.repo!.updateUserDisplayName("worker-2", "Alice");
    await seedDebt("worker-2");

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.workerId).toBe("worker-2");
    expect(data.rows[0]!.workerName).toBe("Alice");
  });

  it("非种子账号没有 displayName：行显示 id 本身，不显示「Unknown user」", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000013",
      role: "worker",
    });
    await seedDebt("worker-3");

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.workerId).toBe("worker-3");
    expect(data.rows[0]!.workerName).toBe("worker-3");
    expect(JSON.stringify(data)).not.toContain("Unknown user");
  });

  it("查库次数固定：欠款 Worker 的用户一次批量取回，getUsersByIds 只调 1 次，不随 Worker 数增长（#1689）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    const cookie = await financeCookie();
    await seedDebt("worker-1");
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000013",
      role: "worker",
    });
    await seedDebt("worker-3");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    await operatorRecoveries.loader(recoveriesLoaderArgs({ Cookie: cookie }));

    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

describe("/operator/recoveries action：门禁", () => {
  // 拒绝路径都先落一笔欠款（worker-1 / NZ$50.00）：任何「先写库后拒绝」
  // 的回归都会被 withoutWrite 抓住。
  it("未登录：302 到登录页，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(actionArgs(recoveryForm())),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(
        /^\/login\?redirectTo=%2Foperator%2Frecoveries/,
      );
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    [
      "general Operator",
      () => createOperator("operator-2", "+64210000005", "general"),
    ],
    ["未设权限的 Operator", () => createOperator("operator-none", "+64219941099")],
  ])("%s：403，不写库", async (_label, login) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Cookie: cookie }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    [
      "general Operator",
      () => createOperator("operator-2", "+64210000005", "general"),
    ],
    ["未设权限的 Operator", () => createOperator("operator-none", "+64219941099")],
  ])("%s 用 .data 请求：403，不写库", async (_label, login) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Cookie: cookie }, { url: DATA_URL }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 坏表单也必须先 403：路由层的财务门禁在表单校验之前（跨站 → 权限 →
  // 表单）。合法表单会被命令层 denyIfNotFinance 兜住，锁不住路由层门禁，
  // 所以这里专门提交坏表单——门禁漏掉时会拿到 400 加字段错误而不是 403。
  it.each(
    [
      ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
      [
        "Requester",
        () => createUserAndLogin("requester-1", "+64210000001", "requester"),
      ],
      [
        "general Operator",
        () => createOperator("operator-2", "+64210000005", "general"),
      ],
      [
        "未设权限的 Operator",
        () => createOperator("operator-none", "+64219941099"),
      ],
    ].flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].flatMap((url) =>
        [
          ["未知 intent", { intent: "bogus" }],
          ["空原因", { reason: "" }],
        ].map(
          ([formLabel, fields]) =>
            [label, url, formLabel, login, fields] as const,
        ),
      ),
    ),
  )(
    "%s 请求 %s 提交坏表单（%s）：仍是 403，不写库",
    async (_label, url, _formLabel, login, fields) => {
      const { operatorRecoveries } = await loadRoutes();
      await seedDebt();
      const cookie = await (login as () => Promise<string>)();

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          operatorRecoveries.action(
            actionArgs(
              recoveryForm(fields as Parameters<typeof recoveryForm>[0]),
              { Cookie: cookie },
              { url: url as string },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。requireOperator 必须严格比较 "finance"，大小写 / 空白 /
  // 其他值都按 general（ADR 0006）。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map(
        (url) => [label, url, permission] as const,
      ),
    ),
  )("权限列为 %s 的 Operator 请求 %s：403，不写库", async (_label, url, permission) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Cookie: cookie }, { url }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      // 403 是 throw 给 ErrorBoundary 的（组件渲染 403 页），不是 return。
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(
            recoveryForm(),
            { Cookie: cookie, Origin: "https://evil.example" },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("只带外站 Referer（无 Origin）的 POST：同样抛出 403，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(
            recoveryForm(),
            { Cookie: cookie, Referer: "https://evil.example/x" },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("未登录 + 外站 Origin 的 POST：403 而不是 302（跨站检查在权限之前）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Origin: "https://evil.example" }),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("不带任何来源头的 POST：403，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Cookie: cookie }, { noOrigin: true }),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });
});

describe("/operator/recoveries action：未知 intent", () => {
  // 值必须严格等于 write_off / collection / collecting：空串、大小写
  // 变体、重复键一律 400 invalid_kind，不落到任何一个分支写库。
  async function expectRejected(intentValue: string | readonly string[]) {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    const form = recoveryForm();
    form.delete("intent");
    for (const v of Array.isArray(intentValue) ? intentValue : [intentValue]) {
      form.append("intent", v);
    }

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(form, { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: "invalid_kind" });
    });
  }

  it("空串：400，不写库", async () => {
    await expectRejected("");
  });

  it("大小写变体 Write_Off：400，不写库", async () => {
    await expectRejected("Write_Off");
  });

  it("相近值 mark_collecting：400，不写库", async () => {
    await expectRejected("mark_collecting");
  });

  it("重复键 collection + write_off：400，不写库", async () => {
    await expectRejected(["collection", "write_off"]);
  });
});

describe("/operator/recoveries action：原因的不可信输入", () => {
  // 路由层 parseStrictText 的错误码（required / invalidCharacters /
  // tooLong），不是 core 的 invalid_reason：路由层先挡，不进 core、
  // 不写库（去掉 parseStrictText 检查，零宽用例会写库变红）。
  it.each([
    ["空串", "", "required"],
    ["只有空白", " \t ", "required"],
    ["超长串（10k 字符）", "a".repeat(10_000), "tooLong"],
  ])("原因 %s：400 加字段错误，不写库", async (_label, value, errorCode) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(recoveryForm({ reason: value }), { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: errorCode, field: "reason" });
    });
  });

  // 零宽字符在路由层就挡下（字段错误码，不进 core）；core 的
  // parseRecoveryReason 现在同样拒绝（#3125 起复用 parseStrictText，
  // 两层判定一致）——这两条仍是「去掉路由层检查就变红」的关键用例。
  it.each([
    ["单独的零宽空格 U+200B", "​", "required"],
    ["夹在文字中间的 U+200B", "协商​减免", "invalidCharacters"],
  ])("原因含零宽字符（%s）：400 加字段错误，不写库", async (_label, value, errorCode) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(recoveryForm({ reason: value }), { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: errorCode, field: "reason" });
    });
  });

  it.each(
    [
      ["TAB（单独）", "\t"],
      ["LF（单独）", "\n"],
      ["CR（单独）", "\r"],
      ["NUL（单独）", "\u0000"],
      ["DEL（单独）", "\u007F"],
    ] as const,
  )("原因含控制字符（%s）：400 加字段错误，不写库", async (_label, value) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(recoveryForm({ reason: value }), { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      const body = result.data as { error: string; field?: string };
      // 路由层 parseStrictText 的错误码（不是 core 的 invalid_reason）。
      expect(["required", "invalidCharacters", "tooLong"]).toContain(
        body.error,
      );
      expect(body.field).toBe("reason");
    });
  });

  // 表单里的非字符串值按空串处理（File、重复键）→ required 400。
  // Symbol 一类进不了 FormData（set 直接抛 TypeError），在
  // app/test/malicious-inputs.test.ts 对校验函数本身覆盖。
  it.each([
    ["File", () => new File(["evil"], "evil.txt", { type: "text/plain" })],
    ["重复键", () => ["first", "second"] as const],
  ])("原因是非字符串值（%s）：按空串处理，400 加字段错误，不写库", async (_label, make) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    const form = recoveryForm();
    form.delete("reason");
    const value = make();
    for (const v of Array.isArray(value) ? value : [value]) {
      form.append("reason", v);
    }

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(form, { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: "required", field: "reason" });
    });
  });
});

describe("/operator/recoveries action：金额", () => {
  // 金额不合法走 core 的 invalid_amount（400，挂 amount 字段）；超余额
  // 在打款锁内判（409）。两条都不写库。
  it.each([
    ["空串", ""],
    ["不是数字", "abc"],
    ["负数", "-1"],
    ["零", "0"],
    ["全角数字", "２０"],
  ])("金额 %s：400 invalid_amount 挂 amount 字段，不写库", async (_label, value) => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(recoveryForm({ amount: value }), { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: "invalid_amount", field: "amount" });
    });
  });

  it("金额超过余额（欠 50 收 60）：409 exceeds_outstanding，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(recoveryForm({ amount: "60.00" }), { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(409);
      expect(result.data).toEqual({ error: "exceeds_outstanding" });
    });
  });

  it("金额是非字符串值（File、重复键）：按空串处理，400，不写库", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    const form = recoveryForm();
    form.delete("amount");
    form.append("amount", new File(["1"], "1.txt", { type: "text/plain" }));

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(form, { Cookie: cookie }),
      )) as ActionData;
      expect(result.init?.status).toBe(400);
      expect(result.data).toEqual({ error: "invalid_amount", field: "amount" });
    });
  });

  it("workerId 指向没有欠款的 id：409 no_outstanding，不写库（core 在锁内判，防造假 RECOVERY 账户）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await operatorRecoveries.action(
        actionArgs(
          recoveryForm({ workerId: "worker-no-debt" }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      // 合法形态但没欠款：core 在打款锁内重读余额后按 no_outstanding 拒绝
      //（409，不是 400 invalid_worker——金额合法性在余额之后才判）。
      expect(result.init?.status).toBe(409);
      expect(result.data).toEqual({ error: "no_outstanding" });
    });
  });
});

describe("/operator/recoveries action：兜底错误码与金额原样传递", () => {
  it.each(["", "   "])(
    "workerId 为 %j：400 invalid_worker，不写库（不出 5xx）",
    async (workerId) => {
      const { operatorRecoveries } = await loadRoutes();
      await seedDebt();
      const cookie = await financeCookie();

      await withoutWrite(async () => {
        const result = (await operatorRecoveries.action(
          actionArgs(recoveryForm({ workerId }), { Cookie: cookie }),
        )) as ActionData;
        expect(result.init?.status).toBe(400);
        expect(result.data).toEqual({ error: "invalid_worker" });
      });
    },
  );

  // 路由层把「元」字符串原样交给 core，不先换算再取整：超过两位小数、
  // 科学计数法都由 core 拒为 invalid_amount。
  it.each(["20.005", "1e3"])(
    "金额 %j：400 invalid_amount，不写库",
    async (amount) => {
      const { operatorRecoveries } = await loadRoutes();
      await seedDebt();
      const cookie = await financeCookie();

      await withoutWrite(async () => {
        const result = (await operatorRecoveries.action(
          actionArgs(recoveryForm({ amount }), { Cookie: cookie }),
        )) as ActionData;
        expect(result.init?.status).toBe(400);
        expect(result.data).toEqual({
          error: "invalid_amount",
          field: "amount",
        });
      });
    },
  );
});

describe("/operator/recoveries action：核销 / 收回 / 催收中", () => {
  it("核销 NZ$20：余额从 NZ$50 减到 NZ$30，最新处理是这一次核销", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm(), { Cookie: cookie }),
    )) as ActionData;
    // 成功不带错误码（data(null)，组件只在 fetcher.data?.error 时提示）。
    expect(result.data).toBeNull();

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.outstanding).toBe(3_000);
    expect(data.rows[0]!.latest).toMatchObject({
      kind: "write_off",
      amount: 2_000,
      reason: "协商减免",
    });
    // 核销记一条账（WRITEOFF → RECOVERY），处理记录一条。
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 1,
    );
    expect((await state.repo!.listLedgerEntries()).at(-1)).toMatchObject({
      from: "WRITEOFF",
      to: "RECOVERY:worker-1",
      amount: 2_000,
    });
    const actions = await state.repo!.listRecoveryActions();
    expect(actions).toHaveLength(1);
    expect(actions[0]!.operatorId).toBe("operator-1");
  });

  it("收回剩余 NZ$30：该 Worker 从列表消失（全额处理后）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    const first = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ intent: "collection" }), { Cookie: cookie }),
    )) as ActionData;
    expect(first.data).toBeNull();
    // 收回不是核销（ADR 0012）：最新处理是 collection，账本记的是平台外
    // 收款 EXTERNAL_RECEIPT → RECOVERY，不是 WRITEOFF。
    const afterFirst = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );
    expect(afterFirst.rows[0]!.outstanding).toBe(3_000);
    expect(afterFirst.rows[0]!.latest).toMatchObject({
      kind: "collection",
      amount: 2_000,
    });
    expect((await state.repo!.listLedgerEntries()).at(-1)).toMatchObject({
      from: "EXTERNAL_RECEIPT",
      to: "RECOVERY:worker-1",
      amount: 2_000,
    });
    // 再收回剩余 30：列表清空
    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ amount: "30.00", intent: "collection" }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );
    expect(data.rows).toEqual([]);
  });

  it("标为催收中：余额不变、latest.amount 为 null；带了 amount 字段也一样（action 不读）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();

    // 带 amount 字段提交（页面上没有这个输入框，带了也被忽略）。
    const form = collectingForm();
    form.set("amount", "20.00");
    const result = (await operatorRecoveries.action(
      actionArgs(form, { Cookie: cookie }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const data = await operatorRecoveries.loader(
      recoveriesLoaderArgs({ Cookie: cookie }),
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.outstanding).toBe(5_000);
    expect(data.rows[0]!.latest).toMatchObject({
      kind: "collecting",
      amount: null,
      reason: "已发催款函",
    });
    // 催收中不记账（ADR 0012）：账本不变、处理记录一条。
    expect(await state.repo!.listLedgerEntries()).toHaveLength(1);
    expect(await state.repo!.listRecoveryActions()).toHaveLength(1);
  });

  it("并发两次收回全部欠款：一次 200、一次 409，处理记录与账本只多一条（#375 同款阻断）", async () => {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    const results = (await Promise.all([
      operatorRecoveries.action(
        actionArgs(
          recoveryForm({ amount: "50.00", intent: "collection" }),
          { Cookie: cookie },
        ),
      ),
      operatorRecoveries.action(
        actionArgs(
          recoveryForm({ amount: "50.00", intent: "collection" }),
          { Cookie: cookie },
        ),
      ),
    ])) as ActionData[];

    const statuses = results.map((r) => r.init?.status ?? 200).sort();
    expect(statuses).toEqual([200, 409]);
    expect(
      (results.find((r) => r.init?.status === 409)!.data as { error: string })
        .error,
    ).toMatch(/no_outstanding|exceeds_outstanding/);
    const actions = await state.repo!.listRecoveryActions();
    expect(actions).toHaveLength(1);
    expect(actions[0]!.amount).toBe(5_000);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 1,
    );
  });
});

/** 审计记录的 id 形状（写法同 operator.payouts.test.ts）。 */
const AUDIT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("/operator/recoveries action：三个 intent 补写审计（#3282，ADR 0027）", () => {
  /** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库）。 */
  function auditRows() {
    return state.auditLog!.list({}, { page: 1, pageSize: 50 });
  }

  /** 与生产同构的前置：财务 Operator + 有欠款的 worker-1。 */
  async function setupFinance() {
    const { operatorRecoveries } = await loadRoutes();
    await seedDebt();
    const cookie = await financeCookie();
    return { operatorRecoveries, cookie };
  }

  it("核销成功：恰好 1 条审计，操作人、主体（workerId）、对象（recovery / 处理记录 id）、理由 = 表单理由，逐字段核对", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm(), { Cookie: cookie }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const [recorded] = await state.repo!.listRecoveryActions();
    expect(recorded).toBeDefined();
    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "recovery.writeOff",
      subject: { type: "user", id: "worker-1" },
      object: { type: "recovery", id: recorded!.id },
      scopeOrganizationId: null,
      reason: "协商减免",
      occurredAt: new Date(NOW.getTime()),
    });
    // 审计只放 ID 与理由：金额不进审计（#3282 Watch out）。行里有
    // 随机 id（audit id、处理记录 id），先去掉再查，否则 id 碰巧含
    // 同样数字会误报（#3853）。
    const dumped = withoutIds(JSON.stringify(rows[0]), id, recorded!.id);
    expect(dumped).not.toContain("2000");
    expect(dumped).not.toContain("20.00");
  });

  it("收回成功：审计动作是 recovery.collect，对象指向这一次的处理记录", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ intent: "collection" }), { Cookie: cookie }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const [recorded] = await state.repo!.listRecoveryActions();
    expect(recorded).toBeDefined();
    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "recovery.collect",
      subject: { type: "user", id: "worker-1" },
      object: { type: "recovery", id: recorded!.id },
      scopeOrganizationId: null,
      reason: "协商减免",
      occurredAt: new Date(NOW.getTime()),
    });
  });

  it("标为催收中成功：审计动作是 recovery.markCollecting，理由用表单理由", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(collectingForm(), { Cookie: cookie }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const [recorded] = await state.repo!.listRecoveryActions();
    expect(recorded).toBeDefined();
    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "recovery.markCollecting",
      subject: { type: "user", id: "worker-1" },
      object: { type: "recovery", id: recorded!.id },
      scopeOrganizationId: null,
      reason: "已发催款函",
      occurredAt: new Date(NOW.getTime()),
    });
  });

  it("超额被拒（409 exceeds_outstanding）：不写审计", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ amount: "999.00" }), { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(409);
    expect((result.data as { error: string }).error).toBe(
      "exceeds_outstanding",
    );
    expect((await auditRows()).total).toBe(0);
    expect(await state.repo!.listRecoveryActions()).toEqual([]);
  });

  it("无欠款被拒（409 no_outstanding）：不写审计", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ workerId: "worker-9" }), { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(409);
    expect((result.data as { error: string }).error).toBe("no_outstanding");
    expect((await auditRows()).total).toBe(0);
  });

  it("空原因被路由层拒（400）：不进 core、不写审计", async () => {
    const { operatorRecoveries, cookie } = await setupFinance();

    const result = (await operatorRecoveries.action(
      actionArgs(recoveryForm({ reason: "" }), { Cookie: cookie }),
    )) as ActionData;

    expect(result.init?.status).toBe(400);
    expect((await auditRows()).total).toBe(0);
    expect(await state.repo!.listRecoveryActions()).toEqual([]);
  });
});

describe("/operator/recoveries action：general 运营的资金命令 403 且审计为空（#3282）", () => {
  it.each([
    ["页面请求", PAGE_URL],
    [".data 请求", DATA_URL],
  ])(
    "general Operator 用合法表单直接 POST（%s）：403，审计为空",
    async (_label, url) => {
      const { operatorRecoveries } = await loadRoutes();
      // 有欠款可处理：回归成「先写审计后拒权限」能抓住。
      await seedDebt();
      const cookie = await createOperator(
        "operator-2",
        "+64210000005",
        "general",
      );

      const caught = await catchThrown(() =>
        operatorRecoveries.action(
          actionArgs(recoveryForm(), { Cookie: cookie }, { url }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(
        (await state.auditLog!.list({}, { page: 1, pageSize: 50 })).total,
      ).toBe(0);
      expect(await state.repo!.listRecoveryActions()).toEqual([]);
    },
  );
});

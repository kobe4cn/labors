// /operator/tiers 的 loader / action 契约（#604，Rating、Tier 与 Grab 限制
// 6b/11）：Tier 规则配置页。两种权限的 Operator 都放行（ADR 0006：配置类
// 页面不区分档位），权限列空值 / 脏值也放行；未登录 302 到登录页、
// Worker / Requester 403（页面与 .data 请求都挡），跨站 POST 403 且不写
// 库；合法表单整体保存后 listTierRules 读到新值、loader 再调一次也现读
// 到新值（不缓存）、tierForWorker 按新值判定；非法输入 400、错误落在对
// 应字段、输入原样回填、库里不变（完成单数与平均分的单调性在路由层各
// 有一条用例）。表单
// 解析的穷举矩阵在 app/operator/tier-form.test.ts（#603），这里每个恶意
// 类别挑一条代表值测路由接线。mock 写法照 app/routes/operator.categories.
// test.ts 与 operator.payouts.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.tiers";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import { DEFAULT_TIER_RULES, tierForWorker } from "../core/tier";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
  tick: 0,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// 审计走内存实现（写法照 operator.audit-log.test.ts）：换掉 PG 单例，
// 不连库。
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

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.tiers");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

const PAGE_URL = "http://x/operator/tiers";
const DATA_URL = "http://x/operator/tiers.data";

function loaderArgs(
  headers: Record<string, string> = {},
  url: string = PAGE_URL,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** action 的请求参数：POST，Origin 默认同站；noOrigin 供「只带外站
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
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 拒绝路径的写库回归网：跑完一次调用，tier_rules 没写（防回归成先写
 * 库后判权限 / 先保存后拒绝）。 */
async function withoutTierWrite(fn: () => Promise<unknown>) {
  const before = await state.repo!.listTierRules();
  await fn();
  expect(await state.repo!.listTierRules()).toEqual(before);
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

/** 一份与默认规则等值的合法表单（checkbox 只在勾选时带键，value "on"）。 */
/** 和默认规则不同的合法表单：拒绝类用例用它，真写了库 withoutTierWrite 才看得出来。 */
function changedForm(): FormData {
  return defaultForm({ "skilled.minCompletedJobs": "12" });
}

function defaultForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  for (const rule of DEFAULT_TIER_RULES) {
    form.set(`${rule.tier}.minCompletedJobs`, String(rule.minCompletedJobs));
    form.set(
      `${rule.tier}.minAverageRating`,
      rule.minAverageRating === null ? "" : String(rule.minAverageRating),
    );
    if (rule.requiresCredential) {
      form.set(`${rule.tier}.requiresCredential`, "on");
    }
    form.set(
      `${rule.tier}.maxConcurrentAssignments`,
      String(rule.maxConcurrentAssignments),
    );
  }
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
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

beforeEach(() => {
  state.tick = 0;
  state.repo = new InMemoryRepository();
  // 直接建 InMemoryAuditLog（写法照 operator.audit-log.test.ts）：单例
  // 不能等 getServerAuditLog 首次调用才创建，mock 里的 ??= 与这里共用同一份。
  state.audit = new InMemoryAuditLog({
    now: () => new Date(Date.parse("2026-12-27T05:00:00Z") + state.tick++ * 1000),
  });
});

describe("/operator/tiers loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Ftiers", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Ftiers",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs({}, DATA_URL)));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403", async () => {
    const { route } = await loadRoute();
    const cookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route } = await loadRoute();
    const cookie = await createUserAndLogin(
      "requester-1",
      "+64210000001",
      "requester",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const { commitLogin } = await import("../auth/session.server");

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：放行，返回四档默认规则（从低到高）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rules: typeof DEFAULT_TIER_RULES;
    };

    expect(data.rules).toEqual([...DEFAULT_TIER_RULES]);
  });

  it("finance Operator：同样放行（Tier 配置不区分权限）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rules: typeof DEFAULT_TIER_RULES;
    };

    expect(data.rules).toEqual([...DEFAULT_TIER_RULES]);
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行，返回规则", async (_label, url, permission) => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    const data = (await route.loader(loaderArgs({ Cookie: cookie }, url))) as {
      rules: typeof DEFAULT_TIER_RULES;
    };

    expect(data.rules).toEqual([...DEFAULT_TIER_RULES]);
  });
});

describe("/operator/tiers action：权限门禁", () => {
  it("未登录：302 到登录页，不写库", async () => {
    const { route } = await loadRoute();

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm())),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(
        /^\/login\?redirectTo=/,
      );
    });
  });

  it("未登录用 .data 请求：302 到登录页，不写库", async () => {
    const { route } = await loadRoute();

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm(), {}, { url: DATA_URL })),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(
        /^\/login\?redirectTo=/,
      );
    });
  });

  // 单页路由的 .data 请求与页面请求走同一个 action，门禁不能只挡页面。
  it.each(
    (
      [
        [
          "Worker",
          () => createUserAndLogin("worker-1", "+64210000002", "worker"),
        ],
        [
          "Requester",
          () => createUserAndLogin("requester-1", "+64210000001", "requester"),
        ],
      ] as const
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s 请求 %s：403，不写库", async (_label, url, login) => {
    const { route } = await loadRoute();
    const cookie = await login();

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm(), { Cookie: cookie }, { url })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    });
  });

  it("跨站 POST（外站 Origin）：403，不写库", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(changedForm(), {
            Cookie: cookie,
            Origin: "https://evil.example",
          }),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    });
  });

  it("只带外站 Referer（无 Origin）的 POST：同样 403，不写库（#226）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            changedForm(),
            { Cookie: cookie, Referer: "https://evil.example/x" },
            { noOrigin: true },
          ),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    });
  });

  it("畸形请求体（Content-Type: application/json）：400，不写库（#326）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    await withoutTierWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs('{"skilled.minCompletedJobs":"1"}', {
            Cookie: cookie,
            "Content-Type": "application/json",
          }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    });
  });
});

describe("/operator/tiers action：保存", () => {
  it("general Operator 保存合法表单：302 回本页，listTierRules 读到新值", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const result = (await route.action(
      actionArgs(defaultForm({ "skilled.minCompletedJobs": "12" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/tiers");
    const saved = await state.repo!.listTierRules();
    expect(saved.find((rule) => rule.tier === "skilled")!.minCompletedJobs).toBe(
      12,
    );
    // 其余字段维持默认（整体保存，不是增量合并）。
    expect(saved.find((rule) => rule.tier === "certified")).toEqual(
      DEFAULT_TIER_RULES.find((rule) => rule.tier === "certified"),
    );
  });

  // 验收标准（loader 现读）：保存后再调一次 loader，读到的是新值——
  // 挡住给 loader 加进程级缓存的回归（多实例部署下其他实例会读到旧值，
  // 见路由模块头注释）。loadRoute 每次都 resetModules（会清掉模块级
  // 缓存，变异时用例就变不红），所以三步必须在同一次 loadRoute 拿到的
  // route 上做，且第一次 loader 读在保存之前。
  it("保存后 loader 现读：skilled 完成单数从 10 读到 12", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const before = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rules: typeof DEFAULT_TIER_RULES;
    };
    expect(
      before.rules.find((rule) => rule.tier === "skilled")!.minCompletedJobs,
    ).toBe(10);

    const result = (await route.action(
      actionArgs(defaultForm({ "skilled.minCompletedJobs": "12" }), {
        Cookie: cookie,
      }),
    )) as Response;
    expect(result.status).toBe(302);

    const after = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rules: typeof DEFAULT_TIER_RULES;
    };
    expect(
      after.rules.find((rule) => rule.tier === "skilled")!.minCompletedJobs,
    ).toBe(12);
  });

  it("finance Operator：同样能保存（Tier 配置不区分权限）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const result = (await route.action(
      actionArgs(defaultForm({ "newcomer.maxConcurrentAssignments": "4" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(result.status).toBe(302);
    expect(
      (await state.repo!.listTierRules()).find(
        (rule) => rule.tier === "newcomer",
      )!.maxConcurrentAssignments,
    ).toBe(4);
  });

  // 验收标准 1：保存后 tierForWorker 用新值计算（并发上限的执行在 #482，
  // 这里只验证规则真的从 repo 读）。
  it("门槛调低后 tierForWorker 按新规则把 1 单的 Worker 判成 skilled", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );
    const repo = state.repo!;
    // Worker 完成 1 单、无评分、无 Credential：默认规则下是 newcomer。
    vi.spyOn(repo, "workerTierStats").mockResolvedValue({
      completedJobs: 1,
      averageRating: null,
      ratingCount: 0,
    });
    expect((await tierForWorker(repo, "worker-1", new Date(0))).tier).toBe(
      "newcomer",
    );

    // 其余字段按默认值，只把 skilled 的完成单数降到 1、平均分留空。
    const result = (await route.action(
      actionArgs(
        defaultForm({
          "skilled.minCompletedJobs": "1",
          "skilled.minAverageRating": "",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(result.status).toBe(302);
    expect(
      (await tierForWorker(repo, "worker-1", new Date(0))).tier,
    ).toBe("skilled");
  });
});

describe("/operator/tiers action：表单校验", () => {
  /** 跑一次保存，返回 400 的 data 结果；前置断言库里仍是默认规则。 */
  async function expectRejected(
    form: FormData,
  ): Promise<{
    errors: Record<string, string | undefined>;
    values: Record<string, string>;
  }> {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as {
      data: {
        errors: Record<string, string | undefined>;
        values: Record<string, string>;
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(await state.repo!.listTierRules()).toEqual([...DEFAULT_TIER_RULES]);
    return result.data;
  }

  // 恶意输入每个类别挑一条代表值（穷举矩阵在 app/operator/tier-form.test.ts）。
  it.each([
    controlChars[0]!,
    slashBackslash[0]!,
    protocolAndAt[0]!,
    nonAsciiLookalikes[0]!,
    emptyAndLong[0]!,
    fullWidthDigits[0]!,
    invisibleAndBidi[0]!,
  ])("$label：400，错误落在字段，输入原样回填，不写库", async ({ value }) => {
    const form = defaultForm({ "skilled.minCompletedJobs": value });

    const data = await expectRejected(form);

    expect(data.errors["skilled.minCompletedJobs"]).toBe("invalid");
    expect(data.values["skilled.minCompletedJobs"]).toBe(value);
  });

  it("非字符串值（File）：400，错误落在字段，不写库", async () => {
    const form = defaultForm();
    form.set("skilled.minCompletedJobs", new File(["1"], "evil.txt"));

    const data = await expectRejected(form);

    expect(data.errors["skilled.minCompletedJobs"]).toBe("invalid");
  });

  it.each([
    { label: "负数完成单数", field: "newcomer.minCompletedJobs", value: "-5", code: "invalid" },
    { label: "小数完成单数", field: "skilled.minCompletedJobs", value: "1.5", code: "invalid" },
    {
      label: "并发上限 0",
      field: "newcomer.maxConcurrentAssignments",
      value: "0",
      code: "outOfRange",
    },
    {
      label: "平均分 0",
      field: "skilled.minAverageRating",
      value: "0",
      code: "outOfRange",
    },
    {
      label: "平均分 5.1",
      field: "skilled.minAverageRating",
      value: "5.1",
      code: "outOfRange",
    },
  ])("$label：400，错误码 $code 落在对应字段，输入原样回填，不写库", async ({ field, value, code }) => {
    const data = await expectRejected(defaultForm({ [field]: value }));

    expect(data.errors[field]).toBe(code);
    expect(data.values[field]).toBe(value);
  });

  it("高一档完成单数低于低一档：notMonotonic 落在高一档字段，不写库", async () => {
    // 默认 skilled 要 10 单，把 senior 降到 5。
    const data = await expectRejected(
      defaultForm({ "senior.minCompletedJobs": "5" }),
    );

    expect(data.errors["senior.minCompletedJobs"]).toBe("notMonotonic");
  });

  // 路由层的接线用例：单调用矩阵在 app/operator/tier-form.test.ts。只断
  // 400 不够——去掉表单解析层的单调性后，app/core/tier.ts 的
  // validateTierRules 兜底仍会 400，只是错误落到 errors.form 上，所以必须
  // 断言字段级的 notMonotonic。
  it("高一档平均分低于低一档：notMonotonic 落在高一档字段，不写库", async () => {
    // 默认 skilled 要 4.0 分，把 senior 降到 3.5；不能改成调高（如 4.8）
    // ——那会高过 certified 的 4.5，错误挪到 certified 字段上。
    const data = await expectRejected(
      defaultForm({ "senior.minAverageRating": "3.5" }),
    );

    expect(data.errors["senior.minAverageRating"]).toBe("notMonotonic");
  });
});

// 审计（#3104，ADR 0027）：Tier 规则保存成功写一条 tierRules.update，
// 校验失败不写；审计只记对象 id（global），不复制规则数值。
describe("/operator/tiers action：审计（#3104）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("保存成功：恰好一条 tierRules.update，整条字段与票面一致，不含规则数值", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const result = (await route.action(
      actionArgs(changedForm(), { Cookie: cookie }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-2" });
    expect(rows[0].action).toBe("tierRules.update");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "tierRules", id: "global" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("校验失败（400）：审计 0 条", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const result = (await route.action(
      actionArgs(defaultForm({ "skilled.minCompletedJobs": "-1" }), {
        Cookie: cookie,
      }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });
});

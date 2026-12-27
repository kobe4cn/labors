// /operator/open-phases 的 loader / action 契约（#737，开放阶段 3/14）：
// 阶段时长配置页。两种权限的 Operator 都放行（同 /operator/tiers），权限
// 列空值 / 脏值也放行；未登录 302 到登录页、Worker / Requester 403（页面
// 与 .data 请求都挡），跨站 POST 403 且不写库；合法表单保存后
// getOpenPhaseConfig 读到新值、loader 再调一次也现读到新值（不缓存）；
// 非法输入 400、错误落在对应字段、两个字段都回填、库里不变。表单解析
// 的穷举矩阵在 app/operator/open-phase-form.test.ts，这里每个恶意类别
// 挑一条代表值测路由接线。mock 写法照 app/routes/operator.tiers.test.ts
// （同 operator.categories.test.ts 与 operator.payouts.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.open-phases";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import { DEFAULT_OPEN_PHASE_CONFIG } from "../core/ports/open-phase";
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
  const route = await import("./operator.open-phases");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

const PAGE_URL = "http://x/operator/open-phases";
const DATA_URL = "http://x/operator/open-phases.data";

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

/** 拒绝路径的写库回归网：跑完一次调用，配置没写（防回归成先写库后判
 * 权限 / 先保存后拒绝）。 */
async function withoutConfigWrite(fn: () => Promise<unknown>) {
  const before = await state.repo!.getOpenPhaseConfig();
  await fn();
  expect(await state.repo!.getOpenPhaseConfig()).toEqual(before);
}

/** 把 loader / action 抛出的重定向 / 403 / 400 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 一份合法表单：默认配置反推（默认 30 / 10）。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("favoriteMinutes", String(DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes));
  form.set(
    "priorityMinutes",
    String(DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes),
  );
  return form;
}

/** 与默认配置不同的合法表单：拒绝类用例用它，真写了库 withoutConfigWrite
 * 才看得出来。 */
function changedForm(): FormData {
  const form = validForm();
  form.set("priorityMinutes", "15");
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

/** general Operator（operator-2）+ 登录 Cookie：每个用例新建（beforeEach
 * 换过 repo，跨用例缓存 Cookie 会指向已不存在的用户）。 */
async function generalOperator(): Promise<string> {
  return createOperator("operator-2", "+64210000005", "general");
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

describe("/operator/open-phases loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fopen-phases", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fopen-phases",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({}, DATA_URL)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it.each(
    (
      [
        ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
        [
          "Requester",
          () => createUserAndLogin("requester-1", "+64210000001", "requester"),
        ],
      ] as const
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s 登录请求 %s：403（页面与 .data 都挡）", async (_label, url, login) => {
    const { route } = await loadRoute();
    const cookie = await login();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie }, url)),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it.each([
    ["general", () => createOperator("operator-2", "+64210000005", "general")],
    ["finance", () => createOperator("operator-1", "+64210000004", "finance")],
  ] as const)("%s Operator：放行，返回默认配置 30 / 10", async (_label, create) => {
    const { route } = await loadRoute();
    const cookie = await create();

    const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      config: typeof DEFAULT_OPEN_PHASE_CONFIG;
    };

    expect(data.config).toEqual({ ...DEFAULT_OPEN_PHASE_CONFIG });
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行（同 tiers）。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行，返回配置", async (_label, url, permission) => {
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
      config: typeof DEFAULT_OPEN_PHASE_CONFIG;
    };

    expect(data.config).toEqual({ ...DEFAULT_OPEN_PHASE_CONFIG });
  });
});

describe("/operator/open-phases action：权限门禁", () => {
  it("未登录：302 到登录页，不写库", async () => {
    const { route } = await loadRoute();

    await withoutConfigWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm())),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it("未登录用 .data 请求：302 到登录页，不写库", async () => {
    const { route } = await loadRoute();

    await withoutConfigWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm(), {}, { url: DATA_URL })),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  // 单页路由的 .data 请求与页面请求走同一个 action，门禁不能只挡页面。
  it.each(
    (
      [
        ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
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

    await withoutConfigWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(changedForm(), { Cookie: cookie }, { url })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    });
  });

  it.each([
    ["外站 Origin（finance Operator）", "finance"],
    ["只带外站 Referer（general Operator）", "general"],
  ] as const)("%s：403，不写库（#226）", async (_label, permission) => {
    const { route } = await loadRoute();
    const cookie =
      permission === "finance"
        ? await createOperator("operator-1", "+64210000004", "finance")
        : await generalOperator();

    await withoutConfigWrite(async () => {
      const headers: Record<string, string> =
        permission === "finance"
          ? { Cookie: cookie, Origin: "https://evil.example" }
          : {
              Cookie: cookie,
              Referer: "https://evil.example/x",
            };
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(changedForm(), headers, {
            noOrigin: permission !== "finance",
          }),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    });
  });

  it("畸形请求体（Content-Type: application/json）：400，不写库（#326）", async () => {
    const { route } = await loadRoute();
    const cookie = await generalOperator();

    await withoutConfigWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs('{"priorityMinutes":"15"}', {
            Cookie: cookie,
            "Content-Type": "application/json",
          }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    });
  });
});

describe("/operator/open-phases action：保存", () => {
  it.each([
    ["general", () => createOperator("operator-2", "+64210000005", "general")],
    ["finance", () => createOperator("operator-1", "+64210000004", "finance")],
  ] as const)(
    "%s Operator 保存合法表单：302 回本页，getOpenPhaseConfig 读到新值",
    async (_label, create) => {
      const { route } = await loadRoute();
      const cookie = await create();

      const form = validForm();
      form.set("favoriteMinutes", "45");
      form.set("priorityMinutes", "15");

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(result).toBeInstanceOf(Response);
      expect(result.status).toBe(302);
      expect(result.headers.get("Location")).toBe("/operator/open-phases");
      expect(await state.repo!.getOpenPhaseConfig()).toEqual({
        favoriteMinutes: 45,
        priorityMinutes: 15,
      });
    },
  );

  // 验收标准（loader 现读）：保存后再调一次 loader，读到的是新值——
  // 挡住给 loader 加进程级缓存的回归（多实例部署下其他实例会读到旧值，
  // 见路由模块头注释）。loadRoute 每次都 resetModules（会清掉模块级
  // 缓存，变异时用例就变不红），所以三步必须在同一次 loadRoute 拿到的
  // route 上做，且第一次 loader 读在保存之前。
  it("保存后 loader 现读：Priority Window 从 10 读到 15", async () => {
    const { route } = await loadRoute();
    const cookie = await generalOperator();

    const before = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      config: typeof DEFAULT_OPEN_PHASE_CONFIG;
    };
    expect(before.config.priorityMinutes).toBe(
      DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes,
    );

    const result = (await route.action(
      actionArgs(changedForm(), { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const after = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      config: typeof DEFAULT_OPEN_PHASE_CONFIG;
    };
    expect(after.config.priorityMinutes).toBe(15);
  });
});

describe("/operator/open-phases action：表单校验", () => {
  /** 跑一次保存，返回 400 的 data 结果；前置断言库里仍是默认配置。 */
  async function expectRejected(
    form: FormData,
  ): Promise<{
    errors: Record<string, string | undefined>;
    values: Record<string, string>;
  }> {
    const { route } = await loadRoute();
    const cookie = await generalOperator();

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
    expect(await state.repo!.getOpenPhaseConfig()).toEqual({
      ...DEFAULT_OPEN_PHASE_CONFIG,
    });
    return result.data;
  }

  // 恶意输入每个类别挑一条代表值（穷举矩阵在
  // app/operator/open-phase-form.test.ts）。
  it.each([
    controlChars[0]!,
    slashBackslash[0]!,
    protocolAndAt[0]!,
    nonAsciiLookalikes[0]!,
    emptyAndLong[0]!,
    fullWidthDigits[0]!,
    invisibleAndBidi[0]!,
  ])("$label：400，错误落在字段，两个字段都回填，不写库", async ({ value }) => {
    const form = validForm();
    form.set("priorityMinutes", value);

    const data = await expectRejected(form);

    expect(data.errors.priorityMinutes).toBe("invalid");
    // 另一个字段原样回填默认值。
    expect(data.values.favoriteMinutes).toBe(
      String(DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes),
    );
    expect(data.values.priorityMinutes).toBe(value);
  });

  it("非字符串值（File）：400，错误落在字段，不写库", async () => {
    const form = validForm();
    form.set("favoriteMinutes", new File(["30"], "evil.txt"));

    const data = await expectRejected(form);

    expect(data.errors.favoriteMinutes).toBe("invalid");
  });

  it.each([
    { label: "负数", value: "-1", code: "invalid" },
    { label: "小数", value: "1.5", code: "invalid" },
    { label: "科学计数", value: "1e3", code: "invalid" },
    { label: "首部空白", value: " 10", code: "invalid" },
    { label: "正号", value: "+4", code: "invalid" },
    { label: "越范围 1441", value: "1441", code: "outOfRange" },
  ] as const)("$label $value：400，错误码 $code 落在对应字段，不写库", async ({ value, code }) => {
    const form = validForm();
    form.set("favoriteMinutes", value);

    const data = await expectRejected(form);

    expect(data.errors.favoriteMinutes).toBe(code);
    expect(data.values.favoriteMinutes).toBe(value);
  });
});
// 审计（#3104，ADR 0027）：开放阶段保存成功写一条 openPhase.update，
// 校验失败不写；审计只记对象 id（global），不复制配置数值。
describe("/operator/open-phases action：审计（#3104）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("保存成功：恰好一条 openPhase.update，整条字段与票面一致，不含配置数值", async () => {
    const { route } = await loadRoute();
    const cookie = await generalOperator();

    const result = (await route.action(
      actionArgs(changedForm(), { Cookie: cookie }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-2" });
    expect(rows[0].action).toBe("openPhase.update");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "openPhaseConfig", id: "global" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("校验失败（400）：审计 0 条", async () => {
    const { route } = await loadRoute();
    const cookie = await generalOperator();

    const form = validForm();
    form.set("priorityMinutes", "1441");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });
});

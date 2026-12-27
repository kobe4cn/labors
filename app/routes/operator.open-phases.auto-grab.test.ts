// /operator/open-phases 自动抢单表单（#1896）的 loader / action 契约：
// 同一页、同一 action，按隐藏字段 intent=autoGrab 分流。两种权限的
// Operator 都放行（同原页面，权限列空值 / 脏值也放行）；Worker /
// Requester 403（页面与 .data 请求都挡）、跨站 POST 403 且不写库；
// 合法表单保存后 302 回 ?saved=autoGrab、loader 现读新值并在该参数下
// 返回成功标记；非法输入 400、错误落在对应字段、原样回填、库里不变，
// 且另一张时长表单的配置也不受牵动。表单解析的穷举矩阵在
// app/operator/auto-grab-form.test.ts，这里每个恶意类别挑一条代表值。
// mock 写法与用例照 app/routes/operator.open-phases.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.open-phases";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
} from "../core/ports/open-phase";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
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
  return { route };
}

const PAGE_URL = "http://x/operator/open-phases";
const DATA_URL = "http://x/operator/open-phases.data";
const SAVED_URL = "http://x/operator/open-phases?saved=autoGrab";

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

/** 一份带 intent=autoGrab 的合法表单：默认配置反推（2 / 3 / 60 / 60）。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("intent", "autoGrab");
  form.set(
    "manualGrabMinutes",
    String(DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes),
  );
  form.set("dailyCap", String(DEFAULT_AUTO_GRAB_CONFIG.dailyCap));
  form.set(
    "minIntervalMinutes",
    String(DEFAULT_AUTO_GRAB_CONFIG.minIntervalMinutes),
  );
  form.set("minReliability", String(DEFAULT_AUTO_GRAB_CONFIG.minReliability));
  return form;
}

/** 与默认配置不同的合法表单：拒绝类用例用它，真写了库 withoutAutoGrabWrite
 *  才看得出来。 */
function changedForm(): FormData {
  const form = validForm();
  form.set("dailyCap", "5");
  return form;
}

/** 一份不带 intent 的合法时长表单：验证 intent 分流不串库。 */
function openPhaseForm(): FormData {
  const form = new FormData();
  form.set(
    "favoriteMinutes",
    String(DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes),
  );
  form.set("priorityMinutes", String(DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes));
  return form;
}

/** 自动抢单配置的拒绝路径回归网：跑完一次调用，配置没写。 */
async function withoutAutoGrabWrite(fn: () => Promise<unknown>) {
  const before = await state.repo!.getAutoGrabConfig();
  await fn();
  expect(await state.repo!.getAutoGrabConfig()).toEqual(before);
}

/** 拒绝路径连时长配置也不能写：自动抢单表单只许动自己那张表。 */
async function withoutOpenPhaseWrite(fn: () => Promise<unknown>) {
  const before = await state.repo!.getOpenPhaseConfig();
  await fn();
  expect(await state.repo!.getOpenPhaseConfig()).toEqual(before);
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

describe("loader：权限门禁", () => {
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
  ] as const)(
    "%s Operator：放行，返回默认自动抢单配置 2 / 3 / 60 / 60",
    async (_label, create) => {
      const { route } = await loadRoute();
      const cookie = await create();

      const data = (await route.loader(
        loaderArgs({ Cookie: cookie }),
      )) as {
        autoGrab: typeof DEFAULT_AUTO_GRAB_CONFIG;
        savedAutoGrab: boolean;
      };

      expect(data.autoGrab).toEqual({ ...DEFAULT_AUTO_GRAB_CONFIG });
      // 成功提示只认 ?saved=autoGrab，普通进入不显示。
      expect(data.savedAutoGrab).toBe(false);
    },
  );

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行（同原页面）。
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
      autoGrab: typeof DEFAULT_AUTO_GRAB_CONFIG;
    };

    expect(data.autoGrab).toEqual({ ...DEFAULT_AUTO_GRAB_CONFIG });
  });
});

describe("action：权限门禁", () => {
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

    await withoutAutoGrabWrite(async () => {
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
        : await createOperator("operator-2", "+64210000005", "general");

    await withoutAutoGrabWrite(async () => {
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
});

describe("action：保存", () => {
  it.each([
    ["general", () => createOperator("operator-2", "+64210000005", "general")],
    ["finance", () => createOperator("operator-1", "+64210000004", "finance")],
  ] as const)(
    "%s Operator 保存合法表单：302 回 ?saved=autoGrab，getAutoGrabConfig 读到新值，时长配置不动",
    async (_label, create) => {
      const { route } = await loadRoute();
      const cookie = await create();

      const result = (await route.action(
        actionArgs(changedForm(), { Cookie: cookie }),
      )) as Response;

      expect(result).toBeInstanceOf(Response);
      expect(result.status).toBe(302);
      expect(result.headers.get("Location")).toBe(
        "/operator/open-phases?saved=autoGrab",
      );
      expect(await state.repo!.getAutoGrabConfig()).toEqual({
        ...DEFAULT_AUTO_GRAB_CONFIG,
        dailyCap: 5,
      });
      // intent 分流：自动抢单的保存不许碰时长配置。
      expect(await state.repo!.getOpenPhaseConfig()).toEqual({
        ...DEFAULT_OPEN_PHASE_CONFIG,
      });
    },
  );

  // 验收标准（保存成功提示与新值）：redirect 带 ?saved=autoGrab，loader
  // 在该参数下返回成功标记；不带参数时不显示。
  it("loader 在 ?saved=autoGrab 下返回成功标记，不带参数不返回", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const saved = (await route.loader(
      loaderArgs({ Cookie: cookie }, SAVED_URL),
    )) as { savedAutoGrab: boolean };
    expect(saved.savedAutoGrab).toBe(true);

    const plain = (await route.loader(
      loaderArgs({ Cookie: cookie }, PAGE_URL),
    )) as { savedAutoGrab: boolean };
    expect(plain.savedAutoGrab).toBe(false);
  });

  // 验收标准（loader 现读）：保存后再调一次 loader，读到的是新值——
  // 挡住给 loader 加进程级缓存的回归（多实例部署）。
  it("保存后 loader 现读：dailyCap 从 3 读到 5", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const before = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      autoGrab: typeof DEFAULT_AUTO_GRAB_CONFIG;
    };
    expect(before.autoGrab.dailyCap).toBe(DEFAULT_AUTO_GRAB_CONFIG.dailyCap);

    const result = (await route.action(
      actionArgs(changedForm(), { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const after = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      autoGrab: typeof DEFAULT_AUTO_GRAB_CONFIG;
    };
    expect(after.autoGrab.dailyCap).toBe(5);
  });

  // intent 分流：不带 intent 的时长表单走原逻辑，不许碰自动抢单配置。
  it("不带 intent 的时长表单：仍 302 回本页（无 saved 参数），自动抢单配置不动", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const form = openPhaseForm();
    form.set("priorityMinutes", "15");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/open-phases");
    expect(await state.repo!.getOpenPhaseConfig()).toEqual({
      favoriteMinutes: DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes,
      priorityMinutes: 15,
    });
    expect(await state.repo!.getAutoGrabConfig()).toEqual({
      ...DEFAULT_AUTO_GRAB_CONFIG,
    });
  });
});

describe("action：表单校验", () => {
  /** 跑一次保存，返回 400 的 data 结果；前置断言两张配置都仍是默认值。 */
  async function expectRejected(
    form: FormData,
  ): Promise<{
    intent: string;
    errors: Record<string, string | undefined>;
    values: Record<string, string>;
  }> {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    type Rejected = {
      data: {
        intent: string;
        errors: Record<string, string | undefined>;
        values: Record<string, string>;
      };
      init: ResponseInit;
    };
    // action 包在 withoutOpenPhaseWrite 里：拒绝路径连时长配置也不能写。
    let result!: Rejected;
    await withoutOpenPhaseWrite(async () => {
      result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Rejected;
    });

    expect(result.init.status).toBe(400);
    expect(result.data.intent).toBe("autoGrab");
    expect(await state.repo!.getAutoGrabConfig()).toEqual({
      ...DEFAULT_AUTO_GRAB_CONFIG,
    });
    return result.data;
  }

  // 恶意输入每个类别挑一条代表值（穷举矩阵在
  // app/operator/auto-grab-form.test.ts）。
  it.each([
    { label: controlChars[0]!.label, field: "manualGrabMinutes", value: controlChars[0]!.value },
    { label: nonAsciiLookalikes[0]!.label, field: "dailyCap", value: nonAsciiLookalikes[0]!.value },
    { label: fullWidthDigits[0]!.label, field: "minIntervalMinutes", value: fullWidthDigits[0]!.value },
    { label: emptyAndLong[0]!.label, field: "minReliability", value: emptyAndLong[0]!.value },
  ] as const)("$label（$field）：400，错误落在字段，不写库", async ({ field, value }) => {
    const form = validForm();
    form.set(field, value);

    const data = await expectRejected(form);

    expect(data.errors[field]).toBe("invalid");
    // 出错字段原样回填，其余三个字段回填默认值。
    expect(data.values[field]).toBe(value);
  });

  it.each([
    { label: "负数", field: "minIntervalMinutes", value: "-1", code: "invalid" },
    { label: "小数", field: "manualGrabMinutes", value: "1.5", code: "invalid" },
    { label: "全角数字", field: "dailyCap", value: "３", code: "invalid" },
    { label: "每天上限 0", field: "dailyCap", value: "0", code: "outOfRange" },
    { label: "门槛 101", field: "minReliability", value: "101", code: "outOfRange" },
    { label: "时长 1441", field: "manualGrabMinutes", value: "1441", code: "outOfRange" },
  ] as const)("$label $value（$field）：400，错误码 $code，不写库", async ({ field, value, code }) => {
    const form = validForm();
    form.set(field, value);

    const data = await expectRejected(form);

    expect(data.errors[field]).toBe(code);
    expect(data.values[field]).toBe(value);
  });

  it("非法值原样回填：四个值都带回来（其余字段保留用户输入）", async () => {
    const form = validForm();
    form.set("dailyCap", "0");
    form.set("minReliability", "80");

    const data = await expectRejected(form);

    expect(data.errors.dailyCap).toBe("outOfRange");
    expect(data.values).toEqual({
      manualGrabMinutes: "2",
      dailyCap: "0",
      minIntervalMinutes: "60",
      minReliability: "80",
    });
  });
});

// 审计（#3104，ADR 0027）：自动抢单保存成功写一条 autoGrab.update，
// 校验失败不写；审计只记对象 id（global），不复制配置数值。
describe("/operator/open-phases action（autoGrab）：审计（#3104）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("保存成功：恰好一条 autoGrab.update，整条字段与票面一致，不含配置数值", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const form = validForm();
    form.set("dailyCap", "40");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-2" });
    expect(rows[0].action).toBe("autoGrab.update");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "autoGrabConfig", id: "global" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("校验失败（400）：审计 0 条", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const form = validForm();
    form.set("dailyCap", "-1");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });
});

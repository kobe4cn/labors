// /operator/credential-types 的 loader / action 契约（#493，Credential
// 2/11）：Operator（general / finance 都放行，ADR 0006）按 sortOrder 看到
// 5 个预置 Credential 类型；新增建 active: true、sortOrder 排最后的行；
// 停用 / 启用只改 active 不删行（Worker 申请和 Job 引用类型 id）。未登录
// 302 到登录页、Worker / Requester 403（页面与 .data 请求都挡，#339）、
// 跨站 POST 403 且无副作用（新增与切换两个分支都测）；非法 id / 名称
// 400 落对应字段并回填原值、不建行（id / 名称的恶意输入矩阵从 action 测，
// 纯函数层在 app/core/credential-type.test.ts）；id 重复 400 且不覆盖
// 已有行；伪造 intent 值 400、不存在的 id 404，都不建行。mock 写法照
// app/routes/operator.categories.new.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.credential-types";
import { InMemoryAuditLog } from "../core/audit-log";
import { InMemoryRepository } from "../core/fakes";
import { serializeLangCookie } from "../i18n/lang.server";
import {
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  nonAsciiLookalikes,
  nonStrings,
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
  const route = await import("./operator.credential-types");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/credential-types",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

// body 收宽到 BodyInit：除了表单，还要能发畸形请求体的原始字节（#326）。
function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/operator/credential-types", {
      method: "post",
      body,
      headers: { Origin: "http://x", ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 一份全部合法的新增表单：id + 两种语言的名称（两者都必填）。 */
// 名称两个字段走同一校验，但票面要求 en、zh-CN 都测：每类恶意输入对两个字段各跑一遍。
const NAME_FIELDS = [
  { field: "nameEn", errorKey: "name.en" },
  { field: "nameZh", errorKey: "name.zh-CN" },
] as const;
function forBothNames<T extends { label: string }>(cases: readonly T[]) {
  return cases.flatMap((c) => NAME_FIELDS.map((f) => ({ ...c, ...f })));
}

function newForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set("id", "test-first-aid");
  form.set("nameEn", "First Aid");
  form.set("nameZh", "急救证书");
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/** 切换启用 / 停用的表单（行内隐藏 id + intent 提交按钮）。 */
function toggleForm(id: string, intent: "activate" | "deactivate"): FormData {
  const form = new FormData();
  form.set("id", id);
  form.set("intent", intent);
  return form;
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

/** loader / action 抛出的重定向 / 403 / 404 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** action 的 400 响应（data() 的返回值带 data / init）。 */
type FormErrors = {
  data: {
    errors: Partial<Record<"id" | "name.en" | "name.zh-CN", string>>;
    values: { id: string; nameEn: string; nameZh: string };
  };
  init: ResponseInit;
};

/** 列表里的行数（含预置），用于断言「不建行」。 */
async function typeCount(): Promise<number> {
  return (await state.repo!.listCredentialTypes()).length;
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

describe("/operator/credential-types loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcredential-types", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcredential-types",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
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

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs(
            { Cookie: cookie },
            "http://x/operator/credential-types.data",
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/credential-types loader：列表内容", () => {
  /** loader 下发给组件的行（展示串已在服务端拼好）。 */
  type Row = {
    id: string;
    nameEn: string;
    nameZhCn: string;
    status: string;
    active: boolean;
  };

  async function loadAsOperator(
    operatorPermission: "general" | "finance",
    lang?: "zh-CN",
  ): Promise<Row[]> {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "operator-test",
      phone: "+64210000005",
      role: "operator",
      operatorPermission,
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-test");
    const cookieHeader =
      lang === undefined
        ? cookie
        : `${cookie}; ${await serializeLangCookie(lang)}`;
    const data = (await route.loader(
      loaderArgs({ Cookie: cookieHeader }),
    )) as { rows: Row[] };
    return data.rows;
  }

  it("general Operator：返回 5 个预置类型，按 sortOrder 升序", async () => {
    const rows = await loadAsOperator("general");

    expect(rows.map((row) => row.id)).toEqual([
      "electrician",
      "plumber",
      "gasfitter",
      "police-vetting",
      "public-liability",
    ]);
  });

  it("finance Operator：同样放行（维护 Credential 类型不区分权限）", async () => {
    const rows = await loadAsOperator("finance");

    expect(rows).toHaveLength(5);
  });

  it("每行字段拼好：第一行的中英文名称与状态（en）", async () => {
    const rows = await loadAsOperator("general");
    const electrician = rows[0]!;

    expect(electrician.nameEn).toBe("Licensed Electrician");
    expect(electrician.nameZhCn).toBe("持牌电工");
    expect(electrician.status).toBe("Active");
    expect(electrician.active).toBe(true);
  });

  it("zh-CN 界面：状态显示中文（启用），停用的行显示停用", async () => {
    const electrician = (await state.repo!.getCredentialType("electrician"))!;
    await state.repo!.saveCredentialType({
      ...electrician,
      active: false,
    });

    const rows = await loadAsOperator("general", "zh-CN");

    expect(rows[0]!.status).toBe("已停用");
    expect(rows[0]!.active).toBe(false);
    expect(rows[1]!.status).toBe("启用中");
  });
});

describe("/operator/credential-types action：合法新增", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 提交：302 回本页，新行 active: true、sortOrder 排最后、名称已 trim",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, operatorPermission);
      const before = await state.repo!.listCredentialTypes();
      const maxSortOrder = Math.max(...before.map((c) => c.sortOrder));

      const response = (await route.action(
        actionArgs(
          newForm({ nameEn: "  First Aid  ", nameZh: " 急救证书 " }),
          { Cookie: cookie },
        ),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/operator/credential-types");
      expect(await state.repo!.getCredentialType("test-first-aid")).toEqual({
        id: "test-first-aid",
        names: { en: "First Aid", "zh-CN": "急救证书" },
        active: true,
        sortOrder: maxSortOrder + 1,
      });
    },
  );

  it("中文名本来就不是 ASCII：照常建行（#492 的规则，近形字符不拒名称）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(newForm({ nameEn: "安全師 Sàféty ／ supervisor" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(
      (await state.repo!.getCredentialType("test-first-aid"))!.names.en,
    ).toBe("安全師 Sàféty ／ supervisor");
  });
});

describe("/operator/credential-types action：重复 id", () => {
  it("用已有 id（electrician）提交：400，错误落在 id = duplicate，原行不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const before = await state.repo!.getCredentialType("electrician");

    const result = (await route.action(
      actionArgs(newForm({ id: "electrician" }), { Cookie: cookie }),
    )) as FormErrors;

    expect(result.init.status).toBe(400);
    expect(result.data.errors.id).toBe("duplicate");
    expect(result.data.values.id).toBe("electrician");
    expect(result.data.values.nameEn).toBe("First Aid");
    expect(await state.repo!.getCredentialType("electrician")).toEqual(before);
    // createCredentialType 只插入：总数还是 5。
    expect(await typeCount()).toBe(5);
  });
});

describe("/operator/credential-types action：门禁", () => {
  it("Worker 登录（新增）：403，不建任何行", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(newForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    expect(await state.repo!.getCredentialType("test-first-aid")).toBeUndefined();
  });

  it("Requester 登录（新增）：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(newForm(), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
  });

  it("跨站 POST（新增）：403，且不产生任何副作用（不建行）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(newForm(), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    expect(await state.repo!.getCredentialType("test-first-aid")).toBeUndefined();
  });

  it("Worker / Requester 登录（切换）：同样 403，不改 active", async () => {
    const { route, commitLogin } = await loadRoute();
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

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(toggleForm("electrician", "deactivate"), {
            Cookie: cookie,
          }),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    }
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
  });

  it("跨站 POST（切换）：403，不改 active", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(toggleForm("electrician", "deactivate"), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).rows).toHaveLength(0);
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
  });
});

describe("/operator/credential-types action：非法输入（新增）", () => {
  it.each(controlChars)(
    "id 含控制字符（$label）：400，错误落在 id = invalid，不建行",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(newForm({ id: value }), { Cookie: cookie }),
      )) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors.id).toBe("invalid");
      expect(await typeCount()).toBe(5);
    },
  );

  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "id 是路径 / 协议 / 近形形态（$label）：400，错误落在 id = invalid，不建行",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(newForm({ id: value }), { Cookie: cookie }),
      )) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors.id).toBe("invalid");
      expect(await typeCount()).toBe(5);
    },
  );

  it.each(emptyAndLong)(
    "id 空或超长（$label）：400，错误落在 id = invalid，不建行",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(newForm({ id: value }), { Cookie: cookie }),
      )) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors.id).toBe("invalid");
      expect(result.data.values.id).toBe(value);
      expect(await typeCount()).toBe(5);
    },
  );

  it.each(nonStrings)(
    "id 非字符串（$label，路由层用 File / 重复键模拟）：400，不建行",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const form = newForm();
      if (Array.isArray(value)) {
        // 数组：在 newForm 已有的 id 之外再追加一个，模拟重复键。
        form.append("id", String(value[0]));
      } else {
        form.set("id", new File(["evil"], "evil.txt", { type: "text/plain" }));
      }

      const result = (await route.action(actionArgs(form, { Cookie: cookie }))) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors.id).toBe("invalid");
      expect(await typeCount()).toBe(5);
    },
  );

  it("id 是保留字 new：400，错误落在 id = reserved，不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newForm({ id: "new" }), { Cookie: cookie }),
    )) as FormErrors;

    expect(result.init.status).toBe(400);
    expect(result.data.errors.id).toBe("reserved");
    expect(await typeCount()).toBe(5);
  });

  it.each(forBothNames(controlChars))(
    "名称含控制字符（$field，$label）：400，错误落在对应名称字段，不建行",
    async ({ value, field, errorKey }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      // 不对 LF / CR 的值断言回填原样：multipart 序列化把换行规范成
      // CRLF，路由层拿到的值已和提交时不同（回填断言在 emptyAndLong /
      // 重复 id 里测，那些值不会被传输改写）。
      const result = (await route.action(
        actionArgs(newForm({ [field]: value }), { Cookie: cookie }),
      )) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors[errorKey]).toBe("nameInvalid");
      expect(await typeCount()).toBe(5);
    },
  );

  // 单独代理字符两条不在这里测：UTF-8 传输会把它们换成 U+FFFD，action
  // 根本收不到（validateName 的拒单独代理由 app/core/credential-type.test.ts
  // 在纯函数层覆盖）。
  it.each(
    forBothNames(
      invisibleAndBidi.filter(({ label }) => !label.includes("代理字符")),
    ),
  )("名称含不可见 / bidi 字符（$field，$label）：400，错误落在对应名称字段，不建行", async ({ value, field, errorKey }) => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newForm({ [field]: value }), { Cookie: cookie }),
    )) as FormErrors;

    expect(result.init.status).toBe(400);
    expect(result.data.errors[errorKey]).toBe("nameInvalid");
    expect(await typeCount()).toBe(5);
  });

  it.each(forBothNames(emptyAndLong))(
    "名称空、只有空白或超长（$field，$label）：400，错误落在对应名称字段，回填原值，不建行",
    async ({ value, field, errorKey }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(newForm({ [field]: value }), { Cookie: cookie }),
      )) as FormErrors;

      expect(result.init.status).toBe(400);
      // 空串是 nameRequired、超长是 nameTooLong；「只有空白」的 TAB
      // 会先被 NAME_INVISIBLE 挡成 nameInvalid（#492 的规则顺序）。
      expect(["nameRequired", "nameTooLong", "nameInvalid"]).toContain(
        result.data.errors[errorKey],
      );
      expect(result.data.values[field]).toBe(value);
      expect(await typeCount()).toBe(5);
    },
  );

  it.each(nonStrings)(
    "名称非字符串（$label，路由层用 File / 重复键模拟）：400，不建行",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      const form = newForm();
      if (Array.isArray(value)) {
        // 数组：在 newForm 已有的 nameEn 之外再追加一个，模拟重复键。
        form.append("nameEn", String(value[0]));
      } else {
        form.set(
          "nameEn",
          new File(["evil"], "evil.txt", { type: "text/plain" }),
        );
      }

      const result = (await route.action(actionArgs(form, { Cookie: cookie }))) as FormErrors;

      expect(result.init.status).toBe(400);
      expect(result.data.errors["name.en"]).toBe("nameInvalid");
      expect(await typeCount()).toBe(5);
    },
  );
});

describe("/operator/credential-types action：切换启用 / 停用", () => {
  it("停用：302 回本页，active = false，再启用恢复", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const deactivate = (await route.action(
      actionArgs(toggleForm("electrician", "deactivate"), { Cookie: cookie }),
    )) as Response;
    expect(deactivate.status).toBe(302);
    expect(deactivate.headers.get("Location")).toBe(
      "/operator/credential-types",
    );
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(false);
    // 刷新（loader）后仍是停用：列表里该行 status 取自库。
    const rowsAfterDeactivate = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: { id: string; active: boolean }[] };
    expect(
      rowsAfterDeactivate.rows.find((row) => row.id === "electrician")!.active,
    ).toBe(false);

    const activate = (await route.action(
      actionArgs(toggleForm("electrician", "activate"), { Cookie: cookie }),
    )) as Response;
    expect(activate.status).toBe(302);
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
  });

  it("不存在的 id：404，且不建行（saveCredentialType 是 upsert）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(toggleForm("no-such-type", "deactivate"), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await state.repo!.getCredentialType("no-such-type")).toBeUndefined();
    expect(await typeCount()).toBe(5);
  });

  it("伪造 intent 值：400，不改 active、不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const form = new FormData();
    form.set("id", "electrician");
    form.set("intent", "delete");

    const result = (await route.action(actionArgs(form, { Cookie: cookie }))) as {
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
    expect(await typeCount()).toBe(5);
  });

  it("重复的 intent 键（deactivate + delete）：400，不改 active", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const form = new FormData();
    form.set("id", "electrician");
    form.append("intent", "deactivate");
    form.append("intent", "activate");

    const result = (await route.action(actionArgs(form, { Cookie: cookie }))) as {
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
  });

  it("intent 表单的 id 是 File / 重复键：400，不改 active", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const form = new FormData();
    form.append("id", "electrician");
    form.append("id", "plumber");
    form.set("intent", "deactivate");

    const result = (await route.action(actionArgs(form, { Cookie: cookie }))) as {
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(
      (await state.repo!.getCredentialType("electrician"))!.active,
    ).toBe(true);
    expect(
      (await state.repo!.getCredentialType("plumber"))!.active,
    ).toBe(true);
  });
});

describe("/operator/credential-types action：畸形请求体（#326）", () => {
  it("Content-Type: application/json：400（不是 500），不建行", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs('{"id":"test-first-aid"}', {
          Cookie: cookie,
          "Content-Type": "application/json",
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    expect(
      await state.repo!.getCredentialType("test-first-aid"),
    ).toBeUndefined();
  });
});

// 审计（#3104，ADR 0027）：成功与写库同一事务（内存实现只保留成功后
// 追加的顺序语义）；审计只记对象 id，不复制配置数值。
describe("/operator/credential-types action：审计（#3104）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  it("新增成功：恰好一条 credentialType.create，整条字段与票面一致，不含配置数值", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(newForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].action).toBe("credentialType.create");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({
      type: "credentialType",
      id: "test-first-aid",
    });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("停用成功：恰好一条 credentialType.update，object 是该类型 id", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(toggleForm("electrician", "deactivate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(rows[0].action).toBe("credentialType.update");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "credentialType", id: "electrician" });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("启用成功：同样记 credentialType.update 一条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(toggleForm("plumber", "activate"), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("credentialType.update");
    expect(rows[0].object).toEqual({ type: "credentialType", id: "plumber" });
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-test" });
  });

  it("校验失败（400）：审计 0 条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newForm({ nameEn: "" }), { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });

  it("重复 id：400，不写审计（已有行没动，不算配置变更）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(newForm({ id: "electrician" }), { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });

  it("切换不存在的 id（404）：审计 0 条", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(toggleForm("no-such-type", "deactivate"), {
          Cookie: cookie,
        }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(await auditRows()).toHaveLength(0);
  });
});

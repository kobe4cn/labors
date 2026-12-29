// /requester/organizations/new（注册 Organization，#2178，#1478 拆 2/7）：
// 1. 门禁：页面与 .data 请求未登录 302 到 /login，Worker、Operator
//    （finance / general / 空权限 / 脏权限）403；action 同样挡（未登录
//    302、其他角色 403、跨站 POST 403），都不建组织。
// 2. 合法提交：302 回列表页，建出 Organization、本人成为管理员（core 单
//    事务写组织与 admin 成员，#247），列表 loader 出现这家组织（角色是
//    管理员）；GST 号可空（键缺失 / 空串都不带 gstNumber）；名称两端空白
//    按 core 规则 trim 存库；斜杠等标点是名称的合法字符（core 的名称
//    校验只拒控制字符 / 空白 / 不可见字符，见 malicious-inputs.test.ts 的
//    isValidOrganizationName describe），各留一条正例锁住。
// 3. 非法输入照 app/test/malicious-inputs.ts 的类别逐字段测：400、对应
//    字段错误、不建组织。表单值只可能是字符串、File 或缺失——File 与
//    重复键（「数组」类的 HTTP 形态）单独测，其余非字符串进 FormData 前
//    会被强转成字符串（"42"、"[object Object]" 等），已被字符串类覆盖
//    （同 operator.categories.$categoryId 的说明）。name 的斜杠 / 全角是
//    合法字符，只测拒得掉的四类；NZBN / GST 号全类别都拒。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { OperatorPermission } from "../core/ports";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
} from "../test/malicious-inputs";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteMarketplaceModule,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";
import type { Route } from "./+types/requester.organizations.new";

import { commitLogin } from "../auth/session.server";
import * as listRoute from "./requester.organizations";
import * as route from "./requester.organizations.new";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

const NEW_PATH = "http://x/requester/organizations/new";
const LEGAL_NZBN = "9429035681278";

function loaderArgs(
  headers: Record<string, string> = {},
  options: { dataRequest?: boolean } = {},
): Route.LoaderArgs {
  const suffix = options.dataRequest ? ".data" : "";
  return {
    request: new Request(`${NEW_PATH}${suffix}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

function actionArgs(
  body: FormData,
  options: {
    cookie?: string;
    /** null 表示不带 Origin（「拿不到同源证据」的用例）；默认同站 http://x。 */
    origin?: string | null;
    referer?: string;
  } = {},
): Route.ActionArgs {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers.Cookie = options.cookie;
  }
  if (options.origin !== null) {
    headers.Origin = options.origin ?? "http://x";
  }
  if (options.referer !== undefined) {
    headers.Referer = options.referer;
  }
  return {
    request: new Request(NEW_PATH, { method: "POST", body, headers }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

async function cookieFor(userId: string): Promise<string> {
  return commitLogin(new Request("http://x/"), userId);
}

/** requester-1 是没加入任何 Organization 的 Requester；worker 与 Operator（finance / general）各一。 */
async function seedActors() {
  const repo = workerRouteState.repo!;
  await seedWorkerRouteUsers(repo);
  if (!(await repo.getUser("operator-2"))) {
    await repo.createUser({
      id: "operator-2",
      phone: "+64210000005",
      role: "operator",
      operatorPermission: "general",
    });
  }
}

/**
 * 注册表单：值按表单的 HTTP 形态传——字符串、File、数组（每个元素
 * append 一次，构造重复键表单，nonStrings 的「数组」类）、undefined
 *（键缺失，gstNumber 可空的合法形态）。
 */
function registerForm(
  fields: Partial<
    Record<"name" | "nzbn" | "gstNumber", string | File | (string | File)[]>
  > = {},
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    for (const v of Array.isArray(value) ? value : [value]) {
      form.append(key, v);
    }
  }
  return form;
}

/** 合法提交的最小表单：名称 + NZBN，不带 GST 号。 */
function legalForm(): FormData {
  return registerForm({ name: "Test Org Ltd", nzbn: LEGAL_NZBN });
}

/**
 * 逐条非法输入的公共断言：400、目标字段错误码 invalid、core 的唯一建
 * 组织入口（createOrganizationWithAdmin，#247）没被调用、本人成员关系
 *（组织数）不变。
 */
async function expectRejected(
  fields: Parameters<typeof registerForm>[0],
  expectedField: "name" | "nzbn" | "gstNumber",
): Promise<void> {
  const repo = workerRouteState.repo!;
  await seedActors();
  const cookie = await cookieFor("requester-1");
  const before = await repo.listOrganizationMembershipsForUser("requester-1");
  const create = vi.spyOn(repo, "createOrganizationWithAdmin");
  try {
    const result = (await route.action(
      actionArgs(registerForm(fields), { cookie }),
    )) as {
      init?: ResponseInit;
      data?: { errors?: Record<string, string | undefined> };
    };
    expect(result.init?.status, JSON.stringify(fields)).toBe(400);
    expect(
      result.data?.errors?.[expectedField],
      `expected errors.${expectedField}, got ${JSON.stringify(result.data?.errors)}`,
    ).toBe("invalid");
    expect(create).not.toHaveBeenCalled();
    expect(await repo.listOrganizationMembershipsForUser("requester-1")).toEqual(
      before,
    );
  } finally {
    create.mockRestore();
  }
}

describe("/requester/organizations/new loader：门禁", () => {
  it.each([
    { label: "页面请求", dataRequest: false },
    { label: ".data 请求", dataRequest: true },
  ])("未登录（$label）：302 到 /login，带回跳地址", async ({ dataRequest }) => {
    await seedActors();
    const caught = await catchThrown(() =>
      route.loader(loaderArgs({}, { dataRequest })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/organizations/new"),
    );
  });

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label：页面请求与 .data 请求都是 403", async ({ userId }) => {
    await seedActors();
    const cookie = await cookieFor(userId);

    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, { dataRequest })),
      );
      expect(
        (caught as { init?: ResponseInit }).init?.status,
        `${userId} dataRequest=${String(dataRequest)}`,
      ).toBe(403);
    }
  });

  it("Operator 权限列为空值或脏值（大小写 / 空格 / 未知值）：页面与 .data 请求均为 403", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    await repo.createUser({
      id: "op-empty",
      phone: "+64210000021",
      role: "operator",
    });
    const emptyCookie = await cookieFor("op-empty");
    for (const dataRequest of [false, true]) {
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: emptyCookie }, { dataRequest })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    const baseOp = (await repo.getUser("operator-1"))!;
    const opCookie = await cookieFor("operator-1");
    for (const dirty of ["FINANCE", " finance ", "superadmin"]) {
      const spy = vi.spyOn(repo, "getUser").mockResolvedValue({
        ...baseOp,
        operatorPermission: dirty as OperatorPermission,
      });
      try {
        for (const dataRequest of [false, true]) {
          const caught = await catchThrown(() =>
            route.loader(loaderArgs({ Cookie: opCookie }, { dataRequest })),
          );
          expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });
});

describe("/requester/organizations/new action：门禁与同源", () => {
  it("未登录 POST：302 到 /login，不建组织", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const create = vi.spyOn(repo, "createOrganizationWithAdmin");
    try {
      const caught = await catchThrown(() =>
        route.action(actionArgs(legalForm())),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it.each([
    { label: "Worker", userId: "worker-1" },
    { label: "Operator（finance）", userId: "operator-1" },
    { label: "Operator（general）", userId: "operator-2" },
  ])("$label POST：403（throw 交给错误页），不建组织", async ({ userId }) => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor(userId);
    const create = vi.spyOn(repo, "createOrganizationWithAdmin");
    try {
      const caught = await catchThrown(() =>
        route.action(actionArgs(legalForm(), { cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it.each([
    { label: "跨站 Origin", options: { origin: "https://evil.com" } },
    { label: "Origin: null（解析不了）", options: { origin: "null" } },
    {
      label: "无 Origin、外站 Referer",
      options: { origin: null, referer: "https://evil.com/form" },
    },
    {
      label: "无 Origin、无 Referer、无 Sec-Fetch-Site",
      options: { origin: null },
    },
  ])("$label 的 POST：403，不建组织（先挡来源再动库）", async ({ options }) => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");
    const create = vi.spyOn(repo, "createOrganizationWithAdmin");
    try {
      const caught = await catchThrown(() =>
        route.action(actionArgs(legalForm(), { cookie, ...options })),
      );
      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });
});

describe("/requester/organizations/new action：合法提交", () => {
  it("合法名称与 NZBN：302 回列表，建出组织、本人是管理员，列表 loader 出现该组织（管理员）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");

    const response = (await route.action(
      actionArgs(legalForm(), { cookie }),
    )) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/requester/organizations");

    // 库里：组织带名称与 NZBN、不带 GST；本人成员行是 admin（core 单事务写，#247）。
    const memberships = await repo.listOrganizationMembershipsForUser(
      "requester-1",
    );
    expect(memberships).toHaveLength(1);
    expect(memberships[0].member.role).toBe("admin");
    const org = await repo.getOrganization(memberships[0].organization.id);
    expect(org?.name).toBe("Test Org Ltd");
    expect(org?.nzbn).toBe(LEGAL_NZBN);
    expect(org?.gstNumber).toBeUndefined();

    // AC：跳回 /requester/organizations 后，列表里出现这家组织，角色是管理员。
    const list = await listRoute.loader({
      request: new Request("http://x/requester/organizations", {
        headers: { Cookie: cookie },
      }),
      params: {},
      context: {},
    } as Parameters<typeof listRoute.loader>[0]);
    expect(list).toEqual({
      lang: "en",
      organizations: [
        { orgId: org!.id, name: "Test Org Ltd", role: "admin" },
      ],
    });
  });

  it.each([
    {
      label: "9 位 GST",
      gstNumber: "123456789",
      stored: "123456789" as string | undefined,
    },
    {
      label: "8 位 GST",
      gstNumber: "12345678",
      stored: "12345678" as string | undefined,
    },
    {
      // 可空：空串与没填同义（AC），不带 gstNumber 建组织。
      label: "空串 GST（视为未填）",
      gstNumber: "",
      stored: undefined,
    },
    {
      label: "缺 gstNumber 键",
      gstNumber: undefined,
      stored: undefined,
    },
  ])("$label：302 建组织，gstNumber 为 $stored", async ({ gstNumber, stored }) => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");

    const response = (await route.action(
      actionArgs(
        registerForm({
          name: "Test Org Ltd",
          nzbn: LEGAL_NZBN,
          ...(gstNumber === undefined ? {} : { gstNumber }),
        }),
        { cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);

    const memberships = await repo.listOrganizationMembershipsForUser(
      "requester-1",
    );
    expect(memberships).toHaveLength(1);
    const org = await repo.getOrganization(memberships[0].organization.id);
    expect(org?.gstNumber).toBe(stored);
  });

  it("名称两端空白：按 core 同一规则 trim 存库", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");

    const response = (await route.action(
      actionArgs(
        registerForm({ name: "  Harbour Trades Ltd\t", nzbn: LEGAL_NZBN }),
        { cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);

    const memberships = await repo.listOrganizationMembershipsForUser(
      "requester-1",
    );
    const org = await repo.getOrganization(memberships[0].organization.id);
    expect(org?.name).toBe("Harbour Trades Ltd");
  });

  it("名称含斜杠与全角数字：合法放行（名称只拒控制字符 / 空白 / 不可见字符）", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");

    const response = (await route.action(
      actionArgs(registerForm({ name: "A/B ／ C １２ Ltd", nzbn: LEGAL_NZBN }), {
        cookie,
      }),
    )) as Response;
    expect(response.status).toBe(302);

    const memberships = await repo.listOrganizationMembershipsForUser(
      "requester-1",
    );
    const org = await repo.getOrganization(memberships[0].organization.id);
    expect(org?.name).toBe("A/B ／ C １２ Ltd");
  });
});

describe("/requester/organizations/new action：NZBN 已被注册（#3300）", () => {
  it("另一家已用同一 NZBN 注册：409，errors.nzbn === \"taken\"，回显输入，不建第二个组织", async () => {
    await seedActors();
    const repo = workerRouteState.repo!;
    const cookie = await cookieFor("requester-1");
    // 先到者：另一个 Requester 已用这个 NZBN 建了组织（并发下先提交的
    // 那家；约束是唯一判定点，这里直接造「已存在」的状态）。
    const first = await repo.createUser({
      id: "requester-2",
      phone: "+64210000021",
      role: "requester",
    });
    const existing = await repo.createOrganizationWithAdmin(
      {
        name: "First Mover Ltd",
        nzbn: LEGAL_NZBN,
        createdAt: new Date("2026-01-05T08:00:00Z"),
      },
      first.id,
    );

    const result = (await route.action(
      actionArgs(
        registerForm({
          name: "Second Mover Ltd",
          nzbn: LEGAL_NZBN,
          gstNumber: "12345678",
        }),
        { cookie },
      ),
    )) as {
      init?: ResponseInit;
      data?: {
        errors?: Record<string, string | undefined>;
        values?: Record<string, string>;
      };
    };
    // 409 + 字段错误，留在注册页改一改再提交，不是 500。
    expect(result.init?.status).toBe(409);
    expect(result.data?.errors?.nzbn).toBe("taken");
    expect(result.data?.errors?.name).toBeUndefined();
    expect(result.data?.errors?.gstNumber).toBeUndefined();
    // 原输入回显（含 GST 号），不丢用户填的内容。
    expect(result.data?.values).toEqual({
      name: "Second Mover Ltd",
      nzbn: LEGAL_NZBN,
      gstNumber: "12345678",
    });

    // 不建第二个组织：库还是先到的那一家，requester-1 没有成员行、
    // 先到者的组织与成员行原样不动。
    expect(await repo.getOrganization(existing.id)).toEqual({
      id: existing.id,
      name: "First Mover Ltd",
      nzbn: LEGAL_NZBN,
      createdAt: new Date("2026-01-05T08:00:00Z"),
    });
    expect(await repo.listOrganizationMembershipsForUser("requester-1")).toEqual(
      [],
    );
    const firstSide = await repo.listOrganizationsForUser("requester-2");
    expect(firstSide).toHaveLength(1);
    expect(firstSide[0].id).toBe(existing.id);
  });
});

describe("/requester/organizations/new action：name 非法输入", () => {
  // 名称是展示型自由文本：core 的校验拒控制字符 / 空白 / 不可见字符
  //（malicious-inputs.test.ts 的 isValidOrganizationName 同口径）；斜杠、
  // 协议形式、非 ASCII 近形字符是合法字符，正例见上面「合法提交」。
  it.each(controlChars)("$label：400 errors.name，不建组织", async ({ value }) => {
    await expectRejected({ name: value, nzbn: LEGAL_NZBN }, "name");
  });

  it.each(emptyAndLong)("$label：400 errors.name，不建组织", async ({ value }) => {
    await expectRejected({ name: value, nzbn: LEGAL_NZBN }, "name");
  });

  // 单独代理字符到不了 action：FormData 按 USVString 把它替换成 U+FFFD
  //（与 PostgreSQL 的静默替换同效，见 malicious-inputs.ts 的
  // invisibleAndBidi 注释）；校验函数对真·单独代理的拒绝由
  // malicious-inputs.test.ts 的 isValidOrganizationName 锁住。
  it.each(invisibleAndBidi.filter(({ label }) => !label.includes("代理")))(
    "$label：400 errors.name，不建组织",
    async ({ value }) => {
      await expectRejected({ name: value, nzbn: LEGAL_NZBN }, "name");
    },
  );

  it.each(invisibleFormatting)(
    "$label：400 errors.name，不建组织",
    async ({ value }) => {
      await expectRejected({ name: value, nzbn: LEGAL_NZBN }, "name");
    },
  );

  // 表单里的非字符串对应物：File 值、重复键（含「同一个合法值两遍」——
  // 只取第一个会被静默放过）、键缺失；数字 / 对象等进 FormData 前被强转
  // 成字符串，已被上面的字符串类覆盖。
  it.each<[string, string | File | (string | File)[] | undefined]>([
    ["File 值", new File(["evil"], "name.txt")],
    ["重复键（两个合法值）", ["Acme Ltd", "Evil Ltd"]],
    ["重复键（同一个合法值两遍）", ["Acme Ltd", "Acme Ltd"]],
    ["键缺失", undefined],
  ])("%s：400 errors.name，不建组织", async (_label, value) => {
    await expectRejected(
      { name: value as string | File | (string | File)[], nzbn: LEGAL_NZBN },
      "name",
    );
  });
});

describe("/requester/organizations/new action：nzbn 非法输入", () => {
  // NZBN 只认 13 位 ASCII 数字：全类别（含全角数字、不可见字符）一律拒。
  it.each(allMaliciousStrings)("$label：400 errors.nzbn，不建组织", async ({ value }) => {
    await expectRejected({ name: "Test Org Ltd", nzbn: value }, "nzbn");
  });

  it.each(fullWidthDigits)("$label：400 errors.nzbn，不建组织", async ({ value }) => {
    await expectRejected({ name: "Test Org Ltd", nzbn: value }, "nzbn");
  });

  it.each(invisibleAndBidi)("$label：400 errors.nzbn，不建组织", async ({ value }) => {
    await expectRejected({ name: "Test Org Ltd", nzbn: value }, "nzbn");
  });

  it.each(invisibleFormatting)(
    "$label：400 errors.nzbn，不建组织",
    async ({ value }) => {
      await expectRejected({ name: "Test Org Ltd", nzbn: value }, "nzbn");
    },
  );

  it.each<[string, string | File | (string | File)[] | undefined]>([
    ["File 值", new File(["evil"], "nzbn.txt")],
    ["重复键（两个合法值）", [LEGAL_NZBN, "1234567890123"]],
    ["重复键（同一个合法值两遍）", [LEGAL_NZBN, LEGAL_NZBN]],
    ["键缺失", undefined],
  ])("%s：400 errors.nzbn，不建组织", async (_label, value) => {
    await expectRejected(
      { name: "Test Org Ltd", nzbn: value as string | File | (string | File)[] },
      "nzbn",
    );
  });
});

describe("/requester/organizations/new action：gstNumber 非法输入", () => {
  // GST 号可空：空串是合法的（合法提交里已有用例），其余全类别都拒。
  it.each(allMaliciousStrings.filter(({ value }) => value !== ""))(
    "$label：400 errors.gstNumber，不建组织",
    async ({ value }) => {
      await expectRejected(
        { name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: value },
        "gstNumber",
      );
    },
  );

  it.each(fullWidthDigits)("$label：400 errors.gstNumber，不建组织", async ({ value }) => {
    await expectRejected(
      { name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: value },
      "gstNumber",
    );
  });

  it.each(invisibleAndBidi)("$label：400 errors.gstNumber，不建组织", async ({ value }) => {
    await expectRejected(
      { name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: value },
      "gstNumber",
    );
  });

  it.each(invisibleFormatting)(
    "$label：400 errors.gstNumber，不建组织",
    async ({ value }) => {
      await expectRejected(
        { name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: value },
        "gstNumber",
      );
    },
  );

  it.each<[string, string | File | (string | File)[]]>([
    ["File 值", new File(["evil"], "gst.txt")],
    ["重复键（两个合法值）", ["123456789", "12345678"]],
    ["重复键（同一个合法值两遍）", ["123456789", "123456789"]],
  ])("%s：400 errors.gstNumber，不建组织", async (_label, value) => {
    await expectRejected(
      {
        name: "Test Org Ltd",
        nzbn: LEGAL_NZBN,
        gstNumber: value as string | File | (string | File)[],
      },
      "gstNumber",
    );
  });
});

describe("/requester/organizations/new action：多字段同时非法", () => {
  it("三个字段都非法：400 且每个字段各有一条错误，不建组织", async () => {
    await expectRejected(
      { name: "", nzbn: "abc", gstNumber: "12" },
      "name",
    );
    await expectRejected(
      { name: "", nzbn: "abc", gstNumber: "12" },
      "nzbn",
    );
    await expectRejected(
      { name: "", nzbn: "abc", gstNumber: "12" },
      "gstNumber",
    );
  });

  it("只有 gstNumber 非法：400 只落 gstNumber，name / nzbn 不报错", async () => {
    const repo = workerRouteState.repo!;
    await seedActors();
    const cookie = await cookieFor("requester-1");
    const result = (await route.action(
      actionArgs(
        registerForm({ name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: "abc" }),
        { cookie },
      ),
    )) as { init?: ResponseInit; data?: { errors: Record<string, string | undefined> } };
    expect(result.init?.status).toBe(400);
    expect(result.data?.errors).toEqual({ gstNumber: "invalid" });
    expect(await repo.listOrganizationMembershipsForUser("requester-1")).toEqual([]);
  });
});

describe("/requester/organizations/new 页面渲染", () => {
  type LoaderData = Awaited<ReturnType<typeof route.loader>>;

  function renderPage(
    hydration: LoaderData,
    actionData?: unknown,
  ): string {
    const Stub = createRoutesStub([
      {
        id: "page",
        path: "/requester/organizations/new",
        Component: route.default as ComponentType,
      },
    ]);
    return renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: ["/requester/organizations/new"],
        hydrationData: {
          loaderData: { page: hydration },
          ...(actionData === undefined ? {} : { actionData: { page: actionData } }),
        },
      }),
    );
  }

  it("首次进入（zh-CN / en）：三个字段的空表单与注册按钮，没有错误提示", () => {
    for (const [lang, label, submit] of [
      ["zh-CN", "企业名称", "注册"],
      ["en", "Organization name", "Register"],
    ] as const) {
      const html = renderPage({ lang });
      expect(html).toContain(`name="name"`);
      expect(html).toContain(`name="nzbn"`);
      expect(html).toContain(`name="gstNumber"`);
      expect(html).toContain(label);
      // 空表单：没有 aria-invalid，也没有错误段落（先断言 0 个再谈别处）。
      expect(html.match(/aria-invalid="true"/g)).toBeNull();
      expect(html.match(/aria-live="polite"/g)).toBeNull();
      expect(html).toContain(submit);
    }
  });

  it.each([
    {
      lang: "zh-CN" as const,
      error: "请输入合法的企业名称",
      nzbnError: "NZBN 必须是 13 位数字",
    },
    {
      lang: "en" as const,
      error: "Enter a valid organization name",
      nzbnError: "NZBN must be 13 digits",
    },
  ])(
    "$lang：400 的字段错误在对应字段下显示（恰好一条），原输入回显",
    ({ lang, error, nzbnError }) => {
      const actionData = {
        errors: { name: "invalid", nzbn: "invalid" },
        values: { name: "Bad Name", nzbn: "abc", gstNumber: "" },
      };
      const html = renderPage({ lang }, actionData);

      // 每条错误按元素断言（aria-live 的 <p>，恰好两条：name 与 nzbn）。
      const errorParagraphs = html.match(/<p[^>]*aria-live="polite"[^>]*>.*?<\/p>/g) ?? [];
      expect(errorParagraphs).toHaveLength(2);
      expect(errorParagraphs.join("\n")).toContain(error);
      expect(errorParagraphs.join("\n")).toContain(nzbnError);
      // 有错的两个控件 aria-invalid，gstNumber 没有。
      expect(html.match(/aria-invalid="true"/g)).toHaveLength(2);
      // 原输入回显（空串与没填同义，gstNumber 回显为空）。
      expect(html).toContain('value="Bad Name"');
      expect(html).toContain('value="abc"');
    },
  );

  it("gstNumber 的错误按元素显示，与 name 的错误区分开", () => {
    const html = renderPage(
      { lang: "en" },
      {
        errors: { gstNumber: "invalid" },
        values: { name: "Test Org Ltd", nzbn: LEGAL_NZBN, gstNumber: "abc" },
      },
    );
    const errorParagraphs =
      html.match(/<p[^>]*aria-live="polite"[^>]*>.*?<\/p>/g) ?? [];
    expect(errorParagraphs).toHaveLength(1);
    expect(errorParagraphs[0]).toContain("GST number must be 8 or 9 digits");
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it.each([
    { lang: "zh-CN" as const, taken: "该 NZBN 已被注册" },
    { lang: "en" as const, taken: "This NZBN is already registered" },
  ])(
    "$lang：nzbn taken 的错误按元素显示「NZBN 已被注册」，不是格式提示",
    ({ lang, taken }) => {
      const html = renderPage(
        { lang },
        {
          errors: { nzbn: "taken" },
          values: { name: "Second Mover Ltd", nzbn: LEGAL_NZBN, gstNumber: "" },
        },
      );
      // 恰好一条错误段落，且是「已被注册」的文案（段落唯一 + 文案精确
      // 匹配，格式提示「13 位数字」不可能同时在显示）。
      const errorParagraphs =
        html.match(/<p[^>]*aria-live="polite"[^>]*>.*?<\/p>/g) ?? [];
      expect(errorParagraphs).toHaveLength(1);
      expect(errorParagraphs[0]).toContain(taken);
      // 原输入回显在 nzbn 控件上。
      expect(html).toContain(`value="${LEGAL_NZBN}"`);
    },
  );
});

describe("/requester/organizations/new meta", () => {
  it("标题随语言切换，缺省回落 en", () => {
    const title = (lang: unknown) =>
      (
        route.meta({
          loaderData: lang === undefined ? undefined : { lang },
        } as never) as {
          title?: string;
        }[]
      )[0]?.title;
    expect(title("zh-CN")).toBe("注册企业 · Worko");
    expect(title("en")).toBe("Register an Organization · Worko");
    expect(title(undefined)).toBe("Register an Organization · Worko");
  });
});

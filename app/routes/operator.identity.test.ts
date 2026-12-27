// /operator/identity 的 loader / action 契约（#2517 / #2593，身份核验
// 5b、5c/14）：Operator（general / finance 都放行，ADR 0006；权限列空值 /
// 脏值按 general 处理、同样放行）看到待审核队列（seq 升序），每行带证件照
// 与自拍的 /photos URL，绝不下发 legalNameEnc / idNumberEnc。驳回必须带
// 理由：缺失 / 空白 400 reasonMissing、控制字符 invalidCharacters、超长
// reasonTooLong，记录留在队列且无通知；驳回成功后 Worker 恰好收到一条
// verified: false 的通知。通过必须填晚于今天（NZ）的有效期、法定姓名与
// 证件号码：任一缺失 / 非法 400 且按字段报错（只回显有效期），成功后两列
// 存用 workerId 作 AAD 的密文、有效期按 Operator 改过的值保存，Worker
// 恰好收到一条 verified: true 的通知。已审过 / 不存在的 id 都是 409
// notPending。未登录 302、Worker / Requester 403（页面与 .data 请求都挡，
// #339）、跨站 POST 403 且无副作用。理由 / 姓名 / 证件号的恶意输入矩阵在
// app/core/identity-review.test.ts（纯函数层）。mock 写法照
// operator.credentials.test.ts。
// 16a（#2662）：照片 object-contain 完整显示、外包 /photos/:ref 原图链接；
// 有效期展示按界面语言本地化（日期控件仍是原始 YYYY-MM-DD）；审核成功后
// redirect 带 ?done=，loader 白名单解析，页面按 role="status" 提示。
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/operator.identity";
import { InMemoryAuditLog } from "../core/audit-log";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import {
  MAX_IDENTITY_TEXT_LENGTH,
  MAX_VISA_NUMBER_LENGTH,
} from "../core/identity-review";
import type {
  PassportCountry,
  WorkRightsType,
} from "../core/identity-verification";
import {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  decryptSensitiveText,
} from "../worker/bank-account-crypto.server";
import { FakeNotifier, InMemoryRepository } from "../core/fakes";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import { countingProxy } from "../test/counting-proxy";
import { descriptionByLabel } from "../test/markup";
import { serializeLangCookie } from "../i18n/lang.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  notifier: undefined as FakeNotifier | undefined,
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// 站内通知渠道与核验 store 也 mock 掉：不 mock 会经 marketplace.server
// 加载 Postgres 与 AWS 短信配置（写法照 app/test/worker-routes.ts 的
// getServerNotifier 与 getServerIdentityVerificationStore）。
vi.mock("../core/marketplace.server", async () => {
  const { FakeNotifier } = await import("../core/fakes");
  const { InMemoryIdentityVerificationStore } = await import(
    "../core/identity-verification"
  );
  return {
    getServerNotifier: () => (state.notifier ??= new FakeNotifier()),
    getServerIdentityVerificationStore: () =>
      (state.identityStore ??= new InMemoryIdentityVerificationStore()),
  };
});

// 审计换成内存实现（#3100）：不 mock 会经 audit-log.server 连真实库。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({ now: () => new Date() })),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.identity");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/identity",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

function actionArgs(
  body: BodyInit | FormData,
  headers: Record<string, string> = {},
  // POST 也有 .data 形式（#339）：门禁对两种 URL 都要挡。
  url = PAGE_URL,
): Route.ActionArgs {
  return {
    request: new Request(url, {
      method: "post",
      body: body as BodyInit,
      headers: { Origin: "http://x", ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

const PAGE_URL = "http://x/operator/identity";
const DATA_URL = "http://x/operator/identity.data";

/** 一条 pending 核验记录（photo ref 用 UUID 形状，对齐 PG 的 ref 校验）。 */
function submission(
  overrides: Partial<{
    id: string;
    workerId: string;
    documentType: "nz_driver_licence" | "passport";
    expiresOn: string;
    submittedAt: Date;
    workRightsType: WorkRightsType;
    passportCountry: PassportCountry;
    workRightsProofRef: string;
  }> = {},
) {
  return {
    id: overrides.id ?? "idv-1",
    workerId: overrides.workerId ?? "worker-1",
    documentType: overrides.documentType ?? "nz_driver_licence",
    expiresOn: overrides.expiresOn ?? "2030-01-01",
    idPhotoRef: randomUUID(),
    selfieRef: randomUUID(),
    ...(overrides.workRightsType === undefined
      ? {}
      : { workRightsType: overrides.workRightsType }),
    ...(overrides.passportCountry === undefined
      ? {}
      : { passportCountry: overrides.passportCountry }),
    ...(overrides.workRightsProofRef === undefined
      ? {}
      : { workRightsProofRef: overrides.workRightsProofRef }),
    submittedAt: overrides.submittedAt ?? new Date("2026-12-20T05:00:00Z"),
  };
}

/** 建齐 worker-1 / worker-2 与一条 pending 核验（重复调用不重复建用户，需要时造 worker-3 等其他 Worker）。 */
const WORKER_PHONE: Record<string, string> = {
  "worker-1": "+64210000002",
  "worker-2": "+64210000003",
  "worker-3": "+64210000006",
  "worker-4": "+64210000007",
  "worker-5": "+64210000008",
};

async function ensureWorker(id: string) {
  const phone = WORKER_PHONE[id];
  if (phone === undefined) {
    throw new Error(`seedPending: no phone for ${id}`);
  }
  if ((await state.repo!.getUser(id)) === undefined) {
    await state.repo!.createUser({ id, phone, role: "worker" });
  }
}

async function seedPending(
  overrides: Partial<{
    id: string;
    workerId: string;
    documentType: "nz_driver_licence" | "passport";
    expiresOn: string;
    submittedAt: Date;
    workRightsType: WorkRightsType;
    passportCountry: PassportCountry;
    workRightsProofRef: string;
  }> = {},
) {
  await ensureWorker("worker-1");
  await ensureWorker("worker-2");
  const workerId = overrides.workerId ?? "worker-1";
  if (workerId !== "worker-1" && workerId !== "worker-2") {
    await ensureWorker(workerId);
  }
  const result = await state.identityStore!.submit(submission(overrides));
  if (!result.ok) throw new Error("seed failed");
  return result.record;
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

/** loader / action 抛出的重定向 / 403 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** worker-1 的记录（唯一一条），断言「记录不变」用。 */
async function latestRecord() {
  const record = await state.identityStore!.latestFor("worker-1");
  expect(record).toBeDefined();
  return record!;
}

/** 驳回表单：id + intent=reject + 理由（默认合法理由）。 */
function rejectForm(id: string, reason = "Photo is blurry"): FormData {
  const form = new FormData();
  form.set("id", id);
  form.set("intent", "reject");
  form.set("reason", reason);
  return form;
}

// 路由里的 now 取真实墙钟：fake timers 固定，断言 reviewedAt 有确定值。
const NOW = new Date("2026-12-22T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
  // 预先建好：失败路径（理由非法等）走不到 getServerNotifier，断言
  // 「没发通知」时也要能列出空列表。
  state.notifier = new FakeNotifier();
  state.identityStore = new InMemoryIdentityVerificationStore();
  // 审计单例直接建（同 operator.audit-log.test.ts）：mock 里的 ??= 与这
  // 里共用同一份；now 走 fake timers，发生时刻有确定值。
  state.audit = new InMemoryAuditLog({ now: () => new Date() });
  vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("/operator/identity loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fidentity", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fidentity",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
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
    await seedPending();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it.each(["general", "finance"] as const)(
    "%s Operator：放行，返回队列行（审核不区分权限档位）",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      await seedPending();
      const cookie = await loginOperator(commitLogin, operatorPermission);

      const data = (await route.loader(
        loaderArgs({ Cookie: cookie }),
      )) as { rows: unknown[] };

      expect(data.rows).toHaveLength(1);
    },
  );

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行（按最小权限
  // general 处理，ADR 0006）。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行，返回队列行", async (_label, url, permission) => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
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
    )) as { rows: unknown[] };

    expect(data.rows).toHaveLength(1);
  });
});

describe("/operator/identity loader：队列内容", () => {
  type Row = {
    id: string;
    workerName: string;
    typeName: string;
    expiresOn: string;
    expiresOnText: string;
    submittedAt: string;
    idPhotoUrl: string;
    selfieUrl: string;
    workRightsType: WorkRightsType | null;
    passportCountry: PassportCountry | null;
    workRightsProofUrl: string | null;
    resubmitted: boolean;
    lastRejectReason?: string;
  };

  async function loadAsOperator(lang?: "zh-CN"): Promise<Row[]> {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const cookieHeader =
      lang === undefined
        ? cookie
        : `${cookie}; ${await serializeLangCookie(lang)}`;
    const data = (await route.loader(
      loaderArgs({ Cookie: cookieHeader }),
    )) as { rows: Row[] };
    return data.rows;
  }

  it("general Operator：按提交顺序（seq 升序），每行字段已拼好（en）", async () => {
    const first = await seedPending();
    const second = await seedPending({
      id: "idv-2",
      workerId: "worker-2",
      documentType: "passport",
      submittedAt: new Date("2026-12-21T05:00:00Z"),
    });

    const rows = await loadAsOperator();

    expect(rows.map((row) => row.id)).toEqual(["idv-1", "idv-2"]);
    expect(rows[0]).toEqual({
      id: "idv-1",
      workerName: "Worker 1",
      typeName: "NZ driver licence",
      expiresOn: first.expiresOn,
      expiresOnText: "1 Jan 2030",
      submittedAt: "20 Dec 2026, 6:00 pm",
      idPhotoUrl: `/photos/${first.idPhotoRef}`,
      selfieUrl: `/photos/${first.selfieRef}`,
      workRightsType: null,
      passportCountry: null,
      workRightsProofUrl: null,
      resubmitted: false,
    });
    expect(rows[1]!.typeName).toBe("Passport");
    expect(rows[1]!.workerName).toBe("Worker 2");
    expect(rows[1]!.idPhotoUrl).toBe(`/photos/${second.idPhotoRef}`);
  });

  it("zh-CN 界面：Worker 名、证件类型与提交时间都是中文", async () => {
    await seedPending();

    const rows = await loadAsOperator("zh-CN");

    expect(rows[0]!.workerName).toBe("工人 1");
    expect(rows[0]!.typeName).toBe("新西兰驾照");
    expect(rows[0]!.submittedAt).toBe("2026年12月20日 18:00");
    expect(rows[0]!.expiresOnText).toBe("2030年1月1日");
  });

  it("有 displayName 的 Worker：行显示 displayName", async () => {
    await seedPending({ workerId: "worker-3" });
    await state.repo!.updateUserDisplayName("worker-3", "Alice");

    const rows = await loadAsOperator();

    expect(rows[0]!.workerName).toBe("Alice");
  });

  it("页面数据绝不下发密文字段（先确认行数据存在，再断言不含 Enc 键）", async () => {
    await seedPending();

    const rows = await loadAsOperator();

    // 目标存在：行里有照片 URL 与理由之外的展示字段。
    expect(rows[0]!.idPhotoUrl).toMatch(/^\/photos\//);
    expect(rows[0]!.selfieUrl).toMatch(/^\/photos\//);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("legalNameEnc");
    expect(serialized).not.toContain("idNumberEnc");
  });

  it("待审核行带 Worker 提交的工作权利类型、护照签发国与证明地址（#2754）", async () => {
    const proofRef = randomUUID();
    await seedPending({
      documentType: "passport",
      workRightsType: "open_work_visa",
      passportCountry: "other",
      workRightsProofRef: proofRef,
    });

    const rows = await loadAsOperator();

    expect(rows[0]!.workRightsType).toBe("open_work_visa");
    expect(rows[0]!.passportCountry).toBe("other");
    expect(rows[0]!.workRightsProofUrl).toBe(`/photos/${proofRef}`);
  });

  it("带签证项密文的记录（通过后重新提交前）页面数据也不含签证号密文与明文（#2754）", async () => {
    // worker-2 的记录先通过（开放工签、落了签证号密文），worker-1 的
    // 待审核行里绝不能带上这条密文；顺带断言明文与密文前缀都不出现。
    const { route, commitLogin } = await loadRoute();
    await seedPending({ id: "idv-2", workerId: "worker-2" });
    const operator = await loginOperator(commitLogin, "general");
    await route.action(
      actionArgs(
        approveForm("idv-2", {
          workRightsType: "open_work_visa",
          visaExpiresOn: "2028-06-30",
          visaNumber: "VIS888",
        }),
        { Cookie: operator },
      ),
    );
    await seedPending({ id: "idv-3", submittedAt: new Date("2026-12-21T05:00:00Z") });

    const data = (await route.loader(loaderArgs({ Cookie: operator }))) as {
      rows: Row[];
    };

    const rows = data.rows;
    expect(rows.map((row) => row.id)).toEqual(["idv-3"]);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("visaNumberEnc");
    expect(serialized).not.toContain("Enc");
    expect(serialized).not.toContain("VIS888");
    // 目标存在：worker-2 的记录确实落了密文（断言不是空过）。
    const reviewed = await state.identityStore!.latestFor("worker-2");
    expect(reviewed!.visaNumberEnc).toBeDefined();
  });

  it("驳回理由是单行控件（与 parseStrictText 单行规则一致，换行会被拒），maxLength 取 MAX_REJECTION_REASON_LENGTH", async () => {
    await seedPending();
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    const loaderData = await route.loader(loaderArgs({ Cookie: cookie }));
    const Stub = createRoutesStub([
      {
        id: "page",
        path: "/operator/identity",
        Component: route.default as ComponentType,
      },
    ]);
    const markup = renderToStaticMarkup(
      createElement(Stub, {
        initialEntries: ["/operator/identity"],
        hydrationData: { loaderData: { page: loaderData } },
      }),
    );

    // 目标存在且唯一：恰好一个 name="reason" 的控件，且是单行 <input>。
    const controls = markup.match(
      /<(input|textarea)\b[^>]*name="reason"[^>]*>/g,
    );
    expect(controls).toHaveLength(1);
    expect(controls![0]).toMatch(/^<input\b/);
    expect(controls![0]).toContain(
      `maxLength="${MAX_REJECTION_REASON_LENGTH}"`,
    );
    expect(markup).not.toContain("<textarea");
  });

  it("驳回后重新提交：该行 resubmitted 为 true、lastRejectReason 是完整理由；没被驳回过的行为 false / 无理由（#2664）", async () => {
    const reason = "ID photo is blurry, the licence number cannot be read";
    await seedPending();
    const rejected = await state.identityStore!.review("idv-1", {
      verified: false,
      reason,
      reviewerId: "operator-x",
      at: new Date("2026-12-20T06:00:00Z"),
    });
    expect(rejected.ok).toBe(true);
    await seedPending({ id: "idv-2", submittedAt: new Date("2026-12-21T05:00:00Z") });
    await seedPending({ id: "idv-3", workerId: "worker-2" });

    const rows = await loadAsOperator();

    expect(rows.map((row) => row.id)).toEqual(["idv-2", "idv-3"]);
    expect(rows[0]!.resubmitted).toBe(true);
    expect(rows[0]!.lastRejectReason).toBe(reason);
    expect(rows[1]!.resubmitted).toBe(false);
    expect(rows[1]!.lastRejectReason).toBeUndefined();
    expect("lastRejectReason" in rows[1]!).toBe(false);
  });

  it("查库次数固定：1 行与 5 行时核验 store 都只调 listPending、latestRejectedFor 各 1 次，不逐行 latestFor（#2664）", async () => {
    async function storeCallsFor(rowCount: number) {
      state.repo = new InMemoryRepository();
      state.identityStore = new InMemoryIdentityVerificationStore();
      const { route, commitLogin } = await loadRoute();
      const cookie = await loginOperator(commitLogin, "general");
      for (let index = 1; index <= rowCount; index += 1) {
        await seedPending({ id: `idv-${index}`, workerId: `worker-${index}` });
      }
      const counted = countingProxy(state.identityStore!);
      state.identityStore = counted.proxy;
      const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
        rows: unknown[];
      };
      expect(data.rows).toHaveLength(rowCount);
      return { ...counted.calls };
    }

    const one = await storeCallsFor(1);
    const five = await storeCallsFor(5);

    expect(one).toEqual({ listPending: 1, latestRejectedFor: 1 });
    expect(five).toEqual(one);
  });

  it("查库次数固定：待审行的 Worker 一次批量取回，getUsersByIds / listPending 各只调 1 次，不随行数增长", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    await seedPending();
    await seedPending({
      id: "idv-2",
      workerId: "worker-2",
      documentType: "passport",
      submittedAt: new Date("2026-12-21T05:00:00Z"),
    });

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    await route.loader(loaderArgs({ Cookie: cookie }));

    // Worker 名一次批量取回；调用表里只有门禁的 getUser 与批量取名的
    // getUsersByIds——没有任何随行数增长的逐行查询（getUser 的次数是
    // 会话栈的固定开销，与行数无关）。
    expect(counted.calls.getUsersByIds).toBe(1);
    expect(Object.keys(counted.calls).sort()).toEqual([
      "getUser",
      "getUsersByIds",
    ]);
  });
});

describe("/operator/identity loader：?done= 提示参数", () => {
  it.each([
    ["approved", "approved"],
    ["rejected", "rejected"],
  ] as const)("?done=%s：loader 返回 done=%s", async (param, expected) => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?done=${param}`),
    )) as { done: unknown };

    expect(data.done).toBe(expected);
  });

  it("白名单外的值（x / 空串 / 大小写变体）、两个 done 同时出现、没带参数：done 都是 null（不显示提示）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const query of [
      "?done=x",
      "?done=",
      "?done=Approved",
      "?done=approved&done=rejected",
      "",
    ]) {
      const data = (await route.loader(
        loaderArgs({ Cookie: cookie }, `${PAGE_URL}${query}`),
      )) as { done: unknown };

      expect(data.done).toBeNull();
    }
  });
});

describe("/operator/identity action：驳回", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 提交理由：302 回本页带 ?done=rejected，记录 rejected、理由 trim 后入库、审核人是登录的 Operator（表单塞的 reviewedBy 不生效）",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const created = await seedPending();
      const cookie = await loginOperator(commitLogin, operatorPermission);
      const form = rejectForm(created.id, "  Photo is blurry  ");
      form.set("reviewedBy", "evil-operator");
      form.set("reviewedAt", "2020-01-01T00:00:00.000Z");

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        "/operator/identity?done=rejected",
      );
      const saved = await latestRecord();
      expect(saved.status).toBe("rejected");
      expect(saved.rejectReason).toBe("Photo is blurry");
      expect(saved.reviewedBy).toBe("operator-test");
      expect(saved.reviewedAt).toEqual(NOW);
    },
  );

  it("驳回后 Worker 恰好收到一条 identityVerificationReviewed、verified: false 的通知（payload 不带理由），别的 Worker 收不到", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(actionArgs(rejectForm(created.id), { Cookie: cookie }));

    const notifications = await state.notifier!.listFor("worker-1", {
      limit: 50,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.event).toEqual({
      kind: "identityVerificationReviewed",
      verificationId: "idv-1",
      verified: false,
    });
    expect(await state.notifier!.listFor("worker-2", { limit: 50 })).toEqual(
      [],
    );
  });

  it("驳回后记录从队列消失（loader 不再返回该行）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(actionArgs(rejectForm(created.id), { Cookie: cookie }));

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: unknown[] };
    expect(data.rows).toEqual([]);
  });

  it("理由缺失 / 空串 / 只有空白：400 错误码 reasonMissing（落到理由字段），记录仍是 pending、留在队列，不发通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const reason of [undefined, "", "   ", "\t \n"]) {
      const form = new FormData();
      form.set("id", created.id);
      form.set("intent", "reject");
      if (reason !== undefined) {
        form.set("reason", reason);
      }

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as { init: ResponseInit; data: { error?: string } };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        id: created.id,
        errors: { reason: "reasonMissing" },
      });
    }

    expect((await latestRecord()).status).toBe("pending");
    expect((await state.identityStore!.listPending()).map((r) => r.id)).toEqual([
      "idv-1",
    ]);
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
  });

  it("理由带 NUL 控制字符：400 invalidCharacters；超过 500 字符：400 reasonTooLong（不再冒充「请填写」）；都无副作用", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const [reason, code] of [
      ["blurry\u0000photo", "invalidCharacters"],
      ["あ".repeat(501), "reasonTooLong"],
    ] as const) {
      const result = (await route.action(
        actionArgs(rejectForm(created.id, reason), { Cookie: cookie }),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ id: created.id, errors: { reason: code } });
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
  });

  it("对已驳回的记录再驳回：409 错误码 notPending，不发第二条通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");
    await route.action(actionArgs(rejectForm(created.id), { Cookie: cookie }));

    const result = (await route.action(
      actionArgs(rejectForm(created.id, "again"), { Cookie: cookie }),
    )) as { init: ResponseInit; data: { error?: string } };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ id: created.id, error: "notPending" });
    // 终态后不改写：审核人与时刻保持第一次的。
    const saved = await latestRecord();
    expect(saved.reviewedBy).toBe("operator-test");
    expect(saved.rejectReason).toBe("Photo is blurry");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toHaveLength(
      1,
    );
  });

  it("不存在的 id：409 错误码 notPending，不发通知", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(rejectForm("idv-missing"), { Cookie: cookie }),
    )) as { init: ResponseInit; data: { error?: string } };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ id: "idv-missing", error: "notPending" });
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
    expect((await state.identityStore!.listPending()).map((r) => r.id)).toEqual([
      "idv-1",
    ]);
  });

  it("伪造 intent 值（大小写变体 / 未知值 / 空串）：400，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const intent of ["Approve", "approve ", "delete", ""]) {
      const form = new FormData();
      form.set("id", created.id);
      form.set("intent", intent);
      form.set("reason", "blurry");

      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as { init: ResponseInit };

      expect(result.init.status).toBe(400);
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
  });

  it("重复的 intent 键 / 缺 id / id 是重复键：400，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const duplicatedIntent = rejectForm(created.id);
    duplicatedIntent.append("intent", "reject");
    const duplicatedId = rejectForm(created.id);
    duplicatedId.append("id", "idv-2");
    const noId = new FormData();
    noId.set("intent", "reject");
    noId.set("reason", "blurry");

    for (const form of [duplicatedIntent, duplicatedId, noId]) {
      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as { init: ResponseInit };

      expect(result.init.status).toBe(400);
    }

    expect((await latestRecord()).status).toBe("pending");
  });
});

const LEGAL_NAME = "Aroha Te Rangi";
const ID_NUMBER = "DL123456";

/** 通过表单：id + intent=approve + 有效期 / 姓名 / 证件号（默认合法）+
    工作权利类型（#2754：默认公民，不要求签证项；开放工签要传 visa 项）。 */
function approveForm(
  id: string,
  fields: Partial<
    Record<
      "expiresOn" | "legalName" | "idNumber" | "workRightsType" | "visaExpiresOn" | "visaNumber",
      string
    >
  > = {},
): FormData {
  const form = new FormData();
  form.set("id", id);
  form.set("intent", "approve");
  form.set("expiresOn", fields.expiresOn ?? "2031-05-06");
  form.set("legalName", fields.legalName ?? LEGAL_NAME);
  form.set("idNumber", fields.idNumber ?? ID_NUMBER);
  if (fields.workRightsType !== undefined) {
    form.set("workRightsType", fields.workRightsType);
  } else {
    form.set("workRightsType", "citizen");
  }
  if (fields.visaExpiresOn !== undefined) form.set("visaExpiresOn", fields.visaExpiresOn);
  if (fields.visaNumber !== undefined) form.set("visaNumber", fields.visaNumber);
  return form;
}

/** 页面渲染（可带 actionData、?done= 之类的查询串与界面语言），返回静态 HTML。 */
async function renderPage(
  cookie: string,
  actionData?: unknown,
  query = "",
  lang?: "zh-CN",
) {
  const { route } = await loadRoute();
  const cookieHeader =
    lang === undefined
      ? cookie
      : `${cookie}; ${await serializeLangCookie(lang)}`;
  const loaderData = await route.loader(
    loaderArgs({ Cookie: cookieHeader }, `${PAGE_URL}${query}`),
  );
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/operator/identity",
      Component: route.default as ComponentType,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/operator/identity"],
      hydrationData: {
        loaderData: { page: loaderData },
        ...(actionData === undefined ? {} : { actionData: { page: actionData } }),
      },
    }),
  );
}

/** markup 里 name=<name> 的 <input>：断言恰好一个后返回它的标签串。 */
function singleInput(markup: string, name: string): string {
  const inputs = markup.match(new RegExp(`<input\\b[^>]*name="${name}"[^>]*>`, "g"));
  expect(inputs).toHaveLength(1);
  return inputs![0]!;
}

describe("/operator/identity action：通过", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 通过：302 回本页带 ?done=approved，记录 verified、两列是能用 workerId 解回原文的密文、有效期是 Operator 改过的值，记录离开队列",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const created = await seedPending();
      const cookie = await loginOperator(commitLogin, operatorPermission);
      const form = approveForm(created.id, { legalName: `  ${LEGAL_NAME} ` });
      form.set("reviewedBy", "evil-operator");

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        "/operator/identity?done=approved",
      );
      const saved = await latestRecord();
      expect(saved.status).toBe("verified");
      expect(saved.reviewedBy).toBe("operator-test");
      expect(saved.reviewedAt).toEqual(NOW);
      expect(saved.expiresOn).toBe("2031-05-06");
      expect(saved.legalNameEnc).toBeDefined();
      expect(saved.idNumberEnc).toBeDefined();
      expect(saved.legalNameEnc).not.toContain(LEGAL_NAME);
      expect(saved.idNumberEnc).not.toContain(ID_NUMBER);
      expect(decryptSensitiveText("legalName", "worker-1", saved.legalNameEnc)).toBe(LEGAL_NAME);
      expect(decryptSensitiveText("idNumber", "worker-1", saved.idNumberEnc)).toBe(ID_NUMBER);
      const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
        rows: unknown[];
      };
      expect(data.rows).toEqual([]);
    },
  );

  it("开放工签通过：确认类型与签证项落库，visaNumberEnc 能用 \"visaNumber\" 字段域解回原文，页面数据里没有明文（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending({
      documentType: "passport",
      workRightsType: "open_work_visa",
      passportCountry: "other",
    });
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(
        approveForm("idv-1", {
          workRightsType: "open_work_visa",
          visaExpiresOn: "2028-06-30",
          visaNumber: "VIS888",
        }),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await latestRecord();
    expect(saved.status).toBe("verified");
    expect(saved.workRightsType).toBe("open_work_visa");
    expect(saved.visaExpiresOn).toBe("2028-06-30");
    expect(saved.visaNumberEnc).toBeDefined();
    expect(saved.visaNumberEnc).not.toContain("VIS888");
    expect(decryptSensitiveText("visaNumber", "worker-1", saved.visaNumberEnc!)).toBe(
      "VIS888",
    );
  });

  it("Operator 可以改掉 Worker 提交的类型：提交居民签证、按公民通过，落库类型是公民且不带签证项（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending({ workRightsType: "resident_visa" });
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(approveForm("idv-1", { workRightsType: "citizen" }), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const saved = await latestRecord();
    expect(saved.workRightsType).toBe("citizen");
    expect(saved.visaExpiresOn).toBeUndefined();
    expect(saved.visaNumberEnc).toBeUndefined();
  });

  it("开放工签缺签证到期日 / 号码：400 各自报错、回显类型与到期日但不回显签证号，记录仍是 pending（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending({ workRightsType: "open_work_visa" });
    const cookie = await loginOperator(commitLogin, "general");

    for (const fields of [
      { workRightsType: "open_work_visa" },
      { workRightsType: "open_work_visa", visaExpiresOn: "2028-06-30" },
      { workRightsType: "open_work_visa", visaNumber: "VIS888" },
    ]) {
      const result = (await route.action(
        actionArgs(approveForm(created.id, fields), { Cookie: cookie }),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        id: created.id,
        errors: {
          ...("visaExpiresOn" in fields
            ? {}
            : { visaExpiresOn: "visaExpiresOnInvalid" }),
          ...("visaNumber" in fields ? {} : { visaNumber: "visaNumberMissing" }),
        },
        expiresOn: "2031-05-06",
        workRightsType: "open_work_visa",
        visaExpiresOn: "visaExpiresOn" in fields ? "2028-06-30" : "",
      });
      expect(JSON.stringify(result.data)).not.toContain("VIS888");
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("签证到期日昨天 / 不存在的日期：400 visaExpiresOnInvalid 并回显；今天到期仍有效（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    // 伪装 now 是 2026-12-22T05:00Z，NZ 当地已是 12-22：昨天 12-21 拒，
    // 当天 12-22 放行（签证到期当天仍有效），2026-02-30 不是真实日期。
    // 放行的放最后：通过后记录离开队列，后面的迭代会撞 409。
    for (const [visaExpiresOn, ok] of [
      ["2026-12-21", false],
      ["2026-02-30", false],
      ["2026-12-22", true],
    ] as const) {
      const result: unknown = await route.action(
        actionArgs(
          approveForm(created.id, {
            workRightsType: "open_work_visa",
            visaExpiresOn,
            visaNumber: "VIS888",
          }),
          { Cookie: cookie },
        ),
      );

      if (ok) {
        expect(result).toBeInstanceOf(Response);
        expect((result as Response).status).toBe(302);
      } else {
        expect((result as { init: ResponseInit }).init.status).toBe(400);
        expect((result as { data: unknown }).data).toEqual({
          id: created.id,
          errors: { visaExpiresOn: "visaExpiresOnInvalid" },
          expiresOn: "2031-05-06",
          workRightsType: "open_work_visa",
          visaExpiresOn,
        });
      }
    }

    const saved = await latestRecord();
    expect(saved.status).toBe("verified");
    expect(saved.visaExpiresOn).toBe("2026-12-22");
  });

  it("签证号码非法（33 位 / 带 - / 控制字符）：400 visaNumberInvalid，无副作用（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const visaNumber of [
      "A".repeat(33),
      "VIS-888",
      "VIS\u0000888",
      "VIS 888",
    ]) {
      const result = (await route.action(
        actionArgs(
          approveForm(created.id, {
            workRightsType: "open_work_visa",
            visaExpiresOn: "2028-06-30",
            visaNumber,
          }),
          { Cookie: cookie },
        ),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        id: created.id,
        errors: { visaNumber: "visaNumberInvalid" },
        expiresOn: "2031-05-06",
        workRightsType: "open_work_visa",
        visaExpiresOn: "2028-06-30",
      });
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("类型缺失 / 非法：400 workRightsTypeInvalid，记录仍是 pending（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const workRightsType of ["", "  citizen", "student_visa", "citizen; drop"]) {
      const result = (await route.action(
        actionArgs(
          approveForm(created.id, {
            workRightsType,
            visaExpiresOn: "2028-06-30",
            visaNumber: "VIS888",
          }),
          { Cookie: cookie },
        ),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        id: created.id,
        errors: { workRightsType: "workRightsTypeInvalid" },
        expiresOn: "2031-05-06",
        workRightsType,
        visaExpiresOn: "2028-06-30",
      });
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("通过后 Worker 恰好收到一条 identityVerificationReviewed、verified: true 的通知，别的 Worker 收不到", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(actionArgs(approveForm(created.id), { Cookie: cookie }));

    const notifications = await state.notifier!.listFor("worker-1", { limit: 50 });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.event).toEqual({
      kind: "identityVerificationReviewed",
      verificationId: "idv-1",
      verified: true,
    });
    expect(await state.notifier!.listFor("worker-2", { limit: 50 })).toEqual([]);
  });

  it("有效期 / 姓名 / 证件号都为空：400，三个字段各自报错，回显有效期、不回显姓名与证件号，记录仍是 pending、留在队列，不发通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(
        approveForm(created.id, { expiresOn: "", legalName: "", idNumber: "   " }),
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: unknown };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      id: created.id,
      errors: {
        expiresOn: "expiresOnInvalid",
        legalName: "legalNameMissing",
        idNumber: "idNumberMissing",
      },
      expiresOn: "",
      workRightsType: "citizen",
      visaExpiresOn: "",
    });
    const saved = await latestRecord();
    expect(saved.status).toBe("pending");
    expect(saved.expiresOn).toBe("2030-01-01");
    expect((await state.identityStore!.listPending()).map((r) => r.id)).toEqual(["idv-1"]);
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("有效期非法（今天 / 昨天 / 2026-13-01 / 2026-02-30 / infinity）：400 expiresOnInvalid，回显填的值，响应里不含姓名与证件号", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    for (const expiresOn of ["2026-12-22", "2026-12-21", "2026-13-01", "2026-02-30", "infinity"]) {
      const result = (await route.action(
        actionArgs(approveForm(created.id, { expiresOn }), { Cookie: cookie }),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        id: created.id,
        errors: { expiresOn: "expiresOnInvalid" },
        expiresOn,
        workRightsType: "citizen",
        visaExpiresOn: "",
      });
      expect(JSON.stringify(result.data)).not.toContain(LEGAL_NAME);
      expect(JSON.stringify(result.data)).not.toContain(ID_NUMBER);
    }

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it(`姓名带 NUL / 证件号超过 ${MAX_IDENTITY_TEXT_LENGTH} 字符：400 invalidCharacters / idNumberTooLong，无副作用`, async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(
        approveForm(created.id, {
          legalName: "Aroha\u0000Te Rangi",
          idNumber: "a".repeat(MAX_IDENTITY_TEXT_LENGTH + 1),
        }),
        { Cookie: cookie },
      ),
    )) as { init: ResponseInit; data: unknown };

    expect(result.init.status).toBe(400);
    expect(result.data).toEqual({
      id: created.id,
      errors: { legalName: "invalidCharacters", idNumber: "idNumberTooLong" },
      expiresOn: "2031-05-06",
      workRightsType: "citizen",
      visaExpiresOn: "",
    });
    expect((await latestRecord()).status).toBe("pending");
  });

  it("对已驳回的记录 / 不存在的 id 通过：409 notPending，记录不变，不发通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");
    await route.action(actionArgs(rejectForm(created.id), { Cookie: cookie }));

    for (const id of [created.id, "idv-missing"]) {
      const result = (await route.action(
        actionArgs(approveForm(id), { Cookie: cookie }),
      )) as { init: ResponseInit; data: unknown };

      expect(result.init.status).toBe(409);
      expect(result.data).toEqual({ id, error: "notPending" });
    }

    const saved = await latestRecord();
    expect(saved.status).toBe("rejected");
    expect(saved.legalNameEnc).toBeUndefined();
    // 只有驳回那一条通知。
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toHaveLength(1);
  });

  it("Worker 登录 POST 通过：403，记录仍是 pending，无通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const thrown = await catchThrown(() =>
      route.action(actionArgs(approveForm(created.id), { Cookie: cookie })),
    );

    expect((thrown as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("Worker 带工作权利字段的通过 POST：页面与 .data 请求都 403，签证项不落库（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    for (const url of [PAGE_URL, DATA_URL]) {
      const thrown = await catchThrown(() =>
        route.action(
          actionArgs(
            approveForm(created.id, {
              workRightsType: "open_work_visa",
              visaExpiresOn: "2028-06-30",
              visaNumber: "VIS888",
            }),
            { Cookie: cookie },
            url,
          ),
        ),
      );

      expect((thrown as { init?: ResponseInit }).init?.status).toBe(403);
    }

    const saved = await latestRecord();
    expect(saved.status).toBe("pending");
    expect(saved.visaNumberEnc).toBeUndefined();
    expect(saved.workRightsType).toBeUndefined();
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("Requester 登录 POST 通过：403，记录仍是 pending，无通知（#2648）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const thrown = await catchThrown(() =>
      route.action(actionArgs(approveForm(created.id), { Cookie: cookie })),
    );

    expect((thrown as { init?: ResponseInit }).init?.status).toBe(403);
    const saved = await latestRecord();
    expect(saved.status).toBe("pending");
    expect(saved.legalNameEnc).toBeUndefined();
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("Requester 带工作权利字段的通过 POST：页面与 .data 请求都 403（#2754）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const url of [PAGE_URL, DATA_URL]) {
      const thrown = await catchThrown(() =>
        route.action(
          actionArgs(
            approveForm(created.id, {
              workRightsType: "open_work_visa",
              visaExpiresOn: "2028-06-30",
              visaNumber: "VIS888",
            }),
            { Cookie: cookie },
            url,
          ),
        ),
      );

      expect((thrown as { init?: ResponseInit }).init?.status).toBe(403);
    }

    const saved = await latestRecord();
    expect(saved.status).toBe("pending");
    expect(saved.visaNumberEnc).toBeUndefined();
  });

  it("未登录 POST 通过：302 到 /login?redirectTo=%2Foperator%2Fidentity，记录仍是 pending，无通知（#2648）", async () => {
    const { route } = await loadRoute();
    const created = await seedPending();

    const thrown = await catchThrown(() =>
      route.action(actionArgs(approveForm(created.id))),
    );

    expect(thrown).toBeInstanceOf(Response);
    const response = thrown as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fidentity",
    );
    const saved = await latestRecord();
    expect(saved.status).toBe("pending");
    expect(saved.legalNameEnc).toBeUndefined();
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
  });

  it("跨站 POST 通过：403，记录仍是 pending，无通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const thrown = await catchThrown(() =>
      route.action(
        actionArgs(approveForm(created.id), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect((thrown as Response).status).toBe(403);
    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual([]);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });
});

describe("/operator/identity 页面：通过表单", () => {
  it("每行有通过表单：有效期是 date 控件、默认 Worker 填的值；姓名与证件号是空的单行控件，maxLength 取 MAX_IDENTITY_TEXT_LENGTH；证件类型只显示一次", async () => {
    await seedPending({ documentType: "passport" });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    const expiresOn = singleInput(markup, "expiresOn");
    expect(expiresOn).toContain('type="date"');
    expect(expiresOn).toContain('value="2030-01-01"');
    for (const name of ["legalName", "idNumber"]) {
      const input = singleInput(markup, name);
      expect(input).toContain(`maxLength="${MAX_IDENTITY_TEXT_LENGTH}"`);
      expect(input).not.toContain("value=");
    }
    expect(markup.match(/<button\b[^>]*value="approve"[^>]*>/g)).toHaveLength(1);
    expect(markup.match(/<button\b[^>]*value="reject"[^>]*>/g)).toHaveLength(1);
    expect(markup.match(/>Passport</g)).toHaveLength(1);
  });

  /** 页面上唯一的 workRightsType <select> 整块。 */
  function workRightsSelect(markup: string): string {
    const selects = markup.match(
      /<select\b[^>]*name="workRightsType"[^>]*>[\s\S]*?<\/select>/g,
    );
    expect(selects).toHaveLength(1);
    return selects![0]!;
  }

  /** value=<value> 的 <option> 标签串（select 块内）。 */
  function optionOf(select: string, value: string): string {
    const escaped = value.replaceAll("-", "\\-");
    const options = select.match(new RegExp(`<option\\b[^>]*value="${escaped}"[^>]*>`, "g"));
    expect(options).toHaveLength(1);
    return options![0]!;
  }

  it("工作权利类型 select：占位 + 三类选项，预填 Worker 提交的类型；dl 显示类型与护照签发国（#2754）", async () => {
    await seedPending({
      documentType: "passport",
      workRightsType: "open_work_visa",
      passportCountry: "other",
    });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    const select = workRightsSelect(markup);
    expect(optionOf(select, "open_work_visa")).toContain("selected");
    for (const value of ["", "citizen", "resident_visa"]) {
      expect(optionOf(select, value)).not.toContain("selected");
    }
    // dl 行（不是 select 的 option）：类型名与签发国各出现一次。
    expect(
      markup.match(/<dd\b[^>]*>Open work visa that allows self-employment<\/dd>/g),
    ).toHaveLength(1);
    expect(markup.match(/<dd\b[^>]*>Another country<\/dd>/g)).toHaveLength(1);
  });

  it("Worker 没提交类型：占位是选中项，dl 类型显示「未提交」、没有签发国行（#2754）", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    expect(optionOf(workRightsSelect(markup), "")).toContain("selected");
    expect(markup.match(/<dd\b[^>]*>Not submitted<\/dd>/g)).toHaveLength(1);
    expect(markup).not.toContain("Passport issuing country");
  });

  it("签证到期日与号码控件：到期日是 date、不预填；号码 maxLength 取 MAX_VISA_NUMBER_LENGTH、不预填（#2754）", async () => {
    await seedPending({ workRightsType: "open_work_visa" });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    const visaExpiresOn = singleInput(markup, "visaExpiresOn");
    expect(visaExpiresOn).toContain('type="date"');
    expect(visaExpiresOn).toContain('value=""');
    const visaNumber = singleInput(markup, "visaNumber");
    expect(visaNumber).toContain(`maxLength="${MAX_VISA_NUMBER_LENGTH}"`);
    // 签证号不预填：React 不渲染 value 属性（没传 defaultValue）。
    expect(visaNumber).not.toContain("value=");
  });

  it.each([
    ["en", undefined, "Visa number", "1–32 letters or digits", "no spaces or hyphens"],
    ["zh-CN", "zh-CN", "签证号码", "1–32 位字母或数字", "不含空格和连字符"],
  ] as const)("%s：签证号说明写明格式，挂在 aria-describedby 指向的 help 段落上（#2833）", async (_name, lang, label, range, noSpaces) => {
    await seedPending({ workRightsType: "open_work_visa" });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, undefined, "", lang);

    const help = descriptionByLabel(markup, label);
    expect(help).toBeDefined();
    expect(help).toContain(range);
    expect(help).toContain(noSpaces);
  });

  it("工作权利字段的 400 actionData：类型与到期日回显、签证号不回显，错误文案按字段出现（#2754）", async () => {
    await seedPending({ workRightsType: "open_work_visa" });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, {
      id: "idv-1",
      errors: {
        visaExpiresOn: "visaExpiresOnInvalid",
        visaNumber: "visaNumberMissing",
      },
      workRightsType: "open_work_visa",
      visaExpiresOn: "2026-02-30",
    });

    const visaExpiresOn = singleInput(markup, "visaExpiresOn");
    expect(visaExpiresOn).toContain('value="2026-02-30"');
    expect(visaExpiresOn).toContain('aria-invalid="true"');
    const visaNumber = singleInput(markup, "visaNumber");
    expect(visaNumber).toContain('aria-invalid="true"');
    // 签证号不回显：连空 value 属性都没有（没传 defaultValue）。
    expect(visaNumber).not.toContain("value=");
    // 回显的是 Worker 提交的类型（open_work_visa 是选中项）；错误文案各出现一次。
    expect(optionOf(workRightsSelect(markup), "open_work_visa")).toContain("selected");
    for (const text of [
      "Enter a valid visa expiry date, today or later.",
      "Enter the visa number.",
    ]) {
      expect(markup.split(text)).toHaveLength(2);
    }
    expect(markup).not.toContain("The visa number must be 1–32 letters or digits.");
  });

  it("工作权利证明：有 ref 时第三张图外包原图链接；没 ref 时「未提交」占位、不放链接（#2754）", async () => {
    const proofRef = randomUUID();
    await seedPending({
      documentType: "passport",
      workRightsType: "citizen",
      workRightsProofRef: proofRef,
    });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const withProof = await renderPage(cookie);

    // 链接包住第三张图（照证件照 / 自拍的断言写法）。
    const src = `/photos/${proofRef}`;
    const anchorStart = withProof.indexOf(`<a href="${src}"`);
    const imgStart = withProof.indexOf(`<img src="${src}"`);
    const anchorEnd = withProof.indexOf("</a>", imgStart);
    expect(anchorStart).toBeGreaterThanOrEqual(0);
    expect(imgStart).toBeGreaterThan(anchorStart);
    expect(anchorEnd).toBeGreaterThan(imgStart);
    expect(withProof.slice(anchorStart, imgStart)).toContain('target="_blank"');
    // 页面上恰好三张 /photos 图。
    expect(
      (withProof.match(/<img\b[^>]*>/g) ?? []).filter((img) =>
        img.includes('src="/photos/'),
      ),
    ).toHaveLength(3);

    // 没交证明（存量 / 免交）：同尺寸占位块，没有第三张图。
    await seedPending({
      id: "idv-2",
      workerId: "worker-2",
      submittedAt: new Date("2026-12-21T05:00:00Z"),
    });
    const withoutProof = await renderPage(cookie);
    const cards = withoutProof.split('<div class="bg-card ');
    const freshCard = cards.filter((card) => card.includes('name="id" value="idv-2"'));
    expect(freshCard).toHaveLength(1);
    expect(freshCard[0]).toContain("Not submitted");
    // 这张卡里只有证件照与自拍两张 /photos 图，没有证明图。
    expect(
      (freshCard[0]!.match(/<img\b[^>]*>/g) ?? []).filter((img) =>
        img.includes('src="/photos/'),
      ),
    ).toHaveLength(2);
  });

  it("400 的 actionData：三个字段旁各出现对应错误文案，有效期回显 Operator 填的值", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, {
      id: "idv-1",
      errors: {
        expiresOn: "expiresOnInvalid",
        legalName: "legalNameMissing",
        idNumber: "idNumberTooLong",
      },
      expiresOn: "2026-12-22",
    });

    expect(singleInput(markup, "expiresOn")).toContain('value="2026-12-22"');
    for (const [name, text] of [
      ["expiresOn", "Enter a valid expiry date."],
      ["legalName", "Enter the legal name on the ID."],
      ["idNumber", "The ID number must be 200 characters or fewer."],
    ] as const) {
      expect(singleInput(markup, name)).toContain('aria-invalid="true"');
      expect(markup.split(text)).toHaveLength(2);
    }
    expect(singleInput(markup, "reason")).not.toContain('aria-invalid="true"');
  });

  it("理由超长的 actionData：显示「理由太长」而不是「请填写理由」", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, {
      id: "idv-1",
      errors: { reason: "reasonTooLong" },
    });

    expect(markup.split("The reason must be 500 characters or fewer.")).toHaveLength(2);
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).not.toContain("Enter a reason for rejection.");
  });
});

describe("/operator/identity 页面：照片与有效期展示（16a，#2662）", () => {
  it("两张照片外包 target=_blank 的原图链接（href 是 /photos/:ref、rel noopener noreferrer、aria-label 证件照与自拍各不相同，#2664）", async () => {
    const created = await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    for (const [ref, label] of [
      [created.idPhotoRef, "View full-size ID photo"],
      [created.selfieRef, "View full-size selfie"],
    ] as const) {
      const src = `/photos/${ref}`;
      // 链接在 img 前面开、img 后面收：img 确实被包在链接里。
      const anchorStart = markup.indexOf(`<a href="${src}"`);
      const imgStart = markup.indexOf(`<img src="${src}"`);
      const anchorEnd = markup.indexOf("</a>", imgStart);
      expect(anchorStart).toBeGreaterThanOrEqual(0);
      expect(imgStart).toBeGreaterThan(anchorStart);
      expect(anchorEnd).toBeGreaterThan(imgStart);
      const anchor = markup.slice(anchorStart, imgStart);
      expect(anchor).toContain('target="_blank"');
      expect(anchor).toContain('rel="noopener noreferrer"');
      expect(anchor).toContain(`aria-label="${label}"`);
    }
  });

  it("两张照片 img 用 object-contain 完整显示、不再 object-cover", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    const imgs = (markup.match(/<img\b[^>]*>/g) ?? []).filter((img) =>
      img.includes('src="/photos/'),
    );
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img).toContain("object-contain");
      expect(img).not.toContain("object-cover");
      expect(img).toContain("size-40");
    }
  });

  it("有效期的 dd 显示本地化日期、不用等宽字体；日期控件默认值仍是原始 YYYY-MM-DD", async () => {
    await seedPending({ expiresOn: "2030-01-01" });
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie);

    // 目标存在且唯一：恰好一个含本地化日期的 <dd>（#1101：先定位再否定断言）。
    const dd = markup.match(/<dd\b[^>]*>1 Jan 2030<\/dd>/g);
    expect(dd).toHaveLength(1);
    expect(dd![0]).not.toContain("font-mono");
    expect(singleInput(markup, "expiresOn")).toContain('value="2030-01-01"');
  });
});

describe("/operator/identity 页面：重新提交标记与上次驳回理由（16b，#2664）", () => {
  const REASON = "ID photo is blurry, please retake it";

  /** worker-1 被驳回后重新提交（idv-2），worker-2 从没被驳回（idv-3）。 */
  async function seedResubmission() {
    await seedPending();
    const rejected = await state.identityStore!.review("idv-1", {
      verified: false,
      reason: REASON,
      reviewerId: "operator-x",
      at: new Date("2026-12-20T06:00:00Z"),
    });
    expect(rejected.ok).toBe(true);
    await seedPending({ id: "idv-2", submittedAt: new Date("2026-12-21T05:00:00Z") });
    await seedPending({
      id: "idv-3",
      workerId: "worker-2",
      submittedAt: new Date("2026-12-22T05:00:00Z"),
    });
  }

  /** 按 hidden id 输入切出每张卡片的标记段（两张卡片各一段）。 */
  function cardOf(markup: string, id: string): string {
    const cards = markup.split('<div class="bg-card ');
    const matching = cards.filter((card) => card.includes(`name="id" value="${id}"`));
    expect(matching).toHaveLength(1);
    return matching[0]!;
  }

  it.each([
    ["en", undefined, "Resubmitted", "Last rejection reason"],
    ["zh-CN", "zh-CN", "重新提交", "上次驳回理由"],
  ] as const)("%s：重新提交的卡片显示标记徽章与上次驳回理由，别的卡片都不显示", async (_name, lang, badge, label) => {
    await seedResubmission();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, undefined, "", lang);

    const resubmitted = cardOf(markup, "idv-2");
    const fresh = cardOf(markup, "idv-3");
    const badgePattern = new RegExp(`<span class="[^"]*bg-warning-soft[^"]*">(?:<svg[\\s\\S]*?</svg>)?${badge}</span>`, "g");
    expect(resubmitted.match(badgePattern)).toHaveLength(1);
    expect(resubmitted.match(new RegExp(`<dt[^>]*>${label}</dt>`, "g"))).toHaveLength(1);
    expect(resubmitted.match(new RegExp(`<dd[^>]*>${REASON}</dd>`, "g"))).toHaveLength(1);
    expect(fresh.match(badgePattern)).toBeNull();
    expect(fresh).not.toContain(label);
    expect(fresh).not.toContain(REASON);
  });
});

describe("/operator/identity 页面：审核成功提示（16a，#2662）", () => {
  it.each([
    ["?done=approved", "Verification approved."],
    ["?done=rejected", "Verification rejected."],
  ] as const)("%s：role=status 显示对应文案", async (query, text) => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(cookie, undefined, query);

    const status = markup.match(/<p[^>]*role="status"[^>]*>.*?<\/p>/gs);
    expect(status).toHaveLength(1);
    expect(status![0]).toContain(text);
  });

  it("zh-CN 界面：提示按界面语言显示（中英文都要有）", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(
      cookie,
      undefined,
      "?done=rejected",
      "zh-CN",
    );

    const status = markup.match(/<p[^>]*role="status"[^>]*>.*?<\/p>/gs);
    expect(status).toHaveLength(1);
    expect(status![0]).toContain("已驳回核验。");
  });

  it("?done= 白名单外的值：不显示任何 role=status 提示", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    for (const query of ["?done=x", "?done=", ""]) {
      const markup = await renderPage(cookie, undefined, query);

      expect(markup).not.toContain('role="status"');
    }
  });

  it("带 ?done=approved 且有 actionData 字段错误：不显示成功提示（页面仍有错误文案）", async () => {
    await seedPending();
    const { commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");

    const markup = await renderPage(
      cookie,
      { id: "idv-1", errors: { reason: "reasonMissing" } },
      "?done=approved",
    );

    expect(markup).not.toContain('role="status"');
    // 目标存在：错误场景确实渲染出了字段错误，否定断言不是空过。
    expect(markup).toContain("Enter a reason for rejection.");
  });
});

describe("/operator/identity action：门禁", () => {
  it("Worker 登录 POST：403，记录仍是 pending，无通知", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(rejectForm(created.id), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("跨站 POST：403，且不产生任何副作用（记录仍是 pending、无通知、无 Set-Cookie）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(rejectForm(created.id), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(403);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("Origin: null 与只带外站 Referer：同样 403 无副作用", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const nullOrigin = await catchThrown(() =>
      route.action(
        actionArgs(rejectForm(created.id), {
          Cookie: cookie,
          Origin: "null",
        }),
      ),
    );
    expect(nullOrigin).toBeInstanceOf(Response);
    expect((nullOrigin as Response).status).toBe(403);

    const refererOnly = rejectForm(created.id);
    const caught = await catchThrown(() =>
      route.action({
        request: new Request("http://x/operator/identity", {
          method: "post",
          body: refererOnly,
          headers: {
            Cookie: cookie,
            Referer: "https://evil.example/attack",
          },
        }),
        context: {},
      } as Route.ActionArgs),
    );
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);

    expect((await latestRecord()).status).toBe("pending");
    expect(await state.notifier!.listFor("worker-1", { limit: 50 })).toEqual(
      [],
    );
  });
});

describe("/operator/identity action：审计（#3100）", () => {
  it("通过成功：写恰好一条审计，操作人是登录 Operator、主体是 Worker、对象是核验 id、平台范围、无理由", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(1);
    const row = page.rows[0]!;
    expect(row.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(row.action).toBe("identity.approve");
    expect(row.subject).toEqual({ type: "user", id: "worker-1" });
    expect(row.object).toEqual({
      type: "identityVerification",
      id: created.id,
    });
    expect(row.scopeOrganizationId).toBeNull();
    expect(row.reason).toBeNull();
    expect(row.occurredAt).toEqual(NOW);
  });

  it("驳回成功：写恰好一条审计，理由是 trim 后落库的驳回理由，字段与通过同一套（动作码 identity.reject）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(rejectForm(created.id, "  Photo is blurry  "), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(1);
    const row = page.rows[0]!;
    expect(row.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(row.action).toBe("identity.reject");
    expect(row.subject).toEqual({ type: "user", id: "worker-1" });
    expect(row.object).toEqual({
      type: "identityVerification",
      id: created.id,
    });
    expect(row.scopeOrganizationId).toBeNull();
    expect(row.reason).toBe("Photo is blurry");
  });

  it("被拒不写审计：通过表单缺法定姓名（400）、记录已不是待审（409）、记录不存在（409）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending();
    // 已不是待审：直接种一条已驳回记录，不经 action（经 action 会写审计）。
    await state.identityStore!.review("idv-1", {
      verified: false,
      reason: "first",
      reviewerId: "operator-a",
      at: NOW,
    });
    const cookie = await loginOperator(commitLogin, "general");

    const missingName = approveForm("idv-1", { legalName: " " });
    const missingNameResult = (await route.action(
      actionArgs(missingName, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(missingNameResult.init.status).toBe(400);

    const again = rejectForm("idv-1", "second");
    const againResult = (await route.action(
      actionArgs(again, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(againResult.init.status).toBe(409);

    const missing = rejectForm("idv-missing");
    const missingResult = (await route.action(
      actionArgs(missing, { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(missingResult.init.status).toBe(409);

    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(0);
    expect(page.rows).toEqual([]);
  });

  it("驳回理由不合法（控制字符）：400 且不写审计", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending();
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(rejectForm(created.id, "blurry\u0000photo"), {
        Cookie: cookie,
      }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(0);
  });
});

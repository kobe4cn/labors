// /operator/credentials 的 loader / action 契约（#497，Credential 6/11）：
// Operator（general / finance 都放行，ADR 0006）看到待审核队列（按
// submittedAt 升序），通过后 verified + expiresAt（次日 NZ 00:00 的 UTC）
// + 审核人；驳回后 rejected（必须带理由，不合法时 400 落到理由字段）。
// 两种都退出队列；再提交 409、不存在的 id
// 404、到期日非法 400，记录都不变。未登录 302、Worker / Requester 403
//（页面与 .data 请求都挡，#339）、跨站 POST 403 且无副作用。到期日的
// 恶意输入矩阵在 app/test/malicious-inputs.test.ts（纯函数层）。mock 写
// 法照 app/routes/operator.credential-types.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.credentials";
import { InMemoryAuditLog } from "../core/audit-log";
import { FakeNotifier, InMemoryRepository } from "../core/fakes";
import type { WorkerCredential } from "../core/ports/worker-profile";
import { countingProxy } from "../test/counting-proxy";
import { serializeLangCookie } from "../i18n/lang.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  notifier: undefined as FakeNotifier | undefined,
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// 站内通知渠道也 mock 掉：不 mock 会经 marketplace.server 加载 Postgres
// 与 AWS 短信配置（写法照 app/test/worker-routes.ts 的 getServerNotifier）。
vi.mock("../core/marketplace.server", async () => {
  const { FakeNotifier } = await import("../core/fakes");
  return {
    getServerNotifier: () => (state.notifier ??= new FakeNotifier()),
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
  const route = await import("./operator.credentials");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/credentials",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

function actionArgs(
  body: BodyInit | FormData,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/operator/credentials", {
      method: "post",
      body: body as BodyInit,
      headers: { Origin: "http://x", ...headers },
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 一条 pending 申请的完整记录（fake 不查 user / 类型存在性）。 */
function credential(
  overrides: Partial<WorkerCredential> = {},
): WorkerCredential {
  return {
    id: "cred-1",
    workerId: "worker-1",
    typeId: "electrician",
    licenceNumber: "EL-123456",
    photoRef: "photo-ref-1",
    status: "pending",
    submittedAt: new Date("2026-12-01T05:00:00Z"),
    ...overrides,
  };
}

/** 建齐 worker-1 / worker-2 与一条 pending 申请（需要时再造第二条）。 */
async function seedPending(
  repo: InMemoryRepository,
  overrides: Partial<WorkerCredential> = {},
): Promise<WorkerCredential> {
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
  return repo.createWorkerCredential(credential(overrides));
}

/** 通过表单：id + intent=approve + 到期日（默认一年后的合法日期）。 */
function approveForm(id: string, expiresOn = "2027-12-25"): FormData {
  const form = new FormData();
  form.set("id", id);
  form.set("intent", "approve");
  form.set("expiresOn", expiresOn);
  return form;
}

/** 驳回表单：id + intent=reject（不填日期）。 */
function rejectForm(id: string, reason = "照片模糊，请重拍证件页"): FormData {
  const form = new FormData();
  form.set("id", id);
  form.set("intent", "reject");
  form.set("reason", reason);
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
async function workerCredential(): Promise<WorkerCredential> {
  const all = await state.repo!.listWorkerCredentials("worker-1");
  expect(all).toHaveLength(1);
  return all[0]!;
}

// 路由里的 now 取真实墙钟：fake timers 固定到 NZ 2026-12-11（NZDT +13），
// 这样「合法到期日的换算」和「今天 → 400」都有确定结果。
const NOW = new Date("2026-12-11T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
  state.notifier = undefined;
  // 审计单例直接建（同 operator.audit-log.test.ts）：mock 里的 ??= 与这
  // 里共用同一份；now 走 fake timers，发生时刻有确定值。
  state.audit = new InMemoryAuditLog({ now: () => new Date() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/operator/credentials loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fcredentials", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcredentials",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending(state.repo!);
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
    await seedPending(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs({ Cookie: cookie }, "http://x/operator/credentials.data"),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/credentials loader：队列内容", () => {
  type Row = {
    id: string;
    workerName: string;
    typeName: string;
    licenceNumber: string;
    submittedAt: string;
    photoUrl: string;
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

  it("general Operator：按 submittedAt 升序，每行字段已拼好（en）", async () => {
    await seedPending(state.repo!);
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-2",
        workerId: "worker-2",
        typeId: "plumber",
        licenceNumber: "PL-654321",
        photoRef: "photo-ref-2",
        submittedAt: new Date("2026-12-02T05:00:00Z"),
      }),
    );

    const rows = await loadAsOperator("general");

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id)).toEqual(["cred-1", "cred-2"]);
    expect(rows[0]).toEqual({
      id: "cred-1",
      workerName: "Worker 1",
      typeName: "Licensed Electrician",
      licenceNumber: "EL-123456",
      submittedAt: "1 Dec 2026, 6:00 pm",
      photoUrl: "/photos/photo-ref-1",
    });
    expect(rows[1]!.typeName).toBe("Licensed Plumber");
  });

  it("finance Operator：同样放行（审核不区分权限档位）", async () => {
    await seedPending(state.repo!);

    const rows = await loadAsOperator("finance");

    expect(rows).toHaveLength(1);
  });

  it("zh-CN 界面：Worker 名、类型名与提交时间都是中文", async () => {
    await seedPending(state.repo!);

    const rows = await loadAsOperator("general", "zh-CN");

    expect(rows[0]!.workerName).toBe("工人 1");
    expect(rows[0]!.typeName).toBe("持牌电工");
    expect(rows[0]!.submittedAt).toBe("2026年12月1日 18:00");
  });

  // 名字口径（#1689）：displayName → 种子预置名 → id 本身，与打款页
  // 共用 helper（app/operator/user-names.ts）。
  it("有 displayName 的 Worker：行显示 displayName，不再是种子预置名", async () => {
    await seedPending(state.repo!);
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.updateUserDisplayName("worker-3", "Alice");
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-3",
        workerId: "worker-3",
        typeId: "plumber",
        licenceNumber: "PL-777",
        photoRef: "photo-ref-3",
      }),
    );

    const rows = await loadAsOperator("general");

    const row = rows.find((candidate) => candidate.id === "cred-3");
    expect(row).toBeDefined();
    expect(row!.workerName).toBe("Alice");
  });

  it("非种子账号没有 displayName：行显示 id 本身，不显示「Unknown user」", async () => {
    await seedPending(state.repo!);
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-3",
        workerId: "worker-3",
        typeId: "plumber",
        licenceNumber: "PL-777",
        photoRef: "photo-ref-3",
      }),
    );

    const rows = await loadAsOperator("general");

    const row = rows.find((candidate) => candidate.id === "cred-3");
    expect(row).toBeDefined();
    expect(row!.workerName).toBe("worker-3");
    expect(JSON.stringify(rows)).not.toContain("Unknown user");
  });

  it("查库次数固定：待审行的 Worker 一次批量取回，getUsersByIds 只调 1 次，不随行数增长（#1689）", async () => {
    const { route, commitLogin } = await loadRoute();
    const cookie = await loginOperator(commitLogin, "general");
    await seedPending(state.repo!);
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-2",
        workerId: "worker-2",
        typeId: "plumber",
        licenceNumber: "PL-654321",
        photoRef: "photo-ref-2",
        submittedAt: new Date("2026-12-02T05:00:00Z"),
      }),
    );

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    await route.loader(loaderArgs({ Cookie: cookie }));

    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

describe("/operator/credentials action：通过", () => {
  it.each(["general", "finance"] as const)(
    "%s Operator 提交合法到期日：302 回本页，verified、expiresAt 是次日 NZ 00:00 的 UTC、审核人是登录的 Operator（表单塞的 reviewedBy 不生效）",
    async (operatorPermission) => {
      const { route, commitLogin } = await loadRoute();
      const created = await seedPending(state.repo!);
      const cookie = await loginOperator(commitLogin, operatorPermission);
      const form = approveForm(created.id);
      form.set("reviewedBy", "evil-operator");
      form.set("reviewedAt", "2020-01-01T00:00:00.000Z");

      const response = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/operator/credentials");
      const saved = await workerCredential();
      expect(saved.status).toBe("verified");
      // 2027-12-25（NZDT +13）整天有效 → 入库 2027-12-26 00:00 NZST 无关，
      // 仍是 +13 的 11:00 UTC（12 月在夏令时）。
      expect(saved.expiresAt).toEqual(new Date("2027-12-25T11:00:00Z"));
      expect(saved.reviewedBy).toBe("operator-test");
      expect(saved.reviewedAt).toEqual(NOW);
    },
  );

  it("通过后从待审核队列消失（loader 不再返回该行）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-2",
        workerId: "worker-2",
        typeId: "plumber",
        submittedAt: new Date("2026-12-02T05:00:00Z"),
      }),
    );
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    );

    const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rows: { id: string }[];
    };
    expect(data.rows.map((row) => row.id)).toEqual(["cred-2"]);
  });

  it("通过后给 Worker 发恰好一条 credentialReviewed 站内通知（verified: true）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    );

    expect(state.notifier).toBeDefined();
    expect(state.notifier!.items).toHaveLength(1);
    expect(state.notifier!.items[0]!.userId).toBe("worker-1");
    expect(state.notifier!.items[0]!.event).toEqual({
      kind: "credentialReviewed",
      credentialId: created.id,
      verified: true,
    });
  });
});

describe("/operator/credentials action：驳回", () => {
  it("驳回：302 回本页，rejected、无到期时间、理由按 trim 后落库、记录审核人，并退出队列", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(rejectForm(created.id, "  照片模糊，请重拍证件页  "), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/operator/credentials");
    const saved = await workerCredential();
    expect(saved.status).toBe("rejected");
    expect(saved.expiresAt).toBeUndefined();
    expect(saved.rejectReason).toBe("照片模糊，请重拍证件页");
    expect(saved.reviewedBy).toBe("operator-test");
    const data = (await route.loader(loaderArgs({ Cookie: cookie }))) as {
      rows: unknown[];
    };
    expect(data.rows).toEqual([]);
  });

  it.each([
    { label: "缺理由", setReason: false, reason: "", key: "reasonMissing" },
    { label: "只有空白", setReason: true, reason: "   ", key: "reasonMissing" },
    {
      label: "超过 500 字符",
      setReason: true,
      reason: "长".repeat(501),
      key: "reasonTooLong",
    },
    {
      label: "带控制字符（TAB）",
      setReason: true,
      reason: "照片模糊\t请重拍",
      key: "invalidCharacters",
    },
  ])(
    "驳回理由不合法（$label）：400 落到理由字段 $key，记录仍 pending、不发通知",
    async ({ setReason, reason, key }) => {
      const { route, commitLogin } = await loadRoute();
      const created = await seedPending(state.repo!);
      const cookie = await loginOperator(commitLogin, "general");

      const form = new FormData();
      form.set("id", created.id);
      form.set("intent", "reject");
      if (setReason) {
        form.set("reason", reason);
      }
      const result = (await route.action(
        actionArgs(form, { Cookie: cookie }),
      )) as {
        data: { id: string; fields: { reason: string } };
        init: ResponseInit;
      };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ id: created.id, fields: { reason: key } });
      const saved = await workerCredential();
      expect(saved.status).toBe("pending");
      expect(saved.rejectReason).toBeUndefined();
      // notifier 由 action 里的 getServerNotifier 惰性创建：存在且没有任何
      // 通知，证明校验失败发生在写库与通知之前。
      expect(state.notifier).toBeDefined();
      expect(state.notifier!.items).toEqual([]);
    },
  );
});

describe("/operator/credentials action：已审过 / 不存在", () => {
  it("对已通过的记录再提交一次：409，错误码 notPending，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    );
    const before = await workerCredential();

    const result = (await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    )) as { data: { id: string; error: string }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data).toEqual({ id: created.id, error: "notPending" });
    expect(await workerCredential()).toEqual(before);
  });

  it("对已驳回的记录再提交：同样 409，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    await route.action(
      actionArgs(rejectForm(created.id), { Cookie: cookie }),
    );
    const before = await workerCredential();

    const result = (await route.action(
      actionArgs(rejectForm(created.id), { Cookie: cookie }),
    )) as { data: { error: string }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.error).toBe("notPending");
    expect(await workerCredential()).toEqual(before);
  });

  it("不存在的 id：404，错误码 notFound", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const result = (await route.action(
      actionArgs(approveForm("no-such-credential"), { Cookie: cookie }),
    )) as { data: { id: string; error: string }; init: ResponseInit };

    expect(result.init.status).toBe(404);
    expect(result.data).toEqual({
      id: "no-such-credential",
      error: "notFound",
    });
  });
});

describe("/operator/credentials action：到期日非法（400）", () => {
  it.each([
    { label: "NZ 今天", value: "2026-12-11" },
    { label: "过去", value: "2026-12-01" },
    { label: "斜杠分隔", value: "2026/12/25" },
    { label: "不存在的月份", value: "2026-13-01" },
    { label: "不存在的日期", value: "2027-02-30" },
    { label: "全角数字", value: "２０２７-０１-０１" },
  ])(
    "到期日 $label（$value）：400，错误码 expiry.invalid，记录仍是 pending",
    async ({ value }) => {
      const { route, commitLogin } = await loadRoute();
      const created = await seedPending(state.repo!);
      const cookie = await loginOperator(commitLogin, "general");

      const result = (await route.action(
        actionArgs(approveForm(created.id, value), { Cookie: cookie }),
      )) as { data: { id: string; error: string }; init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ id: created.id, error: "expiry.invalid" });
      const saved = await workerCredential();
      expect(saved.status).toBe("pending");
      expect(saved.expiresAt).toBeUndefined();
      expect(saved.reviewedBy).toBeUndefined();
    },
  );

  it("expiresOn 是 File / 重复键：400（singleString 得 null），记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = approveForm(created.id);
    form.set(
      "expiresOn",
      new File(["evil"], "evil.txt", { type: "text/plain" }),
    );

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect((await workerCredential()).status).toBe("pending");
  });
});

describe("/operator/credentials action：门禁", () => {
  it("Worker 登录：403，记录仍是 pending", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(approveForm(created.id), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await workerCredential()).status).toBe("pending");
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.action(actionArgs(approveForm(created.id), { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("跨站 POST：403，且不产生任何副作用（记录仍是 pending）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const caught = await catchThrown(() =>
      route.action(
        actionArgs(approveForm(created.id), {
          Cookie: cookie,
          Origin: "https://evil.example",
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    const saved = await workerCredential();
    expect(saved.status).toBe("pending");
    expect(saved.reviewedBy).toBeUndefined();
    expect((await state.audit!.list({}, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("伪造 intent 值：400，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = new FormData();
    form.set("id", created.id);
    form.set("intent", "delete");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect((await workerCredential()).status).toBe("pending");
  });

  it("重复的 intent 键（approve + reject）：400，记录不变", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");
    const form = approveForm(created.id);
    form.append("intent", "reject");

    const result = (await route.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect((await workerCredential()).status).toBe("pending");
  });
});

describe("/operator/credentials action：审计（#3100）", () => {
  it("通过成功：写恰好一条审计，操作人是登录 Operator、主体是 Worker、对象是 credential id、平台范围、无理由", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    const response = (await route.action(
      actionArgs(approveForm(created.id), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(1);
    const row = page.rows[0]!;
    expect(row.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(row.action).toBe("credential.approve");
    expect(row.subject).toEqual({ type: "user", id: "worker-1" });
    expect(row.object).toEqual({ type: "credential", id: created.id });
    expect(row.scopeOrganizationId).toBeNull();
    expect(row.reason).toBeNull();
    expect(row.occurredAt).toEqual(NOW);
  });

  it("驳回成功：写恰好一条审计，理由是 trim 后落库的驳回理由（动作码 credential.reject）", async () => {
    const { route, commitLogin } = await loadRoute();
    const created = await seedPending(state.repo!);
    const cookie = await loginOperator(commitLogin, "finance");

    const response = (await route.action(
      actionArgs(rejectForm(created.id, "  照片模糊，请重拍证件页  "), {
        Cookie: cookie,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(1);
    const row = page.rows[0]!;
    expect(row.actor).toEqual({ kind: "user", userId: "operator-test" });
    expect(row.action).toBe("credential.reject");
    expect(row.subject).toEqual({ type: "user", id: "worker-1" });
    expect(row.object).toEqual({ type: "credential", id: created.id });
    expect(row.scopeOrganizationId).toBeNull();
    expect(row.reason).toBe("照片模糊，请重拍证件页");
  });

  it("被拒不写审计：理由不合法（400）、已不是待审（409）、不存在（404）", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedPending(state.repo!);
    // 已不是待审：直接种一条已驳回记录，不经 action（经 action 会写审计）。
    await state.repo!.createWorkerCredential(
      credential({
        id: "cred-done",
        workerId: "worker-2",
        typeId: "plumber",
        status: "rejected",
        rejectReason: "first",
        reviewedBy: "operator-a",
        reviewedAt: NOW,
      }),
    );
    const cookie = await loginOperator(commitLogin, "general");

    const badReason = (await route.action(
      actionArgs(rejectForm("cred-1", "blurry\u0000photo"), { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(badReason.init.status).toBe(400);

    const notPending = (await route.action(
      actionArgs(approveForm("cred-done"), { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(notPending.init.status).toBe(409);

    const notFound = (await route.action(
      actionArgs(approveForm("no-such-credential"), { Cookie: cookie }),
    )) as { init: ResponseInit };
    expect(notFound.init.status).toBe(404);

    const page = await state.audit!.list({}, { page: 1, pageSize: 50 });
    expect(page.total).toBe(0);
    expect(page.rows).toEqual([]);
  });
});

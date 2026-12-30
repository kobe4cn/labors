// /operator/warranty-claims/:claimId 的 action 契约与处理表单的渲染
//（#1546，质保 4c/6）：财务 Operator 在 Claim 详情页另派返修 / 取消另派。
// 两个 intent 都只归财务（ADR 0006）：Worker / Requester、普通运营、权限列
// 空值 / 脏值一律 403（在读表单之前判断，带非法返修费、发不出表单的请求体
// 也是 403 不是 400），外站 Origin 403，拒绝路径 Claim 与返修单都不变。
// 另派的字段错误（返修费、被指派的 Worker）是 400 + 错误键，Claim 不变、
// 不留返修单；按过期页面提交 409；Claim 不存在 404。成功后的 PRG 重定向
// 与取消提交保留 ?from=all 来源（#2985）：只有 from 是 all 才带上，原值
// 不回显。loader 契约（含
// isFinance / canAssign / canCancel 的下发）在 operator.warranty-claims.test.ts，
// 这里只测 action 接线，以及普通运营的详情页不出两个表单。mock 与夹具照
// operator.warranty-claims.test.ts 与 operator.disputes.$assignmentId.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

import type { Route } from "./+types/operator.warranty-claims.$claimId";
import OperatorWarrantyClaimDetailPage, {
  claimDetailHref,
} from "./operator.warranty-claims.$claimId";
import { InMemoryRepository } from "../core/fakes";
import type { AuditRecord } from "../core/audit-log";
import { InMemoryAuditLog } from "../core/audit-log";
import {
  InMemoryWarrantyClaimStore,
  type NewWarrantyClaim,
} from "../core/warranty-claim";
import { allMaliciousStrings } from "../test/malicious-inputs";
import { seedClaimedAssignment } from "../test/worker-routes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerWarrantyClaims 与测试共用的 store：懒建挂到 state——vi.mock
  // 工厂的结果跨 resetModules 缓存，不能在工厂体里建；beforeEach 清掉即与
  // repo 同轮换新（写法同 operator.warranty-claims.test.ts）。
  claimStore: undefined as InMemoryWarrantyClaimStore | undefined,
  // 审计（#3239）：同上懒建，断言读它。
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

// 审计（#3239）：mock 成共享的 InMemoryAuditLog，不连库（写法照
// operator.audit-log.test.ts）。
vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(Date.now() + state.tick++ * 1000),
      })),
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供 getServerWarrantyClaims 与 getServerMarketplace：内存组装（与生产
// 同构：单例、共用 repo；action 经 commandsFor 两个都要）。
vi.mock("../core/marketplace.server", async () => {
  const { createWarrantyClaims } = await import("../core/warranty-claim");
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
  } = await import("../core/fakes");
  return {
    getServerWarrantyClaims: () =>
      createWarrantyClaims({
        clock: new FakeClock(new Date()),
        repo: state.repo!,
        store: claimStore(),
        // 质保期 Dispute 的照片上传（#1334）
        photos: new InMemoryPhotoStore(),
      }),
    // 另派被挡的判断走裸 store 的 listByAssignment（#1698），与上面共用。
    getServerWarrantyClaimStore: () => claimStore(),
    getServerMarketplace: () =>
      createMarketplace({
        clock: new FakeClock(new Date()),
        repo: state.repo!,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

/** 测试与 getServerWarrantyClaims 共用的 claim store：懒建——造数据发生在
 *  路由之前，不能等路由第一次调用时才建。 */
function claimStore(): InMemoryWarrantyClaimStore {
  return (state.claimStore ??= new InMemoryWarrantyClaimStore(state.repo));
}

/**
 * 路由模块在 resetModules 之后重新导入；建账号、登录、提交都在它之后做
 *（commitLogin 与路由用的是同一份 session 模块）。
 */
async function loadRoute() {
  vi.resetModules();
  return import("./operator.warranty-claims.$claimId");
}

type LoaderData = Awaited<ReturnType<Awaited<ReturnType<typeof loadRoute>>["loader"]>>;

// 夹具里的账号 id：原 Worker 是 worker-2（seedClaimedAssignment 由它 Grab），
// 被另派的是另一名 Worker worker-1（有展示名：Worker 1）。
const FINANCE_ID = "operator-1";
const ORIGINAL_WORKER_ID = "worker-2";
const ASSIGNEE_ID = "worker-1";
// 夹具的时间：en 下 8 / 9 Dec 2026, 9:00 pm。
const RAISED_AT = new Date("2026-12-08T08:00:00.000Z");
const ASSIGNED_AT = new Date("2026-12-09T08:00:00.000Z");
const TIMED_OUT_AT = new Date("2026-12-10T08:00:00.000Z");
// 返修凭证（#2804）的提交时间：en 下 11 Dec 2026, 9:00 pm（口径同上）。
const SUBMITTED_AT = new Date("2026-12-11T08:00:00.000Z");
const DESCRIPTION = "Tap is leaking again after the repair.";

async function createUser(
  id: string,
  phone: string,
  role: "worker" | "requester" | "operator",
  operatorPermission?: "general" | "finance",
): Promise<void> {
  await state.repo!.createUser({
    id,
    phone,
    role,
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
}

/** 给已有账号签会话，返回 Cookie。 */
async function login(id: string): Promise<string> {
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一个账号并登录，返回 Cookie。 */
async function createUserAndLogin(
  id: string,
  phone: string,
  role: "worker" | "requester" | "operator",
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await createUser(id, phone, role, operatorPermission);
  return login(id);
}

function financeCookie(): Promise<string> {
  return createUserAndLogin(FINANCE_ID, "+64210000004", "operator", "finance");
}

/**
 * 建一个权限列是脏值的 Operator 并登录：createUser 的 fail-closed 校验造不
 * 进，绕过它——建一个不带权限的 Operator 登录，再让 getUser 返回脏值
 *（模拟库里已有的脏数据，写法同 operator.warranty-claims.test.ts）。
 */
async function loginDirtyOperator(
  index: number,
  permission: string | null,
): Promise<string> {
  const cookie = await createUserAndLogin(
    `operator-dirty-${index}`,
    `+6421000015${index}`,
    "operator",
  );
  const repo = state.repo!;
  const getUser = repo.getUser.bind(repo);
  vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
    const user = await getUser(id);
    return user === undefined
      ? user
      : { ...user, operatorPermission: permission as never };
  });
  return cookie;
}

const DIRTY_PERMISSIONS = [
  ['权限列 "Finance"（大小写不对）', "Finance"],
  ['权限列 " finance "（带空白）', " finance "],
  ['权限列 "admin"（未知值）', "admin"],
  ["权限列 null（空值）", null],
] as const;

/** 能进详情页、但不是财务的 Operator：普通运营、权限列未设置、权限列是脏值。 */
const NON_FINANCE_OPERATORS: ReadonlyArray<{
  name: string;
  login: () => Promise<string>;
}> = [
  {
    name: "普通 Operator（general）",
    login: () =>
      createUserAndLogin("operator-2", "+64210000005", "operator", "general"),
  },
  {
    name: "Operator（权限列未设置）",
    login: () => createUserAndLogin("operator-none", "+64210000143", "operator"),
  },
  ...DIRTY_PERMISSIONS.map(([name, permission], index) => ({
    name: `Operator（${name}）`,
    login: () => loginDirtyOperator(index, permission),
  })),
];

/** 被挡的调用方：角色或权限不够的，对两个 intent 都必须 403。 */
const DENIED_VIEWERS: ReadonlyArray<{
  name: string;
  login: () => Promise<string>;
}> = [
  {
    name: "Worker",
    login: () => createUserAndLogin("worker-9", "+64210000141", "worker"),
  },
  {
    name: "Requester",
    login: () => createUserAndLogin("requester-9", "+64210000142", "requester"),
  },
  ...NON_FINANCE_OPERATORS,
];

/** 种子账号：原 Worker、被另派的 Worker、Claim 的 Requester、另一个 Requester。 */
async function seedUsers(): Promise<void> {
  await createUser(ORIGINAL_WORKER_ID, "+64210000003", "worker");
  await createUser(ASSIGNEE_ID, "+64210000002", "worker");
  await createUser("requester-1", "+64210000001", "requester");
  await createUser("requester-2", "+64210000007", "requester");
}

/** Claim 所属 Job 的 id：seedClaim 记下来（seedRepair 造返修单时用）。 */
let jobId = "";

/**
 * 造一张待处理的 Claim，挂在真实的 Job 与 Assignment 上（价格 12000，
 * 返修费上限 NZ$120——store 里没有 Assignment 时上限是 0，任何返修费都
 * 会被拒，成功与「超上限」用例都要走这里）。id 由 store 分配。
 */
async function seedClaim(overrides: Partial<NewWarrantyClaim> = {}): Promise<string> {
  const assignment = await seedClaimedAssignment(state.repo!, 0);
  jobId = assignment.jobId;
  const claim = await claimStore().insert({
    assignmentId: assignment.id,
    jobId,
    requesterId: "requester-1",
    workerId: ORIGINAL_WORKER_ID,
    description: { text: DESCRIPTION, lang: "en" },
    status: "refused",
    raisedAt: RAISED_AT,
    respondedAt: new Date("2026-12-08T09:00:00.000Z"),
    ...overrides,
  });
  return claim.id;
}

/** refused 的待处理 Claim（另派用例的起点）。 */
async function seedRefused(): Promise<string> {
  await seedUsers();
  return seedClaim();
}

/** 直接走 store 端口给 Claim 另派一张返修单（不经被测的 action）。 */
async function seedRepair(claimId: string): Promise<void> {
  const reassigned = await claimStore().assignRepair(
    claimId,
    ["refused", "timedOut"],
    { status: "reassigned" },
    {
      claimId,
      jobId,
      workerId: ASSIGNEE_ID,
      fee: 8000,
      status: "assigned",
      assignedBy: FINANCE_ID,
      assignedAt: ASSIGNED_AT,
    },
    // 额度上限给足：上限算法在 core 测。
    { jobId, limit: 1_000_000 },
  );
  expect(reassigned?.status).toBe("reassigned");
}

function claimStatus(claimId: string) {
  return claimStore().get(claimId);
}

/**
 * 在同一 Assignment 上给别的用途再落一张 Claim（#1698）：目标 Claim 已
 * refused / timedOut（不是挡住状态），insert 放行。返回新 Claim 的 id。
 */
async function seedOtherClaim(
  claimId: string,
  overrides: Partial<NewWarrantyClaim> = {},
): Promise<string> {
  const target = (await claimStore().get(claimId))!;
  const other = await claimStore().insert({
    assignmentId: target.assignmentId,
    jobId: target.jobId,
    requesterId: "requester-1",
    workerId: ORIGINAL_WORKER_ID,
    description: { text: DESCRIPTION, lang: "en" },
    status: "open",
    raisedAt: RAISED_AT,
    ...overrides,
  });
  return other.id;
}

/**
 * 同 Job 已出资占用 NZ$30 的「另一张 refused Claim」（#3447）：第一张走
 * transitionWithEntries 到 guaranteed（GUARANTEE→REQUESTER 3000 分录，
 * 写法照 core 契约测试「assignRepair 与 transitionWithEntries 互相占用」；
 * 不能用 seedRepair 造占用——reassigned 会把同单第二张 Claim 挡成
 * blocked），guaranteed 不在挡住发起的集合里，再在同一 Job 上开第二张
 * refused Claim。这时另派的累计剩余额度是 120.00 − 30.00 = NZ$90.00。
 */
async function seedRefusedAfterPaidFee(): Promise<string> {
  const first = await seedRefused();
  await claimStore().transitionWithEntries(
    first,
    ["refused", "timedOut"],
    { status: "guaranteed" },
    [
      {
        at: RAISED_AT,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: 3000,
        jobId,
        memo: `Guarantee ${first}`,
      },
    ],
    // 上限与 Job 价格一致（seedClaim 价格 12000）。
    { jobId, limit: 12_000 },
  );
  return seedOtherClaim(first, { status: "refused" });
}

function repairOf(claimId: string) {
  return claimStore().getRepairByClaim(claimId);
}

/** 页面上看到的那张返修单（loader 下发的 repair.id，取消表单带回的值）。 */
function shownRepairId(page: LoaderData): string {
  if (page.repair === null) {
    throw new Error("页面上没有返修单");
  }
  return page.repair.id;
}

function actionArgs(
  claimId: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  // URL 的 query 部分：来源（?from=…）测试拼在详情页地址后面（#2985）。
  suffix = "",
): Route.ActionArgs {
  return {
    request: new Request(
      `http://x/operator/warranty-claims/${encodeURIComponent(claimId)}${suffix}`,
      { method: "post", body, headers },
    ),
    params: { claimId },
    context: {},
  } as Route.ActionArgs;
}

function loaderArgs(
  claimId: string,
  cookie: string,
  suffix = "",
): Route.LoaderArgs {
  return {
    request: new Request(
      `http://x/operator/warranty-claims/${encodeURIComponent(claimId)}${suffix}`,
      { headers: { Cookie: cookie } },
    ),
    params: { claimId },
    context: {},
  } as Route.LoaderArgs;
}

/** 同站 POST 的请求头：Origin 是本站 + 会话 Cookie。 */
function sameOrigin(cookie: string): Record<string, string> {
  return { Cookie: cookie, Origin: "http://x" };
}

function assignForm(
  fields: { workerId?: string | File; fee?: string | File } = {},
): FormData {
  const form = new FormData();
  form.set("intent", "assign");
  for (const name of ["workerId", "fee"] as const) {
    const value = fields[name];
    if (value !== undefined) {
      form.set(name, value);
    }
  }
  return form;
}

/** 合法的另派表单：另一名 Worker、返修费 NZ$50。 */
function validAssignForm(): FormData {
  return assignForm({ workerId: ASSIGNEE_ID, fee: "50" });
}

function cancelForm(repairId: string | File = "repair-1"): FormData {
  const form = new FormData();
  form.set("intent", "cancel");
  form.set("repairId", repairId);
  return form;
}

/** nonStrings 在表单里只能表现为这三种形态（字段已是合法值，再动它）。 */
const NON_STRING_FORMS: ReadonlyArray<
  [string, (form: FormData, name: string) => void]
> = [
  ["缺字段", (form, name) => void form.delete(name)],
  ["File", (form, name) => void form.set(name, new File(["50"], "value"))],
  ["重复键（50 与 60）", (form, name) => void form.append(name, "60")],
];

/** 把 action 抛出的值收下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/**
 * action 抛出的状态码，没抛（return 了结果）是 undefined。两种形状：跨站
 * 检查与未登录的重定向抛的是 Response，权限门禁 / 404 抛的是
 * data(null, { status })。
 */
/** 任意对象当字典读：值一律是 unknown，取到的字段再逐个收窄。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function thrownStatus(caught: unknown): number | undefined {
  if (caught instanceof Response) {
    return caught.status;
  }
  const status = recordOf(recordOf(caught)?.init)?.status;
  return typeof status === "number" ? status : undefined;
}

/** action return 的重定向：状态码与 Location（return 的不是 Response 就失败）。 */
function redirectOf(result: unknown): { status: number; location: string | null } {
  if (!(result instanceof Response)) {
    throw new Error(`action 没有 return Response：${String(result)}`);
  }
  return { status: result.status, location: result.headers.get("Location") };
}

/** action return 的失败结果：状态码与下发的数据（data(...)）。 */
async function failureOf(fn: () => Promise<unknown>): Promise<{ status: number; data: unknown }> {
  const result = recordOf(await fn());
  if (result === undefined || !("data" in result) || !("init" in result)) {
    throw new Error(`action 没有 return data(...)：${String(result)}`);
  }
  const status = recordOf(result.init)?.status;
  if (typeof status !== "number") {
    throw new Error("action 的返回值没有 status");
  }
  return { status, data: result.data };
}

/** Claim 状态没变，也没有返修单。 */
async function expectRefusedUntouched(claimId: string): Promise<void> {
  expect((await claimStatus(claimId))?.status).toBe("refused");
  expect(await repairOf(claimId)).toBeUndefined();
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.claimStore = undefined;
  state.audit = undefined;
  state.tick = 0;
});

/** 当前审计记录（经 mocked 的 getServerAuditLog；筛选全开、按页取回）。 */
async function auditRows(): Promise<AuditRecord[]> {
  return (await state.audit!.list({}, { page: 1, pageSize: 50 })).rows;
}

/** 审计记录条数：mock 尚未实例化（门禁在审计之前挡下）按 0 条算。 */
async function auditCount(): Promise<number> {
  return state.audit === undefined ? 0 : (await auditRows()).length;
}

describe.each(["assign", "cancel"] as const)("action（intent=%s）：只归财务", (intent) => {
  /** Claim 在提交前的状态：取消要先有一张 assigned 的返修单。 */
  async function seedQueue(): Promise<string> {
    const claimId = await seedRefused();
    if (intent === "cancel") {
      await seedRepair(claimId);
    }
    return claimId;
  }

  /** 按当前状态拼一个本来会成功的表单（取消带页面上那张返修单的 id）。 */
  async function validForm(claimId: string): Promise<FormData> {
    if (intent === "assign") {
      return validAssignForm();
    }
    return cancelForm((await repairOf(claimId))?.id);
  }

  const statusBefore = intent === "cancel" ? "reassigned" : "refused";

  /** 被挡之后 Claim 与返修单都没动。 */
  async function expectUntouched(claimId: string): Promise<void> {
    expect((await claimStatus(claimId))?.status).toBe(statusBefore);
    const repair = await repairOf(claimId);
    if (intent === "cancel") {
      // 先断言返修单在，否定断言才有定位。
      expect(repair?.status).toBe("assigned");
      expect(repair?.endedAt).toBeUndefined();
      expect(repair?.cancelledBy).toBeUndefined();
    } else {
      expect(repair).toBeUndefined();
    }
    // 被挡的请求不写审计（#3239）。
    expect(await auditCount()).toBe(0);
  }

  it("未登录：302 到 /login?redirectTo=<本页>，不写库", async () => {
    const claimId = await seedQueue();
    const route = await loadRoute();

    const form = await validForm(claimId);
    // 同站、不带会话：过得了跨站检查，走到权限门禁。
    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, form, { Origin: "http://x" })),
    );

    const { status, location } = redirectOf(caught);
    expect(status).toBe(302);
    const target = new URL(location ?? "", "http://x");
    expect(target.pathname).toBe("/login");
    expect(target.searchParams.get("redirectTo")).toBe(
      `/operator/warranty-claims/${claimId}`,
    );
    await expectUntouched(claimId);
  });

  it.each(DENIED_VIEWERS)("$name：抛出 403，Claim 与返修单不变", async ({ login: loginAs }) => {
    const claimId = await seedQueue();
    const route = await loadRoute();
    const cookie = await loginAs();

    // 带一个本来会被 400 的返修费：权限在前，非财务拿不到字段错误。
    const form = await validForm(claimId);
    if (intent === "assign") {
      form.set("fee", "abc");
    }
    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, form, sameOrigin(cookie))),
    );
    expect(thrownStatus(caught)).toBe(403);

    // 发不出表单的请求体也一样：还没走到读表单就被挡，不是 400。
    const unparsable = await catchThrown(() =>
      route.action(
        actionArgs(claimId, '{"intent":"assign"}', {
          ...sameOrigin(cookie),
          "Content-Type": "application/json",
        }),
      ),
    );
    expect(thrownStatus(unparsable)).toBe(403);

    await expectUntouched(claimId);
  });

  it.each([
    ["外站 Origin", { Origin: "https://evil.example" }],
    ["只带外站 Referer（无 Origin）", { Referer: "https://evil.example/x" }],
    ["不带任何来源头", {}],
  ])("跨站 POST（%s）：抛出 403，Claim 与返修单不变", async (_label, headers) => {
    const claimId = await seedQueue();
    const route = await loadRoute();
    // 财务本人提交：403 只可能来自同源检查。
    const cookie = await financeCookie();

    const form = await validForm(claimId);
    const caught = await catchThrown(() =>
      route.action(actionArgs(claimId, form, { Cookie: cookie, ...headers })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect(thrownStatus(caught)).toBe(403);
    await expectUntouched(claimId);
  });

  it("Claim 不存在：抛出 404", async () => {
    await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    const form = intent === "assign" ? validAssignForm() : cancelForm();

    const caught = await catchThrown(() =>
      route.action(actionArgs("no-such-claim", form, sameOrigin(cookie))),
    );

    expect(thrownStatus(caught)).toBe(404);
  });
});

/** intent 字段不严格等于 assign / cancel 的几种提交（在合法表单上改）。 */
const BAD_INTENTS: ReadonlyArray<readonly [string, (form: FormData) => void]> = [
  ["缺字段", (form) => void form.delete("intent")],
  ["空串", (form) => void form.set("intent", "")],
  ["大小写变体 Assign", (form) => void form.set("intent", "Assign")],
  ["带空白", (form) => void form.set("intent", " assign ")],
  ["未知值 delete", (form) => void form.set("intent", "delete")],
  ["File", (form) => void form.set("intent", new File(["assign"], "intent"))],
  ["重复键", (form) => void form.append("intent", "assign")],
];

/**
 * from 的非法值（#2985）：照 operator.warranty-claims.test.ts 的 suffixes
 * ——大小写、空白、控制字符、路径、绝对地址、全角、空串、超长、多值，
 * 一律按没有来源处理，重定向不带 query。
 */
const FROM_SUFFIXES: readonly string[] = [
  "?from=ALL",
  "?from=%20all",
  "?from=all%20",
  "?from=%09all",
  "?from=%0Aall",
  "?from=%0Dall",
  "?from=%00",
  "?from=%7F",
  "?from=//all",
  "?from=https://evil.example",
  "?from=ａｌｌ",
  "?from=",
  `?from=${"a".repeat(400)}`,
  "?from=all&from=all",
];

describe("action：另派返修", () => {
  it("finance 另派：302 回本页，Claim 变 reassigned，落一张 assigned 的返修单，不记账", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    const ledgerBefore = await state.repo!.listLedgerEntries();

    const result = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );

    expect(redirectOf(result)).toEqual({
      status: 302,
      location: `/operator/warranty-claims/${claimId}`,
    });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect(await repairOf(claimId)).toMatchObject({
      claimId,
      jobId,
      workerId: ASSIGNEE_ID,
      fee: 5000,
      status: "assigned",
      assignedBy: FINANCE_ID,
    });
    // 只占用 Guarantee 额度、不记账（ADR 0004：返修费在 Requester 确认后入账）。
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("finance 带 ?from=all 另派：302 回带 ?from=all 的本页，来源保留", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const result = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie), "?from=all"),
    );

    expect(redirectOf(result)).toEqual({
      status: 302,
      location: `/operator/warranty-claims/${claimId}?from=all`,
    });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
  });

  it.each(FROM_SUFFIXES)("另派 %s：302 回不带 query 的本页，非法来源丢弃", async (suffix) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const result = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie), suffix),
    );

    expect(redirectOf(result)).toEqual({
      status: 302,
      location: `/operator/warranty-claims/${claimId}`,
    });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
  });

  it("timedOut 的 Claim 同样能另派：302 回本页，Claim 变 reassigned", async () => {
    await seedUsers();
    const claimId = await seedClaim({ status: "timedOut", closedAt: TIMED_OUT_AT });
    expect((await claimStatus(claimId))?.status).toBe("timedOut");
    const route = await loadRoute();
    const cookie = await financeCookie();

    const result = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );

    expect(redirectOf(result).status).toBe(302);
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect((await repairOf(claimId))?.status).toBe("assigned");
  });

  it.each(BAD_INTENTS)("intent %s：400 invalid_intent，Claim 不变、没有返修单", async (_label, mutate) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    const form = validAssignForm();
    mutate(form);

    expect(await failureOf(() => route.action(actionArgs(claimId, form, sameOrigin(cookie))))).toEqual({
      status: 400,
      data: { error: "invalid_intent" },
    });
    await expectRefusedUntouched(claimId);
  });

  it("Claim 已另派（reassigned）：再提交另派 → 409，返修单不变", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(actionArgs(claimId, validAssignForm(), sameOrigin(cookie))),
      ),
    ).toEqual({ status: 409, data: { error: "conflict" } });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect((await repairOf(claimId))?.workerId).toBe(ASSIGNEE_ID);
    expect((await repairOf(claimId))?.fee).toBe(8000);
  });

  it.each([
    ["open", []],
    ["accepted", [["open", "accepted"]]],
    [
      "repairSubmitted",
      [
        ["open", "accepted"],
        ["accepted", "repairSubmitted"],
      ],
    ],
    ["reassigned", [["open", "reassigned"]]],
  ] as const)(
    "同一 Assignment 已有别的挡住另派的 Claim（%s）：409 blocked，Claim 不变、没有返修单（#1698）",
    async (status, moves) => {
      const claimId = await seedRefused();
      // 同一 Assignment 上再落一张指定状态的（挡住另派）：store 端口直接造
      // 数（目标 Claim 已 refused，不挡再落一张；#1685 的挡住集合在 core 测）。
      const other = await seedOtherClaim(claimId);
      for (const [from, to] of moves) {
        expect(
          (await claimStore().transition(other, [from], { status: to }))
            ?.status,
        ).toBe(to);
      }
      const route = await loadRoute();
      const cookie = await financeCookie();

      expect(
        await failureOf(() =>
          route.action(
            actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
          ),
        ),
      ).toEqual({ status: 409, data: { error: "blocked" } });
      await expectRefusedUntouched(claimId);
    },
  );

  // 当前这张已不在 refused / timedOut（并发里被别处推进）时，即使同单还有
  // 一张挡住的，也是页面过期的 conflict，不是 blocked（#1698）：锁住
  // assignConflictOf 先看当前 Claim 状态的那一支。
  it("当前 Claim 已不在 refused（closed）且同单另有 open 的：409 conflict，不是 blocked（#1698）", async () => {
    const claimId = await seedRefused();
    const other = await seedOtherClaim(claimId);
    expect(
      (
        await claimStore().transition(claimId, ["refused"], {
          status: "closed",
        })
      )?.status,
    ).toBe("closed");
    expect((await claimStatus(other))?.status).toBe("open");
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
        ),
      ),
    ).toEqual({ status: 409, data: { error: "conflict" } });
    expect((await claimStatus(claimId))?.status).toBe("closed");
    expect(await repairOf(claimId)).toBeUndefined();
  });
});

describe("action：另派的字段错误（400，Claim 不变、没有返修单）", () => {
  /**
   * 被拒的返修费：格式错误与非正数（超单 Job 上限的金额从 #3448 起走
   * store 的累计超额分支、带剩余额度，见下面专门的用例）；空串 / 空白 /
   * 超长 / 控制字符（含 TAB、LF、CR、NUL、DEL）、反斜杠、非 ASCII 近形
   * 字符来自共用的恶意输入集 allMaliciousStrings（含 emptyAndLong、
   * controlChars）。
   */
  const BAD_FEES: ReadonlyArray<readonly [string, string | File | undefined]> = [
    ["0", "0"],
    ["0.00", "0.00"],
    ["负数（-1）", "-1"],
    ["不是数字（abc）", "abc"],
    ["科学计数（1e2）", "1e2"],
    ["三位小数（50.001）", "50.001"],
    ["全角数字（５０）", "５０"],
    // nonStrings 在表单里的三种形态之一：缺字段；其余两种见下面的用例。
    ["缺字段", undefined],
    ["File", new File(["50"], "fee.txt")],
    ...allMaliciousStrings.map(({ label, value }) => [label, value] as const),
  ];

  it.each(BAD_FEES)("返修费 %s：400 fee", async (_label, fee) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(claimId, assignForm({ workerId: ASSIGNEE_ID, fee }), sameOrigin(cookie)),
        ),
      ),
    ).toEqual({ status: 400, data: { error: "fee" } });
    await expectRefusedUntouched(claimId);
  });

  // 超单 Job 上限（#3448）：core 不再提前按单 Job 上限拦截，没有占用时
  // 填 120.01 / 1000000 也走 store 的累计超额分支——GuaranteeAmountError
  // 带 remainingCents（剩余额度 = 单 Job 上限 = Job 价格 120.00），action
  // 原样下发，页面用它填带金额的超额文案。
  it("超单 Job 上限（120.01、1000000 > 价格 120.00）：400 fee 带剩余额度 12000（#3448），Claim 不变、没有返修单", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    for (const fee of ["120.01", "1000000"]) {
      expect(
        await failureOf(() =>
          route.action(
            actionArgs(
              claimId,
              assignForm({ workerId: ASSIGNEE_ID, fee }),
              sameOrigin(cookie),
            ),
          ),
        ),
      ).toEqual({ status: 400, data: { error: "fee", remainingCents: 12_000 } });
    }
    await expectRefusedUntouched(claimId);
    // 命令被拒：一条审计都不落
    expect(await auditCount()).toBe(0);
  });

  // 超累计上限（core 的 store 内超额分支）—— GuaranteeAmountError 带
  // remainingCents，action 原样下发（#3447），页面用它填带金额的超额文案。
  it("超累计上限（同 Job 已出资 30.00）填 90.01：400 fee 带剩余额度 9000（#3447），Claim 不变、没有返修单", async () => {
    const claimId = await seedRefusedAfterPaidFee();
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(
            claimId,
            assignForm({ workerId: ASSIGNEE_ID, fee: "90.01" }),
            sameOrigin(cookie),
          ),
        ),
      ),
    ).toEqual({ status: 400, data: { error: "fee", remainingCents: 9_000 } });
    await expectRefusedUntouched(claimId);
    // 命令被拒：一条审计都不落
    expect(await auditCount()).toBe(0);
  });

  it.each(NON_STRING_FORMS)("返修费%s：400 fee", async (_label, mutate) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    const form = validAssignForm();
    mutate(form, "fee");

    expect(await failureOf(() => route.action(actionArgs(claimId, form, sameOrigin(cookie))))).toEqual({
      status: 400,
      data: { error: "fee" },
    });
    await expectRefusedUntouched(claimId);
  });

  /**
   * 被拒的 Worker id：账号不存在、角色不是 worker、就是原 Worker；空串 /
   * 超长 / 控制字符 / 反斜杠 / 非 ASCII 近形字符来自共用的恶意输入集。
   */
  const BAD_WORKERS: ReadonlyArray<readonly [string, string]> = [
    ["账号不存在", "worker-404"],
    ["角色是 requester", "requester-2"],
    ["角色是 operator", FINANCE_ID],
    ["就是原 Worker", ORIGINAL_WORKER_ID],
    ...allMaliciousStrings.map(({ label, value }) => [label, value] as const),
  ];

  it.each(BAD_WORKERS)("Worker（%s）：400 workerId", async (_label, workerId) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(claimId, assignForm({ workerId, fee: "50" }), sameOrigin(cookie)),
        ),
      ),
    ).toEqual({ status: 400, data: { error: "workerId" } });
    await expectRefusedUntouched(claimId);
  });

  it("目标 Worker 被 Ban：400 workerBanned（专用错误键，#3329），Claim 与返修单不变", async () => {
    await seedUsers();
    // 被 Ban 的第三名 Worker（seed 方式照 core 的 ban 用例：先落账号再 ban，
    // banWorker 对不存在的用户抛错）。
    await createUser("worker-banned", "+64210000008", "worker");
    await state.repo!.banWorker({
      workerId: "worker-banned",
      operatorId: FINANCE_ID,
      reason: "serious violation",
      expiresAt: null,
      at: RAISED_AT,
    });
    const claimId = await seedClaim();
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(
            claimId,
            assignForm({ workerId: "worker-banned", fee: "50" }),
            sameOrigin(cookie),
          ),
        ),
      ),
    ).toEqual({ status: 400, data: { error: "workerBanned" } });
    await expectRefusedUntouched(claimId);
    // 命令被拒：一条审计都不落
    expect(await auditCount()).toBe(0);
  });

  it.each(NON_STRING_FORMS)("Worker%s：400 workerId", async (_label, mutate) => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    const form = validAssignForm();
    mutate(form, "workerId");

    expect(await failureOf(() => route.action(actionArgs(claimId, form, sameOrigin(cookie))))).toEqual({
      status: 400,
      data: { error: "workerId" },
    });
    await expectRefusedUntouched(claimId);
  });

  it("返修费与 Worker 都不合法：先报 Worker（核心先校验被指派者），只有这一个错误键", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(
          actionArgs(claimId, assignForm({ workerId: ORIGINAL_WORKER_ID, fee: "abc" }), sameOrigin(cookie)),
        ),
      ),
    ).toEqual({ status: 400, data: { error: "workerId" } });
    await expectRefusedUntouched(claimId);
    expect(await auditCount()).toBe(0);
  });
});

/** 取消表单带的返修单 id 不是页面上那一张的几种提交（在合法表单上改）。 */
const BAD_REPAIR_IDS: ReadonlyArray<readonly [string, (form: FormData) => void]> = [
  ["缺字段", (form) => void form.delete("repairId")],
  ["File", (form) => void form.set("repairId", new File(["r"], "repairId"))],
  ["重复键", (form) => void form.append("repairId", "another-repair")],
  ["不存在的返修单 id", (form) => void form.set("repairId", "no-such-repair")],
];

describe("action：取消另派", () => {
  it.each([
    ["refused", "refused", undefined],
    ["timedOut", "timedOut", TIMED_OUT_AT],
    // 取消后 Claim 退回指派前的状态：refused 的退回 refused，timedOut 的保留
    // 原来的超时时刻、退回 timedOut（由 core 按 closedAt 推导，路由不写状态）。
  ] as const)(
    "finance 取消（指派前是 %s）：302 回本页，返修单变 cancelled，Claim 退回 %s，不记账",
    async (statusBefore, _statusAfter, closedAt) => {
      await seedUsers();
      const claimId = await seedClaim({ status: statusBefore, closedAt });
      await seedRepair(claimId);
      const route = await loadRoute();
      const cookie = await financeCookie();
      const ledgerBefore = await state.repo!.listLedgerEntries();
      const repairId = (await repairOf(claimId))?.id;
      if (repairId === undefined) {
        throw new Error("夹具里没有返修单");
      }

      const result = await route.action(
        actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie)),
      );

      expect(redirectOf(result)).toEqual({
        status: 302,
        location: `/operator/warranty-claims/${claimId}`,
      });
      expect((await claimStatus(claimId))?.status).toBe(statusBefore);
      const repair = await repairOf(claimId);
      expect(repair).toMatchObject({ id: repairId, status: "cancelled", cancelledBy: FINANCE_ID });
      expect(repair?.endedAt).toBeInstanceOf(Date);
      // 不记账、不退款。
      expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);

      // 重定向后的页面：Claim 回到队列（能再另派），返修单卡留着标「已取消」，
      // 取消入口消失。
      const page = await route.loader(loaderArgs(claimId, cookie));
      expect(page).toMatchObject({
        statusLabel: statusBefore === "refused" ? "Refused" : "Timed out",
        isFinance: true,
        canAssign: true,
        canCancel: false,
        repair: { id: repairId, statusLabel: "Cancelled" },
      });
      expect(buttons(renderPage(page))).toEqual(["Reassign"]);
    },
  );

  it("finance 带 ?from=all 取消：302 回带 ?from=all 的本页，来源保留", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }

    const result = await route.action(
      actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie), "?from=all"),
    );

    expect(redirectOf(result)).toEqual({
      status: 302,
      location: `/operator/warranty-claims/${claimId}?from=all`,
    });
    expect((await claimStatus(claimId))?.status).toBe("refused");
    expect(await repairOf(claimId)).toMatchObject({
      id: repairId,
      status: "cancelled",
    });
  });

  it.each(FROM_SUFFIXES)("取消 %s：302 回不带 query 的本页，非法来源丢弃", async (suffix) => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }

    const result = await route.action(
      actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie), suffix),
    );

    expect(redirectOf(result)).toEqual({
      status: 302,
      location: `/operator/warranty-claims/${claimId}`,
    });
    expect((await claimStatus(claimId))?.status).toBe("refused");
  });

  it("返修单已提交（submitted）：页面 canCancel 是 false，finance 也没有取消入口", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }
    await claimStore().submitRepair(repairId, ASSIGNED_AT);
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({
      isFinance: true,
      canAssign: false,
      canCancel: false,
      statusLabel: "Reassigned",
      repair: { id: repairId, statusLabel: "Submitted" },
    });
    const html = renderPage(page);

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim", "Reassigned repair"]);
    expect(buttons(html)).toEqual([]);
    expect(html).not.toContain("<form");
  });

  it("页面过期：带着旧返修单的 id 提交 → 409，后来另派的那张仍是 assigned", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();
    // 页面 A 打开时看到的是返修单 #1。
    const pageA = await route.loader(loaderArgs(claimId, cookie));
    const staleRepairId = shownRepairId(pageA);
    // 之后：#1 被取消，又另派了 #2（页面 A 上没见过）。
    const cancelled = await route.action(
      actionArgs(claimId, cancelForm(staleRepairId), sameOrigin(cookie)),
    );
    expect(redirectOf(cancelled).status).toBe(302);
    const reassigned = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );
    expect(redirectOf(reassigned).status).toBe(302);
    const current = await repairOf(claimId);
    expect(current?.status).toBe("assigned");
    expect(current?.id).not.toBe(staleRepairId);

    // 页面 A 上的取消按钮这时才按下。
    expect(
      await failureOf(() =>
        route.action(actionArgs(claimId, cancelForm(staleRepairId), sameOrigin(cookie))),
      ),
    ).toEqual({ status: 409, data: { error: "conflict" } });
    // #2 没被动：Claim 仍 reassigned，返修单还是 #2、仍 assigned。
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect((await repairOf(claimId))?.id).toBe(current?.id);
    expect((await repairOf(claimId))?.status).toBe("assigned");
  });

  it.each(BAD_REPAIR_IDS)("repairId %s：409，返修单不变", async (_label, mutate) => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }
    const form = cancelForm(repairId);
    mutate(form);

    expect(await failureOf(() => route.action(actionArgs(claimId, form, sameOrigin(cookie))))).toEqual({
      status: 409,
      data: { error: "conflict" },
    });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect((await repairOf(claimId))?.status).toBe("assigned");
  });

  it("返修单已提交（submitted）：409，返修单与 Claim 不变", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }
    await claimStore().submitRepair(repairId, ASSIGNED_AT);
    const route = await loadRoute();
    const cookie = await financeCookie();

    expect(
      await failureOf(() =>
        route.action(actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie))),
      ),
    ).toEqual({ status: 409, data: { error: "conflict" } });
    expect((await claimStatus(claimId))?.status).toBe("reassigned");
    expect(await repairOf(claimId)).toMatchObject({ id: repairId, status: "submitted" });
    expect(await auditCount()).toBe(0);
  });

  it("返修单已取消后重复提交：409，Claim 仍 refused", async () => {
    const claimId = await seedRefused();
    await seedRepair(claimId);
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }
    const route = await loadRoute();
    const cookie = await financeCookie();
    const first = await route.action(
      actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie)),
    );
    expect(redirectOf(first).status).toBe(302);

    expect(
      await failureOf(() =>
        route.action(actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie))),
      ),
    ).toEqual({ status: 409, data: { error: "conflict" } });
    expect((await claimStatus(claimId))?.status).toBe("refused");
    expect((await repairOf(claimId))?.status).toBe("cancelled");
  });
});

/** 手拼的详情页数据（refused 的 Claim，类型就是 loader 的返回值）。 */
const DETAIL: LoaderData = {
  lang: "en",
  // 默认队列（不带 ?from）的返回链接（#2983）。
  backHref: "/operator/warranty-claims",
  // 来源不是「全部」视图（#2985）。
  fromAll: false,
  claimId: "c-1",
  jobId: "job-1",
  title: "Garden tidy-up",
  requesterName: "Requester 1",
  workerName: "Worker 2",
  statusLabel: "Refused",
  raisedAt: "8 Dec 2026, 9:00 pm",
  description: "Tap is leaking again after the repair.",
  descriptionLangLabel: "English",
  repair: null,
  isFinance: false,
  canAssign: true,
  canCancel: false,
  // 没有别的 Claim 挡住另派（#1698）。
  blockingClaimId: null,
  // 手拼数据没有 Dispute：不出「查看 Dispute」链接（#2026）。
  hasWarrantyDispute: false,
  // 没有返修提交（#2804）：整块不渲染。
  repairSubmittedAt: null,
  repairPhotos: [],
  repairNote: null,
};

/** reassigned 的详情页数据：带一张 assigned 的返修单。 */
const ASSIGNED_REPAIR = {
  id: "repair-1",
  workerName: "Worker 1",
  fee: "NZ$80.00",
  statusLabel: "Assigned",
  assignedAt: "9 Dec 2026, 9:00 pm",
} as const;

/** 用 loader 的真实输出渲染（静态标记；关着的 <dialog> 也在标记里）。 */
function renderPage(
  loaderData: LoaderData,
  actionData?: unknown,
  // 页面地址（含 query）：另派表单的提交目标由它解析（useFormAction）。
  path = "/operator/warranty-claims/c-1",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.warranty-claims.$claimId",
      path: "/operator/warranty-claims/:claimId",
      Component: OperatorWarrantyClaimDetailPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[path]}
      hydrationData={{
        loaderData: {
          "routes/operator.warranty-claims.$claimId": loaderData,
        },
        ...(actionData === undefined
          ? {}
          : {
              actionData: { "routes/operator.warranty-claims.$claimId": actionData },
            }),
      }}
    />,
  );
}

/** 在手拼的 DETAIL 上改几项再渲染。 */
function renderDetail(
  overrides: Partial<LoaderData> = {},
  actionData?: unknown,
  path = "/operator/warranty-claims/c-1",
): string {
  return renderPage({ ...DETAIL, ...overrides }, actionData, path);
}

/** 标签里的文本（去掉嵌套标签）。 */
function text(fragment: string): string {
  return fragment.replace(/<[^>]+>/g, "");
}

/** 所有 <h1> 的文本（详情页的标题）。 */
function h1s(html: string): string[] {
  return [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)].map((match) => text(match[1]));
}

/** 所有 <h2> 的文本，不含 <dialog> 里的（那是卡片标题；弹窗的标题在 dialog 里）。 */
function h2s(html: string): string[] {
  const outsideDialogs = html.replace(/<dialog[^>]*>[\s\S]*?<\/dialog>/g, "");
  return [...outsideDialogs.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((match) =>
    text(match[1]),
  );
}

/** 所有 <button> 的文本（关着的 <dialog> 里的也在标记里）。 */
function buttons(html: string): string[] {
  return [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) =>
    text(match[1]),
  );
}

/** 所有 <a> 的 href 与文本（按出现顺序）：链接按元素断言，不在整页标记里搜。 */
function links(html: string): Array<{ href: string; label: string }> {
  return [...html.matchAll(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
    (match) => ({ href: match[1], label: text(match[2]) }),
  );
}

/** 所有 <input> 的 name（按出现顺序）。 */
function inputNames(html: string): string[] {
  return inputTags(html)
    .map((tag) => tag.match(/\sname="([^"]*)"/)?.[1])
    .filter((name): name is string => name !== undefined);
}

/** 被标成无效（aria-invalid="true"）的 <input> 的 name。 */
function invalidInputNames(html: string): string[] {
  return inputNames(
    inputTags(html)
      .filter((tag) => tag.includes('aria-invalid="true"'))
      .map((tag) => `<input${tag}>`)
      .join(""),
  );
}

/**
 * 控件用 aria-describedby 指到的各段文字（帮助、错误）：读屏软件念的就是
 * 它们。控件不存在、指向的元素找不到都直接失败。
 */
function describedTexts(html: string, inputName: string): string[] {
  const tag = inputTags(html).find(
    (candidate) => candidate.match(/\sname="([^"]*)"/)?.[1] === inputName,
  );
  if (tag === undefined) {
    throw new Error(`没有 name="${inputName}" 的控件`);
  }
  const ids = tag.match(/aria-describedby="([^"]*)"/)?.[1].split(/\s+/) ?? [];
  return ids.map((id) => {
    const fragment = html.match(
      new RegExp(`<p[^>]*\\sid="${id}"[^>]*>([\\s\\S]*?)</p>`),
    )?.[1];
    if (fragment === undefined) {
      throw new Error(`没有 id="${id}" 的说明元素`);
    }
    return text(fragment);
  });
}

function inputTags(html: string): string[] {
  return [...html.matchAll(/<input([^>]*)>/g)].map((match) => match[1]);
}

/** 所有 <form> 的属性串（另派表单的提交目标断言用）。 */
function formTags(html: string): string[] {
  return [...html.matchAll(/<form([^>]*)>/g)].map((match) => match[1]);
}

describe("action：审计（#3239）", () => {
  it("finance 另派成功补写一条审计：操作人 operator-1、动作码 warrantyRepair.assign、数据主体是被指派 Worker、对象 Claim、平台范围、无理由", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      occurredAt: expect.any(Date),
      actor: { kind: "user", userId: FINANCE_ID },
      action: "warrantyRepair.assign",
      // 数据主体是表单里的被指派 Worker（worker-1），不是原 Worker
      //（worker-2，命令返回的 WarrantyClaim.workerId）。
      subject: { type: "user", id: ASSIGNEE_ID },
      object: { type: "warrantyClaim", id: claimId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  it("finance 取消成功补写一条审计：动作码 warrantyRepair.cancel、数据主体是返修 Worker", async () => {
    await seedUsers();
    const claimId = await seedClaim();
    await seedRepair(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();
    const repairId = (await repairOf(claimId))?.id;
    if (repairId === undefined) {
      throw new Error("夹具里没有返修单");
    }

    await route.action(
      actionArgs(claimId, cancelForm(repairId), sameOrigin(cookie)),
    );

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      occurredAt: expect.any(Date),
      actor: { kind: "user", userId: FINANCE_ID },
      action: "warrantyRepair.cancel",
      // 数据主体是返修单上的 Worker（与被指派的同一个），不是原 Worker。
      subject: { type: "user", id: ASSIGNEE_ID },
      object: { type: "warrantyClaim", id: claimId },
      scopeOrganizationId: null,
      reason: null,
    });
  });

  it("general 运营另派被路由的财务门禁挡下不写审计：抛出 403，审计 0 条", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await createUserAndLogin(
      "operator-2",
      "+64210000005",
      "operator",
      "general",
    );

    // 必须带同源 Origin：否则 403 是 rejectCrossSitePost 挡的，走不到财务
    // 门禁（假通过）。命令层 assignWarrantyRepair 另有 denyIfNotFinance 兜底，
    // 两层都在 runAudited 之前 / 之内抛错，任一层挡下都不落审计。
    const caught = await catchThrown(() =>
      route.action(
        actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await auditCount()).toBe(0);
    await expectRefusedUntouched(claimId);
  });

  it("另派被业务拒绝不写审计（#3239）：已 reassigned 再提交 409，审计 0 条", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();
    await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );
    expect(await auditRows()).toHaveLength(1);

    const result = await route.action(
      actionArgs(claimId, validAssignForm(), sameOrigin(cookie)),
    );

    expect((result as { init?: ResponseInit }).init?.status).toBe(409);
    expect(await auditRows()).toHaveLength(1);
  });
});

describe("详情页（loader → 页面）：非财务的 Operator 看不到两个表单", () => {
  it.each(NON_FINANCE_OPERATORS)(
    "$name 看 refused 的 Claim：标题唯一，isFinance 是 false，没有另派表单",
    async ({ login: loginAs }) => {
      const claimId = await seedRefused();
      const route = await loadRoute();
      const cookie = await loginAs();

      // 用真实 loader 的输出渲染（不是手拼的数据）。
      const page = await route.loader(loaderArgs(claimId, cookie));
      expect(page).toMatchObject({
        claimId,
        isFinance: false,
        canAssign: true,
        canCancel: false,
        repair: null,
      });
      const html = renderPage(page);

      // 先断言标题存在且唯一，否定断言才有定位。
      expect(h1s(html)).toEqual(["Warranty claim"]);
      expect(h2s(html)).toEqual(["Claim"]);
      expect(html).not.toContain("<form");
      expect(inputNames(html)).toEqual([]);
      expect(buttons(html)).toEqual([]);
    },
  );

  it.each(NON_FINANCE_OPERATORS)(
    "$name 看 reassigned 的 Claim：标题唯一、返修单卡片在，没有取消入口",
    async ({ login: loginAs }) => {
      const claimId = await seedRefused();
      await seedRepair(claimId);
      const route = await loadRoute();
      const cookie = await loginAs();

      const page = await route.loader(loaderArgs(claimId, cookie));
      expect(page).toMatchObject({
        claimId,
        isFinance: false,
        canAssign: false,
        canCancel: true,
        statusLabel: "Reassigned",
        repair: { workerName: "Worker 1", statusLabel: "Assigned" },
      });
      const html = renderPage(page);

      expect(h1s(html)).toEqual(["Warranty claim"]);
      expect(h2s(html)).toEqual(["Claim", "Reassigned repair"]);
      expect(html).not.toContain("<form");
      expect(html).not.toContain("<dialog");
      expect(buttons(html)).toEqual([]);
    },
  );

  it("finance：refused 的 Claim 有另派表单，reassigned 的 Claim 有取消入口", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const refusedPage = await route.loader(loaderArgs(claimId, cookie));
    expect(refusedPage).toMatchObject({ isFinance: true, canAssign: true, canCancel: false });
    const refusedHtml = renderPage(refusedPage);
    expect(h1s(refusedHtml)).toEqual(["Warranty claim"]);
    expect(inputNames(refusedHtml)).toEqual(["intent", "workerId", "fee"]);

    await seedRepair(claimId);
    const reassignedPage = await route.loader(loaderArgs(claimId, cookie));
    expect(reassignedPage).toMatchObject({ isFinance: true, canAssign: false, canCancel: true });
    const reassignedHtml = renderPage(reassignedPage);
    expect(h1s(reassignedHtml)).toEqual(["Warranty claim"]);
    expect(buttons(reassignedHtml)).toEqual(["Cancel reassignment", "Cancel", "Cancel reassignment"]);
  });
});

// 返修凭证（#2804，UAT R4 G4）：Claim 卡片在 dl 后出返修块——有返修
// 提交（原 Worker 提交返修）时显示「返修提交于」时间、照片和说明；没有
// 时整块不渲染。说明只给原文（Operator 不看译文），原文语言按
// supportedLang 标出。
describe("详情页（loader → 页面）：返修凭证（#2804）", () => {
  /** 原 Worker 已提交返修的 Claim：2 张照片 + 中文说明（repairSubmitted
   *  状态，提交时间 11 Dec 2026）。 */
  async function seedRepairSubmitted(): Promise<string> {
    await seedUsers();
    return seedClaim({
      status: "repairSubmitted",
      repairSubmittedAt: SUBMITTED_AT,
      repairPhotoRefs: ["repair-photo-1", "repair-photo-2"],
      repairNote: { text: "已更换漏水接头", lang: "zh-CN" },
    });
  }

  it("有返修提交：loader 下发提交时间、2 条 /photos/ src 与说明（原文 + 原文语言），页面在 Claim 卡片里渲染三样", async () => {
    const claimId = await seedRepairSubmitted();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({
      claimId,
      // 时间是格式化好的展示串，不是 ISO 时刻。
      repairSubmittedAt: "11 Dec 2026, 9:00 pm",
      repairPhotos: [
        { src: "/photos/repair-photo-1" },
        { src: "/photos/repair-photo-2" },
      ],
      repairNote: { text: "已更换漏水接头", lang: "zh-CN" },
    });
    const html = renderPage(page);

    // 先断言 Claim 卡片存在且唯一，否定断言才有定位（#1101）。
    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim"]);
    // 时间行：标签 + 格式化好的串。
    expect(html).toContain("Repair submitted at");
    expect(html).toContain("11 Dec 2026, 9:00 pm");
    // 照片按元素数：恰好 2 张、alt 相同（「Repair photo」），包在指向
    // 原图的 <a> 里（点开大图 = 新标签页打开 /photos/<ref>）。
    const photos =
      html.match(/<a [^>]*href="(\/photos\/[^"]+)"[^>]*><img [^>]*alt="Repair photo"/g) ?? [];
    expect(photos).toHaveLength(2);
    expect(photos.every((photo) => photo.includes('target="_blank"'))).toBe(
      true,
    );
    // 说明：原文恰好一处，原文语言标出来（common.lang.zh-CN）。
    expect(html.match(/已更换漏水接头/g)).toHaveLength(1);
    expect(html).toContain("简体中文");
  });

  it("没有返修提交：loader 三项都是空值，页面没有返修块", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({
      claimId,
      repairSubmittedAt: null,
      repairPhotos: [],
      repairNote: null,
    });
    const html = renderPage(page);

    // 先断言 Claim 卡片存在且唯一，否定断言才有定位（#1101）。
    expect(h1s(html)).toEqual(["Warranty claim"]);
    // refused 的 Claim 另带财务的另派表单卡（本票不改）。
    expect(h2s(html)).toEqual(["Claim", "Reassign repair"]);
    expect(html).not.toContain("Repair submitted at");
    expect(html).not.toContain('alt="Repair photo"');
    expect(html).not.toContain("Repair note");
  });
});

describe("详情页（loader → 页面）：同一 Assignment 上另一张进行中的 Claim 挡住另派（#1698）", () => {
  it("finance：refused 的 Claim 被另一张 open 的挡住：没有另派表单，说明与那张 Claim 的链接各一次", async () => {
    const claimId = await seedRefused();
    const otherId = await seedOtherClaim(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({
      isFinance: true,
      canAssign: true,
      blockingClaimId: otherId,
    });
    const html = renderPage(page);

    // 先断言标题存在且唯一，否定断言才有定位。
    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(html).not.toContain("<form");
    expect(inputNames(html)).toEqual([]);
    // 说明文案恰好一次（此时没有 409 的 Alert）；链接按元素断言 href 与文字。
    expect(
      html.match(/Another warranty claim on this job is still in progress/g),
    ).toHaveLength(1);
    expect(links(html)).toContainEqual({
      href: `/operator/warranty-claims/${otherId}`,
      label: "Open that claim",
    });
  });

  it("finance：timedOut 的 Claim 被另一张 open 的挡住：同样没有另派表单，出说明与链接", async () => {
    await seedUsers();
    const claimId = await seedClaim({
      status: "timedOut",
      closedAt: TIMED_OUT_AT,
    });
    const otherId = await seedOtherClaim(claimId);
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({ canAssign: true, blockingClaimId: otherId });
    const html = renderPage(page);

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(html).not.toContain("<form");
    expect(inputNames(html)).toEqual([]);
    expect(
      html.match(/Another warranty claim on this job is still in progress/g),
    ).toHaveLength(1);
    expect(links(html)).toContainEqual({
      href: `/operator/warranty-claims/${otherId}`,
      label: "Open that claim",
    });
  });

  it("同一 Assignment 上别的 Claim 都已结束（closed）：loader 下发 blockingClaimId null，另派表单照常出现", async () => {
    const claimId = await seedRefused();
    await seedOtherClaim(claimId, { status: "closed", closedAt: TIMED_OUT_AT });
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));
    expect(page).toMatchObject({
      isFinance: true,
      canAssign: true,
      blockingClaimId: null,
    });
    const html = renderPage(page);

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(inputNames(html)).toEqual(["intent", "workerId", "fee"]);
    expect(html).not.toContain(
      "Another warranty claim on this job is still in progress",
    );
  });
});

describe("/operator/warranty-claims/:claimId 渲染：处理表单只对财务出现", () => {
  it("普通 Operator 看 refused 的 Claim：标题唯一，没有另派表单", () => {
    const html = renderDetail({ isFinance: false, canAssign: true });

    // 先断言标题存在且唯一，否定断言才有定位。
    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim"]);
    expect(html).not.toContain("<form");
    expect(inputNames(html)).toEqual([]);
    expect(buttons(html)).toEqual([]);
  });

  it("普通 Operator 看 reassigned 的 Claim：标题唯一、返修单卡片在，没有取消入口", () => {
    const html = renderDetail({
      isFinance: false,
      canAssign: false,
      canCancel: true,
      statusLabel: "Reassigned",
      repair: ASSIGNED_REPAIR,
    });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim", "Reassigned repair"]);
    expect(buttons(html)).toEqual([]);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<dialog");
  });

  it("财务看 refused 的 Claim：另派表单（Worker id、返修费、提交按钮）", () => {
    const html = renderDetail({ isFinance: true, canAssign: true });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim", "Reassign repair"]);
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(inputNames(html)).toEqual(["intent", "workerId", "fee"]);
    expect(html).toContain('name="intent" value="assign"');
    expect(buttons(html)).toEqual(["Reassign"]);
    // 控件都挂在可见的 label 上。
    expect(html).toContain(">Worker id</label>");
    expect(html).toContain(">Repair fee (NZD)</label>");
  });

  it("财务看被另一张 Claim 挡住的 refused：没有另派表单，出说明与那张 Claim 的链接（#1698）", () => {
    const html = renderDetail({
      isFinance: true,
      canAssign: true,
      blockingClaimId: "c-2",
    });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim"]);
    expect(html).not.toContain("<form");
    expect(inputNames(html)).toEqual([]);
    // 说明文案在页面区块里恰好一次；链接按元素断言 href 与文字。
    expect(
      html.match(/Another warranty claim on this job is still in progress/g),
    ).toHaveLength(1);
    expect(links(html)).toContainEqual({
      href: "/operator/warranty-claims/c-2",
      label: "Open that claim",
    });
  });

  it("普通 Operator 看被挡的 refused：页面不变，没有说明与链接（#1698）", () => {
    const html = renderDetail({
      isFinance: false,
      canAssign: true,
      blockingClaimId: "c-2",
    });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim"]);
    expect(html).not.toContain("<form");
    expect(html).not.toContain(
      "Another warranty claim on this job is still in progress",
    );
    expect(
      links(html).some((link) => link.href === "/operator/warranty-claims/c-2"),
    ).toBe(false);
  });

  it("财务看 reassigned 的 Claim：返修单卡片底部有取消入口，没有另派表单", () => {
    const html = renderDetail({
      isFinance: true,
      canAssign: false,
      canCancel: true,
      statusLabel: "Reassigned",
      repair: ASSIGNED_REPAIR,
    });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim", "Reassigned repair"]);
    expect(html).not.toContain("<form");
    expect(inputNames(html)).toEqual([]);
    // 入口按钮 + 弹窗里的确认按钮。
    expect(buttons(html)).toEqual(["Cancel reassignment", "Cancel", "Cancel reassignment"]);
    // 弹窗写明工单、Worker 与返修费（关着的 <dialog> 也在标记里）。
    const dialog = html.match(/<dialog[^>]*>([\s\S]*?)<\/dialog>/)?.[1] ?? "";
    expect(text(dialog)).toContain("Garden tidy-up");
    expect(text(dialog)).toContain("Worker 1");
    expect(text(dialog)).toContain("NZ$80.00");
  });

  it("返修单已提交：财务也没有取消入口", () => {
    const html = renderDetail({
      isFinance: true,
      canAssign: false,
      canCancel: false,
      statusLabel: "Reassigned",
      repair: { ...ASSIGNED_REPAIR, statusLabel: "Submitted" },
    });

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(h2s(html)).toEqual(["Claim", "Reassigned repair"]);
    expect(buttons(html)).toEqual([]);
  });

  it("字段错误落在对应的控件上：fee 只有返修费标错，workerId 只有 Worker id 标错", () => {
    const feeWrong = renderDetail({ isFinance: true, canAssign: true }, { error: "fee" });
    const workerWrong = renderDetail({ isFinance: true, canAssign: true }, { error: "workerId" });

    expect(feeWrong).toContain(
      "Enter a repair fee above NZ$0 that is no more than what is still available for this Job.",
    );
    expect(feeWrong).not.toContain("This Worker cannot be assigned.");
    expect(invalidInputNames(feeWrong)).toEqual(["fee"]);
    // 错误文字挂在返修费控件上（读屏软件经 aria-describedby 念出来），
    // Worker id 那格只有帮助文字。
    expect(describedTexts(feeWrong, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
      "Enter a repair fee above NZ$0 that is no more than what is still available for this Job.",
    ]);
    expect(describedTexts(feeWrong, "workerId")).toEqual([
      "The account id of another Worker, e.g. worker-2. It cannot be the original Worker.",
    ]);

    expect(workerWrong).toContain("This Worker cannot be assigned.");
    expect(workerWrong).not.toContain("Enter a repair fee above NZ$0");
    expect(invalidInputNames(workerWrong)).toEqual(["workerId"]);
    expect(describedTexts(workerWrong, "workerId")).toEqual([
      "The account id of another Worker, e.g. worker-2. It cannot be the original Worker.",
      "This Worker cannot be assigned. Enter the account id of another Worker; it cannot be the original Worker.",
    ]);
    expect(describedTexts(workerWrong, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
    ]);
  });

  it("fee 带剩余额度（#3447）：返修费控件挂带金额的 feeOverCap 文案，通用文案不出现", () => {
    const overCap = renderDetail(
      { isFinance: true, canAssign: true },
      { error: "fee", remainingCents: 9_000 },
    );

    // 帮助文字 + 带具体金额的超额文案（NZ$90.00），挂在返修费控件上
    //（读屏软件经 aria-describedby 念出来）；通用文案不再出现。
    expect(describedTexts(overCap, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
      "The repair fee exceeds the remaining Guarantee allowance of NZ$90.00 for this job. Enter a smaller fee and submit again.",
    ]);
    expect(overCap).not.toContain("Enter a repair fee above NZ$0");
    expect(invalidInputNames(overCap)).toEqual(["fee"]);

    // remainingCents 取 0（额度用满）也出带金额的文案：判断用
    // !== undefined 不用真值。
    const zero = renderDetail(
      { isFinance: true, canAssign: true },
      { error: "fee", remainingCents: 0 },
    );
    expect(describedTexts(zero, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
      "The repair fee exceeds the remaining Guarantee allowance of NZ$0.00 for this job. Enter a smaller fee and submit again.",
    ]);
  });

  it("fee 带剩余额度（#3448）：超单 Job 上限的报错同样挂带金额的 feeOverCap 文案，通用文案不出现", () => {
    const overSingleCap = renderDetail(
      { isFinance: true, canAssign: true },
      { error: "fee", remainingCents: 12_000 },
    );

    // 帮助文字 + 带具体金额的超额文案（NZ$120.00 = 单 Job 上限），挂在
    // 返修费控件上（读屏软件经 aria-describedby 念出来）；通用文案不再出现。
    expect(describedTexts(overSingleCap, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
      "The repair fee exceeds the remaining Guarantee allowance of NZ$120.00 for this job. Enter a smaller fee and submit again.",
    ]);
    expect(overSingleCap).not.toContain("Enter a repair fee above NZ$0");
    expect(invalidInputNames(overSingleCap)).toEqual(["fee"]);
  });

  it("zh-CN：fee 带剩余额度时整句走字典（#3447）", () => {
    const html = renderDetail(
      { lang: "zh-CN", isFinance: true, canAssign: true },
      { error: "fee", remainingCents: 9_000 },
    );

    expect(describedTexts(html, "fee")).toEqual([
      "由平台出资，发单方确认返修后支付。须大于 NZ$0，且不超过本单剩余可用的额度。",
      "返修费超过本单剩余 Guarantee 额度 NZ$90.00，请改小后重新提交。",
    ]);
    expect(html).not.toContain("请输入大于 NZ$0");
  });

  it("被 Ban 的专用错误键 workerBanned：workerId 控件挂 Ban 专用文案，不出现通用提示（#3329）", () => {
    const html = renderDetail(
      { isFinance: true, canAssign: true },
      { error: "workerBanned" },
    );

    // 帮助文字 + 新文案，顺序与通用提示时一致（aria-describedby 念出来）
    expect(describedTexts(html, "workerId")).toEqual([
      "The account id of another Worker, e.g. worker-2. It cannot be the original Worker.",
      "This Worker is currently banned and cannot be assigned.",
    ]);
    // 通用提示不再出现：两种原因各有各的话（否定断言靠上面的正面断言不空过）
    expect(html).not.toContain("This Worker cannot be assigned.");
    expect(invalidInputNames(html)).toEqual(["workerId"]);
    // 返修费控件不跟着标错
    expect(describedTexts(html, "fee")).toEqual([
      "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
    ]);
  });

  it("页面过期（409）：表单消失后冲突提示还在", () => {
    const html = renderDetail(
      { isFinance: true, canAssign: false, statusLabel: "Reassigned", repair: ASSIGNED_REPAIR },
      { error: "conflict" },
    );

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(html).not.toContain("<form");
    expect(html).toContain("This claim has changed since you opened the page.");
  });

  it("被另一张 Claim 挡住（409 blocked）：Alert 用被挡的说明，不用页面过期的提示（#1698）", () => {
    const html = renderDetail(
      { isFinance: true, canAssign: true, blockingClaimId: "c-2" },
      { error: "blocked" },
    );

    expect(h1s(html)).toEqual(["Warranty claim"]);
    expect(html).not.toContain("<form");
    expect(html).toContain(
      "Another warranty claim on this job is still in progress.",
    );
    expect(html).not.toContain(
      "This claim has changed since you opened the page.",
    );
  });

  it("zh-CN：被挡的说明与链接文字都走字典（#1698）", () => {
    const html = renderDetail({
      lang: "zh-CN",
      isFinance: true,
      canAssign: true,
      blockingClaimId: "c-2",
    });

    expect(html).toContain(
      "这张单上已有另一张进行中的返修申请，处理完才能另派",
    );
    expect(links(html)).toContainEqual({
      href: "/operator/warranty-claims/c-2",
      label: "查看那张申请",
    });
  });

  it("zh-CN：另派、取消的文案都走字典", () => {
    const refused = renderDetail({ lang: "zh-CN", isFinance: true, canAssign: true });
    const reassigned = renderDetail({
      lang: "zh-CN",
      isFinance: true,
      canAssign: false,
      canCancel: true,
      repair: ASSIGNED_REPAIR,
    });

    expect(h2s(refused)).toEqual(["申请", "另派返修"]);
    expect(buttons(refused)).toEqual(["另派"]);
    expect(refused).toContain(">工人 id</label>");
    expect(refused).toContain(">返修费（NZD）</label>");
    expect(buttons(reassigned)).toEqual(["取消另派", "取消", "取消另派"]);
  });
});

describe("claimDetailHref（动作后回本页的地址，#2985）", () => {
  it("from 是 all：带常量 ?from=all，重定向与取消提交的来源保留", () => {
    expect(claimDetailHref("c-1", true)).toBe(
      "/operator/warranty-claims/c-1?from=all",
    );
  });

  it("from 不是 all：不带 query，地址与现状一致", () => {
    expect(claimDetailHref("c-1", false)).toBe("/operator/warranty-claims/c-1");
  });

  it("claimId 转义后再拼：id 不直接进地址", () => {
    expect(claimDetailHref("c 1", true)).toBe(
      "/operator/warranty-claims/c%201?from=all",
    );
  });
});

describe("loader 下发来源（#2985）", () => {
  it("带 ?from=all：fromAll 是 true，返回链接指向 ?view=all", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie, "?from=all"));

    expect(page.fromAll).toBe(true);
    expect(page.backHref).toBe("/operator/warranty-claims?view=all");
  });

  it("不带 from：fromAll 是 false，返回链接指向默认队列", async () => {
    const claimId = await seedRefused();
    const route = await loadRoute();
    const cookie = await financeCookie();

    const page = await route.loader(loaderArgs(claimId, cookie));

    expect(page.fromAll).toBe(false);
    expect(page.backHref).toBe("/operator/warranty-claims");
  });
});

describe("渲染：另派表单的提交目标沿用来源（#2985）", () => {
  /** 另派表单的 action 属性（页面上恰好一个 <form> 时）。 */
  function formAction(html: string): string | undefined {
    expect(formTags(html)).toHaveLength(1);
    return formTags(html)[0].match(/\saction="([^"]*)"/)?.[1];
  }

  it("带 ?from=all：提交目标带 ?from=all，返回链接指向 ?view=all", () => {
    const html = renderDetail(
      {
        fromAll: true,
        backHref: "/operator/warranty-claims?view=all",
        isFinance: true,
        canAssign: true,
      },
      undefined,
      "/operator/warranty-claims/c-1?from=all",
    );

    expect(links(html)).toContainEqual({
      href: "/operator/warranty-claims?view=all",
      label: "Back to warranty claims",
    });
    // <Form> 没写 action：useFormAction 沿用当前 query，来源随提交带给
    // action（无 action 时解析不出目标、POST 发不出去的问题只出现在
    // useSubmit 的显式 action 上）。
    expect(formAction(html)).toBe("/operator/warranty-claims/c-1?from=all");
  });

  it("不带 from：提交目标不带 query，返回链接指向默认队列", () => {
    const html = renderDetail({ isFinance: true, canAssign: true });

    expect(links(html)).toContainEqual({
      href: "/operator/warranty-claims",
      label: "Back to warranty claims",
    });
    expect(formAction(html)).toBe("/operator/warranty-claims/c-1");
  });
});

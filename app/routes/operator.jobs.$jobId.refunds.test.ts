// /operator/jobs/:jobId/refunds 的 loader / action 契约（#2094，退款对账
// 4/5）：财务门禁（ADR 0006——未登录 302 到登录页，Worker / Requester /
// general Operator / 未设权限的 Operator 403，页面与 .data 请求都挡，权限
// 列脏值按 general）、confirmed 二次确认的服务端门禁（缺 / 空串 / 大小写
// 变体 / 重复键一律 400，不进 core）、原因的严格清洗（parseStrictText 挡
// 零宽字符）、成功登记写 gateway_refunds + 审计（执行人 / 原因 / 退款号
// 都对）、同一个退款号重复登记被拒、core 各拒绝码到状态码与字段的映射。
// 拒绝路径一律不写库（withoutWrite 同时回归账本、gateway_refunds 与审计
// 三处）。repository.server / marketplace.server 换成内存 fake（写法同
// operator.recoveries.test.ts；marketplace 包 withInstantPayment，口径同
// refund-registration.test.ts——登记要向网关核对「退款在该 Job 首次付款
// 的 PaymentIntent 上」，必须先走一次真实发布收款）。
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs.$jobId.refunds";
import type { InMemoryDisputeStore } from "../core/dispute";
import {
  FakeClock,
  FakePaymentGateway,
  InMemoryRepository,
} from "../core/fakes";
import type {
  ExternalRefundRegistration,
  GatewayRefundPartRecord,
  GatewayRefundStatus,
  GatewayRefundVoidInput,
  GuaranteeOfflineTransfer,
} from "../core/ports";
import type { Cents } from "../core/money";
import { InMemoryAuditLog } from "../core/audit-log";
import { formatDateTime } from "../i18n/datetime";
import { countingProxy } from "../test/counting-proxy";
import {
  controlChars,
  emptyAndLong,
  nonStrings,
} from "../test/malicious-inputs";

/** 测试用的仓库：暴露 protected 的审计记录列表（口径同
 * refund-registration.test.ts，不改端口、在测试文件里写子类出口）。 */
class TestRepository extends InMemoryRepository {
  /** 审计表 gateway_refund_registrations 的测试出口。 */
  externalRefundRegistrationList(): readonly ExternalRefundRegistration[] {
    return this.externalRefundRegistrations;
  }

  /** 作废记录 gateway_refund_voids 的测试出口（#2371，口径同
   * refund-void.test.ts 的 voidList）。 */
  voidList(): readonly GatewayRefundVoidInput[] {
    return [...this.gatewayRefundVoids];
  }

  /** 未作废的退款拆分 gateway_refund_parts 的测试出口。 */
  partList(): readonly GatewayRefundPartRecord[] {
    return [...this.gatewayRefundParts.values()];
  }

  /** 线下转账登记 guarantee_offline_transfers 的测试出口（#3057）。 */
  offlineTransferList(): readonly GuaranteeOfflineTransfer[] {
    return [...this.guaranteeOfflineTransfers.values()];
  }
}

const state = vi.hoisted(() => ({
  repo: undefined as TestRepository | undefined,
  clock: undefined as FakeClock | undefined,
  gateway: undefined as FakePaymentGateway | undefined,
  // getServerDisputes 与测试共用的 store（#2735）：懒建挂到 state，
  // beforeEach 清掉即与 repo 同轮换新（写法同
  // operator.disputes.$assignmentId.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  // 审计走共享 InMemoryAuditLog（写法同 operator.workers.test.ts）：
  // beforeEach 里现建，mock 的 ??= 与它共用同一份，测试直接读 state.audit
  // 断言写入的记录；时钟固定 AUDIT_NOW、逐条 +1s，发生时刻有确定值。
  audit: undefined as InMemoryAuditLog | undefined,
  tick: 0,
}));

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  return {
    getServerAuditLog: () =>
      (state.audit ??= new InMemoryAuditLog({
        now: () => new Date(AUDIT_NOW_MS + state.tick++ * 1000),
      })),
  };
});

vi.mock("../db/repository.server", async () => {
  return {
    getServerRepository: () => (state.repo ??= new TestRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createMarketplace } = await import("../core/marketplace");
  const { withInstantPayment } = await import("../core/fakes/instant-payment");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
  } = await import("../core/fakes");
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  return {
    // 详情拼装 loadOperatorJobDetail 的 No-show 裁定读取（#2735）：与
    // marketplace 共用同一个 repo，store 随 beforeEach 换 repo 重建。
    getServerDisputes: () =>
      createDisputes({
        clock: new FakeClock(new Date()),
        repo: state.repo!,
        store: (state.disputeStore ??= new InMemoryDisputeStore(state.repo!)),
        photos: new InMemoryPhotoStore(),
      }),
    getServerMarketplace: () =>
      withInstantPayment(
        createMarketplace({
          clock: (state.clock ??= new FakeClock(new Date())),
          repo: (state.repo ??= new TestRepository()),
          payments: (state.gateway ??= new FakePaymentGateway()),
          notifier: new FakeNotifier(),
          photos: new InMemoryPhotoStore(),
          sms: new FakeSmsSender(),
        }),
      ),
  };
});

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-19T08:00:00.000Z");
const END = new Date("2026-12-20T12:00:00.000Z");
const REASON = "Refunded manually in the Stripe dashboard";
const AUDIT_NOW_MS = Date.parse("2026-12-27T05:00:00Z");

/** 审计记录的 id 形状（写法同 operator.workers.test.ts）。 */
const AUDIT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function loadRoutes() {
  vi.resetModules();
  const route = await import("./operator.jobs.$jobId.refunds");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function pageUrl(jobId: string): string {
  return `http://x/operator/jobs/${jobId}/refunds`;
}

function dataUrl(jobId: string): string {
  return `${pageUrl(jobId)}.data`;
}

function loaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
  url?: string,
): Route.LoaderArgs {
  return {
    request: new Request(url ?? pageUrl(jobId), { headers }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

/** action 的请求参数：POST 表单，Origin 默认同站；noOrigin 供「只带外站
 *  Referer」的用例去掉它（headers 展开只能覆盖不能删除）。 */
function actionArgs(
  jobId: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { url?: string; noOrigin?: boolean } = {},
): Route.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? pageUrl(jobId), {
      method: "post",
      body,
      headers: { ...base, ...headers },
    }),
    params: { jobId },
    context: {},
  } as Route.ActionArgs;
}

/** 把 loader / action 抛出的重定向 / 403 / 404 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 拒绝路径的写库回归网：跑完一次调用，账本、gateway_refunds、审计登记、
 *  作废记录、退款拆分与线下转账登记六处都没写（防回归成先写库后判权限 /
 *  先记账后拒绝；#2371 起加上 gateway_refund_voids 与 gateway_refund_parts，
 *  #3057 起加上 guarantee_offline_transfers）。 */
async function withoutWrite(fn: () => Promise<unknown>) {
  const ledger = await state.repo!.listLedgerEntries();
  const refunds = await state.repo!.listGatewayRefunds();
  const registrations = [...state.repo!.externalRefundRegistrationList()];
  const voids = [...state.repo!.voidList()];
  const parts = [...state.repo!.partList()];
  const offlineTransfers = [...state.repo!.offlineTransferList()];
  await fn();
  expect(await state.repo!.listLedgerEntries()).toEqual(ledger);
  expect(await state.repo!.listGatewayRefunds()).toEqual(refunds);
  expect([...state.repo!.externalRefundRegistrationList()]).toEqual(
    registrations,
  );
  expect([...state.repo!.voidList()]).toEqual(voids);
  expect([...state.repo!.partList()]).toEqual(parts);
  expect([...state.repo!.offlineTransferList()]).toEqual(offlineTransfers);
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

async function generalCookie(): Promise<string> {
  return createOperator("operator-2", "+64210000005", "general");
}

/**
 * 发布一张已付款的 Job（口径同 refund-registration.test.ts 的 publishPaid：
 * withInstantPayment 只落账转 open，不把 Fake 意图改成 succeeded）。
 * publishedBy 传值即组织单（ADR 0007）：requesterId 是 Organization id。
 */
async function setupPaidJob(requesterId = "requester-1", publishedBy?: string) {
  const { getServerMarketplace } = await import("../core/marketplace.server");
  const marketplace = getServerMarketplace();
  const payments = state.gateway!;
  const job = await marketplace.publishJob({
    requesterId,
    ...(publishedBy === undefined ? {} : { publishedBy }),
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: { start: START, end: END },
  });
  const intent = payments.paymentIntents.find((item) => item.jobId === job.id);
  if (intent === undefined) {
    throw new Error(`payment intent for job ${job.id} not found`);
  }
  await payments.succeed(intent.id);
  return { jobId: job.id, intentId: intent.id };
}

/** 不经业务命令、直接在账本里造一条退给 Requester 的分录（口径同
 * refund-registration.test.ts）：listRegistrableRefundEntries 认的形状。 */
function appendRefundEntry(
  jobId: string,
  overrides: {
    from?: string;
    to?: string;
    amount?: number;
    memo?: string;
  } = {},
) {
  return state.repo!.appendLedgerEntry({
    at: NOW,
    from: overrides.from ?? `SECURED:${jobId}`,
    to: overrides.to ?? "REQUESTER:requester-1",
    amount: overrides.amount ?? 10_000,
    jobId,
    memo: overrides.memo ?? "Refund Secured Amount",
  });
}

/** Stripe 形状的退款号：re_ 后跟 32 个十六进制字符。 */
function refundIdLike(): string {
  return `re_${randomUUID().replaceAll("-", "")}`;
}

/** 在网关上造一笔已成功、退在该 Job 首次付款上的外退款。 */
function seedGatewayRefund(
  intentId: string,
  amount: number,
  status: GatewayRefundStatus = "succeeded",
): string {
  const refundId = refundIdLike();
  state.gateway!.seedExternalRefund({
    id: refundId,
    paymentIntentId: intentId,
    amount,
    status,
  });
  return refundId;
}

/**
 * 标准种子：已付款的 Job + 一条金额 10_000 的待登记退款分录（工单价格）
 * + 网关上一笔金额相等、已成功的外退款。除成功用例外的每条用例从这里
 * 出发，改坏一个字段制造对应的拒绝。
 */
async function seedRegistrable() {
  const { jobId, intentId } = await setupPaidJob();
  const entry = await appendRefundEntry(jobId);
  const refundId = seedGatewayRefund(intentId, 10_000);
  return { jobId, intentId, entryId: entry.id, refundId };
}

/** 拆分路径 amountMismatch 的完整文案（#2309，渲染测试同一口径）。 */
const SPLIT_MISMATCH_EN =
  "For a split entry, each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount. Check the refund against that amount.";
const SPLIT_MISMATCH_ZH =
  "拆分登记的分录，每笔退款应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，请按这个金额核对。";

/**
 * 拆分路径种子（#2096 / #2309，照 refund-registration.test.ts 的
 * seedSplitRegistrable 移植）：已付款的 Job（首次付款 PI）+ 一笔在分录
 * 产生前已生效、PI 已 succeeded 的加价 Top-up（实收 5_280）+ 一条金额
 * 10_000 的工单价格退款分录（path = split）+ 网关上一笔退在 Top-up PI
 * 上的外退款（默认 5_280 = 该来源本应退的金额）。
 */
async function seedSplitRegistrable(overrides: { refundAmount?: number } = {}) {
  const { jobId, intentId } = await setupPaidJob();
  const repo = state.repo!;
  const payments = state.gateway!;
  const saved = await repo.savePendingTopUp({
    jobId,
    kind: "price_change",
    newPrice: 10_000 + 5_000,
    amount: 5_000,
    fee: 280,
  });
  const topUpIntent = await payments.createTopUpPaymentIntent({
    jobId,
    topUpId: saved.id,
    amount: 5_000 + 280,
  });
  await payments.succeed(topUpIntent.id);
  await repo.setTopUpPaymentIntent(saved.id, topUpIntent.id);
  const applied = await repo.applyTopUpPriceChange(
    saved.id,
    { status: "open", price: 10_000 },
    [],
    new Date(NOW.getTime() - 60_000),
  );
  // Top-up 确实生效：否则后面的断言说明不了拆分路径
  expect(applied).toBeDefined();
  const entry = await appendRefundEntry(jobId);
  const refundId = seedGatewayRefund(
    topUpIntent.id,
    overrides.refundAmount ?? 5_280,
  );
  return {
    jobId,
    intentId,
    topUpIntentId: topUpIntent.id,
    entryId: entry.id,
    refundId,
  };
}

/** 一份登记表单（默认全合法）。 */
function refundForm(
  fields: {
    ledgerEntryId?: string;
    refundId?: string;
    reason?: string;
    confirmed?: string;
    dropConfirmed?: boolean;
    /** 差额确认（#2334）：缺省不带（未确认），给值就 set 一个。 */
    acceptShortfall?: string;
  } = {},
): FormData {
  const form = new FormData();
  form.set("ledgerEntryId", fields.ledgerEntryId ?? "entry-x");
  form.set("refundId", fields.refundId ?? "re_abc123");
  form.set("reason", fields.reason ?? REASON);
  if (fields.acceptShortfall !== undefined) {
    form.set("acceptShortfall", fields.acceptShortfall);
  }
  if (!fields.dropConfirmed) {
    form.set("confirmed", fields.confirmed ?? "yes");
  }
  return form;
}

/** 造一条平台退款（gateway_refunds）加可选的指定状态退款事件，挂在
 *  jobId 名下的一条（可复用已有）分录上（口径同 refund-void.test.ts 的
 *  seedRefund）。createdAt 相对真实当前时间往回拨：路由的「当前时刻」
 *  用 new Date()（FakeClock 管不到 loader 的 voidable 计算），满 / 不满
 *  24 小时全靠这个拨回去的量；core 的 24 小时判断用的是注入的
 *  FakeClock，所以这里把它也 set 到真实当前时刻，两条时间线对齐。 */
async function seedVoidableRefund(
  jobId: string,
  status: GatewayRefundStatus | null,
  hoursAgo: number,
  reuseEntryId?: string,
) {
  const entryId = reuseEntryId ?? (await appendRefundEntry(jobId)).id;
  const refundId = refundIdLike();
  const createdAt = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
  state.clock!.set(new Date());
  await state.repo!.recordGatewayRefund({
    ledgerEntryId: entryId,
    jobId,
    paymentIntentId: "pi_void",
    amount: 5_000,
    reference: refundId,
    createdAt,
  });
  if (status !== null) {
    await state.repo!.recordGatewayRefundEvent({
      refundId,
      paymentIntentId: "pi_void",
      amount: 5_000,
      origin: "platform",
      status,
      at: createdAt,
    });
  }
  return { entryId, refundId, createdAt };
}

/** 一份作废表单（intent=void，默认全合法）。 */
function voidForm(
  fields: {
    ledgerEntryId?: string;
    refundId?: string;
    reason?: string;
    confirmed?: string;
    dropConfirmed?: boolean;
    /** 缺省带 intent=void；去掉后同一份表单走原登记分支。 */
    dropIntent?: boolean;
  } = {},
): FormData {
  const form = new FormData();
  if (!fields.dropIntent) {
    form.set("intent", "void");
  }
  form.set("ledgerEntryId", fields.ledgerEntryId ?? "entry-x");
  form.set("refundId", fields.refundId ?? "re_abc123");
  form.set("reason", fields.reason ?? REASON);
  if (!fields.dropConfirmed) {
    form.set("confirmed", fields.confirmed ?? "yes");
  }
  return form;
}

type ActionData = { data: unknown; init?: ResponseInit };

beforeEach(() => {
  state.repo = new TestRepository();
  state.clock = new FakeClock(NOW);
  state.gateway = new FakePaymentGateway();
  // Dispute store 绑着旧 repo：随 repo 一起重建（#2735 加的 getServerDisputes）。
  state.disputeStore = undefined;
  // 审计单例现建、时钟逐条 +1s 从头计（写法同 operator.workers.test.ts）。
  state.tick = 0;
  state.audit = new InMemoryAuditLog({
    now: () => new Date(AUDIT_NOW_MS + state.tick++ * 1000),
  });
});

// vi.spyOn 用完就还原：不还原的话替身会漏到后面的用例（口径同
// refund-registration.test.ts）。
afterEach(() => {
  vi.restoreAllMocks();
});

describe("/operator/jobs/:jobId/refunds loader：财务门禁", () => {
  it("未登录：302 到登录页", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();

    const caught = await catchThrown(() => route.loader(loaderArgs(jobId)));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(
      /^\/login\?redirectTo=%2Foperator%2Fjobs%2F/,
    );
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    ["general Operator", () => generalCookie()],
    [
      "未设权限的 Operator",
      () => createOperator("operator-none", "+64219941099"),
    ],
  ])("%s：403（登记只归财务，ADR 0006）", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await login();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(jobId, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    ["general Operator", () => generalCookie()],
  ])("%s 用 .data 请求：同样 403", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await login();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(jobId, { Cookie: cookie }, dataUrl(jobId))),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 权限列脏值：绕过 createUser 的 fail-closed 校验，让 getUser 返回脏值
  // （模拟库里已有的脏数据）。requireOperator 必须严格比较 "finance"。
  it.each([
    ['"Finance"（大小写不对）', "Finance"],
    ['" finance "（带空白）', " finance "],
    ['"admin"（非法值）', "admin"],
    ["null（空值）", null],
  ])("权限列为 %s 的 Operator：403", async (_label, permission) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(jobId, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("finance Operator：放行，jobTitle 与 lang 下发，没有分录时 entries 为空", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.jobTitle).toBe("Move a fridge");
    expect(data.lang).toBe("en");
    expect(data.entries).toEqual([]);
  });

  it("不存在的 Job id：404（口径照详情页）", async () => {
    const { route } = await loadRoutes();
    await setupPaidJob();
    const cookie = await financeCookie();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-job", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("/operator/jobs/:jobId/refunds loader：待登记分录列表", () => {
  // #2139：整单退款是两条分录（工单价格 + 平台服务费），每条都要带来源
  // 标签与金额显示出来，财务在 Stripe 后台按分录逐条退。#2196：下发
  // source（按 from 账户判定），不再下发 memo 原文。
  it("工单价格与平台服务费两条分录都列出：id、source、金额、时间都下发，不下发 memo", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const secured = await appendRefundEntry(jobId);
    const fee = await appendRefundEntry(jobId, {
      from: "FEE",
      amount: 1_100,
      memo: "Refund Service Fee",
    });
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    // toEqual 整对象比对：多出 memo 键（或别的键）都会失败。
    expect(data.entries).toEqual([
      {
        id: secured.id,
        source: "jobPrice",
        amount: 10_000,
        at: formatDateTime(NOW, "en"),
        path: "original",
        registeredAmount: 0,
        remainingAmount: 10_000,
      },
      {
        id: fee.id,
        source: "serviceFee",
        amount: 1_100,
        at: formatDateTime(NOW, "en"),
        path: "original",
        registeredAmount: 0,
        remainingAmount: 1_100,
      },
    ]);
  });

  it("别的 Job 的分录不出现；已有网关记录的分录不出现", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId } = await setupPaidJob();
    await appendRefundEntry(jobId);
    const recorded = await appendRefundEntry(jobId);
    await state.repo!.recordGatewayRefund({
      ledgerEntryId: recorded.id,
      jobId,
      paymentIntentId: intentId,
      amount: 10_000,
      reference: refundIdLike(),
    });
    const other = await setupPaidJob("requester-2");
    await appendRefundEntry(other.jobId);
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]!.source).toBe("jobPrice");
  });
});

describe("/operator/jobs/:jobId/refunds action：门禁", () => {
  // 拒绝路径都先落一条可登记分录：任何「先写库后拒绝」的回归都会被
  // withoutWrite 抓住。
  it("未登录：302 到登录页，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(actionArgs(jobId, refundForm({ ledgerEntryId: entryId }))),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    ["general Operator", () => generalCookie()],
    [
      "未设权限的 Operator",
      () => createOperator("operator-none", "+64219941099"),
    ],
  ])("%s：403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(jobId, refundForm({ ledgerEntryId: entryId }), {
            Cookie: cookie,
          }),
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
    ["general Operator", () => generalCookie()],
  ])("%s 用 .data 请求：403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            refundForm({ ledgerEntryId: entryId }),
            { Cookie: cookie },
            { url: dataUrl(jobId) },
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 坏表单也必须先 403：路由层的财务门禁在表单校验之前（跨站 → 权限 →
  // 表单）。合法表单会被命令层 denyIfNotFinance 兜住，锁不住路由层门禁，
  // 所以这里专门提交坏表单——门禁漏掉时会拿到 400 而不是 403。
  it.each(
    [
      [
        "Worker",
        () => createUserAndLogin("worker-1", "+64210000002", "worker"),
      ],
      [
        "Requester",
        () => createUserAndLogin("requester-1", "+64210000001", "requester"),
      ],
      ["general Operator", () => generalCookie()],
    ].flatMap(([label, login]) =>
      [
        ["缺 confirmed", { dropConfirmed: true }],
        ["空原因", { reason: "" }],
      ].map(
        ([formLabel, fields]) => [label, formLabel, login, fields] as const,
      ),
    ),
  )(
    "%s 提交坏表单（%s）：仍是 403，不写库",
    async (_label, _formLabel, login, fields) => {
      const { route } = await loadRoutes();
      const { jobId, entryId } = await seedRegistrable();
      const cookie = await (login as () => Promise<string>)();

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(
              jobId,
              refundForm({
                ledgerEntryId: entryId,
                ...(fields as { dropConfirmed?: boolean; reason?: string }),
              }),
              { Cookie: cookie },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  // 权限列脏值（写库路径同样要挡）：requireOperator 必须严格比较 "finance"。
  it.each(
    [
      ['"Finance"（大小写不对）', "Finance"],
      ['" finance "（带空白）', " finance "],
      ['"admin"（非法值）', "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [pageUrl("job-x"), dataUrl("job-x")].map(
        (url) => [label, url, permission] as const,
      ),
    ),
  )(
    "权限列为 %s 的 Operator POST %s：403，不写库",
    async (_label, url, permission) => {
      const { route } = await loadRoutes();
      const { jobId, entryId } = await seedRegistrable();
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
          route.action(
            actionArgs(
              jobId,
              refundForm({ ledgerEntryId: entryId }),
              { Cookie: cookie },
              { url },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  it("跨站 POST（外站 Origin）：抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(jobId, refundForm({ ledgerEntryId: entryId }), {
            Cookie: cookie,
            Origin: "http://evil",
          }),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("只带外站 Referer（无 Origin）的 POST：同样抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            refundForm({ ledgerEntryId: entryId }),
            { Cookie: cookie, Referer: "http://evil" },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("未登录 + 外站 Origin 的 POST：403 而不是 302（跨站检查在权限之前）", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(jobId, refundForm({ ledgerEntryId: entryId }), {
            Origin: "http://evil",
          }),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("不带任何来源头的 POST：403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            refundForm({ ledgerEntryId: entryId }),
            { Cookie: cookie },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：confirmed 二次确认门禁", () => {
  // 服务端的二次确认（票面）：confirmed 不是严格相等的 "yes" 一律 400、
  // 不进 core、不写库。前端首提交只弹确认框，用户确认后才带 confirmed=yes。
  it.each([
    ["缺 confirmed", { dropConfirmed: true }],
    ["confirmed 空串", { confirmed: "" }],
    ["confirmed 大小写变体 YES", { confirmed: "YES" }],
    ["confirmed 是别的值 no", { confirmed: "no" }],
  ])("%s：400 unconfirmed，不写库", async (_label, fields) => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: entryId, ...fields }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "unconfirmed" });
      expect(result.init?.status).toBe(400);
    });
  });

  it("confirmed 重复键（yes + no）：400 unconfirmed，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    const form = refundForm({ ledgerEntryId: entryId });
    form.append("confirmed", "no");

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, form, { Cookie: cookie }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "unconfirmed" });
      expect(result.init?.status).toBe(400);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：部分退款的差额确认（#2334，#2274）", () => {
  // 部分退款种子：分录 10_000、网关退款 9_900（差 100）。等额种子在这里
  // 反而是坏种子——等额走的是登记成功路径，不出确认步骤。
  async function seedPartialRegistrable() {
    const { jobId, intentId } = await setupPaidJob();
    const entry = await appendRefundEntry(jobId);
    const refundId = seedGatewayRefund(intentId, 9_900);
    return { jobId, intentId, entryId: entry.id, refundId };
  }

  /** 差额确认路径的三张表回归：登记记录、gateway_refunds 与差额表都为
   *  空（withoutWrite 不查差额表，这里补上）。 */
  async function expectNoRecords(jobId: string) {
    expect(state.repo!.externalRefundRegistrationList()).toEqual([]);
    expect(await state.repo!.listGatewayRefunds()).toEqual([]);
    expect(await state.repo!.listGatewayRefundOutcomes([jobId])).toEqual({
      refunds: [],
      shortfalls: [],
    });
  }

  it("未确认（缺 acceptShortfall）提交部分退款：400 待确认结果带退款金额与差额，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedPartialRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({
        pendingShortfall: true,
        refundAmount: 9_900,
        shortfall: 100,
      });
      expect(result.init?.status).toBe(400);
    });

    await expectNoRecords(jobId);
  });

  it("acceptShortfall=yes：登记成功，gateway_refunds 与差额表各一条，分录从列表消失", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId, entryId, refundId } =
      await seedPartialRegistrable();
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({
          ledgerEntryId: entryId,
          refundId,
          acceptShortfall: "yes",
        }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toBeNull();

    const refunds = await state.repo!.listGatewayRefunds();
    expect(refunds).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: intentId,
        amount: 9_900,
        reference: refundId,
        createdAt: NOW,
      },
    ]);
    expect(await state.repo!.listGatewayRefundOutcomes([jobId])).toEqual({
      refunds,
      shortfalls: [
        {
          ledgerEntryId: entryId,
          jobId,
          paymentIntentId: intentId,
          entryAmount: 10_000,
          refundedAmount: 9_900,
          shortfall: 100,
        },
      ],
    });

    // 分录从列表消失（loader 重新口径后不再返回它）。
    const { route: fresh } = await loadRoutes();
    const data = await fresh.loader(loaderArgs(jobId, { Cookie: cookie }));
    expect(data.entries).toEqual([]);
  });

  // #2334 票面：acceptShortfall 只认恰为 "yes"，缺失、空串、大小写变体、
  // 带空格都按未确认处理——仍返回待确认结果，不写库。
  it.each([
    ["缺 acceptShortfall", { acceptShortfall: undefined }],
    ["acceptShortfall 空串", { acceptShortfall: "" }],
    ["acceptShortfall 大小写变体 YES", { acceptShortfall: "YES" }],
    ['acceptShortfall 带空格 " yes"', { acceptShortfall: " yes" }],
    ['acceptShortfall 带空格 "yes "', { acceptShortfall: "yes " }],
  ])("%s：仍返回待确认结果，不写库", async (_label, fields) => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedPartialRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({
            ledgerEntryId: entryId,
            refundId,
            ...(fields as { acceptShortfall?: string }),
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        pendingShortfall: true,
        refundAmount: 9_900,
        shortfall: 100,
      });
      expect(result.init?.status).toBe(400);
    });

    await expectNoRecords(jobId);
  });

  it("acceptShortfall 重复键（yes + yes）：按未确认处理，仍返回待确认结果，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedPartialRegistrable();
    const cookie = await financeCookie();
    const form = refundForm({
      ledgerEntryId: entryId,
      refundId,
      acceptShortfall: "yes",
    });
    form.append("acceptShortfall", "yes");

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, form, { Cookie: cookie }),
      )) as ActionData;

      expect(result.data).toEqual({
        pendingShortfall: true,
        refundAmount: 9_900,
        shortfall: 100,
      });
      expect(result.init?.status).toBe(400);
    });

    await expectNoRecords(jobId);
  });

  // #2339 代理验收补充：第二次提交重新向网关核对，以网关金额为准；页面
  // 夹带的金额 / 差额字段不被当成事实。
  it("确认后再提交时网关金额已变：按网关当前金额登记，页面夹带的金额与差额字段被忽略（#2339 代理验收补充）", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId, entryId, refundId } =
      await seedPartialRegistrable();
    const cookie = await financeCookie();

    const first = (await route.action(
      actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(first.data).toEqual({
      pendingShortfall: true,
      refundAmount: 9_900,
      shortfall: 100,
    });

    const original = state.gateway!.getRefund.bind(state.gateway!);
    vi.spyOn(state.gateway!, "getRefund").mockImplementation(async (id) => {
      const info = await original(id);
      return info === undefined ? undefined : { ...info, amount: 9_800 };
    });
    const form = refundForm({
      ledgerEntryId: entryId,
      refundId,
      acceptShortfall: "yes",
    });
    form.set("refundAmount", "9900");
    form.set("shortfall", "100");
    form.set("amount", "9900");
    const second = (await route.action(
      actionArgs(jobId, form, { Cookie: cookie }),
    )) as ActionData;
    expect(second.data).toBeNull();

    const outcomes = await state.repo!.listGatewayRefundOutcomes([jobId]);
    expect(outcomes.refunds.map((r) => r.amount)).toEqual([9_800]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: intentId,
        entryAmount: 10_000,
        refundedAmount: 9_800,
        shortfall: 200,
      },
    ]);
  });

  it("core 要求确认差额但分录已不在待登记列表（并发登记走）：400 amountMismatch，不出确认步骤、不 500（#2339 代理验收补充）", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedPartialRegistrable();
    const cookie = await financeCookie();
    const original = state.repo!.listRegistrableRefundEntries.bind(state.repo!);
    let calls = 0;
    vi.spyOn(state.repo!, "listRegistrableRefundEntries").mockImplementation(
      async (id) => {
        calls += 1;
        // core 第一次查到分录并抛待确认；路由补算差额那次查不到
        return calls === 1 ? original(id) : [];
      },
    );

    const result = (await route.action(
      actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(calls).toBe(2);
    expect(result.data).toEqual({ error: "amountMismatch", field: "refundId" });
    expect(result.init?.status).toBe(400);
    await expectNoRecords(jobId);
  });

  it("acceptShortfall=yes 不能绕过金额核对：网关金额大于分录仍是 amountMismatch、不写库（#2339 代理验收补充）", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId } = await setupPaidJob();
    const entry = await appendRefundEntry(jobId);
    const refundId = seedGatewayRefund(intentId, 10_001);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({
          ledgerEntryId: entry.id,
          refundId,
          acceptShortfall: "yes",
        }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toEqual({ error: "amountMismatch", field: "refundId" });
    expect(result.init?.status).toBe(400);
    await expectNoRecords(jobId);
  });

  it("acceptShortfall=yes 且金额与分录相等：照常登记，差额表不写行（#2339 代理验收补充）", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId } = await setupPaidJob();
    const entry = await appendRefundEntry(jobId);
    const refundId = seedGatewayRefund(intentId, 10_000);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({
          ledgerEntryId: entry.id,
          refundId,
          acceptShortfall: "yes",
        }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toBeNull();
    const outcomes = await state.repo!.listGatewayRefundOutcomes([jobId]);
    expect(outcomes.refunds.map((r) => r.amount)).toEqual([10_000]);
    expect(outcomes.shortfalls).toEqual([]);
  });

  // 票面：带确认参数的提交照旧被财务门禁挡住（页面与 .data 请求都测），
  // 其他非财务角色同理——不能借确认参数绕过权限。
  it.each(
    [
      ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
      [
        "Requester",
        () => createUserAndLogin("requester-1", "+64210000001", "requester"),
      ],
      ["general Operator", () => generalCookie()],
      [
        "未设权限的 Operator",
        () => createOperator("operator-none", "+64219941099"),
      ],
    ].flatMap(([label, login]) =>
      [pageUrl, dataUrl].map((url) => [label, login, url] as const),
    ),
  )(
    "%s 带确认参数（页面与 .data）：403，不写库",
    async (_label, login, url) => {
      const { route } = await loadRoutes();
      const { jobId, entryId, refundId } = await seedPartialRegistrable();
      const cookie = await (login as () => Promise<string>)();

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(
              jobId,
              refundForm({
                ledgerEntryId: entryId,
                refundId,
                acceptShortfall: "yes",
              }),
              { Cookie: cookie },
              { url: url(jobId) },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });

      await expectNoRecords(jobId);
    },
  );
});

describe("/operator/jobs/:jobId/refunds action：原因的不可信输入", () => {
  it.each([
    ["空串", "", "required"],
    ["只有空白", "   ", "required"],
    ["带零宽字符", "协商​退款", "invalidCharacters"],
    ["超长（501 个字符）", "退".repeat(501), "tooLong"],
  ])("原因 %s：400 加字段错误，不写库", async (_label, reason, error) => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: entryId, reason }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({ error, field: "reason" });
      expect(result.init?.status).toBe(400);
    });
  });

  it("原因不是字符串值（File）：按空串处理，400 required，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    const form = refundForm({ ledgerEntryId: entryId });
    form.set("reason", new File(["x"], "x.txt"));

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, form, { Cookie: cookie }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "required", field: "reason" });
      expect(result.init?.status).toBe(400);
    });
  });

  it("confirmed 门禁在原因校验之前：缺 confirmed + 空原因是 unconfirmed", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({ ledgerEntryId: entryId, reason: "", dropConfirmed: true }),
        { Cookie: cookie },
      ),
    )) as ActionData;

    expect(result.data).toEqual({ error: "unconfirmed" });
    expect(result.init?.status).toBe(400);
  });
});

describe("/operator/jobs/:jobId/refunds action：core 拒绝码的映射", () => {
  it("退款号抄错（网关查无）：400 refundNotFound 挂在退款号字段下，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({
            ledgerEntryId: entryId,
            refundId: `re_${randomUUID().replaceAll("-", "")}`,
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "refundNotFound",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });
  });

  it("退款号不是 re_ 开头：400 invalidRefundId，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({
            ledgerEntryId: entryId,
            refundId: "<script>alert(1)</script>",
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "invalidRefundId",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });
  });

  it("退款还没成功（pending）：400 refundNotSucceeded，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    const pendingId = seedGatewayRefund(
      state.gateway!.paymentIntents.find((item) => item.jobId === jobId)!.id,
      10_000,
      "pending",
    );

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({ ledgerEntryId: entryId, refundId: pendingId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "refundNotSucceeded",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });
  });

  it("退款不在本 Job 的首次付款上：400 paymentNotOfJob，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    const other = await setupPaidJob("requester-2");
    const otherRefundId = seedGatewayRefund(other.intentId, 10_000);

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({ ledgerEntryId: entryId, refundId: otherRefundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "paymentNotOfJob",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });
  });

  // #2139：金额必须等于所选分录——网关退款金额与分录不相等时拒绝，文案
  // 两种语言都要把这一点写明。#2334：小于分录的部分退款走差额确认（另测），
  // 这里改用大于分录的金额——它没有确认步骤，仍是错误。
  it("原路径：网关退款金额大于分录：400 amountMismatch（不出确认步骤）；原路径文案写明金额不能超过所选分录", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    const excessId = seedGatewayRefund(
      state.gateway!.paymentIntents.find((item) => item.jobId === jobId)!.id,
      10_001,
    );

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          refundForm({ ledgerEntryId: entryId, refundId: excessId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "amountMismatch",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });

    const { t } = await import("../i18n");
    expect(
      t("en", "operator.refundRegistration.error.amountMismatch"),
    ).toContain("must not exceed the selected entry amount");
    expect(
      t("zh-CN", "operator.refundRegistration.error.amountMismatch"),
    ).toContain("金额不能超过所选分录");
  });

  // #2309：拆分路径应登金额 = min(该 PaymentIntent 当时可退额, 分录剩余
  // 金额)，金额对不上时页面用拆分路径的专用文案（组件按 entry.path 选），
  // action 返回的错误码仍是 amountMismatch。
  it("拆分路径：退在 Top-up 上的金额不等于应登额：400 amountMismatch，不写库；拆分文案讲清应登口径（en / zh-CN 完整文案）", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedSplitRegistrable({
      refundAmount: 5_000,
    });
    const cookie = await financeCookie();

    const parts = await state.repo!.listGatewayRefundParts([jobId]);
    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({
        error: "amountMismatch",
        field: "refundId",
      });
      expect(result.init?.status).toBe(400);
    });
    expect(parts).toEqual([]);
    expect(await state.repo!.listGatewayRefundParts([jobId])).toEqual([]);

    const { t } = await import("../i18n");
    expect(t("en", "operator.refundRegistration.error.amountMismatchSplit")).toBe(
      SPLIT_MISMATCH_EN,
    );
    expect(
      t("zh-CN", "operator.refundRegistration.error.amountMismatchSplit"),
    ).toBe(SPLIT_MISMATCH_ZH);
  });

  it("分录不属于该 Job 的待登记分录（伪造 entryId）：409 entryNotRegistrable，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: "ledger-forged" }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "entryNotRegistrable" });
      expect(result.init?.status).toBe(409);
    });
  });

  it("URL 是 Job B、表单带 Job A 真实存在的分录和退款号：409 entryNotRegistrable，不写库（#2160 代理验收补充）", async () => {
    const { route } = await loadRoutes();
    const a = await seedRegistrable();
    const b = await seedRegistrable();
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          b.jobId,
          refundForm({ ledgerEntryId: a.entryId, refundId: a.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ error: "entryNotRegistrable" });
      expect(result.init?.status).toBe(409);
    });
  });

  it("向网关核对时网关故障：503 gatewayUnavailable，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();
    vi.spyOn(state.gateway!, "getRefund").mockRejectedValue(
      new Error("stripe is down"),
    );

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: entryId }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "gatewayUnavailable" });
      expect(result.init?.status).toBe(503);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：登记成功与重复登记", () => {
  it("登记成功：审计与 gateway_refunds 各多一条，执行人 / 原因 / 退款号 / 金额都对；这条分录从列表消失", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId, entryId, refundId } = await seedRegistrable();
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(result.data).toBeNull();

    const registrations = state.repo!.externalRefundRegistrationList();
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toEqual({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 10_000,
      refundId,
      reason: REASON,
      operatorId: "operator-1",
      at: NOW,
    });
    const refunds = await state.repo!.listGatewayRefunds();
    expect(refunds).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: intentId,
        amount: 10_000,
        reference: refundId,
        createdAt: NOW,
      },
    ]);

    // 分录从列表消失（loader 重新口径后不再返回它）。
    const { route: fresh } = await loadRoutes();
    const data = await fresh.loader(loaderArgs(jobId, { Cookie: cookie }));
    expect(data.entries).toEqual([]);
  });

  it("同一个退款号重复登记（另一条等额分录）：409 duplicateRefundId，两张表都只有第一次的记录", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId } = await setupPaidJob();
    const first = await appendRefundEntry(jobId);
    const second = await appendRefundEntry(jobId);
    const refundId = seedGatewayRefund(intentId, 10_000);
    const cookie = await financeCookie();

    const firstResult = (await route.action(
      actionArgs(jobId, refundForm({ ledgerEntryId: first.id, refundId }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(firstResult.data).toBeNull();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(jobId, refundForm({ ledgerEntryId: second.id, refundId }), {
          Cookie: cookie,
        }),
      )) as ActionData;

      expect(result.data).toEqual({ error: "duplicateRefundId" });
      expect(result.init?.status).toBe(409);
    });

    expect(state.repo!.externalRefundRegistrationList()).toHaveLength(1);
    expect(await state.repo!.listGatewayRefunds()).toHaveLength(1);
  });
});

describe("/operator/jobs/:jobId/refunds 拆分路径的已登记 / 剩余金额（#2309）", () => {
  it("loader：拆分分录下发 path = split、已登记 0、剩余等于分录金额", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedSplitRegistrable();
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.entries).toEqual([
      {
        id: entryId,
        source: "jobPrice",
        amount: 10_000,
        at: formatDateTime(NOW, "en"),
        path: "split",
        registeredAmount: 0,
        remainingAmount: 10_000,
      },
    ]);
  });

  it("登记 Top-up 上的一笔后该行仍在、已登记 5_280 / 剩余 4_720；再登记首次付款上的 4_720 后该行消失", async () => {
    const { route } = await loadRoutes();
    const { jobId, intentId, entryId, refundId } = await seedSplitRegistrable();
    const cookie = await financeCookie();

    const first = (await route.action(
      actionArgs(jobId, refundForm({ ledgerEntryId: entryId, refundId }), {
        Cookie: cookie,
      }),
    )) as ActionData;
    expect(first.data).toBeNull();

    const afterFirst = await route.loader(
      loaderArgs(jobId, { Cookie: cookie }),
    );
    expect(afterFirst.entries).toHaveLength(1);
    expect(afterFirst.entries[0]).toMatchObject({
      id: entryId,
      path: "split",
      amount: 10_000,
      registeredAmount: 5_280,
      remainingAmount: 4_720,
    });

    const secondRefundId = seedGatewayRefund(intentId, 4_720);
    const second = (await route.action(
      actionArgs(
        jobId,
        refundForm({ ledgerEntryId: entryId, refundId: secondRefundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(second.data).toBeNull();
    expect(
      (await state.repo!.listGatewayRefundParts([jobId])).map(
        (part) => part.amount,
      ),
    ).toEqual([5_280, 4_720]);

    const afterSecond = await route.loader(
      loaderArgs(jobId, { Cookie: cookie }),
    );
    expect(afterSecond.entries).toEqual([]);
  });
});

describe("/operator/jobs/:jobId/refunds loader：失败的退款区块（#2371）", () => {
  it("只列最新状态 failed / canceled 的退款，行带退款号、金额、时间、状态、voidable 与 voidableAt（ISO）", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    // 满 24 小时的 failed 与不满 24 小时的 canceled 都列；succeeded、
    // 还没有事件的行和别的 Job 的退款不列。
    const failedOld = await seedVoidableRefund(jobId, "failed", 25);
    const canceledNew = await seedVoidableRefund(jobId, "canceled", 1);
    await seedVoidableRefund(jobId, "succeeded", 30);
    await seedVoidableRefund(jobId, null, 30);
    // 别的 Job（不建整张已付款 Job，jobId 不存在列表里就轮不到）：
    await seedVoidableRefund(randomUUID(), "failed", 30);
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    // toEqual 整对象比对：多出别的键（或漏掉 status）都会失败。
    expect(data.failedRefunds).toEqual([
      {
        ledgerEntryId: failedOld.entryId,
        refundId: failedOld.refundId,
        amount: 5_000,
        at: formatDateTime(failedOld.createdAt, "en"),
        status: "failed",
        voidable: true,
        voidableAt: new Date(failedOld.createdAt.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        guarantee: false,
      },
      {
        ledgerEntryId: canceledNew.entryId,
        refundId: canceledNew.refundId,
        amount: 5_000,
        at: formatDateTime(canceledNew.createdAt, "en"),
        status: "canceled",
        voidable: false,
        voidableAt: new Date(canceledNew.createdAt.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        guarantee: false,
      },
    ]);
  });

  it("没有 failed / canceled 退款时 failedRefunds 为空数组", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.failedRefunds).toEqual([]);
  });
});

describe("/operator/jobs/:jobId/refunds action：作废的门禁（#2371）", () => {
  // 拒绝路径都先落一条可作废的退款：任何「先写库后拒绝」的回归都会被
  // withoutWrite 抓住（现在也覆盖作废记录与 parts 两张表）。
  it("未登录：302 到登录页，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          ),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    ["general Operator", () => generalCookie()],
    [
      "未设权限的 Operator",
      () => createOperator("operator-none", "+64219941099"),
    ],
  ])("%s 作废 POST：403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Cookie: cookie },
          ),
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
    ["general Operator", () => generalCookie()],
  ])("%s 用 .data 请求作废 POST：同样 403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Cookie: cookie },
            { url: dataUrl(jobId) },
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 权限列脏值：绕过 createUser 的 fail-closed 校验（模拟库里已有的脏
  // 数据）。requireOperator 必须严格比较 "finance"，页面与 .data 都挡。
  it.each(
    [
      ['"Finance"（大小写不对）', "Finance"],
      ['" finance "（带空白）', " finance "],
      ['"admin"（非法值）', "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [pageUrl("job-x"), dataUrl("job-x")].map(
        (url) => [label, url, permission] as const,
      ),
    ),
  )(
    "权限列为 %s 的 Operator 作废 POST %s：403，不写库",
    async (_label, url, permission) => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedVoidableRefund(jobId, "failed", 25);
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
          route.action(
            actionArgs(
              jobId,
              voidForm({
                ledgerEntryId: target.entryId,
                refundId: target.refundId,
              }),
              { Cookie: cookie },
              { url },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  // 坏表单也必须先 403（#2386 代理验收补充）：合法表单会被命令层
  // denyIfNotFinance 兜住，锁不住路由层的财务门禁；作废分支若挪到
  // requireOperator 之前或换成不带 "finance" 的门禁，这里会拿到 400。
  it.each(
    [
      [
        "Worker",
        () => createUserAndLogin("worker-1", "+64210000002", "worker"),
      ],
      [
        "Requester",
        () => createUserAndLogin("requester-1", "+64210000001", "requester"),
      ],
      ["general Operator", () => generalCookie()],
      [
        "未设权限的 Operator",
        () => createOperator("operator-none", "+64219941099"),
      ],
    ].flatMap(([label, login]) =>
      [
        ["缺 confirmed", { dropConfirmed: true }],
        ["空原因", { reason: "" }],
      ].map(
        ([formLabel, fields]) => [label, formLabel, login, fields] as const,
      ),
    ),
  )(
    "%s 提交坏的作废表单（%s）：仍是 403，不写库",
    async (_label, _formLabel, login, fields) => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedVoidableRefund(jobId, "failed", 25);
      const cookie = await (login as () => Promise<string>)();

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(
              jobId,
              voidForm({
                ledgerEntryId: target.entryId,
                refundId: target.refundId,
                ...(fields as { dropConfirmed?: boolean; reason?: string }),
              }),
              { Cookie: cookie },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  // 跨 Job（#2386 代理验收补充）：URL 是 B，表单里的分录和退款号属于
  // A，core 按 B 的可作废列表找不到这一行，409 且 A 的退款不被作废。
  it("URL 的 Job 与表单里的分录、退款号不是同一张：409 refundNotVoidable，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId: jobA } = await setupPaidJob();
    const { jobId: jobB } = await setupPaidJob();
    const target = await seedVoidableRefund(jobA, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobB,
          voidForm({
            ledgerEntryId: target.entryId,
            refundId: target.refundId,
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "void",
        error: "refundNotVoidable",
      });
      expect(result.init?.status).toBe(409);
    });
  });

  it("finance Operator 作废 POST：不被门禁挡（走到 core 的校验）", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 1);
    const cookie = await financeCookie();

    // 1 小时前的退款 core 会按 tooEarly 拒：门禁放行了（没被 403 挡），
    // 说明权限判断在 core 之前已过。
    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;

    expect(result.data).toEqual({ intent: "void", error: "tooEarly" });
    expect(result.init?.status).toBe(409);
  });

  it("跨站 POST（外站 Origin）作废：抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Cookie: cookie, Origin: "http://evil" },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("只带外站 Referer（无 Origin）的作废 POST：同样抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Cookie: cookie, Referer: "http://evil" },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("未登录 + 外站 Origin 的作废 POST：403 而不是 302（跨站检查在权限之前）", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Origin: "http://evil" },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("不带任何来源头的作废 POST：403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
            { Cookie: cookie },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：作废的 confirmed 门禁与登记分支不受影响（#2371）", () => {
  it.each([
    ["缺 confirmed", { dropConfirmed: true }],
    ["confirmed 空串", { confirmed: "" }],
    ["confirmed 大小写变体 YES", { confirmed: "YES" }],
    ["confirmed 是别的值 no", { confirmed: "no" }],
  ])("作废 %s：400 unconfirmed，不进 core、不写库", async (_label, fields) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({
            ledgerEntryId: target.entryId,
            refundId: target.refundId,
            ...fields,
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "unconfirmed" });
      expect(result.init?.status).toBe(400);
    });
  });

  // intent 不带或缺省走原登记分支：同一份表单去掉 intent 后，返回的是
  // 登记分支的结果形状（没有 intent 键），登记动作不受作废分支影响。
  it("不带 intent 的同一份表单走原登记分支：unconfirmed 结果不带 intent 键", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: entryId, dropIntent: true, dropConfirmed: true }),
        { Cookie: cookie },
      ),
    )) as ActionData;

    expect(result.data).toEqual({ error: "unconfirmed" });
    expect(result.init?.status).toBe(400);
  });
});

describe("/operator/jobs/:jobId/refunds action：作废原因的不可信输入（#2371）", () => {
  // parseStrictText 先 trim 判空再查控制字符：TAB / LF / CR / VT / FF 单独
  // 出现时 trim 即空，按 required 拒；NUL / DEL 单独和夹在可见字符中间的
  // 形态按 invalidCharacters 拒。
  const controlCharCases = controlChars.map(({ label, value }) => ({
    label,
    value,
    error: value.trim() === "" ? "required" : "invalidCharacters",
  }));

  it.each(controlCharCases)(
    "原因含控制字符（$label）：400 $error 加字段错误，不写库",
    async ({ value, error }) => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedVoidableRefund(jobId, "failed", 25);
      const cookie = await financeCookie();

      await withoutWrite(async () => {
        const result = (await route.action(
          actionArgs(
            jobId,
            voidForm({
              ledgerEntryId: target.entryId,
              refundId: target.refundId,
              reason: value,
            }),
            { Cookie: cookie },
          ),
        )) as ActionData;

        expect(result.data).toEqual({
          intent: "void",
          error,
          field: "reason",
        });
        expect(result.init?.status).toBe(400);
      });
    },
  );

  it.each(emptyAndLong)(
    "原因 $label：400，不写库",
    async ({ value }) => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedVoidableRefund(jobId, "failed", 25);
      const cookie = await financeCookie();
      const error = value.trim() === "" ? "required" : "tooLong";

      await withoutWrite(async () => {
        const result = (await route.action(
          actionArgs(
            jobId,
            voidForm({
              ledgerEntryId: target.entryId,
              refundId: target.refundId,
              reason: value,
            }),
            { Cookie: cookie },
          ),
        )) as ActionData;

        expect(result.data).toEqual({
          intent: "void",
          error,
          field: "reason",
        });
        expect(result.init?.status).toBe(400);
      });
    },
  );

  // 表单编码里的非字符串只有 File 一种形态（FormData 的值只有 string 与
  // File）：nonStrings 的每个用例都以 File 提交。不能当成「没填」放行，
  // 否则原因传 File 会作废成功。
  it.each(nonStrings)(
    "原因是 $label（以 File 提交）：400 required 加字段错误，不写库",
    async () => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedVoidableRefund(jobId, "failed", 25);
      const cookie = await financeCookie();
      const form = voidForm({
        ledgerEntryId: target.entryId,
        refundId: target.refundId,
      });
      form.set("reason", new File(["evil"], "evil.txt"));

      await withoutWrite(async () => {
        const result = (await route.action(
          actionArgs(jobId, form, { Cookie: cookie }),
        )) as ActionData;

        expect(result.data).toEqual({
          intent: "void",
          error: "required",
          field: "reason",
        });
        expect(result.init?.status).toBe(400);
      });
    },
  );
});

describe("/operator/jobs/:jobId/refunds action：作废 core 拒绝码的映射（#2371）", () => {
  it("不满 24 小时（failed，1 小时前）：409 tooEarly，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 1);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "tooEarly" });
      expect(result.init?.status).toBe(409);
    });
  });

  it("最新事件不是 failed / canceled（succeeded）：409 refundNotFailed，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "succeeded", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "refundNotFailed" });
      expect(result.init?.status).toBe(409);
    });
  });

  it("退款号还没有任何网关事件：409 noRefundEvent，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, null, 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "noRefundEvent" });
      expect(result.init?.status).toBe(409);
    });
  });

  it("退款号不在该 Job 该分录的未作废退款里（抄错）：409 refundNotVoidable，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: refundIdLike() }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        intent: "void",
        error: "refundNotVoidable",
      });
      expect(result.init?.status).toBe(409);
    });
  });

  it("已作废过（校验读到未作废、存储层已作废）：409 alreadyVoided，作废记录只有一条", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    // 已作废的行离开 listVoidableGatewayRefunds，重复提交通常走
    // refundNotVoidable（单独用例在下面）；alreadyVoided 是校验与写库
    // 之间的并发窗口（校验读到未作废、存储层发现已作废），照
    // refund-void.test.ts 用「校验时返回旧列表」模拟——旧列表要在第一次
    // 作废之前取，作废之后行已移走。
    const stale = await state.repo!.listVoidableGatewayRefunds(jobId);
    const repo = state.repo!;
    vi.spyOn(repo, "listVoidableGatewayRefunds").mockResolvedValue(stale);

    const first = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(first.data).toBeNull();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "alreadyVoided" });
      expect(result.init?.status).toBe(409);
      expect(state.repo!.voidList()).toHaveLength(1);
    });
  });

  it("作废后再提交（行已离开未作废列表）：409 refundNotVoidable，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    const first = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(first.data).toBeNull();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({
        intent: "void",
        error: "refundNotVoidable",
      });
      expect(result.init?.status).toBe(409);
      expect(state.repo!.voidList()).toHaveLength(1);
    });
  });

  // hasShortfall（#2346 验收 5 的页面部分）：分录有退款差额记录（封顶后
  // 的部分退款），作废后不会重新派发，拒绝并给出按 runbook 人工处理的
  // 完整文案（en / zh-CN）。
  it("分录有退款差额记录：409 hasShortfall，不写库；en / zh-CN 完整文案写明按 runbook 人工处理", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    await state.repo!.recordGatewayRefundShortfall({
      ledgerEntryId: target.entryId,
      jobId,
      paymentIntentId: "pi_void",
      entryAmount: 8_000 as Cents,
      refundedAmount: 5_000 as Cents,
      shortfall: 3_000 as Cents,
    });
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
          { Cookie: cookie },
        ),
      )) as ActionData;

      expect(result.data).toEqual({ intent: "void", error: "hasShortfall" });
      expect(result.init?.status).toBe(409);
    });

    const { t } = await import("../i18n");
    expect(
      t("en", "operator.refundRegistration.voidError.hasShortfall"),
    ).toBe(
      "This entry has an unrefunded shortfall record; it will not be refunded again after voiding. Please handle it manually according to the runbook.",
    );
    expect(
      t("zh-CN", "operator.refundRegistration.voidError.hasShortfall"),
    ).toBe("这条分录有未退差额记录，作废后不会重新退款，请按 runbook 人工处理。");
  });
});

describe("/operator/jobs/:jobId/refunds action：作废成功（#2371）", () => {
  it("满 24 小时的 failed 退款作废成功：作废记录带执行人与原因，区块里这一行消失", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;

    // data(null) 没带 init；成功与否看作废记录与 loader 的区块。
    expect(result.data).toBeNull();
    const voids = state.repo!.voidList();
    expect(voids).toHaveLength(1);
    expect(voids[0]).toMatchObject({
      ledgerEntryId: target.entryId,
      refundId: target.refundId,
      operatorId: "operator-1",
      reason: REASON,
    });
    // 区块里这一行消失（loader 重新查未作废的退款）。
    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));
    expect(data.failedRefunds).toEqual([]);
    // 作废后派发规则会把这条分录重新当待登记（预期行为，#2371 Watch out），
    // 这里只确认这个前提成立，不给「登记列表」加断言。
    expect(
      (await route.loader(loaderArgs(jobId, { Cookie: cookie }))).entries,
    ).toHaveLength(1);
  });

  it("canceled 且满 24 小时的退款同样作废成功", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "canceled", 25);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;

    expect(result.data).toBeNull();
    expect(state.repo!.voidList()).toHaveLength(1);
  });
});

/** 一份线下转账登记表单（intent=offlineTransfer，默认全合法）：转账日期
 *  用过去的固定日——命令按 clock 的 Auckland 今天判断「不晚于今天」，
 *  seedVoidableRefund 会把时钟拨到真实当前时间，固定过去日两种时钟下都合法。 */
function offlineTransferForm(
  fields: {
    ledgerEntryId?: string;
    transferDate?: string;
    bankReference?: string;
    note?: string;
  } = {},
): FormData {
  const form = new FormData();
  form.set("intent", "offlineTransfer");
  form.set("ledgerEntryId", fields.ledgerEntryId ?? "entry-x");
  form.set("transferDate", fields.transferDate ?? "2026-12-01");
  form.set("bankReference", fields.bankReference ?? "GT-0001");
  form.set("note", fields.note ?? "");
  return form;
}

/** Guarantee 赔付分录 + 挂在它上面的失败退款（#3057）：登记表单与命令
 *  只认 GUARANTEE → REQUESTER:% 的分录，默认的 appendRefundEntry 是
 *  SECURED 分录，必须显式换来源并复用同一条分录。 */
async function seedFailedGuaranteeRefund(
  jobId: string,
  status: GatewayRefundStatus | null = "failed",
) {
  const entry = await appendRefundEntry(jobId, {
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    memo: "Guarantee payout",
  });
  const { entryId, refundId } = await seedVoidableRefund(
    jobId,
    status,
    25,
    entry.id,
  );
  return { entryId, refundId };
}

describe("/operator/jobs/:jobId/refunds loader：失败的退款行带 Guarantee 来源、线下转账登记列表（#3057）", () => {
  it("Guarantee 赔付的失败行 guarantee=true，SECURED 退款行 guarantee=false", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const guarantee = await seedFailedGuaranteeRefund(jobId);
    // 别的 Job 的 Guarantee 分录不串进来：SECURED 行必须还是 false。
    const secured = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    const guaranteeRow = data.failedRefunds.find(
      (row) => row.refundId === guarantee.refundId,
    );
    const securedRow = data.failedRefunds.find(
      (row) => row.refundId === secured.refundId,
    );
    expect(guaranteeRow).toBeDefined();
    expect(securedRow).toBeDefined();
    expect(guaranteeRow!.guarantee).toBe(true);
    expect(securedRow!.guarantee).toBe(false);
  });

  it("没有线下转账登记时 offlineTransfers 为空数组、savedOfflineTransfer 为 false", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const cookie = await financeCookie();

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.offlineTransfers).toEqual([]);
    expect(data.savedOfflineTransfer).toBe(false);
  });

  it("offlineTransfers 列出登记：金额、转账日期、参考号、备注、登记人名字、登记时间，不下发 operatorId", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const { entryId } = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();
    const registeredAt = new Date();
    await state.repo!.recordGuaranteeOfflineTransfer({
      ledgerEntryId: entryId,
      jobId,
      amount: 5_000,
      transferDate: "2026-12-01",
      bankReference: "GT-0001",
      note: "Paid via bank branch",
      operatorId: "operator-1",
      at: registeredAt,
    });

    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));

    expect(data.offlineTransfers).toEqual([
      {
        ledgerEntryId: entryId,
        amount: 5_000,
        transferDate: "2026-12-01",
        bankReference: "GT-0001",
        note: "Paid via bank branch",
        // 登记人是名字（种子账号的预置名），不是运营 id。
        operatorName: "Operator 1",
        at: formatDateTime(registeredAt, "en"),
      },
    ]);
  });

  it("别的 Job 的登记不出现；带 ?saved=offlineTransfer 时 savedOfflineTransfer 为 true", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const other = await setupPaidJob("requester-1");
    const { entryId: otherEntryId } = await seedFailedGuaranteeRefund(
      other.jobId,
    );
    const cookie = await financeCookie();
    await state.repo!.recordGuaranteeOfflineTransfer({
      ledgerEntryId: otherEntryId,
      jobId: other.jobId,
      amount: 5_000,
      transferDate: "2026-12-01",
      bankReference: "GT-OTHER",
      note: "",
      operatorId: "operator-1",
      at: new Date(),
    });

    const data = await route.loader(
      loaderArgs(jobId, { Cookie: cookie }, `${pageUrl(jobId)}?saved=offlineTransfer`),
    );

    expect(data.offlineTransfers).toEqual([]);
    expect(data.savedOfflineTransfer).toBe(true);
  });
});

describe("/operator/jobs/:jobId/refunds action：线下转账登记的门禁（#3057）", () => {
  // 拒绝路径都先落一条可登记的 Guarantee 失败退款：任何「先写库后拒绝」
  // 的回归都会被 withoutWrite 抓住（含 guarantee_offline_transfers 表）。
  it("未登录：302 到登录页，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
          ),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it("未登录用 .data 请求线下转账 POST：302 到登录页，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            {},
            { url: dataUrl(jobId) },
          ),
        ),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    ["general Operator", () => generalCookie()],
    [
      "未设权限的 Operator",
      () => createOperator("operator-none", "+64219941099"),
    ],
  ])("%s 的线下转账 POST：403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Cookie: cookie },
          ),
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
    ["general Operator", () => generalCookie()],
  ])("%s 用 .data 请求线下转账 POST：同样 403，不写库", async (_label, login) => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Cookie: cookie },
            { url: dataUrl(jobId) },
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 权限列脏值：requireOperator 必须严格比较 "finance"，页面与 .data 都挡。
  it.each(
    [
      ['"Finance"（大小写不对）', "Finance"],
      ['" finance "（带空白）', " finance "],
      ['"admin"（非法值）', "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [pageUrl("job-x"), dataUrl("job-x")].map(
        (url) => [label, url, permission] as const,
      ),
    ),
  )(
    "权限列为 %s 的 Operator 线下转账 POST %s：403，不写库",
    async (_label, url, permission) => {
      const { route } = await loadRoutes();
      const { jobId } = await setupPaidJob();
      const target = await seedFailedGuaranteeRefund(jobId);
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
          route.action(
            actionArgs(
              jobId,
              offlineTransferForm({ ledgerEntryId: target.entryId }),
              { Cookie: cookie },
              { url },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  it("跨站 POST（外站 Origin）线下转账：抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Cookie: cookie, Origin: "http://evil" },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("只带外站 Referer（无 Origin）的线下转账 POST：同样抛出 403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Cookie: cookie, Referer: "http://evil" },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("未登录 + 外站 Origin 的线下转账 POST：403 而不是 302（跨站检查在权限之前）", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Origin: "http://evil" },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("不带任何来源头的线下转账 POST：403，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        route.action(
          actionArgs(
            jobId,
            offlineTransferForm({ ledgerEntryId: target.entryId }),
            { Cookie: cookie },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  // 门禁放行的证据：finance 提交一张坏表单（转账日期明天）拿到的是 core
  // 的 400 invalidInput 而不是 403——权限判断在 core 之前已过。
  it("finance Operator 提交坏表单：不被门禁挡（走到 core 的校验，400 invalidInput）", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({
            ledgerEntryId: target.entryId,
            transferDate: "2099-01-01",
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "invalidInput",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2099-01-01", bankReference: "GT-0001", note: "" },
        field: "transferDate",
      });
      expect(result.init?.status).toBe(400);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：线下转账登记的成功与错误码（#3057）", () => {
  it("登记成功：302 回本页带 saved=offlineTransfer；再调 loader，offlineTransfers 一行金额等于失败记录合计、登记人是名字，failedRefunds 不再有该分录", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    // 拆退分段：主退款（gateway_refunds）+ 拆到另一笔付款的一条 part
    //（gateway_refund_parts），两条都是 failed——登记金额按失败记录
    // 合计（10_000），不等于分录金额（12_000）。
    const entry = await appendRefundEntry(jobId, {
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 12_000,
      memo: "Guarantee payout",
    });
    await seedVoidableRefund(jobId, "failed", 25, entry.id);
    const partRefundId = refundIdLike();
    const partAt = new Date(Date.now() - 26 * 60 * 60 * 1000);
    await state.repo!.recordGatewayRefundPart({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_part",
      amount: 5_000,
      reference: partRefundId,
      createdAt: partAt,
    });
    await state.repo!.recordGatewayRefundEvent({
      refundId: partRefundId,
      paymentIntentId: "pi_part",
      amount: 5_000,
      origin: "platform",
      status: "failed",
      at: partAt,
    });
    const cookie = await financeCookie();

    // redirect() 返回 Response 而不是抛出（不同于门禁的 throw）。
    const response = (await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({
          ledgerEntryId: entry.id,
          bankReference: "GT-0001",
          note: "Paid via bank branch",
        }),
        { Cookie: cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/operator/jobs/${jobId}/refunds?saved=offlineTransfer`,
    );

    const data = await route.loader(
      loaderArgs(jobId, { Cookie: cookie }, `${pageUrl(jobId)}?saved=offlineTransfer`),
    );
    expect(data.savedOfflineTransfer).toBe(true);
    expect(data.offlineTransfers).toEqual([
      {
        ledgerEntryId: entry.id,
        amount: 10_000,
        transferDate: "2026-12-01",
        bankReference: "GT-0001",
        note: "Paid via bank branch",
        operatorName: "Operator 1",
        at: expect.any(String),
      },
    ]);
    // 失败的退款不再有这条分录（主退款与 part 都消失：可作废列表按分录
    // 排除，loader 的失败行也从同一出口来）。
    expect(
      data.failedRefunds.filter((row) => row.ledgerEntryId === entry.id),
    ).toEqual([]);
  });

  it("SECURED 分录（非 Guarantee 来源）：409 notGuarantee，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({ ledgerEntryId: target.entryId }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "notGuarantee",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "" },
      });
      expect(result.init?.status).toBe(409);
    });
  });

  it("分录没有失败的退款（全部 succeeded）：409 notFailed，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId, "succeeded");
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({ ledgerEntryId: target.entryId }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "notFailed",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "" },
      });
      expect(result.init?.status).toBe(409);
    });
  });

  it("有退款还没出结果（没有事件）：409 pending，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId, null);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({ ledgerEntryId: target.entryId }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "pending",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "" },
      });
      expect(result.init?.status).toBe(409);
    });
  });

  it("已登记过（同一分录登记一次后再提交）：409 alreadyRecorded，登记表仍只有一笔", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();
    // 第一次登记成功。
    await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({ ledgerEntryId: target.entryId }),
        { Cookie: cookie },
      ),
    );
    expect(state.repo!.offlineTransferList()).toHaveLength(1);

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({ ledgerEntryId: target.entryId }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "alreadyRecorded",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "" },
      });
      expect(result.init?.status).toBe(409);
    });
    expect(state.repo!.offlineTransferList()).toHaveLength(1);
  });

  it("缺银行流水号：400 invalidInput 挂在 bankReference 字段下，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({
            ledgerEntryId: target.entryId,
            bankReference: "  ",
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "invalidInput",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "  ", note: "" },
        field: "bankReference",
      });
      expect(result.init?.status).toBe(400);
    });
  });

  it("备注含控制字符：400 invalidInput 挂在 note 字段下，不写库", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          offlineTransferForm({
            ledgerEntryId: target.entryId,
            note: "paid\tvia\tbranch",
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({
        intent: "offlineTransfer",
        error: "invalidInput",
        ledgerEntryId: target.entryId,
        values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "paid\tvia\tbranch" },
        field: "note",
      });
      expect(result.init?.status).toBe(400);
    });
  });
});

describe("/operator/jobs/:jobId/refunds action：三个财务命令补写审计（#3270，ADR 0027）", () => {
  /** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库）。 */
  function auditRows() {
    return state.audit!.list({}, { page: 1, pageSize: 50 });
  }

  it("offlineTransfer 成功：恰好 1 条，操作人、主体 user=Requester、对象 job、理由=表单备注，逐字段核对", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    // redirect() 返回 Response 而不是抛出（不同于门禁的 throw）。
    const response = (await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({
          ledgerEntryId: target.entryId,
          note: "Paid via bank branch",
        }),
        { Cookie: cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);
    expect(await state.repo!.offlineTransferList()).toHaveLength(1);

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "guaranteeOfflineTransfer.register",
      subject: { type: "user", id: "requester-1" },
      object: { type: "job", id: jobId },
      scopeOrganizationId: null,
      reason: "Paid via bank branch",
      occurredAt: new Date(AUDIT_NOW_MS),
    });
  });

  it("offlineTransfer 成功但备注只有空白：理由写 null，不写空白串", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    const response = (await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({ ledgerEntryId: target.entryId, note: "   " }),
        { Cookie: cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    expect(rows[0]!.reason).toBeNull();
  });

  it("void 成功：恰好 1 条，动作 gatewayRefund.void、理由=表单理由，逐字段核对", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toBeNull();
    expect(state.repo!.voidList()).toHaveLength(1);

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "gatewayRefund.void",
      subject: { type: "user", id: "requester-1" },
      object: { type: "job", id: jobId },
      scopeOrganizationId: null,
      reason: REASON,
      occurredAt: new Date(AUDIT_NOW_MS),
    });
  });

  it("register 成功：恰好 1 条，动作 externalRefund.register、理由=表单理由，逐字段核对", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId, refundId } = await seedRegistrable();
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({ ledgerEntryId: entryId, refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toBeNull();
    expect(await state.repo!.listGatewayRefunds()).toHaveLength(1);

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    const { id, ...rest } = rows[0]!;
    expect(id).toMatch(AUDIT_ID_RE);
    expect(rest).toEqual({
      actor: { kind: "user", userId: "operator-1" },
      action: "externalRefund.register",
      subject: { type: "user", id: "requester-1" },
      object: { type: "job", id: jobId },
      scopeOrganizationId: null,
      reason: REASON,
      occurredAt: new Date(AUDIT_NOW_MS),
    });
  });

  // 组织单（Job 带 publishedBy，ADR 0007）：requesterId 是 Organization
  // id，数据主体写 organization（#3102 决定 A）。
  it("组织单 offlineTransfer 成功：数据主体写 organization=org-1", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob("org-1", "publisher-1");
    const target = await seedFailedGuaranteeRefund(jobId);
    const cookie = await financeCookie();

    const response = (await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({ ledgerEntryId: target.entryId }),
        { Cookie: cookie },
      ),
    )) as Response;
    expect(response.status).toBe(302);

    const { rows, total } = await auditRows();
    expect(total).toBe(1);
    expect(rows[0]!.action).toBe("guaranteeOfflineTransfer.register");
    expect(rows[0]!.subject).toEqual({ type: "organization", id: "org-1" });
    expect(rows[0]!.object).toEqual({ type: "job", id: jobId });
  });

  it("void 被拒（最新事件 succeeded，409 refundNotFailed）：不写审计", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "succeeded", 25);
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        voidForm({ ledgerEntryId: target.entryId, refundId: target.refundId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toEqual({ intent: "void", error: "refundNotFailed" });
    expect(result.init?.status).toBe(409);
    expect(state.repo!.voidList()).toHaveLength(0);
    expect((await auditRows()).total).toBe(0);
  });

  it("register 被拒（网关金额超出分录，400 amountMismatch）：不写审计", async () => {
    const { route } = await loadRoutes();
    const { jobId, entryId } = await seedRegistrable();
    const excessId = seedGatewayRefund(
      state.gateway!.paymentIntents.find((item) => item.jobId === jobId)!.id,
      10_001,
    );
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        refundForm({ ledgerEntryId: entryId, refundId: excessId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toEqual({ error: "amountMismatch", field: "refundId" });
    expect(result.init?.status).toBe(400);
    expect(await state.repo!.listGatewayRefunds()).toEqual([]);
    expect((await auditRows()).total).toBe(0);
  });

  it("offlineTransfer 被拒（最新事件 succeeded，409 notFailed）：不写审计", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedFailedGuaranteeRefund(jobId, "succeeded");
    const cookie = await financeCookie();

    const result = (await route.action(
      actionArgs(
        jobId,
        offlineTransferForm({ ledgerEntryId: target.entryId }),
        { Cookie: cookie },
      ),
    )) as ActionData;
    expect(result.data).toEqual({
      intent: "offlineTransfer",
      error: "notFailed",
      ledgerEntryId: target.entryId,
      values: { transferDate: "2026-12-01", bankReference: "GT-0001", note: "" },
    });
    expect(result.init?.status).toBe(409);
    expect(await state.repo!.offlineTransferList()).toEqual([]);
    expect((await auditRows()).total).toBe(0);
  });

  it("表单校验失败（void 缺 confirmed，400 unconfirmed）：不写审计", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const target = await seedVoidableRefund(jobId, "failed", 25);
    const cookie = await financeCookie();

    await withoutWrite(async () => {
      const result = (await route.action(
        actionArgs(
          jobId,
          voidForm({
            ledgerEntryId: target.entryId,
            refundId: target.refundId,
            dropConfirmed: true,
          }),
          { Cookie: cookie },
        ),
      )) as ActionData;
      expect(result.data).toEqual({ intent: "void", error: "unconfirmed" });
      expect(result.init?.status).toBe(400);
    });
    expect((await auditRows()).total).toBe(0);
  });

  // 验收标准：general 运营直接 POST 这三个 intent 都是 403、审计为空。
  // 门禁在表单校验与命令之前（跨站 → 权限 → 表单 → core），页面请求与
  // .data 请求走同一 action，都要测。

  /** 各 intent 的一条可成功路径种子：命令被门禁挡下前，数据已经就绪。 */
  async function seedForIntent(intent: "offlineTransfer" | "void" | "register") {
    switch (intent) {
      case "offlineTransfer": {
        const { jobId } = await setupPaidJob();
        return { jobId, target: await seedFailedGuaranteeRefund(jobId) };
      }
      case "void": {
        const { jobId } = await setupPaidJob();
        return {
          jobId,
          target: await seedVoidableRefund(jobId, "failed", 25),
        };
      }
      case "register": {
        const seeded = await seedRegistrable();
        return { jobId: seeded.jobId, target: seeded };
      }
    }
  }

  /** 各 intent 的一份合法表单。 */
  function formForIntent(
    intent: "offlineTransfer" | "void" | "register",
    target: { entryId: string; refundId?: string },
  ): FormData {
    switch (intent) {
      case "offlineTransfer":
        return offlineTransferForm({ ledgerEntryId: target.entryId });
      case "void":
        return voidForm({
          ledgerEntryId: target.entryId,
          refundId: target.refundId,
        });
      case "register":
        return refundForm({
          ledgerEntryId: target.entryId,
          refundId: target.refundId,
        });
    }
  }

  it.each(
    (["offlineTransfer", "void", "register"] as const).flatMap((intent) =>
      (
        [
          ["页面请求", pageUrl],
          [".data 请求", dataUrl],
        ] as const
      ).map(([label, url]) => [intent, label, url] as const),
    ),
  )(
    "general 运营直接 POST intent=%s（%s）：403，审计为空",
    async (intent, _label, url) => {
      const { route } = await loadRoutes();
      const { jobId, target } = await seedForIntent(intent);
      const cookie = await generalCookie();

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          route.action(
            actionArgs(jobId, formForIntent(intent, target), {
              Cookie: cookie,
            }, { url: url(jobId) }),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
      expect((await auditRows()).total).toBe(0);
    },
  );
});

// #3573：账本改按单读。写法照 operator.jobs.$jobId.ledger.test.ts 的
// #3572：整表读 listLedgerEntries 在 loader 里 stub 成抛错——再调用就
// 直接失败，比断言计数更早暴露；listLedgerEntriesForJob 恰好 1 次、参数
// 是本 Job；加 100 条别的 Job 的分录前后整份下发一致（查库次数不随全表
// 分录数增长）。
describe("/operator/jobs/:jobId/refunds loader：按单读账本（#3573）", () => {
  it("查库次数不随全表分录数增长：加 100 条别的 Job 的分录前后整份下发一致；listLedgerEntries 0 次、listLedgerEntriesForJob 恰好 1 次且只传本 Job", async () => {
    const { route } = await loadRoutes();
    const { jobId } = await setupPaidJob();
    const guarantee = await seedFailedGuaranteeRefund(jobId);
    const secured = await seedVoidableRefund(jobId, "failed", 25);
    const repo = state.repo!;
    vi.spyOn(repo, "listLedgerEntries").mockImplementation(async () => {
      throw new Error("loader 不该整表读账本（#3573）");
    });
    const forJobSpy = vi.spyOn(repo, "listLedgerEntriesForJob");
    const counted = countingProxy(repo);
    state.repo = counted.proxy;
    const cookie = await financeCookie();
    const run = async () => {
      counted.reset();
      return route.loader(loaderArgs(jobId, { Cookie: cookie }));
    };

    const first = await run();
    // 下发不变：失败行的来源标记照旧——Guarantee 赔付行 true、SECURED
    // 行 false（口径同 #3057 的用例）。
    expect(
      first.failedRefunds.map((row) => [row.refundId, row.guarantee]),
    ).toEqual([
      [guarantee.refundId, true],
      [secured.refundId, false],
    ]);
    const few = { ...counted.calls };
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJob).toBe(1);
    expect(forJobSpy).toHaveBeenCalledTimes(1);
    expect(forJobSpy.mock.calls[0]![0]).toBe(jobId);

    // 100 条别的 Job 的分录：noise 单不走页面流程，直接仓库层写账。
    for (const i of Array.from({ length: 100 }, (_, k) => k)) {
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, i)),
        from: "REQUESTER:noise-requester",
        to: "SECURED:noise-job",
        amount: 1000,
        jobId: `noise-job-${i}`,
        memo: "noise",
      });
    }

    const second = await run();
    // 下发不变：整份 loader 返回值与加噪声前一致。
    expect(second).toEqual(first);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 两轮各一次，传入的 jobId 都是本 Job。
    expect(forJobSpy).toHaveBeenCalledTimes(2);
    expect(forJobSpy.mock.calls[1]![0]).toBe(jobId);
  });
});

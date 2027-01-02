// recordGatewayRefundEvent 的落库与告警（#2130）：用 InMemory repo，
// 告警断言 console.error 的完整文案与条数（opsAlert 打一行 [ops-alert]）。
// #2947 起 pending 退款确认成功后补发 jobRefunded，通知断言 FakeNotifier。
// #3952 起退款失败 / 取消的事件把不再退满的 refunded 补付撤回 applied。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { abandonmentVariationRefundEntries } from "./abandonment-variation-refund";
import { FakeNotifier, InMemoryRepository } from "./fakes";
import {
  recordGatewayRefundEvent,
  type GatewayRefundEventNotice,
} from "./gateway-refund-events";
import type { LedgerEntry } from "./ledger";
import { variationApprovalEntries } from "./marketplace/acceptance";
import { preconditionOf } from "./marketplace/shared";
import type { Cents } from "./money";
import type { Assignment, Job, NewJob } from "./ports";
import { respondToLatestVariation } from "./variation";
import { allMaliciousStrings } from "../test/malicious-inputs";

const T0 = new Date("2026-12-10T07:00:00.000Z");
const T1 = new Date("2026-12-10T08:00:00.000Z");
const T2 = new Date("2026-12-10T09:00:00.000Z");
const T3 = new Date("2026-12-10T10:00:00.000Z");
const T4 = new Date("2026-12-10T11:00:00.000Z");

let errorSpy: Mock<typeof console.error>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function notice(
  overrides: Partial<GatewayRefundEventNotice> = {},
): GatewayRefundEventNotice {
  return {
    refundId: "re_1",
    paymentIntentId: "pi_1",
    amount: 2_000,
    status: "succeeded",
    at: T1,
    ...overrides,
  };
}

function alertLines(): string[] {
  return errorSpy.mock.calls.map((args) => String(args[0]));
}

/** 最小可保存的 Job：通知侧只读 requesterId 与 publishedBy。 */
function newJob(requesterId: string, overrides: Partial<Job> = {}): NewJob {
  return {
    requesterId,
    title: "Fix a tap",
    description: { text: "Leaky tap", lang: "en" },
    price: 10_000,
    timeWindow: { start: T1, end: T2 },
    status: "open",
    publishedAt: T1,
    ...overrides,
  };
}

interface Setup {
  repo: InMemoryRepository;
  notifier: FakeNotifier;
  jobId: string;
}

/**
 * Setup 之上多一条账上真实的退款分录（entryId）：占位的键（lastEntryId）
 * 就是它。
 */
interface RefundedSetup extends Setup {
  entryId: string;
}

/**
 * 给 Job 写一条真实的退款分录（Secured Amount 退给 userId），返回它。
 * #3962 起平台入口补发前也先占位，键是仓库按形状取的该 Job 最后一条
 * 退款分录：只落 gateway_refunds、账上没有分录的夹具占不到位。
 */
async function appendRefundEntry(
  repo: InMemoryRepository,
  jobId: string,
  userId: string,
  amount: Cents,
): Promise<LedgerEntry> {
  return repo.appendLedgerEntry({
    at: T0,
    from: `SECURED:${jobId}`,
    to: `REQUESTER:${userId}`,
    amount,
    jobId,
    memo: "Refund Secured Amount",
  });
}

/**
 * 一张已派出平台退款的 Job：gateway_refunds 行 re_1，指向账上一条真实
 * 的退款分录（entryId）。events 由用例自己经 recordGatewayRefundEvent
 * 写（这也正是生产里 gatewayStatus 的来源）。
 */
async function seedRefundedJob(
  requesterId = "r1",
): Promise<RefundedSetup> {
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  const jobId = (await repo.saveJob(newJob(requesterId))).id;
  const entry = await appendRefundEntry(repo, jobId, requesterId, 2_000);
  await repo.recordGatewayRefund({
    ledgerEntryId: entry.id,
    jobId,
    paymentIntentId: "pi_1",
    amount: 2_000,
    reference: "re_1",
  });
  return { repo, notifier, jobId, entryId: entry.id };
}

/** 平台退款事件（origin platform）先 pending（或 requires_action）再 succeeded。 */
async function confirmRefund(
  setup: Setup,
  path: readonly ("pending" | "requires_action")[] = ["pending"],
  refundId = "re_1",
): Promise<void> {
  let at = T1;
  for (const status of path) {
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId, ledgerEntryId: "le-1", status, at }),
    );
    at = new Date(at.getTime() + 3_600_000);
  }
  await recordGatewayRefundEvent(
    { repo: setup.repo, notify: setup },
    notice({ refundId, ledgerEntryId: "le-1", status: "succeeded", at }),
  );
}

function notified(setup: Setup): { userId: string; event: unknown }[] {
  return setup.notifier.items.map((item) => ({
    userId: item.userId,
    event: item.event,
  }));
}

interface ShortfallSetup extends RefundedSetup {
  /** 分录金额与平台实际退出去的金额：差额 = entry − refunded。 */
  entry: Cents;
  refunded: Cents;
}

/** 一张只付了款、没有任何退款分录的 Job（#3848）：首次付款的 PI 是 pi_1。 */
async function seedUnrefundedJob(
  requesterId = "r1",
  overrides: Partial<Job> = {},
  repo = new InMemoryRepository(),
): Promise<Setup> {
  const notifier = new FakeNotifier();
  const jobId = (
    await repo.saveJobAwaitingPayment(newJob(requesterId, overrides), {
      price: 10_000,
      fee: 500,
    })
  ).id;
  await repo.setJobPaymentIntent(jobId, "pi_1");
  return { repo, notifier, jobId };
}

/**
 * 一张「有退款分录」的 Job（#3848）：在 seedUnrefundedJob 的基础上加一条
 * amounts.entry 的退款分录，平台退出去 amounts.refunded（gateway_refunds
 * 行 re_1，已确认 succeeded）。退不出去的部分还没记成差额。
 */
async function seedPartiallyRefundedJob(
  requesterId = "r1",
  overrides: Partial<Job> = {},
  amounts: { entry: Cents; refunded: Cents } = { entry: 10_000, refunded: 7_000 },
  repo?: InMemoryRepository,
): Promise<ShortfallSetup> {
  const { repo: stored, notifier, jobId } = await seedUnrefundedJob(
    requesterId,
    overrides,
    repo,
  );
  const entry = await stored.appendLedgerEntry({
    at: T0,
    from: `SECURED:${jobId}`,
    to: `REQUESTER:${overrides.publishedBy ?? requesterId}`,
    amount: amounts.entry,
    jobId,
    memo: "Refund Secured Amount",
  });
  await stored.recordGatewayRefund({
    ledgerEntryId: entry.id,
    jobId,
    paymentIntentId: "pi_1",
    amount: amounts.refunded,
    reference: "re_1",
  });
  await stored.recordGatewayRefundEvent({
    refundId: "re_1",
    paymentIntentId: "pi_1",
    amount: amounts.refunded,
    origin: "platform",
    status: "succeeded",
    at: T1,
  });
  return {
    repo: stored,
    notifier,
    jobId,
    entryId: entry.id,
    entry: amounts.entry,
    refunded: amounts.refunded,
  };
}

/** 把退不出去的部分记成差额（#3717）：网关外退款要吸收的就是它。 */
async function recordShortfall(setup: ShortfallSetup): Promise<void> {
  await setup.repo.recordGatewayRefundShortfall({
    ledgerEntryId: setup.entryId,
    jobId: setup.jobId,
    paymentIntentId: "pi_1",
    entryAmount: setup.entry,
    refundedAmount: setup.refunded,
    shortfall: setup.entry - setup.refunded,
  });
}

/** 一张「退了 70.00、还差 30.00」的 Job：上面两步合起来。 */
async function seedShortfallJob(
  requesterId = "r1",
  overrides: Partial<Job> = {},
  repo?: InMemoryRepository,
): Promise<ShortfallSetup> {
  const setup = await seedPartiallyRefundedJob(
    requesterId,
    overrides,
    undefined,
    repo,
  );
  await recordShortfall(setup);
  return setup;
}

/**
 * 一家企业（#3848 的企业单用例）：creator 是建企业的管理员，m1 是发布
 * Member，a2 是后来加的另一个管理员。返回已经建好这些的仓库。
 */
async function seedOrgRepo(): Promise<{ repo: InMemoryRepository; orgId: string }> {
  const repo = new InMemoryRepository();
  await repo.createUser({ id: "creator", phone: "+64210000001", role: "requester" });
  await repo.createUser({ id: "m1", phone: "+64210000002", role: "requester" });
  await repo.createUser({ id: "a2", phone: "+64210000003", role: "requester" });
  const org = await repo.createOrganizationWithAdmin(
    { name: "Acme Ltd", nzbn: "1234567890123", createdAt: T1 },
    "creator",
  );
  await repo.addOrganizationMember({ orgId: org.id, userId: "m1", role: "member" });
  await repo.addOrganizationMember({ orgId: org.id, userId: "a2", role: "admin" });
  return { repo, orgId: org.id };
}

/** 网关外退款事件（不带 ledgerEntryId），退款号 re_ext、PI pi_1。 */
function externalNotice(
  overrides: Partial<GatewayRefundEventNotice> = {},
): GatewayRefundEventNotice {
  return notice({ refundId: "re_ext", ...overrides });
}

describe("recordGatewayRefundEvent：origin", () => {
  it("不带 ledgerEntryId → 记为 external，金额与 PaymentIntent 原样落库，不告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice());
    expect(await repo.listGatewayRefundEvents()).toEqual([
      {
        refundId: "re_1",
        paymentIntentId: "pi_1",
        amount: 2_000,
        origin: "external",
        status: "succeeded",
        recordedAt: T1,
        updatedAt: T1,
      },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("带 ledgerEntryId → 记为 platform", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ ledgerEntryId: "le-1" }));
    const [event] = await repo.listGatewayRefundEvents();
    expect(event.origin).toBe("platform");
  });
});

describe("recordGatewayRefundEvent：首次转失败告警", () => {
  it.each(["failed", "canceled"] as const)(
    "succeeded 后转 %s：打一条 refund-failed，只带 refundId / paymentIntentId / origin；存储转失败",
    async (failed) => {
      const repo = new InMemoryRepository();
      await recordGatewayRefundEvent({ repo }, notice({ ledgerEntryId: "le-1" }));
      await recordGatewayRefundEvent(
        { repo },
        notice({ ledgerEntryId: "le-1", status: failed, at: T2 }),
      );
      expect(alertLines()).toEqual([
        "[ops-alert] refund-failed refundId=re_1 paymentIntentId=pi_1 origin=platform",
      ]);
      const [event] = await repo.listGatewayRefundEvents();
      expect(event.status).toBe(failed);
    },
  );

  it("首个事件就是 failed（没见过 created）：同样告警一次", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed" }));
    expect(alertLines()).toEqual([
      "[ops-alert] refund-failed refundId=re_1 paymentIntentId=pi_1 origin=external",
    ]);
  });

  it("同一 failed 事件重放：不再告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice());
    const failed = notice({ status: "failed", at: T2 });
    await recordGatewayRefundEvent({ repo }, failed);
    await recordGatewayRefundEvent({ repo }, failed);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("failed 之后再来 canceled：已是终态，不再告警", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed" }));
    await recordGatewayRefundEvent({ repo }, notice({ status: "canceled", at: T2 }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("先写 succeeded@t2 再到 failed@t1（乱序的旧事件被守卫挡住）：不告警，存储仍是 succeeded", async () => {
    const repo = new InMemoryRepository();
    await recordGatewayRefundEvent({ repo }, notice({ at: T2 }));
    await recordGatewayRefundEvent({ repo }, notice({ status: "failed", at: T1 }));
    expect(errorSpy).not.toHaveBeenCalled();
    const [event] = await repo.listGatewayRefundEvents();
    expect(event.status).toBe("succeeded");
  });

  it.each(["pending", "requires_action", "succeeded"] as const)(
    "转 %s 不告警",
    async (status) => {
      const repo = new InMemoryRepository();
      await recordGatewayRefundEvent({ repo }, notice({ status: "pending" }));
      await recordGatewayRefundEvent({ repo }, notice({ status, at: T2 }));
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );
});

describe("recordGatewayRefundEvent：pending 退款确认成功后补发 jobRefunded（#2947）", () => {
  it("pending → succeeded：发单方收到恰好一条 jobRefunded；pending 当场不发", async () => {
    const setup = await seedRefundedJob();
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
    // 告警没有被误触
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("requires_action → succeeded：同样补发一条", async () => {
    const setup = await seedRefundedJob();
    await confirmRefund(setup, ["pending", "requires_action"]);
    expect(notified(setup)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
  });

  it("succeeded 事件重放：不重发；乱序的旧 pending 事件（t1 晚于 t2 到）也不发", async () => {
    const setup = await seedRefundedJob();
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toHaveLength(1);
    // 同一 succeeded 事件重放
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "succeeded", at: T2 }),
    );
    // 乱序：更早的 pending 事件在 succeeded 之后才到，被守卫挡住
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "pending", at: T1 }),
    );
    expect(notified(setup)).toHaveLength(1);
  });

  it("首个事件就是 succeeded（派发当场已发过）：不发", async () => {
    const setup = await seedRefundedJob();
    await confirmRefund(setup, []);
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // REF-040：Stripe 的 event.created 只精确到秒，succeeded 之后同一秒
  // 到达的 pending 事件被存储守卫挡住（状态只前进），后面真正的
  // succeeded 再到时 previousStatus 仍是 succeeded，不补发第二条
  // jobRefunded。
  it("succeeded 后同秒晚到的 pending 被挡住：再来的 succeeded 不重复发 jobRefunded", async () => {
    const setup = await seedRefundedJob();
    // 派发当场已确认成功（通知由派发规则发过，这里只看 webhook 侧）
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "succeeded", at: T1 }),
    );
    expect(notified(setup)).toEqual([]);
    // 同一秒晚到的 refund.updated（pending）：被守卫挡住，不改变存储
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "pending", at: T1 }),
    );
    // 之后的 succeeded：previousStatus 仍是 succeeded，不补发
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "succeeded", at: T2 }),
    );
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    const [event] = await setup.repo.listGatewayRefundEvents();
    expect(event.status).toBe("succeeded");
  });

  it("external 退款（不带 ledgerEntryId）：不发；同设置的平台退款发一条", async () => {
    const repo = new InMemoryRepository();
    const notifier = new FakeNotifier();
    const jobId = (await repo.saveJob(newJob("r1"))).id;
    const entry = await appendRefundEntry(repo, jobId, "r1", 2_000);
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_1",
      amount: 2_000,
      reference: "re_1",
    });
    // external：Stripe 后台手工退，从 pending 到 succeeded
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      notice({ status: "pending", at: T1 }),
    );
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      notice({ status: "succeeded", at: T2 }),
    );
    expect(notifier.items).toEqual([]);
    // 正例对照：同一张单的平台退款确认后发一条，notifier 注入无误
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      notice({ refundId: "re_2", ledgerEntryId: "le-2", status: "pending", at: T3 }),
    );
    await repo.recordGatewayRefund({
      ledgerEntryId: "le-2",
      jobId,
      paymentIntentId: "pi_1",
      amount: 1_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      notice({ refundId: "re_2", ledgerEntryId: "le-2", status: "succeeded", at: T4 }),
    );
    expect(notified({ repo, notifier, jobId })).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId } },
    ]);
  });

  it("同 Job 另一笔退款还在 pending：第一笔确认不发，第二笔确认才发一条", async () => {
    const setup = await seedRefundedJob();
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: "le-2",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 1_000,
      reference: "re_2",
    });
    // 两笔都在途（pending 事件都先到，与生产一致：派发后 Stripe 对每笔
    // 退款都发 pending）
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: "le-2", status: "pending", at: T1 }),
    );
    // 第一笔（re_1）确认：re_2 还在途，不发
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([]);
    // 第二笔（re_2）确认：这时才发，整张单只此一条
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: "le-2", status: "succeeded", at: T4 }),
    );
    expect(notified(setup)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
  });

  it("同 Job 拆分路径的 part 还在 pending：第一笔确认不发，part 确认才发一条", async () => {
    const setup = await seedRefundedJob();
    // 拆分路径（gateway_refund_parts）：同一分录拆到另一笔 PaymentIntent
    await setup.repo.recordGatewayRefundPart({
      ledgerEntryId: "le-2",
      jobId: setup.jobId,
      paymentIntentId: "pi_top_up",
      amount: 1_000,
      reference: "re_part_1",
      createdAt: T1,
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({
        refundId: "re_part_1",
        paymentIntentId: "pi_top_up",
        ledgerEntryId: "le-2",
        status: "pending",
        at: T1,
      }),
    );
    // 第一笔（re_1）确认：part 还在途，不发
    await confirmRefund(setup, ["pending"]);
    const afterFirst = notified(setup);
    // part 确认：这时才发，整张单只此一条（先断言正例）
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({
        refundId: "re_part_1",
        paymentIntentId: "pi_top_up",
        ledgerEntryId: "le-2",
        status: "succeeded",
        at: T4,
      }),
    );
    expect(notified(setup)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
    expect(afterFirst).toEqual([]);
  });

  it.each(["failed", "canceled"] as const)(
    "同 Job 另一笔退款已 %s（未作废重派）：确认成功也不发；对照组无失败的同设置发一条",
    async (siblingStatus) => {
      const control = await seedRefundedJob();
      await confirmRefund(control, ["pending"]);
      expect(notified(control)).toHaveLength(1);

      const setup = await seedRefundedJob();
      await setup.repo.recordGatewayRefund({
        ledgerEntryId: "le-2",
        jobId: setup.jobId,
        paymentIntentId: "pi_1",
        amount: 1_000,
        reference: "re_2",
      });
      for (const status of ["pending", siblingStatus] as const) {
        await recordGatewayRefundEvent(
          { repo: setup.repo, notify: setup },
          notice({
            refundId: "re_2",
            ledgerEntryId: "le-2",
            status,
            at: status === "pending" ? T1 : T2,
          }),
        );
      }
      await confirmRefund(setup, ["pending"]);
      expect(notified(setup)).toEqual([]);
    },
  );

  it("Job 有退款差额记录（shortfall）：确认成功也不发", async () => {
    const setup = await seedRefundedJob();
    await setup.repo.recordGatewayRefundShortfall({
      ledgerEntryId: "le-9",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      entryAmount: 9_000,
      refundedAmount: 2_000,
      shortfall: 7_000,
    });
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([]);
  });

  // #3717（#3656 拆 2）：差额被 succeeded、未登记的网关外退款全部吸收
  // 时算退完，平台退款确认 succeeded 的那次事件照常补发
  it("Job 有差额但被 succeeded 的网关外退款全部吸收：确认成功时补发一条 jobRefunded（#3717）", async () => {
    const setup = await seedRefundedJob();
    await setup.repo.recordGatewayRefundShortfall({
      ledgerEntryId: "le-9",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      entryAmount: 9_000,
      refundedAmount: 2_000,
      shortfall: 7_000,
    });
    // 网关外 succeeded 退款 70.00，恰好吸收 70.00 的差额
    await setup.repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717",
      paymentIntentId: "pi_1",
      amount: 7_000,
      origin: "external",
      status: "succeeded",
      at: T1,
    });
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
  });

  it("差额只被网关外退款吸收一部分：不发（#3717）", async () => {
    const setup = await seedRefundedJob();
    await setup.repo.recordGatewayRefundShortfall({
      ledgerEntryId: "le-9",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      entryAmount: 9_000,
      refundedAmount: 2_000,
      shortfall: 7_000,
    });
    // succeeded 只吸收 30.00，差额 70.00 没吸收完；pending 的 40.00
    // 不算额度（钱还没确认退回）
    await setup.repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_s",
      paymentIntentId: "pi_1",
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: T1,
    });
    await setup.repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_p",
      paymentIntentId: "pi_1",
      amount: 4_000,
      origin: "external",
      status: "pending",
      at: T1,
    });
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([]);
  });

  it("已登记的网关外退款（reference 在落库记录里）不算吸收额度：不发（#3717）", async () => {
    const setup = await seedRefundedJob();
    await setup.repo.recordGatewayRefundShortfall({
      ledgerEntryId: "le-9",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      entryAmount: 9_000,
      refundedAmount: 2_000,
      shortfall: 7_000,
    });
    // 同一笔钱已在 gateway_refunds 里（reference 就是退款号）：再算额度
    // 就是重复抵扣，7_000 的「网关外」事件不能吸收差额。退款号要和被确认的
    // 平台退款 re_1 分开，否则 confirmRefund 写的 platform 事件会把它覆盖掉
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: "le-2",
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 7_000,
      reference: "re_registered",
    });
    await setup.repo.recordGatewayRefundEvent({
      refundId: "re_registered",
      paymentIntentId: "pi_1",
      amount: 7_000,
      origin: "external",
      status: "succeeded",
      at: T1,
    });
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([]);
  });

  it("差额上的 PaymentIntent 恰好查一次 listExternalGatewayRefundEvents；没有差额时不查（#3717）", async () => {
    // 有差额：按差额上的 PI 一次查出
    const withShortfall = await seedRefundedJob();
    await withShortfall.repo.recordGatewayRefundShortfall({
      ledgerEntryId: "le-9",
      jobId: withShortfall.jobId,
      paymentIntentId: "pi_1",
      entryAmount: 9_000,
      refundedAmount: 2_000,
      shortfall: 7_000,
    });
    const spyWith = vi.spyOn(
      withShortfall.repo,
      "listExternalGatewayRefundEvents",
    );
    await confirmRefund(withShortfall, ["pending"]);
    expect(spyWith).toHaveBeenCalledTimes(1);
    expect(spyWith).toHaveBeenCalledWith(["pi_1"]);

    // 没有差额：照常补发，且不多查
    const noShortfall = await seedRefundedJob();
    const spyWithout = vi.spyOn(
      noShortfall.repo,
      "listExternalGatewayRefundEvents",
    );
    await confirmRefund(noShortfall, ["pending"]);
    expect(spyWithout).toHaveBeenCalledTimes(0);
    expect(notified(noShortfall)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: noShortfall.jobId } },
    ]);
  });

  it("Organization 名下 Job：发单成员照收，企业全部 Org Admin 也各收一条（同 kind、同 jobId），orgId 不收（#3429）", async () => {
    const repo = new InMemoryRepository();
    const notifier = new FakeNotifier();
    await repo.createUser({ id: "creator", phone: "+64210000001", role: "requester" });
    await repo.createUser({ id: "m1", phone: "+64210000002", role: "requester" });
    await repo.createUser({ id: "a2", phone: "+64210000003", role: "requester" });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: T1 },
      "creator",
    );
    await repo.addOrganizationMember({ orgId: org.id, userId: "m1", role: "member" });
    await repo.addOrganizationMember({ orgId: org.id, userId: "a2", role: "admin" });
    const jobId = (await repo.saveJob(newJob(org.id, { publishedBy: "m1" }))).id;
    const entry = await appendRefundEntry(repo, jobId, "m1", 2_000);
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_1",
      amount: 2_000,
      reference: "re_1",
    });
    const orgSetup = { repo, notifier, jobId };
    await confirmRefund(orgSetup, ["pending"]);
    // 整表比对：每人恰好 1 条、事件与发布 Member 的 kind/jobId 一致且只有
    // {kind, jobId}（不带金额字段）；发布 Member 在前、管理员按加入顺序，
    // orgId 本身一条不收
    expect(notified(orgSetup)).toEqual([
      { userId: "m1", event: { kind: "jobRefunded", jobId } },
      { userId: "creator", event: { kind: "jobRefunded", jobId } },
      { userId: "a2", event: { kind: "jobRefunded", jobId } },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("企业单发单人本人是管理员：只收一条 jobRefunded，不重复（#3429）", async () => {
    const repo = new InMemoryRepository();
    const notifier = new FakeNotifier();
    await repo.createUser({ id: "creator", phone: "+64210000001", role: "requester" });
    await repo.createUser({ id: "a2", phone: "+64210000003", role: "requester" });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: T1 },
      "creator",
    );
    await repo.addOrganizationMember({ orgId: org.id, userId: "a2", role: "admin" });
    const jobId = (await repo.saveJob(newJob(org.id, { publishedBy: "creator" }))).id;
    const entry = await appendRefundEntry(repo, jobId, "creator", 2_000);
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_1",
      amount: 2_000,
      reference: "re_1",
    });
    const orgSetup = { repo, notifier, jobId };
    await confirmRefund(orgSetup, ["pending"]);
    // creator 既是发布人又是管理员：收件人完整序列 [发布人, 其他管理员]，
    // creator 恰好 1 条
    expect(notified(orgSetup)).toEqual([
      { userId: "creator", event: { kind: "jobRefunded", jobId } },
      { userId: "a2", event: { kind: "jobRefunded", jobId } },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("publish 抛错：不抛出、只记一条日志（完整文案，不带 message）；后续退款照常发出", async () => {
    const setup = await seedRefundedJob();
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    await expect(confirmRefund(setup, ["pending"])).resolves.toBeUndefined();
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(notified(setup)).toEqual([]);
    // 后续：换一张单退款确认，publish 恢复后照常发出，日志没有多记
    const jobId2 = (await setup.repo.saveJob(newJob("r2"))).id;
    const entry2 = await appendRefundEntry(setup.repo, jobId2, "r2", 1_000);
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: entry2.id,
      jobId: jobId2,
      paymentIntentId: "pi_2",
      amount: 1_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", paymentIntentId: "pi_2", ledgerEntryId: "le-2", status: "pending", at: T3 }),
    );
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", paymentIntentId: "pi_2", ledgerEntryId: "le-2", status: "succeeded", at: T4 }),
    );
    expect(notified(setup)).toEqual([
      { userId: "r2", event: { kind: "jobRefunded", jobId: jobId2 } },
    ]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
  });

  it("查收件人抛错：不抛出、只记一条日志（找不到 Job 时以退款号定位）", async () => {
    const setup = await seedRefundedJob();
    vi.spyOn(setup.repo, "getJob").mockRejectedValue(new TypeError("db down"));
    await expect(confirmRefund(setup, ["pending"])).resolves.toBeUndefined();
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(notified(setup)).toEqual([]);
  });

  // #3962 起平台入口发之前先占位（和网关外入口、派发轮末共用同一张表）。
  // 发送失败靠派发轮补发：webhook 侧重投补不回来——事件已是 succeeded，
  // 不算迁移，走不到这里
  it("publish 抛错：占位标成失败等派发轮重发；同一事件重放不再发、不再记日志（#3962）", async () => {
    const setup = await seedRefundedJob();
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    await expect(confirmRefund(setup, ["pending"])).resolves.toBeUndefined();
    expect(notified(setup)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    // 占位标成失败：派发轮每轮开头列得到、能重新占回重发
    expect(
      await setup.repo.listFailedJobRefundedNotices(10),
    ).toEqual([{ jobId: setup.jobId, lastEntryId: setup.entryId }]);
    // 同一事件重放：webhook 侧不重发（重发是派发轮的事），也不再记日志
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "succeeded", at: T2 }),
    );
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(
      await setup.repo.reclaimJobRefundedNotice(setup.jobId, setup.entryId),
    ).toBe(true);
  });

  it("标失败占位这一步也抛错：不抛出，只多记一行日志（占位留在未标失败的状态，#3369 的已知缺口）（#3962）", async () => {
    const setup = await seedRefundedJob();
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    vi.spyOn(setup.repo, "markJobRefundedNoticeFailed").mockRejectedValue(
      new TypeError("db down"),
    );
    await expect(confirmRefund(setup, ["pending"])).resolves.toBeUndefined();
    expect(notified(setup)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
  });

  it("占位抛错：不抛出、只记一行日志（带 jobId），不发；事件照常落库（#3962）", async () => {
    const setup = await seedRefundedJob();
    vi.spyOn(setup.repo, "claimJobRefundedNotice").mockRejectedValue(
      new TypeError("db down"),
    );
    await expect(confirmRefund(setup, ["pending"])).resolves.toBeUndefined();
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(notified(setup)).toEqual([]);
    const [event] = await setup.repo.listGatewayRefundEvents();
    expect(event.status).toBe("succeeded");
  });

  // 待派发分录的口径（#1014）：付款记录拿到 PaymentIntent 的 Job 才算，
  // 所以夹具用付过款的 seedPartiallyRefundedJob，不用 seedRefundedJob
  it("同 Job 还有待派发的退款分录：平台入口占不到位、不发（留给派发轮最后一轮发）（#3962）", async () => {
    const setup = await seedPartiallyRefundedJob();
    // 第二条退款分录 5.00：平台退款 re_2 已发出、还在 pending
    const second = await appendRefundEntry(setup.repo, setup.jobId, "r1", 5_000);
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: second.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "pending", at: T2 }),
    );
    // 又一条 5.00 的退款分录，还没派发
    const later = await appendRefundEntry(setup.repo, setup.jobId, "r1", 5_000);
    // re_2 确认：这张 Job 还没退完，占不到位，不发
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "succeeded", at: T3 }),
    );
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    // 派发那一轮把它退出去之后仍占得到位：通知由轮末发
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: later.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_3",
    });
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(later.id);
  });

  it("派发轮末已经发过（占位已被占）：之后同一张 Job 上还在途的平台退款确认成功时不重复发（#3962）", async () => {
    const setup = await seedRefundedJob();
    // 派发轮末已经占位发过一条（通知由派发轮发，这里只留下占位）
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(
      setup.entryId,
    );
    // 之后这笔还在途的平台退款才确认成功：占不到位，不重复发
    await confirmRefund(setup, ["pending"]);
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("failed（首次转失败）：仍只告警、0 条通知（现有处理不变）", async () => {
    const setup = await seedRefundedJob();
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "pending", at: T1 }),
    );
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ ledgerEntryId: "le-1", status: "failed", at: T2 }),
    );
    expect(alertLines()).toEqual([
      "[ops-alert] refund-failed refundId=re_1 paymentIntentId=pi_1 origin=platform",
    ]);
    expect(notified(setup)).toEqual([]);
  });

  it("不传 notify：pending → succeeded 行为与现在一致（落库推进、不发通知也不报错）", async () => {
    const repo = new InMemoryRepository();
    await repo.recordGatewayRefund({
      ledgerEntryId: "le-1",
      jobId: (await repo.saveJob(newJob("r1"))).id,
      paymentIntentId: "pi_1",
      amount: 2_000,
      reference: "re_1",
    });
    await recordGatewayRefundEvent(
      { repo },
      notice({ ledgerEntryId: "le-1", status: "pending", at: T1 }),
    );
    await recordGatewayRefundEvent(
      { repo },
      notice({ ledgerEntryId: "le-1", status: "succeeded", at: T2 }),
    );
    const [event] = await repo.listGatewayRefundEvents();
    expect(event.status).toBe("succeeded");
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// 网关外退款后来才确认成功、吸收全部差额时补发 jobRefunded（#3848，
// #3717 的已知缺口）：派发轮末只认当时已 succeeded 的网关外退款，之后
// Stripe 推来的 pending → succeeded 由这里补发；占位复用
// claimJobRefundedNotice，和派发轮、事件重放之间都只发一条。
describe("recordGatewayRefundEvent：网关外退款确认成功、差额被全部吸收时补发 jobRefunded（#3848）", () => {
  /** 带 webhook 的通知依赖推一条网关外退款事件。 */
  function push(setup: Setup, overrides: Partial<GatewayRefundEventNotice>) {
    return recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      externalNotice(overrides),
    );
  }

  /** 发单人本人那一条 jobRefunded（事件只有 kind 与 jobId，不带金额）。 */
  function oneNotice(setup: Setup) {
    return [{ userId: "r1", event: { kind: "jobRefunded", jobId: setup.jobId } }];
  }

  /** 存储里网关外退款 re_ext 的状态。 */
  async function externalStatus(setup: Setup): Promise<string | undefined> {
    return (await setup.repo.listGatewayRefundEvents()).find(
      (item) => item.refundId === "re_ext",
    )?.status;
  }

  /** 在 Job 上再追加一条退给 userId 的 5.00 退款分录（Secured Amount）。 */
  async function appendMoreRefundEntry(setup: Setup, userId: string) {
    return setup.repo.appendLedgerEntry({
      at: T1,
      from: `SECURED:${setup.jobId}`,
      to: `REQUESTER:${userId}`,
      amount: 5_000,
      jobId: setup.jobId,
      memo: "Refund Secured Amount",
    });
  }

  /**
   * 给 Job 加一笔补付（PI pi_topup）：补付上一条 5.00 的退款分录，平台
   * 只退出去 3.00（re_topup，已确认 succeeded），2.00 记成差额。
   */
  async function addTopUpShortfall(setup: ShortfallSetup): Promise<void> {
    const topUp = await setup.repo.savePendingTopUp({
      jobId: setup.jobId,
      kind: "price_change",
      newPrice: 15_000,
      amount: 5_000,
      fee: 250,
    });
    await setup.repo.setTopUpPaymentIntent(topUp.id, "pi_topup");
    const entry = await setup.repo.appendLedgerEntry({
      at: T0,
      from: `SECURED:${setup.jobId}`,
      to: "REQUESTER:r1",
      amount: 5_000,
      jobId: setup.jobId,
      memo: "Refund Secured Amount",
    });
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_topup",
      amount: 3_000,
      reference: "re_topup",
    });
    await setup.repo.recordGatewayRefundShortfall({
      ledgerEntryId: entry.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_topup",
      entryAmount: 5_000,
      refundedAmount: 3_000,
      shortfall: 2_000,
    });
  }

  it("差额 30.00：网关外退款先以 pending 落库不发，随后 webhook 推 succeeded 30.00 → 发且只发一次；同一事件重放不再发（#3848 验收标准 1）", async () => {
    const setup = await seedShortfallJob();
    // Stripe 后台手工退 30.00：先到的是 pending（钱还没确认退回）
    await push(setup, { amount: 3_000, status: "pending", at: T2 });
    expect(notified(setup)).toEqual([]);
    // succeeded 30.00：差额 30.00 被全部吸收
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    // 同一事件重放：仍是这一条
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    // 派发轮末对同一张 Job 再占位：占不到（webhook 已占），不会再发
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("网关外 pending → succeeded 只有 20.00、差额 30.00：不发、不占位；再来一笔 succeeded 10.00 补齐后才发一条（#3848 验收标准 2）", async () => {
    const setup = await seedShortfallJob();
    const claim = vi.spyOn(setup.repo, "claimJobRefundedNotice");
    await push(setup, { amount: 2_000, status: "pending", at: T2 });
    // 只确认了 20.00：差额还剩 10.00 没吸收
    await push(setup, { amount: 2_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    expect(claim).not.toHaveBeenCalled();
    // 另一笔网关外退款 10.00 确认：差额被吸收完，这时才发一条
    await push(setup, { refundId: "re_ext_2", amount: 1_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(claim.mock.calls).toEqual([[setup.jobId, ["re_1"]]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("没有差额的 Job（退款分录已被平台全额退完 / 只付了款没有任何退款分录）收到网关外 pending → succeeded、或首个事件就是 succeeded：不发、不占位、不查吸收额度，行为与 main 一致（#3848 验收标准 2）", async () => {
    const seeds = [
      seedPartiallyRefundedJob("r1", {}, { entry: 10_000, refunded: 10_000 }),
      seedUnrefundedJob(),
    ];
    for (const seeded of seeds) {
      const setup = await seeded;
      const external = vi.spyOn(setup.repo, "listExternalGatewayRefundEvents");
      const claim = vi.spyOn(setup.repo, "claimJobRefundedNotice");
      // 先 pending 后 succeeded
      await push(setup, { amount: 3_000, status: "pending", at: T2 });
      await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
      expect(notified(setup)).toEqual([]);
      // 换一笔网关外退款，首个事件就是 succeeded
      await push(setup, { refundId: "re_ext_2", amount: 3_000, status: "succeeded", at: T4 });
      expect(notified(setup)).toEqual([]);
      expect(external).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    }
  });

  it("首个事件就是 succeeded 30.00（之前没有 pending 事件）：差额同样被全部吸收，补发一条", async () => {
    const setup = await seedShortfallJob();
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("额度恰好等于差额才算吸收完：succeeded 29.99 不发，再补 0.01 到 30.00 才发一条", async () => {
    const setup = await seedShortfallJob();
    await push(setup, { amount: 2_999, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    await push(setup, { refundId: "re_ext_2", amount: 1, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("succeeded 后同秒晚到的 pending 被挡住（#3830），之后重放的 succeeded：仍是这一条", async () => {
    const setup = await seedShortfallJob();
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    // 同一秒晚到的 refund.updated（pending）：被守卫挡住，不改变存储
    await push(setup, { amount: 3_000, status: "pending", at: T3 });
    await push(setup, { amount: 3_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(await externalStatus(setup)).toBe("succeeded");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("派发轮末已经发过（占位已被占）：之后网关外退款 pending → succeeded 不重复发", async () => {
    const setup = await seedShortfallJob();
    // 另一笔网关外退款 30.00 早已 succeeded：派发轮末判定差额被全部吸收，
    // 占位发过一条（通知由派发轮发，这里只留下占位）
    await setup.repo.recordGatewayRefundEvent({
      refundId: "re_ext_early",
      paymentIntentId: "pi_1",
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: T2,
    });
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(setup.entryId);
    // 之后又一笔网关外退款从 pending 转 succeeded：占不到位，不重复发
    await push(setup, { amount: 1_000, status: "pending", at: T3 });
    await push(setup, { amount: 1_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("同 Job 另一笔平台退款还在 pending：网关外退款确认成功时不发；那笔确认时由平台入口发一条", async () => {
    const setup = await seedShortfallJob();
    // 第二条退款分录 5.00（Service Fee 退回）：平台退款 re_2 已发出、还在 pending
    const second = await setup.repo.appendLedgerEntry({
      at: T1,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 5_000,
      jobId: setup.jobId,
      memo: "Refund Service Fee",
    });
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: second.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "pending", at: T2 }),
    );
    // 网关外 30.00 确认：差额被吸收了，但 re_2 还在途，不发
    await push(setup, { amount: 3_000, status: "pending", at: T2 });
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    // re_2 确认：平台入口（#2947 / #3717）发一条
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "succeeded", at: T4 }),
    );
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // #3962 堵上 #3848 留下的缺口：平台入口也先占位、和这里共用同一张
  // 占位表。以前它不占位，因为别的网关外退款吸收差额发过之后，这里仍
  // 占得到位、会再发一条
  it("平台入口因为别的网关外退款吸收差额发过之后，同一 PI 上又有一笔网关外退款确认成功：占不到位、不再发，整张 Job 只有一条（#3962 验收标准 1）", async () => {
    const setup = await seedShortfallJob();
    const second = await appendMoreRefundEntry(setup, "r1");
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: second.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "pending", at: T2 }),
    );
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    // re_2 确认：平台入口先占位（键是最后一条退款分录，即这第二条），
    // 发出整张 Job 唯一的一条
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "succeeded", at: T4 }),
    );
    expect(notified(setup)).toEqual(oneNotice(setup));
    // 之后又有一笔网关外退款（另一个退款号），首个事件就是 succeeded：
    // 差额仍算被全部吸收，但占位已被平台入口占过——不再发
    await push(setup, { refundId: "re_ext2", amount: 1_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // 两个 webhook 入口同时处理同一张 Job 的两笔确认：占位是一条原子的
  // INSERT … ON CONFLICT DO NOTHING（PG），这里用内存版验调用侧——两边
  // 都过了「退完了」的判断、都去占位时，只有一个占得到、只发一条
  it("平台入口和网关外入口并发（两边都读到对方已经 succeeded）：只有一个占到位，jobRefunded 只发一条（#3962 验收标准 2）", async () => {
    const setup = await seedShortfallJob();
    // 第二条退款分录 5.00：平台退款 re_2 还在 pending
    const second = await appendMoreRefundEntry(setup, "r1");
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: second.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_2",
    });
    await recordGatewayRefundEvent(
      { repo: setup.repo, notify: setup },
      notice({ refundId: "re_2", ledgerEntryId: second.id, status: "pending", at: T2 }),
    );
    // 网关外 30.00（吸收差额的那笔）也还在 pending
    await push(setup, { amount: 3_000, status: "pending", at: T2 });

    // 闸门：两个入口都把各自的事件落库、都开始读这张 Job 的退款结果
    // 之后才放行（事件先落库、通知在后），保证两边都读到对方已经
    // succeeded——否则谁先谁后取决于微任务的顺序，用例就不稳了
    const readOutcomes = setup.repo.listGatewayRefundOutcomes.bind(setup.repo);
    let arrived = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    vi.spyOn(setup.repo, "listGatewayRefundOutcomes").mockImplementation(
      async (jobIds) => {
        arrived += 1;
        if (arrived === 2) {
          openGate();
        }
        await gate;
        return readOutcomes(jobIds);
      },
    );
    const claim = vi.spyOn(setup.repo, "claimJobRefundedNotice");

    await Promise.all([
      recordGatewayRefundEvent(
        { repo: setup.repo, notify: setup },
        notice({ refundId: "re_2", ledgerEntryId: second.id, status: "succeeded", at: T3 }),
      ),
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ]);

    // 两边都过了判断、都去占位（否则下面「只发一条」可能只是因为有一边
    // 根本没走到占位），带的都是各自第 1 步读出的 reference 集合（#3985）；
    // 两个事件照常落库
    expect(claim.mock.calls).toEqual([
      [setup.jobId, ["re_1", "re_2"]],
      [setup.jobId, ["re_1", "re_2"]],
    ]);
    expect(
      (await setup.repo.listGatewayRefundEvents()).map((event) => [
        event.refundId,
        event.status,
      ]),
    ).toEqual([
      ["re_1", "succeeded"],
      ["re_2", "succeeded"],
      ["re_ext", "succeeded"],
    ]);
    // 谁占到不一定，不断言顺序；整张 Job 只此一条
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
    // 占位已被占：之后任何入口都不再发
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBeNull();
    expect(await setup.repo.listFailedJobRefundedNotices(10)).toEqual([]);
  });

  // #3985：webhook 入口不进 exclusive("advance") 锁，「读已登记的退款号」
  // 与「占位」之间，财务可能把一笔 succeeded 的网关外退款 E 登记到另一条
  // 待派发分录上。E 的钱记到了那条分录上、不能再当额度吸收差额，入口
  // 手上却是登记前读出的 reference，照它判「差额已吸收」会提前发（E 之
  // 外同一 PI 上还有在途的 F，F 失败时就是误报）。两个入口都把读出的
  // reference 集合带进占位：集合对不上就不占位、不发，这一轮漏发。
  describe("读 reference 与占位之间财务登记了网关外退款：不占位、不发（#3985）", () => {
    /** 一条 amount 的待派发退款分录（财务把 E 登记到它上面）。 */
    async function appendPendingEntry(setup: Setup, amount: Cents) {
      return setup.repo.appendLedgerEntry({
        at: T1,
        from: `SECURED:${setup.jobId}`,
        to: "REQUESTER:r1",
        amount,
        jobId: setup.jobId,
        memo: "Refund Secured Amount",
      });
    }

    /** 同一 PaymentIntent 上另一笔网关外退款 F：还在 pending。 */
    async function pushPendingExternal(setup: Setup) {
      await push(setup, {
        refundId: "re_ext_pending",
        amount: 500,
        status: "pending",
        at: T2,
      });
    }

    /**
     * 造 #3985 的窗口：spy 占位，第一次调用原实现之前先把网关外退款 E
     * （re_ext，30.00，入口读到时还没登记）登记到 entry 上——财务登记
     * 恰好提交在入口「读 reference」与「占位」之间。之后登记已提交、
     * X 不再待派发：没有 reference 条件的话占位成功、通知提前发。
     *
     * 登记结果记在返回的 registration 上，由用例在外面断言：入口把通知
     * 这一步的抛错吞掉，写在 spy 里的断言失败不会直接让用例变红；而且
     * 登记没落库的话 X 还待派发，「不发」就只是被待派发条件挡下。
     */
    function registerEBeforeClaim(setup: Setup, entry: LedgerEntry) {
      const claim = setup.repo.claimJobRefundedNotice.bind(setup.repo);
      const registration = { ok: false };
      const spy = vi
        .spyOn(setup.repo, "claimJobRefundedNotice")
        .mockImplementationOnce(async (jobId, references) => {
          registration.ok = (
            await setup.repo.registerExternalRefund({
              ledgerEntryId: entry.id,
              jobId,
              paymentIntentId: "pi_1",
              amount: 3_000,
              refundId: "re_ext",
              reason: "Stripe 后台手工退的款",
              operatorId: "operator-1",
              at: T3,
            })
          ).ok;
          return claim(jobId, references);
        });
      return { spy, registration };
    }

    it("网关外入口：E 确认成功的事件走到占位前 E 被登记到另一条分录上，不发 jobRefunded、不写占位", async () => {
      const setup = await seedShortfallJob();
      // 分录 X（30.00，待派发）
      const other = await appendPendingEntry(setup, 3_000);
      await pushPendingExternal(setup);
      const { spy: claim, registration } = registerEBeforeClaim(setup, other);

      // E（re_ext）确认成功 30.00：入口读到差额 30.00 被 E 全部吸收
      await push(setup, { amount: 3_000, status: "succeeded", at: T3 });

      // 窗口里的登记确实落了库；入口把第 1 步读出的 reference 集合
      // （只有 re_1）带进了占位
      expect(registration.ok).toBe(true);
      expect(claim.mock.calls).toEqual([[setup.jobId, ["re_1"]]]);
      expect(notified(setup)).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
      // 占位没写：登记之后已登记的是 re_1 + re_ext，之后的事件读到的
      // 就是这一份，带它仍占得到位——不会被当成「已占过」而永远漏发
      expect(
        await setup.repo.claimJobRefundedNotice(setup.jobId, ["re_1", "re_ext"]),
      ).toBe(other.id);
    });

    it("平台入口：平台退款确认成功的事件走到占位前，吸收差额的网关外退款被登记到另一条分录上，不发 jobRefunded、不写占位", async () => {
      const setup = await seedShortfallJob();
      // 平台退款 re_2（第二条分录 5.00）先 pending
      const second = await appendMoreRefundEntry(setup, "r1");
      await setup.repo.recordGatewayRefund({
        ledgerEntryId: second.id,
        jobId: setup.jobId,
        paymentIntentId: "pi_1",
        amount: 5_000,
        reference: "re_2",
      });
      await recordGatewayRefundEvent(
        { repo: setup.repo, notify: setup },
        notice({ refundId: "re_2", ledgerEntryId: second.id, status: "pending", at: T2 }),
      );
      // E（re_ext）确认成功 30.00 先到：那时分录 X 还待派发，网关外
      // 入口占不到位、不发
      const other = await appendPendingEntry(setup, 3_000);
      await pushPendingExternal(setup);
      await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
      expect(notified(setup)).toEqual([]);
      const { spy: claim, registration } = registerEBeforeClaim(setup, other);

      // re_2 确认成功：平台入口读到差额 30.00 被 E 全部吸收
      await recordGatewayRefundEvent(
        { repo: setup.repo, notify: setup },
        notice({ refundId: "re_2", ledgerEntryId: second.id, status: "succeeded", at: T4 }),
      );

      // 窗口里的登记确实落了库；入口把第 1 步读出的 reference 集合
      // （re_1、re_2）带进了占位
      expect(registration.ok).toBe(true);
      expect(claim.mock.calls).toEqual([[setup.jobId, ["re_1", "re_2"]]]);
      expect(notified(setup)).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
      // 占位没写：用登记之后的集合仍占得到位
      expect(
        await setup.repo.claimJobRefundedNotice(setup.jobId, [
          "re_1",
          "re_2",
          "re_ext",
        ]),
      ).toBe(other.id);
    });
  });

  it("同 Job 另一笔平台退款已 failed（还没作废重派）：网关外退款确认成功也不发，只留原有的失败告警", async () => {
    const setup = await seedShortfallJob();
    const second = await appendMoreRefundEntry(setup, "r1");
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: second.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_2",
    });
    for (const status of ["pending", "failed"] as const) {
      await recordGatewayRefundEvent(
        { repo: setup.repo, notify: setup },
        notice({ refundId: "re_2", ledgerEntryId: second.id, status, at: T2 }),
      );
    }
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    // 日志只有 re_2 首次转失败的那条告警，没有通知侧的
    expect(alertLines()).toEqual([
      "[ops-alert] refund-failed refundId=re_2 paymentIntentId=pi_1 origin=platform",
    ]);
  });

  it("同 Job 还有待派发的退款分录：占不到位、不发（留给派发轮最后一轮发）", async () => {
    const setup = await seedShortfallJob();
    // 又一条 5.00 的退款分录，还没派发
    const later = await appendMoreRefundEntry(setup, "r1");
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    // 派发那一轮把它退出去之后仍占得到位：通知由轮末发
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: later.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 5_000,
      reference: "re_3",
    });
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(later.id);
  });

  it("已登记的网关外退款（reference 在落库记录里）不算吸收额度：不发；再来一笔未登记的 succeeded 30.00 才发一条", async () => {
    const setup = await seedShortfallJob();
    // 财务把 Stripe 后台那笔 30.00 登记进了 gateway_refunds（reference 就是
    // 它的退款号 re_ext）：同一笔钱只算一次，不能再当额度吸收差额
    const registered = await appendMoreRefundEntry(setup, "r1");
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: registered.id,
      jobId: setup.jobId,
      paymentIntentId: "pi_1",
      amount: 3_000,
      reference: "re_ext",
    });
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    // 另一笔没登记过的网关外退款 30.00：吸收完差额
    await push(setup, { refundId: "re_ext_2", amount: 3_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("网关外退款在 Top-up 的 PaymentIntent 上：按 top_ups 找回 Job，吸收的是那个 PI 上的差额", async () => {
    const setup = await seedPartiallyRefundedJob();
    await addTopUpShortfall(setup);
    await push(setup, { paymentIntentId: "pi_topup", amount: 2_000, status: "pending", at: T2 });
    expect(notified(setup)).toEqual([]);
    await push(setup, { paymentIntentId: "pi_topup", amount: 2_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("额度不能跨 PaymentIntent 借用：补付 PI 上的网关外退款再多，首次付款 PI 上还差的 30.00 没被吸收就不发", async () => {
    const setup = await seedShortfallJob();
    await addTopUpShortfall(setup);
    // 补付 PI 上确认了 50.00（超过它自己 2.00 的差额），pi_1 上还差 30.00
    await push(setup, { paymentIntentId: "pi_topup", amount: 5_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    // pi_1 上的网关外退款也确认了 30.00：两个 PI 的差额都吸收完，发一条
    await push(setup, { refundId: "re_ext_2", amount: 3_000, status: "succeeded", at: T4 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("Organization 名下 Job：发布 Member 与每个 Org Admin 各收一条（同 kind、同 jobId，不带金额），orgId 不收（#3346）", async () => {
    const { repo, orgId } = await seedOrgRepo();
    const setup = await seedShortfallJob(orgId, { publishedBy: "m1" }, repo);
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([
      { userId: "m1", event: { kind: "jobRefunded", jobId: setup.jobId } },
      { userId: "creator", event: { kind: "jobRefunded", jobId: setup.jobId } },
      { userId: "a2", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("publish 抛错：不抛出、只记一行日志，占位标成失败等派发轮重发；同一事件重放不再发", async () => {
    const setup = await seedShortfallJob();
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    expect(notified(setup)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    // 占位标成失败：派发轮每轮开头列得到、能重新占回重发
    expect(
      await setup.repo.listFailedJobRefundedNotices(10),
    ).toEqual([{ jobId: setup.jobId, lastEntryId: setup.entryId }]);
    // 同一事件重放：webhook 侧不重发（重发是派发轮的事）
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    expect(await setup.repo.reclaimJobRefundedNotice(setup.jobId, setup.entryId)).toBe(true);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("企业单多个收件人里有一个 publish 抛错：其余收件人照发，整条占位标失败（下一轮重发）", async () => {
    const { repo, orgId } = await seedOrgRepo();
    const setup = await seedShortfallJob(orgId, { publishedBy: "m1" }, repo);
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    // 发布 Member 那一条失败了；两个管理员照发
    expect(notified(setup)).toEqual([
      { userId: "creator", event: { kind: "jobRefunded", jobId: setup.jobId } },
      { userId: "a2", event: { kind: "jobRefunded", jobId: setup.jobId } },
    ]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(
      await setup.repo.listFailedJobRefundedNotices(10),
    ).toEqual([{ jobId: setup.jobId, lastEntryId: setup.entryId }]);
  });

  it("查收件人抛错：不抛出、只记一行日志，占位标成失败（没发出任何一条）", async () => {
    const setup = await seedShortfallJob();
    vi.spyOn(setup.repo, "getJob").mockRejectedValue(new TypeError("db down"));
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    expect(notified(setup)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(
      await setup.repo.listFailedJobRefundedNotices(10),
    ).toEqual([{ jobId: setup.jobId, lastEntryId: setup.entryId }]);
  });

  it("标失败占位这一步也抛错：不抛出，只多记一行日志（占位留在未标失败的状态，#3369 的已知缺口）", async () => {
    const setup = await seedShortfallJob();
    vi.spyOn(setup.notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    vi.spyOn(setup.repo, "markJobRefundedNoticeFailed").mockRejectedValue(
      new TypeError("db down"),
    );
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    expect(notified(setup)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
  });

  it("按 PaymentIntent 找 Job 抛错：不抛出、只记一行日志（还没查到 Job，以退款号定位）；事件照常落库，不发", async () => {
    const setup = await seedShortfallJob();
    vi.spyOn(setup.repo, "findJobIdByPaymentIntent").mockRejectedValue(
      new TypeError("db down"),
    );
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    expect(errorSpy.mock.calls).toEqual([
      ["notification jobRefunded re_ext: TypeError"],
    ]);
    expect(notified(setup)).toEqual([]);
    expect(await externalStatus(setup)).toBe("succeeded");
  });

  it("占位抛错：不抛出、只记一行日志（带 jobId），不发", async () => {
    const setup = await seedShortfallJob();
    vi.spyOn(setup.repo, "claimJobRefundedNotice").mockRejectedValue(
      new TypeError("db down"),
    );
    await expect(
      push(setup, { amount: 3_000, status: "succeeded", at: T3 }),
    ).resolves.toBeUndefined();
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${setup.jobId}: TypeError`],
    ]);
    expect(notified(setup)).toEqual([]);
  });

  it("不写账本、不改已有分录与退款记录：补发前后账本、网关退款、差额与拆分记录逐项相等", async () => {
    const setup = await seedShortfallJob();
    const ledgerBefore = await setup.repo.listLedgerEntries();
    const refundsBefore = await setup.repo.listGatewayRefundOutcomes([setup.jobId]);
    const partsBefore = await setup.repo.listGatewayRefundParts([setup.jobId]);
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual(oneNotice(setup));
    expect(await setup.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await setup.repo.listGatewayRefundOutcomes([setup.jobId])).toEqual(refundsBefore);
    expect(await setup.repo.listGatewayRefundParts([setup.jobId])).toEqual(partsBefore);
  });

  it("查询次数：按 PI 找 Job 一次、额度按差额上的 PI 查一次、占位一次；pending 时一次都不查", async () => {
    const setup = await seedShortfallJob();
    const findByIntent = vi.spyOn(setup.repo, "findJobIdByPaymentIntent");
    const external = vi.spyOn(setup.repo, "listExternalGatewayRefundEvents");
    const claim = vi.spyOn(setup.repo, "claimJobRefundedNotice");
    await push(setup, { amount: 3_000, status: "pending", at: T2 });
    expect(findByIntent).not.toHaveBeenCalled();
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(findByIntent.mock.calls).toEqual([["pi_1"]]);
    expect(external).toHaveBeenCalledWith(["pi_1"]);
    expect(claim.mock.calls).toEqual([[setup.jobId, ["re_1"]]]);
    // 重放：状态已是 succeeded，不再查
    await push(setup, { amount: 3_000, status: "succeeded", at: T3 });
    expect(findByIntent).toHaveBeenCalledTimes(1);
    expect(external).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("PaymentIntent 不属于任何 Job：不发、不报错", async () => {
    const setup = await seedShortfallJob();
    await push(setup, { paymentIntentId: "pi_none", amount: 3_000, status: "succeeded", at: T3 });
    expect(notified(setup)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // webhook 解析层已按 pi_ 前缀判过型（isStripeId），这里是第二道：形状
  // 非法的 PI 在按 PI 找 Job 那一步被守卫挡下，当作不属于任何 Job。
  it.each(allMaliciousStrings)(
    "PaymentIntent 形状非法（$label）：当作不属于任何 Job，不发、不报错、不打日志",
    async ({ value }) => {
      const setup = await seedShortfallJob();
      const claim = vi.spyOn(setup.repo, "claimJobRefundedNotice");
      await expect(
        push(setup, { paymentIntentId: value, amount: 3_000, status: "succeeded", at: T3 }),
      ).resolves.toBeUndefined();
      expect(notified(setup)).toEqual([]);
      expect(claim).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      // 这张 Job 的差额还在：没被占过位，派发轮末仍占得到
      expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(setup.entryId);
    },
  );

  it("不传 notify：网关外 pending → succeeded 照常落库推进，不发通知也不报错", async () => {
    const setup = await seedShortfallJob();
    await recordGatewayRefundEvent(
      { repo: setup.repo },
      externalNotice({ amount: 3_000, status: "pending", at: T2 }),
    );
    await recordGatewayRefundEvent(
      { repo: setup.repo },
      externalNotice({ amount: 3_000, status: "succeeded", at: T3 }),
    );
    expect(notified(setup)).toEqual([]);
    expect(await externalStatus(setup)).toBe("succeeded");
    expect(errorSpy).not.toHaveBeenCalled();
    // 没占过位：派发轮末仍占得到
    expect(await setup.repo.claimJobRefundedNotice(setup.jobId)).toBe(setup.entryId);
  });
});

// 退款事件把退满的补付标 refunded（#3782，VAR-015 webhook 路径）：Stripe
// 后台手工退的款没有分录、派发路径（#3781）碰不到，由 webhook 收到的
// succeeded 退款事件来标；派发发出时网关回 pending、没标的也在这里补上。
// 用 price_change 补付造数（代码路径不按 kind 分支，#3685 的决定）。
describe("recordGatewayRefundEvent：退款事件把退满的补付标 refunded（#3782）", () => {
  /** 补付的 PaymentIntent。 */
  const TOP_UP_INTENT = "pi_topup_3782";
  /** 补付生效时间：标 refunded 之后也不变（#3779）。 */
  const APPLIED_AT = new Date("2026-12-09T08:00:00.000Z");
  // 补付实收 2_130：差额 2_000 + Service Fee 100 + 支付手续费 30
  const TOP_UP = { amount: 2_000, fee: 100, paymentFee: 30 } as const;
  const TOP_UP_TOTAL = TOP_UP.amount + TOP_UP.fee + TOP_UP.paymentFee;

  /**
   * 一张 open 的 Job（price 10_000）加一笔补付（实收 TOP_UP_TOTAL，PI 是
   * TOP_UP_INTENT）。status 是补付停在哪：applied（到账生效）、pending
   * （待付款）、void（生效前作废）。applied 断言补付确实转到了该状态。
   */
  async function seedTopUp(status: "applied" | "pending" | "void"): Promise<{
    repo: InMemoryRepository;
    jobId: string;
    topUpId: string;
  }> {
    const repo = new InMemoryRepository();
    const jobId = (await repo.saveJob(newJob("r1"))).id;
    const topUp = await repo.savePendingTopUp({
      jobId,
      kind: "price_change",
      newPrice: 12_000,
      ...TOP_UP,
    });
    await repo.setTopUpPaymentIntent(topUp.id, TOP_UP_INTENT);
    if (status === "applied") {
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: 10_000 },
          [],
          APPLIED_AT,
        ),
      ).toBeDefined();
    } else if (status === "void") {
      expect(await repo.voidTopUp(topUp.id)).toBe(true);
    }
    expect((await repo.getTopUp(topUp.id))?.status).toBe(status);
    return { repo, jobId, topUpId: topUp.id };
  }

  /** 这个 PI 上的退款事件；默认是退满实收的 succeeded。 */
  function refundNotice(overrides: Partial<GatewayRefundEventNotice> = {}) {
    return notice({
      refundId: "re_3782",
      paymentIntentId: TOP_UP_INTENT,
      amount: TOP_UP_TOTAL,
      at: T1,
      ...overrides,
    });
  }

  /**
   * 补付断言关心的三项：status、退款凭据、生效时间。读不到直接抛。
   * 走原型上的原方法、不经实例：getTopUpByPaymentIntent 在查库次数断言
   * 里被 spy，这里读状态不要混进计数。
   */
  async function topUpStateOf(repo: InMemoryRepository) {
    const topUp = await InMemoryRepository.prototype.getTopUpByPaymentIntent.call(
      repo,
      TOP_UP_INTENT,
    );
    if (topUp === undefined) {
      throw new Error(`top-up for payment intent ${TOP_UP_INTENT} not found`);
    }
    return {
      status: topUp.status,
      refundReference: topUp.refundReference,
      appliedAt: topUp.appliedAt,
    };
  }

  const appliedState = {
    status: "applied",
    refundReference: undefined,
    appliedAt: APPLIED_AT,
  };

  /**
   * 按仓库方法名 spy：标记 / 撤回这条路径会读的四个方法，加标记与撤回
   * 本身（查库次数断言用）。
   */
  function spyOnTopUpReads(repo: InMemoryRepository) {
    return {
      getTopUpByPaymentIntent: vi.spyOn(repo, "getTopUpByPaymentIntent"),
      listGatewayRefundOutcomes: vi.spyOn(repo, "listGatewayRefundOutcomes"),
      listGatewayRefundParts: vi.spyOn(repo, "listGatewayRefundParts"),
      listExternalGatewayRefundEvents: vi.spyOn(
        repo,
        "listExternalGatewayRefundEvents",
      ),
      markTopUpRefunded: vi.spyOn(repo, "markTopUpRefunded"),
      revertTopUpRefund: vi.spyOn(repo, "revertTopUpRefund"),
    };
  }

  type TopUpReads = ReturnType<typeof spyOnTopUpReads>;

  /** 这几个方法一次都没被调过（方法名进断言信息）。 */
  function expectNotCalled(reads: Partial<TopUpReads>) {
    for (const [name, spy] of Object.entries(reads)) {
      expect(spy, name).not.toHaveBeenCalled();
    }
  }

  /**
   * 读到补付那一步就返回的场景里不该被调的五个方法：三种退款记录的读
   * （按 PI 找到要看的那笔补付之后才读）和标记、撤回。
   */
  function readsAfterTopUp(reads: TopUpReads): Partial<TopUpReads> {
    return {
      listGatewayRefundOutcomes: reads.listGatewayRefundOutcomes,
      listGatewayRefundParts: reads.listGatewayRefundParts,
      listExternalGatewayRefundEvents: reads.listExternalGatewayRefundEvents,
      markTopUpRefunded: reads.markTopUpRefunded,
      revertTopUpRefund: reads.revertTopUpRefund,
    };
  }

  /**
   * 查到了已生效的补付 times 次：按 Job 读落库退款与拆分、按 PI 读网关外
   * 事件各 times 次（每次调用只有一个数组参数）。
   */
  function expectRecordReads(reads: TopUpReads, times: number, jobId: string) {
    const byJob = Array.from({ length: times }, () => [[jobId]]);
    expect(reads.listGatewayRefundOutcomes.mock.calls).toEqual(byJob);
    expect(reads.listGatewayRefundParts.mock.calls).toEqual(byJob);
    expect(reads.listExternalGatewayRefundEvents.mock.calls).toEqual(
      Array.from({ length: times }, () => [[TOP_UP_INTENT]]),
    );
  }

  it("不传 topUps：退满的事件照常落库、补付仍是 applied（派发等现有调用方行为不变）", async () => {
    const { repo } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent({ repo }, refundNotice());

    expect((await repo.listGatewayRefundEvents()).map((event) => event.status)).toEqual(["succeeded"]);
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("全额退款（refund.created，succeeded）：补付标成 refunded、refundReference 等于 Stripe 退款号、appliedAt 不变；标之前与之后这笔资金来源的实收与生效时间一致，不打日志", async () => {
    const { repo, jobId, topUpId } = await seedTopUp("applied");
    const sourceShape = async () =>
      (await repo.getJobFundingSources([jobId])).get(jobId)!.map((source) => [
        source.kind,
        source.amount,
        source.refunded,
        source.effectiveAt,
      ] as const);
    expect(await sourceShape()).toEqual([["top_up", TOP_UP_TOTAL, 0, APPLIED_AT]]);
    // 标记那一刻抓一份来源快照：事件已落库、补付还没标
    const markOriginal = repo.markTopUpRefunded.bind(repo);
    let sourcesAtMark: Awaited<ReturnType<typeof sourceShape>> | undefined;
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockImplementation(async (id, reference) => {
        sourcesAtMark = await sourceShape();
        return markOriginal(id, reference);
      });

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ refundId: "re_full_3782" }),
    );

    expect(mark.mock.calls).toEqual([[topUpId, "re_full_3782"]]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_full_3782",
      appliedAt: APPLIED_AT,
    });
    // 标之前（标记那一刻）、之后一致：退满的补付仍是已生效的资金来源，
    // 实收与生效时间不变（已退从 0 变成实收是退款本身，#3779）
    const refundedSource = [["top_up", TOP_UP_TOTAL, TOP_UP_TOTAL, APPLIED_AT]] as const;
    expect(sourcesAtMark).toEqual(refundedSource);
    expect(await sourceShape()).toEqual(refundedSource);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("分两笔退满：第一笔到账后补付仍是 applied、没有退款凭据；第二笔把实收退满后标成 refunded、refundReference 是第二笔的退款号", async () => {
    const { repo, topUpId } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ refundId: "re_first_3782", amount: 2_000, at: T1 }),
    );
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    expect(mark).not.toHaveBeenCalled();

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ refundId: "re_second_3782", amount: 130, at: T2 }),
    );
    expect(mark.mock.calls).toEqual([[topUpId, "re_second_3782"]]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_second_3782",
      appliedAt: APPLIED_AT,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("第一轮 re_A 网关回 pending、第二轮同步补足 re_B：re_B 的 succeeded 事件到达时不标（re_A 还在途）；re_A 确认 succeeded 时标成 refunded、退款号是 re_A；同一事件重投不再改、不重读、不打日志（#3947 验收标准 1）", async () => {
    const { repo, jobId, topUpId } = await seedTopUp("applied");
    // 派发两轮的形状：两笔都已落库（一笔原路径、一笔拆分），各自的事件
    // 由下面的 webhook 写——re_A 是 pending，re_B 是同步成功的
    const entryA = await appendRefundEntry(repo, jobId, "r1", 2_000);
    await repo.recordGatewayRefund({
      ledgerEntryId: entryA.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 2_000,
      reference: "re_a_3947",
    });
    const entryB = await appendRefundEntry(repo, jobId, "r1", 130);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryB.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 130,
      reference: "re_b_3947",
      createdAt: T0,
    });
    const deps = { repo, topUps: repo };
    const reads = spyOnTopUpReads(repo);
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_a_3947", amount: 2_000, status: "pending", at: T1 }),
    );
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // 第二轮同步成功：re_B 的事件一到，两笔名义上已凑满实收 2_130，
    // 但 re_A 网关还没确认，不能标
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_b_3947", amount: 130, at: T2 }),
    );
    expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // re_A 确认：两笔都到了账才标，退款号是让它退满的这一笔
    const aSucceeded = refundNotice({ refundId: "re_a_3947", amount: 2_000, at: T3 });
    await recordGatewayRefundEvent(deps, aSucceeded);
    const refundedState = {
      status: "refunded",
      refundReference: "re_a_3947",
      appliedAt: APPLIED_AT,
    };
    expect(reads.markTopUpRefunded.mock.calls).toEqual([[topUpId, "re_a_3947"]]);
    expect(await topUpStateOf(repo)).toEqual(refundedState);

    // 重投：补付已是 refunded，读一次就返回，不标、不重读退款记录
    await recordGatewayRefundEvent(deps, aSucceeded);
    expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([
      [TOP_UP_INTENT],
      [TOP_UP_INTENT],
      [TOP_UP_INTENT],
    ]);
    expectRecordReads(reads, 2, jobId);
    expect(reads.markTopUpRefunded.mock.calls).toEqual([[topUpId, "re_a_3947"]]);
    expect(await topUpStateOf(repo)).toEqual(refundedState);

    expect(errorSpy).not.toHaveBeenCalled();
  });

  // #3981：派发先写 part、后写 pending 事件，两步之间（或事件写入失败
  // 后）拆分的网关状态是空的。按已确认算的话，同一 PI 上另一笔的
  // succeeded 事件凑够实收就会提前标（多标）；状态为空按在途算
  it("part 已写、pending 事件还没写（re_a 退 2_000、网关状态为空）：同一 PI 上另一笔 re_b 退 130 的 succeeded 到达、合计够实收 2_130 也不标，重投同一事件也不标；re_a 的事件到 succeeded 时才标，退款号是 re_a（#3981 验收标准 1）", async () => {
    const { repo, jobId, topUpId } = await seedTopUp("applied");
    // 派发的形状：两笔都已落 part；re_a 网关回 pending 但事件没写上，
    // re_b 同步成功、事件由下面的 webhook 写
    const entryA = await appendRefundEntry(repo, jobId, "r1", 2_000);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryA.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 2_000,
      reference: "re_a_3981",
      createdAt: T0,
    });
    const entryB = await appendRefundEntry(repo, jobId, "r1", 130);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryB.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 130,
      reference: "re_b_3981",
      createdAt: T0,
    });
    const partsOfTopUp = async () =>
      (await repo.listGatewayRefundParts([jobId])).map((part) => [
        part.reference,
        part.gatewayStatus,
      ]);
    // 前提：两笔 part 都没有任何事件，读出来网关状态为空
    expect(await partsOfTopUp()).toEqual([
      ["re_a_3981", undefined],
      ["re_b_3981", undefined],
    ]);
    const deps = { repo, topUps: repo };
    const reads = spyOnTopUpReads(repo);

    // re_b 同步成功，Stripe 的 refund.created 先到：2_130 已经够实收，
    // 但 re_a 那笔没有事件、说不清到没到账，不标
    const bSucceeded = refundNotice({ refundId: "re_b_3981", amount: 130, at: T2 });
    await recordGatewayRefundEvent(deps, bSucceeded);
    expect(await partsOfTopUp()).toEqual([
      ["re_a_3981", undefined],
      ["re_b_3981", "succeeded"],
    ]);
    expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // 重投 re_b：读得到补付、照样被 re_a 拦住
    await recordGatewayRefundEvent(deps, bSucceeded);
    expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // re_a 确认成功：两笔都有事件、都到了账才标，退款号是让它退满的这笔
    await recordGatewayRefundEvent(deps, refundNotice({ refundId: "re_a_3981", amount: 2_000, at: T3 }));
    expect(await partsOfTopUp()).toEqual([
      ["re_a_3981", "succeeded"],
      ["re_b_3981", "succeeded"],
    ]);
    expect(reads.markTopUpRefunded.mock.calls).toEqual([[topUpId, "re_a_3981"]]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_a_3981",
      appliedAt: APPLIED_AT,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // 同上，形状换成「另一笔已经退满实收、还有一笔拆分没有任何事件」：
  // 拦住标记的只有「没有事件的拆分」这一条（已确认的合计已经够）。标记
  // 的条件里去掉 hasPartWithoutEvent，这条变红
  it("另一笔已经退满实收并确认成功，但同一 PI 上还有一笔拆分没有任何事件（状态为空）：合计已经够实收也不标，重投退满那笔的事件也不标；没有事件那笔的事件到 succeeded 时才标，退款号是它（#3981）", async () => {
    const { repo, jobId, topUpId } = await seedTopUp("applied");
    // re_a：part 已落库、事件没写上；re_full：另一笔，退满实收
    const entryA = await appendRefundEntry(repo, jobId, "r1", 1);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryA.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 1,
      reference: "re_a_3981_extra",
      createdAt: T0,
    });
    const entryFull = await appendRefundEntry(repo, jobId, "r1", TOP_UP_TOTAL);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryFull.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: TOP_UP_TOTAL,
      reference: "re_full_3981",
      createdAt: T0,
    });
    const deps = { repo, topUps: repo };
    const reads = spyOnTopUpReads(repo);
    const fullSucceeded = refundNotice({
      refundId: "re_full_3981",
      ledgerEntryId: entryFull.id,
      at: T2,
    });

    // re_full 这一笔自己就退满了实收、钱也确认到了，但 re_a 还没有任何事件
    await recordGatewayRefundEvent(deps, fullSucceeded);
    expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // 重投 re_full：照样被 re_a 拦住
    await recordGatewayRefundEvent(deps, fullSucceeded);
    expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_a_3981_extra",
        amount: 1,
        ledgerEntryId: entryA.id,
        at: T3,
      }),
    );
    expect(reads.markTopUpRefunded.mock.calls).toEqual([
      [topUpId, "re_a_3981_extra"],
    ]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_a_3981_extra",
      appliedAt: APPLIED_AT,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // 合计已经够实收时，挡住标记的只有「同一 PI 上还有在途的」这一条：
  // 落库退款与没登记的网关外退款两种形状、pending 与 requires_action 两种状态
  it.each([
    { shape: "落库退款", status: "pending" },
    { shape: "落库退款", status: "requires_action" },
    { shape: "没登记的网关外退款", status: "pending" },
    { shape: "没登记的网关外退款", status: "requires_action" },
  ] as const)(
    "已确认的合计已经够实收，但同一 PI 上另有一笔 $shape 还在 $status：也不标；它确认成功的那次事件才标，退款号是它（#3947 验收标准 2）",
    async ({ shape, status }) => {
      const recorded = shape === "落库退款";
      const { repo, jobId, topUpId } = await seedTopUp("applied");
      const deps = { repo, topUps: repo };
      const reads = spyOnTopUpReads(repo);
      const entry = await appendRefundEntry(repo, jobId, "r1", TOP_UP_TOTAL);
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId,
        paymentIntentId: TOP_UP_INTENT,
        amount: TOP_UP_TOTAL,
        reference: "re_full_3947",
      });
      let extraEntryId: string | undefined;
      if (recorded) {
        const extra = await appendRefundEntry(repo, jobId, "r1", 1);
        await repo.recordGatewayRefund({
          ledgerEntryId: extra.id,
          jobId,
          paymentIntentId: TOP_UP_INTENT,
          amount: 1,
          reference: "re_extra_3947",
        });
        extraEntryId = extra.id;
      }
      const extra = (
        eventStatus: "pending" | "requires_action" | "succeeded",
        at: Date,
      ) =>
        refundNotice({
          refundId: "re_extra_3947",
          amount: 1,
          status: eventStatus,
          ledgerEntryId: extraEntryId,
          at,
        });

      await recordGatewayRefundEvent(deps, extra(status, T1));
      // re_full 这一笔自己就退满了实收，但 re_extra 网关还没确认
      await recordGatewayRefundEvent(
        deps,
        refundNotice({ refundId: "re_full_3947", ledgerEntryId: entry.id, at: T2 }),
      );
      expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
      expect(await topUpStateOf(repo)).toEqual(appliedState);

      await recordGatewayRefundEvent(deps, extra("succeeded", T3));
      expect(reads.markTopUpRefunded.mock.calls).toEqual([[topUpId, "re_extra_3947"]]);
      expect(await topUpStateOf(repo)).toEqual({
        status: "refunded",
        refundReference: "re_extra_3947",
        appliedAt: APPLIED_AT,
      });
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    { refunded: 2_000, why: "只退了差额那一部分" },
    { refunded: 2_100, why: "退到差额加 Service Fee，还差支付手续费那 30" },
  ])("只退一部分（$why，$refunded < 实收 2_130）：补付保持 applied、没有退款凭据", async ({ refunded }) => {
    const { repo } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ amount: refunded }),
    );

    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it.each(["pending", "requires_action"] as const)(
    "事件状态是 %s：补付保持 applied、没有退款凭据，不查 Top-up（#3947 验收标准 2）",
    async (status) => {
      const { repo } = await seedTopUp("applied");
      const reads = spyOnTopUpReads(repo);

      await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice({ status }));

      expect((await repo.listGatewayRefundEvents()).map((event) => event.status)).toEqual([status]);
      expectNotCalled(reads);
      expect(await topUpStateOf(repo)).toEqual(appliedState);
    },
  );

  // #3952 起失败 / 取消的事件要看一眼补付有没有被标错过：补付是 applied
  // （没标过、已撤回）读到那一步就返回
  it.each(["failed", "canceled"] as const)(
    "事件状态是 %s：补付保持 applied、没有退款凭据；读一次补付就返回，不读退款记录、不标也不撤回（#3947 验收标准 2、#3952）",
    async (status) => {
      const { repo } = await seedTopUp("applied");
      const reads = spyOnTopUpReads(repo);

      await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice({ status }));

      expect((await repo.listGatewayRefundEvents()).map((event) => event.status)).toEqual([status]);
      expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([[TOP_UP_INTENT]]);
      expectNotCalled(readsAfterTopUp(reads));
      expect(await topUpStateOf(repo)).toEqual(appliedState);
    },
  );

  it("PaymentIntent 不属于任何补付（首次付款那笔 PI 退满）：不标、不报错；只多查一次 Top-up，退款记录一次都不读（#3947 验收标准 2）", async () => {
    const { repo } = await seedTopUp("applied");
    const reads = spyOnTopUpReads(repo);

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ paymentIntentId: "pi_initial_3782" }),
    );

    expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([["pi_initial_3782"]]);
    expectNotCalled(readsAfterTopUp(reads));
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each(["pending", "void"] as const)(
    "补付是 %s（没生效过）：这个 PI 上退满了也不标，不读退款记录（#3947 验收标准 2）",
    async (status) => {
      const { repo } = await seedTopUp(status);
      const reads = spyOnTopUpReads(repo);

      await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());

      expect(await topUpStateOf(repo)).toEqual({
        status,
        refundReference: undefined,
        appliedAt: undefined,
      });
      expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([[TOP_UP_INTENT]]);
      expectNotCalled(readsAfterTopUp(reads));
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  it("补付读出来是 applied 却没有生效时间（不该出现的形状）：不标", async () => {
    const { repo } = await seedTopUp("applied");
    const stored = await repo.getTopUpByPaymentIntent(TOP_UP_INTENT);
    if (stored === undefined) {
      throw new Error(`top-up for payment intent ${TOP_UP_INTENT} not found`);
    }
    vi.spyOn(repo, "getTopUpByPaymentIntent").mockResolvedValue({
      ...stored,
      appliedAt: undefined,
    });
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());

    expect(mark).not.toHaveBeenCalled();
  });

  it("同一张 Job 有两笔已生效的补付：退满的是较早那一笔时只标它，较新的那笔保持 applied、没有退款凭据", async () => {
    const { repo, jobId, topUpId: olderId } = await seedTopUp("applied");
    const newerAt = new Date(APPLIED_AT.getTime() + 60_000);
    const newer = await repo.savePendingTopUp({
      jobId,
      kind: "price_change",
      newPrice: 14_000,
      ...TOP_UP,
    });
    await repo.setTopUpPaymentIntent(newer.id, "pi_topup_3782_newer");
    expect(
      await repo.applyTopUpPriceChange(
        newer.id,
        { status: "open", price: 12_000 },
        [],
        newerAt,
      ),
    ).toBeDefined();
    // 来源顺序是新→旧：较新的那笔排在前面，不能「取第一条来源」
    expect(
      (await repo.getJobFundingSources([jobId])).get(jobId)!.map((source) => source.topUpId),
    ).toEqual([newer.id, olderId]);
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());

    expect(mark.mock.calls).toEqual([[olderId, "re_3782"]]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_3782",
      appliedAt: APPLIED_AT,
    });
    const newerTopUp = await repo.getTopUp(newer.id);
    expect(newerTopUp?.status).toBe("applied");
    expect(newerTopUp?.appliedAt).toEqual(newerAt);
    expect(newerTopUp).not.toHaveProperty("refundReference");
  });

  it("乱序的旧事件：先 failed@T2、再来 succeeded@T1（被状态守卫挡住，存储里仍是 failed）：按存储里的状态判断，不标", async () => {
    const { repo } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ status: "failed", at: T2 }),
    );

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ status: "succeeded", at: T1 }),
    );

    expect((await repo.listGatewayRefundEvents()).map((event) => event.status)).toEqual(["failed"]);
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it("这条 PI 之前已经退满但补付没标（存量），这条退款先 failed@T2、迟到的 succeeded@T1 被守卫挡住：按存储里的 failed 判断，不标、不把失败的退款号写进退款凭据", async () => {
    const { repo } = await seedTopUp("applied");
    // 存量的形状：退满的那笔事件早于本功能落库（当时没有人标）
    await recordGatewayRefundEvent(
      { repo },
      refundNotice({ refundId: "re_backlog_3782", at: T0 }),
    );
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ refundId: "re_failed_3782", amount: 1, status: "failed", at: T2 }),
    );

    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({ refundId: "re_failed_3782", amount: 1, status: "succeeded", at: T1 }),
    );

    expect(
      (await repo.listGatewayRefundEvents()).map((event) => [event.refundId, event.status]),
    ).toEqual([
      ["re_backlog_3782", "succeeded"],
      ["re_failed_3782", "failed"],
    ]);
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it("同一事件重复到达：只标一次，退款号不被改写，不报错", async () => {
    const { repo, topUpId } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());
    await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());

    expect(mark.mock.calls).toEqual([[topUpId, "re_3782"]]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_3782",
      appliedAt: APPLIED_AT,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("已被派发路径标过（#3781，读到时已是 refunded）：不再调 markTopUpRefunded，退款号不被改写，不读退款记录", async () => {
    const { repo, topUpId } = await seedTopUp("applied");
    // 派发那一轮已经标过（#3781）：退款号是网关上那笔退款的
    expect(await repo.markTopUpRefunded(topUpId, "re_dispatch_3781")).toBe(true);
    const reads = spyOnTopUpReads(repo);

    await recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice());

    expectNotCalled(readsAfterTopUp(reads));
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_dispatch_3781",
      appliedAt: APPLIED_AT,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("读到补付是 applied、标的时候已被动过（markTopUpRefunded 返回 false）：不报错、不打日志", async () => {
    const { repo } = await seedTopUp("applied");
    const mark = vi.spyOn(repo, "markTopUpRefunded").mockResolvedValue(false);

    await expect(
      recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice()),
    ).resolves.toBeUndefined();

    expect(mark.mock.calls).toEqual([[expect.any(String), "re_3782"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("平台退款派发时网关回 pending（派发不标）→ webhook pending → succeeded：补发一条 jobRefunded，同时把退满的补付标 refunded、退款号就是这笔", async () => {
    const { repo, jobId } = await seedTopUp("applied");
    const notifier = new FakeNotifier();
    // 派发发出的形状：落库记录已在账上，webhook 事件按退款号对得上
    const entry = await appendRefundEntry(repo, jobId, "r1", TOP_UP_TOTAL);
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: TOP_UP_TOTAL,
      reference: "re_platform_3782",
    });
    const deps = { repo, notify: { notifier, repo }, topUps: repo };
    const pending = refundNotice({
      refundId: "re_platform_3782",
      ledgerEntryId: "le-1",
      status: "pending",
      at: T1,
    });
    await recordGatewayRefundEvent(deps, pending);
    expect(notified({ repo, notifier, jobId })).toEqual([]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_platform_3782",
        ledgerEntryId: "le-1",
        status: "succeeded",
        at: T2,
      }),
    );
    expect(notified({ repo, notifier, jobId })).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId } },
    ]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_platform_3782",
      appliedAt: APPLIED_AT,
    });
  });

  it("通知先于标记：标记抛错时 jobRefunded 已经发出；Stripe 重投同一事件后补标成功、不重发通知（#3782 验收 3、#3947 验收标准 3）", async () => {
    const { repo, jobId } = await seedTopUp("applied");
    const notifier = new FakeNotifier();
    const entry = await appendRefundEntry(repo, jobId, "r1", TOP_UP_TOTAL);
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: TOP_UP_TOTAL,
      reference: "re_platform_3782",
    });
    const deps = { repo, notify: { notifier, repo }, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_platform_3782",
        ledgerEntryId: "le-1",
        status: "pending",
        at: T1,
      }),
    );
    const succeeded = refundNotice({
      refundId: "re_platform_3782",
      ledgerEntryId: "le-1",
      status: "succeeded",
      at: T2,
    });
    const markOriginal = repo.markTopUpRefunded.bind(repo);
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockRejectedValue(new Error("db down"));

    // 这次 webhook 回 500，但确认成功的通知已经发出（它补不回来：
    // 重投时事件已是 succeeded，不再算迁移）
    await expect(recordGatewayRefundEvent(deps, succeeded)).rejects.toThrow(
      "db down",
    );
    expect(notified({ repo, notifier, jobId })).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId } },
    ]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    // 重投：补标成功，退款号是这笔退款的，不重发通知
    mark.mockImplementation(markOriginal);
    await recordGatewayRefundEvent(deps, succeeded);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_platform_3782",
      appliedAt: APPLIED_AT,
    });
    expect(notified({ repo, notifier, jobId })).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("markTopUpRefunded 抛错：原样往上抛（路由回 500、Stripe 重投）；事件已落库", async () => {
    const { repo } = await seedTopUp("applied");
    vi.spyOn(repo, "markTopUpRefunded").mockRejectedValue(new Error("db down"));

    await expect(
      recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice()),
    ).rejects.toThrow("db down");

    expect((await repo.listGatewayRefundEvents()).map((event) => event.status)).toEqual(["succeeded"]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it.each([
    { method: "getTopUpByPaymentIntent", what: "读补付" },
    { method: "listGatewayRefundOutcomes", what: "读落库退款与差额" },
    { method: "listGatewayRefundParts", what: "读退款拆分" },
    { method: "listExternalGatewayRefundEvents", what: "读网关外退款事件" },
  ] as const)(
    "$what 抛错（$method）：原样往上抛（路由回 500、Stripe 重投），不标、不打日志",
    async ({ method }) => {
      const { repo } = await seedTopUp("applied");
      const reads = spyOnTopUpReads(repo);
      reads[method].mockRejectedValue(new Error("db down"));

      await expect(
        recordGatewayRefundEvent({ repo, topUps: repo }, refundNotice()),
      ).rejects.toThrow("db down");

      expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
      expect(await topUpStateOf(repo)).toEqual(appliedState);
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  // 退款失败后撤回 refunded（#3952）：标成 refunded 之后那笔退款才在网
  // 关失败 / 取消，钱实际没退回去——已确认的已退不再达到实收时把补付
  // 撤回 applied、清掉退款凭据，appliedAt 不变。撤回之后只认 applied 的
  // 下游照常发生：开始前放弃时给这笔补付写退款分录
  // （abandonmentVariationRefundEntries），所以这里用已抢下的 Job 造数。
  /** 抢下 Job、提出 Variation 的时刻：都早于补付生效（APPLIED_AT）。 */
  const CLAIMED_AT = new Date("2026-12-09T07:30:00.000Z");
  const PROPOSED_AT = new Date("2026-12-09T07:40:00.000Z");

  /**
   * 已抢下的 Job 加一笔已生效的 Variation 补付（实收 TOP_UP_TOTAL，PI 是
   * TOP_UP_INTENT）。abandonmentEntries 是「开始前放弃」那一刻会给这个
   * Assignment 名下的补付写的退款分录（[from, to, amount]；纯函数，不落
   * 库）——只认 applied 的补付。
   */
  async function seedAppliedVariationTopUp() {
    const repo = new InMemoryRepository();
    const jobId = (
      await repo.saveJob(
        newJob("r1", { publishedAt: new Date("2026-12-08T08:00:00.000Z") }),
      )
    ).id;
    const claimed = await repo.claimJob(jobId, "w1", CLAIMED_AT);
    if (claimed === undefined) {
      throw new Error(`claimJob(${jobId}, w1) 意外返回 undefined`);
    }
    const topUp = await repo.savePendingTopUp({
      jobId,
      kind: "variation",
      assignmentId: claimed.id,
      variationIndex: 0,
      ...TOP_UP,
    });
    await repo.setTopUpPaymentIntent(topUp.id, TOP_UP_INTENT);
    // 待批准的 Variation（形态同 proposeVariation 之后）：storage 层没有
    // propose 命令，直接条件写入
    const pending: Assignment = {
      ...claimed,
      variations: [
        {
          amount: TOP_UP.amount,
          status: "pending",
          note: { text: "Extra room", lang: "en" },
          proposedAt: PROPOSED_AT,
        },
      ],
    };
    expect(
      await repo.transitionAssignment(pending, preconditionOf("grabbed", claimed)),
    ).toEqual(pending);
    expect(
      await repo.applyVariationTopUp(
        topUp.id,
        respondToLatestVariation(pending, "approved", APPLIED_AT),
        preconditionOf("grabbed", pending),
        variationApprovalEntries({
          requesterId: "r1",
          jobId,
          ...TOP_UP,
          at: APPLIED_AT,
        }),
        APPLIED_AT,
      ),
    ).toBeDefined();
    const abandonmentEntries = async () => {
      const topUps = (await repo.getTopUpsByJobIds([jobId])).get(jobId) ?? [];
      return abandonmentVariationRefundEntries({
        topUps,
        assignmentId: claimed.id,
        requesterId: "r1",
        jobId,
        at: T1,
      }).map((entry) => [entry.from, entry.to, entry.amount] as const);
    };
    return { repo, jobId, topUpId: topUp.id, abandonmentEntries };
  }

  /** 「首次转失败 / 取消」的告警（原有行为，#2130）：撤回不另打日志。 */
  const failedAlert = (refundId: string) =>
    `[ops-alert] refund-failed refundId=${refundId} paymentIntentId=${TOP_UP_INTENT} origin=external`;

  it.each(["failed", "canceled"] as const)(
    "退款先 succeeded、补付被标成 refunded，之后这笔退款转成 %s：补付撤回 applied——退款凭据清空、appliedAt 不变、不写账本分录；之后开始前放弃时会给这笔补付写退款分录",
    async (status) => {
      const { repo, jobId, topUpId, abandonmentEntries } =
        await seedAppliedVariationTopUp();
      const appliedTopUp = await repo.getTopUp(topUpId);
      if (appliedTopUp === undefined) {
        throw new Error(`getTopUp(${topUpId}) 意外返回 undefined`);
      }
      const abandonmentRefund = [
        [`SECURED:${jobId}`, "REQUESTER:r1", TOP_UP.amount],
        ["FEE", "REQUESTER:r1", TOP_UP.fee],
        ["PAYMENT_FEE", "REQUESTER:r1", TOP_UP.paymentFee],
      ] as const;
      // 生效着的补付：放弃时退差额、Service Fee、支付手续费
      expect(await abandonmentEntries()).toEqual(abandonmentRefund);
      const deps = { repo, topUps: repo };
      const ledgerBefore = await repo.listLedgerEntries();

      // 退满：标成 refunded，这笔补付不再有退款分录
      await recordGatewayRefundEvent(
        deps,
        refundNotice({ refundId: "re_gone_3952" }),
      );
      expect(await topUpStateOf(repo)).toEqual({
        status: "refunded",
        refundReference: "re_gone_3952",
        appliedAt: APPLIED_AT,
      });
      expect(await abandonmentEntries()).toEqual([]);

      // 那笔退款在网关上没成
      const reads = spyOnTopUpReads(repo);
      await recordGatewayRefundEvent(
        deps,
        refundNotice({ refundId: "re_gone_3952", status, at: T2 }),
      );

      // 只调一次撤回、参数是这笔补付的 id；不标
      expect(reads.revertTopUpRefund.mock.calls).toEqual([[topUpId]]);
      expect(reads.markTopUpRefunded).not.toHaveBeenCalled();
      // 读法：补付一次，三份退款记录各一次（按 Job 两次、按 PI 一次）
      expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([[TOP_UP_INTENT]]);
      expectRecordReads(reads, 1, jobId);
      // 整行回到生效那一刻的样子，只有 updatedAt 刷新；没有 refundReference 这个键
      const reverted = await repo.getTopUp(topUpId);
      expect(reverted).toEqual({ ...appliedTopUp, updatedAt: expect.any(Date) });
      expect(reverted).not.toHaveProperty("refundReference");
      expect(await topUpStateOf(repo)).toEqual(appliedState);
      // 撤回不写账本分录
      expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
      // 日志只有「首次转失败」那一行告警
      expect(alertLines()).toEqual([failedAlert("re_gone_3952")]);

      // 之后开始前放弃：这笔补付又是 applied，退款分录照常生成
      expect(await abandonmentEntries()).toEqual(abandonmentRefund);
    },
  );

  it("同一 failed 事件重投：补付已是 applied，读一次补付就返回——不读退款记录、不再撤回、不再告警", async () => {
    const { repo, jobId, topUpId } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_gone_3952" }),
    );
    const reads = spyOnTopUpReads(repo);
    const failed = refundNotice({
      refundId: "re_gone_3952",
      status: "failed",
      at: T2,
    });

    await recordGatewayRefundEvent(deps, failed);
    await recordGatewayRefundEvent(deps, failed);

    expect(reads.revertTopUpRefund.mock.calls).toEqual([[topUpId]]);
    expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([
      [TOP_UP_INTENT],
      [TOP_UP_INTENT],
    ]);
    expectRecordReads(reads, 1, jobId);
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    expect(alertLines()).toEqual([failedAlert("re_gone_3952")]);
  });

  it("撤回抛错：原样往上抛（路由回 500、Stripe 重投），事件已落库、补付仍是 refunded；重投时这笔退款的状态已经是 failed，照样撤回", async () => {
    const { repo, topUpId } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_gone_3952" }),
    );
    const revertOriginal = repo.revertTopUpRefund.bind(repo);
    const revert = vi
      .spyOn(repo, "revertTopUpRefund")
      .mockRejectedValue(new Error("db down"));
    const failed = refundNotice({
      refundId: "re_gone_3952",
      status: "failed",
      at: T2,
    });

    await expect(recordGatewayRefundEvent(deps, failed)).rejects.toThrow(
      "db down",
    );
    expect(
      (await repo.listGatewayRefundEvents()).map((event) => event.status),
    ).toEqual(["failed"]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_gone_3952",
      appliedAt: APPLIED_AT,
    });

    revert.mockImplementation(revertOriginal);
    await recordGatewayRefundEvent(deps, failed);

    expect(revert.mock.calls).toEqual([[topUpId], [topUpId]]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);
    expect(alertLines()).toEqual([failedAlert("re_gone_3952")]);
  });

  it("分两笔退满（re_A 2_000 + re_B 130，退款凭据是 re_B）：re_A 转 failed 后已确认的不再够实收，照样撤回——不看失败的是不是凭据那一笔", async () => {
    const { repo, jobId, topUpId } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_a_3952", amount: 2_000, at: T1 }),
    );
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_b_3952", amount: 130, at: T2 }),
    );
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_b_3952",
      appliedAt: APPLIED_AT,
    });
    const reads = spyOnTopUpReads(repo);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_a_3952",
        amount: 2_000,
        status: "failed",
        at: T3,
      }),
    );

    expect(reads.revertTopUpRefund.mock.calls).toEqual([[topUpId]]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it("同一 PI 上多退了一笔、没成的是多出来的那笔（re_A 退满 2_130，re_B 又多退 1 后 failed）：已确认的仍够实收，补付保持 refunded、退款凭据不变", async () => {
    const { repo, jobId } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_full_3952" }),
    );
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_extra_3952", amount: 1, at: T2 }),
    );
    const reads = spyOnTopUpReads(repo);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_extra_3952",
        amount: 1,
        status: "failed",
        at: T3,
      }),
    );

    // 算过才知道不用撤回：补付一次、三份退款记录各一次
    expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([[TOP_UP_INTENT]]);
    expectRecordReads(reads, 1, jobId);
    expect(reads.revertTopUpRefund).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_full_3952",
      appliedAt: APPLIED_AT,
    });
  });

  it("已确认的合计仍够实收，但同一 PI 上另有一笔还在 pending（re_A 退满、re_B 多退 1、re_C 在途），re_B 转 failed：有 pending 的就撤回（这一种在途标记、撤回都拦）；re_C 确认成功时重新标上，退款号是它", async () => {
    const { repo, topUpId } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_full_3952" }),
    );
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_extra_3952", amount: 1, at: T2 }),
    );
    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_inflight_3952",
        amount: 1,
        status: "pending",
        at: T3,
      }),
    );
    const reads = spyOnTopUpReads(repo);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({
        refundId: "re_extra_3952",
        amount: 1,
        status: "failed",
        at: T4,
      }),
    );

    expect(reads.revertTopUpRefund.mock.calls).toEqual([[topUpId]]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);

    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_inflight_3952", amount: 1, at: T4 }),
    );

    expect(reads.markTopUpRefunded.mock.calls).toEqual([
      [topUpId, "re_inflight_3952"],
    ]);
    expect(await topUpStateOf(repo)).toEqual({
      status: "refunded",
      refundReference: "re_inflight_3952",
      appliedAt: APPLIED_AT,
    });
  });

  // #3981 打回（合入 #3998 之后）：撤回不取标记条件的反。作废重派后的
  // 形状——旧那笔作废后读不到，PI 上只剩重派那笔 part、还没有事件（状态
  // 为空），补付已被派发当场标回 refunded。标记把这种 part 算在途；撤回
  // 把它按已到账计，不然旧那笔 failed 重投时会错撤回、之后放弃时多退。
  // 经真实派发走完整个顺序的用例在 refund-dispatch.test.ts（#3981 打回）
  it("补付已被派发标成 refunded，PI 上只有重派那笔 part、还没有事件（状态为空）：旧那笔作废后 failed 事件重投，不撤回——同一份数据标记那一侧算在途，两侧不对称；重派那笔真的 failed 才撤回（#3981 打回）", async () => {
    const { repo, jobId, topUpId } = await seedTopUp("applied");
    // 派发重派后的形状：新 part 已落库、Stripe 的 refund.created 还没到；
    // 派发当场把补付标成 refunded，凭据是重派那笔
    const entry = await appendRefundEntry(repo, jobId, "r1", TOP_UP_TOTAL);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: TOP_UP_TOTAL,
      reference: "re_e_3981",
      createdAt: T0,
    });
    expect(await repo.markTopUpRefunded(topUpId, "re_e_3981")).toBe(true);
    const refundedByRedispatch = {
      status: "refunded",
      refundReference: "re_e_3981",
      appliedAt: APPLIED_AT,
    };
    expect(await topUpStateOf(repo)).toEqual(refundedByRedispatch);
    const reads = spyOnTopUpReads(repo);

    // Stripe 重投旧那笔（re_a）的 failed 事件：re_a 已作废、不在拆分里，
    // PI 上只有没有事件的 re_e——按已到账计，已退仍够实收，不撤回
    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({
        refundId: "re_a_3981",
        status: "failed",
        at: T2,
      }),
    );

    expect(reads.revertTopUpRefund).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo)).toEqual(refundedByRedispatch);

    // 对照：重派那笔后来真的失败、failed 事件到了——没有确认的已退，撤回
    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      refundNotice({
        refundId: "re_e_3981",
        ledgerEntryId: entry.id,
        status: "failed",
        at: T3,
      }),
    );

    expect(reads.revertTopUpRefund.mock.calls).toEqual([[topUpId]]);
    expect(await topUpStateOf(repo)).toEqual(appliedState);
  });

  it.each(["pending", "void"] as const)(
    "从没生效过的 refunded（%s 直接标成，appliedAt 为空）：这个 PI 上的退款失败也不撤回，读一次补付就返回",
    async (status) => {
      const { repo, topUpId } = await seedTopUp(status);
      expect(await repo.markTopUpRefunded(topUpId, "re_never_3952")).toBe(true);
      const reads = spyOnTopUpReads(repo);

      await recordGatewayRefundEvent(
        { repo, topUps: repo },
        refundNotice({ status: "failed", at: T1 }),
      );

      expect(reads.getTopUpByPaymentIntent.mock.calls).toEqual([[TOP_UP_INTENT]]);
      expectNotCalled(readsAfterTopUp(reads));
      expect(await topUpStateOf(repo)).toEqual({
        status: "refunded",
        refundReference: "re_never_3952",
        appliedAt: undefined,
      });
    },
  );

  it("读到补付是 refunded、撤回的时候已经被撤回（revertTopUpRefund 返回 false）：不报错、不打日志", async () => {
    const { repo } = await seedAppliedVariationTopUp();
    const deps = { repo, topUps: repo };
    await recordGatewayRefundEvent(
      deps,
      refundNotice({ refundId: "re_gone_3952" }),
    );
    const revert = vi.spyOn(repo, "revertTopUpRefund").mockResolvedValue(false);

    await expect(
      recordGatewayRefundEvent(
        deps,
        refundNotice({ refundId: "re_gone_3952", status: "failed", at: T2 }),
      ),
    ).resolves.toBeUndefined();

    expect(revert.mock.calls).toEqual([[expect.any(String)]]);
    expect(alertLines()).toEqual([failedAlert("re_gone_3952")]);
  });

  it.each([
    { method: "listGatewayRefundOutcomes", what: "读落库退款与差额" },
    { method: "listGatewayRefundParts", what: "读退款拆分" },
    { method: "listExternalGatewayRefundEvents", what: "读网关外退款事件" },
  ] as const)(
    "撤回前$what 抛错（$method）：原样往上抛（路由回 500、Stripe 重投），不撤回、不打日志",
    async ({ method }) => {
      const { repo } = await seedAppliedVariationTopUp();
      const deps = { repo, topUps: repo };
      await recordGatewayRefundEvent(
        deps,
        refundNotice({ refundId: "re_gone_3952" }),
      );
      const reads = spyOnTopUpReads(repo);
      reads[method].mockRejectedValue(new Error("db down"));

      await expect(
        recordGatewayRefundEvent(
          deps,
          refundNotice({ refundId: "re_gone_3952", status: "failed", at: T2 }),
        ),
      ).rejects.toThrow("db down");

      expect(reads.revertTopUpRefund).not.toHaveBeenCalled();
      expect(await topUpStateOf(repo)).toEqual({
        status: "refunded",
        refundReference: "re_gone_3952",
        appliedAt: APPLIED_AT,
      });
      // 「首次转失败」的告警先于撤回，已经打过；撤回自己不打日志
      expect(alertLines()).toEqual([failedAlert("re_gone_3952")]);
    },
  );
});

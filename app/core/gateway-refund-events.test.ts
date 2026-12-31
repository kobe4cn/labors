// recordGatewayRefundEvent 的落库与告警（#2130）：用 InMemory repo，
// 告警断言 console.error 的完整文案与条数（opsAlert 打一行 [ops-alert]）。
// #2947 起 pending 退款确认成功后补发 jobRefunded，通知断言 FakeNotifier。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { FakeNotifier, InMemoryRepository } from "./fakes";
import {
  recordGatewayRefundEvent,
  type GatewayRefundEventNotice,
} from "./gateway-refund-events";
import type { Job, NewJob } from "./ports";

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
 * 一张已派出平台退款的 Job：gateway_refunds 行 re_1（分录 le-1）。
 * events 由用例自己经 recordGatewayRefundEvent 写（这也正是生产里
 * gatewayStatus 的来源）。
 */
async function seedRefundedJob(requesterId = "r1"): Promise<Setup> {
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  const jobId = (await repo.saveJob(newJob(requesterId))).id;
  await repo.recordGatewayRefund({
    ledgerEntryId: "le-1",
    jobId,
    paymentIntentId: "pi_1",
    amount: 2_000,
    reference: "re_1",
  });
  return { repo, notifier, jobId };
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
    await repo.recordGatewayRefund({
      ledgerEntryId: "le-1",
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
    await repo.recordGatewayRefund({
      ledgerEntryId: "le-1",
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
    await repo.recordGatewayRefund({
      ledgerEntryId: "le-1",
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
    await setup.repo.recordGatewayRefund({
      ledgerEntryId: "le-2",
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

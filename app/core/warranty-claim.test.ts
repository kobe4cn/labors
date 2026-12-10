import { describe, expect, it } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  FakeTranslator,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import type { Marketplace, PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import {
  AssignmentNotAcceptedError,
  addWorkingDays,
  createWarrantyClaims,
  InMemoryWarrantyClaimStore,
  validateClaimDescription,
  WarrantyClaimAccessError,
  WarrantyClaimAlreadyOpenError,
  WarrantyClaimStateError,
  WarrantyPeriodEndedError,
  warrantyClaimTimeoutRule,
} from "./warranty-claim";
import { warrantyClaimStoreContract } from "./warranty-claim-contract";
import {
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

/**
 * Warranty Claim 核心流程与 5 个工作日超时（#355）。时间锚点都先在
 * Pacific/Auckland 上验证过星期与 DST 偏移（node Intl）：
 * - NOW 2026-12-08T08:00:00Z = 周二 21:00 NZDT；general-repair 30 天质保
 *   → 到期日 2027-01-07，当天 NZ 23:59:59.999 仍在期内，边界是
 *   2027-01-07T11:00:00.000Z（2027-01-08 00:00 NZ）。
 * - NOW 提出 Claim 满 5 个工作日的截止 = 2026-12-15T08:00:00.000Z
 *  （下周二 21:00 NZDT，中间隔一个周末）。
 */
const NOW = new Date("2026-12-08T08:00:00.000Z");
const TIMEOUT_DUE = new Date("2026-12-15T08:00:00.000Z");
const WARRANTY_END = new Date("2027-01-07T11:00:00.000Z");
/** 质保期最后一天（2027-01-07 12:00 NZDT）提出的时刻。 */
const LAST_WARRANTY_DAY = new Date("2027-01-06T23:00:00.000Z");

const ALL_STATUSES = [
  "open",
  "accepted",
  "repairSubmitted",
  "closed",
  "refused",
  "timedOut",
] as const;

const DESCRIPTION = { text: "Tap is leaking again after the repair.", lang: "en" };

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    // 预置类目：general-repair 30 天质保；delivery 0 天。
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const store = new InMemoryWarrantyClaimStore();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    translator: new FakeTranslator(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    // 超时规则注入 advanceToNow（#355 验收 3），生产组装在 #356。
    dueRules: [warrantyClaimTimeoutRule({ store })],
  });
  const claims = createWarrantyClaims({ clock, repo, store });
  return { clock, repo, store, marketplace, claims };
}

interface Ctx {
  clock: FakeClock;
  repo: InMemoryRepository;
  store: InMemoryWarrantyClaimStore;
  marketplace: Marketplace;
  claims: ReturnType<typeof createWarrantyClaims>;
  assignmentId: string;
}

/** 在 marketplace 上把一个 Job 从发布推进到 Acceptance，返回 assignment id。 */
async function acceptOne(
  marketplace: Marketplace,
  requesterId = "r1",
  workerId = "w1",
  overrides?: Partial<PublishJobInput>,
): Promise<string> {
  const job = await marketplace.publishJob({
    ...publishInput(requesterId),
    ...overrides,
  });
  const assignment = await marketplace.grab(workerId, job.id);
  await marketplace.checkIn(workerId, assignment.id, {
    beforePhoto: "before-photo-bytes",
  });
  await marketplace.submitCompletionEvidence(workerId, assignment.id, {
    photos: ["after-photo-bytes"],
    note: { text: "Fridge moved.", lang: "en" },
  });
  const accepted = await marketplace.accept(requesterId, assignment.id);
  return accepted.id;
}

/** setup 后再推进一个 Job 到 Acceptance：超时 / 拒绝用例的公共起点。 */
async function acceptedCtx(
  overrides?: Partial<PublishJobInput>,
): Promise<Ctx> {
  const ctx = await setup();
  const assignmentId = await acceptOne(ctx.marketplace, "r1", "w1", overrides);
  return { ...ctx, assignmentId };
}

describe("Warranty Claim 流程（createWarrantyClaims）", () => {
  it("Requester 在质保期内对 accepted Assignment 提出 Claim；原 Worker 接受、提交返修，Requester 确认后关闭", async () => {
    const { clock, claims, assignmentId } = await acceptedCtx();

    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    expect(raised.status).toBe("open");
    expect(raised.assignmentId).toBe(assignmentId);
    expect(raised.requesterId).toBe("r1");
    // workerId 从 Assignment 复制：返修只找原 Worker
    expect(raised.workerId).toBe("w1");
    expect(raised.description).toEqual(DESCRIPTION);
    expect(raised.raisedAt).toEqual(NOW);

    clock.advance(60_000);
    const acceptedClaim = await claims.accept("w1", raised.id);
    expect(acceptedClaim.status).toBe("accepted");
    expect(acceptedClaim.respondedAt).toEqual(clock.now());

    clock.advance(60_000);
    const submitted = await claims.submitRepair("w1", raised.id);
    expect(submitted.status).toBe("repairSubmitted");
    expect(submitted.repairSubmittedAt).toEqual(clock.now());

    clock.advance(60_000);
    const closed = await claims.confirm("r1", raised.id);
    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(clock.now());
    expect(await claims.listPending()).toEqual([]);
  });

  it("质保期最后一天提出的 Claim，时钟推过到期日后仍能被接受、提交返修、确认关闭（验收 2）", async () => {
    const { clock, claims, assignmentId } = await acceptedCtx();

    // 2027-01-07 12:00 NZDT：到期日当天，还在期内
    clock.set(LAST_WARRANTY_DAY);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    // 时钟推过到期日：「质保期内」只在 raise 时检查，之后的步骤不再看
    clock.set(new Date(WARRANTY_END.getTime() + 24 * 3600_000));
    expect((await claims.accept("w1", raised.id)).status).toBe("accepted");
    expect((await claims.submitRepair("w1", raised.id)).status).toBe(
      "repairSubmitted",
    );
    expect((await claims.confirm("r1", raised.id)).status).toBe("closed");
  });

  it("Claim 关闭后同一 Assignment 可以再提出（仍需在质保期内）", async () => {
    const { clock, claims, assignmentId } = await acceptedCtx();
    const first = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", first.id);
    await claims.submitRepair("w1", first.id);
    await claims.confirm("r1", first.id);

    clock.advance(60_000);
    const second = await claims.raise("r1", assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    expect(second.status).toBe("open");
    expect(second.id).not.toBe(first.id);
  });

  it("原 Worker 拒绝 Claim：open → refused，进 listPending", async () => {
    const { claims, assignmentId } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    const refused = await claims.refuse("w1", raised.id);
    expect(refused.status).toBe("refused");
    expect(refused.respondedAt).toEqual(NOW);
    // refused 的结束时刻就是 respondedAt，不另记 closedAt
    expect(refused.closedAt).toBeUndefined();
    const pending = await claims.listPending();
    expect(pending.map((c) => c.id)).toEqual([raised.id]);
  });

  it("不是该 Assignment 的 Requester 提出：拒绝且不留任何写入", async () => {
    const { store, claims, assignmentId } = await acceptedCtx();

    await expect(claims.raise("r2", assignmentId, DESCRIPTION)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    // 不存在的 Assignment 同样按 AccessError 拒（不暴露 id 是否存在）
    await expect(
      claims.raise("r1", "no-such-assignment", DESCRIPTION),
    ).rejects.toThrow(WarrantyClaimAccessError);
    expect(await store.listByStatuses(ALL_STATUSES)).toEqual([]);
  });

  it("Assignment 未 accepted（还在 evidenceSubmitted）：拒绝", async () => {
    const ctx = await setup();
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const assignment = await ctx.marketplace.grab("w1", job.id);
    await ctx.marketplace.checkIn("w1", assignment.id, {
      beforePhoto: "before-photo-bytes",
    });
    await ctx.marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: ["after-photo-bytes"],
      note: { text: "Fridge moved.", lang: "en" },
    });

    await expect(
      ctx.claims.raise("r1", assignment.id, DESCRIPTION),
    ).rejects.toThrow(AssignmentNotAcceptedError);
  });

  it("质保期已满：拒绝且不留任何写入", async () => {
    const { clock, store, claims, assignmentId } = await acceptedCtx();

    clock.set(new Date(WARRANTY_END.getTime()));
    await expect(claims.raise("r1", assignmentId, DESCRIPTION)).rejects.toThrow(
      WarrantyPeriodEndedError,
    );
    expect(await store.listByStatuses(ALL_STATUSES)).toEqual([]);
  });

  it("0 天 Category：拒绝", async () => {
    const { claims, assignmentId } = await acceptedCtx({
      categoryId: "delivery",
    });

    await expect(claims.raise("r1", assignmentId, DESCRIPTION)).rejects.toThrow(
      WarrantyPeriodEndedError,
    );
  });

  it("没有 Category 快照的旧 Job（#173 之前）：拒绝", async () => {
    const ctx = await acceptedCtx();
    const assignment = await ctx.repo.getAssignment(ctx.assignmentId);
    assert(assignment !== undefined);
    const job = await ctx.repo.getJob(assignment.jobId);
    assert(job !== undefined);
    await ctx.repo.updateJob({ ...job, category: undefined });

    await expect(
      ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION),
    ).rejects.toThrow(WarrantyPeriodEndedError);
  });

  it("status 是 accepted 但缺 acceptedAt（非法状态）：按不在质保期内拒绝", async () => {
    const ctx = await acceptedCtx();
    const current = await ctx.repo.getAssignment(ctx.assignmentId);
    assert(current !== undefined);
    const stripped = await ctx.repo.transitionAssignment(
      { ...current, acceptedAt: undefined },
      { status: "accepted", rejections: current.rejections.length },
    );
    assert(stripped !== undefined);

    await expect(
      ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION),
    ).rejects.toThrow(WarrantyPeriodEndedError);
  });

  it("同一 Assignment 已有未结 Claim：拒绝", async () => {
    const { claims, assignmentId } = await acceptedCtx();
    await claims.raise("r1", assignmentId, DESCRIPTION);

    await expect(
      claims.raise("r1", assignmentId, {
        text: "Another problem.",
        lang: "en",
      }),
    ).rejects.toThrow(WarrantyClaimAlreadyOpenError);
  });

  it("不是 Claim 双方的用户操作：拒绝（不暴露是否存在）", async () => {
    const { claims, assignmentId } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    // 别的 Worker 冒充原 Worker
    await expect(claims.accept("w2", raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    // Requester 不能替 Worker 接受
    await expect(claims.accept("r1", raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    // Worker 不能替 Requester 确认
    await expect(claims.confirm("w1", raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    // 不存在的 Claim
    await expect(claims.accept("w1", "no-such-claim")).rejects.toThrow(
      WarrantyClaimAccessError,
    );
  });

  it("状态不允许的操作：WarrantyClaimStateError（open 不能确认或提交返修、accepted 不能再接受 / 拒绝、closed 是终态）", async () => {
    const { claims, assignmentId } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    await expect(claims.confirm("r1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );

    await claims.accept("w1", raised.id);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.refuse("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );

    await claims.submitRepair("w1", raised.id);
    await claims.confirm("r1", raised.id);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
  });

  it("refused 之后原 Worker 不能再接受或提交返修（验收 3）", async () => {
    const { claims, assignmentId } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.refuse("w1", raised.id);

    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
  });
});

describe("5 个工作日超时（advanceToNow 注入 dueRules）", () => {
  it("差 1ms 不超时：advanceToNow 后仍是 open", async () => {
    const { clock, marketplace, claims, assignmentId, store } =
      await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    clock.set(new Date(TIMEOUT_DUE.getTime() - 1));
    await marketplace.advanceToNow();

    expect((await store.get(raised.id))?.status).toBe("open");
  });

  it("满 5 个工作日：advanceToNow 标为 timedOut，closedAt 是推进时刻；原 Worker 不能再操作（验收 3）", async () => {
    const { clock, marketplace, claims, assignmentId, store } =
      await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();

    const timedOut = await store.get(raised.id);
    expect(timedOut?.status).toBe("timedOut");
    expect(timedOut?.closedAt).toEqual(TIMEOUT_DUE);
    expect(await claims.listPending()).toEqual([timedOut]);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
  });

  it("Worker 已接受但没提交返修（accepted）：同样超时", async () => {
    const { clock, marketplace, claims, assignmentId, store } =
      await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", raised.id);

    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();

    expect((await store.get(raised.id))?.status).toBe("timedOut");
  });

  it("已提交返修（repairSubmitted）的不超时", async () => {
    const { clock, marketplace, claims, assignmentId, store } =
      await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", raised.id);
    await claims.submitRepair("w1", raised.id);

    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();

    expect((await store.get(raised.id))?.status).toBe("repairSubmitted");
    expect(await claims.listPending()).toEqual([]);
  });

  it("refused 的不标 timedOut", async () => {
    const { clock, marketplace, claims, assignmentId, store } =
      await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.refuse("w1", raised.id);

    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();

    expect((await store.get(raised.id))?.status).toBe("refused");
  });

  it("同一轮推进里多条 Claim 各自判断：到期的转 timedOut，未到期的保持", async () => {
    const ctx = await setup();
    const firstAssignment = await acceptOne(ctx.marketplace, "r1", "w1");
    const first = await ctx.claims.raise("r1", firstAssignment, DESCRIPTION);

    // 第二张 Claim 晚 1 小时提出：截止也晚 1 小时
    ctx.clock.advance(3600_000);
    const secondAssignment = await acceptOne(ctx.marketplace, "r2", "w2");
    const second = await ctx.claims.raise("r2", secondAssignment, {
      text: "Door handle loose.",
      lang: "en",
    });

    // 推进到第一张的截止：第一张超时，第二张还差 1 小时
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.store.get(first.id))?.status).toBe("timedOut");
    expect((await ctx.store.get(second.id))?.status).toBe("open");
  });
});

describe("addWorkingDays（NZ 工作日截止时刻）", () => {
  // 各用例的 NZ 墙钟时刻与偏移都用 node Intl 核对过（见文件头注释）。
  it("周二 21:00 NZDT 提出：跨一个周末，截止下周二 21:00 NZDT", () => {
    expect(addWorkingDays(NOW, 5)).toEqual(TIMEOUT_DUE);
  });

  it("周五 15:00 NZDT 提出：周末不计，截止下周五 15:00 NZDT", () => {
    expect(addWorkingDays(new Date("2027-01-08T02:00:00.000Z"), 5)).toEqual(
      new Date("2027-01-15T02:00:00.000Z"),
    );
  });

  it("周六提出：从下周一 00:00 起计，截止第五个工作日结束（下周六 00:00 NZ）", () => {
    expect(addWorkingDays(new Date("2027-01-08T20:00:00.000Z"), 5)).toEqual(
      new Date("2027-01-15T11:00:00.000Z"),
    );
  });

  it("4 月第一个周日拨回时钟的那周：截止仍是下周五同一墙钟时刻（NZDT → NZST）", () => {
    // 提出 2027-04-02 10:00 NZDT；截止 2027-04-09 10:00 NZST（UTC 差 1 小时）
    expect(addWorkingDays(new Date("2027-04-01T21:00:00.000Z"), 5)).toEqual(
      new Date("2027-04-08T22:00:00.000Z"),
    );
  });

  it("9 月最后一个周日拨快时钟的那周：截止仍是下周五同一墙钟时刻（NZST → NZDT）", () => {
    // 提出 2027-09-24 10:00 NZST；截止 2027-10-01 10:00 NZDT
    expect(addWorkingDays(new Date("2027-09-23T22:00:00.000Z"), 5)).toEqual(
      new Date("2027-09-30T21:00:00.000Z"),
    );
  });

  it("2026-12-24（周四）提出：跨圣诞到新年，跳过 12-25、12-28、01-01、01-04 四个假日", () => {
    // 提出 2026-12-24 10:00 NZDT；第 5 个工作日是 2027-01-06，
    // 截止 2027-01-06 10:00 NZDT（2027-01-05T21:00Z）
    expect(addWorkingDays(new Date("2026-12-23T21:00:00.000Z"), 5)).toEqual(
      new Date("2027-01-05T21:00:00.000Z"),
    );
  });

  it("2027-03-25（周四，Good Friday 前一天）提出：跳过 03-26、03-29，且跨 4/4 拨回时钟", () => {
    // 提出 2027-03-25 10:00 NZDT；截止 2027-04-05 10:00 NZST（UTC 差 1 小时）
    expect(addWorkingDays(new Date("2027-03-24T21:00:00.000Z"), 5)).toEqual(
      new Date("2027-04-04T22:00:00.000Z"),
    );
  });

  it("2027-06-24（周四，Matariki 前一天）提出：跳过 06-25，截止 2027-07-02 10:00 NZST", () => {
    // 提出 2027-06-24 10:00 NZST；截止 2027-07-02 10:00 NZST
    expect(addWorkingDays(new Date("2027-06-23T22:00:00.000Z"), 5)).toEqual(
      new Date("2027-07-01T22:00:00.000Z"),
    );
  });

  it("2026-12-25（周五假日）圣诞当天提出：从下一个工作日 12-29 00:00 起计，截止 2027-01-06 24:00", () => {
    // 提出 2026-12-25 10:00 NZDT（假日）：跳过 12-25、12-26/27 周末、12-28，
    // 从 12-29 00:00 起计；再跳过 01-01、01-04，第 5 个工作日是 01-06，
    // 截止 2027-01-07 00:00 NZDT（2027-01-06T11:00Z）
    expect(addWorkingDays(new Date("2026-12-24T21:00:00.000Z"), 5)).toEqual(
      new Date("2027-01-06T11:00:00.000Z"),
    );
  });
});

/** invisibleAndBidi 里只有孤立代理项会被拒（JSON / PostgreSQL 不接受）。 */
function hasLoneSurrogate(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0xd800 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("validateClaimDescription（外部输入）", () => {
  it.each(controlChars)("拒绝控制字符：$label", ({ value }) => {
    // 单独的空白控制字符（TAB、LF 等）先撞上空白检查，同样是被拒
    expect(() => validateClaimDescription({ text: value, lang: "en" })).toThrow(
      /empty|blank|control characters/,
    );
  });

  it.each(emptyAndLong)("拒绝空串与超长：$label", ({ value }) => {
    expect(() => validateClaimDescription({ text: value, lang: "en" })).toThrow(
      /empty|exceed/,
    );
  });

  it.each(nonStrings)("拒绝非字符串 text：$label", ({ value }) => {
    expect(() => validateClaimDescription({ text: value, lang: "en" })).toThrow(
      /must be a string/,
    );
  });

  it.each(invisibleAndBidi.filter((c) => hasLoneSurrogate(c.value)))(
    "拒绝孤立代理项：$label",
    ({ value }) => {
      expect(() =>
        validateClaimDescription({ text: value, lang: "en" }),
      ).toThrow(/lone surrogate/);
    },
  );

  it.each([
    ...invisibleAndBidi.filter((c) => !hasLoneSurrogate(c.value)),
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
  ])("斜杠、协议、非 ASCII 与不可见字符是合法正文，照原文放行：$label", ({ value }) => {
    expect(validateClaimDescription({ text: value, lang: "en" })).toEqual({
      text: value,
      lang: "en",
    });
  });

  it("lang 不是非空无控制字符的字符串时拒绝", () => {
    expect(() => validateClaimDescription({ text: "ok", lang: "" })).toThrow(
      /lang/,
    );
    expect(() =>
      validateClaimDescription({ text: "ok", lang: "e\nn" }),
    ).toThrow(/lang/);
    expect(() =>
      validateClaimDescription({ text: "ok", lang: 42 as unknown as string }),
    ).toThrow(/lang/);
    expect(() =>
      validateClaimDescription("not an object" as unknown as {
        text: string;
        lang: string;
      }),
    ).toThrow(/must be an object/);
  });
});

// ADR 0005：内存 fake 也跑同一套契约（warranty-claim-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
warrantyClaimStoreContract("InMemoryWarrantyClaimStore", async () => ({
  store: new InMemoryWarrantyClaimStore(),
  reset: async () => {},
}));

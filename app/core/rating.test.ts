import { describe, expect, it } from "vitest";

import {
  createDisputes,
  type DisputeRecord,
  InMemoryDisputeStore,
} from "./dispute";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { createMarketplace } from "./marketplace";
import { checkInOpensAt } from "./check-in-rejected";
import type { Assignment, RatingSide } from "./ports";
import {
  isRatable,
  isRatingRejectedError,
  isRatingSide,
  rateAssignment,
  RatingRejectedError,
} from "./rating";

/**
 * Rating 核心规则（#480、#582）：Acceptance 通过（accepted）或
 * Dispute 结案（resolvedAt 已设，Assignment 停在 disputed）后双方各
 * 评一次、重复与越权拒绝。前置推进照 dispute.test.ts 的 marketplace
 * 流程：publish → grab → check-in → submitCompletionEvidence
 * （→ accept / → reject → raiseDispute → 裁决 → 确认）。
 */
const T0 = new Date("2026-12-11T08:00:00.000Z");

/**
 * 测试照片统一带拍摄时间（#666）：取提交那一刻的 clock.now()，一定在
 * [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内。activeClock 由
 * setup() 登记；故意越界的用例自带对象形式，不走这里。
 */
let activeClock: FakeClock = new FakeClock(T0);
const withCapture = (data: Uint8Array | string) => ({
  // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: activeClock.now(),
});

async function setup() {
  const clock = new FakeClock(T0);
  activeClock = clock;
  const repo = new InMemoryRepository();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  }));
  // confirmVerdict 要记账，InMemoryDisputeStore 必须传 repo 才能走到结案
  const store = new InMemoryDisputeStore(repo);
  // #657：recordRaise 上传说明照片需要的照片仓库（这里只走到裁决结案）
  const disputes = createDisputes({
    clock,
    repo,
    store,
    photos: new InMemoryPhotoStore(),
  });
  return { clock, repo, store, marketplace, disputes };
}

interface Ctx extends Awaited<ReturnType<typeof setup>> {
  assignment: Assignment;
}

/** publish → grab → check-in → 提交完工证据（status = evidenceSubmitted）。 */
async function submittedCtx(): Promise<Ctx> {
  const ctx = await setup();
  const job = await ctx.marketplace.publishJob({
    requesterId: "r1",
    title: "Steam-clean lounge carpet",
    description: { text: "Lounge carpet 25 m².", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2026-12-11T10:00:00.000Z"),
      end: new Date("2026-12-11T14:00:00.000Z"),
    },
  });
  const grabbed = await ctx.marketplace.grab("w1", job.id);
  // #1615：签到最早在 Time Window 开始前 1 小时，把时钟拨到开放时刻。
  ctx.clock.set(checkInOpensAt(job.timeWindow));
  await ctx.marketplace.checkIn("w1", grabbed.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  const submitted = await ctx.marketplace.submitCompletionEvidence(
    "w1",
    grabbed.id,
    {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Carpet cleaned.", lang: "en" },
    },
  );
  return { ...ctx, assignment: submitted };
}

/** submittedCtx 再验收（status = accepted）：评分用例的公共起点。 */
async function acceptedCtx(): Promise<Ctx> {
  const ctx = await submittedCtx();
  const accepted = await ctx.marketplace.accept("r1", ctx.assignment.id);
  return { ...ctx, assignment: accepted };
}

/**
 * submittedCtx 再打回并进入 Dispute（status = disputed，停在这个状态
 * 不再变）：Dispute 评分用例的公共起点，推进照 dispute.test.ts 的
 * rejectedCtx / disputedCtx。
 */
async function disputedCtx(): Promise<Ctx> {
  const ctx = await submittedCtx();
  await ctx.marketplace.reject("r1", ctx.assignment.id, {
    reason: { text: "Stain is still there.", lang: "en" },
    photos: ["rejection-photo-bytes"],
  });
  ctx.clock.advance(60_000);
  const disputed = await ctx.marketplace.raiseDispute("w1", ctx.assignment.id);
  return { ...ctx, assignment: disputed };
}

/** 断言 promise 以指定错误码的 RatingRejectedError 拒绝（照 marketplace.test.ts 的写法）。 */
async function expectRejected(promise: Promise<unknown>, code: string) {
  const rejection = await promise.then(
    () => {
      throw new Error(`expected rating to be rejected with ${code}`);
    },
    (error: unknown) => error,
  );
  expect(isRatingRejectedError(rejection)).toBe(true);
  if (isRatingRejectedError(rejection)) {
    expect(rejection.code).toBe(code);
  }
}

describe("rateAssignment", () => {
  it("Assignment 不存在：notFound", async () => {
    const { repo, disputes, clock } = await setup();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: "missing",
        score: 5,
      }),
      "notFound",
    );
  });

  it("还不是 accepted（evidenceSubmitted）：notAccepted", async () => {
    const { repo, disputes, clock, assignment } = await submittedCtx();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notAccepted",
    );
  });

  it("第三方 id 评 worker 方：notParty", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "someone-else",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notParty",
    );
  });

  it("Worker 冒充 requester 方（拿 workerId 评 requester 侧）：notParty", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: assignment.workerId,
        side: "requester",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notParty",
    );
  });

  it("分数非法：invalidScore，且不产生评分", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 6,
      }),
      "invalidScore",
    );
    expect(await repo.ratingSummaryFor("r1")).toEqual({
      average: null,
      count: 0,
    });
  });

  it("两方各评一次都成功：被评方互为对方，分数与双方身份存对", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    const byWorker = await rateAssignment(repo, disputes, clock, {
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });
    expect(byWorker).toMatchObject({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "w1",
      rateeId: "r1",
      score: 4,
    });

    const byRequester = await rateAssignment(repo, disputes, clock, {
      raterId: "r1",
      side: "requester",
      assignmentId: assignment.id,
      score: 5,
    });
    expect(byRequester).toMatchObject({
      assignmentId: assignment.id,
      raterSide: "requester",
      raterId: "r1",
      rateeId: "w1",
      score: 5,
    });

    expect(await repo.ratingSummaryFor("r1")).toEqual({
      average: 4,
      count: 1,
    });
    expect(await repo.ratingSummaryFor("w1")).toEqual({
      average: 5,
      count: 1,
    });
  });

  it("评分时间走注入的 Clock：保存的 createdAt 等于 clock.now()", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    // 拨到与 T0、与真实当前时刻都不同的时间：断言值来自 Clock 而不是
    // 内部的 new Date()（#977）。
    const ratingTime = new Date("2026-12-12T09:30:00.000Z");
    clock.set(ratingTime);
    const rating = await rateAssignment(repo, disputes, clock, {
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });
    expect(rating.createdAt).toEqual(clock.now());
    expect(rating.createdAt).toEqual(ratingTime);
  });

  it("同一方第二次评分：alreadyRated，另一方不受影响仍可评", async () => {
    const { repo, disputes, clock, assignment } = await acceptedCtx();
    await rateAssignment(repo, disputes, clock, {
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 2,
      }),
      "alreadyRated",
    );
    // 改分数重试同样拒绝：提交后不能改
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "alreadyRated",
    );
    expect(await repo.ratingSummaryFor("r1")).toEqual({
      average: 4,
      count: 1,
    });

    const byRequester = await rateAssignment(repo, disputes, clock, {
      raterId: "r1",
      side: "requester",
      assignmentId: assignment.id,
      score: 5,
    });
    expect(byRequester.score).toBe(5);
  });
});

describe("rateAssignment（Dispute，#582）", () => {
  it("disputed 但还没有 Dispute 记录：notAccepted", async () => {
    const { repo, disputes, clock, assignment } = await disputedCtx();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notAccepted",
    );
  });

  it("disputed 且已提交裁决、未财务确认：notAccepted", async () => {
    const { repo, disputes, clock, assignment } = await disputedCtx();
    const submitted = await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "payWorker",
    });
    expect(submitted.resolvedAt).toBeUndefined();
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notAccepted",
    );
  });

  it("Dispute 结案后两方各评一次都成功：被评方互为对方，分数与双方身份存对", async () => {
    const { repo, disputes, clock, assignment } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "payWorker",
    });
    clock.advance(60_000);
    const confirmed = await disputes.confirmVerdict(
      "operator-finance",
      assignment.id,
    );
    expect(confirmed.resolvedAt).toBeDefined();

    const byWorker = await rateAssignment(repo, disputes, clock, {
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 3,
    });
    expect(byWorker).toMatchObject({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "w1",
      rateeId: "r1",
      score: 3,
    });

    const byRequester = await rateAssignment(repo, disputes, clock, {
      raterId: "r1",
      side: "requester",
      assignmentId: assignment.id,
      score: 5,
    });
    expect(byRequester).toMatchObject({
      assignmentId: assignment.id,
      raterSide: "requester",
      raterId: "r1",
      rateeId: "w1",
      score: 5,
    });

    expect(await repo.ratingSummaryFor("r1")).toEqual({
      average: 3,
      count: 1,
    });
    expect(await repo.ratingSummaryFor("w1")).toEqual({
      average: 5,
      count: 1,
    });
  });

  it("Dispute 结案后同一方再评：alreadyRated", async () => {
    const { repo, disputes, clock, assignment } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "refundRequester",
    });
    clock.advance(60_000);
    await disputes.confirmVerdict("operator-finance", assignment.id);
    await rateAssignment(repo, disputes, clock, {
      raterId: "r1",
      side: "requester",
      assignmentId: assignment.id,
      score: 2,
    });
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "r1",
        side: "requester",
        assignmentId: assignment.id,
        score: 4,
      }),
      "alreadyRated",
    );
  });

  it("Dispute 结案后第三方 id：notParty", async () => {
    const { repo, disputes, clock, assignment } = await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "split",
      workerBps: 7_000,
    });
    clock.advance(60_000);
    await disputes.confirmVerdict("operator-finance", assignment.id);
    await expectRejected(
      rateAssignment(repo, disputes, clock, {
        raterId: "someone-else",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notParty",
    );
  });
});

describe("marketplace 组装接线（#587）", () => {
  it("marketplace.rateAssignment 转调 core：accepted 的单正常评、落库", async () => {
    const { marketplace, repo, assignment } = await acceptedCtx();

    const rating = await marketplace.rateAssignment({
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });

    expect(rating).toMatchObject({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "w1",
      rateeId: "r1",
      score: 4,
    });
    expect(await repo.ratingSummaryFor("r1")).toEqual({
      average: 4,
      count: 1,
    });
  });

  it("marketplace.rateAssignment 把组装层的 Clock 传给 core：createdAt 等于 clock.now()（#977）", async () => {
    const { marketplace, clock, assignment } = await acceptedCtx();
    // 拨到与 T0、与真实当前时刻都不同的时间：组装层若改传系统时钟或
    // 内部 new Date()，createdAt 就对不上。
    const ratingTime = new Date("2026-12-12T10:45:00.000Z");
    clock.set(ratingTime);

    const rating = await marketplace.rateAssignment({
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });

    expect(rating.createdAt).toEqual(ratingTime);
  });

  it("marketplace.getRating 读回该方评分；另一方没评返回 undefined（#588）", async () => {
    const { marketplace, assignment } = await acceptedCtx();

    const rating = await marketplace.rateAssignment({
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });
    // 已评分一方：读回整条，与仓库里的一致
    expect(await marketplace.getRating(assignment.id, "worker")).toEqual(
      rating,
    );
    // 另一方评过而这一方没评（这里是 requester 没评）
    expect(
      await marketplace.getRating(assignment.id, "requester"),
    ).toBeUndefined();
    // 形状合法但不存在的 Assignment
    expect(await marketplace.getRating("missing", "worker")).toBeUndefined();
    // 非法 side：同样按「无评分」返回，不抛错
    expect(
      await marketplace.getRating(assignment.id, "Worker" as RatingSide),
    ).toBeUndefined();
  });

  it("没接 disputes 的 marketplace：disputed 的单即使已结案也按 notAccepted 拒（fail-closed）", async () => {
    const { marketplace, store, disputes, clock, assignment } =
      await disputedCtx();
    await disputes.submitMoneyVerdict("operator-1", assignment.id, {
      kind: "payWorker",
    });
    clock.advance(60_000);
    await disputes.confirmVerdict("operator-finance", assignment.id);
    // setup() 的 marketplace 没接 disputes：结案记录在 store 里也读不到，
    // 缺依赖向安全方向收敛（口径同 #576 getJobContact），不冒 500。
    await expectRejected(
      marketplace.rateAssignment({
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 4,
      }),
      "notAccepted",
    );
  });

  it("接了 disputes 的 marketplace（生产的接线形状）：结案后能评", async () => {
    const ctx = await disputedCtx();
    await ctx.disputes.submitMoneyVerdict("operator-1", ctx.assignment.id, {
      kind: "payWorker",
    });
    ctx.clock.advance(60_000);
    await ctx.disputes.confirmVerdict("operator-finance", ctx.assignment.id);

    const wired = withInstantPayment(createMarketplace({
      clock: ctx.clock,
      repo: ctx.repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      disputes: ctx.store,
    }));
    const rating = await wired.rateAssignment({
      raterId: "w1",
      side: "worker",
      assignmentId: ctx.assignment.id,
      score: 5,
    });

    expect(rating).toMatchObject({
      raterSide: "worker",
      raterId: "w1",
      rateeId: "r1",
      score: 5,
    });
  });
});

describe("isRatable", () => {
  const disputeOf = (
    overrides: Partial<DisputeRecord> = {},
  ): DisputeRecord => ({
    assignmentId: "a1",
    jobId: "j1",
    photoRefs: [],
    ...overrides,
  });

  it("accepted：可评（不查 Dispute 记录）", () => {
    expect(isRatable({ status: "accepted" })).toBe(true);
    // accepted 与 Dispute 记录实际不会共存；即使传了也只按状态放行
    expect(
      isRatable({ status: "accepted" }, disputeOf({ resolvedAt: T0 })),
    ).toBe(true);
  });

  it("disputed：记录存在且 resolvedAt 已设（财务确认）才可评", () => {
    expect(isRatable({ status: "disputed" })).toBe(false);
    expect(isRatable({ status: "disputed" }, disputeOf())).toBe(false);
    expect(
      isRatable(
        { status: "disputed" },
        disputeOf({ verdictKind: "payWorker", submittedAt: T0 }),
      ),
    ).toBe(false);
    expect(
      isRatable(
        { status: "disputed" },
        disputeOf({ resolvedAt: T0, confirmedAt: T0 }),
      ),
    ).toBe(true);
  });

  it("其他状态一律不可评", () => {
    for (const status of [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "rejected",
    ] as const) {
      expect(isRatable({ status }, disputeOf({ resolvedAt: T0 }))).toBe(false);
    }
  });
});

describe("isRatingSide（#588）", () => {
  it("只接受严格等于 worker / requester", () => {
    expect(isRatingSide("worker")).toBe(true);
    expect(isRatingSide("requester")).toBe(true);
  });

  it.each([
    { label: "大小写不同（Worker / REQUESTER）", value: "Worker" },
    { label: "带空格（\" worker\"）", value: " worker" },
    { label: "空串", value: "" },
    { label: "null", value: null },
    { label: "数字 1", value: 1 },
    { label: "对象 {}", value: {} },
    { label: '数组 ["worker"]', value: ["worker"] },
  ])("脏值（$label）一律 false，不抛错", ({ value }) => {
    expect(isRatingSide(value)).toBe(false);
  });
});

describe("isRatingRejectedError", () => {
  it("name 兜底：结构相同的错误也认得出", () => {
    expect(isRatingRejectedError(new RatingRejectedError("notFound"))).toBe(
      true,
    );
    const lookalike = new Error("x");
    lookalike.name = "RatingRejectedError";
    expect(isRatingRejectedError(lookalike)).toBe(true);
    expect(isRatingRejectedError(new Error("x"))).toBe(false);
    expect(isRatingRejectedError("not an error")).toBe(false);
  });
});

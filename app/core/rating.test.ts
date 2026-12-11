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
import { createMarketplace } from "./marketplace";
import type { Assignment } from "./ports";
import {
  isRatingRejectedError,
  rateAssignment,
  RatingRejectedError,
} from "./rating";

/**
 * Rating 核心规则（#480）：accepted 后双方各评一次、重复与越权拒绝。
 * 前置推进照 dispute.test.ts 的 marketplace 流程：publish → grab →
 * check-in → submitCompletionEvidence（→ accept）。
 */
const T0 = new Date("2026-12-11T08:00:00.000Z");

async function setup() {
  const clock = new FakeClock(T0);
  const repo = new InMemoryRepository();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    translator: new FakeTranslator(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
  return { clock, repo, marketplace };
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
  await ctx.marketplace.checkIn("w1", grabbed.id, {
    beforePhotos: ["before-photo-bytes"],
  });
  const submitted = await ctx.marketplace.submitCompletionEvidence(
    "w1",
    grabbed.id,
    {
      photos: ["after-photo-bytes-1", "after-photo-bytes-2"],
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
    const { repo } = await setup();
    await expectRejected(
      rateAssignment(repo, {
        raterId: "w1",
        side: "worker",
        assignmentId: "missing",
        score: 5,
      }),
      "notFound",
    );
  });

  it("还不是 accepted（evidenceSubmitted）：notAccepted", async () => {
    const { repo, assignment } = await submittedCtx();
    await expectRejected(
      rateAssignment(repo, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notAccepted",
    );
  });

  it("第三方 id 评 worker 方：notParty", async () => {
    const { repo, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, {
        raterId: "someone-else",
        side: "worker",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notParty",
    );
  });

  it("Worker 冒充 requester 方（拿 workerId 评 requester 侧）：notParty", async () => {
    const { repo, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, {
        raterId: assignment.workerId,
        side: "requester",
        assignmentId: assignment.id,
        score: 5,
      }),
      "notParty",
    );
  });

  it("分数非法：invalidScore，且不产生评分", async () => {
    const { repo, assignment } = await acceptedCtx();
    await expectRejected(
      rateAssignment(repo, {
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
    const { repo, assignment } = await acceptedCtx();
    const byWorker = await rateAssignment(repo, {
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

    const byRequester = await rateAssignment(repo, {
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

  it("同一方第二次评分：alreadyRated，另一方不受影响仍可评", async () => {
    const { repo, assignment } = await acceptedCtx();
    await rateAssignment(repo, {
      raterId: "w1",
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });
    await expectRejected(
      rateAssignment(repo, {
        raterId: "w1",
        side: "worker",
        assignmentId: assignment.id,
        score: 2,
      }),
      "alreadyRated",
    );
    // 改分数重试同样拒绝：提交后不能改
    await expectRejected(
      rateAssignment(repo, {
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

    const byRequester = await rateAssignment(repo, {
      raterId: "r1",
      side: "requester",
      assignmentId: assignment.id,
      score: 5,
    });
    expect(byRequester.score).toBe(5);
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

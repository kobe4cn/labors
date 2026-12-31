import { describe, expect, it, vi } from "vitest";
import { PNG_BYTES } from "../test/photo-bytes";

import { DisputeSelfConfirmationError } from "./dispute";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { checkInOpensAt } from "./check-in-rejected";
import { withInstantPayment } from "./fakes/instant-payment";
import { balances } from "./ledger";
import type { Marketplace, PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { assertCents } from "./money";
import {
  AssignmentNotAcceptedError,
  addWorkingDays,
  createWarrantyClaims,
  GuaranteeAmountError,
  GuaranteeExhaustedError,
  guaranteePaidForJob,
  guaranteeRemaining,
  InMemoryWarrantyClaimStore,
  refundBindsDispute,
  validateClaimDescription,
  WarrantyClaimAccessError,
  WarrantyClaimAlreadyOpenError,
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
  WarrantyDisputeConfirmStateError,
  WarrantyDisputeRejectStateError,
  WarrantyDisputeVerdictStateError,
  WarrantyPeriodEndedError,
  WarrantyRepairWorkerError,
  warrantyClaimTimeoutRule,
  warrantyRepairTimeoutRule,
} from "./warranty-claim";
import type { ConfirmDisputeRefund, WarrantyDispute } from "./warranty-claim";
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

/**
 * 测试照片统一带拍摄时间（#666）：取提交那一刻的 clock.now()，一定在
 * [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内。activeClock 由
 * setup() 登记；故意越界的用例自带对象形式，不走这里。
 */
let activeClock: FakeClock = new FakeClock(NOW);
const withCapture = (data: Uint8Array | string) => ({
  // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: activeClock.now(),
});

async function setup() {
  const clock = new FakeClock(NOW);
  activeClock = clock;
  const repo = new InMemoryRepository();
  // transitionWithEntries（#331）要原子地改状态 + 记账，内存实现靠这个
  // repo 模拟：写账失败时把状态改回去。
  const store = new InMemoryWarrantyClaimStore(repo);
  const photos = new InMemoryPhotoStore();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos,
    sms: new FakeSmsSender(),
    // 超时规则注入 advanceToNow（#355 验收 3；#758 返修单超时同），
    // 生产组装在 #356。
    dueRules: [
      warrantyClaimTimeoutRule({ store }),
      warrantyRepairTimeoutRule({ store }),
    ],
  }));
  // #2823 拆 2/3：Claim 通知单独用一个 FakeNotifier——marketplace 已有
  // 一个，会混进 jobGrabbed 等别的通知，断言分不开。
  const notifier = new FakeNotifier();
  const claims = createWarrantyClaims({
    clock,
    repo,
    store,
    // 质保期 Dispute 的照片上传（#1334）：与生产同构，与 marketplace
    // 共用同一个照片存储。
    photos,
    notifier,
  });
  return { clock, repo, store, marketplace, photos, claims, notifier };
}

interface Ctx {
  clock: FakeClock;
  repo: InMemoryRepository;
  store: InMemoryWarrantyClaimStore;
  marketplace: Marketplace;
  photos: InMemoryPhotoStore;
  claims: ReturnType<typeof createWarrantyClaims>;
  /** 只记 createWarrantyClaims 发出的通知（setup 里另建，见上）。 */
  notifier: FakeNotifier;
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
  // #1615：签到最早在 Time Window 开始前 1 小时——把时钟拨到开放时刻
  // 签到，签完恢复进 helper 时的时刻：质保到期、Claim 超时的断言都
  // 锚定 acceptance 发生在 NOW（2026-12-08T08:00Z = NZ 12-08 21:00）
  // 那个日历日，调用方已把时钟推进过的（如多条 Claim 错开 1 小时）
  // 保持原时刻不变。
  const clockBefore = activeClock.now();
  const opensAt = checkInOpensAt(job.timeWindow);
  if (clockBefore.getTime() < opensAt.getTime()) {
    activeClock.set(opensAt);
  }
  await marketplace.checkIn(workerId, assignment.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  activeClock.set(clockBefore);
  await marketplace.submitCompletionEvidence(workerId, assignment.id, {
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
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

/** 已 accepted 的 ctx 再提出并拒绝一张 Claim（#458 / #459 / #758 共用）。 */
async function refusedClaim() {
  const ctx = await acceptedCtx();
  const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
  await ctx.claims.refuse("w1", raised.id);
  return { ...ctx, raised };
}

/**
 * 被指派的另一名 Worker：core 的 setup 不建用户（w1 也不是 users 行），
 * 先落一个 worker 角色的账号（写法同 #458 describe）。
 */
async function seedAssignee(ctx: { repo: InMemoryRepository }, id = "w2") {
  return ctx.repo.createUser({
    id,
    phone: "+64211234502",
    role: "worker",
  });
}

/** refused 的 Claim 已另派返修（#459 / #758 的公共起点）。 */
async function assignedRepairCtx(fee = "80.00") {
  const ctx = await refusedClaim();
  await seedAssignee(ctx);
  const reassigned = await ctx.claims.assignRepair(
    "operator-1",
    ctx.raised.id,
    "w2",
    fee,
  );
  return { ...ctx, reassigned };
}

describe("Warranty Claim 流程（createWarrantyClaims）", () => {
  it("Requester 在质保期内对 accepted Assignment 提出 Claim；原 Worker 接受、提交返修（附照片和说明），Requester 确认后关闭", async () => {
    const { clock, claims, assignmentId, photos, store } = await acceptedCtx();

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
    // #2802：提交返修附凭证——照片按上传顺序落 repairPhotoRefs，说明
    // 原文和原文语言落 repairNote
    const putsBefore = photos.puts.length;
    const submitted = await claims.submitRepair("w1", raised.id, {
      note: { text: "Replaced the washer, tap no longer leaks.", lang: "en" },
      photos: [withCapture("repair-photo-bytes-1"), withCapture("repair-photo-bytes-2")],
    });
    expect(submitted.status).toBe("repairSubmitted");
    expect(submitted.repairSubmittedAt).toEqual(clock.now());
    expect(submitted.repairPhotoRefs).toEqual(
      photos.puts.slice(putsBefore).map((p) => p.ref),
    );
    expect(submitted.repairNote).toEqual({
      text: "Replaced the washer, tap no longer leaks.",
      lang: "en",
    });
    // 照片真的进了存储，读回带同样的凭证（含在存储里）
    for (const [i, ref] of submitted.repairPhotoRefs.entries()) {
      expect((await photos.get(ref))?.data).toEqual(
        new TextEncoder().encode(`repair-photo-bytes-${i + 1}`),
      );
    }
    const storedAfter = await store.get(raised.id);
    expect(storedAfter?.repairPhotoRefs).toEqual(submitted.repairPhotoRefs);
    expect(storedAfter?.repairNote).toEqual(submitted.repairNote);

    clock.advance(60_000);
    const closed = await claims.confirm("r1", raised.id);
    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(clock.now());
    expect(await claims.listPending()).toEqual([]);
  });

  // ---- 返修凭证（#2802，UAT R4 G4）----

  it("submitRepair 带 input：说明选填，只带照片时 repairNote 不写（验收标准 1）", async () => {
    const { clock, claims, assignmentId, photos, store } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", raised.id);

    clock.advance(60_000);
    const putsBefore = photos.puts.length;
    const submitted = await claims.submitRepair("w1", raised.id, {
      photos: [withCapture("repair-photo-only")],
    });
    expect(submitted.status).toBe("repairSubmitted");
    expect(submitted.repairPhotoRefs).toEqual(
      photos.puts.slice(putsBefore).map((p) => p.ref),
    );
    expect(submitted.repairNote).toBeUndefined();
    expect((await store.get(raised.id))?.repairNote).toBeUndefined();
  });

  it.each([
    { label: "0 张照片", photos: [] as unknown[] },
    {
      label: "6 张照片",
      photos: [1, 2, 3, 4, 5, 6].map((i) => withCapture(`repair-photo-${i}`)),
    },
    { label: "photos 不是数组", photos: "repair-photo-bytes" },
    { label: "元素不是照片载荷", photos: [{ notPhoto: true }] },
  ])(
    "submitRepair 带 input：$label → 抛错、Claim 仍是 accepted、photo store 里没有新文件（验收标准 1）",
    async ({ photos: input }) => {
      const { clock, claims, assignmentId, photos, store } =
        await acceptedCtx();
      const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
      await claims.accept("w1", raised.id);
      const putsBefore = photos.puts.length;

      await expect(
        claims.submitRepair("w1", raised.id, {
          photos: input as NonNullable<Parameters<typeof claims.submitRepair>[2]>["photos"],
        }),
      ).rejects.toThrow(/repair photos/);

      expect(await store.get(raised.id)).toMatchObject({ status: "accepted" });
      expect(photos.puts).toHaveLength(putsBefore);
    },
  );

  it.each([
    { label: "text 不是字符串", note: { text: 42, lang: "en" } },
    { label: "空 text", note: { text: "", lang: "en" } },
    { label: "只有空白", note: { text: "   ", lang: "en" } },
    { label: "含 NUL", note: { text: "tap\0leak", lang: "en" } },
    { label: "超长", note: { text: "x".repeat(501), lang: "en" } },
    { label: "lang 为空串", note: { text: "ok", lang: "" } },
    { label: "note 不是对象", note: "no note" },
  ])(
    "submitRepair 带 input：说明非法（$label）→ 抛错、Claim 仍是 accepted、photo store 里没有新文件（验收标准 1）",
    async ({ note }) => {
      const { clock, claims, assignmentId, photos, store } =
        await acceptedCtx();
      const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
      await claims.accept("w1", raised.id);
      const putsBefore = photos.puts.length;

      await expect(
        claims.submitRepair("w1", raised.id, {
          note: note as NonNullable<Parameters<typeof claims.submitRepair>[2]>["note"],
          photos: [withCapture("repair-photo-bytes")],
        }),
      ).rejects.toThrow(/dispute statement/);

      expect(await store.get(raised.id)).toMatchObject({ status: "accepted" });
      expect(photos.puts).toHaveLength(putsBefore);
    },
  );

  it.each([
    { label: "不传 input", input: undefined },
    { label: "input 是 null", input: null },
    { label: "缺 photos", input: { note: { text: "Fixed.", lang: "en" } } },
    { label: "photos 为空数组", input: { photos: [] } },
  ])(
    "submitRepair 不带合法凭证（$label）→ 抛 /repair photos/ 校验错误、Claim 仍是 accepted、没有 repairSubmittedAt、不上传照片（验收标准 1）",
    async ({ input }) => {
      const { claims, assignmentId, photos, store } = await acceptedCtx();
      const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
      await claims.accept("w1", raised.id);
      const putsBefore = photos.puts.length;

      // `as never` 绕过编译期必填：运行时必须挡下且抛校验错误（不是
      // 读属性的 TypeError）
      await expect(
        claims.submitRepair("w1", raised.id, input as never),
      ).rejects.toThrow(/repair photos/);

      const stored = await store.get(raised.id);
      expect(stored?.status).toBe("accepted");
      expect(stored?.repairSubmittedAt).toBeUndefined();
      expect(stored?.repairPhotoRefs).toEqual([]);
      expect(photos.puts).toHaveLength(putsBefore);
    },
  );

  it("submitRepair 带 input：别的 Worker / Requester 提交 → AccessError，Claim 已关闭再提交 → StateError，均不上传照片", async () => {
    const { claims, assignmentId, photos, store } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", raised.id);
    const input = { photos: [withCapture("repair-photo-bytes")] };
    const putsBefore = photos.puts.length;

    for (const userId of ["w2", "r1"]) {
      await expect(claims.submitRepair(userId, raised.id, input)).rejects.toThrow(
        WarrantyClaimAccessError,
      );
    }
    expect(await store.get(raised.id)).toMatchObject({ status: "accepted" });
    expect(photos.puts).toHaveLength(putsBefore);

    await claims.submitRepair("w1", raised.id, input);
    await claims.confirm("r1", raised.id);
    const putsAfterClose = photos.puts.length;
    await expect(claims.submitRepair("w1", raised.id, input)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    expect(photos.puts).toHaveLength(putsAfterClose);
  });

  it("质保期最后一天提出的 Claim，时钟推过到期日后仍能被接受、提交返修、确认关闭（验收 2）", async () => {
    const { clock, claims, assignmentId } = await acceptedCtx();

    // 2027-01-07 12:00 NZDT：到期日当天，还在期内
    clock.set(LAST_WARRANTY_DAY);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);

    // 时钟推过到期日：「质保期内」只在 raise 时检查，之后的步骤不再看
    clock.set(new Date(WARRANTY_END.getTime() + 24 * 3600_000));
    expect((await claims.accept("w1", raised.id)).status).toBe("accepted");
    expect((await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).status).toBe(
      "repairSubmitted",
    );
    expect((await claims.confirm("r1", raised.id)).status).toBe("closed");
  });

  it("Claim 关闭后同一 Assignment 可以再提出（仍需在质保期内）", async () => {
    const { clock, claims, assignmentId } = await acceptedCtx();
    const first = await claims.raise("r1", assignmentId, DESCRIPTION);
    await claims.accept("w1", first.id);
    await claims.submitRepair("w1", first.id, { photos: [PNG_BYTES] });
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
    // #1615：拨到开放时刻签到，签完拨回 NOW（见 acceptOne 内的说明）。
    ctx.clock.set(checkInOpensAt(job.timeWindow));
    await ctx.marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    ctx.clock.set(NOW);
    await ctx.marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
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
    // delivery 类发布必填送货字段（#474）：补齐取货地址与 delivery，
    // 本用例只关心 0 天质保，字段取值同 marketplace.test.ts 的样例。
    const { claims, assignmentId } = await acceptedCtx({
      categoryId: "delivery",
      address: {
        street: "12 Penrose Road",
        suburb: "Mount Wellington",
        city: "Auckland",
        postcode: "1060",
      },
      delivery: {
        dropoff: {
          street: "128 Ponsonby Road",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
        pickupReference: "PM-48213",
        cargoSize: "12 lengths of 4.8 m timber",
        cargoWeightKg: 180,
      },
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
      { status: "accepted", rejections: current.rejections.length, variations: 0, variationPending: false, disputed: false },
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

  it("Claim 是 reassigned（另派返修中）：再发起拒绝且不留写入；取消另派后可以再发起（#1685）", async () => {
    const ctx = await assignedRepairCtx();
    await expect(
      ctx.claims.raise("r1", ctx.assignmentId, {
        text: "Still leaking.",
        lang: "en",
      }),
    ).rejects.toThrow(WarrantyClaimAlreadyOpenError);
    // 失败路径不留写入：该 Assignment 仍只有另派的那一张
    expect(await ctx.store.listByAssignment(ctx.assignmentId)).toHaveLength(1);

    // 取消另派（Claim 退回 refused，不再挡发起）后同一请求成功
    await ctx.claims.cancelRepair("operator-1", ctx.reassigned.id);
    const afterCancel = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    expect(afterCancel.status).toBe("open");
  });

  it("另派返修确认完成（closed）后同一 Assignment 可以再发起（#1685）", async () => {
    const ctx = await assignedRepairCtx();
    await ctx.claims.submitAssignedRepair("w2", ctx.reassigned.id);
    await ctx.claims.confirm("r1", ctx.reassigned.id);

    const again = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    expect(again.status).toBe("open");
  });

  it("Guarantee 额度用尽：拒绝且不留任何写入、不发通知（#3647）", async () => {
    const ctx = await acceptedCtx();
    // 赔满（上限 = 种子 Job 价格 10_000 分，无 Variation）：先提一张
    // Claim 让 Worker 拒绝，再由 Operator 全额 Guarantee 赔付。guaranteed
    // 不挡再发起（不在 RAISE_BLOCKING_CLAIM_STATUSES 里），没加额度检查
    // 时这里会放行并新建 open 的 Claim。
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    const paid = await ctx.claims.guarantee("operator-1", raised.id, "100.00");
    expect(paid.status).toBe("guaranteed");
    const claimsBefore = await ctx.store.listByAssignment(ctx.assignmentId);
    // 挡发起的状态集合不含 guaranteed：赔满的那张确实是旧检查漏掉的
    expect(claimsBefore).toHaveLength(1);
    const notificationsBefore = [...ctx.notifier.items];

    await expect(
      ctx.claims.raise("r1", ctx.assignmentId, {
        text: "Tap is still leaking.",
        lang: "en",
      }),
    ).rejects.toThrow(GuaranteeExhaustedError);
    // 不写库：该 Assignment 仍只有已赔付的那一张，内容不变
    expect(await ctx.store.listByAssignment(ctx.assignmentId)).toEqual(
      claimsBefore,
    );
    // 不发通知：逐条比对，与赔付后的通知完全一致
    expect(ctx.notifier.items).toEqual(notificationsBefore);
  });

  it("Guarantee 部分赔付（额度未用尽）：再发起照常建 Claim 并只发 warrantyClaimRaised（#3647）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    // 只赔 3_000 / 10_000，额度没用完
    await ctx.claims.guarantee("operator-1", raised.id, "30.00");
    const notificationsBefore = [...ctx.notifier.items];

    const again = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Tap is still leaking.",
      lang: "en",
    });
    expect(again.status).toBe("open");
    // 通知恰好新增一条：warrantyClaimRaised 给原 Worker，不带别的
    const newItems = ctx.notifier.items.slice(notificationsBefore.length);
    expect(newItems).toHaveLength(1);
    expect(newItems[0]?.userId).toBe("w1");
    expect(newItems[0]?.event).toEqual({
      kind: "warrantyClaimRaised",
      jobId: again.jobId,
      assignmentId: ctx.assignmentId,
      claimId: again.id,
    });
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
    await expect(claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).rejects.toThrow(
      WarrantyClaimStateError,
    );

    await claims.accept("w1", raised.id);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.refuse("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );

    await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    await claims.confirm("r1", raised.id);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).rejects.toThrow(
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
    await expect(claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).rejects.toThrow(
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
    // 超时时刻单独落（#3319）：closedAt 之后被覆盖时它保留超时时刻。
    expect(timedOut?.timedOutAt).toEqual(TIMEOUT_DUE);
    expect(await claims.listPending()).toEqual([timedOut]);
    await expect(claims.accept("w1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    await expect(claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).rejects.toThrow(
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
    await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });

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

describe("质保期 Dispute（Requester 对 refused / timedOut 的 Claim 发起，#1334）", () => {
  const DISPUTE_STATEMENT = {
    text: "Refused but the tap still leaks.",
    lang: "en",
  } as const;

  /** refused 的 Claim（公共起点；withCapture 的拍摄时间跟着当前时钟）。 */
  async function refusedClaim() {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    return { ...ctx, raised };
  }

  /** 造出处于指定（不可发起）状态的 Claim：同一公共起点一路流转过去。 */
  async function claimInStatus(
    status:
      | "open"
      | "accepted"
      | "repairSubmitted"
      | "closed"
      | "guaranteed"
      | "recoveryEscalated"
      | "reassigned",
  ) {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    if (status === "open") return { ...ctx, raised };
    // guaranteed / recoveryEscalated / reassigned 从 refused 起步（#331 /
    // #459：Operator 只处理 refused / timedOut 的 Claim），不走 accept →
    // submitRepair。
    if (
      status === "guaranteed" ||
      status === "recoveryEscalated" ||
      status === "reassigned"
    ) {
      await ctx.claims.refuse("w1", raised.id);
      if (status === "reassigned") {
        // reassigned：另派返修（#459）
        await seedAssignee(ctx);
        await ctx.claims.assignRepair("operator-1", raised.id, "w2", "80.00");
        return { ...ctx, raised };
      }
      // Operator 赔付：账本条目时刻要比前面的晚，先推时钟
      ctx.clock.advance(120_000);
      await ctx.claims.guarantee("operator-1", raised.id, "80.00");
      if (status === "recoveryEscalated") {
        // #333 的滞留规则把 guaranteed 标成 recoveryEscalated；规则要等
        // Recovery 滞留满 90 天，这里走 store.transition 的同一前置条件
        //（["guaranteed"]），造出规则执行后的状态
        const escalated = await ctx.store.transition(
          raised.id,
          ["guaranteed"],
          { status: "recoveryEscalated" },
        );
        assert(escalated !== undefined);
      }
      return { ...ctx, raised };
    }
    await ctx.claims.accept("w1", raised.id);
    if (status === "accepted") return { ...ctx, raised };
    await ctx.claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    if (status === "repairSubmitted") return { ...ctx, raised };
    // closed：Requester 确认返修完成
    await ctx.claims.confirm("r1", raised.id);
    return { ...ctx, raised };
  }

  it("Requester 对 refused 的 Claim 发起：Dispute 落库（说明 + 0 张照片）；Claim 状态、Assignment 状态、账本分录数都不变（验收标准 1）", async () => {
    const ctx = await refusedClaim();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const assignmentBefore = await ctx.repo.getAssignment(ctx.assignmentId);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    assert(claimBefore !== undefined && assignmentBefore !== undefined);

    ctx.clock.advance(60_000);
    const dispute = await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });

    expect(dispute.claimId).toBe(ctx.raised.id);
    expect(dispute.assignmentId).toBe(ctx.assignmentId);
    expect(dispute.jobId).toBe(ctx.raised.jobId);
    expect(dispute.raisedBy).toBe("r1");
    expect(dispute.raisedAt).toEqual(ctx.clock.now());
    expect(dispute.statement).toEqual(DISPUTE_STATEMENT);
    expect(dispute.photoRefs).toEqual([]);
    // 回读一致
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(dispute);

    // 发起不动任何现有状态：Claim 状态、Assignment 状态、账本分录数
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.getAssignment(ctx.assignmentId)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("timedOut 的 Claim 同样能发起（验收标准 1）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();
    expect((await ctx.store.get(raised.id))?.status).toBe("timedOut");

    const dispute = await ctx.claims.raiseDispute("r1", raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });
    expect(dispute.claimId).toBe(raised.id);
    expect(dispute.raisedAt).toEqual(TIMEOUT_DUE);
  });

  it("说明可附最多 5 张照片：refs 按上传顺序落进记录，照片真的进了存储（验收标准 1）", async () => {
    const ctx = await refusedClaim();
    const putsBefore = ctx.photos.puts.length;
    const photos = [
      withCapture("dispute-photo-1"),
      withCapture("dispute-photo-2"),
      withCapture("dispute-photo-3"),
      withCapture("dispute-photo-4"),
      withCapture("dispute-photo-5"),
    ];

    const dispute = await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos,
    });

    expect(dispute.photoRefs).toEqual(
      ctx.photos.puts.slice(putsBefore).map((p) => p.ref),
    );
    for (const [i, ref] of dispute.photoRefs.entries()) {
      expect((await ctx.photos.get(ref))?.data).toEqual(
        new TextEncoder().encode(`dispute-photo-${i + 1}`),
      );
    }
  });

  it("质保期最后一天仍可发起（边界）", async () => {
    const ctx = await refusedClaim();
    ctx.clock.set(LAST_WARRANTY_DAY);

    const dispute = await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });
    expect(dispute.raisedAt).toEqual(LAST_WARRANTY_DAY);
  });

  it.each([
    "open",
    "accepted",
    "repairSubmitted",
    "closed",
    "guaranteed",
    "recoveryEscalated",
    "reassigned",
  ] as const)(
    "状态 %s 的 Claim 不能发起（验收标准 2）：拒绝且不落库、不上传照片",
    async (status) => {
      const ctx = await claimInStatus(status);
      const putsBefore = ctx.photos.puts.length;

      await expect(
        ctx.claims.raiseDispute("r1", ctx.raised.id, {
          statement: DISPUTE_STATEMENT,
          photos: [withCapture("dispute-photo-bytes")],
        }),
      ).rejects.toThrow(WarrantyClaimStateError);

      expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
      expect(ctx.photos.puts).toHaveLength(putsBefore);
    },
  );

  it("已过质保期才发起：拒绝且不落库（验收标准 2）", async () => {
    const ctx = await refusedClaim();
    ctx.clock.set(new Date(WARRANTY_END.getTime() + 60_000));

    await expect(
      ctx.claims.raiseDispute("r1", ctx.raised.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyPeriodEndedError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
  });

  it("0 天 Category：拒绝发起且不落库（验收标准 2，#1334 验收留下的补强）", async () => {
    // 0 天质保的 Job 连 Claim 都发起不了（WarrantyPeriodEndedError）：
    // store 直接落一张 refused 的 Claim 造出要防御的状态，发起 Dispute
    // 同样按不在质保期内拒绝（isWithinWarranty 无质保恒 false）
    const ctx = await acceptedCtx({
      categoryId: "delivery",
      address: {
        street: "12 Penrose Road",
        suburb: "Mount Wellington",
        city: "Auckland",
        postcode: "1060",
      },
      delivery: {
        dropoff: {
          street: "128 Ponsonby Road",
          suburb: "Ponsonby",
          city: "Auckland",
          postcode: "1011",
        },
        pickupReference: "PM-48213",
        cargoSize: "12 lengths of 4.8 m timber",
        cargoWeightKg: 180,
      },
    });
    const assignment = await ctx.repo.getAssignment(ctx.assignmentId);
    assert(assignment !== undefined);
    const seeded = await ctx.store.insert({
      assignmentId: ctx.assignmentId,
      jobId: assignment.jobId,
      requesterId: "r1",
      workerId: "w1",
      description: DESCRIPTION,
      status: "refused",
      raisedAt: ctx.clock.now(),
    });

    await expect(
      ctx.claims.raiseDispute("r1", seeded.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyPeriodEndedError);
    expect(await ctx.store.getDisputeByClaim(seeded.id)).toBeUndefined();
  });

  it("Assignment 缺 acceptedAt（非法状态）：按不在质保期内拒绝发起（#1334 验收留下的补强）", async () => {
    const ctx = await acceptedCtx();
    const current = await ctx.repo.getAssignment(ctx.assignmentId);
    assert(current !== undefined);
    const stripped = await ctx.repo.transitionAssignment(
      { ...current, acceptedAt: undefined },
      { status: "accepted", rejections: current.rejections.length, variations: 0, variationPending: false, disputed: false },
    );
    assert(stripped !== undefined);
    // acceptedAt 是发起质保期起算的锚点：非法状态（accepted 却没有
    // acceptedAt）fail-closed，store 直接落一张 refused 的 Claim 造状态
    const seeded = await ctx.store.insert({
      assignmentId: ctx.assignmentId,
      jobId: current.jobId,
      requesterId: "r1",
      workerId: "w1",
      description: DESCRIPTION,
      status: "refused",
      raisedAt: ctx.clock.now(),
    });

    await expect(
      ctx.claims.raiseDispute("r1", seeded.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyPeriodEndedError);
    expect(await ctx.store.getDisputeByClaim(seeded.id)).toBeUndefined();
  });

  it("同一 Claim 第二次发起：拒绝，库里还是第一条（每个 Claim 至多一次，验收标准 2）", async () => {
    const ctx = await refusedClaim();
    const first = await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });

    // 第二次带合法照片：重复检查必须在上传照片之前挡下（不能只靠
    // insertDispute 兜底，那时照片已经传上去了）
    const putsBefore = ctx.photos.puts.length;
    await expect(
      ctx.claims.raiseDispute("r1", ctx.raised.id, {
        statement: { text: "Second try.", lang: "en" },
        photos: [
          withCapture("second-dispute-photo-1"),
          withCapture("second-dispute-photo-2"),
        ],
      }),
    ).rejects.toThrow(WarrantyDisputeAlreadyExistsError);
    expect(ctx.photos.puts).toHaveLength(putsBefore);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(first);
  });

  it("不是该 Claim 的 Requester（别的 Requester / Worker 冒充 / 不存在的 Claim）：拒绝且不暴露是否存在（验收标准 2）", async () => {
    const ctx = await refusedClaim();
    const raise = (requesterId: string, claimId: string) =>
      ctx.claims.raiseDispute(requesterId, claimId, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      });

    await expect(raise("r2", ctx.raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    await expect(raise("w1", ctx.raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    await expect(raise("r1", "no-such-claim")).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
  });
});

describe("质保期 Dispute 裁决（Operator 提交 refund / reject，#1337）", () => {
  /** 上限即 Job 价格（publishInput 是 10_000 分，variations 恒为空）。 */
  const AMOUNT = "80.00"; // 8_000 分：上限内的部分退款

  /** refused 的 Claim 已发起质保期 Dispute（裁决的公共起点）。 */
  async function disputedClaim() {
    const ctx = await refusedClaim();
    const dispute = await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    return { ...ctx, dispute };
  }

  it("refund：Dispute 记下 verdictKind / amountCents / submittedBy / submittedAt；Claim 状态、Assignment 状态、账本分录数都不变（验收标准 1）", async () => {
    const ctx = await disputedClaim();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const assignmentBefore = await ctx.repo.getAssignment(ctx.assignmentId);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    const updated = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );

    expect(updated.verdictKind).toBe("refund");
    expect(updated.amountCents).toBe(8_000);
    expect(updated.submittedBy).toBe("operator-1");
    expect(updated.submittedAt).toEqual(ctx.clock.now());
    // 逐条断言：裁决只留痕，Claim / Assignment / 账本都不动
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.getAssignment(ctx.assignmentId)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 存储里落的就是这条裁决
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(updated);
  });

  it("reject：amountCents 为空（不落金额），其余裁决字段照记；Claim 状态、账本分录数不变（验收标准 1）", async () => {
    const ctx = await disputedClaim();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    ctx.clock.advance(60_000);

    const updated = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "reject" },
    );

    expect(updated.verdictKind).toBe("reject");
    expect(updated.amountCents).toBeUndefined();
    expect(updated.submittedBy).toBe("operator-1");
    expect(updated.submittedAt).toEqual(ctx.clock.now());
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(updated);
  });

  it("金额恰好等于上限放行（可以顶格退）", async () => {
    const ctx = await disputedClaim();
    const updated = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "refund", amount: "100.00" },
    );
    expect(updated.amountCents).toBe(10_000);
  });

  it("金额非法（0、负数、三位小数、非数字、全角数字）一律 GuaranteeAmountError 且不带 remainingCents，Dispute 不落裁决（验收标准 3）", async () => {
    const ctx = await disputedClaim();

    for (const bad of ["0", "-1", "1.005", "abc", "", "1e3", "１００"]) {
      const caught = await ctx.claims
        .submitDisputeVerdict("operator-1", ctx.raised.id, {
          kind: "refund",
          amount: bad,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(caught).toBeInstanceOf(GuaranteeAmountError);
      // 命令层 parseGuaranteeAmount 拦下的（格式与 > 0）不带剩余额度
      expect((caught as GuaranteeAmountError).remainingCents).toBeUndefined();
    }
    // 数字 42 也不是合法输入（只认字符串），同样不带剩余额度
    const nonString = await ctx.claims
      .submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "refund",
        amount: 42,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(nonString).toBeInstanceOf(GuaranteeAmountError);
    expect((nonString as GuaranteeAmountError).remainingCents).toBeUndefined();

    // 被挡下的那次不落任何裁决
    expect(
      (await ctx.store.getDisputeByClaim(ctx.raised.id))?.submittedAt,
    ).toBeUndefined();
  });

  it("金额超过单 Job 上限 1 分（100.01 > 100.00）：走 store 累计分支，错误带剩余额度 100.00，裁决不落、Claim 与账本不动（#3320 起的单次超上限口径，#3444 保持不变）", async () => {
    const ctx = await disputedClaim();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const claimBefore = await ctx.store.get(ctx.raised.id);

    const caught = await ctx.claims
      .submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "refund",
        amount: "100.01",
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(caught).toBeInstanceOf(GuaranteeAmountError);
    // 上限 100.00 − 已占用 0 = 剩余 100.00（与路由超上限报错的金额同一来源）
    expect((caught as GuaranteeAmountError).remainingCents).toBe(10_000);
    expect(
      (await ctx.store.getDisputeByClaim(ctx.raised.id))?.submittedAt,
    ).toBeUndefined();
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("reject 带了 amount：拒绝（GuaranteeAmountError），amount_cents 不落值", async () => {
    const ctx = await disputedClaim();

    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "reject",
        amount: AMOUNT,
      }),
    ).rejects.toThrow(GuaranteeAmountError);
    // 带了 0 也一样拒
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "reject",
        amount: 0,
      }),
    ).rejects.toThrow(GuaranteeAmountError);

    const stored = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(stored?.submittedAt).toBeUndefined();
    expect(stored?.amountCents).toBeUndefined();
  });

  it("没有 Dispute 的 Claim：WarrantyDisputeVerdictStateError", async () => {
    const ctx = await refusedClaim();
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "reject",
      }),
    ).rejects.toThrow(WarrantyDisputeVerdictStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
  });

  it("已提交过再提交：WarrantyDisputeVerdictStateError，原记录不变（验收标准 2）", async () => {
    const ctx = await disputedClaim();
    await ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
      kind: "reject",
    });
    const before = await ctx.store.getDisputeByClaim(ctx.raised.id);

    await expect(
      ctx.claims.submitDisputeVerdict("operator-2", ctx.raised.id, {
        kind: "refund",
        amount: AMOUNT,
      }),
    ).rejects.toThrow(WarrantyDisputeVerdictStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(before);
  });

  it("已结案（resolvedAt 已设）再提交：WarrantyDisputeVerdictStateError，原记录不变（验收标准 2）", async () => {
    const ctx = await refusedClaim();
    const resolvedAt = new Date(ctx.clock.now().getTime() + 86_400_000);
    // 结案 = 财务确认（下一张票才接）：这里直接经存储造一条已结案的
    await ctx.store.insertDispute({
      claimId: ctx.raised.id,
      assignmentId: ctx.assignmentId,
      jobId: ctx.raised.jobId,
      raisedBy: "r1",
      raisedAt: ctx.clock.now(),
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photoRefs: [],
      resolvedAt,
    });
    const before = await ctx.store.getDisputeByClaim(ctx.raised.id);

    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "reject",
      }),
    ).rejects.toThrow(WarrantyDisputeVerdictStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(before);
  });

  it("不存在的 Claim：WarrantyClaimAccessError（不暴露是否存在）", async () => {
    const ctx = await disputedClaim();
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", "no-such-claim", {
        kind: "reject",
      }),
    ).rejects.toThrow(WarrantyClaimAccessError);
    // 存在的 Claim 上裁决照常，互不影响
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "reject",
      }),
    ).resolves.toMatchObject({ verdictKind: "reject" });
  });

  it.each(nonStrings)(
    "claimId 非字符串（$label）：按 not found 拒（WarrantyClaimAccessError）",
    async ({ value }) => {
      const ctx = await disputedClaim();
      await expect(
        ctx.claims.submitDisputeVerdict("operator-1", value as never, {
          kind: "reject",
        }),
      ).rejects.toThrow(WarrantyClaimAccessError);
      // 被拒的那次不碰已有的 Dispute
      expect(
        (await ctx.store.getDisputeByClaim(ctx.raised.id))?.submittedAt,
      ).toBeUndefined();
    },
  );

  it("refund 上限含已批准的 Variation（Worker 到手价，ADR 0004）：120.00 放行、120.01 被拒", async () => {
    // 夹具的 variations 恒为空：这里让 getAssignment 多带一条已批准
    // 20.00 的 Variation，上限变成 100.00 + 20.00 = 120.00。只按 Job
    // 价格算上限时 120.00 会被拒。
    const ctx = await disputedClaim();
    const original = ctx.repo.getAssignment.bind(ctx.repo);
    ctx.repo.getAssignment = async (id: string) => {
      const assignment = await original(id);
      return assignment === undefined
        ? undefined
        : {
            ...assignment,
            variations: [
              ...assignment.variations,
              {
                amount: assertCents(2_000),
                status: "approved",
                note: { text: "Extra pipe", lang: "en" },
                proposedAt: new Date(0),
              },
            ],
          };
    };
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "refund",
        amount: "120.01",
      }),
    ).rejects.toThrow(GuaranteeAmountError);
    await expect(
      ctx.claims.submitDisputeVerdict("operator-1", ctx.raised.id, {
        kind: "refund",
        amount: "120.00",
      }),
    ).resolves.toMatchObject({ verdictKind: "refund", amountCents: 12_000 });
  });
});

describe("质保期 Dispute 财务确认（驳回 / 退款裁决结案，四眼原则，#1337 拆 4c-1 / 4c-2a）", () => {
  /** refused 的 Claim 已发起质保期 Dispute 且被 operator-1 提交了 reject 裁决。 */
  async function rejectedVerdictCtx() {
    const ctx = await refusedClaim();
    await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    const submitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "reject" },
    );
    return { ...ctx, submitted };
  }

  /** refused 的 Claim 已发起质保期 Dispute（还没提交裁决）。 */
  async function openDisputeCtx() {
    const ctx = await refusedClaim();
    await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    return ctx;
  }

  /** 已提交裁决的提交时刻（confirm 的 expectedSubmittedAt 参数，#3185 2/2）。 */
  function verdictSubmittedAt(dispute: WarrantyDispute): Date {
    if (dispute.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    return dispute.submittedAt;
  }

  it("另一位 Operator 确认驳回裁决：只写 confirmedBy / resolvedAt；Claim 状态、Assignment 状态、账本分录、Recovery 事件都不变（验收标准 1）", async () => {
    const ctx = await rejectedVerdictCtx();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const assignmentBefore = await ctx.repo.getAssignment(ctx.assignmentId);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    const confirmed = await ctx.claims.confirmDisputeVerdict(
      "operator-2",
      ctx.raised.id,
      verdictSubmittedAt(ctx.submitted),
    );

    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-2");
    expect(confirmed.resolvedAt).toEqual(ctx.clock.now());
    // 逐条断言：确认只留痕，Claim / Assignment / 账本 / Recovery 都不动
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.getAssignment(ctx.assignmentId)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([]);
    // 存储里落的就是这条确认（dispute_loss_events 是 Job Dispute 的表，
    // 质保期 Dispute 的确认没有写入它的路径，命令层另有行数断言）
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(confirmed);
  });

  it("驳回结案后 assignRepair 不再被这张 Dispute 拦下（验收标准 1，#432 决定 4）", async () => {
    const ctx = await rejectedVerdictCtx();
    await seedAssignee(ctx);
    // 对照：结案前未结案的 Dispute 拦住另派——确认没把 resolvedAt 写上
    // 时这条用例会在这里先红。
    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", "80.00"),
    ).rejects.toThrow(WarrantyClaimStateError);

    await ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted));

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      "80.00",
    );
    expect(reassigned.status).toBe("reassigned");
    // 另派不改 Dispute：仍是结案状态
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.resolvedAt).not.toBeUndefined();
  });

  it("还没提交裁决的 Dispute 确认被拒（WarrantyDisputeConfirmStateError），Dispute 与账本都不动（验收标准 1）", async () => {
    const ctx = await openDisputeCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, ctx.clock.now()),
    ).rejects.toThrow(WarrantyDisputeConfirmStateError);
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.submittedAt).toBeUndefined();
    expect(dispute?.confirmedBy).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("已结案（财务已确认过）的再确认被拒，原记录不变（验收标准 1）", async () => {
    const ctx = await rejectedVerdictCtx();
    const confirmed = await ctx.claims.confirmDisputeVerdict(
      "operator-2",
      ctx.raised.id,
      verdictSubmittedAt(ctx.submitted),
    );

    await expect(
      ctx.claims.confirmDisputeVerdict(
        "operator-3",
        ctx.raised.id,
        verdictSubmittedAt(ctx.submitted),
      ),
    ).rejects.toThrow(WarrantyDisputeConfirmStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(confirmed);
  });

  // ---- 财务驳回（#3122 1/3）：清裁决四列回待提交，可重新提交 ----

  it("财务按读到的提交驳回：清 verdictKind / amountCents / submittedBy / submittedAt 四列回待提交；Claim、Assignment、账本都不变（验收标准 1）", async () => {
    const ctx = await rejectedVerdictCtx();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const assignmentBefore = await ctx.repo.getAssignment(ctx.assignmentId);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");
    const rejectedAtExpected = ctx.clock.now();

    const rejected = await ctx.claims.rejectDisputeVerdict(
      "operator-2",
      ctx.raised.id,
      readAt,
    );

    // 逐条断言：只清裁决四列，其余字段（含发起人 / 说明 / 照片）不变
    expect(rejected.verdictKind).toBeUndefined();
    expect(rejected.amountCents).toBeUndefined();
    expect(rejected.submittedBy).toBeUndefined();
    expect(rejected.submittedAt).toBeUndefined();
    expect(rejected.confirmedBy).toBeUndefined();
    expect(rejected.resolvedAt).toBeUndefined();
    expect(rejected.raisedBy).toBe(ctx.submitted.raisedBy);
    expect(rejected.statement).toEqual(ctx.submitted.statement);
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.getAssignment(ctx.assignmentId)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([]);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(rejected);
    // 被清掉的裁决留了痕（#3242）：被驳回的那次提交原样照抄，驳回时刻
    // 是门面调 store 时的假时钟时刻
    const rejections = await ctx.store.allDisputeVerdictRejections();
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toEqual({
      disputeId: rejected.id,
      claimId: ctx.raised.id,
      verdictKind: "reject",
      submittedBy: "operator-1",
      submittedAt: readAt,
      rejectedBy: "operator-2",
      rejectedAt: rejectedAtExpected,
    });
  });

  it("驳回后原提交人重新提交、另一名财务确认结案：全链路走通（验收标准 1，GLOSSARY「Dispute」）", async () => {
    const ctx = await rejectedVerdictCtx();
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");
    await ctx.claims.rejectDisputeVerdict("operator-2", ctx.raised.id, readAt);

    // 驳回后回待提交：原提交人重新提交
    const resubmitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "reject" },
    );
    expect(resubmitted.submittedBy).toBe("operator-1");
    expect(resubmitted.resolvedAt).toBeUndefined();
    // 另一名财务确认结案（四眼原则：确认人 ≠ 提交人）
    const confirmed = await ctx.claims.confirmDisputeVerdict(
      "operator-3",
      ctx.raised.id,
      verdictSubmittedAt(resubmitted),
    );
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-3");
    expect(confirmed.resolvedAt).toEqual(ctx.clock.now());
  });

  it("读到的提交已被驳回并重新提交（expectedSubmittedAt 对不上）：旧请求确认被拒，新裁决保留、Claim 状态与账本不变（验收标准 1，防 ABA，#3185 2/2）", async () => {
    const ctx = await rejectedVerdictCtx();
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");
    await ctx.claims.rejectDisputeVerdict("operator-2", ctx.raised.id, readAt);
    // 重新提交发生在之后：推进时钟，让新裁决的提交时刻与读到的不同
    ctx.clock.advance(60_000);
    const resubmitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "refund", amount: "80.00" },
    );
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    // 拿着驳回前那次提交的时刻再来确认：挡下，不结案、不写账
    await expect(
      ctx.claims.confirmDisputeVerdict("operator-3", ctx.raised.id, readAt),
    ).rejects.toThrow(WarrantyDisputeConfirmStateError);
    // 新裁决保留：仍待确认、金额是重提后的新值
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(
      resubmitted,
    );
    // Claim 状态不变（refund 确认会把它结成 guaranteed，这里必须还是
    // refused，且整条记录逐字段不动）
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    // 账本条数不变（refund 结案会写 Guarantee 两条账）
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("提交人本人驳回被拒（DisputeSelfConfirmationError），裁决四列保留（验收标准 1，#1512 / #1608）", async () => {
    const ctx = await rejectedVerdictCtx();
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");

    await expect(
      ctx.claims.rejectDisputeVerdict("operator-1", ctx.raised.id, readAt),
    ).rejects.toThrow(DisputeSelfConfirmationError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(
      ctx.submitted,
    );
  });

  it("已结案的裁决驳回被拒（WarrantyDisputeRejectStateError），结案记录不变（验收标准 1）", async () => {
    const ctx = await rejectedVerdictCtx();
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");
    await ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted));
    const resolved = await ctx.store.getDisputeByClaim(ctx.raised.id);

    await expect(
      ctx.claims.rejectDisputeVerdict("operator-3", ctx.raised.id, readAt),
    ).rejects.toThrow(WarrantyDisputeRejectStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(resolved);
  });

  it("还没提交裁决的 Dispute 驳回被拒（WarrantyDisputeRejectStateError），Dispute 不变（验收标准 1）", async () => {
    const ctx = await openDisputeCtx();

    await expect(
      ctx.claims.rejectDisputeVerdict(
        "operator-2",
        ctx.raised.id,
        ctx.clock.now(),
      ),
    ).rejects.toThrow(WarrantyDisputeRejectStateError);
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.submittedAt).toBeUndefined();
    expect(dispute?.verdictKind).toBeUndefined();
  });

  it("读到的提交已被驳回并重新提交（expectedSubmittedAt 对不上）：旧请求驳回被拒，新裁决保留（验收标准 1，防 ABA）", async () => {
    const ctx = await rejectedVerdictCtx();
    const readAt = ctx.submitted.submittedAt;
    if (readAt === undefined) throw new Error("setup: verdict not submitted");
    await ctx.claims.rejectDisputeVerdict("operator-2", ctx.raised.id, readAt);
    // 重新提交发生在之后：推进时钟，让新裁决的提交时刻与读到的不同
    ctx.clock.advance(60_000);
    const resubmitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "refund", amount: "80.00" },
    );

    // 拿着驳回前那次提交的时刻再来驳回：挡下，不写
    await expect(
      ctx.claims.rejectDisputeVerdict("operator-3", ctx.raised.id, readAt),
    ).rejects.toThrow(WarrantyDisputeRejectStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(
      resubmitted,
    );
    // 按重新提交后的时刻驳回照常命中
    const resubmittedAt = resubmitted.submittedAt;
    if (resubmittedAt === undefined) {
      throw new Error("重新提交后 submittedAt 应存在");
    }
    const rejected = await ctx.claims.rejectDisputeVerdict(
      "operator-3",
      ctx.raised.id,
      resubmittedAt,
    );
    expect(rejected.submittedAt).toBeUndefined();
  });

  /** refused 的 Claim 已发起质保期 Dispute 且被 operator-1 提交了 refund 裁决（80.00 = 8_000 分）。 */
  async function refundVerdictCtx() {
    const ctx = await openDisputeCtx();
    const submitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      ctx.raised.id,
      { kind: "refund", amount: "80.00" },
    );
    return { ...ctx, submitted };
  }

  it("财务确认 refund 裁决：Claim 变 guaranteed，同一写入写 Guarantee 两条账与一条 Recovery 事件，Dispute 记下确认（验收标准 1）", async () => {
    const ctx = await refundVerdictCtx();
    const ledgerBefore = (await ctx.repo.listLedgerEntries()).length;
    ctx.clock.advance(60_000);
    const at = ctx.clock.now();

    const confirmed = await ctx.claims.confirmDisputeVerdict(
      "operator-2",
      ctx.raised.id,
      verdictSubmittedAt(ctx.submitted),
    );

    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-2");
    expect(confirmed.resolvedAt).toEqual(at);
    // Claim 结成 guaranteed；refused 已有的 respondedAt 不被覆盖
    const claim = await ctx.store.get(ctx.raised.id);
    expect(claim?.status).toBe("guaranteed");
    expect(claim?.respondedAt).toEqual(NOW);
    // 确认路径不写 guaranteedBy（R5-19）：操作人留在 Dispute 的 confirmedBy
    expect(claim?.guaranteedBy).toBeUndefined();
    // 两条账逐条：金额 = 提交裁决时的 amountCents（8_000 分），不是
    // 确认时重新解析的值
    const entries = await ctx.repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [payout, recovery] = entries.slice(-2);
    expect(payout).toMatchObject({
      at,
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
    expect(payout.memo).toContain(ctx.raised.id);
    // memo 不带运营 id（R5-19）：确认路径的操作人已在 dispute.confirmedBy
    expect(payout.memo).toBe(
      `Guarantee payout for warranty claim ${ctx.raised.id}`,
    );
    expect(recovery).toMatchObject({
      at,
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
    expect(recovery.memo).toContain(ctx.raised.id);
    // 恰好一条 Recovery 事件：cause = 确认前的状态 refused，记在原 Worker 头上
    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: ctx.raised.id,
        workerId: "w1",
        cause: "refused",
        source: "guarantee",
        at,
      },
    ]);
    expect(await ctx.store.recoveryEventsForWorker("w2")).toEqual([]);
  });

  it("提交 refund 超过该 Job 剩余额度（已扣除已出资返修费）：提交时抛 GuaranteeAmountError，Dispute 不落裁决、账本不变；恰等于剩余额度可提交（WAR-015 验收标准 1）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // 复现 WAR-015：同一 Job 的第一张 Claim 另派返修费 30.00，Requester
    // 确认后平台出资（GUARANTEE → PAYABLE 30.00）；上限 10_000 = Job 价格
    //（100.00），剩 70.00
    await ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", "30.00");
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    await ctx.claims.confirm("r1", ctx.raised.id);
    // closed 不算未结：同一 Assignment 可以再开第二张
    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);
    await ctx.claims.raiseDispute("r1", second.id, {
      statement: { text: "Refused again.", lang: "en" },
      photos: [],
    });
    const ledgerAfterRepair = await ctx.repo.listLedgerEntries();
    const disputeBefore = await ctx.store.getDisputeByClaim(second.id);

    // 30.00 已出资 + 70.01 > 100.00：提交时就抛错（不再等财务确认才 409），
    // 剩余额度随错误带出（#3320）：100.00 − 已出资 30.00 = 70.00
    const caught = await ctx.claims
      .submitDisputeVerdict("operator-1", second.id, {
        kind: "refund",
        amount: "70.01",
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(GuaranteeAmountError);
    expect((caught as GuaranteeAmountError).remainingCents).toBe(7_000);
    // 提交被挡下：Dispute 没有裁决留下，账本只有出资那两条
    expect(await ctx.store.getDisputeByClaim(second.id)).toEqual(disputeBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterRepair);

    // 恰等于剩余额度（100.00 − 30.00 = 70.00）可提交
    const submitted = await ctx.claims.submitDisputeVerdict(
      "operator-1",
      second.id,
      { kind: "refund", amount: "70.00" },
    );
    expect(submitted.amountCents).toBe(7_000);
    expect(submitted.verdictKind).toBe("refund");
  });

  it("提交与确认之间同一 Job 又出现出资：确认时超剩余额度抛 GuaranteeAmountError，Dispute 不结案（WAR-015：提交时预判不取代确认时的累计检查）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    await ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", "30.00");
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    await ctx.claims.confirm("r1", ctx.raised.id);
    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);
    await ctx.claims.raiseDispute("r1", second.id, {
      statement: { text: "Refused again.", lang: "en" },
      photos: [],
    });
    // 提交时 30.00 已出资 + 40.00 ≤ 100.00，放行
    await ctx.claims.submitDisputeVerdict("operator-1", second.id, {
      kind: "refund",
      amount: "40.00",
    });
    // 提交与确认之间同 Job 又出资 40.00（并发下另一张 Claim 确认返修
    // 落的账；这里直接落同形状的出资分录）
    await ctx.repo.appendLedgerEntries([
      {
        at: ctx.clock.now(),
        from: "GUARANTEE",
        to: "PAYABLE:w2",
        amount: 4_000,
        jobId: second.jobId,
        memo: "Concurrent platform-funded repair",
      },
    ]);
    const ledgerWithConcurrent = await ctx.repo.listLedgerEntries();
    const disputeBefore = await ctx.store.getDisputeByClaim(second.id);
    const secondSubmittedAt = disputeBefore?.submittedAt;
    if (secondSubmittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", second.id, secondSubmittedAt),
    ).rejects.toThrow(GuaranteeAmountError);
    // 剩余额度带在错误上（#3186）：上限 100.00 − 已赔 / 已出资 70.00
    //（返修确认出资 30.00 + 并发出资 40.00；该返修已确认、不占进行中
    // 返修费）= 30.00，页面据此提示「按 30.00 重新提交」。
    const overCap: GuaranteeAmountError | undefined = await ctx.claims
      .confirmDisputeVerdict("operator-2", second.id, secondSubmittedAt)
      .then(
        () => undefined,
        (error: unknown) =>
          error instanceof GuaranteeAmountError ? error : undefined,
      );
    expect(overCap?.remainingCents).toBe(3_000);
    // Dispute 不结案，账本不再新增
    expect(await ctx.store.getDisputeByClaim(second.id)).toEqual(disputeBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerWithConcurrent);
  });

  it("提交与确认之间同一 Job 另一张 Claim 派出进行中返修：确认被拒，remainingCents 扣掉进行中返修占用（WAR-015，#3186）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // second 在 first 另派之前先开好并拒绝（reassigned 挡住再发起，#1685）
    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);
    await ctx.claims.raiseDispute("r1", second.id, {
      statement: { text: "Refused again.", lang: "en" },
      photos: [],
    });
    await ctx.claims.submitDisputeVerdict("operator-1", second.id, {
      kind: "refund",
      amount: "40.00",
    });
    // first 派返修 70.00（未确认、不记账，只占额度）：上限 100.00 − 占用
    // 70.00 = 剩余 30.00 < 40.00
    await ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", "70.00");
    const submittedAt = (await ctx.store.getDisputeByClaim(second.id))
      ?.submittedAt;
    if (submittedAt === undefined) throw new Error("setup: verdict not submitted");

    const overCap = await ctx.claims
      .confirmDisputeVerdict("operator-2", second.id, submittedAt)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(overCap).toBeInstanceOf(GuaranteeAmountError);
    expect((overCap as GuaranteeAmountError).remainingCents).toBe(3_000);
  });

  it("Claim 已被直接赔付（guaranteed）后再确认同一 Claim 的 refund 裁决：WarrantyClaimStateError，Dispute 不结案、账本不变（验收标准 2）", async () => {
    const ctx = await refundVerdictCtx();
    // 裁决不改 Claim 状态，确认之前 Operator 仍能按 guarantee 直接赔付：
    // Claim 变 guaranteed，退款确认的前置状态没了（门面快速检查拦下）
    await ctx.claims.guarantee("operator-3", ctx.raised.id, "80.00");
    const ledgerAfterPayout = await ctx.repo.listLedgerEntries();
    const disputeBefore = await ctx.store.getDisputeByClaim(ctx.raised.id);

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted)),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(
      disputeBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterPayout);
  });

  it("timedOut 的 Claim 确认 refund 裁决：Recovery 事件 cause 是 timedOut，closedAt 保留超时时刻（#2083 代理验收）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();
    expect((await ctx.store.get(raised.id))?.status).toBe("timedOut");
    await ctx.claims.raiseDispute("r1", raised.id, {
      statement: { text: "No one came.", lang: "en" },
      photos: [],
    });
    const submitted = await ctx.claims.submitDisputeVerdict("operator-1", raised.id, {
      kind: "refund",
      amount: "80.00",
    });
    ctx.clock.advance(60_000);
    const at = ctx.clock.now();

    await ctx.claims.confirmDisputeVerdict(
      "operator-2",
      raised.id,
      verdictSubmittedAt(submitted),
    );

    const claim = await ctx.store.get(raised.id);
    expect(claim?.status).toBe("guaranteed");
    expect(claim?.closedAt).toEqual(TIMEOUT_DUE);
    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: raised.id,
        workerId: "w1",
        cause: "timedOut",
        source: "guarantee",
        at,
      },
    ]);
  });

  it("refund 裁决缺金额（amountCents 为空，正常提交路径不会出现）：fail-closed 抛 WarrantyDisputeConfirmStateError，Dispute 不结案、账本不变（#2083 代理验收）", async () => {
    const ctx = await openDisputeCtx();
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    // 绕过门面直接写一条没有金额的 refund 裁决
    await ctx.store.submitDisputeVerdict(dispute!.id, {
      kind: "refund",
      submittedBy: "operator-1",
      submittedAt: NOW,
    });
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, NOW),
    ).rejects.toThrow(WarrantyDisputeConfirmStateError);
    expect(
      (await ctx.store.getDisputeByClaim(ctx.raised.id))?.resolvedAt,
    ).toBeUndefined();
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("refund 确认写账失败：Dispute 与 Claim 都还原，账本与 Recovery 事件不留（写法照 guarantee 的写账失败用例）", async () => {
    const ctx = await refundVerdictCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.repo.failNextLedgerAppend();

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted)),
    ).rejects.toThrow(/ledger append failed/);

    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.confirmedBy).toBeUndefined();
    expect(dispute?.resolvedAt).toBeUndefined();
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([]);
  });

  it("同一 Operator 确认自己提交的裁决：抛 DisputeSelfConfirmationError，账本不动；另一位 Operator 确认放行（验收标准 2）", async () => {
    const ctx = await rejectedVerdictCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.confirmDisputeVerdict(
        "operator-1",
        ctx.raised.id,
        verdictSubmittedAt(ctx.submitted),
      ),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.store.getDisputeByClaim(ctx.raised.id)).toEqual(
      ctx.submitted,
    );

    // 提交人之外的另一位照常确认（权限分档在命令层测）
    const confirmed = await ctx.claims.confirmDisputeVerdict(
      "operator-2",
      ctx.raised.id,
      verdictSubmittedAt(ctx.submitted),
    );
    expect(confirmed.confirmedBy).toBe("operator-2");
  });

  it("提交人不明的裁决（submittedAt 已设、submittedBy 为空）确认抛 DisputeSelfConfirmationError（fail-closed，验收标准 2）", async () => {
    const ctx = await refusedClaim();
    // 防御非法状态：正常路径 submitDisputeVerdict 一定写提交人，「有提交
    // 时刻、没有提交人」只能走 store 直接落库造出来。
    await ctx.store.insertDispute({
      claimId: ctx.raised.id,
      assignmentId: ctx.assignmentId,
      jobId: ctx.raised.jobId,
      raisedBy: "r1",
      raisedAt: ctx.clock.now(),
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photoRefs: [],
      submittedAt: ctx.clock.now(),
    });
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, ctx.clock.now()),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 被拒后 Dispute 不变：仍有提交时刻、确认留痕没落
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    if (dispute === undefined) throw new Error("dispute missing");
    expect(dispute.submittedAt).not.toBeUndefined();
    expect(dispute.confirmedBy).toBeUndefined();
    expect(dispute.resolvedAt).toBeUndefined();
  });

  /**
   * 门面快速检查之后、条件写入之前记录被并发改动（#2051 验收补充）：
   * 包一层 store，让 confirmDispute 返回 undefined（条件写入没命中），
   * 第一次读给快速检查用的原记录，之后的重读给 afterRead 改过的记录。
   */
  function racedClaims(
    ctx: Awaited<ReturnType<typeof rejectedVerdictCtx>>,
    afterRead: (dispute: WarrantyDispute) => WarrantyDispute,
  ) {
    let reads = 0;
    const store = new Proxy(ctx.store, {
      get(target, prop, receiver) {
        if (prop === "confirmDispute") return async () => undefined;
        if (prop === "getDisputeByClaim") {
          return async (claimId: string) => {
            const dispute = await target.getDisputeByClaim(claimId);
            reads += 1;
            return reads === 1 || dispute === undefined
              ? dispute
              : afterRead(dispute);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return createWarrantyClaims({
      clock: ctx.clock,
      repo: ctx.repo,
      store,
      photos: ctx.photos,
    });
  }

  it("条件写入没命中后重读：提交人已变成确认人本人时抛 DisputeSelfConfirmationError（四眼由存储层兜底，#2051 验收补充）", async () => {
    const ctx = await rejectedVerdictCtx();
    const claims = racedClaims(ctx, (dispute) => ({
      ...dispute,
      submittedBy: "operator-2",
    }));

    await expect(
      claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted)),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
  });

  it("条件写入没命中后重读：别人已并发结案时抛 WarrantyDisputeConfirmStateError，不误报四眼（#2051 验收补充）", async () => {
    const ctx = await rejectedVerdictCtx();
    const claims = racedClaims(ctx, (dispute) => ({
      ...dispute,
      confirmedBy: "operator-3",
      resolvedAt: ctx.clock.now(),
    }));

    await expect(
      claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted)),
    ).rejects.toBeInstanceOf(WarrantyDisputeConfirmStateError);
  });

  it("不存在的 Claim：WarrantyClaimAccessError（不暴露是否存在）", async () => {
    const ctx = await rejectedVerdictCtx();
    await expect(
      ctx.claims.confirmDisputeVerdict(
        "operator-2",
        "no-such-claim",
        verdictSubmittedAt(ctx.submitted),
      ),
    ).rejects.toThrow(WarrantyClaimAccessError);
    // 存在的 Claim 上确认照常，互不影响
    await expect(
      ctx.claims.confirmDisputeVerdict("operator-2", ctx.raised.id, verdictSubmittedAt(ctx.submitted)),
    ).resolves.toMatchObject({ confirmedBy: "operator-2" });
  });

  /**
   * 数 store.confirmDispute 调用次数（#2104 验收补充）：四眼的快速检查
   * 应拦在存储层之前，自确认时条件写入根本不该被发起。写法照上面
   * racedClaims 的 Proxy 包装，confirmDispute 照常透传、只记次数。
   */
  function countConfirmDispute(
    ctx: Awaited<ReturnType<typeof rejectedVerdictCtx>>,
  ) {
    let calls = 0;
    const store = new Proxy(ctx.store, {
      get(target, prop, receiver) {
        if (prop === "confirmDispute") {
          return async (...args: Parameters<typeof target.confirmDispute>) => {
            calls += 1;
            return target.confirmDispute(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return {
      claims: createWarrantyClaims({
        clock: ctx.clock,
        repo: ctx.repo,
        store,
        photos: ctx.photos,
      }),
      calls: () => calls,
    };
  }

  it("自确认快速检查：提交人自己确认 refund 裁决抛 DisputeSelfConfirmationError，根本不调用 store.confirmDispute（#2104 验收补充）", async () => {
    const ctx = await refundVerdictCtx();
    const { claims, calls } = countConfirmDispute(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      claims.confirmDisputeVerdict(
        "operator-1",
        ctx.raised.id,
        verdictSubmittedAt(ctx.submitted),
      ),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    // 快速检查拦在存储层之前：去掉快速检查这条会红——存储层四眼只拒
    // 绝写入、不拦调用，confirmDispute 会被调一次再靠重读兜底
    expect(calls()).toBe(0);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 被拒后 Dispute 不结案、Claim 状态不变
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.confirmedBy).toBeUndefined();
    expect(dispute?.resolvedAt).toBeUndefined();
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
  });

  it("自确认快速检查：提交人自己确认 reject 裁决同样抛 DisputeSelfConfirmationError，根本不调用 store.confirmDispute（#2104 验收补充）", async () => {
    const ctx = await rejectedVerdictCtx();
    const { claims, calls } = countConfirmDispute(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      claims.confirmDisputeVerdict(
        "operator-1",
        ctx.raised.id,
        verdictSubmittedAt(ctx.submitted),
      ),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    expect(calls()).toBe(0);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 被拒后 Dispute 不结案（仍有提交时刻）、Claim 状态不变
    const dispute = await ctx.store.getDisputeByClaim(ctx.raised.id);
    expect(dispute?.submittedAt).not.toBeUndefined();
    expect(dispute?.confirmedBy).toBeUndefined();
    expect(dispute?.resolvedAt).toBeUndefined();
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
  });
});

describe("Guarantee 退款（Operator 处理 refused / timedOut，#331）", () => {
  /** publishInput 的价格是 10_000 分（NZ$100）：上限即 workerPayableOnAcceptance。 */
  const CAP = 10_000;
  const AMOUNT = "80.00"; // 8_000 分
  const AMOUNT_CENTS = 8_000;

  /** 已 accepted 的 ctx 再提出并拒绝一张 Claim（#331 的公共起点）。 */
  async function refusedClaim() {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    return { ...ctx, raised };
  }

  /** 记账前后余额差：只看 guarantee 引起的变动，不锁发布 / 验收的账。 */
  async function balancesOf(ctx: { repo: InMemoryRepository }) {
    return balances(await ctx.repo.listLedgerEntries());
  }

  it("refused 的 Claim：赔付后状态 guaranteed，两条账（Requester 收款、Worker 产生 Recovery），不再出现在 listPending", async () => {
    const ctx = await refusedClaim();
    const before = await balancesOf(ctx);
    const ledgerBefore = (await ctx.repo.listLedgerEntries()).length;

    ctx.clock.advance(120_000);
    const guaranteed = await ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT);

    expect(guaranteed.status).toBe("guaranteed");
    // 不更新 respondedAt / closedAt（timedOut 的超时时刻、refused 的回应
    // 时刻都不能被覆盖）；赔付时刻由账本条目的 at 记录。
    expect(guaranteed.respondedAt).toEqual(NOW);
    expect(guaranteed.closedAt).toBeUndefined();

    const after = await balancesOf(ctx);
    expect(after.get("REQUESTER:r1")).toBe(
      (before.get("REQUESTER:r1") ?? 0) + AMOUNT_CENTS,
    );
    expect(after.get("RECOVERY:w1")).toBe(
      (before.get("RECOVERY:w1") ?? 0) - AMOUNT_CENTS,
    );
    expect(after.get("GUARANTEE")).toBe(before.get("GUARANTEE") ?? 0);
    // ADR 0004 边界 3：Guarantee 平台出资，不碰 Worker 未结的 PAYABLE。
    expect(after.get("PAYABLE:w1")).toBe(before.get("PAYABLE:w1"));

    const entries = await ctx.repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [payout, recovery] = entries.slice(-2);
    expect(payout).toMatchObject({
      at: ctx.clock.now(),
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: AMOUNT_CENTS,
      jobId: ctx.raised.jobId,
    });
    expect(payout.memo).toContain(ctx.raised.id);
    // memo 不带运营 id（R5-19），恰好是新格式；操作人改存 guaranteedBy
    expect(payout.memo).toBe(
      `Guarantee payout for warranty claim ${ctx.raised.id}`,
    );
    expect(guaranteed.guaranteedBy).toBe("operator-1");
    expect(recovery).toMatchObject({
      at: ctx.clock.now(),
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: AMOUNT_CENTS,
      jobId: ctx.raised.jobId,
    });
    expect(recovery.memo).toContain(ctx.raised.id);

    expect(await ctx.claims.listPending()).toEqual([]);
  });

  it("guarantee 写入的 Guarantee 分录 memo 不含运营 id，claim.guaranteedBy 是操作人（R5-19）", async () => {
    const ctx = await refusedClaim();

    const guaranteed = await ctx.claims.guarantee(
      "operator-9",
      ctx.raised.id,
      AMOUNT,
    );

    // 操作人落库在 Claim 上，不进分录 memo
    expect(guaranteed.guaranteedBy).toBe("operator-9");
    const entries = await ctx.repo.listLedgerEntries();
    const payout = entries[entries.length - 2]!;
    expect(payout.from).toBe("GUARANTEE");
    // 恰好「前缀 + claim id」：后续派发票（#3037）靠 memo 里没有
    // 「 by operator 」识别新格式分录，memo 里也不能出现 operator-9
    expect(payout.memo).toBe(
      `Guarantee payout for warranty claim ${ctx.raised.id}`,
    );
    expect(payout.memo).not.toContain("operator");
    // 经财务确认以外的信息不丢失：Recovery 分录照旧
    const recovery = entries[entries.length - 1]!;
    expect(recovery.memo).toBe(`Recovery for warranty claim ${ctx.raised.id}`);
  });

  it("timedOut 的 Claim 同样能赔付，closedAt 保留超时时刻", async () => {
    const { clock, marketplace, claims, assignmentId } = await acceptedCtx();
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();

    const guaranteed = await claims.guarantee("operator-1", raised.id, AMOUNT);
    expect(guaranteed.status).toBe("guaranteed");
    expect(guaranteed.closedAt).toEqual(TIMEOUT_DUE);
  });

  it("金额恰好等于上限（Job 价格，variations 恒为空）时放行", async () => {
    const ctx = await refusedClaim();
    const guaranteed = await ctx.claims.guarantee("operator-1", ctx.raised.id, "100.00");
    expect(guaranteed.status).toBe("guaranteed");
  });

  it("金额非法：超上限 1 分、0、负数、三位小数、非数字一律 GuaranteeAmountError，且状态与账本不变", async () => {
    const ctx = await refusedClaim();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    for (const bad of [
      "100.01", // 超上限 1 分
      "0",
      "-1",
      "1.005",
      "abc",
      "",
      "1e3",
      "１００",
    ]) {
      await expect(
        ctx.claims.guarantee("operator-1", ctx.raised.id, bad),
      ).rejects.toThrow(GuaranteeAmountError);
    }
    // 数字 42 也不是合法输入（只认字符串）
    await expect(
      ctx.claims.guarantee("operator-1", ctx.raised.id, 42),
    ).rejects.toThrow(GuaranteeAmountError);

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("状态不允许：open / accepted / repairSubmitted / closed / guaranteed 抛 WarrantyClaimStateError，不记账", async () => {
    const ctx = await acceptedCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);

    // open
    await expect(
      ctx.claims.guarantee("operator-1", raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);
    // accepted
    await ctx.claims.accept("w1", raised.id);
    await expect(
      ctx.claims.guarantee("operator-1", raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);
    // repairSubmitted
    await ctx.claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    await expect(
      ctx.claims.guarantee("operator-1", raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);
    // closed
    await ctx.claims.confirm("r1", raised.id);
    await expect(
      ctx.claims.guarantee("operator-1", raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);
    // guaranteed（先造一张：refused → guaranteed）
    const ctx2 = await refusedClaim();
    await ctx2.claims.guarantee("operator-1", ctx2.raised.id, AMOUNT);
    await expect(
      ctx2.claims.guarantee("operator-1", ctx2.raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);

    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("同一张 Claim 赔两次：第二次抛错，账本仍只有这两条", async () => {
    const ctx = await refusedClaim();
    await ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT);
    const ledgerAfterFirst = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);

    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterFirst);
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("guaranteed");
  });

  it("不存在的 Claim：WarrantyClaimAccessError（不暴露是否存在）", async () => {
    const ctx = await acceptedCtx();
    await expect(
      ctx.claims.guarantee("operator-1", "no-such-claim", AMOUNT),
    ).rejects.toThrow(WarrantyClaimAccessError);
  });

  it("写账失败（failNextLedgerAppend）：状态回滚为 refused，账本没多", async () => {
    const ctx = await refusedClaim();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.repo.failNextLedgerAppend();

    await expect(
      ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT),
    ).rejects.toThrow(/ledger append failed/);

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("写账失败在第二条（failNextLedgerAppend(1)）：第一条也没落账，状态回滚为 refused（#421）", async () => {
    const ctx = await refusedClaim();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    // 放行第一条（Guarantee 赔付），第二条（Recovery）抛错：内存实现要像
    // PG 事务一样，不留部分写入
    ctx.repo.failNextLedgerAppend(1);

    await expect(
      ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT),
    ).rejects.toThrow(/ledger append failed/);

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("同一 Job 两张 Claim：第二次超过剩余额度被拒且账本不变，剩余额度内成功（#421）", async () => {
    const ctx = await refusedClaim();
    // 第一张赔 60.00（上限 10_000 = Job 价格），同一 Job 剩余额度 40.00
    await ctx.claims.guarantee("operator-1", ctx.raised.id, "60.00");

    // guaranteed 不算未结：同一 Assignment 可以再开第二张
    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);

    // 50.00 超过剩余额度（40.00）：拒绝且不留任何写入
    const ledgerAfterFirst = await ctx.repo.listLedgerEntries();
    await expect(
      ctx.claims.guarantee("operator-1", second.id, "50.00"),
    ).rejects.toThrow(GuaranteeAmountError);
    expect((await ctx.store.get(second.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterFirst);

    // 恰好用完剩余额度：成功，该 Job 的 Guarantee 赔付合计 == 上限
    const guaranteed = await ctx.claims.guarantee("operator-1", second.id, "40.00");
    expect(guaranteed.status).toBe("guaranteed");
    expect(
      guaranteePaidForJob(await ctx.repo.listLedgerEntries(), ctx.raised.jobId),
    ).toBe(CAP);
  });

  it("赔付成功：同一写入里记一条 Recovery 事件（cause = 赔付前状态 refused、source guarantee、at = 赔付时刻），记在原 Worker 头上（#1046 验收标准 1）", async () => {
    const ctx = await refusedClaim();
    ctx.clock.advance(120_000);
    const at = ctx.clock.now();

    const guaranteed = await ctx.claims.guarantee("operator-1", ctx.raised.id, AMOUNT);
    expect(guaranteed.status).toBe("guaranteed");

    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: ctx.raised.id,
        workerId: "w1",
        cause: "refused",
        source: "guarantee",
        at,
      },
    ]);
    // 被指派的新 Worker（本例不存在返修）之外，别的 Worker 没有事件
    expect(await ctx.store.recoveryEventsForWorker("w2")).toEqual([]);
  });

  it("timedOut 的 Claim 赔付：事件 cause 是 timedOut——赔付不写时间列且 closedAt 保留超时时刻，事后读表推不出，只能写入那一刻落（#1046）", async () => {
    const { clock, marketplace, claims, store } = await setup();
    const assignmentId = await acceptOne(marketplace);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();
    const at = clock.now();

    await claims.guarantee("operator-1", raised.id, AMOUNT);

    expect(await store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: raised.id,
        workerId: "w1",
        cause: "timedOut",
        source: "guarantee",
        at,
      },
    ]);
  });

  it("赔付被拒（超上限、状态不符、写账失败）：不留任何 Recovery 事件（#1046 验收标准 1）", async () => {
    // 超上限 1 分：GuaranteeAmountError，状态与账本不动
    const overCap = await refusedClaim();
    await expect(
      overCap.claims.guarantee("operator-1", overCap.raised.id, "100.01"),
    ).rejects.toThrow(GuaranteeAmountError);
    expect(await overCap.store.recoveryEventsForWorker("w1")).toEqual([]);

    // 状态前置不满足（还在 open）：WarrantyClaimStateError
    const open = await acceptedCtx();
    const raised = await open.claims.raise("r1", open.assignmentId, DESCRIPTION);
    await expect(
      open.claims.guarantee("operator-1", raised.id, AMOUNT),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(await open.store.recoveryEventsForWorker("w1")).toEqual([]);

    // 写账失败：状态回滚，事件也不留
    const failed = await refusedClaim();
    failed.repo.failNextLedgerAppend();
    await expect(
      failed.claims.guarantee("operator-1", failed.raised.id, AMOUNT),
    ).rejects.toThrow(/ledger append failed/);
    expect(await failed.store.recoveryEventsForWorker("w1")).toEqual([]);
  });
});

describe("返修指派（财务 Operator 另派 Worker，#458）", () => {
  const FEE = "80.00"; // 8_000 分
  const FEE_CENTS = 8_000;
  const DISPUTE_STATEMENT = {
    text: "Refused but the tap still leaks.",
    lang: "en",
  } as const;

  /** 已 accepted 的 ctx 再提出并拒绝一张 Claim（#458 的公共起点）。 */
  async function refusedClaim() {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    return { ...ctx, raised };
  }

  /**
   * 被指派的另一名 Worker：core 的 setup 不建用户（w1、worker-1 都不是
   * users 行），先落一个 worker 角色的账号（写法见 repository-contract）。
   */
  async function seedAssignee(ctx: { repo: InMemoryRepository }, id = "w2") {
    return ctx.repo.createUser({
      id,
      phone: "+64211234502",
      role: "worker",
    });
  }

  it("refused 的 Claim：指派后状态 reassigned，返修单（被指派 Worker、返修费、assigned、指派人、指派时间）落库，不记账，退出 listPending", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    ctx.clock.advance(120_000);
    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      FEE,
    );

    expect(reassigned.status).toBe("reassigned");
    // 不更新时间戳（同 guarantee）：refused 的回应时刻保留，closedAt 不写
    expect(reassigned.respondedAt).toEqual(NOW);
    expect(reassigned.closedAt).toBeUndefined();

    const repair = await ctx.store.getRepairByClaim(ctx.raised.id);
    expect(repair).toEqual({
      id: expect.any(String),
      claimId: ctx.raised.id,
      jobId: ctx.raised.jobId,
      workerId: "w2",
      fee: FEE_CENTS,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: ctx.clock.now(),
    });
    // 指派只占额度、不记账（#332 决定 4A：返修费 4b 确认后才入账）
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.claims.listPending()).toEqual([]);
  });

  it("timedOut 的 Claim 同样能指派，closedAt 保留超时时刻", async () => {
    const ctx = await acceptedCtx();
    await seedAssignee(ctx);
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      raised.id,
      "w2",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    expect(reassigned.closedAt).toEqual(TIMEOUT_DUE);
  });

  it("返修费本身超过单 Job 上限 1 分（100.01 > 100.00）：走 store 累计分支，错误带剩余额度 100.00，Claim、返修单与账本都不动（#3448）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const claimBefore = await ctx.store.get(ctx.raised.id);

    // 上限即 Job 价格 100.00，core 不再提前按单 Job 上限拦截（#3448），
    // 超上限的请求交给 store 的累计超额分支拒绝
    const caught = await ctx.claims
      .assignRepair("operator-1", ctx.raised.id, "w2", "100.01")
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(caught).toBeInstanceOf(GuaranteeAmountError);
    // 上限 100.00 − 已占用 0 = 剩余 100.00（store 用 guaranteeRemaining
    // 算出，与判定同一个函数）
    expect((caught as GuaranteeAmountError).remainingCents).toBe(10_000);
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("被指派者不合法：原 Worker、不存在的账号、非 Worker 角色一律 WarrantyRepairWorkerError，状态、返修单与账本不变", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // 原 Worker 是真实存在的 worker 账号（生产里就是这样）：只有这样
    // 「原 Worker」这条校验才会被走到，而不是被「账号不存在」先挡掉。
    await ctx.repo.createUser({ id: "w1", phone: "+64211234501", role: "worker" });
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    // 存在但不是 Worker 角色
    await ctx.repo.createUser({
      id: "r9",
      phone: "+64211234503",
      role: "requester",
    });

    // 原 Worker（Claim 存的 workerId，正是拒绝返修的那位）
    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "w1", FEE),
    ).rejects.toThrow(/original worker/);
    // 账号不存在
    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "no-such-worker", FEE),
    ).rejects.toThrow(WarrantyRepairWorkerError);
    // 角色不对
    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "r9", FEE),
    ).rejects.toThrow(WarrantyRepairWorkerError);

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("被 Ban 的 Worker 不能被指派：专用子类 WarrantyRepairWorkerBannedError（#3329），Claim 状态、返修单与账本不变", async () => {
    const ctx = await refusedClaim();
    // setup 不建用户（w1、w2 都不是 users 行），banWorker 对不存在的
    // 用户抛错，先落被 Ban 的第三名 Worker。
    await ctx.repo.createUser({ id: "w3", phone: "+64211234504", role: "worker" });
    await ctx.repo.banWorker({
      workerId: "w3",
      operatorId: "operator-1",
      reason: "serious violation",
      expiresAt: null,
      at: NOW,
    });
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const assignmentBefore = await ctx.repo.getAssignment(ctx.assignmentId);

    const p = ctx.claims.assignRepair("operator-1", ctx.raised.id, "w3", FEE);
    await expect(p).rejects.toThrow(WarrantyRepairWorkerError);
    await expect(p).rejects.toThrow(/is banned/);
    // 理由不进错误信息（不给 Operator 显示 Ban 理由）
    const error = await p.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("serious violation");
    // 专用的子类（#3329）：路由按 name 映射成「被禁用」的字段提示，与
    // 其他原因（原 Worker、账号不存在、角色不对）的通用提示分开。仍是
    // WarrantyRepairWorkerError（上面的 toThrow 与既有判断都不变）。
    expect((error as Error).name).toBe("WarrantyRepairWorkerBannedError");

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    // Assignment 原样（仍是 accepted，双方不变）
    expect(await ctx.repo.getAssignment(ctx.assignmentId)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("Ban 已到期（时钟推过 expiresAt）的 Worker 照常被指派", async () => {
    const ctx = await refusedClaim();
    await ctx.repo.createUser({ id: "w3", phone: "+64211234504", role: "worker" });
    await ctx.repo.banWorker({
      workerId: "w3",
      operatorId: "operator-1",
      reason: "temporary violation",
      expiresAt: new Date(NOW.getTime() + 60_000),
      at: NOW,
    });
    ctx.clock.advance(120_000);

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w3",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.workerId).toBe(
      "w3",
    );
  });

  it("Ban 已解除（unbanWorker 之后）的 Worker 照常被指派", async () => {
    const ctx = await refusedClaim();
    await ctx.repo.createUser({ id: "w3", phone: "+64211234504", role: "worker" });
    await ctx.repo.banWorker({
      workerId: "w3",
      operatorId: "operator-1",
      reason: "temporary violation",
      expiresAt: null,
      at: NOW,
    });
    await ctx.repo.unbanWorker({
      workerId: "w3",
      operatorId: "operator-2",
      reason: "appeal upheld",
      at: new Date(NOW.getTime() + 30_000),
    });

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w3",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.workerId).toBe(
      "w3",
    );
  });

  it("被 Ban 的原 Worker 对自己 Assignment 的质保返修照常成功（不经过另派）", async () => {
    const ctx = await acceptedCtx();
    // setup 不建用户：先落 w1 的账号才能 Ban 它（Job 已 accepted，之后
    // 的 Claim 流程不再查 Ban）。
    await ctx.repo.createUser({ id: "w1", phone: "+64211234501", role: "worker" });
    await ctx.repo.banWorker({
      workerId: "w1",
      operatorId: "operator-1",
      reason: "serious violation",
      expiresAt: null,
      at: NOW,
    });

    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await ctx.claims.accept("w1", raised.id);
    await expect(ctx.claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).resolves.toMatchObject(
      { status: "repairSubmitted" },
    );
  });

  it.each(nonStrings)("被指派者是非字符串：$label 一律 WarrantyRepairWorkerError", async ({ value }) => {
    const ctx = await refusedClaim();
    await expect(
      ctx.claims.assignRepair(
        "operator-1",
        ctx.raised.id,
        value as unknown as string,
        FEE,
      ),
    ).rejects.toThrow(WarrantyRepairWorkerError);
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
  });

  it("状态不允许：open / accepted / repairSubmitted / closed / guaranteed / reassigned 抛 WarrantyClaimStateError，不落返修单", async () => {
    const ctx = await acceptedCtx();
    await seedAssignee(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);

    // open
    await expect(
      ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    // accepted
    await ctx.claims.accept("w1", raised.id);
    await expect(
      ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    // repairSubmitted
    await ctx.claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    await expect(
      ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    // closed
    await ctx.claims.confirm("r1", raised.id);
    await expect(
      ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    // guaranteed（先造一张：refused → guaranteed）
    const ctx2 = await refusedClaim();
    await ctx2.claims.guarantee("operator-1", ctx2.raised.id, "60.00");
    await expect(
      ctx2.claims.assignRepair("operator-1", ctx2.raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    // reassigned（先造一张：refused → reassigned）
    const ctx3 = await refusedClaim();
    await seedAssignee(ctx3);
    await ctx3.claims.assignRepair("operator-1", ctx3.raised.id, "w2", "60.00");
    await expect(
      ctx3.claims.assignRepair("operator-1", ctx3.raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    await expect(
      ctx3.claims.guarantee("operator-1", ctx3.raised.id, FEE),
    ).rejects.toThrow(WarrantyClaimStateError);

    // 全程没落任何新的返修单（ctx3 那张来自前置准备，不是被拒的调用）
    expect(await ctx.store.getRepairByClaim(raised.id)).toBeUndefined();
    expect((await ctx3.store.getRepairByClaim(ctx3.raised.id))?.workerId).toBe(
      "w2",
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("同一 Assignment 已有别的挡住发起的 Claim：assignRepair 返回 WarrantyClaimStateError，状态、返修单与账本都不变（#1685）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // 第一张先到 refused（不挡发起），同一 Assignment 才能再开一张 open
    const blocking = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    expect((await ctx.store.get(blocking.id))?.status).toBe("open");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("Claim 有未结案的质保期 Dispute：assignRepair 被拒，状态、返修单与账本都不变（验收标准 3，#432 决定 4）", async () => {
    const ctx = await refusedClaim();
    await ctx.claims.raiseDispute("r1", ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });
    await seedAssignee(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", FEE),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("Dispute 已结案（resolvedAt 不为空）：assignRepair 不被拦（验收标准 3）", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // 造一条已结案的 Dispute：直接走 store 落库并写上 resolvedAt
    const dispute = await ctx.store.insertDispute({
      claimId: ctx.raised.id,
      assignmentId: ctx.assignmentId,
      jobId: ctx.raised.jobId,
      raisedBy: "r1",
      raisedAt: ctx.clock.now(),
      statement: DISPUTE_STATEMENT,
      photoRefs: [],
      resolvedAt: ctx.clock.now(),
    });
    expect(dispute.resolvedAt).toBeDefined();

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "assigned",
    );
  });

  it("返修费非法：0、负数、三位小数、非数字一律 GuaranteeAmountError（core 快速拒绝，错误不带 remainingCents），且状态与返修单不变", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    for (const bad of ["0", "-1", "1.005", "abc", "", "1e3", "１００"]) {
      const caught = await ctx.claims
        .assignRepair("operator-1", ctx.raised.id, "w2", bad)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(caught).toBeInstanceOf(GuaranteeAmountError);
      // 格式错误与非正数仍在 core 快速拒绝（不进 store），错误不带
      // remainingCents（#3448）
      expect((caught as GuaranteeAmountError).remainingCents).toBeUndefined();
    }
    // 数字 42 也不是合法输入（只认字符串）
    await expect(
      ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", 42),
    ).rejects.toThrow(GuaranteeAmountError);

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it.each(nonStrings)("返修费是非字符串：$label 一律 GuaranteeAmountError（不带 remainingCents）", async ({ value }) => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    const caught = await ctx.claims
      .assignRepair("operator-1", ctx.raised.id, "w2", value)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(caught).toBeInstanceOf(GuaranteeAmountError);
    expect((caught as GuaranteeAmountError).remainingCents).toBeUndefined();
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("refused");
  });

  it("不存在的 Claim：WarrantyClaimAccessError（不暴露是否存在）", async () => {
    const ctx = await acceptedCtx();
    await seedAssignee(ctx);
    await expect(
      ctx.claims.assignRepair("operator-1", "no-such-claim", "w2", FEE),
    ).rejects.toThrow(WarrantyClaimAccessError);
  });

  it("额度互相占用：先指派返修 60.00，再对同一 Job 另一张 Claim 赔 50.00 被拒（占用计入），40.00 成功", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    // second 在 first 另派之前先开好并拒绝（reassigned 挡住再发起，#1685）
    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);
    await ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", "60.00");

    // 进行中返修单占用 60.00，剩 40.00：赔 50.00 被拒且不留任何写入
    const ledgerAfterAssign = await ctx.repo.listLedgerEntries();
    await expect(
      ctx.claims.guarantee("operator-1", second.id, "50.00"),
    ).rejects.toThrow(GuaranteeAmountError);
    expect((await ctx.store.get(second.id))?.status).toBe("refused");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterAssign);

    // 恰好用完剩余额度：成功
    const guaranteed = await ctx.claims.guarantee(
      "operator-1",
      second.id,
      "40.00",
    );
    expect(guaranteed.status).toBe("guaranteed");
  });

  it("额度互相占用（反向）：先赔 60.00，再指派返修 50.00 被拒（已赔计入），40.00 成功", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    await ctx.claims.guarantee("operator-1", ctx.raised.id, "60.00");

    const second = await ctx.claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await ctx.claims.refuse("w1", second.id);

    await expect(
      ctx.claims.assignRepair("operator-1", second.id, "w2", "50.00"),
    ).rejects.toThrow(GuaranteeAmountError);
    expect((await ctx.store.get(second.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(second.id)).toBeUndefined();

    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      second.id,
      "w2",
      "40.00",
    );
    expect(reassigned.status).toBe("reassigned");
    expect((await ctx.store.getRepairByClaim(second.id))?.fee).toBe(4_000);
  });

  it("金额恰好等于上限（Job 价格，variations 恒为空）时放行", async () => {
    const ctx = await refusedClaim();
    await seedAssignee(ctx);
    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      "100.00",
    );
    expect(reassigned.status).toBe("reassigned");
  });
});

describe("另派返修的提交与确认（#459）", () => {
  const FEE = "80.00"; // 8_000 分
  const FEE_CENTS = 8_000;

  /** 记账前后余额差：不锁发布 / 验收已产生的条目（写法同 #331 describe）。 */
  async function balancesOf(ctx: { repo: InMemoryRepository }) {
    return balances(await ctx.repo.listLedgerEntries());
  }

  it("被指派的新 Worker 提交返修：返修单 assigned → submitted（submittedAt），Claim 保持 reassigned，不记账", async () => {
    const ctx = await assignedRepairCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    ctx.clock.advance(120_000);
    const submitted = await ctx.claims.submitAssignedRepair(
      "w2",
      ctx.raised.id,
    );

    expect(submitted.status).toBe("submitted");
    expect(submitted.submittedAt).toEqual(ctx.clock.now());
    expect(submitted.workerId).toBe("w2");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toEqual(submitted);
    // Claim 仍是 reassigned，等 Requester 确认才关闭
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
    // 费用在 Requester 确认后才入账（#332 决定 3A）
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("只有返修单上的新 Worker 能提交：原 Worker、别的 Worker、没有返修单的 Claim 一律 WarrantyClaimAccessError，状态不变", async () => {
    const ctx = await assignedRepairCtx();
    // 原 Worker 与别的 Worker 都是真实存在的 worker 账号：只有这样
    // 「不是被指派者」这条校验才会被走到，而不是被别的检查先挡掉。
    await ctx.repo.createUser({
      id: "w1",
      phone: "+64211234501",
      role: "worker",
    });
    await ctx.repo.createUser({
      id: "w3",
      phone: "+64211234504",
      role: "worker",
    });

    // 原 Worker（Claim 存的 workerId，正是拒绝返修的那位）
    await expect(
      ctx.claims.submitAssignedRepair("w1", ctx.raised.id),
    ).rejects.toThrow(WarrantyClaimAccessError);
    // 别的 Worker
    await expect(
      ctx.claims.submitAssignedRepair("w3", ctx.raised.id),
    ).rejects.toThrow(WarrantyClaimAccessError);
    // 不存在的 Claim 同样 AccessError（不暴露 id 是否存在）
    await expect(
      ctx.claims.submitAssignedRepair("w2", "no-such-claim"),
    ).rejects.toThrow(WarrantyClaimAccessError);
    // Claim 还没指派返修（refused、没有返修单）
    const unassigned = await refusedClaim();
    await expect(
      unassigned.claims.submitAssignedRepair("w2", unassigned.raised.id),
    ).rejects.toThrow(WarrantyClaimAccessError);

    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.status,
    ).toBe("assigned");
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
    expect(
      (await unassigned.store.get(unassigned.raised.id))?.status,
    ).toBe("refused");
  });

  it("状态不允许：返修单已 submitted（重复提交）抛 WarrantyClaimStateError；原 Worker 走旧的 submitRepair 也被拒", async () => {
    const ctx = await assignedRepairCtx();
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);

    // 重复提交：返修单已不是 assigned
    await expect(
      ctx.claims.submitAssignedRepair("w2", ctx.raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    // 旧的 submitRepair 只认原 Worker + accepted，reassigned 一律拒
    await expect(
      ctx.claims.submitRepair("w1", ctx.raised.id, { photos: [PNG_BYTES] }),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.status,
    ).toBe("submitted");
  });

  /** 已另派且新 Worker 已提交返修（确认用例的公共起点）。 */
  async function submittedRepairCtx(fee = FEE) {
    const ctx = await assignedRepairCtx(fee);
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    return ctx;
  }

  it("Requester 确认另派返修：Claim 变 closed（closedAt = 确认时刻）、返修单变 completed，同一事务里两条账（新 Worker 应付、原 Worker Recovery）", async () => {
    const ctx = await assignedRepairCtx();
    const before = await balancesOf(ctx);
    const ledgerBefore = (await ctx.repo.listLedgerEntries()).length;

    ctx.clock.advance(240_000);
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    ctx.clock.advance(60_000);
    const closed = await ctx.claims.confirm("r1", ctx.raised.id);

    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(ctx.clock.now());
    // 返修单同一次写入里变 completed，completedAt 与 Claim 关闭同时刻
    const repair = await ctx.store.getRepairByClaim(ctx.raised.id);
    expect(repair?.status).toBe("completed");
    expect(repair?.completedAt).toEqual(closed.closedAt);

    const after = await balancesOf(ctx);
    expect(after.get("PAYABLE:w2")).toBe(
      (before.get("PAYABLE:w2") ?? 0) + FEE_CENTS,
    );
    expect(after.get("RECOVERY:w1")).toBe(
      (before.get("RECOVERY:w1") ?? 0) - FEE_CENTS,
    );
    // GUARANTEE 一出一进净 0（#332 决定 3A）
    expect(after.get("GUARANTEE")).toBe(before.get("GUARANTEE") ?? 0);

    const entries = await ctx.repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    const [paid, recovery] = entries.slice(-2);
    expect(paid).toMatchObject({
      at: ctx.clock.now(),
      from: "GUARANTEE",
      to: "PAYABLE:w2",
      amount: FEE_CENTS,
      jobId: ctx.raised.jobId,
    });
    expect(paid.memo).toContain(ctx.raised.id);
    expect(recovery).toMatchObject({
      at: ctx.clock.now(),
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: FEE_CENTS,
      jobId: ctx.raised.jobId,
    });
    expect(recovery.memo).toContain(ctx.raised.id);
  });

  it("timedOut → reassigned → closed：closedAt 是确认时刻（decided 评论 A：状态变 closed 时 closedAt 表示这次关闭）", async () => {
    const { clock, marketplace, claims, store, repo } = await setup();
    const assignmentId = await acceptOne(marketplace);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();
    expect((await store.get(raised.id))?.closedAt).toEqual(TIMEOUT_DUE);

    await repo.createUser({
      id: "w2",
      phone: "+64211234502",
      role: "worker",
    });
    await claims.assignRepair("operator-1", raised.id, "w2", FEE);
    await claims.submitAssignedRepair("w2", raised.id);

    const closed = await claims.confirm("r1", raised.id);
    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(clock.now());
    expect((await store.getRepairByClaim(raised.id))?.completedAt).toEqual(
      clock.now(),
    );
  });

  it("返修单未提交就确认：WarrantyClaimStateError，状态、返修单与账本都不变", async () => {
    const ctx = await assignedRepairCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(ctx.claims.confirm("r1", ctx.raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.status,
    ).toBe("assigned");
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("写账失败在第二条（failNextLedgerAppend(1)）：第一条也没落账，Claim 与返修单的状态和时间列全部回滚", async () => {
    const ctx = await submittedRepairCtx();
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    const claimBefore = await ctx.store.get(ctx.raised.id);
    const repairBefore = await ctx.store.getRepairByClaim(ctx.raised.id);
    // 放行第一条（PAYABLE），第二条（Recovery）抛错：不留部分写入
    ctx.repo.failNextLedgerAppend(1);

    await expect(ctx.claims.confirm("r1", ctx.raised.id)).rejects.toThrow(
      /ledger append failed/,
    );

    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.status,
    ).toBe("submitted");
    // 回滚要还原时间列，不只是 status（漏还原 closedAt / completedAt 会留下错误时刻）
    expect(await ctx.store.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toEqual(
      repairBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("确认后再确认 / 别的 Requester：StateError / AccessError，账本仍只有那两条", async () => {
    const ctx = await submittedRepairCtx();
    await ctx.claims.confirm("r1", ctx.raised.id);
    const ledgerAfterConfirm = await ctx.repo.listLedgerEntries();

    // closed 是终态：再确认按状态错误拒
    await expect(ctx.claims.confirm("r1", ctx.raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    // 不是本 Claim 的 Requester：AccessError（不暴露是否存在）
    await expect(ctx.claims.confirm("r2", ctx.raised.id)).rejects.toThrow(
      WarrantyClaimAccessError,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerAfterConfirm);
  });

  it("整条流程（指派 → 提交 → 确认）账本平衡：总和为 0，GUARANTEE 净额 0，新 Worker 的 PAYABLE 等于返修费，原 Worker 的 RECOVERY 为负的返修费", async () => {
    const ctx = await submittedRepairCtx();
    const before = await balancesOf(ctx);
    // 两个 Job（发布 / 验收）之外 guarantee 未发生：平衡断言用流程前后
    // 差值，不断言绝对值（写法同 #331 describe）
    const beforeSum = [...before.values()].reduce((a, b) => a + b, 0);
    expect(beforeSum).toBe(0);

    await ctx.claims.confirm("r1", ctx.raised.id);

    const after = await balancesOf(ctx);
    expect([...after.values()].reduce((a, b) => a + b, 0)).toBe(0);
    expect(after.get("GUARANTEE")).toBe(before.get("GUARANTEE") ?? 0);
    expect(after.get("PAYABLE:w2")).toBe(
      (before.get("PAYABLE:w2") ?? 0) + FEE_CENTS,
    );
    expect(after.get("RECOVERY:w1")).toBe(
      (before.get("RECOVERY:w1") ?? 0) - FEE_CENTS,
    );
    // 新 Worker 的返修费进入 PAYABLE：下一次 Payout 会转出（#332）
    const entries = await ctx.repo.listLedgerEntries();
    const payable = entries.filter((entry) => entry.to === "PAYABLE:w2");
    expect(payable.map((entry) => entry.amount)).toEqual([FEE_CENTS]);
  });

  it("确认另派返修成功：同一写入里记一条 Recovery 事件（source reassignedRepair），refused 的 Claim cause 是 refused，记在原 Worker 而非新 Worker 头上（#1046 验收标准 2）", async () => {
    const ctx = await assignedRepairCtx();
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    ctx.clock.advance(60_000);
    const at = ctx.clock.now();

    const closed = await ctx.claims.confirm("r1", ctx.raised.id);
    expect(closed.status).toBe("closed");

    expect(await ctx.store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: ctx.raised.id,
        workerId: "w1",
        cause: "refused",
        source: "reassignedRepair",
        at,
      },
    ]);
    // 返修费记在被指派的新 Worker 的 PAYABLE，Recovery 在原 Worker 头上
    expect(await ctx.store.recoveryEventsForWorker("w2")).toEqual([]);
  });

  it("timedOut → 另派 → 确认：事件 cause 是 timedOut——确认会把 closedAt 覆盖成确认时刻，cause 只能由确认前的 Claim 推出（#1046 验收标准 2）", async () => {
    const { clock, marketplace, claims, store, repo } = await setup();
    const assignmentId = await acceptOne(marketplace);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    clock.set(TIMEOUT_DUE);
    await marketplace.advanceToNow();
    // 指派前 closedAt 是超时时刻；确认后 Claim 的 closedAt 被覆盖
    expect((await store.get(raised.id))?.closedAt).toEqual(TIMEOUT_DUE);

    // 被指派者必须是真实存在的 worker 账号（写法同上文 timedOut 用例）
    await repo.createUser({
      id: "w2",
      phone: "+64211234502",
      role: "worker",
    });
    await claims.assignRepair("operator-1", raised.id, "w2", FEE);
    await claims.submitAssignedRepair("w2", raised.id);
    const at = clock.now();
    const closed = await claims.confirm("r1", raised.id);
    expect(closed.closedAt).toEqual(clock.now());
    // 确认覆盖 closedAt，但 timedOutAt 保留超时时刻（#3319）：事件记录
    // 两行（超时关闭 + 确认关闭）的数据来源。
    expect(closed.timedOutAt).toEqual(TIMEOUT_DUE);

    expect(await store.recoveryEventsForWorker("w1")).toEqual([
      {
        claimId: raised.id,
        workerId: "w1",
        cause: "timedOut",
        source: "reassignedRepair",
        at,
      },
    ]);
  });

  it("确认失败（返修单未提交就确认、写账失败）：不留任何 Recovery 事件（#1046 验收标准 2）", async () => {
    // 返修单未提交（仍 assigned）：WarrantyClaimStateError
    const unsubmitted = await assignedRepairCtx();
    await expect(
      unsubmitted.claims.confirm("r1", unsubmitted.raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(await unsubmitted.store.recoveryEventsForWorker("w1")).toEqual([]);

    // 写账失败在第二条：状态全部回滚，事件也不留
    const failed = await submittedRepairCtx();
    failed.repo.failNextLedgerAppend(1);
    await expect(failed.claims.confirm("r1", failed.raised.id)).rejects.toThrow(
      /ledger append failed/,
    );
    expect(await failed.store.recoveryEventsForWorker("w1")).toEqual([]);
  });
});

describe("另派返修单的 5 个工作日超时（#758）", () => {
  const FEE = "80.00"; // 8_000 分；Job 价格 10_000（100.00）

  /**
   * assignedRepairCtx 的指派发生在 NOW（2026-12-08 周二 21:00 NZDT），
   * 满 5 个工作日的截止与 Claim 超时同一时刻：TIMEOUT_DUE
   * （2026-12-15T08:00:00Z，下周二 21:00 NZDT）。
   */
  const REPAIR_DUE = TIMEOUT_DUE;

  it("满 5 个工作日：advanceToNow 把返修单标为 timedOut（endedAt 是推进时刻），Claim 同一事务退回指派前的 refused（closedAt 仍为空），ledger_entries 不变（验收 1）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    const repairBefore = await ctx.store.getRepairByClaim(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    ctx.clock.set(REPAIR_DUE);
    await ctx.marketplace.advanceToNow();

    const repair = await ctx.store.getRepairByClaim(ctx.raised.id);
    expect(repair?.status).toBe("timedOut");
    expect(repair?.endedAt).toEqual(REPAIR_DUE);
    expect(repair?.id).toBe(repairBefore?.id);
    // 超时是规则推进、没有人操作：不写取消人（#884）
    expect(repair?.cancelledBy).toBeUndefined();
    // 指派前是 refused：退回 refused，closedAt 本来就没有、也不写
    const claim = await ctx.store.get(ctx.raised.id);
    expect(claim?.status).toBe("refused");
    expect(claim?.closedAt).toBeUndefined();
    // 不退款、不追偿、不记账
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 退回待处理：listPending 重新看得到，由财务再选
    expect(await ctx.claims.listPending()).toEqual([claim]);
  });

  it("超时之后被超时的新 Worker 提交返修被拒（验收 1）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    ctx.clock.set(REPAIR_DUE);
    await ctx.marketplace.advanceToNow();

    await expect(
      ctx.claims.submitAssignedRepair("w2", ctx.raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.status,
    ).toBe("timedOut");
  });

  it("指派前 timedOut 的 Claim：超时退回 timedOut，closedAt 保留原超时时刻（验收 1）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    // 先让 Claim 自己超时（closedAt = 推进时刻），再从 timedOut 指派
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();
    const timedOutAt = (await ctx.store.get(raised.id))?.closedAt;
    expect(timedOutAt).toEqual(TIMEOUT_DUE);

    await seedAssignee(ctx);
    ctx.clock.advance(60_000);
    await ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE);

    // 指派起再满 5 个工作日
    ctx.clock.set(addWorkingDays(ctx.clock.now(), 5));
    await ctx.marketplace.advanceToNow();

    const claim = await ctx.store.get(raised.id);
    expect(claim?.status).toBe("timedOut");
    // 退回 timedOut 不覆盖 closedAt：仍是第一次超时的时刻
    expect(claim?.closedAt).toEqual(TIMEOUT_DUE);
    expect(await ctx.claims.listPending()).toEqual([claim]);
  });

  it("submitted 的返修单不超时（等的是 Requester 确认）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);

    ctx.clock.set(new Date(REPAIR_DUE.getTime() + 24 * 3600_000));
    await ctx.marketplace.advanceToNow();

    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "submitted",
    );
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
  });

  it("差 1ms 不超时：返修单仍是 assigned", async () => {
    const ctx = await assignedRepairCtx(FEE);

    ctx.clock.set(new Date(REPAIR_DUE.getTime() - 1));
    await ctx.marketplace.advanceToNow();

    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "assigned",
    );
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");
  });

  it("超时释放占用后可以再派：同一额度的第二张返修单正常提交、Requester 确认后正常记账（验收 3）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    const firstRepair = await ctx.store.getRepairByClaim(ctx.raised.id);
    ctx.clock.set(REPAIR_DUE);
    await ctx.marketplace.advanceToNow();
    const ledgerAfterTimeout = await ctx.repo.listLedgerEntries();

    // Job 价格 100.00、第一张返修费 80.00：若旧单还占着额度，再派 80.00
    // 会超上限（GuaranteeAmountError）；释放后同一额度内成功
    ctx.clock.advance(60_000);
    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    const secondRepair = await ctx.store.getRepairByClaim(ctx.raised.id);
    expect(secondRepair?.status).toBe("assigned");
    // getRepairByClaim 读到的是新单，不是已超时的旧单
    expect(secondRepair?.id).not.toBe(firstRepair?.id);

    ctx.clock.advance(60_000);
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    ctx.clock.advance(60_000);
    const closed = await ctx.claims.confirm("r1", ctx.raised.id);

    expect(closed.status).toBe("closed");
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "completed",
    );
    // 只多了确认时的两条账（PAYABLE + Recovery），超时本身不记账
    const entries = await ctx.repo.listLedgerEntries();
    expect(entries.slice(0, ledgerAfterTimeout.length)).toEqual(
      ledgerAfterTimeout,
    );
    expect(entries).toHaveLength(ledgerAfterTimeout.length + 2);
  });

  it("超时退回后也可以走 Guarantee 退款（验收 3）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    ctx.clock.set(REPAIR_DUE);
    await ctx.marketplace.advanceToNow();
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    const guaranteed = await ctx.claims.guarantee(
      "operator-1",
      ctx.raised.id,
      "80.00",
    );

    expect(guaranteed.status).toBe("guaranteed");
    expect(await ctx.repo.listLedgerEntries()).toHaveLength(
      ledgerBefore.length + 2,
    );
  });
});

describe("财务取消另派返修单（#758）", () => {
  const FEE = "80.00"; // 8_000 分；Job 价格 10_000（100.00）

  it("取消 assigned 的返修单：变 cancelled（endedAt 是取消时刻），Claim 退回指派前的 refused，不记账、进 listPending（验收 2）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    ctx.clock.advance(120_000);
    const cancelled = await ctx.claims.cancelRepair(
      "operator-1",
      ctx.raised.id,
    );

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.endedAt).toEqual(ctx.clock.now());
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toEqual(cancelled);
    const claim = await ctx.store.get(ctx.raised.id);
    expect(claim?.status).toBe("refused");
    expect(claim?.closedAt).toBeUndefined();
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.claims.listPending()).toEqual([claim]);
  });

  it("取消记录操作人（#884）：cancelledBy 是 cancelRepair 的 operatorId，再派新单后旧单保留、新单没有", async () => {
    const ctx = await assignedRepairCtx(FEE);

    const cancelled = await ctx.claims.cancelRepair(
      "operator-finance-1",
      ctx.raised.id,
    );

    expect(cancelled.cancelledBy).toBe("operator-finance-1");
    expect(await ctx.store.getRepairByClaim(ctx.raised.id)).toEqual(cancelled);

    // 同一 Claim 再派（旧单已取消、不再占用额度）：新单没有取消人，
    // 旧单（cancelled）上的取消人不被覆盖
    ctx.clock.advance(60_000);
    await ctx.claims.assignRepair("operator-1", ctx.raised.id, "w2", FEE);
    expect(
      (await ctx.store.getRepairByClaim(ctx.raised.id))?.cancelledBy,
    ).toBeUndefined();
    const oldOnes = await ctx.store.listRepairsByStatuses(["cancelled"]);
    expect(oldOnes.map((one) => one.cancelledBy)).toEqual([
      "operator-finance-1",
    ]);
  });

  it("指派前 timedOut 的 Claim：取消退回 timedOut，closedAt 保留原超时时刻（验收 2）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();
    await seedAssignee(ctx);
    ctx.clock.advance(60_000);
    await ctx.claims.assignRepair("operator-1", raised.id, "w2", FEE);

    ctx.clock.advance(60_000);
    await ctx.claims.cancelRepair("operator-1", raised.id);

    const claim = await ctx.store.get(raised.id);
    expect(claim?.status).toBe("timedOut");
    expect(claim?.closedAt).toEqual(TIMEOUT_DUE);
  });

  it("返修单已 submitted / 已结束（completed）：WarrantyClaimStateError，状态不变（验收 2）", async () => {
    // submitted：已干完活等 Requester 确认，不能取消（decided Q1 = A）。
    // 报错文案来自「返修单不是 assigned 就拒」的前置检查（#759 守住：
    // 删掉它后 releaseRepair 只会报 concurrently released，文案不同）
    const ctx = await assignedRepairCtx(FEE);
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    const rejection = ctx.claims.cancelRepair("operator-1", ctx.raised.id);
    await expect(rejection).rejects.toThrow(WarrantyClaimStateError);
    await expect(rejection).rejects.toThrow(/repair in status submitted/);
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "submitted",
    );
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("reassigned");

    // 已结束：确认完成后 Claim 是 closed
    await ctx.claims.confirm("r1", ctx.raised.id);
    await expect(
      ctx.claims.cancelRepair("operator-1", ctx.raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect((await ctx.store.get(ctx.raised.id))?.status).toBe("closed");
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "completed",
    );
  });

  it("Claim 不在 reassigned（open / refused）：WarrantyClaimStateError，不落任何改动（验收 2）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.claims.raise("r1", ctx.assignmentId, DESCRIPTION);
    await expect(
      ctx.claims.cancelRepair("operator-1", raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect((await ctx.store.get(raised.id))?.status).toBe("open");

    await ctx.claims.refuse("w1", raised.id);
    await expect(
      ctx.claims.cancelRepair("operator-1", raised.id),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect((await ctx.store.get(raised.id))?.status).toBe("refused");
    expect(await ctx.store.getRepairByClaim(raised.id)).toBeUndefined();
  });

  it("不存在的 Claim：WarrantyClaimAccessError（不暴露是否存在）", async () => {
    const ctx = await acceptedCtx();
    await expect(
      ctx.claims.cancelRepair("operator-1", "no-such-claim"),
    ).rejects.toThrow(WarrantyClaimAccessError);
  });

  it("取消释放占用后可以再派（验收 3）", async () => {
    const ctx = await assignedRepairCtx(FEE);
    const firstRepair = await ctx.store.getRepairByClaim(ctx.raised.id);
    await ctx.claims.cancelRepair("operator-1", ctx.raised.id);

    // Job 价格 100.00、第一张返修费 80.00：旧单不再占用，同额度再派成功
    ctx.clock.advance(60_000);
    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      FEE,
    );
    expect(reassigned.status).toBe("reassigned");
    const secondRepair = await ctx.store.getRepairByClaim(ctx.raised.id);
    expect(secondRepair?.status).toBe("assigned");
    expect(secondRepair?.id).not.toBe(firstRepair?.id);
    // 新单是最新一张：新 Worker 能提交（读到的不是已取消的旧单）
    await ctx.claims.submitAssignedRepair("w2", ctx.raised.id);
    expect((await ctx.store.getRepairByClaim(ctx.raised.id))?.status).toBe(
      "submitted",
    );
  });
});

describe("运营后台的队列与详情（listOperatorQueue / getForOperator，#1544）", () => {
  /**
   * 同一个 store 里造齐各种状态的 Claim：第一张 Job 上的 Claim 拒绝后
   * 另派（reassigned，带 assigned 的返修单）；之后各张 Job 上的 Claim
   * 依次是超时（timedOut）、open、accepted / repairSubmitted、closed、
   * 拒绝（refused）。顺序有讲究：先推进时钟让超时那张超时（此时第一
   * 张只是 refused、还没有返修单，不会被返修超时规则改写），拨回时钟
   * 造完其余 Claim，最后才给第一张另派。
   */
  async function seedQueue() {
    const ctx = await refusedClaim();
    const timedOutAssignment = await acceptOne(ctx.marketplace);
    const timedOutClaim = await ctx.claims.raise(
      "r1",
      timedOutAssignment,
      DESCRIPTION,
    );
    ctx.clock.set(TIMEOUT_DUE);
    await ctx.marketplace.advanceToNow();
    // 后面的 Job 用固定时间窗（publishInput），时钟拨回 NOW 再发。
    ctx.clock.set(NOW);

    // 队列外的状态。
    const openClaim = await ctx.claims.raise(
      "r1",
      await acceptOne(ctx.marketplace),
      DESCRIPTION,
    );
    const acceptedClaim = await ctx.claims.raise(
      "r1",
      await acceptOne(ctx.marketplace),
      DESCRIPTION,
    );
    await ctx.claims.accept("w1", acceptedClaim.id);
    const submittedClaim = await ctx.claims.raise(
      "r1",
      await acceptOne(ctx.marketplace),
      DESCRIPTION,
    );
    await ctx.claims.accept("w1", submittedClaim.id);
    await ctx.claims.submitRepair("w1", submittedClaim.id, { photos: [PNG_BYTES] });
    const closedClaim = await ctx.claims.raise(
      "r1",
      await acceptOne(ctx.marketplace),
      DESCRIPTION,
    );
    await ctx.claims.accept("w1", closedClaim.id);
    await ctx.claims.submitRepair("w1", closedClaim.id, { photos: [PNG_BYTES] });
    await ctx.claims.confirm("r1", closedClaim.id);

    const refusedAgain = await ctx.claims.raise(
      "r1",
      await acceptOne(ctx.marketplace),
      DESCRIPTION,
    );
    const refusedClaim2 = await ctx.claims.refuse("w1", refusedAgain.id);
    await seedAssignee(ctx);
    const reassigned = await ctx.claims.assignRepair(
      "operator-1",
      ctx.raised.id,
      "w2",
      "80.00",
    );

    return { ...ctx, reassigned, timedOutClaim, refusedClaim2, openClaim, acceptedClaim, submittedClaim, closedClaim };
  }

  it("listOperatorQueue：只出 refused、timedOut、reassigned；open / accepted / repairSubmitted / closed 不出现", async () => {
    const { claims, store, reassigned, timedOutClaim, refusedClaim2, openClaim, acceptedClaim, submittedClaim, closedClaim } =
      await seedQueue();

    const queue = await claims.listOperatorQueue();

    const byStatus = new Map(queue.map((claim) => [claim.status, claim]));
    expect([...byStatus.keys()].sort()).toEqual(["reassigned", "refused", "timedOut"]);
    expect(byStatus.get("refused")?.id).toBe(refusedClaim2.id);
    expect(byStatus.get("timedOut")?.id).toBe(timedOutClaim.id);
    expect(byStatus.get("reassigned")?.id).toBe(reassigned.id);
    // 先证明七张 Claim 都在 store 里，上面的「不出现」才有意义。
    expect(
      await store.listByStatuses([
        "open",
        "accepted",
        "repairSubmitted",
        "closed",
        "refused",
        "timedOut",
        "guaranteed",
        "recoveryEscalated",
        "reassigned",
      ]),
    ).toHaveLength(7);
    for (const claim of [openClaim, acceptedClaim, submittedClaim, closedClaim]) {
      expect(queue.map((row) => row.id)).not.toContain(claim.id);
    }
  });

  // #2950「全部」视图的入口：不走队列的状态过滤，store 里所有状态的
  // Claim 都出来（排序口径与 listOperatorQueue 相同，按 seq）。
  it("listAllForOperator：队列外的状态（open / accepted / repairSubmitted / closed）也出现，七张全出", async () => {
    const { claims, store, reassigned, timedOutClaim, refusedClaim2, openClaim, acceptedClaim, submittedClaim, closedClaim } =
      await seedQueue();

    const all = await claims.listAllForOperator();

    expect(all).toHaveLength(7);
    const ids = all.map((claim) => claim.id);
    for (const claim of [reassigned, timedOutClaim, refusedClaim2, openClaim, acceptedClaim, submittedClaim, closedClaim]) {
      expect(ids).toContain(claim.id);
    }
    // 与 store 的全状态查询同一口径（同一批记录、同一排序）。
    expect(ids).toEqual(
      (
        await store.listByStatuses([
          "open",
          "accepted",
          "repairSubmitted",
          "closed",
          "refused",
          "timedOut",
          "guaranteed",
          "recoveryEscalated",
          "reassigned",
        ])
      ).map((claim) => claim.id),
    );
    // 队列外四种的行里状态原样保留（页面按它出文案）。
    const byStatus = new Map(all.map((claim) => [claim.status, claim]));
    expect(byStatus.get("open")?.id).toBe(openClaim.id);
    expect(byStatus.get("accepted")?.id).toBe(acceptedClaim.id);
    expect(byStatus.get("repairSubmitted")?.id).toBe(submittedClaim.id);
    expect(byStatus.get("closed")?.id).toBe(closedClaim.id);
  });

  it("getForOperator：有返修单时带上最新一张", async () => {
    const { claims, store, reassigned } = await seedQueue();

    const detail = await claims.getForOperator(reassigned.id);

    expect(detail?.claim).toEqual(await store.get(reassigned.id));
    expect(detail?.claim.status).toBe("reassigned");
    expect(detail?.repair).toEqual(await store.getRepairByClaim(reassigned.id));
    expect(detail?.repair?.status).toBe("assigned");
  });

  it("getForOperator：没有返修单时不带 repair", async () => {
    const { claims, store, refusedClaim2 } = await seedQueue();

    const detail = await claims.getForOperator(refusedClaim2.id);

    expect(detail).toEqual({ claim: await store.get(refusedClaim2.id) });
    expect("repair" in (detail ?? {})).toBe(false);
  });

  it("getForOperator：Claim 不存在返回 undefined", async () => {
    const { claims } = await seedQueue();

    expect(await claims.getForOperator("no-such-claim")).toBeUndefined();
    expect(await claims.getForOperator("")).toBeUndefined();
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

  // #1374：Dispute 说明放开了换行（validateDisputeStatement），Claim 描述
  // 的规则不变，仍是单行文本——锁住它没被顺手放开。断言撞的是控制字符
  // 检查（不是空白检查），放宽那条正则就会变红。
  it.each([
    { label: "LF", value: "a\nb" },
    { label: "CRLF", value: "a\r\nb" },
    { label: "单独的 CR", value: "a\rb" },
    { label: "空行分段", value: "First point.\n\nSecond point." },
    { label: "TAB", value: "a\tb" },
  ])("多行描述仍拒绝（Claim 描述是单行文本，#1374）：$label", ({ value }) => {
    expect(() =>
      validateClaimDescription({ text: value, lang: "en" }),
    ).toThrow(/^claim description must not contain control characters$/);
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

// 剩余额度是页面提示与服务端校验共用的数（#3444）：上限 − 已占用，
// 占用超过上限时回 0，不为负。
describe("guaranteeRemaining（剩余 Guarantee 额度，#3444）", () => {
  it("上限 12000、已占用 3000 时为 9000", () => {
    expect(guaranteeRemaining(12_000, 3_000)).toBe(9_000);
  });

  it("占用恰好等于上限时为 0", () => {
    expect(guaranteeRemaining(10_000, 10_000)).toBe(0);
  });

  it("占用超过上限时回 0，不为负", () => {
    expect(guaranteeRemaining(10_000, 12_000)).toBe(0);
  });
});

// ADR 0005：内存 fake 也跑同一套契约（warranty-claim-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
warrantyClaimStoreContract("InMemoryWarrantyClaimStore", async () => {
  const repo = new InMemoryRepository();
  const store = new InMemoryWarrantyClaimStore(repo);
  return {
    store,
    ledger: () => repo.listLedgerEntries(),
    // 驳回留痕读内存里那只插入数组（#3242 留痕只存不显示，port 上没有读）
    verdictRejections: async () => store.allDisputeVerdictRejections(),
    reset: async () => {},
  };
});

describe("refundBindsDispute：只有 GUARANTEE → REQUESTER:* 分录算赔付（#2117 代理验收）", () => {
  const at = new Date("2026-01-01T00:00:00Z");
  const entry = (from: string, to: string, amount: number) => ({
    from,
    to,
    amount,
    jobId: "job-1",
    at,
    memo: "test",
  });
  const refundWith = (
    entries: ConfirmDisputeRefund["entries"],
  ): ConfirmDisputeRefund =>
    ({ claimId: "claim-1", entries }) as unknown as ConfirmDisputeRefund;
  const dispute = { claimId: "claim-1", amountCents: 5_000 };

  it("赔付合计对上裁决金额：放行；多条赔付分录按合计算，RECOVERY → GUARANTEE 不计", () => {
    expect(
      refundBindsDispute(
        dispute,
        refundWith([
          entry("GUARANTEE", "REQUESTER:r1", 5_000),
          entry("RECOVERY:w1", "GUARANTEE", 5_000),
        ]),
      ),
    ).toBe(true);
    expect(
      refundBindsDispute(
        dispute,
        refundWith([
          entry("GUARANTEE", "REQUESTER:r1", 2_000),
          entry("GUARANTEE", "REQUESTER:r1", 3_000),
        ]),
      ),
    ).toBe(true);
  });

  it("GUARANTEE → PAYABLE:*（平台出资返修）不算赔付：凑不够裁决金额就不绑", () => {
    expect(
      refundBindsDispute(
        dispute,
        refundWith([entry("GUARANTEE", "PAYABLE:w2", 5_000)]),
      ),
    ).toBe(false);
    expect(
      refundBindsDispute(
        dispute,
        refundWith([
          entry("GUARANTEE", "REQUESTER:r1", 3_000),
          entry("GUARANTEE", "PAYABLE:w2", 2_000),
        ]),
      ),
    ).toBe(false);
  });

  it("多赔、或从 GUARANTEE 以外的账户付给 Requester：都不绑", () => {
    expect(
      refundBindsDispute(
        dispute,
        refundWith([entry("GUARANTEE", "REQUESTER:r1", 6_000)]),
      ),
    ).toBe(false);
    expect(
      refundBindsDispute(
        dispute,
        refundWith([entry("RECOVERY:w1", "REQUESTER:r1", 5_000)]),
      ),
    ).toBe(false);
  });

  it("裁决没记金额：不绑", () => {
    expect(
      refundBindsDispute(
        { claimId: "claim-1", amountCents: undefined },
        refundWith([entry("GUARANTEE", "REQUESTER:r1", 5_000)]),
      ),
    ).toBe(false);
  });
});

describe("Warranty Claim 四步的站内通知（#2823 拆 2/3）", () => {
  /** 收件人与完整事件的序列（恰好性靠整组 toEqual：多一条少一条都红）。 */
  function sent(notifier: FakeNotifier) {
    return notifier.items.map((n) => ({ userId: n.userId, event: n.event }));
  }

  it("主流程四步各发恰好一条：发起→原 Worker，接受→Requester，提交返修→Requester，确认→原 Worker", async () => {
    const ctx = await acceptedCtx();
    const { claims, notifier, repo, clock, assignmentId } = ctx;
    const assignment = await repo.getAssignment(assignmentId);
    assert(assignment !== undefined);
    const jobId = assignment.jobId;

    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    const raisedSent = [
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId,
          assignmentId,
          claimId: raised.id,
        },
      },
    ];
    expect(sent(notifier)).toEqual(raisedSent);

    clock.advance(60_000);
    await claims.accept("w1", raised.id);
    const acceptedSent = [
      ...raisedSent,
      {
        userId: "r1",
        event: {
          kind: "warrantyClaimResponded",
          jobId,
          claimId: raised.id,
          accepted: true,
        },
      },
    ];
    expect(sent(notifier)).toEqual(acceptedSent);

    clock.advance(60_000);
    await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] });
    const submittedSent = [
      ...acceptedSent,
      {
        userId: "r1",
        event: { kind: "warrantyRepairSubmitted", jobId, claimId: raised.id },
      },
    ];
    expect(sent(notifier)).toEqual(submittedSent);

    clock.advance(60_000);
    await claims.confirm("r1", raised.id);
    expect(sent(notifier)).toEqual([
      ...submittedSent,
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimClosed",
          jobId,
          assignmentId,
          claimId: raised.id,
          assignedRepair: false,
        },
      },
    ]);
  });

  it("原 Worker 拒绝：Requester 收恰好一条 accepted: false 的 warrantyClaimResponded", async () => {
    const ctx = await acceptedCtx();
    const { claims, notifier, repo, assignmentId } = ctx;
    const assignment = await repo.getAssignment(assignmentId);
    assert(assignment !== undefined);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    const afterRaise = sent(notifier);
    expect(afterRaise).toHaveLength(1);

    await claims.refuse("w1", raised.id);
    expect(sent(notifier)).toEqual([
      ...afterRaise,
      {
        userId: "r1",
        event: {
          kind: "warrantyClaimResponded",
          jobId: assignment.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
    ]);
    // Worker 自己不收拒绝通知
    expect(
      sent(notifier).filter(
        (n) => n.event.kind === "warrantyClaimResponded" && n.userId === "w1",
      ),
    ).toHaveLength(0);
  });

  it("另派返修：另派时发单方收恰好一条 warrantyRepairReassigned（不带金额）；提交时 Requester 收恰好一条；确认时另派 Worker 收 assignedRepair: true 的一条、原 Worker 另收一条 warrantyRecoveryRecorded（#3516、#3664）", async () => {
    const ctx = await assignedRepairCtx();
    const { claims, notifier, raised, clock } = ctx;
    // 另派给发单方再发恰好一条另派通知（#3664）：前两条是发起（→ 原
    // Worker）与拒绝（→ 发单方），整组 toEqual 锁收件人、kind 与事件形状
    const afterAssign = sent(notifier);
    expect(afterAssign).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
      {
        userId: "r1",
        event: {
          kind: "warrantyClaimResponded",
          jobId: raised.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
      {
        userId: "r1",
        event: {
          kind: "warrantyRepairReassigned",
          jobId: raised.jobId,
          claimId: raised.id,
        },
      },
    ]);
    // 原 Worker、另派 Worker 都不收这条；事件不带金额字段（ADR 0004，
    // 整组 toEqual 已锁形状，这里显式再断一次）
    expect(
      sent(notifier).filter(
        (n) =>
          n.event.kind === "warrantyRepairReassigned" &&
          (n.userId === "w1" || n.userId === "w2"),
      ),
    ).toHaveLength(0);
    const reassignedEvent = afterAssign[2]?.event;
    assert(reassignedEvent !== undefined);
    expect("amount" in reassignedEvent || "fee" in reassignedEvent).toBe(false);

    await claims.submitAssignedRepair("w2", raised.id);
    expect(sent(notifier)).toEqual([
      ...afterAssign,
      {
        userId: "r1",
        event: {
          kind: "warrantyRepairSubmitted",
          jobId: raised.jobId,
          claimId: raised.id,
        },
      },
    ]);

    clock.advance(60_000);
    await claims.confirm("r1", raised.id);
    expect(sent(notifier)).toEqual([
      ...afterAssign,
      {
        userId: "r1",
        event: {
          kind: "warrantyRepairSubmitted",
          jobId: raised.jobId,
          claimId: raised.id,
        },
      },
      {
        userId: "w2",
        event: {
          kind: "warrantyClaimClosed",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
          assignedRepair: true,
        },
      },
      {
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
    ]);
  });

  it("另派返修确认后：原 Worker 收恰好一条 warrantyRecoveryRecorded、事件不带金额，返修 Worker 和发单方不收这条（#3516）", async () => {
    const ctx = await assignedRepairCtx();
    const { claims, notifier, raised, clock } = ctx;
    await claims.submitAssignedRepair("w2", raised.id);
    clock.advance(60_000);
    await claims.confirm("r1", raised.id);

    // 恰好性靠整组 toEqual：w1 恰好一条，w2 / r1 没有该 kind
    const recovery = sent(notifier).filter(
      (n) => n.event.kind === "warrantyRecoveryRecorded",
    );
    expect(recovery).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
    ]);
    // 金额不进事件（#27 的红线）：整组 toEqual 已锁形状，这里显式再断一次
    const recoveryEvent = recovery[0]?.event;
    assert(recoveryEvent !== undefined);
    expect("amount" in recoveryEvent).toBe(false);
  });

  it("另派返修重复确认、并发确认：原 Worker 仍只收一条 warrantyRecoveryRecorded（#3516）", async () => {
    const ctx = await assignedRepairCtx();
    const { claims, notifier, raised } = ctx;
    await claims.submitAssignedRepair("w2", raised.id);
    const results = await Promise.allSettled([
      claims.confirm("r1", raised.id),
      claims.confirm("r1", raised.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(claims.confirm("r1", raised.id)).rejects.toThrow(
      WarrantyClaimStateError,
    );
    expect(
      sent(notifier).filter((n) => n.event.kind === "warrantyRecoveryRecorded"),
    ).toHaveLength(1);
  });

  it("另派因 Guarantee 额度不足被拒：谁都不发（#3516）", async () => {
    const ctx = await refusedClaim();
    const { claims, notifier, raised, store } = ctx;
    await seedAssignee(ctx);
    // 先赔 60.00：w1 照直接 guarantee 路径收一条，剩余额度 40.00
    await claims.guarantee("operator-1", raised.id, "60.00");
    expect(
      sent(notifier).filter((n) => n.event.kind === "warrantyRecoveryRecorded"),
    ).toHaveLength(1);

    // 同一 Job 再起一张 Claim 并拒绝，指派 50.00 超剩余额度被拒
    const second = await claims.raise("r1", ctx.assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await claims.refuse("w1", second.id);
    const beforeAssign = sent(notifier);

    await expect(
      claims.assignRepair("operator-1", second.id, "w2", "50.00"),
    ).rejects.toThrow(GuaranteeAmountError);
    // 被拒后没有任何新通知：另派不发、被拒也不发
    expect(sent(notifier)).toEqual(beforeAssign);
    // Claim 仍是 refused，没有留返修单
    expect((await store.get(second.id))?.status).toBe("refused");
    expect(await store.getRepairByClaim(second.id)).toBeUndefined();
  });

  it("另派被拒（目标不是另一名 Worker、目标不存在、Claim 不在 refused / timedOut）：谁都不发（#3664）", async () => {
    const ctx = await refusedClaim();
    const { claims, notifier, raised, repo, assignmentId } = ctx;
    await seedAssignee(ctx);
    // 再提一张还开着（open）的 Claim：raise 本身给原 Worker 发一条，先记下
    const open = await claims.raise("r1", assignmentId, {
      text: "Still leaking.",
      lang: "en",
    });
    await repo.createUser({
      id: "rq",
      phone: "+64211234599",
      role: "requester",
    });
    const before = sent(notifier);

    // 目标是原 Worker（正是拒绝的那位）
    await expect(
      claims.assignRepair("operator-1", raised.id, "w1", "80.00"),
    ).rejects.toThrow(WarrantyRepairWorkerError);
    expect(sent(notifier)).toEqual(before);

    // 目标账号不存在
    await expect(
      claims.assignRepair("operator-1", raised.id, "w-nobody", "80.00"),
    ).rejects.toThrow(WarrantyRepairWorkerError);
    expect(sent(notifier)).toEqual(before);

    // 目标角色不是 Worker
    await expect(
      claims.assignRepair("operator-1", raised.id, "rq", "80.00"),
    ).rejects.toThrow(WarrantyRepairWorkerError);
    expect(sent(notifier)).toEqual(before);

    // Claim 还在 open，不在 refused / timedOut
    await expect(
      claims.assignRepair("operator-1", open.id, "w2", "80.00"),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(sent(notifier)).toEqual(before);
  });

  it("返修单被取消后再派、最后确认：原 Worker 一共只收一条 warrantyRecoveryRecorded（#3516）", async () => {
    const ctx = await assignedRepairCtx();
    const { claims, notifier, raised, clock } = ctx;
    // 取消（释放占用）不发通知；再派给发单方再发一条另派通知（#3664）
    await claims.cancelRepair("operator-1", raised.id);
    expect(sent(notifier)).toHaveLength(3);

    clock.advance(60_000);
    await claims.assignRepair("operator-1", raised.id, "w2", "80.00");
    expect(sent(notifier)).toHaveLength(4);

    await claims.submitAssignedRepair("w2", raised.id);
    expect(sent(notifier)).toHaveLength(5);
    clock.advance(60_000);
    await claims.confirm("r1", raised.id);

    // 只有最终确认发：w1 一共恰好一条，事件对应本 Claim
    expect(
      sent(notifier).filter(
        (n) => n.event.kind === "warrantyRecoveryRecorded",
      ),
    ).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
    ]);
  });

  it("Organization 单：收件人按 recipientsFor 展开——没记发布人时发全体管理员各一条，不发给 orgId", async () => {
    const ctx = await setup();
    // 组织夹具照 marketplace.test.ts 的 orgWithMembers：creator 任
    // admin，admin2 第二个管理员，m1 是普通 Member。
    await ctx.repo.createUser({
      id: "creator",
      phone: "+64210000010",
      role: "requester",
    });
    await ctx.repo.createUser({
      id: "admin2",
      phone: "+64210000011",
      role: "requester",
    });
    await ctx.repo.createUser({
      id: "m1",
      phone: "+64210000012",
      role: "requester",
    });
    const org = await ctx.repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "creator",
    );
    await ctx.repo.addOrganizationMember({
      orgId: org.id,
      userId: "admin2",
      role: "admin",
    });
    await ctx.repo.addOrganizationMember({
      orgId: org.id,
      userId: "m1",
      role: "member",
    });

    // 发布不带 publishedBy：Requester 一侧的收件人回落全体管理员。
    // 发起那条仍只发给原 Worker（发起 → 原 Worker，与个人单相同）。
    const assignmentId = await acceptOne(ctx.marketplace, org.id, "w1");
    const raised = await ctx.claims.raise(org.id, assignmentId, DESCRIPTION);
    expect(sent(ctx.notifier)).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId: raised.jobId,
          assignmentId,
          claimId: raised.id,
        },
      },
    ]);

    // 接受 / 拒绝按 recipientsFor 展开：组织单的 claim.requesterId 是
    // orgId（ADR 0007），发给每个管理员各一条——绝不能直接发给 orgId，
    // 也不打扰普通 Member（验收标准 1）
    await ctx.claims.refuse("w1", raised.id);
    expect(sent(ctx.notifier)).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId: raised.jobId,
          assignmentId,
          claimId: raised.id,
        },
      },
      {
        userId: "creator",
        event: {
          kind: "warrantyClaimResponded",
          jobId: raised.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
      {
        userId: "admin2",
        event: {
          kind: "warrantyClaimResponded",
          jobId: raised.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
    ]);
    expect(
      sent(ctx.notifier).filter(
        (n) => n.userId === org.id || n.userId === "m1",
      ),
    ).toHaveLength(0);
  });

  it("Organization 单另派返修：另派通知按 recipientsFor 展开给每个管理员各一条，普通 Member 与 orgId 不收（#3664）", async () => {
    const ctx = await setup();
    // 组织夹具照上面的组织单用例：creator 任 admin，admin2 第二个管理员，
    // m1 是普通 Member。
    await ctx.repo.createUser({
      id: "creator",
      phone: "+64210000010",
      role: "requester",
    });
    await ctx.repo.createUser({
      id: "admin2",
      phone: "+64210000011",
      role: "requester",
    });
    await ctx.repo.createUser({
      id: "m1",
      phone: "+64210000012",
      role: "requester",
    });
    const org = await ctx.repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "creator",
    );
    await ctx.repo.addOrganizationMember({
      orgId: org.id,
      userId: "admin2",
      role: "admin",
    });
    await ctx.repo.addOrganizationMember({
      orgId: org.id,
      userId: "m1",
      role: "member",
    });

    const assignmentId = await acceptOne(ctx.marketplace, org.id, "w1");
    const raised = await ctx.claims.raise(org.id, assignmentId, DESCRIPTION);
    await ctx.claims.refuse("w1", raised.id);
    await seedAssignee(ctx);
    await ctx.claims.assignRepair("operator-1", raised.id, "w2", "80.00");

    // 恰好性靠整组 toEqual：每个管理员各一条，事件只带 jobId、claimId
    expect(
      sent(ctx.notifier).filter(
        (n) => n.event.kind === "warrantyRepairReassigned",
      ),
    ).toEqual([
      {
        userId: "creator",
        event: {
          kind: "warrantyRepairReassigned",
          jobId: raised.jobId,
          claimId: raised.id,
        },
      },
      {
        userId: "admin2",
        event: {
          kind: "warrantyRepairReassigned",
          jobId: raised.jobId,
          claimId: raised.id,
        },
      },
    ]);
    // 不发给 orgId，也不打扰普通 Member（验收标准 1）
    expect(
      sent(ctx.notifier).filter(
        (n) => n.userId === org.id || n.userId === "m1",
      ),
    ).toHaveLength(0);
  });

  it("查 Requester 收件人失败：状态照常推进，只记一条日志（验收标准 2）", async () => {
    const ctx = await acceptedCtx();
    const { claims, notifier, repo, assignmentId } = ctx;
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const accepted = await claims.accept("w1", raised.id);
      expect(accepted.status).toBe("accepted");
      // 日志只带 kind 与 claimId（加错误名），通知没发出去
      expect(error.mock.calls).toEqual([
        [`notification warrantyClaimResponded ${raised.id}: TypeError`],
      ]);
      expect(sent(notifier)).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });

  it("publish 抛错：Claim 照常创建、状态照常流转，只记一条日志，后续步骤的通知照发（验收标准 2）", async () => {
    const ctx = await acceptedCtx();
    const { claims, notifier, repo, clock, assignmentId } = ctx;
    const assignment = await repo.getAssignment(assignmentId);
    assert(assignment !== undefined);
    vi.spyOn(notifier, "publish").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
      expect(raised.status).toBe("open");
      expect(error.mock.calls).toEqual([
        [`notification warrantyClaimRaised ${raised.id}: TypeError`],
      ]);
      expect(notifier.items).toHaveLength(0);

      // 一次失败不影响后面：接受的通知照发
      clock.advance(60_000);
      await claims.accept("w1", raised.id);
      expect(error.mock.calls).toEqual([
        [`notification warrantyClaimRaised ${raised.id}: TypeError`],
      ]);
      expect(sent(notifier)).toEqual([
        {
          userId: "r1",
          event: {
            kind: "warrantyClaimResponded",
            jobId: assignment.jobId,
            claimId: raised.id,
            accepted: true,
          },
        },
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("另派确认已动账后通知失败：确认照常成功、两条账已记，只记一条日志（验收标准 2）", async () => {
    const ctx = await assignedRepairCtx();
    const { claims, notifier, repo, raised, clock } = ctx;
    await claims.submitAssignedRepair("w2", raised.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    vi.spyOn(notifier, "publish").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      clock.advance(60_000);
      const closed = await claims.confirm("r1", raised.id);
      expect(closed.status).toBe("closed");
      // 返修费两条账已经在通知之前落库（GUARANTEE → PAYABLE:w2 与
      // RECOVERY:w1 → GUARANTEE），通知失败不回滚
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore + 2);
      expect(error.mock.calls).toEqual([
        [`notification warrantyClaimClosed ${raised.id}: TypeError`],
      ]);
      // 收件人互不拖累：w2 的 warrantyClaimClosed 失败只记日志，w1 的
      // warrantyRecoveryRecorded（#3516）照发
      const last = sent(notifier).at(-1);
      assert(last !== undefined);
      expect(last).toEqual({
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      });
    } finally {
      error.mockRestore();
    }
  });

  it("不注入 notifier 照常成功：四步命令不报错、正常关闭", async () => {
    const base = await setup();
    // 与 setup 里那个分开：不带 notifier 的门面（可选依赖缺省）
    const claims = createWarrantyClaims({
      clock: base.clock,
      repo: base.repo,
      store: base.store,
      photos: base.photos,
    });
    const assignmentId = await acceptOne(base.marketplace);
    const raised = await claims.raise("r1", assignmentId, DESCRIPTION);
    base.clock.advance(60_000);
    expect((await claims.accept("w1", raised.id)).status).toBe("accepted");
    base.clock.advance(60_000);
    expect((await claims.submitRepair("w1", raised.id, { photos: [PNG_BYTES] })).status).toBe(
      "repairSubmitted",
    );
    base.clock.advance(60_000);
    const closed = await claims.confirm("r1", raised.id);
    expect(closed.status).toBe("closed");
    expect(await claims.listPending()).toEqual([]);
  });

  it("直接 guarantee（WAR-038，#3328）：原 Worker 收恰好一条 warrantyRecoveryRecorded，事件不带金额", async () => {
    const ctx = await refusedClaim();
    const { claims, notifier, raised, clock } = ctx;
    // 前置的 raise / refuse 两条照旧，guarantee 之前没有别的通知
    const afterRefuse = sent(notifier);
    expect(afterRefuse).toHaveLength(2);

    clock.advance(60_000);
    await claims.guarantee("operator-1", raised.id, "80.00");

    expect(sent(notifier)).toEqual([
      ...afterRefuse,
      {
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
    ]);
    // 金额不进事件（#27 的红线）：整组 toEqual 已锁形状，这里显式再断一次
    const recovery = sent(notifier).at(-1);
    assert(recovery !== undefined);
    expect("amount" in recovery.event).toBe(false);
  });

  it("财务确认 refund 裁决（WAR-038，#3328）：原 Worker 收恰好一条 warrantyRecoveryRecorded；发起 Dispute、提交裁决都不发", async () => {
    const ctx = await refusedClaim();
    const { claims, notifier, raised, clock } = ctx;
    await claims.raiseDispute("r1", raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    const submitted = await claims.submitDisputeVerdict(
      "operator-1",
      raised.id,
      { kind: "refund", amount: "80.00" },
    );
    // Recovery 还没记：Dispute 两步不发通知
    expect(sent(notifier)).toHaveLength(2);
    const submittedAt = submitted.submittedAt;
    if (submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }

    clock.advance(60_000);
    await claims.confirmDisputeVerdict("operator-2", raised.id, submittedAt);

    expect(sent(notifier)).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
      {
        userId: "r1",
        event: {
          kind: "warrantyClaimResponded",
          jobId: raised.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
      {
        userId: "w1",
        event: {
          kind: "warrantyRecoveryRecorded",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
    ]);
  });

  it("财务确认驳回裁决（驳回结案，没有 Recovery）：不发 warrantyRecoveryRecorded（WAR-038，#3328）", async () => {
    const ctx = await refusedClaim();
    const { claims, notifier, raised, clock } = ctx;
    await claims.raiseDispute("r1", raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    const submitted = await claims.submitDisputeVerdict(
      "operator-1",
      raised.id,
      { kind: "reject" },
    );
    const submittedAt = submitted.submittedAt;
    if (submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }

    clock.advance(60_000);
    await claims.confirmDisputeVerdict("operator-2", raised.id, submittedAt);

    // 确认驳回只留痕：通知停在 raise / refuse 的两条，没有 Recovery 一条
    expect(sent(notifier)).toEqual([
      {
        userId: "w1",
        event: {
          kind: "warrantyClaimRaised",
          jobId: raised.jobId,
          assignmentId: raised.assignmentId,
          claimId: raised.id,
        },
      },
      {
        userId: "r1",
        event: {
          kind: "warrantyClaimResponded",
          jobId: raised.jobId,
          claimId: raised.id,
          accepted: false,
        },
      },
    ]);
  });
});

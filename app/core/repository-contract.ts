import { beforeEach, describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";
import { AdditionalBonusDuplicateError } from "./additional-bonus";
import { effectiveFeeRates } from "./fee-rates";
import { PayoutLineAlreadySettledError } from "./payout-result";
import type { NewPayoutBatchLine } from "./ports";
import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { PRESET_CREDENTIAL_TYPES } from "./credential-type";
import { noShowGraceMinutesOf } from "./no-show";
import type { NewLedgerEntry } from "./ledger";
import { PAYMENT_FEE_ACCOUNT } from "./payment-fee";
import { maskNzBankAccount } from "../worker/bank-account";
import { isGrabRejectedError } from "./marketplace/assignments";
import { isJobPriceChangedError } from "./marketplace/job-price-changed";
import { preconditionOf } from "./marketplace/shared";
import { isPlausibleId } from "./ids";
import {
  recoveryActionLedgerEntry,
  type NewRecoveryAction,
} from "./recovery-actions";
import {
  CategoryNotFoundError,
  DuplicatePendingCredentialError,
  JobPhotosAlreadySavedError,
  JobSubmissionDuplicateError,
  OperatorPermissionNotAllowedError,
  OrganizationMemberExistsError,
  OrganizationNzbnTakenError,
  PaymentIntentConflictError,
  PhoneAlreadyRegisteredError,
  RatingAlreadyExistsError,
  RefundDispatchAttemptInvalidError,
  TopUpPaymentIntentConflictError,
} from "./ports";
import type {
  Assignment,
  AutoGrabRule,
  AssignmentPrecondition,
  AssignmentStatus,
  Category,
  CategorySnapshot,
  CompletionEvidence,
  CredentialType,
  Job,
  JobStatus,
  NewJob,
  NewRating,
  OtpChallenge,
  RatingSide,
  Rejection,
  Repository,
  TierRule,
  TopUp,
  WorkerAvailability,
  WorkerCredential,
  WorkerProfile,
  ExternalRefundRegistration,
  GatewayRefundEventInput,
  GatewayRefundEventRecord,
  GatewayRefundReplayHold,
  GatewayRefundVoidInput,
  GuaranteeOfflineTransfer,
} from "./ports";
import type { Cents } from "./money";
import type { SavedPaymentMethod } from "./ports/payments";
import { DEFAULT_TIER_RULES, TierRulesInvalidError } from "./tier";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
} from "./ports/open-phase";

/**
 * Repository 契约用例：同一套用例分别跑 InMemoryRepository
 * （app/core/fakes.test.ts）和 PostgresRepository
 * （app/db/postgres-repository.test.ts），证明两个实现行为一致（#6、ADR 0005）。
 * 本文件不是测试文件（名字不带 .test.），由各实现的测试文件调用；
 * 只依赖 core 的类型，不 import Drizzle 或 pg（ADR 0005：Drizzle 只在 app/db/）。
 */

/** 每个用例拿一个干净的仓库：make 建实例，reset 清掉上一条用例留下的数据。 */
export interface RepositoryHandle {
  repo: Repository;
  reset: () => Promise<void>;
}

/**
 * 无 Variation 快照的前置条件：本文件大部分用例的夹具都没有
 * Variation，两个 Variation 条件恒为「0 条、无待批准」；带 Variation
 * 的并发用例（#18）另行写字面量。
 */
function preWithoutVariations(
  status: AssignmentStatus,
  rejections: number,
): AssignmentPrecondition {
  return { status, rejections, variations: 0, variationPending: false, disputed: false };
}

const PUBLISHED_AT = new Date("2026-01-01T08:00:00.000Z");
const GRABBED_AT = new Date("2026-01-05T08:30:00.000Z");

/**
 * 轮询等条件成立（超时抛错），代替固定 sleep：PG 侧开始执行前
 * 要先走一次拿连接、拿锁的网络往返，时长不定。
 */
async function until(
  cond: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) {
      throw new Error("等待条件超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function newJob(n: number): NewJob {
  return {
    requesterId: `requester-${n}`,
    title: `Job ${n}`,
    description: { text: `description ${n}`, lang: "en" },
    price: 10_000 + n,
    timeWindow: {
      start: new Date("2026-01-05T09:00:00.000Z"),
      end: new Date("2026-01-05T12:00:00.000Z"),
    },
    status: "open",
    publishedAt: new Date(PUBLISHED_AT.getTime() + n * 60_000),
    // 一部分 Job 带地址（#163）：契约同时覆盖有地址和无地址两种形态。
    ...(n % 2 === 1
      ? {
          addressStreet: `2/${n} Queen St`,
          addressSuburb: "Ōtāhuhu",
          addressCity: "Auckland",
          addressPostcode: "1062",
        }
      : {}),
  };
}

/**
 * #479 的重叠拦截用例要可控的 Time Window：按当天 09:00Z 起的小时数
 * 取区间（newJob 默认是 [9,12)）。
 */
function newJobWithWindow(n: number, startHour: number, endHour: number): NewJob {
  const at = (hour: number) =>
    new Date(
      new Date("2026-01-05T09:00:00.000Z").getTime() + (hour - 9) * 3_600_000,
    );
  return { ...newJob(n), timeWindow: { start: at(startHour), end: at(endHour) } };
}

/** 契约用例的前置步骤：claim 失败说明实现有 bug，直接抛错终止用例。 */
async function claimOrFail(
  repo: Repository,
  jobId: string,
  workerId: string,
  limits?: { maxConcurrent: number },
): Promise<Assignment> {
  const assignment = await repo.claimJob(jobId, workerId, GRABBED_AT, limits);
  if (assignment === undefined) {
    throw new Error(`claimJob(${jobId}, ${workerId}) 意外返回 undefined`);
  }
  return assignment;
}

export function repositoryContract(
  name: string,
  make: () => Promise<RepositoryHandle>,
): void {
  describe(name, () => {
    let repo: Repository;

    beforeEach(async () => {
      const handle = await make();
      repo = handle.repo;
      await handle.reset();
    });

    it("saveJob 分配 id，getJob 把整条 Job（含时间、描述与地址）原样读回", async () => {
      const input = newJob(1);
      const saved = await repo.saveJob(input);
      expect(typeof saved.id).toBe("string");
      expect(saved).toEqual({ ...input, id: saved.id });
      expect(await repo.getJob(saved.id)).toEqual(saved);
    });

    it("不带地址的 Job 读回后没有四个地址键（值不是 undefined 的键）", async () => {
      const saved = await repo.saveJob(newJob(2));
      const read = await repo.getJob(saved.id);
      for (const key of [
        "addressStreet",
        "addressSuburb",
        "addressCity",
        "addressPostcode",
      ] as const) {
        expect(saved).not.toHaveProperty(key);
        expect(read).not.toHaveProperty(key);
      }
      const updated = await repo.updateJob({ ...saved, status: "grabbed" });
      expect(updated).not.toHaveProperty("addressStreet");
      expect(updated).not.toHaveProperty("addressSuburb");
      expect(updated).not.toHaveProperty("addressCity");
      expect(updated).not.toHaveProperty("addressPostcode");
    });

    it("查不存在的 id：getJob 与 getAssignment 都返回 undefined", async () => {
      expect(await repo.getJob("missing")).toBeUndefined();
      expect(await repo.getAssignment("missing")).toBeUndefined();
    });

    // 路由 id 直接进仓库（#325）：含 NUL 等控制字符的 id 在 PG 那侧是
    // invalid byte sequence 的 500，契约要求两个实现都按「不存在」返回
    // undefined、不抛错——修复前 PG 侧这组会红。
    it.each(controlChars)(
      "非法形状的 id（$label）：getJob 与 getAssignment 都返回 undefined，不抛错",
      async ({ value }) => {
        await expect(repo.getJob(value)).resolves.toBeUndefined();
        await expect(repo.getAssignment(value)).resolves.toBeUndefined();
      },
    );

    // 通知页取标题（#1052）：一页通知只查一次 getJobTitles，不存在的
    //（Job 已删除等脏数据）与形状非法的 id 按不存在处理，调用方拿不到
    // 就回落显示编号，不能因此 500。
    it("getJobTitles：结果只含存在的 Job 的 id→title；不存在的、形状非法的、重复的 id 不在结果里也不抛错", async () => {
      const first = await repo.saveJob(newJob(11));
      const second = await repo.saveJob(newJob(12));
      const titles = await repo.getJobTitles([
        first.id,
        "missing-job",
        "\u0000bad id",
        first.id,
        second.id,
      ]);
      expect(titles).toEqual(
        new Map([
          [first.id, "Job 11"],
          [second.id, "Job 12"],
        ]),
      );
    });

    it("getJobTitles：空数组返回空 Map", async () => {
      const titles = await repo.getJobTitles([]);
      expect(titles.size).toBe(0);
    });

    // 同 getJob 的口径（#325）：通知 params 是库里的 jsonb，坏行可以带
    // 任意串进来（e2e 翻页用例就直插过任意 jobId），形状非法的按
    // 「不存在」处理，不能让通知页 500。
    it.each(controlChars)(
      "非法形状的 id（$label）：getJobTitles 返回空 Map，不抛错",
      async ({ value }) => {
        const titles = await repo.getJobTitles([value]);
        expect(titles.size).toBe(0);
      },
    );

    // 通知文案带城区（#3314，NOTI-006）：一页通知只查一次
    // getJobSuburbs。口径同 getJobTitles——不存在的、形状非法的 id 不进
    // 结果也不抛错；suburb 为空（未填地址，newJob 的偶数号不带地址）的
    // Job 同样不进结果，调用方回落不带城区的文案。
    it("getJobSuburbs：结果只含有城区的 Job 的 id→suburb；不存在的、形状非法的、重复的 id 与无城区的 Job 不在结果里也不抛错", async () => {
      const withSuburb = await repo.saveJob(newJob(11));
      const withoutSuburb = await repo.saveJob(newJob(12));
      const suburbs = await repo.getJobSuburbs([
        withSuburb.id,
        withoutSuburb.id,
        "missing-job",
        "\u0000bad id",
        withSuburb.id,
      ]);
      expect(suburbs).toEqual(new Map([[withSuburb.id, "Ōtāhuhu"]]));
    });

    it("getJobSuburbs：空数组返回空 Map", async () => {
      const suburbs = await repo.getJobSuburbs([]);
      expect(suburbs.size).toBe(0);
    });

    // 同 getJobTitles 的口径（#325）：形状非法的 id 按「不存在」处理，
    // 不能让通知页 500。
    it.each(controlChars)(
      "非法形状的 id（$label）：getJobSuburbs 返回空 Map，不抛错",
      async ({ value }) => {
        const suburbs = await repo.getJobSuburbs([value]);
        expect(suburbs.size).toBe(0);
      },
    );

    // 批量取付款记录（#1409，#695 拆 4d-1/7）：Requester 列表一次取一页
    // 的付款记录，免得逐张调 getJobPayment。口径同 getJobTitles——不存在
    // 的（含形状非法的）与重复的 id 按不存在处理，不能让列表页 500。
    it("getJobPayments：结果只含有付款记录的 Job，记录与 getJobPayment 读回的一致；不存在的、形状非法的、重复的 id 不进结果也不抛错", async () => {
      const customer: SavedPaymentMethod = {
        customerId: "cus_1409_org",
        paymentMethodId: "pm_1409_card",
      };
      // 三条付款记录各处一种状态、各带一组可选字段：pending（有 intent
      // 与 customer）、failed（有 failureReason）、succeeded。
      const first = await repo.saveJobAwaitingPayment(newJob(11), {
        price: 10_011,
        fee: 511,
        customer,
      });
      await repo.setJobPaymentIntent(first.id, "pi_1409_pending");
      const second = await repo.saveJobAwaitingPayment(newJob(12), {
        price: 10_012,
        fee: 512,
      });
      await repo.setJobPaymentIntent(second.id, "pi_1409_failed");
      expect(await repo.settleJobPayment(second.id, "failed", [], "card_declined")).toBe(true);
      const third = await repo.saveJobAwaitingPayment(newJob(13), {
        price: 10_013,
        fee: 513,
      });
      expect(await repo.settleJobPayment(third.id, "succeeded", [])).toBe(true);
      // 走 saveJob 落的 Job 没有付款记录
      const plain = await repo.saveJob(newJob(14));

      const payments = await repo.getJobPayments([
        first.id,
        "missing-job",
        "\u0000bad id",
        first.id,
        second.id,
        third.id,
        plain.id,
      ]);

      expect(payments).toBeInstanceOf(Map);
      expect([...payments.keys()].sort()).toEqual(
        [first.id, second.id, third.id].sort(),
      );
      expect(payments.get(first.id)).toMatchObject({
        jobId: first.id,
        price: 10_011,
        fee: 511,
        status: "pending",
        paymentIntentId: "pi_1409_pending",
        customer,
      });
      expect(payments.get(second.id)).toMatchObject({
        jobId: second.id,
        status: "failed",
        paymentIntentId: "pi_1409_failed",
        failureReason: "card_declined",
      });
      expect(payments.get(third.id)).toMatchObject({
        jobId: third.id,
        status: "succeeded",
      });
      // 与逐张 getJobPayment 读回的完全一致（含可选字段有没有键）
      for (const job of [first, second, third]) {
        expect(payments.get(job.id)).toEqual(await repo.getJobPayment(job.id));
      }

      // 返回的是副本：改它不动存储
      const record = payments.get(first.id);
      if (record === undefined) throw new Error("第一条付款记录不在结果里");
      record.status = "failed";
      record.customer = { customerId: "cus_hacked", paymentMethodId: "pm_hacked" };
      expect(await repo.getJobPayment(first.id)).toMatchObject({
        status: "pending",
        customer,
      });
    });

    it("getJobPayments：空数组返回空 Map", async () => {
      const payments = await repo.getJobPayments([]);

      expect(payments).toBeInstanceOf(Map);
      expect(payments.size).toBe(0);
    });

    // 同 getRating 的口径（#325）：接口不假设调用方传什么，五类恶意
    // 输入（控制字符、斜杠反斜杠、协议与 @、非 ASCII 近形、空串与超长）
    // 与非字符串都按「不存在」处理——含 NUL 的串直接进 PG 会抛 invalid
    // byte sequence。
    it.each(allMaliciousStrings)(
      "非法形状的 id（$label）：getJobPayments 返回空 Map，不抛错",
      async ({ value }) => {
        const payments = await repo.getJobPayments([value]);

        expect(payments.size).toBe(0);
      },
    );

    it.each(nonStrings)(
      "非字符串的 id（$label）：getJobPayments 返回空 Map，不抛错",
      async ({ value }) => {
        const payments = await repo.getJobPayments([value as string]);

        expect(payments.size).toBe(0);
      },
    );

    it("saveJob 带 category 快照（含 Price Guide）原样读回；updateJob 覆盖后快照仍在", async () => {
      const snapshot: CategorySnapshot = {
        categoryId: "plumbing",
        callOutFee: 8_000,
        minPhotos: 2,
        priceGuide: { min: 15_000, max: 60_000 },
        warrantyDays: 90,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
      };
      const input = { ...newJob(1), category: snapshot };
      const saved = await repo.saveJob(input);
      expect(saved).toEqual({ ...input, id: saved.id });
      expect(await repo.getJob(saved.id)).toEqual(saved);

      const updated = await repo.updateJob({ ...saved, status: "grabbed" });
      expect(updated.category).toEqual(snapshot);
      expect(await repo.getJob(saved.id)).toEqual(updated);
    });

    it("saveJob 带 paymentFeeRate 的 category 快照原样读回；updateJob 覆盖后仍在（#2939）", async () => {
      const snapshot: CategorySnapshot = {
        categoryId: "plumbing",
        callOutFee: 8_000,
        minPhotos: 2,
        warrantyDays: 90,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
        paymentFeeRate: { bps: 300, fixed: 50 },
      };
      const input = { ...newJob(1), category: snapshot };
      const saved = await repo.saveJob(input);
      expect(saved).toEqual({ ...input, id: saved.id });
      expect(await repo.getJob(saved.id)).toEqual(saved);

      const updated = await repo.updateJob({ ...saved, status: "grabbed" });
      expect(updated.category).toEqual(snapshot);
      expect(await repo.getJob(saved.id)).toEqual(updated);
    });

    it("不带 paymentFeeRate 的旧 Job 快照读回也没有该键（#2939 不追溯）", async () => {
      const snapshot: CategorySnapshot = {
        categoryId: "plumbing",
        callOutFee: 8_000,
        minPhotos: 2,
        warrantyDays: 90,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
      };
      const input = { ...newJob(2), category: snapshot };
      const saved = await repo.saveJob(input);
      expect(saved.category).not.toHaveProperty("paymentFeeRate");
      const read = await repo.getJob(saved.id);
      expect(read?.category).not.toHaveProperty("paymentFeeRate");

      const updated = await repo.updateJob({ ...saved, status: "grabbed" });
      expect(updated.category).not.toHaveProperty("paymentFeeRate");
    });

    it("不带 category 快照的 Job 读回没有 category 键（旧 Job 形态）", async () => {
      const saved = await repo.saveJob(newJob(2));
      const read = await repo.getJob(saved.id);
      expect(saved).not.toHaveProperty("category");
      expect(read).not.toHaveProperty("category");
    });

    it("saveJob 带 requiredEquipment 原样读回；没给（旧 Job）时读回没有该键；updateJob 覆盖、清空都生效", async () => {
      // 没给 requiredEquipment：读回没有该键（不是 [] 也不是 null）。
      const plain = await repo.saveJob(newJob(1));
      expect("requiredEquipment" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      const equipped = await repo.saveJob({
        ...newJob(2),
        requiredEquipment: ["ute", "trailer"],
      });
      expect(equipped.requiredEquipment).toEqual(["ute", "trailer"]);
      expect(await repo.getJob(equipped.id)).toEqual(equipped);

      // 空数组 = 明确不要求，原样存取，不归一成「没有键」。
      const none = await repo.saveJob({ ...newJob(3), requiredEquipment: [] });
      expect(none.requiredEquipment).toEqual([]);
      expect(await repo.getJob(none.id)).toEqual(none);

      // updateJob 换一组、再清掉（键消失，与 NULL 对齐）。
      const swapped = await repo.updateJob({
        ...equipped,
        requiredEquipment: ["van"],
      });
      expect(swapped.requiredEquipment).toEqual(["van"]);
      expect(await repo.getJob(equipped.id)).toEqual(swapped);
      const { requiredEquipment: _requiredEquipment, ...bare } = swapped;
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(equipped.id)).toEqual(bare);
    });

    it("saveJob 带 requiredCredentials 原样读回；没给（旧 Job）时读回没有该键；updateJob 覆盖、清空都生效（#498）", async () => {
      // 没给 requiredCredentials：读回没有该键（不是 [] 也不是 null）。
      const plain = await repo.saveJob(newJob(1));
      expect("requiredCredentials" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      const licensed = await repo.saveJob({
        ...newJob(2),
        requiredCredentials: ["electrician", "police-vetting"],
      });
      expect(licensed.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
      expect(await repo.getJob(licensed.id)).toEqual(licensed);

      // 空数组 = 明确不要求，原样存取，不归一成「没有键」。
      const none = await repo.saveJob({
        ...newJob(3),
        requiredCredentials: [],
      });
      expect(none.requiredCredentials).toEqual([]);
      expect(await repo.getJob(none.id)).toEqual(none);

      // updateJob 换一组、再清掉（键消失，与 NULL 对齐）。
      const swapped = await repo.updateJob({
        ...licensed,
        requiredCredentials: ["driver-license"],
      });
      expect(swapped.requiredCredentials).toEqual(["driver-license"]);
      expect(await repo.getJob(licensed.id)).toEqual(swapped);
      const { requiredCredentials: _requiredCredentials, ...bare } = swapped;
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(licensed.id)).toEqual(bare);
    });

    it("saveJob 带送货字段（送达地址、Pickup Reference、尺寸、重量）原样读回；没给（旧 Job）时读回没有这些键；updateJob 清空生效（#473）", async () => {
      // 没给送货字段：读回没有这些键（旧 Job 形态）。
      const plain = await repo.saveJob(newJob(1));
      for (const key of [
        "dropoffStreet",
        "dropoffSuburb",
        "dropoffCity",
        "dropoffPostcode",
        "pickupReference",
        "cargoSize",
        "cargoWeightKg",
      ] as const) {
        expect(key in plain).toBe(false);
      }
      expect(await repo.getJob(plain.id)).toEqual(plain);

      const delivery = await repo.saveJob({
        ...newJob(2),
        dropoffStreet: "88 Anzac Ave",
        dropoffSuburb: "Auckland Central",
        dropoffCity: "Auckland",
        dropoffPostcode: "1010",
        pickupReference: "PKG-772019",
        cargoSize: "Fits in a station wagon",
        cargoWeightKg: 12,
      });
      expect(delivery).toMatchObject({
        dropoffStreet: "88 Anzac Ave",
        dropoffSuburb: "Auckland Central",
        dropoffCity: "Auckland",
        dropoffPostcode: "1010",
        pickupReference: "PKG-772019",
        cargoSize: "Fits in a station wagon",
        cargoWeightKg: 12,
      });
      // toEqual 整体比较：cargoWeightKg 在 PG 读回是 number，形状要一致。
      expect(await repo.getJob(delivery.id)).toEqual(delivery);

      // updateJob 清掉全部送货字段（键消失，与 NULL 对齐）。
      const {
        dropoffStreet: _s,
        dropoffSuburb: _su,
        dropoffCity: _c,
        dropoffPostcode: _p,
        pickupReference: _r,
        cargoSize: _sz,
        cargoWeightKg: _kg,
        ...bare
      } = delivery;
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(delivery.id)).toEqual(bare);
    });

    it("saveJob 带取货/送达坐标原样读回；没给坐标（旧 Job）时读回没有这些键；只给一组时另一组读回不存在（#1830）", async () => {
      // 没给坐标：读回没有这四个键（旧 Job 形态）。
      const plain = await repo.saveJob(newJob(1));
      for (const key of [
        "addressLat",
        "addressLng",
        "dropoffLat",
        "dropoffLng",
      ] as const) {
        expect(key in plain).toBe(false);
      }
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 只给取货坐标：原样读回，送达两个键不存在。
      const pickupOnly = await repo.saveJob({
        ...newJob(2),
        addressLat: -36.8485,
        addressLng: 174.7633,
      });
      expect(pickupOnly).toMatchObject({
        addressLat: -36.8485,
        addressLng: 174.7633,
      });
      expect("dropoffLat" in pickupOnly).toBe(false);
      expect("dropoffLng" in pickupOnly).toBe(false);
      expect(await repo.getJob(pickupOnly.id)).toEqual(pickupOnly);

      // 只给送达坐标：对称，取货两个键不存在。
      const dropoffOnly = await repo.saveJob({
        ...newJob(3),
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      expect(dropoffOnly).toMatchObject({
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      expect("addressLat" in dropoffOnly).toBe(false);
      expect("addressLng" in dropoffOnly).toBe(false);
      expect(await repo.getJob(dropoffOnly.id)).toEqual(dropoffOnly);

      // 四个都给：原样读回（double precision 读回是 number，toEqual 比较）。
      const both = await repo.saveJob({
        ...newJob(4),
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      expect(both).toMatchObject({
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      expect(await repo.getJob(both.id)).toEqual(both);
    });

    it("updateJob 不碰坐标：传入带不同坐标的、去掉坐标键的 Job 都不改已存坐标；清空后再传旧 Job 也不写回（#1831）", async () => {
      const saved = await repo.saveJob({
        ...newJob(1),
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });

      // 带别的坐标（可能是别的 Job 的地址）写回：整体覆盖但不覆盖坐标。
      const withOtherCoordinates = await repo.updateJob({
        ...saved,
        addressLat: -45.0312,
        addressLng: 168.6626,
      });
      expect(withOtherCoordinates).toEqual(saved);

      // 坐标键缺失的副本（旧 Job 形态、或清空后读回的形态）：也不写回。
      const bare: Job = { ...saved };
      delete bare.addressLat;
      delete bare.addressLng;
      delete bare.dropoffLat;
      delete bare.dropoffLng;
      const withBareCopy = await repo.updateJob({ ...bare, title: "改了标题" });
      expect(withBareCopy).toEqual({ ...saved, title: "改了标题" });

      // 90 天清理清空后，传旧 Job（带坐标）updateJob：坐标不回来。
      expect(await repo.clearJobCoordinates([saved.id])).toBe(1);
      const cleared = await repo.getJob(saved.id);
      if (cleared === undefined) throw new Error("前置：Job 要读得到");
      for (const key of [
        "addressLat",
        "addressLng",
        "dropoffLat",
        "dropoffLng",
      ] as const) {
        expect(key in cleared).toBe(false);
      }
      const writtenBack = await repo.updateJob(saved);
      // 标题等非坐标字段照传入的 Job 整体覆盖（上面改过的标题被写回），
      // 只有坐标不写回。
      expect(writtenBack).toEqual({ ...cleared, title: saved.title });
      expect(await repo.getJob(saved.id)).toEqual({
        ...cleared,
        title: saved.title,
      });
    });

    it("transitionOpenJobWithEntries 整体覆盖不碰坐标：坐标键缺失、带别的坐标的旧副本推进后坐标原样（#1831）", async () => {
      const saved = await repo.saveJob({
        ...newJob(2),
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      const stale = await repo.getJob(saved.id);
      if (stale === undefined) throw new Error("前置：Job 要读得到");
      // 隐藏前读出的副本没有坐标键（同 updateJob 的 hiddenAt 用例口径）。
      const bare: Job = { ...stale };
      delete bare.addressLat;
      delete bare.addressLng;
      delete bare.dropoffLat;
      delete bare.dropoffLng;

      const cancelled = await repo.transitionOpenJobWithEntries(
        {
          ...bare,
          // 可能混入了别的 Job 地址的坐标：不采信。
          addressLat: -45.0312,
          addressLng: 168.6626,
          status: "cancelled",
        },
        { status: "open", price: stale.price },
        [],
      );
      const expected: Job = { ...saved, status: "cancelled" };
      expect(cancelled).toEqual(expected);
      expect(await repo.getJob(saved.id)).toEqual(expected);
    });

    it("clearJobCoordinates 清掉四个坐标字段，其余字段原样读回；返回原来有坐标的条数（#1831）", async () => {
      const saved = await repo.saveJob({
        ...newJob(1),
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });

      expect(await repo.clearJobCoordinates([saved.id])).toBe(1);

      // 清完的对象 = 原对象去掉四个坐标键：toEqual 整体对照，标题、价格、
      // 地址文字等其他字段都在比较范围内。
      const expected: Job = { ...saved };
      delete expected.addressLat;
      delete expected.addressLng;
      delete expected.dropoffLat;
      delete expected.dropoffLng;
      const read = await repo.getJob(saved.id);
      expect(read).toEqual(expected);
      expect(read).not.toHaveProperty("addressLat");
      expect(read).not.toHaveProperty("addressLng");
      expect(read).not.toHaveProperty("dropoffLat");
      expect(read).not.toHaveProperty("dropoffLng");
    });

    it("clearJobCoordinates 只有一组坐标的 Job 也算 1 条，不在 ids 里的不动（#1831）", async () => {
      const pickupOnly = await repo.saveJob({
        ...newJob(1),
        addressLat: -36.8485,
        addressLng: 174.7633,
      });
      const dropoffOnly = await repo.saveJob({
        ...newJob(2),
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });
      const untouched = await repo.saveJob({
        ...newJob(3),
        addressLat: -36.8485,
        addressLng: 174.7633,
      });

      expect(
        await repo.clearJobCoordinates([pickupOnly.id, dropoffOnly.id]),
      ).toBe(2);

      const expectedPickup: Job = { ...pickupOnly };
      delete expectedPickup.addressLat;
      delete expectedPickup.addressLng;
      const expectedDropoff: Job = { ...dropoffOnly };
      delete expectedDropoff.dropoffLat;
      delete expectedDropoff.dropoffLng;
      expect(await repo.getJob(pickupOnly.id)).toEqual(expectedPickup);
      expect(await repo.getJob(dropoffOnly.id)).toEqual(expectedDropoff);
      // 不在 ids 里的保持原样
      expect(await repo.getJob(untouched.id)).toEqual(untouched);
    });

    it("clearJobCoordinates 重复调用返回 0，数据不变；空数组返回 0；不存在的 id 不报错（#1831）", async () => {
      const saved = await repo.saveJob({
        ...newJob(1),
        addressLat: -36.8485,
        addressLng: 174.7633,
        dropoffLat: -36.8981,
        dropoffLng: 174.9135,
      });

      expect(await repo.clearJobCoordinates([])).toBe(0);
      expect(await repo.clearJobCoordinates([saved.id])).toBe(1);
      const afterFirst = await repo.getJob(saved.id);

      expect(await repo.clearJobCoordinates([saved.id])).toBe(0);
      expect(await repo.clearJobCoordinates(["missing-job"])).toBe(0);
      expect(await repo.getJob(saved.id)).toEqual(afterFirst);
    });

    it("requiredEquipment 读回和保存返回的数组改了不影响已存数据（两侧都是副本）", async () => {
      const saved = await repo.saveJob({
        ...newJob(1),
        requiredEquipment: ["ute", "trailer"],
      });
      // 改 saveJob 返回的数组（?? [] 兜底：键缺失时下面的读回断言会红）。
      const fromSave = saved.requiredEquipment ?? [];
      fromSave.push("van");
      expect((await repo.getJob(saved.id))?.requiredEquipment).toEqual([
        "ute",
        "trailer",
      ]);
      // 再改 getJob 读回的数组。
      const read = await repo.getJob(saved.id);
      const fromRead = read?.requiredEquipment ?? [];
      fromRead.length = 0;
      expect((await repo.getJob(saved.id))?.requiredEquipment).toEqual([
        "ute",
        "trailer",
      ]);
    });

    it("requiredCredentials 读回和保存返回的数组改了不影响已存数据（两侧都是副本）（#498）", async () => {
      const saved = await repo.saveJob({
        ...newJob(1),
        requiredCredentials: ["electrician", "police-vetting"],
      });
      // 改 saveJob 返回的数组（?? [] 兜底：键缺失时下面的读回断言会红）。
      const fromSave = saved.requiredCredentials ?? [];
      fromSave.push("driver-license");
      expect((await repo.getJob(saved.id))?.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
      // 再改 getJob 读回的数组。
      const read = await repo.getJob(saved.id);
      const fromRead = read?.requiredCredentials ?? [];
      fromRead.length = 0;
      expect((await repo.getJob(saved.id))?.requiredCredentials).toEqual([
        "electrician",
        "police-vetting",
      ]);
    });

    it("saveJob 没给 expiryReminderSentAt（旧 Job）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 清空都生效（#392）", async () => {
      const plain = await repo.saveJob(newJob(4));
      expect("expiryReminderSentAt" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 提醒规则经条件更新记时间（#392）：entries 为空，只改 Job 行
      const remindedAt = new Date("2026-01-04T09:00:00.000Z");
      const recorded = await repo.transitionOpenJobWithEntries(
        { ...plain, expiryReminderSentAt: remindedAt },
        { status: "open", price: plain.price },
        [],
      );
      expect(recorded).toEqual({ ...plain, expiryReminderSentAt: remindedAt });
      expect(await repo.getJob(plain.id)).toEqual(recorded);

      // 不带该键再整体覆盖：列清回 NULL，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("saveJob 没给 newJobPushedAt（旧 Job）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 清空都生效（#825）", async () => {
      const plain = await repo.saveJob(newJob(6));
      expect("newJobPushedAt" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 新 Job 推送规则经条件更新记时间（#825）：entries 为空，只改 Job 行
      const pushedAt = new Date("2026-01-04T09:05:00.000Z");
      const recorded = await repo.transitionOpenJobWithEntries(
        { ...plain, newJobPushedAt: pushedAt },
        { status: "open", price: plain.price },
        [],
      );
      expect(recorded).toEqual({ ...plain, newJobPushedAt: pushedAt });
      expect(await repo.getJob(plain.id)).toEqual(recorded);

      // 不带该键再整体覆盖：列清回 NULL，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("saveJob 没给 reopenedAt（旧 Job / 未重新放出）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 清空都生效（#2554）", async () => {
      const plain = await repo.saveJob(newJob(12));
      expect("reopenedAt" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 重新放出经条件更新记时间（#2554）：entries 为空，只改 Job 行
      const reopenedAt = new Date("2026-01-04T09:10:00.000Z");
      const reopened = await repo.transitionOpenJobWithEntries(
        { ...plain, reopenedAt },
        { status: "open", price: plain.price },
        [],
      );
      expect(reopened).toEqual({ ...plain, reopenedAt });
      expect(await repo.getJob(plain.id)).toEqual(reopened);
      if (reopened === undefined) {
        throw new Error("transitionOpenJobWithEntries 意外返回 undefined");
      }

      // 改读回副本的时间不影响存储（存取都复制，copyJob 深拷贝）
      const fetched = await repo.getJob(plain.id);
      expect(fetched?.reopenedAt).toEqual(reopenedAt);
      if (fetched !== undefined) {
        fetched.reopenedAt = new Date("2026-01-04T10:10:00.000Z");
      }
      expect(await repo.getJob(plain.id)).toEqual(reopened);

      // 带值整体覆盖也写进库
      expect(await repo.updateJob(reopened)).toEqual(reopened);
      expect(await repo.getJob(plain.id)).toEqual(reopened);

      // 不带该键再整体覆盖：列清回 NULL，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("saveJob 没给 originalTimeWindowEnd（旧 Job / 未重新放出）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 清空都生效（#2554）", async () => {
      const plain = await repo.saveJob(newJob(13));
      expect("originalTimeWindowEnd" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 重新放出时记第一次延长前的原结束时间（#2554）：entries 为空，只改 Job 行
      const originalEnd = new Date("2026-01-05T12:00:00.000Z");
      const withOriginal = await repo.transitionOpenJobWithEntries(
        { ...plain, originalTimeWindowEnd: originalEnd },
        { status: "open", price: plain.price },
        [],
      );
      expect(withOriginal).toEqual({ ...plain, originalTimeWindowEnd: originalEnd });
      expect(await repo.getJob(plain.id)).toEqual(withOriginal);
      if (withOriginal === undefined) {
        throw new Error("transitionOpenJobWithEntries 意外返回 undefined");
      }

      // 改读回副本的时间不影响存储（存取都复制，copyJob 深拷贝）
      const fetched = await repo.getJob(plain.id);
      expect(fetched?.originalTimeWindowEnd).toEqual(originalEnd);
      if (fetched !== undefined) {
        fetched.originalTimeWindowEnd = new Date("2026-01-05T13:00:00.000Z");
      }
      expect(await repo.getJob(plain.id)).toEqual(withOriginal);

      // 带值整体覆盖也写进库
      expect(await repo.updateJob(withOriginal)).toEqual(withOriginal);
      expect(await repo.getJob(plain.id)).toEqual(withOriginal);

      // 不带该键再整体覆盖：列清回 NULL，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("saveJob 没给 expiryReminderAttempts（旧 Job）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 保留都生效（#1533 拆 1/4）", async () => {
      const plain = await repo.saveJob(newJob(7));
      expect("expiryReminderAttempts" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 过期提醒规则经条件更新记轮数（#1533）：entries 为空，只改 Job 行
      const withAttempts: Job = { ...plain, expiryReminderAttempts: 2 };
      const reminded = await repo.transitionOpenJobWithEntries(
        withAttempts,
        { status: "open", price: plain.price },
        [],
      );
      expect(reminded).toEqual(withAttempts);
      expect(await repo.getJob(plain.id)).toEqual(reminded);

      // 整行更新带上该键：值保留（持久化在库里，重启不清零）
      expect(await repo.updateJob(withAttempts)).toEqual(withAttempts);
      expect(await repo.getJob(plain.id)).toEqual(withAttempts);

      // 不带该键再整体覆盖：列写回 0，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("saveJob 没给 expiryReminderLastAttemptAt（旧 Job）时读回没有该键；transitionOpenJobWithEntries 写入、updateJob 保留都生效（#3756）", async () => {
      const plain = await repo.saveJob(newJob(8));
      expect("expiryReminderLastAttemptAt" in plain).toBe(false);
      expect(await repo.getJob(plain.id)).toEqual(plain);

      // 过期提醒规则经条件更新记上次尝试时间（#3756）：entries 为空，
      // 只改 Job 行
      const lastAttemptAt = new Date("2026-01-04T09:30:00.000Z");
      const withLastAttempt: Job = {
        ...plain,
        expiryReminderLastAttemptAt: lastAttemptAt,
      };
      const attempted = await repo.transitionOpenJobWithEntries(
        withLastAttempt,
        { status: "open", price: plain.price },
        [],
      );
      expect(attempted).toEqual(withLastAttempt);
      expect(await repo.getJob(plain.id)).toEqual(withLastAttempt);

      // 整行更新带上该键：值保留（持久化在库里，重启不清零）
      expect(await repo.updateJob(withLastAttempt)).toEqual(withLastAttempt);
      expect(await repo.getJob(plain.id)).toEqual(withLastAttempt);

      // 不带该键再整体覆盖：列清回 NULL，键消失（与旧 Job 形态对齐）
      const bare: Job = { ...plain };
      expect(await repo.updateJob(bare)).toEqual(bare);
      expect(await repo.getJob(plain.id)).toEqual(bare);
    });

    it("listCategories 包含全部预置（参数一致）且按 sortOrder 升序", async () => {
      const list = await repo.listCategories();
      const presetIds = new Set(PRESET_CATEGORIES.map((c) => c.id));
      for (const preset of PRESET_CATEGORIES) {
        // 预置定义不带 noShowGraceMinutes（#2544）：PG 迁移 0092 回填 30，
        // fake 构造时补同值，读回都带默认。
        expect(list.find((c) => c.id === preset.id), preset.id).toEqual({
          ...preset,
          noShowGraceMinutes: 30,
        });
      }
      // 只看预置行的顺序：自建的 test- 行不该插进去打断 1–15。
      expect(list.filter((c) => presetIds.has(c.id)).map((c) => c.id)).toEqual(
        PRESET_CATEGORIES.map((c) => c.id),
      );
      // 整表按 sortOrder 升序（含自建行）。
      const sortOrders = list.map((c) => c.sortOrder);
      expect(sortOrders).toEqual([...sortOrders].sort((a, b) => a - b));
    });

    it("getCategory 查不存在的返回 undefined", async () => {
      expect(await repo.getCategory("missing")).toBeUndefined();
    });

    // 同上（#325）：控制字符的 categoryId 不进数据库，直接当「不存在」。
    it.each(controlChars)(
      "非法形状的 categoryId（$label）：getCategory 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(repo.getCategory(value)).resolves.toBeUndefined();
      },
    );

    it("saveCategory 按 id 新增 / 覆盖：getCategory 原样读回，覆盖时 Price Guide、names 与 requiredCredential 可清空", async () => {
      // 契约自建的行用 test- 前缀 + 随机 id：不覆盖预置，且 categories
      // 不进 reset（迁移预置不能被清），残留行不能影响其他用例。
      const id = `test-${crypto.randomUUID()}`;
      const category: Category = {
        id,
        sortOrder: 900,
        callOutFee: 4_000,
        minPhotos: 3,
        priceGuide: { min: 8_000, max: 20_000 },
        names: { en: "Test trade", "zh-CN": "测试类目" },
        warrantyDays: 14,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        requiredCredential: "plumber",
        active: true,
        // NOT NULL 列（#2544）：读回总是带值，fixtures 显式写 30 才能整对象相等。
        noShowGraceMinutes: 30,
      };
      expect(await repo.saveCategory(category)).toEqual(category);
      expect(await repo.getCategory(id)).toEqual(category);
      // listCategories 同样原样带回 names（#361）。
      expect((await repo.listCategories()).find((c) => c.id === id)).toEqual(
        category,
      );

      // 覆盖：改参数、停用、Price Guide / names / requiredCredential 清空
      //（读回没有这三个键；不设时对象上不能留 undefined 值的键）。
      const updated: Category = {
        id,
        sortOrder: 900,
        callOutFee: 8_000,
        minPhotos: 3,
        warrantyDays: 14,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: false,
        noShowGraceMinutes: 30,
      };
      expect(await repo.saveCategory(updated)).toEqual(updated);
      const read = await repo.getCategory(id);
      expect(read).toEqual(updated);
      expect(read).not.toHaveProperty("priceGuide");
      expect(read).not.toHaveProperty("names");
      expect(read).not.toHaveProperty("requiredCredential");
    });

    it("createCategory 只插入：新 id 建成读回一致（含 names），已有 id（含预置）返回 duplicate-id 且不动原行", async () => {
      const id = `test-${crypto.randomUUID()}`;
      const category: Category = {
        id,
        sortOrder: 901,
        callOutFee: 4_000,
        minPhotos: 3,
        priceGuide: { min: 8_000, max: 20_000 },
        names: { en: "Test trade", "zh-CN": "测试类目" },
        warrantyDays: 14,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: true,
        noShowGraceMinutes: 30,
      };
      expect(await repo.createCategory(category)).toEqual({
        ok: true,
        category,
      });
      expect(await repo.getCategory(id)).toEqual(category);

      // 同 id 再建（改掉参数）：返回 duplicate-id，已有行保持第一次的值。
      const conflicting: Category = {
        ...category,
        callOutFee: 9_999,
        active: false,
      };
      expect(await repo.createCategory(conflicting)).toEqual({
        ok: false,
        reason: "duplicate-id",
      });
      expect(await repo.getCategory(id)).toEqual(category);

      // 预置行同理（plumbing）：覆盖预置类目的企图被拒绝，原行不动。
      const plumbing = await repo.getCategory("plumbing");
      if (plumbing === undefined) {
        throw new Error("预置 plumbing 不存在：迁移 / fake 预置被破坏");
      }
      expect(
        await repo.createCategory({
          ...plumbing,
          callOutFee: 1_234,
          names: { en: "Overwrite attempt" },
        }),
      ).toEqual({ ok: false, reason: "duplicate-id" });
      expect(await repo.getCategory("plumbing")).toEqual(plumbing);
    });

    // #2544：宽限分钟数不传时新建读回默认 30（PG 列默认值 / fake 同语义），
    // 保存 45 读回 45；再覆盖保存不带字段保留 45（PG 不写键、不动该列），
    // 不能悄悄改回默认。
    it("No-show 宽限分钟：新建不传读回 30，保存 45 读回 45，再覆盖不传保留 45", async () => {
      const id = `test-${crypto.randomUUID()}`;
      const base: Category = {
        id,
        sortOrder: 902,
        callOutFee: 4_000,
        minPhotos: 2,
        warrantyDays: 7,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: true,
      };
      const created = await repo.createCategory(base);
      if (!created.ok) {
        throw new Error("新建 Category 应成功");
      }
      expect(created.category.noShowGraceMinutes).toBe(30);
      expect(noShowGraceMinutesOf(created.category)).toBe(30);
      expect((await repo.getCategory(id))?.noShowGraceMinutes).toBe(30);

      const saved = await repo.saveCategory({ ...base, noShowGraceMinutes: 45 });
      expect(saved.noShowGraceMinutes).toBe(45);
      expect((await repo.getCategory(id))?.noShowGraceMinutes).toBe(45);
      expect(
        (await repo.listCategories()).find((c) => c.id === id)
          ?.noShowGraceMinutes,
      ).toBe(45);

      const overwritten = await repo.saveCategory(base);
      expect(overwritten.noShowGraceMinutes).toBe(45);
      expect((await repo.getCategory(id))?.noShowGraceMinutes).toBe(45);
    });

    // #2884：跟随全局标记的往返语义与 PG 对齐——没有这个键 = 单独设置，
    // 存 true 读回 true；再存 false 或覆盖保存不带键都回到单独设置（读回
    // 无键）。PG 的 categoryValues 把 false / 无键都写成列 false，
    // categoryFromRow 只在列为 true 时放键，读回自然无键；fake 在
    // copyCategory 里把 false 去掉对齐（两种后端契约一致）。
    it("跟随全局标记：不传读回无键，存 true 读回 true，再存 false / 不带键读回无键", async () => {
      const id = `test-${crypto.randomUUID()}`;
      const base: Category = {
        id,
        sortOrder: 903,
        callOutFee: 4_000,
        minPhotos: 2,
        warrantyDays: 7,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: true,
      };
      const created = await repo.createCategory(base);
      if (!created.ok) {
        throw new Error("新建 Category 应成功");
      }
      // 新建不带标记：读回没有这个键（单独设置）。
      expect(created.category).not.toHaveProperty("feeFollowsGlobal");
      expect(await repo.getCategory(id)).not.toHaveProperty("feeFollowsGlobal");

      // 存 true：读回 true（覆盖保存带键）。
      const saved = await repo.saveCategory({
        ...base,
        feeFollowsGlobal: true,
      });
      expect(saved.feeFollowsGlobal).toBe(true);
      expect((await repo.getCategory(id))?.feeFollowsGlobal).toBe(true);
      expect(
        (await repo.listCategories()).find((c) => c.id === id)
          ?.feeFollowsGlobal,
      ).toBe(true);

      // 再存 false：读回无键（回到单独设置）。
      const savedFalse = await repo.saveCategory({
        ...base,
        feeFollowsGlobal: false,
      });
      expect(savedFalse).not.toHaveProperty("feeFollowsGlobal");
      expect(await repo.getCategory(id)).not.toHaveProperty("feeFollowsGlobal");

      // 覆盖保存不带键：先存回 true，再不带键覆盖，读回无键（不保留上一次
      // 的 true）。上一步结束时库里已是 false，直接覆盖测不出「不带键就不写」
      // 这种改坏，所以这里先把 true 存回去。
      const savedTrueAgain = await repo.saveCategory({
        ...base,
        feeFollowsGlobal: true,
      });
      expect(savedTrueAgain.feeFollowsGlobal).toBe(true);
      expect((await repo.getCategory(id))?.feeFollowsGlobal).toBe(true);
      const overwritten = await repo.saveCategory(base);
      expect(overwritten).not.toHaveProperty("feeFollowsGlobal");
      expect(await repo.getCategory(id)).not.toHaveProperty("feeFollowsGlobal");
    });

    // #3042：Category 支付手续费模式的往返语义与 PG 对齐——三种模式，
    // 没有这个键 = 跟随全局（与 feeFollowsGlobal 的「没有键 = 单独设置」
    // 正好相反）；custom 按 paymentFeeRate 收，off 不收。PG 存三列
    // payment_fee_mode / payment_fee_bps / payment_fee_fixed，非 custom
    // 模式把两列费率写成 0；fake 在 copyCategory 里同样去掉非 custom 的
    // 费率键（两种后端契约一致）。PG 两列归 0 是列层面的（API 读不出），
    // 由 postgres-repository.test.ts 的直连 SQL 用例断言。
    it("支付手续费模式：不传读回无键，存 custom 加费率读回一致，存 off 读回 off 无费率，从 custom 改存不带键读回无键", async () => {
      const id = `test-${crypto.randomUUID()}`;
      const base: Category = {
        id,
        sortOrder: 904,
        callOutFee: 4_000,
        minPhotos: 2,
        warrantyDays: 7,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: true,
      };
      const created = await repo.createCategory(base);
      if (!created.ok) {
        throw new Error("新建 Category 应成功");
      }
      // 新建不带模式：读回没有两个键（跟随全局）。
      expect(created.category).not.toHaveProperty("paymentFeeMode");
      expect(created.category).not.toHaveProperty("paymentFeeRate");
      const readInitial = await repo.getCategory(id);
      expect(readInitial).not.toHaveProperty("paymentFeeMode");
      expect(readInitial).not.toHaveProperty("paymentFeeRate");

      // 存 custom + 费率：读回一致（覆盖保存带键）。
      const savedCustom = await repo.saveCategory({
        ...base,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 120, fixed: 40 },
      });
      expect(savedCustom.paymentFeeMode).toBe("custom");
      expect(savedCustom.paymentFeeRate).toEqual({ bps: 120, fixed: 40 });
      const readCustom = await repo.getCategory(id);
      expect(readCustom?.paymentFeeMode).toBe("custom");
      expect(readCustom?.paymentFeeRate).toEqual({ bps: 120, fixed: 40 });
      expect(
        (await repo.listCategories()).find((c) => c.id === id)
          ?.paymentFeeRate,
      ).toEqual({ bps: 120, fixed: 40 });

      // 存 off：读回 off 且没有 paymentFeeRate（off 不带费率）。
      const savedOff = await repo.saveCategory({
        ...base,
        paymentFeeMode: "off",
      });
      expect(savedOff.paymentFeeMode).toBe("off");
      expect(savedOff).not.toHaveProperty("paymentFeeRate");
      expect((await repo.getCategory(id))?.paymentFeeMode).toBe("off");
      expect(await repo.getCategory(id)).not.toHaveProperty("paymentFeeRate");

      // 存 off 但传了费率：费率也要被去掉（非 custom 不带费率键；PG 把两列
      // 写成 0，fake 在 copyCategory 里丢弃键）。上一步的 off 没带费率，
      // 测不出「非 custom 也保留传入的费率键」这种改坏，这里显式传入。
      const savedOffWithRate = await repo.saveCategory({
        ...base,
        paymentFeeMode: "off",
        paymentFeeRate: { bps: 120, fixed: 40 },
      });
      expect(savedOffWithRate.paymentFeeMode).toBe("off");
      expect(savedOffWithRate).not.toHaveProperty("paymentFeeRate");
      const readOffWithRate = await repo.getCategory(id);
      expect(readOffWithRate?.paymentFeeMode).toBe("off");
      expect(readOffWithRate).not.toHaveProperty("paymentFeeRate");

      // 存 custom 但不带费率（类型上允许的退化输入）：两种后端都按
      // { bps: 0, fixed: 0 } 读回，PG 的 categoryFromRow 在 custom 下
      // 总是放费率键，fake 归一成同一形状。
      const savedCustomBare = await repo.saveCategory({
        ...base,
        paymentFeeMode: "custom",
      });
      expect(savedCustomBare.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
      expect((await repo.getCategory(id))?.paymentFeeRate).toEqual({
        bps: 0,
        fixed: 0,
      });

      // 从 custom 改存成不带键：读回无键（回到跟随全局，不保留上一次
      // 的 custom）。上一步结束时库里已是 custom，直接覆盖才测得出
      // 「不带键就不保留」这种改坏。
      const overwritten = await repo.saveCategory(base);
      expect(overwritten).not.toHaveProperty("paymentFeeMode");
      expect(overwritten).not.toHaveProperty("paymentFeeRate");
      const readOverwritten = await repo.getCategory(id);
      expect(readOverwritten).not.toHaveProperty("paymentFeeMode");
      expect(readOverwritten).not.toHaveProperty("paymentFeeRate");
      expect(
        (await repo.listCategories()).find((c) => c.id === id),
      ).not.toHaveProperty("paymentFeeMode");

      // 不带模式但传了费率（跟随全局）：读回两个键都没有，费率不保留。
      await repo.saveCategory({
        ...base,
        paymentFeeRate: { bps: 120, fixed: 40 },
      });
      const readGlobalWithRate = await repo.getCategory(id);
      expect(readGlobalWithRate).not.toHaveProperty("paymentFeeMode");
      expect(readGlobalWithRate).not.toHaveProperty("paymentFeeRate");
    });

    it("saveJob 带不存在的 categoryId 抛 CategoryNotFoundError，且不落库", async () => {
      const input = {
        ...newJob(1),
        category: {
          ...snapshotOf(PRESET_CATEGORIES[0]),
          categoryId: "no-such-category",
        },
      };
      await expect(repo.saveJob(input)).rejects.toBeInstanceOf(
        CategoryNotFoundError,
      );
      expect(await repo.listJobs()).toEqual([]);
    });

    it("saveJobAwaitingPayment 把 Job 落为 pendingPayment 并写同额付款记录；setJobPaymentIntent 只补写 intent", async () => {
      const input = newJob(1);
      const saved = await repo.saveJobAwaitingPayment(input, {
        price: 10_001,
        fee: 530,
      });
      // status 固定 pendingPayment（#517），不看传入的 NewJob.status
      expect(saved).toEqual({
        ...input,
        id: saved.id,
        status: "pendingPayment",
      });
      expect(await repo.getJob(saved.id)).toEqual(saved);

      const payment = await repo.getJobPayment(saved.id);
      expect(payment).toMatchObject({
        jobId: saved.id,
        price: 10_001,
        fee: 530,
        status: "pending",
      });
      // 不传 paymentFee 读回 0（费率 4a/6：列有默认值，写入侧缺省补 0）
      expect(payment?.paymentFee).toBe(0);
      // intent 落库时还没有（支付网关还没接），createdAt 是日期
      expect(payment?.paymentIntentId).toBeUndefined();
      expect(payment?.createdAt).toBeInstanceOf(Date);

      // 补写 intent：只多这一个字段，其余不动
      await repo.setJobPaymentIntent(saved.id, "pi_test_517");
      expect(await repo.getJobPayment(saved.id)).toMatchObject({
        jobId: saved.id,
        price: 10_001,
        fee: 530,
        status: "pending",
        paymentIntentId: "pi_test_517",
      });

      // 走 saveJob（open）的 Job 没有待付款记录
      const plain = await repo.saveJob(newJob(2));
      expect(await repo.getJobPayment(plain.id)).toBeUndefined();
    });

    it("setJobPaymentIntent 覆盖不同的已有 intent 或写入被其他 Job 占用的 intent 时抛 PaymentIntentConflictError，数据不变；同值幂等", async () => {
      const first = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
      });
      const second = await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_002,
        fee: 531,
      });
      await repo.setJobPaymentIntent(first.id, "pi_857_first");
      await repo.setJobPaymentIntent(second.id, "pi_857_second");

      // 同值重复写入：幂等，不抛、数据不动
      await repo.setJobPaymentIntent(first.id, "pi_857_first");
      expect(await repo.getJobPayment(first.id)).toMatchObject({
        paymentIntentId: "pi_857_first",
      });
      expect(await repo.getJobPayment(second.id)).toMatchObject({
        paymentIntentId: "pi_857_second",
      });

      // 覆盖本单已有的不同 intent：抛错，两张单的数据都没变
      await expect(
        repo.setJobPaymentIntent(first.id, "pi_857_third"),
      ).rejects.toBeInstanceOf(PaymentIntentConflictError);
      expect(await repo.getJobPayment(first.id)).toMatchObject({
        paymentIntentId: "pi_857_first",
      });
      expect(await repo.getJobPayment(second.id)).toMatchObject({
        paymentIntentId: "pi_857_second",
      });

      // 写入被另一张 Job 占用的 intent（本单还是空）：抛错，两边都没动
      const third = await repo.saveJobAwaitingPayment(newJob(3), {
        price: 10_003,
        fee: 532,
      });
      await expect(
        repo.setJobPaymentIntent(third.id, "pi_857_first"),
      ).rejects.toBeInstanceOf(PaymentIntentConflictError);
      expect(
        (await repo.getJobPayment(third.id))?.paymentIntentId,
      ).toBeUndefined();
      expect(await repo.getJobPayment(first.id)).toMatchObject({
        paymentIntentId: "pi_857_first",
      });

      // 没有付款记录的 Job 保持原行为：静默不写
      const plain = await repo.saveJob(newJob(4));
      await repo.setJobPaymentIntent(plain.id, "pi_857_fourth");
      expect(await repo.getJobPayment(plain.id)).toBeUndefined();
    });

    it("setJobPaymentIntent 并发：同一张单同时写两个不同 intent、或两张单同时写同一个 intent，都恰好一方成功、另一方抛 PaymentIntentConflictError（#857 验收补测）", async () => {
      const a = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
      });
      const sameJob = await Promise.allSettled([
        repo.setJobPaymentIntent(a.id, "pi_857_race_x"),
        repo.setJobPaymentIntent(a.id, "pi_857_race_y"),
      ]);
      expect(sameJob.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejectedSame = sameJob.filter((r) => r.status === "rejected");
      expect(rejectedSame).toHaveLength(1);
      expect((rejectedSame[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        PaymentIntentConflictError,
      );
      const winner = (await repo.getJobPayment(a.id))?.paymentIntentId;
      expect(["pi_857_race_x", "pi_857_race_y"]).toContain(winner);

      const b = await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_002,
        fee: 531,
      });
      const c = await repo.saveJobAwaitingPayment(newJob(3), {
        price: 10_003,
        fee: 532,
      });
      const crossJob = await Promise.allSettled([
        repo.setJobPaymentIntent(b.id, "pi_857_race_shared"),
        repo.setJobPaymentIntent(c.id, "pi_857_race_shared"),
      ]);
      expect(crossJob.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejectedCross = crossJob.filter((r) => r.status === "rejected");
      expect(rejectedCross).toHaveLength(1);
      expect((rejectedCross[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        PaymentIntentConflictError,
      );
      const holders = [
        (await repo.getJobPayment(b.id))?.paymentIntentId,
        (await repo.getJobPayment(c.id))?.paymentIntentId,
      ].filter((v) => v === "pi_857_race_shared");
      expect(holders).toHaveLength(1);
    });

    it("saveJobAwaitingPayment 带不存在的 categoryId 抛 CategoryNotFoundError，Job 与付款记录都不落库", async () => {
      const input = {
        ...newJob(1),
        category: {
          ...snapshotOf(PRESET_CATEGORIES[0]),
          categoryId: "no-such-category",
        },
      };
      await expect(
        repo.saveJobAwaitingPayment(input, { price: 10_001, fee: 530 }),
      ).rejects.toBeInstanceOf(CategoryNotFoundError);
      // Job 没落库（PG 侧付款记录的外键就是 job_id，Job 没有行、记录
      // 也不可能留下）；之后正常的落库只读得到自己的记录，说明失败的
      // 尝试没有残行
      expect(await repo.listJobs()).toEqual([]);
      const saved = await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_002,
        fee: 531,
      });
      expect(await repo.getJobPayment(saved.id)).toMatchObject({
        jobId: saved.id,
        price: 10_002,
        status: "pending",
      });
    });

    // 提交令牌（#1432，#1128 追加要求，方案 A）：发布防重复提交的存储。
    // 同一令牌第二次落库必须整体失败——Job 与付款记录都不留（离线扣款
    // 当场扣钱，重复落库就是重复扣款）。
    it("saveJobAwaitingPayment 同一 submissionToken 存两次：第二次抛 JobSubmissionDuplicateError，第二张 Job 与付款记录都不落库", async () => {
      const saved = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
        submissionToken: "tok-1432-a",
      });
      await expect(
        repo.saveJobAwaitingPayment(newJob(2), {
          price: 10_002,
          fee: 531,
          submissionToken: "tok-1432-a",
        }),
      ).rejects.toBeInstanceOf(JobSubmissionDuplicateError);
      // 第二次尝试没有残行：仍然只有第一次那张 Job、那条付款记录
      const jobs = await repo.listJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.id).toBe(saved.id);
      const payments = await repo.getJobPayments(jobs.map((j) => j.id));
      expect(payments.size).toBe(1);
      // 第一次的记录不受影响
      expect(await repo.getJobPayment(saved.id)).toMatchObject({
        jobId: saved.id,
        price: 10_001,
        status: "pending",
      });
    });

    it("saveJobAwaitingPayment 同一 submissionToken 并发存 5 次：恰好一次成功、其余都抛 JobSubmissionDuplicateError，只留 1 张 Job、1 条付款记录（#1432 验收补测）", async () => {
      // 并发兜底靠部分唯一索引：「先查再插」在两个事务同时查不到时会建出
      // 两张单（重复扣款）。先并发读几次把 PG 连接池预热（否则后几个
      // 请求要现建连接，第一个事务提交前它们还没连上，实际没有交错），
      // 再 5 个并发保存。
      await Promise.all([1, 2, 3, 4, 5, 6].map(() => repo.listJobs()));
      const results = await Promise.allSettled(
        [1, 2, 3, 4, 5].map((n) =>
          repo.saveJobAwaitingPayment(newJob(n), {
            price: 10_000 + n,
            fee: 530,
            submissionToken: "tok-1432-race",
          }),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(rejected).toHaveLength(4);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(JobSubmissionDuplicateError);
      }
      const jobs = await repo.listJobs();
      expect(jobs).toHaveLength(1);
      expect((await repo.getJobPayments(jobs.map((j) => j.id))).size).toBe(1);
    });

    it("saveJobAwaitingPayment 不同 submissionToken 各存一次、不带令牌各存一次：都成功，各有 2 张 Job、2 条付款记录", async () => {
      await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
        submissionToken: "tok-1432-b1",
      });
      await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_002,
        fee: 531,
        submissionToken: "tok-1432-b2",
      });
      const withTokens = await repo.listJobs();
      expect(withTokens).toHaveLength(2);
      expect((await repo.getJobPayments(withTokens.map((j) => j.id))).size).toBe(
        2,
      );
      await repo.saveJobAwaitingPayment(newJob(3), { price: 10_003, fee: 532 });
      await repo.saveJobAwaitingPayment(newJob(4), { price: 10_004, fee: 533 });
      const all = await repo.listJobs();
      expect(all).toHaveLength(4);
      expect((await repo.getJobPayments(all.map((j) => j.id))).size).toBe(4);
    });

    it("findJobBySubmissionToken 按令牌查回落库的 Job；令牌不存在返回 undefined", async () => {
      const saved = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
        submissionToken: "tok-1432-c1",
      });
      await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_002,
        fee: 531,
        submissionToken: "tok-1432-c2",
      });
      expect(await repo.findJobBySubmissionToken("tok-1432-c1")).toEqual(saved);
      expect(
        await repo.findJobBySubmissionToken("tok-1432-missing"),
      ).toBeUndefined();
    });

    // #1433 接线后表单带来的令牌直接进仓库：口径同 getJob（#325）——
    // 含 NUL 等控制字符的串在 PG 那侧是 invalid byte sequence 的 500，
    // 契约要求按「不存在」返回 undefined、不抛错。
    it.each(controlChars)(
      "非法形状的提交令牌（$label）：findJobBySubmissionToken 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.findJobBySubmissionToken(value),
        ).resolves.toBeUndefined();
      },
    );

    it("updateJob 整体覆盖不清掉已存的 submissionToken（令牌只在 saveJobAwaitingPayment 的 insert 里写）", async () => {
      const saved = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
        submissionToken: "tok-1432-d1",
      });
      const current = await repo.getJob(saved.id);
      await repo.updateJob({ ...current!, status: "open" });
      expect(await repo.findJobBySubmissionToken("tok-1432-d1")).toEqual(
        await repo.getJob(saved.id),
      );
    });

    it("listCategories 同 sortOrder 时按 id 升序（第二排序键）", async () => {
      // PG 的 text 排序受 collation 影响（"-" 等标点可能被忽略），
      // 两个 id 用同一前缀、随机段去掉横线、只在最后一个小写字母上不同，
      // 保证可比。前缀必须是 test-：categories 预置守卫
      // （app/db/postgres-repository.test.ts）只排除 test- 开头的自建行。
      // sortOrder 用 901：避开上一条用例的 900，插入顺序故意与期望相反。
      const base = `test-${crypto.randomUUID().replaceAll("-", "")}`;
      const later: Category = {
        id: `${base}b`,
        sortOrder: 901,
        callOutFee: 4_000,
        minPhotos: 2,
        warrantyDays: 7,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
        active: true,
      };
      const earlier: Category = { ...later, id: `${base}a` };
      await repo.saveCategory(later);
      await repo.saveCategory(earlier);
      const listed = await repo.listCategories();
      expect(
        listed
          .filter((c) => c.id.startsWith(base))
          .map((c) => c.id),
      ).toEqual([`${base}a`, `${base}b`]);
    });

    it("listJobs 按插入顺序返回；updateJob 覆盖后内容更新、顺序不变", async () => {
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob(newJob(2));
      const third = await repo.saveJob(newJob(3));
      expect((await repo.listJobs()).map((j) => j.id)).toEqual([
        first.id,
        second.id,
        third.id,
      ]);

      const updated = await repo.updateJob({
        ...second,
        status: "grabbed",
        title: "Job 2 (grabbed)",
      });
      expect(updated.status).toBe("grabbed");
      // 顺序不变：fake 的 Map 覆盖保留插入位置，PG 的 UPDATE 不动 seq。
      const jobs = await repo.listJobs();
      expect(jobs.map((j) => j.id)).toEqual([first.id, second.id, third.id]);
      expect(jobs.map((j) => j.title)).toEqual([
        "Job 1",
        "Job 2 (grabbed)",
        "Job 3",
      ]);
    });

    it("listOpenJobs 只返回 open 的 Job，顺序与 listJobs 按 open 过滤后一致", async () => {
      const first = await repo.saveJob(newJob(1));
      await repo.saveJob({ ...newJob(2), status: "grabbed" });
      const third = await repo.saveJob(newJob(3));
      await repo.saveJob({ ...newJob(4), status: "cancelled" });
      await repo.saveJob({ ...newJob(5), status: "expired" });
      await repo.saveJob({ ...newJob(6), status: "pendingPayment" });

      const open = await repo.listOpenJobs();
      expect(open.map((j) => j.id)).toEqual([first.id, third.id]);
      expect(open.every((j) => j.status === "open")).toBe(true);
      // 顺序语义与 listJobs 对齐：listOpenJobs 恰好等于 listJobs 的 open 子集。
      expect(open).toEqual(
        (await repo.listJobs()).filter((j) => j.status === "open"),
      );
    });

    it("listOpenJobs：open 单改过内容后排位不变，返回更新后的内容", async () => {
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob(newJob(2));
      const third = await repo.saveJob(newJob(3));
      await repo.updateJob({ ...second, title: "Job 2 (revised)" });

      const open = await repo.listOpenJobs();
      expect(open.map((j) => j.id)).toEqual([first.id, second.id, third.id]);
      expect(open.map((j) => j.title)).toEqual([
        "Job 1",
        "Job 2 (revised)",
        "Job 3",
      ]);
    });

    it("listOpenJobs：从别的状态改回 open 的单按原 seq 出现", async () => {
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob(newJob(2));
      const third = await repo.saveJob(newJob(3));
      await repo.updateJob({ ...second, status: "grabbed" });
      expect((await repo.listOpenJobs()).map((j) => j.id)).toEqual([
        first.id,
        third.id,
      ]);

      // fake 的 Map 覆盖保留插入位置，PG 的 UPDATE 不动 seq：改回 open
      // 后排回原位，不排到末尾。
      await repo.updateJob({ ...second, status: "open" });
      expect((await repo.listOpenJobs()).map((j) => j.id)).toEqual([
        first.id,
        second.id,
        third.id,
      ]);
    });

    it("listOpenJobs 返回副本：改返回值不动存储", async () => {
      const saved = await repo.saveJob(newJob(1));
      const listed = await repo.listOpenJobs();
      const first = listed[0];
      if (first === undefined) throw new Error("前置：open 单要读得到");
      first.title = "改了标题";
      first.price = 1;
      first.description.text = "改了描述";

      const again = await repo.listOpenJobs();
      expect(again.map((j) => j.id)).toEqual([saved.id]);
      expect(again[0]).toEqual(saved);
    });

    // 窄读方法（#3617，到期规则与奖金按单读 1）：每个方法的结果都等于
    // listJobs() 按同样条件在 JS 里过滤，顺序保持 seq。入口由 #3618、
    // #3619、#3620 接上。
    it("listOpenJobsStartingBy 只返回 open 且 start ≤ until 的 Job，顺序与 listJobs 过滤后一致", async () => {
      // newJob 默认 start 是 2026-01-05T09:00:00.000Z：1/3 在 until 之前，
      // 2/4 在之后（晚 1ms 也不要），4 非 open、start 在前也不返回。
      const before = new Date("2026-01-05T09:00:00.000Z");
      const atBoundary = new Date("2026-01-05T09:00:00.000Z");
      const oneMsLater = new Date("2026-01-05T09:00:00.001Z");
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob({
        ...newJob(2),
        timeWindow: { start: oneMsLater, end: new Date("2026-01-05T12:00:00.001Z") },
      });
      const third = await repo.saveJob(newJob(3));
      const fourth = await repo.saveJob({
        ...newJob(4),
        status: "grabbed",
        timeWindow: { start: before, end: new Date("2026-01-05T12:00:00.000Z") },
      });

      const starting = await repo.listOpenJobsStartingBy(atBoundary);
      expect(starting.map((j) => j.id)).toEqual([first.id, third.id]);
      expect(
        starting.every((j) => j.status === "open" && j.timeWindow.start <= atBoundary),
      ).toBe(true);
      // 顺序语义与 listJobs 对齐：恰好等于 listJobs 的 open 且 start ≤
      // until 子集。
      expect(starting).toEqual(
        (await repo.listJobs()).filter(
          (j) => j.status === "open" && j.timeWindow.start <= atBoundary,
        ),
      );
      expect(second.timeWindow.start).toEqual(oneMsLater);
      expect(fourth.status).toBe("grabbed");
    });

    it("listOpenJobsStartingBy：边界上 start === until 的单返回", async () => {
      // newJob 默认 start 恰好等于 until：lte（不是 lt）要把它算进来。
      const until = new Date("2026-01-05T09:00:00.000Z");
      const saved = await repo.saveJob(newJob(1));
      const starting = await repo.listOpenJobsStartingBy(until);
      expect(starting.map((j) => j.id)).toEqual([saved.id]);
    });

    it("listOpenJobsStartingBy：从别的状态改回 open 的单按原 seq 出现", async () => {
      const until = new Date("2026-01-05T09:00:00.000Z");
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob(newJob(2));
      await repo.updateJob({ ...second, status: "grabbed" });
      expect((await repo.listOpenJobsStartingBy(until)).map((j) => j.id)).toEqual([
        first.id,
      ]);

      // fake 的 Map 覆盖保留插入位置，PG 的 UPDATE 不动 seq：改回 open
      // 后排回原位，不排到末尾。
      await repo.updateJob({ ...second, status: "open" });
      expect((await repo.listOpenJobsStartingBy(until)).map((j) => j.id)).toEqual([
        first.id,
        second.id,
      ]);
    });

    it("listJobsByStatus 只返回该状态的 Job，顺序与 listJobs 过滤后一致", async () => {
      const first = await repo.saveJob(newJob(1));
      await repo.saveJob({ ...newJob(2), status: "grabbed" });
      await repo.saveJob({ ...newJob(3), status: "pendingPayment" });
      const fourth = await repo.saveJob({ ...newJob(4), status: "expired" });
      await repo.saveJob({ ...newJob(5), status: "paymentFailed" });

      const expired = await repo.listJobsByStatus("expired");
      expect(expired.map((j) => j.id)).toEqual([fourth.id]);
      expect(expired.every((j) => j.status === "expired")).toBe(true);
      expect(expired).toEqual(
        (await repo.listJobs()).filter((j) => j.status === "expired"),
      );

      // 换个状态再查一遍：pendingPayment（驼峰字面量）也按同一口径。
      const pending = await repo.listJobsByStatus("pendingPayment");
      expect(pending).toEqual(
        (await repo.listJobs()).filter((j) => j.status === "pendingPayment"),
      );
    });

    it("listOpenJobsNotPushed 只返回 open 且 newJobPushedAt 为空的单", async () => {
      const unpushed = await repo.saveJob(newJob(1));
      const pushed = await repo.saveJob(newJob(2));
      const grabbed = await repo.saveJob({ ...newJob(3), status: "grabbed" });
      await repo.updateJob({ ...pushed, newJobPushedAt: new Date("2026-01-04T09:05:00.000Z") });

      const notPushed = await repo.listOpenJobsNotPushed();
      expect(notPushed.map((j) => j.id)).toEqual([unpushed.id]);
      expect(
        notPushed.every((j) => j.status === "open" && j.newJobPushedAt === undefined),
      ).toBe(true);
      expect(notPushed).toEqual(
        (await repo.listJobs()).filter(
          (j) => j.status === "open" && j.newJobPushedAt === undefined,
        ),
      );
      expect(grabbed.status).toBe("grabbed");
    });

    it("listOpenJobsStartingBy / listJobsByStatus / listOpenJobsNotPushed 返回副本：改返回值不动存储", async () => {
      const saved = await repo.saveJob(newJob(1));
      const until = new Date("2026-01-05T09:00:00.000Z");
      const lists = [
        await repo.listOpenJobsStartingBy(until),
        await repo.listJobsByStatus("open"),
        await repo.listOpenJobsNotPushed(),
      ];
      for (const listed of lists) {
        const first = listed[0];
        if (first === undefined) throw new Error("前置：单要读得到");
        first.title = "改了标题";
        first.price = 1;

        const again = await repo.getJobsByIds([saved.id]);
        expect(again[0]).toEqual(saved);
      }
    });

    it("getJobsByIds 按 seq 顺序返回、去重、跳过不存在的 id，空数组不发查询", async () => {
      const first = await repo.saveJob(newJob(1));
      const second = await repo.saveJob(newJob(2));
      const third = await repo.saveJob(newJob(3));
      await repo.saveJob({ ...newJob(4), status: "cancelled" });

      // 乱序给 id、带重复、带不存在的 id：结果按 seq 排，每个 id 一次。
      const jobs = await repo.getJobsByIds([
        third.id,
        "no-such-job",
        first.id,
        second.id,
        third.id,
      ]);
      expect(jobs.map((j) => j.id)).toEqual([first.id, second.id, third.id]);
      expect(jobs).toEqual(
        (await repo.listJobs()).filter((j) =>
          [first.id, second.id, third.id].includes(j.id),
        ),
      );

      // 空数组直接返回空数组，不查库。
      expect(await repo.getJobsByIds([])).toEqual([]);
    });

    it("getJobsByIds 返回副本：改返回值不动存储", async () => {
      const saved = await repo.saveJob(newJob(1));
      const listed = await repo.getJobsByIds([saved.id]);
      const first = listed[0];
      if (first === undefined) throw new Error("前置：单要读得到");
      first.title = "改了标题";
      first.price = 1;

      const again = await repo.getJobsByIds([saved.id]);
      expect(again.map((j) => j.id)).toEqual([saved.id]);
      expect(again[0]).toEqual(saved);
    });

    // browseOpenJobs（#3360，#3299 抢单列表的快照读取）：fake 与 PG
    // 同一套契约。同一快照与 read only 是 PG 才演得出的事务语义，
    // 写在 app/db/postgres-repository.test.ts。
    describe("browseOpenJobs", () => {
      const NOW = new Date("2026-01-05T10:00:00.000Z");
      const plumbing: CategorySnapshot = {
        categoryId: "plumbing",
        callOutFee: 8_000,
        minPhotos: 2,
        warrantyDays: 90,
        serviceFeeRate: { bps: 500, fixed: 30 },
        evidenceType: "before-after",
      };

      it("候选只含 categoryIds 里工种的 open 单，按 seq 升序，窄列字段齐全", async () => {
        const withAll = await repo.saveJob({
          ...newJob(1),
          dropoffSuburb: "Manukau",
          dropoffCity: "Auckland",
          category: plumbing,
          requiredEquipment: ["van"],
          requiredCredentials: ["plumber"],
        });
        await repo.saveJob({
          ...newJob(2),
          category: { ...plumbing, categoryId: "electrical" },
        });
        await repo.saveJob({
          ...newJob(3),
          status: "grabbed",
          category: plumbing,
        });
        const bare = await repo.saveJob({ ...newJob(4), category: plumbing });
        await repo.saveJob({
          ...newJob(5),
          status: "cancelled",
          category: plumbing,
        });

        const { result } = await repo.browseOpenJobs(
          ["plumbing"],
          NOW,
          ({ candidates }) => ({ pageIds: [], result: candidates }),
        );
        // 工种不在 categoryIds 里的（electrical）与非 open 的单
        //（grabbed / cancelled）都不在候选里，剩下的按 seq 升序。
        expect(result.map((c) => c.id)).toEqual([withAll.id, bare.id]);
        // 窄列字段齐全：id、requesterId、timeWindow（Date 实例）、地址
        // 与送达 suburb/city、category.categoryId、equipment、credentials。
        expect(result[0]).toEqual({
          id: withAll.id,
          requesterId: "requester-1",
          timeWindow: {
            start: new Date("2026-01-05T09:00:00.000Z"),
            end: new Date("2026-01-05T12:00:00.000Z"),
          },
          addressSuburb: "Ōtāhuhu",
          addressCity: "Auckland",
          dropoffSuburb: "Manukau",
          dropoffCity: "Auckland",
          category: { categoryId: "plumbing" },
          requiredEquipment: ["van"],
          requiredCredentials: ["plumber"],
        });
        expect(result[0]?.timeWindow.start).toBeInstanceOf(Date);
        // 没有地址等可选字段的单只带必带键与 category；street /
        // postcode 等 restricted 字段（app/core/job-view.ts）任何
        // 候选都不带。
        expect(result[1]).toEqual({
          id: bare.id,
          requesterId: "requester-4",
          timeWindow: {
            start: new Date("2026-01-05T09:00:00.000Z"),
            end: new Date("2026-01-05T12:00:00.000Z"),
          },
          category: { categoryId: "plumbing" },
        });
      });

      it("pick 选出的 id 按给定顺序取回完整 Job，与 getJob 逐个相等", async () => {
        const first = await repo.saveJob({ ...newJob(1), category: plumbing });
        const second = await repo.saveJob({ ...newJob(2), category: plumbing });
        const third = await repo.saveJob({ ...newJob(3), category: plumbing });

        const { pageJobs } = await repo.browseOpenJobs(
          ["plumbing"],
          NOW,
          ({ candidates }) => ({
            // 候选是 seq 升序：pick 故意倒序挑，取回要跟 pick 的顺序。
            pageIds: candidates.map((c) => c.id).reverse(),
            result: null,
          }),
        );
        expect(pageJobs.map((j) => j.id)).toEqual([
          third.id,
          second.id,
          first.id,
        ]);
        expect(await repo.getJob(third.id)).toEqual(pageJobs[0]);
        expect(await repo.getJob(second.id)).toEqual(pageJobs[1]);
        expect(await repo.getJob(first.id)).toEqual(pageJobs[2]);
      });

      it("activePhases 只含仍生效（now < favoriteUntil 或 priorityUntil）的 open 单阶段", async () => {
        const favorite = await repo.saveJob({
          ...newJob(1),
          category: plumbing,
        });
        const priority = await repo.saveJob({
          ...newJob(2),
          category: plumbing,
        });
        const expired = await repo.saveJob({
          ...newJob(3),
          category: plumbing,
        });
        const grabbed = await repo.saveJob({
          ...newJob(4),
          status: "grabbed",
          category: plumbing,
        });
        const boundary = await repo.saveJob({
          ...newJob(5),
          category: plumbing,
        });
        await repo.saveJobOpenPhase(favorite.id, {
          favoriteUntil: new Date("2026-01-05T11:00:00.000Z"),
          priorityUntil: new Date("2026-01-05T11:10:00.000Z"),
        });
        await repo.saveJobOpenPhase(priority.id, {
          favoriteUntil: new Date("2026-01-05T09:00:00.000Z"),
          priorityUntil: new Date("2026-01-05T11:00:00.000Z"),
        });
        await repo.saveJobOpenPhase(expired.id, {
          favoriteUntil: new Date("2026-01-05T09:00:00.000Z"),
          priorityUntil: new Date("2026-01-05T09:10:00.000Z"),
        });
        await repo.saveJobOpenPhase(grabbed.id, {
          favoriteUntil: new Date("2026-01-05T11:00:00.000Z"),
          priorityUntil: new Date("2026-01-05T11:10:00.000Z"),
        });
        // 两个边界可能相等（含压缩与跳过）：恰好压线（now =
        // favoriteUntil）不算仍生效，条件必须两边都看。
        await repo.saveJobOpenPhase(boundary.id, {
          favoriteUntil: NOW,
          priorityUntil: new Date("2026-01-05T09:10:00.000Z"),
        });

        const { result } = await repo.browseOpenJobs(
          ["plumbing"],
          NOW,
          ({ activePhases }) => ({
            pageIds: [],
            result: [...activePhases.keys()],
          }),
        );
        // favorite 在专属期内、priority 在 Priority Window 内；expired
        // 全过、grabbed 非 open、boundary 恰好压线都不算。Map 的键序不在
        // 契约里（PG 查询没有 ORDER BY，顺序随执行计划变），按集合比。
        expect([...result].sort()).toEqual([favorite.id, priority.id].sort());
      });

      it("categoryIds 为空：pick 拿到空候选与空阶段，pageJobs 为空、result 原样带回", async () => {
        await repo.saveJob({ ...newJob(1), category: plumbing });
        const { result, pageJobs } = await repo.browseOpenJobs(
          [],
          NOW,
          ({ candidates, activePhases }) => ({
            pageIds: [],
            result: { candidates, activePhases },
          }),
        );
        expect(result.candidates).toEqual([]);
        expect(result.activePhases.size).toBe(0);
        expect(pageJobs).toEqual([]);
      });
    });

    // STR-015（#3086）：运营列表页按筛选分页取 Job，仓库层一次带回本页
    // 的 Assignment 与总条数。筛选、排序语义与 app/operator/job-rows.ts
    // 的 operatorJobRows 一致（期望顺序在用例里手写，不 import 那边）。
    describe("listOperatorJobsPage", () => {
      // 造一张被 Grab 且当前 Assignment 还在履约中的 Job（inProgress 的
      // 正样本），前置失败直接抛错终止用例。
      async function grabbedWithCurrentJob(n: number): Promise<{
        job: Job;
        assignment: Assignment;
      }> {
        // 先按 open 存再抢：claimJob 只吃 open 单，抢完 Job 即 grabbed。
        const job = await repo.saveJob(newJob(n));
        const assignment = await claimOrFail(repo, job.id, `worker-${n}`);
        return { job, assignment };
      }

      it("三种筛选：all 不过滤；open 只看 Job 状态；inProgress 要求 grabbed 且当前 Assignment 在履约中（#3086）", async () => {
        // publishedAt 依次错开一分钟：newJob(n) 本身就是 PUBLISHED_AT +
        // n 分钟，插入顺序故意与 publishedAt 倒序相反（晚发布的先插）。
        const grabbed = await grabbedWithCurrentJob(5);
        const pending = await repo.saveJob({
          ...newJob(4),
          status: "pendingPayment",
        });
        const open1 = await repo.saveJob(newJob(3));
        const cancelled = await repo.saveJob({
          ...newJob(2),
          status: "cancelled",
        });
        const expired = await repo.saveJob({
          ...newJob(1),
          status: "expired",
        });

        const all = await repo.listOperatorJobsPage({
          filter: "all",
          limit: 50,
          offset: 0,
        });
        // 手写期望：publishedAt 倒序 = n 大的在前，状态一概不过滤。
        expect(all.jobs.map((j) => j.id)).toEqual([
          grabbed.job.id,
          pending.id,
          open1.id,
          cancelled.id,
          expired.id,
        ]);
        expect(all.total).toBe(5);

        const open = await repo.listOperatorJobsPage({
          filter: "open",
          limit: 50,
          offset: 0,
        });
        expect(open.jobs.map((j) => j.id)).toEqual([open1.id]);
        expect(open.total).toBe(1);

        const inProgress = await repo.listOperatorJobsPage({
          filter: "inProgress",
          limit: 50,
          offset: 0,
        });
        expect(inProgress.jobs.map((j) => j.id)).toEqual([grabbed.job.id]);
        expect(inProgress.total).toBe(1);
      });

      it("publishedAt 相同（同一秒）按 id 升序稳定排序（#3086）", async () => {
        const tieAt = new Date(PUBLISHED_AT.getTime() + 10 * 60_000);
        const tie1 = await repo.saveJob({ ...newJob(1), publishedAt: tieAt });
        const newer = await repo.saveJob({
          ...newJob(2),
          publishedAt: new Date(tieAt.getTime() + 60_000),
        });
        const tie2 = await repo.saveJob({ ...newJob(3), publishedAt: tieAt });

        const page = await repo.listOperatorJobsPage({
          filter: "all",
          limit: 50,
          offset: 0,
        });
        // newer 独占更晚的 publishedAt；两张同秒 Job 里 id 小的在前。
        const [tieWinner, tieLoser] =
          tie1.id < tie2.id ? [tie1, tie2] : [tie2, tie1];
        expect(page.jobs.map((j) => j.id)).toEqual([
          newer.id,
          tieWinner.id,
          tieLoser.id,
        ]);
        expect(page.total).toBe(3);
      });

      it("分页：limit/offset 切页正确；offset 越界返回空 jobs、total 不变；assignments 只含本页 Job 的行、含已 abandoned 的行（#3086）", async () => {
        // j1：open、没有 Assignment（不在本页，用来断言别页的行不串）。
        const j1 = await repo.saveJob(newJob(1));
        // j3：open 且带 abandoned 行——worker-5 抢后放弃（Job 回 open），
        // 没人再抢；本页 assignments 必须连这条 abandoned 行一起带。
        const j3 = await repo.saveJob(newJob(3));
        const abandonedBy5 = await claimOrFail(repo, j3.id, "worker-5");
        await repo.transitionAssignmentAndJobWithEntries(
          {
            ...abandonedBy5,
            status: "withdrawn",
            abandonedAt: abandonedBy5.grabbedAt,
          },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        );
        // j2：grabbed，worker-6 的当前行（先抢 j3 再抢 j2：seq 顺序确定）。
        const j2 = await repo.saveJob(newJob(2));
        await claimOrFail(repo, j2.id, "worker-6");

        // all 页取最新两张（j3、j2），j1 留在页外。
        const page = await repo.listOperatorJobsPage({
          filter: "all",
          limit: 2,
          offset: 0,
        });
        expect(page.jobs.map((j) => j.id)).toEqual([j3.id, j2.id]);
        expect(page.total).toBe(3);
        // 本页 assignments 按 seq：j3 的 abandoned 行在前、j2 的当前行
        // 在后；页外 j1 的行不出现。
        expect(page.assignments.map((a) => a.jobId)).toEqual([
          j3.id,
          j2.id,
        ]);
        expect(
          page.assignments.filter((a) => a.abandonedAt !== undefined),
        ).toHaveLength(1);

        // open 页：j3（open 且带 abandoned 行）在前，limit 1 只取它；
        // abandoned 行照带（#3087 重算 hasWorker 需要全量行）。
        const openPage = await repo.listOperatorJobsPage({
          filter: "open",
          limit: 1,
          offset: 0,
        });
        expect(openPage.jobs.map((j) => j.id)).toEqual([j3.id]);
        expect(openPage.total).toBe(2);
        expect(openPage.assignments.map((a) => a.jobId)).toEqual([j3.id]);
        expect(openPage.assignments[0]?.abandonedAt).toBeDefined();

        // offset 切到越界：jobs 空、total 不变、assignments 空。
        const beyond = await repo.listOperatorJobsPage({
          filter: "open",
          limit: 10,
          offset: 2,
        });
        expect(beyond.jobs).toEqual([]);
        expect(beyond.assignments).toEqual([]);
        expect(beyond.total).toBe(2);
      });

      it("反向：Job 是 grabbed 但当前 Assignment 是 withdrawn 或已 accepted 时不算 inProgress，仍在 all 里（#3086）", async () => {
        // withdrawn 无 abandonedAt（#19 Grab 后取消的口径）：Job 停在
        // grabbed，当前行已撤回。
        const withdrawnJob = await grabbedWithCurrentJob(1);
        const withdrawn = await repo.transitionAssignment(
          { ...withdrawnJob.assignment, status: "withdrawn" },
          preWithoutVariations("grabbed", 0),
        );
        if (withdrawn === undefined) {
          throw new Error("前置：withdrawn 要写得进");
        }
        // accepted：Job 仍 grabbed（测试直接造这个状态），当前行已交付。
        const acceptedJob = await grabbedWithCurrentJob(2);
        const accepted = await repo.transitionAssignment(
          {
            ...acceptedJob.assignment,
            status: "accepted",
            acceptedAt: new Date("2026-01-06T09:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
        );
        if (accepted === undefined) {
          throw new Error("前置：accepted 要写得进");
        }
        // 正样本对照：当前行还是 grabbed 的单必须在 inProgress 里。
        const stillGrabbed = await grabbedWithCurrentJob(3);

        const inProgress = await repo.listOperatorJobsPage({
          filter: "inProgress",
          limit: 50,
          offset: 0,
        });
        expect(inProgress.jobs.map((j) => j.id)).toEqual([
          stillGrabbed.job.id,
        ]);
        expect(inProgress.total).toBe(1);

        const all = await repo.listOperatorJobsPage({
          filter: "all",
          limit: 50,
          offset: 0,
        });
        // withdrawn / accepted 的单不被 inProgress 漏成 all 里也没有。
        expect(all.jobs.map((j) => j.id)).toEqual([
          stillGrabbed.job.id,
          acceptedJob.job.id,
          withdrawnJob.job.id,
        ]);
        expect(all.total).toBe(3);
      });

      it("limit 为 0、201、1.5，offset 为 -1、2.5，filter 为白名单外的值时抛 RangeError（#3086）", async () => {
        const bad = async (
          opts: Parameters<typeof repo.listOperatorJobsPage>[0],
        ) =>
          expect(repo.listOperatorJobsPage(opts)).rejects.toThrow(RangeError);
        await bad({ filter: "all", limit: 0, offset: 0 });
        await bad({ filter: "all", limit: 201, offset: 0 });
        await bad({ filter: "all", limit: 1.5, offset: 0 });
        await bad({ filter: "all", limit: 10, offset: -1 });
        await bad({ filter: "all", limit: 10, offset: 2.5 });
        await bad({ filter: "IN PROGRESS" as never, limit: 10, offset: 0 });
        // 边界值合法：1 与 MAX 都放行。
        await expect(
          repo.listOperatorJobsPage({ filter: "all", limit: 1, offset: 0 }),
        ).resolves.toEqual({ jobs: [], assignments: [], total: 0 });
        await expect(
          repo.listOperatorJobsPage({ filter: "all", limit: 200, offset: 0 }),
        ).resolves.toEqual({ jobs: [], assignments: [], total: 0 });
      });

      it("返回副本：改返回值不动存储（#3086）", async () => {
        const { job, assignment } = await grabbedWithCurrentJob(1);
        const page = await repo.listOperatorJobsPage({
          filter: "all",
          limit: 50,
          offset: 0,
        });
        const listedJob = page.jobs[0];
        if (listedJob === undefined) {
          throw new Error("前置：all 页要读得到 Job");
        }
        listedJob.title = "改了标题";
        const listedAssignment = page.assignments[0];
        if (listedAssignment === undefined) {
          throw new Error("前置：all 页要读得到 Assignment");
        }
        listedAssignment.status = "accepted";

        expect((await repo.getJob(job.id))?.title).toBe(job.title);
        expect((await repo.getAssignment(assignment.id))?.status).toBe(
          "grabbed",
        );
        expect(await repo.listAssignments()).toHaveLength(1);
      });
    });

    describe("listRequesterJobsPage", () => {
      // 造一张被 Requester 隐藏的支付失败单（hiddenAt 只经 hideFailedJob
      // 写入，#1409），listRequesterJobsPage 要把它排除在列表与 total 外。
      // 造法同 organization.test.ts 的 #1413 用例：先绑 intent 再结算成
      // failed，让单带付款记录，intent 返回给 recover 用。
      async function hiddenFailedJob(
        n: number,
        intent: string,
      ): Promise<Job> {
        const job = await repo.saveJobAwaitingPayment(
          { ...newJob(n), requesterId: "me-1" },
          {
            price: 10_000 + n,
            fee: 500 + n,
          },
        );
        await repo.setJobPaymentIntent(job.id, intent);
        if (!(await repo.settleJobPayment(job.id, "failed", []))) {
          throw new Error("前置：结算成 failed 要生效");
        }
        if (
          !(await repo.hideFailedJob(
            job.id,
            new Date("2026-01-06T08:00:00.000Z"),
          ))
        ) {
          throw new Error("前置：paymentFailed 的单要隐藏得掉");
        }
        return job;
      }

      it("只返回 requesterIds 里发布主体的 Job；列表里重复的 id 不影响结果（#3623）", async () => {
        // requesterIds 传本人加 Organization 两个主体（ADR 0007）：
        // mine 与 org 的单都进列表，别人的单不进。
        const mine = await repo.saveJob({ ...newJob(1), requesterId: "me-1" });
        const org = await repo.saveJob({ ...newJob(2), requesterId: "org-9" });
        const other = await repo.saveJob({
          ...newJob(3),
          requesterId: "someone-else",
        });

        const page = await repo.listRequesterJobsPage({
          requesterIds: ["me-1", "org-9"],
          limit: 50,
          offset: 0,
        });
        expect(page.jobs.map((j) => j.id)).toEqual([org.id, mine.id]);
        expect(page.total).toBe(2);

        // 同一 id 传两遍：按集合匹配，不产生重复行。
        const deduped = await repo.listRequesterJobsPage({
          requesterIds: ["me-1", "me-1", "org-9"],
          limit: 50,
          offset: 0,
        });
        expect(deduped.jobs.map((j) => j.id)).toEqual([org.id, mine.id]);
        expect(deduped.total).toBe(2);
        expect(
          (await repo.getJob(other.id))?.requesterId,
        ).toBe("someone-else");
      });

      it("排除 Requester 隐藏过的支付失败单，total 同样不计（#3623）", async () => {
        const visible = await repo.saveJob({ ...newJob(1), requesterId: "me-1" });
        const hiddenFailed = await hiddenFailedJob(2, "pi_3623_hidden");
        // 未隐藏的支付失败单仍在列表里：排除条件是「paymentFailed 且
        // 已隐藏」，不是所有失败单。
        const failedVisible = await repo.saveJobAwaitingPayment(
          { ...newJob(3), requesterId: "me-1" },
          { price: 10_003, fee: 503 },
        );
        await repo.setJobPaymentIntent(failedVisible.id, "pi_3623_visible");
        if (!(await repo.settleJobPayment(failedVisible.id, "failed", []))) {
          throw new Error("前置：结算成 failed 要生效");
        }
        // 隐藏过但已恢复（recover 清空 hiddenAt）的单重新出现在列表里。
        const recovered = await hiddenFailedJob(4, "pi_3623_recover");
        if (
          !(await repo.recoverFailedJobPayment(recovered.id, "pi_3623_recover", []))
        ) {
          throw new Error("前置：恢复要生效");
        }

        const page = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 50,
          offset: 0,
        });
        expect(page.jobs.map((j) => j.id)).toEqual([
          recovered.id,
          failedVisible.id,
          visible.id,
        ]);
        expect(page.total).toBe(3);
        // 被排除的那张单还在库里（隐藏只是打标记），只是不进列表。
        expect((await repo.getJob(hiddenFailed.id))?.status).toBe(
          "paymentFailed",
        );
      });

      it("publishedAt 相同（同一秒）按 id 升序稳定排序（#3623）", async () => {
        const tieAt = new Date(PUBLISHED_AT.getTime() + 10 * 60_000);
        const tie1 = await repo.saveJob({
          ...newJob(1),
          requesterId: "me-1",
          publishedAt: tieAt,
        });
        const newer = await repo.saveJob({
          ...newJob(2),
          requesterId: "me-1",
          publishedAt: new Date(tieAt.getTime() + 60_000),
        });
        const tie2 = await repo.saveJob({
          ...newJob(3),
          requesterId: "me-1",
          publishedAt: tieAt,
        });

        const page = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 50,
          offset: 0,
        });
        // newer 独占更晚的 publishedAt；两张同秒 Job 里 id 小的在前。
        const [tieWinner, tieLoser] =
          tie1.id < tie2.id ? [tie1, tie2] : [tie2, tie1];
        expect(page.jobs.map((j) => j.id)).toEqual([
          newer.id,
          tieWinner.id,
          tieLoser.id,
        ]);
        expect(page.total).toBe(3);
      });

      it("分页：limit/offset 切页正确；offset 越界返回空 jobs、total 不变（#3623）", async () => {
        const j1 = await repo.saveJob({ ...newJob(1), requesterId: "me-1" });
        const j2 = await repo.saveJob({ ...newJob(2), requesterId: "me-1" });
        const j3 = await repo.saveJob({ ...newJob(3), requesterId: "me-1" });

        const firstPage = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 2,
          offset: 0,
        });
        expect(firstPage.jobs.map((j) => j.id)).toEqual([j3.id, j2.id]);
        expect(firstPage.total).toBe(3);

        const secondPage = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 2,
          offset: 2,
        });
        expect(secondPage.jobs.map((j) => j.id)).toEqual([j1.id]);
        expect(secondPage.total).toBe(3);

        const beyond = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 10,
          offset: 3,
        });
        expect(beyond.jobs).toEqual([]);
        expect(beyond.total).toBe(3);
      });

      it("limit 为 0、201、1.5，offset 为 -1、2.5，requesterIds 为空数组或含非字符串时抛 RangeError（#3623）", async () => {
        const bad = async (
          opts: Parameters<typeof repo.listRequesterJobsPage>[0],
        ) =>
          expect(repo.listRequesterJobsPage(opts)).rejects.toThrow(RangeError);
        await bad({ requesterIds: ["me-1"], limit: 0, offset: 0 });
        await bad({ requesterIds: ["me-1"], limit: 201, offset: 0 });
        await bad({ requesterIds: ["me-1"], limit: 1.5, offset: 0 });
        await bad({ requesterIds: ["me-1"], limit: 10, offset: -1 });
        await bad({ requesterIds: ["me-1"], limit: 10, offset: 2.5 });
        await bad({ requesterIds: [], limit: 10, offset: 0 });
        await bad({ requesterIds: ["me-1", 42 as never], limit: 10, offset: 0 });
        await bad({ requesterIds: [null as never], limit: 10, offset: 0 });
        // 边界值合法：1 与 MAX 都放行。
        await expect(
          repo.listRequesterJobsPage({
            requesterIds: ["me-1"],
            limit: 1,
            offset: 0,
          }),
        ).resolves.toEqual({ jobs: [], total: 0 });
        await expect(
          repo.listRequesterJobsPage({
            requesterIds: ["me-1"],
            limit: 200,
            offset: 0,
          }),
        ).resolves.toEqual({ jobs: [], total: 0 });
      });

      it("返回副本：改返回值不动存储（#3623）", async () => {
        const job = await repo.saveJob({ ...newJob(1), requesterId: "me-1" });
        const page = await repo.listRequesterJobsPage({
          requesterIds: ["me-1"],
          limit: 50,
          offset: 0,
        });
        const listedJob = page.jobs[0];
        if (listedJob === undefined) {
          throw new Error("前置：列表要读得到 Job");
        }
        listedJob.title = "改了标题";

        expect((await repo.getJob(job.id))?.title).toBe(job.title);
      });
    });

    it("getLatestPublishedJobForRequester 返回 publishedAt 最晚的已发布 Job；同值按 id 稳定排序", async () => {
      const earlier = await repo.saveJob({
        ...newJob(1),
        requesterId: "requester-a",
      });
      const later = await repo.saveJob({
        ...newJob(2),
        requesterId: "requester-a",
      });
      const latest = await repo.getLatestPublishedJobForRequester("requester-a");
      expect(latest?.id).toBe(later.id);
      expect(latest).toEqual(later);

      // publishedAt 同值时按 id 升序取第一张：无论保存顺序如何结果稳定。
      const tieAt = new Date(PUBLISHED_AT.getTime() + 30 * 60_000);
      const tie1 = await repo.saveJob({
        ...newJob(3),
        requesterId: "requester-b",
        publishedAt: tieAt,
      });
      const tie2 = await repo.saveJob({
        ...newJob(4),
        requesterId: "requester-b",
        publishedAt: tieAt,
      });
      const tieWinner = tie1.id < tie2.id ? tie1 : tie2;
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-b"))?.id,
      ).toBe(tieWinner.id);

      // 把更晚那张改回未发布状态后，前一张重新成为最新已发布。
      await repo.updateJob({ ...later, status: "pendingPayment" });
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-a"))?.id,
      ).toBe(earlier.id);
    });

    it("getLatestPublishedJobForRequester 跳过 pendingPayment / paymentFailed 的最新单，其余状态都算已发布", async () => {
      const open = await repo.saveJob({ ...newJob(1), requesterId: "requester-a" });
      await repo.saveJob({
        ...newJob(2),
        requesterId: "requester-a",
        status: "pendingPayment",
      });
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-a"))?.id,
      ).toBe(open.id);

      await repo.saveJob({
        ...newJob(3),
        requesterId: "requester-a",
        status: "paymentFailed",
      });
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-a"))?.id,
      ).toBe(open.id);

      // cancelled / expired 也算已发布：比 open 单更晚就返回它。
      const cancelled = await repo.saveJob({
        ...newJob(4),
        requesterId: "requester-a",
        status: "cancelled",
      });
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-a"))?.id,
      ).toBe(cancelled.id);
      await repo.saveJob({
        ...newJob(5),
        requesterId: "requester-a",
        status: "expired",
      });
      const grabbed = await repo.saveJob({
        ...newJob(6),
        requesterId: "requester-a",
        status: "grabbed",
      });
      expect(
        (await repo.getLatestPublishedJobForRequester("requester-a"))?.id,
      ).toBe(grabbed.id);
    });

    it("getLatestPublishedJobForRequester 不返回别的 Requester 的 Job；没有 Job 或 id 非法返回 undefined", async () => {
      await repo.saveJob({ ...newJob(1), requesterId: "requester-a" });
      // 别的 Requester 有更晚的已发布单，也不影响 requester-a 的结果。
      await repo.saveJob({ ...newJob(2), requesterId: "requester-b" });

      const latest = await repo.getLatestPublishedJobForRequester("requester-a");
      expect(latest?.requesterId).toBe("requester-a");

      expect(
        await repo.getLatestPublishedJobForRequester("requester-nobody"),
      ).toBeUndefined();
      // 非法 id（路由直接进来）按「没有」处理，不抛错。
      expect(
        await repo.getLatestPublishedJobForRequester("not an id"),
      ).toBeUndefined();

      // 全部改成未发布状态后同样返回 undefined。
      await repo.saveJob({ ...newJob(3), requesterId: "requester-c", status: "pendingPayment" });
      expect(
        await repo.getLatestPublishedJobForRequester("requester-c"),
      ).toBeUndefined();
    });

    it("getLatestPublishedJobForRequester 返回副本：改返回值不动存储", async () => {
      const saved = await repo.saveJob({ ...newJob(1), requesterId: "requester-a" });
      const latest = await repo.getLatestPublishedJobForRequester("requester-a");
      if (latest === undefined) throw new Error("前置：已发布单要读得到");
      latest.title = "改了标题";
      latest.price = 1;
      latest.description.text = "改了描述";

      const again = await repo.getLatestPublishedJobForRequester("requester-a");
      expect(again?.id).toBe(saved.id);
      expect(again).toEqual(saved);
    });

    // requesterId 由 #2856 的路由直接带进来（#325 同一口径）：形状非法的
    // 按「没有」处理，返回 undefined，不能抛错或 500。
    it.each(controlChars)(
      "非法形状的 id（$label）：getLatestPublishedJobForRequester 返回 undefined，不抛错",
      async ({ value }) => {
        expect(
          await repo.getLatestPublishedJobForRequester(value),
        ).toBeUndefined();
      },
    );

    it("updateJob 更新不存在的 Job 抛 not found", async () => {
      const job = await repo.saveJob(newJob(1));
      await expect(
        repo.updateJob({ ...job, id: "missing" }),
      ).rejects.toThrow(/not found/);
    });

    it("claimJob 建出 Assignment 并把 Job 置为 grabbed；同一 Job 第二次 claim 返回 undefined", async () => {
      const job = await repo.saveJob(newJob(1));
      const assignment = await repo.claimJob(job.id, "worker-1", GRABBED_AT);
      if (assignment === undefined) {
        throw new Error("claimJob 意外返回 undefined");
      }
      expect(assignment).toEqual({
        id: expect.any(String),
        jobId: job.id,
        workerId: "worker-1",
        requesterId: job.requesterId,
        status: "grabbed",
        grabbedAt: GRABBED_AT,
        variations: [],
        rejections: [],
      });
      expect(await repo.getJob(job.id)).toEqual({ ...job, status: "grabbed" });
      expect(await repo.getAssignment(assignment.id)).toEqual(assignment);
      expect(await repo.listAssignments()).toEqual([assignment]);

      // Job 已不是 open：第二个 Worker 拿不到。
      expect(
        await repo.claimJob(job.id, "worker-2", GRABBED_AT),
      ).toBeUndefined();
      // Job 不存在同样返回 undefined。
      expect(
        await repo.claimJob("missing", "worker-1", GRABBED_AT),
      ).toBeUndefined();
      expect(await repo.listAssignments()).toEqual([assignment]);
    });

    // #1997（ADR 0014「上限和间隔怎么算」）：自动成交在 Assignment 上
    // 记 autoGrabbedAt，手动 Grab 不记——每天上限和两单最小间隔只数
    // 自动单，来源靠这个键区分。整个对象 toEqual：手动单读回不能多出
    // 键（键值为 undefined 也不行，显式用 in 断言）。
    it("claimJob 带 { auto: true } 建 autoGrabbedAt = 成交时刻；不带时读回无此键（#1997）", async () => {
      const autoJob = await repo.saveJob(newJob(1));
      const auto = await repo.claimJob(
        autoJob.id,
        "worker-1",
        GRABBED_AT,
        undefined,
        undefined,
        { auto: true },
      );
      if (auto === undefined) {
        throw new Error("claimJob(…, { auto: true }) 意外返回 undefined");
      }
      expect(auto).toEqual({
        id: expect.any(String),
        jobId: autoJob.id,
        workerId: "worker-1",
        requesterId: autoJob.requesterId,
        status: "grabbed",
        grabbedAt: GRABBED_AT,
        variations: [],
        rejections: [],
        autoGrabbedAt: GRABBED_AT,
      });
      const manualJob = await repo.saveJob(newJob(2));
      const manual = await claimOrFail(repo, manualJob.id, "worker-2");
      expect(manual).toEqual({
        id: expect.any(String),
        jobId: manualJob.id,
        workerId: "worker-2",
        requesterId: manualJob.requesterId,
        status: "grabbed",
        grabbedAt: GRABBED_AT,
        variations: [],
        rejections: [],
      });
      expect("autoGrabbedAt" in manual).toBe(false);
      expect("autoGrabbedAt" in (await repo.getAssignment(manual.id))!).toBe(
        false,
      );
      // 自动单读回带键、时刻等于成交时刻
      const autoStored = await repo.getAssignment(auto.id);
      expect(autoStored?.autoGrabbedAt).toEqual(GRABBED_AT);
    });

    // #3318：验收方式与每轮重新放出的时刻落在 Assignment 上。键可有
    // 可无（旧数据为 NULL），读回不能多出键（键值为 undefined 也不行，
    // 显式用 in 断言），写入后读回一致。
    it("Assignment 没验收 / 没重新放出时读回无 acceptanceMethod、reopenedAt 键；transition 写入后读回一致（#3318）", async () => {
      const job = await repo.saveJob(newJob(20));
      const claimed = await claimOrFail(repo, job.id, "worker-20");
      // 刚 Grab：两键都 absent
      expect("acceptanceMethod" in claimed).toBe(false);
      expect("reopenedAt" in claimed).toBe(false);
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);

      // 验收：acceptanceMethod 随状态转移写入（completeAcceptance 的
      // manual / auto 都走 transitionAssignmentWithEntries）
      const acceptedAt = new Date("2026-01-06T09:00:00.000Z");
      const accepted = await repo.transitionAssignmentWithEntries(
        {
          ...claimed,
          status: "accepted",
          acceptedAt,
          acceptanceMethod: "manual",
        },
        preWithoutVariations("grabbed", 0),
        [],
      );
      expect(accepted).toEqual({
        ...claimed,
        status: "accepted",
        acceptedAt,
        acceptanceMethod: "manual",
      });
      expect(await repo.getAssignment(claimed.id)).toEqual(accepted);

      // 重新放出：reopenedAt 随转移写入（reopenAfterNoShow 走
      // transitionAssignmentAndJobWithEntries），读回一致
      const reopenedJob = await repo.saveJob(newJob(21));
      const noShow = await claimOrFail(repo, reopenedJob.id, "worker-21");
      const reopenedAt = new Date("2026-01-07T10:00:00.000Z");
      const reopened = await repo.transitionAssignmentAndJobWithEntries(
        { ...noShow, status: "withdrawn", noShowAt: acceptedAt, reopenedAt },
        preWithoutVariations("grabbed", 0),
        "open",
        [],
        { reopenedAt },
      );
      expect(reopened).toEqual({
        ...noShow,
        status: "withdrawn",
        noShowAt: acceptedAt,
        reopenedAt,
      });
      expect(await repo.getAssignment(noShow.id)).toEqual(reopened);
      expect("acceptanceMethod" in (await repo.getAssignment(noShow.id))!).toBe(
        false,
      );

      // 不带键的整体覆盖（同 noShowAt 等可空列）：列清回 NULL，键消失。
      // 调用方不会写显式 undefined（InMemory 的 copyAssignment 会把
      // undefined 原样存成键），用解构摘键模拟真实形态。
      if (accepted === undefined) {
        throw new Error("transitionAssignmentWithEntries 意外返回 undefined");
      }
      const { acceptedAt: _acceptedAt, acceptanceMethod: _method, ...bare } =
        accepted;
      const withdrawn = {
        ...bare,
        status: "withdrawn" as const,
      };
      expect(await repo.transitionAssignmentWithEntries(
        withdrawn,
        preWithoutVariations("accepted", 0),
        [],
      )).toEqual(withdrawn);
      const cleared = await repo.getAssignment(accepted.id);
      expect("acceptanceMethod" in cleared!).toBe(false);
      expect("reopenedAt" in cleared!).toBe(false);
    });

    // #3796（ACC-021）：打回 / 验收记下「是哪个成员操作的」。rejections
    // 在 jsonb 里，rejectedBy 跟着每条打回记录各自记；acceptedBy 是
    // assignments 的可空列。两处键可有可无（旧数据都没有），读回不能
    // 多出键（键值为 undefined 也不行，显式用 in 断言），写入后读回一致。
    it("打回记录不带 rejectedBy、Assignment 不带 acceptedBy 时读回无这两键；transition 写入后读回一致（#3796）", async () => {
      const job = await repo.saveJob(newJob(22));
      const claimed = await claimOrFail(repo, job.id, "worker-22");
      // 刚 Grab：acceptedBy absent
      expect("acceptedBy" in claimed).toBe(false);
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);
      expect("acceptedBy" in (await repo.getAssignment(claimed.id))!).toBe(
        false,
      );

      const submittedAt = new Date("2026-01-06T10:00:00.000Z");
      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-22"],
          note: { text: "all done", lang: "en" },
          submittedAt,
        },
      };
      expect(
        await repo.transitionAssignment(
          submitted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(submitted);

      // 第一次打回带 rejectedBy（企业单的具体成员；个人单是发单人本人）
      const firstRejection: Rejection = {
        reason: { text: "Not clean enough", lang: "en" },
        photoRefs: [],
        rejectedAt: new Date("2026-01-06T11:00:00.000Z"),
        rejectedBy: "member-22",
      };
      const first = await repo.transitionAssignment(
        { ...submitted, status: "rejected", rejections: [firstRejection] },
        preWithoutVariations("evidenceSubmitted", 0),
      );
      expect(first).toEqual({
        ...submitted,
        status: "rejected",
        rejections: [firstRejection],
      });
      expect(await repo.getAssignment(claimed.id)).toEqual(first);
      if (first === undefined) {
        throw new Error("transitionAssignment 意外返回 undefined");
      }

      // 重交后第二次打回不带 rejectedBy（旧数据口径）。照调用方的写法
      // 从读回的 assignment 续写：已有的打回记录原样带过去。显式写的
      // undefined 不算「写了」——PG 存 jsonb 时会丢掉值为 undefined 的
      // 键，fake 读回同样不能多出这个键。
      const resubmittedAt = new Date("2026-01-06T12:00:00.000Z");
      const resubmitted: Assignment = {
        ...first,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-23"],
          note: { text: "fixed", lang: "en" },
          submittedAt: resubmittedAt,
        },
      };
      expect(
        await repo.transitionAssignment(
          resubmitted,
          preWithoutVariations("rejected", 1),
        ),
      ).toEqual(resubmitted);
      const secondRejection: Rejection = {
        reason: { text: "抽屉还卡着", lang: "zh" },
        photoRefs: [],
        rejectedAt: new Date("2026-01-06T13:00:00.000Z"),
        rejectedBy: undefined,
      };
      const rejected = await repo.transitionAssignment(
        {
          ...resubmitted,
          status: "rejected",
          rejections: [...resubmitted.rejections, secondRejection],
        },
        preWithoutVariations("evidenceSubmitted", 1),
      );
      const read = await repo.getAssignment(claimed.id);
      expect(read).toEqual(rejected);
      if (read === undefined || read.rejections.length !== 2) {
        throw new Error("getAssignment 意外读不到两条打回记录");
      }
      // 逐条记：第一条有，第二条没有（不能是值为 undefined 的键）
      expect(read.rejections[0]?.rejectedBy).toBe("member-22");
      expect("rejectedBy" in read.rejections[0]!).toBe(true);
      expect("rejectedBy" in read.rejections[1]!).toBe(false);
      if (rejected === undefined) {
        throw new Error("transitionAssignment 意外返回 undefined");
      }

      // 验收：acceptedBy 随状态转移写入，读回一致
      const finalSubmitted: Assignment = {
        ...rejected,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-24"],
          note: { text: "fixed again", lang: "en" },
          submittedAt: new Date("2026-01-06T14:00:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignmentWithEntries(
          finalSubmitted,
          preWithoutVariations("rejected", 2),
          [],
        ),
      ).toEqual(finalSubmitted);
      const acceptedAt = new Date("2026-01-06T15:00:00.000Z");
      const accepted = await repo.transitionAssignmentWithEntries(
        {
          ...finalSubmitted,
          status: "accepted",
          acceptedAt,
          acceptanceMethod: "manual",
          acceptedBy: "member-23",
        },
        preWithoutVariations("evidenceSubmitted", 2),
        [],
      );
      expect(accepted).toEqual({
        ...finalSubmitted,
        status: "accepted",
        acceptedAt,
        acceptanceMethod: "manual",
        acceptedBy: "member-23",
      });
      expect(await repo.getAssignment(claimed.id)).toEqual(accepted);
      expect((await repo.getAssignment(claimed.id))?.acceptedBy).toBe(
        "member-23",
      );
      if (accepted === undefined) {
        throw new Error("transitionAssignmentWithEntries 意外返回 undefined");
      }

      // 不带键的整体覆盖（同 acceptanceMethod 等可空列）：列清回 NULL，
      // 键消失。显式 undefined 同样不算「写了」——PG 的写法是 ?? null，
      // fake 读回也不能多出这个键。打回记录上的 rejectedBy 不受影响。
      const withdrawn: Assignment = {
        ...accepted,
        status: "withdrawn",
        acceptedBy: undefined,
      };
      expect(
        await repo.transitionAssignmentWithEntries(
          withdrawn,
          preWithoutVariations("accepted", 2),
          [],
        ),
      ).toEqual(withdrawn);
      const cleared = await repo.getAssignment(claimed.id);
      expect("acceptedBy" in cleared!).toBe(false);
      expect("rejectedBy" in cleared!.rejections[0]!).toBe(true);
      expect("rejectedBy" in cleared!.rejections[1]!).toBe(false);
    });

    // #1997：给每天上限和两单最小间隔的核对（#1998 接进调度规则），
    // 一次查出；只含自动单，边界当刻算在内、早 1ms 的不算。
    it("listAutoGrabsSince 一次查出 autoGrabbedAt >= since 的自动成交：边界当刻在内、早 1ms 不算，手动单不在结果（#1997）", async () => {
      // 同一 Worker 的两张单时间窗错开，避开重叠拦截（#479）。较晚的
      // t2 先成交、较早的 t1 后成交：插入顺序与时刻顺序相反，结果仍按
      // autoGrabbedAt 升序才锁得住排序（#2036 验收）。
      const first = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const second = await repo.saveJob(newJobWithWindow(2, 11, 12));
      const manualJob = await repo.saveJob(newJobWithWindow(3, 9, 10));
      const t1 = new Date("2026-02-01T03:00:00.000Z");
      const t2 = new Date(t1.getTime() + 1);
      const auto2 = await repo.claimJob(
        second.id,
        "worker-1",
        t2,
        undefined,
        undefined,
        { auto: true },
      );
      const auto1 = await repo.claimJob(
        first.id,
        "worker-1",
        t1,
        undefined,
        undefined,
        { auto: true },
      );
      const manual = await repo.claimJob(manualJob.id, "worker-2", t2);
      expect(manual).toBeDefined();
      expect(auto1).toBeDefined();
      expect(auto2).toBeDefined();

      // since 早于全部成交：两单都在，按 autoGrabbedAt 升序
      expect(
        await repo.listAutoGrabsSince(new Date(t1.getTime() - 1)),
      ).toEqual([
        { workerId: "worker-1", autoGrabbedAt: t1 },
        { workerId: "worker-1", autoGrabbedAt: t2 },
      ]);
      // 边界当刻算在内
      expect(await repo.listAutoGrabsSince(t1)).toEqual([
        { workerId: "worker-1", autoGrabbedAt: t1 },
        { workerId: "worker-1", autoGrabbedAt: t2 },
      ]);
      // 早 1ms 的不算：since = t2 时 t1 那单（早 1ms）不在结果里
      expect(await repo.listAutoGrabsSince(t2)).toEqual([
        { workerId: "worker-1", autoGrabbedAt: t2 },
      ]);
      expect(
        await repo.listAutoGrabsSince(new Date(t2.getTime() + 1)),
      ).toEqual([]);
    });

    // #1997：autoGrabbedAt 是成交时刻的历史事实，状态推进（含放弃转
    // withdrawn）不改它——上限和间隔按它算，被清空就少算单。
    it("autoGrabbedAt 在状态变化（含放弃转 withdrawn）后保留（#1997）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await repo.claimJob(
        job.id,
        "worker-1",
        GRABBED_AT,
        undefined,
        undefined,
        { auto: true },
      );
      expect(claimed).toBeDefined();
      if (claimed === undefined) throw new Error("claimJob 意外返回 undefined");
      // 放弃转 withdrawn：autoGrabbedAt 不被条件更新的整行覆盖清掉
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimed, status: "withdrawn", abandonedAt: claimed.grabbedAt },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toEqual({
        ...claimed,
        status: "withdrawn",
        abandonedAt: claimed.grabbedAt,
        autoGrabbedAt: claimed.grabbedAt,
      });
      expect(
        (await repo.getAssignment(claimed.id))?.autoGrabbedAt,
      ).toEqual(claimed.grabbedAt);
      // 推进后的单仍按原成交时刻查出
      expect(await repo.listAutoGrabsSince(claimed.grabbedAt)).toEqual([
        { workerId: claimed.workerId, autoGrabbedAt: claimed.grabbedAt },
      ]);
    });

    // #3115（Availability 6/10）：「只看我有空的」的数据一次查出
    // （#3116 接抢单列表入口、#3118 复用），不再全表扫 + 逐条 getJob。
    // 只含该 Worker 进行中（IN_PROGRESS_STATUSES）的单；accepted /
    // disputed / withdrawn 和别的工人的单都不在结果里。
    it("listInProgressAssignmentWindows 一次查出该工人进行中单的时间窗：四种进行中状态都在且带标题，accepted / disputed / withdrawn / 别的工人不在，没有时返回 []（#3115）", async () => {
      // 同一 Worker 的几张单时间窗错开，避开重叠拦截（#479）。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const checkedInJob = await repo.saveJob(newJobWithWindow(3, 10, 11));
      const evidenceJob = await repo.saveJob(newJobWithWindow(5, 11, 12));
      const rejectedJob = await repo.saveJob(newJobWithWindow(7, 12, 13));
      const acceptedJob = await repo.saveJob(newJobWithWindow(9, 13, 14));
      const disputedJob = await repo.saveJob(newJobWithWindow(11, 14, 15));
      const withdrawnJob = await repo.saveJob(newJobWithWindow(13, 15, 16));
      const otherJob = await repo.saveJob(newJobWithWindow(15, 16, 17));

      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const claimedCheckedIn = await claimOrFail(
        repo,
        checkedInJob.id,
        "worker-1",
      );
      const claimedEvidence = await claimOrFail(
        repo,
        evidenceJob.id,
        "worker-1",
      );
      const claimedRejected = await claimOrFail(
        repo,
        rejectedJob.id,
        "worker-1",
      );
      const claimedAccepted = await claimOrFail(
        repo,
        acceptedJob.id,
        "worker-1",
      );
      const claimedDisputed = await claimOrFail(
        repo,
        disputedJob.id,
        "worker-1",
      );
      const claimedWithdrawn = await claimOrFail(
        repo,
        withdrawnJob.id,
        "worker-1",
      );
      const otherClaim = await claimOrFail(repo, otherJob.id, "worker-2");

      // 四种进行中状态各推一单：grabbed 已在上面，checkedIn /
      // evidenceSubmitted / rejected 再推三种（rejected 仍占时间段，
      // Rework 打回后不算完）。推进时刻取成交后一小时，只作夹具。
      const advancedAt = new Date(GRABBED_AT.getTime() + 3_600_000);
      const checkedIn = await repo.transitionAssignment(
        { ...claimedCheckedIn, status: "checkedIn", checkedInAt: advancedAt },
        preWithoutVariations("grabbed", 0),
      );
      if (checkedIn === undefined) throw new Error("checkedIn 没写成");
      const submitted = {
        ...claimedEvidence,
        status: "evidenceSubmitted" as const,
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: advancedAt,
        },
      };
      expect(
        await repo.transitionAssignment(
          submitted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(submitted);
      expect(
        await repo.transitionAssignment(
          { ...claimedRejected, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();

      // accepted 要经 evidenceSubmitted 推进去；disputed 要经 rejected。
      const acceptedBase = {
        ...claimedAccepted,
        status: "evidenceSubmitted" as const,
        evidence: {
          photoRefs: ["photo-2"],
          note: { text: "done", lang: "en" },
          submittedAt: advancedAt,
        },
      };
      expect(
        await repo.transitionAssignment(
          acceptedBase,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(acceptedBase);
      const accepted = {
        ...acceptedBase,
        status: "accepted" as const,
        acceptedAt: advancedAt,
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("evidenceSubmitted", 0),
        ),
      ).toEqual(accepted);
      expect(
        await repo.transitionAssignment(
          { ...claimedDisputed, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      const disputed = {
        ...claimedDisputed,
        status: "disputed" as const,
        disputedAt: advancedAt,
      };
      expect(
        await repo.transitionAssignment(
          disputed,
          preWithoutVariations("rejected", 0),
        ),
      ).toEqual(disputed);

      // withdrawn（放弃，abandonedAt 有值；No-show 的 withdrawn 同样不算）。
      const withdrawn = await repo.transitionAssignmentAndJobWithEntries(
        { ...claimedWithdrawn, status: "withdrawn", abandonedAt: advancedAt },
        preWithoutVariations("grabbed", 0),
        "open",
        [],
      );
      expect(withdrawn).toEqual({
        ...claimedWithdrawn,
        status: "withdrawn",
        abandonedAt: advancedAt,
      });
      if (withdrawn === undefined) throw new Error("withdrawn 没写成");

      // 前置：不进结果的单都在库里、状态各自到位（过滤不是因为不存在）。
      const stored = await repo.listAssignments();
      const byId = new Map(stored.map((a) => [a.id, a]));
      expect(byId.get(accepted.id)?.status).toBe("accepted");
      expect(byId.get(disputed.id)?.status).toBe("disputed");
      expect(byId.get(withdrawn.id)?.status).toBe("withdrawn");
      expect(stored.some((a) => a.workerId === "worker-2")).toBe(true);

      // 该 Worker 的四种进行中状态各一单，按写入顺序（seq）升序；每条
      // 带 assignmentId、jobId、Job 标题与时间窗。
      expect(await repo.listInProgressAssignmentWindows("worker-1")).toEqual([
        {
          assignmentId: grabbed.id,
          jobId: grabbedJob.id,
          title: grabbedJob.title,
          timeWindow: grabbedJob.timeWindow,
        },
        {
          assignmentId: checkedIn.id,
          jobId: checkedInJob.id,
          title: checkedInJob.title,
          timeWindow: checkedInJob.timeWindow,
        },
        {
          assignmentId: submitted.id,
          jobId: evidenceJob.id,
          title: evidenceJob.title,
          timeWindow: evidenceJob.timeWindow,
        },
        {
          assignmentId: claimedRejected.id,
          jobId: rejectedJob.id,
          title: rejectedJob.title,
          timeWindow: rejectedJob.timeWindow,
        },
      ]);
      // 别的工人的单不串进 worker-1 的结果，也不影响 worker-2 自己查。
      const otherWindows = await repo.listInProgressAssignmentWindows(
        "worker-2",
      );
      expect(otherWindows).toEqual([
        {
          assignmentId: otherClaim.id,
          jobId: otherJob.id,
          title: otherJob.title,
          timeWindow: otherJob.timeWindow,
        },
      ]);
      // 没有进行中单的工人返回空数组。
      expect(await repo.listInProgressAssignmentWindows("worker-3")).toEqual(
        [],
      );
    });

    // #3299：getReliability 改走的按人读取，一条查询、不随全表增长。
    // 只含本人的全部行（任何状态，含放弃与 No-show 行），按写入顺序
    // （seq）升序；workerId 形状不合法不查库、返回 []。
    it("listAssignmentsForWorker 只返回该工人的 Assignment：任何状态（含 withdrawn、放弃、No-show 行）都在，别的工人不串、按 seq 升序（#3299）", async () => {
      const at = new Date("2026-01-05T09:30:00.000Z");
      // 两个工人的单交错写入，锁「按 seq 排」而不是「按工人分块」；
      // 时间窗错开，避开重叠拦截（#479）。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const otherJob = await repo.saveJob(newJobWithWindow(2, 20, 21));
      const abandonedJob = await repo.saveJob(newJobWithWindow(3, 11, 12));
      const otherAbandonedJob = await repo.saveJob(newJobWithWindow(4, 22, 23));
      const noShowJob = await repo.saveJob(newJobWithWindow(5, 13, 14));
      const rejectedJob = await repo.saveJob(newJobWithWindow(6, 15, 16));

      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const otherClaim = await claimOrFail(repo, otherJob.id, "worker-2");
      const claimedAbandoned = await claimOrFail(
        repo,
        abandonedJob.id,
        "worker-1",
      );
      const claimedOtherAbandoned = await claimOrFail(
        repo,
        otherAbandonedJob.id,
        "worker-2",
      );
      const claimedNoShow = await claimOrFail(repo, noShowJob.id, "worker-1");
      const claimedRejected = await claimOrFail(
        repo,
        rejectedJob.id,
        "worker-1",
      );

      // 四种状态各一单：grabbed 在用、rejected 打回、放弃（withdrawn +
      // abandonedAt，Job 回 open）、No-show（withdrawn + noShowAt）。
      expect(
        await repo.transitionAssignment(
          { ...claimedRejected, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimedAbandoned, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimedOtherAbandoned, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignment(
          { ...claimedNoShow, status: "withdrawn", noShowAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();

      // 前置：这些行都在库里、worker-2 也有自己的行（过滤不是因为不
      // 存在）；worker-1 的四种状态按写入顺序各一单，前一条 withdrawn
      // 带 abandonedAt、后一条带 noShowAt（放弃与 No-show 都算）。
      const stored = await repo.listAssignments();
      expect(stored.some((a) => a.id === otherClaim.id)).toBe(true);
      const worker1Rows = stored.filter((a) => a.workerId === "worker-1");
      expect(worker1Rows[0]).toEqual(grabbed);
      expect(worker1Rows.map((a) => a.status)).toEqual([
        "grabbed",
        "withdrawn",
        "withdrawn",
        "rejected",
      ]);
      expect(worker1Rows[1].abandonedAt).toEqual(at);
      expect(worker1Rows[1].noShowAt).toBeUndefined();
      expect(worker1Rows[2].noShowAt).toEqual(at);
      expect(worker1Rows[2].abandonedAt).toBeUndefined();

      // 与 listAssignments 的本人行同口径、同顺序（seq 升序）；对象是
      // 拷贝（同 listAssignments 的 copy 写法，内部态不漏出去）。
      expect(await repo.listAssignmentsForWorker("worker-1")).toEqual(
        worker1Rows,
      );
      // 别的工人的单不串进来；worker-2 查自己的也是全量。
      expect(await repo.listAssignmentsForWorker("worker-2")).toEqual(
        stored.filter((a) => a.workerId === "worker-2"),
      );
      // 没有行的工人返回空数组。
      expect(await repo.listAssignmentsForWorker("worker-3")).toEqual([]);
    });

    // 形状非法的 workerId（控制字符、斜杠、全角斜杠、空串、超长串）
    // 按查无处理，返回 []、不查库（#3299）。
    it.each(["\u0000worker", "worker/1", "worker／1", "", "x".repeat(129)])(
      "listAssignmentsForWorker 对非法形状的 workerId %j 返回 []",
      async (workerId) => {
        expect(await repo.listAssignmentsForWorker(workerId)).toEqual([]);
      },
    );

    // #3299：Grab 前置检查与 getAssignmentForJob 改走的按 Job 读取，
    // 一条查询、不随全表增长。只含这些 Job 的全部行（任何状态，含放弃
    // 的旧行与 No-show 行），按写入顺序（seq）升序；jobIds 为空不查库
    // 返回 []，形状不合法的 id 忽略。
    it("listAssignmentsForJobs 只返回这些 Job 的 Assignment：任何状态（含放弃的旧行、No-show 行）都在，别的 Job 不串、按 seq 升序（#3299）", async () => {
      const at = new Date("2026-01-05T09:30:00.000Z");
      // 两个 Job 上的行交错写入，锁「按 seq 排」而不是「按 Job 分块」；
      // 时间窗错开，避开重叠拦截（#479）。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const otherJob = await repo.saveJob(newJobWithWindow(2, 20, 21));
      const abandonedJob = await repo.saveJob(newJobWithWindow(3, 11, 12));
      const noShowJob = await repo.saveJob(newJobWithWindow(4, 13, 14));
      const rejectedJob = await repo.saveJob(newJobWithWindow(5, 15, 16));

      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const otherClaim = await claimOrFail(repo, otherJob.id, "worker-2");
      const claimedAbandoned = await claimOrFail(
        repo,
        abandonedJob.id,
        "worker-1",
      );
      const claimedNoShow = await claimOrFail(repo, noShowJob.id, "worker-1");
      const claimedRejected = await claimOrFail(
        repo,
        rejectedJob.id,
        "worker-1",
      );

      // 四个 Job 各一种状态：grabbed 在用、rejected 打回、放弃
      //（withdrawn + abandonedAt，Job 回 open）、No-show（withdrawn +
      // noShowAt）。
      expect(
        await repo.transitionAssignment(
          { ...claimedRejected, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimedAbandoned, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignment(
          { ...claimedNoShow, status: "withdrawn", noShowAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      // 放弃后 Job 回 open，别人再抢：同一 Job 上旧行在前、新行在后，
      // getAssignmentForJob 取最后一条依赖这个顺序（#3063）。
      const regrabbed = await claimOrFail(repo, abandonedJob.id, "worker-3");

      // 前置：这些行都在库里、别的 Job 上也有行（过滤不是因为不存在）。
      const stored = await repo.listAssignments();
      expect(stored.some((a) => a.id === otherClaim.id)).toBe(true);
      const wantedJobs = [
        grabbedJob.id,
        abandonedJob.id,
        noShowJob.id,
        rejectedJob.id,
      ];
      const expected = stored.filter((a) => wantedJobs.includes(a.jobId));
      expect(expected.map((a) => a.id)).toEqual([
        grabbed.id,
        claimedAbandoned.id,
        claimedNoShow.id,
        claimedRejected.id,
        regrabbed.id,
      ]);

      // 只返回这些 Job 的行、按 seq 升序；对象是拷贝（同 listAssignments
      // 的 copy 写法，内部态不漏出去）。
      expect(await repo.listAssignmentsForJobs(wantedJobs)).toEqual(expected);
      // 单个 Job 也一样；放弃的旧行（abandonedAt 有值）与 No-show 行都在。
      expect(await repo.listAssignmentsForJobs([noShowJob.id])).toEqual(
        expected.filter((a) => a.jobId === noShowJob.id),
      );
      expect(
        (await repo.listAssignmentsForJobs([abandonedJob.id])).map((a) => a.id),
      ).toEqual([claimedAbandoned.id, regrabbed.id]);
    });

    // 空数组不查库、返回 []；形状非法的 id（控制字符、斜杠、全角斜杠、
    // 空串、超长串）忽略——全部非法时同样返回 []（#3299）。
    it.each([
      { jobIds: [], label: "空数组" },
      { jobIds: ["\u0000job", "job/1", "job／1", "", "x".repeat(129)], label: "全非法" },
    ])("listAssignmentsForJobs 对 $label 的 jobIds 返回 []", async ({ jobIds }) => {
      expect(await repo.listAssignmentsForJobs(jobIds)).toEqual([]);
    });

    // 混合合法与非法的 id：非法的忽略，合法的照常查出（#3299）。
    it("listAssignmentsForJobs 对混合合法与非法的 jobIds 忽略非法、查出合法 id 的 Job", async () => {
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      expect(
        await repo.listAssignmentsForJobs([
          "\u0000job",
          "job/1",
          "",
          grabbedJob.id,
        ]),
      ).toEqual([grabbed]);
    });

    // #3544：getReliabilities 改走的按工人批量读取，一条查询、不随全表
    // 增长。只含这些 Worker 的全部行（任何状态，含放弃的旧行与 No-show
    // 行），按写入顺序（seq）升序；workerIds 为空不查库返回 []，形状
    // 不合法的 id 忽略、去重后再查。
    it("listAssignmentsForWorkers 只返回这些工人的 Assignment：任何状态（含放弃的旧行、No-show 行）都在，别的工人不串、按 seq 升序（#3544）", async () => {
      const at = new Date("2026-01-05T09:30:00.000Z");
      // 两个工人的行交错写入，锁「按 seq 排」而不是「按工人分块」；
      // 时间窗错开，避开重叠拦截（#479）。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const otherJob = await repo.saveJob(newJobWithWindow(2, 20, 21));
      const abandonedJob = await repo.saveJob(newJobWithWindow(3, 11, 12));
      const noShowJob = await repo.saveJob(newJobWithWindow(4, 13, 14));
      const rejectedJob = await repo.saveJob(newJobWithWindow(5, 15, 16));

      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const otherClaim = await claimOrFail(repo, otherJob.id, "worker-2");
      const claimedAbandoned = await claimOrFail(
        repo,
        abandonedJob.id,
        "worker-1",
      );
      const claimedNoShow = await claimOrFail(repo, noShowJob.id, "worker-1");
      const claimedRejected = await claimOrFail(
        repo,
        rejectedJob.id,
        "worker-2",
      );

      // 四种状态各一单：grabbed 在用、rejected 打回、放弃（withdrawn +
      // abandonedAt，Job 回 open）、No-show（withdrawn + noShowAt）。
      expect(
        await repo.transitionAssignment(
          { ...claimedRejected, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimedAbandoned, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignment(
          { ...claimedNoShow, status: "withdrawn", noShowAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      // 放弃后 Job 回 open，别的工人再抢：同一 Job 上旧行在前、新行在后，
      // worker-2 查到自己这份历史。
      const regrabbed = await claimOrFail(repo, abandonedJob.id, "worker-2");

      // 前置：这些行都在库里、worker-2 也有自己的行（过滤不是因为不存在）。
      const stored = await repo.listAssignments();
      expect(stored.some((a) => a.id === claimedRejected.id)).toBe(true);
      const wantedWorkers = ["worker-1", "worker-2"];
      const expected = stored.filter((a) =>
        wantedWorkers.includes(a.workerId),
      );
      // 只返回这些工人的行、按 seq 升序（= 写入顺序：grabbed、w2 的
      // otherClaim、放弃行、No-show 行、w2 的打回行、重抢行）；对象是
      // 拷贝（同 listAssignments 的 copy 写法，内部态不漏出去）。
      expect(expected.map((a) => a.id)).toEqual([
        grabbed.id,
        otherClaim.id,
        claimedAbandoned.id,
        claimedNoShow.id,
        claimedRejected.id,
        regrabbed.id,
      ]);
      expect(await repo.listAssignmentsForWorkers(wantedWorkers)).toEqual(
        expected,
      );
      // 单个工人也一样；放弃的旧行（abandonedAt 有值）与 No-show 行都在。
      expect(await repo.listAssignmentsForWorkers(["worker-1"])).toEqual(
        expected.filter((a) => a.workerId === "worker-1"),
      );
      // 重复 id 去重后仍是一份全量（Set 口径）。
      expect(
        await repo.listAssignmentsForWorkers(["worker-1", "worker-1"]),
      ).toEqual(expected.filter((a) => a.workerId === "worker-1"));
      // 没有行的工人返回空数组。
      expect(await repo.listAssignmentsForWorkers(["worker-3"])).toEqual([]);
    });

    // 空数组不查库、返回 []；形状非法的 id（控制字符、斜杠、全角斜杠、
    // 空串、超长串）忽略——全部非法时同样返回 []（#3544）。
    it.each([
      { workerIds: [], label: "空数组" },
      {
        workerIds: ["\u0000worker", "worker/1", "worker／1", "", "x".repeat(129)],
        label: "全非法",
      },
    ])("listAssignmentsForWorkers 对 $label 的 workerIds 返回 []", async ({
      workerIds,
    }) => {
      expect(await repo.listAssignmentsForWorkers(workerIds)).toEqual([]);
    });

    // 混合合法与非法的 id：非法的忽略，合法的照常查出（#3544）。
    it("listAssignmentsForWorkers 对混合合法与非法的 workerIds 忽略非法、查出合法 id 的行", async () => {
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      expect(
        await repo.listAssignmentsForWorkers([
          "\u0000worker",
          "worker/1",
          "",
          "worker-1",
        ]),
      ).toEqual([grabbed]);
    });

    // #3540：后台到期规则的窄查询（#3541 接入）。status 命中或 id 命中
    // 都返回、一条查询按 seq 升序；两个集合都空不查库，形状非法的 id
    // 忽略（PG 侧的查询次数与索引另有 pool.query 计数 + EXPLAIN 用例）。
    it("listAssignmentsByStatusOrIds：只按状态、只按 id、两侧都命中不重复，任何状态的行都按 seq 升序（#3540）", async () => {
      const at = new Date("2026-01-05T09:30:00.000Z");
      // 行在四个 Job 上交错写入（时间窗与工人错开，避开重叠拦截
      // #479），覆盖 grabbed、rejected、放弃、No-show 四种形态；写入
      // 顺序即 seq 升序，故意把 withdrawn 行也排在前面，锁「id 命中的
      // 行不受状态限制」时顺序不塌回输入顺序。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const rejectedJob = await repo.saveJob(newJobWithWindow(2, 20, 21));
      const abandonedJob = await repo.saveJob(newJobWithWindow(3, 11, 12));
      const noShowJob = await repo.saveJob(newJobWithWindow(4, 13, 14));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const rejectedClaim = await claimOrFail(repo, rejectedJob.id, "worker-2");
      const claimedAbandoned = await claimOrFail(
        repo,
        abandonedJob.id,
        "worker-1",
      );
      const claimedNoShow = await claimOrFail(repo, noShowJob.id, "worker-3");
      expect(
        await repo.transitionAssignment(
          { ...rejectedClaim, status: "rejected" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimedAbandoned, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignment(
          { ...claimedNoShow, status: "withdrawn", noShowAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();

      // 前置：四行都在库里（过滤不是因为不存在）；写入顺序即 seq。
      const stored = await repo.listAssignments();
      const idsInWriteOrder = [
        grabbed.id,
        rejectedClaim.id,
        claimedAbandoned.id,
        claimedNoShow.id,
      ];
      expect(stored.map((a) => a.id)).toEqual(idsInWriteOrder);

      // 只按状态：grabbed 与 rejected 在（跨 Job），withdrawn 两行不串。
      expect(
        (
          await repo.listAssignmentsByStatusOrIds(["grabbed", "rejected"], [])
        ).map((a) => a.id),
      ).toEqual([grabbed.id, rejectedClaim.id]);
      // 只按 id：任何状态都命中（放弃行、No-show 行都在），且传入顺序
      // 相反时仍按 seq 升序，不照输入顺序返回。
      expect(
        (
          await repo.listAssignmentsByStatusOrIds([], [
            claimedNoShow.id,
            claimedAbandoned.id,
            rejectedClaim.id,
            grabbed.id,
          ])
        ).map((a) => a.id),
      ).toEqual(idsInWriteOrder);
      // 两侧都命中：grabbed 行两侧同时命中只出现一次，rejected 行由
      // ids 侧带回；没有重复、没有多出 withdrawn 行。
      const bothSides = await repo.listAssignmentsByStatusOrIds(
        ["grabbed"],
        [grabbed.id, rejectedClaim.id],
      );
      expect(bothSides.map((a) => a.id)).toEqual([grabbed.id, rejectedClaim.id]);
      expect(
        bothSides.filter((a) => a.id === grabbed.id),
      ).toHaveLength(1);
    });

    it.each([
      { label: "statuses 与 ids 都为空", statuses: [], ids: [] },
      {
        label: "statuses 为空、ids 全非法",
        statuses: [],
        ids: ["\u0000job", "job/1", "job／1", "", "x".repeat(129)],
      },
    ])(
      "listAssignmentsByStatusOrIds 对 $label 不查库、返回 []（#3540）",
      async ({ statuses, ids }) => {
        expect(await repo.listAssignmentsByStatusOrIds(statuses, ids)).toEqual(
          [],
        );
      },
    );

    it("listAssignmentsByStatusOrIds 对混合合法与非法的 ids 忽略非法、合法 id 的行照常返回（#3540）", async () => {
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      expect(
        await repo.listAssignmentsByStatusOrIds(
          [],
          ["\u0000job", "job/1", "job／1", "", "b\\c", grabbed.id],
        ),
      ).toEqual([grabbed]);
    });

    // #3540：定位保留清理的窄查询（#3542 接入）。已验收（acceptedAt
    // 有值）且不晚于 acceptedBefore、或 id 命中，seq 升序；两个条件都
    // 空不查库，形状非法的 id 忽略。
    it("listAssignmentsAcceptedBeforeOrIds：只按验收时间（含等于截止）、只按 id、两侧都命中不重复，seq 升序（#3540）", async () => {
      const cutoff = new Date("2026-01-06T12:00:00.000Z");
      // 已验收三行：早于 / 晚于 / 恰好等于截止；在用一行没验收
      //（acceptedAt 为空，时间一侧永远带不回它）。写入顺序即 seq。
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const earlyJob = await repo.saveJob(newJobWithWindow(2, 20, 21));
      const lateJob = await repo.saveJob(newJobWithWindow(3, 11, 12));
      const atCutoffJob = await repo.saveJob(newJobWithWindow(4, 13, 14));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      const earlyClaim = await claimOrFail(repo, earlyJob.id, "worker-2");
      const lateClaim = await claimOrFail(repo, lateJob.id, "worker-3");
      const atCutoffClaim = await claimOrFail(repo, atCutoffJob.id, "worker-4");
      expect(
        await repo.transitionAssignment(
          {
            ...earlyClaim,
            status: "accepted",
            acceptedAt: new Date("2026-01-06T09:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.transitionAssignment(
          {
            ...lateClaim,
            status: "accepted",
            acceptedAt: new Date("2026-01-06T15:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      // 恰好等于截止也收（≤，不是 <）。
      expect(
        await repo.transitionAssignment(
          { ...atCutoffClaim, status: "accepted", acceptedAt: cutoff },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();

      // 只按时间（ids 为空，全靠时间一侧）：严格早于与恰好等于截止的
      // 两行都在、seq 升序；晚于截止的和没验收的不在。
      const timeOnly = (
        await repo.listAssignmentsAcceptedBeforeOrIds(cutoff, [])
      ).map((a) => a.id);
      expect(timeOnly).toEqual([earlyClaim.id, atCutoffClaim.id]);
      expect(timeOnly).not.toContain(lateClaim.id);
      expect(timeOnly).not.toContain(grabbed.id);
      // 只按 id：没验收的在用行也因 ids 命中（ids 不受时间限制）。
      expect(
        (await repo.listAssignmentsAcceptedBeforeOrIds(undefined, [grabbed.id])).map(
          (a) => a.id,
        ),
      ).toEqual([grabbed.id]);
      // 两侧都命中：早验收行两侧同时命中只出现一次，在用行由 ids 侧
      // 带回，恰在截止的行仍由时间一侧带回；晚验收的不在。
      const bothSides = await repo.listAssignmentsAcceptedBeforeOrIds(cutoff, [
        earlyClaim.id,
        grabbed.id,
      ]);
      expect(bothSides.map((a) => a.id)).toEqual([
        grabbed.id,
        earlyClaim.id,
        atCutoffClaim.id,
      ]);
      expect(bothSides.filter((a) => a.id === earlyClaim.id)).toHaveLength(1);
    });

    it.each([
      { label: "acceptedBefore 与 ids 都为空", acceptedBefore: undefined, ids: [] },
      {
        label: "acceptedBefore 为空、ids 全非法",
        acceptedBefore: undefined,
        ids: ["\u0000job", "job/1", "job／1", "", "x".repeat(129)],
      },
    ])(
      "listAssignmentsAcceptedBeforeOrIds 对 $label 不查库、返回 []（#3540）",
      async ({ acceptedBefore, ids }) => {
        expect(
          await repo.listAssignmentsAcceptedBeforeOrIds(acceptedBefore, ids),
        ).toEqual([]);
      },
    );

    it("listAssignmentsAcceptedBeforeOrIds 对混合合法与非法的 ids 忽略非法、合法 id 的行照常返回（#3540）", async () => {
      const grabbedJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const grabbed = await claimOrFail(repo, grabbedJob.id, "worker-1");
      expect(
        await repo.listAssignmentsAcceptedBeforeOrIds(undefined, [
          "\u0000job",
          "job/1",
          "job／1",
          "",
          "b\\c",
          grabbed.id,
        ]),
      ).toEqual([grabbed]);
    });

    // #3545：运营奖金候选月的窄查询。时间（acceptedAt / noShowAt /
    // abandonedAt 任一落在 [from, to)，不判 status 保持超集）、id、
    // jobId 三类条件 OR，seq 升序、同时命中不重复；ids / jobIds 为空
    // 对应条件不生效，形状非法的 id 忽略。
    it("listAssignmentsForBonusMonth：三类条件各自命中、边界（等于 from 命中、等于 to 不命中）、多类命中不重复，seq 升序（#3545）", async () => {
      const from = new Date("2026-01-06T00:00:00.000Z");
      const to = new Date("2026-01-07T00:00:00.000Z");
      const accept = async (claimed: Assignment, acceptedAt: Date) => {
        expect(
          await repo.transitionAssignment(
            { ...claimed, status: "accepted", acceptedAt },
            preWithoutVariations("grabbed", 0),
          ),
        ).toBeDefined();
      };

      // 在用一行（无任何时间）→ 只能由 ids 带回；窗口内 accepted 两行
      //（一行为恰好等于 from，命中；另一组用例盖恰好等于 to 的不命中）。
      const inUseJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const inUseA = await claimOrFail(repo, inUseJob.id, "worker-1");
      const acceptedJob = await repo.saveJob(newJobWithWindow(2, 11, 12));
      const acceptedB = await claimOrFail(repo, acceptedJob.id, "worker-2");
      await accept(acceptedB, new Date("2026-01-06T09:00:00.000Z"));
      const atFromJob = await repo.saveJob(newJobWithWindow(3, 13, 14));
      const atFromC = await claimOrFail(repo, atFromJob.id, "worker-3");
      await accept(atFromC, from);
      // 恰好等于 to 不收（半开区间，< 不是 ≤）。
      const atToJob = await repo.saveJob(newJobWithWindow(4, 15, 16));
      const atToD = await claimOrFail(repo, atToJob.id, "worker-4");
      await accept(atToD, to);
      // 窗口内 No-show 与放弃（withdrawn 行，时间各自独立判）。
      const noShowJob = await repo.saveJob(newJobWithWindow(5, 17, 18));
      const noShowClaim = await claimOrFail(repo, noShowJob.id, "worker-5");
      expect(
        await repo.transitionAssignment(
          {
            ...noShowClaim,
            status: "withdrawn",
            noShowAt: new Date("2026-01-06T10:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      const noShowBeforeJob = await repo.saveJob(newJobWithWindow(6, 19, 20));
      const noShowBeforeClaim = await claimOrFail(
        repo,
        noShowBeforeJob.id,
        "worker-6",
      );
      // 窗口之前一天的 No-show：时间一侧不带回。
      expect(
        await repo.transitionAssignment(
          {
            ...noShowBeforeClaim,
            status: "withdrawn",
            noShowAt: new Date("2026-01-05T23:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      const abandonedJob = await repo.saveJob(newJobWithWindow(7, 21, 22));
      const abandonedClaim = await claimOrFail(repo, abandonedJob.id, "worker-7");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          {
            ...abandonedClaim,
            status: "withdrawn",
            abandonedAt: new Date("2026-01-06T11:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      // 同一 Job 的两行：放弃行在窗口之前（只能由 jobId 带回），放弃后
      // 重抢的行在窗口内（时间与 jobId 同时命中）。
      const historyJob = await repo.saveJob(newJobWithWindow(8, 23, 24));
      const historyClaim = await claimOrFail(repo, historyJob.id, "worker-8");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          {
            ...historyClaim,
            status: "withdrawn",
            abandonedAt: new Date("2026-01-05T12:00:00.000Z"),
          },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      const regrabbed = await repo.claimJob(
        historyJob.id,
        "worker-9",
        new Date("2026-01-06T00:30:00.000Z"),
      );
      if (regrabbed === undefined) throw new Error("re-claim failed");
      await accept(regrabbed, new Date("2026-01-06T12:00:00.000Z"));

      // 三类同时开：各类各自命中，seq 升序；acceptedB（时间 + ids）、
      // regrabbed（时间 + jobId）同时命中只出现一次。
      const all = await repo.listAssignmentsForBonusMonth({
        from,
        to,
        ids: [inUseA.id, acceptedB.id],
        jobIds: [historyJob.id],
      });
      expect(all.map((a) => a.id)).toEqual([
        inUseA.id,
        acceptedB.id,
        atFromC.id,
        noShowClaim.id,
        abandonedClaim.id,
        historyClaim.id,
        regrabbed.id,
      ]);
      expect(all.filter((a) => a.id === acceptedB.id)).toHaveLength(1);
      expect(all.filter((a) => a.id === regrabbed.id)).toHaveLength(1);

      // 只按时间（ids / jobIds 为空，对应条件不生效）：在用行与窗口外
      // 的历史行、No-show 都不回；等于 to 的行不回。
      const timeOnly = await repo.listAssignmentsForBonusMonth({
        from,
        to,
        ids: [],
        jobIds: [],
      });
      expect(timeOnly.map((a) => a.id)).toEqual([
        acceptedB.id,
        atFromC.id,
        noShowClaim.id,
        abandonedClaim.id,
        regrabbed.id,
      ]);

      // 时间窗口外：在用行由 ids 一侧带回。
      const idsOnly = await repo.listAssignmentsForBonusMonth({
        from: new Date("2026-02-01T00:00:00.000Z"),
        to: new Date("2026-02-02T00:00:00.000Z"),
        ids: [inUseA.id],
        jobIds: [],
      });
      expect(idsOnly.map((a) => a.id)).toEqual([inUseA.id]);
      // 时间窗口外：窗口外的历史行由 jobId 一侧带回——同一 Job 的全部
      // 行都在（重抢行的时间在窗口内也一样带，jobId 不受时间限制）。
      const jobIdsOnly = await repo.listAssignmentsForBonusMonth({
        from: new Date("2026-02-01T00:00:00.000Z"),
        to: new Date("2026-02-02T00:00:00.000Z"),
        ids: [],
        jobIds: [historyJob.id],
      });
      expect(jobIdsOnly.map((a) => a.id)).toEqual([
        historyClaim.id,
        regrabbed.id,
      ]);
    });

    it.each([
      { label: "ids 与 jobIds 都为空", ids: [] as string[], jobIds: [] as string[] },
      {
        label: "ids 全非法",
        ids: ["\u0000job", "job/1", "job／1", "", "b\\c", "x".repeat(129)],
        jobIds: [] as string[],
      },
      {
        label: "jobIds 全非法",
        ids: [] as string[],
        jobIds: ["\u0000job", "job/1", "job／1", "", "b\\c", "x".repeat(129)],
      },
    ])(
      "listAssignmentsForBonusMonth 对 $label：形状非法的 id 忽略、时间窗口内无行返回 []（#3545）",
      async ({ ids, jobIds }) => {
        // 窗口取用例没有行覆盖的 2 月：时间一侧命中不了，ids / jobIds
        // 全非法（或为空）时对应条件不生效，PG 上含 NUL 的串直接进
        // inArray 会抛错。
        expect(
          await repo.listAssignmentsForBonusMonth({
            from: new Date("2026-02-01T00:00:00.000Z"),
            to: new Date("2026-02-02T00:00:00.000Z"),
            ids,
            jobIds,
          }),
        ).toEqual([]);
      },
    );

    it("listAssignmentsForBonusMonth 对混合合法与非法的 ids / jobIds 忽略非法、合法 id 的行照常返回（#3545）", async () => {
      // 时间窗口取 2 月（无行覆盖）：命中的两行都只能靠 id / jobId 侧。
      const inUseJob = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const inUseA = await claimOrFail(repo, inUseJob.id, "worker-1");
      const historyJob = await repo.saveJob(newJobWithWindow(2, 11, 12));
      const historyClaim = await claimOrFail(repo, historyJob.id, "worker-2");
      const withdrawn = await repo.transitionAssignmentAndJobWithEntries(
        {
          ...historyClaim,
          status: "withdrawn",
          abandonedAt: new Date("2026-01-05T12:00:00.000Z"),
        },
        preWithoutVariations("grabbed", 0),
        "open",
        [],
      );
      if (withdrawn === undefined) throw new Error("withdrawn 没写成");
      expect(
        await repo.listAssignmentsForBonusMonth({
          from: new Date("2026-02-01T00:00:00.000Z"),
          to: new Date("2026-02-02T00:00:00.000Z"),
          ids: ["\u0000job", "job/1", "", "b\\c", inUseA.id],
          jobIds: ["job／1", "x".repeat(129), historyJob.id],
        }),
      ).toEqual([inUseA, withdrawn]);
    });

    // #3543：photos 路由改走的按 ref 反查（推翻 #236 的代拍板「不加
    // 端口、全表扫描就够」）：匹配五处引用、只回一行。ref 必须是 36
    // 位小写 UUID（与路由同一份 isValidPhotoRef），非 UUID 的串（如
    // 本文件其他用例里的 "photo-1"）按查无处理。
    it("findAssignmentByPhotoRef 五处引用各自命中；多条命中取 seq 最小的一条；不命中返回 undefined（#3543）", async () => {
      const refBefore = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
      const refBefores = "3f2504e0-4f89-11d3-9a0c-0305e82c3302";
      const refEvidence = "3f2504e0-4f89-11d3-9a0c-0305e82c3303";
      const refRejection = "3f2504e0-4f89-11d3-9a0c-0305e82c3304";
      const refRejectionEvidence = "3f2504e0-4f89-11d3-9a0c-0305e82c3305";

      // 五个工人的单各引一处（五个工人互不挡时间窗），写入顺序即 seq
      // 升序；每条用 transitionAssignment 推到带照片引用的状态。
      const beforeJob = await repo.saveJob(newJob(1));
      const before = await claimOrFail(repo, beforeJob.id, "worker-1");
      const checkedInBefore: Assignment = {
        ...before,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: refBefore,
      };
      expect(
        await repo.transitionAssignment(
          checkedInBefore,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(checkedInBefore);

      const beforesJob = await repo.saveJob(newJob(2));
      const befores = await claimOrFail(repo, beforesJob.id, "worker-2");
      const checkedInBefores: Assignment = {
        ...befores,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:06:00.000Z"),
        beforePhotoRefs: ["photo-before-2", refBefores],
      };
      expect(
        await repo.transitionAssignment(
          checkedInBefores,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(checkedInBefores);

      const evidenceJob = await repo.saveJob(newJob(3));
      const evidenceClaim = await claimOrFail(repo, evidenceJob.id, "worker-3");
      const submittedEvidence: Assignment = {
        ...evidenceClaim,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1", refEvidence],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(
          submittedEvidence,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(submittedEvidence);

      const rejectionJob = await repo.saveJob(newJob(4));
      const rejectionClaim = await claimOrFail(repo, rejectionJob.id, "worker-4");
      const submittedForRejection: Assignment = {
        ...rejectionClaim,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(
          submittedForRejection,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(submittedForRejection);
      const rejectedWithRefs: Assignment = {
        ...submittedForRejection,
        status: "rejected",
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: [refRejection],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          rejectedWithRefs,
          preWithoutVariations("evidenceSubmitted", 0),
        ),
      ).toEqual(rejectedWithRefs);

      const rejectionEvidenceJob = await repo.saveJob(newJob(5));
      const rejectionEvidenceClaim = await claimOrFail(
        repo,
        rejectionEvidenceJob.id,
        "worker-5",
      );
      const submittedForRejectionEvidence: Assignment = {
        ...rejectionEvidenceClaim,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(
          submittedForRejectionEvidence,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(submittedForRejectionEvidence);
      const rejectedWithEvidenceRefs: Assignment = {
        ...submittedForRejectionEvidence,
        status: "rejected",
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: [],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
            // 打回时快照的完工照片 ref（#321）：旧数据的这一键可能没有，
            // 只有 photoRefs: [] 的打回记录不能因为同键缺失而误命中。
            evidencePhotoRefs: [refRejectionEvidence],
            evidenceSubmittedAt: new Date("2026-01-05T11:40:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          rejectedWithEvidenceRefs,
          preWithoutVariations("evidenceSubmitted", 0),
        ),
      ).toEqual(rejectedWithEvidenceRefs);

      // 五处引用各自反查到自己的那一条，整行原样读回。
      expect(await repo.findAssignmentByPhotoRef(refBefore)).toEqual(
        checkedInBefore,
      );
      expect(await repo.findAssignmentByPhotoRef(refBefores)).toEqual(
        checkedInBefores,
      );
      expect(await repo.findAssignmentByPhotoRef(refEvidence)).toEqual(
        submittedEvidence,
      );
      expect(await repo.findAssignmentByPhotoRef(refRejection)).toEqual(
        rejectedWithRefs,
      );
      expect(await repo.findAssignmentByPhotoRef(refRejectionEvidence)).toEqual(
        rejectedWithEvidenceRefs,
      );

      // 多条命中取 seq 最小的一条：再写一条引用同 ref 的更晚的单，
      // 反查仍回第一条（与调用方原来的 .find 写入顺序一致）。
      const againJob = await repo.saveJob(newJob(6));
      const again = await claimOrFail(repo, againJob.id, "worker-6");
      await repo.transitionAssignment(
        {
          ...again,
          status: "checkedIn",
          checkedInAt: new Date("2026-01-05T09:07:00.000Z"),
          beforePhotoRef: refBefore,
        },
        preWithoutVariations("grabbed", 0),
      );
      expect(
        (await repo.findAssignmentByPhotoRef(refBefore))?.id,
      ).toBe(before.id);

      // 不命中：格式合法但没人引用的 ref 返回 undefined。
      expect(
        await repo.findAssignmentByPhotoRef(
          "3f2504e0-4f89-11d3-9a0c-0305e82c3306",
        ),
      ).toBeUndefined();
    });

    // 形状不合法的 ref（控制字符、反斜杠 / 斜杠、非 ASCII 近形字符、
    // 空串 / 超长串、非字符串）按查无处理、返回 undefined，不查库
    //（#3543；PG 侧「不查库」另有 pool.query 计数用例锁住）。
    it.each(
      [
        ...controlChars,
        ...slashBackslash,
        ...nonAsciiLookalikes,
        ...emptyAndLong,
        ...nonStrings,
      ] as ReadonlyArray<{ label: string; value: unknown }>,
    )(
      "findAssignmentByPhotoRef 对非法形状的 ref（$label）返回 undefined",
      async ({ value }) => {
        expect(
          await repo.findAssignmentByPhotoRef(value as string),
        ).toBeUndefined();
      },
    );

    // #1999：放弃过（abandonedAt 有值）的 Worker 一次查出，自动分配
    // 拿它排除。只认 abandonedAt——免责退出 / Grab 后取消（withdrawn
    // 无 abandonedAt）不算放弃，不能一并排除。
    it("listAbandonedWorkers 一次查出这些 Job 上放弃过的 Worker：在用的不在、免责退出的 withdrawn 不在、jobIds 之外的 Job 不串、空数组返回 []（#1999）", async () => {
      // job1：worker-1 放弃（Job 回 open），worker-2 再 Grab 在用
      //（同一 Job 一条放弃 + 一条在用，#629 的形状）。
      const job1 = await repo.saveJob(newJob(1));
      const abandoned1 = await claimOrFail(repo, job1.id, "worker-1");
      const abandonedAt1 = new Date("2026-01-05T09:30:00.000Z");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...abandoned1, status: "withdrawn", abandonedAt: abandonedAt1 },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toEqual({
        ...abandoned1,
        status: "withdrawn",
        abandonedAt: abandonedAt1,
      });
      await claimOrFail(repo, job1.id, "worker-2");

      // job2：worker-1 免责退出（#402）：withdrawn 但没有 abandonedAt。
      const job2 = await repo.saveJob(newJob(2));
      const withdrawn2 = await claimOrFail(repo, job2.id, "worker-1");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...withdrawn2, status: "withdrawn" },
          preWithoutVariations("grabbed", 0),
          "cancelled",
          [],
        ),
      ).toEqual({ ...withdrawn2, status: "withdrawn" });

      // job3：worker-3 放弃，不进下面第一次查询的 jobIds，验证不串。
      const job3 = await repo.saveJob(newJob(3));
      const abandoned3 = await claimOrFail(repo, job3.id, "worker-3");
      const abandonedAt3 = new Date("2026-01-05T09:31:00.000Z");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...abandoned3, status: "withdrawn", abandonedAt: abandonedAt3 },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toEqual({
        ...abandoned3,
        status: "withdrawn",
        abandonedAt: abandonedAt3,
      });

      // 放弃者在结果里；同一 Job 在用的、免责退出的 withdrawn 都不在。
      expect(await repo.listAbandonedWorkers([job1.id, job2.id])).toEqual([
        { jobId: job1.id, workerId: "worker-1" },
      ]);
      // jobIds 之外的 Job 不串：job3 的放弃只随 job3 查出。
      expect(await repo.listAbandonedWorkers([job3.id])).toEqual([
        { jobId: job3.id, workerId: "worker-3" },
      ]);
      expect(await repo.listAbandonedWorkers([job2.id])).toEqual([]);
      // 空数组直接空，不碰任何 Job。
      expect(await repo.listAbandonedWorkers([])).toEqual([]);
    });

    it("listOverdueGrabbedAssignments 粗筛 Time Window 已开始、仍 grabbed 的 Assignment：开始当刻在内、早 1ms 不算，open / 已 Check-in / 已判 No-show / 已放弃 / 窗口未开始的都不在（#2546）", async () => {
      const start = new Date("2026-01-05T09:00:00.000Z");
      // job1：仍 grabbed，候选。
      const job1 = await repo.saveJob(newJob(1));
      const a1 = await claimOrFail(repo, job1.id, "worker-1");
      // job2：没人 Grab（open）。
      await repo.saveJob(newJob(2));
      // job3：已 Check-in。
      const job3 = await repo.saveJob(newJob(3));
      const a3 = await claimOrFail(repo, job3.id, "worker-3");
      expect(
        await repo.transitionAssignment(
          { ...a3, status: "checkedIn", checkedInAt: start },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      // job4：已判过 No-show（withdrawn + noShowAt），Job 仍 grabbed。
      const job4 = await repo.saveJob(newJob(4));
      const a4 = await claimOrFail(repo, job4.id, "worker-4");
      expect(
        await repo.transitionAssignment(
          { ...a4, status: "withdrawn", noShowAt: start },
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual({ ...a4, status: "withdrawn", noShowAt: start });
      // job5：已放弃，Job 回 open。
      const job5 = await repo.saveJob(newJob(5));
      const a5 = await claimOrFail(repo, job5.id, "worker-5");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...a5, status: "withdrawn", abandonedAt: start },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
      // job6：10:00 才开始。
      const job6 = await repo.saveJob(newJobWithWindow(6, 10, 12));
      const a6 = await claimOrFail(repo, job6.id, "worker-6");

      const grabbed1 = await repo.getJob(job1.id);
      const grabbed6 = await repo.getJob(job6.id);
      expect(
        await repo.listOverdueGrabbedAssignments(new Date(start.getTime() - 1)),
      ).toEqual([]);
      expect(await repo.listOverdueGrabbedAssignments(start)).toEqual([
        { assignment: a1, job: grabbed1 },
      ]);
      expect(
        await repo.listOverdueGrabbedAssignments(new Date("2026-01-05T10:00:00.000Z")),
      ).toEqual([
        { assignment: a1, job: grabbed1 },
        { assignment: a6, job: grabbed6 },
      ]);
    });

    it("listUnresolvedNoShows 一次查出未处理的 No-show：Job 已离开 grabbed 的、带 abandonedAt 的、同一 Job 上有更新 Assignment 的旧行都不在（#2546）", async () => {
      const at = new Date("2026-01-05T09:30:00.000Z");
      // job1：普通 No-show，Job 仍 grabbed，在结果里。
      const job1 = await repo.saveJob(newJob(1));
      const a1 = await claimOrFail(repo, job1.id, "worker-1");
      const noShow1 = await repo.transitionAssignment(
        { ...a1, status: "withdrawn", noShowAt: at },
        preWithoutVariations("grabbed", 0),
      );
      expect(noShow1).toEqual({ ...a1, status: "withdrawn", noShowAt: at });
      // job2：No-show 后 Job 已被取消（离开 grabbed）。
      const job2 = await repo.saveJob(newJob(2));
      const a2 = await claimOrFail(repo, job2.id, "worker-2");
      const noShow2 = await repo.transitionAssignment(
        { ...a2, status: "withdrawn", noShowAt: at },
        preWithoutVariations("grabbed", 0),
      );
      if (noShow2 === undefined) throw new Error("job2 的 No-show 没写成");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          noShow2,
          preconditionOf("withdrawn", noShow2),
          "cancelled",
          [],
        ),
      ).toBeDefined();
      // job3：旧行 a3 写着 noShowAt，同一 Job 上有更新的 b3。造法受
      // assignments_job_id_live_unique（abandoned_at 与 no_show_at 都为
      // 空的至多一条）约束：a3 先放弃让出索引位，b3 Grab 后放弃（Job 留
      // grabbed），再把 a3 改成 No-show 并清掉 abandonedAt。
      const job3 = await repo.saveJob(newJob(3));
      const a3 = await claimOrFail(repo, job3.id, "worker-3");
      const abandoned3 = await repo.transitionAssignmentAndJobWithEntries(
        { ...a3, status: "withdrawn", abandonedAt: at },
        preWithoutVariations("grabbed", 0),
        "open",
        [],
      );
      if (abandoned3 === undefined) throw new Error("a3 放弃没写成");
      const b3 = await claimOrFail(repo, job3.id, "worker-4");
      expect(
        await repo.transitionAssignment(
          { ...b3, status: "withdrawn", abandonedAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      const { abandonedAt: _cleared, ...a3WithoutAbandon } = abandoned3;
      expect(
        await repo.transitionAssignment(
          { ...a3WithoutAbandon, noShowAt: at },
          preconditionOf("withdrawn", abandoned3),
        ),
      ).toEqual({ ...a3, status: "withdrawn", noShowAt: at });
      // job4：noShowAt 与 abandonedAt 都有值（已按放弃处理过）。
      const job4 = await repo.saveJob(newJob(4));
      const a4 = await claimOrFail(repo, job4.id, "worker-5");
      expect(
        await repo.transitionAssignment(
          { ...a4, status: "withdrawn", noShowAt: at, abandonedAt: at },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();

      expect(await repo.getJob(job3.id)).toMatchObject({ status: "grabbed" });
      expect(await repo.getJob(job4.id)).toMatchObject({ status: "grabbed" });
      expect(await repo.listUnresolvedNoShows()).toEqual([
        { assignment: noShow1, job: await repo.getJob(job1.id) },
      ]);
    });

    // #2259：Favorite / Block 名单页按 owner 一次查出每位 Worker 最近
    // 一张 Job。口径见端口注释：requesterId 是这位 owner、abandonedAt
    // 无值才算，同刻按后 Grab 的（seq 大者）打平；放弃的那条必须排除，
    // 否则名单页按 jobId 撤销标记会撤到别的 Worker 的 Job。
    // 每个用例的窗口错开（[9,12) 与 [13,14)），绕开同一 Worker 不能
    // 同时持有重叠 Time Window 的 Grab 拦截。
    const at = (hhmm: string) => new Date(`2026-01-05T${hhmm}:00.000Z`);
    // #2263：Organization 的 id（形状符合 app/core/ids.ts 的
    // ORG_ID_PATTERN）与其另一成员的 user id，造 Org Job 用。
    const ORG_ID = "a4b3c2d1-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const OTHER_ORG_ID = "b5c4d3e2-f1a0-4b8c-9d0e-1f2a3b4c5d6e";
    async function saveJobFor(
      n: number,
      owner: string,
      startHour: number,
      publishedBy?: string,
    ): Promise<Job> {
      return repo.saveJob({
        ...newJobWithWindow(n, startHour, startHour + 1),
        requesterId: owner,
        // Organization 名义发布时的经办 Member（个人发布不带该键）。
        ...(publishedBy === undefined ? {} : { publishedBy }),
      });
    }
    async function abandon(claimed: Assignment, abandonedAt: Date): Promise<void> {
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...claimed, status: "withdrawn", abandonedAt },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
        ),
      ).toBeDefined();
    }

    it("listLatestJobsForWorkers 取每位 Worker 最近一张 Job：先 Grab 的不在结果里，grabbedAt 是那次 Grab 的时刻（#2259）", async () => {
      const earlier = await saveJobFor(1, "requester-1", 9);
      const later = await saveJobFor(2, "requester-1", 13);
      expect(
        await repo.claimJob(earlier.id, "worker-1", at("08:00")),
      ).toBeDefined();
      expect(
        await repo.claimJob(later.id, "worker-1", at("08:20")),
      ).toBeDefined();
      const latest = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-1",
      ]);
      expect(latest.get("worker-1")).toEqual({
        jobId: later.id,
        title: "Job 2",
        grabbedAt: at("08:20"),
        requesterId: "requester-1",
      });
    });

    it("listLatestJobsForWorkers 的同刻打平：Grab 时间相同的两条取后 Grab 的（seq 大者）（#2259）", async () => {
      const first = await saveJobFor(1, "requester-1", 9);
      const second = await saveJobFor(2, "requester-1", 13);
      const sameAt = at("08:15");
      expect(
        await repo.claimJob(first.id, "worker-1", sameAt),
      ).toBeDefined();
      expect(
        await repo.claimJob(second.id, "worker-1", sameAt),
      ).toBeDefined();
      const latest = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-1",
      ]);
      expect(latest.get("worker-1")).toEqual({
        jobId: second.id,
        title: "Job 2",
        grabbedAt: sameAt,
        requesterId: "requester-1",
      });
    });

    it("listLatestJobsForWorkers 不算已放弃的 Assignment：放弃后另 Grab 的 Job 才是最近一张，只有放弃的 Worker 不在结果里（#2259）", async () => {
      // worker-2：先 Grab 放弃（Job 回 open），再 Grab 另一张在用。
      const abandonedJob = await saveJobFor(1, "requester-1", 9);
      const abandoned = await repo.claimJob(
        abandonedJob.id,
        "worker-2",
        at("08:40"),
      );
      if (abandoned === undefined) throw new Error("claimJob 意外返回 undefined");
      await abandon(abandoned, at("08:45"));
      const active = await saveJobFor(2, "requester-1", 13);
      expect(
        await repo.claimJob(active.id, "worker-2", at("08:50")),
      ).toBeDefined();
      // worker-5：只有一条放弃的 Assignment，没有在用的，不进结果。
      const onlyAbandonedJob = await saveJobFor(3, "requester-1", 9);
      const onlyAbandoned = await repo.claimJob(
        onlyAbandonedJob.id,
        "worker-5",
        at("08:10"),
      );
      if (onlyAbandoned === undefined)
        throw new Error("claimJob 意外返回 undefined");
      await abandon(onlyAbandoned, at("08:12"));

      const latest = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-2",
        "worker-5",
      ]);
      // 最近的是放弃之后另 Grab 的那张，不是放弃的那张（否则按 jobId
      // 撤销标记会撤到别的 Worker）。
      expect(latest.get("worker-2")).toEqual({
        jobId: active.id,
        title: "Job 2",
        grabbedAt: at("08:50"),
        requesterId: "requester-1",
      });
      expect(latest.has("worker-5")).toBe(false);
      expect(latest.size).toBe(1);
    });

    it("listLatestJobsForWorkers 别的 owner 的 Job 不串：requesterId 不是这位 owner 的不进结果（#2259）", async () => {
      const otherOwner = await saveJobFor(1, "requester-2", 9);
      expect(
        await repo.claimJob(otherOwner.id, "worker-3", at("08:30")),
      ).toBeDefined();
      const latest = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-3",
      ]);
      expect(latest.has("worker-3")).toBe(false);
      expect(latest.size).toBe(0);
    });

    it("listLatestJobsForWorkers 没有 Job 的 Worker 不在结果里、workerIds 为空返回空 Map（#2259）", async () => {
      const job = await saveJobFor(1, "requester-1", 9);
      expect(
        await repo.claimJob(job.id, "worker-1", at("08:00")),
      ).toBeDefined();
      const latest = await repo.listLatestJobsForWorkers("requester-1", [
        "worker-1",
        "worker-4",
      ]);
      expect(latest.has("worker-4")).toBe(false);
      expect(latest.size).toBe(1);
      expect(await repo.listLatestJobsForWorkers("requester-1", [])).toEqual(
        new Map(),
      );
    });

    // #2263：owner 在 Organization 名下发布（publishedBy = owner）的
    // Job 也算「最近一张」，归属看 orgIds（调用方按当前成员关系传入）。
    it("listLatestJobsForWorkers 本人发布的 Organization Job 与个人 Job 混排取最近一张（#2263）", async () => {
      const personalEarly = await saveJobFor(1, "requester-1", 9);
      const orgLater = await saveJobFor(2, ORG_ID, 13, "requester-1");
      const orgEarly = await saveJobFor(3, ORG_ID, 9, "requester-1");
      const personalLater = await saveJobFor(4, "requester-1", 13);
      expect(
        await repo.claimJob(personalEarly.id, "worker-1", at("08:00")),
      ).toBeDefined();
      expect(
        await repo.claimJob(orgLater.id, "worker-1", at("08:20")),
      ).toBeDefined();
      expect(
        await repo.claimJob(orgEarly.id, "worker-2", at("08:10")),
      ).toBeDefined();
      expect(
        await repo.claimJob(personalLater.id, "worker-2", at("08:30")),
      ).toBeDefined();

      const latest = await repo.listLatestJobsForWorkers(
        "requester-1",
        ["worker-1", "worker-2"],
        [ORG_ID],
      );
      // worker-1：Org Job 后 Grab → 最近一张是 Org Job；worker-2：个人
      // Job 后 Grab → 个人 Job 胜。两种归属在同一排序里按 grabbedAt 取最新。
      expect(latest.get("worker-1")).toEqual({
        jobId: orgLater.id,
        title: "Job 2",
        grabbedAt: at("08:20"),
        requesterId: ORG_ID,
      });
      expect(latest.get("worker-2")).toEqual({
        jobId: personalLater.id,
        title: "Job 4",
        grabbedAt: at("08:30"),
        requesterId: "requester-1",
      });
    });

    it("listLatestJobsForWorkers 其他成员发布的 Organization Job 不算（#2263）", async () => {
      const otherPublished = await saveJobFor(1, ORG_ID, 9, "requester-2");
      expect(
        await repo.claimJob(otherPublished.id, "worker-1", at("08:00")),
      ).toBeDefined();
      const latest = await repo.listLatestJobsForWorkers(
        "requester-1",
        ["worker-1"],
        [ORG_ID],
      );
      expect(latest.has("worker-1")).toBe(false);
      expect(latest.size).toBe(0);
    });

    it("listLatestJobsForWorkers orgIds 不含该 Organization 时其 Job 不算，orgIds 为空时只算个人 Job（#2263）", async () => {
      const personal = await saveJobFor(1, "requester-1", 9);
      const orgJob = await saveJobFor(2, ORG_ID, 13, "requester-1");
      expect(
        await repo.claimJob(personal.id, "worker-1", at("08:00")),
      ).toBeDefined();
      expect(
        await repo.claimJob(orgJob.id, "worker-1", at("08:20")),
      ).toBeDefined();
      const personalOnly = new Map([
        [
          "worker-1",
          {
            jobId: personal.id,
            title: "Job 1",
            grabbedAt: at("08:00"),
            requesterId: "requester-1",
          },
        ],
      ]);

      // 不传 orgIds（旧口径）与传空数组：都只算个人 Job。
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1"]),
      ).toEqual(personalOnly);
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1"], []),
      ).toEqual(personalOnly);
      // orgIds 只含别的 Organization：该 Org Job 仍不算。
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1"], [
          OTHER_ORG_ID,
        ]),
      ).toEqual(personalOnly);
      // orgIds 含该 Organization：Org Job 是最近一张。
      expect(
        await repo.listLatestJobsForWorkers("requester-1", ["worker-1"], [
          OTHER_ORG_ID,
          ORG_ID,
        ]),
      ).toEqual(
        new Map([
          [
            "worker-1",
            {
              jobId: orgJob.id,
              title: "Job 2",
              grabbedAt: at("08:20"),
              requesterId: ORG_ID,
            },
          ],
        ]),
      );
    });

    // #3896：名单页的企业标记挂「本人在该 Organization 名下发布的最近
    // 一张」。旧方法每位 Worker 只留全局最近一张，Worker 后来又接了本人
    // 的个人单时企业那一方就查不到。新方法按 (Worker, 所属方) 各取最近
    // 一张：外层 key 是 workerId，内层是所属方（个人 Job 是 owner 本人，
    // Org Job 是 orgId）。哪些 Assignment 算、怎么打平都与旧方法同一口径。
    it("listLatestJobsForWorkersByOwner 同一 Worker 的个人单和企业单各得一条：后接的个人单不挤掉企业那一方（#3896）", async () => {
      const personalEarlier = await saveJobFor(1, "requester-1", 9);
      const orgJob = await saveJobFor(2, ORG_ID, 13, "requester-1");
      const personalLater = await saveJobFor(3, "requester-1", 15);
      const otherWorkerOrgJob = await saveJobFor(4, ORG_ID, 9, "requester-1");
      expect(
        await repo.claimJob(personalEarlier.id, "worker-1", at("08:00")),
      ).toBeDefined();
      expect(
        await repo.claimJob(orgJob.id, "worker-1", at("08:20")),
      ).toBeDefined();
      expect(
        await repo.claimJob(personalLater.id, "worker-1", at("08:30")),
      ).toBeDefined();
      expect(
        await repo.claimJob(otherWorkerOrgJob.id, "worker-2", at("08:10")),
      ).toBeDefined();

      // worker-4 没有在用的 Assignment：不进结果。
      const byOwner = await repo.listLatestJobsForWorkersByOwner(
        "requester-1",
        ["worker-1", "worker-2", "worker-4"],
        [ORG_ID],
      );
      expect(byOwner).toEqual(
        new Map([
          [
            "worker-1",
            new Map([
              [
                "requester-1",
                {
                  jobId: personalLater.id,
                  title: "Job 3",
                  grabbedAt: at("08:30"),
                  requesterId: "requester-1",
                },
              ],
              [
                ORG_ID,
                {
                  jobId: orgJob.id,
                  title: "Job 2",
                  grabbedAt: at("08:20"),
                  requesterId: ORG_ID,
                },
              ],
            ]),
          ],
          [
            "worker-2",
            new Map([
              [
                ORG_ID,
                {
                  jobId: otherWorkerOrgJob.id,
                  title: "Job 4",
                  grabbedAt: at("08:10"),
                  requesterId: ORG_ID,
                },
              ],
            ]),
          ],
        ]),
      );
    });

    it("listLatestJobsForWorkersByOwner 同一 (Worker, 所属方) 下 Grab 时间相同的取后 Grab 的（seq 大者）（#3896）", async () => {
      const orgFirst = await saveJobFor(1, ORG_ID, 9, "requester-1");
      const orgSecond = await saveJobFor(2, ORG_ID, 13, "requester-1");
      const sameAt = at("08:15");
      expect(
        await repo.claimJob(orgFirst.id, "worker-1", sameAt),
      ).toBeDefined();
      expect(
        await repo.claimJob(orgSecond.id, "worker-1", sameAt),
      ).toBeDefined();
      const byOwner = await repo.listLatestJobsForWorkersByOwner(
        "requester-1",
        ["worker-1"],
        [ORG_ID],
      );
      expect(byOwner).toEqual(
        new Map([
          [
            "worker-1",
            new Map([
              [
                ORG_ID,
                {
                  jobId: orgSecond.id,
                  title: "Job 2",
                  grabbedAt: sameAt,
                  requesterId: ORG_ID,
                },
              ],
            ]),
          ],
        ]),
      );
    });

    it("listLatestJobsForWorkersByOwner 别的 Member 发布的企业单、已放弃的 Assignment、orgIds 不含的 Organization 都不算（口径同旧方法）", async () => {
      // worker-1：只接过别的 Member 发布的企业单。
      const otherPublished = await saveJobFor(1, ORG_ID, 9, "requester-2");
      expect(
        await repo.claimJob(otherPublished.id, "worker-1", at("08:00")),
      ).toBeDefined();
      // worker-2：接过本人发布的 Org Job；更早 Grab 的个人单已放弃。
      const orgJob = await saveJobFor(2, ORG_ID, 13, "requester-1");
      const abandonedJob = await saveJobFor(3, "requester-1", 9);
      const abandoned = await repo.claimJob(
        abandonedJob.id,
        "worker-2",
        at("08:10"),
      );
      if (abandoned === undefined) throw new Error("claimJob 意外返回 undefined");
      await abandon(abandoned, at("08:45"));
      expect(
        await repo.claimJob(orgJob.id, "worker-2", at("08:20")),
      ).toBeDefined();
      const workerIds = ["worker-1", "worker-2"];

      // 不传 orgIds 与传空数组：企业单一律不算；放弃的那条也不算。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", workerIds),
      ).toEqual(new Map());
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", workerIds, []),
      ).toEqual(new Map());
      // orgIds 不含该 Organization：该 Org Job 不算。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", workerIds, [
          OTHER_ORG_ID,
        ]),
      ).toEqual(new Map());
      // orgIds 含该 Organization：只剩 worker-2 的企业那一方——别的
      // Member 发布的单与放弃的那条都不进结果。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", workerIds, [
          OTHER_ORG_ID,
          ORG_ID,
        ]),
      ).toEqual(
        new Map([
          [
            "worker-2",
            new Map([
              [
                ORG_ID,
                {
                  jobId: orgJob.id,
                  title: "Job 2",
                  grabbedAt: at("08:20"),
                  requesterId: ORG_ID,
                },
              ],
            ]),
          ],
        ]),
      );
    });

    it("listLatestJobsForWorkersByOwner workerIds 为空或形状都不合法、ownerId 形状不合法时返回空 Map；混着合法的照常返回", async () => {
      const job = await saveJobFor(1, "requester-1", 9);
      expect(
        await repo.claimJob(job.id, "worker-1", at("08:00")),
      ).toBeDefined();
      const expected = new Map([
        [
          "worker-1",
          new Map([
            [
              "requester-1",
              {
                jobId: job.id,
                title: "Job 1",
                grabbedAt: at("08:00"),
                requesterId: "requester-1",
              },
            ],
          ]),
        ],
      ]);

      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", []),
      ).toEqual(new Map());
      // 形状不合法的 id 过滤掉不报错；只剩不合法的（和 ownerId 形状不
      // 合法）按「没有 Job」处理。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", [
          "worker-1\n",
          "",
        ]),
      ).toEqual(new Map());
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1\n", [
          "worker-1",
        ]),
      ).toEqual(new Map());
      // 混着合法的一起查：合法的照常返回，重复的 id 不多出条目。
      expect(
        await repo.listLatestJobsForWorkersByOwner("requester-1", [
          "worker-1",
          "worker-1",
          "worker-1\n",
          "",
          "worker-4",
        ]),
      ).toEqual(expected);
    });

    // #581：待付款 / 支付失败的 Job 不是 open，claimJob 一律拿不到，
    // 状态与 Assignment 都不动（对 Worker 按不存在的 Job 处理）。
    it.each(["pendingPayment", "paymentFailed"] as const)(
      "claimJob 对 %s 的 Job 返回 undefined，状态不变（#581）",
      async (status) => {
        const job = await repo.saveJob({ ...newJob(1), status });

        expect(await repo.claimJob(job.id, "worker-1", GRABBED_AT)).toBeUndefined();
        expect(await repo.getJob(job.id)).toEqual(job);
        expect(await repo.listAssignments()).toEqual([]);
      },
    );

    it("claimJob 拒绝与该 Worker 进行中 Assignment 时间段重叠的 Job（GrabRejectedError，#479）；首尾相接、不同 Worker、已 accepted 都不拦", async () => {
      const job1 = await repo.saveJob(newJobWithWindow(1, 9, 12));
      const claimed = await claimOrFail(repo, job1.id, "worker-1");

      // 与 job1 的 [9,12) 重叠：拒绝，Job 保持 open、Assignment 不多
      const overlap = await repo.saveJob(newJobWithWindow(3, 10, 14));
      const rejection = await repo.claimJob(overlap.id, "worker-1", GRABBED_AT).then(
        (value) => {
          throw new Error(`claimJob 意外成功：${value?.id}`);
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("timeWindowOverlap");
      }
      expect((await repo.getJob(overlap.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([claimed]);

      // 首尾相接（job1 的 end == 这张的 start）不算重叠
      const adjacent = await repo.saveJob(newJobWithWindow(5, 12, 14));
      expect(
        await repo.claimJob(adjacent.id, "worker-1", GRABBED_AT),
      ).toBeDefined();

      // 不同 Worker 的时间段互不影响
      const otherWorker = await repo.saveJob(newJobWithWindow(7, 9, 12));
      expect(
        await repo.claimJob(otherWorker.id, "worker-2", GRABBED_AT),
      ).toBeDefined();

      // job1 推进到 accepted 后不算进行中：同一 Worker 能抢重叠的新单
      //（新单与 adjacent 的 [12,14) 首尾相接，只测 accepted 这一条）
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-06T09:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      const after = await repo.saveJob(newJobWithWindow(9, 9, 12));
      expect(
        await repo.claimJob(after.id, "worker-1", GRABBED_AT),
      ).toBeDefined();
    });

    // #854：比价移进 claimJob 原子段（#961 起 Grab 带 Worker 看到的
    // expectedPrice）。以下用例覆盖：一致照常占单、不一致拒绝且不改动、
    // 不传不受影响、与重叠同时成立时先报 priceChanged、降价竞争。
    it("claimJob 传 expectedPrice：与当前价格一致照常建 Assignment；不传时行为不变；已不是 open 仍返回 undefined（#854）", async () => {
      // 一致：照常占单
      const exact = await repo.saveJob(newJob(1));
      const claimed = await repo.claimJob(
        exact.id,
        "worker-1",
        GRABBED_AT,
        undefined,
        exact.price,
      );
      expect(claimed?.status).toBe("grabbed");
      expect((await repo.getJob(exact.id))?.status).toBe("grabbed");

      // 不传：改过价也照常占单（与 #961 之前的行为一致）
      const unpriced = await repo.saveJob(newJob(3));
      const repriced = await repo.transitionOpenJobWithEntries(
        { ...unpriced, price: 20_000 },
        { status: "open", price: unpriced.price },
        [],
      );
      expect(repriced).toBeDefined();
      expect(
        await repo.claimJob(unpriced.id, "worker-2", GRABBED_AT),
      ).toBeDefined();
      expect((await repo.getJob(unpriced.id))?.status).toBe("grabbed");

      // 已被抢走的 Job 用旧价格 claim：仍返回 undefined，不报 priceChanged
      const taken = await repo.saveJob(newJob(5));
      const lowered = await repo.transitionOpenJobWithEntries(
        { ...taken, price: 5_000 },
        { status: "open", price: taken.price },
        [],
      );
      expect(lowered).toBeDefined();
      await claimOrFail(repo, taken.id, "worker-3");
      expect(
        await repo.claimJob(taken.id, "worker-1", GRABBED_AT, undefined, taken.price),
      ).toBeUndefined();
    });

    it("claimJob 传 expectedPrice 与当前价格不一致：抛 GrabRejectedError(priceChanged)，Job 仍 open、无 Assignment（#854）", async () => {
      const job = await repo.saveJob(newJob(1));
      const rejection = await repo
        .claimJob(job.id, "worker-1", GRABBED_AT, undefined, 9_999)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("priceChanged");
      }
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);
    });

    it("价格不一致与 Time Window 重叠同时成立：先报 priceChanged（#854，两个实现检查顺序一致）", async () => {
      const held = await repo.saveJob(newJobWithWindow(1, 9, 12));
      await claimOrFail(repo, held.id, "worker-1");

      // [10,14) 与已持有的 [9,12) 重叠，且传错的期望价格
      const both = await repo.saveJob(newJobWithWindow(3, 10, 14));
      const rejection = await repo
        .claimJob(both.id, "worker-1", GRABBED_AT, undefined, 9_997)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("priceChanged");
      }
      expect((await repo.getJob(both.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toHaveLength(1);
    });

    // #961 审查提出的竞争：比价通过之后、占单之前降价。移进原子段后
    // 锁定「先降价、再传旧价 claimJob」：必须拒绝且不能按新价占单。
    it("比价后、占单前降价（先降价到 P'，再传旧价 claimJob）：抛 priceChanged，Job 仍 open、价格是 P'、无 Assignment（#854）", async () => {
      const job = await repo.saveJob(newJob(1));
      const dropped = await repo.transitionOpenJobWithEntries(
        { ...job, price: 4_000 },
        { status: "open", price: job.price },
        [],
      );
      expect(dropped).toBeDefined();

      const rejection = await repo
        .claimJob(job.id, "worker-1", GRABBED_AT, undefined, job.price)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("priceChanged");
      }
      const after = await repo.getJob(job.id);
      expect(after?.status).toBe("open");
      expect(after?.price).toBe(4_000);
      expect(await repo.listAssignments()).toEqual([]);
    });

    it("同一 Worker 并发 claimJob 两张重叠单（Promise.all）只成功一张，另一张抛 GrabRejectedError 且 Job 仍 open（#479）", async () => {
      // 两张互相重叠的单（[9,12) 与 [10,14)）：哪张先落地不定，但同一
      // Worker 只能拿到一张（不能假定 Promise.all 里第一个请求获胜）
      const a = await repo.saveJob(newJobWithWindow(1, 9, 12));
      const b = await repo.saveJob(newJobWithWindow(3, 10, 14));
      const results = await Promise.all(
        [a, b].map((job) =>
          repo
            .claimJob(job.id, "worker-1", GRABBED_AT)
            .then(
              (value) => ({ job, ok: true as const, value }),
              (error: unknown) => ({ job, ok: false as const, error }),
            ),
        ),
      );

      const succeeded = results.filter((r) => r.ok);
      const rejected = results.filter((r) => !r.ok);
      expect(succeeded).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(isGrabRejectedError(rejected[0].error)).toBe(true);
      if (isGrabRejectedError(rejected[0].error)) {
        expect(rejected[0].error.code).toBe("timeWindowOverlap");
      }
      expect((await repo.getJob(succeeded[0].job.id))?.status).toBe("grabbed");
      expect((await repo.getJob(rejected[0].job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toHaveLength(1);
    });

    it("20 个不同 Worker 并发 claimJob 同一张 open 单（Promise.all）：恰好 1 人成功、其余 resolve 为 undefined，只有 1 条 Assignment（#2464）", async () => {
      // 先并发读几次预热 PG 连接池：否则后几个 claim 要现建连接，
      // 第一个事务提交前它们还没连上，实际没有交错（#1432 同款写法）。
      await Promise.all(Array.from({ length: 10 }, () => repo.listJobs()));
      const job = await repo.saveJob(newJob(1));
      const ledgerBefore = (await repo.listLedgerEntries()).length;
      const workers = Array.from({ length: 20 }, (_, i) => `worker-${i}`);
      const results = await Promise.all(
        workers.map((workerId) =>
          repo
            .claimJob(job.id, workerId, GRABBED_AT)
            .then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
        ),
      );

      // 任何一个 reject 都算失败：Grab 被规则拒绝才抛 GrabRejectedError，
      // 单已被抢只 resolve undefined。变异把 PG claimJob 里两处
      // status = 'open' 条件（FOR UPDATE 的 where 与条件 UPDATE 的 where）
      // 同时去掉后，后到的人撞部分唯一索引抛 23505，靠这条变红。
      const rejected = results.filter((r) => !r.ok);
      expect(rejected).toHaveLength(0);
      const winners = results.filter(
        (r): r is { ok: true; value: Assignment } =>
          r.ok && r.value !== undefined,
      );
      expect(winners).toHaveLength(1);
      const winner = winners[0].value;
      expect(workers).toContain(winner.workerId);
      expect(winner.jobId).toBe(job.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      const assignments = (await repo.listAssignments()).filter(
        (a) => a.jobId === job.id,
      );
      expect(assignments).toHaveLength(1);
      expect(assignments[0].workerId).toBe(winner.workerId);
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    });

    // #979：零长度窗口 [s,s) 是空集，与任何窗口都不重叠（windowsOverlap
    // 的语义）：两个方向各钉一条——目标是零长度单、已有的是零长度单。
    // 发布路径会拒绝零长度窗口，但仓库层不设防（jobs 表无 CHECK），
    // 契约要保证两个实现都按空集处理。
    it("Worker 持有 [9,12) 时能抢零长度单 [10,10)（#979）：零长度目标不与任何窗口重叠", async () => {
      const held = await repo.saveJob(newJobWithWindow(1, 9, 12));
      await claimOrFail(repo, held.id, "worker-1");

      const zero = await repo.saveJob(newJobWithWindow(3, 10, 10));
      expect(
        await repo.claimJob(zero.id, "worker-1", GRABBED_AT),
      ).toBeDefined();
      expect((await repo.getJob(zero.id))?.status).toBe("grabbed");
      expect(await repo.listAssignments()).toHaveLength(2);
    });

    it("Worker 持有零长度单 [10,10) 时能抢 [9,12)（#979）：已有的零长度 Assignment 不拦新单", async () => {
      const zero = await repo.saveJob(newJobWithWindow(1, 10, 10));
      await claimOrFail(repo, zero.id, "worker-1");

      const wide = await repo.saveJob(newJobWithWindow(3, 9, 12));
      expect(
        await repo.claimJob(wide.id, "worker-1", GRABBED_AT),
      ).toBeDefined();
      expect((await repo.getJob(wide.id))?.status).toBe("grabbed");
      expect(await repo.listAssignments()).toHaveLength(2);
    });

    it("claimJob 传 limits：进行中 Assignment 数达到 maxConcurrent 时抛 GrabRejectedError(concurrencyLimit)，Job 仍 open、无新 Assignment；重叠检查优先；accepted 不计数（#482）", async () => {
      const limits = { maxConcurrent: 2 };
      // 时段依次首尾相接，互不重叠：[9,10) [10,11) [11,12) [9,11)
      const first = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const firstClaim = await claimOrFail(repo, first.id, "worker-1", limits);
      const second = await repo.saveJob(newJobWithWindow(3, 10, 11));
      await claimOrFail(repo, second.id, "worker-1", limits);

      // 进行中已 2 张，达上限：第 3 张被拦，Job 保持 open、没有新 Assignment
      const third = await repo.saveJob(newJobWithWindow(5, 11, 12));
      const rejection = await repo
        .claimJob(third.id, "worker-1", GRABBED_AT, limits)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }
      expect((await repo.getJob(third.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.workerId === "worker-1"),
      ).toHaveLength(2);

      // 既重叠又超限时先撞重叠检查（两个实现的检查顺序要一致）
      const overlap = await repo.saveJob(newJobWithWindow(7, 9, 11));
      const overlapRejection = await repo
        .claimJob(overlap.id, "worker-1", GRABBED_AT, limits)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(overlapRejection)).toBe(true);
      if (isGrabRejectedError(overlapRejection)) {
        expect(overlapRejection.code).toBe("timeWindowOverlap");
      }

      // first 推进到 accepted 后不计数：同一个上限下第 3 张能抢
      const accepted: Assignment = {
        ...firstClaim,
        status: "accepted",
        acceptedAt: new Date("2026-01-06T09:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.claimJob(third.id, "worker-1", GRABBED_AT, limits),
      ).toBeDefined();
      expect((await repo.getJob(third.id))?.status).toBe("grabbed");
    });

    it("只剩 1 个名额时同一 Worker 并发 claimJob 两张不重叠单（Promise.all）只成功一张，另一张抛 concurrencyLimit 且 Job 仍 open（#482）", async () => {
      const limits = { maxConcurrent: 2 };
      // 已有 1 张进行中（[9,10)），只剩 1 个名额；a、b（[10,11) 与
      // [11,12)）互不重叠、也不与已有的重叠：并发时哪张先落地不定，
      // 但另一张必须因名额用完被拒
      const held = await repo.saveJob(newJobWithWindow(1, 9, 10));
      await claimOrFail(repo, held.id, "worker-1", limits);
      const a = await repo.saveJob(newJobWithWindow(3, 10, 11));
      const b = await repo.saveJob(newJobWithWindow(5, 11, 12));
      const results = await Promise.all(
        [a, b].map((job) =>
          repo
            .claimJob(job.id, "worker-1", GRABBED_AT, limits)
            .then(
              (value) => ({ job, ok: true as const, value }),
              (error: unknown) => ({ job, ok: false as const, error }),
            ),
        ),
      );

      const succeeded = results.filter((r) => r.ok);
      const rejected = results.filter((r) => !r.ok);
      expect(succeeded).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(isGrabRejectedError(rejected[0].error)).toBe(true);
      if (isGrabRejectedError(rejected[0].error)) {
        expect(rejected[0].error.code).toBe("concurrencyLimit");
      }
      expect((await repo.getJob(succeeded[0].job.id))?.status).toBe("grabbed");
      expect((await repo.getJob(rejected[0].job.id))?.status).toBe("open");
      // 已有的 1 张 + 成功的那张
      expect(await repo.listAssignments()).toHaveLength(2);
    });

    it("claimJob 的 limits 计数：rejected 计入、disputed 不计入、别的 Worker 的进行中单不占本人名额（#482）", async () => {
      const limits = { maxConcurrent: 2 };
      const expectConcurrencyLimit = async (jobId: string) => {
        const error = await repo
          .claimJob(jobId, "worker-1", GRABBED_AT, limits)
          .then(
            (value) => {
              throw new Error(`claimJob 意外成功：${value?.id}`);
            },
            (e: unknown) => e,
          );
        expect(isGrabRejectedError(error)).toBe(true);
        if (isGrabRejectedError(error)) {
          expect(error.code).toBe("concurrencyLimit");
        }
        expect((await repo.getJob(jobId))?.status).toBe("open");
      };
      // worker-2 占着 2 张进行中，不影响 worker-1 的名额
      for (const [n, start] of [
        [11, 9],
        [13, 10],
      ]) {
        const other = await repo.saveJob(newJobWithWindow(n, start, start + 1));
        await claimOrFail(repo, other.id, "worker-2", limits);
      }
      // 时段互不重叠：[9,10) [10,11) [11,12)
      const first = await repo.saveJob(newJobWithWindow(1, 9, 10));
      const firstClaim = await claimOrFail(repo, first.id, "worker-1", limits);
      const second = await repo.saveJob(newJobWithWindow(3, 10, 11));
      await claimOrFail(repo, second.id, "worker-1", limits);
      const third = await repo.saveJob(newJobWithWindow(5, 11, 12));

      // first 被打回（rejected）仍计入：第 3 张被拦
      const rejected: Assignment = { ...firstClaim, status: "rejected" };
      expect(
        await repo.transitionAssignment(
          rejected,
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeDefined();
      await expectConcurrencyLimit(third.id);

      // first 进入 Dispute（disputed）后不计入：第 3 张能抢
      const disputed: Assignment = {
        ...rejected,
        status: "disputed",
        disputedAt: new Date("2026-01-06T09:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          disputed,
          preWithoutVariations("rejected", 0),
        ),
      ).toBeDefined();
      expect(
        await repo.claimJob(third.id, "worker-1", GRABBED_AT, limits),
      ).toBeDefined();
      expect((await repo.getJob(third.id))?.status).toBe("grabbed");
    });

    // #1962（Ban 2b-1）：claimJob 的原子段里也查 Ban。marketplace 的
    // grab 在入口先拦 banned，直接调 claimJob 才碰得到这一层；契约在
    // InMemory 与 PG 两边都跑，锁定两个实现同拒绝、同顺序（open 之后、
    // priceChanged 之前）。
    it("claimJob 拒绝被 Ban 的 Worker（GrabRejectedError banned），Job 仍 open、无 Assignment（#1962）", async () => {
      // banWorker 有外键兜底：契约里的 "worker-1" 默认不是真实用户，先建。
      await repo.createUser({ id: "worker-1", phone: "+64211234581", role: "worker" });
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: PUBLISHED_AT,
        }),
      ).toBe(true);

      const job = await repo.saveJob(newJob(1));
      const rejection = await repo
        .claimJob(job.id, "worker-1", GRABBED_AT)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("banned");
      }
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);
    });

    it("claimJob 在 Ban 到期后（expiresAt ≤ at）照常成交（#1962，边界按到期那一刻起不再拦）", async () => {
      await repo.createUser({ id: "worker-1", phone: "+64211234581", role: "worker" });
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          // 到期时刻即 GRABBED_AT：claim 按入参 at 判断，恰好在边界上
          expiresAt: GRABBED_AT,
          at: PUBLISHED_AT,
        }),
      ).toBe(true);

      const job = await repo.saveJob(newJob(1));
      const claimed = await repo.claimJob(job.id, "worker-1", GRABBED_AT);
      expect(claimed?.status).toBe("grabbed");
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      expect(await repo.listAssignments()).toEqual([claimed]);
    });

    it("claimJob 在 Ban 解除后照常成交（#1962）", async () => {
      await repo.createUser({ id: "worker-1", phone: "+64211234581", role: "worker" });
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: PUBLISHED_AT,
        }),
      ).toBe(true);
      expect(
        await repo.unbanWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Cleared after appeal",
          at: PUBLISHED_AT,
        }),
      ).toBe(true);

      const job = await repo.saveJob(newJob(1));
      const claimed = await repo.claimJob(job.id, "worker-1", GRABBED_AT);
      expect(claimed?.status).toBe("grabbed");
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      expect(await repo.listAssignments()).toEqual([claimed]);
    });

    it("claimJob 对被 Ban 的 Worker 先报 banned，再看价格变动（#1962 顺序：open → banned → priceChanged）", async () => {
      await repo.createUser({
        id: "worker-1",
        phone: "+64211234581",
        role: "worker",
      });
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: PUBLISHED_AT,
        }),
      ).toBe(true);

      const job = await repo.saveJob(newJob(1));
      // 传入与当前价格不等的 expectedPrice：两种拒绝都满足时，应报 banned。
      const rejection = await repo
        .claimJob(job.id, "worker-1", GRABBED_AT, undefined, job.price + 1)
        .then(
          (value) => {
            throw new Error(`claimJob 意外成功：${value?.id}`);
          },
          (error: unknown) => error,
        );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("banned");
      }
      expect((await repo.getJob(job.id))?.status).toBe("open");
    });

    it("claimJob 在 Job 已不是 open 时，被 Ban 的 Worker 也照旧返回 undefined（#1962 顺序：open 在 banned 之前）", async () => {
      await repo.createUser({
        id: "worker-1",
        phone: "+64211234581",
        role: "worker",
      });
      const job = await repo.saveJob(newJob(1));
      const other = await claimOrFail(repo, job.id, "worker-2");
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "Repeated no-shows",
          expiresAt: null,
          at: PUBLISHED_AT,
        }),
      ).toBe(true);

      expect(
        await repo.claimJob(job.id, "worker-1", GRABBED_AT),
      ).toBeUndefined();
      expect(await repo.listAssignments()).toEqual([other]);
    });

    it("transitionAssignment 期望状态不符或 id 不存在返回 undefined；成功时整体覆盖", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: "photo-before-1",
      };
      // 存储里还是 grabbed，用 checkedIn 当期望状态推不动。
      expect(
        await repo.transitionAssignment(checkedIn, preWithoutVariations("checkedIn", 0)),
      ).toBeUndefined();
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);

      expect(await repo.transitionAssignment(checkedIn, preWithoutVariations("grabbed", 0))).toEqual(
        checkedIn,
      );
      expect(await repo.getAssignment(claimed.id)).toEqual(checkedIn);

      // 状态已推进，再拿旧期望状态来一次推不动。
      expect(
        await repo.transitionAssignment(checkedIn, preWithoutVariations("grabbed", 0)),
      ).toBeUndefined();

      expect(
        await repo.transitionAssignment(
          { ...checkedIn, id: "missing" },
          preWithoutVariations("grabbed", 0),
        ),
      ).toBeUndefined();
    });

    it("transitionAssignment 存取 beforePhotoRefs：有值时原样读回；没有时返回对象不带这个键", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRefs: ["photo-before-2", "photo-before-3"],
      };
      expect(
        await repo.transitionAssignment(checkedIn, {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(checkedIn);
      expect(await repo.getAssignment(claimed.id)).toEqual(checkedIn);
      // 存进去后改调用方的数组，读回不受影响（数组要拷贝，不能共享引用）。
      checkedIn.beforePhotoRefs!.push("photo-mutated");
      expect(await repo.getAssignment(claimed.id)).toEqual({
        ...checkedIn,
        beforePhotoRefs: ["photo-before-2", "photo-before-3"],
      });

      // 整体覆盖：再推一版不带 beforePhotoRefs（只有旧单值），新列被置回
      // NULL，读回没有这个键（#20 决定 3-B：不改写旧列、NULL 不放键）。
      const legacy: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:06:00.000Z"),
        beforePhotoRef: "photo-before-1",
      };
      expect(
        await repo.transitionAssignment(legacy, {
          status: "checkedIn",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(legacy);
      const readBack = await repo.getAssignment(claimed.id);
      expect(readBack).toEqual(legacy);
      expect(readBack).not.toHaveProperty("beforePhotoRefs");
    });

    it("transitionAssignment 存取 beforePhotoCapturedAt：有值时原样读回（Date[]，顺序不变）；没有时返回对象不带这个键（#412）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      // 至少两项、毫秒不同，且故意让后一项早于前一项，证明顺序不变。
      const capturedAt = [
        new Date("2026-01-05T09:05:01.123Z"),
        new Date("2026-01-05T09:04:59.456Z"),
      ];
      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRefs: ["photo-before-2", "photo-before-3"],
        beforePhotoCapturedAt: capturedAt,
      };
      expect(
        await repo.transitionAssignment(checkedIn, {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(checkedIn);
      const read = await repo.getAssignment(claimed.id);
      expect(read?.beforePhotoCapturedAt).toEqual(capturedAt);
      // 存进库里的拍摄时间要还原成 Date，不是 ISO 字符串
      for (const at of read?.beforePhotoCapturedAt ?? []) {
        expect(at).toBeInstanceOf(Date);
      }
      // 顺序不变：后一项写的是更早的时刻
      const order = read?.beforePhotoCapturedAt;
      expect(order?.[1]).toEqual(capturedAt[1]);
      expect(order?.[1]?.getTime()).toBeLessThan(
        order?.[0]?.getTime() ?? Infinity,
      );

      // 存取都是副本（验收补）：改调用方传入的数组与 Date、改读回结果的
      // 数组与 Date，重新读回都不受影响——数组和每个 Date 都不能共享引用。
      const expected = [
        new Date("2026-01-05T09:05:01.123Z"),
        new Date("2026-01-05T09:04:59.456Z"),
      ];
      capturedAt.push(new Date("2026-01-05T09:06:00.000Z"));
      capturedAt[0].setTime(0);
      read!.beforePhotoCapturedAt!.push(new Date("2026-01-05T09:06:00.000Z"));
      read!.beforePhotoCapturedAt![1].setTime(0);
      const reread = await repo.getAssignment(claimed.id);
      expect(reread?.beforePhotoCapturedAt).toEqual(expected);

      // 整体覆盖：再推一版不带 beforePhotoCapturedAt，列被置回 NULL，
      // 读回没有这个键（#412：与本票新增的写入面无关，覆盖语义同
      // beforePhotoRefs）。
      const without: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:06:00.000Z"),
        beforePhotoRefs: ["photo-before-2", "photo-before-3"],
      };
      expect(
        await repo.transitionAssignment(without, {
          status: "checkedIn",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(without);
      const readBack = await repo.getAssignment(claimed.id);
      expect(readBack).not.toHaveProperty("beforePhotoCapturedAt");
    });

    it("transitionAssignment 推进到 evidenceSubmitted / accepted 后，证据与时间完整读回", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1", "photo-2"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0)),
      ).toEqual(submitted);
      expect(await repo.getAssignment(claimed.id)).toEqual(submitted);

      const accepted: Assignment = {
        ...submitted,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(accepted, preWithoutVariations("evidenceSubmitted", 0)),
      ).toEqual(accepted);
      expect(await repo.getAssignment(claimed.id)).toEqual(accepted);
    });

    it("transitionAssignment 推进到 checkedIn 时 checkInLocation 原样读回（4 位小数不丢精度，capturedAt 是 Date）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: "photo-before-1",
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(checkedIn, preWithoutVariations("grabbed", 0)),
      ).toEqual(checkedIn);
      const read = await repo.getAssignment(claimed.id);
      expect(read).toEqual(checkedIn);
      expect(read?.checkInLocation?.capturedAt).toBeInstanceOf(Date);
      expect(read?.checkInLocation?.lat).toBe(-36.8485);
      expect(read?.checkInLocation?.lng).toBe(174.7633);
    });

    it("transitionAssignment 推进到 evidenceSubmitted 时 evidence.location 原样读回（精度 0 也在，capturedAt 是 Date）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1", "photo-2"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            // 精度恰好为 0：实现里判断「列非 NULL」不能用真值判断
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0)),
      ).toEqual(submitted);
      const read = await repo.getAssignment(claimed.id);
      expect(read).toEqual(submitted);
      expect(read?.evidence?.location?.capturedAt).toBeInstanceOf(Date);
      expect(read?.evidence?.location?.accuracyM).toBe(0);
    });

    it("evidence.photoCapturedAt 按下标原样读回，每一项都是 Date（#412）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const capturedAt = [
        new Date("2026-01-05T11:30:00.000Z"),
        new Date("2026-01-05T11:35:30.500Z"),
      ];
      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1", "photo-2"],
          photoCapturedAt: capturedAt,
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0)),
      ).toEqual(submitted);
      const read = await repo.getAssignment(claimed.id);
      expect(read?.evidence?.photoCapturedAt).toEqual(capturedAt);
      // jsonb 读回来的拍摄时间要还原成 Date，不是 ISO 字符串
      for (const at of read?.evidence?.photoCapturedAt ?? []) {
        expect(at).toBeInstanceOf(Date);
      }
      expect(read?.evidence?.photoCapturedAt?.[0]).toEqual(capturedAt[0]);
      expect(read?.evidence?.photoCapturedAt?.[1]).toEqual(capturedAt[1]);

      // 存取都是副本（验收补）：改调用方传入的数组与 Date、改读回结果的
      // 数组与 Date，重新读回都不受影响——数组和每个 Date 都不能共享引用。
      const expected = [
        new Date("2026-01-05T11:30:00.000Z"),
        new Date("2026-01-05T11:35:30.500Z"),
      ];
      capturedAt.push(new Date("2026-01-05T12:00:00.000Z"));
      capturedAt[0].setTime(0);
      read!.evidence!.photoCapturedAt!.push(
        new Date("2026-01-05T12:00:00.000Z"),
      );
      read!.evidence!.photoCapturedAt![1].setTime(0);
      const reread = await repo.getAssignment(claimed.id);
      expect(reread?.evidence?.photoCapturedAt).toEqual(expected);
    });

    it("旧数据 evidence 没有 photoCapturedAt 键：读回时也不多出这个键（#412）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1", "photo-2"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0));
      const read = await repo.getAssignment(claimed.id);
      expect(read?.evidence).toBeDefined();
      expect(read?.evidence).not.toHaveProperty("photoCapturedAt");
    });

    it("clearAssignmentLocations 清掉两组定位，照片、状态、金额、acceptedAt 等其余字段原样读回（#462）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const evidence: CompletionEvidence = {
        photoRefs: ["photo-1", "photo-2"],
        note: { text: "all done", lang: "en" },
        submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        location: {
          lat: -41.2865,
          lng: 174.7762,
          accuracyM: 0,
          capturedAt: new Date("2026-01-05T11:39:30.000Z"),
        },
      };
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: "photo-before-1",
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence,
        // 已批准的 Variation 带金额：清理只动定位，金额字段要原样
        variations: [
          {
            amount: 2500,
            status: "approved",
            note: { text: "extra room", lang: "en" },
            proposedAt: new Date("2026-01-05T10:00:00.000Z"),
            respondedAt: new Date("2026-01-05T10:30:00.000Z"),
          },
        ],
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(accepted, preWithoutVariations("grabbed", 0)),
      ).toEqual(accepted);

      expect(await repo.clearAssignmentLocations([accepted.id])).toBe(1);

      // 清完的对象 = 原对象去掉两个定位键：toEqual 整体对照，照片、
      // 状态、金额（variations）、acceptedAt 都在比较范围内。
      const expectedEvidence: CompletionEvidence = { ...evidence };
      delete expectedEvidence.location;
      const expected: Assignment = {
        ...accepted,
        evidence: expectedEvidence,
      };
      delete expected.checkInLocation;
      const read = await repo.getAssignment(accepted.id);
      expect(read).toEqual(expected);
      expect(read).not.toHaveProperty("checkInLocation");
      expect(read?.evidence).not.toHaveProperty("location");
    });

    it("clearAssignmentLocations 只有一组定位的 Assignment 也能清，不在 ids 里的不动（#462）", async () => {
      const job1 = await repo.saveJob(newJob(1));
      const withCheckInOnly = await claimOrFail(repo, job1.id, "worker-1");
      const checkedIn: Assignment = {
        ...withCheckInOnly,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: "photo-before-1",
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(checkedIn, preWithoutVariations("grabbed", 0)),
      ).toEqual(checkedIn);

      const job2 = await repo.saveJob(newJob(2));
      const withEvidenceOnly = await claimOrFail(repo, job2.id, "worker-2");
      const submitted: Assignment = {
        ...withEvidenceOnly,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0)),
      ).toEqual(submitted);

      const job3 = await repo.saveJob(newJob(3));
      const untouched = await claimOrFail(repo, job3.id, "worker-3");
      const untouchedCheckedIn: Assignment = {
        ...untouched,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:20:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:19:30.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(
          untouchedCheckedIn,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(untouchedCheckedIn);

      expect(
        await repo.clearAssignmentLocations([
          withCheckInOnly.id,
          withEvidenceOnly.id,
        ]),
      ).toBe(2);

      const readCheckInOnly = await repo.getAssignment(withCheckInOnly.id);
      expect(readCheckInOnly).not.toHaveProperty("checkInLocation");
      expect(readCheckInOnly?.checkedInAt).toEqual(checkedIn.checkedInAt);
      expect(readCheckInOnly?.beforePhotoRef).toBe("photo-before-1");
      const readEvidenceOnly = await repo.getAssignment(withEvidenceOnly.id);
      expect(readEvidenceOnly?.evidence).not.toHaveProperty("location");
      expect(readEvidenceOnly?.evidence?.photoRefs).toEqual(["photo-1"]);
      // 不在 ids 里的保持原样
      expect(await repo.getAssignment(untouched.id)).toEqual(untouchedCheckedIn);
    });

    it("clearAssignmentLocations 重复调用返回 0，数据不变；空 ids 返回 0（#462）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(accepted, preWithoutVariations("grabbed", 0)),
      ).toEqual(accepted);

      expect(await repo.clearAssignmentLocations([])).toBe(0);
      expect(await repo.clearAssignmentLocations([accepted.id])).toBe(1);
      const afterFirst = await repo.getAssignment(accepted.id);

      expect(await repo.clearAssignmentLocations([accepted.id])).toBe(0);
      expect(await repo.getAssignment(accepted.id)).toEqual(afterFirst);
    });

    it("clearAssignmentLocations 带 bands 清理后读回距离档，只给一相时另一相无键（#3325 第 7 项）", async () => {
      const job1 = await repo.saveJob(newJob(1));
      const claimed1 = await claimOrFail(repo, job1.id, "worker-1");
      const bothLocations: Assignment = {
        ...claimed1,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(
          bothLocations,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(bothLocations);

      const job2 = await repo.saveJob(newJob(2));
      const claimed2 = await claimOrFail(repo, job2.id, "worker-2");
      const checkInOnly: Assignment = {
        ...claimed2,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:20:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(
          checkInOnly,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(checkInOnly);

      // 本来就没有定位的行：即使 bands 给了值也不写（保持「未提供」）
      const job3 = await repo.saveJob(newJob(3));
      const noLocation = await claimOrFail(repo, job3.id, "worker-3");

      expect(
        await repo.clearAssignmentLocations(
          [bothLocations.id, checkInOnly.id, noLocation.id],
          new Map([
            [bothLocations.id, { checkIn: "within500m", evidence: "beyond2km" }],
            [checkInOnly.id, { checkIn: "unavailable" }],
            [noLocation.id, { checkIn: "within500m", evidence: "unavailable" }],
          ]),
        ),
      ).toBe(2);
      expect(await repo.getAssignment(noLocation.id)).toEqual(noLocation);

      const readBoth = await repo.getAssignment(bothLocations.id);
      expect(readBoth).not.toHaveProperty("checkInLocation");
      expect(readBoth?.evidence).not.toHaveProperty("location");
      expect(readBoth?.checkInDistanceBand).toBe("within500m");
      expect(readBoth?.evidenceDistanceBand).toBe("beyond2km");
      // 该相没给值就不写键（「无此键」约定，赋 undefined 不行）
      const readCheckInOnly = await repo.getAssignment(checkInOnly.id);
      expect(readCheckInOnly?.checkInDistanceBand).toBe("unavailable");
      expect(readCheckInOnly).not.toHaveProperty("evidenceDistanceBand");
    });

    it("clearAssignmentLocations 不带 bands 时行为不变，读回无距离档键（#3325 第 7 项）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(accepted, preWithoutVariations("grabbed", 0)),
      ).toEqual(accepted);

      expect(await repo.clearAssignmentLocations([accepted.id])).toBe(1);

      const read = await repo.getAssignment(accepted.id);
      expect(read).not.toHaveProperty("checkInLocation");
      expect(read?.evidence).not.toHaveProperty("location");
      expect(read).not.toHaveProperty("checkInDistanceBand");
      expect(read).not.toHaveProperty("evidenceDistanceBand");
    });

    it("clearAssignmentLocations 重复调用带不同 bands 返回 0，不覆盖已写入的距离档（#3325 第 7 项）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:10:00.000Z"),
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(accepted, preWithoutVariations("grabbed", 0)),
      ).toEqual(accepted);

      expect(
        await repo.clearAssignmentLocations(
          [accepted.id],
          new Map([[accepted.id, { checkIn: "500mTo2km", evidence: "unavailable" }]]),
        ),
      ).toBe(1);
      const afterFirst = await repo.getAssignment(accepted.id);
      expect(afterFirst?.checkInDistanceBand).toBe("500mTo2km");
      expect(afterFirst?.evidenceDistanceBand).toBe("unavailable");

      // 定位已清的行不再被命中：返回 0，距离档仍是第一次写入的值
      expect(
        await repo.clearAssignmentLocations(
          [accepted.id],
          new Map([[accepted.id, { checkIn: "beyond2km", evidence: "within500m" }]]),
        ),
      ).toBe(0);
      const afterSecond = await repo.getAssignment(accepted.id);
      expect(afterSecond?.checkInDistanceBand).toBe("500mTo2km");
      expect(afterSecond?.evidenceDistanceBand).toBe("unavailable");
      expect(afterSecond).toEqual(afterFirst);
    });

    it("transitionAssignment 推进到 rejected 后，打回记录与打回相关时间完整读回（日期是 Date）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0)),
      ).toEqual(submitted);

      const rejected: Assignment = {
        ...submitted,
        status: "rejected",
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: ["photo-r1", "photo-r2"],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
            // 打回时快照的完工照片 ref（#321）与那一版的提交时刻（#3327）
            evidencePhotoRefs: ["photo-1"],
            evidenceSubmittedAt: new Date("2026-01-05T11:40:00.000Z"),
          },
          {
            reason: { text: "抽屉还卡着", lang: "zh" },
            photoRefs: [],
            rejectedAt: new Date("2026-01-06T09:00:00.000Z"),
          },
        ],
        disputedAt: new Date("2026-01-06T10:00:00.000Z"),
        reminderSentAt: new Date("2026-01-07T08:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(rejected, preWithoutVariations("evidenceSubmitted", 0)),
      ).toEqual(rejected);

      const read = await repo.getAssignment(claimed.id);
      expect(read).toEqual(rejected);
      // jsonb / 内存副本里的时间读回必须是 Date，不能是序列化后的字符串
      expect(read?.rejections[0]?.rejectedAt).toBeInstanceOf(Date);
      expect(read?.rejections[1]?.rejectedAt).toBeInstanceOf(Date);
      // 打回时快照的那一版提交时刻（#3327）同样要转回 Date
      expect(read?.rejections[0]?.evidenceSubmittedAt).toBeInstanceOf(Date);
      expect(read?.disputedAt).toBeInstanceOf(Date);
      expect(read?.reminderSentAt).toBeInstanceOf(Date);

      // 读回的是副本：改它不能污染存储里的打回记录
      //（期望值用独立字面量，不能复用 rejected——它可能与读回值共享引用）
      if (read === undefined) {
        throw new Error("getAssignment 意外返回 undefined");
      }
      read.rejections[0].photoRefs.push("photo-mutated");
      read.rejections[1].reason.text = "被改掉的打回理由";
      if (read.rejections[0].evidencePhotoRefs !== undefined) {
        read.rejections[0].evidencePhotoRefs.push("photo-mutated");
      }
      expect(await repo.getAssignment(claimed.id)).toEqual({
        ...rejected,
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: ["photo-r1", "photo-r2"],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
            evidencePhotoRefs: ["photo-1"],
            evidenceSubmittedAt: new Date("2026-01-05T11:40:00.000Z"),
          },
          {
            reason: { text: "抽屉还卡着", lang: "zh" },
            photoRefs: [],
            rejectedAt: new Date("2026-01-06T09:00:00.000Z"),
          },
        ],
      });
    });

    it("验收提醒尝试次数持久化在库里：新 Grab 读回没有该键；transitionAssignment 写 2 读回 2，再写 0 读回没有该键（#1533 拆 3/4）", async () => {
      const job = await repo.saveJob(newJob(9));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      expect("acceptanceReminderAttempts" in claimed).toBe(false);
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);

      // 过期提醒同款（#1533）：条件更新带上该键写入，读回 2
      const withAttempts: Assignment = {
        ...claimed,
        acceptanceReminderAttempts: 2,
      };
      const reminded = await repo.transitionAssignment(
        withAttempts,
        preconditionOf("grabbed", claimed),
      );
      expect(reminded).toEqual(withAttempts);
      expect(await repo.getAssignment(claimed.id)).toEqual(reminded);

      // 不带该键写 0：列写回 0，读回不放键（与旧 Assignment 形态对齐）
      const zeroed: Assignment = {
        ...reminded!,
        acceptanceReminderAttempts: 0,
      };
      const cleared = await repo.transitionAssignment(
        zeroed,
        preconditionOf("grabbed", reminded!),
      );
      // toEqual 把显式 0 和缺键视为不同：写 0 后断言「无键」，不用 toEqual
      expect("acceptanceReminderAttempts" in cleared!).toBe(false);
      const readBack = await repo.getAssignment(claimed.id);
      expect(readBack).toBeDefined();
      expect("acceptanceReminderAttempts" in readBack!).toBe(false);
    });

    it("transitionAssignment 还要满足 rejections 条数：状态转回原值（Rework ABA）时旧快照推不动", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(submitted, {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(submitted);

      const first: Rejection = {
        reason: { text: "Not clean enough", lang: "en" },
        photoRefs: ["photo-r1"],
        rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
      };
      const rejected: Assignment = {
        ...submitted,
        status: "rejected",
        rejections: [first],
      };
      expect(
        await repo.transitionAssignment(rejected, {
          status: "evidenceSubmitted",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(rejected);

      // Worker 重交：状态转回 evidenceSubmitted，rejections 已有一条
      const resubmitted: Assignment = {
        ...submitted,
        evidence: {
          photoRefs: ["photo-2"],
          note: { text: "fixed and cleaned", lang: "en" },
          submittedAt: new Date("2026-01-05T15:00:00.000Z"),
        },
        rejections: [first],
      };
      expect(
        await repo.transitionAssignment(resubmitted, {
          status: "rejected",
          rejections: 1,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(resubmitted);

      // 第一次打回前读到的旧快照来推：status 相同但 rejections 条数不同，
      // 必须推不动（否则会用旧数据整体覆盖，抹掉打回与重交）
      expect(
        await repo.transitionAssignment(rejected, {
          status: "evidenceSubmitted",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toBeUndefined();
      expect(await repo.getAssignment(claimed.id)).toEqual(resubmitted);

      // 基于最新数据（rejections 条数一致）的第二次打回照常推得动
      const disputed: Assignment = {
        ...resubmitted,
        status: "disputed",
        disputedAt: new Date("2026-01-05T16:00:00.000Z"),
        rejections: [
          first,
          {
            reason: { text: "Drawer still stuck", lang: "en" },
            photoRefs: ["photo-r2"],
            rejectedAt: new Date("2026-01-05T16:00:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(disputed, {
          status: "evidenceSubmitted",
          rejections: 1,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(disputed);
    });

    it("transitionAssignment 还要满足 disputedAt 是否已设：Dispute → Rework 回到 rejected 后，Dispute 前的旧快照推不动（#659 review：ABA）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preconditionOf("grabbed", claimed)),
      ).toEqual(submitted);
      const rejected: Assignment = {
        ...submitted,
        status: "rejected",
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: ["photo-r1"],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(rejected, preconditionOf("evidenceSubmitted", submitted)),
      ).toEqual(rejected);

      // 旧快照：Dispute 之前读到的 rejected（还没有 disputedAt）
      const stale = rejected;

      // raiseDispute → orderRework：状态转一圈回到 rejected，rejections
      // 条数不变，只有 disputedAt 已设
      const disputedAt = new Date("2026-01-05T13:00:00.000Z");
      const disputed: Assignment = { ...rejected, status: "disputed", disputedAt };
      expect(
        await repo.transitionAssignment(disputed, preconditionOf("rejected", rejected)),
      ).toEqual(disputed);
      const reworked: Assignment = { ...disputed, status: "rejected" };
      expect(
        await repo.transitionAssignment(reworked, preconditionOf("disputed", disputed)),
      ).toEqual(reworked);

      // (a) 旧快照再推进 disputed（第二次 Dispute）推不动
      expect(
        await repo.transitionAssignment(
          { ...stale, status: "disputed", disputedAt: new Date("2026-01-05T14:00:00.000Z") },
          preconditionOf("rejected", stale),
        ),
      ).toBeUndefined();
      // (b) 旧快照整体覆盖（会把 disputedAt 清空）推不动
      expect(
        await repo.transitionAssignment(
          { ...stale, status: "rejected" },
          preconditionOf("rejected", stale),
        ),
      ).toBeUndefined();

      const read = await repo.getAssignment(claimed.id);
      expect(read?.status).toBe("rejected");
      expect(read?.disputedAt).toEqual(disputedAt);
      expect(read).toEqual(reworked);
    });

    it("Rework 重交不带定位：读回的 evidence 没有 location 键，checkInLocation 仍在", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");

      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: "photo-before-1",
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: new Date("2026-01-05T09:04:30.000Z"),
        },
      };
      expect(
        await repo.transitionAssignment(checkedIn, preWithoutVariations("grabbed", 0)),
      ).toEqual(checkedIn);

      const first: Rejection = {
        reason: { text: "Not clean enough", lang: "en" },
        photoRefs: ["photo-r1"],
        rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
      };
      // 首次提交带定位，打回后重交不带：evidence 整体换新，旧定位不能残留
      const submitted: Assignment = {
        ...checkedIn,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
          location: {
            lat: -41.2865,
            lng: 174.7762,
            accuracyM: 0,
            capturedAt: new Date("2026-01-05T11:39:30.000Z"),
          },
        },
      };
      expect(
        await repo.transitionAssignment(submitted, preWithoutVariations("checkedIn", 0)),
      ).toEqual(submitted);
      const rejected: Assignment = {
        ...submitted,
        status: "rejected",
        rejections: [first],
      };
      expect(
        await repo.transitionAssignment(rejected, preWithoutVariations("evidenceSubmitted", 0)),
      ).toEqual(rejected);

      const resubmitted: Assignment = {
        ...rejected,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-2"],
          note: { text: "fixed and cleaned", lang: "en" },
          submittedAt: new Date("2026-01-05T15:00:00.000Z"),
        },
        rejections: [first],
      };
      expect(
        await repo.transitionAssignment(resubmitted, preWithoutVariations("rejected", 1)),
      ).toEqual(resubmitted);

      const read = await repo.getAssignment(claimed.id);
      if (read === undefined) {
        throw new Error("getAssignment 意外返回 undefined");
      }
      // 「未提供定位」就是没有这个键（不是 undefined 值的键）
      expect(read.evidence).not.toHaveProperty("location");
      // Check-in 的定位不受重交影响
      expect(read.checkInLocation).toEqual(checkedIn.checkInLocation);
    });

    it("listAssignments 按插入顺序返回", async () => {
      const job1 = await repo.saveJob(newJob(1));
      const job2 = await repo.saveJob(newJob(2));
      const first = await claimOrFail(repo, job1.id, "worker-1");
      const second = await claimOrFail(repo, job2.id, "worker-2");
      expect((await repo.listAssignments()).map((a) => a.id)).toEqual([
        first.id,
        second.id,
      ]);
    });

    /** 契约用例共用的前置：推进到 evidenceSubmitted，返回与 Acceptance 账。 */
    async function submittedForAcceptance(
      repo: Repository,
    ): Promise<{ submitted: Assignment; entry: NewLedgerEntry }> {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const submitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "all done", lang: "en" },
          submittedAt: new Date("2026-01-05T11:40:00.000Z"),
        },
      };
      expect(await repo.transitionAssignment(submitted, preWithoutVariations("grabbed", 0))).toEqual(
        submitted,
      );
      const entry: NewLedgerEntry = {
        at: new Date("2026-01-05T12:10:00.000Z"),
        from: `SECURED:${job.id}`,
        to: "PAYABLE:worker-1",
        amount: job.price,
        jobId: job.id,
        memo: "Acceptance",
      };
      return { submitted, entry };
    }

    it("transitionAssignmentWithEntries 条件不符或 id 不存在返回 undefined：状态与账本都不动；成功时两步一起落", async () => {
      const { submitted, entry } = await submittedForAcceptance(repo);
      const accepted: Assignment = {
        ...submitted,
        status: "accepted",
        acceptedAt: entry.at,
      };

      // 期望状态不符：什么都不写
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("checkedIn", 0),
          [entry],
        ),
      ).toBeUndefined();
      // id 不存在：同样什么都不写
      expect(
        await repo.transitionAssignmentWithEntries(
          { ...accepted, id: "missing" },
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(submitted.id)).toEqual(submitted);
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 成功：Assignment 推进、账本多出这一条（id 由仓库分配）
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
      ).toEqual(accepted);
      expect(await repo.getAssignment(submitted.id)).toEqual(accepted);
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entry, id: expect.any(String) },
      ]);

      // 状态已推进，再推一次返回 undefined，也不再多记账
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    it("transitionAssignmentWithEntries 并发两次（Promise.all）只有一次成功，账本只有一条", async () => {
      const { submitted, entry } = await submittedForAcceptance(repo);
      const results = await Promise.all([
        repo.transitionAssignmentWithEntries(
          { ...submitted, status: "accepted", acceptedAt: entry.at },
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
        repo.transitionAssignmentWithEntries(
          {
            ...submitted,
            status: "accepted",
            acceptedAt: new Date(entry.at.getTime() + 60_000),
          },
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
      ]);
      const winner = results.find((r) => r !== undefined);
      expect(winner).toBeDefined();
      expect(results.filter((r) => r === undefined)).toHaveLength(1);

      expect((await repo.getAssignment(submitted.id))?.status).toBe("accepted");
      expect(
        (await repo.getAssignment(submitted.id))?.acceptedAt?.getTime(),
      ).toBe(winner?.acceptedAt?.getTime());
      const entries = await repo.listLedgerEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ memo: "Acceptance" });
    });

    it("transitionAssignmentWithEntries 也比 rejections 条数：Rework 后旧快照的 Acceptance 推不动、不记账，新快照照常", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      // 重交后的 evidenceSubmitted：已有一条打回记录
      const resubmitted: Assignment = {
        ...claimed,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-2"],
          note: { text: "fixed and cleaned", lang: "en" },
          submittedAt: new Date("2026-01-05T15:00:00.000Z"),
        },
        rejections: [
          {
            reason: { text: "Not clean enough", lang: "en" },
            photoRefs: ["photo-r1"],
            rejectedAt: new Date("2026-01-05T12:05:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(resubmitted, {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        }),
      ).toEqual(resubmitted);

      const entry: NewLedgerEntry = {
        at: new Date("2026-01-05T16:10:00.000Z"),
        from: `SECURED:${job.id}`,
        to: "PAYABLE:worker-1",
        amount: job.price,
        jobId: job.id,
        memo: "Acceptance",
      };
      const accepted: Assignment = {
        ...resubmitted,
        status: "accepted",
        acceptedAt: entry.at,
      };

      // 打回发生前读到的旧快照（rejections 还是 0）来验收：状态相同但
      // 条数不同，必须整体失败——否则会丢掉打回记录后照样动账
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("evidenceSubmitted", 0),
          [entry],
        ),
      ).toBeUndefined();
      expect((await repo.getAssignment(claimed.id))?.status).toBe(
        "evidenceSubmitted",
      );
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 基于最新数据的验收照常推进并记账
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("evidenceSubmitted", 1),
          [entry],
        ),
      ).toEqual(accepted);
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    /** 契约用例共用的前置：checkedIn 且带一条 pending Variation（#18
     *  提出后的形态；审批在后续票，这里直接写入模拟）。 */
    async function checkedInWithPendingVariation(
      repo: Repository,
    ): Promise<Assignment> {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:00:00.000Z"),
        beforePhotoRef: "photo-1",
        variations: [
          {
            amount: 2_500,
            status: "pending",
            note: { text: "Stairs involved", lang: "en" },
            proposedAt: new Date("2026-01-05T10:00:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          checkedIn,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(checkedIn);
      return checkedIn;
    }

    it("transitionAssignmentWithEntries 多笔账目要么全落、要么全不落（#18）", async () => {
      const { submitted, entry } = await submittedForAcceptance(repo);
      const accepted: Assignment = {
        ...submitted,
        status: "accepted",
        acceptedAt: entry.at,
      };
      // 两笔一起记是 Variation 批准「补付 + Service Fee」要的形态（#18
      // 后续票），这里用 Acceptance + 一笔 FEE 演示机制
      const entries: NewLedgerEntry[] = [
        entry,
        { ...entry, to: "FEE", amount: 125, memo: "Variation Service Fee" },
      ];

      // 条件不符（并发已推进 / 旧快照）：状态与两笔账都不落
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("checkedIn", 0),
          entries,
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(submitted.id)).toEqual(submitted);
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 成功：状态推进，两笔按顺序一起落（id 由仓库分配）
      expect(
        await repo.transitionAssignmentWithEntries(
          accepted,
          preWithoutVariations("evidenceSubmitted", 0),
          entries,
        ),
      ).toEqual(accepted);
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);
    });

    /** 契约用例共用的前置：grabbed 的 Assignment 与退款形状的账（#629）。 */
    async function grabbedForAbandonment(
      repo: Repository,
    ): Promise<{ claimed: Assignment; entry: NewLedgerEntry }> {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const entry: NewLedgerEntry = {
        at: new Date("2026-01-05T10:00:00.000Z"),
        from: `SECURED:${job.id}`,
        to: `REQUESTER:requester-1`,
        amount: job.price,
        jobId: job.id,
        memo: "Refund Secured Amount",
      };
      return { claimed, entry };
    }

    it("transitionAssignmentAndJobWithEntries 条件不符或 Job 不是 grabbed 返回 undefined：Assignment / Job / 账本都不动；成功时三步一起落（#629）", async () => {
      const { claimed, entry } = await grabbedForAbandonment(repo);
      const jobId = claimed.jobId;
      const withdrawn: Assignment = {
        ...claimed,
        status: "withdrawn",
        abandonedAt: entry.at,
      };

      // Assignment 条件不符（期望状态错了）：三处都不动
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          preWithoutVariations("checkedIn", 0),
          "open",
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);
      expect((await repo.getJob(jobId))?.status).toBe("grabbed");
      expect(await repo.listLedgerEntries()).toEqual([]);

      // id 不存在（Job 条件其实吻合）：Job 不能被单独改成 open
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...withdrawn, id: "missing" },
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);
      expect((await repo.getJob(jobId))?.status).toBe("grabbed");
      expect(await repo.listLedgerEntries()).toEqual([]);

      // Assignment 挂在别的 Job 上（next.jobId 指向另一张 grabbed 的
      // Job）：Job 按 next.jobId 定位、条件吻合，但这条 Assignment 的
      // job_id 对不上 → 整体不写，那张 Job 也不能被单独改
      const other = await repo.saveJob(newJob(2));
      await claimOrFail(repo, other.id, "worker-2");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...withdrawn, jobId: other.id },
          preWithoutVariations("grabbed", 0),
          "cancelled",
          [],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(other.id))?.status).toBe("grabbed");
      expect(await repo.getAssignment(claimed.id)).toEqual(claimed);
      expect((await repo.getJob(jobId))?.status).toBe("grabbed");

      // 成功：Assignment 推进（带 abandonedAt）、Job 离开 grabbed、
      // 账本多出这一条（id 由仓库分配），三步一起落
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
      ).toEqual(withdrawn);
      expect(await repo.getAssignment(claimed.id)).toEqual(withdrawn);
      expect((await repo.getJob(jobId))?.status).toBe("open");
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entry, id: expect.any(String) },
      ]);

      // Job 不是 grabbed：把 Assignment 拉回 grabbed（存储层允许）再调，
      // Job 已是 open，条件不符 → 三处都不动
      const regrabbed: Assignment = { ...claimed, status: "grabbed" };
      expect(
        await repo.transitionAssignment(
          regrabbed,
          preWithoutVariations("withdrawn", 0),
        ),
      ).toEqual(regrabbed);
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...regrabbed, status: "withdrawn", abandonedAt: entry.at },
          preWithoutVariations("grabbed", 0),
          "cancelled",
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(claimed.id)).toEqual(regrabbed);
      expect((await repo.getJob(jobId))?.status).toBe("open");
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    it("transitionAssignmentAndJobWithEntries 带 jobPatch 把 reopenedAt 写进 Job 并能读回；不带时不动它（#2658）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      // 先把 Assignment 判成 No-show（withdrawn + noShowAt），Job 保持
      // grabbed——重新放出的入口状态。
      const judged: Assignment = {
        ...claimed,
        status: "withdrawn",
        noShowAt: GRABBED_AT,
      };
      expect(
        await repo.transitionAssignment(
          judged,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(judged);

      const reopenedAt = new Date("2026-01-05T11:00:00.000Z");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          judged,
          preWithoutVariations("withdrawn", 0),
          "open",
          [],
          { reopenedAt },
        ),
      ).toEqual(judged);
      const reopened = await repo.getJob(job.id);
      expect(reopened?.status).toBe("open");
      expect(reopened?.reopenedAt?.getTime()).toBe(reopenedAt.getTime());
      // Job 回 open 后别的 Worker 能再 Grab（重新放出后的场景，#2658）。
      const regrabbed = await claimOrFail(repo, job.id, "worker-2");
      expect(regrabbed.workerId).toBe("worker-2");

      // 不带 jobPatch 的转移（取消走 cancelled）不碰 reopenedAt：再抢
      // 后取消，reopenedAt 保持第一次写入的值。
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...regrabbed, status: "withdrawn" },
          preWithoutVariations("grabbed", 0),
          "cancelled",
          [],
        ),
      ).toEqual({ ...regrabbed, status: "withdrawn" });
      expect((await repo.getJob(job.id))?.reopenedAt?.getTime()).toBe(
        reopenedAt.getTime(),
      );
    });

    it("transitionAssignmentAndJobWithEntries 的 jobPatch 能写 timeWindowEnd 与 originalTimeWindowEnd 并能读回；不传时不动这两列（#2705）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      // 先把 Assignment 判成 No-show（withdrawn + noShowAt），Job 保持
      // grabbed——重新放出的入口状态。
      const judged: Assignment = {
        ...claimed,
        status: "withdrawn",
        noShowAt: GRABBED_AT,
      };
      expect(
        await repo.transitionAssignment(
          judged,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(judged);

      // 带延长补丁的转移：timeWindowEnd 写进 timeWindow.end（换新
      // timeWindow 对象）、originalTimeWindowEnd 记下第一次延长前的
      // 结束时间，与 reopenedAt、状态转移在同一次写入里落库（#2705）。
      const reopenedAt = new Date("2026-01-05T11:00:00.000Z");
      const timeWindowEnd = new Date("2026-01-06T00:00:00.000Z");
      const originalTimeWindowEnd = new Date("2026-01-05T12:00:00.000Z");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          judged,
          preWithoutVariations("withdrawn", 0),
          "open",
          [],
          { reopenedAt, timeWindowEnd, originalTimeWindowEnd },
        ),
      ).toEqual(judged);
      const extended = await repo.getJob(job.id);
      expect(extended?.status).toBe("open");
      expect(extended?.timeWindow).toEqual({
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: timeWindowEnd,
      });
      expect(extended?.originalTimeWindowEnd?.getTime()).toBe(
        originalTimeWindowEnd.getTime(),
      );

      // 只带 reopenedAt 的转移（#2658 的调用形状）不动这两列：再抢后
      // 再转移，延长后的结束时间与 originalTimeWindowEnd 都保持原值。
      const regrabbed = await claimOrFail(repo, job.id, "worker-2");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...regrabbed, status: "withdrawn" },
          preWithoutVariations("grabbed", 0),
          "open",
          [],
          { reopenedAt: new Date("2026-01-05T12:00:00.000Z") },
        ),
      ).toEqual({ ...regrabbed, status: "withdrawn" });
      const after = await repo.getJob(job.id);
      expect(after?.timeWindow).toEqual({
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: timeWindowEnd,
      });
      expect(after?.originalTimeWindowEnd?.getTime()).toBe(
        originalTimeWindowEnd.getTime(),
      );
    });

    /**
     * 契约用例共用的前置（#963）：checkedIn、最后一条 Variation 被拒的
     * Assignment（免责退出 withdrawAfterRejectedVariation 读到的形状），
     * 外加 Call-out Fee / Refund 两笔记账。前置条件带 variations 条数
     * 与 pending 标志，覆盖 PG 的 jsonb 条件。
     */
    async function checkedInWithRejectedVariation(
      repo: Repository,
    ): Promise<{
      current: Assignment;
      entries: NewLedgerEntry[];
      pre: AssignmentPrecondition;
    }> {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const at = new Date("2026-01-05T10:00:00.000Z");
      const current: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:00:00.000Z"),
        beforePhotoRef: "photo-1",
        variations: [
          {
            amount: 2_500,
            status: "rejected",
            note: { text: "Stairs involved", lang: "en" },
            proposedAt: new Date("2026-01-05T09:30:00.000Z"),
            respondedAt: at,
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          current,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(current);
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: `SECURED:${job.id}`,
          to: `PAYABLE:worker-1`,
          amount: 4_000,
          jobId: job.id,
          memo: "Call-out Fee",
        },
        {
          at,
          from: `SECURED:${job.id}`,
          to: `REQUESTER:requester-1`,
          amount: job.price - 4_000,
          jobId: job.id,
          memo: "Refund",
        },
      ];
      return {
        current,
        entries,
        pre: {
          status: "checkedIn",
          rejections: 0,
          variations: 1,
          variationPending: false,
          disputed: false,
        },
      };
    }

    it("transitionAssignmentAndJobWithEntries 免责退出形状（jobTo=cancelled）：前置不符或 Job 不是 grabbed 时 Assignment / Job / 账本都不动；成功时 Assignment 变 withdrawn、Job 变 cancelled、两笔账一起落（#963）", async () => {
      const { current, entries, pre } = await checkedInWithRejectedVariation(
        repo,
      );
      const withdrawn: Assignment = {
        ...current,
        status: "withdrawn",
        variations: [
          { ...current.variations[0], withdrawnAt: entries[0].at },
        ],
      };

      // 前置不符（variationPending 说的还是 pending，实际已 rejected）：
      // 三处都不动——Assignment 不变、Job 仍 grabbed、一笔账不落
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          { ...pre, variationPending: true },
          "cancelled",
          entries,
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(current.id)).toEqual(current);
      expect((await repo.getJob(current.jobId))?.status).toBe("grabbed");
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 只有 Job 不是 grabbed（Assignment 前置完全吻合）：三处同样不动。
      // 单独守住 Job 条件——上面那段是 Assignment 条件不符，删掉 Job 的
      // grabbed 检查也测不出来。
      const job = (await repo.getJob(current.jobId))!;
      await repo.updateJob({ ...job, status: "open" });
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          pre,
          "cancelled",
          entries,
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(current.id)).toEqual(current);
      expect((await repo.getJob(current.jobId))?.status).toBe("open");
      expect(await repo.listLedgerEntries()).toEqual([]);
      await repo.updateJob({ ...job, status: "grabbed" });

      // 成功：Assignment 变 withdrawn（最后一条带 withdrawnAt、没有
      // abandonedAt）、Job 转 cancelled（不回 open）、两笔账按顺序一起落
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          pre,
          "cancelled",
          entries,
        ),
      ).toEqual(withdrawn);
      const read = await repo.getAssignment(current.id);
      expect(read).toEqual(withdrawn);
      expect((await repo.getJob(current.jobId))?.status).toBe("cancelled");
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);

      // Job 已不是 grabbed（cancelled 是终态）：再调一次（并发的第二次
      // 退出）三处都不动、不重复记账
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          pre,
          "cancelled",
          entries,
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(current.id)).toEqual(withdrawn);
      expect((await repo.getJob(current.jobId))?.status).toBe("cancelled");
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    it("transitionAssignmentAndJobWithEntries 并发两次（Promise.all）只有一次成功：Assignment 只推进一次、Job 只转一次、账本只有一条（#629）", async () => {
      const { claimed, entry } = await grabbedForAbandonment(repo);
      const later = new Date(entry.at.getTime() + 60_000);
      const results = await Promise.all([
        repo.transitionAssignmentAndJobWithEntries(
          { ...claimed, status: "withdrawn", abandonedAt: entry.at },
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
        repo.transitionAssignmentAndJobWithEntries(
          { ...claimed, status: "withdrawn", abandonedAt: later },
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
      ]);
      const winner = results.find((r) => r !== undefined);
      expect(winner).toBeDefined();
      expect(results.filter((r) => r === undefined)).toHaveLength(1);

      expect((await repo.getJob(claimed.jobId))?.status).toBe("open");
      const read = await repo.getAssignment(claimed.id);
      expect(read?.status).toBe("withdrawn");
      expect(read?.abandonedAt?.getTime()).toBe(
        winner?.abandonedAt?.getTime(),
      );
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    it("Abandonment 后 Job 回 open，另一个 Worker 能再 Grab；abandonedAt 能读回，新 Assignment 没有这个键（#629）", async () => {
      const { claimed, entry } = await grabbedForAbandonment(repo);
      const abandonedAt = new Date("2026-01-05T10:00:00.000Z");
      const withdrawn: Assignment = {
        ...claimed,
        status: "withdrawn",
        abandonedAt,
      };
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
      ).toEqual(withdrawn);
      expect((await repo.getJob(claimed.jobId))?.status).toBe("open");

      // 同一个 Job 被另一个 Worker 再 Grab：Job 回到 grabbed，长出
      // 第二条 Assignment（部分唯一索引只挡未放弃的那条）
      const second = await claimOrFail(repo, claimed.jobId, "worker-2");
      expect(second.workerId).toBe("worker-2");
      expect(second.id).not.toBe(claimed.id);
      expect((await repo.getJob(claimed.jobId))?.status).toBe("grabbed");

      // 读回：放弃的那条带 abandonedAt，新抓的没有这个键
      const read = await repo.getAssignment(claimed.id);
      expect(read?.abandonedAt?.getTime()).toBe(abandonedAt.getTime());
      expect(await repo.getAssignment(second.id)).not.toHaveProperty(
        "abandonedAt",
      );
    });

    it("No-show 后 Job 回 open，另一个 Worker 能再 Grab；noShowAt 能读回，新 Assignment 没有这个键（#2555）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const noShowAt = new Date("2026-01-05T10:00:00.000Z");
      // No-show 判定（#2546 的写法）：Assignment 进 withdrawn +
      // noShowAt，Job 留在 grabbed；这里再把 Job 改回 open，模拟
      // Requester 重新放出（重新放出的页面在 #2557）。
      const noShow = await repo.transitionAssignment(
        { ...claimed, status: "withdrawn", noShowAt },
        preWithoutVariations("grabbed", 0),
      );
      expect(noShow).toEqual({ ...claimed, status: "withdrawn", noShowAt });
      expect(
        await repo.updateJob({ ...job, status: "open" }),
      ).toBeDefined();
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 同一个 Job 被另一个 Worker 再 Grab：No-show 的行不占唯一
      // 索引位（assignments_job_id_live_unique）
      const second = await claimOrFail(repo, job.id, "worker-2");
      expect(second.workerId).toBe("worker-2");
      expect(second.id).not.toBe(claimed.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");

      // 读回：No-show 的那条带 noShowAt（且没有 abandonedAt），新抓的
      // 两个键都没有
      const read = await repo.getAssignment(claimed.id);
      expect(read?.noShowAt?.getTime()).toBe(noShowAt.getTime());
      expect(read).not.toHaveProperty("abandonedAt");
      expect(await repo.getAssignment(second.id)).not.toHaveProperty(
        "noShowAt",
      );
      expect(await repo.getAssignment(second.id)).not.toHaveProperty(
        "abandonedAt",
      );
    });

    it("旧 No-show 快照在重新放出、被别人再 Grab 后不能再取消整单：transitionAssignmentAndJobWithEntries 返回 undefined，Job 仍 grabbed、新 Assignment 不变、账本不变（#2657）", async () => {
      const job = await repo.saveJob(newJob(1));
      const a1 = await claimOrFail(repo, job.id, "worker-1");
      const noShowAt = new Date("2026-01-05T10:00:00.000Z");
      // No-show 判定：A1 进 withdrawn + noShowAt，Job 留在 grabbed。
      await repo.transitionAssignment(
        { ...a1, status: "withdrawn", noShowAt },
        preWithoutVariations("grabbed", 0),
      );
      // Requester 重新放出（#2556 前用 updateJob 模拟），另一个 Worker
      // 再 Grab 出 A2：存储里 Job 又是 grabbed，旧快照的 Job 前置吻合。
      await repo.updateJob({ ...job, status: "open", reopenedAt: noShowAt });
      const a2 = await claimOrFail(repo, job.id, "worker-2");
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      // A1 的退款分录此刻并不该写：带一笔，证明条件不符时不会追加。
      const refund: NewLedgerEntry = {
        at: new Date("2026-01-05T10:30:00.000Z"),
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: job.price,
        jobId: job.id,
        memo: "Refund Secured Amount",
      };
      const entriesBefore = await repo.listLedgerEntries();

      // cancelNoShowJob 拿旧快照（A1 + 当时的 Job）调用：同一 Job 上有
      // seq 更大且未放弃的 A2，条件更新必须挡下（#2630 审查遗留）。
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...a1, status: "withdrawn" },
          preWithoutVariations("withdrawn", 0),
          "cancelled",
          [refund],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      expect(await repo.getAssignment(a2.id)).toEqual(a2);
      expect(await repo.getAssignment(a1.id)).toEqual({
        ...a1,
        status: "withdrawn",
        noShowAt,
      });
      expect(await repo.listLedgerEntries()).toEqual(entriesBefore);
    });

    it("A2 被放弃、Job 回 open 后，旧 No-show 快照被「Job 必须 grabbed」挡下：返回 undefined，Job 保持 open（#2657）", async () => {
      const job = await repo.saveJob(newJob(1));
      const a1 = await claimOrFail(repo, job.id, "worker-1");
      const noShowAt = new Date("2026-01-05T10:00:00.000Z");
      await repo.transitionAssignment(
        { ...a1, status: "withdrawn", noShowAt },
        preWithoutVariations("grabbed", 0),
      );
      await repo.updateJob({ ...job, status: "open", reopenedAt: noShowAt });
      const a2 = await claimOrFail(repo, job.id, "worker-2");
      // A2 放弃：Job 回 open。此后旧 A1 快照的 Job 前置（grabbed）
      // 不再吻合——这条路径由 Job 前置挡下，不靠新条件。
      await repo.transitionAssignmentAndJobWithEntries(
        { ...a2, status: "withdrawn", abandonedAt: noShowAt },
        preWithoutVariations("grabbed", 0),
        "open",
        [],
      );
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          { ...a1, status: "withdrawn" },
          preWithoutVariations("withdrawn", 0),
          "cancelled",
          [],
        ),
      ).toBeUndefined();
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.getAssignment(a1.id)).toEqual({
        ...a1,
        status: "withdrawn",
        noShowAt,
      });
    });

    it("重新放出后被再 Grab 的单能被判 No-show：listOverdueGrabbedAssignments 选中新 Assignment，旧 withdrawn 行不在（#2615、#2657）", async () => {
      const start = new Date("2026-01-05T09:00:00.000Z");
      const job = await repo.saveJob(newJobWithWindow(1, 9, 12));
      const a1 = await claimOrFail(repo, job.id, "worker-1");
      // A1 被判 No-show，Requester 重新放出，W2 再 Grab（A2 仍 grabbed）。
      await repo.transitionAssignment(
        { ...a1, status: "withdrawn", noShowAt: start },
        preWithoutVariations("grabbed", 0),
      );
      await repo.updateJob({
        ...job,
        status: "open",
        reopenedAt: start,
      });
      const a2 = await claimOrFail(repo, job.id, "worker-2");
      const grabbed = await repo.getJob(job.id);
      // 新的 in-progress 行是 No-show 粗筛的候选，旧的 withdrawn 行不在。
      expect(await repo.listOverdueGrabbedAssignments(start)).toEqual([
        { assignment: a2, job: grabbed },
      ]);
    });

    it("同一 Job 已有一条在岗 Assignment 时 claimJob 被拒：Job 保持 open、没有新 Assignment（#2555）", async () => {
      // 在岗 = 没有 abandonedAt 也没有 noShowAt：Grab 后用 updateJob 把
      // Job 改回 open（模拟 Requester 在 No-show 判定前重新放出；真实
      // 流程走不到这个状态，唯一索引兜底防并发与异常路径）。
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      expect(claimed.abandonedAt).toBeUndefined();
      expect(claimed.noShowAt).toBeUndefined();
      await repo.updateJob({ ...job, status: "open" });
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 撞唯一索引（InMemory 抛错模拟 PG 的 23505；PG 整事务回滚）
      await expect(
        repo.claimJob(job.id, "worker-2", GRABBED_AT),
      ).rejects.toThrow();
      // Job 仍是 open、该 Job 只有 claimed 这一条 Assignment
      expect((await repo.getJob(job.id))?.status).toBe("open");
      const all = (await repo.listAssignments()).filter(
        (a) => a.jobId === job.id,
      );
      expect(all.map((a) => a.id)).toEqual([claimed.id]);
    });

    it("已放弃的旧 Assignment 不能再触发 Job 转移：条件写看库里的 abandonedAt，Job 仍是别人的 grabbed（#631 拆 4/4）", async () => {
      // 前半段同 #629 用例：A 放弃（Job 回 open、落 1 条退款账），
      // B 重新 Grab，Job 回到 grabbed
      const { claimed, entry } = await grabbedForAbandonment(repo);
      const abandonedAt = new Date("2026-01-05T10:00:00.000Z");
      const withdrawn: Assignment = {
        ...claimed,
        status: "withdrawn",
        abandonedAt,
      };
      expect(
        await repo.transitionAssignmentAndJobWithEntries(
          withdrawn,
          preWithoutVariations("grabbed", 0),
          "open",
          [entry],
        ),
      ).toEqual(withdrawn);
      const second = await claimOrFail(repo, claimed.jobId, "worker-2");
      expect((await repo.getJob(claimed.jobId))?.status).toBe("grabbed");

      // 纵深防御（#770 review）：A 那条旧记录本身满足 withdrawn 的全部
      // 常规前置（status / rejections / variations / pending / disputed
      // 都和库里一致），挡住它的只能是「库里这条已放弃」这一条件
      for (const jobTo of ["open", "expired"] as const) {
        expect(
          await repo.transitionAssignmentAndJobWithEntries(
            withdrawn,
            preWithoutVariations("withdrawn", 0),
            jobTo,
            [entry],
          ),
        ).toBeUndefined();
      }

      // Job 仍是 B 的 grabbed、B 的 Assignment 不变、A 读回仍带原
      // abandonedAt、账本不多分录（只有放弃时的 1 条退款）
      expect((await repo.getJob(claimed.jobId))?.status).toBe("grabbed");
      expect(await repo.getAssignment(second.id)).toEqual(second);
      const readA = await repo.getAssignment(claimed.id);
      expect(readA?.status).toBe("withdrawn");
      expect(readA?.abandonedAt?.getTime()).toBe(abandonedAt.getTime());
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    it("两次并发提出（Promise.all、同一快照的条件）只有一次成功：variations 只多一条、不记账（#18）", async () => {
      const job = await repo.saveJob(newJob(1));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const checkedIn: Assignment = {
        ...claimed,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:00:00.000Z"),
        beforePhotoRef: "photo-1",
      };
      expect(
        await repo.transitionAssignment(
          checkedIn,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(checkedIn);

      // 两个请求都从同一个快照（variations 0 条）提出，只有先落库的
      // 那次成功：第二次的 jsonb_array_length 条件已不符
      const propose = (proposedAt: Date): Assignment => ({
        ...checkedIn,
        variations: [
          {
            amount: 2_500,
            status: "pending",
            note: { text: "Stairs involved", lang: "en" },
            proposedAt,
          },
        ],
      });
      const firstAt = new Date("2026-01-05T10:00:00.000Z");
      const results = await Promise.all([
        repo.transitionAssignment(
          propose(firstAt),
          preWithoutVariations("checkedIn", 0),
        ),
        repo.transitionAssignment(
          propose(new Date(firstAt.getTime() + 60_000)),
          preWithoutVariations("checkedIn", 0),
        ),
      ]);
      const winners = results.filter((r) => r !== undefined);
      expect(winners).toHaveLength(1);

      // 两个请求谁先落库由 PG 调度决定，不能假定 Promise.all 里排第一的赢；
      // 落库的必须正好是赢家那一条
      const stored = await repo.getAssignment(checkedIn.id);
      expect(stored?.variations).toEqual(winners[0]?.variations);
      expect(stored?.variations).toHaveLength(1);
      // 提出不记账（审批才动账）
      expect(await repo.listLedgerEntries()).toEqual([]);
    });

    it("同一快照的第二次转移被 Variation 条件挡住：条数或 pending 标志不符都返回 undefined、不记账（#18）", async () => {
      const checkedIn = await checkedInWithPendingVariation(repo);
      const entry: NewLedgerEntry = {
        at: new Date("2026-01-05T11:40:00.000Z"),
        from: `SECURED:${checkedIn.jobId}`,
        to: "PAYABLE:worker-1",
        amount: 12_500,
        jobId: checkedIn.jobId,
        memo: "Acceptance",
      };
      const submitted: Assignment = {
        ...checkedIn,
        status: "evidenceSubmitted",
        evidence: {
          photoRefs: ["photo-2"],
          note: { text: "all done", lang: "en" },
          submittedAt: entry.at,
        },
      };

      // 快照读于提出之前（0 条）：条数不符，推不动也不记账——否则
      // 「待批准期间禁止完工」会被旧快照绕过
      expect(
        await repo.transitionAssignmentWithEntries(
          submitted,
          preWithoutVariations("checkedIn", 0),
          [entry],
        ),
      ).toBeUndefined();
      // 条数对但 pending 标志错：同样推不动
      expect(
        await repo.transitionAssignmentWithEntries(
          submitted,
          {
            status: "checkedIn",
            rejections: 0,
            variations: 1,
            variationPending: false,
            disputed: false,
          },
          [entry],
        ),
      ).toBeUndefined();
      expect((await repo.getAssignment(checkedIn.id))?.status).toBe("checkedIn");
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 审批（后续票）直接写入模拟响应：pending → approved 的条件
      // （最后一条还是 pending）匹配，照常推进
      const responded: Assignment = {
        ...checkedIn,
        variations: [
          {
            ...checkedIn.variations[0],
            status: "approved",
            respondedAt: new Date("2026-01-05T10:30:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(responded, {
          status: "checkedIn",
          rejections: 0,
          variations: 1,
          variationPending: true,
          disputed: false,
        }),
      ).toEqual(responded);

      // 反向：响应之后再拿「最后一条 pending」当条件的旧快照推不动、
      // 不记账；与库内一致的条件（已不是 pending）才推进
      expect(
        await repo.transitionAssignmentWithEntries(
          { ...submitted, variations: responded.variations },
          {
            status: "checkedIn",
            rejections: 0,
            variations: 1,
            variationPending: true,
            disputed: false,
          },
          [entry],
        ),
      ).toBeUndefined();
      expect(await repo.listLedgerEntries()).toEqual([]);
      expect(
        await repo.transitionAssignmentWithEntries(
          { ...submitted, variations: responded.variations },
          {
            status: "checkedIn",
            rejections: 0,
            variations: 1,
            variationPending: false,
            disputed: false,
          },
          [entry],
        ),
      ).toEqual({ ...submitted, variations: responded.variations });
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    });

    /** 契约用例共用的前置：open 的 Job 与它的两笔退款分录（#389）。 */
    async function openJobWithRefunds(
      repo: Repository,
    ): Promise<{ job: Job; refund: NewLedgerEntry[] }> {
      const job = await repo.saveJob(newJob(1));
      const at = new Date("2026-01-03T08:00:00.000Z");
      const refund: NewLedgerEntry[] = [
        {
          at,
          from: `SECURED:${job.id}`,
          to: "REQUESTER:requester-1",
          amount: job.price,
          jobId: job.id,
          memo: "Refund Secured Amount",
        },
        {
          at,
          from: "FEE",
          to: "REQUESTER:requester-1",
          amount: 530,
          jobId: job.id,
          memo: "Refund Service Fee",
        },
      ];
      return { job, refund };
    }

    it("transitionOpenJobWithEntries 条件不符或 id 不存在返回 undefined：状态与账本都不动；成功时状态与两笔账一起落", async () => {
      const { job, refund } = await openJobWithRefunds(repo);
      const cancelled: Job = { ...job, status: "cancelled" };

      // 期望 price 不符（并发改价后的形态）：什么都不写
      expect(
        await repo.transitionOpenJobWithEntries(
          cancelled,
          { status: "open", price: job.price + 1 },
          refund,
        ),
      ).toBeUndefined();
      // id 不存在：同样什么都不写
      expect(
        await repo.transitionOpenJobWithEntries(
          { ...cancelled, id: "missing" },
          { status: "open", price: job.price },
          refund,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(job.id)).toEqual(job);
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 成功：Job 推进、账本多出两笔（id 由仓库分配）
      expect(
        await repo.transitionOpenJobWithEntries(
          cancelled,
          { status: "open", price: job.price },
          refund,
        ),
      ).toEqual(cancelled);
      expect(await repo.getJob(job.id)).toEqual(cancelled);
      expect(await repo.listLedgerEntries()).toEqual([
        { ...refund[0], id: expect.any(String) },
        { ...refund[1], id: expect.any(String) },
      ]);

      // 已不是 open（并发的 Grab 同理），再推一次返回 undefined，也不再多记账
      expect(
        await repo.transitionOpenJobWithEntries(
          cancelled,
          { status: "open", price: job.price },
          refund,
        ),
      ).toBeUndefined();
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    /** 付款结算契约（#517）共用的前置：pendingPayment 的 Job 与托管两笔分录。 */
    async function awaitingPaymentJob(
      repo: Repository,
      n: number,
    ): Promise<{ job: Job; entries: NewLedgerEntry[] }> {
      const payment = { price: 10_000 + n, fee: 500 + n };
      const job = await repo.saveJobAwaitingPayment(newJob(n), payment);
      const at = new Date("2026-01-03T08:00:00.000Z");
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: "REQUESTER:requester-1",
          to: `SECURED:${job.id}`,
          amount: payment.price,
          jobId: job.id,
          memo: "Secure Job price",
        },
        {
          at,
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: payment.fee,
          jobId: job.id,
          memo: "Service Fee",
        },
      ];
      return { job, entries };
    }

    it("settleJobPayment succeeded 把 Job 转 open、付款记录转 succeeded 并记两笔账；重复结算返回 false 且不再记账", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);

      expect(await repo.settleJobPayment(job.id, "succeeded", entries)).toBe(
        true,
      );
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.getJobPayment(job.id)).toMatchObject({
        jobId: job.id,
        status: "succeeded",
      });
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);

      // 重复结算（webhook 重投）：返回 false，什么都不写
      expect(await repo.settleJobPayment(job.id, "succeeded", entries)).toBe(
        false,
      );
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    it("同一 Job 并发两次 settleJobPayment succeeded（webhook 重投）：恰好一次生效，账本只记一次", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);

      const results = await Promise.all([
        repo.settleJobPayment(job.id, "succeeded", entries),
        repo.settleJobPayment(job.id, "succeeded", entries),
      ]);
      // 恰好一次 true、一次 false（写法同 #389 的并发用例）
      expect(results.filter((r) => r === true)).toHaveLength(1);
      expect(results.filter((r) => r === false)).toHaveLength(1);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
      // 账本只记一次（两笔分录），不是两轮各记一遍
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    it("settleJobPayment failed 把 Job 转 paymentFailed、付款记录转 failed，不记账；id 不存在或不是 pendingPayment 返回 false", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);

      expect(await repo.settleJobPayment(job.id, "failed", entries)).toBe(true);
      expect((await repo.getJob(job.id))?.status).toBe("paymentFailed");
      expect(await repo.getJobPayment(job.id)).toMatchObject({
        jobId: job.id,
        status: "failed",
      });
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 已结算过：再推 succeeded 也返回 false，状态不翻
      expect(await repo.settleJobPayment(job.id, "succeeded", entries)).toBe(
        false,
      );
      expect((await repo.getJob(job.id))?.status).toBe("paymentFailed");
      expect(await repo.listLedgerEntries()).toEqual([]);

      // id 不存在
      expect(
        await repo.settleJobPayment("missing", "succeeded", entries),
      ).toBe(false);
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 走 saveJob 落的 open Job 不满足条件（只有 pendingPayment 能结算）
      const open = await repo.saveJob(newJob(2));
      expect(await repo.settleJobPayment(open.id, "failed", [])).toBe(false);
      expect((await repo.getJob(open.id))?.status).toBe("open");
    });

    it("recoverFailedJobPayment：intent 一致时 paymentFailed 转 open、付款记录转 succeeded 并记两笔账；重放返回 false 且不再记账（#859）", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(job.id, "pi_859_recover");
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);

      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_859_recover", entries),
      ).toBe(true);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.getJobPayment(job.id)).toMatchObject({
        jobId: job.id,
        paymentIntentId: "pi_859_recover",
        status: "succeeded",
      });
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // 重放（webhook 重投）：返回 false，什么都不写
      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_859_recover", entries),
      ).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    it("recoverFailedJobPayment 条件不满足：intent 不一致、付款记录没有 intent、Job 不是 paymentFailed（含不存在）都返回 false 且什么都不写（#859）", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(job.id, "pi_859_mine");

      // intent 不一致：连 pendingPayment 都没推进
      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_859_other", entries),
      ).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");

      // intent 一致但 Job 不是 paymentFailed（还在 pendingPayment）
      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_859_mine", entries),
      ).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");

      // Job 已是 paymentFailed、记录有 intent，但传入的 intent 不同：
      // 只有「比值」才能挡住（#1000 验收补：此前只要求记录里有 intent
      // 的变异在 Fake 与 PG 都能存活）。
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_859_other", entries),
      ).toBe(false);
      expect((await repo.getJob(job.id))?.status).toBe("paymentFailed");
      expect((await repo.getJobPayment(job.id))?.status).toBe("failed");

      // 付款记录没有 intent（webhook 先到、setJobPaymentIntent 还没写）
      const noIntent = await awaitingPaymentJob(repo, 2);
      expect(
        await repo.settleJobPayment(noIntent.job.id, "failed", []),
      ).toBe(true);
      expect(
        await repo.recoverFailedJobPayment(
          noIntent.job.id,
          "pi_859_any",
          noIntent.entries,
        ),
      ).toBe(false);
      expect((await repo.getJob(noIntent.job.id))?.status).toBe("paymentFailed");

      // id 不存在
      expect(
        await repo.recoverFailedJobPayment("missing", "pi_859_mine", entries),
      ).toBe(false);

      expect(await repo.listLedgerEntries()).toEqual([]);
    });

    it("同一 Job 并发 settle failed 与 succeeded+recover（webhook 乱序，#519 决定 A）：两种先后顺序 Job 都转 open、付款记录 succeeded、账本恰好两笔（#859）", async () => {
      // 模拟 core 的调用顺序（confirmJobPayment 传一致 intent）：
      // settle succeeded 没够着（返回 false）时补 recover。两种先后
      // 顺序各跑一次，无论哪边先落，最终都是 open + 恰好两笔分录。
      const confirmSucceeded = async (
        jobId: string,
        paymentIntentId: string,
        entries: NewLedgerEntry[],
      ) => {
        if (!(await repo.settleJobPayment(jobId, "succeeded", entries))) {
          await repo.recoverFailedJobPayment(jobId, paymentIntentId, entries);
        }
      };

      // 顺序一：failed 先到（先落），succeeded 侧靠 recover 补上
      const first = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(first.job.id, "pi_859_race1");
      await Promise.all([
        repo.settleJobPayment(first.job.id, "failed", []),
        confirmSucceeded(first.job.id, "pi_859_race1", first.entries),
      ]);
      expect((await repo.getJob(first.job.id))?.status).toBe("open");
      expect((await repo.getJobPayment(first.job.id))?.status).toBe(
        "succeeded",
      );
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // 顺序二：succeeded 先到，failed 侧条件没够着、什么都不写
      const second = await awaitingPaymentJob(repo, 2);
      await repo.setJobPaymentIntent(second.job.id, "pi_859_race2");
      await Promise.all([
        confirmSucceeded(second.job.id, "pi_859_race2", second.entries),
        repo.settleJobPayment(second.job.id, "failed", []),
      ]);
      expect((await repo.getJob(second.job.id))?.status).toBe("open");
      expect((await repo.getJobPayment(second.job.id))?.status).toBe(
        "succeeded",
      );
      expect(await repo.listLedgerEntries()).toHaveLength(4);
    });

    // 隐藏支付失败的单（#1409，#695 拆 4d-1/7，决定 Q2=A：支付失败的单
    // 只读、Requester 可以隐藏它）。隐藏只是打标记、不删单：job_payments
    // 有外键指向 jobs，晚到的成功 webhook 还要经 recoverFailedJobPayment
    // 把单转回 open。

    /** 造一张支付失败的单：待付款落库，再结算 failed。 */
    async function failedPaymentJob(
      repo: Repository,
      n: number,
    ): Promise<Job> {
      const { job } = await awaitingPaymentJob(repo, n);
      expect(
        await repo.settleJobPayment(job.id, "failed", [], "card_declined"),
      ).toBe(true);
      return job;
    }

    it("hideFailedJob：paymentFailed 且还没隐藏的单写入 hiddenAt 并返回 true；status 与付款记录不变", async () => {
      const failed = await failedPaymentJob(repo, 1);
      const before = await repo.getJob(failed.id);
      const paymentBefore = await repo.getJobPayment(failed.id);
      if (before === undefined || paymentBefore === undefined) {
        throw new Error("前置：支付失败的 Job 与它的付款记录都要读得到");
      }
      expect(before.status).toBe("paymentFailed");
      expect(before).not.toHaveProperty("hiddenAt");

      const at = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(failed.id, at)).toBe(true);

      // 只多出 hiddenAt 一个键：status 等其余字段都没变；付款记录不动
      expect(await repo.getJob(failed.id)).toEqual({ ...before, hiddenAt: at });
      expect(await repo.getJobPayment(failed.id)).toEqual(paymentBefore);

      // 存的不是调用方那个 Date 对象：调用方之后改它，不动已存的 hiddenAt
      at.setUTCFullYear(2000);
      expect((await repo.getJob(failed.id))?.hiddenAt).toEqual(
        new Date("2026-01-06T08:00:00.000Z"),
      );
    });

    it("hideFailedJob：已隐藏的单再隐藏返回 false，重读后整条 Job 没变（hiddenAt 仍是第一次的时间）", async () => {
      const failed = await failedPaymentJob(repo, 1);
      const firstAt = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(failed.id, firstAt)).toBe(true);
      const hidden = await repo.getJob(failed.id);
      expect(hidden?.hiddenAt).toEqual(firstAt);

      expect(
        await repo.hideFailedJob(failed.id, new Date("2026-01-07T08:00:00.000Z")),
      ).toBe(false);

      expect(await repo.getJob(failed.id)).toEqual(hidden);
    });

    // 状态不是 paymentFailed 的单不能隐藏：其余五个状态逐个断言返回
    // false，再重读整条 Job——hiddenAt 没有多出来，status 等其余字段都没变。
    const NOT_FAILED: ReadonlyArray<{
      label: string;
      status: JobStatus;
      make: (repo: Repository) => Promise<Job>;
    }> = [
      {
        label: "pendingPayment（还在等支付结果）",
        status: "pendingPayment",
        make: async (repo) => (await awaitingPaymentJob(repo, 1)).job,
      },
      {
        label: "open（支付成功、已发布）",
        status: "open",
        make: async (repo) => {
          const { job, entries } = await awaitingPaymentJob(repo, 1);
          expect(await repo.settleJobPayment(job.id, "succeeded", entries)).toBe(
            true,
          );
          return job;
        },
      },
      ...(["grabbed", "cancelled", "expired"] as const).map((status) => ({
        label: status,
        status,
        make: async (repo: Repository) => {
          const { job } = await awaitingPaymentJob(repo, 1);
          return repo.updateJob({ ...job, status });
        },
      })),
    ];

    it.each(NOT_FAILED)(
      "状态是 $label 的 Job：hideFailedJob 返回 false，重读后没有 hiddenAt、整条 Job 没变",
      async ({ status, make }) => {
        const job = await make(repo);
        const before = await repo.getJob(job.id);
        if (before === undefined) {
          throw new Error(`前置：Job ${job.id} 要读得到`);
        }
        expect(before.status).toBe(status);

        expect(
          await repo.hideFailedJob(job.id, new Date("2026-01-06T08:00:00.000Z")),
        ).toBe(false);

        const after = await repo.getJob(job.id);
        expect(after).not.toHaveProperty("hiddenAt");
        expect(after).toEqual(before);
      },
    );

    it("已隐藏的单经 recoverFailedJobPayment 转回 open：同一事务里清空 hiddenAt（#3342，PAY-008），之后 hideFailedJob 返回 false", async () => {
      // recover 生效即清空 hiddenAt（#3342，推翻 #1409 / #695 的「不清」）：
      // 恢复的单重新出现在列表里，列表过滤仍先看 status。
      const { job, entries } = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(job.id, "pi_1409_recover");
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      const hiddenAt = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(job.id, hiddenAt)).toBe(true);

      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_1409_recover", entries),
      ).toBe(true);
      const recovered = await repo.getJob(job.id);
      if (recovered === undefined) {
        throw new Error("前置：Job 要读得到");
      }
      expect(recovered.status).toBe("open");
      expect(recovered).not.toHaveProperty("hiddenAt");

      // 已不是 paymentFailed：不能隐藏，hiddenAt 也已清空
      expect(
        await repo.hideFailedJob(job.id, new Date("2026-01-07T08:00:00.000Z")),
      ).toBe(false);
      expect(await repo.getJob(job.id)).not.toHaveProperty("hiddenAt");
    });

    it("已隐藏、recover 回 open 的单经 transitionOpenJobWithEntries 用隐藏前的旧副本取消：recover 已清空 hiddenAt，旧副本取消后也不会带回", async () => {
      // 整体覆盖不碰 hiddenAt（同 updateJob）：PG 的 jobColumns 不含这一列，
      // 传入 Job 里的 hiddenAt（这里是没有这个键的旧副本）不采信；
      // recover 已清空，取消后也不会重新带回。
      const { job, entries } = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(job.id, "pi_1409_transition");
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      const stale = await repo.getJob(job.id);
      if (stale === undefined) throw new Error("job missing");
      expect(stale).not.toHaveProperty("hiddenAt");
      const hiddenAt = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(job.id, hiddenAt)).toBe(true);
      expect(
        await repo.recoverFailedJobPayment(
          job.id,
          "pi_1409_transition",
          entries,
        ),
      ).toBe(true);

      const cancelled = await repo.transitionOpenJobWithEntries(
        { ...stale, status: "cancelled" },
        { status: "open", price: stale.price },
        [],
      );
      expect(cancelled).toMatchObject({ status: "cancelled" });
      expect(cancelled).not.toHaveProperty("hiddenAt");
      const reread = await repo.getJob(job.id);
      expect(reread).toMatchObject({ status: "cancelled" });
      expect(reread).not.toHaveProperty("hiddenAt");
    });

    it("hideFailedJob：id 不存在返回 false，不抛错，别的 Job 不受影响", async () => {
      const failed = await failedPaymentJob(repo, 1);
      const at = new Date("2026-01-06T08:00:00.000Z");

      expect(await repo.hideFailedJob("missing-job", at)).toBe(false);

      const reread = await repo.getJob(failed.id);
      expect(reread).not.toHaveProperty("hiddenAt");
      expect(reread?.status).toBe("paymentFailed");
      expect(await repo.listJobs()).toHaveLength(1);
    });

    // 同 getRating 的口径（#325）：五类恶意输入与非字符串的 id 都按
    // 「不存在」处理、不抛错——含 NUL 的串直接进 PG 会抛 invalid byte
    // sequence。
    it.each(allMaliciousStrings)(
      "非法形状的 id（$label）：hideFailedJob 返回 false，不抛错",
      async ({ value }) => {
        expect(
          await repo.hideFailedJob(value, new Date("2026-01-06T08:00:00.000Z")),
        ).toBe(false);
      },
    );

    it.each(nonStrings)(
      "非字符串的 id（$label）：hideFailedJob 返回 false，不抛错",
      async ({ value }) => {
        expect(
          await repo.hideFailedJob(
            value as string,
            new Date("2026-01-06T08:00:00.000Z"),
          ),
        ).toBe(false);
      },
    );

    it("同一 Job 并发两次 hideFailedJob：恰好一次生效，hiddenAt 是生效那一次的时间", async () => {
      const failed = await failedPaymentJob(repo, 1);
      const earlier = new Date("2026-01-06T08:00:00.000Z");
      const later = new Date("2026-01-07T08:00:00.000Z");

      const results = await Promise.all([
        repo.hideFailedJob(failed.id, earlier),
        repo.hideFailedJob(failed.id, later),
      ]);
      // 恰好一次 true、一次 false（写法同 settleJobPayment 的并发用例）
      expect(results.filter((r) => r === true)).toHaveLength(1);
      expect(results.filter((r) => r === false)).toHaveLength(1);
      const stored = (await repo.getJob(failed.id))?.hiddenAt?.getTime();
      expect(stored === earlier.getTime() || stored === later.getTime()).toBe(
        true,
      );
    });

    // Top-up 补付（#1985，ADR 0018「先记待补付，到账再生效」）：一次
    // 只有一笔 pending（两个部分唯一索引）、读写方法，以及到账后
    // 「改价 + 记账 + 转 applied」的单事务方法。

    /** Top-up 用例共用的前置：open 的 Job 与一笔 pending 的 Price Change Top-up。 */
    async function openJobWithPriceChangeTopUp(
      repo: Repository,
      n = 1,
    ): Promise<{ job: Job; topUp: TopUp }> {
      const job = await repo.saveJob(newJob(n));
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      return { job, topUp };
    }

    /** Variation Top-up 用例共用的前置：被 Grab 的 Job、它的 Assignment 与一笔 pending 的 Variation Top-up。 */
    async function grabbedJobWithVariationTopUp(
      repo: Repository,
      n = 2,
    ): Promise<{ job: Job; assignment: Assignment; topUp: TopUp }> {
      const job = await repo.saveJob(newJob(n));
      const assignment = await claimOrFail(repo, job.id, `worker-${n}`);
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 1_500,
        fee: 80,
      });
      return { job, assignment, topUp };
    }

    /**
     * 把待批准的 Variation 写进 Assignment（#2184，形态同
     * proposeVariation 之后：storage 层没有 propose 命令，直接条件写入）。
     * 金额用这笔 Top-up 的差额（grabbedJobWithVariationTopUp 的 1_500）。
     * 前置状态取快照自己的状态：grabbed 与 checkedIn 的快照都能写
     * （#2348）。
     */
    async function withPendingVariation(
      repo: Repository,
      base: { assignment: Assignment },
    ): Promise<Assignment> {
      const pending: Assignment = {
        ...base.assignment,
        variations: [
          {
            amount: 1_500,
            status: "pending",
            note: { text: "Extra room", lang: "en" },
            proposedAt: new Date("2026-01-02T10:00:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          pending,
          preconditionOf(base.assignment.status, base.assignment),
        ),
      ).toEqual(pending);
      return pending;
    }

    /**
     * checkedIn + 一条 pending Variation 的 Assignment（#2348，形态同
     * checkIn / proposeVariation 之后；storage 层没有这两个命令，直接
     * 条件写入），配一笔 pending 的 Variation Top-up。
     */
    async function checkedInWithVariationTopUp(
      repo: Repository,
      n: number,
    ): Promise<{ job: Job; assignment: Assignment; topUp: TopUp }> {
      const base = await grabbedJobWithVariationTopUp(repo, n);
      const checkedIn: Assignment = {
        ...base.assignment,
        status: "checkedIn",
        checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
        beforePhotoRef: `photo-before-${n}`,
      };
      expect(
        await repo.transitionAssignment(
          checkedIn,
          preconditionOf("grabbed", base.assignment),
        ),
      ).toEqual(checkedIn);
      const assignment = await withPendingVariation(repo, {
        assignment: checkedIn,
      });
      return { job: base.job, assignment, topUp: base.topUp };
    }

    /** 到账生效要写的 Assignment：批准最新一条 Variation，respondedAt 写生效时刻。 */
    function approvedVariationOf(
      pending: Assignment,
      appliedAt: Date,
    ): Assignment {
      return {
        ...pending,
        variations: pending.variations.map((v, i) =>
          i === pending.variations.length - 1
            ? { ...v, status: "approved", respondedAt: appliedAt }
            : v,
        ),
      };
    }

    /** Top-up 到账要记的两笔分录（差额进托管、Service Fee 进 FEE，ADR 0004）。 */
    // applyTopUpPriceChange 的生效时间（#2087 review）：显式传入，不再用宿主机时间——
    // getJobFundingSources 的 top_up 来源拿它（#3779 起读 applied_at）当
    // effectiveAt，用例要能断言它等于传入值
    const APPLIED_AT = new Date("2026-01-03T08:30:00.000Z");
    // 金额默认是 Price Change 用例的差额与 Service Fee；Variation 用例传
    // 自己的（savePendingTopUp 里的 1_500 / 80），分录金额要和 Top-up 一致
    function topUpEntries(
      jobId: string,
      amount = 2_000,
      fee = 106,
    ): NewLedgerEntry[] {
      const at = new Date("2026-01-03T08:00:00.000Z");
      return [
        {
          at,
          from: "REQUESTER:requester-1",
          to: `SECURED:${jobId}`,
          amount,
          jobId,
          memo: "Top-up Secured Amount",
        },
        {
          at,
          from: "REQUESTER:requester-1",
          to: "FEE",
          amount: fee,
          jobId,
          memo: "Top-up Service Fee",
        },
      ];
    }

    /**
     * 资金来源用例共用的前置（#2043）：首次付款落成 succeeded、带 PI
     * （Job 转 open），再按给定差额逐笔加已 applied 的 Price Change
     * Top-up。一次只有一笔 pending，下一笔要等上一笔生效后用新价再建；
     * 不能用 openJobWithPriceChangeTopUp（它走 saveJob，没有付款记录）。
     * applyTopUpPriceChange 的 entries 传 []，退款记录要的账本分录由
     * 用例自己补。effectiveAt 在生效后重读：applied_at 是 apply 时写的
     * （#3779），savePendingTopUp 返回的对象还不带这个键。
     */
    async function settledJobWithTopUps(
      repo: Repository,
      n: number,
      topUps: ReadonlyArray<{
        amount: number;
        fee: number;
        paymentFee?: number;
      }>,
      initialPaymentFee?: number,
    ): Promise<{
      job: Job;
      initialPaymentIntentId: string;
      initialAmount: number;
      applied: { topUp: TopUp; paymentIntentId: string; effectiveAt: Date }[];
    }> {
      const price = 10_000 + n;
      const fee = 500;
      const job = await repo.saveJobAwaitingPayment(newJob(n), {
        price,
        fee,
        ...(initialPaymentFee === undefined
          ? {}
          : { paymentFee: initialPaymentFee }),
      });
      const initialPaymentIntentId = `pi_funding_initial_${n}`;
      await repo.setJobPaymentIntent(job.id, initialPaymentIntentId);
      expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
      const applied: { topUp: TopUp; paymentIntentId: string; effectiveAt: Date }[] = [];
      let currentPrice = price;
      for (const [i, { amount, fee: topUpFee, paymentFee }] of topUps.entries()) {
        const topUp = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "price_change",
          newPrice: currentPrice + amount,
          amount,
          fee: topUpFee,
          ...(paymentFee === undefined ? {} : { paymentFee }),
        });
        const paymentIntentId = `pi_funding_topup_${n}_${i}`;
        await repo.setTopUpPaymentIntent(topUp.id, paymentIntentId);
        expect(
          await repo.applyTopUpPriceChange(
            topUp.id,
            { status: "open", price: currentPrice },
            [],
            new Date(APPLIED_AT.getTime() + i * 60_000),
          ),
        ).toBeDefined();
        const appliedTopUp = (await repo.getTopUp(topUp.id))!;
        if (appliedTopUp.appliedAt === undefined) {
          throw new Error("生效后的 Top-up 读回没有 appliedAt");
        }
        applied.push({
          topUp,
          paymentIntentId,
          effectiveAt: appliedTopUp.appliedAt,
        });
        currentPrice += amount;
      }
      return {
        job,
        initialPaymentIntentId,
        // 资金来源金额是三项合计：price + fee + paymentFee（费率 4a/6）
        initialAmount: price + fee + (initialPaymentFee ?? 0),
        applied,
      };
    }

    it("savePendingTopUp 新建 pending：price_change 带 newPrice、variation 带 Assignment 与下标；不传 paymentFee 读回 0；读回形状一致", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(topUp).toEqual({
        id: topUp.id,
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
        paymentFee: 0,
        status: "pending",
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      });
      // intent 与退款凭据落库时还没有：键都不带
      expect(topUp).not.toHaveProperty("paymentIntentId");
      expect(topUp).not.toHaveProperty("refundReference");
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      const { job: grabbed, assignment, topUp: variationTopUp } =
        await grabbedJobWithVariationTopUp(repo, 2);
      expect(variationTopUp).toEqual({
        id: variationTopUp.id,
        jobId: grabbed.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 1_500,
        fee: 80,
        paymentFee: 0,
        status: "pending",
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      });
      expect(await repo.getTopUp(variationTopUp.id)).toEqual(variationTopUp);
    });

    // 并发改价条件（#3316）：带 expectedJobPrice 时 Repository 写入前按
    // 它比价（只比价格不比状态），价格已变抛 JobPriceChangedError——
    // 不新建也不沿用；一致照常新建 / 沿用。去掉比价这两个用例变红。
    it("savePendingTopUp 带 expectedJobPrice 且 Job 价格已变：抛 JobPriceChangedError，不落 Top-up（#3316）", async () => {
      const job = await repo.saveJob(newJob(1));
      // 价格已变＝当前价与 expectedJobPrice 不同：调用方按算差额时的旧价
      // 写入，被拒（recordedPrice 是重读到的当前价）。
      const rejection = await repo
        .savePendingTopUp({
          jobId: job.id,
          kind: "price_change",
          newPrice: job.price + 2_000,
          amount: 2_000,
          fee: 106,
          expectedJobPrice: job.price + 1,
        })
        .then(
          () => {
            throw new Error("expected the stale-price top-up to be rejected");
          },
          (error: unknown) => error,
        );
      expect(isJobPriceChangedError(rejection)).toBe(true);
      if (isJobPriceChangedError(rejection)) {
        expect(rejection.jobId).toBe(job.id);
        expect(rejection.expectedPrice).toBe(job.price + 1);
        expect(rejection.recordedPrice).toBe(job.price);
      }
      // 拒绝路径什么都不写：槽位上没有 pending。
      expect(
        (await repo.getTopUpsByJobIds([job.id])).get(job.id),
      ).toBeUndefined();
    });

    it("savePendingTopUp 带 expectedJobPrice 且价格一致：照常新建；Job 已 Grab（价格没变）也照常新建 / 沿用（#3316，#482）", async () => {
      const job = await repo.saveJob(newJob(2));
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
        expectedJobPrice: job.price,
      });
      expect(topUp.status).toBe("pending");
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      // 已有 pending：价格一致时照旧沿用，金额与新价不被改写。
      const again = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 9_999,
        amount: 9_999,
        fee: 1,
        expectedJobPrice: job.price,
      });
      expect(again).toEqual(topUp);
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      // 只比价格不比状态：Job 已 Grab（价格没变，#482 的并发时序）时
      // 槽位腾空后再提交照常新建，不因状态不是 open 被拒。
      await claimOrFail(repo, job.id, "worker-2");
      expect(await repo.voidTopUp(topUp.id)).toBe(true);
      const afterGrab = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
        expectedJobPrice: job.price,
      });
      expect(afterGrab.status).toBe("pending");
      expect(afterGrab.id).not.toBe(topUp.id);
    });

    it("savePendingTopUp 传 paymentFee 时读回一致；saveJobAwaitingPayment 传 paymentFee 时付款记录读回一致（费率 4a/6）", async () => {
      // Top-up 两类来源都带 paymentFee 落库、原样读回
      const priceChange = await repo.savePendingTopUp({
        jobId: (await repo.saveJob(newJob(1))).id,
        kind: "price_change",
        newPrice: 12_000,
        amount: 2_000,
        fee: 106,
        paymentFee: 88,
      });
      expect(await repo.getTopUp(priceChange.id)).toMatchObject({
        paymentFee: 88,
      });
      expect(priceChange.paymentFee).toBe(88);

      const job = await repo.saveJob(newJob(2));
      const assignment = await claimOrFail(repo, job.id, "worker-2");
      const variation = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 1_500,
        fee: 80,
        paymentFee: 55,
      });
      expect(await repo.getTopUp(variation.id)).toMatchObject({
        paymentFee: 55,
      });
      expect(variation.paymentFee).toBe(55);

      // 首次付款带 paymentFee 落库、原样读回
      const saved = await repo.saveJobAwaitingPayment(newJob(3), {
        price: 10_003,
        fee: 532,
        paymentFee: 300,
      });
      expect(await repo.getJobPayment(saved.id)).toMatchObject({
        price: 10_003,
        fee: 532,
        paymentFee: 300,
        status: "pending",
      });
    });

    it("savePendingTopUp 已有 pending 时沿用：再提交返回同一条记录、金额与新价不被改写；不同下标是另一笔；转 void 后同槽位再提交新建一笔", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      // 同槽位再提交（金额与新价都不同）：沿用已有那笔、不改写（差异
      // 怎么处理由 #1987 决定）
      const again = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 9_999,
        amount: 9_999,
        fee: 1,
      });
      expect(again).toEqual(topUp);
      // 沿用不改写落库那笔：amount、newPrice 都原样保留（整行逐字段相等）
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      // Variation 同理：同一条 Variation 再提交沿用，不同下标是另一笔
      const { job: grabbed, assignment, topUp: variationTopUp } =
        await grabbedJobWithVariationTopUp(repo, 2);
      const sameVariation = await repo.savePendingTopUp({
        jobId: grabbed.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 777,
        fee: 41,
      });
      expect(sameVariation).toEqual(variationTopUp);
      const otherIndex = await repo.savePendingTopUp({
        jobId: grabbed.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 1,
        amount: 1_500,
        fee: 80,
      });
      expect(otherIndex.id).not.toBe(variationTopUp.id);

      // 部分唯一索引只限 pending：转 void 后同槽位能再建一笔
      expect(await repo.voidTopUp(topUp.id)).toBe(true);
      const reissued = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      expect(reissued.id).not.toBe(topUp.id);
      expect(reissued.status).toBe("pending");
      expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    });

    it("savePendingTopUp 并发两次同槽位（price_change 与 variation 各测一次）：只落一笔，两边拿到同一条记录", async () => {
      const job = await repo.saveJob(newJob(1));
      const priceChangeInput = {
        jobId: job.id,
        kind: "price_change" as const,
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      };
      // 先并发读几次预热 PG 连接池（写法同 submissionToken 的并发用例），
      // 否则后几个并发保存可能因连接还在建立而变成顺序执行。
      await Promise.all([
        repo.getJob(job.id),
        repo.getJob(job.id),
        repo.getJob(job.id),
      ]);
      const [a, b] = await Promise.all([
        repo.savePendingTopUp(priceChangeInput),
        repo.savePendingTopUp(priceChangeInput),
      ]);
      expect(b).toEqual(a);
      const priceChangeRows = await repo.getTopUpsByJobIds([job.id]);
      expect(priceChangeRows.get(job.id)).toHaveLength(1);

      // Variation 槽位同理：并发两次只落一笔
      const grabbed = await repo.saveJob(newJob(2));
      const assignment = await claimOrFail(repo, grabbed.id, "worker-2");
      const variationInput = {
        jobId: grabbed.id,
        kind: "variation" as const,
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 1_500,
        fee: 80,
      };
      const [c, d] = await Promise.all([
        repo.savePendingTopUp(variationInput),
        repo.savePendingTopUp(variationInput),
      ]);
      expect(d).toEqual(c);
      const variationRows = await repo.getTopUpsByJobIds([grabbed.id]);
      expect(variationRows.get(grabbed.id)).toHaveLength(1);
    });

    it("setTopUpPaymentIntent 只补写 intent：同值幂等、数据不动；覆盖不同 intent 或写被别的 Top-up 占用的 intent 抛 TopUpPaymentIntentConflictError；id 不存在静默不写", async () => {
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      await repo.setTopUpPaymentIntent(topUp.id, "pi_topup_1985");
      const withIntent = await repo.getTopUp(topUp.id);
      expect(withIntent).toEqual({
        ...topUp,
        paymentIntentId: "pi_topup_1985",
      });

      // 同值重复写入：幂等，整行逐字段相等（连 updatedAt 都不动）
      await repo.setTopUpPaymentIntent(topUp.id, "pi_topup_1985");
      expect(await repo.getTopUp(topUp.id)).toEqual(withIntent);

      // 覆盖本笔已有的不同 intent：抛错，数据没变
      await expect(
        repo.setTopUpPaymentIntent(topUp.id, "pi_topup_other"),
      ).rejects.toBeInstanceOf(TopUpPaymentIntentConflictError);
      expect(await repo.getTopUp(topUp.id)).toEqual(withIntent);

      // 写入被另一笔占用的 intent：抛错，两边都没动
      const { topUp: second } = await openJobWithPriceChangeTopUp(repo, 2);
      await expect(
        repo.setTopUpPaymentIntent(second.id, "pi_topup_1985"),
      ).rejects.toBeInstanceOf(TopUpPaymentIntentConflictError);
      expect(await repo.getTopUp(second.id)).toEqual(second);
      expect((await repo.getTopUp(topUp.id))?.paymentIntentId).toBe(
        "pi_topup_1985",
      );

      // id 不存在：静默不写、不抛
      await repo.setTopUpPaymentIntent("missing-top-up", "pi_topup_missing");
    });

    it("getTopUp 与 getTopUpByPaymentIntent：按 id / 按 intent 读回；没补写 intent、不存在的与形状非法的都返回 undefined", async () => {
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
      // 还没补写 intent：按 intent 查不到
      expect(
        await repo.getTopUpByPaymentIntent("pi_topup_none"),
      ).toBeUndefined();

      await repo.setTopUpPaymentIntent(topUp.id, "pi_topup_lookup");
      expect(await repo.getTopUpByPaymentIntent("pi_topup_lookup")).toEqual(
        await repo.getTopUp(topUp.id),
      );
      expect(await repo.getTopUp("missing-top-up")).toBeUndefined();
      expect(
        await repo.getTopUpByPaymentIntent("pi_topup_none"),
      ).toBeUndefined();
    });

    // #3848：webhook 的网关外退款事件只带 PaymentIntent，补发 jobRefunded
    // 时靠它把事件路由回所属 Job（同 findGatewayRefundJobId 只带退款号）
    it("findJobIdByPaymentIntent：首次付款的 PI 与 Top-up 的 PI 各自查回所属 Job；没补写 intent 与不存在的返回 undefined", async () => {
      // 首次付款：补写 intent 前查不到，补写后查回这张 Job
      const paid = await repo.saveJobAwaitingPayment(newJob(3), {
        price: 10_001,
        fee: 530,
      });
      expect(
        await repo.findJobIdByPaymentIntent("pi_first_3848"),
      ).toBeUndefined();
      await repo.setJobPaymentIntent(paid.id, "pi_first_3848");
      expect(await repo.findJobIdByPaymentIntent("pi_first_3848")).toBe(
        paid.id,
      );

      // Top-up：补写后查回它所在的 Job，不串到别的 Job
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(
        await repo.findJobIdByPaymentIntent("pi_topup_3848"),
      ).toBeUndefined();
      await repo.setTopUpPaymentIntent(topUp.id, "pi_topup_3848");
      expect(await repo.findJobIdByPaymentIntent("pi_topup_3848")).toBe(
        job.id,
      );
      expect(await repo.findJobIdByPaymentIntent("pi_topup_3848")).not.toBe(
        paid.id,
      );

      // 不存在的 intent
      expect(
        await repo.findJobIdByPaymentIntent("pi_none_3848"),
      ).toBeUndefined();
    });

    it("getTopUpsByJobIds 按 Job 分组、按创建顺序返回全部状态；别的 Job、不存在的与形状非法的 id 不进结果；空数组返回空 Map", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      // 第一笔到账（转 applied），再建第二笔 pending：同一 Job 两种状态各一笔
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      const second = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: job.price + 4_000,
        amount: 4_000,
        fee: 212,
      });
      const { topUp: variationTopUp } = await grabbedJobWithVariationTopUp(
        repo,
        2,
      );
      const other = await openJobWithPriceChangeTopUp(repo, 3);

      const grouped = await repo.getTopUpsByJobIds([
        job.id,
        variationTopUp.jobId,
        other.job.id,
        "missing-job",
        "\u0000bad",
        job.id,
      ]);
      expect([...grouped.keys()].sort()).toEqual(
        [job.id, variationTopUp.jobId, other.job.id].sort(),
      );
      expect(grouped.get(job.id)).toEqual([
        await repo.getTopUp(topUp.id),
        await repo.getTopUp(second.id),
      ]);
      expect(grouped.get(variationTopUp.jobId)).toEqual([variationTopUp]);
      expect(grouped.get(other.job.id)).toEqual([other.topUp]);

      expect((await repo.getTopUpsByJobIds([])).size).toBe(0);
    });

    it("listPendingTopUpsForInactiveJobs：一次查出来源已失效的 pending Top-up——price_change 要 Job 不再 open、variation 按所属 Assignment / Variation 状态、Job 状态不再参与——按创建顺序；其余的不进结果（#2328、#2296、#2348）", async () => {
      // Job 状态四种：open 不进结果，grabbed / cancelled / expired 都进
      //（#1101 口径：整批候选一条查询，结果集不随全表 Job 数增长）。
      async function openToStatus(
        n: number,
        status: "grabbed" | "cancelled" | "expired",
      ): Promise<{ job: Job; topUp: TopUp }> {
        const base = await openJobWithPriceChangeTopUp(repo, n);
        const current = await repo.getJob(base.job.id);
        if (current === undefined) {
          throw new Error(`job ${base.job.id} missing after transition`);
        }
        // 整体覆盖不碰坐标（写法同上面 cancelled 的用例）：读回的
        // 坐标不采信、删掉再传。
        const next: Job = { ...current, status };
        delete next.addressLat;
        delete next.addressLng;
        delete next.dropoffLat;
        delete next.dropoffLng;
        await repo.transitionOpenJobWithEntries(
          next,
          { status: "open", price: base.job.price },
          [],
        );
        return base;
      }
      // Variation 的 Job 已被 Grab：updateJob 整体覆盖但不碰坐标
      //（#1831），直接改业务状态造 cancelled / expired。
      async function grabbedToStatus(
        base: { job: Job; topUp: TopUp },
        status: "cancelled" | "expired" | "open",
      ): Promise<void> {
        const current = await repo.getJob(base.job.id);
        if (current === undefined) {
          throw new Error(`job ${base.job.id} missing after transition`);
        }
        await repo.updateJob({ ...current, status });
      }
      const grabbed = await openToStatus(1, "grabbed");
      const cancelled = await openToStatus(2, "cancelled");
      const expired = await openToStatus(3, "expired");
      const open = await openJobWithPriceChangeTopUp(repo, 4);

      // 非 pending 的不进结果：同一笔候选转入 applied / void / refunded
      const applied = await openJobWithPriceChangeTopUp(repo, 5);
      expect(
        await repo.applyTopUpPriceChange(
          applied.topUp.id,
          { status: "open", price: applied.job.price },
          topUpEntries(applied.job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      const voided = await openJobWithPriceChangeTopUp(repo, 6);
      expect(await repo.voidTopUp(voided.topUp.id)).toBe(true);
      const refunded = await openJobWithPriceChangeTopUp(repo, 7);
      expect(
        await repo.markTopUpRefunded(refunded.topUp.id, "re_contract_2328"),
      ).toBe(true);
      // Variation 的 pending Top-up（#2348）：按所属 Assignment /
      // Variation 状态判断，Job 状态不再参与。claimOrFail 造出的
      // Assignment 是 grabbed（还没签到就留下的待补付），Job 是
      // grabbed / cancelled / expired / open 都进结果
      const variationGrabbed = await grabbedJobWithVariationTopUp(repo, 8);
      const variationCancelled = await grabbedJobWithVariationTopUp(repo, 9);
      const variationExpired = await grabbedJobWithVariationTopUp(repo, 10);
      await grabbedToStatus(variationCancelled, "cancelled");
      await grabbedToStatus(variationExpired, "expired");
      // Worker 在开始前放弃、Job 回到 open 的 Variation 待补付也进结果
      //（Job 已不是 grabbed；#2340 代理验收补充）
      const variationReopened = await grabbedJobWithVariationTopUp(repo, 11);
      await grabbedToStatus(variationReopened, "open");
      // Requester 手动拒绝：Variation 不再 pending（Assignment 还是
      // checkedIn），进结果
      const variationRejected = await checkedInWithVariationTopUp(repo, 12);
      const rejected = await repo.transitionAssignment(
        {
          ...variationRejected.assignment,
          variations: variationRejected.assignment.variations.map((variation) => ({
            ...variation,
            status: "rejected",
            respondedAt: new Date("2026-01-05T10:00:00.000Z"),
          })),
        },
        preconditionOf("checkedIn", variationRejected.assignment),
      );
      expect(rejected?.status).toBe("checkedIn");
      expect(rejected?.variations[0]?.status).toBe("rejected");
      // Worker 提交凭证（超时未批的 Variation 同一次转移里改 rejected，
      // #811）：Assignment 不再 checkedIn，进结果
      const variationSubmitted = await checkedInWithVariationTopUp(repo, 13);
      const submittedAt = new Date("2026-01-05T11:40:00.000Z");
      const submitted = await repo.transitionAssignment(
        {
          ...variationSubmitted.assignment,
          status: "evidenceSubmitted",
          evidence: {
            photoRefs: ["photo-after-1", "photo-after-2"],
            note: { text: "all done", lang: "en" },
            submittedAt,
          },
          variations: variationSubmitted.assignment.variations.map(
            (variation) => ({
              ...variation,
              status: "rejected",
              respondedAt: submittedAt,
            }),
          ),
        },
        preconditionOf("checkedIn", variationSubmitted.assignment),
      );
      expect(submitted?.status).toBe("evidenceSubmitted");
      expect(submitted?.variations[0]?.status).toBe("rejected");
      // Worker 开始前放弃、Job 被别的 Worker 重新 Grab：A 的 Assignment
      // 已 withdrawn、Job 又是 grabbed，进结果——只看 A 那笔 Top-up 的
      // Assignment，不误伤重新 Grab 的 B
      const variationRegrabbed = await checkedInWithVariationTopUp(repo, 14);
      const withdrawn = await repo.transitionAssignment(
        {
          ...variationRegrabbed.assignment,
          status: "withdrawn",
          abandonedAt: new Date("2026-01-05T09:30:00.000Z"),
        },
        preconditionOf("checkedIn", variationRegrabbed.assignment),
      );
      expect(withdrawn?.status).toBe("withdrawn");
      await grabbedToStatus(variationRegrabbed, "open");
      const regrabbed = await claimOrFail(
        repo,
        variationRegrabbed.job.id,
        "worker-14b",
      );
      expect(regrabbed.status).toBe("grabbed");
      // 反例：checkedIn 且 Variation 仍 pending——不进结果（Job 还
      // grabbed 时仍可能到账生效，#2296）
      const variationPending = await checkedInWithVariationTopUp(repo, 15);
      // 按 variation_index 取那一条 Variation，不是取最后一条（-> -1）
      //（#2348 review）：下标 0 被拒后又追加了下标 1、仍 pending 的新
      // Variation。把下标 0 改 rejected、追加下标 1 的 pending。
      async function rejectFirstThenProposeAnother(base: {
        assignment: Assignment;
      }): Promise<Assignment> {
        const next: Assignment = {
          ...base.assignment,
          variations: [
            ...base.assignment.variations.map((variation) => ({
              ...variation,
              status: "rejected" as const,
              respondedAt: new Date("2026-01-05T10:00:00.000Z"),
            })),
            {
              amount: 900,
              status: "pending",
              note: { text: "Another room", lang: "en" },
              proposedAt: new Date("2026-01-05T10:30:00.000Z"),
            },
          ],
        };
        const stored = await repo.transitionAssignment(
          next,
          preconditionOf("checkedIn", base.assignment),
        );
        expect(stored?.status).toBe("checkedIn");
        expect(stored?.variations.map((v) => v.status)).toEqual([
          "rejected",
          "pending",
        ]);
        return next;
      }
      // Top-up 指向下标 0（已 rejected）：进结果——取最后一条会看到
      // pending、漏掉它
      const variationEarlierRejected = await checkedInWithVariationTopUp(
        repo,
        16,
      );
      await rejectFirstThenProposeAnother(variationEarlierRejected);
      // 反例：Top-up 指向下标 1（pending），下标 0 是 rejected——不进
      // 结果。下标 0 那笔先作废，再给下标 1 记一笔 pending
      const variationLaterPending = await checkedInWithVariationTopUp(
        repo,
        17,
      );
      await rejectFirstThenProposeAnother(variationLaterPending);
      expect(await repo.voidTopUp(variationLaterPending.topUp.id)).toBe(true);
      const laterPendingTopUp = await repo.savePendingTopUp({
        jobId: variationLaterPending.job.id,
        kind: "variation",
        assignmentId: variationLaterPending.assignment.id,
        variationIndex: 1,
        amount: 900,
        fee: 48,
      });

      const pending = await repo.listPendingTopUpsForInactiveJobs();
      // 按创建顺序排（saveJob 的编号即顺序）
      expect(pending.map((topUp) => topUp.id)).toEqual([
        grabbed.topUp.id,
        cancelled.topUp.id,
        expired.topUp.id,
        variationGrabbed.topUp.id,
        variationCancelled.topUp.id,
        variationExpired.topUp.id,
        variationReopened.topUp.id,
        variationRejected.topUp.id,
        variationSubmitted.topUp.id,
        variationRegrabbed.topUp.id,
        variationEarlierRejected.topUp.id,
      ]);
      expect(await repo.getTopUp(grabbed.topUp.id)).toEqual(pending[0]);
      // 沿用别的用例的写法：先 await 拿回 Top-up 再取 status
      //（await x?.status 会先在 Promise 上取 .status、恒为 undefined）
      expect((await repo.getTopUp(open.topUp.id))?.status).toBe("pending");
      // 反例的待补付原样留在 pending，Assignment 还是 checkedIn、
      // Variation 还是 pending
      expect((await repo.getTopUp(variationPending.topUp.id))?.status).toBe(
        "pending",
      );
      const pendingAssignment = await repo.getAssignment(
        variationPending.assignment.id,
      );
      expect(pendingAssignment?.status).toBe("checkedIn");
      expect(pendingAssignment?.variations[0]?.status).toBe("pending");
      // 指向下标 1（pending）的那笔也原样留在 pending
      expect((await repo.getTopUp(laterPendingTopUp.id))?.status).toBe(
        "pending",
      );
    });

    it("voidTopUp：pending 与 applied 都能转 void；void 是终态、再转返回 false 且数据不变；id 不存在返回 false", async () => {
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(await repo.voidTopUp(topUp.id)).toBe(true);
      const voided = await repo.getTopUp(topUp.id);
      // 状态转移写业务状态：updatedAt 随之更新（对比 intent 补写不动它）
      expect(voided).toEqual({
        ...topUp,
        status: "void",
        updatedAt: expect.any(Date),
      });

      // 已是 void（终态）：再转返回 false，数据不动
      expect(await repo.voidTopUp(topUp.id)).toBe(false);
      expect(await repo.getTopUp(topUp.id)).toEqual(voided);

      // applied 也能转 void（到账后作废，退款由调用方接手，#1987）
      const { job, topUp: applied } = await openJobWithPriceChangeTopUp(
        repo,
        2,
      );
      expect(
        await repo.applyTopUpPriceChange(
          applied.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      expect(await repo.voidTopUp(applied.id)).toBe(true);
      expect((await repo.getTopUp(applied.id))?.status).toBe("void");

      // void → refunded（#2038）之后：voidTopUp 仍返回 false、整行不动；
      // 同槽位再提交新建一笔 pending——refund 那笔不会被「按 Job 找
      // pending」当成 pending 沿用
      const { job: voidedJob, topUp: voidThenRefund } =
        await openJobWithPriceChangeTopUp(repo, 3);
      expect(await repo.voidTopUp(voidThenRefund.id)).toBe(true);
      expect(
        await repo.markTopUpRefunded(voidThenRefund.id, "re_topup_vr"),
      ).toBe(true);
      const refundedRow = await repo.getTopUp(voidThenRefund.id);
      expect(refundedRow).toEqual({
        ...voidThenRefund,
        status: "refunded",
        refundReference: "re_topup_vr",
        updatedAt: expect.any(Date),
      });
      expect(await repo.voidTopUp(voidThenRefund.id)).toBe(false);
      expect(await repo.getTopUp(voidThenRefund.id)).toEqual(refundedRow);
      const reissued = await repo.savePendingTopUp({
        jobId: voidedJob.id,
        kind: "price_change",
        newPrice: voidedJob.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      expect(reissued.id).not.toBe(voidThenRefund.id);
      expect((await repo.getTopUp(reissued.id))?.status).toBe("pending");

      expect(await repo.voidTopUp("missing-top-up")).toBe(false);
    });

    it("voidPendingTopUp：只认 pending——applied / void / refunded、不存在或形状非法的 id 都返回 false 且数据不变（#2326）", async () => {
      // pending → void：唯一转得动的源状态
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(await repo.voidPendingTopUp(topUp.id)).toBe(true);
      const voided = await repo.getTopUp(topUp.id);
      expect(voided).toEqual({
        ...topUp,
        status: "void",
        updatedAt: expect.any(Date),
      });

      // applied 不转（#2326 要堵的竞态：作废撞上已生效的补付），整行不动
      const { job, topUp: applied } = await openJobWithPriceChangeTopUp(
        repo,
        2,
      );
      expect(
        await repo.applyTopUpPriceChange(
          applied.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      expect(await repo.voidPendingTopUp(applied.id)).toBe(false);
      expect(await repo.getTopUp(applied.id)).toEqual({
        ...applied,
        status: "applied",
        updatedAt: APPLIED_AT,
        appliedAt: APPLIED_AT,
      });

      // void 是终态：voidPendingTopUp 也不再转
      expect(await repo.voidPendingTopUp(topUp.id)).toBe(false);
      expect(await repo.getTopUp(topUp.id)).toEqual(voided);

      // void → refunded（#2038）之后：voidPendingTopUp 同样返回 false
      expect(await repo.markTopUpRefunded(topUp.id, "re_topup_vp")).toBe(true);
      const refundedRow = await repo.getTopUp(topUp.id);
      expect(refundedRow).toMatchObject({ status: "refunded" });
      expect(await repo.voidPendingTopUp(topUp.id)).toBe(false);
      expect(await repo.getTopUp(topUp.id)).toEqual(refundedRow);

      // 不存在与形状非法的 id：都不写数据
      expect(await repo.voidPendingTopUp("missing-top-up")).toBe(false);
      expect(await repo.voidPendingTopUp("\u0000bad")).toBe(false);
    });

    it("markTopUpRefunded：pending、applied 与 void 都能转 refunded 并写退款凭据；已 refunded 的或 id 不存在返回 false 且数据不变", async () => {
      // pending 直接转 refunded（钱到账前作废不了、gateway 已扣的路径）
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      expect(await repo.markTopUpRefunded(topUp.id, "re_topup_1")).toBe(true);
      const refunded = await repo.getTopUp(topUp.id);
      expect(refunded).toEqual({
        ...topUp,
        status: "refunded",
        refundReference: "re_topup_1",
        updatedAt: expect.any(Date),
      });

      // 已是 refunded（终态）：再转 false，凭据不被覆盖
      expect(await repo.markTopUpRefunded(topUp.id, "re_topup_again")).toBe(
        false,
      );
      expect(await repo.getTopUp(topUp.id)).toEqual(refunded);

      // refunded 也是 voidTopUp 够不着的终态：返回 false
      expect(await repo.voidTopUp(topUp.id)).toBe(false);

      // void 也能转 refunded（#2038，ADR 0018「到账不能生效就退回」：
      // 已作废的补付事后才到账，由 #1987 退回）：写 refundReference
      const { topUp: voidedSource } = await openJobWithPriceChangeTopUp(
        repo,
        2,
      );
      expect(await repo.voidTopUp(voidedSource.id)).toBe(true);
      expect(
        await repo.markTopUpRefunded(voidedSource.id, "re_topup_void"),
      ).toBe(true);
      const voidedRefunded = await repo.getTopUp(voidedSource.id);
      expect(voidedRefunded).toEqual({
        ...voidedSource,
        status: "refunded",
        refundReference: "re_topup_void",
        updatedAt: expect.any(Date),
      });

      // 已是 refunded（从 void 转来的）：再转 false，整行不变
      expect(
        await repo.markTopUpRefunded(voidedSource.id, "re_topup_void_again"),
      ).toBe(false);
      expect(await repo.getTopUp(voidedSource.id)).toEqual(voidedRefunded);

      // applied 转 refunded（到账生效后又作废退回，#1987 的路径）
      const { job, topUp: applied } = await openJobWithPriceChangeTopUp(
        repo,
        3,
      );
      expect(
        await repo.applyTopUpPriceChange(
          applied.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      expect(await repo.markTopUpRefunded(applied.id, "re_topup_2")).toBe(
        true,
      );
      expect(await repo.getTopUp(applied.id)).toMatchObject({
        status: "refunded",
        refundReference: "re_topup_2",
      });

      // Variation Top-up 同一个状态机
      const { topUp: variationTopUp } = await grabbedJobWithVariationTopUp(
        repo,
        4,
      );
      expect(
        await repo.markTopUpRefunded(variationTopUp.id, "re_topup_3"),
      ).toBe(true);
      expect(await repo.getTopUp(variationTopUp.id)).toMatchObject({
        status: "refunded",
        refundReference: "re_topup_3",
      });

      expect(await repo.markTopUpRefunded("missing-top-up", "re_x")).toBe(
        false,
      );
    });

    /** 把一笔 pending 的 Price Change Top-up 生效（用例里「生效过的补付」的前置）。 */
    async function appliedPriceChangeTopUp(repo: Repository, n: number) {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, n);
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
      return { job, topUp };
    }

    /** 取出一笔补付；不存在直接让用例失败，返回值的类型才是 TopUp。 */
    async function existingTopUp(repo: Repository, id: string): Promise<TopUp> {
      const topUp = await repo.getTopUp(id);
      if (topUp === undefined) {
        throw new Error(`getTopUp(${id}) 意外返回 undefined`);
      }
      return topUp;
    }

    // 撤回 refunded（#3952，#3951 审核后续）：退款先成功、把生效过的补付标
    // 成 refunded，之后这笔退款在网关转成 failed / canceled——钱实际没退
    // 回去，补付要能回到 applied，之后的 Abandonment 才会为它写退款分录
    // （abandonmentVariationRefundEntries 只认 applied）。只认生效过的
    // refunded（applied_at 非空）：从没生效过的那些（pending / void 直接转
    // 来的）钱没进过账，撤回会让它被当成已生效的补付再退一次。
    it("revertTopUpRefund：生效过的 refunded 撤回成 applied——退款凭据的键消失、appliedAt 不变、updatedAt 刷新；再撤回返回 false 且整行不变（#3952）", async () => {
      const { topUp } = await appliedPriceChangeTopUp(repo, 10);
      const applied = await existingTopUp(repo, topUp.id);
      expect(applied).toMatchObject({
        status: "applied",
        appliedAt: APPLIED_AT,
      });
      expect(await repo.markTopUpRefunded(topUp.id, "re_revert_1")).toBe(true);
      const refunded = await existingTopUp(repo, topUp.id);
      expect(refunded).toMatchObject({
        status: "refunded",
        refundReference: "re_revert_1",
        appliedAt: APPLIED_AT,
      });

      expect(await repo.revertTopUpRefund(topUp.id)).toBe(true);

      const reverted = await existingTopUp(repo, topUp.id);
      // 和生效那一刻逐字段相等，只有 updated_at 换成撤回的时间：退款凭据
      // 是不带这个键（不是值为 undefined 的键），生效时间原样
      expect(reverted).toEqual({ ...applied, updatedAt: expect.any(Date) });
      expect(reverted).not.toHaveProperty("refundReference");
      expect(reverted.appliedAt).toEqual(APPLIED_AT);
      expect(reverted.updatedAt.getTime()).toBeGreaterThan(
        applied.updatedAt.getTime(),
      );
      expect(reverted.updatedAt.getTime()).toBeGreaterThanOrEqual(
        refunded.updatedAt.getTime(),
      );

      // 已回到 applied：再撤回返回 false，整行不变
      expect(await repo.revertTopUpRefund(topUp.id)).toBe(false);
      expect(await repo.getTopUp(topUp.id)).toEqual(reverted);
    });

    it("revertTopUpRefund：生效之后才作废、再退回的补付（applied → void → refunded）同样撤回成 applied；Variation Top-up 是同一个状态机（#3952）", async () => {
      // applied → void → refunded：作废不清 applied_at，它仍是生效过的补付
      const { topUp: voidedApplied } = await appliedPriceChangeTopUp(
        repo,
        11,
      );
      expect(await repo.voidTopUp(voidedApplied.id)).toBe(true);
      expect(
        await repo.markTopUpRefunded(voidedApplied.id, "re_revert_void"),
      ).toBe(true);

      expect(await repo.revertTopUpRefund(voidedApplied.id)).toBe(true);

      expect(await repo.getTopUp(voidedApplied.id)).toMatchObject({
        status: "applied",
        appliedAt: APPLIED_AT,
      });
      expect(await repo.getTopUp(voidedApplied.id)).not.toHaveProperty(
        "refundReference",
      );

      // Variation Top-up 同一个状态机
      const { job, assignment, topUp } = await grabbedJobWithVariationTopUp(
        repo,
        12,
      );
      const pending = await withPendingVariation(repo, { assignment });
      expect(
        await repo.applyVariationTopUp(
          topUp.id,
          approvedVariationOf(pending, APPLIED_AT),
          preconditionOf("grabbed", pending),
          topUpEntries(job.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeDefined();
      expect(
        await repo.markTopUpRefunded(topUp.id, "re_revert_variation"),
      ).toBe(true);

      expect(await repo.revertTopUpRefund(topUp.id)).toBe(true);

      expect(await repo.getTopUp(topUp.id)).toMatchObject({
        status: "applied",
        appliedAt: APPLIED_AT,
      });
      expect(await repo.getTopUp(topUp.id)).not.toHaveProperty(
        "refundReference",
      );
    });

    /**
     * 不该被撤回的几种补付：各造一笔，返回它的 id。前三种不是 refunded；
     * 后两种是 refunded 但从没生效过（applied_at 为空）——钱没进过账，
     * 撤回会让它被当成已生效的补付，之后的 Abandonment 多退一次。
     */
    const notRevertible = [
      {
        name: "applied（没标过）",
        status: "applied",
        neverEffective: false,
        build: async () => (await appliedPriceChangeTopUp(repo, 20)).topUp.id,
      },
      {
        name: "pending（还没付款）",
        status: "pending",
        neverEffective: false,
        build: async () => (await openJobWithPriceChangeTopUp(repo, 21)).topUp.id,
      },
      {
        name: "void（生效前作废）",
        status: "void",
        neverEffective: false,
        build: async () => {
          const { topUp } = await openJobWithPriceChangeTopUp(repo, 22);
          expect(await repo.voidTopUp(topUp.id)).toBe(true);
          return topUp.id;
        },
      },
      {
        name: "没生效过的 refunded（pending 直接转）",
        status: "refunded",
        neverEffective: true,
        build: async () => {
          const { topUp } = await openJobWithPriceChangeTopUp(repo, 23);
          expect(await repo.markTopUpRefunded(topUp.id, "re_never_1")).toBe(
            true,
          );
          return topUp.id;
        },
      },
      {
        name: "没生效过的 refunded（生效前作废的 void 转的）",
        status: "refunded",
        neverEffective: true,
        build: async () => {
          const { topUp } = await openJobWithPriceChangeTopUp(repo, 24);
          expect(await repo.voidTopUp(topUp.id)).toBe(true);
          expect(await repo.markTopUpRefunded(topUp.id, "re_never_2")).toBe(
            true,
          );
          return topUp.id;
        },
      },
    ] as const;

    it.each(notRevertible)(
      "revertTopUpRefund：$name 返回 false、整行不变（#3952）",
      async ({ build, status, neverEffective }) => {
        const id = await build();
        const before = await repo.getTopUp(id);
        // 夹具自查：状态如名字所说；没生效过的确实没有 appliedAt 这个键
        expect(before).toMatchObject({ status });
        if (neverEffective) {
          expect(before).not.toHaveProperty("appliedAt");
        }

        expect(await repo.revertTopUpRefund(id)).toBe(false);

        expect(await repo.getTopUp(id)).toEqual(before);
      },
    );

    it("revertTopUpRefund：id 不存在返回 false（#3952）", async () => {
      expect(await repo.revertTopUpRefund("missing-top-up")).toBe(false);
    });

    // 「id 不存在」之外的另一种情况（验收标准 2）：形状非法的 id 过不了
    // isPlausibleId，按不存在处理、不抛错。先造一笔真的、可撤回的
    // refunded 补付，非法 id 以它的 id 为前缀拼出来，断言它原样不动。
    it.each([
      { label: "含 /", make: (id: string) => `${id}/x` },
      { label: "含 NUL 控制字符", make: (id: string) => `${id}\u0000` },
      { label: "含换行控制字符", make: (id: string) => `${id}\n` },
      {
        label: "超过 128 个字符",
        make: (id: string) => id + "a".repeat(129 - id.length),
      },
    ])(
      "revertTopUpRefund：id 形状非法（$label）返回 false，生效过的 refunded 补付不变（#3952）",
      async ({ make }) => {
        const { topUp } = await appliedPriceChangeTopUp(repo, 10);
        expect(await repo.markTopUpRefunded(topUp.id, "re_bad_id")).toBe(true);
        const before = await existingTopUp(repo, topUp.id);
        expect(before).toMatchObject({
          status: "refunded",
          refundReference: "re_bad_id",
        });
        const badId = make(topUp.id);
        expect(isPlausibleId(badId)).toBe(false);

        expect(await repo.revertTopUpRefund(badId)).toBe(false);

        expect(await repo.getTopUp(topUp.id)).toEqual(before);
      },
    );

    it("同一笔生效过的 refunded 补付并发两次 revertTopUpRefund：恰好一次撤回，之后是 applied、没有退款凭据（#3952）", async () => {
      const { topUp } = await appliedPriceChangeTopUp(repo, 13);
      expect(await repo.markTopUpRefunded(topUp.id, "re_revert_race")).toBe(
        true,
      );

      const results = await Promise.all([
        repo.revertTopUpRefund(topUp.id),
        repo.revertTopUpRefund(topUp.id),
      ]);

      // 恰好一次成功（写法同 settleJobPayment 的并发用例）
      expect(results.filter((r) => r === true)).toHaveLength(1);
      expect(results.filter((r) => r === false)).toHaveLength(1);
      expect(await repo.getTopUp(topUp.id)).toMatchObject({
        status: "applied",
        appliedAt: APPLIED_AT,
      });
      expect(await repo.getTopUp(topUp.id)).not.toHaveProperty(
        "refundReference",
      );
    });

    it("applyTopUpPriceChange 成功：Job 改成 newPrice、两笔分录落账、Top-up 转 applied，三件事一起落；重复生效返回 undefined 且不再记账", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      const entries = topUpEntries(job.id);
      const updated = await repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        entries,
        APPLIED_AT,
      );
      expect(updated?.status).toBe("open");
      expect(updated?.price).toBe(job.price + 2_000);
      expect(await repo.getJob(job.id)).toEqual(updated);
      // updated_at 与 applied_at 写的都是传入的 appliedAt（#2087 review、
      // #3779），不再是宿主机时间
      expect(await repo.getTopUp(topUp.id)).toEqual({
        ...topUp,
        status: "applied",
        updatedAt: APPLIED_AT,
        appliedAt: APPLIED_AT,
      });
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);

      // 重复生效（webhook 重投）：Top-up 已不是 pending，返回 undefined、
      // 不再改价、不再记账
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price + 2_000 },
          entries,
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect((await repo.getJob(job.id))?.price).toBe(job.price + 2_000);
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    // #2087 review：生效时间写调用方传的 appliedAt（不用宿主机时间），
    // getJobFundingSources 的 top_up 来源拿它当 effectiveAt。退款派发按
    // 「effectiveAt <= 分录 at」筛每条分录的来源，两边必须是同一个时钟，
    // 两个读数都要能和传入值精确比对。#3779 起生效时间另存一列
    // applied_at（updated_at 之后还会被改），它也要等于传入值。
    it("applyTopUpPriceChange 写入的生效时间：getTopUp 的 updatedAt、appliedAt 与 getJobFundingSources 的 effectiveAt 都等于传入的 appliedAt", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      const appliedAt = new Date("2026-01-03T09:15:00.000Z");
      // 资金来源只认落了 PI 的 Top-up，先补上
      await repo.setTopUpPaymentIntent(topUp.id, "pi_applied_at_check");
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          [],
          appliedAt,
        ),
      ).toBeDefined();
      expect(await repo.getTopUp(topUp.id)).toMatchObject({
        status: "applied",
        updatedAt: appliedAt,
        appliedAt,
      });
      const sources = (await repo.getJobFundingSources([job.id])).get(job.id);
      expect(sources).toHaveLength(1);
      expect(sources![0]).toMatchObject({
        kind: "top_up",
        topUpId: topUp.id,
        effectiveAt: appliedAt,
      });
    });

    // #3779：appliedAt 和另两枚时间戳一样，写入与读回都是副本。它现在
    // 决定资金来源的排序与「effectiveAt <= 分录 at」，调用方改手里那份
    // Date 不能把存储里的生效时间带偏。
    it("Top-up 的 appliedAt 写入与读回都是副本：改传入的 Date、改读回的对象都不影响存储与 getJobFundingSources 的 effectiveAt（#3779）", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 3);
      await repo.setTopUpPaymentIntent(topUp.id, "pi_applied_at_copy");
      const appliedAt = new Date("2026-01-03T09:20:00.000Z");
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          [],
          appliedAt,
        ),
      ).toBeDefined();
      // 传入的 Date 在调用之后被调用方改掉
      appliedAt.setUTCFullYear(1999);
      expect(await repo.getTopUp(topUp.id)).toMatchObject({
        status: "applied",
        updatedAt: new Date("2026-01-03T09:20:00.000Z"),
        appliedAt: new Date("2026-01-03T09:20:00.000Z"),
      });

      // 读回的对象（含它的 Date）被调用方改掉
      const read = (await repo.getTopUp(topUp.id))!;
      read.appliedAt!.setUTCFullYear(1999);
      read.updatedAt.setUTCFullYear(1999);
      read.status = "void";
      const expectedAt = new Date("2026-01-03T09:20:00.000Z");
      expect(await repo.getTopUp(topUp.id)).toMatchObject({
        status: "applied",
        updatedAt: expectedAt,
        appliedAt: expectedAt,
      });
      expect((await repo.getJobFundingSources([job.id])).get(job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: topUp.id,
          effectiveAt: expectedAt,
        }),
      ]);
    });

    it("applyTopUpPriceChange 条件不符：价格不符、Job 不是 open、Top-up 已 void、kind 是 variation 都返回 undefined，价格、账本、Top-up 都不变", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      const entries = topUpEntries(job.id);

      // 期望 price 不符（并发改价后的形态）：什么都不写
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price + 1 },
          entries,
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(job.id)).toEqual(job);
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      // Job 已被 Grab（不是 open）：什么都不写
      await claimOrFail(repo, job.id, "worker-1");
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          entries,
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      expect((await repo.getJob(job.id))?.price).toBe(job.price);
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);

      // Top-up 已 void（Job 仍是本来的状态）：什么都不写
      const { job: openJob, topUp: voidedTopUp } =
        await openJobWithPriceChangeTopUp(repo, 2);
      expect(await repo.voidTopUp(voidedTopUp.id)).toBe(true);
      const afterVoid = await repo.getTopUp(voidedTopUp.id);
      expect(
        await repo.applyTopUpPriceChange(
          voidedTopUp.id,
          { status: "open", price: openJob.price },
          topUpEntries(openJob.id),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(openJob.id)).toEqual(openJob);
      expect(await repo.getTopUp(voidedTopUp.id)).toEqual(afterVoid);

      // kind 是 variation：不走改价（它的生效在 #1989 的单事务方法里）
      const { job: grabbed, topUp: variationTopUp } =
        await grabbedJobWithVariationTopUp(repo, 3);
      expect(
        await repo.applyTopUpPriceChange(
          variationTopUp.id,
          { status: "open", price: grabbed.price },
          topUpEntries(grabbed.id),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(grabbed.id)).toMatchObject({
        price: grabbed.price,
      });

      expect(await repo.listLedgerEntries()).toEqual([]);
    });

    it("applyTopUpPriceChange 期望价加实收差额不等于 newPrice（补付期间降过价，拿降后的当前价来生效）：返回 undefined，价格、账本、Top-up 都不变", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      // 差额 2_000 是按 job.price → job.price + 2_000 收的；假设 Requester
      // 期间把价降了 1_000，调用方拿降后的价当期望价：Job 的 status 与
      // price 在这里都对得上（下面用一张价格本就是降后价的 Job 造出来）
      const lowered = await repo.saveJob({
        ...newJob(5),
        price: job.price - 1_000,
      });
      const stale = await repo.savePendingTopUp({
        jobId: lowered.id,
        kind: "price_change",
        newPrice: job.price + 2_000,
        amount: 2_000,
        fee: 106,
      });
      expect(
        await repo.applyTopUpPriceChange(
          stale.id,
          { status: "open", price: lowered.price },
          topUpEntries(lowered.id),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(lowered.id)).toEqual(lowered);
      expect(await repo.getTopUp(stale.id)).toEqual(stale);
      expect(await repo.listLedgerEntries()).toEqual([]);
      // 期望价与 Top-up 自洽、但 Job 实际价格已变（期间被别处改过价）：
      // 改价的 price 条件挡住，同样什么都不写
      const moved = await repo.saveJob({ ...newJob(6), price: 9_999 });
      const consistent = await repo.savePendingTopUp({
        jobId: moved.id,
        kind: "price_change",
        newPrice: 12_000,
        amount: 2_000,
        fee: 106,
      });
      expect(
        await repo.applyTopUpPriceChange(
          consistent.id,
          { status: "open", price: 10_000 },
          topUpEntries(moved.id),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getJob(moved.id)).toEqual(moved);
      expect(await repo.getTopUp(consistent.id)).toEqual(consistent);
      expect(await repo.listLedgerEntries()).toEqual([]);

      // 对照：一致的那笔照常生效
      expect(
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          topUpEntries(job.id),
          APPLIED_AT,
        ),
      ).toBeDefined();
    });

    it("setTopUpPaymentIntent 形状非法（含 NUL）：Top-up id 不写不抛；intent 抛错不写", async () => {
      const { topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      await expect(
        repo.setTopUpPaymentIntent("bad\u0000id", "pi_ok"),
      ).resolves.toBeUndefined();
      await expect(
        repo.setTopUpPaymentIntent(topUp.id, "pi_\u0000bad"),
      ).rejects.toThrow(/invalid payment intent id/);
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
      expect(await repo.getTopUpByPaymentIntent("pi_ok")).toBeUndefined();
    });

    it("同一笔 Top-up 并发两次 applyTopUpPriceChange：恰好一次生效，价格改一次、账本只记一轮、Top-up 只转一次 applied", async () => {
      const { job, topUp } = await openJobWithPriceChangeTopUp(repo, 1);
      const entries = topUpEntries(job.id);
      const results = await Promise.all([
        repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          entries,
          APPLIED_AT,
        ),
        repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          entries,
          APPLIED_AT,
        ),
      ]);
      // 恰好一次成功（写法同 settleJobPayment 的并发用例）
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r === undefined)).toHaveLength(1);
      expect((await repo.getJob(job.id))?.price).toBe(job.price + 2_000);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    // 同 getRating 的口径（#325）：五类恶意输入的 id 都按「不存在」处理、
    // 不抛错——含 NUL 的串直接进 PG 会抛 invalid byte sequence。id 来自
    // webhook metadata（不可信输入），读路径与写路径都要挡。
    it.each(allMaliciousStrings)(
      "非法形状的 id（$label）：Top-up 的读与写都按不存在处理，不抛错",
      async ({ value }) => {
        expect(await repo.getTopUp(value)).toBeUndefined();
        expect(await repo.getTopUpByPaymentIntent(value)).toBeUndefined();
        // PaymentIntent 来自 webhook（不可信输入，#3848）：同口径
        expect(await repo.findJobIdByPaymentIntent(value)).toBeUndefined();
        expect(await repo.voidTopUp(value)).toBe(false);
        expect(await repo.markTopUpRefunded(value, "re_topup_x")).toBe(false);
        // 撤回 refunded 同口径（#3952）
        expect(await repo.revertTopUpRefund(value)).toBe(false);
        expect(
          await repo.applyTopUpPriceChange(
            value,
            { status: "open", price: 10_001 },
            [],
            APPLIED_AT,
          ),
        ).toBeUndefined();
        // Variation Top-up 的生效同口径（#2184）：脏 id 不写、不抛错。
        // 造一笔真的 pending，脏 id 调用后它要原样留在存储里
        const { job, assignment, topUp } = await grabbedJobWithVariationTopUp(
          repo,
          9,
        );
        const pending = await withPendingVariation(repo, { assignment });
        expect(
          await repo.applyVariationTopUp(
            value,
            approvedVariationOf(pending, APPLIED_AT),
            preconditionOf("grabbed", pending),
            topUpEntries(job.id, 1_500, 80),
            APPLIED_AT,
          ),
        ).toBeUndefined();
        expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
        expect(await repo.getAssignment(assignment.id)).toEqual(pending);
        // 资金来源查询同口径（#2043）：脏 id 按查无处理，返回空 Map
        expect(await repo.getJobFundingSources([value])).toEqual(new Map());
        expect(await repo.listLedgerEntries()).toEqual([]);
      },
    );

    // Variation Top-up 的到账生效（#2184，ADR 0018「到账再生效」）：批准
    // 最新一条 Variation、记账、Top-up 转 applied 三件事在一个原子写入里。
    // 本票只做存储层；confirmTopUp 的 Variation 分支由 #1989 的下一张子票接。
    it("applyVariationTopUp 成功：返回批准后的 Assignment、两笔分录落账、Top-up 转 applied 且 updatedAt 等于传入的 appliedAt，Job 价格不变；重复生效返回 undefined、不再记账", async () => {
      const { job, assignment, topUp } = await grabbedJobWithVariationTopUp(
        repo,
        2,
      );
      const pending = await withPendingVariation(repo, { assignment });
      const approved = approvedVariationOf(pending, APPLIED_AT);
      const entries = topUpEntries(job.id, 1_500, 80);
      const updated = await repo.applyVariationTopUp(
        topUp.id,
        approved,
        preconditionOf("grabbed", pending),
        entries,
        APPLIED_AT,
      );
      expect(updated).toEqual(approved);
      expect(await repo.getAssignment(assignment.id)).toEqual(approved);
      // Top-up 转 applied，updatedAt 与 appliedAt 都写传入的 appliedAt（同
      // applyTopUpPriceChange：getJobFundingSources 拿 appliedAt 当 effectiveAt）
      expect(await repo.getTopUp(topUp.id)).toEqual({
        ...topUp,
        status: "applied",
        updatedAt: APPLIED_AT,
        appliedAt: APPLIED_AT,
      });
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);
      // Variation 不改 Job 价格：差额在 Acceptance 计入 Worker 应付
      //（ADR 0004 / 0018），Job 还停在 grabbed 的原价
      expect(await repo.getJob(job.id)).toEqual({ ...job, status: "grabbed" });

      // 重复生效（webhook 重投）：Top-up 已不是 pending，返回 undefined、
      // 不重复记账、Assignment 不被再覆盖
      const afterAssignment = await repo.getAssignment(assignment.id);
      expect(
        await repo.applyVariationTopUp(
          topUp.id,
          approvedVariationOf(afterAssignment!, APPLIED_AT),
          preconditionOf("grabbed", afterAssignment!),
          entries,
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getAssignment(assignment.id)).toEqual(afterAssignment);
      expect(await repo.getTopUp(topUp.id)).toEqual({
        ...topUp,
        status: "applied",
        updatedAt: APPLIED_AT,
        appliedAt: APPLIED_AT,
      });
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // 生效后让出待补付槽位（#2205 代理验收补充，同上面转 void 的口径）：
      // 部分唯一索引只限 pending，同槽位再提交新建一笔，不沿用已 applied
      // 的那笔——fake 漏掉让出槽位时会把 applied 的旧记录原样返回
      const again = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 1_500,
        fee: 80,
      });
      expect(again.id).not.toBe(topUp.id);
      expect(again.status).toBe("pending");
    });

    // #2205 代理验收补充：webhook 并发重投两次，恰好一次生效、只记一轮账
    it("同一笔 Variation Top-up 并发两次 applyVariationTopUp：恰好一次生效，账本只记一轮、Top-up 只转一次 applied", async () => {
      const { job, assignment, topUp } = await grabbedJobWithVariationTopUp(
        repo,
        13,
      );
      const pending = await withPendingVariation(repo, { assignment });
      const approved = approvedVariationOf(pending, APPLIED_AT);
      const entries = topUpEntries(job.id, 1_500, 80);
      const results = await Promise.all([
        repo.applyVariationTopUp(
          topUp.id,
          approved,
          preconditionOf("grabbed", pending),
          entries,
          APPLIED_AT,
        ),
        repo.applyVariationTopUp(
          topUp.id,
          approved,
          preconditionOf("grabbed", pending),
          entries,
          APPLIED_AT,
        ),
      ]);
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r === undefined)).toHaveLength(1);
      expect(await repo.getAssignment(assignment.id)).toEqual(approved);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    // #2205 代理验收补充：Variation 0 被拒后它的 Top-up 没被作废，
    // Worker 又提了 Variation 1；Variation 0 那笔的到账晚到时不能拿它批准
    // Variation 1（金额与归属都对不上）。整体不写、返回 undefined。
    it("applyVariationTopUp 的 Top-up 对应的不是当前待批准的那条 Variation：返回 undefined，Top-up、Assignment、账本都不变", async () => {
      const { job, assignment, topUp } = await grabbedJobWithVariationTopUp(
        repo,
        12,
      );
      expect(topUp).toMatchObject({ kind: "variation", variationIndex: 0 });
      const twoVariations: Assignment = {
        ...assignment,
        variations: [
          {
            amount: 1_500,
            status: "rejected",
            note: { text: "Extra room", lang: "en" },
            proposedAt: new Date("2026-01-02T10:00:00.000Z"),
          },
          {
            amount: 1_500,
            status: "pending",
            note: { text: "Another room", lang: "en" },
            proposedAt: new Date("2026-01-02T11:00:00.000Z"),
          },
        ],
      };
      expect(
        await repo.transitionAssignment(
          twoVariations,
          preconditionOf("grabbed", assignment),
        ),
      ).toEqual(twoVariations);
      const stored = (await repo.getAssignment(assignment.id))!;

      expect(
        await repo.applyVariationTopUp(
          topUp.id,
          approvedVariationOf(stored, APPLIED_AT),
          preconditionOf("grabbed", stored),
          topUpEntries(job.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
      expect(await repo.getAssignment(assignment.id)).toEqual(stored);
      expect(await repo.listLedgerEntries()).toEqual([]);
    });

    it("applyVariationTopUp 前提不符：Top-up 已 applied / void / refunded、kind 是 price_change、Assignment 不满足 expected、挂在别的 Assignment 上、id 不存在，都返回 undefined，Top-up、Assignment、账本一样都不变", async () => {
      // 已 applied：再调一次（webhook 重投的另一形态）
      const {
        job: j1,
        assignment: a1,
        topUp: t1,
      } = await grabbedJobWithVariationTopUp(repo, 1);
      const pending1 = await withPendingVariation(repo, { assignment: a1 });
      const approved1 = approvedVariationOf(pending1, APPLIED_AT);
      expect(
        await repo.applyVariationTopUp(
          t1.id,
          approved1,
          preconditionOf("grabbed", pending1),
          topUpEntries(j1.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeDefined();
      const appliedTopUp = await repo.getTopUp(t1.id);
      const appliedAssignment = await repo.getAssignment(a1.id);
      expect(
        await repo.applyVariationTopUp(
          t1.id,
          approvedVariationOf(appliedAssignment!, APPLIED_AT),
          preconditionOf("grabbed", appliedAssignment!),
          topUpEntries(j1.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t1.id)).toEqual(appliedTopUp);
      expect(await repo.getAssignment(a1.id)).toEqual(appliedAssignment);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // 已 void
      const {
        job: j2,
        assignment: a2,
        topUp: t2,
      } = await grabbedJobWithVariationTopUp(repo, 3);
      const pending2 = await withPendingVariation(repo, { assignment: a2 });
      expect(await repo.voidTopUp(t2.id)).toBe(true);
      const voidedTopUp = await repo.getTopUp(t2.id);
      expect(
        await repo.applyVariationTopUp(
          t2.id,
          approvedVariationOf(pending2, APPLIED_AT),
          preconditionOf("grabbed", pending2),
          topUpEntries(j2.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t2.id)).toEqual(voidedTopUp);
      expect(await repo.getAssignment(a2.id)).toEqual(pending2);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // 已 refunded
      const {
        job: j3,
        assignment: a3,
        topUp: t3,
      } = await grabbedJobWithVariationTopUp(repo, 4);
      const pending3 = await withPendingVariation(repo, { assignment: a3 });
      expect(await repo.markTopUpRefunded(t3.id, "re_variation_1")).toBe(true);
      const refundedTopUp = await repo.getTopUp(t3.id);
      expect(
        await repo.applyVariationTopUp(
          t3.id,
          approvedVariationOf(pending3, APPLIED_AT),
          preconditionOf("grabbed", pending3),
          topUpEntries(j3.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t3.id)).toEqual(refundedTopUp);
      expect(await repo.getAssignment(a3.id)).toEqual(pending3);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // kind 是 price_change：改价的生效走 applyTopUpPriceChange，这里不批
      const { topUp: pcTopUp } = await openJobWithPriceChangeTopUp(repo, 5);
      const pcTopUpBefore = await repo.getTopUp(pcTopUp.id);
      const { assignment: a6 } = await grabbedJobWithVariationTopUp(repo, 6);
      const pending6 = await withPendingVariation(repo, { assignment: a6 });
      expect(
        await repo.applyVariationTopUp(
          pcTopUp.id,
          approvedVariationOf(pending6, APPLIED_AT),
          preconditionOf("grabbed", pending6),
          topUpEntries(a6.jobId, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(pcTopUp.id)).toEqual(pcTopUpBefore);
      expect(await repo.getAssignment(a6.id)).toEqual(pending6);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // Assignment 不满足 expected（快照过期：expected 还是没提 Variation
      // 时的形态，variations 条数与 variationPending 都对不上）
      const {
        job: j7,
        assignment: a7,
        topUp: t7,
      } = await grabbedJobWithVariationTopUp(repo, 7);
      const pending7 = await withPendingVariation(repo, { assignment: a7 });
      expect(
        await repo.applyVariationTopUp(
          t7.id,
          approvedVariationOf(pending7, APPLIED_AT),
          preconditionOf("grabbed", a7),
          topUpEntries(j7.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t7.id)).toEqual(t7);
      expect(await repo.getAssignment(a7.id)).toEqual(pending7);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // Assignment 不满足 expected（状态不符：expected 写了别的状态）
      const {
        job: j8,
        assignment: a8,
        topUp: t8,
      } = await grabbedJobWithVariationTopUp(repo, 8);
      const pending8 = await withPendingVariation(repo, { assignment: a8 });
      expect(
        await repo.applyVariationTopUp(
          t8.id,
          approvedVariationOf(pending8, APPLIED_AT),
          preconditionOf("checkedIn", pending8),
          topUpEntries(j8.id, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t8.id)).toEqual(t8);
      expect(await repo.getAssignment(a8.id)).toEqual(pending8);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // Top-up 挂在别的 Assignment 上（assignmentId 不等于 next.id）：
      // 不许改另一条 Assignment
      const { assignment: a9, topUp: t9 } = await grabbedJobWithVariationTopUp(
        repo,
        10,
      );
      const pending9 = await withPendingVariation(repo, { assignment: a9 });
      const { assignment: a10 } = await grabbedJobWithVariationTopUp(repo, 11);
      expect(
        await repo.applyVariationTopUp(
          t9.id,
          { ...a10, status: "checkedIn" },
          preconditionOf("grabbed", a10),
          topUpEntries(a9.jobId, 1_500, 80),
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.getTopUp(t9.id)).toEqual(t9);
      expect(await repo.getAssignment(a9.id)).toEqual(pending9);
      expect(await repo.getAssignment(a10.id)).toEqual(a10);
      expect(await repo.listLedgerEntries()).toHaveLength(2);

      // id 不存在
      const { assignment: a11 } = await grabbedJobWithVariationTopUp(repo, 12);
      expect(
        await repo.applyVariationTopUp(
          "missing-top-up",
          approvedVariationOf(
            await withPendingVariation(repo, { assignment: a11 }),
            APPLIED_AT,
          ),
          preconditionOf("grabbed", a11),
          [],
          APPLIED_AT,
        ),
      ).toBeUndefined();
      expect(await repo.listLedgerEntries()).toHaveLength(2);
    });

    // 资金来源查询（#2043，ADR 0018 退款按资金来源退）：给 #1992 的退
    // 款派发按「最新 Top-up 在先、首次付款最后」拆分退款用。金额含
    // Service Fee（与收款、网关退款口径一致）；已退金额是
    // gateway_refunds 与 gateway_refund_parts 记在这笔 PI 上的合计。
    it("getJobFundingSources 没有 Top-up 的 Job：只有一条首次付款，amount 是 price + fee + paymentFee 三项合计、refunded 是 0、没有 topUpId", async () => {
      const { job, initialPaymentIntentId, initialAmount } =
        await settledJobWithTopUps(repo, 1, [], 37);
      expect(initialAmount).toBe(10_001 + 500 + 37);

      const sources = await repo.getJobFundingSources([job.id]);
      expect([...sources.keys()]).toEqual([job.id]);
      const list = sources.get(job.id)!;
      expect(list).toHaveLength(1);
      expect(list[0]).toEqual({
        kind: "initial_payment",
        paymentIntentId: initialPaymentIntentId,
        amount: initialAmount,
        effectiveAt: (await repo.getJobPayment(job.id))?.createdAt,
        refunded: 0,
      });
      expect(list[0]).not.toHaveProperty("topUpId");
    });

    it("getJobFundingSources 有两笔 Top-up：顺序是第二笔、第一笔、首次付款，逐项带各自的 PI、金额（三项合计）与生效时间", async () => {
      const { job, initialPaymentIntentId, initialAmount, applied } =
        await settledJobWithTopUps(
          repo,
          2,
          [
            { amount: 1_200, fee: 62, paymentFee: 13 },
            { amount: 3_400, fee: 173, paymentFee: 29 },
          ],
          37,
        );

      const list = (await repo.getJobFundingSources([job.id])).get(job.id)!;
      expect(list).toHaveLength(3);
      // 最新 Top-up 在前：两笔可能在同一毫秒生效，靠创建顺序的新→旧兜
      // 底（PG 的 seq、InMemory 的插入顺序）分出先后
      expect(list[0]).toEqual({
        kind: "top_up",
        topUpId: applied[1].topUp.id,
        paymentIntentId: applied[1].paymentIntentId,
        amount: 3_400 + 173 + 29,
        effectiveAt: applied[1].effectiveAt,
        refunded: 0,
      });
      expect(list[1]).toEqual({
        kind: "top_up",
        topUpId: applied[0].topUp.id,
        paymentIntentId: applied[0].paymentIntentId,
        amount: 1_200 + 62 + 13,
        effectiveAt: applied[0].effectiveAt,
        refunded: 0,
      });
      // 首次付款放最后
      expect(list[2]).toEqual({
        kind: "initial_payment",
        paymentIntentId: initialPaymentIntentId,
        amount: initialAmount,
        effectiveAt: (await repo.getJobPayment(job.id))?.createdAt,
        refunded: 0,
      });
    });

    it("getJobFundingSources 已有部分退款：refunded 是记在这笔 PI 上的 gateway_refunds 与 gateway_refund_parts 合计，没退过的来源是 0", async () => {
      const { job, initialPaymentIntentId, applied } =
        await settledJobWithTopUps(repo, 3, [
          { amount: 1_200, fee: 62 },
          { amount: 3_400, fee: 173 },
        ]);
      // 退款记录要挂在账本分录上（gateway_refunds 与 gateway_refund_parts
      // 的外键）：一条退款分录拆到首次付款与第一笔 Top-up 两笔 PI 上
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: 5_700,
        jobId: job.id,
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: initialPaymentIntentId,
        amount: 5_000,
        reference: "re_funding_initial",
      });
      await repo.recordGatewayRefundPart({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: applied[0].paymentIntentId,
        amount: 700,
        reference: "re_funding_topup",
        createdAt: PUBLISHED_AT,
      });

      const list = (await repo.getJobFundingSources([job.id])).get(job.id)!;
      expect(list).toHaveLength(3);
      expect(list[0]).toMatchObject({
        kind: "top_up",
        topUpId: applied[1].topUp.id,
        refunded: 0,
      });
      expect(list[1]).toMatchObject({
        kind: "top_up",
        topUpId: applied[0].topUp.id,
        paymentIntentId: applied[0].paymentIntentId,
        refunded: 700,
      });
      expect(list[2]).toMatchObject({
        kind: "initial_payment",
        paymentIntentId: initialPaymentIntentId,
        refunded: 5_000,
      });
    });

    // 已退金额算上退款事件（#2129，口径见 refund-ledger.ts）：PG 用 SQL
    // 查出事件与「退款号是否落过库」，InMemory 走同一个纯函数，这里对齐
    it("getJobFundingSources 的 refunded 按退款事件调整：加没登记的网关外退款，登记过的不重复计，platform 与失败的网关外事件不计，失败的落库退款减回，下限 0，别的 Job 的事件不串", async () => {
      const { job, initialPaymentIntentId, applied } =
        await settledJobWithTopUps(repo, 4, [
          { amount: 1_200, fee: 62 },
          { amount: 3_400, fee: 173 },
        ]);
      const other = await settledJobWithTopUps(repo, 5, []);
      const refundEntry = (amount: number) =>
        repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${job.id}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId: job.id,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      const event = (
        refundId: string,
        paymentIntentId: string,
        amount: number,
        origin: "platform" | "external",
        status: "succeeded" | "pending" | "failed" | "canceled",
      ) =>
        repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId,
          amount,
          origin,
          status,
          at: PUBLISHED_AT,
        });
      // 首次付款：派发退 5_000（re_ev_dispatched），手工登记 300
      //（re_ev_registered，#2093 已写进 gateway_refunds）
      const dispatched = await refundEntry(5_000);
      await repo.recordGatewayRefund({
        ledgerEntryId: dispatched.id,
        jobId: job.id,
        paymentIntentId: initialPaymentIntentId,
        amount: 5_000,
        reference: "re_ev_dispatched",
      });
      const registered = await refundEntry(300);
      await repo.recordGatewayRefund({
        ledgerEntryId: registered.id,
        jobId: job.id,
        paymentIntentId: initialPaymentIntentId,
        amount: 300,
        reference: "re_ev_registered",
      });
      await event("re_ev_dispatched", initialPaymentIntentId, 5_000, "platform", "succeeded");
      await event("re_ev_registered", initialPaymentIntentId, 300, "external", "succeeded");
      await event("re_ev_external", initialPaymentIntentId, 800, "external", "succeeded");
      await event("re_ev_external_pending", initialPaymentIntentId, 50, "external", "pending");
      await event("re_ev_external_failed", initialPaymentIntentId, 400, "external", "failed");
      await event("re_ev_platform_unrecorded", initialPaymentIntentId, 900, "platform", "succeeded");
      // 较早 Top-up：拆分退 700 后失败，钱回到 PI 上
      const split = await refundEntry(800);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: split.id,
        jobId: job.id,
        paymentIntentId: applied[0].paymentIntentId,
        amount: 700,
        reference: "re_ev_part",
        createdAt: PUBLISHED_AT,
      });
      await event("re_ev_part", applied[0].paymentIntentId, 700, "platform", "failed");
      // 最新 Top-up：落库 100，失败事件金额更大——结果按 0，不出负数
      await repo.recordGatewayRefundPart({
        ledgerEntryId: split.id,
        jobId: job.id,
        paymentIntentId: applied[1].paymentIntentId,
        amount: 100,
        reference: "re_ev_part_small",
        createdAt: PUBLISHED_AT,
      });
      await event("re_ev_part_small", applied[1].paymentIntentId, 500, "platform", "canceled");
      // 另一个 Job 的 PI 上的网关外退款只算到它自己头上
      await event("re_ev_other", other.initialPaymentIntentId, 250, "external", "succeeded");

      const sources = await repo.getJobFundingSources([job.id, other.job.id]);
      const refunded = (jobId: string) =>
        new Map(
          sources.get(jobId)!.map((source) => [source.paymentIntentId, source.refunded]),
        );
      expect(refunded(job.id)).toEqual(
        new Map([
          [applied[1].paymentIntentId, 0],
          [applied[0].paymentIntentId, 0],
          // 5_000 + 300 + 800 + 50：dispatched / registered 不重复计，
          // 失败的网关外退款与没落库的 platform 事件不计
          [initialPaymentIntentId, 6_150],
        ]),
      );
      expect(refunded(other.job.id)).toEqual(
        new Map([[other.initialPaymentIntentId, 250]]),
      );
    });

    it("getJobFundingSources：pending 的 Top-up、succeeded 无 PI 的首次付款、没有资金来源的 Job 都不进结果；空数组与脏 id 返回空 Map、不抛错", async () => {
      // succeeded 但没落 PI 的首次付款：PI 是空的不算资金来源，Job 不进 Map
      const noIntent = await repo.saveJobAwaitingPayment(newJob(4), {
        price: 10_004,
        fee: 500,
      });
      expect(await repo.settleJobPayment(noIntent.id, "succeeded", [])).toBe(
        true,
      );
      // pending 的 Top-up（PI 已落、没到账）：不出现，Job 只剩首次付款
      const { job, initialPaymentIntentId, initialAmount } =
        await settledJobWithTopUps(repo, 5, []);
      const pending = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: 10_005 + 2_000,
        amount: 2_000,
        fee: 100,
      });
      await repo.setTopUpPaymentIntent(pending.id, "pi_funding_pending");
      // 既没付款记录也没 Top-up 的 Job（走 saveJob）：不进 Map
      const plain = await repo.saveJob(newJob(6));

      // 脏 id（控制字符、空串、非 ASCII 近形字符）与不存在的 id 按查无
      // 处理，与 getJobPayments 一类的按 id 批量读同语义
      const sources = await repo.getJobFundingSources([
        job.id,
        noIntent.id,
        plain.id,
        "missing-job",
        "",
        "\u0000bad",
        "job／1",
      ]);
      expect([...sources.keys()]).toEqual([job.id]);
      expect(sources.get(job.id)).toEqual([
        {
          kind: "initial_payment",
          paymentIntentId: initialPaymentIntentId,
          amount: initialAmount,
          effectiveAt: (await repo.getJobPayment(job.id))?.createdAt,
          refunded: 0,
        },
      ]);

      // 空数组（与整理后全为脏 id 的数组）不查库，直接返回空 Map
      expect(await repo.getJobFundingSources([])).toEqual(new Map());
      expect(
        await repo.getJobFundingSources(["\u0000bad", "", "job／1"]),
      ).toEqual(new Map());
    });

    it("getJobFundingSources 一次查多个 Job：各自列表与已退金额互不串；同一 PI 上的 gateway_refunds 与 parts 累加；作废的 / 没有付款单号的 Top-up 与 failed 的首次付款不进结果", async () => {
      // 代理验收补充（#2043）：同一 PI 两张表都有记录时要相加而不是覆盖；
      // 两个 Job 一起查时来源不归错、退款不串到另一个 Job。
      const a = await settledJobWithTopUps(repo, 7, [
        { amount: 1_000, fee: 50 },
      ]);
      const b = await settledJobWithTopUps(repo, 8, [
        { amount: 2_000, fee: 100 },
        { amount: 3_000, fee: 150 },
      ]);
      const refundEntry = async (jobId: string, amount: number) =>
        repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      // Job a 的首次付款 PI：一条 gateway_refunds 加一条 parts，合计 900
      const first = await refundEntry(a.job.id, 400);
      await repo.recordGatewayRefund({
        ledgerEntryId: first.id,
        jobId: a.job.id,
        paymentIntentId: a.initialPaymentIntentId,
        amount: 400,
        reference: "re_funding_a_1",
      });
      const second = await refundEntry(a.job.id, 500);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: second.id,
        jobId: a.job.id,
        paymentIntentId: a.initialPaymentIntentId,
        amount: 500,
        reference: "re_funding_a_2",
        createdAt: PUBLISHED_AT,
      });
      // Job b：两笔 Top-up 都作废，不再是资金来源（applied → void 没退过
      // 钱；生效后退满标成 refunded 的仍算来源，见下一个用例）
      expect(await repo.voidTopUp(b.applied[0].topUp.id)).toBe(true);
      expect(await repo.voidTopUp(b.applied[1].topUp.id)).toBe(true);
      // 首次付款 failed 的 Job：不进结果
      const failed = await repo.saveJobAwaitingPayment(newJob(9), {
        price: 10_009,
        fee: 500,
      });
      await repo.setJobPaymentIntent(failed.id, "pi_funding_failed_9");
      expect(
        await repo.settleJobPayment(failed.id, "failed", [], "card_declined"),
      ).toBe(true);

      // 生效了却没落付款单号的 Top-up（脏数据）：不算资金来源，退不出去
      const c = await settledJobWithTopUps(repo, 10, []);
      const noPi = await repo.savePendingTopUp({
        jobId: c.job.id,
        kind: "price_change",
        newPrice: 10_010 + 700,
        amount: 700,
        fee: 35,
      });
      expect(
        await repo.applyTopUpPriceChange(
          noPi.id,
          { status: "open", price: 10_010 },
          [],
          APPLIED_AT,
        ),
      ).toBeDefined();

      const sources = await repo.getJobFundingSources([
        b.job.id,
        a.job.id,
        failed.id,
        c.job.id,
      ]);
      expect(new Set(sources.keys())).toEqual(
        new Set([a.job.id, b.job.id, c.job.id]),
      );
      expect(sources.get(c.job.id)).toEqual([
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: c.initialPaymentIntentId,
        }),
      ]);
      expect(sources.get(a.job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: a.applied[0].topUp.id,
          refunded: 0,
        }),
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: a.initialPaymentIntentId,
          refunded: 900,
        }),
      ]);
      expect(sources.get(b.job.id)).toEqual([
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: b.initialPaymentIntentId,
          amount: b.initialAmount,
          refunded: 0,
        }),
      ]);
    });

    // #3779（#3685 拆 1，VAR-015）：已生效的 Top-up 之后被标成 refunded
    // （退满，#3781 / #3782 接上）时 updated_at 会改成当前时间。资金来源
    // 按 applied_at 认定，所以来源列表（金额、已退、生效时间、排序）和
    // 可登记分录的路径、剩余金额都必须和改状态前逐字段相同——否则可退
    // 金额、退款顺序和幂等键都会变。
    it("已生效的 Top-up 标成 refunded 后资金来源不变：getJobFundingSources 与 listRegistrableRefundEntries 的结果和改状态前逐字段相同（#3779）", async () => {
      const { job, initialPaymentIntentId, applied } = await settledJobWithTopUps(
        repo,
        11,
        [
          { amount: 1_000, fee: 50 },
          { amount: 2_000, fee: 100 },
        ],
      );
      const [first, second] = applied;
      const refundEntry = async (at: Date, amount: number) =>
        repo.appendLedgerEntry({
          at,
          from: `SECURED:${job.id}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId: job.id,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      // 两笔分录：一笔早于全部 Top-up 生效（原路径），一笔晚于（拆分路径）
      const originalAt = new Date(APPLIED_AT.getTime() - 60_000);
      const splitAt = new Date(second.effectiveAt.getTime() + 60_000);
      const original = await refundEntry(originalAt, 500);
      const split = await refundEntry(splitAt, 3_150);
      // 拆分路径的分录已在第二笔 Top-up 的 PI 上登记过一笔 part：改状态
      // 后已退金额、已登记与剩余金额都要不变
      await repo.recordGatewayRefundPart({
        ledgerEntryId: split.id,
        jobId: job.id,
        paymentIntentId: second.paymentIntentId,
        amount: 1_050,
        reference: "re_funding_refunded_part",
        createdAt: second.effectiveAt,
      });

      const before = {
        sources: await repo.getJobFundingSources([job.id]),
        entries: await repo.listRegistrableRefundEntries(job.id),
      };
      // 先钉住改状态前的形状：两笔 Top-up 在前（新的在前）、首次付款最后；
      // 一条原路径、一条拆分路径且带已登记 / 剩余金额
      expect(before.sources.get(job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: second.topUp.id,
          paymentIntentId: second.paymentIntentId,
          amount: 2_100,
          effectiveAt: second.effectiveAt,
          refunded: 1_050,
        }),
        expect.objectContaining({
          kind: "top_up",
          topUpId: first.topUp.id,
          paymentIntentId: first.paymentIntentId,
          amount: 1_050,
          effectiveAt: first.effectiveAt,
          refunded: 0,
        }),
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: initialPaymentIntentId,
          refunded: 0,
        }),
      ]);
      expect(before.entries).toEqual([
        {
          id: original.id,
          amount: 500,
          at: originalAt,
          memo: "Refund Secured Amount",
          source: "jobPrice",
          path: "original",
          registeredAmount: 0,
          remainingAmount: 500,
        },
        {
          id: split.id,
          amount: 3_150,
          at: splitAt,
          memo: "Refund Secured Amount",
          source: "jobPrice",
          path: "split",
          registeredAmount: 1_050,
          remainingAmount: 2_100,
        },
      ]);

      // 生效后标成 refunded：状态变了，updated_at 也被改成当前时间
      expect(
        await repo.markTopUpRefunded(
          second.topUp.id,
          "re_funding_refunded_after_applied",
        ),
      ).toBe(true);
      const refunded = await repo.getTopUp(second.topUp.id);
      expect(refunded).toMatchObject({
        status: "refunded",
        refundReference: "re_funding_refunded_after_applied",
      });
      expect(refunded?.updatedAt.getTime()).toBeGreaterThan(
        second.effectiveAt.getTime(),
      );

      expect(await repo.getJobFundingSources([job.id])).toEqual(before.sources);
      expect(await repo.listRegistrableRefundEntries(job.id)).toEqual(
        before.entries,
      );
    });

    // #3779 的另一半：Job 上只有一笔已生效的 Top-up、它在自己的 PI 上退满
    // 后标成 refunded。此时没有别的已生效 Top-up 兜着——分录若因为「状态
    // 不再是 applied」掉回原路径，原路径见到 parts 还会把整条分录当成脏
    // 数据排除，这条分录剩下的额度（首次付款那部分）就再也登记不了。
    it("已生效的 Top-up 退满标成 refunded 后仍是来源，晚于它生效的分录仍走拆分路径、结果和改状态前逐字段相同（#3779）", async () => {
      const { job, initialPaymentIntentId, initialAmount, applied } =
        await settledJobWithTopUps(repo, 14, [{ amount: 2_000, fee: 106 }]);
      const [only] = applied;
      const topUpAmount = 2_000 + 106;
      const at = new Date(only.effectiveAt.getTime() + 60_000);
      // 一条退全部实收的分录：Top-up 来源的整笔记在它的 PI 上，首次付款
      // 的额度还没退
      const entry = await repo.appendLedgerEntry({
        at,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: initialAmount + topUpAmount,
        jobId: job.id,
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: only.paymentIntentId,
        amount: topUpAmount,
        reference: "re_topup_fully_refunded",
        createdAt: at,
      });

      const before = {
        sources: await repo.getJobFundingSources([job.id]),
        entries: await repo.listRegistrableRefundEntries(job.id),
      };
      // 改状态前：Top-up 来源已退满、仍在首次付款之前；分录在拆分路径上
      expect(before.sources.get(job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: only.topUp.id,
          paymentIntentId: only.paymentIntentId,
          amount: topUpAmount,
          refunded: topUpAmount,
          effectiveAt: only.effectiveAt,
        }),
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: initialPaymentIntentId,
          refunded: 0,
        }),
      ]);
      expect(before.entries).toEqual([
        {
          id: entry.id,
          amount: initialAmount + topUpAmount,
          at,
          memo: "Refund Secured Amount",
          source: "jobPrice",
          path: "split",
          registeredAmount: topUpAmount,
          remainingAmount: initialAmount,
        },
      ]);

      expect(await repo.markTopUpRefunded(only.topUp.id, "re_topup_fully_refunded")).toBe(
        true,
      );
      expect((await repo.getTopUp(only.topUp.id))?.status).toBe("refunded");

      expect(await repo.getJobFundingSources([job.id])).toEqual(before.sources);
      expect(await repo.listRegistrableRefundEntries(job.id)).toEqual(
        before.entries,
      );
    });

    // #3779：排序同样按 applied_at。较早生效的那笔之后被标成 refunded 时
    // updated_at 变成当前时间、比晚生效的那笔还新——按 updated_at 排它会
    // 跳到最前面，退款顺序（新的 Top-up 在前）就变了。上面两个用例退的
    // 都是最新的那笔（按哪列排都在最前），区分不出这两种排法。
    it("较早生效的 Top-up 标成 refunded 后仍排在后面：getJobFundingSources 的顺序和改状态前逐字段相同，不被改晚的 updated_at 带到最前（#3779）", async () => {
      const { job, initialPaymentIntentId, applied } = await settledJobWithTopUps(
        repo,
        15,
        [
          { amount: 1_000, fee: 50 },
          { amount: 2_000, fee: 100 },
        ],
      );
      const [older, newer] = applied;
      const before = await repo.getJobFundingSources([job.id]);
      // 改状态前：新的 Top-up 在前、旧的在后、首次付款最后
      expect(before.get(job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: newer.topUp.id,
          effectiveAt: newer.effectiveAt,
        }),
        expect.objectContaining({
          kind: "top_up",
          topUpId: older.topUp.id,
          effectiveAt: older.effectiveAt,
        }),
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: initialPaymentIntentId,
        }),
      ]);

      expect(await repo.markTopUpRefunded(older.topUp.id, "re_older_topup_refunded")).toBe(
        true,
      );
      // 改状态后较早那笔的 updated_at 已经晚于较晚那笔的生效时间：按
      // updated_at 排它会排到最前；applied_at 原样保留
      const refunded = await repo.getTopUp(older.topUp.id);
      expect(refunded).toMatchObject({
        status: "refunded",
        appliedAt: older.effectiveAt,
      });
      expect(refunded?.updatedAt.getTime()).toBeGreaterThan(
        newer.effectiveAt.getTime(),
      );

      expect(await repo.getJobFundingSources([job.id])).toEqual(before);
    });

    // #3779：applied_at 为空的 Top-up（pending、生效前就 void、到账时已不
    // 能生效而整笔退回的 refunded）从没生效过，不算资金来源，也不让分录
    // 走拆分路径。口径放宽到 refunded 之后，最后一类最容易被误算进来
    // （状态同样是 refunded）。三笔都落了 PI，排除「没有付款单号」这个别
    // 的原因；另一个 Job 上一笔真正生效的 Top-up 作对照，证明过滤不是
    // 把 Top-up 来源一律丢掉。
    it("applied_at 为空的 Top-up（pending、生效前 void、未生效就整笔退回的 refunded）不算资金来源，也不让分录走拆分路径（#3779）", async () => {
      const { job, initialPaymentIntentId } = await settledJobWithTopUps(
        repo,
        12,
        [],
      );
      // 一次只有一笔 pending（savePendingTopUp 沿用同槽位的 pending），所以
      // 每建一笔都先让它离开 pending，最后一笔留着当「还在等付款」
      const newTopUp = () =>
        repo.savePendingTopUp({
          jobId: job.id,
          kind: "price_change",
          newPrice: job.price + 2_000,
          amount: 2_000,
          fee: 106,
        });
      // 生效前就作废
      const voided = await newTopUp();
      await repo.setTopUpPaymentIntent(voided.id, "pi_never_effective_void");
      expect(await repo.voidTopUp(voided.id)).toBe(true);
      // 到账时已不能生效：整笔退回，pending 直接转 refunded
      const refunded = await newTopUp();
      await repo.setTopUpPaymentIntent(refunded.id, "pi_never_effective_refunded");
      expect(await repo.markTopUpRefunded(refunded.id, "re_never_effective")).toBe(
        true,
      );
      // 还在等付款
      const pending = await newTopUp();
      await repo.setTopUpPaymentIntent(pending.id, "pi_never_effective_pending");

      // 三笔的状态各自如上，读回都没有 appliedAt 这个键
      for (const [topUp, status] of [
        [voided, "void"],
        [refunded, "refunded"],
        [pending, "pending"],
      ] as const) {
        expect(await repo.getTopUp(topUp.id)).toMatchObject({ status });
        expect(await repo.getTopUp(topUp.id)).not.toHaveProperty("appliedAt");
      }
      // 这一单只有首次付款一个来源
      expect((await repo.getJobFundingSources([job.id])).get(job.id)).toEqual([
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: initialPaymentIntentId,
        }),
      ]);
      // 分录的时间晚于上面每一笔 Top-up 的创建与状态变更：没有已生效的
      // Top-up，按原路径登记
      const at = new Date("2100-01-01T00:00:00.000Z");
      const entry = await repo.appendLedgerEntry({
        at,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: 500,
        jobId: job.id,
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      expect(await repo.listRegistrableRefundEntries(job.id)).toEqual([
        {
          id: entry.id,
          amount: 500,
          at,
          memo: "Refund Secured Amount",
          source: "jobPrice",
          path: "original",
          registeredAmount: 0,
          remainingAmount: 500,
        },
      ]);

      // 对照：另一个 Job 上真正生效的 Top-up 是来源（在首次付款之前），
      // 晚于它生效的分录走拆分路径
      const control = await settledJobWithTopUps(repo, 13, [
        { amount: 2_000, fee: 106 },
      ]);
      const [effective] = control.applied;
      expect((await repo.getJobFundingSources([control.job.id])).get(control.job.id)).toEqual([
        expect.objectContaining({
          kind: "top_up",
          topUpId: effective.topUp.id,
          paymentIntentId: effective.paymentIntentId,
          effectiveAt: effective.effectiveAt,
        }),
        expect.objectContaining({
          kind: "initial_payment",
          paymentIntentId: control.initialPaymentIntentId,
        }),
      ]);
      const splitAt = new Date(effective.effectiveAt.getTime() + 60_000);
      const split = await repo.appendLedgerEntry({
        at: splitAt,
        from: `SECURED:${control.job.id}`,
        to: "REQUESTER:requester-1",
        amount: 500,
        jobId: control.job.id,
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      expect(
        await repo.listRegistrableRefundEntries(control.job.id),
      ).toEqual([
        expect.objectContaining({ id: split.id, path: "split" }),
      ]);
    });

    // hiddenAt 的读写口径（#1409）：getJob / listJobs 读得出；整体写入
    // 不碰这一列——updateJob 传入的 Job 是隐藏前读出的副本时，也不能把
    // 已存的 hiddenAt 清掉。
    it("隐藏后 getJob 与 listJobs 都读得出 hiddenAt；没隐藏的 Job 读回没有该键", async () => {
      const failed = await failedPaymentJob(repo, 1);
      const untouched = await failedPaymentJob(repo, 2);
      const at = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(failed.id, at)).toBe(true);

      expect((await repo.getJob(failed.id))?.hiddenAt).toEqual(at);
      expect(await repo.getJob(untouched.id)).not.toHaveProperty("hiddenAt");

      const listed = await repo.listJobs();
      expect(listed.map((job) => job.id)).toEqual([failed.id, untouched.id]);
      expect(listed[0].hiddenAt).toEqual(at);
      expect(listed[1]).not.toHaveProperty("hiddenAt");
    });

    it("updateJob 改别的字段时保留已有的 hiddenAt：传入隐藏前读出的 Job 副本也不会清掉", async () => {
      const failed = await failedPaymentJob(repo, 1);
      // 隐藏之前读出的副本：没有 hiddenAt 键
      const stale = await repo.getJob(failed.id);
      if (stale === undefined) {
        throw new Error("前置：Job 要读得到");
      }
      expect(stale).not.toHaveProperty("hiddenAt");
      const at = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(failed.id, at)).toBe(true);

      const updated = await repo.updateJob({ ...stale, title: "改了标题" });

      const expected: Job = { ...stale, title: "改了标题", hiddenAt: at };
      expect(updated).toEqual(expected);
      expect(await repo.getJob(failed.id)).toEqual(expected);
    });

    it("saveJob / saveJobAwaitingPayment 传入的 hiddenAt 不落库：这一列只由 hideFailedJob 写", async () => {
      const at = new Date("2026-01-06T08:00:00.000Z");
      const plain = await repo.saveJob({ ...newJob(1), hiddenAt: at });
      const awaiting = await repo.saveJobAwaitingPayment(
        { ...newJob(2), hiddenAt: at },
        { price: 10_002, fee: 502 },
      );

      expect(plain).not.toHaveProperty("hiddenAt");
      expect(awaiting).not.toHaveProperty("hiddenAt");
      expect(await repo.getJob(plain.id)).not.toHaveProperty("hiddenAt");
      expect(await repo.getJob(awaiting.id)).not.toHaveProperty("hiddenAt");
    });

    // 发布时的付款方式与失败原因（#1121，真实收款 9b/11）：付款记录记下
    // 发布那一刻用的 Organization 付款方式与失败原因码，供离线扣款、
    // 调度重放和 #524 的通知使用。只存 Stripe 的 id 和错误码。

    it("saveJobAwaitingPayment 带 customer 落库后，getJobPayment 读回同一付款方式（#1121）", async () => {
      const customer: SavedPaymentMethod = {
        customerId: "cus_1121_org",
        paymentMethodId: "pm_1121_card",
      };
      const job = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
        customer,
      });
      const payment = await repo.getJobPayment(job.id);
      expect(payment?.customer).toEqual(customer);

      // 读回的是副本：改返回值里的 customer 不动存储（存取都复制的约定）
      if (payment?.customer !== undefined) {
        payment.customer.paymentMethodId = "pm_mutated";
      }
      expect((await repo.getJobPayment(job.id))?.customer).toEqual(customer);
    });

    it("saveJobAwaitingPayment 不传新参数时，customer 与 failureReason 都是 undefined（#1121）：已有调用行为不变", async () => {
      const job = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_001,
        fee: 530,
      });
      const payment = await repo.getJobPayment(job.id);
      // 不只是值为 undefined：读回里根本没有这两个键（与 gstNumber 等可空
      // 字段的约定一致）。
      expect(payment).not.toHaveProperty("customer");
      expect(payment).not.toHaveProperty("failureReason");
    });

    it("settleJobPayment failed 带原因时写入，读回原因码（#1121）", async () => {
      const { job } = await awaitingPaymentJob(repo, 1);

      expect(
        await repo.settleJobPayment(job.id, "failed", [], "card_declined"),
      ).toBe(true);
      expect((await repo.getJob(job.id))?.status).toBe("paymentFailed");
      expect(await repo.getJobPayment(job.id)).toMatchObject({
        status: "failed",
        failureReason: "card_declined",
      });
    });

    it("settleJobPayment 没生效时不覆盖原因；succeeded 带原因时不写入（#1121）", async () => {
      const { job } = await awaitingPaymentJob(repo, 1);
      expect(
        await repo.settleJobPayment(job.id, "failed", [], "card_declined"),
      ).toBe(true);

      // 已结算过（本次转移不生效）：返回 false，原因不被覆盖
      expect(
        await repo.settleJobPayment(job.id, "failed", [], "gateway_error"),
      ).toBe(false);
      expect((await repo.getJobPayment(job.id))?.failureReason).toBe(
        "card_declined",
      );

      // succeeded 带原因：原因不写（succeeded 没有失败原因）
      const okJob = await awaitingPaymentJob(repo, 2);
      expect(
        await repo.settleJobPayment(
          okJob.job.id,
          "succeeded",
          okJob.entries,
          "card_declined",
        ),
      ).toBe(true);
      expect(await repo.getJobPayment(okJob.job.id)).not.toHaveProperty(
        "failureReason",
      );
      expect((await repo.getJobPayment(okJob.job.id))?.status).toBe("succeeded");

      // failed 但不传原因：也不写（原因可选）
      const noReason = await awaitingPaymentJob(repo, 3);
      expect(await repo.settleJobPayment(noReason.job.id, "failed", [])).toBe(
        true,
      );
      expect(await repo.getJobPayment(noReason.job.id)).not.toHaveProperty(
        "failureReason",
      );
    });

    it("failed 带原因后 recoverFailedJobPayment 恢复为 succeeded：同一事务里清空 failureReason（#3342，PAY-017）", async () => {
      const { job, entries } = await awaitingPaymentJob(repo, 1);
      await repo.setJobPaymentIntent(job.id, "pi_1121_recover");
      expect(
        await repo.settleJobPayment(job.id, "failed", [], "requires_action"),
      ).toBe(true);

      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_1121_recover", entries),
      ).toBe(true);
      // recover 生效即清空原因（#3342，推翻 #1121 决定 A 的「保留作历史」）；
      // 读的一方先看 status，succeeded 说明已恢复且原因已清
      const recovered = await repo.getJobPayment(job.id);
      if (recovered === undefined) {
        throw new Error("前置：付款记录要读得到");
      }
      expect(recovered.status).toBe("succeeded");
      expect(recovered).not.toHaveProperty("failureReason");
    });

    it("recoverFailedJobPayment 条件不满足（intent 不一致）返回 false 时 hiddenAt 与 failureReason 都不动（#3342）", async () => {
      const { job } = await awaitingPaymentJob(repo, 2);
      await repo.setJobPaymentIntent(job.id, "pi_3342_nomove");
      expect(
        await repo.settleJobPayment(job.id, "failed", [], "requires_action"),
      ).toBe(true);
      const hiddenAt = new Date("2026-01-06T08:00:00.000Z");
      expect(await repo.hideFailedJob(job.id, hiddenAt)).toBe(true);

      expect(
        await repo.recoverFailedJobPayment(job.id, "pi_3342_other", []),
      ).toBe(false);

      // 两列保持原值：hiddenAt 仍是隐藏时间、failureReason 仍是原原因码，
      // 状态也原地不动（paymentFailed / failed）
      const reread = await repo.getJob(job.id);
      expect(reread?.status).toBe("paymentFailed");
      expect(reread?.hiddenAt).toEqual(hiddenAt);
      const payment = await repo.getJobPayment(job.id);
      expect(payment?.status).toBe("failed");
      expect(payment?.failureReason).toBe("requires_action");
    });

    it("listPendingPaymentsWithoutIntent 只返回 pending、无 intent 且带 customer 的记录（#1127）", async () => {
      const customerA: SavedPaymentMethod = {
        customerId: "cus_1127_a",
        paymentMethodId: "pm_1127_a",
      };
      const customerB: SavedPaymentMethod = {
        customerId: "cus_1127_b",
        paymentMethodId: "pm_1127_b",
      };

      // 空库返回空数组
      expect(await repo.listPendingPaymentsWithoutIntent()).toEqual([]);

      // 1. 符合条件：pending + 无 intent + 带 customer
      const stuck = await repo.saveJobAwaitingPayment(newJob(1), {
        price: 10_000,
        fee: 530,
        customer: customerA,
      });

      // 2. 不符合：已有 paymentIntentId
      const hasIntent = await repo.saveJobAwaitingPayment(newJob(2), {
        price: 10_000,
        fee: 530,
        customer: customerB,
      });
      await repo.setJobPaymentIntent(hasIntent.id, "pi_1127_existing");

      // 3. 不符合：无 customer（个人 Requester 在线付款）
      await repo.saveJobAwaitingPayment(newJob(3), {
        price: 10_000,
        fee: 530,
      });

      // 4. 不符合：已结算为 failed（即使无 intent 且带 customer）
      const failed = await repo.saveJobAwaitingPayment(newJob(4), {
        price: 10_000,
        fee: 530,
        customer: customerB,
      });
      await repo.settleJobPayment(failed.id, "failed", [], "gateway_error");

      // 5. 不符合：已结算为 succeeded（即使无 intent 且带 customer）
      const succeeded = await repo.saveJobAwaitingPayment(newJob(5), {
        price: 10_000,
        fee: 530,
        customer: customerB,
      });
      await repo.settleJobPayment(succeeded.id, "succeeded", []);

      // 6. 不符合：普通 saveJob（没有付款记录）
      await repo.saveJob(newJob(6));

      const listed = await repo.listPendingPaymentsWithoutIntent();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        jobId: stuck.id,
        price: 10_000,
        fee: 530,
        status: "pending",
        customer: customerA,
      });
      expect(listed[0]).not.toHaveProperty("paymentIntentId");
      expect(listed[0].createdAt).toBeInstanceOf(Date);

      // 返回的是副本：改动 customer 与 createdAt 不影响存储
      expect(listed[0].customer).toEqual(customerA);
      if (listed[0].customer !== undefined) {
        listed[0].customer.paymentMethodId = "pm_mutated";
      }
      listed[0].createdAt.setFullYear(2000);
      const reread = await repo.listPendingPaymentsWithoutIntent();
      expect(reread).toHaveLength(1);
      expect(reread[0].customer).toEqual(customerA);
      expect(reread[0].createdAt.getFullYear()).not.toBe(2000);

      // 补上 intent id 后不再返回
      await repo.setJobPaymentIntent(stuck.id, "pi_1127_replayed");
      expect(await repo.listPendingPaymentsWithoutIntent()).toEqual([]);
    });

    it("同一 Job 并发 claimJob 与 transitionOpenJobWithEntries（Grab 前取消，#389）：恰好一方成功", async () => {
      const { job, refund } = await openJobWithRefunds(repo);
      const results = await Promise.all([
        repo.transitionOpenJobWithEntries(
          { ...job, status: "cancelled" },
          { status: "open", price: job.price },
          refund,
        ),
        repo.claimJob(job.id, "worker-1", GRABBED_AT),
      ]);
      // 恰好一方拿到，另一方 undefined
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);

      const status = (await repo.getJob(job.id))?.status;
      expect(["cancelled", "grabbed"]).toContain(status);
      if (status === "cancelled") {
        // 取消赢了：没有 Assignment，两笔退款都落账
        expect(await repo.listAssignments()).toEqual([]);
        expect(await repo.listLedgerEntries()).toHaveLength(2);
      } else {
        // Grab 赢了：有 Assignment，没有退款
        expect(await repo.listAssignments()).toHaveLength(1);
        expect(await repo.listLedgerEntries()).toEqual([]);
      }
    });

    /** Rating 契约（#480）共用的前置：推进到 accepted 的 Assignment。 */
    async function acceptedAssignment(
      repo: Repository,
      n: number,
    ): Promise<Assignment> {
      const job = await repo.saveJob(newJob(n));
      const claimed = await claimOrFail(repo, job.id, "worker-1");
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(accepted);
      return accepted;
    }

    it("ratingSummaryFor 完全不存评分时返回 { average: null, count: 0 }，键只有这两个", async () => {
      // 一条评分都不存：任意 ratee（含不存在的 id）都是无评分形状
      const summary = await repo.ratingSummaryFor("requester-1");
      expect(Object.keys(summary).sort()).toEqual(["average", "count"]);
      expect(summary).toEqual({ average: null, count: 0 });
      expect(await repo.ratingSummaryFor("missing")).toEqual({
        average: null,
        count: 0,
      });
    });

    it("存评分后 ratingSummaryFor 只聚合被评方本人", async () => {
      const assignment = await acceptedAssignment(repo, 1);
      await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 5,
        createdAt: PUBLISHED_AT,
      });
      // 有评分的 ratee 之外（含不存在的 id）都是无评分形状
      expect(await repo.ratingSummaryFor("requester-1")).toEqual({
        average: 5,
        count: 1,
      });
      expect(await repo.ratingSummaryFor("worker-1")).toEqual({
        average: null,
        count: 0,
      });
      expect(await repo.ratingSummaryFor("missing")).toEqual({
        average: null,
        count: 0,
      });
    });

    // 调用方传来的 rateeId 直接进仓库（同 getAssignment，#325）：含 NUL
    // 等控制字符的 id 在 PG 那侧是 invalid byte sequence 的 500，契约
    // 要求两个实现都按「无评分」返回、不抛错。
    it.each(controlChars)(
      "非法形状的 rateeId（$label）：ratingSummaryFor 返回无评分，不抛错",
      async ({ value }) => {
        await expect(repo.ratingSummaryFor(value)).resolves.toEqual({
          average: null,
          count: 0,
        });
      },
    );

    // #3357（#3299）：抢单列表本页的 Requester 评分改走批量端口。契约锁
    // 三件事：每个传入 id 都有一项（无评分的键 { average: null, count: 0 }）；
    // 非法形状与重复 id 不抛错；数值口径与逐个 ratingSummaryFor 完全一致
    //（对每个传入 id 直接对比两者，防止批量实现与单查分叉）。
    it("ratingSummariesFor 每个传入 id 都有一项，非法与重复 id 不抛错，数值与逐个 ratingSummaryFor 一致", async () => {
      const first = await acceptedAssignment(repo, 1);
      const second = await acceptedAssignment(repo, 2);
      await repo.saveRating({
        assignmentId: first.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      });
      await repo.saveRating({
        assignmentId: second.id,
        raterSide: "worker",
        raterId: "worker-2",
        rateeId: "requester-2",
        score: 5,
        createdAt: PUBLISHED_AT,
      });
      const ids = [
        "requester-1",
        "requester-2",
        "missing",
        "requester-1", // 重复 id 合并成一项，不抛错
        ...controlChars.map((entry) => entry.value), // 非法形状按无评分
      ];
      const summaries = await repo.ratingSummariesFor(ids);
      // 去重后的每个传入 id 都有一项，键不多不少
      expect([...summaries.keys()].sort()).toEqual([...new Set(ids)].sort());
      // 数值口径与逐个调用一致（对每个传入 id 都比对，含重复与非法 id）
      for (const id of ids) {
        const summary = await repo.ratingSummaryFor(id);
        expect(Object.keys(summary).sort()).toEqual(["average", "count"]);
        expect(summaries.get(id)).toEqual(summary);
      }
      // 具体值：有评分的平均分、无评分的零值形状
      expect(summaries.get("requester-1")).toEqual({ average: 4, count: 1 });
      expect(summaries.get("requester-2")).toEqual({ average: 5, count: 1 });
      expect(summaries.get("missing")).toEqual({ average: null, count: 0 });
    });

    it("saveRating 分配 id；ratingSummaryFor 跨 Assignment 聚合同一被评方的平均分", async () => {
      const first = await acceptedAssignment(repo, 1);
      const second = await acceptedAssignment(repo, 2);
      const byWorker = await repo.saveRating({
        assignmentId: first.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      });
      expect(typeof byWorker.id).toBe("string");
      await repo.saveRating({
        assignmentId: second.id,
        raterSide: "worker",
        raterId: "worker-2",
        rateeId: "requester-1",
        score: 5,
        createdAt: PUBLISHED_AT,
      });
      // 4 和 5 的平均是 4.5；返回形状只有 average 与 count（toEqual 严格
      // 比对键），不返回评分人 id。
      expect(await repo.ratingSummaryFor("requester-1")).toEqual({
        average: 4.5,
        count: 2,
      });
    });

    it("saveRating 同一 (assignmentId, raterSide) 第二次抛 RatingAlreadyExistsError；另一方仍可评", async () => {
      const assignment = await acceptedAssignment(repo, 1);
      const rating = {
        assignmentId: assignment.id,
        raterSide: "worker" as const,
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      };
      await repo.saveRating(rating);
      // 分数不同也一样：同一方只能评一次（提交后不能改）
      await expect(
        repo.saveRating({ ...rating, score: 2 }),
      ).rejects.toBeInstanceOf(RatingAlreadyExistsError);
      // 另一方不受影响
      const byRequester = await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "requester",
        raterId: "requester-1",
        rateeId: "worker-1",
        score: 5,
        createdAt: PUBLISHED_AT,
      });
      expect(byRequester.score).toBe(5);
      expect(await repo.ratingSummaryFor("requester-1")).toEqual({
        average: 4,
        count: 1,
      });
    });

    // #975：assignmentId 必须指向已存在的 Assignment（PG 侧由外键
    // ratings_assignment_id_assignments_id_fk 保证，23503 原样抛出），
    // 所以只断言抛错、不断言错误类型；拒绝后不落下任何评分。
    it("saveRating 对不存在的 assignmentId 拒绝；ratingSummaryFor 仍是无评分", async () => {
      await expect(
        repo.saveRating({
          assignmentId: "missing",
          raterSide: "worker",
          raterId: "worker-1",
          rateeId: "requester-1",
          score: 4,
          createdAt: PUBLISHED_AT,
        }),
      ).rejects.toThrow();
      expect((await repo.ratingSummaryFor("requester-1")).count).toBe(0);
    });

    it("getRating 已评分时读回该方整条 Rating；未评、另一方评过而这方没评、Assignment 不存在都返回 undefined", async () => {
      const assignment = await acceptedAssignment(repo, 1);
      // 未评分：双方都是 undefined，不抛错
      expect(await repo.getRating(assignment.id, "worker")).toBeUndefined();
      expect(
        await repo.getRating(assignment.id, "requester"),
      ).toBeUndefined();
      const byWorker = await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      });
      // 已评分：读回整条（含 raterId / rateeId；页面侧只下发 score，
      // 见 ports 的注释），toEqual 严格比对键。
      expect(await repo.getRating(assignment.id, "worker")).toEqual(byWorker);
      // 另一方评过而这方没评（这时是 worker 评了、requester 没评）
      expect(
        await repo.getRating(assignment.id, "requester"),
      ).toBeUndefined();
      const byRequester = await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "requester",
        raterId: "requester-1",
        rateeId: "worker-1",
        score: 5,
        createdAt: PUBLISHED_AT,
      });
      expect(
        await repo.getRating(assignment.id, "requester"),
      ).toEqual(byRequester);
      // Assignment 不存在：形状合法但不存在的 id（不要求是 UUID）
      expect(await repo.getRating("missing", "worker")).toBeUndefined();
    });

    // 调用方传来的 assignmentId 直接进仓库（同 ratingSummaryFor，#325）：
    // 形状非法（含 NUL 让 PG 抛 invalid byte sequence 的串）按「无评分」
    // 返回、不抛错，PG 那侧守卫不发查询（见 postgres-repository.test.ts）。
    it.each(controlChars)(
      "非法形状的 assignmentId（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.getRating(value, "worker"),
        ).resolves.toBeUndefined();
      },
    );

    it.each(slashBackslash)(
      "斜杠与反斜杠的 assignmentId（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.getRating(value, "worker"),
        ).resolves.toBeUndefined();
      },
    );

    it.each(nonAsciiLookalikes)(
      "非 ASCII 近形字符的 assignmentId（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.getRating(value, "worker"),
        ).resolves.toBeUndefined();
      },
    );

    it.each(emptyAndLong)(
      "空串与超长串的 assignmentId（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.getRating(value, "worker"),
        ).resolves.toBeUndefined();
      },
    );

    it.each(nonStrings)(
      "非字符串的 assignmentId（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        await expect(
          repo.getRating(value as string, "worker"),
        ).resolves.toBeUndefined();
      },
    );

    it.each([
      { label: "大小写不同（Worker）", value: "Worker" },
      { label: "带空格（\" worker\"）", value: " worker" },
      { label: "空串", value: "" },
      { label: "null", value: null },
      { label: "数字 5", value: 5 },
      { label: "对象 {}", value: {} },
      { label: '数组 ["worker"]', value: ["worker"] },
    ])(
      "raterSide 不是 worker/requester（$label）：getRating 返回 undefined，不抛错",
      async ({ value }) => {
        // 形状合法的 id 配非法 side：同样按「无评分」返回
        const assignment = await acceptedAssignment(repo, 1);
        await repo.saveRating({
          assignmentId: assignment.id,
          raterSide: "worker",
          raterId: "worker-1",
          rateeId: "requester-1",
          score: 4,
          createdAt: PUBLISHED_AT,
        });
        await expect(
          repo.getRating(assignment.id, value as RatingSide),
        ).resolves.toBeUndefined();
      },
    );

    it("两个 saveRating（Promise.allSettled）抢同一 (assignmentId, raterSide)，只落一行（#480 并发缺口）", async () => {
      const assignment = await acceptedAssignment(repo, 1);
      const results = await Promise.allSettled(
        [5, 3].map((score) =>
          repo.saveRating({
            assignmentId: assignment.id,
            raterSide: "worker",
            raterId: "worker-1",
            rateeId: "requester-1",
            score,
            createdAt: PUBLISHED_AT,
          }),
        ),
      );
      // 不能假定哪一次胜出（PG 侧两条连接谁先提交不定）：恰好一次
      // 成功、一次转成 RatingAlreadyExistsError，不冒 500。
      const savedScores: number[] = [];
      const reasons: unknown[] = [];
      for (const result of results) {
        if (result.status === "fulfilled") {
          savedScores.push(result.value.score);
        } else {
          reasons.push(result.reason);
        }
      }
      expect(savedScores).toHaveLength(1);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toBeInstanceOf(RatingAlreadyExistsError);
      // 只落一行，读回的分数等于胜出那次
      expect((await repo.ratingSummaryFor("requester-1")).count).toBe(1);
      expect((await repo.getRating(assignment.id, "worker"))?.score).toBe(
        savedScores[0],
      );
    });

    it("getRating 读回和保存返回的对象改了不影响已存数据（两侧都是副本）", async () => {
      const assignment = await acceptedAssignment(repo, 1);
      const byWorker = await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      });
      // 改 saveRating 返回的对象。createdAt 用赋值改：浅拷贝下 Date 是
      // 共享引用，原地 setTime 会连正确实现一起改掉。
      byWorker.score = 1;
      byWorker.createdAt = new Date("2026-02-02T08:00:00.000Z");
      expect((await repo.getRating(assignment.id, "worker"))?.score).toBe(4);
      // 再改 getRating 读回的对象（抓 fake 直接返回内部对象的变异），
      // 后续读回与聚合仍是原值。
      const read = await repo.getRating(assignment.id, "worker");
      if (read === undefined) {
        throw new Error("getRating 意外返回 undefined");
      }
      read.score = 2;
      read.createdAt = new Date("2026-03-03T08:00:00.000Z");
      expect(await repo.getRating(assignment.id, "worker")).toEqual({
        id: byWorker.id,
        assignmentId: assignment.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 4,
        createdAt: PUBLISHED_AT,
      });
      expect(await repo.ratingSummaryFor("requester-1")).toEqual({
        average: 4,
        count: 1,
      });
    });

    it("listTierRules 返回默认四行（从低到高，等于 DEFAULT_TIER_RULES）", async () => {
      expect(await repo.listTierRules()).toEqual([...DEFAULT_TIER_RULES]);
    });

    it("listTierRules 读回的数组和元素改了不影响已存数据（都是副本）", async () => {
      // 第一次读回：改数组结构（pop，抓 fake 直接返回内部数组的变异）
      // 和元素字段（抓共享元素引用的变异）。
      const rules = await repo.listTierRules();
      rules.pop();
      rules[0]!.minCompletedJobs = 99;
      rules[0]!.minAverageRating = 1;
      rules[0]!.requiresCredential = true;
      // 第二次读回再改一个字段：重新读取仍是默认四行，说明数组与元素
      // 都是副本。
      const again = await repo.listTierRules();
      again[0]!.maxConcurrentAssignments = 99;
      expect(await repo.listTierRules()).toEqual([...DEFAULT_TIER_RULES]);
    });

    it("saveTierRules 整体替换：乱序传入也按档位从低到高读回新规则", async () => {
      try {
        const updated: TierRule[] = DEFAULT_TIER_RULES.map((rule) =>
          rule.tier === "skilled"
            ? {
                ...rule,
                minCompletedJobs: 7,
                minAverageRating: 3.5,
                maxConcurrentAssignments: 4,
              }
            : rule,
        );
        await repo.saveTierRules([...updated].reverse());
        expect(await repo.listTierRules()).toEqual(updated);
      } finally {
        // tier_rules 是迁移写入的配置，不进 truncateAll：改过要还原，
        // 否则会污染本文件后面的用例和其他测试文件。
        await repo.saveTierRules([...DEFAULT_TIER_RULES]);
      }
    });

    it("saveTierRules 拒绝非法规则（高一档完成单数门槛低于低一档）：抛错且不落库", async () => {
      const before = await repo.listTierRules();
      const invalid: TierRule[] = DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "senior" ? { ...rule, minCompletedJobs: 1 } : rule,
      );
      await expect(repo.saveTierRules(invalid)).rejects.toBeInstanceOf(
        TierRulesInvalidError,
      );
      expect(await repo.listTierRules()).toEqual(before);
    });

    it("workerTierStats 只数 accepted 的 Assignment", async () => {
      const first = await acceptedAssignment(repo, 1);
      const second = await acceptedAssignment(repo, 2);
      // 仍 grabbed 的不算完成单数
      await claimOrFail(repo, (await repo.saveJob(newJob(3))).id, "worker-1");
      // Requester 侧给 worker-1 的分才进平均：4 和 5 平均 4.5
      for (const [assignment, score] of [
        [first, 4],
        [second, 5],
      ] as const) {
        await repo.saveRating({
          assignmentId: assignment.id,
          raterSide: "requester",
          raterId: "requester-1",
          rateeId: "worker-1",
          score,
          createdAt: PUBLISHED_AT,
        });
      }
      expect(await repo.workerTierStats("worker-1")).toEqual({
        completedJobs: 2,
        averageRating: 4.5,
        ratingCount: 2,
      });
      // 没有 Assignment / 评分的 Worker（含不存在的 id）是零统计
      expect(await repo.workerTierStats("worker-2")).toEqual({
        completedJobs: 0,
        averageRating: null,
        ratingCount: 0,
      });
      expect(await repo.workerTierStats("missing")).toEqual({
        completedJobs: 0,
        averageRating: null,
        ratingCount: 0,
      });
    });

    // #977：Tier 统计只算 Requester 给 Worker 的分。同一用户（这里
    // worker-1）作为 Requester 发单、被 Worker 评到的 raterSide =
    // "worker" 评分不进 workerTierStats；ratingSummaryFor 行为不变、
    // 照计这一条（两个聚合口径不同）。
    it("workerTierStats 不计 raterSide = worker 的评分；ratingSummaryFor 仍照计", async () => {
      const first = await acceptedAssignment(repo, 1);
      const second = await acceptedAssignment(repo, 2);
      for (const [assignment, score] of [
        [first, 4],
        [second, 5],
      ] as const) {
        await repo.saveRating({
          assignmentId: assignment.id,
          raterSide: "requester",
          raterId: "requester-1",
          rateeId: "worker-1",
          score,
          createdAt: PUBLISHED_AT,
        });
      }
      // worker-1 作为 Requester 发单、worker-2 完成到 accepted（辅助
      // 函数 acceptedAssignment 写死了 worker-1 抢单，这里手写推进）
      const job = await repo.saveJob({ ...newJob(4), requesterId: "worker-1" });
      const claimed = await claimOrFail(repo, job.id, "worker-2");
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(accepted);
      await repo.saveRating({
        assignmentId: accepted.id,
        raterSide: "worker",
        raterId: "worker-2",
        rateeId: "worker-1",
        score: 1,
        createdAt: PUBLISHED_AT,
      });
      // 与加这条评分之前相同（上一用例的 4.5 / 2），completedJobs 也不变
      expect(await repo.workerTierStats("worker-1")).toEqual({
        completedJobs: 2,
        averageRating: 4.5,
        ratingCount: 2,
      });
      // ratingSummaryFor 行为不变：不分 side，多计这一条（4、5、1 平均）
      expect(await repo.ratingSummaryFor("worker-1")).toEqual({
        average: (4 + 5 + 1) / 3,
        count: 3,
      });
      // 边界：只收到过 raterSide = worker 评分的被评方（requester-1）——
      // workerTierStats 是零统计，ratingSummaryFor 照常计入。
      await repo.saveRating({
        assignmentId: first.id,
        raterSide: "worker",
        raterId: "worker-1",
        rateeId: "requester-1",
        score: 3,
        createdAt: PUBLISHED_AT,
      });
      expect(await repo.workerTierStats("requester-1")).toEqual({
        completedJobs: 0,
        averageRating: null,
        ratingCount: 0,
      });
      expect(await repo.ratingSummaryFor("requester-1")).toEqual({
        average: 3,
        count: 1,
      });
    });

    // 调用方传来的 workerId 直接进仓库（同 ratingSummaryFor，#325）：
    // 含 NUL 等控制字符的 id 在 PG 那侧是 invalid byte sequence 的 500，
    // 契约要求两个实现都按零统计返回、不抛错。
    it.each(controlChars)(
      "非法形状的 workerId（$label）：workerTierStats 返回零统计，不抛错",
      async ({ value }) => {
        await expect(repo.workerTierStats(value)).resolves.toEqual({
          completedJobs: 0,
          averageRating: null,
          ratingCount: 0,
        });
      },
    );

    // Worker Tier 输入的共用夹具：listWorkerTierInputs（#1611）与按 Worker
    // 窄读的 listWorkerTierInputsFor（#3864）共用同一份种子，两个方法的
    // 结果才比得出来。
    const ZERO_STATS = {
      completedJobs: 0,
      averageRating: null,
      ratingCount: 0,
    };
    const SUBMITTED_AT = new Date("2026-03-01T09:00:00.000Z");

    /** 一个有资料的 Worker；返回仓库分配的用户 id。 */
    async function workerWithProfile(phone: string): Promise<string> {
      const worker = await repo.createUser({ phone, role: "worker" });
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 15,
        categoryIds: ["moving"],
        equipment: [],
      });
      return worker.id;
    }

    /**
     * workerId 抢下第 n 张 Job 并推进到 accepted（acceptedAssignment
     * 写死了 worker-1）；requesterId 省略时用 newJob 自带的。
     */
    async function acceptJob(
      workerId: string,
      n: number,
      requesterId?: string,
    ): Promise<Assignment> {
      const job = await repo.saveJob(
        requesterId === undefined ? newJob(n) : { ...newJob(n), requesterId },
      );
      const claimed = await claimOrFail(repo, job.id, workerId);
      const accepted: Assignment = {
        ...claimed,
        status: "accepted",
        acceptedAt: new Date("2026-01-05T12:00:00.000Z"),
      };
      expect(
        await repo.transitionAssignment(
          accepted,
          preWithoutVariations("grabbed", 0),
        ),
      ).toEqual(accepted);
      return accepted;
    }

    /**
     * Tier 输入的种子，返回四个 Worker 的 id（外加 rated 那张仍 grabbed
     * 的 Assignment）：rated 有 2 张 accepted、Requester 给的 4 分和 5 分；
     * onlyProfile 只有资料；withCredentials 有 2 条 Credential（第一条
     * 审核过）；noProfile 有 2 张 accepted、1 条评分、1 条 Credential，但
     * 没有 Worker 资料。各条数据的理由见函数体里的注释。
     */
    async function seedTierWorkers(): Promise<{
      rated: string;
      onlyProfile: string;
      withCredentials: string;
      noProfile: string;
      /**
       * rated 那张仍 grabbed 的单：调用方要给 rated 再添一张完成单时，
       * 把它推进到 accepted（再抢新单会被进行中的它挡住）。
       */
      ratedGrabbed: Assignment;
    }> {
      const rated = await workerWithProfile("+64211234571");
      const onlyProfile = await workerWithProfile("+64211234572");
      const withCredentials = await workerWithProfile("+64211234573");
      const noProfile = (
        await repo.createUser({ phone: "+64211234574", role: "worker" })
      ).id;

      // rated：两张 accepted 的 Assignment、Requester 给的 4 分和 5 分
      //（完成 2 单、平均 4.5、2 条评分）。另有一张仍 grabbed 的单
      //（不算完成单数）；rated 同时作为 Requester 发单、被 Worker 评的
      // 1 分（raterSide = worker）不进 Tier 统计（#977）。
      const first = await acceptJob(rated, 71);
      const second = await acceptJob(rated, 72);
      const stillGrabbed = await repo.saveJob(newJob(73));
      const ratedGrabbed = await claimOrFail(repo, stillGrabbed.id, rated);
      const ratedAsRequester = await acceptJob(noProfile, 74, rated);

      // noProfile：有 2 张 accepted、1 条评分、1 条 Credential，但没有
      // Worker 资料，不在返回里。
      const unprofiledFirst = await acceptJob(noProfile, 75);
      await acceptJob(noProfile, 76);
      const ratings: Array<Omit<NewRating, "createdAt">> = [
        {
          assignmentId: first.id,
          raterSide: "requester",
          raterId: "requester-71",
          rateeId: rated,
          score: 4,
        },
        {
          assignmentId: second.id,
          raterSide: "requester",
          raterId: "requester-72",
          rateeId: rated,
          score: 5,
        },
        {
          assignmentId: ratedAsRequester.id,
          raterSide: "worker",
          raterId: noProfile,
          rateeId: rated,
          score: 1,
        },
        {
          assignmentId: unprofiledFirst.id,
          raterSide: "requester",
          raterId: "requester-75",
          rateeId: noProfile,
          score: 5,
        },
      ];
      for (const rating of ratings) {
        await repo.saveRating({ ...rating, createdAt: PUBLISHED_AT });
      }

      const electrician = await repo.createWorkerCredential({
        id: "wc-1611-1",
        workerId: withCredentials,
        typeId: "electrician",
        licenceNumber: "EW-1611-1",
        photoRef: "photo/wc-1611-1",
        status: "pending",
        submittedAt: SUBMITTED_AT,
      });
      const plumber = await repo.createWorkerCredential({
        id: "wc-1611-2",
        workerId: withCredentials,
        typeId: "plumber",
        licenceNumber: "PB-1611-2",
        photoRef: "photo/wc-1611-2",
        status: "pending",
        submittedAt: new Date(SUBMITTED_AT.getTime() + 60_000),
      });
      // 审核第一条：PG 里这次 UPDATE 把新行版本写到后面，批量读取不按
      // seq 排的话这个人的 Credential 会颠倒成 [plumber, electrician]。
      expect(
        await repo.reviewCredential(electrician.id, {
          status: "verified",
          expiresAt: new Date("2027-03-01T09:00:00.000Z"),
          reviewedBy: "operator-1",
          reviewedAt: SUBMITTED_AT,
        }),
      ).toMatchObject({ ok: true });
      await repo.createWorkerCredential({
        id: "wc-1611-3",
        workerId: noProfile,
        typeId: "electrician",
        licenceNumber: "EW-1611-3",
        photoRef: "photo/wc-1611-3",
        status: "pending",
        submittedAt: SUBMITTED_AT,
      });

      return { rated, onlyProfile, withCredentials, noProfile, ratedGrabbed };
    }

    // #1611：发布 / 加价重开时判「有没有 Priority 候选」要拿到全部 Worker
    // 的 Tier 输入。逐人调 workerTierStats + listWorkerCredentials 的查库
    // 次数随 Worker 数增长，这里一次取全；口径必须与逐人调用完全一致。
    describe("listWorkerTierInputs", () => {
      it("没有任何 Worker 资料时返回空数组", async () => {
        await expect(repo.listWorkerTierInputs()).resolves.toEqual([]);
      });

      it("有 accepted Assignment 和评分的人、只有资料没有统计的人、有 Credential 的人：每个人都是 { userId, stats, credentials }，与逐人 workerTierStats / listWorkerCredentials 相同；没有资料的人不在返回里", async () => {
        const { rated, onlyProfile, withCredentials } =
          await seedTierWorkers();

        const inputs = await repo.listWorkerTierInputs();
        // 返回的恰好是有资料的三个人（顺序不做保证）；noProfile 的
        // Assignment、评分、Credential 都不带。
        expect(inputs.map((input) => input.userId).sort()).toEqual(
          [onlyProfile, rated, withCredentials].sort(),
        );
        expect(
          inputs.flatMap((input) => input.credentials.map((c) => c.id)),
        ).toEqual(["wc-1611-1", "wc-1611-2"]);

        const byUser = new Map(inputs.map((input) => [input.userId, input]));
        // 每个人都与逐人调用逐字段相同（含 Credential 的顺序）。
        for (const userId of [rated, onlyProfile, withCredentials]) {
          expect(byUser.get(userId)).toEqual({
            userId,
            stats: await repo.workerTierStats(userId),
            credentials: await repo.listWorkerCredentials(userId),
          });
        }
        // 数值锚定——逐人与批量一起错时上面的相等断言不会红。
        expect(byUser.get(rated)?.stats).toEqual({
          completedJobs: 2,
          averageRating: 4.5,
          ratingCount: 2,
        });
        expect(byUser.get(onlyProfile)).toEqual({
          userId: onlyProfile,
          stats: ZERO_STATS,
          credentials: [],
        });
        expect(byUser.get(withCredentials)?.stats).toEqual(ZERO_STATS);
        // 顺序同 listWorkerCredentials（按插入顺序），审核过的排在原位。
        expect(
          byUser
            .get(withCredentials)
            ?.credentials.map((c) => [c.id, c.status]),
        ).toEqual([
          ["wc-1611-1", "verified"],
          ["wc-1611-2", "pending"],
        ]);

        // 读回的是副本：改它不影响已存数据（同 listWorkerCredentials）。
        for (const input of inputs) input.credentials.length = 0;
        const again = await repo.listWorkerTierInputs();
        expect(
          again.flatMap((input) => input.credentials.map((c) => c.id)),
        ).toEqual(["wc-1611-1", "wc-1611-2"]);
      });
    });

    // #3864：奖金候选页的 Tier 输入改成只查候选人（筛出候选之后再读），
    // 语义必须＝listWorkerTierInputs() 过滤到入参——名单与 CSV 输出不因为
    // 换了读法而变。「空数组不查库」只有 PG 能 spy，见
    // postgres-repository.test.ts。
    describe("listWorkerTierInputsFor", () => {
      it("空数组返回 []", async () => {
        await seedTierWorkers();
        await expect(repo.listWorkerTierInputsFor([])).resolves.toEqual([]);
      });

      it("同一份数据：逐字段等于 listWorkerTierInputs() 过滤到入参（含有评分的人、只有资料的人、有 Credential 的人）", async () => {
        const { rated, onlyProfile, withCredentials } =
          await seedTierWorkers();

        const ids = [onlyProfile, rated, withCredentials];
        const inputs = await repo.listWorkerTierInputsFor(ids);
        const all = await repo.listWorkerTierInputs();

        // 前置：整表读确实带着这三个人（否则下面的相等断言两边都空）。
        expect(all.map((input) => input.userId).sort()).toEqual(
          [...ids].sort(),
        );
        expect(inputs).toEqual(
          all.filter((input) => ids.includes(input.userId)),
        );
        // 数值锚定——两个方法一起错时上面的相等断言不会红。
        const byUser = new Map(inputs.map((input) => [input.userId, input]));
        expect(byUser.get(rated)).toEqual({
          userId: rated,
          stats: { completedJobs: 2, averageRating: 4.5, ratingCount: 2 },
          credentials: [],
        });
        expect(byUser.get(onlyProfile)).toEqual({
          userId: onlyProfile,
          stats: ZERO_STATS,
          credentials: [],
        });
        // Credential 同 listWorkerCredentials 的顺序（按插入顺序，审核过
        // 的排在原位）。
        expect(byUser.get(withCredentials)).toEqual({
          userId: withCredentials,
          stats: ZERO_STATS,
          credentials: await repo.listWorkerCredentials(withCredentials),
        });
        expect(
          byUser
            .get(withCredentials)
            ?.credentials.map((c) => [c.id, c.status]),
        ).toEqual([
          ["wc-1611-1", "verified"],
          ["wc-1611-2", "pending"],
        ]);
      });

      it("入参只是一部分 Worker：他们的统计与 Credential 不变，不在入参里的 Worker（含没资料的人）的 Assignment、评分、Credential 不进结果；没资料的 id 不返回，重复 id 只出一条", async () => {
        const { rated, withCredentials, noProfile, ratedGrabbed } =
          await seedTierWorkers();

        // outsider 不在入参里：有资料、2 张 accepted、1 条 1 分评分、
        // 1 条 Credential。他还作为 Requester 给 rated 完成的一张单打了
        // 3 分——评分按 ratee 归属，这一条要算进 rated（按 rater 过滤就丢）。
        const outsider = await workerWithProfile("+64211234575");
        const outsiderFirst = await acceptJob(outsider, 77);
        await acceptJob(outsider, 78);
        const ratedForOutsider: Assignment = {
          ...ratedGrabbed,
          status: "accepted",
          acceptedAt: new Date("2026-01-05T12:00:00.000Z"),
        };
        expect(
          await repo.transitionAssignment(
            ratedForOutsider,
            preWithoutVariations("grabbed", 0),
          ),
        ).toEqual(ratedForOutsider);
        const ratings: Array<Omit<NewRating, "createdAt">> = [
          {
            assignmentId: outsiderFirst.id,
            raterSide: "requester",
            raterId: "requester-77",
            rateeId: outsider,
            score: 1,
          },
          {
            assignmentId: ratedForOutsider.id,
            raterSide: "requester",
            raterId: outsider,
            rateeId: rated,
            score: 3,
          },
        ];
        for (const rating of ratings) {
          await repo.saveRating({ ...rating, createdAt: PUBLISHED_AT });
        }
        await repo.createWorkerCredential({
          id: "wc-3864-outsider",
          workerId: outsider,
          typeId: "electrician",
          licenceNumber: "EW-3864-outsider",
          photoRef: "photo/wc-3864-outsider",
          status: "pending",
          submittedAt: SUBMITTED_AT,
        });

        // 入参里混着重复的 id 与没资料的 id。
        const inputs = await repo.listWorkerTierInputsFor([
          withCredentials,
          noProfile,
          rated,
          withCredentials,
          "no-such-worker",
        ]);

        // 前置：整表读里有 outsider 和他的统计、Credential（不是没种上），
        // 没资料的 noProfile 照旧不在整表读里。
        const all = await repo.listWorkerTierInputs();
        expect(
          all.filter((input) => [outsider, noProfile].includes(input.userId)),
        ).toEqual([
          {
            userId: outsider,
            stats: { completedJobs: 2, averageRating: 1, ratingCount: 1 },
            credentials: [expect.objectContaining({ id: "wc-3864-outsider" })],
          },
        ]);
        expect(inputs.map((input) => input.userId).sort()).toEqual(
          [rated, withCredentials].sort(),
        );
        expect(inputs).toEqual(
          all.filter(
            (input) =>
              input.userId === rated || input.userId === withCredentials,
          ),
        );
        const byUser = new Map(inputs.map((input) => [input.userId, input]));
        // 3 张 accepted（种子的 2 张 + 替 outsider 完成的 1 张），评分
        // 4、5、3。
        expect(byUser.get(rated)).toEqual({
          userId: rated,
          stats: { completedJobs: 3, averageRating: 4, ratingCount: 3 },
          credentials: [],
        });
        expect(byUser.get(withCredentials)).toEqual({
          userId: withCredentials,
          stats: ZERO_STATS,
          credentials: await repo.listWorkerCredentials(withCredentials),
        });
      });

      it("读回的是副本：改返回值不动已存数据", async () => {
        const { rated, withCredentials } = await seedTierWorkers();
        const ids = [rated, withCredentials];
        const inputs = await repo.listWorkerTierInputsFor(ids);
        // 前置：确实读到了带统计的人与带 Credential 的人（否则改了个空）。
        expect(inputs).toHaveLength(2);
        const ratedInput = inputs.find((input) => input.userId === rated);
        expect(ratedInput?.stats.completedJobs).toBe(2);
        expect(
          inputs
            .find((input) => input.userId === withCredentials)
            ?.credentials.map((c) => c.id),
        ).toEqual(["wc-1611-1", "wc-1611-2"]);

        if (ratedInput === undefined) throw new Error("前置：没读到 rated");
        ratedInput.stats.completedJobs = 99;
        for (const input of inputs) input.credentials.length = 0;

        const again = await repo.listWorkerTierInputsFor(ids);
        expect(again).toHaveLength(2);
        const againByUser = new Map(
          again.map((input) => [input.userId, input]),
        );
        expect(againByUser.get(rated)?.stats).toEqual({
          completedJobs: 2,
          averageRating: 4.5,
          ratingCount: 2,
        });
        expect(
          againByUser.get(withCredentials)?.credentials.map((c) => c.id),
        ).toEqual(["wc-1611-1", "wc-1611-2"]);
      });
    });

    it("appendLedgerEntry 分配 id；listLedgerEntries 按插入顺序返回（含无 jobId 的条目）", async () => {
      const withJob = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "charge for job-1",
      } satisfies NewLedgerEntry);
      expect(typeof withJob.id).toBe("string");

      const withoutJob = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 1_000),
        from: "SECURED:job-1",
        to: "PAYABLE:worker-1",
        amount: 12_345,
        memo: "acceptance transfer for job-1",
      } satisfies NewLedgerEntry);

      expect(await repo.listLedgerEntries()).toEqual([withJob, withoutJob]);
    });

    // #3572：按单读分录，语义与「整表读后按 e.jobId 过滤」逐条一致——
    // 按 seq 升序（= 插入顺序）、不带 jobId 的分录不返回、别的 Job 的
    // 分录不混进来。分录交错写入，锁「按 seq 排」而不是「按 Job 分块」。
    it("listLedgerEntriesForJob / listLedgerEntriesForJobs 只返回这些 Job 的分录：seq 升序、无 jobId 与别的 Job 的分录不出现（#3572）", async () => {
      const job1Charge = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "charge for job-1",
      } satisfies NewLedgerEntry);
      const job2Charge = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 1_000),
        from: "REQUESTER:requester-1",
        to: "SECURED:job-2",
        amount: 20_000,
        jobId: "job-2",
        memo: "charge for job-2",
      } satisfies NewLedgerEntry);
      const job1Acceptance = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 2_000),
        from: "SECURED:job-1",
        to: "PAYABLE:worker-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "acceptance transfer for job-1",
      } satisfies NewLedgerEntry);
      // 无 jobId 的分录（Service Fee 一类）：哪个 Job 的按单读都不返回。
      await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 3_000),
        from: "SECURED:job-2",
        to: "FEE",
        amount: 2_000,
        memo: "service fee without job",
      } satisfies NewLedgerEntry);
      const job2Refund = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 4_000),
        from: "SECURED:job-2",
        to: "REQUESTER:requester-1",
        amount: 5_000,
        jobId: "job-2",
        memo: "refund for job-2",
      } satisfies NewLedgerEntry);

      // 前置：五条都写进去了（过滤不是因为不存在）。
      const all = await repo.listLedgerEntries();
      expect(all).toHaveLength(5);

      // 与「整表读后按 jobId 过滤」完全一致（含顺序）。
      expect(await repo.listLedgerEntriesForJob("job-1")).toEqual(
        all.filter((e) => e.jobId === "job-1"),
      );
      expect(
        (await repo.listLedgerEntriesForJob("job-2")).map((e) => e.id),
      ).toEqual([job2Charge.id, job2Refund.id]);
      expect(
        (await repo.listLedgerEntriesForJobs(["job-1", "job-2"])).map(
          (e) => e.id,
        ),
      ).toEqual([
        job1Charge.id,
        job2Charge.id,
        job1Acceptance.id,
        job2Refund.id,
      ]);
      expect(await repo.listLedgerEntriesForJobs(["job-1", "job-2"])).toEqual(
        all.filter((e) => e.jobId === "job-1" || e.jobId === "job-2"),
      );
      // 形状合法但不存在的 Job：返回 []（不要求是 UUID）。
      expect(await repo.listLedgerEntriesForJob("job-9")).toEqual([]);
      expect(await repo.listLedgerEntriesForJobs(["job-9"])).toEqual([]);
    });

    // 空数组不查库、返回 []；形状非法的 id（控制字符、斜杠、全角斜杠、
    // 空串、超长串）忽略——全部非法时同样返回 []；单读非法 jobId 同
    // 口径（#3572）。
    it.each([
      { jobIds: [], label: "空数组" },
      {
        jobIds: ["\u0000job", "job/1", "job／1", "", "x".repeat(129)],
        label: "全非法",
      },
    ])("listLedgerEntriesForJobs 对 $label 的 jobIds 返回 []", async ({ jobIds }) => {
      expect(await repo.listLedgerEntriesForJobs(jobIds)).toEqual([]);
    });

    it.each(controlChars)(
      "非法形状的 jobId（$label）：listLedgerEntriesForJob 返回 []，不抛错",
      async ({ value }) => {
        await expect(repo.listLedgerEntriesForJob(value)).resolves.toEqual([]);
      },
    );

    it.each(slashBackslash)(
      "斜杠与反斜杠的 jobId（$label）：listLedgerEntriesForJob 返回 []，不抛错",
      async ({ value }) => {
        await expect(repo.listLedgerEntriesForJob(value)).resolves.toEqual([]);
      },
    );

    it.each(nonAsciiLookalikes)(
      "非 ASCII 近形字符的 jobId（$label）：listLedgerEntriesForJob 返回 []，不抛错",
      async ({ value }) => {
        await expect(repo.listLedgerEntriesForJob(value)).resolves.toEqual([]);
      },
    );

    it.each(emptyAndLong)(
      "空串与超长串的 jobId（$label）：listLedgerEntriesForJob 返回 []，不抛错",
      async ({ value }) => {
        await expect(repo.listLedgerEntriesForJob(value)).resolves.toEqual([]);
      },
    );

    it.each(nonStrings)(
      "非字符串的 jobId（$label）：listLedgerEntriesForJob 返回 []，不抛错",
      async ({ value }) => {
        await expect(
          repo.listLedgerEntriesForJob(value as string),
        ).resolves.toEqual([]);
      },
    );

    // 混合合法与非法的 jobIds：非法的忽略，合法的照常查出（#3572）。
    it("listLedgerEntriesForJobs 对混合合法与非法的 jobIds 忽略非法、查出合法 id 的 Job", async () => {
      const charge = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        amount: 10_000,
        jobId: "job-1",
        memo: "charge for job-1",
      } satisfies NewLedgerEntry);
      expect(
        (await repo.listLedgerEntriesForJobs([
          "\u0000job",
          "job/1",
          "",
          "job-1",
        ])).map((e) => e.id),
      ).toEqual([charge.id]);
    });

    // #3574：按账户读分录，语义与「整表读后按 e.from / e.to 在 accounts
    // 里过滤」逐条一致——按 seq 升序（= 插入顺序）、from 与 to 都命中
    // 只返回一次、不带 jobId 的分录（打款、Recovery、Bonus）也在其中、
    // 别的账户的分录不混进来。账户名含 FEE、BONUS 等固定名，不做 id
    // 形状过滤。
    it("listLedgerEntriesForAccounts 返回 from 或 to 命中的分录：seq 升序、无 jobId 的分录包含、from 与 to 都命中只返回一次、别的账户不出现（#3574）", async () => {
      const worker = "worker-1";
      // 下面查询的 accounts 同时含 BONUS 和 PAYABLE:worker-1，这条 from、
      // to 都命中，锁住「只返回一次」。
      const bonus = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "BONUS",
        to: `PAYABLE:${worker}`,
        amount: 4_500,
        memo: "additional bonus",
      } satisfies NewLedgerEntry);
      const acceptance = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 1_000),
        from: "SECURED:job-1",
        to: `PAYABLE:${worker}`,
        amount: 10_000,
        jobId: "job-1",
        memo: "acceptance transfer for job-1",
      } satisfies NewLedgerEntry);
      // 不带 jobId 的 Recovery 分录（PAYABLE:worker-1 → RECOVERY:worker-1）。
      const recovery = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 2_000),
        from: `PAYABLE:${worker}`,
        to: `RECOVERY:${worker}`,
        amount: 10_000,
        memo: "recovery hold",
      } satisfies NewLedgerEntry);
      const payout = await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 3_000),
        from: `PAYABLE:${worker}`,
        to: `PAYOUT_PENDING:${worker}`,
        amount: 4_500,
        memo: "payout without job",
      } satisfies NewLedgerEntry);
      // 别的账户的分录：from、to 都不在查询列表里。
      await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 4_000),
        from: "SECURED:job-2",
        to: "PAYABLE:worker-2",
        amount: 20_000,
        jobId: "job-2",
        memo: "acceptance transfer for job-2",
      } satisfies NewLedgerEntry);

      // 前置：五条都写进去了（过滤不是因为不存在）。
      const all = await repo.listLedgerEntries();
      expect(all).toHaveLength(5);

      const accounts = [`PAYABLE:${worker}`, "BONUS"];
      // 与「整表读后按 from / to 过滤」完全一致（含顺序）。
      expect(await repo.listLedgerEntriesForAccounts(accounts)).toEqual(
        all.filter(
          (e) => accounts.includes(e.from) || accounts.includes(e.to),
        ),
      );
      expect(
        (await repo.listLedgerEntriesForAccounts(accounts)).map((e) => e.id),
      ).toEqual([bonus.id, acceptance.id, recovery.id, payout.id]);
      // accounts 里有重复账户：结果与去重后一致（不重复返回）。
      expect(
        await repo.listLedgerEntriesForAccounts([
          `PAYABLE:${worker}`,
          "BONUS",
          `PAYABLE:${worker}`,
        ]),
      ).toEqual(await repo.listLedgerEntriesForAccounts(accounts));
      // 形状合法但不存在的账户：返回 []。
      expect(
        await repo.listLedgerEntriesForAccounts(["PAYABLE:worker-9"]),
      ).toEqual([]);
      // 固定账户名 FEE 也能查（不做 id 形状过滤）。
      await repo.appendLedgerEntry({
        at: new Date(PUBLISHED_AT.getTime() + 5_000),
        from: "SECURED:job-2",
        to: "FEE",
        amount: 2_000,
        memo: "service fee",
      } satisfies NewLedgerEntry);
      expect(
        (await repo.listLedgerEntriesForAccounts(["FEE"])).map((e) => e.id),
      ).toEqual(
        (await repo.listLedgerEntries())
          .filter((e) => e.from === "FEE" || e.to === "FEE")
          .map((e) => e.id),
      );
    });

    // 空数组不查库、返回 []（#3574）：调用方没有账户可查时连库都不碰。
    it("listLedgerEntriesForAccounts 对空数组返回 []", async () => {
      await expect(
        repo.listLedgerEntriesForAccounts([]),
      ).resolves.toEqual([]);
    });

    // #3863：奖金候选页的 GUARANTEE 退款分录按当月时间窗窄读，不再读
    // GUARANTEE 账户的全部历史。口径与 core 条件 4 的质保一半逐条一致
    //（app/core/bonus-candidates.ts）：from = GUARANTEE、to 以
    // `REQUESTER:` 开头、带 jobId、at 落在半开区间 [from, to)。不该返回
    // 的分录里，Recovery 记回（to = GUARANTEE）与返修费（to = PAYABLE）
    // 带着同一个 jobId、落在同一个月，按账户读（#3574）会把它们带进来。
    it("listGuaranteeRefundEntriesBetween：窗口内 GUARANTEE → REQUESTER:* 且带 jobId 的分录按 seq 升序返回；等于 from 命中，前一刻、等于 to、to = GUARANTEE、to 非 REQUESTER、无 jobId 的不返回（#3863）", async () => {
      const from = new Date("2026-10-31T11:00:00.000Z");
      const to = new Date("2026-11-30T11:00:00.000Z");
      const inWindow = new Date("2026-11-15T20:00:00.000Z");
      const append = (entry: {
        at: Date;
        from: string;
        to: string;
        jobId?: string;
        memo: string;
      }) =>
        repo.appendLedgerEntry({ amount: 1_000, ...entry } satisfies NewLedgerEntry);

      // 先写窗口中段的一条，再写恰好等于 from 的一条：at 的先后与写入
      // 先后相反，返回顺序必须是 seq 升序（= 写入顺序），不是按 at 排。
      const middle = await append({
        at: inWindow,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        jobId: "job-mid",
        memo: "guarantee refund",
      });
      // 恰好等于 from：命中（半开区间的左端）。
      const atFrom = await append({
        at: from,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        jobId: "job-edge",
        memo: "guarantee refund at from",
      });
      // 窗口内最后一刻（to - 1ms）：命中。
      const lastMoment = await append({
        at: new Date(to.getTime() - 1),
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        jobId: "job-last",
        memo: "guarantee refund before to",
      });
      // 前一刻（from - 1ms）：窗口外。
      const beforeFrom = await append({
        at: new Date(from.getTime() - 1),
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        jobId: "job-before",
        memo: "guarantee refund before from",
      });
      // 恰好等于 to：窗口外（< 不是 ≤）。
      const atTo = await append({
        at: to,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        jobId: "job-at-to",
        memo: "guarantee refund at to",
      });
      // to = GUARANTEE：质保赔付同刻的 Recovery 记回，带同一个 jobId。
      const recovery = await append({
        at: inWindow,
        from: "RECOVERY:worker-1",
        to: "GUARANTEE",
        jobId: "job-gua",
        memo: "recovery for guarantee payout",
      });
      // to 非 REQUESTER：平台出资返修费，带 jobId。
      const repair = await append({
        at: inWindow,
        from: "GUARANTEE",
        to: "PAYABLE:worker-1",
        jobId: "job-repair",
        memo: "repair fee payout",
      });
      // to 只是 REQUESTER、不带冒号的近形账户名。
      const lookalike = await append({
        at: inWindow,
        from: "GUARANTEE",
        to: "REQUESTER",
        jobId: "job-lookalike",
        memo: "lookalike requester account",
      });
      // 无 jobId。
      const noJob = await append({
        at: inWindow,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        memo: "guarantee refund without job",
      });
      // from 不是 GUARANTEE：托管资金全退 SECURED → REQUESTER:*，带
      // jobId、同在窗口内。
      const securedRefund = await append({
        at: inWindow,
        from: "SECURED:job-sec",
        to: "REQUESTER:requester-1",
        jobId: "job-sec",
        memo: "full refund from secured",
      });

      // 前置：十条都写进去了（不返回不是因为没写上）。
      const all = await repo.listLedgerEntries();
      expect(all).toHaveLength(10);

      // 与「整表读后按口径过滤」逐条一致（含顺序）。
      const result = await repo.listGuaranteeRefundEntriesBetween(from, to);
      expect(result).toEqual(
        all.filter(
          (e) =>
            e.from === "GUARANTEE" &&
            e.to.startsWith("REQUESTER:") &&
            e.jobId !== undefined &&
            from <= e.at &&
            e.at < to,
        ),
      );
      // 只有窗口内的三条，按 seq 升序；前一刻、恰好 to、Recovery 记回、
      // 返修费、近形账户、无 jobId、SECURED 全退七条都不在。
      expect(result.map((e) => e.id)).toEqual([middle.id, atFrom.id, lastMoment.id]);
      expect(result).toEqual([middle, atFrom, lastMoment]);

      // 窗口挪到没有分录的三天（from + 2 天起）：返回 []，窗口确实生效。
      const emptyFrom = new Date(from.getTime() + 2 * 86_400_000);
      const emptyTo = new Date(from.getTime() + 3 * 86_400_000);
      await expect(
        repo.listGuaranteeRefundEntriesBetween(emptyFrom, emptyTo),
      ).resolves.toEqual([]);
    });

    // #1017：Additional Bonus 记录与账本条目同一事务写入。fake 不查
    // 外键、PG 查，所以先建 worker 和 operator 两个用户；失败回滚不在
    // 契约里测（注入手段两边不同），fake 在 app/core/fakes.test.ts、
    // PG 在 app/db/postgres-repository.test.ts 各测各的。
    it("recordAdditionalBonus 分配 id；账本多一条 BONUS → PAYABLE:<workerId>（无 jobId，memo 含记录 id）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234501",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234502",
        role: "operator",
        operatorPermission: "finance",
      });

      const { bonus, entry } = await repo.recordAdditionalBonus({
        workerId: worker.id,
        amount: 4_500,
        reason: "Tier: senior, weekly reward",
        operatorId: operator.id,
        at: PUBLISHED_AT,
        idempotencyKey: null,
      });
      expect(typeof bonus.id).toBe("string");
      expect(bonus).toEqual({
        id: bonus.id,
        workerId: worker.id,
        amount: 4_500,
        reason: "Tier: senior, weekly reward",
        operatorId: operator.id,
        at: PUBLISHED_AT,
        idempotencyKey: null,
      });

      const entries = await repo.listLedgerEntries();
      expect(entries).toEqual([entry]);
      expect(entry.from).toBe("BONUS");
      expect(entry.to).toBe(`PAYABLE:${worker.id}`);
      expect(entry.amount).toBe(4_500);
      expect(entry.jobId).toBeUndefined();
      expect(entry.memo).toContain(bonus.id);
      expect(entry.at).toEqual(PUBLISHED_AT);
    });

    // 幂等键（#1222）：同一非空键第二次抛 AdditionalBonusDuplicateError，
    // 第二笔整体回滚（记录和账本都不留）；Bonus 记录条数 port 上没有
    // 读取接口，fake 侧在 app/core/fakes.test.ts、PG 侧在
    // app/db/postgres-repository.test.ts 各测各的。
    it("recordAdditionalBonus 同一 idempotencyKey 第二次抛 AdditionalBonusDuplicateError；账本仍只有第一笔", async () => {
      const worker = await repo.createUser({
        phone: "+64211234600",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234601",
        role: "operator",
        operatorPermission: "finance",
      });
      const input = {
        workerId: worker.id,
        amount: 4_500,
        reason: "Tier: senior, weekly reward",
        operatorId: operator.id,
        at: PUBLISHED_AT,
        idempotencyKey: "bonus-2026-W51-worker",
      };

      const first = await repo.recordAdditionalBonus(input);
      expect(first.bonus.idempotencyKey).toBe("bonus-2026-W51-worker");
      await expect(
        repo.recordAdditionalBonus(input),
      ).rejects.toBeInstanceOf(AdditionalBonusDuplicateError);

      // 第二笔整体回滚：账本仍只有一条，memo 是第一笔的记录 id
      const entries = await repo.listLedgerEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0].memo).toContain(first.bonus.id);
    });

    it("recordAdditionalBonus 幂等键为 null 的多笔互不冲突，各记一笔；读出的记录都带 idempotencyKey: null", async () => {
      const worker = await repo.createUser({
        phone: "+64211234602",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234603",
        role: "operator",
        operatorPermission: "finance",
      });
      const base = {
        workerId: worker.id,
        amount: 4_500,
        reason: "Tier: senior, weekly reward",
        operatorId: operator.id,
        at: PUBLISHED_AT,
        idempotencyKey: null,
      };

      // 连续三次同为 null 也互不冲突（查重漏了「键为 null 不查」时，
      // 两个 null 会被当成同一个键）
      const first = await repo.recordAdditionalBonus(base);
      const second = await repo.recordAdditionalBonus(base);
      const third = await repo.recordAdditionalBonus(base);
      expect(
        new Set([first.bonus.id, second.bonus.id, third.bonus.id]).size,
      ).toBe(3);

      // 属性总在且为 null（#1281）：适配器漏映射时读出 undefined，这里变红
      for (const { bonus } of [first, second, third]) {
        expect(bonus).toHaveProperty("idempotencyKey", null);
      }
      expect(await repo.listLedgerEntries()).toHaveLength(3);
    });

    it("recordGatewayRefund 落记录后 id 出现在 listGatewayRefundEntryIds；同一 id 重复记录不报错、不重复", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      expect((await repo.listGatewayRefundEntryIds()).size).toBe(0);

      const record = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        reference: "refund-1",
      };
      await repo.recordGatewayRefund(record);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );

      // 幂等：同一分录重复落记录不报错，set 里仍只有这一个 id
      await repo.recordGatewayRefund(record);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );
    });

    // #1036：退款分录超出 PaymentIntent 可退余额、没退出去的那部分记进
    // gateway_refund_shortfalls（终止状态，等人工处理）。它不是退款，所以
    // 分录要进「已处理」集合（下一轮不再重试），但不能出现在已退记录里。
    it("只有差额记录：id 出现在 listGatewayRefundEntryIds，listGatewayRefunds 为空；同一 id 重复写不报错、不重复", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      expect((await repo.listGatewayRefundEntryIds()).size).toBe(0);

      const shortfall = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        entryAmount: 12_345,
        refundedAmount: 10_000,
        shortfall: 2_345,
      };
      await repo.recordGatewayRefundShortfall(shortfall);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );
      expect(await repo.listGatewayRefunds()).toEqual([]);

      // 幂等：同一分录重复写差额不报错，集合里仍只有这一个 id
      await repo.recordGatewayRefundShortfall(shortfall);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );
    });

    // #1036：退款封顶到 PaymentIntent 可退余额之前，要先按 PaymentIntent
    // 汇总出已经退了多少，所以要能读出 gateway_refunds 的全部记录。
    it("只有退款记录：listGatewayRefunds 精确等于写入的记录，集合只有这些 id", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      expect(await repo.listGatewayRefunds()).toEqual([]);

      const record = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        reference: "refund-1",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefund(record);
      expect(await repo.listGatewayRefunds()).toEqual([record]);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );

      // 同一分录重复落、金额和 reference 不同：保留第一次。按 PaymentIntent
      // 汇总已退金额（7a-4）依赖这一点，覆盖写会把已退金额算错。
      await repo.recordGatewayRefund({
        ...record,
        amount: 1,
        reference: "refund-1-retry",
      });
      expect(await repo.listGatewayRefunds()).toEqual([record]);

      // 多条记录全部读出（不是只读第一条），每条的字段原样带回
      const other = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-2",
        to: "REQUESTER:requester-1",
        amount: 7_000,
        jobId: "job-2",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const otherRecord = {
        ledgerEntryId: other.id,
        jobId: "job-2",
        paymentIntentId: "pi_test_2",
        amount: 7_000,
        reference: "refund-2",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefund(otherRecord);

      // 端口不约定顺序：先断言条数，再逐条比对
      const listed = await repo.listGatewayRefunds();
      expect(listed).toHaveLength(2);
      expect(listed).toContainEqual(record);
      expect(listed).toContainEqual(otherRecord);
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id, other.id]),
      );
    });

    // #1036：一条分录封顶后退出去一部分（退款记录），剩下的记成差额。
    // 两张表都指向这条分录，集合里只能算一个，已退金额也不能丢。
    it("同一分录在两张表里都有：集合里只有这一个 id，已退记录仍只有这条退款", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const record = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        reference: "refund-1",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefund(record);
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        entryAmount: 15_000,
        refundedAmount: 12_345,
        shortfall: 2_655,
      });

      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([entry.id]),
      );
      expect(await repo.listGatewayRefunds()).toEqual([record]);
    });

    // #1873：Requester 详情页要按每条退款分录的网关结果显示 Refunded /
    // Refund processing，按 Job 一次查出两边的记录（#1101 查库次数约定：
    // 查询次数不随全表数据量增长，InMemory 与 PG 同契约）。
    it("listGatewayRefundOutcomes 只返回给定 Job 的退款与差额记录；空 jobIds 返回空结果", async () => {
      const refundedEntry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const refund = {
        ledgerEntryId: refundedEntry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        reference: "refund-1",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefund(refund);
      const shortfallEntry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-2",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-2",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const shortfall = {
        ledgerEntryId: shortfallEntry.id,
        jobId: "job-2",
        paymentIntentId: "pi_test_2",
        entryAmount: 15_000,
        refundedAmount: 10_000,
        shortfall: 5_000,
      };
      await repo.recordGatewayRefundShortfall(shortfall);

      // 别的 Job 的两类记录：查询结果里都不该出现
      const otherEntry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-3",
        to: "REQUESTER:requester-1",
        amount: 1_000,
        jobId: "job-3",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefund({
        ledgerEntryId: otherEntry.id,
        jobId: "job-3",
        paymentIntentId: "pi_test_3",
        amount: 1_000,
        reference: "refund-3",
      });
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: otherEntry.id,
        jobId: "job-3",
        paymentIntentId: "pi_test_3",
        entryAmount: 1_000,
        refundedAmount: 0,
        shortfall: 1_000,
      });

      const outcomes = await repo.listGatewayRefundOutcomes([
        "job-1",
        "job-2",
      ]);
      expect(outcomes.refunds).toEqual([refund]);
      expect(outcomes.shortfalls).toEqual([shortfall]);

      // 查别的 Job：只返回那一 Job 的记录
      const onlyOther = await repo.listGatewayRefundOutcomes(["job-3"]);
      expect(onlyOther.refunds).toHaveLength(1);
      expect(onlyOther.refunds[0].ledgerEntryId).toBe(otherEntry.id);
      expect(onlyOther.shortfalls).toHaveLength(1);
      expect(onlyOther.shortfalls[0].ledgerEntryId).toBe(otherEntry.id);

      // 空数组直接返回空结果
      expect(await repo.listGatewayRefundOutcomes([])).toEqual({
        refunds: [],
        shortfalls: [],
      });

      // 非法形状的 id（控制字符、斜杠、非 ASCII 近形字符）按查无处理，
      // 与 getJobTitles 一类的按 id 批量读同语义
      expect(
        await repo.listGatewayRefundOutcomes([
          "job\u00001",
          "job/1",
          "job／1",
        ]),
      ).toEqual({ refunds: [], shortfalls: [] });
    });

    // #1852 部分 4：一条分录封顶后退出去一部分（退款记录）、剩下的记成
    // 差额，页面按分录聚合时两边都要拿到才判断得出「部分退款」。
    it("同一分录同时有退款和差额记录：listGatewayRefundOutcomes 两边都返回", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const refund = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        amount: 12_345,
        reference: "refund-1",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefund(refund);
      const shortfall = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_test_1",
        entryAmount: 15_000,
        refundedAmount: 12_345,
        shortfall: 2_655,
      };
      await repo.recordGatewayRefundShortfall(shortfall);

      const outcomes = await repo.listGatewayRefundOutcomes(["job-1"]);
      expect(outcomes.refunds).toEqual([refund]);
      expect(outcomes.shortfalls).toEqual([shortfall]);
    });

    // #2946：读侧按退款号把 gateway_refund_events 里的最新状态带出来
    //（gatewayStatus），详情页据此区分「已退」与「退款处理中」。没有
    // 事件行时不放键（undefined 与缺键 toEqual 同形，与 PG 的 null 同义）。
    it("listGatewayRefundOutcomes / listGatewayRefundParts 带退款事件的最新状态：有事件行时带 gatewayStatus、没有时不带，别的退款号的事件不串", async () => {
      // 一条分录最多一条未作废退款（#2342 部分唯一索引）：三条原路径
      // 记录各用一条分录
      const entry = (n: number) =>
        repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:job-1`,
          to: "REQUESTER:requester-1",
          amount: 12_345,
          jobId: "job-1",
          memo: `Refund Secured Amount ${n}`,
        } satisfies NewLedgerEntry);
      const priceEntry = await entry(1);
      const partEntry = await entry(2);
      const record = (
        entryId: string,
        reference: string,
        paymentIntentId: string,
      ): {
        ledgerEntryId: string;
        jobId: string;
        paymentIntentId: string;
        amount: number;
        reference: string;
        createdAt: Date;
      } => ({
        ledgerEntryId: entryId,
        jobId: "job-1",
        paymentIntentId,
        amount: 12_345,
        reference,
        createdAt: PUBLISHED_AT,
      });
      // 原路径三条：pending、succeeded、没有事件行
      await repo.recordGatewayRefund(
        record(priceEntry.id, "re_st_pending", "pi_1"),
      );
      await repo.recordGatewayRefund(
        record((await entry(3)).id, "re_st_succeeded", "pi_1"),
      );
      await repo.recordGatewayRefund(
        record((await entry(4)).id, "re_st_none", "pi_1"),
      );
      // 拆分路径两条（同一分录拆到两笔 PI）：pending、没有事件行
      await repo.recordGatewayRefundPart({
        ...record(partEntry.id, "re_st_part_pending", "pi_first"),
        createdAt: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundPart({
        ...record(partEntry.id, "re_st_part_none", "pi_top_up"),
        createdAt: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundEvent({
        refundId: "re_st_pending",
        paymentIntentId: "pi_1",
        amount: 12_345,
        origin: "platform",
        status: "pending",
        at: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundEvent({
        refundId: "re_st_succeeded",
        paymentIntentId: "pi_1",
        amount: 12_345,
        origin: "platform",
        status: "succeeded",
        at: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundEvent({
        refundId: "re_st_part_pending",
        paymentIntentId: "pi_first",
        amount: 12_345,
        origin: "platform",
        status: "pending",
        at: PUBLISHED_AT,
      });
      // 别的退款号（别的 Job）的事件不串进来
      await repo.recordGatewayRefundEvent({
        refundId: "re_st_other",
        paymentIntentId: "pi_9",
        amount: 1,
        origin: "platform",
        status: "succeeded",
        at: PUBLISHED_AT,
      });

      const outcomes = await repo.listGatewayRefundOutcomes(["job-1"]);
      const byReference = new Map(
        outcomes.refunds.map((row) => [row.reference, row]),
      );
      expect(byReference.get("re_st_pending")?.gatewayStatus).toBe("pending");
      expect(byReference.get("re_st_succeeded")?.gatewayStatus).toBe(
        "succeeded",
      );
      expect(byReference.get("re_st_none")?.gatewayStatus).toBeUndefined();

      const parts = await repo.listGatewayRefundParts(["job-1"]);
      const partByReference = new Map(
        parts.map((row) => [row.reference, row]),
      );
      expect(partByReference.get("re_st_part_pending")?.gatewayStatus).toBe(
        "pending",
      );
      expect(partByReference.get("re_st_part_none")?.gatewayStatus).toBeUndefined();
    });

    // #2946：按退款号查所属 Job（#2947 的 webhook 入口用），先原路径
    // 再拆分路径，只认未作废的行；查不到（未知、已作废、形状非法）返回
    // undefined。
    it("findGatewayRefundJobId：按退款号返回所属 Job，已作废 / 未知 / 形状非法查无", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_1",
        amount: 8_000,
        reference: "re_find_main",
        createdAt: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundPart({
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_top_up",
        amount: 4_345,
        reference: "re_find_part",
        createdAt: PUBLISHED_AT,
      });

      expect(await repo.findGatewayRefundJobId("re_find_main")).toBe("job-1");
      expect(await repo.findGatewayRefundJobId("re_find_part")).toBe("job-1");
      expect(await repo.findGatewayRefundJobId("re_find_missing")).toBeUndefined();

      // 作废后（#2342：行不删、只置 voided_at）退款号查无
      expect(
        await repo.voidGatewayRefund({
          ledgerEntryId: entry.id,
          refundId: "re_find_main",
          operatorId: "operator-1",
          reason: "refund.failed 后作废重派",
          at: PUBLISHED_AT,
        }),
      ).toBe(true);
      expect(await repo.findGatewayRefundJobId("re_find_main")).toBeUndefined();
      // 拆分路径的那笔不受影响
      expect(await repo.findGatewayRefundJobId("re_find_part")).toBe("job-1");

      // 形状非法的退款号（控制字符、斜杠、非 ASCII 近形字符）按查无
      // 处理，不发 SQL、不抛 500
      expect(await repo.findGatewayRefundJobId("re\u00001")).toBeUndefined();
      expect(await repo.findGatewayRefundJobId("re/1")).toBeUndefined();
      expect(await repo.findGatewayRefundJobId("re／1")).toBeUndefined();
      expect(await repo.findGatewayRefundJobId("")).toBeUndefined();
    });

    // #2042（ADR 0018）：退款按资金来源退，一条分录可拆到首次付款和几笔
    // Top-up 上，gateway_refund_parts 按 (ledgerEntryId, paymentIntentId)
    // 幂等记录每笔付款退了多少。
    it("recordGatewayRefundPart 落一条拆分后 listGatewayRefundParts 按 Job 查到", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const part = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_first",
        amount: 12_345,
        reference: "re_part_1",
        createdAt: PUBLISHED_AT,
      };
      const saved = await repo.recordGatewayRefundPart(part);
      expect(saved).toEqual(part);

      expect(await repo.listGatewayRefundParts(["job-1"])).toEqual([part]);
      // 别的 Job 查不到这条
      expect(await repo.listGatewayRefundParts(["job-2"])).toEqual([]);
    });

    it("同一 (ledgerEntryId, paymentIntentId) 换金额再写幂等：返回第一次的记录、金额不变", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const first = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_first",
        amount: 12_345,
        reference: "re_first",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefundPart(first);
      // 同一组键再写：换金额、参考号、时间，都不覆盖第一次的记录
      const second = await repo.recordGatewayRefundPart({
        ...first,
        amount: 1,
        reference: "re_second",
        createdAt: new Date("2026-06-01T08:00:00.000Z"),
      });
      expect(second).toEqual(first);

      const listed = await repo.listGatewayRefundParts(["job-1"]);
      expect(listed).toEqual([first]);
      expect(listed[0].amount).toBe(12_345);
    });

    it("同一分录拆到多笔 PaymentIntent：每笔一条记录、都能查到", async () => {
      const entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const onTopUp = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_top_up",
        amount: 5_000,
        reference: "re_top_up",
        createdAt: PUBLISHED_AT,
      };
      const onFirst = {
        ledgerEntryId: entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_first",
        amount: 10_000,
        reference: "re_first",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefundPart(onTopUp);
      await repo.recordGatewayRefundPart(onFirst);

      // 端口不约定顺序：先断言条数，再逐条比对
      const listed = await repo.listGatewayRefundParts(["job-1"]);
      expect(listed).toHaveLength(2);
      expect(listed).toContainEqual(onTopUp);
      expect(listed).toContainEqual(onFirst);
    });

    // #2088：拆分路径只写 parts，合计满额即整条分录处理完——已处理
    // 集合要把它并进来，退款派发才不会每轮把它（和它的 Job）重新查出
    // 来再算一遍。
    it("parts 合计到分录金额：id 进 listGatewayRefundEntryIds；合计不满额：不进", async () => {
      const full = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const partial = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-2",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-2",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: full.id,
        jobId: "job-1",
        paymentIntentId: "pi_top_up",
        amount: 5_000,
        reference: "re_full_1",
        createdAt: PUBLISHED_AT,
      });
      await repo.recordGatewayRefundPart({
        ledgerEntryId: full.id,
        jobId: "job-1",
        paymentIntentId: "pi_first",
        amount: 10_000,
        reference: "re_full_2",
        createdAt: PUBLISHED_AT,
      });
      // 满额的那条：两笔 parts 合计 15_000 等于分录金额，进集合
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([full.id]),
      );

      // 不满额的那条：只有一笔 5_000，不进集合
      await repo.recordGatewayRefundPart({
        ledgerEntryId: partial.id,
        jobId: "job-2",
        paymentIntentId: "pi_first",
        amount: 5_000,
        reference: "re_partial",
        createdAt: PUBLISHED_AT,
      });
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([full.id]),
      );

      // 超额的那条（#2120 代理验收）：parts 合计 15_001 超过分录金额，
      // 同样算处理完，进集合（只认「等于」会让它每轮被重新查出来）
      const over = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-3",
        to: "REQUESTER:requester-1",
        amount: 15_000,
        jobId: "job-3",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      await repo.recordGatewayRefundPart({
        ledgerEntryId: over.id,
        jobId: "job-3",
        paymentIntentId: "pi_over",
        amount: 15_001,
        reference: "re_over",
        createdAt: PUBLISHED_AT,
      });
      expect(await repo.listGatewayRefundEntryIds()).toEqual(
        new Set([full.id, over.id]),
      );
    });

    it("listGatewayRefundParts 只返回给定 Job 的拆分；空 jobIds 返回空结果", async () => {
      const job1Entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const job1Part = {
        ledgerEntryId: job1Entry.id,
        jobId: "job-1",
        paymentIntentId: "pi_first",
        amount: 12_345,
        reference: "re_job_1",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefundPart(job1Part);
      const job2Entry = await repo.appendLedgerEntry({
        at: PUBLISHED_AT,
        from: "SECURED:job-2",
        to: "REQUESTER:requester-1",
        amount: 1_000,
        jobId: "job-2",
        memo: "Refund Secured Amount",
      } satisfies NewLedgerEntry);
      const job2Part = {
        ledgerEntryId: job2Entry.id,
        jobId: "job-2",
        paymentIntentId: "pi_top_up",
        amount: 1_000,
        reference: "re_job_2",
        createdAt: PUBLISHED_AT,
      };
      await repo.recordGatewayRefundPart(job2Part);

      expect(await repo.listGatewayRefundParts(["job-1"])).toEqual([job1Part]);

      // 一次给一组 jobId：两边的都查出来（端口不约定顺序）
      const both = await repo.listGatewayRefundParts(["job-1", "job-2"]);
      expect(both).toHaveLength(2);
      expect(both).toContainEqual(job1Part);
      expect(both).toContainEqual(job2Part);

      // 空数组直接返回空结果
      expect(await repo.listGatewayRefundParts([])).toEqual([]);

      // 非法形状的 id（控制字符、斜杠、非 ASCII 近形字符）按查无处理，
      // 与 listGatewayRefundOutcomes 同语义
      expect(
        await repo.listGatewayRefundParts([
          "job\u00001",
          "job/1",
          "job／1",
        ]),
      ).toEqual([]);
    });

    // #2342（refund.failed 重新派发的存储层）：作废一条已发出的网关退款。
    // 行不删（#2096 Q3=C），置 voided_at；所有读路径跳过作废行，分录回
    // 到待派发 / 可登记。作废记录只追加进 gateway_refund_voids——契约层
    // 没有读方法（命令子票才接），表内容与只追加触发器在
    // postgres-repository.test.ts 直接查库验证。
    describe("网关退款作废（voidGatewayRefund）", () => {
      const VOID_AT = new Date("2026-06-03T10:00:00.000Z");
      const OLD_RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");

      /** 退款形状的分录（不经业务命令直接种），金额可覆盖。 */
      async function refundEntry(jobId: string, amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      /**
       * 付款已结算带 PI 的 Job：listPendingRefundEntries 的条件③只要求
       * 付款记录带 PI，getJobFundingSources 还要求 status 是 succeeded。
       */
      async function paidJob(n: number, paymentIntentId: string) {
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price: 10_000,
          fee: 530,
        });
        await repo.setJobPaymentIntent(job.id, paymentIntentId);
        expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
        return job.id;
      }

      function voidInput(
        ledgerEntryId: string,
        refundId: string,
      ): GatewayRefundVoidInput {
        return {
          ledgerEntryId,
          refundId,
          operatorId: "operator-1",
          reason: "refund.failed, redispatch this entry",
          at: VOID_AT,
        };
      }

      it("作废成功返回 true：作废行从所有读路径消失，分录回到待派发与可登记，refunded 归 0", async () => {
        const jobId = await paidJob(1, "pi_void_skip");
        const entry = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_skip",
          amount: 12_345,
          reference: "re_void_skip",
          createdAt: OLD_RECORDED_AT,
        });

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_skip")),
        ).toBe(true);

        // 已发出记录：作废行不再返回（读出带 createdAt，写进的日期原样回）
        expect(await repo.listGatewayRefunds()).toEqual([]);
        // 已处理集合：作废行不计，分录不再算已处理
        expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
        // 详情页的网关结果：作废行不计
        expect((await repo.listGatewayRefundOutcomes([jobId])).refunds).toEqual(
          [],
        );
        // 回到待派发（下一轮重新派发这条分录）
        expect(await repo.listPendingRefundEntries(50)).toEqual([entry]);
        // 回到可登记（原路径口径，registeredAmount 0）
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: entry.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);
        // 资金来源：refunded 不再含作废行的金额
        const sources = (await repo.getJobFundingSources([jobId])).get(jobId);
        expect(sources).toHaveLength(1);
        expect(sources![0]).toMatchObject({
          kind: "initial_payment",
          paymentIntentId: "pi_void_skip",
          refunded: 0,
        });
      });

      it("退款号不匹配返回 false：两张表都不写，读路径原样", async () => {
        const jobId = await paidJob(1, "pi_void_mismatch");
        const entry = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_mismatch",
          amount: 12_345,
          reference: "re_void_mismatch",
          createdAt: OLD_RECORDED_AT,
        });
        const before = await repo.listGatewayRefunds();

        // 退款号是别的分录的（或任意不存在的）：不作废这一条
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_other_entry")),
        ).toBe(false);

        expect(await repo.listGatewayRefunds()).toEqual(before);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entry.id]),
        );
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);
      });

      // #2355 代理验收补充：退款号确实属于另一条分录时也不能跨分录作废
      // （PG 的条件 UPDATE 必须同时按分录与退款号定位）。
      it("退款号是另一条分录的：返回 false，两条分录的退款都原样（#2355 代理验收补充）", async () => {
        const entryA = await refundEntry("job-void-cross-a");
        const entryB = await refundEntry("job-void-cross-b");
        for (const [entry, jobId, reference] of [
          [entryA, "job-void-cross-a", "re_void_cross_a"],
          [entryB, "job-void-cross-b", "re_void_cross_b"],
        ] as const) {
          await repo.recordGatewayRefund({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: `pi_${jobId}`,
            amount: 12_345,
            reference,
            createdAt: OLD_RECORDED_AT,
          });
        }
        const before = await repo.listGatewayRefunds();

        expect(
          await repo.voidGatewayRefund(voidInput(entryA.id, "re_void_cross_b")),
        ).toBe(false);

        expect(await repo.listGatewayRefunds()).toEqual(before);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entryA.id, entryB.id]),
        );
      });

      it("已作废再作废返回 false：不能对同一条退款写出第二次作废", async () => {
        const jobId = await paidJob(1, "pi_void_twice");
        const entry = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_twice",
          amount: 12_345,
          reference: "re_void_twice",
          createdAt: OLD_RECORDED_AT,
        });
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_twice")),
        ).toBe(true);

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_twice")),
        ).toBe(false);

        // 第二次作废不产生任何可见变化：作废行仍然跳过、分录仍待派发
        expect(await repo.listGatewayRefunds()).toEqual([]);
        expect(await repo.listPendingRefundEntries(50)).toEqual([entry]);
      });

      it("本来就没发过的分录返回 false：没有可作废的未作废行", async () => {
        const entry = await refundEntry("job-void-never");
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_never")),
        ).toBe(false);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
        expect(await repo.listGatewayRefunds()).toEqual([]);
      });

      it("作废后能写进新的退款记录：refunded 只算新那笔，旧退款号的 failed 事件不再扣回；同一分录已有未作废行时再写仍忽略", async () => {
        const jobId = await paidJob(1, "pi_void_redispatch");
        const entry = await refundEntry(jobId, 12_345);
        const refundedOf = async () =>
          (
            (await repo.getJobFundingSources([jobId])).get(jobId) ?? []
          ).map((source) => source.refunded);

        // 派发退 5_000、网关报 failed（作废前的真实时序）：已退 5_000
        // 按事件扣回，refunded 是 0
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_redispatch",
          amount: 5_000,
          reference: "re_void_old",
          createdAt: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_void_old",
          paymentIntentId: "pi_void_redispatch",
          amount: 5_000,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });
        expect(await refundedOf()).toEqual([0]);

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_old")),
        ).toBe(true);
        // 作废行不计、它的 failed 事件不再扣回（本来就没从作废行收钱）：
        // refunded 仍是 0
        expect(await refundedOf()).toEqual([0]);
        expect(await repo.listPendingRefundEntries(50)).toEqual([entry]);

        // 重新派发退 3_000、网关确认 succeeded：refunded 只算新那笔
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_redispatch",
          amount: 3_000,
          reference: "re_void_new",
          createdAt: VOID_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_void_new",
          paymentIntentId: "pi_void_redispatch",
          amount: 3_000,
          origin: "platform",
          status: "succeeded",
          at: VOID_AT,
        });
        expect(await refundedOf()).toEqual([3_000]);
        expect(await repo.listGatewayRefunds()).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: "pi_void_redispatch",
            amount: 3_000,
            reference: "re_void_new",
            createdAt: VOID_AT,
          },
        ]);
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);

        // 同一分录已有未作废行时再落仍然忽略（幂等目标只算未作废行）
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_redispatch",
          amount: 9_999,
          reference: "re_void_third",
        });
        expect(await repo.listGatewayRefunds()).toEqual([
          expect.objectContaining({ reference: "re_void_new" }),
        ]);
        expect(await refundedOf()).toEqual([3_000]);
      });

      it("recordGatewayRefund 不传 createdAt：读出时也有（写入当时）；作废记录能拿到它（refunded_at 的来源）", async () => {
        const entry = await refundEntry("job-void-createdat");
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: "job-void-createdat",
          paymentIntentId: "pi_void_createdat",
          amount: 12_345,
          reference: "re_void_createdat",
        });
        const [record] = await repo.listGatewayRefunds();
        expect(record).toMatchObject({ reference: "re_void_createdat" });
        expect(record?.createdAt).toBeInstanceOf(Date);

        // 作废成功：refunded_at 取读出来的 createdAt（PG 侧直接查库验证）
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_createdat")),
        ).toBe(true);
        expect(await repo.listGatewayRefunds()).toEqual([]);
      });

      it("registerExternalRefund 作废后同一分录能登记；作废过的退款号仍算已用过；分录有了新的未作废行再登记按 alreadyRecorded 拒", async () => {
        const entry = await refundEntry("job-void-register");
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: "job-void-register",
          paymentIntentId: "pi_void_register",
          amount: 12_345,
          reference: "re_void_failed",
          createdAt: OLD_RECORDED_AT,
        });
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_failed")),
        ).toBe(true);

        // 作废行的退款号已经发到过网关：不能当作新的手工退款再登记
        expect(
          await repo.registerExternalRefund({
            ledgerEntryId: entry.id,
            jobId: "job-void-register",
            paymentIntentId: "pi_void_register",
            amount: 12_345,
            refundId: "re_void_failed",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: VOID_AT,
          }),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        // 新退款号登记成功（冲突映射走部分唯一索引；审计表写了的观察
        // 同网关外退款登记用例：同一退款号再登记别的分录被拒）
        expect(
          await repo.registerExternalRefund({
            ledgerEntryId: entry.id,
            jobId: "job-void-register",
            paymentIntentId: "pi_void_register",
            amount: 12_345,
            refundId: "re_void_manual",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: VOID_AT,
          }),
        ).toEqual({ ok: true });
        expect(await repo.listGatewayRefunds()).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId: "job-void-register",
            paymentIntentId: "pi_void_register",
            amount: 12_345,
            reference: "re_void_manual",
            createdAt: VOID_AT,
          },
        ]);

        // 分录现在有了未作废行：再登记按 alreadyRecorded 拒
        expect(
          await repo.registerExternalRefund({
            ledgerEntryId: entry.id,
            jobId: "job-void-register",
            paymentIntentId: "pi_void_register",
            amount: 12_345,
            refundId: "re_void_manual_2",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: VOID_AT,
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });
      });

      // #2355 代理验收补充：拆分登记的「原路径已整条退过」同样只看未作废
      // 的行（Fake 作废即移出 Map，PG 查询带 voided_at is null），作废前
      // 被挡、作废后同一分录能登记 part。
      it("registerExternalRefundPart 作废前按 alreadyRecorded 拒、作废后同一分录能登记，作废过的退款号仍算已用过（#2355 代理验收补充）", async () => {
        const entry = await refundEntry("job-void-part");
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: "job-void-part",
          paymentIntentId: "pi_void_part",
          amount: 12_345,
          reference: "re_void_part_old",
          createdAt: OLD_RECORDED_AT,
        });
        const part = (refundId: string) =>
          repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId: "job-void-part",
            paymentIntentId: "pi_void_part",
            amount: 2_000,
            refundId,
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: VOID_AT,
          });

        expect(await part("re_void_part_before")).toEqual({
          ok: false,
          reason: "alreadyRecorded",
        });
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_part_old")),
        ).toBe(true);
        // 作废行的退款号发到过网关：不能当作新的手工 part 再登记
        expect(await part("re_void_part_old")).toEqual({
          ok: false,
          reason: "duplicateRefundId",
        });
        expect(await part("re_void_part_after")).toEqual({ ok: true });
        expect(await repo.listGatewayRefundParts(["job-void-part"])).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId: "job-void-part",
            paymentIntentId: "pi_void_part",
            amount: 2_000,
            reference: "re_void_part_after",
            createdAt: VOID_AT,
          },
        ]);
      });

      it("listGatewayRefundOutcomes 的差额记录不受作废影响：同一分录退款作废、差额保留", async () => {
        const jobId = await paidJob(1, "pi_void_shortfall");
        const entry = await refundEntry(jobId);
        // 封顶后部分退款（#1036）：退款 5_000、差额 7_345
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_shortfall",
          amount: 5_000,
          reference: "re_void_shortfall",
          createdAt: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_void_shortfall",
          entryAmount: 12_345,
          refundedAmount: 5_000,
          shortfall: 7_345,
        });

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_void_shortfall")),
        ).toBe(true);

        // 退款行作废后不计，差额记录原样（差额表的作废是下一张子票）
        expect(await repo.listGatewayRefundOutcomes([jobId])).toEqual({
          refunds: [],
          shortfalls: [
            {
              ledgerEntryId: entry.id,
              jobId,
              paymentIntentId: "pi_void_shortfall",
              entryAmount: 12_345,
              refundedAmount: 5_000,
              shortfall: 7_345,
            },
          ],
        });
      });
    });

    // #3298、#3432：jobRefunded 通知的占位。键由仓库在 claim 时取——
    // 该 Job 当前 seq 最大的那条退款分录（只有形状条件，不含「已处理」）
    // 的 id，「还有待派发分录」的判断与占位都在 claim 里：多调度进程
    // 并发、或同一 Job 的分录被限量切到多轮派发时，两个进程取到的待派发
    // 窗口不同也算出的键相同，同一批分录只发一条通知；Job 后来又有新
    // 退款（新分录、新键）能再发一条。
    describe("jobRefunded 通知占位（claimJobRefundedNotice）", () => {
      /**
       * 付款已结算带 PI 的 Job：listPendingRefundEntries 的条件③只要求
       * 付款记录带 PI，getJobFundingSources 还要求 status 是 succeeded。
       */
      async function paidJob(n: number, paymentIntentId: string) {
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price: 10_000,
          fee: 530,
        });
        await repo.setJobPaymentIntent(job.id, paymentIntentId);
        expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
        return job.id;
      }

      /** 退款形状的分录（不经业务命令直接种），金额可覆盖。 */
      async function refundEntry(jobId: string, amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      /** 把分录退款落库，让它离开待派发（占位判断的输入变干净）。 */
      async function recordRefunded(
        jobId: string,
        entryId: string,
        paymentIntentId: string,
        reference: string,
      ) {
        await repo.recordGatewayRefund({
          ledgerEntryId: entryId,
          jobId,
          paymentIntentId,
          amount: 12_345,
          reference,
          createdAt: PUBLISHED_AT,
        });
      }

      it("还有待派发分录时返回 null 且不占位：分录退满后 claim 占到最后一条分录的 id", async () => {
        const jobId = await paidJob(1, "pi_claim_pending");
        const entry = await refundEntry(jobId);

        // 分录还没退满：跨批的第一轮不发，也不写占位
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();

        // 占位确实没写：分录退满后的第一次 claim 仍能占到。若上一条
        // claim 返回 null 时写了占位（键就是这条分录 id），这里会拿到
        // null，去掉「还有待派发就不占位」的检查这条就会红
        await recordRefunded(jobId, entry.id, "pi_claim_pending", "re_claim_1");
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(entry.id);
      });

      it("同一 Job 一条分录只写了差额、另一条还待派发时返回 null 且不占位（#3979）", async () => {
        const jobId = await paidJob(5, "pi_claim_shortfall");
        const first = await refundEntry(jobId);
        const second = await refundEntry(jobId, 1_000);

        // webhook 入口只读到部分差额时的处境（派发轮刚写完第一条的差额、
        // 后面的分录还没派）：第一条的钱没退出去，只落了差额；第二条还
        // 整笔待派发。差额分录不算待派发，但第二条在，就不能占位——
        // 占了就是提前发，第二条之后能不能退出去还不知道
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: first.id,
          jobId,
          paymentIntentId: "pi_claim_shortfall",
          entryAmount: 12_345,
          refundedAmount: 0,
          shortfall: 12_345,
        });
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();

        // 占位确实没写：第二条也只落差额（没有待派发分录了）之后，claim
        // 仍能占到键（seq 最大的分录 id）。若上一条 claim 返回 null 时
        // 插了占位（键同样是 second.id），这里会拿到 null；去掉「还有
        // 待派发分录就不插」这个条件，上一条断言就会红
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: second.id,
          jobId,
          paymentIntentId: "pi_claim_shortfall",
          entryAmount: 1_000,
          refundedAmount: 0,
          shortfall: 1_000,
        });
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(second.id);
        // 同键再占：去重
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
      });

      it("没有待派发分录时：键取该 Job 最后一条退款分录的 id，同一批只能占位一次", async () => {
        const jobId = await paidJob(2, "pi_claim_once");
        const first = await refundEntry(jobId);
        const second = await refundEntry(jobId, 1_000);
        await recordRefunded(jobId, first.id, "pi_claim_once", "re_claim_2");
        await recordRefunded(jobId, second.id, "pi_claim_once", "re_claim_3");

        // 键是当前 seq 最大的分录，不是先退满的那条
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(second.id);
        // 再占（另一进程处理同一批分录）：同键去重，null
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
      });

      it("Job 之后又产生新的退款分录：新键能再占位一次", async () => {
        const jobId = await paidJob(3, "pi_claim_again");
        const first = await refundEntry(jobId);
        await recordRefunded(jobId, first.id, "pi_claim_again", "re_claim_4");
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(first.id);

        // 先降价退一部分、之后取消退剩余：新分录是新键，能再占、再发
        // 一条，不去重过头
        const second = await refundEntry(jobId);
        await recordRefunded(jobId, second.id, "pi_claim_again", "re_claim_5");
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(second.id);
        // 同键再占：去重
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
      });

      it("Job 没有任何退款分录时返回 null 且不占位（#3513）", async () => {
        const jobId = await paidJob(4, "pi_claim_no_refund");

        // 没写过任何退款分录：没有键可占，返回 null。若实现改成
        // 「没有退款分录时也插占位」或取非退款分录当键，这条会红
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();

        // 种一条非退款形状的分录（平台收 Service Fee，出向账户不是
        // REQUESTER:%）也不算：形状条件外，仍返回 null
        await repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "FEE",
          amount: 530,
          jobId,
          memo: "Service Fee",
        } satisfies NewLedgerEntry);
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
      });

      // #3985：webhook 入口不进 exclusive("advance") 锁，「读已登记的退款
      // 号」与「占位」之间，财务可能把一笔 succeeded 的网关外退款登记到
      // 另一条分录上。入口照旧 reference 判「差额已吸收」就会提前发，所以
      // 把读出的 reference 集合带进占位：同一条语句里核对「库里已登记
      // （未作废）的 reference 与传入集合完全一致」。不一致就返回 null 且
      // 不写占位——这一轮漏发，之后用一致的集合还能占到。不传集合（派发
      // 轮末与登记同在一把锁里）时不核对，行为与以前一样。
      describe("带 reference 条件的占位（#3985）", () => {
        /** 拆分路径的记录（gateway_refund_parts），金额可覆盖。 */
        async function recordPart(
          jobId: string,
          entryId: string,
          amount: Cents,
          reference: string,
        ) {
          await repo.recordGatewayRefundPart({
            ledgerEntryId: entryId,
            jobId,
            paymentIntentId: "pi_top_up",
            amount,
            reference,
            createdAt: PUBLISHED_AT,
          });
        }

        /** 作废该分录当前的退款记录（原路径与拆分路径都走这一个）。 */
        async function voidRefund(jobId: string, entryId: string, reference: string) {
          expect(
            await repo.voidGatewayRefund({
              ledgerEntryId: entryId,
              refundId: reference,
              operatorId: "operator-1",
              reason: "refund.failed 后作废重派",
              at: PUBLISHED_AT,
            }),
          ).toBe(true);
        }

        it("已登记的 reference 与传入集合一致时占到位：顺序、重复不限，别的 Job 的 reference 不算", async () => {
          // 两条分录都已退满：第一条走原路径（gateway_refunds），第二条
          // 走拆分路径（gateway_refund_parts），两张表都要核对
          const jobId = await paidJob(65, "pi_claim_ref_ok");
          const first = await refundEntry(jobId);
          const second = await refundEntry(jobId, 1_000);
          await recordRefunded(jobId, first.id, "pi_claim_ref_ok", "re_ref_ok_main");
          await recordPart(jobId, second.id, 1_000, "re_ref_ok_part");
          // 别的 Job 上登记了退款号：只比这张 Job 的
          const otherJobId = await paidJob(66, "pi_claim_ref_other");
          const other = await refundEntry(otherJobId);
          await recordRefunded(
            otherJobId,
            other.id,
            "pi_claim_ref_other",
            "re_ref_other_job",
          );

          // 集合比较，不是数组比较：顺序不同、带重复都算一致
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_ok_part",
              "re_ref_ok_main",
              "re_ref_ok_main",
            ]),
          ).toBe(second.id);
          // 同键再占：去重
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_ok_main",
              "re_ref_ok_part",
            ]),
          ).toBeNull();
        });

        it("传入集合多一个 reference（库里没登记的）时返回 null 且不占位：之后用一致的集合还能占到", async () => {
          const jobId = await paidJob(67, "pi_claim_ref_extra");
          const entry = await refundEntry(jobId);
          await recordRefunded(jobId, entry.id, "pi_claim_ref_extra", "re_ref_extra_real");

          // 库里只有 re_ref_extra_real，传入的集合多出一个没登记的
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_extra_real",
              "re_ref_extra_never",
            ]),
          ).toBeNull();

          // 占位确实没写：去掉 reference 条件，上一条就会占到、这一条
          // 拿到 null
          expect(
            await repo.claimJobRefundedNotice(jobId, ["re_ref_extra_real"]),
          ).toBe(entry.id);
        });

        it("传入集合少一个 reference（库里多登记了一笔）时返回 null 且不占位：之后用一致的集合还能占到", async () => {
          // #3985 的窗口：入口读到的集合里没有第二笔，财务随后把它登记了
          const jobId = await paidJob(68, "pi_claim_ref_missing");
          const first = await refundEntry(jobId);
          const second = await refundEntry(jobId, 1_000);
          await recordRefunded(jobId, first.id, "pi_claim_ref_missing", "re_ref_missing_a");
          await recordPart(jobId, second.id, 1_000, "re_ref_missing_b");

          expect(
            await repo.claimJobRefundedNotice(jobId, ["re_ref_missing_a"]),
          ).toBeNull();
          expect(
            await repo.claimJobRefundedNotice(jobId, ["re_ref_missing_b"]),
          ).toBeNull();

          // 占位确实没写：这时没有待派发分录，少了 reference 条件上一条
          // 就会占到（键是最后一条分录），这一条拿不到
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_missing_a",
              "re_ref_missing_b",
            ]),
          ).toBe(second.id);
        });

        it("空集合：这张 Job 没有任何已登记 reference 时能占到，库里登记了 reference 时返回 null 且不占位", async () => {
          // 只落了差额的分录：差额是终止状态，不算待派发，也没有退款号
          const shortfallJobId = await paidJob(69, "pi_claim_ref_empty_shortfall");
          const shortfallEntry = await refundEntry(shortfallJobId);
          await repo.recordGatewayRefundShortfall({
            ledgerEntryId: shortfallEntry.id,
            jobId: shortfallJobId,
            paymentIntentId: "pi_claim_ref_empty_shortfall",
            entryAmount: 12_345,
            refundedAmount: 0,
            shortfall: 12_345,
          });
          expect(
            await repo.claimJobRefundedNotice(shortfallJobId, ["re_ref_empty_none"]),
          ).toBeNull();
          expect(await repo.claimJobRefundedNotice(shortfallJobId, [])).toBe(
            shortfallEntry.id,
          );

          const jobId = await paidJob(70, "pi_claim_ref_empty_registered");
          const entry = await refundEntry(jobId);
          await recordRefunded(jobId, entry.id, "pi_claim_ref_empty_registered", "re_ref_empty_a");

          // 库里有一个、传入的是空集合：不一致
          expect(await repo.claimJobRefundedNotice(jobId, [])).toBeNull();
          expect(await repo.claimJobRefundedNotice(jobId, ["re_ref_empty_a"])).toBe(
            entry.id,
          );
        });

        it("作废的记录不计入：只比未作废的 reference，把作废的退款号放进集合反而对不上", async () => {
          // 两张表各一条：退款失败作废后重派，分录上留下新的退款号
          const jobId = await paidJob(71, "pi_claim_ref_voided");
          const first = await refundEntry(jobId);
          const second = await refundEntry(jobId, 1_000);
          await recordRefunded(jobId, first.id, "pi_claim_ref_voided", "re_ref_voided_main");
          await voidRefund(jobId, first.id, "re_ref_voided_main");
          await recordRefunded(jobId, first.id, "pi_claim_ref_voided", "re_ref_voided_new");
          await recordPart(jobId, second.id, 1_000, "re_ref_voided_part");
          await voidRefund(jobId, second.id, "re_ref_voided_part");
          await recordPart(jobId, second.id, 1_000, "re_ref_voided_new");

          // 作废的两个退款号不在库里「已登记」的集合里：带上就不一致
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_voided_main",
              "re_ref_voided_new",
              "re_ref_voided_part",
              "re_ref_voided_new",
            ]),
          ).toBeNull();
          expect(
            await repo.claimJobRefundedNotice(jobId, [
              "re_ref_voided_new",
              "re_ref_voided_new",
            ]),
          ).toBe(second.id);
        });

        it("不传集合时不核对 reference（派发轮末的调用），行为与以前一样", async () => {
          const jobId = await paidJob(72, "pi_claim_ref_unchecked");
          const entry = await refundEntry(jobId);
          await recordRefunded(jobId, entry.id, "pi_claim_ref_unchecked", "re_ref_unchecked");

          // 派发轮手上是全局快照、不是单个 Job 的集合，所以不传；传了
          // 一个对不上的集合会返回 null，不传则照常占到
          expect(
            await repo.claimJobRefundedNotice(jobId, ["re_ref_unchecked_other"]),
          ).toBeNull();
          expect(await repo.claimJobRefundedNotice(jobId)).toBe(entry.id);
        });
      });

      // #3433：jobRefunded 通知占位的失败标记与原子重新占回（#3369 子议题
      // 2）。存储层口径：failed_at 非空即发送失败、等待重发，reclaim 原子
      // 清回 NULL（并发只有一个成功）；claim 只按键去重，失败与否不影响它，
      // 重发走 reclaim 不走 claim。
      describe("jobRefunded 通知占位的失败与重新占回（#3369）", () => {
        it("mark 后 list 列出失败占位：按标记先后排序、受 limit 限制，重复标记不动顺序", async () => {
          const jobA = await paidJob(1, "pi_fail_list_a");
          const jobB = await paidJob(2, "pi_fail_list_b");
          const entryA = await refundEntry(jobA);
          const entryB = await refundEntry(jobB);
          await recordRefunded(jobA, entryA.id, "pi_fail_list_a", "re_fail_a");
          await recordRefunded(jobB, entryB.id, "pi_fail_list_b", "re_fail_b");
          const keyA = await repo.claimJobRefundedNotice(jobA);
          const keyB = await repo.claimJobRefundedNotice(jobB);
          expect(keyA).toBe(entryA.id);
          expect(keyB).toBe(entryB.id);

          // 先标 B 后标 A：列表按标记失败的先后排。若重复标记把 B 的
          // 失败时刻刷到第二次（无条件 set failed_at），B 会排到队尾，
          // 这条会红
          await repo.markJobRefundedNoticeFailed(jobB, keyB!);
          await repo.markJobRefundedNoticeFailed(jobA, keyA!);
          await repo.markJobRefundedNoticeFailed(jobB, keyB!);

          expect(await repo.listFailedJobRefundedNotices(10)).toEqual([
            { jobId: jobB, lastEntryId: keyB },
            { jobId: jobA, lastEntryId: keyA },
          ]);
          // limit 取最先标失败的那几条，每轮限量重发（#3434）不受全量增长影响
          expect(await repo.listFailedJobRefundedNotices(1)).toEqual([
            { jobId: jobB, lastEntryId: keyB },
          ]);
          expect(await repo.listFailedJobRefundedNotices(0)).toEqual([]);
        });

        it("reclaim 清掉失败标记：true → 列表里不再有它 → 再调 false", async () => {
          const jobId = await paidJob(1, "pi_fail_reclaim");
          const entry = await refundEntry(jobId);
          await recordRefunded(jobId, entry.id, "pi_fail_reclaim", "re_fail_rec");
          const key = await repo.claimJobRefundedNotice(jobId);
          expect(key).toBe(entry.id);

          await repo.markJobRefundedNoticeFailed(jobId, key!);
          expect(await repo.reclaimJobRefundedNotice(jobId, key!)).toBe(true);
          expect(await repo.listFailedJobRefundedNotices(10)).toEqual([]);
          // 重发成功后键仍在占位表里：claim 不会再占一次发第二条。若
          // reclaim 顺手把占位键删了，这条会红
          expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
          // 已清回 NULL 的占位不能二次占回（避免同一次失败发两条）
          expect(await repo.reclaimJobRefundedNotice(jobId, key!)).toBe(false);
        });

        it("没标失败的占位、不存在的键 reclaim 都返回 false，失败列表不进新项", async () => {
          const jobId = await paidJob(2, "pi_fail_unmarked");
          const entry = await refundEntry(jobId);
          await recordRefunded(
            jobId,
            entry.id,
            "pi_fail_unmarked",
            "re_fail_unmark",
          );
          const key = await repo.claimJobRefundedNotice(jobId);
          expect(key).toBe(entry.id);

          // 已占位但没标失败：不能直接占回，重发只针对标过失败的
          expect(await repo.reclaimJobRefundedNotice(jobId, key!)).toBe(false);
          // 不存在的键：同样 false，什么都不写
          expect(
            await repo.reclaimJobRefundedNotice("job-fail-none", "entry-fail-none"),
          ).toBe(false);
          expect(await repo.listFailedJobRefundedNotices(10)).toEqual([]);
        });

        it("标记失败后 claim 不会重新占位成功：仍返回 null，重发走 reclaim", async () => {
          const jobId = await paidJob(3, "pi_fail_claim_stays");
          const entry = await refundEntry(jobId);
          await recordRefunded(
            jobId,
            entry.id,
            "pi_fail_claim_stays",
            "re_fail_stays",
          );
          const key = await repo.claimJobRefundedNotice(jobId);
          expect(key).toBe(entry.id);

          await repo.markJobRefundedNoticeFailed(jobId, key!);
          // 失败标记不把键从占位表里拿掉：claim 的去重仍拦住，不会发出
          // 第二条；去掉「键在表里就不占」的去重（或 claim 顺手清失败
          // 标记）这条会红
          expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
          // 失败占位还在列表里，供 #3434 的派发规则取走重发
          expect(await repo.listFailedJobRefundedNotices(10)).toEqual([
            { jobId, lastEntryId: key },
          ]);
        });
      });
    });

    // #2343：Top-up 拆分路径（gateway_refund_parts）的作废与可作废退款
    // 列表。口径与上面 gateway_refunds 的作废一致：部分唯一索引只约束
    // 未作废行，作废后同一分录、同一笔付款能写进新 part，所有读 parts
    // 的地方只算未作废的行。
    describe("网关退款拆分的作废（gateway_refund_parts）", () => {
      const VOID_AT = new Date("2026-06-03T10:00:00.000Z");
      const OLD_RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");

      /** 退款形状的分录（不经业务命令直接种），金额可覆盖。 */
      async function refundEntry(jobId: string, amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      /**
       * 付款已结算带 PI 的 Job：getJobFundingSources 只把 succeeded 且
       * 落了 PI 的付款当资金来源。
       */
      async function paidJob(n: number, paymentIntentId: string) {
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price: 10_000,
          fee: 530,
        });
        await repo.setJobPaymentIntent(job.id, paymentIntentId);
        expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
        return job.id;
      }

      function voidInput(
        ledgerEntryId: string,
        refundId: string,
      ): GatewayRefundVoidInput {
        return {
          ledgerEntryId,
          refundId,
          operatorId: "operator-1",
          reason: "refund.failed, redispatch this entry",
          at: VOID_AT,
        };
      }

      function part(
        entry: { id: string },
        jobId: string,
        paymentIntentId: string,
        amount: Cents,
        reference: string,
        createdAt: Date,
      ) {
        return {
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId,
          amount,
          reference,
          createdAt,
        };
      }

      it("作废 part 返回 true：所有读 parts 的路径不再算它，分录回到待派发与可登记（作废记录行内容在 PG 专属用例核对）", async () => {
        const jobId = await paidJob(1, "pi_pvoid_skip");
        const entry = await refundEntry(jobId);
        await repo.recordGatewayRefundPart(
          part(entry, jobId, "pi_pvoid_skip", 12_345, "re_pvoid_old", OLD_RECORDED_AT),
        );

        // 作废前：parts 满额即已处理、已退 12_345
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entry.id]),
        );
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);
        const before = (await repo.getJobFundingSources([jobId])).get(jobId);
        expect(before).toHaveLength(1);
        expect(before![0]).toMatchObject({
          paymentIntentId: "pi_pvoid_skip",
          refunded: 12_345,
        });

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_pvoid_old")),
        ).toBe(true);

        // 作废后：分录回到待派发与可登记（拆分路径合计口径归 0）
        expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
        expect(await repo.listPendingRefundEntries(50)).toEqual([entry]);
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: entry.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);
        // 资金来源的 refunded 归 0；拆分列表不再返回作废行
        const sources = (await repo.getJobFundingSources([jobId])).get(jobId);
        expect(sources).toHaveLength(1);
        expect(sources![0]).toMatchObject({
          paymentIntentId: "pi_pvoid_skip",
          refunded: 0,
        });
        expect(await repo.listGatewayRefundParts([jobId])).toEqual([]);
      });

      it("作废后同一分录、同一 PI 能写进新 part：listGatewayRefundParts 与 getJobFundingSources 只算新的那笔", async () => {
        const jobId = await paidJob(2, "pi_pvoid_newpart");
        const entry = await refundEntry(jobId);
        await repo.recordGatewayRefundPart(
          part(entry, jobId, "pi_pvoid_newpart", 5_000, "re_pvoid_np_old", OLD_RECORDED_AT),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_pvoid_np_old")),
        ).toBe(true);

        // 同一组键（分录 + PI）写出的是新记录，不是作废的旧行
        const fresh = part(entry, jobId, "pi_pvoid_newpart", 3_000, "re_pvoid_np_new", VOID_AT);
        expect(await repo.recordGatewayRefundPart(fresh)).toEqual(fresh);
        expect(await repo.listGatewayRefundParts([jobId])).toEqual([fresh]);

        // 旧 part 的 failed 事件不再扣回（作废行不算已落库），已退只算新那笔
        await repo.recordGatewayRefundEvent({
          refundId: "re_pvoid_np_old",
          paymentIntentId: "pi_pvoid_newpart",
          amount: 5_000,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_pvoid_np_new",
          paymentIntentId: "pi_pvoid_newpart",
          amount: 3_000,
          origin: "platform",
          status: "succeeded",
          at: VOID_AT,
        });
        const sources = (await repo.getJobFundingSources([jobId])).get(jobId);
        expect(sources).toHaveLength(1);
        expect(sources![0]).toMatchObject({
          paymentIntentId: "pi_pvoid_newpart",
          refunded: 3_000,
        });
      });

      it("registerExternalRefundPart 作废 part 后同一分录、同一 PI 能再登记：parts 合计不把作废行算进去", async () => {
        const jobId = await paidJob(3, "pi_pvoid_reg");
        const entry = await refundEntry(jobId, 5_000);
        await repo.registerExternalRefundPart({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_pvoid_reg",
          amount: 5_000,
          refundId: "re_pvoid_reg_old",
          reason: "Refunded in Stripe dashboard",
          operatorId: "operator-1",
          at: OLD_RECORDED_AT,
        });
        // 拆满之后再登记按 alreadyRecorded 拒
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: "pi_pvoid_reg2",
            amount: 1,
            refundId: "re_pvoid_reg_full",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: OLD_RECORDED_AT,
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_pvoid_reg_old")),
        ).toBe(true);
        // 作废后分录回到可登记（registeredAmount 归 0），同一 PI 能再登记
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          expect.objectContaining({ id: entry.id, registeredAmount: 0 }),
        ]);
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: "pi_pvoid_reg",
            amount: 2_000,
            refundId: "re_pvoid_reg_new",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: VOID_AT,
          }),
        ).toEqual({ ok: true });
        expect(await repo.listGatewayRefundParts([jobId])).toEqual([
          part(entry, jobId, "pi_pvoid_reg", 2_000, "re_pvoid_reg_new", VOID_AT),
        ]);
      });

      it("作废过的 part 退款号仍算已用过：registerExternalRefund / registerExternalRefundPart 都按 duplicateRefundId 拒", async () => {
        const entry = await refundEntry("job-pvoid-taken");
        await repo.recordGatewayRefundPart(
          part(entry, "job-pvoid-taken", "pi_pvoid_taken", 4_000, "re_pvoid_taken", OLD_RECORDED_AT),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_pvoid_taken")),
        ).toBe(true);

        for (const register of [
          repo.registerExternalRefund.bind(repo),
          repo.registerExternalRefundPart.bind(repo),
        ]) {
          expect(
            await register({
              ledgerEntryId: entry.id,
              jobId: "job-pvoid-taken",
              paymentIntentId: "pi_pvoid_taken",
              amount: 4_000,
              refundId: "re_pvoid_taken",
              reason: "Refunded in Stripe dashboard",
              operatorId: "operator-1",
              at: VOID_AT,
            }),
          ).toEqual({ ok: false, reason: "duplicateRefundId" });
        }
      });

      it("registerExternalRefund 的「已登记」判断只算未作废的 part：作废前按 alreadyRecorded 拒，作废后换新退款号能登记", async () => {
        const entry = await refundEntry("job-pvoid-regfull");
        await repo.recordGatewayRefundPart(
          part(entry, "job-pvoid-regfull", "pi_pvoid_regfull", 12_345, "re_pvoid_regfull_old", OLD_RECORDED_AT),
        );
        const registration = (refundId: string) => ({
          ledgerEntryId: entry.id,
          jobId: "job-pvoid-regfull",
          paymentIntentId: "pi_pvoid_regfull",
          amount: 12_345,
          refundId,
          reason: "Refunded in Stripe dashboard",
          operatorId: "operator-1",
          at: VOID_AT,
        });

        // 作废前：分录已有未作废的 part，按 alreadyRecorded 拒
        expect(
          await repo.registerExternalRefund(
            registration("re_pvoid_regfull_before"),
          ),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        expect(
          await repo.voidGatewayRefund(
            voidInput(entry.id, "re_pvoid_regfull_old"),
          ),
        ).toBe(true);

        // 作废后：作废的 part 不再算已登记，换一个新退款号能登记
        expect(
          await repo.registerExternalRefund(
            registration("re_pvoid_regfull_after"),
          ),
        ).toEqual({ ok: true });
      });

      it("listVoidableGatewayRefunds 返回本 Job 未作废的 refunds 与 parts 两类：状态取退款号的事件、没事件为 null、不含作废行、别的 Job 不进列表", async () => {
        // 别的 Job 的一笔 part：不该出现在本 Job 的列表里
        const otherEntry = await refundEntry("job-pvoid-other");
        await repo.recordGatewayRefundPart(
          part(otherEntry, "job-pvoid-other", "pi_pvoid_other", 1_000, "re_pvoid_other", OLD_RECORDED_AT),
        );

        const jobId = await paidJob(4, "pi_pvoid_list");
        // 走 gateway_refunds 的一笔，带 pending 事件
        const refundRow = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: refundRow.id,
          jobId,
          paymentIntentId: "pi_pvoid_list",
          amount: 7_000,
          reference: "re_pvoid_list_refund",
          createdAt: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_pvoid_list_refund",
          paymentIntentId: "pi_pvoid_list",
          amount: 7_000,
          origin: "platform",
          status: "pending",
          at: OLD_RECORDED_AT,
        });
        // 走 gateway_refunds 的另一笔，作废后不进列表
        const voidedRow = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: voidedRow.id,
          jobId,
          paymentIntentId: "pi_pvoid_list",
          amount: 2_000,
          reference: "re_pvoid_list_voided_refund",
          createdAt: OLD_RECORDED_AT,
        });
        expect(
          await repo.voidGatewayRefund(
            voidInput(voidedRow.id, "re_pvoid_list_voided_refund"),
          ),
        ).toBe(true);
        // 走 gateway_refund_parts 的一笔，没落事件 → status null
        const partRow = await refundEntry(jobId, 5_000);
        await repo.recordGatewayRefundPart(
          part(partRow, jobId, "pi_pvoid_list", 5_000, "re_pvoid_list_part", VOID_AT),
        );

        // 顺序不是契约的一部分：按退款号排序后整行比对
        const rows = await repo.listVoidableGatewayRefunds(jobId);
        expect(
          [...rows].sort((a, b) => a.refundId.localeCompare(b.refundId)),
        ).toEqual([
          {
            ledgerEntryId: partRow.id,
            refundId: "re_pvoid_list_part",
            amount: 5_000,
            createdAt: VOID_AT,
            status: null,
          },
          {
            ledgerEntryId: refundRow.id,
            refundId: "re_pvoid_list_refund",
            amount: 7_000,
            createdAt: OLD_RECORDED_AT,
            status: "pending",
          },
        ]);
        // 本 Job 的列表不含别的 Job 的 part；别的 Job 的列表只有它自己那笔
        expect(
          await repo.listVoidableGatewayRefunds("job-pvoid-other"),
        ).toEqual([
          {
            ledgerEntryId: otherEntry.id,
            refundId: "re_pvoid_other",
            amount: 1_000,
            createdAt: OLD_RECORDED_AT,
            status: null,
          },
        ]);
      });

      it("listVoidableGatewayRefunds 的 parts 一路：作废过的 part 不进列表，未作废 part 的状态取它退款号的事件（#2359 代理验收补充）", async () => {
        const jobId = await paidJob(5, "pi_pvoid_parts_list");
        const liveEntry = await refundEntry(jobId, 4_000);
        await repo.recordGatewayRefundPart(
          part(
            liveEntry,
            jobId,
            "pi_pvoid_parts_list",
            4_000,
            "re_pvoid_parts_live",
            OLD_RECORDED_AT,
          ),
        );
        await repo.recordGatewayRefundEvent({
          refundId: "re_pvoid_parts_live",
          paymentIntentId: "pi_pvoid_parts_list",
          amount: 4_000,
          origin: "platform",
          status: "succeeded",
          at: OLD_RECORDED_AT,
        });
        const voidedEntry = await refundEntry(jobId, 3_000);
        await repo.recordGatewayRefundPart(
          part(
            voidedEntry,
            jobId,
            "pi_pvoid_parts_list",
            3_000,
            "re_pvoid_parts_voided",
            OLD_RECORDED_AT,
          ),
        );
        expect(
          await repo.voidGatewayRefund(
            voidInput(voidedEntry.id, "re_pvoid_parts_voided"),
          ),
        ).toBe(true);

        expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual([
          {
            ledgerEntryId: liveEntry.id,
            refundId: "re_pvoid_parts_live",
            amount: 4_000,
            createdAt: OLD_RECORDED_AT,
            status: "succeeded",
          },
        ]);
      });

      it("退款号属于同一 Job 另一条分录的 part：返回 false，两条 part 都不动；用对的分录再作废才成功（#2359 代理验收补充）", async () => {
        const jobId = await paidJob(6, "pi_pvoid_cross");
        const entryA = await refundEntry(jobId, 2_000);
        const entryB = await refundEntry(jobId, 3_000);
        await repo.recordGatewayRefundPart(
          part(
            entryA,
            jobId,
            "pi_pvoid_cross",
            2_000,
            "re_pvoid_cross_a",
            OLD_RECORDED_AT,
          ),
        );
        await repo.recordGatewayRefundPart(
          part(
            entryB,
            jobId,
            "pi_pvoid_cross",
            3_000,
            "re_pvoid_cross_b",
            OLD_RECORDED_AT,
          ),
        );

        expect(
          await repo.voidGatewayRefund(
            voidInput(entryA.id, "re_pvoid_cross_b"),
          ),
        ).toBe(false);
        const refs = async () =>
          (await repo.listGatewayRefundParts([jobId]))
            .map((row) => row.reference)
            .sort();
        expect(await refs()).toEqual(["re_pvoid_cross_a", "re_pvoid_cross_b"]);

        expect(
          await repo.voidGatewayRefund(
            voidInput(entryB.id, "re_pvoid_cross_b"),
          ),
        ).toBe(true);
        expect(await refs()).toEqual(["re_pvoid_cross_a"]);
      });

      it("同一分录有两条未作废 part 共用一个退款号（数据异常）：作废抛错，两条都不动（#2359 代理验收补充）", async () => {
        const jobId = await paidJob(7, "pi_pvoid_dup_1");
        const entry = await refundEntry(jobId, 5_000);
        await repo.recordGatewayRefundPart(
          part(
            entry,
            jobId,
            "pi_pvoid_dup_1",
            2_000,
            "re_pvoid_dup",
            OLD_RECORDED_AT,
          ),
        );
        await repo.recordGatewayRefundPart(
          part(
            entry,
            jobId,
            "pi_pvoid_dup_2",
            3_000,
            "re_pvoid_dup",
            OLD_RECORDED_AT,
          ),
        );
        expect(await repo.listGatewayRefundParts([jobId])).toHaveLength(2);

        await expect(
          repo.voidGatewayRefund(voidInput(entry.id, "re_pvoid_dup")),
        ).rejects.toThrow();
        expect(await repo.listGatewayRefundParts([jobId])).toHaveLength(2);
      });

      it.each(allMaliciousStrings)(
        "非法形状的 jobId（$label）：listVoidableGatewayRefunds 返回空结果、不抛错",
        async ({ value }) => {
          expect(await repo.listVoidableGatewayRefunds(value)).toEqual([]);
        },
      );
    });

    // Guarantee 线下转账登记（#3055，1/6）：Guarantee 赔付原路退款失败后
    // 财务登记「已线下转账」，该笔视为已退。本 describe 只锁存储行为：
    // 登记读回、同一分录幂等、与网关退款作废的互斥（refunds 与 parts
    // 两路）；core 命令与运营入口由（2/6）（3/6）接。
    describe("Guarantee 线下转账登记（recordGuaranteeOfflineTransfer）", () => {
      const VOID_AT = new Date("2026-06-03T10:00:00.000Z");
      const OLD_RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");
      const REGISTERED_AT = new Date("2026-06-04T08:00:00.000Z");

      /** 退款形状的分录（不经业务命令直接种），金额可覆盖。 */
      async function refundEntry(jobId: string, amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      /**
       * 付款已结算带 PI 的 Job：listPendingRefundEntries 的条件③只要求
       * 付款记录带 PI，getJobFundingSources 还要求 status 是 succeeded。
       */
      async function paidJob(n: number, paymentIntentId: string) {
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price: 10_000,
          fee: 530,
        });
        await repo.setJobPaymentIntent(job.id, paymentIntentId);
        expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
        return job.id;
      }

      function voidInput(
        ledgerEntryId: string,
        refundId: string,
      ): GatewayRefundVoidInput {
        return {
          ledgerEntryId,
          refundId,
          operatorId: "operator-1",
          reason: "refund.failed, redispatch this entry",
          at: VOID_AT,
        };
      }

      function part(
        entry: { id: string },
        jobId: string,
        paymentIntentId: string,
        amount: Cents,
        reference: string,
        createdAt: Date,
      ) {
        return {
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId,
          amount,
          reference,
          createdAt,
        };
      }

      function offlineInput(
        entry: { id: string },
        jobId: string,
      ): GuaranteeOfflineTransfer {
        return {
          ledgerEntryId: entry.id,
          jobId,
          amount: 12_345,
          transferDate: "2026-06-04",
          bankReference: "BK-got-0001",
          note: "wired via bank branch",
          operatorId: "operator-1",
          at: REGISTERED_AT,
        };
      }

      it("登记后 listGuaranteeOfflineTransfers 按 jobIds 读回字段一致、不返回别的 Job；一次查多个 Job", async () => {
        const entryA = await refundEntry("job-got-list-a");
        const entryB = await refundEntry("job-got-list-b");
        await repo.recordGuaranteeOfflineTransfer(
          offlineInput(entryA, "job-got-list-a"),
        );
        await repo.recordGuaranteeOfflineTransfer(
          offlineInput(entryB, "job-got-list-b"),
        );

        // 按 jobIds 一次查出：字段逐项一致，别的 Job 的登记不混进来（顺序
        // 不是契约的一部分，两边都按 jobId 排序再比）
        expect(
          (
            await repo.listGuaranteeOfflineTransfers([
              "job-got-list-a",
              "job-got-list-b",
            ])
          ).sort((a, b) => a.jobId.localeCompare(b.jobId)),
        ).toEqual([
          offlineInput(entryA, "job-got-list-a"),
          offlineInput(entryB, "job-got-list-b"),
        ].sort((a, b) => a.jobId.localeCompare(b.jobId)));
        // 单查一个 Job 只有它自己的登记
        expect(
          await repo.listGuaranteeOfflineTransfers(["job-got-list-a"]),
        ).toEqual([offlineInput(entryA, "job-got-list-a")]);
        // 查不存在的 Job 返回空
        expect(
          await repo.listGuaranteeOfflineTransfers(["job-got-none"]),
        ).toEqual([]);
      });

      it("同一分录第二次登记返回 alreadyRecorded 且不多一行：第一笔原样保留", async () => {
        const entry = await refundEntry("job-got-idem");
        expect(
          await repo.recordGuaranteeOfflineTransfer(
            offlineInput(entry, "job-got-idem"),
          ),
        ).toBe("recorded");
        // 第二笔字段不同也进不去：以第一笔为准
        expect(
          await repo.recordGuaranteeOfflineTransfer({
            ...offlineInput(entry, "job-got-idem"),
            amount: 1,
            bankReference: "BK-got-0002",
            at: VOID_AT,
          }),
        ).toBe("alreadyRecorded");

        expect(
          await repo.listGuaranteeOfflineTransfers(["job-got-idem"]),
        ).toEqual([offlineInput(entry, "job-got-idem")]);
      });

      it.each(allMaliciousStrings)(
        "非法形状的 jobIds（$label）：listGuaranteeOfflineTransfers 返回空结果、不抛错",
        async ({ value }) => {
          expect(await repo.listGuaranteeOfflineTransfers([value])).toEqual([]);
        },
      );

      it("已登记线下转账的分录：listVoidableGatewayRefunds 不含它的失败退款，voidGatewayRefund 返回 false 且记录未作废；未登记的照旧可列、可作废（refunds 路）", async () => {
        const jobId = await paidJob(1, "pi_got_refunds");
        // 已登记线下转账的一条：refund.failed 之后财务登记了线下转账
        const offlineEntry = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: offlineEntry.id,
          jobId,
          paymentIntentId: "pi_got_refunds",
          amount: 12_345,
          reference: "re_got_offline",
          createdAt: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_got_offline",
          paymentIntentId: "pi_got_refunds",
          amount: 12_345,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });
        expect(
          await repo.recordGuaranteeOfflineTransfer(
            offlineInput(offlineEntry, jobId),
          ),
        ).toBe("recorded");
        // 未登记的另一条：同样的失败退款
        const liveEntry = await refundEntry(jobId);
        await repo.recordGatewayRefund({
          ledgerEntryId: liveEntry.id,
          jobId,
          paymentIntentId: "pi_got_refunds",
          amount: 3_000,
          reference: "re_got_live",
          createdAt: OLD_RECORDED_AT,
        });
        await repo.recordGatewayRefundEvent({
          refundId: "re_got_live",
          paymentIntentId: "pi_got_refunds",
          amount: 3_000,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });

        // 候选列表只剩未登记那条
        expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual([
          {
            ledgerEntryId: liveEntry.id,
            refundId: "re_got_live",
            amount: 3_000,
            createdAt: OLD_RECORDED_AT,
            status: "failed",
          },
        ]);
        // 已登记那条作不了废：返回 false、记录原样、没有作废记录
        expect(
          await repo.voidGatewayRefund(
            voidInput(offlineEntry.id, "re_got_offline"),
          ),
        ).toBe(false);
        // 两条失败退款记录都原样（顺序不是契约的一部分，按退款号排序）
        expect(
          (await repo.listGatewayRefundOutcomes([jobId]))
            .refunds.map((record) => record.reference)
            .sort(),
        ).toEqual(["re_got_live", "re_got_offline"]);
        // 未登记那条照旧可作废
        expect(
          await repo.voidGatewayRefund(voidInput(liveEntry.id, "re_got_live")),
        ).toBe(true);
      });

      it("已登记线下转账的分录：parts 一路同样不可列、不可作废，未登记的 part 照旧可作废（parts 路）", async () => {
        const jobId = await paidJob(2, "pi_got_parts");
        // 已登记线下转账的一条 part
        const offlineEntry = await refundEntry(jobId, 6_000);
        await repo.recordGatewayRefundPart(
          part(offlineEntry, jobId, "pi_got_parts", 6_000, "re_got_part_offline", OLD_RECORDED_AT),
        );
        await repo.recordGatewayRefundEvent({
          refundId: "re_got_part_offline",
          paymentIntentId: "pi_got_parts",
          amount: 6_000,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });
        expect(
          await repo.recordGuaranteeOfflineTransfer(
            offlineInput(offlineEntry, jobId),
          ),
        ).toBe("recorded");
        // 未登记的另一条 part
        const liveEntry = await refundEntry(jobId, 2_000);
        await repo.recordGatewayRefundPart(
          part(liveEntry, jobId, "pi_got_parts", 2_000, "re_got_part_live", OLD_RECORDED_AT),
        );
        await repo.recordGatewayRefundEvent({
          refundId: "re_got_part_live",
          paymentIntentId: "pi_got_parts",
          amount: 2_000,
          origin: "platform",
          status: "failed",
          at: OLD_RECORDED_AT,
        });

        // 候选列表只剩未登记那条 part
        expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual([
          {
            ledgerEntryId: liveEntry.id,
            refundId: "re_got_part_live",
            amount: 2_000,
            createdAt: OLD_RECORDED_AT,
            status: "failed",
          },
        ]);
        // 已登记那条 part 作不了废、行原样（未作废、还能从 parts 读出）
        expect(
          await repo.voidGatewayRefund(
            voidInput(offlineEntry.id, "re_got_part_offline"),
          ),
        ).toBe(false);
        expect(
          (await repo.listGatewayRefundParts([jobId]))
            .map((record) => record.reference)
            .sort(),
        ).toEqual(["re_got_part_live", "re_got_part_offline"]);
        // 未登记那条 part 照旧可作废
        expect(
          await repo.voidGatewayRefund(
            voidInput(liveEntry.id, "re_got_part_live"),
          ),
        ).toBe(true);
        expect(await repo.listGatewayRefundParts([jobId])).toEqual([
          expect.objectContaining({ reference: "re_got_part_offline" }),
        ]);
      });
    });

    // #2374（refund.failed 重新派发的存储层）：按分录批量查已作废的退款
    // 号，派发规则用它识别重放的旧退款号。原路径与拆分路径的作废记录都
    // 在 gateway_refund_voids 上，一次查询按分录归组。
    describe("按分录批量查已作废退款号（listGatewayRefundVoidedReferences）", () => {
      const VOID_AT = new Date("2026-06-03T10:00:00.000Z");
      const OLD_RECORDED_AT = new Date("2026-06-02T09:00:00.000Z");

      /** 退款形状的分录（不经业务命令直接种），金额可覆盖。 */
      async function refundEntry(jobId: string, amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      function voidInput(
        ledgerEntryId: string,
        refundId: string,
      ): GatewayRefundVoidInput {
        return {
          ledgerEntryId,
          refundId,
          operatorId: "operator-1",
          reason: "refund.failed, redispatch this entry",
          at: VOID_AT,
        };
      }

      function refundRow(
        entry: { id: string },
        jobId: string,
        paymentIntentId: string,
        reference: string,
        createdAt: Date,
        amount: Cents = 12_345,
      ) {
        return {
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId,
          amount,
          reference,
          createdAt,
        };
      }

      it("两条分录各作废一笔（一条原路径、一条拆分 part）：各只拿到自己的退款号，别的分录的作废号不混进来", async () => {
        // 原路径（gateway_refunds）
        const entryA = await refundEntry("job-vref-a");
        await repo.recordGatewayRefund(
          refundRow(
            entryA,
            "job-vref-a",
            "pi_vref_a",
            "re_vref_a",
            OLD_RECORDED_AT,
          ),
        );
        // 拆分路径（gateway_refund_parts）
        const entryB = await refundEntry("job-vref-b", 5_000);
        await repo.recordGatewayRefundPart(
          refundRow(
            entryB,
            "job-vref-b",
            "pi_vref_b",
            "re_vref_b",
            OLD_RECORDED_AT,
            5_000,
          ),
        );

        expect(
          await repo.voidGatewayRefund(voidInput(entryA.id, "re_vref_a")),
        ).toBe(true);
        expect(
          await repo.voidGatewayRefund(voidInput(entryB.id, "re_vref_b")),
        ).toBe(true);

        // 两条路径的作废记录都在同一张表上，一次查询按分录归组
        expect(
          await repo.listGatewayRefundVoidedReferences([entryA.id, entryB.id]),
        ).toEqual(
          new Map([
            [entryA.id, new Set(["re_vref_a"])],
            [entryB.id, new Set(["re_vref_b"])],
          ]),
        );
        // 只查一条分录时，另一条分录的作废号不能混进来
        expect(
          await repo.listGatewayRefundVoidedReferences([entryA.id]),
        ).toEqual(new Map([[entryA.id, new Set(["re_vref_a"])]]));
        expect(
          await repo.listGatewayRefundVoidedReferences([entryB.id]),
        ).toEqual(new Map([[entryB.id, new Set(["re_vref_b"])]]));
      });

      it("同一分录作废两次（作废→重派→再作废）：两条退款号都在集合里", async () => {
        const entry = await refundEntry("job-vref-twice");
        await repo.recordGatewayRefund(
          refundRow(
            entry,
            "job-vref-twice",
            "pi_vref_twice",
            "re_vref_t1",
            OLD_RECORDED_AT,
          ),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_t1")),
        ).toBe(true);
        // 重派后同一分录发出新退款号、再次作废
        await repo.recordGatewayRefund(
          refundRow(
            entry,
            "job-vref-twice",
            "pi_vref_twice",
            "re_vref_t2",
            VOID_AT,
          ),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_t2")),
        ).toBe(true);

        expect(
          await repo.listGatewayRefundVoidedReferences([entry.id]),
        ).toEqual(new Map([[entry.id, new Set(["re_vref_t1", "re_vref_t2"])]]));
      });

      // #2375（#2384 代理验收补充）：重放的两种形态
      it("同一分录同一个退款号被作废两次（重放旧号落了记录又被作废）：集合里只有这一个号", async () => {
        const entry = await refundEntry("job-vref-replay");
        const row = refundRow(
          entry,
          "job-vref-replay",
          "pi_vref_replay",
          "re_vref_replay",
          OLD_RECORDED_AT,
        );
        await repo.recordGatewayRefund(row);
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_replay")),
        ).toBe(true);
        // 幂等键未过期，网关重放旧号又被落成一行、再次作废
        await repo.recordGatewayRefund({ ...row, createdAt: VOID_AT });
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_replay")),
        ).toBe(true);

        expect(
          await repo.listGatewayRefundVoidedReferences([entry.id]),
        ).toEqual(new Map([[entry.id, new Set(["re_vref_replay"])]]));
      });

      it("传入重复的分录 id：结果与只传一次相同", async () => {
        const entry = await refundEntry("job-vref-dup");
        await repo.recordGatewayRefundPart(
          refundRow(
            entry,
            "job-vref-dup",
            "pi_vref_dup",
            "re_vref_dup",
            OLD_RECORDED_AT,
          ),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_dup")),
        ).toBe(true);

        const once = await repo.listGatewayRefundVoidedReferences([entry.id]);
        expect(once).toEqual(new Map([[entry.id, new Set(["re_vref_dup"])]]));
        expect(
          await repo.listGatewayRefundVoidedReferences([
            entry.id,
            entry.id,
            entry.id,
          ]),
        ).toEqual(once);
      });

      it("空列表返回空 Map；不存在的分录 id 不报错也不进结果；未作废的分录不进结果", async () => {
        expect(await repo.listGatewayRefundVoidedReferences([])).toEqual(
          new Map(),
        );

        // 未作废的分录：列表里有它也拿不到作废号（没有作废记录）
        const liveEntry = await refundEntry("job-vref-live");
        await repo.recordGatewayRefund(
          refundRow(
            liveEntry,
            "job-vref-live",
            "pi_vref_live",
            "re_vref_live",
            OLD_RECORDED_AT,
          ),
        );
        expect(
          await repo.listGatewayRefundVoidedReferences([
            "job-vref-missing",
            liveEntry.id,
          ]),
        ).toEqual(new Map());

        // 作废之后才出现在结果里；不存在的 id 仍不进结果
        expect(
          await repo.voidGatewayRefund(voidInput(liveEntry.id, "re_vref_live")),
        ).toBe(true);
        expect(
          await repo.listGatewayRefundVoidedReferences([
            "job-vref-missing",
            liveEntry.id,
          ]),
        ).toEqual(new Map([[liveEntry.id, new Set(["re_vref_live"])]]));
      });

      it("列表里的非法形状 id（控制字符、斜杠、非 ASCII 近形字符）按查无处理，不抛错、不影响合法 id 的结果", async () => {
        const entry = await refundEntry("job-vref-dirty");
        await repo.recordGatewayRefund(
          refundRow(
            entry,
            "job-vref-dirty",
            "pi_vref_dirty",
            "re_vref_dirty",
            OLD_RECORDED_AT,
          ),
        );
        expect(
          await repo.voidGatewayRefund(voidInput(entry.id, "re_vref_dirty")),
        ).toBe(true);

        expect(
          await repo.listGatewayRefundVoidedReferences([
            "entry\u00001",
            "entry/1",
            "entry／1",
            entry.id,
          ]),
        ).toEqual(new Map([[entry.id, new Set(["re_vref_dirty"])]]));
      });

      // #3690 拆 2（#3765）：已作废退款号被网关重放时的限频和退避状态。
      // 每条分录一行（ledger_entry_id 主键），refund.failed 派发规则
      //（#3766 接上）用它决定这条分录何时再告警、何时再调网关。它不是
      // 事实来源（事实在 gateway_refund_voids），丢了最多多告警一次。
      describe("已作废退款号重放的限频和退避状态（saveGatewayRefundReplayHold / listGatewayRefundReplayHolds）", () => {
        const ALERTED_AT = new Date("2026-06-03T10:00:00.000Z");
        const NEXT_ATTEMPT_AT = new Date("2026-06-03T10:10:00.000Z");

        /** 退款形状的分录（不经业务命令直接种）。 */
        function refundEntry(jobId: string) {
          return repo.appendLedgerEntry({
            at: PUBLISHED_AT,
            from: `SECURED:${jobId}`,
            to: "REQUESTER:requester-1",
            amount: 12_345,
            jobId,
            memo: "Refund Secured Amount",
          } satisfies NewLedgerEntry);
        }

        /** 每次调用都给新的 Date：用例里会改手里的对象，不能共用常量。 */
        function holdOf(ledgerEntryId: string): GatewayRefundReplayHold {
          return {
            ledgerEntryId,
            refundId: "re_replay",
            alertedAt: new Date(ALERTED_AT),
            nextAttemptAt: new Date(NEXT_ATTEMPT_AT),
            attempts: 1,
          };
        }

        it("写入后按分录 id 原样读回全部字段；两条分录各是各的，不混在一起", async () => {
          const entryA = await refundEntry("job-replay-hold-a");
          const entryB = await refundEntry("job-replay-hold-b");
          // 毫秒不为 0：锁住时间列的精度（PG 是微秒列，读回不能截掉毫秒）
          const holdB: GatewayRefundReplayHold = {
            ledgerEntryId: entryB.id,
            refundId: "re_replay_b",
            alertedAt: new Date("2026-06-04T01:02:03.456Z"),
            nextAttemptAt: new Date("2026-06-04T02:03:04.567Z"),
            attempts: 7,
          };
          await repo.saveGatewayRefundReplayHold(holdOf(entryA.id));
          await repo.saveGatewayRefundReplayHold(holdB);

          const holds = await repo.listGatewayRefundReplayHolds([
            entryA.id,
            entryB.id,
          ]);
          expect(holds).toEqual(
            new Map([
              [entryA.id, holdOf(entryA.id)],
              [entryB.id, holdB],
            ]),
          );
          expect([...holds.keys()]).toHaveLength(2);
          // Date 读回还是 Date（不是串），值逐字段相等
          const readB = holds.get(entryB.id);
          expect(readB?.alertedAt).toBeInstanceOf(Date);
          expect(readB?.nextAttemptAt).toBeInstanceOf(Date);
          // 单独读一条也只拿到自己那条
          expect(await repo.listGatewayRefundReplayHolds([entryB.id])).toEqual(
            new Map([[entryB.id, holdB]]),
          );
        });

        it("同一分录再写一次整行覆盖：读回的是第二次的全部字段，别的分录的行不受影响", async () => {
          const entry = await refundEntry("job-replay-hold-again");
          const other = await refundEntry("job-replay-hold-bystander");
          await repo.saveGatewayRefundReplayHold(holdOf(other.id));
          await repo.saveGatewayRefundReplayHold({
            ledgerEntryId: entry.id,
            refundId: "re_replay_round_1",
            alertedAt: new Date("2026-06-01T00:00:00.000Z"),
            nextAttemptAt: new Date("2026-06-01T00:10:00.000Z"),
            attempts: 1,
          });
          const second: GatewayRefundReplayHold = {
            ledgerEntryId: entry.id,
            // 网关回的是另一个作废号：算新一轮，四个字段全变
            refundId: "re_replay_round_2",
            alertedAt: new Date("2026-06-05T12:00:00.000Z"),
            nextAttemptAt: new Date("2026-06-05T12:20:00.000Z"),
            attempts: 2,
          };
          await repo.saveGatewayRefundReplayHold(second);

          expect(
            await repo.listGatewayRefundReplayHolds([entry.id, other.id]),
          ).toEqual(
            new Map([
              [entry.id, second],
              [other.id, holdOf(other.id)],
            ]),
          );
          // 这条分录在结果里只有一个键，没有第二次写入留下的残影
          const mine = await repo.listGatewayRefundReplayHolds([entry.id]);
          expect(mine.size).toBe(1);
          expect(mine.get(entry.id)).toEqual(second);
        });

        it("没有记录的 id 不出现在结果里：没写过状态的分录、不存在的分录 id", async () => {
          const held = await refundEntry("job-replay-hold-held");
          const untouched = await refundEntry("job-replay-hold-untouched");
          await repo.saveGatewayRefundReplayHold(holdOf(held.id));

          expect(await repo.listGatewayRefundReplayHolds([untouched.id])).toEqual(
            new Map(),
          );
          expect(
            await repo.listGatewayRefundReplayHolds([
              "job-replay-hold-no-such-entry",
            ]),
          ).toEqual(new Map());
          // 混在一起查：只有有记录的那条
          expect(
            await repo.listGatewayRefundReplayHolds([
              held.id,
              untouched.id,
              "job-replay-hold-no-such-entry",
            ]),
          ).toEqual(new Map([[held.id, holdOf(held.id)]]));
        });

        it("空列表返回空 Map，库里有记录也不返回", async () => {
          const entry = await refundEntry("job-replay-hold-empty");
          await repo.saveGatewayRefundReplayHold(holdOf(entry.id));

          expect(await repo.listGatewayRefundReplayHolds([])).toEqual(
            new Map(),
          );
        });

        it("列表里的非法形状 id（控制字符、斜杠、非 ASCII 近形字符、空串、超长串）按查无处理，不抛错、不影响合法 id 的结果", async () => {
          const entry = await refundEntry("job-replay-hold-dirty");
          await repo.saveGatewayRefundReplayHold(holdOf(entry.id));

          expect(
            await repo.listGatewayRefundReplayHolds([
              "entry\u00001",
              "entry/1",
              "entry\\1",
              "entry／1",
              "",
              "x".repeat(129),
              entry.id,
            ]),
          ).toEqual(new Map([[entry.id, holdOf(entry.id)]]));
          // 整理后全是非法形状：与空列表同口径，返回空 Map
          expect(
            await repo.listGatewayRefundReplayHolds([
              "entry\u00001",
              "entry/1",
              "entry／1",
            ]),
          ).toEqual(new Map());
        });

        it("读回的与传入的对象改了都不影响存储：写时拷贝、读时也拷贝", async () => {
          const entry = await refundEntry("job-replay-hold-copy");
          const input = holdOf(entry.id);
          await repo.saveGatewayRefundReplayHold(input);
          // 写完之后调用方改手里的对象（含 Date）
          input.refundId = "re_mutated";
          input.attempts = 99;
          input.alertedAt.setUTCFullYear(1999);

          const first = await repo.listGatewayRefundReplayHolds([entry.id]);
          expect(first).toEqual(new Map([[entry.id, holdOf(entry.id)]]));
          // 读侧改返回的对象也改不到存储
          const read = first.get(entry.id);
          if (read === undefined) {
            throw new Error(`listGatewayRefundReplayHolds(${entry.id}) 意外返回空`);
          }
          read.refundId = "re_mutated";
          read.attempts = 99;
          read.alertedAt.setUTCFullYear(1999);
          expect(
            await repo.listGatewayRefundReplayHolds([entry.id]),
          ).toEqual(new Map([[entry.id, holdOf(entry.id)]]));
        });
      });

      // REF-039（#3697）：作废次数按路径 / 来源分开数，重派时幂等键带
      // `:v<n>` 后缀。数 gateway_refund_voids 行，同一退款号作废两次算
      // 2；作废号属于该分录某条 gateway_refund_parts 的归到该 part 的
      // PaymentIntent，否则归原路径 refunds。
      describe("按分录批量统计作废次数（countGatewayRefundVoids）", () => {
        it("原路径与拆分 part 分开归组：原路径的作废计入 refunds，拆分 part 的按 PaymentIntent 计入 parts", async () => {
          // 原路径（gateway_refunds）
          const entryA = await refundEntry("job-vcount-a");
          await repo.recordGatewayRefund(
            refundRow(
              entryA,
              "job-vcount-a",
              "pi_vcount_a",
              "re_vcount_a",
              OLD_RECORDED_AT,
            ),
          );
          expect(
            await repo.voidGatewayRefund(voidInput(entryA.id, "re_vcount_a")),
          ).toBe(true);
          // 拆分路径（gateway_refund_parts）
          const entryB = await refundEntry("job-vcount-b", 5_000);
          await repo.recordGatewayRefundPart(
            refundRow(
              entryB,
              "job-vcount-b",
              "pi_vcount_b",
              "re_vcount_b",
              OLD_RECORDED_AT,
              5_000,
            ),
          );
          expect(
            await repo.voidGatewayRefund(voidInput(entryB.id, "re_vcount_b")),
          ).toBe(true);

          expect(
            await repo.countGatewayRefundVoids([entryA.id, entryB.id]),
          ).toEqual(
            new Map([
              [entryA.id, { refunds: 1, parts: new Map() }],
              [entryB.id, { refunds: 0, parts: new Map([["pi_vcount_b", 1]]) }],
            ]),
          );
        });

        it("同一分录两个来源分开计：来源 X 作废 2 次、来源 Y 作废 1 次，各自的 n 互不影响", async () => {
          const entry = await refundEntry("job-vcount-xy", 8_000);
          await repo.recordGatewayRefundPart(
            refundRow(
              entry,
              "job-vcount-xy",
              "pi_vcount_x",
              "re_vcount_x1",
              OLD_RECORDED_AT,
              4_000,
            ),
          );
          await repo.recordGatewayRefundPart(
            refundRow(
              entry,
              "job-vcount-xy",
              "pi_vcount_y",
              "re_vcount_y1",
              OLD_RECORDED_AT,
              4_000,
            ),
          );
          expect(
            await repo.voidGatewayRefund(voidInput(entry.id, "re_vcount_x1")),
          ).toBe(true);
          // X 重派后再作废一次；Y 只作废一次
          await repo.recordGatewayRefundPart(
            refundRow(
              entry,
              "job-vcount-xy",
              "pi_vcount_x",
              "re_vcount_x2",
              VOID_AT,
              4_000,
            ),
          );
          expect(
            await repo.voidGatewayRefund(voidInput(entry.id, "re_vcount_x2")),
          ).toBe(true);
          expect(
            await repo.voidGatewayRefund(voidInput(entry.id, "re_vcount_y1")),
          ).toBe(true);

          expect(await repo.countGatewayRefundVoids([entry.id])).toEqual(
            new Map([
              [
                entry.id,
                {
                  refunds: 0,
                  parts: new Map([
                    ["pi_vcount_x", 2],
                    ["pi_vcount_y", 1],
                  ]),
                },
              ],
            ]),
          );
        });

        it("同一退款号被作废两次算 2 次（重放旧号落了记录又被作废）", async () => {
          const entry = await refundEntry("job-vcount-replay");
          const row = refundRow(
            entry,
            "job-vcount-replay",
            "pi_vcount_replay",
            "re_vcount_replay",
            OLD_RECORDED_AT,
          );
          await repo.recordGatewayRefund(row);
          expect(
            await repo.voidGatewayRefund(
              voidInput(entry.id, "re_vcount_replay"),
            ),
          ).toBe(true);
          // 幂等键未过期，网关重放旧号又被落成一行、再次作废
          await repo.recordGatewayRefund({ ...row, createdAt: VOID_AT });
          expect(
            await repo.voidGatewayRefund(
              voidInput(entry.id, "re_vcount_replay"),
            ),
          ).toBe(true);

          expect(await repo.countGatewayRefundVoids([entry.id])).toEqual(
            new Map([[entry.id, { refunds: 2, parts: new Map() }]]),
          );
        });

        it("空列表返回空 Map；未作废的分录与不存在的 id 不在结果里", async () => {
          expect(await repo.countGatewayRefundVoids([])).toEqual(new Map());

          const liveEntry = await refundEntry("job-vcount-live");
          await repo.recordGatewayRefund(
            refundRow(
              liveEntry,
              "job-vcount-live",
              "pi_vcount_live",
              "re_vcount_live",
              OLD_RECORDED_AT,
            ),
          );
          expect(
            await repo.countGatewayRefundVoids([
              "job-vcount-missing",
              liveEntry.id,
            ]),
          ).toEqual(new Map());
        });

        it("非法形状 id（控制字符、斜杠、非 ASCII 近形字符）按查无处理，不抛错、不影响合法 id 的结果", async () => {
          const entry = await refundEntry("job-vcount-dirty");
          await repo.recordGatewayRefund(
            refundRow(
              entry,
              "job-vcount-dirty",
              "pi_vcount_dirty",
              "re_vcount_dirty",
              OLD_RECORDED_AT,
            ),
          );
          expect(
            await repo.voidGatewayRefund(voidInput(entry.id, "re_vcount_dirty")),
          ).toBe(true);

          expect(
            await repo.countGatewayRefundVoids([
              "entry\u00001",
              "entry/1",
              "entry／1",
              entry.id,
            ]),
          ).toEqual(new Map([[entry.id, { refunds: 1, parts: new Map() }]]));
        });
      });
    });

    // #1014：退款派发每轮的输入改为按条件查（listPendingRefundEntries），
    // 不再全表读账本和 gateway_refunds。口径：①形状同退款派发——jobId
    // 非空、to = REQUESTER:*、from = SECURED:* 或 FEE；②还没处理完——
    // 不在 gateway_refunds、不在 shortfalls、parts 合计不满额（与
    // listGatewayRefundEntryIds 互补）；③Job 的付款记录带 PaymentIntent
    // （没有的话限量之后会每轮占住名额，后面的分录饿死）。按写入顺序取
    // 前 limit 条。
    describe("listPendingRefundEntries（#1014 待派发退款分录）", () => {
      /** 条件③的前提：一张付款记录带 PaymentIntent 的 Job。 */
      async function paidJob(n: number, paymentIntentId: string) {
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price: 10_000,
          fee: 530,
        });
        await repo.setJobPaymentIntent(job.id, paymentIntentId);
        return job.id;
      }

      /** 不经业务命令直接种一条分录；from、to 与 memo 可覆盖来破坏形状。 */
      async function seedEntry(input: {
        jobId?: string;
        amount?: Cents;
        from?: string;
        to?: string;
        memo?: string;
      }) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: input.from ?? `SECURED:${input.jobId}`,
          to: input.to ?? "REQUESTER:requester-1",
          amount: input.amount ?? 5_000,
          ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
          memo: input.memo ?? "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      it("退款形状之外的分录不进结果：SECURED→PAYABLE、GUARANTEE 出资（默认 memo）、没有 jobId 的都排除", async () => {
        const jobId = await paidJob(1, "pi_pending_shape");
        await seedEntry({ jobId, to: "PAYABLE:worker-1", amount: 5_000 });
        await seedEntry({ jobId, from: "GUARANTEE", amount: 2_000 });
        // 没有 jobId 的退款形状分录（造不出来但库是脏的时可能混进）也排除
        await seedEntry({ from: "FEE", amount: 300 });
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);
      });

      it("新格式 Guarantee 赔付分录进结果；带 by operator 的旧格式与前缀不符的 memo 都不进（#3037）", async () => {
        const jobId = await paidJob(1, "pi_pending_guarantee");
        const fresh = await seedEntry({
          jobId,
          from: "GUARANTEE",
          amount: 2_000,
          memo: "Guarantee payout for warranty claim 0c9b6c2e-1c1d-4f4a-9f6e-2b7c8d9e0f1a",
        });
        // 存量截止：#3035 之前带 by operator 的旧格式不派发
        await seedEntry({
          jobId,
          from: "GUARANTEE",
          amount: 3_000,
          memo: "Guarantee payout for warranty claim claim-1 by operator op-1",
        });
        // 默认 memo（Refund Secured Amount）不带前缀，也不派发
        await seedEntry({ jobId, from: "GUARANTEE", amount: 4_000 });
        const pending = await repo.listPendingRefundEntries(50);
        expect(pending.map((entry) => entry.id)).toEqual([fresh.id]);
        expect(pending[0]).toMatchObject({ from: "GUARANTEE", amount: 2_000 });
      });

      it("已有 gateway_refunds 或 shortfall 的分录排除，都没有的保留", async () => {
        const jobId = await paidJob(1, "pi_pending_recorded");
        const refunded = await seedEntry({ jobId });
        const shortfalled = await seedEntry({ jobId });
        const pending = await seedEntry({ jobId });
        await repo.recordGatewayRefund({
          ledgerEntryId: refunded.id,
          jobId,
          paymentIntentId: "pi_pending_recorded",
          amount: 5_000,
          reference: "re_pending_recorded",
        });
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: shortfalled.id,
          jobId,
          paymentIntentId: "pi_pending_recorded",
          entryAmount: 5_000,
          refundedAmount: 0,
          shortfall: 5_000,
        });
        // 结果是完整分录（含金额、memo），不是只有 id
        expect(await repo.listPendingRefundEntries(50)).toEqual([pending]);
      });

      it("parts 合计满额的排除，不满额的仍算待派发（与已处理集合互补）", async () => {
        const jobId = await paidJob(1, "pi_pending_parts");
        const full = await seedEntry({ jobId, amount: 15_000 });
        const partial = await seedEntry({ jobId, amount: 15_000 });
        await repo.recordGatewayRefundPart({
          ledgerEntryId: full.id,
          jobId,
          paymentIntentId: "pi_pending_parts",
          amount: 15_000,
          reference: "re_pending_full",
          createdAt: PUBLISHED_AT,
        });
        // 满额的那条不回来，还没拆分过的那条在
        expect(await repo.listPendingRefundEntries(50)).toEqual([partial]);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: partial.id,
          jobId,
          paymentIntentId: "pi_pending_parts",
          amount: 5_000,
          reference: "re_pending_partial",
          createdAt: PUBLISHED_AT,
        });
        // parts 不满额的仍在（下一轮按落库 parts 续退）
        expect(await repo.listPendingRefundEntries(50)).toEqual([partial]);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: partial.id,
          jobId,
          paymentIntentId: "pi_pending_parts_2",
          amount: 10_000,
          reference: "re_pending_partial_2",
          createdAt: PUBLISHED_AT,
        });
        // 补满之后整条算处理完，不再回来
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);
      });

      it("付款记录没有 PaymentIntent 的排除，没有付款记录的也排除；拿到 PI 后进结果", async () => {
        const noIntent = await repo.saveJobAwaitingPayment(newJob(1), {
          price: 10_000,
          fee: 530,
        });
        const noPayment = await repo.saveJob(newJob(2));
        const intentJobId = await paidJob(3, "pi_pending_intent");
        const noIntentEntry = await seedEntry({ jobId: noIntent.id });
        const noPaymentEntry = await seedEntry({ jobId: noPayment.id });
        const intentEntry = await seedEntry({ jobId: intentJobId });
        expect(await repo.listPendingRefundEntries(50)).toEqual([intentEntry]);

        await repo.setJobPaymentIntent(noIntent.id, "pi_pending_late");
        expect(await repo.listPendingRefundEntries(50)).toEqual([
          noIntentEntry,
          intentEntry,
        ]);
      });

      it("limit 生效：按写入顺序取前 N 条；不是正整数（0、负数、小数）返回空数组", async () => {
        const first = await seedEntry({
          jobId: await paidJob(1, "pi_pending_limit_1"),
        });
        const second = await seedEntry({
          jobId: await paidJob(2, "pi_pending_limit_2"),
        });
        const third = await seedEntry({
          jobId: await paidJob(3, "pi_pending_limit_3"),
        });
        expect(
          (await repo.listPendingRefundEntries(2)).map((entry) => entry.id),
        ).toEqual([first.id, second.id]);
        expect(
          (await repo.listPendingRefundEntries(1)).map((entry) => entry.id),
        ).toEqual([first.id]);
        // 超过存量时全量返回，顺序同账本写入顺序
        expect(
          (await repo.listPendingRefundEntries(50)).map((entry) => entry.id),
        ).toEqual([first.id, second.id, third.id]);
        for (const bad of [0, -1, 1.5]) {
          expect(await repo.listPendingRefundEntries(bad)).toEqual([]);
        }
      });

      it("FEE 出资、有 jobId 的 Service Fee 退款分录进结果（#2189 代理验收补充）", async () => {
        const jobId = await paidJob(1, "pi_pending_fee");
        const feeEntry = await seedEntry({ jobId, from: "FEE", amount: 530 });
        expect(await repo.listPendingRefundEntries(50)).toEqual([feeEntry]);
      });

      it("PAYMENT_FEE 出资、退给 Requester 的支付手续费退款分录进结果（#2966）", async () => {
        const jobId = await paidJob(1, "pi_pending_payment_fee");
        const entry = await seedEntry({
          jobId,
          from: PAYMENT_FEE_ACCOUNT,
          amount: 212,
        });
        expect(await repo.listPendingRefundEntries(50)).toEqual([entry]);
      });

      it("PAYMENT_FEE 出资但 to 不是 Requester 的分录不进结果（#2966）", async () => {
        const jobId = await paidJob(1, "pi_pending_payment_fee_shape");
        // PAYMENT_FEE 出资、退给 Worker 的分录（to 不是 REQUESTER:%）
        await seedEntry({
          jobId,
          from: PAYMENT_FEE_ACCOUNT,
          to: "PAYABLE:worker-1",
        });
        // 首次付款的 Payment Fee 入账（REQUESTER:<id> → PAYMENT_FEE）
        await repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: "REQUESTER:requester-1",
          to: PAYMENT_FEE_ACCOUNT,
          amount: 212,
          jobId,
          memo: "Payment Fee",
        } satisfies NewLedgerEntry);
        // 没有 jobId 的 PAYMENT_FEE → Requester 分录也排除
        await seedEntry({ from: PAYMENT_FEE_ACCOUNT, amount: 212 });
        expect(await repo.listPendingRefundEntries(50)).toEqual([]);
      });

      it("先过滤再限量：排在前面的已处理、没有 PI 的分录不占名额（#2189 代理验收补充）", async () => {
        const refundedJobId = await paidJob(1, "pi_pending_order_done");
        const refunded = await seedEntry({ jobId: refundedJobId });
        await repo.recordGatewayRefund({
          ledgerEntryId: refunded.id,
          jobId: refundedJobId,
          paymentIntentId: "pi_pending_order_done",
          amount: 5_000,
          reference: "re_pending_order_done",
        });
        const noIntent = await repo.saveJobAwaitingPayment(newJob(2), {
          price: 10_000,
          fee: 530,
        });
        await seedEntry({ jobId: noIntent.id });
        const due = await seedEntry({
          jobId: await paidJob(3, "pi_pending_order_due"),
        });
        expect(
          (await repo.listPendingRefundEntries(1)).map((entry) => entry.id),
        ).toEqual([due.id]);
      });

      // #3634：可重试的退款派发失败按 Job 记退避（refund_dispatch_attempts），
      // 待派发查询在查询阶段就排除仍在退避期内的 Job，避免退避中的分录
      // 占满每轮名额、误报 stalled。
      it("传 now 时按 Job 排除退避中的分录：同一 Job 的其他分录一起暂停，到期后重新出现", async () => {
        const backoffJobId = await paidJob(1, "pi_backoff_job");
        const backoff = await seedEntry({ jobId: backoffJobId });
        const sameJobOther = await seedEntry({ jobId: backoffJobId });
        const otherJob = await seedEntry({
          jobId: await paidJob(2, "pi_backoff_other"),
        });
        const at = new Date("2026-01-01T09:00:00.000Z");
        await repo.recordRefundDispatchAttempt({
          ledgerEntryId: backoff.id,
          jobId: backoffJobId,
          nextAttemptAt: new Date(at.getTime() + 10_000),
          errorKind: "network",
          balanceRetryNUsed: 0,
          at,
        });
        // now 在退避期内：该 Job 的两条分录都不在（按 Job 排除，不是只
        // 排除记录退避的那一条），别的 Job 不受影响
        expect(
          (await repo.listPendingRefundEntries(50, at)).map(
            (entry) => entry.id,
          ),
        ).toEqual([otherJob.id]);
        // 恰好到 next_attempt_at 就不算退避中（条件是严格大于）：分录回来
        expect(
          (
            await repo.listPendingRefundEntries(
              50,
              new Date(at.getTime() + 10_000),
            )
          ).map((entry) => entry.id),
        ).toEqual([backoff.id, sameJobOther.id, otherJob.id]);
        // 不传 now 行为与现在完全一致：退避记录不排除任何分录
        expect(
          (await repo.listPendingRefundEntries(50)).map((entry) => entry.id),
        ).toEqual([backoff.id, sameJobOther.id, otherJob.id]);
      });

      it("claimJobRefundedNotice 的「还有待派发分录」判断不受退避影响", async () => {
        const jobId = await paidJob(1, "pi_backoff_claim");
        const entry = await seedEntry({ jobId });
        const at = new Date("2026-01-01T09:00:00.000Z");
        await repo.recordRefundDispatchAttempt({
          ledgerEntryId: entry.id,
          jobId,
          nextAttemptAt: new Date(at.getTime() + 60_000),
          errorKind: "network",
          balanceRetryNUsed: 0,
          at,
        });
        // 分录退避中但没处理完：仍然算「还有待派发分录」，不发 jobRefunded
        expect(await repo.claimJobRefundedNotice(jobId)).toBeNull();
        // 处理完（网关退款落库）后，退避记录还没清也不影响占位：判断只看
        // 待派发口径，不看退避
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: "pi_backoff_claim",
          amount: 5_000,
          reference: "re_backoff_claim",
        });
        expect(await repo.claimJobRefundedNotice(jobId)).toBe(entry.id);
      });

      it("传 now 时仍是先过滤再限量；now 不是有效的 Date 直接拒绝、不查库", async () => {
        const backoffJobId = await paidJob(1, "pi_backoff_limit_1");
        const backoff = await seedEntry({ jobId: backoffJobId });
        const due = await seedEntry({
          jobId: await paidJob(2, "pi_backoff_limit_2"),
        });
        const at = new Date("2026-01-01T09:00:00.000Z");
        await repo.recordRefundDispatchAttempt({
          ledgerEntryId: backoff.id,
          jobId: backoffJobId,
          nextAttemptAt: new Date(at.getTime() + 10_000),
          errorKind: "network",
          balanceRetryNUsed: 0,
          at,
        });
        // 退避中的分录不占名额：limit 1 也取到的是过滤后的第一条
        expect(
          (await repo.listPendingRefundEntries(1, at)).map(
            (entry) => entry.id,
          ),
        ).toEqual([due.id]);
        // 退避与 limit 的既有口径一致：不是正整数的 limit 照旧返回空数组
        expect(await repo.listPendingRefundEntries(0, at)).toEqual([]);
        // 时间非法被拒：无效 Date、非 Date 都一样，两个实现不能一边悄悄
        // 放行、一边撞库报 5xx
        for (const badNow of [
          new Date("not a date"),
          "2026-01-01T09:00:00.000Z",
          at.getTime(),
          null,
        ]) {
          await expect(
            repo.listPendingRefundEntries(50, badNow as unknown as Date),
          ).rejects.toThrow(RefundDispatchAttemptInvalidError);
        }
      });
      // #3634：退款派发退避状态的存储（Web 多实例 + 独立调度进程，状态只能
      // 放库里）。recordRefundDispatchAttempt 累加次数并覆盖下次时间，
      // getRefundDispatchAttempt 读回，clearRefundDispatchAttempt 在派发
      // 成功后清除。
      describe("refundDispatchAttempts（#3634 退款派发退避状态）", () => {
        /** 种一条带 PI 付款记录的 Job 和一条退款分录（退避行挂在分录上）。 */
        async function seedBackoffEntry(n: number) {
          const jobId = await paidJob(n, `pi_backoff_store_${n}`);
          const entry = await seedEntry({ jobId });
          return { jobId, entryId: entry.id };
        }

        it("recordRefundDispatchAttempt 第一次记 1 次，再记累加并覆盖下次时间与错误类别", async () => {
          const { jobId, entryId } = await seedBackoffEntry(1);
          const firstAt = new Date("2026-01-01T09:00:00.000Z");
          expect(
            await repo.recordRefundDispatchAttempt({
              ledgerEntryId: entryId,
              jobId,
              nextAttemptAt: new Date(firstAt.getTime() + 10_000),
              errorKind: "network",
              balanceRetryNUsed: 0,
              at: firstAt,
            }),
          ).toEqual({ attempts: 1 });
          expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
            attempts: 1,
            nextAttemptAt: new Date(firstAt.getTime() + 10_000),
            lastErrorKind: "network",
            balanceRetryN: 0,
          });
          const secondAt = new Date(firstAt.getTime() + 10_000);
          expect(
            await repo.recordRefundDispatchAttempt({
              ledgerEntryId: entryId,
              jobId,
              nextAttemptAt: new Date(secondAt.getTime() + 20_000),
              errorKind: "rate_limited",
              balanceRetryNUsed: 0,
              at: secondAt,
            }),
          ).toEqual({ attempts: 2 });
          expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
            attempts: 2,
            nextAttemptAt: new Date(secondAt.getTime() + 20_000),
            lastErrorKind: "rate_limited",
            balanceRetryN: 0,
          });
        });

        it("balanceRetryNUsed + balanceInsufficient：余额不足把换键计数推到「用的那把 + 1」，别的失败保持在那把键；次数照常累加（#3776）", async () => {
          const { jobId, entryId } = await seedBackoffEntry(4);
          const at = new Date("2026-01-01T09:00:03.456Z");
          const nextAttemptAt = new Date(at.getTime() + 10_000);
          const input = {
            ledgerEntryId: entryId,
            jobId,
            nextAttemptAt,
            at,
          };
          // 第一次就是余额不足（用的原键，第 0 把）：次数 1，换键计数 1
          expect(
            await repo.recordRefundDispatchAttempt({
              ...input,
              errorKind: "balance_insufficient",
              balanceRetryNUsed: 0,
              balanceInsufficient: true,
            }),
          ).toEqual({ attempts: 1 });
          expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
            attempts: 1,
            nextAttemptAt,
            lastErrorKind: "balance_insufficient",
            balanceRetryN: 1,
          });
          // 第二次是网络错误（用的 :b1）：次数 +1，换键计数不变（网络错误
          // 不换键，但也不往回退到原键）
          expect(
            await repo.recordRefundDispatchAttempt({
              ...input,
              errorKind: "Error",
              balanceRetryNUsed: 1,
            }),
          ).toEqual({ attempts: 2 });
          expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
            attempts: 2,
            nextAttemptAt,
            lastErrorKind: "Error",
            balanceRetryN: 1,
          });
          // 第三次又是余额不足（用的 :b1）：次数 3，换键计数 2
          expect(
            await repo.recordRefundDispatchAttempt({
              ...input,
              errorKind: "balance_insufficient",
              balanceRetryNUsed: 1,
              balanceInsufficient: true,
            }),
          ).toEqual({ attempts: 3 });
          expect(await repo.getRefundDispatchAttempt(entryId)).toEqual({
            attempts: 3,
            nextAttemptAt,
            lastErrorKind: "balance_insufficient",
            balanceRetryN: 2,
          });
        });

        it("balanceRetryNUsed：计数按用的那把键取大，不在库里的值上累加——两个进程都用原键拿到余额不足只推到 1，过期进程的旧键不往回拉（#3776 人审）", async () => {
          const { jobId, entryId } = await seedBackoffEntry(8);
          const other = await seedBackoffEntry(9);
          const at = new Date("2026-01-01T09:00:03.456Z");
          const nextAttemptAt = new Date(at.getTime() + 10_000);
          const insufficient = (
            ledgerEntryId: string,
            entryJobId: string,
            balanceRetryNUsed: number,
          ) =>
            repo.recordRefundDispatchAttempt({
              ledgerEntryId,
              jobId: entryJobId,
              nextAttemptAt,
              errorKind: "balance_insufficient",
              at,
              balanceRetryNUsed,
              balanceInsufficient: true,
            });
          // 两次都用原键（第 0 把）答余额不足：次数 2，计数只到 1
          await insufficient(entryId, jobId, 0);
          expect(await insufficient(entryId, jobId, 0)).toEqual({
            attempts: 2,
          });
          expect(await repo.getRefundDispatchAttempt(entryId)).toMatchObject({
            attempts: 2,
            balanceRetryN: 1,
          });
          // 先用 :b1 答余额不足推到 2，再来一个过期进程用原键答的：还是 2
          await insufficient(other.entryId, other.jobId, 1);
          expect(
            await repo.getRefundDispatchAttempt(other.entryId),
          ).toMatchObject({ attempts: 1, balanceRetryN: 2 });
          await insufficient(other.entryId, other.jobId, 0);
          expect(
            await repo.getRefundDispatchAttempt(other.entryId),
          ).toMatchObject({ attempts: 2, balanceRetryN: 2 });
        });

        it.each([-1, 1.5, Number.NaN, undefined])(
          "balanceRetryNUsed 不是非负整数（%s）：抛 RefundDispatchAttemptInvalidError，不留状态（#3776）",
          async (balanceRetryNUsed) => {
            const { jobId, entryId } = await seedBackoffEntry(10);
            const at = new Date("2026-01-01T09:00:03.456Z");
            // 类型上是必填的 number；undefined 模拟类型撒谎的调用方（漏传）
            await expect(
              repo.recordRefundDispatchAttempt({
                ledgerEntryId: entryId,
                jobId,
                nextAttemptAt: new Date(at.getTime() + 10_000),
                errorKind: "balance_insufficient",
                at,
                balanceRetryNUsed: balanceRetryNUsed as number,
                balanceInsufficient: true,
              }),
            ).rejects.toBeInstanceOf(RefundDispatchAttemptInvalidError);
            expect(await repo.getRefundDispatchAttempt(entryId)).toBeNull();
          },
        );

        it("balanceInsufficient 不是布尔值（字符串 yes）：抛 RefundDispatchAttemptInvalidError，不留状态（#3776）", async () => {
          const { jobId, entryId } = await seedBackoffEntry(11);
          const at = new Date("2026-01-01T09:00:03.456Z");
          await expect(
            repo.recordRefundDispatchAttempt({
              ledgerEntryId: entryId,
              jobId,
              nextAttemptAt: new Date(at.getTime() + 10_000),
              errorKind: "balance_insufficient",
              at,
              balanceRetryNUsed: 0,
              balanceInsufficient: "yes" as unknown as boolean,
            }),
          ).rejects.toBeInstanceOf(RefundDispatchAttemptInvalidError);
          expect(await repo.getRefundDispatchAttempt(entryId)).toBeNull();
        });

        it("键只能往前推：行被清掉后重新记，带着这次用的 :b1 的计数 1、不是余额不足——写回 1，不落回 0；库里已经更靠后时不往回拉（#3776 人审 N1）", async () => {
          const { jobId, entryId } = await seedBackoffEntry(12);
          const at = new Date("2026-01-01T09:00:03.456Z");
          const nextAttemptAt = new Date(at.getTime() + 10_000);
          const record = (
            errorKind: string,
            balanceRetryNUsed: number,
            balanceInsufficient?: boolean,
          ) =>
            repo.recordRefundDispatchAttempt({
              ledgerEntryId: entryId,
              jobId,
              nextAttemptAt,
              errorKind,
              at,
              balanceRetryNUsed,
              ...(balanceInsufficient === undefined
                ? {}
                : { balanceInsufficient }),
            });
          // 原键答余额不足：计数推到 1，下一把是 :b1
          await record("balance_insufficient", 0, true);
          expect(await repo.getRefundDispatchAttempt(entryId)).toMatchObject({
            attempts: 1,
            balanceRetryN: 1,
          });
          // 另一个进程把这条分录处理完、清掉了行
          await repo.clearRefundDispatchAttempt(entryId);
          expect(await repo.getRefundDispatchAttempt(entryId)).toBeNull();
          // 过期进程在 :b1 上遇到网络错误（钱可能已经退出去），重新记的
          // 行必须还停在 1：写回 0 的话下一轮会用从没用过的原键再退一次
          await record("Error", 1);
          expect(await repo.getRefundDispatchAttempt(entryId)).toMatchObject({
            attempts: 1,
            lastErrorKind: "Error",
            balanceRetryN: 1,
          });
          // 库里已经推到 3（别的进程在 :b2 上又答了余额不足）：再用 :b1
          // 的失败记一次，还是 3
          await record("balance_insufficient", 2, true);
          expect(await repo.getRefundDispatchAttempt(entryId)).toMatchObject({
            attempts: 2,
            balanceRetryN: 3,
          });
          await record("Error", 1);
          expect(await repo.getRefundDispatchAttempt(entryId)).toMatchObject({
            attempts: 3,
            lastErrorKind: "Error",
            balanceRetryN: 3,
          });
        });

        it("listRefundDispatchAttempts 按分录 id 批量读退避状态：只返回记过的分录，字段逐个读回（#3776）", async () => {
          const a = await seedBackoffEntry(5);
          const b = await seedBackoffEntry(6);
          const untouched = await seedBackoffEntry(7);
          // 毫秒不为 0：锁住时间列的精度（PG 是微秒列，读回不能截掉毫秒）
          const at = new Date("2026-01-01T09:04:05.678Z");
          const nextAttemptAt = new Date(at.getTime() + 10_000);
          await repo.recordRefundDispatchAttempt({
            ledgerEntryId: a.entryId,
            jobId: a.jobId,
            nextAttemptAt,
            errorKind: "balance_insufficient",
            at,
            balanceRetryNUsed: 0,
            balanceInsufficient: true,
          });
          await repo.recordRefundDispatchAttempt({
            ledgerEntryId: b.entryId,
            jobId: b.jobId,
            nextAttemptAt,
            errorKind: "network",
            balanceRetryNUsed: 0,
            at,
          });

          const attemptA = {
            attempts: 1,
            nextAttemptAt,
            lastErrorKind: "balance_insufficient",
            balanceRetryN: 1,
          };
          const attemptB = {
            attempts: 1,
            nextAttemptAt,
            lastErrorKind: "network",
            balanceRetryN: 0,
          };
          expect(
            await repo.listRefundDispatchAttempts([a.entryId, b.entryId]),
          ).toEqual(
            new Map([
              [a.entryId, attemptA],
              [b.entryId, attemptB],
            ]),
          );
          // Date 读回还是 Date（不是串）
          expect(
            (await repo.listRefundDispatchAttempts([a.entryId])).get(a.entryId)
          ?.nextAttemptAt,
          ).toBeInstanceOf(Date);
          // 没记过的分录、不存在的 id 不在返回里；重复的 id 只算一条；单独
          // 读一条只拿到自己那条
          expect(
            await repo.listRefundDispatchAttempts([
              a.entryId,
              a.entryId,
              untouched.entryId,
              "entry-missing",
            ]),
          ).toEqual(new Map([[a.entryId, attemptA]]));
          // 空列表返回空 Map，库里有记录也不返回
          expect(await repo.listRefundDispatchAttempts([])).toEqual(new Map());
          // 列表里的非法形状 id（控制字符、斜杠、非 ASCII 近形字符、空串、
          // 超长串）按查无处理，不抛错、不影响合法 id 的结果
          expect(
            await repo.listRefundDispatchAttempts([
              "entry\u00001",
              "entry/1",
              "entry\\1",
              "entry／1",
              "",
              "x".repeat(129),
              b.entryId,
            ]),
          ).toEqual(new Map([[b.entryId, attemptB]]));
          // 读回的对象可以随意改，不影响存储
          (await repo.listRefundDispatchAttempts([b.entryId])).get(b.entryId)!
            .nextAttemptAt.setUTCFullYear(1999);
          expect(
            await repo.listRefundDispatchAttempts([b.entryId]),
          ).toEqual(new Map([[b.entryId, attemptB]]));
          // clear 之后不再返回，另一条不受影响
          await repo.clearRefundDispatchAttempt(a.entryId);
          expect(
            await repo.listRefundDispatchAttempts([a.entryId, b.entryId]),
          ).toEqual(new Map([[b.entryId, attemptB]]));
        });

        it("clearRefundDispatchAttempt 删除退避状态；没记录过的分录 get 是 null、clear 不抛错", async () => {
          const { jobId, entryId } = await seedBackoffEntry(2);
          const at = new Date("2026-01-01T09:00:00.000Z");
          await repo.recordRefundDispatchAttempt({
            ledgerEntryId: entryId,
            jobId,
            nextAttemptAt: new Date(at.getTime() + 10_000),
            errorKind: "network",
            balanceRetryNUsed: 0,
            at,
          });
          await repo.clearRefundDispatchAttempt(entryId);
          expect(await repo.getRefundDispatchAttempt(entryId)).toBeNull();
          // 行已经不在：再 clear 一次也不抛错
          await expect(
            repo.clearRefundDispatchAttempt(entryId),
          ).resolves.toBeUndefined();
        });

        it("非法输入被拒且不写任何状态：id / 错误类别要非空串，时间要是有效的 Date", async () => {
          const { jobId, entryId } = await seedBackoffEntry(3);
          const at = new Date("2026-01-01T09:00:00.000Z");
          const nextAttemptAt = new Date(at.getTime() + 10_000);
          const ok = {
            ledgerEntryId: entryId,
            jobId,
            nextAttemptAt,
            errorKind: "network",
            balanceRetryNUsed: 0,
            at,
          };
          const cases: { label: string; input: Record<string, unknown> }[] = [
            { label: "ledgerEntryId 空串", input: { ...ok, ledgerEntryId: "" } },
            {
              label: "ledgerEntryId 非字符串",
              input: { ...ok, ledgerEntryId: 123 },
            },
            { label: "jobId 空串", input: { ...ok, jobId: "" } },
            { label: "jobId 非字符串", input: { ...ok, jobId: null } },
            { label: "errorKind 空串", input: { ...ok, errorKind: "" } },
            {
              label: "errorKind 非字符串",
              input: { ...ok, errorKind: undefined },
            },
            {
              label: "nextAttemptAt 是无效 Date",
              input: { ...ok, nextAttemptAt: new Date("not a date") },
            },
            {
              label: "nextAttemptAt 非日期",
              input: { ...ok, nextAttemptAt: nextAttemptAt.getTime() },
            },
            { label: "at 是无效 Date", input: { ...ok, at: new Date("nope") } },
            { label: "at 非日期", input: { ...ok, at: "2026-01-01" } },
          ];
          for (const { label, input } of cases) {
            await expect(
              repo.recordRefundDispatchAttempt(
                input as unknown as Parameters<
                  Repository["recordRefundDispatchAttempt"]
                >[0],
              ),
              label,
            ).rejects.toThrow(RefundDispatchAttemptInvalidError);
          }
          // 失败路径没有副作用：非法输入一条都没写进去
          expect(await repo.getRefundDispatchAttempt(entryId)).toBeNull();
          // 合法的那条只记一次：上面十次被拒的尝试没有累加
          expect(
            await repo.recordRefundDispatchAttempt(ok),
          ).toEqual({ attempts: 1 });
        });
      });
    });

    // #1995 拆 2/5：网关外退款登记。钱已在 Stripe 后台手工退了，Operator
    // 把退款号登记到分录上——审计记录与 gateway_refunds 同一事务写入。
    // 审计表没有列表方法：失败时「审计表没写」用「同一退款号随后还能
    // 登记到另一条干净分录上」观察（写了就会是 duplicateRefundId）。
    describe("网关外退款登记", () => {
      const REGISTERED_AT = new Date("2026-06-02T09:30:00.000Z");

      async function refundEntry(jobId = "job-1", amount: Cents = 12_345) {
        return repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      function registration(
        ledgerEntryId: string,
        refundId = "re_manual_1",
      ): ExternalRefundRegistration {
        return {
          ledgerEntryId,
          jobId: "job-1",
          paymentIntentId: "pi_test_1",
          amount: 12_345,
          refundId,
          reason: "Refunded in Stripe dashboard",
          operatorId: "operator-1",
          at: REGISTERED_AT,
        };
      }

      /**
       * 拆分路径用例的前置（#2096，口径同资金来源用例的
       * settledJobWithTopUps）：真实 Job 行（top_ups 有外键指向 jobs）、
       * 首次付款已结算带 PI（实收 initialAmount = newJob 的价 + 500），
       * 一笔已 applied、带 PI 的 Price Change Top-up（实收 2_106）。
       * appliedAt 写进 updated_at 和 applied_at（#3779），后者是资金
       * 来源口径的 effectiveAt；账本分录由用例自己补，用 at 控制落在
       * 生效时间之前（原路径）还是
       * 之后（拆分路径）。
       */
      async function jobWithAppliedTopUp(
        n: number,
        appliedAt: Date,
      ): Promise<{
        jobId: string;
        initialIntentId: string;
        topUpIntentId: string;
        initialAmount: number;
      }> {
        const price = 10_000 + n;
        const job = await repo.saveJobAwaitingPayment(newJob(n), {
          price,
          fee: 500,
        });
        const initialIntentId = `pi_split_initial_${n}`;
        await repo.setJobPaymentIntent(job.id, initialIntentId);
        expect(await repo.settleJobPayment(job.id, "succeeded", [])).toBe(true);
        const topUp = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "price_change",
          newPrice: price + 2_000,
          amount: 2_000,
          fee: 106,
        });
        const topUpIntentId = `pi_split_topup_${n}`;
        await repo.setTopUpPaymentIntent(topUp.id, topUpIntentId);
        expect(
          await repo.applyTopUpPriceChange(
            topUp.id,
            { status: "open", price },
            [],
            appliedAt,
          ),
        ).toBeDefined();
        return {
          jobId: job.id,
          initialIntentId,
          topUpIntentId,
          initialAmount: price + 500,
        };
      }

      /** 拆分路径用例的退款分录：at 由用例给，形状同 refundEntry。 */
      async function splitRefundEntry(jobId: string, at: Date, amount: Cents) {
        return repo.appendLedgerEntry({
          at,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount,
          jobId,
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);
      }

      it("registerExternalRefund 成功：gateway_refunds 落一条 reference = 退款号的记录，分录不再可登记", async () => {
        const entry = await refundEntry();
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: entry.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);

        expect(
          await repo.registerExternalRefund(registration(entry.id)),
        ).toEqual({ ok: true });

        expect(await repo.listGatewayRefunds()).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId: "job-1",
            paymentIntentId: "pi_test_1",
            amount: 12_345,
            reference: "re_manual_1",
            createdAt: REGISTERED_AT,
          },
        ]);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entry.id]),
        );
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([]);
        // 审计表写了：同一退款号再登记到另一条干净分录上被拒
        const other = await refundEntry();
        expect(
          await repo.registerExternalRefund(registration(other.id)),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });
      });

      it("registerExternalRefund 带 shortfall（首次付款上的部分退款，#2274）：gateway_refunds、差额表与审计表都落，分录不再可登记、不再派发", async () => {
        const entry = await refundEntry();

        expect(
          await repo.registerExternalRefund({
            ...registration(entry.id),
            amount: 12_000,
            shortfall: {
              entryAmount: 12_345,
              refundedAmount: 12_000,
              shortfall: 345,
            },
          }),
        ).toEqual({ ok: true });

        expect(await repo.listGatewayRefundOutcomes(["job-1"])).toEqual({
          refunds: [
            {
              ledgerEntryId: entry.id,
              jobId: "job-1",
              paymentIntentId: "pi_test_1",
              amount: 12_000,
              reference: "re_manual_1",
              createdAt: REGISTERED_AT,
            },
          ],
          shortfalls: [
            {
              ledgerEntryId: entry.id,
              jobId: "job-1",
              paymentIntentId: "pi_test_1",
              entryAmount: 12_345,
              refundedAmount: 12_000,
              shortfall: 345,
            },
          ],
        });
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([]);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entry.id]),
        );
        // 审计表写了：同一退款号再登记到另一条干净分录上被拒
        const other = await refundEntry();
        expect(
          await repo.registerExternalRefund(registration(other.id)),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });
      });

      it("分录已有差额记录时带 shortfall 登记：返回 alreadyRecorded，三张表都不写", async () => {
        const entry = await refundEntry();
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: entry.id,
          jobId: "job-1",
          paymentIntentId: "pi_test_1",
          entryAmount: 12_345,
          refundedAmount: 10_000,
          shortfall: 2_345,
        });
        const before = await repo.listGatewayRefundOutcomes(["job-1"]);

        expect(
          await repo.registerExternalRefund({
            ...registration(entry.id),
            amount: 12_000,
            shortfall: {
              entryAmount: 12_345,
              refundedAmount: 12_000,
              shortfall: 345,
            },
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        expect(await repo.listGatewayRefundOutcomes(["job-1"])).toEqual(before);
        // 审计表没写：同一退款号登记到另一条干净分录照常成功
        const other = await refundEntry();
        expect(
          await repo.registerExternalRefund(registration(other.id)),
        ).toEqual({ ok: true });
      });

      it("退款号已登记过：返回 duplicateRefundId，两张表都不写", async () => {
        const first = await refundEntry();
        await repo.registerExternalRefund(registration(first.id));
        const second = await refundEntry();
        const before = await repo.listGatewayRefunds();

        expect(
          await repo.registerExternalRefund(registration(second.id)),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        expect(await repo.listGatewayRefunds()).toEqual(before);
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: second.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);
        // 审计表没多写：换个退款号这条分录照常能登记
        expect(
          await repo.registerExternalRefund(
            registration(second.id, "re_manual_2"),
          ),
        ).toEqual({ ok: true });
      });

      it("退款号已是派发规则写的 gateway_refunds.reference：返回 duplicateRefundId，两张表都不写", async () => {
        const dispatched = await refundEntry();
        await repo.recordGatewayRefund({
          ledgerEntryId: dispatched.id,
          jobId: "job-1",
          paymentIntentId: "pi_test_1",
          amount: 12_345,
          reference: "re_dispatched",
        });
        const entry = await refundEntry();
        const before = await repo.listGatewayRefunds();

        expect(
          await repo.registerExternalRefund(
            registration(entry.id, "re_dispatched"),
          ),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        expect(await repo.listGatewayRefunds()).toEqual(before);
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: entry.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);
      });

      it("退款号已是派发规则拆分路径写的 gateway_refund_parts.reference：返回 duplicateRefundId，两张表都不写（#2122 代理验收补充）", async () => {
        // 拆分路径的退款号只落在 parts 里；同一笔 Stripe 退款再登记到另一
        // 条分录上，资金来源的已退会把它算两次
        const split = await refundEntry();
        await repo.recordGatewayRefundPart({
          ledgerEntryId: split.id,
          jobId: "job-1",
          paymentIntentId: "pi_top_up",
          amount: 5_000,
          reference: "re_split",
          createdAt: PUBLISHED_AT,
        });
        const entry = await refundEntry();
        const before = await repo.listGatewayRefunds();

        expect(
          await repo.registerExternalRefund(registration(entry.id, "re_split")),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        expect(await repo.listGatewayRefunds()).toEqual(before);
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: entry.id,
            amount: 12_345,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 12_345,
          },
        ]);
      });

      it.each([
        ["已有网关退款记录", "refund"],
        ["已有差额记录", "shortfall"],
        ["已有拆分记录", "part"],
      ] as const)("分录%s：返回 alreadyRecorded，两张表都不写", async (_label, kind) => {
        const entry = await refundEntry();
        switch (kind) {
          case "refund":
            await repo.recordGatewayRefund({
              ledgerEntryId: entry.id,
              jobId: "job-1",
              paymentIntentId: "pi_test_1",
              amount: 12_345,
              reference: "re_dispatched",
            });
            break;
          case "shortfall":
            await repo.recordGatewayRefundShortfall({
              ledgerEntryId: entry.id,
              jobId: "job-1",
              paymentIntentId: "pi_test_1",
              entryAmount: 12_345,
              refundedAmount: 0,
              shortfall: 12_345,
            });
            break;
          case "part":
            await repo.recordGatewayRefundPart({
              ledgerEntryId: entry.id,
              jobId: "job-1",
              paymentIntentId: "pi_top_up",
              amount: 5_000,
              reference: "re_part",
              createdAt: PUBLISHED_AT,
            });
            break;
        }
        const before = await repo.listGatewayRefunds();

        expect(
          await repo.registerExternalRefund(registration(entry.id)),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        expect(await repo.listGatewayRefunds()).toEqual(before);
        // 审计表没写：同一退款号还能登记到另一条干净分录上
        const clean = await refundEntry();
        expect(
          await repo.registerExternalRefund(registration(clean.id)),
        ).toEqual({ ok: true });
      });

      it("listRegistrableRefundEntries 只列本 Job 未记录的退款分录（SECURED 与 FEE 出资），按写入顺序", async () => {
        const secured = await refundEntry("job-1", 10_000);
        const fee = await repo.appendLedgerEntry({
          at: REGISTERED_AT,
          from: "FEE",
          to: "REQUESTER:requester-1",
          amount: 500,
          jobId: "job-1",
          memo: "Refund Service Fee",
        } satisfies NewLedgerEntry);
        // 反例：别的 Job 的退款分录
        await refundEntry("job-2", 1_000);
        // 反例：GUARANTEE 出资的退款（不是退 Secured Amount / Service Fee）
        await repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount: 2_000,
          jobId: "job-1",
          memo: "Guarantee refund",
        } satisfies NewLedgerEntry);
        // 反例：不是退给 Requester 的分录
        await repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: "SECURED:job-1",
          to: "PAYABLE:worker-1",
          amount: 3_000,
          jobId: "job-1",
          memo: "Release",
        } satisfies NewLedgerEntry);
        // 反例：已派发的退款分录
        const dispatched = await refundEntry("job-1", 4_000);
        await repo.recordGatewayRefund({
          ledgerEntryId: dispatched.id,
          jobId: "job-1",
          paymentIntentId: "pi_test_1",
          amount: 4_000,
          reference: "re_dispatched",
        });
        // 反例：已有差额记录的退款分录
        const shortfallEntry = await refundEntry("job-1", 6_000);
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: shortfallEntry.id,
          jobId: "job-1",
          paymentIntentId: "pi_test_1",
          entryAmount: 6_000,
          refundedAmount: 0,
          shortfall: 6_000,
        });
        // 反例：已有拆分记录的退款分录（代拍板 1：parts 也算已记录）
        const partEntry = await refundEntry("job-1", 7_000);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: partEntry.id,
          jobId: "job-1",
          paymentIntentId: "pi_top_up",
          amount: 5_000,
          reference: "re_part",
          createdAt: PUBLISHED_AT,
        });

        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: secured.id,
            amount: 10_000,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 10_000,
          },
          {
            id: fee.id,
            amount: 500,
            at: REGISTERED_AT,
            memo: "Refund Service Fee",
            source: "serviceFee",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 500,
          },
        ]);
        expect(await repo.listRegistrableRefundEntries("job-3")).toEqual([]);
      });

      // #2196：来源按分录的 from 账户判定，不按 memo 字符串——两条分录的
      // memo 故意互换（账本里还有 "Refund Secured Amount (Abandonment)"
      // 这样的变体），按 memo 映射的实现会在这里变红。
      it("同一个 Job 的 SECURED: 与 FEE 退款分录：source 按 from 账户判定，不按 memo", async () => {
        const secured = await repo.appendLedgerEntry({
          at: PUBLISHED_AT,
          from: "SECURED:job-1",
          to: "REQUESTER:requester-1",
          amount: 10_000,
          jobId: "job-1",
          memo: "Refund Service Fee",
        } satisfies NewLedgerEntry);
        const fee = await repo.appendLedgerEntry({
          at: REGISTERED_AT,
          from: "FEE",
          to: "REQUESTER:requester-1",
          amount: 500,
          jobId: "job-1",
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);

        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: secured.id,
            amount: 10_000,
            at: PUBLISHED_AT,
            memo: "Refund Service Fee",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 10_000,
          },
          {
            id: fee.id,
            amount: 500,
            at: REGISTERED_AT,
            memo: "Refund Secured Amount",
            source: "serviceFee",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 500,
          },
        ]);
      });

      // #2966：PAYMENT_FEE 出资是支付手续费，memo 故意写成工单价格的
      // 变体——按 memo 映射的实现会在这里变红。
      it("同一个 Job 的 PAYMENT_FEE 退款分录：source 判为 paymentFee，不按 memo", async () => {
        const paymentFee = await repo.appendLedgerEntry({
          at: REGISTERED_AT,
          from: PAYMENT_FEE_ACCOUNT,
          to: "REQUESTER:requester-1",
          amount: 212,
          jobId: "job-1",
          memo: "Refund Secured Amount",
        } satisfies NewLedgerEntry);

        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([
          {
            id: paymentFee.id,
            amount: 212,
            at: REGISTERED_AT,
            memo: "Refund Secured Amount",
            source: "paymentFee",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 212,
          },
        ]);
      });

      it("PAYMENT_FEE 出资但 to 不是 Requester 的分录不进候选（#2966）", async () => {
        // PAYMENT_FEE 出资、退给 Worker 的分录（to 不是 REQUESTER:%）
        await repo.appendLedgerEntry({
          at: REGISTERED_AT,
          from: PAYMENT_FEE_ACCOUNT,
          to: "PAYABLE:worker-1",
          amount: 212,
          jobId: "job-1",
          memo: "Payment Fee payout",
        } satisfies NewLedgerEntry);
        // 首次付款的 Payment Fee 入账（REQUESTER:<id> → PAYMENT_FEE）
        await repo.appendLedgerEntry({
          at: REGISTERED_AT,
          from: "REQUESTER:requester-1",
          to: PAYMENT_FEE_ACCOUNT,
          amount: 212,
          jobId: "job-1",
          memo: "Payment Fee",
        } satisfies NewLedgerEntry);
        expect(await repo.listRegistrableRefundEntries("job-1")).toEqual([]);
      });

      it.each(["job\u00001", "job/1", "job／1", ""])(
        "listRegistrableRefundEntries 对非法形状的 jobId %j 按查无处理",
        async (jobId) => {
          await refundEntry();
          expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([]);
        },
      );

      // #2096 拆分路径：该 Job 有 effectiveAt 不晚于分录 at 的已生效
      // Top-up 的分录走拆分登记，候选带路径与已登记 / 剩余金额。判断看
      // Top-up 的生效时间，不看有没有 parts——第一笔 part 还没落时
      // path 已经是 split。
      it("listRegistrableRefundEntries 拆分路径：path 按有没有 effectiveAt 不晚于分录 at 的已生效 Top-up 逐条判定", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        const { jobId, initialAmount } = await jobWithAppliedTopUp(
          30,
          appliedAt,
        );
        const total = initialAmount + 2_106;
        const before = await splitRefundEntry(
          jobId,
          PUBLISHED_AT,
          initialAmount,
        );
        const after = await splitRefundEntry(
          jobId,
          new Date(appliedAt.getTime() + 60_000),
          total,
        );

        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: before.id,
            amount: initialAmount,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: initialAmount,
          },
          {
            id: after.id,
            amount: total,
            at: new Date(appliedAt.getTime() + 60_000),
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 0,
            remainingAmount: total,
          },
        ]);
      });

      it("listRegistrableRefundEntries 拆分路径只看本 Job 的 Top-up：别的 Job 有已生效 Top-up 时，本 Job 的分录仍走原路径（#2305 代理验收）", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        await jobWithAppliedTopUp(31, appliedAt);
        const plain = await repo.saveJobAwaitingPayment(newJob(32), {
          price: 10_032,
          fee: 500,
        });
        await repo.setJobPaymentIntent(plain.id, "pi_plain_initial_32");
        expect(await repo.settleJobPayment(plain.id, "succeeded", [])).toBe(
          true,
        );
        const at = new Date(appliedAt.getTime() + 60_000);
        const entry = await splitRefundEntry(plain.id, at, 10_532);

        expect(await repo.listRegistrableRefundEntries(plain.id)).toEqual([
          {
            id: entry.id,
            amount: 10_532,
            at,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: 10_532,
          },
        ]);
      });

      it("listRegistrableRefundEntries 拆分路径：作废过的 part 不算进已登记金额，只算未作废的（#2359 代理验收补充）", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        const { jobId, topUpIntentId, initialIntentId, initialAmount } =
          await jobWithAppliedTopUp(32, appliedAt);
        const total = initialAmount + 2_106;
        const after = new Date(appliedAt.getTime() + 60_000);
        const split = await splitRefundEntry(jobId, after, total);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: split.id,
          jobId,
          paymentIntentId: topUpIntentId,
          amount: 2_106,
          reference: "re_split_void_old",
          createdAt: appliedAt,
        });
        expect(
          await repo.voidGatewayRefund({
            ledgerEntryId: split.id,
            refundId: "re_split_void_old",
            operatorId: "operator-1",
            reason: "refund.failed, redispatch this entry",
            at: after,
          }),
        ).toBe(true);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: split.id,
          jobId,
          paymentIntentId: initialIntentId,
          amount: 1_000,
          reference: "re_split_void_live",
          createdAt: after,
        });

        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: split.id,
            amount: total,
            at: after,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 1_000,
            remainingAmount: total - 1_000,
          },
        ]);
      });

      it("listRegistrableRefundEntries 拆分路径：已有 parts 的分录带已登记/剩余金额，满额后从候选消失；原路径有 parts 仍排除", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        const { jobId, topUpIntentId, initialIntentId, initialAmount } =
          await jobWithAppliedTopUp(31, appliedAt);
        const total = initialAmount + 2_106;
        const after = new Date(appliedAt.getTime() + 60_000);
        const original = await splitRefundEntry(
          jobId,
          PUBLISHED_AT,
          initialAmount,
        );
        const split = await splitRefundEntry(jobId, after, total);
        // 拆分分录落第一笔 part（派发规则写的）：不满额，仍在候选
        await repo.recordGatewayRefundPart({
          ledgerEntryId: split.id,
          jobId,
          paymentIntentId: topUpIntentId,
          amount: 2_106,
          reference: "re_dispatch_part_1",
          createdAt: appliedAt,
        });

        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: original.id,
            amount: initialAmount,
            at: PUBLISHED_AT,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "original",
            registeredAmount: 0,
            remainingAmount: initialAmount,
          },
          {
            id: split.id,
            amount: total,
            at: after,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 2_106,
            remainingAmount: initialAmount,
          },
        ]);

        // 原路径分录有 parts 仍算已记录（代拍板 1），从候选消失
        await repo.recordGatewayRefundPart({
          ledgerEntryId: original.id,
          jobId,
          paymentIntentId: initialIntentId,
          amount: 1_000,
          reference: "re_original_part",
          createdAt: PUBLISHED_AT,
        });
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: split.id,
            amount: total,
            at: after,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 2_106,
            remainingAmount: initialAmount,
          },
        ]);

        // 第二笔 part 补满拆分分录：合计到分录金额，候选清空、进已处理集合
        await repo.recordGatewayRefundPart({
          ledgerEntryId: split.id,
          jobId,
          paymentIntentId: initialIntentId,
          amount: initialAmount,
          reference: "re_dispatch_part_2",
          createdAt: after,
        });
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([]);
        // 已处理集合：parts 合计到分录金额的拆分分录；原路径分录的 part
        // 只有 1_000（没到金额）不算处理完，只是不再可登记
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([split.id]),
        );
      });

      it("registerExternalRefundPart 成功：parts 与审计表一起落库，分录留在候选里且剩余金额递减，满额后消失", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        const { jobId, topUpIntentId, initialIntentId, initialAmount } =
          await jobWithAppliedTopUp(32, appliedAt);
        const total = initialAmount + 2_106;
        const after = new Date(appliedAt.getTime() + 60_000);
        const entry = await splitRefundEntry(jobId, after, total);

        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 2_106,
            refundId: "re_manual_split_1",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: true });

        expect(await repo.listGatewayRefundParts([jobId])).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 2_106,
            reference: "re_manual_split_1",
            createdAt: REGISTERED_AT,
          },
        ]);
        // 拆分路径没退满：分录仍在候选里，已登记 / 剩余金额已更新
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: entry.id,
            amount: total,
            at: after,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 2_106,
            remainingAmount: initialAmount,
          },
        ]);

        // 审计表写了：同一退款号再登记到另一条干净分录上被拒
        const other = await splitRefundEntry(jobId, after, initialAmount);
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: other.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            refundId: "re_manual_split_1",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        // 同一分录、不同 PaymentIntent 的已有 part 不冲突：补首次付款的份额
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            refundId: "re_manual_split_2",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: true });
        // 两处都写满：分录从候选消失、进已处理集合；另一条分录没动
        expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
          {
            id: other.id,
            amount: initialAmount,
            at: after,
            memo: "Refund Secured Amount",
            source: "jobPrice",
            path: "split",
            registeredAmount: 0,
            remainingAmount: initialAmount,
          },
        ]);
        expect(await repo.listGatewayRefundEntryIds()).toEqual(
          new Set([entry.id]),
        );
      });

      it("registerExternalRefundPart 的冲突：退款号已落在 parts、同 (分录, PI) 已有 part、分录已整条退过、parts 合计会超分录金额 → 两张表都不写", async () => {
        const appliedAt = new Date(PUBLISHED_AT.getTime() + 60_000);
        const { jobId, topUpIntentId, initialIntentId, initialAmount } =
          await jobWithAppliedTopUp(33, appliedAt);
        const total = initialAmount + 2_106;
        const after = new Date(appliedAt.getTime() + 60_000);
        const entry = await splitRefundEntry(jobId, after, total);
        // 派发规则已在该 (分录, Top-up PI) 落了一笔 part
        await repo.recordGatewayRefundPart({
          ledgerEntryId: entry.id,
          jobId,
          paymentIntentId: topUpIntentId,
          amount: 2_106,
          reference: "re_dispatched",
          createdAt: appliedAt,
        });

        // 退款号已是 parts 的 reference：换个 PI 也不行
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            refundId: "re_dispatched",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: false, reason: "duplicateRefundId" });

        // 该 (分录, PI) 已有 part
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 2_106,
            refundId: "re_manual_same_pi",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        // 分录已有 gateway_refunds（原路径已整条退过）
        const refunded = await splitRefundEntry(jobId, after, initialAmount);
        await repo.recordGatewayRefund({
          ledgerEntryId: refunded.id,
          jobId,
          paymentIntentId: initialIntentId,
          amount: initialAmount,
          reference: "re_full_dispatch",
        });
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: refunded.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 500,
            refundId: "re_manual_after_full",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });

        // parts 合计加上这笔会超过分录金额（校验与写库之间被派发规则
        // 抢先拆满的并发兜底）：超 1 分都拒，正好到分录金额不拒
        const full = await splitRefundEntry(jobId, after, total);
        await repo.recordGatewayRefundPart({
          ledgerEntryId: full.id,
          jobId,
          paymentIntentId: topUpIntentId,
          amount: 2_106,
          reference: "re_part_a",
          createdAt: appliedAt,
        });
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: full.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount + 1,
            refundId: "re_manual_overflow",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: false, reason: "alreadyRecorded" });
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: full.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            refundId: "re_manual_exact",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: true });

        // 被拒的几笔都没写：成功落库的只有原本那笔派发 part、re_part_a
        // 和 re_manual_exact；审计表也没留下被拒的退款号（re_manual_same_pi
        // 还能登记到干净分录上）。顺序不作契约，按退款号排后再比。
        const parts = await repo.listGatewayRefundParts([jobId]);
        expect(
          parts.sort((a, b) => a.reference.localeCompare(b.reference)),
        ).toEqual([
          {
            ledgerEntryId: entry.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 2_106,
            reference: "re_dispatched",
            createdAt: appliedAt,
          },
          {
            ledgerEntryId: full.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            reference: "re_manual_exact",
            createdAt: REGISTERED_AT,
          },
          {
            ledgerEntryId: full.id,
            jobId,
            paymentIntentId: topUpIntentId,
            amount: 2_106,
            reference: "re_part_a",
            createdAt: appliedAt,
          },
        ]);
        const clean = await splitRefundEntry(jobId, after, initialAmount);
        expect(
          await repo.registerExternalRefundPart({
            ledgerEntryId: clean.id,
            jobId,
            paymentIntentId: initialIntentId,
            amount: initialAmount,
            refundId: "re_manual_same_pi",
            reason: "Refunded in Stripe dashboard",
            operatorId: "operator-1",
            at: REGISTERED_AT,
          }),
        ).toEqual({ ok: true });
      });
    });

    // #1996 退款派发对账 3/6：Stripe 退款事件表 gateway_refund_events。
    // #2130（webhook 接退款事件）往里写，#2129（已退金额口径）从里读；
    // 这一步只有存储层，没有页面。
    describe("网关退款事件", () => {
      function refundEvent(
        refundId: string,
        overrides: Partial<GatewayRefundEventInput> = {},
      ): GatewayRefundEventInput {
        return {
          refundId,
          paymentIntentId: "pi_test_1",
          amount: 12_345,
          origin: "platform",
          status: "succeeded",
          at: PUBLISHED_AT,
          ...overrides,
        };
      }

      function eventRecord(input: GatewayRefundEventInput): GatewayRefundEventRecord {
        return {
          refundId: input.refundId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          origin: input.origin,
          status: input.status,
          recordedAt: input.at,
          updatedAt: input.at,
        };
      }

      it("首次写入插入一条事件，返回 previousStatus undefined；listGatewayRefundEvents 原样读回", async () => {
        const input = refundEvent("re_first");
        expect(await repo.recordGatewayRefundEvent(input)).toEqual({
          previousStatus: undefined,
          status: "succeeded",
        });
        expect(await repo.listGatewayRefundEvents()).toEqual([
          eventRecord(input),
        ]);
      });

      it("listGatewayRefundEvents 返回全部退款号的事件，不筛 origin", async () => {
        const platform = refundEvent("re_platform");
        const external = refundEvent("re_external", {
          origin: "external",
          status: "pending",
        });
        await repo.recordGatewayRefundEvent(platform);
        await repo.recordGatewayRefundEvent(external);

        // 顺序不作契约（端口注释写明），按退款号排后再比
        const listed = [...await repo.listGatewayRefundEvents()].sort((a, b) =>
          a.refundId.localeCompare(b.refundId),
        );
        expect(listed).toEqual([
          eventRecord(external),
          eventRecord(platform),
        ]);
      });

      // #3127（REF-036）：发单方详情页用本 Job PI 上的网关外退款抵扣
      // 差额，按 PI 一次查出，不查全表。状态不筛（succeeded 与否由调用
      // 方判断，路由只认 succeeded）。
      it("listExternalGatewayRefundEvents 只返回给定 PI 的 external 事件：别的 PI 不串、platform 不返回", async () => {
        const onIntent = refundEvent("re_ext_pi1", {
          origin: "external",
          status: "pending",
        });
        const onOtherIntent = refundEvent("re_ext_pi2", {
          paymentIntentId: "pi_test_2",
          origin: "external",
        });
        const platform = refundEvent("re_platform_pi1");
        await repo.recordGatewayRefundEvent(onIntent);
        await repo.recordGatewayRefundEvent(onOtherIntent);
        await repo.recordGatewayRefundEvent(platform);

        expect(
          await repo.listExternalGatewayRefundEvents(["pi_test_1"]),
        ).toEqual([eventRecord(onIntent)]);
        // 两个 PI 一起查
        const listed = [
          ...(await repo.listExternalGatewayRefundEvents([
            "pi_test_1",
            "pi_test_2",
          ])),
        ].sort((a, b) => a.refundId.localeCompare(b.refundId));
        expect(listed).toEqual([
          eventRecord(onIntent),
          eventRecord(onOtherIntent),
        ]);
      });

      it("listExternalGatewayRefundEvents 空列表直接返回空结果", async () => {
        await repo.recordGatewayRefundEvent(
          refundEvent("re_ext_empty", { origin: "external" }),
        );
        expect(await repo.listExternalGatewayRefundEvents([])).toEqual([]);
      });

      it("同一 refundId 再写只更新 status：返回之前的 status，origin / amount / payment_intent_id 不改", async () => {
        // 首写 pending、再写 succeeded：REF-040 起已存 succeeded 后的
        // pending 不再覆盖，这里用允许的迁移方向（pending → succeeded）
        // 验证字段不变
        const input = refundEvent("re_1", { status: "pending" });
        await repo.recordGatewayRefundEvent(input);
        const later = new Date("2026-06-01T09:00:00.000Z");
        // 再写时换掉 origin / amount / payment_intent_id：都不覆盖首次的
        const second = await repo.recordGatewayRefundEvent(
          refundEvent("re_1", {
            paymentIntentId: "pi_other",
            amount: 1,
            origin: "external",
            status: "succeeded",
            at: later,
          }),
        );
        expect(second).toEqual({
          previousStatus: "pending",
          status: "succeeded",
        });

        expect(await repo.listGatewayRefundEvents()).toEqual([
          {
            ...eventRecord(input),
            status: "succeeded",
            updatedAt: later,
          },
        ]);
      });

      it.each(["failed", "canceled"] as const)(
        "已是 %s 的不再改回别的状态：previousStatus 照常给出、status 与 updated_at 原样不动",
        async (terminal) => {
          await repo.recordGatewayRefundEvent(
            refundEvent("re_terminal", { status: terminal }),
          );
          const later = new Date("2026-06-01T09:00:00.000Z");
          expect(
            await repo.recordGatewayRefundEvent(
              refundEvent("re_terminal", { status: "succeeded", at: later }),
            ),
          ).toEqual({ previousStatus: terminal, status: terminal });

          const listed = await repo.listGatewayRefundEvents();
          expect(listed).toEqual([
            eventRecord(refundEvent("re_terminal", { status: terminal })),
          ]);
          expect(listed[0].updatedAt).toEqual(PUBLISHED_AT);
        },
      );

      // #2143 代理验收补充：下面三条锁住乱序、进入终态之后、返回值隔离
      it("事件时间早于已存 updated_at 的旧事件不覆盖新状态：previousStatus 照常给出、行原样不动", async () => {
        const later = new Date("2026-06-01T09:00:00.000Z");
        const latest = refundEvent("re_late", {
          status: "succeeded",
          at: later,
        });
        // 首次写入就是较新的事件（webhook 乱序时迟到的 pending 后到）
        await repo.recordGatewayRefundEvent(latest);
        expect(
          await repo.recordGatewayRefundEvent(
            refundEvent("re_late", { status: "pending", at: PUBLISHED_AT }),
          ),
        ).toEqual({ previousStatus: "succeeded", status: "succeeded" });
        expect(await repo.listGatewayRefundEvents()).toEqual([
          eventRecord(latest),
        ]);
      });

      it("从 pending 进入 failed 之后再来的事件也挡住：status 停在 failed", async () => {
        const t1 = new Date("2026-06-01T09:00:00.000Z");
        const t2 = new Date("2026-06-01T10:00:00.000Z");
        await repo.recordGatewayRefundEvent(
          refundEvent("re_fail", { status: "pending" }),
        );
        expect(
          await repo.recordGatewayRefundEvent(
            refundEvent("re_fail", { status: "failed", at: t1 }),
          ),
        ).toEqual({ previousStatus: "pending", status: "failed" });
        expect(
          await repo.recordGatewayRefundEvent(
            refundEvent("re_fail", { status: "succeeded", at: t2 }),
          ),
        ).toEqual({ previousStatus: "failed", status: "failed" });
        expect(await repo.listGatewayRefundEvents()).toEqual([
          {
            ...eventRecord(refundEvent("re_fail", { status: "pending" })),
            status: "failed",
            updatedAt: t1,
          },
        ]);
      });

      it("事件时间与已存 updated_at 相等时后到者覆盖", async () => {
        await repo.recordGatewayRefundEvent(
          refundEvent("re_tie", { status: "pending" }),
        );
        expect(
          await repo.recordGatewayRefundEvent(
            refundEvent("re_tie", { status: "succeeded" }),
          ),
        ).toEqual({ previousStatus: "pending", status: "succeeded" });
        expect(await repo.listGatewayRefundEvents()).toEqual([
          eventRecord(refundEvent("re_tie", { status: "succeeded" })),
        ]);
      });

      // REF-040：Stripe 的 event.created 只精确到秒，同一秒到达的
      // pending / requires_action 事件不能按「相等时后到者覆盖」盖掉已存
      // 的 succeeded。状态只前进：已存 succeeded / failed 后，不论时间
      // 先后，晚到的 pending / requires_action 一律忽略，行原样不动。
      it.each(
        (["succeeded", "failed"] as const).flatMap((stored) =>
          (["pending", "requires_action"] as const).flatMap((late) =>
            (
              [
                { label: "同秒", at: PUBLISHED_AT },
                { label: "更晚", at: new Date(PUBLISHED_AT.getTime() + 1_000) },
              ] as const
            ).map((timing) => ({ stored, late, ...timing })),
          ),
        ),
      )(
        "已存 $stored 后 $label 到的 $late 事件不覆盖（状态只前进）：行原样不动",
        async ({ stored, late, at }) => {
          await repo.recordGatewayRefundEvent(
            refundEvent("re_forward", { status: stored }),
          );
          expect(
            await repo.recordGatewayRefundEvent(
              refundEvent("re_forward", { status: late, at }),
            ),
          ).toEqual({ previousStatus: stored, status: stored });

          const listed = await repo.listGatewayRefundEvents();
          expect(listed).toEqual([
            eventRecord(refundEvent("re_forward", { status: stored })),
          ]);
          expect(listed[0].updatedAt).toEqual(PUBLISHED_AT);
        },
      );

      // Stripe 退款可能事后失败：succeeded → failed 继续允许覆盖（同秒
      // 或更晚都行）；早于已存时间的旧事件不覆盖已由上面乱序用例锁住。
      it.each([
        { label: "同秒", at: PUBLISHED_AT },
        { label: "更晚", at: new Date(PUBLISHED_AT.getTime() + 1_000) },
      ])(
        "succeeded 之后 $label 到的 failed 仍覆盖：status 与 updated_at 更新",
        async ({ at }) => {
          await repo.recordGatewayRefundEvent(
            refundEvent("re_to_failed", { status: "succeeded" }),
          );
          expect(
            await repo.recordGatewayRefundEvent(
              refundEvent("re_to_failed", { status: "failed", at }),
            ),
          ).toEqual({ previousStatus: "succeeded", status: "failed" });
          expect(await repo.listGatewayRefundEvents()).toEqual([
            {
              ...eventRecord(refundEvent("re_to_failed")),
              status: "failed",
              updatedAt: at,
            },
          ]);
        },
      );

      it("改 listGatewayRefundEvents 的返回值不影响存储", async () => {
        const input = refundEvent("re_copy");
        await repo.recordGatewayRefundEvent(input);
        const [listed] = await repo.listGatewayRefundEvents();
        listed.status = "failed";
        listed.updatedAt.setTime(0);
        expect(await repo.listGatewayRefundEvents()).toEqual([
          eventRecord(input),
        ]);
      });
    });

    // #1024：Recovery 处理记录与账本条目同一事务写入。fake 不查外键、
    // PG 查，所以先建 worker 和 operator 两个用户（写法同上面的
    // recordAdditionalBonus）；失败回滚不在契约里测（注入手段两边不同），
    // fake 在 app/core/fakes.test.ts、PG 在 app/db/postgres-repository.test.ts
    // 各测各的。
    it("recordRecoveryAction 分配 id；核销记 WRITEOFF → RECOVERY:<workerId>、收回记 EXTERNAL_RECEIPT → RECOVERY:<workerId>，listRecoveryActions 按写入顺序返回", async () => {
      const worker = await repo.createUser({
        phone: "+64211234511",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234512",
        role: "operator",
        operatorPermission: "finance",
      });

      const writeOff = {
        workerId: worker.id,
        kind: "write_off",
        amount: 4_500,
        reason: "Worker left NZ; debt uncollectable",
        operatorId: operator.id,
        at: PUBLISHED_AT,
      } satisfies NewRecoveryAction;
      const savedWriteOff = await repo.recordRecoveryAction(
        writeOff,
        recoveryActionLedgerEntry(writeOff),
      );
      expect(typeof savedWriteOff.id).toBe("string");
      expect(savedWriteOff).toEqual({ ...writeOff, id: savedWriteOff.id });

      const collection = {
        workerId: worker.id,
        kind: "collection",
        amount: 500,
        reason: "Bank transfer received outside the platform",
        operatorId: operator.id,
        at: new Date(PUBLISHED_AT.getTime() + 1_000),
      } satisfies NewRecoveryAction;
      const savedCollection = await repo.recordRecoveryAction(
        collection,
        recoveryActionLedgerEntry(collection),
      );

      // 处理记录按写入顺序返回
      expect(await repo.listRecoveryActions()).toEqual([
        savedWriteOff,
        savedCollection,
      ]);

      // 账本条目：核销 WRITEOFF、收回 EXTERNAL_RECEIPT，都进该 Worker 的
      // RECOVERY 科目，不带 jobId，金额就是处理金额
      const entries = await repo.listLedgerEntries();
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        from: "WRITEOFF",
        to: `RECOVERY:${worker.id}`,
        amount: 4_500,
      });
      expect(entries[0].jobId).toBeUndefined();
      expect(entries[1]).toMatchObject({
        from: "EXTERNAL_RECEIPT",
        to: `RECOVERY:${worker.id}`,
        amount: 500,
      });
      expect(entries[1].jobId).toBeUndefined();
    });

    it("recordRecoveryAction 催收中只写处理记录（amount 为空），账本没有新条目", async () => {
      const worker = await repo.createUser({
        phone: "+64211234513",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234514",
        role: "operator",
        operatorPermission: "finance",
      });

      const action = await repo.recordRecoveryAction({
        workerId: worker.id,
        kind: "collecting",
        amount: null,
        reason: "Payment plan agreed, awaiting bank transfer",
        operatorId: operator.id,
        at: PUBLISHED_AT,
      });
      expect(action.amount).toBeNull();
      expect(await repo.listRecoveryActions()).toEqual([action]);
      expect(await repo.listLedgerEntries()).toEqual([]);
    });

    it("savePayout 分配 id；listPayouts 按插入顺序返回", async () => {
      const first = await repo.savePayout({
        at: PUBLISHED_AT,
        operatorId: "operator-1",
        lines: [
          { workerId: "worker-1", amount: 12_345, reference: "payout-1" },
        ],
      });
      expect(typeof first.id).toBe("string");
      expect(typeof first.seq).toBe("number");

      const second = await repo.savePayout({
        at: new Date(PUBLISHED_AT.getTime() + 60_000),
        operatorId: "operator-1",
        lines: [
          { workerId: "worker-1", amount: 1, reference: "payout-2" },
          { workerId: "worker-2", amount: 2, reference: "payout-3" },
        ],
      });

      expect(await repo.listPayouts()).toEqual([first, second]);
      // seq 按建批顺序递增（savePayoutWithLines 共用同一序列）。
      expect(second.seq).toBeGreaterThan(first.seq);
    });

    it("savePayoutWithLines 同一事务写批次与批次行：行号从 1 起、初始 pending、带账号快照与覆盖条目（#1307）", async () => {
      // payout_lines 的 worker_id 带 FK：契约用真实用户（与催收处理记录同法）。
      const workerA = await repo.createUser({
        phone: "+64211234521",
        role: "worker",
      });
      const workerB = await repo.createUser({
        phone: "+64211234522",
        role: "worker",
      });

      const { payout, lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [
          {
            workerId: workerA.id,
            amount: 12_345,
            recovered: 234,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-012",
            payableEntryIds: ["entry-1", "entry-2"],
          },
          {
            workerId: workerB.id,
            amount: 5_000,
            recovered: 0,
            accountName: "B Rotorua",
            accountNumber: "03-9876-5432109-000",
            payableEntryIds: ["entry-3"],
          },
        ],
        [],
      );

      expect(typeof payout.id).toBe("string");
      expect(typeof payout.seq).toBe("number");
      // 批次 jsonb lines 写空数组：明细在批次行里
      expect(payout.lines).toEqual([]);

      // 行号从 1 起按传入顺序分配，初始状态都是 pending
      expect(
        lines.map((line) => ({
          id: line.id,
          payoutId: line.payoutId,
          lineNo: line.lineNo,
          status: line.status,
        })),
      ).toEqual([
        { id: lines[0].id, payoutId: payout.id, lineNo: 1, status: "pending" },
        { id: lines[1].id, payoutId: payout.id, lineNo: 2, status: "pending" },
      ]);
      // 返回行只带掩码（#1722）：掩码等于建批账号打点，键里没有完整账号。
      expect(lines[0]).toMatchObject({
        workerId: workerA.id,
        amount: 12_345,
        recovered: 234,
        accountName: "A Ngata",
        accountNumberMasked: maskNzBankAccount("01-0123-4567890-012"),
        payableEntryIds: ["entry-1", "entry-2"],
      });
      expect(lines[1]).toMatchObject({
        workerId: workerB.id,
        amount: 5_000,
        recovered: 0,
        accountName: "B Rotorua",
        accountNumberMasked: maskNzBankAccount("03-9876-5432109-000"),
        payableEntryIds: ["entry-3"],
      });
      for (const line of lines) {
        expect(line).not.toHaveProperty("accountNumber");
      }

      // getPayoutBatch：批次和它的行；完整账号只在这个读法里（#1722，
      // ADR 0015），export 行带上建批那一刻的完整账号、其余字段与掩码行
      // 一致。id 不存在时 undefined。
      const batch = await repo.getPayoutBatch(payout.id);
      expect(batch?.payout).toEqual(payout);
      expect(batch?.lines).toEqual([
        { ...lines[0], accountNumber: "01-0123-4567890-012" },
        { ...lines[1], accountNumber: "03-9876-5432109-000" },
      ]);
      expect(await repo.getPayoutBatch("no-such-batch")).toBeUndefined();
    });

    it("getPayoutBatchMasked 只带掩码读批次与批次行：行按行号排序、没有完整账号，id 不存在时 undefined（#1760）", async () => {
      // payout_lines 的 worker_id 带 FK：契约用真实用户（同上）。
      const workerA = await repo.createUser({
        phone: "+64211234531",
        role: "worker",
      });
      const workerB = await repo.createUser({
        phone: "+64211234532",
        role: "worker",
      });

      const { payout, lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [
          {
            workerId: workerA.id,
            amount: 12_345,
            recovered: 234,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-012",
            payableEntryIds: ["entry-1"],
          },
          {
            workerId: workerB.id,
            amount: 5_000,
            recovered: 0,
            accountName: "B Rotorua",
            accountNumber: "03-9876-5432109-000",
            payableEntryIds: ["entry-2"],
          },
        ],
        [],
      );

      const masked = await repo.getPayoutBatchMasked(payout.id);
      expect(masked?.payout).toEqual(payout);
      // 行按行号排序，内容与建批返回的掩码行一致。
      expect(masked?.lines.map((line) => line.lineNo)).toEqual([1, 2]);
      expect(masked?.lines).toEqual([lines[0], lines[1]]);
      expect(masked?.lines[0]).toMatchObject({
        accountNumberMasked: maskNzBankAccount("01-0123-4567890-012"),
      });
      // 掩码读法不带完整账号（#1722，ADR 0015）：键里没有 accountNumber。
      for (const line of masked?.lines ?? []) {
        expect(line).not.toHaveProperty("accountNumber");
      }

      expect(await repo.getPayoutBatchMasked("no-such-batch")).toBeUndefined();
    });

    it("listPayoutLines 按批次 seq、行号排序一次返回全部批次行（#1307）", async () => {
      const workerA = await repo.createUser({
        phone: "+64211234521",
        role: "worker",
      });
      const workerB = await repo.createUser({
        phone: "+64211234522",
        role: "worker",
      });

      const first = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [
          {
            workerId: workerA.id,
            amount: 100,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-012",
            payableEntryIds: ["e1"],
          },
          {
            workerId: workerB.id,
            amount: 200,
            recovered: 0,
            accountName: "B Rotorua",
            accountNumber: "03-9876-5432109-000",
            payableEntryIds: [],
          },
        ],
        [],
      );
      const second = await repo.savePayoutWithLines(
        {
          at: new Date(PUBLISHED_AT.getTime() + 60_000),
          operatorId: "operator-1",
        },
        [
          {
            workerId: workerB.id,
            amount: 300,
            recovered: 25,
            accountName: "B Rotorua",
            accountNumber: "03-9876-5432109-000",
            payableEntryIds: ["e2", "e3"],
          },
        ],
        [],
      );
      expect(second.payout.seq).toBeGreaterThan(first.payout.seq);

      // 全部批次行按批次 seq、行号排序；savePayout 的老批次不产生批次行。
      // 每行只带掩码（#1722）：没有 accountNumber 键，掩码等于建批账号打点。
      const legacy = await repo.savePayout({
        at: new Date(PUBLISHED_AT.getTime() + 120_000),
        operatorId: "operator-1",
        lines: [{ workerId: workerA.id, amount: 1, reference: "legacy" }],
      });
      const allLines = await repo.listPayoutLines();
      expect(allLines).toEqual([...first.lines, ...second.lines]);
      // 掩码按该行建批时的账号算（同一批次里两个 Worker 账号不同）。
      const accountByWorker = new Map([
        [workerA.id, "01-0123-4567890-012"],
        [workerB.id, "03-9876-5432109-000"],
      ]);
      for (const line of allLines) {
        expect(line).not.toHaveProperty("accountNumber");
        expect(line.accountNumberMasked).toBe(
          maskNzBankAccount(accountByWorker.get(line.workerId) ?? ""),
        );
      }
      expect(await repo.getPayoutBatch(legacy.id)).toEqual({
        payout: legacy,
        lines: [],
      });
    });

    it("listPayoutLinesForWorker 只返回该 Worker 的批次行，账号只有掩码、拿不到完整账号与户名（#1704）", async () => {
      // payout_lines 的 worker_id 带 FK：契约用真实用户（与上面的批次用例同法）。
      const workerA = await repo.createUser({
        phone: "+64211234521",
        role: "worker",
      });
      const workerB = await repo.createUser({
        phone: "+64211234522",
        role: "worker",
      });
      // payout_line_results 的 operator_id 也带 FK：登记结果用真实 operator。
      const operator = await repo.createUser({
        phone: "+64211234524",
        role: "operator",
        operatorPermission: "finance",
      });
      const accountA = "01-0123-4567890-012";
      const accountB = "03-9876-5432109-000";
      const secondAt = new Date(PUBLISHED_AT.getTime() + 60_000);

      const first = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: operator.id },
        [
          {
            workerId: workerA.id,
            amount: 100,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: accountA,
            payableEntryIds: ["e1"],
          },
          {
            workerId: workerB.id,
            amount: 200,
            recovered: 0,
            accountName: "B Rotorua",
            accountNumber: accountB,
            payableEntryIds: [],
          },
          {
            workerId: workerA.id,
            amount: 150,
            recovered: 25,
            accountName: "A Ngata",
            accountNumber: accountA,
            payableEntryIds: ["e2"],
          },
        ],
        [],
      );
      const second = await repo.savePayoutWithLines(
        { at: secondAt, operatorId: "operator-1" },
        [
          {
            workerId: workerA.id,
            amount: 300,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: accountA,
            payableEntryIds: ["e3"],
          },
        ],
        [],
      );
      // A 在第一批的第一行登记已转账：状态要跟着读出来。
      await repo.recordPayoutLineResult(
        {
          payoutLineId: first.lines[0]!.id,
          outcome: "paid",
          operatorId: operator.id,
          at: secondAt,
        },
        [],
      );
      // savePayout 的老批次不产生批次行（与 listPayoutLines 同一约定）。
      await repo.savePayout({
        at: new Date(PUBLISHED_AT.getTime() + 120_000),
        operatorId: operator.id,
        lines: [{ workerId: workerA.id, amount: 1, reference: "legacy" }],
      });

      // 先断言行数与归属（都是 A 的、恰好本人的行数），再断言内容。
      const mine = await repo.listPayoutLinesForWorker(workerA.id);
      expect(mine).toHaveLength(3);
      for (const line of mine) {
        expect(line.workerId).toBe(workerA.id);
      }
      // 按批次 seq、行号排序；批次时刻与序号连带返回，行状态跟登记走。
      expect(mine).toEqual([
        {
          id: first.lines[0]!.id,
          payoutId: first.payout.id,
          lineNo: 1,
          workerId: workerA.id,
          amount: 100,
          recovered: 0,
          status: "paid",
          accountNumberMasked: maskNzBankAccount(accountA),
          payableEntryIds: ["e1"],
          payoutAt: PUBLISHED_AT,
          payoutSeq: first.payout.seq,
        },
        {
          id: first.lines[2]!.id,
          payoutId: first.payout.id,
          lineNo: 3,
          workerId: workerA.id,
          amount: 150,
          recovered: 25,
          status: "pending",
          accountNumberMasked: maskNzBankAccount(accountA),
          payableEntryIds: ["e2"],
          payoutAt: PUBLISHED_AT,
          payoutSeq: first.payout.seq,
        },
        {
          id: second.lines[0]!.id,
          payoutId: second.payout.id,
          lineNo: 1,
          workerId: workerA.id,
          amount: 300,
          recovered: 0,
          status: "pending",
          accountNumberMasked: maskNzBankAccount(accountA),
          payableEntryIds: ["e3"],
          payoutAt: secondAt,
          payoutSeq: second.payout.seq,
        },
      ]);
      // 类型上没有完整账号与户名（键不存在），序列化结果里也不出现
      // 两个 Worker 的完整账号和户名字符串。
      for (const line of mine) {
        expect(Object.keys(line)).not.toContain("accountNumber");
        expect(Object.keys(line)).not.toContain("accountName");
      }
      const serialized = JSON.stringify(mine);
      expect(serialized).not.toContain(accountA);
      expect(serialized).not.toContain(accountB);
      expect(serialized).not.toContain("A Ngata");
      expect(serialized).not.toContain("B Rotorua");

      // 别的 Worker 读到的是自己的行（含另一批），掩码按自己的账号算。
      const theirs = await repo.listPayoutLinesForWorker(workerB.id);
      expect(theirs).toHaveLength(1);
      expect(theirs[0]).toEqual({
        id: first.lines[1]!.id,
        payoutId: first.payout.id,
        lineNo: 2,
        workerId: workerB.id,
        amount: 200,
        recovered: 0,
        status: "pending",
        accountNumberMasked: maskNzBankAccount(accountB),
        payableEntryIds: [],
        payoutAt: PUBLISHED_AT,
        payoutSeq: first.payout.seq,
      });

      // 没有批次行的 Worker 返回空数组。
      const workerC = await repo.createUser({
        phone: "+64211234523",
        role: "worker",
      });
      expect(await repo.listPayoutLinesForWorker(workerC.id)).toEqual([]);
    });

    it("savePayoutWithLines 行为空数组时建出没有行的批次（#1307）", async () => {
      const { payout, lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [],
        [],
      );
      expect(lines).toEqual([]);
      expect(typeof payout.seq).toBe("number");
      expect(await repo.getPayoutBatch(payout.id)).toEqual({
        payout,
        lines: [],
      });
      expect(await repo.listPayouts()).toEqual([payout]);
      expect(await repo.listPayoutLines()).toEqual([]);
    });

    it("savePayoutWithLines 带 entries 时账本条目与批次一起落（#1307，#1308 PAYABLE→PAYOUT_PENDING 同事务）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234523",
        role: "worker",
      });
      const entries: NewLedgerEntry[] = [
        {
          at: PUBLISHED_AT,
          from: `PAYABLE:${worker.id}`,
          to: `PAYOUT_PENDING:${worker.id}`,
          amount: 12_345,
          memo: "Payout batch pending",
        },
        {
          at: PUBLISHED_AT,
          from: `PAYABLE:${worker.id}`,
          to: "RECOVERY",
          amount: 234,
          memo: "Recovery deduction",
        },
      ];

      const { payout } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [
          {
            workerId: worker.id,
            amount: 12_345,
            recovered: 234,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-012",
            payableEntryIds: ["entry-1"],
          },
        ],
        entries,
      );

      expect(await repo.listPayouts()).toEqual([payout]);
      // 条目按传入顺序落账，id 由仓库分配
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);
    });

    // recordPayoutLineResult（#1311，ADR 0015）：批次行改状态、账本条目、
    // 登记记录同事务。operator_id 有 users 外键：操作人与 Worker 都用真实用户。
    function pendingLine(workerId: string, amount: number, recovered: number): NewPayoutBatchLine {
      return {
        workerId,
        amount,
        recovered,
        accountName: "A Ngata",
        accountNumber: "01-0123-4567890-012",
        payableEntryIds: ["entry-1"],
      };
    }

    it("savePayoutWithLines 建出批次的 jsonb lines 恒为空数组：三路读回都是 []，账号只在批次行里（#1719）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234528",
        role: "worker",
      });
      const { payout } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [pendingLine(worker.id, 12_345, 0)],
        [],
      );
      // jsonb lines 是旧批次（savePayout）的形状，元素类型 PayoutLine 从来
      // 没有账号字段；新批次经 savePayoutWithLines 建批恒写空数组，账号
      // 只在批次行里（savePayoutWithLines 返回、getPayoutBatch、listPayouts
      // 三路读回都要是 []）。
      expect(payout.lines).toEqual([]);
      expect((await repo.getPayoutBatch(payout.id))?.payout.lines).toEqual([]);
      expect(
        (await repo.listPayouts()).find(
          (candidate) => candidate.id === payout.id,
        )?.lines,
      ).toEqual([]);
    });

    it("recordPayoutLineResult 登记已转账：行变 paid，账本条目与登记一起落，listPayoutLineResults 按写入顺序返回（#1311）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234525",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234526",
        role: "operator",
        operatorPermission: "finance",
      });
      const { lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: operator.id },
        [pendingLine(worker.id, 12_345, 0), pendingLine(worker.id, 5_000, 0)],
        [],
      );
      const at = new Date(PUBLISHED_AT.getTime() + 60_000);
      const later = new Date(PUBLISHED_AT.getTime() + 120_000);
      const paidEntry: NewLedgerEntry = {
        at,
        from: `PAYOUT_PENDING:${worker.id}`,
        to: `PAIDOUT:${worker.id}`,
        amount: 12_345,
        memo: "Payout paid",
      };

      const paid = await repo.recordPayoutLineResult(
        {
          payoutLineId: lines[0]!.id,
          outcome: "paid",
          bankReference: "TRF-2026-000123",
          operatorId: operator.id,
          at,
        },
        [paidEntry],
      );
      const secondPaid = await repo.recordPayoutLineResult(
        { payoutLineId: lines[1]!.id, outcome: "paid", operatorId: operator.id, at: later },
        [],
      );

      expect(typeof paid.id).toBe("string");
      // 按写入顺序返回
      expect(await repo.listPayoutLineResults()).toEqual([paid, secondPaid]);
      expect(paid).toEqual({
        id: paid.id,
        payoutLineId: lines[0]!.id,
        outcome: "paid",
        bankReference: "TRF-2026-000123",
        operatorId: operator.id,
        at,
      });
      // 没填的可空列不放键
      expect("bankReference" in secondPaid).toBe(false);
      expect("reason" in secondPaid).toBe(false);
      // 两行都改成已转账，其余字段不变
      expect(await repo.listPayoutLines()).toEqual([
        { ...lines[0], status: "paid" },
        { ...lines[1], status: "paid" },
      ]);
      // 账本条目与登记一起落：按传入顺序，id 由仓库分配
      expect(await repo.listLedgerEntries()).toEqual([
        { ...paidEntry, id: expect.any(String) },
      ]);
      // 读回的是副本：改返回值不影响已存数据
      const storedPaid = { ...paid };
      paid.bankReference = "changed";
      expect(await repo.listPayoutLineResults()).toEqual([storedPaid, secondPaid]);
    });

    it("recordPayoutLineResult 登记失败：行变 failed，行金额退回与扣回反记两条账目随登记一起落（#1311）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234525",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234526",
        role: "operator",
        operatorPermission: "finance",
      });
      const { lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: operator.id },
        [pendingLine(worker.id, 5_000, 234)],
        [],
      );
      const at = new Date(PUBLISHED_AT.getTime() + 60_000);
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: `PAYOUT_PENDING:${worker.id}`,
          to: `PAYABLE:${worker.id}`,
          amount: 5_000,
          memo: "Payout failed",
        },
        {
          at,
          from: `RECOVERY:${worker.id}`,
          to: `PAYABLE:${worker.id}`,
          amount: 234,
          memo: "Recovery reversal",
        },
      ];

      const failed = await repo.recordPayoutLineResult(
        {
          payoutLineId: lines[0]!.id,
          outcome: "failed",
          reason: "Account closed",
          operatorId: operator.id,
          at,
        },
        entries,
      );

      expect(failed).toEqual({
        id: failed.id,
        payoutLineId: lines[0]!.id,
        outcome: "failed",
        reason: "Account closed",
        operatorId: operator.id,
        at,
      });
      expect(await repo.listPayoutLineResults()).toEqual([failed]);
      expect(await repo.listPayoutLines()).toEqual([
        { ...lines[0], status: "failed" },
      ]);
      expect(await repo.listLedgerEntries()).toEqual([
        { ...entries[0], id: expect.any(String) },
        { ...entries[1], id: expect.any(String) },
      ]);
    });

    it("recordPayoutLineResult 重复登记同一行：第二次抛 PayoutLineAlreadySettledError，行、账本、登记表都不变；行不存在同样抛（#1311）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234525",
        role: "worker",
      });
      const operator = await repo.createUser({
        phone: "+64211234526",
        role: "operator",
        operatorPermission: "finance",
      });
      const { lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: operator.id },
        [pendingLine(worker.id, 5_000, 234)],
        [],
      );
      const at = new Date(PUBLISHED_AT.getTime() + 60_000);
      const paidEntry: NewLedgerEntry = {
        at,
        from: `PAYOUT_PENDING:${worker.id}`,
        to: `PAIDOUT:${worker.id}`,
        amount: 5_000,
        memo: "Payout paid",
      };
      const failedEntries: NewLedgerEntry[] = [
        {
          at,
          from: `PAYOUT_PENDING:${worker.id}`,
          to: `PAYABLE:${worker.id}`,
          amount: 5_000,
          memo: "Payout failed",
        },
        {
          at,
          from: `RECOVERY:${worker.id}`,
          to: `PAYABLE:${worker.id}`,
          amount: 234,
          memo: "Recovery reversal",
        },
      ];
      const first = await repo.recordPayoutLineResult(
        { payoutLineId: lines[0]!.id, outcome: "paid", operatorId: operator.id, at },
        [paidEntry],
      );
      const ledgerBefore = await repo.listLedgerEntries();
      const resultsBefore = await repo.listPayoutLineResults();
      const linesBefore = await repo.listPayoutLines();
      expect(resultsBefore).toEqual([first]);
      expect(linesBefore[0]!.status).toBe("paid");

      // 已登记的行再登记（条件更新 0 行）
      await expect(
        repo.recordPayoutLineResult(
          {
            payoutLineId: lines[0]!.id,
            outcome: "failed",
            reason: "Account closed",
            operatorId: operator.id,
            at,
          },
          failedEntries,
        ),
      ).rejects.toBeInstanceOf(PayoutLineAlreadySettledError);
      // 行不存在：同一个冲突错误，同样什么都不写
      await expect(
        repo.recordPayoutLineResult(
          { payoutLineId: "no-such-line", outcome: "paid", operatorId: operator.id, at },
          [paidEntry],
        ),
      ).rejects.toBeInstanceOf(PayoutLineAlreadySettledError);

      expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
      expect(await repo.listPayoutLineResults()).toEqual(resultsBefore);
      expect(await repo.listPayoutLines()).toEqual(linesBefore);
    });

    it("savePayoutWithLines 返回与读回的 payableEntryIds 改了不影响已存数据（两侧都是副本）", async () => {
      const worker = await repo.createUser({
        phone: "+64211234524",
        role: "worker",
      });
      const inputIds = ["e1", "e2"];
      const { payout, lines } = await repo.savePayoutWithLines(
        { at: PUBLISHED_AT, operatorId: "operator-1" },
        [
          {
            workerId: worker.id,
            amount: 100,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-012",
            payableEntryIds: inputIds,
          },
        ],
        [],
      );
      const stored = async () =>
        (await repo.getPayoutBatch(payout.id))?.lines[0].payableEntryIds;

      // 改调用方传入的数组（#1719 起 fake 存储行不再经 copyLine，要自己复制）
      inputIds.push("from-input");
      expect(await stored()).toEqual(["e1", "e2"]);

      // 改 savePayoutWithLines 返回行的数组
      lines[0].payableEntryIds.push("from-save");
      expect(await stored()).toEqual(["e1", "e2"]);

      // 改 getPayoutBatch 读回行的数组
      const batch = await repo.getPayoutBatch(payout.id);
      batch?.lines[0].payableEntryIds.push("from-batch");
      expect(await stored()).toEqual(["e1", "e2"]);

      // 改 listPayoutLines 读回行的数组
      const listed = await repo.listPayoutLines();
      listed[0].payableEntryIds.splice(0);
      expect(await stored()).toEqual(["e1", "e2"]);
      expect((await repo.listPayoutLines())[0].payableEntryIds).toEqual([
        "e1",
        "e2",
      ]);
    });

    it("getSystemState 未保存时为 undefined；saveSystemState 后读回最后保存的值", async () => {
      expect(await repo.getSystemState()).toBeUndefined();

      const first = { lastAdvancedAt: new Date("2026-01-05T12:00:00.000Z") };
      await repo.saveSystemState(first);
      expect(await repo.getSystemState()).toEqual(first);

      const second = { lastAdvancedAt: new Date("2026-01-05T13:00:00.000Z") };
      await repo.saveSystemState(second);
      expect(await repo.getSystemState()).toEqual(second);
    });

    it("createUser 分配 id 与 createdAt，getUser / getUserByPhone 把整条 User（含 lang）原样读回", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "worker",
        lang: "zh-CN",
      });
      expect(typeof saved.id).toBe("string");
      expect(saved.createdAt).toEqual(expect.any(Date));
      expect(saved).toEqual({
        id: saved.id,
        phone: "+64211234567",
        role: "worker",
        lang: "zh-CN",
        sessionVersion: 0,
        createdAt: saved.createdAt,
      });
      expect(await repo.getUser(saved.id)).toEqual(saved);
      expect(await repo.getUserByPhone("+64211234567")).toEqual(saved);

      // lang 可空：不传时返回里没有这个键
      const noLang = await repo.createUser({
        phone: "+6493456789",
        role: "requester",
      });
      expect("lang" in noLang).toBe(false);
      expect(await repo.getUserByPhone("+6493456789")).toEqual(noLang);
    });

    it("createUser 给 Operator 写 operatorPermission（finance），getUser / getUserByPhone 原样读回", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "operator",
        operatorPermission: "finance",
      });
      expect(saved).toEqual({
        id: saved.id,
        phone: "+64211234567",
        role: "operator",
        operatorPermission: "finance",
        sessionVersion: 0,
        createdAt: saved.createdAt,
      });
      expect(await repo.getUser(saved.id)).toEqual(saved);
      expect(await repo.getUserByPhone("+64211234567")).toEqual(saved);
    });

    // 建 Operator 的内部命令（#1709）依赖：displayName 与 role /
    // operatorPermission 在同一次 createUser 写入，调用方先经
    // parseDisplayName 校验，仓库只负责写；不传时列保持 NULL。
    it("createUser 带 displayName：getUser / getUserByPhone 原样读回；不带时读回没有该键", async () => {
      const named = await repo.createUser({
        phone: "+64211234567",
        role: "operator",
        operatorPermission: "general",
        displayName: "王操作",
      });
      expect(named).toEqual({
        id: named.id,
        phone: "+64211234567",
        role: "operator",
        operatorPermission: "general",
        displayName: "王操作",
        sessionVersion: 0,
        createdAt: named.createdAt,
      });
      expect(await repo.getUser(named.id)).toEqual(named);
      expect(await repo.getUserByPhone("+64211234567")).toEqual(named);

      const unnamed = await repo.createUser({
        phone: "+64211234568",
        role: "operator",
        operatorPermission: "finance",
      });
      expect("displayName" in unnamed).toBe(false);
      expect(await repo.getUser(unnamed.id)).toEqual(unnamed);
      expect(await repo.getUserByPhone("+64211234568")).toEqual(unnamed);
    });

    it("createUser 不传 operatorPermission：读回没有该键（Operator 按普通运营对待）", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "operator",
      });
      expect("operatorPermission" in saved).toBe(false);
      expect(await repo.getUser(saved.id)).toEqual(saved);
      expect(await repo.getUserByPhone("+64211234567")).toEqual(saved);
    });

    it("createUser 给非 Operator（requester / worker）传 operatorPermission 抛错，不写入任何行", async () => {
      for (const [n, role] of [
        ["requester", "requester"],
        ["worker", "worker"],
      ] as const) {
        const id = `rejected-${n}`;
        await expect(
          repo.createUser({
            id,
            phone: "+64211234567",
            role,
            operatorPermission: "general",
          }),
        ).rejects.toBeInstanceOf(OperatorPermissionNotAllowedError);
        // 抛错发生在写库前：手机号和 id 都查不到任何行。
        expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
        expect(await repo.getUser(id)).toBeUndefined();
      }
    });

    it("createUser 给 Operator 传白名单外的 operatorPermission（'admin' / '' / null）抛错，不写入任何行", async () => {
      for (const [n, permission] of [
        ["admin", "admin"],
        ["empty", ""],
        ["null", null],
      ] as const) {
        const id = `rejected-permission-${n}`;
        await expect(
          repo.createUser({
            id,
            phone: "+64211234567",
            role: "operator",
            operatorPermission: permission as never,
          }),
        ).rejects.toBeInstanceOf(OperatorPermissionNotAllowedError);
        // 抛错发生在写库前：手机号和 id 都查不到任何行。
        expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
        expect(await repo.getUser(id)).toBeUndefined();
      }
    });

    it("createUser 手机号重复抛错（含并发下的唯一约束冲突）", async () => {
      await repo.createUser({ phone: "+64211234567", role: "worker" });
      await expect(
        repo.createUser({ phone: "+64211234567", role: "requester" }),
      ).rejects.toBeInstanceOf(PhoneAlreadyRegisteredError);

      // 并发：两个同号用户同时建，恰好一个成功，另一个是 PhoneAlreadyRegisteredError
      const results = await Promise.allSettled([
        repo.createUser({ phone: "+6493456789", role: "worker" }),
        repo.createUser({ phone: "+6493456789", role: "requester" }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(PhoneAlreadyRegisteredError);
      expect(await repo.getUserByPhone("+6493456789")).toEqual(
        fulfilled[0].value,
      );
    });

    it("getUser / getUserByPhone 查不存在的返回 undefined", async () => {
      expect(await repo.getUser("missing")).toBeUndefined();
      expect(await repo.getUserByPhone("+64211234567")).toBeUndefined();
    });

    it("updateUserLang 更新界面语言；用户不存在抛 not found", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "worker",
        lang: "en",
      });
      const lang: Lang = "zh-CN";
      await repo.updateUserLang(saved.id, lang);
      expect(await repo.getUser(saved.id)).toEqual({ ...saved, lang });

      await expect(
        repo.updateUserLang("missing", lang),
      ).rejects.toThrow(/not found/);
    });

    it("updateUserDisplayName 写入与清空；用户不存在抛 not found，错误信息不带姓名", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "worker",
      });
      // 新建账号不带 displayName 键（toEqual 忽略值为 undefined 的键，
      // 「不带键」要单独锁住）。
      expect(await repo.getUser(saved.id)).not.toHaveProperty("displayName");
      await repo.updateUserDisplayName(saved.id, "张三");
      expect(await repo.getUser(saved.id)).toEqual({
        ...saved,
        displayName: "张三",
      });

      // 清空（null）：读回不带 displayName 键，与未填过的账号同一形状。
      await repo.updateUserDisplayName(saved.id, null);
      expect(await repo.getUser(saved.id)).toEqual(saved);
      expect(await repo.getUser(saved.id)).not.toHaveProperty("displayName");

      await expect(
        repo.updateUserDisplayName("missing", "张三"),
      ).rejects.toThrow(/updateUserDisplayName.*not found/);
      await expect(
        repo.updateUserDisplayName("missing", null),
      ).rejects.toThrow(/updateUserDisplayName.*not found/);
      // not found 的错误信息只带 id，不带姓名（ADR 0013：错误信息不输出姓名）。
      await repo
        .updateUserDisplayName("missing", "张三")
        .catch((e: unknown) => {
          expect(String((e as Error).message)).not.toContain("张三");
        });
      // not found 时不产生副作用：姓名没被写进任何已有账号。
      expect(await repo.getUser(saved.id)).toEqual(saved);
    });

    // 批量取用户（#1396）：打款页把批次行、缺账户名单、执行人的 id 合并
    // 去重后一次取回，免得逐个 getUser 的 N+1。口径同 getJobTitles——
    // 不存在的、形状非法的、重复的 id 按不存在处理，调用方拿不到就回落
    // 显示 id，不能让页面 500。
    it("getUsersByIds：结果只含存在的用户的 id→User（带 displayName）；不存在的、形状非法的、重复的 id 不在结果里也不抛错", async () => {
      const named = await repo.createUser({ phone: "+64211234561", role: "worker" });
      const plain = await repo.createUser({ phone: "+64211234562", role: "worker" });
      await repo.updateUserDisplayName(named.id, "张三");
      const users = await repo.getUsersByIds([
        named.id,
        plain.id,
        "missing-user",
        "\u0000bad id",
        named.id,
      ]);
      expect(users).toEqual(
        new Map([
          [named.id, { ...named, displayName: "张三" }],
          // 没设过姓名的不带 displayName 键（与 getUser 同一形状）。
          [plain.id, plain],
        ]),
      );
    });

    it("getUsersByIds：空数组返回空 Map", async () => {
      const users = await repo.getUsersByIds([]);
      expect(users.size).toBe(0);
    });

    // 同 getUser 的口径：批次行与执行人 id 来自库里的 jsonb 与批次行，
    // 坏行可以带任意串进来，形状非法的按「不存在」处理，不能让打款页 500。
    it.each(controlChars)(
      "非法形状的 id（$label）：getUsersByIds 返回空 Map，不抛错",
      async ({ value }) => {
        const users = await repo.getUsersByIds([value]);
        expect(users.size).toBe(0);
      },
    );

    it("bumpSessionVersion 带期望版本的条件自增：匹配才加 1，不匹配或用户不存在时静默不变", async () => {
      const saved = await repo.createUser({
        phone: "+64211234567",
        role: "worker",
      });
      expect(saved.sessionVersion).toBe(0);

      // 期望版本匹配时加 1；退出 → 重登录 → 再退出，每步用新版本各加 1。
      await repo.bumpSessionVersion(saved.id, 0);
      expect((await repo.getUser(saved.id))!.sessionVersion).toBe(1);
      await repo.bumpSessionVersion(saved.id, 1);
      expect((await repo.getUser(saved.id))!.sessionVersion).toBe(2);

      // 期望版本不匹配（旧 cookie 里的 sv）时不能加：否则已作废的 cookie
      // 还能在用户每次重登录后再把新会话踢下线（PR #137 review 打回）。
      await repo.bumpSessionVersion(saved.id, 0);
      await repo.bumpSessionVersion(saved.id, 99);
      expect((await repo.getUser(saved.id))!.sessionVersion).toBe(2);

      // 并发两次同期望（两台设备同时退出）：单条条件更新下恰一次生效。
      await Promise.all([
        repo.bumpSessionVersion(saved.id, 2),
        repo.bumpSessionVersion(saved.id, 2),
      ]);
      expect((await repo.getUser(saved.id))!.sessionVersion).toBe(3);

      // 不存在的用户：静默无操作，也不影响别人。
      await expect(
        repo.bumpSessionVersion("missing", 0),
      ).resolves.toBeUndefined();
      expect((await repo.getUser(saved.id))!.sessionVersion).toBe(3);
    });

    it("saveJob 带 publishedBy 原样读回；没给（个人发布）时读回没有该键；updateJob 加上、去掉都生效", async () => {
      // 没给 publishedBy：读回没有该键（#184 只打通存取）。
      const plain = await repo.saveJob(newJob(1));
      expect("publishedBy" in plain).toBe(false);

      const orgJob = await repo.saveJob({ ...newJob(2), publishedBy: "user-1" });
      expect(orgJob.publishedBy).toBe("user-1");
      expect(await repo.getJob(orgJob.id)).toEqual(orgJob);

      // 更新换发布 Member、再改回个人发布（键整个消失，与 NULL 对齐）。
      const switched = await repo.updateJob({ ...orgJob, publishedBy: "user-2" });
      expect(switched.publishedBy).toBe("user-2");
      expect(await repo.getJob(orgJob.id)).toEqual(switched);
      const { publishedBy: _publishedBy, ...personal } = switched;
      expect(await repo.updateJob(personal)).toEqual(personal);
      expect(await repo.getJob(orgJob.id)).toEqual(personal);
    });

    it("createOrganization 分配 id，getOrganization 原样读回（gstNumber 没给时读回没有该键）", async () => {
      const saved = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        gstNumber: "123456789",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      expect(typeof saved.id).toBe("string");
      expect(saved).toEqual({
        id: saved.id,
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        gstNumber: "123456789",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      expect(await repo.getOrganization(saved.id)).toEqual(saved);

      // gstNumber 可空：没给时读回没有这个键。
      const noGst = await repo.createOrganization({
        name: "Auckland Electrical Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-05T08:01:00.000Z"),
      });
      expect("gstNumber" in noGst).toBe(false);
      expect(await repo.getOrganization(noGst.id)).toEqual(noGst);

      expect(await repo.getOrganization("missing")).toBeUndefined();
    });

    // #3299：抢单列表本页组织名一条批量查询。与 getOrganization 同语义：
    // 形状非法与不存在的 id 不进 Map、不抛错（脏 id 全类别见
    // allMaliciousStrings）；重复 id 合并成一项；空数组（与整理后全为
    // 脏 id 的数组）返回空 Map（PG 那侧守卫不发查询，见
    // postgres-repository.test.ts）。
    it("getOrganizationNames 返回 id → name 的 Map；不存在 / 形状非法的 id 不进 Map 也不抛错，空数组返回空 Map（#3299）", async () => {
      const saved = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        gstNumber: "123456789",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const other = await repo.createOrganization({
        name: "Auckland Electrical Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-05T08:01:00.000Z"),
      });
      const ids = [
        saved.id,
        other.id,
        "missing",
        saved.id, // 重复 id 合并成一项，不抛错
        ...allMaliciousStrings.map((entry) => entry.value),
      ];
      const names = await repo.getOrganizationNames(ids);
      // 只有真实存在的两个 id 进 Map，键不多不少
      expect([...names.keys()].sort()).toEqual([saved.id, other.id].sort());
      expect(names.get(saved.id)).toBe("Kiwi Plumbing Ltd");
      expect(names.get(other.id)).toBe("Auckland Electrical Ltd");
      // 空数组（与整理后全为脏 id 的数组）返回空 Map
      expect(await repo.getOrganizationNames([])).toEqual(new Map());
      expect(
        await repo.getOrganizationNames(
          allMaliciousStrings.map((entry) => entry.value),
        ),
      ).toEqual(new Map());
    });

    it("createOrganizationWithAdmin 建组织并把 adminUserId 加为唯一的管理员成员（#247）", async () => {
      // userId 先建好用户：#248 会给 organization_members 补外键，别造悬挂引用。
      const admin = await repo.createUser({
        phone: "+64211234567",
        role: "requester",
      });
      const saved = await repo.createOrganizationWithAdmin(
        {
          name: "Kiwi Plumbing Ltd",
          nzbn: "9429035681278",
          createdAt: new Date("2026-01-05T08:00:00.000Z"),
        },
        admin.id,
      );
      expect(typeof saved.id).toBe("string");
      expect(saved).toEqual({
        id: saved.id,
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      expect(await repo.getOrganization(saved.id)).toEqual(saved);
      expect(await repo.listOrganizationMembers(saved.id)).toEqual([
        { orgId: saved.id, userId: admin.id, role: "admin" },
      ]);
    });

    it("同一 NZBN 第二次创建抛 OrganizationNzbnTakenError，组织数与成员数不变（#3300）", async () => {
      // userId 先建好用户：organization_members 有外键，别造悬挂引用。
      const admin = await repo.createUser({
        phone: "+64211234575",
        role: "requester",
      });
      const saved = await repo.createOrganizationWithAdmin(
        {
          name: "Kiwi Plumbing Ltd",
          nzbn: "9429035681278",
          createdAt: new Date("2026-01-05T08:00:00.000Z"),
        },
        admin.id,
      );

      // 注册入口（createOrganizationWithAdmin）撞同一 NZBN：业务错误，
      // 不是 500；先到者原样保留。
      await expect(
        repo.createOrganizationWithAdmin(
          {
            name: "Another Plumbing Ltd",
            nzbn: "9429035681278",
            createdAt: new Date("2026-01-05T08:01:00.000Z"),
          },
          admin.id,
        ),
      ).rejects.toBeInstanceOf(OrganizationNzbnTakenError);
      // createOrganization 是注册之外的第二个入口，同样挡。
      await expect(
        repo.createOrganization({
          name: "Yet Another Ltd",
          nzbn: "9429035681278",
          createdAt: new Date("2026-01-05T08:02:00.000Z"),
        }),
      ).rejects.toBeInstanceOf(OrganizationNzbnTakenError);

      // 组织数与成员数都不变：admin 名下还是先到的那 1 家，成员表还是
      // admin 一行（createOrganizationWithAdmin 的成员行随事务回滚）。
      const mine = await repo.listOrganizationsForUser(admin.id);
      expect(mine).toHaveLength(1);
      expect(mine[0].id).toBe(saved.id);
      expect(await repo.listOrganizationMembers(saved.id)).toEqual([
        { orgId: saved.id, userId: admin.id, role: "admin" },
      ]);
    });

    it("addOrganizationMember 写入读回；listOrganizationMembers 按加入顺序；跨 org 互不可见", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const u1 = await repo.createUser({
        phone: "+64211234571",
        role: "requester",
      });
      const u2 = await repo.createUser({
        phone: "+64211234572",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const admin = await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "admin",
      });
      expect(admin).toEqual({ orgId: org.id, userId: u1.id, role: "admin" });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u2.id,
        role: "member",
      });

      expect(await repo.getOrganizationMember(org.id, u2.id)).toEqual({
        orgId: org.id,
        userId: u2.id,
        role: "member",
      });
      expect(await repo.getOrganizationMember(org.id, "missing")).toBeUndefined();
      expect(await repo.listOrganizationMembers(org.id)).toEqual([
        admin,
        { orgId: org.id, userId: u2.id, role: "member" },
      ]);

      // 同一个用户在别的 org 里不是成员；别的 org 的成员列表也看不到。
      const other = await repo.createOrganization({
        name: "Auckland Electrical Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-05T08:01:00.000Z"),
      });
      expect(await repo.getOrganizationMember(other.id, u1.id)).toBeUndefined();
      expect(await repo.listOrganizationMembers(other.id)).toEqual([]);
    });

    it("addOrganizationMember 同一 (orgId, userId) 重复加抛 OrganizationMemberExistsError（含并发）", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const u1 = await repo.createUser({
        phone: "+64211234573",
        role: "requester",
      });
      const u2 = await repo.createUser({
        phone: "+64211234574",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "admin",
      });
      // 角色不同也算同一成员：(org_id, user_id) 唯一。
      await expect(
        repo.addOrganizationMember({
          orgId: org.id,
          userId: u1.id,
          role: "member",
        }),
      ).rejects.toBeInstanceOf(OrganizationMemberExistsError);

      // 并发：两个请求同时把同一用户加进来，恰好一个成功。
      const results = await Promise.allSettled([
        repo.addOrganizationMember({
          orgId: org.id,
          userId: u2.id,
          role: "member",
        }),
        repo.addOrganizationMember({
          orgId: org.id,
          userId: u2.id,
          role: "member",
        }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(
        (results.find((r) => r.status === "rejected") as PromiseRejectedResult)
          .reason,
      ).toBeInstanceOf(OrganizationMemberExistsError);
      expect(await repo.listOrganizationMembers(org.id)).toHaveLength(2);
    });

    it("removeOrganizationMember 三种结果：removed（含移除另一个管理员）/ notMember / lastAdmin", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const admin1 = await repo.createUser({
        phone: "+64211234575",
        role: "requester",
      });
      const member = await repo.createUser({
        phone: "+64211234576",
        role: "requester",
      });
      const admin2 = await repo.createUser({
        phone: "+64211234577",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: admin1.id,
        role: "admin",
      });

      // 唯一的管理员：拒绝。
      expect(await repo.removeOrganizationMember(org.id, admin1.id)).toBe(
        "lastAdmin",
      );
      expect(await repo.getOrganizationMember(org.id, admin1.id)).toBeDefined();

      // 普通成员：删到；删后实时查立即返回不是成员。
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: member.id,
        role: "member",
      });
      expect(await repo.removeOrganizationMember(org.id, member.id)).toBe(
        "removed",
      );
      expect(await repo.getOrganizationMember(org.id, member.id)).toBeUndefined();

      // 不是成员：notMember。
      expect(await repo.removeOrganizationMember(org.id, member.id)).toBe(
        "notMember",
      );
      expect(await repo.removeOrganizationMember("missing", member.id)).toBe(
        "notMember",
      );

      // 有第二个管理员后，可以移除管理员（含另一个管理员）。
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: admin2.id,
        role: "admin",
      });
      expect(await repo.removeOrganizationMember(org.id, admin1.id)).toBe(
        "removed",
      );
      expect(await repo.listOrganizationMembers(org.id)).toEqual([
        { orgId: org.id, userId: admin2.id, role: "admin" },
      ]);
      // 剩下的又是唯一管理员：拒绝。
      expect(await repo.removeOrganizationMember(org.id, admin2.id)).toBe(
        "lastAdmin",
      );
    });

    it("setOrganizationMemberPaymentLimit 写入 / 清空返回 true；非成员 false 且不写；非正数被拒、原值不变", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const u1 = await repo.createUser({
        phone: "+64211234578",
        role: "requester",
      });
      const outsider = await repo.createUser({
        phone: "+64211234579",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "member",
      });

      // 未授权：读取的对象里没有 paymentLimitCents 键（get 和 list 都没有）。
      const before = await repo.getOrganizationMember(org.id, u1.id);
      expect(before).toBeDefined();
      expect("paymentLimitCents" in before!).toBe(false);
      expect(await repo.listOrganizationMembers(org.id)).toEqual([
        { orgId: org.id, userId: u1.id, role: "member" },
      ]);

      // 写入上限：get / list 都带 paymentLimitCents。
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, u1.id, 500_000),
      ).toBe(true);
      expect(await repo.getOrganizationMember(org.id, u1.id)).toEqual({
        orgId: org.id,
        userId: u1.id,
        role: "member",
        paymentLimitCents: 500_000,
      });
      expect(await repo.listOrganizationMembers(org.id)).toEqual([
        {
          orgId: org.id,
          userId: u1.id,
          role: "member",
          paymentLimitCents: 500_000,
        },
      ]);

      // 非正数被拒（PG 是 CHECK 23514，fake 抛错），原值不变。
      await expect(
        repo.setOrganizationMemberPaymentLimit(org.id, u1.id, 0),
      ).rejects.toThrow();
      await expect(
        repo.setOrganizationMemberPaymentLimit(org.id, u1.id, -1),
      ).rejects.toThrow();
      expect(await repo.getOrganizationMember(org.id, u1.id)).toEqual({
        orgId: org.id,
        userId: u1.id,
        role: "member",
        paymentLimitCents: 500_000,
      });

      // 清空：返回 true，键消失。
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, u1.id, null),
      ).toBe(true);
      const cleared = await repo.getOrganizationMember(org.id, u1.id);
      expect(cleared).toBeDefined();
      expect("paymentLimitCents" in cleared!).toBe(false);

      // 非成员 / 不存在的 org：返回 false，不写任何行。
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, outsider.id, 100),
      ).toBe(false);
      expect(
        await repo.setOrganizationMemberPaymentLimit("missing", u1.id, 100),
      ).toBe(false);
      expect(await repo.getOrganizationMember(org.id, outsider.id)).toBeUndefined();
      const after = await repo.getOrganizationMember(org.id, u1.id);
      expect("paymentLimitCents" in after!).toBe(false);
    });

    it("移除成员后重新加入，paymentLimitCents 不存在（授权不残留，add 带了也忽略）", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const admin = await repo.createUser({
        phone: "+64211234580",
        role: "requester",
      });
      const u1 = await repo.createUser({
        phone: "+64211234581",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: admin.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "member",
      });
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, u1.id, 200_000),
      ).toBe(true);

      // 移除是删行（PG / fake 都是），重新加入是新行：授权不残留。
      expect(await repo.removeOrganizationMember(org.id, u1.id)).toBe("removed");
      const readded = await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "member",
        // 授权只有 setOrganizationMemberPaymentLimit 一个入口：add 带了
        // 也忽略（新成员一律未授权）。
        paymentLimitCents: 999_999,
      });
      expect(readded).toEqual({ orgId: org.id, userId: u1.id, role: "member" });
      expect(await repo.getOrganizationMember(org.id, u1.id)).toEqual({
        orgId: org.id,
        userId: u1.id,
        role: "member",
      });
      expect("paymentLimitCents" in readded).toBe(false);
    });

    it("paymentLimitCents 的 list 键级形状：清空后 list 里也没有键；同 org 一人有上限一人没有的混合形状；同用户在两个 org 只改一个互不影响（#865）", async () => {
      // #248 起 organization_members 有外键：userId 先建好真实用户。
      const admin = await repo.createUser({
        phone: "+64211234582",
        role: "requester",
      });
      const u1 = await repo.createUser({
        phone: "+64211234583",
        role: "requester",
      });
      const u2 = await repo.createUser({
        phone: "+64211234584",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const otherOrg = await repo.createOrganization({
        name: "Alpha Fencing Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: admin.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u1.id,
        role: "member",
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: u2.id,
        role: "member",
      });
      // 同一用户 u1 也是另一个 org 的成员：上限是每个 (org, member)
      // 一格，不是 Member 的属性。
      await repo.addOrganizationMember({
        orgId: otherOrg.id,
        userId: admin.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: otherOrg.id,
        userId: u1.id,
        role: "member",
      });

      // 只给 u1 设上限：list 返回混合形状——有键的行带值，没键的行
      // 键不存在（toEqual 会忽略值为 undefined 的属性，键级形状只能
      // 用 in 断言，#989 验收留下的缺口）。
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, u1.id, 300_000),
      ).toBe(true);
      const listed = await repo.listOrganizationMembers(org.id);
      expect(listed).toHaveLength(3);
      const u1Row = listed.find((m) => m.userId === u1.id);
      expect("paymentLimitCents" in u1Row!).toBe(true);
      expect(u1Row!.paymentLimitCents).toBe(300_000);
      for (const row of listed.filter((m) => m.userId !== u1.id)) {
        expect("paymentLimitCents" in row).toBe(false);
      }

      // 只改 org：u1 在 otherOrg 的成员记录不受影响（键不存在）。
      const inOtherOrg = await repo.getOrganizationMember(otherOrg.id, u1.id);
      expect(inOtherOrg).toBeDefined();
      expect("paymentLimitCents" in inOtherOrg!).toBe(false);

      // 再给 u1 在 otherOrg 设一个不同的值，用来检验下面「只清 org」不会
      // 波及 otherOrg（#999 验收补：跨 org 隔离此前只测了写、没测清空）。
      expect(
        await repo.setOrganizationMemberPaymentLimit(
          otherOrg.id,
          u1.id,
          700_000,
        ),
      ).toBe(true);

      // 清空后：list 里同样没有这个键（不止 get 没有）。
      expect(
        await repo.setOrganizationMemberPaymentLimit(org.id, u1.id, null),
      ).toBe(true);
      for (const row of await repo.listOrganizationMembers(org.id)) {
        expect("paymentLimitCents" in row).toBe(false);
      }
      // 只清了 org：u1 在 otherOrg 的上限原样保留。
      expect(
        (await repo.getOrganizationMember(otherOrg.id, u1.id))
          ?.paymentLimitCents,
      ).toBe(700_000);
    });

    it("setOrganizationStripeCustomer 首次写入 true；相同值再写 true；不同值 false 且原值不变；org 不存在返回 false 不写", async () => {
      // #1120：Customer 一经绑定不换，已有不同值时拒绝（不先读后写，
      // ADR 0005 条件 UPDATE：stripe_customer_id IS NULL 或等于新值才写）。
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });

      // 首次写入：读取对象不带 paymentMethod（还没有付款方式）。
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_123")).toBe(
        true,
      );
      const saved = await repo.getOrganization(org.id);
      expect(saved).toBeDefined();
      expect("paymentMethod" in saved!).toBe(false);

      // 相同值再写：仍写（幂等），返回 true。
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_123")).toBe(
        true,
      );

      // 不同值：拒绝（false），原值不变——绑上付款方式后读到的还是
      // 原 Customer id（customer 列只有这一条读出路径）。
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_456")).toBe(
        false,
      );
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_123", null),
      ).toBe(true);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_123" },
      });

      // 不存在的 orgId：返回 false，不写任何行（该行不存在，读不到）。
      expect(
        await repo.setOrganizationStripeCustomer("missing", "cus_789"),
      ).toBe(false);
      expect(await repo.getOrganization("missing")).toBeUndefined();
    });

    it("setOrganizationPaymentMethod 没有 customer 时拒绝；绑定后 getOrganization 带 paymentMethod；null 解绑后键消失；org 不存在返回 false", async () => {
      // #1120（ADR 0010）：付款方式必须挂在 Customer 上；解绑只清
      // payment_method，不动 Customer。
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });

      // 还没有 Customer id：拒绝写，读取对象没有 paymentMethod 键。
      // 第三个参数是期望旧值（#1318）：还没绑过付款方式，期望 null。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_123", null),
      ).toBe(false);
      const before = await repo.getOrganization(org.id);
      expect(before).toBeDefined();
      expect("paymentMethod" in before!).toBe(false);

      // 只有 Customer、从没绑过付款方式：仍没有 paymentMethod 键（两列
      // 都有值才有）；此时解绑（null）返回 true，键依旧不存在。
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_123")).toBe(
        true,
      );
      const customerOnly = await repo.getOrganization(org.id);
      expect("paymentMethod" in customerOnly!).toBe(false);
      expect(await repo.setOrganizationPaymentMethod(org.id, null, null)).toBe(
        true,
      );
      const stillNone = await repo.getOrganization(org.id);
      expect("paymentMethod" in stillNone!).toBe(false);

      // 绑定：getOrganization 读到 customerId + paymentMethodId。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_123", null),
      ).toBe(true);
      expect(await repo.getOrganization(org.id)).toEqual({
        id: org.id,
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_123" },
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });

      // 换绑另一个 id（Customer 已在）：带旧值 pm_123 作条件，写入并
      // 读回新值。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_456", "pm_123"),
      ).toBe(true);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_456" },
      });

      // 解绑（null）：带在用的旧值作条件，返回 true，paymentMethod 键
      // 消失；Customer 原样保留，之后可以重新绑定。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, null, "pm_456"),
      ).toBe(true);
      const unbound = await repo.getOrganization(org.id);
      expect(unbound).toBeDefined();
      expect("paymentMethod" in unbound!).toBe(false);
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_789", null),
      ).toBe(true);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_789" },
      });

      // 不存在的 orgId：两个方法都返回 false，不写任何行。
      expect(
        await repo.setOrganizationPaymentMethod("missing", "pm_000", null),
      ).toBe(false);
      expect(
        await repo.setOrganizationPaymentMethod("missing", null, null),
      ).toBe(false);
    });

    it("setOrganizationPaymentMethod 带期望旧值（#1318）：当前值与期望一致才写；不一致（含有 ↔ 未绑定）返回 false 且原值不变；解绑同样比对旧值", async () => {
      // #1318：调用方把读到的旧值当条件写库，两个管理员同时替换付款
      // 方式时后到的写不进去（false），由调用方收回自己刚挂上的付款
      // 方式。期望 null 表示「当前未绑定」。
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_123")).toBe(
        true,
      );
      const boundTo = async () =>
        (await repo.getOrganization(org.id))?.paymentMethod?.paymentMethodId;

      // ① 当前未绑定、期望 null：写入。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_old", null),
      ).toBe(true);
      expect(await boundTo()).toBe("pm_old");

      // ② 期望旧值与当前值一致：替换成功。新旧相同（重复写同一个值、
      // 期望旧值也是它）时条件同样成立。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_new", "pm_old"),
      ).toBe(true);
      expect(await boundTo()).toBe("pm_new");
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_new", "pm_new"),
      ).toBe(true);
      expect(await boundTo()).toBe("pm_new");

      // ③ 期望某值、但当前是别的值（并发方已经换过）：false，仍是原值。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_other", "pm_old"),
      ).toBe(false);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_new" },
      });

      // ④ 期望 null（以为还没绑定）、但当前有值：false，仍绑定。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_other", null),
      ).toBe(false);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_new" },
      });

      // ⑤ 期望某值、但当前未绑定（并发方已经解绑）：false，仍未绑定。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, null, "pm_new"),
      ).toBe(true);
      expect(await boundTo()).toBeUndefined();
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_other", "pm_new"),
      ).toBe(false);
      const stillUnbound = await repo.getOrganization(org.id);
      expect(stillUnbound).toBeDefined();
      expect("paymentMethod" in stillUnbound!).toBe(false);

      // ⑥ 解绑（null）带错误的旧值：false，仍绑定；带在用的值才解绑。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_new", null),
      ).toBe(true);
      expect(
        await repo.setOrganizationPaymentMethod(org.id, null, "pm_old"),
      ).toBe(false);
      expect(await repo.getOrganization(org.id)).toMatchObject({
        paymentMethod: { customerId: "cus_123", paymentMethodId: "pm_new" },
      });
      expect(
        await repo.setOrganizationPaymentMethod(org.id, null, "pm_new"),
      ).toBe(true);
      expect(await boundTo()).toBeUndefined();
    });

    it("getOrganizationStripeCustomerId 有 Customer 就读到（不依赖付款方式）；没写或 org 不存在返回 undefined；解绑付款方式后 Customer id 原样保留（#1241）", async () => {
      // #1241：getOrganization 只在 Customer 和付款方式两列都有值时才带
      // paymentMethod，读不到只有 Customer 的 org——「开始绑定」（不重复
      // 建 Customer）和「确认绑定」（核对 SetupIntent 的 customer）都要用
      // 这条单独的读路径。
      const org = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const keysBefore = Object.keys((await repo.getOrganization(org.id))!);

      // ① 还没写过 Customer：undefined（不是抛错）。
      expect(await repo.getOrganizationStripeCustomerId(org.id)).toBeUndefined();

      // ② 写入后读到写入的值；getOrganization 的形状不变（仍然没有
      // paymentMethod 键——只有 Customer、没有付款方式）。
      expect(await repo.setOrganizationStripeCustomer(org.id, "cus_123")).toBe(
        true,
      );
      expect(await repo.getOrganizationStripeCustomerId(org.id)).toBe(
        "cus_123",
      );
      expect("paymentMethod" in (await repo.getOrganization(org.id))!).toBe(
        false,
      );

      // ③ 绑上付款方式再解绑：Customer id 原样保留，getOrganization 的键
      // 集合回到写入前的样子（读方法不改变 Organization 形状）。
      expect(
        await repo.setOrganizationPaymentMethod(org.id, "pm_123", null),
      ).toBe(true);
      expect(
        (await repo.getOrganization(org.id))?.paymentMethod,
      ).toMatchObject({ customerId: "cus_123", paymentMethodId: "pm_123" });
      expect(
        await repo.setOrganizationPaymentMethod(org.id, null, "pm_123"),
      ).toBe(true);
      expect(await repo.getOrganizationStripeCustomerId(org.id)).toBe(
        "cus_123",
      );
      const after = await repo.getOrganization(org.id);
      expect(after).toBeDefined();
      expect("paymentMethod" in after!).toBe(false);
      expect(Object.keys(after!).sort()).toEqual(keysBefore.sort());

      // ④ 不存在的 orgId：解析为 undefined，不抛错（org id 是 text 列，
      // "missing" 查询不报错）。
      await expect(
        repo.getOrganizationStripeCustomerId("missing"),
      ).resolves.toBeUndefined();

      // ⑤ 形状不对的 id（含 NUL、空串）同样解析为 undefined，不抛错——
      // 和 getOrganization 一致（PG 的 text 列不接受 NUL）。
      for (const bad of ["a\u0000b", ""]) {
        await expect(
          repo.getOrganizationStripeCustomerId(bad),
        ).resolves.toBeUndefined();
      }

      // ⑥ 不串号：另一个 org 写了自己的 Customer，两边各读各的。
      const other = await repo.createOrganization({
        name: "Auckland Electrical Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-05T08:01:00.000Z"),
      });
      expect(
        await repo.getOrganizationStripeCustomerId(other.id),
      ).toBeUndefined();
      expect(
        await repo.setOrganizationStripeCustomer(other.id, "cus_other"),
      ).toBe(true);
      expect(await repo.getOrganizationStripeCustomerId(other.id)).toBe(
        "cus_other",
      );
      expect(await repo.getOrganizationStripeCustomerId(org.id)).toBe(
        "cus_123",
      );
    });

    it("listOrganizationsForUser 按加入顺序返回所属的全部 Organization；不属于的不出现，被移出后不再列出（#1162）", async () => {
      // userId 有外键（#248）：先建好真实用户。
      const otherAdmin = await repo.createUser({
        phone: "+64211234585",
        role: "requester",
      });
      const u1 = await repo.createUser({
        phone: "+64211234586",
        role: "requester",
      });
      const u2 = await repo.createUser({
        phone: "+64211234587",
        role: "requester",
      });

      // 没有组织：任何组织都不存在时返回空数组。
      expect(await repo.listOrganizationsForUser(u1.id)).toEqual([]);

      const first = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681278",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const second = await repo.createOrganization({
        name: "Alpha Fencing Ltd",
        nzbn: "9429035681279",
        createdAt: new Date("2026-01-06T08:00:00.000Z"),
      });
      const outsider = await repo.createOrganization({
        name: "Nobody Inside Ltd",
        nzbn: "9429035681280",
        createdAt: new Date("2026-01-07T08:00:00.000Z"),
      });
      // u1 先进 second、后进 first（admin，另留一个管理员保住 lastAdmin
      // 底线）；u2 哪里都不加。加入顺序故意和组织创建顺序相反，按
      // createdAt 或 org id 排序的实现会在这里变红。
      await repo.addOrganizationMember({
        orgId: second.id,
        userId: u1.id,
        role: "member",
      });
      await repo.addOrganizationMember({
        orgId: first.id,
        userId: u1.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: first.id,
        userId: otherAdmin.id,
        role: "admin",
      });

      // 属于多个：按加入顺序返回完整 Organization（含名称，调用方不用
      // 再逐个 getOrganization）；u1 没加入 outsider，它不出现。
      expect(await repo.listOrganizationsForUser(u1.id)).toEqual([
        second,
        first,
      ]);
      // 组织已存在但 u2 不是任何组织的 Member：仍返回空数组。
      expect(await repo.listOrganizationsForUser(u2.id)).toEqual([]);

      // 被移出（还留着另一个 admin，能删掉）：不再列出。
      expect(
        await repo.removeOrganizationMember(first.id, u1.id),
      ).toBe("removed");
      expect(await repo.listOrganizationsForUser(u1.id)).toEqual([second]);
    });

    // #1431：发布页 Organization 选择器的数据源。一次查询同时带回组织行
    // 与成员行，授权筛选（#1125 paymentLimitFor 的同一条规则）由 core 层
    // 做，仓库只管按加入顺序给全量成员关系。
    it("listOrganizationMembershipsForUser 按加入顺序返回 { organization, member }；不属于的不出现，被移出后不再列出（#1431）", async () => {
      const otherAdmin = await repo.createUser({
        phone: "+64211234591",
        role: "requester",
      });
      const u1 = await repo.createUser({
        phone: "+64211234592",
        role: "requester",
      });
      const u2 = await repo.createUser({
        phone: "+64211234593",
        role: "requester",
      });

      // 没有组织：任何组织都不存在时返回空数组。
      expect(await repo.listOrganizationMembershipsForUser(u1.id)).toEqual([]);

      const first = await repo.createOrganization({
        name: "Kiwi Plumbing Ltd",
        nzbn: "9429035681282",
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const second = await repo.createOrganization({
        name: "Alpha Fencing Ltd",
        nzbn: "9429035681283",
        createdAt: new Date("2026-01-06T08:00:00.000Z"),
      });
      // u1 先进 second（member）、后进 first（admin，另留一个管理员保住
      // lastAdmin 底线）；u2 哪里都不加。加入顺序故意和组织创建顺序相反，
      // 按 createdAt 或 org id 排序的实现会在这里变红。
      const secondMember = await repo.addOrganizationMember({
        orgId: second.id,
        userId: u1.id,
        role: "member",
      });
      await repo.addOrganizationMember({
        orgId: first.id,
        userId: u1.id,
        role: "admin",
      });
      await repo.addOrganizationMember({
        orgId: first.id,
        userId: otherAdmin.id,
        role: "admin",
      });

      // 属于多个：按加入顺序返回组织行加成员行，成员行带上角色（调用方
      // 不用再逐个 getOrganizationMember）；u1 没加入别的组织，它们不出现。
      expect(await repo.listOrganizationMembershipsForUser(u1.id)).toEqual([
        { organization: second, member: secondMember },
        {
          organization: first,
          member: { orgId: first.id, userId: u1.id, role: "admin" },
        },
      ]);
      // 组织已存在但 u2 不是任何组织的 Member：仍返回空数组。
      expect(await repo.listOrganizationMembershipsForUser(u2.id)).toEqual([]);

      // 已授权 Member：成员行带上 paymentLimitCents 键（PG 的 NULL 不放键、
      // 有值放键），发布页的授权筛选靠的就是这个键。
      await repo.setOrganizationMemberPaymentLimit(second.id, u1.id, 500_000);
      expect(
        (await repo.listOrganizationMembershipsForUser(u1.id))[0]?.member,
      ).toEqual({ ...secondMember, paymentLimitCents: 500_000 });

      // 被移出（还留着另一个 admin，能删掉）：不再列出。
      expect(
        await repo.removeOrganizationMember(first.id, u1.id),
      ).toBe("removed");
      expect(
        (
          await repo.listOrganizationMembershipsForUser(u1.id)
        ).map((m) => m.organization.id),
      ).toEqual([second.id]);
    });

    it.each(emptyAndLong)(
      "空串与超长串的 userId（$label）：listOrganizationMembershipsForUser 返回 []，不抛错（#1431）",
      async ({ value }) => {
        await expect(
          repo.listOrganizationMembershipsForUser(value),
        ).resolves.toEqual([]);
      },
    );

    it.each(nonStrings)(
      "非字符串的 userId（$label）：listOrganizationMembershipsForUser 返回 []，不抛错（#1431）",
      async ({ value }) => {
        await expect(
          repo.listOrganizationMembershipsForUser(value as string),
        ).resolves.toEqual([]);
      },
    );

    // 守卫是 isPlausibleUserId 不是 isValidOrgId：种子账号 id 形如
    // requester-1，不是 UUID，换成只认 UUID 的守卫会让这类用户永远查出
    // []（#1431 的 sandcastle:decided 评论选了沿用 isPlausibleUserId）。
    it("非 UUID 形状的 userId（requester-1 一类）照样查得出所属 Organization（#1431）", async () => {
      const user = await repo.createUser({
        id: "requester-publishable-1431",
        phone: "+64211234594",
        role: "requester",
      });
      const org = await repo.createOrganization({
        name: "Non UUID User Org",
        nzbn: "9429035681284",
        createdAt: new Date("2026-01-08T08:00:00.000Z"),
      });
      await repo.addOrganizationMember({
        orgId: org.id,
        userId: user.id,
        role: "admin",
      });
      const memberships = await repo.listOrganizationMembershipsForUser(
        user.id,
      );
      expect(memberships.map((m) => m.organization.id)).toEqual([org.id]);
      expect(memberships[0]!.member).toEqual({
        orgId: org.id,
        userId: user.id,
        role: "admin",
      });
    });

    it("saveOtpChallenge 新增后 getOtpChallenge 原样读回；同手机号再存是覆盖", async () => {
      const first: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      };
      await repo.saveOtpChallenge(first);
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(first);

      const second: OtpChallenge = {
        ...first,
        codeHash: "hash-2",
        expiresAt: new Date("2026-01-05T08:06:00.000Z"),
        attempts: 3,
      };
      await repo.saveOtpChallenge(second);
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(second);
      // 每个手机号只有一条挑战
      expect(await repo.getOtpChallenge("+6493456789")).toBeUndefined();
    });

    it("saveOtpChallenge 带最小重发间隔时是有条件的 upsert：间隔内不写入返回 false，满间隔才覆盖", async () => {
      const first: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 2,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      };
      // 没有旧挑战：直接写入
      expect(await repo.saveOtpChallenge(first, 60_000)).toBe(true);

      const tooSoon: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-2",
        expiresAt: new Date("2026-01-05T08:05:59.999Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:59.999Z"),
      };
      expect(await repo.saveOtpChallenge(tooSoon, 60_000)).toBe(false);
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(first);

      const later: OtpChallenge = {
        ...tooSoon,
        expiresAt: new Date("2026-01-05T08:06:00.000Z"),
        lastSentAt: new Date("2026-01-05T08:01:00.000Z"),
      };
      expect(await repo.saveOtpChallenge(later, 60_000)).toBe(true);
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(later);
    });

    it("saveOtpChallenge 有条件 upsert 并发：同一手机号同时写两次，恰好一次写入", async () => {
      const make = (codeHash: string): OtpChallenge => ({
        phone: "+64211234567",
        codeHash,
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const results = await Promise.all([
        repo.saveOtpChallenge(make("hash-a"), 60_000),
        repo.saveOtpChallenge(make("hash-b"), 60_000),
      ]);
      expect([...results].sort()).toEqual([false, true]);
      const winner = results[0] ? "hash-a" : "hash-b";
      expect((await repo.getOtpChallenge("+64211234567"))?.codeHash).toBe(
        winner,
      );
    });

    it("deleteOtpChallenge 删除后查不到；删不存在的手机号不抛错", async () => {
      await repo.saveOtpChallenge({
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      await repo.deleteOtpChallenge("+64211234567");
      expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
      await expect(
        repo.deleteOtpChallenge("+6493456789"),
      ).resolves.toBeUndefined();
    });

    it("recordOtpAttempt 原子加一且不超过上限：并发 10 次、上限 5，恰好 5 次返回 1..5，其余 undefined，attempts 停在 5", async () => {
      await repo.saveOtpChallenge({
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.recordOtpAttempt("+64211234567", "hash-1", 5),
        ),
      );
      expect(
        results.filter((r) => r !== undefined).sort((a, b) => a! - b!),
      ).toEqual([1, 2, 3, 4, 5]);
      expect(results.filter((r) => r === undefined)).toHaveLength(5);
      expect((await repo.getOtpChallenge("+64211234567"))?.attempts).toBe(5);
    });

    it("recordOtpAttempt 不 upsert：挑战不存在或 codeHash 不符（已被重发覆盖）时返回 undefined、不改存储", async () => {
      const challenge: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      };
      await repo.saveOtpChallenge(challenge);
      expect(
        await repo.recordOtpAttempt("+64211234567", "hash-old", 5),
      ).toBeUndefined();
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(challenge);

      await repo.deleteOtpChallenge("+64211234567");
      expect(
        await repo.recordOtpAttempt("+64211234567", "hash-1", 5),
      ).toBeUndefined();
      expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
    });

    it("deleteOtpChallenge 带 codeHash 时只删哈希相符的那条（不误删刚重发的新码）", async () => {
      const fresh: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-new",
        expiresAt: new Date("2026-01-05T08:06:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:01:00.000Z"),
      };
      await repo.saveOtpChallenge(fresh);
      await repo.deleteOtpChallenge("+64211234567", "hash-old");
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(fresh);
      await repo.deleteOtpChallenge("+64211234567", "hash-new");
      expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
    });

    it("consumeOtpChallenge：哈希相符返回 true 并删掉；不符或不存在返回 false 且不动存储（#115）", async () => {
      const challenge: OtpChallenge = {
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      };
      await repo.saveOtpChallenge(challenge);
      // 哈希不符（如已被重发覆盖）：不删、返回 false。
      expect(await repo.consumeOtpChallenge("+64211234567", "hash-old")).toBe(
        false,
      );
      expect(await repo.getOtpChallenge("+64211234567")).toEqual(challenge);
      // 哈希相符：删掉、返回 true；再消费（已不存在）返回 false。
      expect(await repo.consumeOtpChallenge("+64211234567", "hash-1")).toBe(
        true,
      );
      expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
      expect(await repo.consumeOtpChallenge("+64211234567", "hash-1")).toBe(
        false,
      );
      // 手机号不存在同样 false。
      expect(await repo.consumeOtpChallenge("+64219999999", "hash-1")).toBe(
        false,
      );
    });

    it("consumeOtpChallenge 并发两次：恰好一次 true（#115）", async () => {
      await repo.saveOtpChallenge({
        phone: "+64211234567",
        codeHash: "hash-1",
        expiresAt: new Date("2026-01-05T08:05:00.000Z"),
        attempts: 0,
        lastSentAt: new Date("2026-01-05T08:00:00.000Z"),
      });
      const results = await Promise.all([
        repo.consumeOtpChallenge("+64211234567", "hash-1"),
        repo.consumeOtpChallenge("+64211234567", "hash-1"),
      ]);
      expect(results.filter((r) => r)).toHaveLength(1);
      expect(results.filter((r) => !r)).toHaveLength(1);
      expect(await repo.getOtpChallenge("+64211234567")).toBeUndefined();
    });

    describe("Worker profile（getWorkerProfile / saveWorkerProfile）", () => {
      it("saveWorkerProfile 原样读回；没存过时返回 undefined", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        expect(await repo.getWorkerProfile(worker.id)).toBeUndefined();

        const profile: WorkerProfile = {
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving", "garden-rubbish"],
          equipment: ["car", "trailer"],
        };
        const saved = await repo.saveWorkerProfile(profile);
        expect(saved).toEqual(profile);
        expect(await repo.getWorkerProfile(worker.id)).toEqual(saved);

        // 别的 Worker 仍是 undefined。
        const other = await repo.createUser({
          phone: "+64211234568",
          role: "worker",
        });
        expect(await repo.getWorkerProfile(other.id)).toBeUndefined();
      });

      it("短信偏好三字段原样往返（含 dailySmsLimit: 0，0 是「不发」不是缺省）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const profile: WorkerProfile = {
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
          quietStart: "22:00",
          quietEnd: "07:00",
          dailySmsLimit: 0,
        };
        const saved = await repo.saveWorkerProfile(profile);
        expect(saved).toEqual(profile);
        expect(await repo.getWorkerProfile(worker.id)).toEqual(profile);
      });

      it("覆盖保存不带短信偏好字段时清空，读回没有这三个键", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
          quietStart: "22:00",
          quietEnd: "07:00",
          dailySmsLimit: 3,
        });
        const overwritten = await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Mount Eden",
          homeCity: "Auckland",
          radiusKm: 25,
          categoryIds: ["moving"],
          equipment: ["ute"],
        });
        // toEqual 分不出「键不存在」和「值为 undefined」，用键不存在断言。
        expect(Object.keys(overwritten)).not.toContain("quietStart");
        expect(Object.keys(overwritten)).not.toContain("quietEnd");
        expect(Object.keys(overwritten)).not.toContain("dailySmsLimit");
        const read = (await repo.getWorkerProfile(worker.id))!;
        expect(Object.keys(read)).not.toContain("quietStart");
        expect(Object.keys(read)).not.toContain("quietEnd");
        expect(Object.keys(read)).not.toContain("dailySmsLimit");
      });

      it("覆盖保存生效：radius、categoryIds、equipment 都换成新值", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Mount Eden",
          homeCity: "Auckland",
          radiusKm: 10,
          categoryIds: ["moving"],
          equipment: ["ute"],
        });
        const overwritten = await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Mount Wellington",
          homeCity: "Auckland",
          radiusKm: 25,
          categoryIds: ["moving", "cleaning"],
          equipment: ["van", "trailer"],
        });
        expect(await repo.getWorkerProfile(worker.id)).toEqual(overwritten);
        expect(overwritten.homeSuburb).toBe("Mount Wellington");
        expect(overwritten.radiusKm).toBe(25);
        expect(overwritten.categoryIds).toEqual(["moving", "cleaning"]);
        expect(overwritten.equipment).toEqual(["van", "trailer"]);
      });

      it("读回和保存返回的数组改了不影响已存数据（两侧都是副本）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const saved = await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
        });
        // 改 saveWorkerProfile 的返回值。
        saved.categoryIds.push("hacked");
        saved.equipment.push("ute");
        // 再改 getWorkerProfile 的返回值。
        const read = (await repo.getWorkerProfile(worker.id))!;
        read.categoryIds.length = 0;
        read.equipment.length = 0;

        const again = await repo.getWorkerProfile(worker.id);
        expect(again).toEqual({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
        });
      });

      it("spokenLanguages 带两种语言保存后原样读回", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const profile: WorkerProfile = {
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
          spokenLanguages: ["zh", "mi"],
        };
        const saved = await repo.saveWorkerProfile(profile);
        expect(saved).toEqual(profile);
        expect(await repo.getWorkerProfile(worker.id)).toEqual(profile);
      });

      it("spokenLanguages 保存空数组读回不带这个键（空数组与缺键等价）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const saved = await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
          spokenLanguages: [],
        });
        // toEqual 分不出「键不存在」和「值为 undefined」，用键不存在断言。
        expect(Object.keys(saved)).not.toContain("spokenLanguages");
        const read = (await repo.getWorkerProfile(worker.id))!;
        expect(Object.keys(read)).not.toContain("spokenLanguages");
      });

      it("整行覆盖保存不带 spokenLanguages 时清掉旧值，读回不带这个键", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["car"],
          spokenLanguages: ["zh", "mi"],
        });
        const overwritten = await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Mount Eden",
          homeCity: "Auckland",
          radiusKm: 25,
          categoryIds: ["moving"],
          equipment: ["ute"],
        });
        expect(Object.keys(overwritten)).not.toContain("spokenLanguages");
        const read = (await repo.getWorkerProfile(worker.id))!;
        expect(Object.keys(read)).not.toContain("spokenLanguages");
      });
    });

    describe("Worker 银行账户（getWorkerBankAccount / saveWorkerBankAccount / listWorkerBankAccounts）", () => {
      const ACCOUNT_NAME = "A Ngata";
      const ACCOUNT_NUMBER = "12-3456-7654367-000";
      const FIRST_AT = new Date("2026-12-14T08:00:00.000Z");
      const SECOND_AT = new Date("2026-12-15T09:30:00.000Z");

      async function newWorker(phone: string): Promise<string> {
        const worker = await repo.createUser({ phone, role: "worker" });
        return worker.id;
      }

      it("没存过时返回 undefined；保存后读回掩码、不含完整账号，updatedAt 是传入的时刻", async () => {
        const workerId = await newWorker("+64211234567");
        expect(await repo.getWorkerBankAccount(workerId)).toBeUndefined();

        const at = new Date(FIRST_AT);
        const saved = await repo.saveWorkerBankAccount(
          { userId: workerId, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
          at,
        );
        const expected = {
          userId: workerId,
          accountName: ACCOUNT_NAME,
          accountNumberMasked: maskNzBankAccount(ACCOUNT_NUMBER),
          updatedAt: FIRST_AT,
        };
        expect(saved).toBeDefined();
        // 普通读取不给完整账号（#1463）：save 返回值不许带 accountNumber 键。
        expect(Object.keys(saved)).not.toContain("accountNumber");
        expect(saved).toEqual(expected);
        const got = await repo.getWorkerBankAccount(workerId);
        expect(got).toBeDefined();
        // get 返回值同样不带 accountNumber 键。
        expect(Object.keys(got ?? {})).not.toContain("accountNumber");
        expect(got).toEqual(expected);

        // 读回的是副本（同 Worker Credential 的副本语义）：改调用方手里的
        // Date 或返回值的字段，不动已存数据。
        at.setUTCFullYear(2000);
        saved.accountNumberMasked = "00-0000-0000000-000";
        saved.updatedAt.setUTCFullYear(2000);
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(expected);
        // 读回的那份也是副本（验收补）：改 get 返回值同样不动已存数据。
        const read = await repo.getWorkerBankAccount(workerId);
        if (read === undefined) throw new Error("expected bank account");
        read.accountNumberMasked = "00-0000-0000000-000";
        read.updatedAt.setUTCFullYear(2000);
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(expected);

        // 别的 Worker 仍是 undefined。
        const other = await newWorker("+64211234568");
        expect(await repo.getWorkerBankAccount(other)).toBeUndefined();
      });

      it("覆盖写：同一 Worker 再存一次换掉户名和账号，updatedAt 更新成新传入的时刻", async () => {
        const workerId = await newWorker("+64211234567");
        await repo.saveWorkerBankAccount(
          { userId: workerId, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
          FIRST_AT,
        );

        const saved = await repo.saveWorkerBankAccount(
          {
            userId: workerId,
            accountName: "Mere Smith",
            accountNumber: "03-0502-0123456-031",
          },
          SECOND_AT,
        );
        expect(saved).toEqual({
          userId: workerId,
          accountName: "Mere Smith",
          accountNumberMasked: maskNzBankAccount("03-0502-0123456-031"),
          updatedAt: SECOND_AT,
        });
        // 读回只有新值：旧户名、旧账号、旧时刻都不留。
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(saved);
        const listed = await repo.listWorkerBankAccounts();
        expect(listed).toHaveLength(1);
        expect(listed[0]).toEqual(saved);
      });

      it("listWorkerBankAccounts 一次返回全部已存账户；没存过的 Worker 不在其中", async () => {
        const worker1 = await newWorker("+64211234567");
        const worker2 = await newWorker("+64211234568");
        await newWorker("+64211234569");
        // 一个都没存时是空数组。
        expect(await repo.listWorkerBankAccounts()).toEqual([]);

        const first = await repo.saveWorkerBankAccount(
          { userId: worker1, accountName: "A Ngata", accountNumber: "12-3456-7654367-000" },
          FIRST_AT,
        );
        const second = await repo.saveWorkerBankAccount(
          { userId: worker2, accountName: "Mere Smith", accountNumber: "03-0502-0123456-031" },
          SECOND_AT,
        );

        const listed = await repo.listWorkerBankAccounts();
        // 一次返回全部（2 个账户都在），没存过账户的 Worker 不在其中。
        expect(listed).toHaveLength(2);
        // 普通读取不给完整账号（#1463）：list 的每个元素都不带 accountNumber 键。
        expect(listed[0]).toBeDefined();
        expect(Object.keys(listed[0]!)).not.toContain("accountNumber");
        expect(listed[1]).toBeDefined();
        expect(Object.keys(listed[1]!)).not.toContain("accountNumber");
        // 顺序契约上不做保证，按 userId 比对。
        const byUser = new Map(listed.map((a) => [a.userId, a]));
        expect(byUser.get(worker1)).toEqual(first);
        expect(byUser.get(worker2)).toEqual(second);

        // 读回的是副本：改它（含 Date）不影响已存数据（同 listWorkerProfiles）。
        const read = byUser.get(worker1)!;
        read.accountName = "Changed";
        read.accountNumberMasked = "00-0000-0000000-000";
        read.updatedAt.setUTCFullYear(2000);
        expect(await repo.listWorkerBankAccounts()).toEqual(expect.arrayContaining([first, second]));
      });

      it("Worker 不存在时抛错：错误信息只带 userId，不带账号和户名，不挂 cause，也没有写入", async () => {
        const existing = await newWorker("+64211234567");
        const missing = "no-such-worker";
        const secrets = [ACCOUNT_NUMBER, ACCOUNT_NAME];

        const caught = await repo
          .saveWorkerBankAccount(
            { userId: missing, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
            FIRST_AT,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(Error);
        const error = caught as Error;
        // 只带 userId 的 not found，不挂原错误：PG 的 DrizzleQueryError 的
        // message / stack / cause 带查询参数（完整账号、户名）。
        expect(error.message).toBe(`saveWorkerBankAccount: user ${missing} not found`);
        expect(error.cause).toBeUndefined();
        for (const text of [String(error), error.message, error.stack ?? ""]) {
          for (const secret of secrets) {
            expect(text).not.toContain(secret);
          }
        }

        // not found 时不产生副作用：没有写入任何账户，已有账户不变。
        expect(await repo.listWorkerBankAccounts()).toEqual([]);
        const kept = await repo.saveWorkerBankAccount(
          { userId: existing, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
          FIRST_AT,
        );
        const after = await repo.saveWorkerBankAccount(
          { userId: "another-missing-worker", accountName: "Mere Smith", accountNumber: "03-0502-0123456-031" },
          SECOND_AT,
        ).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(after).toBeInstanceOf(Error);
        expect(await repo.getWorkerBankAccount(existing)).toEqual(kept);
        expect(await repo.listWorkerBankAccounts()).toEqual([kept]);
      });

      it("与 WorkerProfile 独立：没填资料可存，覆盖写资料不影响银行账户，覆盖写银行账户也不影响资料", async () => {
        const workerId = await newWorker("+64211234567");
        const saved = await repo.saveWorkerBankAccount(
          { userId: workerId, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
          FIRST_AT,
        );
        // 没填 WorkerProfile 时可以正常保存和读回。
        expect(await repo.getWorkerProfile(workerId)).toBeUndefined();
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(saved);

        // 覆盖写 WorkerProfile 不影响银行账户。
        const profile: WorkerProfile = {
          userId: workerId,
          homeSuburb: "Ponsonby",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["delivery"],
          equipment: [],
        };
        await repo.saveWorkerProfile(profile);
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(saved);

        // 覆盖写银行账户不影响 WorkerProfile。
        const updated = await repo.saveWorkerBankAccount(
          { userId: workerId, accountName: "Mere Smith", accountNumber: "03-0502-0123456-031" },
          SECOND_AT,
        );
        expect(await repo.getWorkerBankAccount(workerId)).toEqual(updated);
        expect(await repo.getWorkerProfile(workerId)).toEqual(profile);
      });

      it("非法形状的 userId（含 NUL / 斜杠 / 空串）：get 返回 undefined，save 抛错且不带账号、户名或原非法串", async () => {
        for (const badId of ["", "bad\0id", "../worker-1", "worker\nid"]) {
          expect(await repo.getWorkerBankAccount(badId)).toBeUndefined();
          const caught = await repo
            .saveWorkerBankAccount(
              { userId: badId, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
              FIRST_AT,
            )
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          expect(caught).toBeInstanceOf(Error);
          const error = caught as Error;
          expect(error.message).toBe("saveWorkerBankAccount: user not found");
          expect(error.cause).toBeUndefined();
          for (const text of [String(error), error.message, error.stack ?? ""]) {
            expect(text).not.toContain(ACCOUNT_NUMBER);
            expect(text).not.toContain(ACCOUNT_NAME);
            if (badId !== "") {
              expect(text).not.toContain(badId);
            }
          }
        }
        expect(await repo.listWorkerBankAccounts()).toEqual([]);
      });

      it("账号不是规范化账号时保存被拒（写入前加密，加密只收规范值）：抛固定文案、不带账号和户名，也没有写入", async () => {
        const workerId = await newWorker("+64211234567");
        const unnormalized = "03-1587-0098765-00";
        const caught = await repo
          .saveWorkerBankAccount(
            { userId: workerId, accountName: ACCOUNT_NAME, accountNumber: unnormalized },
            FIRST_AT,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(Error);
        const error = caught as Error;
        expect(error.message).toBe("银行账号加密失败：明文不是规范化的新西兰银行账号");
        expect(error.cause).toBeUndefined();
        for (const text of [String(error), error.message, error.stack ?? ""]) {
          expect(text).not.toContain(unnormalized);
          expect(text).not.toContain(ACCOUNT_NAME);
        }
        // 被拒时不留半截数据：明文列也没有写。
        expect(await repo.getWorkerBankAccount(workerId)).toBeUndefined();
        expect(await repo.listWorkerBankAccounts()).toEqual([]);
      });

      it("Worker 不存在且账号也不规范时抛错：两个实现报错不同（PG 报加密错误、InMemory 报 user not found），只断言共有行为——抛错、不带账号和户名、没有写入", async () => {
        // userId 用能通过 isPlausibleUserId 的不存在值，账号用不规范值：
        // PG 先加密（报加密错误），InMemory 先查 users（报 user not
        // found），两种失败都会走到。契约写不出两种结果，只断言两者共有的
        // 部分；报错差异写在端口注释（#1646）。
        const existing = await newWorker("+64211234567");
        const missing = "no-such-worker";
        const unnormalized = "03-1587-0098765-00";
        const secrets = [unnormalized, ACCOUNT_NAME];

        const caught = await repo
          .saveWorkerBankAccount(
            { userId: missing, accountName: ACCOUNT_NAME, accountNumber: unnormalized },
            FIRST_AT,
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(Error);
        // 不比对 message、不断言 cause：两个实现的文案本来就不同。
        const error = caught as Error;
        for (const text of [String(error), error.message, error.stack ?? ""]) {
          for (const secret of secrets) {
            expect(text).not.toContain(secret);
          }
        }

        // 抛错时不产生副作用：没有写入任何账户，已有账户不变。
        expect(await repo.listWorkerBankAccounts()).toEqual([]);
        const kept = await repo.saveWorkerBankAccount(
          { userId: existing, accountName: ACCOUNT_NAME, accountNumber: ACCOUNT_NUMBER },
          FIRST_AT,
        );
        expect(await repo.getWorkerBankAccount(existing)).toEqual(kept);
        expect(await repo.listWorkerBankAccounts()).toEqual([kept]);
      });

      it("listWorkerBankAccountsForPayout 拿回完整账号（解密后的，不是掩码或密文）；没存过时返回空数组", async () => {
        // 一个都没存时是空数组。
        expect(await repo.listWorkerBankAccountsForPayout()).toEqual([]);

        const worker1 = await newWorker("+64211234567");
        const worker2 = await newWorker("+64211234568");
        await newWorker("+64211234569");
        // 期望值按字段写出来，不拿 save 的返回值比（万一仓库把同一个对象
        // 交了两手，比了也白比）。
        const expectedFirst = {
          userId: worker1,
          accountName: "A Ngata",
          accountNumber: "12-3456-7654367-000",
          updatedAt: FIRST_AT,
        };
        const expectedSecond = {
          userId: worker2,
          accountName: "Mere Smith",
          accountNumber: "03-0502-0123456-031",
          updatedAt: SECOND_AT,
        };
        const firstSave = await repo.saveWorkerBankAccount(
          { userId: worker1, accountName: "A Ngata", accountNumber: "12-3456-7654367-000" },
          FIRST_AT,
        );
        const secondSave = await repo.saveWorkerBankAccount(
          { userId: worker2, accountName: "Mere Smith", accountNumber: "03-0502-0123456-031" },
          SECOND_AT,
        );
        expect(firstSave).toEqual({
          userId: worker1,
          accountName: "A Ngata",
          accountNumberMasked: maskNzBankAccount("12-3456-7654367-000"),
          updatedAt: FIRST_AT,
        });
        expect(secondSave).toEqual({
          userId: worker2,
          accountName: "Mere Smith",
          accountNumberMasked: maskNzBankAccount("03-0502-0123456-031"),
          updatedAt: SECOND_AT,
        });

        // 拿回的是完整账号：四个字段逐一相等（toEqual 不许多带密文、掩码），
        // 没存过账户的 Worker 不在其中。
        const listed = await repo.listWorkerBankAccountsForPayout();
        expect(listed).toHaveLength(2);
        const byUser = new Map(listed.map((a) => [a.userId, a]));
        expect(byUser.get(worker1)).toEqual(expectedFirst);
        expect(byUser.get(worker2)).toEqual(expectedSecond);

        // 覆盖写后跟着变：读到的是最新一次保存的账号。
        await repo.saveWorkerBankAccount(
          { userId: worker1, accountName: "Mere Smith", accountNumber: "03-0502-0123456-031" },
          SECOND_AT,
        );
        const expectedUpdated = {
          userId: worker1,
          accountName: "Mere Smith",
          accountNumber: "03-0502-0123456-031",
          updatedAt: SECOND_AT,
        };

        // 读回的是副本：改调用方手里的返回值不动已存数据（同 get / list）。
        const read = (await repo.listWorkerBankAccountsForPayout()).find(
          (a) => a.userId === worker1,
        );
        if (read === undefined) throw new Error("expected bank account");
        read.accountNumber = "00-0000-0000000-000";
        read.updatedAt.setUTCFullYear(2000);

        const afterByUser = new Map(
          (await repo.listWorkerBankAccountsForPayout()).map((a) => [a.userId, a]),
        );
        expect(afterByUser.get(worker1)).toEqual(expectedUpdated);
        expect(afterByUser.get(worker2)).toEqual(expectedSecond);
      });
    });

    describe("Auto-Grab Rule（getAutoGrabRule / saveAutoGrabRule）", () => {
      /** 建一个 Worker：auto_grab_rules 的外键要先有 users 行。 */
      async function newWorker(phone: string): Promise<string> {
        const worker = await repo.createUser({ phone, role: "worker" });
        return worker.id;
      }

      /** 一条 maxDistance 规则：maxDistanceKm 键的存在与消失都有得断言。 */
      function maxDistanceRule(workerId: string): AutoGrabRule {
        return {
          workerId,
          categoryIds: ["moving", "delivery"],
          areaMode: "maxDistance",
          maxDistanceKm: 25,
          minPriceCents: 5000,
          days: [1, 2, 3, 4, 5],
          startTime: "08:00",
          endTime: "18:00",
          dailyCap: 3,
          minIntervalMinutes: 60,
          enabled: true,
          slotMode: "custom",
        };
      }

      /** 一条 serviceArea 规则：没有 maxDistanceKm 键。 */
      function serviceAreaRule(workerId: string): AutoGrabRule {
        return {
          workerId,
          categoryIds: ["cleaning"],
          areaMode: "serviceArea",
          minPriceCents: 8000,
          days: [0, 6],
          startTime: "09:30",
          endTime: "12:00",
          dailyCap: 1,
          minIntervalMinutes: 30,
          enabled: false,
          slotMode: "custom",
        };
      }

      it("没存过时返回 undefined；首存后原样读回，存入与读出的都是副本（含数组字段）", async () => {
        const workerId = await newWorker("+64211234567");
        expect(await repo.getAutoGrabRule(workerId)).toBeUndefined();

        // 存入的是副本：保存后改调用方手里的入参（含数组）不动已存数据。
        const rule = maxDistanceRule(workerId);
        await repo.saveAutoGrabRule(rule);
        rule.categoryIds.push("hacked");
        rule.days.length = 0;
        rule.maxDistanceKm = 999;
        rule.enabled = false;
        expect(await repo.getAutoGrabRule(workerId)).toEqual(maxDistanceRule(workerId));

        // 读出的也是副本：改返回值（含数组与 Date 之外的字段）同样不动已存数据。
        const read = (await repo.getAutoGrabRule(workerId))!;
        read.categoryIds.push("hacked");
        read.days.length = 0;
        read.minPriceCents = 1;
        expect(await repo.getAutoGrabRule(workerId)).toEqual(maxDistanceRule(workerId));
      });

      it("覆盖写：同一 Worker 再存是覆盖、不新增行，serviceArea 时 maxDistanceKm 键被清掉、再存回来键也在", async () => {
        const workerId = await newWorker("+64211234567");
        await repo.saveAutoGrabRule(maxDistanceRule(workerId));

        // 覆盖成 serviceArea：读回只有新值，maxDistanceKm 键不留（toEqual
        // 不忽略多余键）；按 workerId 直查也只有这一条（不新增行）。
        const updated = serviceAreaRule(workerId);
        await repo.saveAutoGrabRule(updated);
        expect(await repo.getAutoGrabRule(workerId)).toEqual(updated);

        // 再覆盖回 maxDistance：键跟着回来，值是最新一次保存的。
        const backToMaxDistance = maxDistanceRule(workerId);
        await repo.saveAutoGrabRule(backToMaxDistance);
        expect(await repo.getAutoGrabRule(workerId)).toEqual(backToMaxDistance);
      });

      it("两个 Worker 互不影响：各自规则独立存取，没存过的第三个 Worker 读出 undefined", async () => {
        const worker1 = await newWorker("+64211234567");
        const worker2 = await newWorker("+64211234568");
        const worker3 = await newWorker("+64211234569");
        const rule1 = maxDistanceRule(worker1);
        const rule2 = serviceAreaRule(worker2);
        await repo.saveAutoGrabRule(rule1);
        await repo.saveAutoGrabRule(rule2);
        expect(await repo.getAutoGrabRule(worker1)).toEqual(rule1);
        expect(await repo.getAutoGrabRule(worker2)).toEqual(rule2);
        expect(await repo.getAutoGrabRule(worker3)).toBeUndefined();

        // 覆盖 worker1 的规则不动 worker2 的，worker3 仍是 undefined。
        const updated1 = serviceAreaRule(worker1);
        await repo.saveAutoGrabRule(updated1);
        expect(await repo.getAutoGrabRule(worker1)).toEqual(updated1);
        expect(await repo.getAutoGrabRule(worker2)).toEqual(rule2);
        expect(await repo.getAutoGrabRule(worker3)).toBeUndefined();
      });

      it("userId 形状非法：get 返回 undefined；save 抛错且错误信息不带原非法串，也没有写入", async () => {
        const existing = await newWorker("+64211234567");
        for (const badId of ["", "bad\0id", "../worker-1", "worker\nid"]) {
          expect(await repo.getAutoGrabRule(badId)).toBeUndefined();
          const caught = await repo
            .saveAutoGrabRule(maxDistanceRule(badId))
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          expect(caught).toBeInstanceOf(Error);
          const error = caught as Error;
          expect(error.message).toBe("saveAutoGrabRule: user not found");
          expect(error.cause).toBeUndefined();
          for (const text of [String(error), error.message, error.stack ?? ""]) {
            if (badId !== "") {
              expect(text).not.toContain(badId);
            }
          }
        }
        // 被拒时没有副作用：已有 Worker 没被写出任何规则。
        expect(await repo.getAutoGrabRule(existing)).toBeUndefined();
      });

      it("Worker 不存在时保存抛错：错误信息只带 userId、不挂 cause，也没有写入", async () => {
        const existing = await newWorker("+64211234567");
        const missing = "no-such-worker";

        const caught = await repo
          .saveAutoGrabRule(maxDistanceRule(missing))
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(Error);
        const error = caught as Error;
        // 只带 userId，不挂原错误作 cause：PG 的 DrizzleQueryError 的
        // message / stack 带查询参数（同 saveWorkerBankAccount 的红线）。
        expect(error.message).toBe(`saveAutoGrabRule: user ${missing} not found`);
        expect(error.cause).toBeUndefined();

        // 抛错时没有副作用：已有 Worker 仍没有规则，missing 也没有被写出。
        expect(await repo.getAutoGrabRule(existing)).toBeUndefined();
        expect(await repo.getAutoGrabRule(missing)).toBeUndefined();
      });

      // #3110：slotMode 是可选输入——不传新建写 custom、覆盖保留原值
      // （表单 action 整对象保存不带这个字段，无条件写会把 availability
      // 冲回 custom）；读回总是带值（存量行读回 custom）。
      it("slotMode：不传保存新建写 custom；存 availability 原样读回；已存 availability 后不传覆盖，仍是 availability", async () => {
        const worker1 = await newWorker("+64211234567");
        const worker2 = await newWorker("+64211234568");

        // 不传 slotMode：新建写 custom。
        const { slotMode: _omittedNew, ...withoutMode } = maxDistanceRule(worker1);
        await repo.saveAutoGrabRule(withoutMode);
        expect(await repo.getAutoGrabRule(worker1)).toEqual({
          ...maxDistanceRule(worker1),
          slotMode: "custom",
        });

        // 存 availability：原样读回。
        const availabilityRule = {
          ...serviceAreaRule(worker2),
          slotMode: "availability" as const,
        };
        await repo.saveAutoGrabRule(availabilityRule);
        expect(await repo.getAutoGrabRule(worker2)).toEqual(availabilityRule);

        // 已存 availability 后不传 slotMode 覆盖保存：字段跟着新值走，
        // slotMode 保留 availability、不被冲回 custom。
        const { slotMode: _omittedOverwrite, ...overwriteWithoutMode } =
          serviceAreaRule(worker2);
        await repo.saveAutoGrabRule(overwriteWithoutMode);
        expect(await repo.getAutoGrabRule(worker2)).toEqual({
          ...serviceAreaRule(worker2),
          slotMode: "availability",
        });

        // 传了 availability 之后再显式存 custom：按传入值走（可切回）。
        await repo.saveAutoGrabRule(serviceAreaRule(worker2));
        expect(await repo.getAutoGrabRule(worker2)).toEqual(
          serviceAreaRule(worker2),
        );
      });

      // #1953：调度规则每轮一次 listEnabledAutoGrabRules，不逐 Worker 查。
      it("listEnabledAutoGrabRules 只返回 enabled = true 的规则；停用的和没存过规则的不在其中", async () => {
        // 没存过任何规则时空数组。
        expect(await repo.listEnabledAutoGrabRules()).toEqual([]);

        const enabledWorker = await newWorker("+64211234567");
        const disabledWorker = await newWorker("+64211234568");
        const enabled = { ...maxDistanceRule(enabledWorker), enabled: true };
        const disabled = { ...serviceAreaRule(disabledWorker), enabled: false };
        await repo.saveAutoGrabRule(enabled);
        await repo.saveAutoGrabRule(disabled);

        // 启用的列出、停用的不列出；读回的是副本（改返回值不动已存数据）。
        const listed = await repo.listEnabledAutoGrabRules();
        expect(listed).toEqual([enabled]);
        listed[0]?.categoryIds.push("hacked");
        expect(await repo.getAutoGrabRule(enabledWorker)).toEqual(enabled);

        // 同一 Worker 存成停用后不再列出（覆盖写语义同一份）。
        await repo.saveAutoGrabRule({ ...enabled, enabled: false });
        expect(await repo.listEnabledAutoGrabRules()).toEqual([]);
      });

      // #1955：「暂停已通知」标记。存储层只保证「同一次下跌只通知一次」
      // 的去重语义；用标记发通知的是 #1114 的暂停子票。
      describe("暂停已通知标记（markAutoGrabPauseNotified / clearAutoGrabPauseNotified）", () => {
        it("没有规则时 mark 得 false；首存规则后首次 mark 得 true、再次 mark 得 false（同一次下跌只通知一次）", async () => {
          const workerId = await newWorker("+64211234567");
          const at = new Date("2026-12-17T05:00:00.000Z");
          expect(await repo.markAutoGrabPauseNotified(workerId, at)).toBe(
            false,
          );

          await repo.saveAutoGrabRule(maxDistanceRule(workerId));
          expect(await repo.markAutoGrabPauseNotified(workerId, at)).toBe(true);
          expect(await repo.markAutoGrabPauseNotified(workerId, at)).toBe(
            false,
          );

          // 其他 Worker 的规则不受影响：没规则的第二个 Worker 仍是 false。
          const other = await newWorker("+64211234568");
          expect(await repo.markAutoGrabPauseNotified(other, at)).toBe(false);
        });

        it("clear 之后 mark 再得 true（Worker 恢复资格后，下次再跌时能再通知）；标记为空的 clear 也是幂等的", async () => {
          const workerId = await newWorker("+64211234567");
          await repo.saveAutoGrabRule(maxDistanceRule(workerId));
          expect(
            await repo.markAutoGrabPauseNotified(
              workerId,
              new Date("2026-12-17T05:00:00.000Z"),
            ),
          ).toBe(true);

          // 规则还在（clear 只清标记）；再 mark 重新放行。
          await repo.clearAutoGrabPauseNotified(workerId);
          expect(await repo.getAutoGrabRule(workerId)).toEqual(
            maxDistanceRule(workerId),
          );
          expect(
            await repo.markAutoGrabPauseNotified(
              workerId,
              new Date("2026-12-17T06:00:00.000Z"),
            ),
          ).toBe(true);

          // 没写过标记的 Worker 上 clear 不报错、也没有副作用。
          const other = await newWorker("+64211234568");
          await repo.clearAutoGrabPauseNotified(other);
          await repo.saveAutoGrabRule(maxDistanceRule(other));
          expect(await repo.markAutoGrabPauseNotified(other, new Date())).toBe(
            true,
          );
        });

        it("mark 之后再 saveAutoGrabRule 覆盖保存，标记不被清掉：再 mark 仍得 false", async () => {
          const workerId = await newWorker("+64211234567");
          await repo.saveAutoGrabRule(maxDistanceRule(workerId));
          expect(await repo.markAutoGrabPauseNotified(workerId, new Date())).toBe(
            true,
          );

          // 覆盖保存（字段有变化）不动标记：同一次下跌里 Worker 改规则
          // 也不会被再通知一次。
          await repo.saveAutoGrabRule({
            ...maxDistanceRule(workerId),
            minPriceCents: 6000,
          });
          expect(await repo.markAutoGrabPauseNotified(workerId, new Date())).toBe(
            false,
          );
        });

        it("workerId 形状非法：mark 得 false、clear 直接返回，都没有副作用", async () => {
          const workerId = await newWorker("+64211234567");
          await repo.saveAutoGrabRule(maxDistanceRule(workerId));
          const at = new Date("2026-12-17T05:00:00.000Z");
          for (const badId of ["", "bad\0id", "../worker-1", "worker\nid"]) {
            expect(await repo.markAutoGrabPauseNotified(badId, at)).toBe(false);
            await repo.clearAutoGrabPauseNotified(badId);
          }
          // 非法调用没碰已存的标记：合法 Worker 首次 mark 仍得 true。
          expect(await repo.markAutoGrabPauseNotified(workerId, at)).toBe(true);
        });
      });
    });

    // #3110：可工作时间的存储（判定在 worker-availability.ts，#3113 接
    // 匹配、#3111 / #3112 接表单）。
    describe("Worker 可工作时间（getWorkerAvailability / saveWorkerAvailability / listWorkerAvailabilities）", () => {
      /** 建一个 Worker：worker_availability 的外键要先有 users 行。 */
      async function newWorker(phone: string): Promise<string> {
        const worker = await repo.createUser({ phone, role: "worker" });
        return worker.id;
      }

      /** 一份带两个时段与两个不可用日期的可工作时间。 */
      function availabilityFor(workerId: string): WorkerAvailability {
        return {
          workerId,
          weekly: [
            { day: 1, start: "08:00", end: "12:00" },
            { day: 6, start: "09:00", end: "17:00" },
          ],
          unavailableDates: ["2027-01-04", "2027-12-25"],
        };
      }

      it("没存过返回 undefined；形状非法的 workerId 同样按不存在处理", async () => {
        const workerId = await newWorker("+64211234567");
        expect(await repo.getWorkerAvailability(workerId)).toBeUndefined();
        for (const badId of ["", "bad\0id", "../worker-1", "worker\nid"]) {
          expect(await repo.getWorkerAvailability(badId)).toBeUndefined();
        }
      });

      it("首存后原样读回，存入与读出的都是副本（weekly 每项与 unavailableDates 都不共享引用）", async () => {
        const workerId = await newWorker("+64211234567");
        const availability = availabilityFor(workerId);
        await repo.saveWorkerAvailability(availability);

        // 存入的是副本：保存后改调用方手里的入参（含嵌套对象与数组）不动已存数据。
        availability.weekly[0]!.start = "23:59";
        availability.weekly.pop();
        availability.unavailableDates.length = 0;
        expect(await repo.getWorkerAvailability(workerId)).toEqual(
          availabilityFor(workerId),
        );

        // 读出的也是副本：改返回值同样不动已存数据。
        const read = (await repo.getWorkerAvailability(workerId))!;
        read.weekly[1]!.end = "00:00";
        read.unavailableDates.push("hacked");
        expect(await repo.getWorkerAvailability(workerId)).toEqual(
          availabilityFor(workerId),
        );
      });

      it("覆盖保存：读到新值且旧时段不残留，同一 Worker 再存不新增行", async () => {
        const workerId = await newWorker("+64211234567");
        await repo.saveWorkerAvailability(availabilityFor(workerId));

        // 覆盖成一条时段、一个不可用日期：旧值一个不留（toEqual 不忽略多余键）。
        const updated: WorkerAvailability = {
          workerId,
          weekly: [{ day: 2, start: "13:00", end: "18:00" }],
          unavailableDates: ["2027-06-07"],
        };
        await repo.saveWorkerAvailability(updated);
        expect(await repo.getWorkerAvailability(workerId)).toEqual(updated);
        expect(await repo.listWorkerAvailabilities()).toEqual([updated]);
      });

      it("listWorkerAvailabilities 一次返回所有已存的工人；没存的工人不在其中", async () => {
        expect(await repo.listWorkerAvailabilities()).toEqual([]);

        const worker1 = await newWorker("+64211234567");
        const worker2 = await newWorker("+64211234568");
        const worker3 = await newWorker("+64211234569");
        const availability1 = availabilityFor(worker1);
        const availability2: WorkerAvailability = {
          workerId: worker2,
          weekly: [],
          unavailableDates: [],
        };
        await repo.saveWorkerAvailability(availability1);
        await repo.saveWorkerAvailability(availability2);

        // 顺序契约上不做保证：按 workerId 建索引比对（同 listWorkerBankAccounts）。
        const listed = new Map(
          (await repo.listWorkerAvailabilities()).map((a) => [a.workerId, a]),
        );
        expect(listed.get(worker1)).toEqual(availability1);
        expect(listed.get(worker2)).toEqual(availability2);
        expect(listed.has(worker3)).toBe(false);

        // 覆盖 worker1 的不动 worker2 的，没存的 worker3 不出现。
        const updated1: WorkerAvailability = {
          workerId: worker1,
          weekly: [{ day: 0, start: "06:00", end: "07:00" }],
          unavailableDates: [],
        };
        await repo.saveWorkerAvailability(updated1);
        const after = new Map(
          (await repo.listWorkerAvailabilities()).map((a) => [a.workerId, a]),
        );
        expect(after.size).toBe(2);
        expect(after.get(worker1)).toEqual(updated1);
        expect(after.get(worker2)).toEqual(availability2);
      });

      it("user 不存在时保存抛错：错误信息只带 userId、不挂 cause，listWorkerAvailabilities 仍为空", async () => {
        const existing = await newWorker("+64211234567");
        const missing = "no-such-worker";

        const caught = await repo
          .saveWorkerAvailability(availabilityFor(missing))
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(Error);
        const error = caught as Error;
        // 只带 userId，不挂原错误作 cause（同 saveAutoGrabRule 的红线）。
        expect(error.message).toBe(
          `saveWorkerAvailability: user ${missing} not found`,
        );
        expect(error.cause).toBeUndefined();

        // 抛错时没有副作用：existing 没被写出，missing 也没有行。
        expect(await repo.getWorkerAvailability(existing)).toBeUndefined();
        expect(await repo.listWorkerAvailabilities()).toEqual([]);
      });

      it("userId 形状非法：save 抛固定文案（错误信息不带原非法串）且没有写入", async () => {
        const existing = await newWorker("+64211234567");
        for (const badId of ["", "bad\0id", "../worker-1", "worker\nid"]) {
          const caught = await repo
            .saveWorkerAvailability(availabilityFor(badId))
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          expect(caught).toBeInstanceOf(Error);
          const error = caught as Error;
          expect(error.message).toBe("saveWorkerAvailability: user not found");
          expect(error.cause).toBeUndefined();
          for (const text of [String(error), error.message, error.stack ?? ""]) {
            if (badId !== "") {
              expect(text).not.toContain(badId);
            }
          }
        }
        // 被拒时没有副作用：已有 Worker 没被写出任何可工作时间。
        expect(await repo.getWorkerAvailability(existing)).toBeUndefined();
      });
    });

    describe("新 Job 推送记录（listWorkerProfiles / claimJobPush）", () => {
      /** 建一个有资料的 Worker；jobPushDeliveries 的两个 FK 都要先有行。 */
      async function workerWithProfile(phone: string): Promise<string> {
        const worker = await repo.createUser({ phone, role: "worker" });
        await repo.saveWorkerProfile({
          userId: worker.id,
          homeSuburb: "Ōtāhuhu",
          homeCity: "Auckland",
          radiusKm: 15,
          categoryIds: ["moving"],
          equipment: ["ute"],
        });
        return worker.id;
      }

      it("listWorkerProfiles 返回全部已存资料；没存过资料的 Worker 不在其中", async () => {
        const worker1 = await workerWithProfile("+64211234567");
        const worker2 = await workerWithProfile("+64211234568");
        const noProfile = await repo.createUser({
          phone: "+64211234569",
          role: "worker",
        });

        const listed = await repo.listWorkerProfiles();
        const userIds = listed.map((p) => p.userId);
        expect(userIds.sort()).toEqual([worker1, worker2].sort());
        expect(userIds).not.toContain(noProfile.id);
        // 读回的是副本：改它不影响已存数据（同 getWorkerProfile）。
        listed[0]!.categoryIds.length = 0;
        const again = await repo.listWorkerProfiles();
        expect(again.some((p) => p.categoryIds.length === 0)).toBe(false);
      });

      it("claimJobPush 首次 true；同一 (jobId, workerId) 再抢 false（换 dayKey 也不行）；另一 Worker 对同一 Job 各自 true", async () => {
        const worker1 = await workerWithProfile("+64211234567");
        const worker2 = await workerWithProfile("+64211234568");
        const job = await repo.saveJob(newJob(1));
        const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

        expect(
          await repo.claimJobPush({
            jobId: job.id,
            workerId: worker1,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
        // 换 dayKey / sentAt 也不放行：主键是 (job_id, worker_id)。
        expect(
          await repo.claimJobPush({
            jobId: job.id,
            workerId: worker1,
            dayKey: "2026-12-09",
            sentAt: new Date("2026-12-09T08:00:00.000Z"),
          }),
        ).toBe(false);
        expect(
          await repo.claimJobPush({
            jobId: job.id,
            workerId: worker2,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
      });

      it("dailyLimit 达上限：返回 false 且不写入（提高上限再抢同一对能证明没写）；不同 dayKey 不计入", async () => {
        const worker = await workerWithProfile("+64211234567");
        const job1 = await repo.saveJob(newJob(1));
        const job2 = await repo.saveJob(newJob(2));
        const job3 = await repo.saveJob(newJob(3));
        const job4 = await repo.saveJob(newJob(4));
        const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

        // 当天已有 2 条（上限 2）：第 3 条被拒。
        expect(
          await repo.claimJobPush({
            jobId: job1.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
        expect(
          await repo.claimJobPush({
            jobId: job2.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
        expect(
          await repo.claimJobPush({
            jobId: job3.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
            dailyLimit: 2,
          }),
        ).toBe(false);
        // 被拒的那次没有写入：提高上限再抢同一对 (job3, worker)，
        // 若刚才偷偷写了行，主键冲突会这里返回 false。
        expect(
          await repo.claimJobPush({
            jobId: job3.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
            dailyLimit: 3,
          }),
        ).toBe(true);
        // 不同 dayKey 的已有记录不计入：新的一天从 0 计数。
        expect(
          await repo.claimJobPush({
            jobId: job4.id,
            workerId: worker,
            dayKey: "2026-12-09",
            sentAt: SENT_AT,
            dailyLimit: 1,
          }),
        ).toBe(true);
      });

      it("dailyLimit 为 Infinity（Worker 没设上限的平台默认）：照常写入不限量，同一对 (jobId, workerId) 再抢仍返回 false", async () => {
        const worker = await workerWithProfile("+64211234567");
        const job1 = await repo.saveJob(newJob(1));
        const job2 = await repo.saveJob(newJob(2));
        const job3 = await repo.saveJob(newJob(3));
        const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

        // 同一天抢 3 个都放行：上限比较在 JS 里做（Infinity 恒不命中），
        // 不会作为 SQL 参数下传，PG 版照常加锁、计数。
        for (const job of [job1, job2, job3]) {
          expect(
            await repo.claimJobPush({
              jobId: job.id,
              workerId: worker,
              dayKey: "2026-12-08",
              sentAt: SENT_AT,
              dailyLimit: Number.POSITIVE_INFINITY,
            }),
          ).toBe(true);
        }
        // (job_id, worker_id) 主键去重不受 Infinity 影响。
        expect(
          await repo.claimJobPush({
            jobId: job1.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
            dailyLimit: Number.POSITIVE_INFINITY,
          }),
        ).toBe(false);
      });

      it("两个 claimJobPush（Promise.all）抢同一 (jobId, workerId)，只有一次成功", async () => {
        const worker = await workerWithProfile("+64211234567");
        const job = await repo.saveJob(newJob(1));
        const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

        const results = await Promise.all([
          repo.claimJobPush({
            jobId: job.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
          repo.claimJobPush({
            jobId: job.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ]);
        expect(results.filter((claimed) => claimed)).toHaveLength(1);
        expect(results.filter((claimed) => !claimed)).toHaveLength(1);
      });

      it("不带 dailyLimit 时不设上限：同一 Worker 一天内可多次（不同 Job）claim 成功", async () => {
        const worker = await workerWithProfile("+64211234567");
        const job1 = await repo.saveJob(newJob(1));
        const job2 = await repo.saveJob(newJob(2));
        const SENT_AT = new Date("2026-12-08T08:00:00.000Z");

        expect(
          await repo.claimJobPush({
            jobId: job1.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
        expect(
          await repo.claimJobPush({
            jobId: job2.id,
            workerId: worker,
            dayKey: "2026-12-08",
            sentAt: SENT_AT,
          }),
        ).toBe(true);
      });
    });

    describe("开放阶段（getOpenPhaseConfig / saveOpenPhaseConfig / saveJobOpenPhase / getJobOpenPhase / listJobOpenPhases / listActiveOpenJobPhases / setRequesterMark / getRequesterMark / listRequesterMarksForWorker / listRequesterMarks / removeRequesterMark）", () => {
      it("getOpenPhaseConfig 空库（迁移后）返回默认配置，等于 DEFAULT_OPEN_PHASE_CONFIG", async () => {
        expect(await repo.getOpenPhaseConfig()).toEqual({
          ...DEFAULT_OPEN_PHASE_CONFIG,
        });
      });

      it("saveOpenPhaseConfig 写入后读回一致", async () => {
        try {
          const updated = { favoriteMinutes: 45, priorityMinutes: 15 };
          await repo.saveOpenPhaseConfig(updated);
          expect(await repo.getOpenPhaseConfig()).toEqual(updated);
        } finally {
          // open_phase_config 是迁移写入的配置、不进 truncateAll（同
          // tier_rules）：改过要还原，否则污染后面的用例。
          await repo.saveOpenPhaseConfig({ ...DEFAULT_OPEN_PHASE_CONFIG });
        }
      });

      it("getAutoGrabConfig 空库（迁移后）返回默认配置，等于 DEFAULT_AUTO_GRAB_CONFIG", async () => {
        expect(await repo.getAutoGrabConfig()).toEqual({
          ...DEFAULT_AUTO_GRAB_CONFIG,
        });
      });

      it("saveAutoGrabConfig 写入后读回一致", async () => {
        try {
          const updated = {
            manualGrabMinutes: 5,
            dailyCap: 10,
            minIntervalMinutes: 30,
            minReliability: 80,
          };
          await repo.saveAutoGrabConfig(updated);
          expect(await repo.getAutoGrabConfig()).toEqual(updated);
        } finally {
          // auto_grab_config 是迁移写入的配置、不进 truncateAll（同
          // tier_rules）：改过要还原，否则污染后面的用例。
          await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG });
        }
      });

      it("saveAutoGrabConfig 保存第二次覆盖第一次（仍只有一行，读到第二次的值）", async () => {
        try {
          const first = {
            manualGrabMinutes: 3,
            dailyCap: 4,
            minIntervalMinutes: 45,
            minReliability: 70,
          };
          await repo.saveAutoGrabConfig(first);
          const second = {
            manualGrabMinutes: 1,
            dailyCap: 2,
            minIntervalMinutes: 90,
            minReliability: 50,
          };
          await repo.saveAutoGrabConfig(second);
          expect(await repo.getAutoGrabConfig()).toEqual(second);
        } finally {
          await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG });
        }
      });

      it("saveJobOpenPhase 覆盖保存：getJobOpenPhase 读写一致，没存过返回 undefined；读回的是副本", async () => {
        // job_open_phases.job_id 有外键：先建 Job。
        const job = await repo.saveJob(newJob(1));
        expect(await repo.getJobOpenPhase(job.id)).toBeUndefined();

        const first = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, first);
        expect(await repo.getJobOpenPhase(job.id)).toEqual(first);

        // 同一张 Job 覆盖保存，读回最新值。
        const second = {
          favoriteUntil: new Date("2026-12-12T08:30:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:40:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, second);
        expect(await repo.getJobOpenPhase(job.id)).toEqual(second);

        // 读回的是副本：改手里的 Date 不影响已存数据（同 getWorkerProfile）。
        const read = await repo.getJobOpenPhase(job.id);
        read!.favoriteUntil.setFullYear(2000);
        expect((await repo.getJobOpenPhase(job.id))?.favoriteUntil).toEqual(
          second.favoriteUntil,
        );
      });

      it("listJobOpenPhases 一次查出多张 Job：没存过的不在 Map 里、空数组返回空 Map、读回的是副本（#2077）", async () => {
        // job_open_phases.job_id 有外键：先建 Job；第三张不存阶段，
        // 验证它不进结果（#1101 的一次批量读给自动抢单规则用）。
        const job1 = await repo.saveJob(newJob(5));
        const job2 = await repo.saveJob(newJob(6));
        await repo.saveJob(newJob(7));
        const phase1 = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
          startsAt: new Date("2026-12-12T07:50:00.000Z"),
        };
        const phase2 = {
          favoriteUntil: new Date("2026-12-12T09:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T09:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job1.id, phase1);
        await repo.saveJobOpenPhase(job2.id, phase2);

        const phases = await repo.listJobOpenPhases([job1.id, job2.id]);
        expect(phases.size).toBe(2);
        expect(phases.get(job1.id)).toEqual(phase1);
        expect(phases.get(job2.id)).toEqual(phase2);

        // 没存过的 Job 不出现在 Map 里。
        const missing = await repo.saveJob(newJob(8));
        const partial = await repo.listJobOpenPhases([job1.id, missing.id]);
        expect(partial.size).toBe(1);
        expect(partial.has(job1.id)).toBe(true);
        expect(partial.has(missing.id)).toBe(false);

        // 空数组返回空 Map。
        expect(await repo.listJobOpenPhases([])).toEqual(new Map());

        // 读回的是副本：改手里的 Date 不影响再读（同 getJobOpenPhase）。
        phases.get(job1.id)!.favoriteUntil.setFullYear(2000);
        expect(
          (await repo.listJobOpenPhases([job1.id])).get(job1.id)
            ?.favoriteUntil,
        ).toEqual(phase1.favoriteUntil);
      });

      // 口径同 getJobTitles（#1409）：形状非法的 id（含 NUL，PG 会直接
      // 抛错）与重复的 id 按不存在处理，不抛错，不拖垮整轮自动抢单。
      it("listJobOpenPhases：形状非法的、重复的 id 不进结果也不抛错（#2077）", async () => {
        const job = await repo.saveJob(newJob(9));
        const phase = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, phase);
        const phases = await repo.listJobOpenPhases([
          "\u0000bad id",
          job.id,
          job.id,
        ]);
        expect(phases).toEqual(new Map([[job.id, phase]]));
        expect((await repo.listJobOpenPhases(["\u0000bad id"])).size).toBe(0);
      });

      // 仍生效的开放阶段（#3299）：判定口径与 openPhaseAccess 同一套含
      // 端点约定（app/core/open-phase-access.ts 头注释）——now ===
      // favoriteUntil 已进 Priority Window（阶段仍生效），now ===
      // priorityUntil 已公开（阶段不再生效，判定上等价于没有记录）。
      it("listActiveOpenJobPhases 只返回仍生效的 open Job：专属期与 Priority Window 中返回，已过（含 priorityUntil 边界）与非 open 不返回，值是副本（#3299）", async () => {
        const now = new Date("2026-12-12T09:00:00.000Z");
        const exclusive = await repo.saveJob(newJob(5)); // 专属期内
        const window = await repo.saveJob(newJob(6)); // Priority Window 内
        const expired = await repo.saveJob(newJob(7)); // 两个 until 都已过
        // 边界：now 恰好等于 priorityUntil，算已公开。
        const boundary = await repo.saveJob(newJob(10));
        // 阶段仍生效但 Job 不是 open：不返回。
        const notOpen = await repo.saveJob({
          ...newJob(11),
          status: "grabbed",
        });
        const exclusivePhase = {
          favoriteUntil: new Date("2026-12-12T09:30:00.000Z"),
          priorityUntil: new Date("2026-12-12T09:40:00.000Z"),
        };
        const windowPhase = {
          favoriteUntil: new Date("2026-12-12T08:58:00.000Z"),
          priorityUntil: new Date("2026-12-12T09:05:00.000Z"),
        };
        await repo.saveJobOpenPhase(exclusive.id, exclusivePhase);
        await repo.saveJobOpenPhase(window.id, windowPhase);
        await repo.saveJobOpenPhase(expired.id, {
          favoriteUntil: new Date("2026-12-12T08:50:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:55:00.000Z"),
        });
        await repo.saveJobOpenPhase(boundary.id, {
          favoriteUntil: new Date("2026-12-12T08:55:00.000Z"),
          priorityUntil: now,
        });
        await repo.saveJobOpenPhase(notOpen.id, exclusivePhase);

        const phases = await repo.listActiveOpenJobPhases(now);
        expect([...phases.keys()].sort()).toEqual(
          [exclusive.id, window.id].sort(),
        );
        expect(phases.get(window.id)).toEqual(windowPhase);

        // 值是副本：改手里的 Date 不影响再读（同 listJobOpenPhases）。
        phases.get(window.id)!.favoriteUntil.setFullYear(2000);
        expect(
          (await repo.listActiveOpenJobPhases(now)).get(window.id)
            ?.favoriteUntil,
        ).toEqual(windowPhase.favoriteUntil);

        // 拨到专属期边界：exclusive 已进 Priority Window，仍返回；其余
        // 三张此刻都已公开，不返回。
        const atFavoriteUntil = new Date("2026-12-12T09:30:00.000Z");
        const atBoundary = await repo.listActiveOpenJobPhases(atFavoriteUntil);
        expect(atBoundary.has(exclusive.id)).toBe(true);
        expect(atBoundary.has(window.id)).toBe(false);
        expect(atBoundary.has(expired.id)).toBe(false);
        expect(atBoundary.has(boundary.id)).toBe(false);

        // 没有任何阶段记录时返回空 Map。
        expect(
          (await repo.listActiveOpenJobPhases(new Date("2027-06-01T00:00:00.000Z"))).size,
        ).toBe(0);
      });

      it("saveJobOpenPhase 带 startsAt 保存后读回一致（Job 转 open 时刻，#2063）", async () => {
        const job = await repo.saveJob(newJob(2));
        const phase = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
          startsAt: new Date("2026-12-12T07:50:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, phase);
        expect(await repo.getJobOpenPhase(job.id)).toEqual(phase);
      });

      it("saveJobOpenPhase 不带 startsAt 保存后读出没有 startsAt 键（旧行为不变，PG 存 NULL）", async () => {
        const job = await repo.saveJob(newJob(3));
        await repo.saveJobOpenPhase(job.id, {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        });
        const read = await repo.getJobOpenPhase(job.id);
        expect(read).toEqual({
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        });
        // toEqual 不区分「缺键」和「键值为 undefined」，这里按存在性断言：
        // 实现多放了 startsAt: undefined 也要变红。
        expect(read).not.toHaveProperty("startsAt");
      });

      it("带过 startsAt 的行再用不带的 phase 覆盖保存后读出没有 startsAt 键（覆盖写清空）", async () => {
        const job = await repo.saveJob(newJob(4));
        await repo.saveJobOpenPhase(job.id, {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
          startsAt: new Date("2026-12-12T07:50:00.000Z"),
        });
        await repo.saveJobOpenPhase(job.id, {
          favoriteUntil: new Date("2026-12-12T09:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T09:10:00.000Z"),
        });
        const read = await repo.getJobOpenPhase(job.id);
        expect(read).toEqual({
          favoriteUntil: new Date("2026-12-12T09:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T09:10:00.000Z"),
        });
        expect(read).not.toHaveProperty("startsAt");
      });

      // 推送边界标记（#3151）：openPhasePushRule 一批推完后写，额度
      // 截断的边界下一轮按「标记为空」续推。
      it("markJobOpenPhasePushed 写入后能读回：只写给出的列，没给的列不动（#3151）", async () => {
        const job = await repo.saveJob(newJob(5));
        const phase = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, phase);

        const favoritePushedAt = new Date("2026-12-12T08:35:00.000Z");
        await repo.markJobOpenPhasePushed(
          job.id,
          { favoriteUntil: phase.favoriteUntil },
          favoritePushedAt,
        );
        const afterFavorite = await repo.getJobOpenPhase(job.id);
        expect(afterFavorite?.favoritePushedAt).toEqual(favoritePushedAt);
        // 没给 priorityUntil：这一列不动（Priority Window 还没推完）。
        expect(afterFavorite).not.toHaveProperty("priorityPushedAt");

        const priorityPushedAt = new Date("2026-12-12T08:45:00.000Z");
        await repo.markJobOpenPhasePushed(
          job.id,
          { priorityUntil: phase.priorityUntil },
          priorityPushedAt,
        );
        const afterBoth = await repo.getJobOpenPhase(job.id);
        expect(afterBoth?.favoritePushedAt).toEqual(favoritePushedAt);
        expect(afterBoth?.priorityPushedAt).toEqual(priorityPushedAt);
      });

      it("markJobOpenPhasePushed 边界值与库里不一致时不写（加价重开换新边界后不误标，#3151）", async () => {
        const job = await repo.saveJob(newJob(6));
        const phase = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, phase);

        // 传的边界值和库里对不上：整条 no-op，不写任何列。
        await repo.markJobOpenPhasePushed(
          job.id,
          { favoriteUntil: new Date("2026-12-12T07:00:00.000Z") },
          new Date("2026-12-12T08:35:00.000Z"),
        );
        const unchanged = await repo.getJobOpenPhase(job.id);
        expect(unchanged).not.toHaveProperty("favoritePushedAt");
        expect(unchanged).not.toHaveProperty("priorityPushedAt");

        // 加价重开把 favoriteUntil 覆盖成新边界后再按旧值标记：同样
        // 不写（新边界保持未推，照常推送）。
        const repriced = {
          favoriteUntil: new Date("2026-12-12T08:30:00.000Z"),
          priorityUntil: phase.priorityUntil,
        };
        await repo.saveJobOpenPhase(job.id, repriced);
        await repo.markJobOpenPhasePushed(
          job.id,
          { favoriteUntil: phase.favoriteUntil },
          new Date("2026-12-12T08:35:00.000Z"),
        );
        const after = await repo.getJobOpenPhase(job.id);
        expect(after?.favoriteUntil).toEqual(repriced.favoriteUntil);
        expect(after).not.toHaveProperty("favoritePushedAt");
      });

      it("saveJobOpenPhase 用不带 pushed 字段的 phase 覆盖保存后标记被清空（加价重开重推，#3151）", async () => {
        const job = await repo.saveJob(newJob(7));
        const phase = {
          favoriteUntil: new Date("2026-12-12T08:00:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:10:00.000Z"),
        };
        await repo.saveJobOpenPhase(job.id, phase);
        await repo.markJobOpenPhasePushed(
          job.id,
          { favoriteUntil: phase.favoriteUntil, priorityUntil: phase.priorityUntil },
          new Date("2026-12-12T08:45:00.000Z"),
        );
        expect(await repo.getJobOpenPhase(job.id)).toHaveProperty("favoritePushedAt");

        // 加价重开覆盖出新边界（不带 pushed 字段）：标记一并清空。
        await repo.saveJobOpenPhase(job.id, {
          favoriteUntil: new Date("2026-12-12T08:30:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:40:00.000Z"),
        });
        const read = await repo.getJobOpenPhase(job.id);
        expect(read).toEqual({
          favoriteUntil: new Date("2026-12-12T08:30:00.000Z"),
          priorityUntil: new Date("2026-12-12T08:40:00.000Z"),
        });
        expect(read).not.toHaveProperty("favoritePushedAt");
        expect(read).not.toHaveProperty("priorityPushedAt");
      });

      it("setRequesterMark 对同一 (ownerId, workerId) 只留一条（后写覆盖）；getRequesterMark / removeRequesterMark 一致", async () => {
        const owner = "requester-1";
        // requester_worker_marks.worker_id 有外键：先建 Worker 用户。
        const worker = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });

        expect(await repo.getRequesterMark(owner, worker.id)).toBeUndefined();
        await repo.setRequesterMark(owner, worker.id, "favorite");
        expect(await repo.getRequesterMark(owner, worker.id)).toBe("favorite");
        // 后写覆盖：同一对改标记，只留一条。
        await repo.setRequesterMark(owner, worker.id, "block");
        expect(await repo.getRequesterMark(owner, worker.id)).toBe("block");
        expect(await repo.listRequesterMarks(owner)).toHaveLength(1);

        await repo.removeRequesterMark(owner, worker.id);
        expect(await repo.getRequesterMark(owner, worker.id)).toBeUndefined();
        // 没有标记时删除是 no-op，不抛错。
        await expect(
          repo.removeRequesterMark(owner, worker.id),
        ).resolves.toBeUndefined();
      });

      // 标记人（#3662 拆 1，#3707）：工单页以企业名义写标记时带上标记
      // 人（#3708 接入口），存储层只负责存读。已有行 marked_by 为 NULL。
      it("setRequesterMark 带 markedBy：getRequesterMarkDetail 与 listRequesterMarks 都读回标记人；读回的是副本", async () => {
        const owner = "requester-1";
        // requester_worker_marks.worker_id 有外键：先建 Worker 用户。
        const worker = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });

        // 没标记过的一对：detail 返回 undefined。
        expect(
          await repo.getRequesterMarkDetail(owner, worker.id),
        ).toBeUndefined();

        await repo.setRequesterMark(owner, worker.id, "block", "operator-9");
        expect(await repo.getRequesterMarkDetail(owner, worker.id)).toEqual({
          ownerId: owner,
          workerId: worker.id,
          kind: "block",
          markedBy: "operator-9",
          createdAt: expect.any(Date),
        });
        const listed = await repo.listRequesterMarks(owner);
        expect(
          listed.find((mark) => mark.workerId === worker.id)?.markedBy,
        ).toBe("operator-9");

        // 读回的是副本：改手里的对象（含 Date）不影响已存数据。
        const detail = (await repo.getRequesterMarkDetail(owner, worker.id))!;
        const createdAt = detail.createdAt.getTime();
        detail.kind = "favorite";
        detail.markedBy = "someone-else";
        detail.createdAt.setFullYear(2000);
        const after = (await repo.getRequesterMarkDetail(owner, worker.id))!;
        expect(after.kind).toBe("block");
        expect(after.markedBy).toBe("operator-9");
        expect(after.createdAt.getTime()).toBe(createdAt);
      });

      it("同一 (ownerId, workerId) 再写：kind 与 markedBy 一起被覆盖", async () => {
        const owner = "requester-1";
        const worker = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });

        await repo.setRequesterMark(owner, worker.id, "favorite", "operator-1");
        await repo.setRequesterMark(owner, worker.id, "block", "operator-2");
        expect(await repo.getRequesterMarkDetail(owner, worker.id)).toEqual({
          ownerId: owner,
          workerId: worker.id,
          kind: "block",
          markedBy: "operator-2",
          createdAt: expect.any(Date),
        });
        // 整条替换：仍然只有一条标记。
        expect(await repo.listRequesterMarks(owner)).toHaveLength(1);
      });

      it("三参数写入：markedBy 读回 null，覆盖写清掉旧标记人", async () => {
        const owner = "requester-1";
        const worker = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });

        // 不传 markedBy（现有约 100 处调用）：读回 null，不是 undefined。
        await repo.setRequesterMark(owner, worker.id, "favorite");
        expect(await repo.getRequesterMarkDetail(owner, worker.id)).toEqual({
          ownerId: owner,
          workerId: worker.id,
          kind: "favorite",
          markedBy: null,
          createdAt: expect.any(Date),
        });

        // 带过标记人后再三参数写入：旧标记人被清掉（PG 的 onConflictDoUpdate
        // 漏写 markedBy 就不变红）。
        await repo.setRequesterMark(owner, worker.id, "block", "operator-1");
        await repo.setRequesterMark(owner, worker.id, "favorite");
        expect(
          (await repo.getRequesterMarkDetail(owner, worker.id))?.markedBy,
        ).toBeNull();
      });

      it("listRequesterMarks 只列该 owner 名下的标记；读回的副本改不动已存数据", async () => {
        const owner = "requester-1";
        const worker1 = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });
        const worker2 = await repo.createUser({
          phone: "+64211234571",
          role: "worker",
        });

        expect(await repo.listRequesterMarks(owner)).toEqual([]);
        // 按 workerId 降序写入：插入序和升序必然相反，没排序的实现一定
        // 变红（两个随机 UUID 若按创建顺序写入，有一半概率碰巧已是升序）。
        const marks: [string, "favorite" | "block"][] = [
          [worker1.id, "favorite"],
          [worker2.id, "block"],
        ];
        marks.sort((a, b) => (a[0] < b[0] ? 1 : -1));
        for (const [workerId, kind] of marks) {
          await repo.setRequesterMark(owner, workerId, kind);
        }
        // 另一个 owner 的标记不混进来。
        await repo.setRequesterMark("requester-2", worker1.id, "favorite");

        // 顺序契约：按 workerId 升序（期望值自己排——id 是随机 UUID，
        // 两条谁先谁后要按字典序算出来）。
        const listed = await repo.listRequesterMarks(owner);
        expect(listed).toHaveLength(2);
        expect(listed.map((mark) => mark.workerId)).toEqual(
          [worker1.id, worker2.id].sort(),
        );
        const byWorker = new Map(listed.map((mark) => [mark.workerId, mark]));
        expect(byWorker.get(worker1.id)).toMatchObject({
          ownerId: owner,
          kind: "favorite",
        });
        expect(byWorker.get(worker2.id)).toMatchObject({
          ownerId: owner,
          kind: "block",
        });
        // createdAt 读回是 Date（PG 侧 timestamptz 映射正确，不是字符串）。
        expect(byWorker.get(worker1.id)).toHaveProperty(
          "createdAt",
          expect.any(Date),
        );

        // 读回的是副本：改它（含 Date）不影响已存数据（同 getWorkerProfile）。
        const favorite = byWorker.get(worker1.id)!;
        favorite.kind = "block";
        favorite.createdAt.setFullYear(2000);
        expect(await repo.getRequesterMark(owner, worker1.id)).toBe("favorite");
        expect(
          (await repo.listRequesterMarks(owner)).some(
            (mark) => mark.createdAt.getFullYear() === 2000,
          ),
        ).toBe(false);
      });

      // 可抢列表整批取标记（#3355，#3299）：一条查询返回该 Worker 被各
      // owner 标的全部标记，查库次数不随 Requester 数增长。
      it("listRequesterMarksForWorker 返回该 Worker 收到的全部标记（ownerId→kind）；别的 Worker 的标记不出现；改标后取到新 kind", async () => {
        const owner1 = "requester-1";
        const owner2 = "requester-2";
        // requester_worker_marks.worker_id 有外键：先建 Worker 用户。
        const worker = await repo.createUser({
          phone: "+64211234570",
          role: "worker",
        });
        const otherWorker = await repo.createUser({
          phone: "+64211234571",
          role: "worker",
        });

        // 没有任何标记：空 Map。
        expect(await repo.listRequesterMarksForWorker(worker.id)).toEqual(
          new Map(),
        );

        await repo.setRequesterMark(owner1, worker.id, "favorite");
        await repo.setRequesterMark(owner2, worker.id, "block");
        // 另一个 Worker 的标记不混进来（按 workerId 过滤）。
        await repo.setRequesterMark(owner1, otherWorker.id, "block");

        expect(await repo.listRequesterMarksForWorker(worker.id)).toEqual(
          new Map([
            [owner1, "favorite"],
            [owner2, "block"],
          ]),
        );

        // 后写覆盖：改标后取到新 kind。
        await repo.setRequesterMark(owner1, worker.id, "block");
        expect(
          (await repo.listRequesterMarksForWorker(worker.id)).get(owner1),
        ).toBe("block");
      });

      // workerId 由路由 / 命令直接带进来（#325 同一口径）：形状非法的
      // id 按「没有标记」返回空 Map，不抛错。
      it.each(controlChars)(
        "非法形状的 workerId（$label）：listRequesterMarksForWorker 返回空 Map，不抛错",
        async ({ value }) => {
          await expect(
            repo.listRequesterMarksForWorker(value),
          ).resolves.toEqual(new Map());
        },
      );
    });

    describe("费率排期（listFeeRateSchedules / appendFeeRateSchedule）", () => {
      // fee_rate_schedules 是迁移写入的配置、不进 truncateAll（#2883）：
      // PG 侧追加的行跨用例、跨轮次留在共享测试库。所以排期一律用远期
      // 时刻、每个用例用不同年份，断言按 id 查找、初始行只断「排第一」，
      // 不断言总条数；「生效前的旧值」按追加前列表现算，不写死初始值。
      const far = (year: number, month: number, day: number) =>
        new Date(
          Date.UTC(year, month - 1, day, 0, 0, 0, 0),
        );

      it("迁移后初始行存在：id initial、费率 500/0/270/30，排在第一条", async () => {
        const schedules = await repo.listFeeRateSchedules();
        expect(schedules.length).toBeGreaterThanOrEqual(1);
        expect(schedules[0]).toEqual({
          id: "initial",
          effectiveFrom: new Date("1970-01-01T00:00:00.000Z"),
          rates: {
            serviceFee: { bps: 500, fixed: 0 },
            paymentFee: { bps: 270, fixed: 30 },
          },
          createdAt: new Date("1970-01-01T00:00:00.000Z"),
        });
      });

      it("追加后按 id 读回、字段一致（带 createdBy 与不带两种形态）；读回的是副本", async () => {
        const withCreator = await repo.appendFeeRateSchedule({
          effectiveFrom: far(2901, 6, 1),
          rates: {
            serviceFee: { bps: 100, fixed: 5 },
            paymentFee: { bps: 200, fixed: 6 },
          },
          createdBy: "operator-1",
          createdAt: far(2900, 6, 1),
        });
        const readWith = (await repo.listFeeRateSchedules()).find(
          (schedule) => schedule.id === withCreator.id,
        );
        expect(readWith).toEqual({
          id: withCreator.id,
          effectiveFrom: far(2901, 6, 1),
          rates: {
            serviceFee: { bps: 100, fixed: 5 },
            paymentFee: { bps: 200, fixed: 6 },
          },
          createdBy: "operator-1",
          createdAt: far(2900, 6, 1),
        });
        // 读回的是副本：改它（含 rates）不影响存储（同 listCategories）。
        readWith!.rates.serviceFee.bps = 999;
        const reread = (await repo.listFeeRateSchedules()).find(
          (schedule) => schedule.id === withCreator.id,
        );
        expect(reread!.rates.serviceFee.bps).toBe(100);

        // createdBy 不带（迁移初始行之外，调用方没写操作人）读回也不带键。
        const withoutCreator = await repo.appendFeeRateSchedule({
          effectiveFrom: far(2901, 7, 1),
          rates: {
            serviceFee: { bps: 150, fixed: 0 },
            paymentFee: { bps: 250, fixed: 35 },
          },
          createdAt: far(2900, 7, 1),
        });
        const readWithout = (await repo.listFeeRateSchedules()).find(
          (schedule) => schedule.id === withoutCreator.id,
        );
        expect(readWithout).toEqual({
          id: withoutCreator.id,
          effectiveFrom: far(2901, 7, 1),
          rates: {
            serviceFee: { bps: 150, fixed: 0 },
            paymentFee: { bps: 250, fixed: 35 },
          },
          createdAt: far(2900, 7, 1),
        });
      });

      it("listFeeRateSchedules 按 effectiveFrom、createdAt 升序；只追加，不提供覆盖", async () => {
        // 乱序追加：生效时刻倒着写、同生效时刻晚写的 createdAt 更大，
        // 读回应按 (effectiveFrom, createdAt) 升序。
        const late = await repo.appendFeeRateSchedule({
          effectiveFrom: far(2902, 3, 10),
          rates: {
            serviceFee: { bps: 111, fixed: 1 },
            paymentFee: { bps: 222, fixed: 2 },
          },
          createdAt: far(2901, 3, 5),
        });
        const early = await repo.appendFeeRateSchedule({
          effectiveFrom: far(2902, 3, 1),
          rates: {
            serviceFee: { bps: 333, fixed: 3 },
            paymentFee: { bps: 444, fixed: 4 },
          },
          createdAt: far(2901, 3, 9),
        });
        const sameFromLater = await repo.appendFeeRateSchedule({
          effectiveFrom: far(2902, 3, 10),
          rates: {
            serviceFee: { bps: 555, fixed: 5 },
            paymentFee: { bps: 666, fixed: 6 },
          },
          createdAt: far(2901, 3, 20),
        });
        const ids = (await repo.listFeeRateSchedules()).map(
          (schedule) => schedule.id,
        );
        // 初始行（effectiveFrom 1970）排第一；本用例追加的三条按升序排，
        // 只断言相对次序，不断言总条数（其他用例可能也追加过）。
        expect(ids.indexOf("initial")).toBe(0);
        expect(ids.indexOf(early.id)).toBeLessThan(ids.indexOf(late.id));
        expect(ids.indexOf(late.id)).toBeLessThan(ids.indexOf(sameFromLater.id));
      });

      it("同一生效时刻同毫秒并列：按插入顺序返回（seq 作最后次序键，FEE-012）", async () => {
        // 并发追加的 createdAt 落在同一毫秒：排序键只剩插入序号。
        const effectiveFrom = far(2920, 5, 1);
        const createdAt = far(2919, 5, 1);
        const first = await repo.appendFeeRateSchedule({
          effectiveFrom,
          rates: {
            serviceFee: { bps: 520, fixed: 2 },
            paymentFee: { bps: 521, fixed: 3 },
          },
          createdAt,
        });
        const second = await repo.appendFeeRateSchedule({
          effectiveFrom,
          rates: {
            serviceFee: { bps: 540, fixed: 4 },
            paymentFee: { bps: 541, fixed: 5 },
          },
          createdAt,
        });
        const ids = (await repo.listFeeRateSchedules()).map(
          (schedule) => schedule.id,
        );
        // 读回顺序与插入顺序一致；只断言相对次序，不断言总条数。
        expect(ids.indexOf(first.id)).toBeLessThan(ids.indexOf(second.id));
      });

      it("effectiveFeeRates：追加行生效前后分别返回旧值、新值（含正好在生效时刻）", async () => {
        const at = far(2999, 12, 31);
        const newRates = {
          serviceFee: { bps: 111, fixed: 1 },
          paymentFee: { bps: 222, fixed: 2 },
        };
        // 旧值按追加前列表在生效时刻前 1 ms 的结果算（共享测试库里可能
        // 有别的用例、甚至上一轮追加的远期排期），不写死初始值；本用例
        // 的排期在该时刻尚未生效，前后两次读到的应一致。
        const oldValue = effectiveFeeRates(
          await repo.listFeeRateSchedules(),
          new Date(at.getTime() - 1),
        );
        await repo.appendFeeRateSchedule({
          effectiveFrom: at,
          rates: newRates,
          createdBy: "operator-2",
          createdAt: far(2998, 12, 31),
        });
        const after = await repo.listFeeRateSchedules();
        // 生效时刻前 1 ms 仍是旧值。
        expect(effectiveFeeRates(after, new Date(at.getTime() - 1))).toEqual(
          oldValue,
        );
        // 正好在生效时刻返回新值（同一时刻多条取 createdAt 最晚，跨轮次
        // 重跑写入的行值相同，结果稳定）。
        expect(effectiveFeeRates(after, at)).toEqual(newRates);
      });

      it("同一生效时刻有多条时取 createdAt 最晚（最后录入）的一条", async () => {
        const at = far(2910, 1, 1);
        const earlier = await repo.appendFeeRateSchedule({
          effectiveFrom: at,
          rates: {
            serviceFee: { bps: 111, fixed: 1 },
            paymentFee: { bps: 222, fixed: 2 },
          },
          createdAt: far(2909, 1, 1),
        });
        const latest = await repo.appendFeeRateSchedule({
          effectiveFrom: at,
          rates: {
            serviceFee: { bps: 333, fixed: 3 },
            paymentFee: { bps: 444, fixed: 4 },
          },
          createdAt: far(2909, 1, 2),
        });
        expect(
          effectiveFeeRates(await repo.listFeeRateSchedules(), at),
        ).toEqual(latest.rates);
        // 更早录入的同刻排期单独生效不了（被 createdAt 最晚的压住）。
        expect(effectiveFeeRates(await repo.listFeeRateSchedules(), at)).not.toEqual(
          earlier.rates,
        );
      });
    });

    describe("Category 费率修改记录（saveCategoryWithFeeChanges / listCategoryFeeChanges）", () => {
      // category_fee_changes 只追加、不进 truncateAll（与 fee_rate_schedules
      // 同理），categories 也不进：PG 侧的行跨用例、跨轮次留在共享测试
      // 库。每个用例新建随机 id 的 Category，断言只按本用例的 categoryId
      // 过滤，不断言全表行数、不写死 seq 值（只断言升序）。
      const newCategory = (): Category => ({
        id: `test-${crypto.randomUUID()}`,
        sortOrder: 906,
        callOutFee: 4_000,
        minPhotos: 2,
        warrantyDays: 7,
        serviceFeeRate: { bps: 300, fixed: 0 },
        evidenceType: "before-after",
        active: true,
      });

      it("saveCategoryWithFeeChanges 保存 Category 并追加变更行，listCategoryFeeChanges 按 seq 升序读回、字段与值一致", async () => {
        const category = newCategory();
        const saved = await repo.saveCategoryWithFeeChanges(
          {
            ...category,
            paymentFeeMode: "custom",
            paymentFeeRate: { bps: 120, fixed: 40 },
          },
          [
            {
              categoryId: category.id,
              field: "service_fee",
              oldValue: { mode: "global" },
              newValue: { mode: "custom", bps: 120, fixed: 40 },
              operatorId: "operator-1",
            },
            {
              categoryId: category.id,
              field: "payment_fee",
              oldValue: { mode: "global" },
              newValue: { mode: "custom", bps: 120, fixed: 40 },
              operatorId: "operator-1",
            },
          ],
        );
        // Category 本身保存了：custom 支付手续费读回一致。
        expect(saved.paymentFeeMode).toBe("custom");
        expect(saved.paymentFeeRate).toEqual({ bps: 120, fixed: 40 });
        expect(await repo.getCategory(category.id)).toEqual(saved);

        const rows = await repo.listCategoryFeeChanges(category.id);
        expect(rows).toHaveLength(2);
        // 只断言升序（追加顺序），不写死 seq 值。
        expect(rows[0]!.seq).toBeLessThan(rows[1]!.seq);
        // jsonb 读回键顺序可能变，整体 toEqual 比较；global 不带费率键。
        expect(rows[0]).toEqual({
          seq: rows[0]!.seq,
          categoryId: category.id,
          field: "service_fee",
          oldValue: { mode: "global" },
          newValue: { mode: "custom", bps: 120, fixed: 40 },
          operatorId: "operator-1",
          at: expect.any(Date),
        });
        expect(rows[1]).toEqual({
          seq: rows[1]!.seq,
          categoryId: category.id,
          field: "payment_fee",
          oldValue: { mode: "global" },
          newValue: { mode: "custom", bps: 120, fixed: 40 },
          operatorId: "operator-1",
          at: expect.any(Date),
        });
      });

      it("listCategoryFeeChanges 只返回该 Category 的行（另建第二个 Category 写一行不混入）；读回的是副本", async () => {
        const other = newCategory();
        await repo.saveCategoryWithFeeChanges(
          { ...other, feeFollowsGlobal: true },
          [
            {
              categoryId: other.id,
              field: "service_fee",
              oldValue: { mode: "custom", bps: 300, fixed: 0 },
              newValue: { mode: "global" },
              operatorId: "operator-2",
            },
          ],
        );

        const category = newCategory();
        await repo.saveCategoryWithFeeChanges(category, [
          {
            categoryId: category.id,
            field: "payment_fee",
            oldValue: { mode: "global" },
            newValue: { mode: "off" },
            operatorId: "operator-1",
          },
        ]);
        const rows = await repo.listCategoryFeeChanges(category.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.categoryId).toBe(category.id);
        expect(rows[0]!.field).toBe("payment_fee");
        expect(rows[0]!.newValue).toEqual({ mode: "off" });
        // 读回的是副本：改它不动存储（同 listFeeRateSchedules）。
        rows[0]!.newValue.mode = "global";
        rows[0]!.newValue.bps = 999;
        const reread = await repo.listCategoryFeeChanges(category.id);
        expect(reread[0]!.newValue).toEqual({ mode: "off" });
      });

      it("changes 为空时只保存 Category、不写行（等同 saveCategory，可覆盖已有行）", async () => {
        const category = newCategory();
        await repo.saveCategory(category);
        // 覆盖保存：只改非费率字段与费率跟随开关，changes 为空。
        const updated = await repo.saveCategoryWithFeeChanges(
          { ...category, sortOrder: 907, feeFollowsGlobal: true },
          [],
        );
        expect(updated.sortOrder).toBe(907);
        expect(updated.feeFollowsGlobal).toBe(true);
        expect(await repo.getCategory(category.id)).toEqual(updated);
        expect(await repo.listCategoryFeeChanges(category.id)).toEqual([]);
      });

      it("saveCategoryWithFeeChanges 生成的记录只追加：再存同一 Category 不改已有行", async () => {
        const category = newCategory();
        await repo.saveCategoryWithFeeChanges(category, [
          {
            categoryId: category.id,
            field: "service_fee",
            oldValue: { mode: "global" },
            newValue: { mode: "custom", bps: 300, fixed: 0 },
            operatorId: "operator-1",
          },
        ]);
        const first = await repo.listCategoryFeeChanges(category.id);
        expect(first).toHaveLength(1);
        // 再存一次（费率没变、changes 为空）：记录不变。
        await repo.saveCategoryWithFeeChanges(category, []);
        const again = await repo.listCategoryFeeChanges(category.id);
        expect(again).toEqual(first);
      });
    });

    describe("Credential 类型（listCredentialTypes / getCredentialType / createCredentialType / saveCredentialType）", () => {
      it("预置五类由构造 / 迁移装入：listCredentialTypes 按 sortOrder 升序，与 PRESET_CREDENTIAL_TYPES 一致", async () => {
        const presetIds = new Set(PRESET_CREDENTIAL_TYPES.map((t) => t.id));
        // 只看预置行：契约自建的 test- 行（表不进 truncateAll）不能插进来。
        const list = await repo.listCredentialTypes();
        expect(list.filter((t) => presetIds.has(t.id))).toEqual([
          ...PRESET_CREDENTIAL_TYPES,
        ]);
      });

      it("getCredentialType 读回预置行；未知 id 返回 undefined", async () => {
        expect(await repo.getCredentialType("electrician")).toEqual(
          PRESET_CREDENTIAL_TYPES[0],
        );
        expect(await repo.getCredentialType("missing")).toBeUndefined();
      });

      // 同 getCategory（#325）：控制字符的 id 不进数据库，直接当「不存在」。
      it.each(controlChars)(
        "非法形状的 id（$label）：getCredentialType 返回 undefined，不抛错",
        async ({ value }) => {
          await expect(repo.getCredentialType(value)).resolves.toBeUndefined();
        },
      );

      it("listCredentialTypes 同 sortOrder 时按 id 升序（第二排序键）", async () => {
        // id 用 test- 前缀 + 无横线随机段、只在末尾字母不同：PG 的 text
        // 排序受 collation 影响，去掉横线保证可比；sortOrder 避开预置的 1–5，
        // 插入顺序故意与期望相反。
        const base = `test-${crypto.randomUUID().replaceAll("-", "")}`;
        const later: CredentialType = {
          id: `${base}b`,
          names: { en: "Test B", "zh-CN": "测试乙" },
          active: true,
          sortOrder: 901,
        };
        const earlier: CredentialType = { ...later, id: `${base}a` };
        await repo.saveCredentialType(later);
        await repo.saveCredentialType(earlier);
        const listed = await repo.listCredentialTypes();
        expect(
          listed
            .filter((t) => t.id.startsWith(base))
            .map((t) => t.id),
        ).toEqual([`${base}a`, `${base}b`]);
      });

      it("createCredentialType 只插入：新 id 建成读回一致，已有 id（含预置）返回 duplicate-id 且不动原行", async () => {
        const id = `test-${crypto.randomUUID()}`;
        const type: CredentialType = {
          id,
          names: { en: "Test credential", "zh-CN": "测试资质" },
          active: true,
          sortOrder: 900,
        };
        expect(await repo.createCredentialType(type)).toEqual({
          ok: true,
          type,
        });
        expect(await repo.getCredentialType(id)).toEqual(type);

        // 同 id 再建（改掉名称）：返回 duplicate-id，已有行保持第一次的值。
        const conflicting: CredentialType = {
          ...type,
          names: { en: "Overwrite attempt", "zh-CN": "覆盖尝试" },
          active: false,
        };
        expect(await repo.createCredentialType(conflicting)).toEqual({
          ok: false,
          reason: "duplicate-id",
        });
        expect(await repo.getCredentialType(id)).toEqual(type);

        // 预置行同理（electrician）：覆盖预置类型的企图被拒绝，原行不动。
        const electrician = await repo.getCredentialType("electrician");
        if (electrician === undefined) {
          throw new Error("预置 electrician 不存在：迁移 / fake 预置被破坏");
        }
        expect(
          await repo.createCredentialType({
            ...electrician,
            names: { en: "Overwrite attempt", "zh-CN": "覆盖尝试" },
          }),
        ).toEqual({ ok: false, reason: "duplicate-id" });
        expect(await repo.getCredentialType("electrician")).toEqual(electrician);
      });

      it("saveCredentialType 按 id 覆盖：停用后 active 为 false、行还在；names 一并换新", async () => {
        const id = `test-${crypto.randomUUID()}`;
        const created = await repo.createCredentialType({
          id,
          names: { en: "Test credential", "zh-CN": "测试资质" },
          active: true,
          sortOrder: 900,
        });
        if (!created.ok) {
          throw new Error("createCredentialType 意外返回 duplicate-id");
        }

        // 停用只是 active=false，不删行（历史申请仍引用该类型，票正文）。
        const deactivated = await repo.saveCredentialType({
          ...created.type,
          active: false,
          names: { en: "Test credential (retired)", "zh-CN": "测试资质（停用）" },
        });
        expect(deactivated.active).toBe(false);
        expect(await repo.getCredentialType(id)).toEqual(deactivated);
        // listCredentialTypes 含停用行（要不要展示由调用方决定）。
        expect(
          (await repo.listCredentialTypes()).some((t) => t.id === id),
        ).toBe(true);
      });

      it("读回和保存返回的 names 对象改了不影响已存数据（两侧都是副本）", async () => {
        const id = `test-${crypto.randomUUID()}`;
        const created = await repo.createCredentialType({
          id,
          names: { en: "Test credential", "zh-CN": "测试资质" },
          active: true,
          sortOrder: 900,
        });
        if (!created.ok) {
          throw new Error("createCredentialType 意外返回 duplicate-id");
        }
        // 改 createCredentialType 的返回值。
        created.type.names.en = "hacked";
        // 再改 getCredentialType 的返回值。
        const read = (await repo.getCredentialType(id))!;
        read.names["zh-CN"] = "被改";

        expect(await repo.getCredentialType(id)).toEqual({
          id,
          names: { en: "Test credential", "zh-CN": "测试资质" },
          active: true,
          sortOrder: 900,
        });
      });
    });

    describe("Worker Credential（createWorkerCredential / listWorkerCredentials / findWorkerCredentialByPhotoRef / listPendingCredentials / reviewCredential）", () => {
      /** 一条待审核的申请：n 只进 id / licenceNumber / photoRef（测试数据）。 */
      function newCredential(
        n: number,
        workerId: string,
        typeId = "electrician",
        submittedAt = new Date("2026-03-01T09:00:00.000Z"),
      ): WorkerCredential {
        return {
          id: `wc-${n}`,
          workerId,
          typeId,
          licenceNumber: `EW-1234${n}`,
          photoRef: `photo/wc-${n}`,
          status: "pending",
          submittedAt,
        };
      }

      it("写入申请原样读回；listWorkerCredentials 按 Worker 过滤、按插入顺序", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const other = await repo.createUser({
          phone: "+64211234568",
          role: "worker",
        });
        const first = await repo.createWorkerCredential(
          newCredential(1, worker.id, "electrician"),
        );
        const second = await repo.createWorkerCredential(
          newCredential(2, worker.id, "plumber"),
        );
        const others = await repo.createWorkerCredential(
          newCredential(3, other.id, "electrician"),
        );
        expect(await repo.listWorkerCredentials(worker.id)).toEqual([
          first,
          second,
        ]);
        expect(await repo.listWorkerCredentials(other.id)).toEqual([others]);
      });

      it("同一 Worker 同一类型重复 pending：抛 DuplicatePendingCredentialError；不同类型互不影响", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        await repo.createWorkerCredential(
          newCredential(1, worker.id, "electrician"),
        );
        await expect(
          repo.createWorkerCredential(newCredential(2, worker.id, "electrician")),
        ).rejects.toBeInstanceOf(DuplicatePendingCredentialError);
        // 记录数没变（第二条没写进去）。
        expect(await repo.listWorkerCredentials(worker.id)).toHaveLength(1);
        // 另一个类型不受影响。
        await expect(
          repo.createWorkerCredential(newCredential(3, worker.id, "plumber")),
        ).resolves.toBeDefined();
      });

      it("驳回后可以重新申请：同一类型再写一条新 pending 记录", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234568",
          role: "operator",
        });
        const first = await repo.createWorkerCredential(
          newCredential(1, worker.id),
        );
        const reviewed = await repo.reviewCredential(first.id, {
          status: "rejected",
          reason: "照片模糊，请重拍证件页",
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
        });
        expect(reviewed).toEqual({
          ok: true,
          credential: {
            ...first,
            status: "rejected",
            rejectReason: "照片模糊，请重拍证件页",
            reviewedBy: operator.id,
            reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
          },
        });
        // rejected 不带 expiresAt。
        expect(reviewed.ok && reviewed.credential.expiresAt).toBeUndefined();
        // 重新申请：同一类型再写一条（verified 后过期再申请同理由此覆盖）。
        // （驳回理由的写入与读回在下面 #2799 的专测里覆盖。）
        const second = await repo.createWorkerCredential(
          newCredential(2, worker.id),
        );
        expect(await repo.listWorkerCredentials(worker.id)).toEqual([
          reviewed.ok ? reviewed.credential : undefined,
          second,
        ]);
      });

      it("reviewCredential 驳回：理由随记录读回；pending / verified 记录没有 rejectReason（#2799）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234568",
          role: "operator",
        });
        const toReject = await repo.createWorkerCredential(
          newCredential(1, worker.id, "electrician"),
        );
        const toVerify = await repo.createWorkerCredential(
          newCredential(2, worker.id, "plumber"),
        );
        const staysPending = await repo.createWorkerCredential(
          newCredential(3, worker.id, "gasfitter"),
        );
        // 理由按命令层已 trim 的原文传入（trim 是命令层的保证，见
        // credential.test.ts）；仓库照传来的值落库。
        await repo.reviewCredential(toReject.id, {
          status: "rejected",
          reason: "照片模糊，请重拍证件页",
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
        });
        await repo.reviewCredential(toVerify.id, {
          status: "verified",
          expiresAt: new Date("2027-03-01T09:00:00.000Z"),
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
        });
        // 三条记录读回：只有 rejected 带理由。
        const listed = await repo.listWorkerCredentials(worker.id);
        expect(
          listed.find((c) => c.id === toReject.id)?.rejectReason,
        ).toBe("照片模糊，请重拍证件页");
        expect(
          listed.find((c) => c.id === toVerify.id)?.rejectReason,
        ).toBeUndefined();
        expect(
          listed.find((c) => c.id === staysPending.id)?.rejectReason,
        ).toBeUndefined();
        // 待审核队列读回同样没有这个字段。
        const pendingRows = await repo.listPendingCredentials();
        expect(pendingRows.map((c) => c.id)).toEqual([staysPending.id]);
        expect(pendingRows[0]!.rejectReason).toBeUndefined();
      });

      it("listPendingCredentials 按 submittedAt 升序、同值按插入顺序；审核后退出队列", async () => {
        const worker1 = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const worker2 = await repo.createUser({
          phone: "+64211234568",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234569",
          role: "operator",
        });
        const later = await repo.createWorkerCredential(
          newCredential(1, worker1.id, "electrician", new Date("2026-03-01T10:00:00.000Z")),
        );
        const early1 = await repo.createWorkerCredential(
          newCredential(2, worker2.id, "plumber", new Date("2026-03-01T08:00:00.000Z")),
        );
        const early2 = await repo.createWorkerCredential(
          newCredential(3, worker2.id, "gasfitter", new Date("2026-03-01T08:00:00.000Z")),
        );
        expect(await repo.listPendingCredentials()).toEqual([
          early1,
          early2,
          later,
        ]);
        // 审核一条后队列少一条。
        await repo.reviewCredential(early2.id, {
          status: "verified",
          expiresAt: new Date("2027-03-01T08:00:00.000Z"),
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-01T09:00:00.000Z"),
        });
        expect(await repo.listPendingCredentials()).toEqual([early1, later]);
      });

      it("reviewCredential 通过：写 expiresAt / reviewedBy / reviewedAt，verified 状态读回", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234568",
          role: "operator",
        });
        const pending = await repo.createWorkerCredential(
          newCredential(1, worker.id),
        );
        const result = await repo.reviewCredential(pending.id, {
          status: "verified",
          expiresAt: new Date("2027-03-01T09:00:00.000Z"),
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
        });
        expect(result).toEqual({
          ok: true,
          credential: {
            ...pending,
            status: "verified",
            expiresAt: new Date("2027-03-01T09:00:00.000Z"),
            reviewedBy: operator.id,
            reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
          },
        });
        expect(await repo.listWorkerCredentials(worker.id)).toEqual([
          result.ok ? result.credential : undefined,
        ]);
      });

      it("reviewCredential 对已审核的记录返回 not-pending，不改动记录", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234568",
          role: "operator",
        });
        const pending = await repo.createWorkerCredential(
          newCredential(1, worker.id),
        );
        const verified = await repo.reviewCredential(pending.id, {
          status: "verified",
          expiresAt: new Date("2027-03-01T09:00:00.000Z"),
          reviewedBy: operator.id,
          reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
        });
        // 第二次（改成驳回）被拒，记录保持原样。
        expect(
          await repo.reviewCredential(pending.id, {
            status: "rejected",
            reason: "执照已过期",
            reviewedBy: operator.id,
            reviewedAt: new Date("2026-03-03T09:00:00.000Z"),
          }),
        ).toEqual({ ok: false, reason: "not-pending" });
        expect(await repo.listWorkerCredentials(worker.id)).toEqual([
          verified.ok ? verified.credential : undefined,
        ]);
      });

      it("reviewCredential 的 id 不存在：not-found", async () => {
        expect(
          await repo.reviewCredential("missing", {
            status: "rejected",
            reason: "执照已过期",
            reviewedBy: "anyone",
            reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
          }),
        ).toEqual({ ok: false, reason: "not-found" });
      });

      it("同一记录并发审核两次：恰好一次 ok: true", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const operator = await repo.createUser({
          phone: "+64211234568",
          role: "operator",
        });
        const pending = await repo.createWorkerCredential(
          newCredential(1, worker.id),
        );
        const results = await Promise.all([
          repo.reviewCredential(pending.id, {
            status: "verified",
            expiresAt: new Date("2027-03-01T09:00:00.000Z"),
            reviewedBy: operator.id,
            reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
          }),
          repo.reviewCredential(pending.id, {
            status: "rejected",
            reason: "执照已过期",
            reviewedBy: operator.id,
            reviewedAt: new Date("2026-03-02T09:00:00.000Z"),
          }),
        ]);
        const okCount = results.filter((r) => r.ok).length;
        expect(okCount).toBe(1);
        // 记录的最终状态与那次成功的审核一致（另一个什么都没改）。
        const [stored] = await repo.listWorkerCredentials(worker.id);
        const winner = results.find((r) => r.ok);
        expect(winner !== undefined && winner.ok ? winner.credential : null).toEqual(stored);
      });

      it("findWorkerCredentialByPhotoRef 按 photoRef 命中：返回相等记录；返回值是副本，改它不动仓库（#496）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        const other = await repo.createUser({
          phone: "+64211234568",
          role: "worker",
        });
        const mine = await repo.createWorkerCredential(
          newCredential(1, worker.id),
        );
        const others = await repo.createWorkerCredential(
          newCredential(2, other.id),
        );
        expect(await repo.findWorkerCredentialByPhotoRef("photo/wc-1")).toEqual(mine);
        expect(await repo.findWorkerCredentialByPhotoRef("photo/wc-2")).toEqual(others);

        // 读回的是副本：改它不能污染存储（含 Date 字段）。
        const found = await repo.findWorkerCredentialByPhotoRef("photo/wc-1");
        if (found === undefined) {
          throw new Error("findWorkerCredentialByPhotoRef 意外返回 undefined");
        }
        found.licenceNumber = "tampered";
        found.submittedAt = new Date("2027-01-01T00:00:00.000Z");
        expect(await repo.findWorkerCredentialByPhotoRef("photo/wc-1")).toEqual(mine);
        expect(await repo.listWorkerCredentials(worker.id)).toEqual([mine]);
      });

      it("findWorkerCredentialByPhotoRef 未知 ref（含空串）：undefined（#496）", async () => {
        const worker = await repo.createUser({
          phone: "+64211234567",
          role: "worker",
        });
        await repo.createWorkerCredential(newCredential(1, worker.id));
        expect(
          await repo.findWorkerCredentialByPhotoRef("photo/wc-404"),
        ).toBeUndefined();
        expect(await repo.findWorkerCredentialByPhotoRef("")).toBeUndefined();
      });
    });

    // Job 照片（#2264，#1492 拆 1/6）：发布时写一次，按 position 读回，
    // 按 ref 反查 Job 供 `photos/:ref` 授权。
    describe("Job 照片（saveJobPhotoRefs / listJobPhotoRefs / findJobIdByPhotoRef）", () => {
      it("saveJobPhotoRefs 后 listJobPhotoRefs 按写入顺序（position）返回，不按字典序；各 Job 互不串（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const other = await repo.saveJob(newJob(2));
        await repo.saveJobPhotoRefs(job.id, [
          "photo/jp-c",
          "photo/jp-a",
          "photo/jp-b",
        ]);
        await repo.saveJobPhotoRefs(other.id, ["photo/jp-z"]);
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([
          "photo/jp-c",
          "photo/jp-a",
          "photo/jp-b",
        ]);
        expect(await repo.listJobPhotoRefs(other.id)).toEqual(["photo/jp-z"]);
      });

      it("findJobIdByPhotoRef 按 ref 命中所属 Job：其他 Job 的 ref 指向那张 Job、不指向本单（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const other = await repo.saveJob(newJob(2));
        await repo.saveJobPhotoRefs(job.id, ["photo/jp-1", "photo/jp-2"]);
        await repo.saveJobPhotoRefs(other.id, ["photo/jp-3"]);
        expect(await repo.findJobIdByPhotoRef("photo/jp-1")).toBe(job.id);
        expect(await repo.findJobIdByPhotoRef("photo/jp-2")).toBe(job.id);
        expect(await repo.findJobIdByPhotoRef("photo/jp-3")).toBe(other.id);
      });

      it("findJobIdByPhotoRef 未知 ref、空串、只差大小写或首尾空白：undefined；listJobPhotoRefs 没有照片的 Job、未知 Job：空数组（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const bare = await repo.saveJob(newJob(2));
        await repo.saveJobPhotoRefs(job.id, ["photo/jp-1"]);
        expect(await repo.findJobIdByPhotoRef("photo/jp-404")).toBeUndefined();
        expect(await repo.findJobIdByPhotoRef("")).toBeUndefined();
        expect(await repo.findJobIdByPhotoRef("PHOTO/JP-1")).toBeUndefined();
        expect(await repo.findJobIdByPhotoRef(" photo/jp-1")).toBeUndefined();
        expect(await repo.listJobPhotoRefs(bare.id)).toEqual([]);
        expect(await repo.listJobPhotoRefs(crypto.randomUUID())).toEqual([]);
      });

      it("同一 Job 第二次 saveJobPhotoRefs 抛 JobPhotosAlreadySavedError：第二批一条都不落库，第一批不变（#2264 只写一次）", async () => {
        const job = await repo.saveJob(newJob(1));
        await repo.saveJobPhotoRefs(job.id, ["photo/jp-1", "photo/jp-2"]);
        await expect(
          repo.saveJobPhotoRefs(job.id, ["photo/jp-3"]),
        ).rejects.toBeInstanceOf(JobPhotosAlreadySavedError);
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([
          "photo/jp-1",
          "photo/jp-2",
        ]);
        expect(await repo.findJobIdByPhotoRef("photo/jp-3")).toBeUndefined();
      });

      it("同一 Job 并发 saveJobPhotoRefs 5 次：恰好一次成功、其余都抛 JobPhotosAlreadySavedError，只留成功那一批（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const results = await Promise.allSettled(
          [0, 1, 2, 3, 4].map((i) =>
            repo.saveJobPhotoRefs(job.id, [
              `photo/jp-${i}-a`,
              `photo/jp-${i}-b`,
            ]),
          ),
        );
        const fulfilled = results.flatMap((r, i) =>
          r.status === "fulfilled" ? [i] : [],
        );
        expect(fulfilled).toHaveLength(1);
        for (const r of results) {
          if (r.status === "rejected") {
            expect(r.reason).toBeInstanceOf(JobPhotosAlreadySavedError);
          }
        }
        const winner = fulfilled[0];
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([
          `photo/jp-${winner}-a`,
          `photo/jp-${winner}-b`,
        ]);
      });

      it("saveJobPhotoRefs 恰好 5 张能写；6 张抛错且一条都不写，之后仍可写入一次（#2291 代理验收）", async () => {
        const five = await repo.saveJob(newJob(1));
        const fiveRefs = [0, 1, 2, 3, 4].map((i) => `photo/jp-five-${i}`);
        await repo.saveJobPhotoRefs(five.id, fiveRefs);
        expect(await repo.listJobPhotoRefs(five.id)).toEqual(fiveRefs);

        const six = await repo.saveJob(newJob(2));
        const sixRefs = [0, 1, 2, 3, 4, 5].map((i) => `photo/jp-six-${i}`);
        await expect(repo.saveJobPhotoRefs(six.id, sixRefs)).rejects.toThrow();
        expect(await repo.listJobPhotoRefs(six.id)).toEqual([]);
        expect(
          await repo.findJobIdByPhotoRef("photo/jp-six-0"),
        ).toBeUndefined();
        await repo.saveJobPhotoRefs(six.id, ["photo/jp-six-ok"]);
        expect(await repo.listJobPhotoRefs(six.id)).toEqual([
          "photo/jp-six-ok",
        ]);
      });

      it("saveJobPhotoRefs 传空数组：不写、不抛，之后仍可写入一次（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        await repo.saveJobPhotoRefs(job.id, []);
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
        await repo.saveJobPhotoRefs(job.id, ["photo/jp-1"]);
        expect(await repo.listJobPhotoRefs(job.id)).toEqual(["photo/jp-1"]);
      });

      it("saveJobPhotoRefs 的 ref 已被其他 Job 用过、同一批里重复、Job 不存在：抛错且一条都不写（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const other = await repo.saveJob(newJob(2));
        await repo.saveJobPhotoRefs(other.id, ["photo/jp-taken"]);

        await expect(
          repo.saveJobPhotoRefs(job.id, ["photo/jp-new", "photo/jp-taken"]),
        ).rejects.toThrow();
        await expect(
          repo.saveJobPhotoRefs(job.id, ["photo/jp-dup", "photo/jp-dup"]),
        ).rejects.toThrow();
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
        expect(await repo.findJobIdByPhotoRef("photo/jp-new")).toBeUndefined();
        expect(await repo.findJobIdByPhotoRef("photo/jp-dup")).toBeUndefined();
        expect(await repo.findJobIdByPhotoRef("photo/jp-taken")).toBe(other.id);

        const ghost = crypto.randomUUID();
        await expect(
          repo.saveJobPhotoRefs(ghost, ["photo/jp-ghost"]),
        ).rejects.toThrow();
        expect(
          await repo.findJobIdByPhotoRef("photo/jp-ghost"),
        ).toBeUndefined();

        // 失败的尝试不算「已有照片」：之后仍可正常写入一次。
        await repo.saveJobPhotoRefs(job.id, ["photo/jp-new"]);
        expect(await repo.listJobPhotoRefs(job.id)).toEqual(["photo/jp-new"]);
      });

      it("返回值与入参都是副本：改 listJobPhotoRefs 的结果或写入后改入参数组，都不动仓库（#2264）", async () => {
        const job = await repo.saveJob(newJob(1));
        const input = ["photo/jp-1", "photo/jp-2"];
        await repo.saveJobPhotoRefs(job.id, input);
        input.push("photo/jp-injected");
        input[0] = "photo/jp-tampered";
        const read = await repo.listJobPhotoRefs(job.id);
        read.push("photo/jp-pushed");
        read[1] = "photo/jp-overwritten";
        expect(await repo.listJobPhotoRefs(job.id)).toEqual([
          "photo/jp-1",
          "photo/jp-2",
        ]);
        expect(await repo.findJobIdByPhotoRef("photo/jp-1")).toBe(job.id);
      });
    });

    describe("exclusive", () => {
      it("同一 key 的两次并发调用串行执行：第二个 fn 等第一个结束后才开始", async () => {
        let openGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          openGate = resolve;
        });
        const started: number[] = [];
        const first = repo.exclusive("payout", async () => {
          started.push(1);
          await gate;
        });
        const second = repo.exclusive("payout", async () => {
          started.push(2);
        });

        await until(() => started.length === 1);
        // gate 还没放开，第一个没结束：第二个必须还没开始
        expect(started).toEqual([1]);

        openGate();
        await Promise.all([first, second]);
        expect(started).toEqual([1, 2]);
      });

      it("不同 key 互不阻塞：一个 key 被挡住不放，另一个 key 照常执行", async () => {
        let openGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          openGate = resolve;
        });
        const blocked = repo.exclusive("payout", () => gate);

        expect(await repo.exclusive("advance", async () => 42)).toBe(42);

        openGate();
        await blocked;
      });

      it("fn 抛错后锁被释放：同一 key 的下一次调用照常执行", async () => {
        await expect(
          repo.exclusive("advance", async () => {
            throw new Error("exclusive 的 fn 失败");
          }),
        ).rejects.toThrow(/exclusive 的 fn 失败/);

        expect(await repo.exclusive("advance", async () => "ok")).toBe("ok");
      });
    });
  });
}

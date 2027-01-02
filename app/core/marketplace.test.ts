import { describe, expect, it, vi } from "vitest";

import {
  ACCEPTANCE_WINDOW_MS,
  REMINDER_BEFORE_MS,
  REWORK_WINDOW_MS,
} from "./acceptance";
import {
  AdditionalBonusDuplicateError,
  AdditionalBonusInputError,
  AdditionalBonusWorkerNotFoundError,
} from "./additional-bonus";
import type { MarketplaceDeps, PublishJobInput } from "./marketplace";
import {
  InMemoryDisputeStore,
  type DisputeLossEvent,
  type NoShowVerdictKind,
} from "./dispute";
import type { WarrantyRecoveryEvent } from "./warranty-claim";
import {
  isJobPriceChangedError,
  isJobStatusChangedError,
  JobNotHideableError,
  ReopenEndInvalidError,
  TopUpAlreadyPaidError,
  TopUpAlreadyPendingError,
  type ChangeJobPriceResult,
} from "./marketplace/jobs";
import { cancelAndVoidTopUp } from "./marketplace/top-up-void";
import { GatewayRateLimitedError, type SavedPaymentMethod } from "./ports";
import {
  DEFAULT_SERVICE_FEE_RATE,
  PRESET_CATEGORIES,
  serviceFeeFor,
  snapshotOf,
} from "./category";
import { DEFAULT_FEE_RATES } from "./fee-rates";
import { PRESET_CREDENTIAL_TYPES } from "./credential-type";
import { MAX_CARGO_SIZE_LENGTH } from "./delivery-job";
import { balances, type LedgerEntry } from "./ledger";
import { MAX_JOB_PRICE_CENTS } from "./money";
import { refundDispatchRule } from "./refund-dispatch";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
} from "./text-fields";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import type { Marketplace } from "./marketplace";
import {
  EXPIRY_REMINDER_LEAD_MS,
  EXPIRY_REMINDER_MAX_ATTEMPTS,
} from "./marketplace/expiry-reminder";
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { countingProxy } from "../test/counting-proxy";
import { localDayKey } from "../i18n/datetime";
import { ACCEPTANCE_REMINDER_MAX_ATTEMPTS } from "./marketplace/acceptance";
import { preconditionOf } from "./marketplace/shared";
import { addDays } from "./warranty";
import { RELIABILITY_CONFIG } from "./reliability";
import {
  CATEGORY_ID,
  createMarketplace,
  isGrabRejectedError,
  isPublishJobRejectedError,
  isReopenEndInvalidError,
  NothingToPayError,
  isPayoutPreviewChangedError,
  PayoutPreviewChangedError,
  PaymentLimitExceededError,
  PublishJobRejectedError,
} from "./marketplace";
import { planPayout } from "./payout-summary";
import { recordPayoutResult } from "./payout-result";
import { outstandingRecovery } from "./recovery";
import {
  checkInOpensAt,
  isCheckInTooEarlyError,
} from "./check-in-rejected";
import { DEFAULT_NO_SHOW_GRACE_MINUTES } from "./no-show";
import {
  CheckInPastNoShowDeadlineError,
  isCheckInPastNoShowDeadlineError,
} from "./no-show-errors";
import { noShowDeadline, noShowRule } from "./no-show-rule";
import type { TimeWindow } from "./ports";
import { isEvidenceRejectedError } from "./evidence-rejected";
import { VariationRejectedError } from "./variation-rejected";
import { CAPTURE_TOLERANCE_MS } from "./photo-capture-time";
import type { PhotoUpload } from "./marketplace/context";
import { MAX_PHOTOS } from "./photo-limits";
import { MAX_JOB_PHOTO_BYTES, type JobPhotoRejectedCode } from "./job-photos";
import {
  GIF_BYTES,
  HTML_BYTES,
  JPEG_BYTES,
  PNG_BYTES,
  WEBP_BYTES,
  concat,
  isobmffBytes,
} from "../test/photo-bytes";
import { DEFAULT_TIER_RULES, tierForWorker, type TierMemo } from "./tier";
import { VARIATION_RESPONSE_WINDOW_MS } from "./variation";
import { computeOpenPhases } from "./open-phase";
import { DEFAULT_OPEN_PHASE_CONFIG } from "./ports/open-phase";
import type { JobOpenPhase, OpenPhaseConfig } from "./ports/open-phase";
import type {
  Assignment,
  AssignmentStatus,
  Category,
  Job,
  JobStatus,
  LocalizedText,
  NewJob,
  Notifier,
  NotificationEvent,
  PaymentGateway,
  PhotoStore,
  SmsSender,
  TierRule,
  UserRole,
  WorkerProfile,
} from "./ports";
import { CategoryNotFoundError, RefundAlreadyCompletedError } from "./ports";
import { JOB_PHOTO_LIMIT } from "./ports/job";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";
import { saveWorkerBankAccountFixture } from "../test/worker-routes";
import { maskNzBankAccount } from "../worker/bank-account";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/**
 * 零费率测试 Category（#316）：publishInput 默认带它，大量 fee = 0 的
 * 余额与扣款断言不用逐个按预置费率重算；id 符合 Core 的 CATEGORY_ID
 * 格式（小写 kebab-case）。需要非零费率的用例传预置 plumbing
 * （生效费率 5% + $0，#2940）。
 */
const ZERO_FEE_CATEGORY_ID = "test-zero-fee";

interface SetupOptions {
  dueRules?: Array<(now: Date) => Promise<void>>;
  /**
   * 注入 Dispute 记录读取的桩（#587 rateAssignment 判结案、#897
   * getReliability 读败诉事件）：缺省按「查不到记录、没有败诉事件」
   * 处理（context 的兜底），不抛错。
   */
  disputes?: MarketplaceDeps["disputes"];
  /**
   * 注入 Recovery 事件读取的桩（#1047 getReliability 与 grab 的
   * Reliability 拦截读该 Worker 的拒绝返修 / 返修超时事件）：缺省按
   * 「没有 Recovery 事件」处理（context 的兜底），不抛错。
   */
  recoveries?: MarketplaceDeps["recoveries"];
  /** 覆盖支付网关（如让某一次 payout 失败）；断言用调用方自建的实例。 */
  payments?: PaymentGateway;
  /** 覆盖照片存储（如让某一次 put 卡住）；断言用调用方自建的实例。 */
  photos?: PhotoStore;
  /** 覆盖短信渠道（如让提醒短信发送失败）；断言用调用方自建的实例。 */
  sms?: SmsSender;
  /** 覆盖通知渠道（如让 publish 失败）；断言用调用方自建的实例。 */
  notifier?: Notifier;
  /**
   * 是否包 withInstantPayment（#693，默认 true，与生产非生产分支同构）：
   * 测待付款 / 支付失败路径的用例传 false，拿未包装的 marketplace。
   */
  instantPayment?: boolean;
  /**
   * 是否追加「支付手续费 0/0」的全局排期（#2959，默认 true）：让断言
   * price + fee 的旧用例保持原金额。断言初始 270/30 快照 / 按初始费率
   * 算支付手续费的用例传 false 退出。
   */
  zeroPaymentFee?: boolean;
  /** 覆盖仓库（#3299：换计数桩断言 Grab 热路径不整表读）；断言用调用方自建的实例。 */
  repo?: InMemoryRepository;
}

/**
 * 测试照片统一带拍摄时间（#666）：核对窗口是 [grabbedAt − 容差, 提交
 * 时刻 + 容差]，取提交那一刻的 clock.now() 一定在窗口内（有用例把时钟
 * 拨到 2999 年，不能写死 NOW 一类常量）。activeClock 由 setup() 登记：
 * 本文件没有 it.concurrent，用例顺序执行，登记的始终是「当前用例」的
 * 时钟；故意越界 / 边界的用例自带对象形式的 capturedAt，不走这里。
 */
let activeClock: FakeClock = new FakeClock(NOW);
const withCapture = (data: Uint8Array | string) => ({
  // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
  // （存储层对字符串做的也是同一份 UTF-8 编码，字节不变）
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: activeClock.now(),
});

/**
 * 把当前用例的时钟拨到该 Job 的签到开放时刻（#1541，#1615 调夹具）：
 * 签到时间规则上线后 checkIn 最早在 Time Window 开始前 1 小时。给拿不到
 * clock 的 helper 用（acceptedJob 只收 marketplace）；本文件顺序执行，
 * activeClock 始终是当前用例的时钟（同 withCapture）。
 */
function openCheckInClock(job: { timeWindow: TimeWindow }): void {
  const opensAt = checkInOpensAt(job.timeWindow);
  // 只把时钟向前拨：时钟已在开放时刻之后的用例（如已推进过 72h 的
  // Payout 流程）不动，照片拍摄时间核对区间仍覆盖 grabbedAt 之后。
  if (activeClock.now().getTime() < opensAt.getTime()) {
    activeClock.set(opensAt);
  }
}

/**
 * 数 listAssignments() 调用次数的仓库（#3299）：Grab 热路径、取消与
 * No-show 重开改按工人 / 按 Job 读之后，grabBlockersFor、grab、
 * getAssignmentForJob、cancelJob、reopenAfterNoShow、
 * canReopenAfterNoShow、reopenOptionsAfterNoShow 对整表读的调用必须
 * 是 0 次——回归成整表读时这条计数会变红。
 */
class ListAssignmentsCountingRepo extends InMemoryRepository {
  listAssignmentsCalls = 0;
  override async listAssignments(): Promise<Assignment[]> {
    this.listAssignmentsCalls += 1;
    return super.listAssignments();
  }
}

/**
 * 记 listAssignmentsByStatusOrIds 参数的仓库（#3541）：四条内置到期
 * 规则改按状态窄读后，每次调用的 statuses 必须是规则自己的状态、ids
 * 必须是空——回归成整表读（listAssignments）时 statusOrIdQueries 会
 * 缺条目、listAssignmentsCalls 会大于 0，两条断言都会变红。
 */
class StatusOrIdsCountingRepo extends ListAssignmentsCountingRepo {
  statusOrIdQueries: Array<{ statuses: AssignmentStatus[]; ids: string[] }> =
    [];
  override async listAssignmentsByStatusOrIds(
    statuses: readonly AssignmentStatus[],
    ids: readonly string[],
  ): Promise<Assignment[]> {
    this.statusOrIdQueries.push({ statuses: [...statuses], ids: [...ids] });
    return super.listAssignmentsByStatusOrIds(statuses, ids);
  }
}

/**
 * 语义等价对照用（#3541）：不管传入什么状态 / id 都整表返回，模拟
 * 改前 listAssignments 的行为。同一份历史在它与 StatusOrIdsCountingRepo
 * 上各跑一遍，四条规则的落点（Assignment 最终状态逐行）必须一致。
 */
class FullTableStatusRepo extends StatusOrIdsCountingRepo {
  override async listAssignmentsByStatusOrIds(): Promise<Assignment[]> {
    return this.listAssignments();
  }
}

/**
 * 数 getReliabilities 查库次数的仓库（#3544）：整表读 listAssignments
 * 的调用必须是 0 次，批量读 listAssignmentsForWorkers 每次调用恰好一次
 * 且参数是去重后的请求 workerIds——回归成整表读或按人逐个查时计数变红。
 */
class GetReliabilitiesCountingRepo extends InMemoryRepository {
  listAssignmentsCalls = 0;
  listAssignmentsForWorkersArgs: string[][] = [];
  override async listAssignments(): Promise<Assignment[]> {
    this.listAssignmentsCalls += 1;
    return super.listAssignments();
  }
  override async listAssignmentsForWorkers(
    workerIds: readonly string[],
  ): Promise<Assignment[]> {
    this.listAssignmentsForWorkersArgs.push([...workerIds]);
    return super.listAssignmentsForWorkers(workerIds);
  }
}

/**
 * 给指定方法包一层记录「同时在跑调用数」的代理（#3621）：进入 +1、让出
 * 一轮宏任务（setTimeout 0）保证并发真实发生、调通原方法、结束 -1，
 * state 上记峰值。多个被跟踪的方法共用同一个 state——逐人查询链路上
 * Dispute 败诉与 Recovery 事件先后各跑一次，合起来才算一个请求的
 * 在跑查询数。仓库里没有现成 helper，测试文件内自用不外抽。
 */
function concurrencyTrackingProxy<T extends object>(
  target: T,
  trackedMethods: readonly string[],
  state: { current: number; peak: number },
): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== "function" || !trackedMethods.includes(String(property))) {
        return value;
      }
      return async (...args: unknown[]) => {
        state.current += 1;
        state.peak = Math.max(state.peak, state.current);
        try {
          await new Promise((resolve) => setTimeout(resolve, 0));
          return await (value as (...a: unknown[]) => unknown).apply(object, args);
        } finally {
          state.current -= 1;
        }
      };
    },
  });
}

/**
 * 数 listLedgerEntries() 调用次数、记 listLedgerEntriesForJob 参数的
 * 仓库（#3576）：只看一张单的 Core 规则（取消、改价、免责退出、放弃）
 * 改按单读账本之后，对整表读的调用必须是 0 次、按单读收到的 jobId 恰好
 * 是被测的 Job——回归成整表读时计数大于 0、参数列表为空，两条都变红。
 */
class ListLedgerEntriesCountingRepo extends InMemoryRepository {
  listLedgerEntriesCalls = 0;
  listLedgerEntriesForJobArgs: string[] = [];
  override async listLedgerEntries(): Promise<LedgerEntry[]> {
    this.listLedgerEntriesCalls += 1;
    return super.listLedgerEntries();
  }
  override async listLedgerEntriesForJob(jobId: string): Promise<LedgerEntry[]> {
    this.listLedgerEntriesForJobArgs.push(jobId);
    return super.listLedgerEntriesForJob(jobId);
  }
}

async function setup(options?: SetupOptions) {
  const clock = new FakeClock(NOW);
  activeClock = clock;
  const repo = options?.repo ?? new InMemoryRepository();
  // 首次付款收支付手续费（#2959）：默认追加「支付手续费 0/0、Service
  // Fee 500/0」的全局排期，price + fee 的旧断言保持原金额；断言初始
  // 270/30 快照或按初始费率算支付手续费的用例传 zeroPaymentFee: false。
  if (options?.zeroPaymentFee !== false) {
    await useZeroPaymentFee(repo);
  }
  const payments = new FakePaymentGateway();
  const notifier = new FakeNotifier();
  const photos = new InMemoryPhotoStore();
  const sms = new FakeSmsSender();
  // 零费率测试 Category（#316）：展开 general-repair 预置改 id 与费率。
  // 预置带「跟随全局」（#2884），这里要 0 费率就必须显式单独设置，
  // 否则发单按全局生效费率（500/0）收费（#2940）。
  const generalRepair = PRESET_CATEGORIES.find(
    (category) => category.id === "general-repair",
  );
  assert(generalRepair !== undefined);
  await repo.saveCategory({
    ...generalRepair,
    id: ZERO_FEE_CATEGORY_ID,
    serviceFeeRate: { bps: 0, fixed: 0 },
    feeFollowsGlobal: false,
  });
  const assembled = createMarketplace({
    clock,
    repo,
    payments: options?.payments ?? payments,
    notifier: options?.notifier ?? notifier,
    photos: options?.photos ?? photos,
    sms: options?.sms ?? sms,
    dueRules: options?.dueRules ?? [],
    disputes: options?.disputes,
    recoveries: options?.recoveries,
  });
  // #693：默认包 withInstantPayment（Fake 网关下模拟支付 webhook）：
  // publishJob（#694）落 pendingPayment 并创建 PaymentIntent，包装里的
  // confirmJobPayment 接着记账并转 open，发布结果与旧版一致。
  const marketplace =
    options?.instantPayment === false
      ? assembled
      : withInstantPayment(assembled);
  return { clock, repo, payments, notifier, photos, sms, marketplace };
}

/** publish 直接 reject 的 Notifier（#536：通知失败不拖垮主流程的用例）。 */
class PublishFailsNotifier extends FakeNotifier {
  publish(): Promise<void> {
    return Promise.reject(new Error("notification channel down"));
  }
}

/** 只对指定用户 publish 失败的 Notifier（多收件人时：一个失败不挡其他收件人）。 */
class PublishFailsForNotifier extends FakeNotifier {
  private readonly failingUserIds: ReadonlySet<string>;

  constructor(failingUserIds: ReadonlySet<string>) {
    super();
    this.failingUserIds = failingUserIds;
  }

  async publish(userId: string, event: NotificationEvent): Promise<void> {
    if (this.failingUserIds.has(userId)) {
      throw new Error("notification channel down");
    }
    await super.publish(userId, event);
  }
}

/**
 * getOrganization 一律抛锁等待超时（55P03）的仓库（#3874：查通知收件人
 * 失败的用例）。recipientsFor 第一步就调它，而 grab 是在 claimJob 提交
 * 之后才查收件人。
 */
class GetOrganizationFailsRepo extends InMemoryRepository {
  override getOrganization(): Promise<never> {
    return Promise.reject(
      Object.assign(new Error("could not obtain lock on row"), {
        code: "55P03",
      }),
    );
  }
}

function validTimeWindow() {
  return {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T12:00:00.000Z"),
  };
}

/**
 * validTimeWindow() 的签到开放时刻（#1541，#1615 调夹具）：Time Window
 * 开始前 1 小时。grabbedAssignment 等夹具把时钟拨到这里再签到，签到及
 * 其后步骤的时间戳断言用它，不用 NOW。
 */
const CHECK_IN_OPEN_AT = checkInOpensAt(validTimeWindow());

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: ZERO_FEE_CATEGORY_ID,
    timeWindow: validTimeWindow(),
  };
}

/** 取货地址（#12 决定 2：沿用现有 address 四字段，Mount Wellington 查得到）。 */
const PICKUP_ADDRESS = {
  street: "12 Penrose Road",
  suburb: "Mount Wellington",
  city: "Auckland",
  postcode: "1060",
};

/** 字段齐全的送货输入（取值同 app/db/seed-demo.ts 的演示单）。 */
const FULL_DELIVERY = {
  dropoff: {
    street: "128 Ponsonby Road",
    suburb: "Ponsonby",
    city: "Auckland",
    postcode: "1011",
  },
  pickupReference: "PM-48213",
  cargoSize: "12 lengths of 4.8 m timber",
  cargoWeightKg: 180,
};

/** 送货类发布输入（categoryId = delivery，address 是取货地址）。 */
function deliveryInput(delivery: unknown = FULL_DELIVERY): PublishJobInput {
  return {
    ...publishInput("r1"),
    categoryId: "delivery",
    address: PICKUP_ADDRESS,
    delivery,
  };
}

/**
 * 喂「没传 categoryId」的输入（#316 Core 必填的运行时兜底）：类型上
 * categoryId 必填 string，测试经 Partial 超类型视图删键（安全的视图
 * 转换，不改运行时语义），验证缺键时 Core 的拒绝顺序与错误码。
 */
function withoutCategoryId(input: PublishJobInput): PublishJobInput {
  delete (input as Partial<PublishJobInput>).categoryId;
  return input;
}

/**
 * 喂未校验的 categoryId（#265 恶意输入用例集）：经 { categoryId?: unknown }
 * 超类型视图原样写入（PublishJobInput 可赋给它，安全的视图转换），
 * 值在类型上不再受限，测 Core 的运行时校验本身。
 */
function withUntrustedCategoryId(
  input: PublishJobInput,
  categoryId: unknown,
): PublishJobInput {
  (input as { categoryId?: unknown }).categoryId = categoryId;
  return input;
}

describe("publishJob", () => {
  it("账本分开记下 Secured Amount（= Job 价格）与 Service Fee 两笔", async () => {
    const { payments, marketplace } = await setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "搬一台冰箱下楼", lang: "zh-Hans" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
    });

    expect(job.status).toBe("open");

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      from: "REQUESTER:r1",
      to: `SECURED:${job.id}`,
      amount: 10_000,
      jobId: job.id,
    });
    // Service Fee 按所选 Category（plumbing 跟随全局，生效费率 5% + $0）：
    // 10000 × 5%（#2940）
    expect(entries[1]).toMatchObject({
      from: "REQUESTER:r1",
      to: "FEE",
      amount: 500,
    });

    // 收款意图一笔收 Job 价格 + Service Fee（#694：发布只创建意图，
    // 记账由 instantPayment 包装里的 confirmJobPayment 做）
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
    // 两笔条目都在发布时刻记账
    expect(entries.map((e) => e.at.getTime())).toEqual([
      NOW.getTime(),
      NOW.getTime(),
    ]);
  });

  it("首次付款收支付手续费（初始 270/30）：付款记录 12000/600/370、PaymentIntent 三项合计 12970、账本在 Service Fee 之后单独记一笔 PAYMENT_FEE（#2959）", async () => {
    const { repo, payments, marketplace } = await setup({
      zeroPaymentFee: false,
    });

    // 120 元的单：fee = 12000 × 5% = 600，paymentFee =
    // 12600 × 270‰ = 340.2 → 340 + 固定 30 = 370，合计 12970。
    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 12_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
    });
    expect(job.status).toBe("open");

    // 付款记录三项分开存（ADR 0004 价格透明）。
    const payment = await repo.getJobPayment(job.id);
    expect(payment).toMatchObject({
      price: 12_000,
      fee: 600,
      paymentFee: 370,
    });
    // PaymentIntent 一笔收三项合计，webhook 核对口径一致（#2958）。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 12_970 },
    ]);

    // 账本三笔：Secured Amount、Service Fee、Payment Fee，都在发布
    // 时刻记账；Payment Fee 那笔 from = REQUESTER、to = PAYMENT_FEE。
    const entries = await marketplace.getLedger();
    expect(entries.map((e) => [e.to, e.amount])).toEqual([
      [`SECURED:${job.id}`, 12_000],
      ["FEE", 600],
      ["PAYMENT_FEE", 370],
    ]);
    expect(entries[2]).toMatchObject({
      from: "REQUESTER:r1",
      to: "PAYMENT_FEE",
      amount: 370,
      jobId: job.id,
      memo: "Payment Fee",
    });
    expect(entries.map((e) => e.at.getTime())).toEqual([
      NOW.getTime(),
      NOW.getTime(),
      NOW.getTime(),
    ]);
  });

  it("支付手续费费率为 0：PaymentIntent 等于价格 + Service Fee，账本没有 PAYMENT_FEE 分录（#2959）", async () => {
    const { repo, payments, marketplace } = await setup({
      zeroPaymentFee: false,
    });
    await useZeroPaymentFee(repo);

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 12_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
    });
    expect(job.status).toBe("open");

    // 快照记 0/0，付款记录 paymentFee 为 0。
    expect(job.category?.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
    const payment = await repo.getJobPayment(job.id);
    expect(payment).toMatchObject({
      price: 12_000,
      fee: 600,
      paymentFee: 0,
    });
    // PaymentIntent 只收价格 + Service Fee。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 12_600 },
    ]);
    // 账本只有两笔：Secured Amount 与 Service Fee，没有 PAYMENT_FEE
    //（为 0 不写，平台承担）。
    const entries = await marketplace.getLedger();
    expect(entries.map((e) => [e.to, e.amount])).toEqual([
      [`SECURED:${job.id}`, 12_000],
      ["FEE", 600],
    ]);
  });

  it("不包 withInstantPayment：落 pendingPayment、只创建 PaymentIntent 不记账，Job 不进可抢列表（#694）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    // Job 落库为待付款：不发布，Worker 看不到
    expect(job.status).toBe("pendingPayment");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    // 记账与转 open 只由 confirmJobPayment 做：发布不动账、不扣款
    expect(await marketplace.getLedger()).toEqual([]);

    // 网关有一笔金额 = price + Service Fee、jobId 对得上的收款意图
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
    // 付款记录存了它的 id；price 与 fee 分开存（ADR 0004 价格透明）
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment).toMatchObject({
      price: 10_000,
      fee: 500,
      status: "pending",
      paymentIntentId: payments.paymentIntents[0].id,
    });
  });

  it("创建 PaymentIntent 失败：原错误照样抛出，Job 转 paymentFailed 不发布，Requester 收到通知（#694）", async () => {
    const { repo, payments, notifier, marketplace } = await setup({
      instantPayment: false,
    });

    payments.failNextPaymentIntent();
    await expect(
      marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
      }),
    ).rejects.toThrow(/createPaymentIntent failed/);

    const [job] = await repo.listJobs();
    assert(job !== undefined);
    expect(job.status).toBe("paymentFailed");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    // 不发布就不动钱：账本没有分录
    expect(await marketplace.getLedger()).toEqual([]);
    // 意图没建成，网关不留记录
    expect(payments.paymentIntents).toEqual([]);
    // 个人付款不写失败原因（#523 拆票决定 4）
    const failedPayment = await repo.getJobPayment(job.id);
    assert(failedPayment !== undefined);
    expect(failedPayment.failureReason).toBeUndefined();
    // jobPaymentFailed 通知由 failJobPayment 发（#518 验收 1）
    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
  });

  it("创建 PaymentIntent 失败后 failJobPayment 自己也出错：抛出的仍是网关的原错误，不被盖掉（#694）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    // failJobPayment 转 paymentFailed 时存储出错；它的报错只记日志。
    vi.spyOn(repo, "settleJobPayment").mockRejectedValue(
      new Error("settleJobPayment failed"),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    payments.failNextPaymentIntent();
    await expect(
      marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
      }),
    ).rejects.toThrow(/createPaymentIntent failed/);

    // 日志只写 jobId 与错误名，不写错误内容（不含个人数据）
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toMatch(/^failJobPayment after gateway error .+: Error$/);
    // 钱没动：账本没有分录
    expect(await marketplace.getLedger()).toEqual([]);
    log.mockRestore();
  });

  // 提交令牌（#1433）：形状合法的小写 UUID（表单层只认这个形状）。
  const submissionToken = "01234567-89ab-cdef-0123-456789abcdef";

  // #3415：假网关不包限流退避装饰器（marketplace.server.ts 只包真实
  // Stripe 分支），注入 1 次限流错误就等于「重试仍失败」。
  it("个人发布网关限流（重试仍失败）：Job 转 paymentFailed、原因 rate_limited，原错误照样抛出（#3415）", async () => {
    const { repo, payments, notifier, marketplace } = await setup({
      instantPayment: false,
    });

    payments.failNextPaymentIntents(1, new GatewayRateLimitedError());
    await expect(
      marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
      }),
    ).rejects.toThrow(GatewayRateLimitedError);

    const [job] = await repo.listJobs();
    assert(job !== undefined);
    expect(job.status).toBe("paymentFailed");
    const failedPayment = await repo.getJobPayment(job.id);
    assert(failedPayment !== undefined);
    expect(failedPayment.failureReason).toBe("rate_limited");
    // 限流时请求没被受理，网关不留意图记录
    expect(payments.paymentIntents).toEqual([]);
    // 只发一条 jobPaymentFailed（failJobPayment 发，这里不重复发）
    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
  });

  it("离线扣款网关限流：原因仍写 gateway_error，不写 rate_limited（#3415 只改个人路径）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    payments.failNextPaymentIntents(1, new GatewayRateLimitedError());

    await expect(
      marketplace.publishJob({
        ...publishInput("r1"),
        customer: savedMethod,
      }),
    ).rejects.toThrow(GatewayRateLimitedError);

    const [job] = await repo.listJobs();
    assert(job !== undefined);
    expect(job.status).toBe("paymentFailed");
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.failureReason).toBe("gateway_error");
  });

  it("同一提交令牌发布两次：只落一张 Job、建一个 PaymentIntent，两次返回同一张（#1433）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });

    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      submissionToken,
    });
    // 连点（同一令牌重提）：撞存储侧的唯一索引后按归属查回已有那张，
    // 不再调网关——不落新 Job、不建新 PaymentIntent。
    const second = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      submissionToken,
    });

    expect(second.id).toBe(first.id);
    expect(await repo.listJobs()).toHaveLength(1);
    expect(payments.paymentIntents).toHaveLength(1);
    // 撞令牌的分支在网关之前：第二次不再创建意图
    expect(payments.paymentIntents[0]?.jobId).toBe(first.id);
  });

  it("同一提交令牌并发发布两次（连点）：两次都成功、返回同一张 Job，只落一张、只建一个 PaymentIntent（#1433 验收补测）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });

    const [a, b] = await Promise.all([
      marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
        submissionToken,
      }),
      marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
        submissionToken,
      }),
    ]);

    expect(b.id).toBe(a.id);
    expect(await repo.listJobs()).toHaveLength(1);
    expect(payments.paymentIntents).toHaveLength(1);
    expect(payments.paymentIntents[0]?.jobId).toBe(a.id);
  });

  it("别人的提交令牌：抛 JobSubmissionDuplicateError，不落库、不建 PaymentIntent（#1433）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });

    await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      submissionToken,
    });

    await expect(
      marketplace.publishJob({
        ...publishInput("r2"),
        categoryId: "plumbing",
        submissionToken,
      }),
    ).rejects.toMatchObject({ name: "JobSubmissionDuplicateError" });

    expect(await repo.listJobs()).toHaveLength(1);
    expect(payments.paymentIntents).toHaveLength(1);
  });

  /** 离线扣款用的付款方式（#1125）：命令层从 Organization 读出来的形状。 */
  const savedMethod = { customerId: "cus_test", paymentMethodId: "pm_test" };

  it("离线扣款：网关按 Organization 的付款方式创建意图，Job 停在 pendingPayment，付款记录存下 customer（#1125）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    const spy = vi.spyOn(payments, "createPaymentIntent");

    // 用带 Service Fee 的 Category（plumbing 跟随全局，生效费率 5% + $0），
    // 价格和总额不相等，金额断言才能区分「只扣价格」和「价格 + Fee」
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      customer: savedMethod,
    });
    // mockRestore 会清调用记录，先取值再恢复
    const gatewayInput = spy.mock.calls[0]?.[0];
    spy.mockRestore();

    // 网关收到的 customer 原样传过去，金额 = 价格 + Service Fee：
    // 10000 + 10000 × 5% = 10500
    expect(gatewayInput).toMatchObject({
      jobId: job.id,
      amount: 10_500,
      customer: savedMethod,
    });
    // Fake 离线意图默认 processing：不在发布请求里结算，等 webhook 推进
    expect(job.status).toBe("pendingPayment");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("pending");
    // 发布那一刻用的付款方式存进付款记录（#523 拆票决定 3：重放读存值，
    // 不读 Organization 当前的卡）
    expect(payment.customer).toEqual(savedMethod);
  });

  it("离线扣款要求验证：先存 intent id 再转 paymentFailed，原因 requires_action，Requester 收到通知（#1125）", async () => {
    const { repo, payments, notifier, marketplace } = await setup({
      instantPayment: false,
    });
    payments.requireActionNextOffSessionPayment();

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      customer: savedMethod,
    });

    // 返回重新读出的 Job：状态已是 paymentFailed（#523 本票决定 1 A）
    expect(job.status).toBe("paymentFailed");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    // 钱没扣成：账本没有分录
    expect(await marketplace.getLedger()).toEqual([]);
    // intent id 先存进付款记录：带 intent 的 failJobPayment 才核对得上
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("failed");
    expect(payment.paymentIntentId).toBe(payments.paymentIntents[0].id);
    // 原因是白名单码，不是发卡行的原始 authentication_required
    expect(payment.failureReason).toBe("requires_action");
    // 通知由 failJobPayment 发（#518 验收 1）
    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
  });

  it("离线扣款被拒：原因记 card_declined，发卡行的原始 decline_code 不入库（#1125、#1245）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    payments.declineNextOffSessionPayment("insufficient_funds");

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      customer: savedMethod,
    });

    expect(job.status).toBe("paymentFailed");
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("failed");
    // 只写白名单码：原始码 insufficient_funds 不落库
    expect(payment.failureReason).toBe("card_declined");
    expect(JSON.stringify(payment)).not.toContain("insufficient_funds");
    expect(await marketplace.getLedger()).toEqual([]);
  });

  it("离线扣款网关抛错：原错误照样抛出，Job 转 paymentFailed、原因 gateway_error（#1125）", async () => {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    payments.failNextPaymentIntent();

    await expect(
      marketplace.publishJob({
        ...publishInput("r1"),
        customer: savedMethod,
      }),
    ).rejects.toThrow(/createPaymentIntent failed/);

    const [job] = await repo.listJobs();
    assert(job !== undefined);
    expect(job.status).toBe("paymentFailed");
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("failed");
    expect(payment.failureReason).toBe("gateway_error");
    // 付款记录存着本次要用的 customer / pm（#1125 验收）
    expect(payment.customer).toEqual(savedMethod);
    // 意图没建成，网关不留记录
    expect(payments.paymentIntents).toEqual([]);
  });

  it("离线扣款存 intent id 失败：不判失败，Job 留在 pendingPayment，failJobPayment 不调用（#523 决定 1 (c)）", async () => {
    const { repo, payments, notifier, marketplace } = await setup({
      instantPayment: false,
    });
    vi.spyOn(repo, "setJobPaymentIntent").mockRejectedValue(
      new Error("setJobPaymentIntent failed"),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      customer: savedMethod,
    });

    // 发布不抛错：意图已建好，Job 留在待付款，调度重放（#1127）与
    // webhook 兜底关联（#1126）负责找回
    expect(job.status).toBe("pendingPayment");
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("pending");
    expect(payment.paymentIntentId).toBeUndefined();
    expect(payment.customer).toEqual(savedMethod);
    // failJobPayment 调用 0 次：没有 jobPaymentFailed 通知
    expect(notifier.items).toEqual([]);
    // 网关上的意图还在
    expect(payments.paymentIntents).toHaveLength(1);
    // 日志只写 jobId 与错误名
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toMatch(/^setJobPaymentIntent .+: Error$/);
    log.mockRestore();
  });

  it.each([
    {
      label: "存储故障",
      error: () => new Error("saveJobAwaitingPayment failed"),
    },
    {
      label: "Category 在校验后被并发删除（外键失败）",
      error: () => new CategoryNotFoundError("plumbing"),
    },
  ])(
    "落库失败（$label）：错误抛出，网关不创建 PaymentIntent、不落任何 Job（#694）",
    async ({ error }) => {
      const { repo, payments, marketplace } = await setup({
        instantPayment: false,
      });
      vi.spyOn(repo, "saveJobAwaitingPayment").mockImplementationOnce(() =>
        Promise.reject(error()),
      );

      await expect(
        marketplace.publishJob({
          ...publishInput("r1"),
          categoryId: "plumbing",
        }),
      ).rejects.toThrow();

      // 先落库后创建意图：落库失败时网关什么都没发生（#518 验收 2）
      expect(payments.paymentIntents).toEqual([]);
      expect(await repo.listJobs()).toEqual([]);
      expect(await marketplace.getLedger()).toEqual([]);
    },
  );

  it("非整数金额被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = await setup();

    // 不传 categoryId：价格校验在 Category 之前，仍先抛价格错误。
    await expect(
      marketplace.publishJob(
        withoutCategoryId({ ...publishInput("r1"), price: 100.5 }),
      ),
    ).rejects.toThrow(/integer cents/);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  // 单张 Job 价格上限（#168 打回 1）：扣款前拒绝，防止巨额订单跑完
  // fake 网关才在入库时 500。超限走 Core 抛错，路由层在表单解析时
  // 先一步映射成 400 字段错误。
  it("单张 Job 价格超过上限：扣款前拒绝，不写库不记账", async () => {
    const { repo, payments, marketplace } = await setup();

    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: MAX_JOB_PRICE_CENTS + 1,
        categoryId: "plumbing",
        timeWindow: validTimeWindow(),
      }),
    ).rejects.toThrow(/job price/);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("Job 价格恰好等于上限：照常发布（含边界值本身）", async () => {
    const { payments, marketplace } = await setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: MAX_JOB_PRICE_CENTS,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
    });

    expect(job.status).toBe("open");
    // 上限 NZ$1,000,000 + 生效 Service Fee（5% + $0）：一笔收全。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 105_000_000 },
    ]);
  });

  it("单张付款上限：价格 + Service Fee 超过上限在落库前拒绝，不写库、不创建 PaymentIntent（#866）", async () => {
    const { repo, payments, marketplace } = await setup();

    // 价格 10_000 + 生效 Service Fee（5% + $0）= 10_500，
    // 上限 10_499：超 1 分也要拒。
    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        categoryId: "plumbing",
        timeWindow: validTimeWindow(),
        paymentLimitCents: 10_499,
      }),
    ).rejects.toThrow(PaymentLimitExceededError);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("单张付款上限恰好等于价格 + Service Fee：照常发布（含边界值本身，#866）", async () => {
    const { payments, marketplace } = await setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
      paymentLimitCents: 10_500,
    });

    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
  });

  it("价格 + Service Fee 未超上限、加上支付手续费后超限：抛 PaymentLimitExceededError，不写库、不创建 PaymentIntent（#2959）", async () => {
    const { repo, payments, marketplace } = await setup({
      zeroPaymentFee: false,
    });

    // 10000 + 500 = 10500 未超；paymentFee = 10500 × 270‰ = 283.5 →
    // 284 + 30 = 314，三项合计 10814。上限 10813：差 1 分也要拒。
    await expect(
      marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        categoryId: "plumbing",
        timeWindow: validTimeWindow(),
        paymentLimitCents: 10_813,
      }),
    ).rejects.toThrow(PaymentLimitExceededError);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("三项合计恰好等于上限：照常发布（含边界值本身，#2959）", async () => {
    const { payments, marketplace } = await setup({ zeroPaymentFee: false });

    // 10000 + 500 + 314 = 10814 = 上限：等于放行。
    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
      paymentLimitCents: 10_814,
    });

    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_814 },
    ]);
  });

  it("不带单张付款上限（undefined）：不限额，顶格价格照常发布（#866）", async () => {
    const { payments, marketplace } = await setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
      paymentLimitCents: undefined,
    });

    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
  });

  it("负数金额被拒", async () => {
    const { payments, marketplace } = await setup();

    // 不传 categoryId：价格校验在 Category 之前，仍先抛价格错误。
    await expect(
      marketplace.publishJob(
        withoutCategoryId({ ...publishInput("r1"), price: -100 }),
      ),
    ).rejects.toThrow(/>= 0/);

    expect(payments.paymentIntents).toEqual([]);
  });

  it("开始时间晚于发布时刻 60 天时被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = await setup();
    const day = 24 * 60 * 60 * 1000;
    const start = new Date(NOW.getTime() + 61 * day);

    const rejected = marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: ZERO_FEE_CATEGORY_ID,
      timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
    });
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "start",
      code: "startTooFar",
    });
    await expect(rejected).rejects.toThrow(/60 days/);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("开始时间早于发布时刻时被拒，不扣款、不写账本、不保存 Job", async () => {
    const { repo, payments, marketplace } = await setup();
    const start = new Date(NOW.getTime() - 60 * 60 * 1000);

    const rejected = marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: ZERO_FEE_CATEGORY_ID,
      timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
    });
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "start",
      code: "startInPast",
    });
    await expect(rejected).rejects.toThrow(/in the past/);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("开始时间等于发布时刻时可发布（边界）", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: ZERO_FEE_CATEGORY_ID,
      timeWindow: {
        start: NOW,
        end: new Date(NOW.getTime() + 4 * 60 * 60 * 1000),
      },
    });

    expect(job.status).toBe("open");
  });

  it("开始时间不晚于发布时刻 60 天时可发布（边界）", async () => {
    const { marketplace } = await setup();
    const day = 24 * 60 * 60 * 1000;
    const start = new Date(NOW.getTime() + 60 * day);

    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      categoryId: ZERO_FEE_CATEGORY_ID,
      timeWindow: { start, end: new Date(start.getTime() + 4 * 60 * 60 * 1000) },
    });

    expect(job.status).toBe("open");
  });

  it("开始不早于结束时被拒，不扣款、不写账本", async () => {
    const { repo, payments, marketplace } = await setup();
    const start = validTimeWindow().start;

    for (const end of [start, new Date(start.getTime() - 1)]) {
      const rejected = marketplace.publishJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        categoryId: ZERO_FEE_CATEGORY_ID,
        timeWindow: { start, end },
      });
      await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
      await expect(rejected).rejects.toMatchObject({
        field: "end",
        code: "endNotAfterStart",
      });
      await expect(rejected).rejects.toThrow(/start.*before.*end/);
    }

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("带地址发布后，getJob / listOpenJobs 读回四个地址字段；不带地址照旧", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      address: {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
    });

    expect(job.addressStreet).toBe("2/15 Queen St");
    expect(job.addressSuburb).toBe("Ōtāhuhu");
    expect(job.addressCity).toBe("Auckland");
    expect(job.addressPostcode).toBe("1062");

    const read = await marketplace.getJob(job.id);
    expect(read).toMatchObject({
      addressStreet: "2/15 Queen St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    });
    const open = await marketplace.listOpenJobs();
    expect(
      open.find((candidate) => candidate.id === job.id),
    ).toMatchObject({ addressPostcode: "1062" });

    // 不带地址的发布照旧可用，读回没有地址字段。
    const bare = await marketplace.publishJob(publishInput("r2"));
    expect(bare.status).toBe("open");
    expect(await marketplace.getJob(bare.id)).not.toHaveProperty("addressStreet");
  });

  it("地址非法被拒，不扣款、不写账本、不保存 Job", async () => {
    const { repo, payments, marketplace } = await setup();

    const invalidAddresses = [
      // suburb 没给：四个字段要么都给、要么都不给
      {
        street: "2/15 Queen St",
        suburb: undefined,
        city: "Auckland",
        postcode: "1062",
      },
      // suburb 只有空白
      { street: "2/15 Queen St", suburb: "   ", city: "Auckland", postcode: "1062" },
      // 邮编是全角数字（非 ASCII 近形字符）
      {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "１０６２",
      },
      // 街道含控制字符
      {
        street: "2/15 Queen\tSt",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
      // 邮编 5 位（#191：位数边界）
      {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "12345",
      },
    ];
    for (const address of invalidAddresses) {
      await expect(
        marketplace.publishJob({ ...publishInput("r1"), address }),
      ).rejects.toThrow(/address\./);
    }

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("发布成功与失败都不向 console 输出地址（隐私数据，#40）", async () => {
    const { marketplace } = await setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        address: {
          street: "2/15 Secret Queen St",
          suburb: "Secret-Ōtāhuhu",
          city: "Auckland",
          postcode: "1062",
        },
      });
      expect(job.addressStreet).toBe("2/15 Secret Queen St");

      await expect(
        marketplace.publishJob({
          ...publishInput("r2"),
          address: {
            street: "2/15 Secret Queen St",
            suburb: "Secret-Ōtāhuhu",
            city: "Auckland",
            postcode: "Secret-1062",
          },
        }),
      ).rejects.toThrow(/address\./);

      for (const spy of [log, error, warn]) {
        for (const args of spy.mock.calls) {
          const text = args.map(String).join(" ");
          expect(text).not.toContain("Secret");
          expect(text).not.toContain("Queen");
          expect(text).not.toContain("Ōtāhuhu");
          expect(text).not.toContain("1062");
        }
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("带有效 categoryId 发布：Job 存该 Category 的参数快照，Service Fee 按快照费率算", async () => {
    const { payments, repo, marketplace } = await setup({
      zeroPaymentFee: false,
    });

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    // PRESET_CATEGORIES 里 plumbing：跟随全局（#2884）→ Service Fee 按
    // 生效的全局费率 5% + $0（#2940），Call-out $80、质保 90 天；
    // priceGuide 占位为空不写键；预置接单所需 plumber（#717）。
    // 支付手续费快照（#2939）：初始全局费率 270/30。
    expect(job.category).toEqual({
      categoryId: "plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 0 },
      evidenceType: "before-after",
      requiredCredential: "plumber",
      paymentFeeRate: { bps: 270, fixed: 30 },
    });
    // Service Fee = 10000 × 5% 四舍五入 + 0 = 500
    const entries = await marketplace.getLedger();
    expect(entries.find((entry) => entry.memo === "Service Fee")).toMatchObject({
      amount: 500,
    });
    // 收款意图一笔收三项合计：10000 + 500 + paymentFee（10500 按
    // 初始 270/30：283.5 → 284 + 30 = 314）= 10814（#2959）
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_814 },
    ]);

    // 之后修改 Category 参数，已发布 Job 读回的快照不变
    const plumbing = await repo.getCategory("plumbing");
    assert(plumbing !== undefined);
    await repo.saveCategory({
      ...plumbing,
      serviceFeeRate: { bps: 1_000, fixed: 0 },
    });
    const reread = await marketplace.getJob(job.id);
    expect(reread?.category).toEqual(job.category);
  });

  it("全局费率排期到点前后发布的 Job：快照支付手续费分别 270/30 与 300/50，Service Fee 分别 500/0 与 600/0，已发布的读回不变（#2939、#2940）", async () => {
    const { clock, repo, marketplace } = await setup({
      zeroPaymentFee: false,
    });

    // 追加一条排期（排期只追加，repo 层不做校验）：到点后全局支付
    // 手续费改 300/50、Service Fee 改 600/0。plumbing 跟随全局（#2884），
    // 两种费率都按发布时刻生效的值写进快照（#2939 / #2940）。
    const effectiveFrom = new Date(NOW.getTime() + 60 * 60_000);
    await repo.appendFeeRateSchedule({
      effectiveFrom,
      rates: {
        serviceFee: { bps: 600, fixed: 0 },
        paymentFee: { bps: 300, fixed: 50 },
      },
      createdAt: clock.now(),
    });

    // 到点前发布：快照按当前生效的 270/30、500/0 写入。
    const before = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    expect(before.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
    expect(before.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });

    // 过了生效时刻发布：快照按新费率写入。
    clock.advance(2 * 60 * 60_000);
    const after = await marketplace.publishJob({
      ...publishInput("r2"),
      categoryId: "plumbing",
    });
    expect(after.category?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
    expect(after.category?.serviceFeeRate).toEqual({ bps: 600, fixed: 0 });

    // 之前那张读回不变：发布后改排期不影响已发布的 Job。
    const reread = await marketplace.getJob(before.id);
    expect(reread?.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
    expect(reread?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });

    // Service Fee 各按自己快照的费率算：10_000 × 5% = 500、10_000 × 6% = 600。
    const entries = await marketplace.getLedger();
    const fees = entries.filter((entry) => entry.memo === "Service Fee");
    expect(fees.map((fee) => fee.amount)).toEqual([500, 600]);
  });

  // 验收 2（#2940）：财务把全局 Service Fee 排期改成 0，到点后新发布的
  // Job Service Fee 为 0；之前发布的 Job 快照不变，改价重算仍按旧费率。
  it("全局 Service Fee 排期改 0：到点后新发布的 Job Service Fee 为 0，先发布的快照不变、改价仍按旧费率（#2940）", async () => {
    const { clock, repo, marketplace } = await setup({
      zeroPaymentFee: false,
    });

    const effectiveFrom = new Date(NOW.getTime() + 60 * 60_000);
    await repo.appendFeeRateSchedule({
      effectiveFrom,
      rates: {
        serviceFee: { bps: 0, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdAt: clock.now(),
    });

    const before = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    expect(before.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });

    clock.advance(2 * 60 * 60_000);
    const after = await marketplace.publishJob({
      ...publishInput("r2"),
      categoryId: "plumbing",
    });
    expect(after.category?.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });

    // 先发布的读回不变：之后排期生效不影响已发布的 Job。
    const reread = await marketplace.getJob(before.id);
    expect(reread?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });

    // 改价重算按快照里的旧费率：10_000 → 12_000，Service Fee 补 600
    // （12_000 × 5%），不是按新全局费率算出 0。
    await marketplace.changeJobPrice("r1", before.id, 12_000);
    const feeEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.memo === "Service Fee",
    );
    expect(feeEntries.reduce((sum, entry) => sum + entry.amount, 0)).toBe(600);
  });

  // FEE-009：Service Fee 为 0 的首次付款只写 Secured Amount 一笔，不写
  // 金额 0 的 Service Fee 分录——口径与 Payment Fee、Top-up、退款一致，
  // 运营资金流水不再出现「Service fee NZ$0.00」行。
  it("零费率 Category 首次付款只写 Secured Amount 一笔：Service Fee 为 0 不写 FEE 分录（FEE-009）", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob({ ...publishInput("r1") });
    expect(job.category?.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });

    // Fake 网关立即到账（#693）：发布即确认付款并记账
    const entries = await marketplace.getLedger();
    expect(entries.map((entry) => [entry.memo, entry.amount])).toEqual([
      ["Secured Amount", 10_000],
    ]);
    expect(entries.filter((entry) => entry.memo === "Service Fee")).toEqual([]);
  });

  // 验收 1 后半（#2940）：单独设置 6% + $0.50 的 Category，Service Fee
  // 不看全局费率，按自己的费率算。
  it("单独设置 600/50 的 Category：发布 120 元 Job 的 Service Fee 为 770 分（#2940）", async () => {
    const { repo, marketplace, payments } = await setup({
      zeroPaymentFee: false,
    });

    const houseCleaning = await repo.getCategory("house-cleaning");
    assert(houseCleaning !== undefined);
    await repo.saveCategory({
      ...houseCleaning,
      serviceFeeRate: { bps: 600, fixed: 50 },
      feeFollowsGlobal: false,
    });

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "house-cleaning",
      price: 12_000,
    });
    expect(job.category?.serviceFeeRate).toEqual({ bps: 600, fixed: 50 });
    expect(job.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
    const entries = await marketplace.getLedger();
    expect(entries.find((entry) => entry.memo === "Service Fee")).toMatchObject({
      amount: 770,
    });
    // PaymentIntent 收三项合计：12000 + 770 + paymentFee（12770 按
    // 初始 270/30：344.79 → 345 + 30 = 375）= 13145（#2959）
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 13_145 },
    ]);
  });

  // 验收 2（#3044）：Category 关闭支付手续费（paymentFeeMode off，#3042）
  // 时，发布快照显式写 0/0，发单、Price Change Top-up、Variation 批准
  // 三处补付/首付的 paymentFee 都是 0（本就读快照，不用改）；同价跟随
  // 全局的单仍按当时生效的全局费率收——默认配置 120 元单 Service Fee
  // 600、支付手续费 370、合计 12970 的对照就在本用例里。
  it("Category 关闭支付手续费：发单、Top-up、Variation 批准的 paymentFee 都是 0，跟随全局的同价单仍按全局收（#3044）", async () => {
    const { repo, marketplace, payments, clock } = await setup({
      zeroPaymentFee: false,
    });

    // plumbing 关闭支付手续费；house-cleaning 保持跟随全局做对照。
    const plumbing = await repo.getCategory("plumbing");
    assert(plumbing !== undefined);
    await repo.saveCategory({ ...plumbing, paymentFeeMode: "off" });

    // 发单：120 元单 Service Fee 600、支付手续费 0，PI 合计 12600。
    const offJob = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
      categoryId: "plumbing",
    });
    expect(offJob.category?.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
    expect(await repo.getJobPayment(offJob.id)).toMatchObject({
      price: 12_000,
      fee: 600,
      paymentFee: 0,
    });
    expect(payments.paymentIntents.find((i) => i.jobId === offJob.id)).toMatchObject({
      jobId: offJob.id,
      amount: 12_600,
    });
    // 账本只有 Secured Amount 与 Service Fee 两笔，没有 PAYMENT_FEE。
    expect((await marketplace.getLedger()).map((entry) => entry.to)).toEqual([
      `SECURED:${offJob.id}`,
      "FEE",
    ]);

    // 对照：跟随全局的 house-cleaning 同价单仍按 270/30 收 370、合计 12970。
    const followJob = await marketplace.publishJob({
      ...publishInput("r2"),
      price: 12_000,
      categoryId: "house-cleaning",
    });
    expect(followJob.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
    expect(await repo.getJobPayment(followJob.id)).toMatchObject({
      price: 12_000,
      fee: 600,
      paymentFee: 370,
    });
    expect(payments.paymentIntents.find((i) => i.jobId === followJob.id)).toMatchObject({
      jobId: followJob.id,
      amount: 12_970,
    });

    // Price Change Top-up：12000 → 15000，价差 3000、Fee 差额 150，
    // 支付手续费按快照 0/0 算出 0（对照跟随全局的 115，#2964）。
    clock.advance(60_000);
    const changed = await marketplace.changeJobPrice("r1", offJob.id, 15_000);
    expect(changed.kind).toBe("changed");
    const [topUp] = await topUpsOf(repo, offJob.id);
    assert(topUp !== undefined);
    expect(topUp).toMatchObject({ amount: 3_000, fee: 150, paymentFee: 0 });
    expect(
      payments.paymentIntents.find((i) => i.topUpId === topUp.id),
    ).toMatchObject({ topUpId: topUp.id, amount: 3_150 });

    // Variation 批准：追加 2_500、Variation Service Fee 只收比例 125，
    // 支付手续费按快照 0/0 算出 0（对照跟随全局的 101，#2965）。
    await grantPlumberCredential(repo);
    const grabbed = await marketplace.grab("w1", offJob.id);
    clock.set(checkInOpensAt(offJob.timeWindow));
    const assignment = await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", grabbed.id, {
      amount: 2_500,
      note: { text: "Stairs involved, needs a second mover", lang: "en" },
    });
    const approved = await marketplace.approveVariation("r1", assignment.id);
    expect(approved.kind).toBe("approved");
    const [variationTopUp] = (await topUpsOf(repo, offJob.id)).filter(
      (candidate) => candidate.kind === "variation",
    );
    assert(variationTopUp !== undefined);
    expect(variationTopUp).toMatchObject({
      amount: 2_500,
      fee: 125,
      paymentFee: 0,
    });
    expect(
      payments.paymentIntents.find((i) => i.topUpId === variationTopUp.id),
    ).toMatchObject({ topUpId: variationTopUp.id, amount: 2_625 });

    // 全程只有跟随全局那笔首付款记了 PAYMENT_FEE 分录（370）。
    const paymentFeeEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "PAYMENT_FEE",
    );
    expect(paymentFeeEntries.map((entry) => [entry.jobId, entry.amount])).toEqual([
      [followJob.id, 370],
    ]);
  });

  // 验收复核（#3044，ADR 0033 §5）：补付只读发布快照——发单后全局排期
  // 改成 0/0（即「关」）、Category 改成自定义费率，已发布 Job 的加价 Top-up
  // 仍按快照的 270/30 收；之后新发的单按 Category 自定义费率快照（自定义
  // 不受全局 0/0 影响）；快照没有 paymentFeeRate 键的旧 Job 补付手续费为 0。
  it("发单后改全局排期与 Category 费率：已发布 Job 加价仍按快照 270/30，新单按自定义快照，旧快照补付手续费为 0（#3044）", async () => {
    const { repo, marketplace, payments, clock } = await setup({
      zeroPaymentFee: false,
    });
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
      categoryId: "plumbing",
    });
    expect(job.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
    const legacy = await marketplace.publishJob({
      ...publishInput("r2"),
      price: 12_000,
      categoryId: "plumbing",
    });
    const { paymentFeeRate: _dropped, ...legacySnapshot } = legacy.category!;
    await repo.updateJob({ ...legacy, category: legacySnapshot });

    await repo.appendFeeRateSchedule({
      effectiveFrom: clock.now(),
      rates: {
        serviceFee: { bps: 500, fixed: 0 },
        paymentFee: { bps: 0, fixed: 0 },
      },
      createdAt: clock.now(),
    });
    const plumbing = await repo.getCategory("plumbing");
    assert(plumbing !== undefined);
    await repo.saveCategory({
      ...plumbing,
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 900, fixed: 90 },
    });
    clock.advance(60_000);

    // 12000 → 15000：基数 3000 + 150 = 3150，× 2.7% = 85.05 → 85，+ 30 = 115。
    expect((await marketplace.changeJobPrice("r1", job.id, 15_000)).kind).toBe(
      "changed",
    );
    const [topUp] = await topUpsOf(repo, job.id);
    expect(topUp).toMatchObject({ amount: 3_000, fee: 150, paymentFee: 115 });
    expect(
      payments.paymentIntents.find((i) => i.topUpId === topUp!.id),
    ).toMatchObject({ amount: 3_265 });

    // 旧快照（无键）：同样加价，补付手续费为 0。
    expect(
      (await marketplace.changeJobPrice("r2", legacy.id, 15_000)).kind,
    ).toBe("changed");
    const [legacyTopUp] = await topUpsOf(repo, legacy.id);
    expect(legacyTopUp).toMatchObject({ amount: 3_000, fee: 150, paymentFee: 0 });

    // 改配置后新发的单：按 Category 自定义 900/90 快照，12600 × 9% = 1134 + 90。
    const fresh = await marketplace.publishJob({
      ...publishInput("r3"),
      price: 12_000,
      categoryId: "plumbing",
    });
    expect(fresh.category?.paymentFeeRate).toEqual({ bps: 900, fixed: 90 });
    expect(await repo.getJobPayment(fresh.id)).toMatchObject({
      paymentFee: 1_224,
    });
  });

  it("未传 categoryId 被拒：抛 categoryRequired，不扣款、不写账本、不保存 Job", async () => {
    const { repo, payments, marketplace } = await setup();

    const rejected = marketplace.publishJob(
      withoutCategoryId(publishInput("r1")),
    );
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "categoryId",
      code: "categoryRequired",
    });
    await expect(rejected).rejects.toThrow(/categoryId is required/);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("categoryId 不存在、已停用或空串时被拒：抛 categoryUnavailable，不扣款、不写账本、不保存 Job", async () => {
    const { repo, payments, marketplace } = await setup();

    const gasfitting = await repo.getCategory("gasfitting");
    assert(gasfitting !== undefined);
    await repo.saveCategory({ ...gasfitting, active: false });

    for (const categoryId of ["no-such-category", "gasfitting", ""]) {
      const rejected = marketplace.publishJob({
        ...publishInput("r1"),
        categoryId,
      });
      await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
      await expect(rejected).rejects.toMatchObject({
        field: "categoryId",
        code: "categoryUnavailable",
      });
    }

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("用 createCategory 新建的类目可直接发布：Job 快照存新建类目的参数（#363）", async () => {
    const { repo, marketplace } = await setup({ zeroPaymentFee: false });

    // createCategory 能建出来的 id 一定过 CATEGORY_ID 白名单（#364 的
    // 新增页按同一条规则校验）。
    const id = `test-${crypto.randomUUID()}`;
    expect(CATEGORY_ID.test(id)).toBe(true);
    const category: Category = {
      id,
      sortOrder: 902,
      callOutFee: 6_000,
      minPhotos: 4,
      priceGuide: { min: 9_000, max: 30_000 },
      names: { en: "Fridge hauling", "zh-CN": "冰箱搬运" },
      warrantyDays: 21,
      serviceFeeRate: { bps: 400, fixed: 50 },
      evidenceType: "before-after",
      active: true,
      // NOT NULL 列（#2544）：createCategory 读回总是带值，显式写 30 才能整对象相等。
      noShowGraceMinutes: 30,
    };
    expect(await repo.createCategory(category)).toEqual({
      ok: true,
      category,
    });

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: id,
    });
    // 快照整对象相等含支付手续费费率：本用例比对 snapshotOf(category)
    // 的形状（缺省费率 270/30），不追加 0/0 排期。
    expect(job.category).toEqual(snapshotOf(category));
  });
});

// 候选 Worker 的基准资料（照 worker-visibility.test.ts 的 baseProfile）：
// 家在 Mount Eden / Auckland，离基准 Job 的 Ōtāhuhu 约 10.51 km，半径 15
// 在 Service Area 内、半径 10 在外；categoryIds 带 publishInput 的
// test-zero-fee，Job 不要求 Equipment，空列表即满足。
// （#745 起提到模块层：publishJob 开放阶段与 changeJobPrice 重开共用。）
function candidateProfile(
  overrides: Partial<WorkerProfile> = {},
): WorkerProfile {
  return {
    userId: "w-cand",
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: [ZERO_FEE_CATEGORY_ID],
    equipment: [],
    ...overrides,
  };
}

/** 基准 Job：publishInput 加 Ōtāhuhu 地址，候选可见性按它判定（ADR 0009）。 */
function candidateJobInput(): PublishJobInput {
  return {
    ...publishInput("r1"),
    address: {
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
  };
}

// 四档门槛归零、senior / certified 要求 Credential 的规则（写法照
// 「并发上限按 tier_rules 即时生效」#482 的 saveTierRules 用例）：
// 持有效 Credential 的 Worker 判到 certified（senior / certified 都算
// Priority 候选），没有 Credential 的最高 skilled，不会跟着变候选。
// 改过规则的用例在 finally 恢复默认。
function credentialGatedTierRules(): TierRule[] {
  return DEFAULT_TIER_RULES.map((rule) => ({
    ...rule,
    minCompletedJobs: 0,
    minAverageRating: null,
    requiresCredential: rule.tier === "senior" || rule.tier === "certified",
  }));
}

/** 给 Worker 一条有效（未过期）的 verified Credential：判到 certified。 */
async function grantCertifiedCredential(
  repo: InMemoryRepository,
  workerId: string,
  id: string,
): Promise<void> {
  await repo.createWorkerCredential({
    id,
    workerId,
    typeId: "electrician",
    licenceNumber: `EW-${id}`,
    photoRef: `photo-${id}`,
    status: "verified",
    expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
    reviewedBy: "operator-1",
    reviewedAt: NOW,
    submittedAt: NOW,
  });
}

/**
 * #1611：判「有没有 Priority 候选」不逐人查 Tier 输入。spy 装在 run
 * 之前（发布、加价重开都在 run 里发生），断言逐人的两个读取 0 次、
 * 批量读取恰好 1 次。判定查到一个候选就停，所以用例要让不算候选的
 * 人排在候选前面，否则逐人查也会只查一次就返回。
 */
async function expectTierInputsReadInBatch(
  repo: InMemoryRepository,
  run: () => Promise<void>,
): Promise<void> {
  const perWorker = [
    vi.spyOn(repo, "workerTierStats"),
    vi.spyOn(repo, "listWorkerCredentials"),
  ];
  const batch = vi.spyOn(repo, "listWorkerTierInputs");
  try {
    await run();
    for (const read of perWorker) {
      expect(read).not.toHaveBeenCalled();
    }
    expect(batch).toHaveBeenCalledTimes(1);
  } finally {
    for (const read of [...perWorker, batch]) read.mockRestore();
  }
}

// 期望值统一按 computeOpenPhases（#736）算：发布时刻 NOW、Time Window
// 开始 12-09 08:00——24 小时 lead，40 分钟的阶段不触发压缩。
function expectedPhase(
  config: OpenPhaseConfig,
  hasFavoriteCandidates: boolean,
  hasPriorityCandidates: boolean,
): JobOpenPhase {
  return computeOpenPhases({
    publishedAt: NOW,
    timeWindowStart: validTimeWindow().start,
    config,
    hasFavoriteCandidates,
    hasPriorityCandidates,
  });
}

describe("publishJob 开放阶段（#741）", () => {
  it("两类候选都有：记录等于 computeOpenPhases 按当时（默认）配置算出的结果——favorite 30 分钟、顺接 Priority 10 分钟", async () => {
    const { repo, marketplace } = await setup();
    // r1 的 favorite：可见（半径 15 > 10.51 km）。
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");
    try {
      // w-senior：可见 + 有效 Credential，判到 certified。
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
      await grantCertifiedCredential(repo, "w-senior", "wc-741-a");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      const phase = await repo.getJobOpenPhase(job.id);
      expect(phase).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, true),
      );
      // 绝对时刻锚定（#15 的默认口径）：NOW 起算，不压缩。
      expect(phase?.favoriteUntil).toEqual(
        new Date(NOW.getTime() + 30 * 60_000),
      );
      expect(phase?.priorityUntil).toEqual(
        new Date(NOW.getTime() + 40 * 60_000),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("Operator 改配置后，新发布的 Job 用新值，已发布的不变", async () => {
    const { repo, marketplace } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
      await grantCertifiedCredential(repo, "w-senior", "wc-741-b");
      await repo.saveTierRules(credentialGatedTierRules());

      const before = await marketplace.publishJob(candidateJobInput());

      const newConfig = { favoriteMinutes: 45, priorityMinutes: 20 };
      await repo.saveOpenPhaseConfig(newConfig);
      const after = await marketplace.publishJob(candidateJobInput());

      // 新 Job 按发布当时的配置算：45 + 20 = 65 分钟 < 24 小时 lead，不压缩。
      const phase = await repo.getJobOpenPhase(after.id);
      expect(phase).toEqual(expectedPhase(newConfig, true, true));
      expect(phase?.favoriteUntil).toEqual(
        new Date(NOW.getTime() + 45 * 60_000),
      );
      expect(phase?.priorityUntil).toEqual(
        new Date(NOW.getTime() + 65 * 60_000),
      );
      // 已发布的 Job 不跟着配置变：仍是默认配置算出的记录。
      expect(await repo.getJobOpenPhase(before.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, true),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
      await repo.saveOpenPhaseConfig({ ...DEFAULT_OPEN_PHASE_CONFIG });
    }
  });

  it("只有 Priority 候选：Favorite 专属期被跳过，Priority Window 顺接发布时刻", async () => {
    const { repo, marketplace } = await setup();
    try {
      // 没人被 r1 标 favorite：专属期跳过。
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
      await grantCertifiedCredential(repo, "w-senior", "wc-741-c");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      const phase = await repo.getJobOpenPhase(job.id);
      expect(phase).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );
      expect(phase?.favoriteUntil).toEqual(new Date(NOW.getTime()));
      expect(phase?.priorityUntil).toEqual(
        new Date(NOW.getTime() + 10 * 60_000),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("两类候选都没有：两段都为 0，发布即公开", async () => {
    const { repo, marketplace } = await setup();
    const job = await marketplace.publishJob(candidateJobInput());

    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
    );
    expect(phase).toEqual({
      favoriteUntil: new Date(NOW.getTime()),
      priorityUntil: new Date(NOW.getTime()),
    });
  });

  it("Favorite 不在 Service Area 内：不算候选，两段都为 0", async () => {
    const { repo, marketplace } = await setup();
    // 半径 10 < 10.51 km：Mount Eden 看不到 Ōtāhuhu 的 Job（ADR 0009）。
    await repo.saveWorkerProfile(
      candidateProfile({ userId: "w-far", radiusKm: 10 }),
    );
    await repo.setRequesterMark("r1", "w-far", "favorite");

    const job = await marketplace.publishJob(candidateJobInput());

    expect(await repo.getJobOpenPhase(job.id)).toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
    );
  });

  it("可见的 certified Worker 被 owner 标 block：不算 Priority 候选，block 标记也不算 Favorite", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-blocked" }));
      await grantCertifiedCredential(repo, "w-blocked", "wc-741-d");
      await repo.setRequesterMark("r1", "w-blocked", "block");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("算或写开放阶段出错：发布照常完成（创建 PaymentIntent、付款转 open），只是没有阶段记录（#742 按直接公开处理）", async () => {
    const { repo, payments, marketplace } = await setup();
    const saveJobOpenPhase = repo.saveJobOpenPhase.bind(repo);
    repo.saveJobOpenPhase = () => Promise.reject(new Error("db down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const job = await marketplace.publishJob(candidateJobInput());

      expect(payments.paymentIntents).toMatchObject([{ jobId: job.id }]);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.getJobOpenPhase(job.id)).toBeUndefined();
      // 日志只有 jobId 与错误名。
      expect(errors).toHaveBeenCalledWith(
        `open phase for new job ${job.id}: Error`,
      );
    } finally {
      errors.mockRestore();
      repo.saveJobOpenPhase = saveJobOpenPhase;
    }
  });

  it("Credential 已过期的 Worker 判不到 certified：不算 Priority 候选", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-expired" }));
      await repo.createWorkerCredential({
        id: "wc-741-x",
        workerId: "w-expired",
        typeId: "electrician",
        licenceNumber: "EW-x",
        photoRef: "photo-x",
        status: "verified",
        expiresAt: new Date(NOW.getTime() - 1),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("certified Worker 不在 Service Area 内：不算 Priority 候选", async () => {
    const { repo, marketplace } = await setup();
    try {
      // 半径 10 < 10.51 km：看不到这张 Job（ADR 0009）。
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-far-cert", radiusKm: 10 }),
      );
      await grantCertifiedCredential(repo, "w-far-cert", "wc-741-f");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("Tier 档位：senior 算 Priority 候选，skilled 不算", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-tier" }));
      // 只有 certified 要求 Credential：没有 Credential 的 Worker 判到 senior。
      const seniorReachable = DEFAULT_TIER_RULES.map((rule) => ({
        ...rule,
        minCompletedJobs: 0,
        minAverageRating: null,
        requiresCredential: rule.tier === "certified",
      }));
      await repo.saveTierRules(seniorReachable);
      const asSenior = await marketplace.publishJob(candidateJobInput());
      expect(await repo.getJobOpenPhase(asSenior.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );

      // senior 也要求 Credential：同一个人只到 skilled。
      await repo.saveTierRules(credentialGatedTierRules());
      const asSkilled = await marketplace.publishJob(candidateJobInput());
      expect(await repo.getJobOpenPhase(asSkilled.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("Time Window 开始前不足两段时长：按发布处传入的 Time Window 开始时刻压缩", async () => {
    const { repo, marketplace } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");
    // 开始在发布后 1 小时 20 分钟，结束远在之后：只有用 start 才会压缩。
    const start = new Date(NOW.getTime() + 80 * 60_000);
    const end = new Date(NOW.getTime() + 24 * 3600_000);
    const job = await marketplace.publishJob({
      ...candidateJobInput(),
      timeWindow: { start, end },
    });

    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toEqual(
      computeOpenPhases({
        publishedAt: NOW,
        timeWindowStart: start,
        config: DEFAULT_OPEN_PHASE_CONFIG,
        hasFavoriteCandidates: true,
        hasPriorityCandidates: false,
      }),
    );
    expect(phase).not.toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false),
    );
  });

  it("Requester 自己有匹配资料且判到 certified：不算候选", async () => {
    const { repo, marketplace } = await setup();
    try {
      // r1 自己的资料：可见（半径 15）、有有效 Credential 判到 certified。
      // 照 pushNewJob 的口径，Job 的 Requester 不算候选（哪怕资料匹配）。
      await repo.saveWorkerProfile(candidateProfile({ userId: "r1" }));
      await grantCertifiedCredential(repo, "r1", "wc-741-e");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #1611：查库次数不能随 Worker 数线性增长。四个可见、未标 block 的
  // Worker 里前三个没有 Credential（判到 skilled，不算候选），判定要
  // 扫到最后一个（certified）才命中。
  it("多个 Worker 时判 Priority 候选不逐人查 Tier（#1611）：workerTierStats 与 listWorkerCredentials 都是 0 次，listWorkerTierInputs 1 次", async () => {
    const { repo, marketplace } = await setup();
    try {
      for (const userId of ["w-skilled-1", "w-skilled-2", "w-skilled-3"]) {
        await repo.saveWorkerProfile(candidateProfile({ userId }));
      }
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-cert" }));
      await grantCertifiedCredential(repo, "w-cert", "wc-1611-a");
      await repo.saveTierRules(credentialGatedTierRules());

      await expectTierInputsReadInBatch(repo, async () => {
        const job = await marketplace.publishJob(candidateJobInput());
        // 结果不变：certified 算候选，开 Priority Window。
        expect(await repo.getJobOpenPhase(job.id)).toEqual(
          expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
        );
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #1008：Priority 候选还要持有 Job 要求的全部有效 Credential（口径
  // 同 grab 的拦截，missingCredentials）。plumbing 的 Category 预置
  // ["plumber"]，发布时已并进 job.requiredCredentials。可见性不判
  // Credential（worker-visibility）：报了 plumbing、持 electrician 判到
  // certified 的人照样可见，但缺 plumber 抢不了，不算候选。
  it("Job 要求 plumber 而 certified 候选只有 electrician：缺 Credential 不算 Priority 候选，Priority Window 跳过", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-no-plumber", categoryIds: ["plumbing"] }),
      );
      // 有效的 electrician：hasCredential 成立、判到 certified。
      await grantCertifiedCredential(repo, "w-no-plumber", "wc-1008-a");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("同一个候选持有效 plumber：算 Priority 候选（反例对照）", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-plumber", categoryIds: ["plumbing"] }),
      );
      await repo.createWorkerCredential({
        id: "wc-1008-b",
        workerId: "w-plumber",
        typeId: "plumber",
        licenceNumber: "PW-1008-b",
        photoRef: "photo-1008-b",
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });

      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #2167：Favorite 候选同样要求持有 Job 所需的全部有效 Credential
  //（口径同 Priority / grab 的拦截，missingCredentials）。plumbing 的
  // Category 预置 ["plumber"]，发布时已并进 job.requiredCredentials。
  // owner 标为 Favorite 的唯一 Worker 缺有效 plumber 时不算候选，
  // Favorite 专属期被跳过（favoriteUntil 等于发布时刻），Job 不白等。
  const missingPlumberCases = [
    {
      label: "没有任何 Credential",
      grant: undefined,
    },
    {
      label: "Credential 已过期",
      grant: {
        id: "wc-2167-expired",
        typeId: "plumber",
        status: "verified" as const,
        expiresAt: new Date(NOW.getTime() - 60_000),
      },
    },
    {
      label: "Credential 未核验（还是 pending）",
      grant: {
        id: "wc-2167-pending",
        typeId: "plumber",
        status: "pending" as const,
        // #2215：给一个未来的 expiresAt，排除「因为没填到期日而无效」
        // 的干扰，单独证明 status 判定（pending 不算有效）生效。
        expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
      },
    },
  ];
  it.each(missingPlumberCases)(
    "Job 要求 plumber 而 owner 唯一的 Favorite $label：缺有效 Credential 不算 Favorite 候选，Favorite 专属期跳过",
    async ({ grant }) => {
      const { repo, marketplace } = await setup();
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-fav", categoryIds: ["plumbing"] }),
      );
      await repo.setRequesterMark("r1", "w-fav", "favorite");
      if (grant !== undefined) {
        await repo.createWorkerCredential({
          id: grant.id,
          workerId: "w-fav",
          typeId: grant.typeId,
          licenceNumber: `PW-${grant.id}`,
          photoRef: `photo-${grant.id}`,
          status: grant.status,
          expiresAt: grant.expiresAt,
          reviewedBy: grant.status === "verified" ? "operator-1" : undefined,
          reviewedAt: grant.status === "verified" ? NOW : undefined,
          submittedAt: NOW,
        });
      }

      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });

      // 不算候选：两段都等于发布时刻（这段也没有 Priority 候选——
      // 没有完成记录判不到 senior / certified）。
      const phase = await repo.getJobOpenPhase(job.id);
      expect(phase).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
      );
      expect(phase?.favoriteUntil).toEqual(NOW);
    },
  );

  it("owner 唯一的 Favorite 持有效 plumber：照常开 Favorite 专属期（反例对照）", async () => {
    const { repo, marketplace } = await setup();
    await repo.saveWorkerProfile(
      candidateProfile({ userId: "w-fav", categoryIds: ["plumbing"] }),
    );
    await repo.setRequesterMark("r1", "w-fav", "favorite");
    await repo.createWorkerCredential({
      id: "wc-2167-valid",
      workerId: "w-fav",
      typeId: "plumber",
      licenceNumber: "PW-2167-valid",
      photoRef: "photo-2167-valid",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });

    const job = await marketplace.publishJob({
      ...candidateJobInput(),
      categoryId: "plumbing",
    });

    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toEqual(expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false));
    // 绝对时刻锚定：Favorite 专属期从发布时刻起 30 分钟。
    expect(phase?.favoriteUntil).toEqual(
      new Date(NOW.getTime() + 30 * 60_000),
    );
  });

  // #2215：owner 唯一的 Favorite 当前被 Ban 时不算候选，Favorite 专属期
  // 被跳过；判法与 grab 的 banned 拦截一致（activeBanFromEvents，到期
  // 时刻 ≤ now 算已到期，边界「到期那一刻起不再拦」）。Job 用默认
  // test-zero-fee（不要求 Credential），免得被 Credential 条件挡掉测
  // 不出 Ban。Ban 的 Worker 必须先 createUser（banWorker 对不存在的
  // 用户抛错，listWorkersWithBan 也只列 role='worker' 的 users），同
  // grab 拦截 describe 的 createBannedWorker；每个 it 都有独立的
  // setup()，固定手机号不会跨用例撞唯一约束。
  const HOUR_MS = 3_600_000;
  // banActive：发布时刻（NOW）这条 Ban 是否生效。Favorite（#2215）与
  // Priority（#2216）两段共用这张表。
  const banStateCases = [
    {
      label: "被 Ban 且无到期日（持续到解除）",
      ban: { at: NOW, expiresAt: null as Date | null },
      unbanAt: undefined as Date | undefined,
      banActive: true,
    },
    {
      label: "被 Ban 且到期日在未来",
      ban: { at: NOW, expiresAt: new Date(NOW.getTime() + HOUR_MS) },
      unbanAt: undefined as Date | undefined,
      banActive: true,
    },
    {
      label: "被 Ban 但已到期（expiresAt 在过去）",
      ban: {
        at: new Date(NOW.getTime() - 2 * HOUR_MS),
        expiresAt: new Date(NOW.getTime() - HOUR_MS),
      },
      unbanAt: undefined as Date | undefined,
      banActive: false,
    },
    {
      label: "被 Ban 但到期时刻正好是发布时刻（≤ now 算已到期）",
      ban: { at: new Date(NOW.getTime() - HOUR_MS), expiresAt: NOW },
      unbanAt: undefined as Date | undefined,
      banActive: false,
    },
    {
      label: "被 Ban 后已解除",
      ban: { at: new Date(NOW.getTime() - 2 * HOUR_MS), expiresAt: null },
      unbanAt: new Date(NOW.getTime() - HOUR_MS),
      banActive: false,
    },
  ];

  /**
   * 按表里的一行写 Ban（及解除）事件。断言夹具写进去了：banWorker /
   * unbanWorker 撞状态时返回 false，不断言的话用例会静默测成没 Ban 的
   * 情形。
   */
  async function seedBanState(
    repo: InMemoryRepository,
    workerId: string,
    ban: { at: Date; expiresAt: Date | null },
    unbanAt?: Date,
  ): Promise<void> {
    expect(
      await repo.banWorker({
        workerId,
        operatorId: "operator-1",
        reason: "Repeated no-shows after acceptance",
        expiresAt: ban.expiresAt,
        at: ban.at,
      }),
    ).toBe(true);
    if (unbanAt !== undefined) {
      expect(
        await repo.unbanWorker({
          workerId,
          operatorId: "operator-1",
          reason: "Appeal upheld",
          at: unbanAt,
        }),
      ).toBe(true);
    }
  }

  it.each(banStateCases)(
    "owner 唯一的 Favorite $label：Ban 生效中不算 Favorite 候选，专属期跳过；已到期 / 已解除照常开",
    async ({ ban, unbanAt, banActive }) => {
      const { repo, marketplace } = await setup();
      const worker = await repo.createUser({
        phone: "+64219600002",
        role: "worker",
      });
      await repo.saveWorkerProfile(candidateProfile({ userId: worker.id }));
      await repo.setRequesterMark("r1", worker.id, "favorite");
      await seedBanState(repo, worker.id, ban, unbanAt);

      const job = await marketplace.publishJob(candidateJobInput());

      const phase = await repo.getJobOpenPhase(job.id);
      if (banActive) {
        // 生效中 Ban：不算候选，两段都等于发布时刻（这段也没有
        // Priority 候选——没有完成记录判不到 senior / certified）。
        expect(phase).toEqual(
          expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
        );
        expect(phase?.favoriteUntil).toEqual(NOW);
      } else {
        // 已到期 / 已解除：照常开 Favorite 专属期（同上面的反例对照，
        // 绝对时刻锚定：发布时刻起 30 分钟）。
        expect(phase).toEqual(
          expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false),
        );
        expect(phase?.favoriteUntil).toEqual(
          new Date(NOW.getTime() + 30 * 60_000),
        );
      }
    },
  );

  // #2216（#2224 代理验收补充）：逐个跳过而不是整体判否——被 Ban 的
  // Favorite 排在判定顺序的前面（listRequesterMarks 按 workerId 升序，
  // 所以取 id 较小的那个当被 Ban 的），后面还有一个正常的 Favorite，
  // 专属期照常开。改成「遇到被 Ban 的就判否」或「只看第一个」都会变红。
  it("多个 Favorite 里一个被 Ban、另一个正常：照常开 Favorite 专属期", async () => {
    const { repo, marketplace } = await setup();
    const [banned, normal] = [
      await repo.createUser({ phone: "+64219600002", role: "worker" }),
      await repo.createUser({ phone: "+64219600003", role: "worker" }),
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert(banned !== undefined && normal !== undefined);
    await repo.saveWorkerProfile(candidateProfile({ userId: banned.id }));
    await repo.saveWorkerProfile(candidateProfile({ userId: normal.id }));
    await repo.setRequesterMark("r1", banned.id, "favorite");
    await repo.setRequesterMark("r1", normal.id, "favorite");
    await seedBanState(repo, banned.id, { at: NOW, expiresAt: null });

    const job = await marketplace.publishJob(candidateJobInput());

    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false),
    );
    expect(phase?.favoriteUntil).toEqual(new Date(NOW.getTime() + 30 * 60_000));
  });

  // #2216（#2224 代理验收补充）：付款晚到转 open（#2070）按确认时刻重算
  // 阶段，Ban 也按确认时刻判。发布时的阶段先断言成相反结果，证明是
  // 确认时刻的判定改变了专属期，而不是沿用发布时的。
  it.each([
    {
      label: "发布时 Ban 生效、确认时已到期：照常开 Favorite 专属期",
      banBeforePublish: {
        at: NOW,
        expiresAt: new Date(NOW.getTime() + 5 * 60_000),
      },
      banAfterPublishAt: undefined as Date | undefined,
      opensAtPublish: false,
      opensAtConfirm: true,
    },
    {
      label: "发布后才被 Ban：确认时跳过 Favorite 专属期",
      banBeforePublish: undefined,
      banAfterPublishAt: new Date(NOW.getTime() + 5 * 60_000),
      opensAtPublish: true,
      opensAtConfirm: false,
    },
  ])(
    "付款晚到转 open：$label",
    async ({
      banBeforePublish,
      banAfterPublishAt,
      opensAtPublish,
      opensAtConfirm,
    }) => {
      const { repo, clock, marketplace } = await setup({
        instantPayment: false,
      });
      const worker = await repo.createUser({
        phone: "+64219600002",
        role: "worker",
      });
      await repo.saveWorkerProfile(candidateProfile({ userId: worker.id }));
      await repo.setRequesterMark("r1", worker.id, "favorite");
      if (banBeforePublish !== undefined) {
        await seedBanState(repo, worker.id, banBeforePublish);
      }

      const job = await marketplace.publishJob(candidateJobInput());
      expect(job.status).toBe("pendingPayment");
      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, opensAtPublish, false),
      );

      if (banAfterPublishAt !== undefined) {
        clock.set(banAfterPublishAt);
        await seedBanState(repo, worker.id, {
          at: banAfterPublishAt,
          expiresAt: null,
        });
      }
      const confirmedAt = new Date(NOW.getTime() + 10 * 60_000);
      clock.set(confirmedAt);
      await marketplace.confirmJobPayment(job.id);
      expect((await marketplace.getJob(job.id))?.status).toBe("open");

      const phase = await repo.getJobOpenPhase(job.id);
      expect(phase).toEqual({
        ...computeOpenPhases({
          publishedAt: confirmedAt,
          timeWindowStart: validTimeWindow().start,
          config: DEFAULT_OPEN_PHASE_CONFIG,
          hasFavoriteCandidates: opensAtConfirm,
          hasPriorityCandidates: false,
        }),
        startsAt: confirmedAt,
      });
      expect(phase?.favoriteUntil).toEqual(
        opensAtConfirm
          ? new Date(confirmedAt.getTime() + 30 * 60_000)
          : confirmedAt,
      );
    },
  );

  // #2216：生效中 Ban 的 Worker 不能进 Priority Window（GLOSSARY「Ban」），
  // 口径同 Favorite（到期 ≤ now 算已到期）。唯一的 Priority 候选是真实
  // 用户（listWorkersWithBan 只列 role='worker' 的 users），规则同
  // 「Tier 档位」用例：没有 Credential 也判到 senior。没有 Favorite
  // 候选，所以 Priority 被跳过时 priorityUntil 等于发布时刻。
  it.each(banStateCases)(
    "唯一的 senior 候选 $label：Ban 生效中跳过 Priority Window；已到期 / 已解除照常开",
    async ({ ban, unbanAt, banActive }) => {
      const { repo, marketplace } = await setup();
      try {
        const worker = await repo.createUser({
          phone: "+64219600002",
          role: "worker",
        });
        await repo.saveWorkerProfile(candidateProfile({ userId: worker.id }));
        await repo.saveTierRules(
          DEFAULT_TIER_RULES.map((rule) => ({
            ...rule,
            minCompletedJobs: 0,
            minAverageRating: null,
            requiresCredential: rule.tier === "certified",
          })),
        );
        await seedBanState(repo, worker.id, ban, unbanAt);

        const job = await marketplace.publishJob(candidateJobInput());

        const phase = await repo.getJobOpenPhase(job.id);
        if (banActive) {
          expect(phase).toEqual(
            expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, false),
          );
          expect(phase?.priorityUntil).toEqual(NOW);
        } else {
          expect(phase).toEqual(
            expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
          );
          expect(phase?.priorityUntil).toEqual(
            new Date(NOW.getTime() + 10 * 60_000),
          );
        }
      } finally {
        await repo.saveTierRules([...DEFAULT_TIER_RULES]);
      }
    },
  );

  // #2216：certified 路径同样排除。另有一个没有 Credential 的 Favorite
  //（规则下只到 skilled，不算 Priority 候选）：Priority 被跳过时
  // priorityUntil 等于 Favorite 段的结束时刻。Ban 已解除的对照组证明
  // 这位 certified Worker 本来是 Priority 候选。
  it.each([
    {
      label: "Ban 生效中：跳过 Priority Window",
      unbanAt: undefined,
      priorityOpens: false,
    },
    {
      label: "Ban 已解除：照常开 Priority Window",
      unbanAt: new Date(NOW.getTime() - HOUR_MS),
      priorityOpens: true,
    },
  ])(
    "唯一的 certified 候选 $label，priorityUntil 接在 Favorite 段之后",
    async ({ unbanAt, priorityOpens }) => {
      const { repo, marketplace } = await setup();
      try {
        await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
        await repo.setRequesterMark("r1", "w-fav", "favorite");
        const worker = await repo.createUser({
          phone: "+64219600002",
          role: "worker",
        });
        await repo.saveWorkerProfile(candidateProfile({ userId: worker.id }));
        await grantCertifiedCredential(repo, worker.id, "wc-2216");
        await repo.saveTierRules(credentialGatedTierRules());
        await seedBanState(
          repo,
          worker.id,
          { at: new Date(NOW.getTime() - 2 * HOUR_MS), expiresAt: null },
          unbanAt,
        );

        const job = await marketplace.publishJob(candidateJobInput());

        const phase = await repo.getJobOpenPhase(job.id);
        expect(phase).toEqual(
          expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, priorityOpens),
        );
        const favoriteEnd = new Date(NOW.getTime() + 30 * 60_000);
        expect(phase?.favoriteUntil).toEqual(favoriteEnd);
        expect(phase?.priorityUntil).toEqual(
          priorityOpens
            ? new Date(favoriteEnd.getTime() + 10 * 60_000)
            : favoriteEnd,
        );
      } finally {
        await repo.saveTierRules([...DEFAULT_TIER_RULES]);
      }
    },
  );

  // #2167：判 Favorite 候选也不逐人查（#1611 的口径）——openPhaseForNewJob
  // 的两个判定共用一次批量读取：getWorkerProfile 与 listWorkerCredentials
  // 都是 0 次，listWorkerTierInputs 正好 1 次。不算候选的 mark 排在前面
  //（第一个不可见、第二个可见但缺有效 plumber），否则逐人查也只查一次
  // 就命中，spy 抓不到。
  // #2215：Ban 状态同样一次批量读——listWorkersWithBan 正好 1 次
  //（两个判定共用），activeBanFor 0 次（不逐人查）。
  it("多个 Favorite mark 时判候选不逐人查：getWorkerProfile 与 listWorkerCredentials 都是 0 次，listWorkerTierInputs 与 listWorkersWithBan 各 1 次、activeBanFor 0 次", async () => {
    const { repo, marketplace } = await setup();
    // 第一个 favorite：不做 plumbing，对这张单不可见。
    await repo.saveWorkerProfile(
      candidateProfile({ userId: "w-other", categoryIds: ["cleaning"] }),
    );
    await repo.setRequesterMark("r1", "w-other", "favorite");
    // 第二个 favorite：可见但只有有效的 electrician，缺 plumber。
    await repo.saveWorkerProfile(
      candidateProfile({ userId: "w-no-plumber", categoryIds: ["plumbing"] }),
    );
    await grantCertifiedCredential(repo, "w-no-plumber", "wc-2167-batch-a");
    await repo.setRequesterMark("r1", "w-no-plumber", "favorite");
    // 第三个 favorite：可见且持有效 plumber，判定扫到他才命中。
    await repo.saveWorkerProfile(
      candidateProfile({ userId: "w-plumber", categoryIds: ["plumbing"] }),
    );
    await repo.createWorkerCredential({
      id: "wc-2167-batch-b",
      workerId: "w-plumber",
      typeId: "plumber",
      licenceNumber: "PW-2167-batch-b",
      photoRef: "photo-2167-batch-b",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    await repo.setRequesterMark("r1", "w-plumber", "favorite");

    const perWorker = [
      vi.spyOn(repo, "getWorkerProfile"),
      vi.spyOn(repo, "listWorkerCredentials"),
      vi.spyOn(repo, "activeBanFor"),
    ];
    const batch = vi.spyOn(repo, "listWorkerTierInputs");
    const banBatch = vi.spyOn(repo, "listWorkersWithBan");
    try {
      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });
      const phase = await repo.getJobOpenPhase(job.id);
      for (const read of perWorker) {
        expect(read).not.toHaveBeenCalled();
      }
      // 正好 1 次：Favorite 与 Priority 两个判定共用，没有各读一批。
      expect(batch).toHaveBeenCalledTimes(1);
      expect(banBatch).toHaveBeenCalledTimes(1);
      expect(phase).toEqual(expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false));
    } finally {
      for (const read of [...perWorker, batch, banBatch]) read.mockRestore();
    }
  });

  // #1008：提前量不足 1 小时（computeOpenPhases 的两段必为 0）时不
  // 扫描 Worker：就算 Favorite 与 certified 候选都在，五个读取也 0 次
  //（#2215 起 listWorkersWithBan 也只在这道批量读取里）。
  it("Time Window 开始前不足 1 小时：不扫描 Worker（五个读取 0 次），两段都等于发布时刻", async () => {
    const { repo, marketplace } = await setup();
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
      await repo.setRequesterMark("r1", "w-fav", "favorite");
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-cert" }));
      await grantCertifiedCredential(repo, "w-cert", "wc-1008-c");
      await repo.saveTierRules(credentialGatedTierRules());

      // 开始在发布后 59 分钟：不足 MIN_LEAD_BEFORE_START_MS（60 分钟）。
      const scans = [
        vi.spyOn(repo, "listWorkerProfiles"),
        vi.spyOn(repo, "listWorkerTierInputs"),
        vi.spyOn(repo, "listRequesterMarks"),
        vi.spyOn(repo, "getWorkerProfile"),
        vi.spyOn(repo, "listWorkersWithBan"),
      ];
      try {
        const job = await marketplace.publishJob({
          ...candidateJobInput(),
          timeWindow: {
            start: new Date(NOW.getTime() + 59 * 60_000),
            end: new Date(NOW.getTime() + 24 * 3600_000),
          },
        });
        for (const read of scans) {
          expect(read).not.toHaveBeenCalled();
        }
        // 直接公开：不是 30 / 40 分钟的阶段。
        expect(await repo.getJobOpenPhase(job.id)).toEqual({
          favoriteUntil: NOW,
          priorityUntil: NOW,
        });
      } finally {
        for (const read of scans) read.mockRestore();
      }
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // 边界（#1008 的 Watch out）：正好 60 分钟与 computeOpenPhases 的
  // 阈值一致，用 < 不用 <=，仍然要扫描（有 Favorite 候选就找得到）。
  // 60 分钟提前量下两段压缩为 0，阶段值与直接公开相同，只能靠读取
  // 发生过来区分。
  it("Time Window 开始前正好 1 小时：仍然扫描 Worker（不提前返回）", async () => {
    const { repo, marketplace } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");

    const marks = vi.spyOn(repo, "listRequesterMarks");
    try {
      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        timeWindow: {
          start: new Date(NOW.getTime() + 60 * 60_000),
          end: new Date(NOW.getTime() + 24 * 3600_000),
        },
      });
      expect(marks).toHaveBeenCalled();
      // computeOpenPhases 的口径：可用时长 0，两段都压到发布时刻。
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: NOW,
        priorityUntil: NOW,
      });
    } finally {
      marks.mockRestore();
    }
  });
});

describe("开放阶段访问判定 openPhaseAccessFor / requesterMarkFor（#742）", () => {
  // 阶段记录直接 saveJobOpenPhase 写死（30 / 40 分钟），不走发布时候选
  // 判定：这里测的是读取侧（#742），发布侧在上面 #741 的 describe。
  // Job 本身不需要真实候选：openPhaseAccessFor 只读 job.id 与标记。
  async function jobWithPhase(
    repo: InMemoryRepository,
    marketplace: Marketplace,
  ): Promise<Job> {
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      address: {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
    });
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 40 * 60_000),
    });
    return job;
  }

  it("requesterMarkFor 直读标记：favorite / block / 无标记", async () => {
    const { repo, marketplace } = await setup();
    await repo.setRequesterMark("r1", "w-fav", "favorite");
    await expect(marketplace.requesterMarkFor("r1", "w-fav")).resolves.toBe(
      "favorite",
    );
    await expect(marketplace.requesterMarkFor("r1", "w-none")).resolves.toBe(
      undefined,
    );
    await repo.setRequesterMark("r1", "w-fav", "block");
    await expect(marketplace.requesterMarkFor("r1", "w-fav")).resolves.toBe(
      "block",
    );
  });

  it("专属期内：Favorite 是 open、其他人 hidden；无阶段记录的 Job 一律 open", async () => {
    const { repo, clock, marketplace } = await setup();
    const job = await jobWithPhase(repo, marketplace);
    expect(clock.now()).toEqual(NOW);

    await expect(
      marketplace.openPhaseAccessFor(job, "w-fav", "favorite"),
    ).resolves.toEqual({ kind: "open" });
    await expect(
      marketplace.openPhaseAccessFor(job, "w-other", undefined),
    ).resolves.toEqual({ kind: "hidden" });

    // 没有阶段记录的 Job（旧 Job）：直接公开。saveJob 直建、不经
    // publishJob——发布路径现在会写阶段记录（#741），直建才是真正没有
    // 阶段记录（仓储上没有 createJob，#1050 更正注释）。
    const legacy = await repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
    });
    // 先锁前提：确实没有阶段记录（publishJob 建不出这个形状）。
    await expect(repo.getJobOpenPhase(legacy.id)).resolves.toBeUndefined();
    await expect(
      marketplace.openPhaseAccessFor(legacy, "w-other", undefined),
    ).resolves.toEqual({ kind: "open" });
  });

  it("专属期内判 hidden 不读 Tier（列表里每张 Job 都走这里，省 3 次库查）", async () => {
    const { repo, marketplace } = await setup();
    const job = await jobWithPhase(repo, marketplace);
    const tierReads = [
      vi.spyOn(repo, "listTierRules"),
      vi.spyOn(repo, "workerTierStats"),
      vi.spyOn(repo, "listWorkerCredentials"),
    ];

    await marketplace.openPhaseAccessFor(job, "w-other", undefined);
    for (const read of tierReads) {
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();
    }
  });

  // #2474：批量版与单张版共用同一判定（accessFromPhase），「结果与逐张
  // 调单张版一致」是列表行为不变的前提。三种阶段状态（专属期 /
  // Priority Window / 无阶段记录）各一张，先比整份结果、再逐格核对语义。
  it("批量版 openPhaseAccessForJobs 与逐张调单张版结果一致", async () => {
    const { repo, marketplace } = await setup();
    const exclusive = await jobWithPhase(repo, marketplace); // 专属期内
    const window = await jobWithPhase(repo, marketplace);
    // 第二张覆盖写阶段记录：专属期已过、Priority Window 还在。
    await repo.saveJobOpenPhase(window.id, {
      favoriteUntil: new Date(NOW.getTime() - 10 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    // 无阶段记录的 Job（旧 Job 口径，publishJob 会写阶段记录、saveJob
    // 直建才造得出这个形状）：直接公开。
    const legacy = await repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
    });
    const jobs = [exclusive, window, legacy];

    const batch = await marketplace.openPhaseAccessForJobs(
      jobs,
      "w-other",
      new Map([["r1", undefined]]),
    );
    const single = new Map(
      await Promise.all(
        jobs.map(
          async (job) =>
            [
              job.id,
              await marketplace.openPhaseAccessFor(job, "w-other", undefined),
            ] as const,
        ),
      ),
    );
    expect(batch).toEqual(single);
    expect(batch.get(exclusive.id)).toEqual({ kind: "hidden" });
    expect(batch.get(window.id)).toEqual({
      kind: "waiting",
      opensAt: new Date(NOW.getTime() + 10 * 60_000),
    });
    expect(batch.get(legacy.id)).toEqual({ kind: "open" });

    // Favorite 专属期内是 open（逐级放开），同样与单张版一致。
    const favBatch = await marketplace.openPhaseAccessForJobs(
      jobs,
      "w-fav",
      new Map([["r1", "favorite" as const]]),
    );
    expect(favBatch.get(exclusive.id)).toEqual({ kind: "open" });
    expect(favBatch.get(window.id)).toEqual({ kind: "open" });
  });

  // #2474 验收补测：标记按每张 Job 自己的 requesterId 取，不能串到别的
  // Requester 的单上——r1 的 Favorite 不能让 r2 专属期内的单对他放开
  //（可见性门禁）。两张都在专属期内，r1 标 favorite、r2 无标记；r2 的
  // 单排在前面，取错 key（比如拿第一张的 requesterId）会让两张同判。
  it("批量版：多个 Requester 时标记按各自 requesterId 取，不串单", async () => {
    const { repo, marketplace } = await setup();
    const other = await marketplace.publishJob({
      ...publishInput("r2"),
      address: {
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      },
    });
    await repo.saveJobOpenPhase(other.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 40 * 60_000),
    });
    const fav = await jobWithPhase(repo, marketplace); // r1，专属期内
    expect([other.requesterId, fav.requesterId]).toEqual(["r2", "r1"]);

    const marks = new Map<string, "favorite" | undefined>([
      ["r2", undefined],
      ["r1", "favorite"],
    ]);
    const batch = await marketplace.openPhaseAccessForJobs(
      [other, fav],
      "w-fav",
      marks,
    );
    expect(batch.get(other.id)).toEqual({ kind: "hidden" });
    expect(batch.get(fav.id)).toEqual({ kind: "open" });

    // 反过来排也一样（不依赖顺序）。
    const reversed = await marketplace.openPhaseAccessForJobs(
      [fav, other],
      "w-fav",
      marks,
    );
    expect(reversed).toEqual(batch);
    // 与逐张调单张版一致。
    await expect(
      marketplace.openPhaseAccessFor(other, "w-fav", undefined),
    ).resolves.toEqual({ kind: "hidden" });
    await expect(
      marketplace.openPhaseAccessFor(fav, "w-fav", "favorite"),
    ).resolves.toEqual({ kind: "open" });
  });

  it("批量版：专属期内判 hidden 不读 Tier（与单张版同一省查口径，#2474）", async () => {
    const { repo, marketplace } = await setup();
    const exclusive = await jobWithPhase(repo, marketplace);
    const tierReads = [
      vi.spyOn(repo, "listTierRules"),
      vi.spyOn(repo, "workerTierStats"),
      vi.spyOn(repo, "listWorkerCredentials"),
    ];

    const result = await marketplace.openPhaseAccessForJobs(
      [exclusive],
      "w-other",
      new Map([["r1", undefined]]),
    );
    expect(result.get(exclusive.id)).toEqual({ kind: "hidden" });
    for (const read of tierReads) {
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();
    }
  });

  // #3299：批量版改走 listActiveOpenJobPhases（只读仍生效的阶段），
  // 不再把全部可见单的 id 放进 IN 列表（listJobOpenPhases）；过期的
  // 阶段不在返回值里，判定上等价于没有记录（判 open）。
  it("批量版走 listActiveOpenJobPhases：整批 1 次、listJobOpenPhases 不再调，判定结果不变", async () => {
    const { repo, marketplace } = await setup();
    const exclusive = await jobWithPhase(repo, marketplace); // 专属期内
    const window = await jobWithPhase(repo, marketplace);
    // 覆盖写阶段记录：专属期已过、Priority Window 还在。
    await repo.saveJobOpenPhase(window.id, {
      favoriteUntil: new Date(NOW.getTime() - 10 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    // 阶段已完全过期的 Job（加价重开前的旧口径）：判 open。
    const expired = await jobWithPhase(repo, marketplace);
    await repo.saveJobOpenPhase(expired.id, {
      favoriteUntil: new Date(NOW.getTime() - 60 * 60_000),
      priorityUntil: new Date(NOW.getTime() - 50 * 60_000),
    });
    // 无阶段记录的 Job（旧 Job 口径）：判 open。
    const legacy = await repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
    });
    const listActive = vi.spyOn(repo, "listActiveOpenJobPhases");
    const listAll = vi.spyOn(repo, "listJobOpenPhases");

    const batch = await marketplace.openPhaseAccessForJobs(
      [exclusive, window, expired, legacy],
      "w-other",
      new Map([["r1", undefined]]),
    );
    // 新端口整批 1 次；旧的按 id IN 查询在列表路径上不再出现。
    expect(listActive).toHaveBeenCalledTimes(1);
    expect(listAll).not.toHaveBeenCalled();
    listAll.mockRestore();

    // 判定结果与旧实现一致：hidden / waiting / open / open。
    expect(batch.get(exclusive.id)).toEqual({ kind: "hidden" });
    expect(batch.get(window.id)).toEqual({
      kind: "waiting",
      opensAt: new Date(NOW.getTime() + 10 * 60_000),
    });
    expect(batch.get(expired.id)).toEqual({ kind: "open" });
    expect(batch.get(legacy.id)).toEqual({ kind: "open" });
  });

  // #3299：Tier 是 Worker 级资格，整批至多算一次——不传 tierMemo 也
  // 只算一次（此前逐张 accessFromPhase 不传 memo 时每张单各算各的）。
  it("批量版：多张 Priority Window 单时 Tier 只算一次（不传 tierMemo 也一样）", async () => {
    const { repo, marketplace } = await setup();
    const jobs: Job[] = [];
    for (let i = 0; i < 3; i++) {
      const job = await jobWithPhase(repo, marketplace);
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: new Date(NOW.getTime() - 10 * 60_000),
        priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
      });
      jobs.push(job);
    }
    const tierReads = [
      vi.spyOn(repo, "listTierRules"),
      vi.spyOn(repo, "workerTierStats"),
      vi.spyOn(repo, "listWorkerCredentials"),
    ];

    const batch = await marketplace.openPhaseAccessForJobs(
      jobs,
      "w-other",
      new Map([["r1", undefined]]),
    );
    expect(batch.size).toBe(3);
    // 每种读取恰好 1 次：不随 Priority Window 单数增长。
    for (const read of tierReads) {
      expect(read).toHaveBeenCalledTimes(1);
      read.mockRestore();
    }
  });

  it("Priority Window 内：senior / certified 是 open、newcomer / skilled 是 waiting（opensAt = priorityUntil）、Favorite 不读 Tier 也是 open", async () => {
    const { repo, clock, marketplace } = await setup();
    const job = await jobWithPhase(repo, marketplace);
    clock.advance(30 * 60_000); // favoriteUntil：边界算进入 Priority Window
    const priorityUntil = new Date(NOW.getTime() + 40 * 60_000);
    // 门槛归零的规则写法照上面 #741 的 describe（credentialGatedTierRules
    // 与「senior 算候选」用例）：两轮规则分别把同一批人判到不同档位。
    const zeroBars = (requiresCredential: (tier: TierRule["tier"]) => boolean) =>
      DEFAULT_TIER_RULES.map((rule) => ({
        ...rule,
        minCompletedJobs: 0,
        minAverageRating: null,
        requiresCredential: requiresCredential(rule.tier),
      }));
    try {
      // 第一轮：senior / certified 都要求 Credential——持有效 Credential
      // 的 w-cert 判到 certified，没有的最高 skilled（newcomer 同理，
      // 都不在 Priority 资格内）。
      await repo.saveTierRules(
        zeroBars((tier) => tier === "senior" || tier === "certified"),
      );
      await repo.createWorkerCredential({
        id: "wc-742-a",
        workerId: "w-cert",
        typeId: "electrician",
        licenceNumber: "EW-742-a",
        photoRef: "photo-742-a",
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });

      await expect(
        marketplace.openPhaseAccessFor(job, "w-cert", undefined),
      ).resolves.toEqual({ kind: "open" });
      await expect(
        marketplace.openPhaseAccessFor(job, "w-tier", undefined),
      ).resolves.toEqual({ kind: "waiting", opensAt: priorityUntil });

      // 第二轮：只有 certified 要求 Credential——没 Credential 的 w-tier
      // 判到 senior，同样算 Priority 资格。
      await repo.saveTierRules(zeroBars((tier) => tier === "certified"));
      await expect(
        marketplace.openPhaseAccessFor(job, "w-tier", undefined),
      ).resolves.toEqual({ kind: "open" });

      // Favorite 在 Priority Window 仍 open（#15 的决定：逐级放开），
      // 且不读 Tier（isFavorite 直接放行）。
      const tierStats = vi.spyOn(repo, "workerTierStats");
      await expect(
        marketplace.openPhaseAccessFor(job, "w-fav", "favorite"),
      ).resolves.toEqual({ kind: "open" });
      expect(tierStats).not.toHaveBeenCalled();
      tierStats.mockRestore();
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("priorityUntil 之后（含边界）一律 open，不再读 Tier", async () => {
    const { repo, clock, marketplace } = await setup();
    const job = await jobWithPhase(repo, marketplace);
    clock.advance(40 * 60_000); // priorityUntil：边界算已公开
    const tierReads = [
      vi.spyOn(repo, "listTierRules"),
      vi.spyOn(repo, "workerTierStats"),
      vi.spyOn(repo, "listWorkerCredentials"),
    ];

    await expect(
      marketplace.openPhaseAccessFor(job, "w-other", undefined),
    ).resolves.toEqual({ kind: "open" });
    for (const read of tierReads) {
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();
    }
  });
});

describe("publishJob 的 categoryId × 恶意输入用例集（#265）", () => {
  // nonStrings 里的 undefined 表示「没传 categoryId」：#316 起抛
  // categoryRequired（下面单独断言），不在 categoryUnavailable 的
  // it.each 里；其余值原样传进 Core（经超类型视图直通，不做 String()
  // 强转）。
  const nonStringCases = nonStrings.filter(
    (testCase) => testCase.value !== undefined,
  );

  async function expectRejectedWithoutSideEffects(categoryId: unknown) {
    const { repo, payments, marketplace } = await setup();
    // 格式不合格的 id 在 Core 里就挡掉，不进库：PostgreSQL 的 text 不收
    // NUL，交给 getCategory 会冒成 5xx 而不是 categoryUnavailable。
    const getCategory = vi.spyOn(repo, "getCategory");
    const rejected = marketplace.publishJob(
      withUntrustedCategoryId({ ...publishInput("r1") }, categoryId),
    );
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "categoryId",
      code: "categoryUnavailable",
    });

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
    expect(getCategory).not.toHaveBeenCalled();
  }

  // id 必须是小写 kebab-case（1–64 位）：控制字符、斜杠 / 协议 / 近形
  // 字符、空串与超长串都过不了格式检查，不查库，一律同一错误拒绝且无副作用。
  it.each(controlChars)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(slashBackslash)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(protocolAndAt)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(nonAsciiLookalikes)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(emptyAndLong)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  // 非字符串（含只有一个合法值的数组）不能靠强转成字符串查库放行；
  // Symbol 走 typeof 关卡拒绝，不进字符串模板。
  it.each(nonStringCases)("$label：拒绝且无副作用，不抛 TypeError", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  // undefined（没传 categoryId，#316 必填）：单独断言 categoryRequired
  // ——与格式非法的 categoryUnavailable 区分开。
  it("undefined（没传 categoryId）：抛 categoryRequired，无副作用", async () => {
    const { repo, payments, marketplace } = await setup();
    const getCategory = vi.spyOn(repo, "getCategory");
    const rejected = marketplace.publishJob(
      withUntrustedCategoryId({ ...publishInput("r1") }, undefined),
    );
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "categoryId",
      code: "categoryRequired",
    });

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
    expect(getCategory).not.toHaveBeenCalled();
  });
});

describe("publishJob 的 title / description.text × 恶意输入用例集（#1131）", () => {
  // 字符判定只有一份：表单层 app/form-text.ts 的 parseStrictText /
  // parseFreeText 下沉到 app/core/text-fields.ts，publishJob 在查
  // Category、落库、创建 PaymentIntent 之前用同一份规则兜底——绕过路由
  // 直接调命令（将来的 API、调度进程、Operator 代发）时，控制字符、双向
  // 控制符、零宽字符进不了库。
  type TextField = "title" | "description";

  /** 两个文本字段各自的规则与长度上限：标题单行（strict），描述自由文本（free）。 */
  const TEXT_FIELDS: readonly {
    field: TextField;
    rule: "strict" | "free";
    maxLength: number;
  }[] = [
    { field: "title", rule: "strict", maxLength: MAX_TITLE_LENGTH },
    { field: "description", rule: "free", maxLength: MAX_DESCRIPTION_LENGTH },
  ];

  /** publishJob 对文本字段的拒绝码：与表单层 TextErrorCode 同名同义。 */
  const TEXT_REJECT_CODES: readonly string[] = [
    "required",
    "invalidCharacters",
    "tooLong",
  ];

  /**
   * 把未校验的值写进 title 或 description.text：经超类型视图原样写入
   *（与 withUntrustedCategoryId 同款，类型上不再受限），测 Core 的运行时
   * 校验本身，不做 String() 强转。
   */
  function withUntrustedText(
    input: PublishJobInput,
    field: TextField,
    value: unknown,
  ): PublishJobInput {
    if (field === "title") {
      (input as { title?: unknown }).title = value;
    } else {
      (input as { description: { text?: unknown } }).description.text = value;
    }
    return input;
  }

  function textOf(
    job: Pick<Job, "title" | "description">,
    field: TextField,
  ): string {
    return field === "title" ? job.title : job.description.text;
  }

  /**
   * free 规则照常放行的控制字符用例（#320：描述保留 TAB / LF / CR 作
   * 缩进与换行）：除了这三种之外没有别的控制字符，且去掉它们后正文
   * 非空。单独的 \t / \n / \r trim 后是空串，不算在内（照常报 required）。
   */
  function keptByFreeText(value: string): boolean {
    const rest = value.replace(/[\t\n\r]/g, "");
    return (
      rest.trim() !== "" &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rest)
    );
  }

  /**
   * 断言 publishJob 因文本字段拒绝，且没有任何副作用；传 expected 时再
   * 核对错误码与文案。instantPayment: false：测的就是扣款前拒绝，发布
   * 走 PaymentIntent，不要 withInstantPayment 包装（同 address.postcode
   * 的用例集）。
   */
  async function expectRejectedWithoutSideEffects(
    field: TextField,
    value: unknown,
    expected?: { code: string; message: string },
  ): Promise<void> {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    // 字符判定在查 Category 之前：被拒的输入连库都不读。
    const getCategory = vi.spyOn(repo, "getCategory");
    const rejected = marketplace.publishJob(
      withUntrustedText({ ...publishInput("r1") }, field, value),
    );

    const error = await rejected.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!isPublishJobRejectedError(error)) {
      throw new Error(`expected PublishJobRejectedError, got ${String(error)}`);
    }
    expect(error.field).toBe(field);
    if (expected === undefined) {
      expect(TEXT_REJECT_CODES).toContain(error.code);
    } else {
      expect(error.code).toBe(expected.code);
      expect(error.message).toBe(expected.message);
    }

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
    expect(getCategory).not.toHaveBeenCalled();
  }

  /** 断言照常发布（创建 PaymentIntent、落库），该字段落库值是 storedText，另一个文本字段不受影响。 */
  async function expectPublishedAs(
    field: TextField,
    value: string,
    storedText: string,
  ): Promise<void> {
    const { repo, payments, marketplace } = await setup();
    // lang 用非默认的 zh-CN，落库时被改写成别的语言能被看出来
    const base = publishInput("r1");
    const job = await marketplace.publishJob(
      withUntrustedText(
        { ...base, description: { ...base.description, lang: "zh-CN" } },
        field,
        value,
      ),
    );

    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toHaveLength(1);
    expect(await repo.listJobs()).toHaveLength(1);
    const saved = await repo.getJob(job.id);
    assert(saved !== undefined);
    expect(textOf(saved, field)).toBe(storedText);
    const other: TextField = field === "title" ? "description" : "title";
    expect(textOf(saved, other)).toBe(textOf(publishInput("r1"), other));
    // description 的 lang 原样保留（只换 text）。
    expect(saved.description.lang).toBe("zh-CN");
  }

  for (const { field, rule, maxLength } of TEXT_FIELDS) {
    const isTitle = rule === "strict";
    describe(`${field}（${isTitle ? "单行文本，strict 规则" : "自由文本，free 规则"}）`, () => {
      // 控制字符：标题走 strict，全部拒绝。描述走 free，TAB / LF / CR 是
      // 缩进与换行、允许保留（#320）——只含这三种且正文非空的条目
      //（"/<LF>/evil.com"、"021<TAB>0000001" 一类）描述会照常发布，不在
      // 拒绝的 it.each 里，下面单独断言放行。
      const rejectedControlChars = controlChars.filter(
        (testCase) => isTitle || !keptByFreeText(testCase.value),
      );
      const keptControlChars = controlChars.filter((testCase) =>
        keptByFreeText(testCase.value),
      );

      it.each(rejectedControlChars)("$label：拒绝且无副作用", ({ value }) =>
        expectRejectedWithoutSideEffects(field, value),
      );

      if (!isTitle) {
        it("controlChars 里有夹着 TAB / LF / CR 的条目（下面的放行断言不是空集）", () => {
          expect(keptControlChars.length).toBeGreaterThan(0);
        });
        it.each(keptControlChars)(
          "$label：描述保留 TAB / LF / CR，照常发布并原样落库",
          ({ value }) => expectPublishedAs(field, value, value),
        );
      }

      it.each(emptyAndLong)("$label：拒绝且无副作用", ({ value }) =>
        expectRejectedWithoutSideEffects(field, value),
      );

      // 非字符串（含只有一个合法值的数组、undefined）不能靠强转成字符串
      // 放行；Symbol 走 typeof 关卡拒绝，不抛 TypeError。
      it.each(nonStrings)("$label：拒绝且无副作用，不抛 TypeError", ({ value }) =>
        expectRejectedWithoutSideEffects(field, value),
      );

      // 不可见 / 双向控制字符与单独代理字符：只剩不可见字符时按 required
      //（#289），其余 invalidCharacters。例外是开头的 U+FEFF：JS trim 把它
      // 当空白去掉，判定在 trim 之后（#310 决定 3a），照常发布、落库值是
      // Acme（下面单独断言）。
      const bidiKept = invisibleAndBidi.filter((testCase) =>
        testCase.label.includes("BOM"),
      );
      it.each(
        invisibleAndBidi.filter(
          (testCase) => !testCase.label.includes("BOM"),
        ),
      )("$label：拒绝且无副作用", ({ value }) =>
        expectRejectedWithoutSideEffects(field, value),
      );

      it.each(invisibleFormatting)("$label：拒绝且无副作用", ({ value }) =>
        expectRejectedWithoutSideEffects(field, value),
      );

      // 斜杠 / 反斜杠、协议与 @：标题 / 描述是纯文本，不做 URL 解析，
      // 照常发布并原样落库。
      const plainTextCases: readonly MaliciousCase<string>[] = [
        ...slashBackslash,
        ...protocolAndAt,
      ];
      it.each(plainTextCases)("$label：作为纯文本放行", ({ value }) =>
        expectPublishedAs(field, value, value),
      );

      it("普通非 ASCII 文本（中文、毛利语长音字母）照常发布并原样落库", () =>
        expectPublishedAs(
          field,
          "搬一台冰箱下楼，Kia ora Ōtāhuhu Ngāti Whātua",
          "搬一台冰箱下楼，Kia ora Ōtāhuhu Ngāti Whātua",
        ),
      );

      it("落库用 trim 后的值：首尾空白不进库", () =>
        expectPublishedAs(field, " \t Move a fridge \n ", "Move a fridge"),
      );

      it("开头的 U+FEFF 被 trim 去掉（#310 决定 3a）：照常发布，落库值是 Acme", () => {
        const bom = bidiKept[0];
        assert(bom !== undefined);
        return expectPublishedAs(field, bom.value, "Acme");
      });

      it(`恰好 ${maxLength} 字符：通过`, () =>
        expectPublishedAs(field, "a".repeat(maxLength), "a".repeat(maxLength)),
      );

      // 每个输入只报一个错误码（required → invalidCharacters → tooLong），
      // 文案是固定英文、不带输入原文。
      it.each([
        { label: "空串", value: "", code: "required", message: "text field is required" },
        { label: "只有空白", value: " \t ", code: "required", message: "text field is required" },
        {
          label: "NUL 夹在正文里",
          value: "a\u0000b",
          code: "invalidCharacters",
          message: "text field contains invalid characters",
        },
        {
          label: `${maxLength + 1} 字符`,
          value: "a".repeat(maxLength + 1),
          code: "tooLong",
          message: "text field is too long",
        },
      ])("$label：抛 $code，文案是固定英文、不带输入原文", (testCase) =>
        expectRejectedWithoutSideEffects(field, testCase.value, {
          code: testCase.code,
          message: testCase.message,
        }),
      );
    });
  }
});

describe("publishJob 拒绝 0 元价格（#1436）", () => {
  // 价格必须为正：表单层 parsePrice 的 priceNotPositive 一直有，Core 的
  // assertCents 只拒负数——绕过路由直接调命令的调用方（将来的 API、
  // 调度进程、Operator 代发）能发布 0 元 Job。现在 Core 也拒：错误沿用
  // PublishJobRejectedError（与 #1131 的文本拒绝同一形式），检查排在查
  // Category 与创建 PaymentIntent 之前，被拒的输入不读库、无副作用。
  async function expectZeroPriceRejected(input: PublishJobInput) {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    const getCategory = vi.spyOn(repo, "getCategory");
    const rejected = marketplace.publishJob(input);

    const error = await rejected.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!isPublishJobRejectedError(error)) {
      throw new Error(`expected PublishJobRejectedError, got ${String(error)}`);
    }
    expect(error.field).toBe("price");
    expect(error.code).toBe("priceNotPositive");
    expect(error.message).toBe("job price must be a positive integer (cents)");

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
    expect(getCategory).not.toHaveBeenCalled();
  }

  it("price 0：抛 price 字段的 priceNotPositive，不建单、不创建 PaymentIntent", () =>
    expectZeroPriceRejected({ ...publishInput("r1"), price: 0 }));

  it("price 0 + 没传 categoryId：先报 price，价格检查在 Category 之前", () =>
    expectZeroPriceRejected(
      withoutCategoryId({ ...publishInput("r1"), price: 0 }),
    ));

  it("price 0 + 非法 title：先报 price，价格检查在 title 校验之前", () =>
    expectZeroPriceRejected({
      ...publishInput("r1"),
      price: 0,
      title: "bad\u0007title",
    }));

  it("price 1（边界正数）：照常发布成功", async () => {
    const { repo, payments, marketplace } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 1,
    });
    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toHaveLength(1);
    expect(await repo.listJobs()).toHaveLength(1);
  });
});

describe("publishJob 的照片（#2300）", () => {
  // publishJob 接受可选的 photos（0–5 张 PhotoUpload）：validateJobPhotos
  //（app/core/job-photos.ts）在任何写入之前按字节魔数整批校验，不合法
  // 整单拒绝；Job 落库、重复令牌检查都通过之后按提交顺序 put 进
  // PhotoStore、再 saveJobPhotoRefs 记到 Job 上（#2300 拍板 A：写照片
  // 失败只记日志不抛，口径同开放阶段的降级）。发布页的文件控件在下一
  // 张子票，这里直接调命令。字节样本与魔数识别的测试共用
  // （app/test/photo-bytes.ts）。

  /** 照片被拒的公共断言（照 expectZeroPriceRejected）：整单拒绝、零痕迹。 */
  // photos 在运行时是未校验的外部输入，恶意形状（数字、字符串）也要能
  // 传进来断言拒绝，所以放宽成 unknown——与 validateJobPhotos 的口径一致。
  async function expectPhotosRejected(
    input: Omit<PublishJobInput, "photos"> & { photos?: unknown },
    code: JobPhotoRejectedCode,
  ) {
    const { repo, payments, photos, marketplace } = await setup({
      instantPayment: false,
    });
    const getCategory = vi.spyOn(repo, "getCategory");
    // 恶意形状是运行时才会出现的输入，静态类型挡不住它（HTTP 直通），
    // 这里显式放宽回 PublishJobInput 交给核心的运行时校验。
    const error = await marketplace.publishJob(input as PublishJobInput).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!isPublishJobRejectedError(error)) {
      throw new Error(`expected PublishJobRejectedError, got ${String(error)}`);
    }
    expect(error.field).toBe("photos");
    expect(error.code).toBe(code);
    // 整单拒绝：不建 Job、不建 PaymentIntent、不写 PhotoStore、账本不动。
    expect(await repo.listJobs()).toEqual([]);
    expect(payments.paymentIntents).toEqual([]);
    expect(photos.puts).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    // 校验在一切之前：连 Category 都不查。
    expect(getCategory).not.toHaveBeenCalled();
  }

  it("不带 photos：照常发布，不 put、不调 saveJobPhotoRefs", async () => {
    const { repo, photos, marketplace } = await setup();
    const saveJobPhotoRefs = vi.spyOn(repo, "saveJobPhotoRefs");
    const job = await marketplace.publishJob(publishInput("r1"));
    expect(job.status).toBe("open");
    expect(photos.puts).toEqual([]);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
    expect(saveJobPhotoRefs).not.toHaveBeenCalled();
  });

  it("photos 空数组：同不带 photos", async () => {
    const { repo, photos, marketplace } = await setup();
    const saveJobPhotoRefs = vi.spyOn(repo, "saveJobPhotoRefs");
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [],
    });
    expect(job.status).toBe("open");
    expect(photos.puts).toEqual([]);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
    expect(saveJobPhotoRefs).not.toHaveBeenCalled();
  });

  it("带 3 张合法照片（JPEG / PNG / WebP）：按提交顺序 put，contentType 用嗅探出的类型，refs 顺序一致", async () => {
    const { repo, photos, marketplace } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [JPEG_BYTES, PNG_BYTES, WEBP_BYTES],
    });
    expect(job.status).toBe("open");
    expect(photos.puts.map((put) => put.contentType)).toEqual([
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual(
      photos.puts.map((put) => put.ref),
    );
  });

  it(`带 5 张（JOB_PHOTO_LIMIT）合法照片：照常发布，refs 全记上`, async () => {
    const { repo, photos, marketplace } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [JPEG_BYTES, PNG_BYTES, WEBP_BYTES, JPEG_BYTES, PNG_BYTES],
    });
    expect(job.status).toBe("open");
    expect(photos.puts).toHaveLength(5);
    expect(await repo.listJobPhotoRefs(job.id)).toHaveLength(5);
  });

  it(`6 张（超过 JOB_PHOTO_LIMIT）：抛 tooManyPhotos，不建单、不建 PaymentIntent、不写 PhotoStore`, () =>
    expectPhotosRejected(
      {
        ...publishInput("r1"),
        photos: Array.from({ length: JOB_PHOTO_LIMIT + 1 }, () => JPEG_BYTES),
      },
      "tooManyPhotos",
    ));

  it("HEIC 字节 + contentType 谎报 image/jpeg：抛 photoTypeInvalid，不写 PhotoStore", () =>
    expectPhotosRejected(
      {
        ...publishInput("r1"),
        photos: [{ data: isobmffBytes("heic"), contentType: "image/jpeg" }],
      },
      "photoTypeInvalid",
    ));

  it("GIF 字节：抛 photoTypeInvalid", () =>
    expectPhotosRejected(
      { ...publishInput("r1"), photos: [GIF_BYTES] },
      "photoTypeInvalid",
    ));

  it("HTML 页面字节：抛 photoTypeInvalid", () =>
    expectPhotosRejected(
      { ...publishInput("r1"), photos: [HTML_BYTES] },
      "photoTypeInvalid",
    ));

  it("0 字节：抛 photoEmpty", () =>
    expectPhotosRejected(
      { ...publishInput("r1"), photos: [new Uint8Array(0)] },
      "photoEmpty",
    ));

  it("超过 10MB：抛 photoTooLarge", () =>
    expectPhotosRejected(
      {
        ...publishInput("r1"),
        photos: [
          concat(JPEG_BYTES, new Uint8Array(MAX_JOB_PHOTO_BYTES - JPEG_BYTES.length + 1)),
        ],
      },
      "photoTooLarge",
    ));

  it("photos 不是数组（数字）：抛 photosInvalid", () =>
    expectPhotosRejected({ ...publishInput("r1"), photos: 42 }, "photosInvalid"));

  it("照片元素是字符串（旧形式）：抛 photosInvalid", () =>
    expectPhotosRejected(
      { ...publishInput("r1"), photos: ["a string is not byte data"] },
      "photosInvalid",
    ));

  it("photos 非法 + price 0：先报 photos，照片校验在价格之前（校验区最前面）", () =>
    expectPhotosRejected(
      { ...publishInput("r1"), price: 0, photos: [GIF_BYTES] },
      "photoTypeInvalid",
    ));

  it("同一提交令牌第二次提交：返回已有 Job，不 put、不重复记 refs", async () => {
    const { repo, payments, photos, marketplace } = await setup({
      instantPayment: false,
    });
    const input: PublishJobInput = {
      ...publishInput("r1"),
      categoryId: "plumbing",
      submissionToken: "01234567-89ab-cdef-0123-456789abcdef",
      photos: [JPEG_BYTES, PNG_BYTES],
    };
    const saveRefs = vi.spyOn(repo, "saveJobPhotoRefs");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const first = await marketplace.publishJob(input);
    expect(photos.puts).toHaveLength(2);

    const second = await marketplace.publishJob(input);
    expect(second.id).toBe(first.id);
    // 第二次在落库那步提前返回：不再 put，refs 也不重写（
    // JobPhotosAlreadySavedError 不会出现）。
    expect(photos.puts).toHaveLength(2);
    expect(await repo.listJobPhotoRefs(first.id)).toEqual(
      photos.puts.map((put) => put.ref),
    );
    expect(payments.paymentIntents).toHaveLength(1);
    // 直接钉住：saveJobPhotoRefs 总共只调一次，第二次也没有走到被吞掉的
    // AlreadySaved 日志（#2312 代理验收）。
    expect(saveRefs).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("对象形式谎报 contentType 但字节合法：put 用嗅探出的类型，不听客户端（#2312 代理验收）", async () => {
    const { repo, photos, marketplace } = await setup();

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [{ data: PNG_BYTES, contentType: "image/jpeg" }],
    });

    expect(photos.puts.map((put) => put.contentType)).toEqual(["image/png"]);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual(
      photos.puts.map((put) => put.ref),
    );
  });

  it("put 抛错：只记一行固定文案的日志，Job 照常走开放阶段和付款", async () => {
    const { repo, payments, photos, marketplace } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(photos, "put").mockRejectedValue(new Error("storage down"));

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [JPEG_BYTES],
    });

    // 完整文案 + 调用次数：jobId 与错误名之外不写任何东西（无照片内容）。
    expect(log).toHaveBeenCalledTimes(1);
    // 只有这一个参数：不把错误对象或照片数据作为第二个参数带出去。
    expect(log.mock.calls[0]).toEqual([
      `job photos for new job ${job.id}: Error`,
    ]);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
    // Job 照常走后面的开放阶段和付款流程（withInstantPayment 下发布即 open）。
    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toHaveLength(1);
    log.mockRestore();
  });

  it("saveJobPhotoRefs 抛错：同样只记日志，put 留下的孤儿对象可接受，Job 照常发布", async () => {
    const { repo, payments, photos, marketplace } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "saveJobPhotoRefs").mockRejectedValue(new Error("db down"));

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      photos: [JPEG_BYTES],
    });

    expect(log).toHaveBeenCalledTimes(1);
    // 只有这一个参数：不把错误对象或照片数据作为第二个参数带出去。
    expect(log.mock.calls[0]).toEqual([
      `job photos for new job ${job.id}: Error`,
    ]);
    expect(photos.puts).toHaveLength(1);
    expect(await repo.listJobPhotoRefs(job.id)).toEqual([]);
    expect(job.status).toBe("open");
    expect(payments.paymentIntents).toHaveLength(1);
    log.mockRestore();
  });
});

describe("publishJob 的 address.postcode × 恶意输入用例集（#525）", () => {
  // 地址其余三个字段合法，只把 postcode 换成恶意值：normalizeJobAddress
  //（app/core/job-address.ts）在落库前、创建 PaymentIntent 前拒绝，抛普通
  // Error（文案只写字段名和问题类别，不含输入值），不要求
  // PublishJobRejectedError。address 的四个字段在 PublishJobInput 里就是
  // unknown（HTTP 表单直通），恶意值原样传入，不做 String() 强转。
  // instantPayment: false（发布走 PaymentIntent，测的就是扣款前拒绝，
  // 不要 withInstantPayment 包装）。
  async function expectRejectedWithoutSideEffects(postcode: unknown) {
    const { repo, payments, marketplace } = await setup({
      instantPayment: false,
    });
    const rejected = marketplace.publishJob({
      ...publishInput("r1"),
      address: { street: "1 Main St", suburb: "Ōtāhuhu", city: "Auckland", postcode },
    });

    // 断言错误来自 postcode 校验本身，而不是别的前置条件碰巧先抛错。
    await expect(rejected).rejects.toThrow(/^address\.postcode /);
    expect(payments.paymentIntents).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  }

  // 控制字符：单独的 TAB/LF/CR 先被 trim 成空串报「must not be empty」，
  // NUL/VT/FF/DEL 与夹在中间的形态过控制字符检查，同一批断言。
  it.each(controlChars)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  // 斜杠 / 反斜杠、协议与 @、非 ASCII 近形字符、空串与超长串：都过不了
  // 「恰好 4 位 ASCII 数字」的邮编检查。
  it.each(slashBackslash)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(protocolAndAt)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(nonAsciiLookalikes)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it.each(emptyAndLong)("$label：拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  // 非字符串（含只有一个合法值的数组）不能靠强转放行；Symbol 走
  // typeof 关卡拒绝，不进字符串模板。
  it.each(nonStrings)("$label：拒绝且无副作用，不抛 TypeError", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );
});

describe("publishJob 的 requiredEquipment（#381）", () => {
  /**
   * 喂未校验的 requiredEquipment（#381 恶意输入用例集）：经
   * { requiredEquipment?: unknown } 超类型视图原样写入（字段类型就是
   * unknown，直传也能过编译；显式走视图和 withUntrustedCategoryId
   * 同款，标明「未校验的外部输入直通 Core」）。
   */
  function withUntrustedEquipment(
    input: PublishJobInput,
    requiredEquipment: unknown,
  ): PublishJobInput {
    (input as { requiredEquipment?: unknown }).requiredEquipment =
      requiredEquipment;
    return input;
  }

  it('合法子集去重后按 EQUIPMENT_IDS 顺序保存：["van","car","car"] → ["car","van"]', async () => {
    const { repo, marketplace } = await setup();

    const job = await marketplace.publishJob(
      withUntrustedEquipment({ ...publishInput("r1") }, [
        "van",
        "car",
        "car",
      ]),
    );

    expect(job.requiredEquipment).toEqual(["car", "van"]);
    expect(await repo.getJob(job.id)).toMatchObject({
      requiredEquipment: ["car", "van"],
    });
  });

  it("不传或传 [] 时，Job 上没有 requiredEquipment 键", async () => {
    const { marketplace } = await setup();

    const absent = await marketplace.publishJob(publishInput("r1"));
    expect("requiredEquipment" in absent).toBe(false);

    const empty = await marketplace.publishJob(
      withUntrustedEquipment({ ...publishInput("r1") }, []),
    );
    expect("requiredEquipment" in empty).toBe(false);
  });

  // nonStrings 里的 undefined 表示「没传 requiredEquipment」：是合法值
  // （Job 上不带这个键，上面单独断言过），不在 equipmentInvalid 的
  // it.each 里；其余值（含 null）整体传入时不是合法数组。
  const nonStringCases = nonStrings.filter(
    (testCase) => testCase.value !== undefined,
  );

  async function expectRejectedWithoutSideEffects(
    requiredEquipment: unknown,
  ) {
    const { repo, payments, marketplace } = await setup();
    const rejected = marketplace.publishJob(
      withUntrustedEquipment({ ...publishInput("r1") }, requiredEquipment),
    );
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "requiredEquipment",
      code: "equipmentInvalid",
    });

    // 校验在收款之前：不扣款、不写 Job、不记账。
    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  }

  // 非数组（含 null、对象、数字、Symbol）不能靠强转或静默丢弃放行。
  it.each(nonStringCases)("$label：整体传入拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  // 数组里混进非字符串元素（含 Symbol，typeof 关卡拒绝、不进字符串模板）。
  it.each(nonStringCases)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(["car", value]),
  );

  // 恶意字符串包成单元素数组：都不是 EQUIPMENT_IDS 里的已知值。
  it.each(allMaliciousStrings)("$label：未知值拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  // 长度上限 8（#381 的 sandcastle:decided）：在遍历和去重之前判断，
  // 全是合法值的 9 元素数组也拒。
  it("长度 9 的数组（重复的合法值）：拒绝且无副作用", () =>
    expectRejectedWithoutSideEffects(Array(9).fill("car")));
});

describe("publishJob 的 requiredCredentials（#499 拆 1/2）", () => {
  /**
   * 喂未校验的 requiredCredentials：与 withUntrustedEquipment 同款，经
   * { requiredCredentials?: unknown } 超类型视图原样写入（字段类型就是
   * unknown，标明「未校验的外部输入直通 Core」）。
   */
  function withUntrustedCredentials(
    input: PublishJobInput,
    requiredCredentials: unknown,
  ): PublishJobInput {
    (input as { requiredCredentials?: unknown }).requiredCredentials =
      requiredCredentials;
    return input;
  }

  it('合法输入去重后按类型 sortOrder 保存：["police-vetting","electrician","electrician"] → ["electrician","police-vetting"]', async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob(
      withUntrustedCredentials({ ...publishInput("r1") }, [
        "police-vetting",
        "electrician",
        "electrician",
      ]),
    );

    expect(job.requiredCredentials).toEqual([
      "electrician",
      "police-vetting",
    ]);
    expect(await marketplace.getJob(job.id)).toMatchObject({
      requiredCredentials: ["electrician", "police-vetting"],
    });
  });

  it("不传或传 [] 时，Job 上没有 requiredCredentials 键", async () => {
    const { marketplace } = await setup();

    const absent = await marketplace.publishJob(publishInput("r1"));
    expect("requiredCredentials" in absent).toBe(false);

    const empty = await marketplace.publishJob(
      withUntrustedCredentials({ ...publishInput("r1") }, []),
    );
    expect("requiredCredentials" in empty).toBe(false);
  });

  // nonStrings 里的 undefined 表示「没传 requiredCredentials」：是合法值
  //（Job 上不带这个键，上面单独断言过），不在 it.each 里。
  const nonStringCases = nonStrings.filter(
    (testCase) => testCase.value !== undefined,
  );

  async function expectRejectedWithoutSideEffects(
    requiredCredentials: unknown,
    prepare?: (repo: InMemoryRepository) => Promise<void>,
  ) {
    const { repo, payments, marketplace } = await setup();
    if (prepare !== undefined) {
      await prepare(repo);
    }
    const rejected = marketplace.publishJob(
      withUntrustedCredentials({ ...publishInput("r1") }, requiredCredentials),
    );
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field: "requiredCredentials",
      code: "credentialInvalid",
    });

    // 校验在收款之前：不扣款、不写 Job、不记账。
    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  }

  // 非数组（含 null、对象、数字、Symbol）不能靠强转或静默丢弃放行；
  // null 在验收标准里点名，单独再测一次。
  it.each(nonStringCases)("$label：整体传入拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(value),
  );

  it("null：整体传入拒绝且无副作用", () =>
    expectRejectedWithoutSideEffects(null));

  // 数组里混进非字符串元素（含 Symbol，typeof 关卡拒绝、不进字符串模板）。
  it.each(nonStringCases)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects(["electrician", value]),
  );

  // 恶意字符串包成单元素数组：都过不了 CATEGORY_ID（控制字符、斜杠、
  // 协议、近形字符、空串、超长串），先挡掉再查库。
  it.each(controlChars)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  it.each(slashBackslash)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  it.each(protocolAndAt)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  it.each(nonAsciiLookalikes)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  it.each(emptyAndLong)("$label：作为数组元素拒绝且无副作用", ({ value }) =>
    expectRejectedWithoutSideEffects([value]),
  );

  it("含未知的类型 id：拒绝且无副作用", () =>
    expectRejectedWithoutSideEffects(["electrician", "no-such-credential"]));

  it("含已停用的类型 id：拒绝且无副作用", () =>
    expectRejectedWithoutSideEffects(["electrician"], async (repo) => {
      // InMemoryRepository 构造时装入预置五类（#492）：停用 electrician。
      const preset = PRESET_CREDENTIAL_TYPES.find(
        (type) => type.id === "electrician",
      );
      assert(preset !== undefined);
      await repo.saveCredentialType({ ...preset, active: false });
    }));

  // 长度上限 8（同 #381 的 sandcastle:decided）：在去重之前判断，全是
  // 合法值的 9 元素数组也拒。
  it("长度 9 的数组（重复的合法值）：拒绝且无副作用", () =>
    expectRejectedWithoutSideEffects(Array(9).fill("electrician")));

  // #717：Category 预置的接单所需 Credential 并进 job.requiredCredentials。
  // 带默认输入发到持牌类预置（plumbing，生效费率 5% + $0、$80 Call-out）。
  function licensedInput(requesterId: string): PublishJobInput {
    return { ...publishInput(requesterId), categoryId: "plumbing" };
  }

  it("发到 plumbing：快照带 requiredCredential，Job 的 requiredCredentials 为 [\"plumber\"]", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob(licensedInput("r1"));

    expect(job.category?.requiredCredential).toBe("plumber");
    expect(job.requiredCredentials).toEqual(["plumber"]);
    expect(await marketplace.getJob(job.id)).toMatchObject({
      requiredCredentials: ["plumber"],
    });
  });

  it("Requester 另选 [\"police-vetting\"] 再发 plumbing：并集按 sortOrder 排为 [\"plumber\",\"police-vetting\"]", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob(
      withUntrustedCredentials(licensedInput("r1"), ["police-vetting"]),
    );

    expect(job.requiredCredentials).toEqual(["plumber", "police-vetting"]);
  });

  it("Requester 另选 [\"plumber\"] 再发 plumbing：去重，结果仍为 [\"plumber\"]", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob(
      withUntrustedCredentials(licensedInput("r1"), ["plumber"]),
    );

    expect(job.requiredCredentials).toEqual(["plumber"]);
  });

  it("plumber 类型已停用再发 plumbing：不拒绝发布，照样并进去", async () => {
    const { repo, marketplace } = await setup();
    const preset = PRESET_CREDENTIAL_TYPES.find(
      (type) => type.id === "plumber",
    );
    assert(preset !== undefined);
    await repo.saveCredentialType({ ...preset, active: false });

    const job = await marketplace.publishJob(licensedInput("r1"));

    expect(job.requiredCredentials).toEqual(["plumber"]);
  });

  it("Category 引用类型表里没有的 id：不丢弃，排在已知类型之后", async () => {
    const { repo, marketplace } = await setup();
    const plumbing = await repo.getCategory("plumbing");
    assert(plumbing !== undefined);
    await repo.saveCategory({ ...plumbing, requiredCredential: "legacy-licence" });

    const job = await marketplace.publishJob(
      withUntrustedCredentials(licensedInput("r1"), ["police-vetting"]),
    );

    expect(job.requiredCredentials).toEqual(["police-vetting", "legacy-licence"]);
  });

  it("发到没设 requiredCredential 的 Category（general-repair）：Job 上没有 requiredCredentials 键", async () => {
    const { marketplace } = await setup();

    const job = await marketplace.publishJob(publishInput("r1"));

    expect("requiredCredentials" in job).toBe(false);
  });
});

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

describe("publishJob 的送货字段（#474，#12）", () => {
  // PICKUP_ADDRESS / FULL_DELIVERY / deliveryInput 提到模块层（#1849）：
  // checkIn 的送货取货用例也要造同一形状的送货单，不复制字面量。

  it("字段齐全：7 个送货字段原样存进 Job", async () => {
    const { repo, marketplace } = await setup();

    const job = await marketplace.publishJob(deliveryInput());

    expect(job).toMatchObject({
      dropoffStreet: "128 Ponsonby Road",
      dropoffSuburb: "Ponsonby",
      dropoffCity: "Auckland",
      dropoffPostcode: "1011",
      pickupReference: "PM-48213",
      cargoSize: "12 lengths of 4.8 m timber",
      cargoWeightKg: 180,
    });
    expect(await repo.getJob(job.id)).toMatchObject({
      pickupReference: "PM-48213",
      cargoWeightKg: 180,
    });
  });

  // 逐项缺字段（AC1）：每项都抛对应的 field 和 code，且校验在扣款前
  // ——不扣款、不写 Job、不记账（照 #381 的无副作用断言）。
  it.each([
    {
      label: "缺取货地址（address）",
      field: "address",
      make: () => {
        const input = deliveryInput();
        delete (input as Partial<PublishJobInput>).address;
        return input;
      },
    },
    {
      label: "缺送达地址（dropoff）",
      field: "dropoffAddress",
      make: () => deliveryInput({ ...FULL_DELIVERY, dropoff: undefined }),
    },
    {
      label: "缺 Pickup Reference",
      field: "pickupReference",
      make: () =>
        deliveryInput({ ...FULL_DELIVERY, pickupReference: undefined }),
    },
    {
      label: "缺货物尺寸（cargoSize）",
      field: "cargoSize",
      make: () => deliveryInput({ ...FULL_DELIVERY, cargoSize: undefined }),
    },
    {
      label: "缺货物重量（cargoWeightKg）",
      field: "cargoWeightKg",
      make: () =>
        deliveryInput({ ...FULL_DELIVERY, cargoWeightKg: undefined }),
    },
  ])("$label：抛 deliveryFieldMissing，不扣款、不建单", async ({ field, make }) => {
    const { repo, payments, marketplace } = await setup();
    const rejected = marketplace.publishJob(make());
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field,
      code: "deliveryFieldMissing",
    });

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  // 逐项格式非法（#1061，非法值取自 delivery-job.test.ts）：与缺字段
  // 同样在扣款前拒绝——不扣款、不建 PaymentIntent、不写 Job、不记账。
  it.each([
    {
      label: "Pickup Reference 带斜杠（白名单外）",
      field: "pickupReference",
      make: () => deliveryInput({ ...FULL_DELIVERY, pickupReference: "PM/1" }),
    },
    {
      label: "Pickup Reference 非字符串",
      field: "pickupReference",
      make: () => deliveryInput({ ...FULL_DELIVERY, pickupReference: 42 }),
    },
    {
      label: "货物尺寸带控制字符",
      field: "cargoSize",
      make: () =>
        deliveryInput({ ...FULL_DELIVERY, cargoSize: "secret\u0007cargo" }),
    },
    {
      label: "货物尺寸超长（trim 后超过 100 字符）",
      field: "cargoSize",
      make: () =>
        deliveryInput({
          ...FULL_DELIVERY,
          cargoSize: "x".repeat(MAX_CARGO_SIZE_LENGTH + 1),
        }),
    },
    {
      label: "送达地址不是对象（字符串）",
      field: "dropoffAddress",
      make: () =>
        deliveryInput({ ...FULL_DELIVERY, dropoff: "128 Ponsonby Road" }),
    },
    {
      label: "货物重量 0（下限外）",
      field: "cargoWeightKg",
      make: () => deliveryInput({ ...FULL_DELIVERY, cargoWeightKg: 0 }),
    },
    {
      label: "货物重量科学计数字符串",
      field: "cargoWeightKg",
      make: () => deliveryInput({ ...FULL_DELIVERY, cargoWeightKg: "1e3" }),
    },
    {
      label: "送达地址邮编 3 位",
      field: "dropoffAddress",
      make: () =>
        deliveryInput({
          ...FULL_DELIVERY,
          dropoff: {
            street: "128 Ponsonby Road",
            suburb: "Ponsonby",
            city: "Auckland",
            postcode: "101",
          },
        }),
    },
  ])("$label：抛 deliveryFieldInvalid，不扣款、不建单", async ({ field, make }) => {
    const { repo, payments, marketplace } = await setup();
    const rejected = marketplace.publishJob(make());
    await expect(rejected).rejects.toBeInstanceOf(PublishJobRejectedError);
    await expect(rejected).rejects.toMatchObject({
      field,
      code: "deliveryFieldInvalid",
    });

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  // 取货地址格式非法（#1264）：normalizeJobAddress 早于送货字段校验，
  // 抛的是普通 Error（文案「address.postcode …」），不是
  // PublishJobRejectedError，所以单独一个 it，照 #525 的写法断言。
  it("取货地址邮编 3 位：抛普通 Error，不扣款、不建单", async () => {
    const { repo, payments, marketplace } = await setup();
    const input = deliveryInput();
    input.address = { ...PICKUP_ADDRESS, postcode: "101" };

    const rejected = marketplace.publishJob(input);
    // 断言错误来自 postcode 校验本身，而不是送货字段校验碰巧先抛错。
    await expect(rejected).rejects.toThrow(/^address\.postcode /);
    await expect(rejected).rejects.not.toBeInstanceOf(PublishJobRejectedError);

    expect(payments.paymentIntents).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("别的 Category（plumbing）传了 delivery：不报错也不保存", async () => {
    const { repo, marketplace } = await setup();

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      delivery: FULL_DELIVERY,
    });

    const saved = await repo.getJob(job.id);
    assert(saved !== undefined);
    for (const key of [
      "dropoffStreet",
      "dropoffSuburb",
      "dropoffCity",
      "dropoffPostcode",
      "pickupReference",
      "cargoSize",
      "cargoWeightKg",
    ] as const) {
      expect(saved, key).not.toHaveProperty(key);
    }
    expect(JSON.stringify(saved)).not.toContain("PM-48213");
    expect(JSON.stringify(saved)).not.toContain("Ponsonby");
  });

  // #690：送货类把 Check-in 当取货（GLOSSARY「Check-in」），不新增列——
  // 取货时间是 checkedInAt，取货照片是 beforePhotoRefs。此用例锁定该契约
  // （路由按它展示「取货」文案），Core 本身不用改。
  it("grab 后 checkIn：checkedInAt 来自时钟、beforePhotoRefs 是取货照片（#690）", async () => {
    const { marketplace, clock } = await setup();

    const job = await marketplace.publishJob(deliveryInput());
    const grabbed = await marketplace.grab("w1", job.id);
    const minute = 60 * 1000;

    // 签到时间规则（#1541，#1615 调夹具）：最早在 Time Window 开始前 1
    // 小时签到，拨到开放时刻再前进 1 分钟。
    clock.set(checkInOpensAt(job.timeWindow));
    clock.advance(minute);
    const checkedIn = await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("pickup-photo-bytes-1"), withCapture("pickup-photo-bytes-2")],
    });

    expect(checkedIn.checkedInAt?.getTime()).toBe(
      checkInOpensAt(job.timeWindow).getTime() + minute,
    );
    expect(checkedIn.beforePhotoRefs).toEqual(["photo-1", "photo-2"]);
  });
});

/** 把 Promise 的成功 / 失败都变成值，供 Promise.all 里同时观察两次 Grab 的结果。 */
function capture<T>(
  p: Promise<T>,
): Promise<
  { ok: true; value: T } | { ok: false; error: unknown }
> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

describe("listOpenJobs / grab", () => {
  it("listOpenJobs 走 repo.listOpenJobs，不再 listJobs 全表后内存过滤（#2473）", async () => {
    const { marketplace, repo } = await setup();
    await marketplace.publishJob(publishInput("r1"));
    await marketplace.publishJob(publishInput("r2"));
    // 基线：open 子集（含顺序）在 spy 之前取，避免污染调用计数
    const all = await repo.listJobs();
    const listOpenJobs = vi.spyOn(repo, "listOpenJobs");
    const listJobs = vi.spyOn(repo, "listJobs");

    const open = await marketplace.listOpenJobs();

    expect(listOpenJobs).toHaveBeenCalledTimes(1);
    expect(listJobs).not.toHaveBeenCalled();
    expect(open.map((j) => j.id)).toEqual(
      all.filter((j) => j.status === "open").map((j) => j.id),
    );
  });

  it("listOpenJobs 列出已发布的 open Job", async () => {
    const { marketplace } = await setup();
    const a = await marketplace.publishJob(publishInput("r1"));
    const b = await marketplace.publishJob(publishInput("r2"));

    const open = await marketplace.listOpenJobs();
    expect(open).toHaveLength(2);
    expect(open.map((j) => j.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("两个 Worker 并发 Grab 同一 Job（Promise.all）只有一人成功", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const [first, second] = await Promise.all([
      capture(marketplace.grab("w1", job.id)),
      capture(marketplace.grab("w2", job.id)),
    ]);

    if (!first.ok || second.ok) {
      throw new Error("expected exactly one grab to succeed");
    }
    expect(first.value.workerId).toBe("w1");
    expect(second.error).toBeInstanceOf(Error);
    expect(second.error).toMatchObject({ message: expect.stringMatching(/no longer open/) });
  });

  it("Grab 成功后 Job 不再出现在 listOpenJobs，getAssignment 查到成功者的 Assignment", async () => {
    const { marketplace, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const assignment = await marketplace.grab("w1", job.id);

    expect(await marketplace.listOpenJobs()).toEqual([]);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    const found = await marketplace.getAssignment(assignment.id);
    expect(found?.status).toBe("grabbed");
    expect(found?.workerId).toBe("w1");
    expect(found?.jobId).toBe(job.id);
    expect(notifier.items).toEqual([
      {
        id: expect.any(String),
        userId: "r1",
        event: { kind: "jobGrabbed", jobId: job.id },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);
  });

  it("通知写入失败不影响 Grab：Assignment 照常建立，错误只记一条日志且不带错误文本（#536）", async () => {
    const { marketplace, repo } = await setup({
      notifier: new PublishFailsNotifier(),
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const assignment = await marketplace.grab("w1", job.id);

    expect(assignment.status).toBe("grabbed");
    expect(assignment.workerId).toBe("w1");
    expect((await repo.getAssignment(assignment.id))?.status).toBe("grabbed");
    expect(error).toHaveBeenCalledTimes(1);
    // 日志只有 kind 和 id，没有错误 message
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  // #3874：查通知收件人（recipientsFor）在 claimJob 提交之后，高并发下
  // 撞上连接池超时 / 锁超时时 Assignment 已经写入。这一步同样兜住：
  // Grab 结果不变，只记一条日志（口径同 #536：只带 error.name）。不兜
  // 的话抢赢的 Worker 会看到抢单失败，而他已经有 Assignment。Auto-Grab
  // 调度走同一条 grab。
  it("查通知收件人失败不影响 Grab：Assignment 照常建立，错误只记一条日志且不带错误文本（#3874）", async () => {
    const repo = new GetOrganizationFailsRepo();
    const { marketplace, notifier } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const assignment = await marketplace.grab("w1", job.id);

    expect(assignment.status).toBe("grabbed");
    expect(assignment.workerId).toBe("w1");
    expect(assignment.jobId).toBe(job.id);
    // 库里只有这一个 Assignment，状态 grabbed。
    expect(await repo.listAssignments()).toEqual([
      expect.objectContaining({
        id: assignment.id,
        status: "grabbed",
        workerId: "w1",
        jobId: job.id,
      }),
    ]);
    // 收件人没查到，没有通知可发。
    expect(notifier.items).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志完整比对：kind + Job id + error.name，不带错误 message。
    expect(error.mock.calls).toEqual([[`notification jobGrabbed ${job.id}: Error`]]);
    error.mockRestore();
  });

  // #1998：自动成交记来源。grab 的 opts.auto 只有调度进程传（ADR 0014），
  // 命令层的手动入口不暴露；autoGrabbedAt 是每天上限与两单最小间隔的
  // 计数依据（#1997 的存储，#1998 接进规则）。
  it("grab 带 auto: true 记 autoGrabbedAt = 成交时刻；不带则不记（#1998）", async () => {
    const { marketplace, clock, repo } = await setup();
    const autoJob = await marketplace.publishJob(publishInput("r1"));
    const manualJob = await marketplace.publishJob(publishInput("r2"));

    const auto = await marketplace.grab("w1", autoJob.id, { auto: true });
    expect(auto.autoGrabbedAt).toEqual(clock.now());
    // 存储里也带（getAssignment 读回同一份）。
    expect((await repo.getAssignment(auto.id))?.autoGrabbedAt).toEqual(clock.now());

    const manual = await marketplace.grab("w2", manualJob.id);
    expect("autoGrabbedAt" in manual).toBe(false);
    expect("autoGrabbedAt" in (await repo.getAssignment(manual.id))!).toBe(false);
  });

  // #479：与该 Worker 进行中 Assignment 的 Time Window 重叠的 Job 不能
  // Grab。按小时偏移取时间段（validTimeWindow 的 start 是当天 08:00Z）。
  function windowAt(startHour: number, endHour: number) {
    const at = (hour: number) =>
      new Date(new Date("2026-12-09T08:00:00.000Z").getTime() + hour * 3_600_000);
    return { start: at(startHour - 8), end: at(endHour - 8) };
  }

  it("Time Window 与该 Worker 进行中 Assignment 重叠：抛 GrabRejectedError(timeWindowOverlap)，Job 仍 open、无 Assignment、不发通知（#479）", async () => {
    const { marketplace, repo, notifier } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 12),
    });
    await marketplace.grab("w1", first.id);

    // 另一个 Requester 发布完全重叠的第二张（[10,14) ⊂ 同一天）
    const second = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(10, 14),
    });

    const rejection = await marketplace.grab("w1", second.id).then(
      () => {
        throw new Error("expected the overlapping grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("timeWindowOverlap");
    }
    // 拒绝不留副作用：Job 仍 open，没有 Assignment，也不发通知
    expect((await marketplace.getJob(second.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.workerId === "w1"),
    ).toHaveLength(1);
    expect(notifier.items).toEqual([
      expect.objectContaining({
        userId: "r1",
        event: { kind: "jobGrabbed", jobId: first.id },
      }),
    ]);
  });

  it("首尾相接（上一张 end == 下一张 start）不算重叠，能 Grab（#479）", async () => {
    const { marketplace } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 12),
    });
    await marketplace.grab("w1", first.id);
    const second = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(12, 14),
    });

    const assignment = await marketplace.grab("w1", second.id);

    expect(assignment.status).toBe("grabbed");
    expect((await marketplace.getJob(second.id))?.status).toBe("grabbed");
  });

  it("不同 Worker 的时间段互不影响：w2 能 Grab 与 w1 进行中单重叠的 Job（#479）", async () => {
    const { marketplace } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 12),
    });
    await marketplace.grab("w1", first.id);
    const second = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(8, 12),
    });

    const assignment = await marketplace.grab("w2", second.id);

    expect(assignment.workerId).toBe("w2");
    expect((await marketplace.getJob(second.id))?.status).toBe("grabbed");
  });

  it("已 accepted 的 Assignment 不算进行中：同一 Worker 能 Grab 重叠的新 Job（#479）", async () => {
    const { marketplace, clock } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 12),
    });
    const assignment = await marketplace.grab("w1", first.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    clock.set(checkInOpensAt(first.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.accept("r1", assignment.id);

    const second = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(8, 12),
    });
    const next = await marketplace.grab("w1", second.id);

    expect(next.status).toBe("grabbed");
    expect((await marketplace.getJob(second.id))?.status).toBe("grabbed");
  });

  it("同一 Worker 并发 Grab 两张重叠单（Promise.all）只成功一张，另一张抛 GrabRejectedError 且 Job 仍 open（#479）", async () => {
    const { marketplace } = await setup();
    // 两张新单互相重叠（[20,24) 与 [22,26)），且都不与 w1 已有的单
    // 重叠：并发时哪张先落地不定，但另一张必须因与刚落地的那张重叠被拒
    const a = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(20, 24),
    });
    const b = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(22, 26),
    });

    const results = await Promise.all(
      [a, b].map((job) =>
        marketplace
          .grab("w1", job.id)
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
    expect(succeeded[0].value.workerId).toBe("w1");
    expect(isGrabRejectedError(rejected[0].error)).toBe(true);
    if (isGrabRejectedError(rejected[0].error)) {
      expect(rejected[0].error.code).toBe("timeWindowOverlap");
    }
    // 被拒的那张 Job 仍是 open，Worker 手里只有一张 Assignment
    expect((await marketplace.getJob(rejected[0].job.id))?.status).toBe("open");
    expect((await marketplace.getJob(succeeded[0].job.id))?.status).toBe("grabbed");
  });

  // #624（#499 拆 2/2）：Job 的 requiredCredentials 每一项都必须是该
  // Worker 当前有效的 Credential，缺任何一项 Grab 被拒。发布侧校验在
  // #498 的另一张子票，这里直接用 repo.saveJob 造带要求的 open Job。
  async function saveOpenJob(
    repo: InMemoryRepository,
    requiredCredentials?: string[],
    timeWindow = validTimeWindow(),
  ) {
    return repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow,
      status: "open",
      publishedAt: NOW,
      ...(requiredCredentials === undefined ? {} : { requiredCredentials }),
    });
  }

  it.each([
    ["没有对应记录", "none"],
    ["记录在 pending 状态", "pending"],
    ["记录被 rejected", "rejected"],
  ] as const)(
    "缺少所需 Credential（%s）：抛 GrabRejectedError(credentialMissing)，missing 带缺的类型，Job 仍 open、无 Assignment、不发通知（#624）",
    async (_label, credentialState) => {
      const { marketplace, repo, notifier } = await setup();
      if (credentialState !== "none") {
        await repo.createWorkerCredential({
          id: "wc-1",
          workerId: "w1",
          typeId: "electrician",
          licenceNumber: "EW-1",
          photoRef: "photo-1",
          status: credentialState,
          ...(credentialState === "rejected"
            ? { reviewedBy: "operator-1", reviewedAt: NOW }
            : {}),
          submittedAt: NOW,
        });
      }
      const job = await saveOpenJob(repo, ["electrician"]);

      const rejection = await marketplace.grab("w1", job.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("credentialMissing");
        expect(rejection.missing).toEqual(["electrician"]);
      }
      // 拒绝不留副作用：Job 仍 open，没有 Assignment，也不发通知
      expect((await marketplace.getJob(job.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.workerId === "w1"),
      ).toHaveLength(0);
      expect(notifier.items).toEqual([]);
    },
  );

  it("缺多项时 missing 正好列出缺的那几项、顺序与 Job 上的一致（#624）", async () => {
    const { marketplace, repo } = await setup();
    // 要求两项，Worker 只持有其中有效的 plumber：缺 gasfitter 和
    // electrician，顺序跟 Job 的 requiredCredentials 一致
    await repo.createWorkerCredential({
      id: "wc-plumber",
      workerId: "w1",
      typeId: "plumber",
      licenceNumber: "PL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await saveOpenJob(repo, ["gasfitter", "plumber", "electrician"]);

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("credentialMissing");
      expect(rejection.missing).toEqual(["gasfitter", "electrician"]);
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
  });

  it("Credential 过期后 Grab 被拒：FakeClock 推过 expiresAt 前能抢、推过后 credentialMissing（#624）", async () => {
    const { marketplace, repo, clock } = await setup();
    const expiresAt = new Date(NOW.getTime() + 24 * 3600_000);
    await repo.createWorkerCredential({
      id: "wc-expiring",
      workerId: "w1",
      typeId: "electrician",
      licenceNumber: "EW-2",
      photoRef: "photo-2",
      status: "verified",
      expiresAt,
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    // 有效期内（clock 停在 NOW）能抢；两张单时间窗错开，避免先落到
    // #479 的 timeWindowOverlap
    const first = await saveOpenJob(repo, ["electrician"], windowAt(8, 10));
    expect((await marketplace.grab("w1", first.id)).status).toBe("grabbed");

    clock.advance(expiresAt.getTime() - NOW.getTime());
    const second = await saveOpenJob(repo, ["electrician"], windowAt(12, 14));

    const rejection = await marketplace.grab("w1", second.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("credentialMissing");
      expect(rejection.missing).toEqual(["electrician"]);
    }
    expect((await marketplace.getJob(second.id))?.status).toBe("open");
  });

  it("持有全部有效 Credential 时能 Grab 成功（#624）", async () => {
    const { marketplace, repo } = await setup();
    for (const [id, typeId, licence] of [
      ["wc-1", "electrician", "EW-1"],
      ["wc-2", "plumber", "PL-2"],
    ] as const) {
      await repo.createWorkerCredential({
        id,
        workerId: "w1",
        typeId,
        licenceNumber: licence,
        photoRef: `photo-${id}`,
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 30 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }
    const job = await saveOpenJob(repo, ["electrician", "plumber"]);

    const assignment = await marketplace.grab("w1", job.id);

    expect(assignment.status).toBe("grabbed");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  // #717：发到持牌类预置（plumbing）的真实发布：Category 的
  // requiredCredential 并进 Job，Grab 门槛（#624）自动生效。
  async function publishPlumbingJob(marketplace: Marketplace) {
    return marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
  }

  it("发到 plumbing：没有 plumber 的 Worker Grab 被拒，missing 为 [\"plumber\"]（#717）", async () => {
    const { marketplace, repo, notifier } = await setup();
    const job = await publishPlumbingJob(marketplace);

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("credentialMissing");
      expect(rejection.missing).toEqual(["plumber"]);
    }
    // 拒绝不留副作用：Job 仍 open，没有 Assignment，也不发通知
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.workerId === "w1"),
    ).toHaveLength(0);
    expect(notifier.items).toEqual([]);
  });

  it("发到 plumbing：持有有效 plumber 的 Worker 能 Grab（#717）", async () => {
    const { marketplace, repo } = await setup();
    await grantPlumberCredential(repo);
    const job = await publishPlumbingJob(marketplace);

    const assignment = await marketplace.grab("w1", job.id);

    expect(assignment.status).toBe("grabbed");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it.each([
    ["缺键（旧 Job）", undefined],
    ["空数组", []],
  ] as Array<[string, string[] | undefined]>)(
    "Job 不要求 Credential（%s）时行为不变：照常能 Grab（#624）",
    async (_label, requiredCredentials) => {
      const { marketplace, repo } = await setup();
      const job = await saveOpenJob(repo, requiredCredentials);

      const assignment = await marketplace.grab("w1", job.id);

      expect(assignment.status).toBe("grabbed");
      expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    },
  );

  // #482：改过 tier_rules 的用例都要恢复默认（tier_rules 是配置数据，
  // fake 的 reset 不清），照 repository-contract 的 saveTierRules 用例写。
  function withNewcomerLimit(limit: number) {
    return DEFAULT_TIER_RULES.map((rule) =>
      rule.tier === "newcomer"
        ? { ...rule, maxConcurrentAssignments: limit }
        : rule,
    );
  }

  it("并发上限按 tier_rules 即时生效：把 newcomer 上限改成 1 后下一张不重叠的单被拦（concurrencyLimit），Job 仍 open、无新 Assignment、不发通知；恢复默认后又能抢（#482）", async () => {
    const { marketplace, repo, notifier } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 10),
    });
    await marketplace.grab("w1", first.id);
    try {
      await repo.saveTierRules(withNewcomerLimit(1));
      const second = await marketplace.publishJob({
        ...publishInput("r2"),
        timeWindow: windowAt(10, 12),
      });

      const rejection = await marketplace.grab("w1", second.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }
      // 拒绝不留副作用：Job 仍 open，Worker 手里只有一张 Assignment，
      // 也只发过第一张成功的通知
      expect((await marketplace.getJob(second.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.workerId === "w1"),
      ).toHaveLength(1);
      expect(notifier.items).toEqual([
        expect.objectContaining({
          userId: "r1",
          event: { kind: "jobGrabbed", jobId: first.id },
        }),
      ]);
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }

    // 恢复默认（newcomer 上限 3）后立即放宽：不重叠的单又能抢
    const third = await marketplace.publishJob({
      ...publishInput("r3"),
      timeWindow: windowAt(12, 14),
    });
    expect((await marketplace.grab("w1", third.id)).status).toBe("grabbed");
  });

  it("上限按 Worker 的 Tier 取：accept 一张单升到 skilled 后并发上限随之放宽（#482）", async () => {
    const { marketplace, repo, clock } = await setup();
    try {
      await repo.saveTierRules(
        withNewcomerLimit(1).map((rule) =>
          rule.tier === "skilled"
            ? {
                ...rule,
                minCompletedJobs: 1,
                minAverageRating: null,
                maxConcurrentAssignments: 2,
              }
            : rule,
        ),
      );
      // newcomer（上限 1）：第一张能抢
      const a = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow: windowAt(8, 10),
      });
      const assignment = await marketplace.grab("w1", a.id);
      // 第二张不重叠，但名额已用完
      const b = await marketplace.publishJob({
        ...publishInput("r2"),
        timeWindow: windowAt(10, 12),
      });
      const rejection = await marketplace.grab("w1", b.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }

      // 走完这张单（accepted）：完成 1 单、无评分也满足 skilled 的门槛
      //（minCompletedJobs 1、不看平均分），Tier 升到 skilled
      clock.set(checkInOpensAt(a.timeWindow));
      await marketplace.checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      });
      await marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      });
      await marketplace.accept("r1", assignment.id);

      // skilled（上限 2）：b 和 c（互不重叠、也不在时段上撞 a）都能抢
      expect((await marketplace.grab("w1", b.id)).status).toBe("grabbed");
      const c = await marketplace.publishJob({
        ...publishInput("r3"),
        timeWindow: windowAt(12, 14),
      });
      expect((await marketplace.grab("w1", c.id)).status).toBe("grabbed");
      // 进行中回到 2 张：第 3 张又到 skilled 的上限
      const d = await marketplace.publishJob({
        ...publishInput("r4"),
        timeWindow: windowAt(14, 16),
      });
      const atLimit = await marketplace.grab("w1", d.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(atLimit)).toBe(true);
      if (isGrabRejectedError(atLimit)) {
        expect(atLimit.code).toBe("concurrencyLimit");
      }
      expect((await marketplace.getJob(d.id))?.status).toBe("open");
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("有效 Credential 让并发上限按 certified 档执行（#491）", async () => {
    const { marketplace, repo } = await setup();
    try {
      // 完成单数与平均分门槛全降为 0（单调不减仍成立）：同一批统计下，
      // 没有有效 Credential 落在 senior（上限 8），有则到 certified（10）。
      await repo.saveTierRules(
        DEFAULT_TIER_RULES.map((rule) =>
          rule.tier === "newcomer"
            ? rule
            : { ...rule, minCompletedJobs: 0, minAverageRating: null },
        ),
      );
      await repo.createWorkerCredential({
        id: "wc-1",
        workerId: "w1",
        typeId: "electrician",
        licenceNumber: "EW-1",
        photoRef: "photo-1",
        status: "verified",
        // clock 停在 NOW，抓单期间不会过期
        expiresAt: new Date(NOW.getTime() + 30 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      // 抢到 senior 上限（8）之外的第 9、10 张：certified 上限内都能抢
      for (let i = 0; i < 10; i += 1) {
        const job = await marketplace.publishJob({
          ...publishInput("r1"),
          timeWindow: windowAt(8 + i * 2, 10 + i * 2),
        });
        expect((await marketplace.grab("w1", job.id)).status).toBe("grabbed");
      }
      // 第 11 张到 certified 上限：拒绝（concurrencyLimit），Job 仍 open
      const eleventh = await marketplace.publishJob({
        ...publishInput("r2"),
        timeWindow: windowAt(28, 30),
      });
      const rejection = await marketplace.grab("w1", eleventh.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }
      expect((await marketplace.getJob(eleventh.id))?.status).toBe("open");
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("Grab 按 clock.now() 判 Credential 有效性：到期前按 certified 放行第 9 张，时钟越过到期点后回落 senior 被拦（#491）", async () => {
    const { marketplace, repo, clock } = await setup();
    try {
      await repo.saveTierRules(
        DEFAULT_TIER_RULES.map((rule) =>
          rule.tier === "newcomer"
            ? rule
            : { ...rule, minCompletedJobs: 0, minAverageRating: null },
        ),
      );
      // 到期点选在 NOW 之后 1 天：按注入的 clock 仍有效；若实现改读墙钟
      //（已晚于该时刻），第 9 张就会被按 senior 上限（8）拦下。
      const expiresAt = new Date(NOW.getTime() + 24 * 3600_000);
      await repo.createWorkerCredential({
        id: "wc-clock",
        workerId: "w1",
        typeId: "electrician",
        licenceNumber: "EW-2",
        photoRef: "photo-2",
        status: "verified",
        expiresAt,
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      for (let i = 0; i < 9; i += 1) {
        const job = await marketplace.publishJob({
          ...publishInput("r1"),
          timeWindow: windowAt(30 + i * 2, 32 + i * 2),
        });
        expect((await marketplace.grab("w1", job.id)).status).toBe("grabbed");
      }
      clock.advance(expiresAt.getTime() - NOW.getTime());
      const tenth = await marketplace.publishJob({
        ...publishInput("r2"),
        timeWindow: windowAt(60, 62),
      });
      const rejection = await marketplace.grab("w1", tenth.id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #978：tierForWorker 顺带带回当前档规则，一次 Grab 只读一次 Tier 规则。
  it("一次 Grab 只读一次 Tier 规则（listTierRules 的 spy 计数为 1）（#978）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 10),
    });
    // publish 路径上 open-phase-candidates 也读 listTierRules，spy 装在
    // publish 之后，只计 Grab 这一段。
    const reads = vi.spyOn(repo, "listTierRules");
    try {
      await marketplace.grab("w1", job.id);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  // #1050：tierMemo 是请求内的 Tier 缓存格——命令层传入已填的格子时，
  // core grab 的并发上限复用它，不再读 Tier（tierForWorker 是 ESM 函数
  // 导入不能直接 spy，用 workerTierStats 计数；写法照上面 #978 那条）。
  it("传入已填的 tierMemo 时 grab 不再读 Tier（#1050）：并发上限复用请求内的判定", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 10),
    });
    // 预先把判定装进格子（这一步的读取发生在 spy 之前）。
    const memo: TierMemo = {
      current: tierForWorker(repo, "w1", NOW),
    };
    const stats = vi.spyOn(repo, "workerTierStats");
    try {
      await expect(
        marketplace.grab("w1", job.id, { tierMemo: memo }),
      ).resolves.toMatchObject({ status: "grabbed" });
      expect(stats).not.toHaveBeenCalled();
    } finally {
      stats.mockRestore();
    }
  });

  // 空格子（命令层还没算过 Tier）：core grab 自己算一次并填进格子，
  // 不能把空格当作「已算过」跳过并发上限的判定。
  it("传入空的 tierMemo 时 grab 自己算 Tier 并填进格子（#1050）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 10),
    });
    const memo: TierMemo = {};
    const stats = vi.spyOn(repo, "workerTierStats");
    try {
      await expect(
        marketplace.grab("w1", job.id, { tierMemo: memo }),
      ).resolves.toMatchObject({ status: "grabbed" });
      expect(stats).toHaveBeenCalledTimes(1);
      expect(memo.current).toBeDefined();
      await expect(memo.current).resolves.toMatchObject({
        tier: "newcomer",
      });
    } finally {
      stats.mockRestore();
    }
  });

  // #978：saveTierRules 先跑 validateTierRules，缺一档造不出来，只能
  // mock 仓库返回；缺 newcomer 时 tierOf 仍判 newcomer，正好走兜底分支。
  it("规则缺了当前档：退回默认上限并记日志——newcomer 档缺失时前 3 张不重叠单仍能抢，第 4 张被 concurrencyLimit 拒、Job 仍 open，日志是固定文案且不带 Worker 手机号 / id（#978）", async () => {
    const { marketplace, repo } = await setup();
    const jobs = [];
    for (let i = 0; i < 4; i += 1) {
      jobs.push(
        await marketplace.publishJob({
          ...publishInput(`r${i + 1}`),
          timeWindow: windowAt(8 + i * 2, 10 + i * 2),
        }),
      );
    }
    const reads = vi.spyOn(repo, "listTierRules").mockResolvedValue(
      DEFAULT_TIER_RULES.filter((rule) => rule.tier !== "newcomer").map(
        (rule) => ({ ...rule }),
      ),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 默认 newcomer 上限 3：兜底后前 3 张（互不重叠）都能抢
      for (let i = 0; i < 3; i += 1) {
        expect((await marketplace.grab("w1", jobs[i].id)).status).toBe(
          "grabbed",
        );
      }
      const rejection = await marketplace.grab("w1", jobs[3].id).then(
        () => {
          throw new Error("expected the grab to be rejected");
        },
        (caught: unknown) => caught,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("concurrencyLimit");
      }
      // 拒绝不留副作用：Job 仍 open
      expect((await marketplace.getJob(jobs[3].id))?.status).toBe("open");
      // 4 次 Grab 每次都缺档，各记一条固定文案，只带档名；整组调用参数
      // 全等比对，额外参数（如 Worker id）也会让断言失败（#978 验收补）
      const fixed =
        "tier rule missing for newcomer, falling back to default limit";
      expect(error.mock.calls).toEqual([[fixed], [fixed], [fixed], [fixed]]);
    } finally {
      reads.mockRestore();
      error.mockRestore();
    }
  });

  // #581：真实收款起这两种状态在发布链路出现（ADR 0010），核心层
  // listOpenJobs 只回 open、grab 只认 open，直接用 repo 存数据验证。
  it.each(["pendingPayment", "paymentFailed"] as const)(
    "%s 的 Job 不出现在 listOpenJobs，也不能被 Grab（#581）",
    async (status) => {
      const { repo, marketplace } = await setup();
      const open = await repo.saveJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: validTimeWindow(),
        status: "open",
        publishedAt: NOW,
      });
      const hidden = await repo.saveJob({
        requesterId: "r1",
        title: "Move a sofa",
        description: { text: "Sofa move", lang: "en" },
        price: 8_000,
        timeWindow: validTimeWindow(),
        status,
        publishedAt: NOW,
      });

      expect((await marketplace.listOpenJobs()).map((j) => j.id)).toEqual([
        open.id,
      ]);
      await expect(marketplace.grab("w1", hidden.id)).rejects.toThrow(
        /no longer open/,
      );
      expect((await marketplace.getJob(hidden.id))?.status).toBe(status);
      expect(await repo.listAssignments()).toEqual([]);
    },
  );

  // #961：Grab 可带期望价格（Worker 看到的价）防改价竞争：不一致时拒
  // 绝（code priceChanged）。#854 起比对移进 claimJob 的原子段，这些
  // 用例断言不变，验证移进去以后行为照旧。
  it("expectedPrice 与 Job 当前价格一致：Grab 照常成功（#961）", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const assignment = await marketplace.grab("w1", job.id, {
      expectedPrice: 10_000,
    });

    expect(assignment.status).toBe("grabbed");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("不传 expectedPrice：与现状一致，不受改价影响（#961）", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.changeJobPrice("r1", job.id, 12_000);

    const assignment = await marketplace.grab("w1", job.id);

    expect(assignment.status).toBe("grabbed");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("Requester 改价后用旧价格 Grab：抛 GrabRejectedError(priceChanged)，Job 仍 open、无 Assignment、账本前后相同、不发通知（#961）", async () => {
    const { marketplace, repo, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.changeJobPrice("r1", job.id, 12_000);
    // 改价本身会写账本（加价还建 Top-up 的 PI），基线在改价之后取。
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    const rejection = await marketplace.grab("w1", job.id, {
      expectedPrice: 10_000,
    }).then(
      () => {
        throw new Error("expected the stale-price grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("priceChanged");
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("已被抢走的 Job 用旧价格 Grab：仍报「no longer open」，不报 priceChanged（#961）", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    // 先改价再被抢：w1 手里的旧价确实与当前价不一致，才能测出「已被抢」优先于 priceChanged。
    await marketplace.changeJobPrice("r1", job.id, 12_000);
    await marketplace.grab("w2", job.id);

    const rejection = await marketplace.grab("w1", job.id, {
      expectedPrice: 10_000,
    }).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(false);
    expect(String(rejection)).toMatch(/no longer open/);
  });
});

describe("getJobContactPhone（#508，Worker 资料与 Job 可见性）", () => {
  it("个人发布的 Job：返回 requester 本人的电话", async () => {
    const { marketplace, repo } = await setup();
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await marketplace.publishJob(publishInput("r1"));

    expect(await marketplace.getJobContactPhone(job.id)).toBe("+64210000001");
  });

  it("Organization 名义发布的 Job：返回 publishedBy 用户的电话，不取 orgId", async () => {
    const { marketplace, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });

    // m1 的电话是 +64210000012；orgId 不是用户，取它会返回 undefined。
    expect(await marketplace.getJobContactPhone(job.id)).toBe("+64210000012");
  });

  it("Job 不存在、用户不存在、电话为空串：都返回 undefined，不抛错", async () => {
    const { marketplace, repo } = await setup();
    // Job 不存在
    expect(await marketplace.getJobContactPhone("job-does-not-exist")).toBeUndefined();

    // 用户不存在（repo 里没建 r1）
    const job = await marketplace.publishJob(publishInput("r1"));
    expect(await marketplace.getJobContactPhone(job.id)).toBeUndefined();

    // 电话为空串
    await repo.createUser({ id: "r1", phone: "", role: "requester" });
    expect(await marketplace.getJobContactPhone(job.id)).toBeUndefined();
  });
});

describe("cancelJob：Grab 前取消并整单退款（#389）", () => {
  it("取消自己的 open Job：Job 变 cancelled，账本按净额追加两笔退款，托管与 Service Fee 账户清零", async () => {
    const { marketplace, clock } = await setup();
    // plumbing 跟随全局（生效费率 5% + $0）：10000 的 Service Fee = 500
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    expect(await marketplace.getJob(job.id)).toEqual(cancelled);

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });

    // 整单退干净：托管、Service Fee 与 Requester 的账户余额都归零
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
  });

  // #3316：路由比较 cancelPrice 通过后、Core 读价前被并发降价，取消按
  // 新价退款会让确认框按旧价显示的金额与实际不符（#3296）。expectedPrice
  // 与重读到的 job.price 不同就按并发修改拒绝，去掉比较这个用例变红。
  it("expectedPrice 与当前价不符（读价前被并发降价）：抛 JobPriceChangedError，不退款、账本与状态不变（#3316）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    // 并发方先赢：100 → 60（零费率，账本只多退款分录）。
    await marketplace.changeJobPrice("r1", job.id, 6_000);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejection = await marketplace
      .cancelJob("r1", job.id, 10_000)
      .then(
        () => {
          throw new Error("expected the stale-price cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobPriceChangedError(rejection)).toBe(true);
    if (isJobPriceChangedError(rejection)) {
      expect(rejection.jobId).toBe(job.id);
      expect(rejection.expectedPrice).toBe(10_000);
      expect(rejection.recordedPrice).toBe(6_000);
    }
    // 拒绝路径什么都不写：价格留在并发方写的 60，状态仍 open，账本只有
    // 并发降价自己的分录，没有取消的退款分录。
    expect(await marketplace.getJob(job.id)).toMatchObject({
      status: "open",
      price: 6_000,
    });
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("expectedPrice 与当前价一致：照常取消并整单退款（#3316）", async () => {
    const { marketplace, clock } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const cancelled = await marketplace.cancelJob("r1", job.id, 10_000);

    expect(cancelled.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
  });

  // #3827（CAN-024，#3753 拆 1）：路由读完状态后、Core 读状态前被并发
  // 请求改过（如重新放出），按重读到的状态分派会走错取消分支。expectedStatus
  // 与重读到的 job.status 不同就按并发修改拒绝，去掉比较这个用例变红。
  it("expectedStatus 与实际不符（open 单传 grabbed）：抛 JobStatusChangedError，不写库、不退款、账本与状态不变（#3827）", async () => {
    const repoCalls = countingProxy(new InMemoryRepository());
    const { marketplace, repo, notifier } = await setup({
      repo: repoCalls.proxy,
    });
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const notificationsBefore = notifier.items.length;
    repoCalls.reset();

    const rejection = await marketplace
      .cancelJob("r1", job.id, undefined, "grabbed")
      .then(
        () => {
          throw new Error("expected the stale-status cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobStatusChangedError(rejection)).toBe(true);
    if (isJobStatusChangedError(rejection)) {
      expect(rejection.jobId).toBe(job.id);
      expect(rejection.expectedStatus).toBe("grabbed");
      expect(rejection.recordedStatus).toBe("open");
    }
    // 拒绝路径不写库：仓库上只有读 Job 那一次调用（不读账本、不写状态
    // 和分录）。
    expect(repoCalls.calls).toEqual({ getJob: 1 });
    // Job 整行原样（状态仍 open），账本只有发布时的分录（没有取消的
    // 退款分录），也没有取消通知。
    expect(await marketplace.getJob(job.id)).toEqual(job);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  // 比较不能过宽：状态相符时照常取消。把比较写成「只要传了就拒绝」
  // 这个用例变红。
  it("expectedStatus 与实际一致：照常取消并整单退款（#3827）", async () => {
    const { marketplace, clock } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const cancelled = await marketplace.cancelJob(
      "r1",
      job.id,
      10_000,
      "open",
    );

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    expect(await marketplace.getJob(job.id)).toEqual(cancelled);
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toEqual([
      expect.objectContaining({
        at: clock.now(),
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toEqual([
      expect.objectContaining({ at: clock.now(), amount: 500 }),
    ]);
  });

  // #3828 接入前路由的调用方式：只带 expectedPrice、不带期望状态。加了
  // 第 4 参后这种调用照常取消——比较漏掉「没传就不比」这个用例变红。
  it("不传 expectedStatus（只带 expectedPrice）：行为不变，照常取消并整单退款（#3827）", async () => {
    const { marketplace, clock } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const cancelled = await marketplace.cancelJob(
      "r1",
      job.id,
      10_000,
      undefined,
    );

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
  });

  // expectedStatus 之后由路由从表单取值再透传（#3828）；Core 这一层不另外
  // 校验它是不是合法的状态值，只做相等比较。用共用的恶意输入用例集确认
  // 这样也是往「拒绝」倒：不认识的值不会被当成「没传」而照常取消，同样
  // 不读账本、不退款、不发通知。把比较改成「不认识的值就跳过」或去掉
  // 比较，这些用例变红。
  it.each(allMaliciousStrings)(
    "expectedStatus 不是合法状态值（$label）：按不符拒绝，不当成没传，不写库、不退款（#3827）",
    async ({ value }) => {
      const repoCalls = countingProxy(new InMemoryRepository());
      const { marketplace, repo, notifier } = await setup({
        repo: repoCalls.proxy,
      });
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        categoryId: "plumbing",
      });
      const ledgerBefore = (await repo.listLedgerEntries()).length;
      const notificationsBefore = notifier.items.length;
      repoCalls.reset();

      // 类型上绕过：模拟路由没校验就透传的运行时值。
      const rejection = await marketplace
        .cancelJob("r1", job.id, undefined, value as JobStatus)
        .then(
          () => {
            throw new Error("expected the stale-status cancel to be rejected");
          },
          (error: unknown) => error,
        );
      expect(isJobStatusChangedError(rejection)).toBe(true);
      // 仓库上只有读 Job 那一次调用；Job、账本、通知都原样。
      expect(repoCalls.calls).toEqual({ getJob: 1 });
      expect(await marketplace.getJob(job.id)).toEqual(job);
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
      expect(notifier.items).toHaveLength(notificationsBefore);
    },
  );

  // 状态都变了再比价格没有意义：状态比较在价格比较之前。把状态比较
  // 挪到价格比较后面，这个用例拿到的是 JobPriceChangedError、变红。
  it("状态与价格都不符：先按状态拒绝，抛的是 JobStatusChangedError、不是 JobPriceChangedError（#3827）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    // 并发方先赢：100 → 60（零费率，账本只多退款分录）。
    await marketplace.changeJobPrice("r1", job.id, 6_000);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejection = await marketplace
      .cancelJob("r1", job.id, 10_000, "grabbed")
      .then(
        () => {
          throw new Error("expected the stale-status cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobStatusChangedError(rejection)).toBe(true);
    expect(isJobPriceChangedError(rejection)).toBe(false);
    expect(await marketplace.getJob(job.id)).toMatchObject({
      status: "open",
      price: 6_000,
    });
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  // 已取消的 Job 带期望状态：新检查先于原来的「cannot be cancelled」抛，
  // recordedStatus 记实际状态（#3828 的路由按它提示当前状态）。
  it("已取消的 Job 带 expectedStatus：抛 JobStatusChangedError，recordedStatus 是 cancelled，账本不变（#3827）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.cancelJob("r1", job.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejection = await marketplace
      .cancelJob("r1", job.id, undefined, "open")
      .then(
        () => {
          throw new Error("expected the stale-status cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobStatusChangedError(rejection)).toBe(true);
    if (isJobStatusChangedError(rejection)) {
      expect(rejection.expectedStatus).toBe("open");
      expect(rejection.recordedStatus).toBe("cancelled");
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  // 归属检查在状态比较之前（与 expectedPrice 同序）：别人的 Job 带不符
  // 的期望状态时仍是原来的「cannot be cancelled」错误，不进并发修改的
  // 分支。把状态比较挪到归属检查前面，这个用例变红。
  it("别人的 Job 带不符的 expectedStatus：抛的仍是 cannot be cancelled、不是 JobStatusChangedError（#3827）", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.cancelJob("r1", job.id);

    const rejection = await marketplace
      .cancelJob("r2", job.id, undefined, "open")
      .then(
        () => {
          throw new Error("expected the cancel to be rejected");
        },
        (error: unknown) => error,
      );

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({
      message: `job ${job.id} in status cancelled cannot be cancelled by requester r2`,
    });
    expect(isJobStatusChangedError(rejection)).toBe(false);
  });

  it("零费率的 Job：Service Fee 净额为 0，只追加 Secured Amount 一笔退款", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    await marketplace.cancelJob("r1", job.id);

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(2);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toEqual([]);
  });

  it("初始费率（270/30）的 Job：退 Service Fee 时一并退支付手续费，多一笔 PAYMENT_FEE → Requester 的 Refund Payment Fee（#2967，ADR 0033 §6）", async () => {
    const { marketplace, clock } = await setup({ zeroPaymentFee: false });
    // plumbing 跟随全局（初始 5% + $0）：12000 的 Service Fee = 600，
    // 支付手续费 = (12000 + 600) × 2.7% = 340.2 → 340 + 30 = 370。
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    await marketplace.cancelJob("r1", job.id);

    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Payment Fee")).toEqual([
      expect.objectContaining({
        at: new Date(NOW.getTime() + 60_000),
        from: "PAYMENT_FEE",
        to: "REQUESTER:r1",
        amount: 370,
        jobId: job.id,
      }),
    ]);
    // 退款恰好三笔（Secured / Service Fee / Payment Fee），三个账户都
    // 退干净。
    expect(entries.filter((e) => e.to === "REQUESTER:r1")).toHaveLength(3);
    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("FEE")).toBe(0);
    expect(accountBalances.get("PAYMENT_FEE")).toBe(0);
  });

  it("已提交凭证（evidenceSubmitted）后取消被拒：状态不变、账本不动（#632 起允许的是 Check-in 前后，交证之后不行）", async () => {
    const { marketplace, job } = await submittedAssignment();

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /cannot be cancelled/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toHaveLength(1);
  });

  it("已取消的 Job 再取消被拒：不重复退款", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.cancelJob("r1", job.id);

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /cannot be cancelled/,
    );

    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("不存在 / 别人的 Job 取消被拒：状态与账本都不动", async () => {
    const { marketplace } = await setup();
    await expect(marketplace.cancelJob("r1", "missing")).rejects.toThrow(
      /not found/,
    );

    const job = await marketplace.publishJob(publishInput("r1"));
    await expect(marketplace.cancelJob("r2", job.id)).rejects.toThrow(
      /cannot be cancelled/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(1);
  });

  it("取消后该 Job 不再出现在 listOpenJobs，也不能再被 Grab", async () => {
    const { marketplace } = await setup();
    const a = await marketplace.publishJob(publishInput("r1"));
    const b = await marketplace.publishJob(publishInput("r1"));

    await marketplace.cancelJob("r1", a.id);

    expect((await marketplace.listOpenJobs()).map((j) => j.id)).toEqual([b.id]);
    await expect(marketplace.grab("w1", a.id)).rejects.toThrow(
      /no longer open/,
    );
    // 别的 Job 不受影响，照常 Grab
    const assignment = await marketplace.grab("w1", b.id);
    expect(assignment.jobId).toBe(b.id);
  });

  it("取消与 Grab 并发（Promise.all）：恰好一方成功", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const [cancel, grab] = await Promise.all([
      capture(marketplace.cancelJob("r1", job.id)),
      capture(marketplace.grab("w1", job.id)),
    ]);

    const status = (await marketplace.getJob(job.id))?.status;
    if (cancel.ok) {
      if (grab.ok) {
        throw new Error("expected exactly one of cancel / grab to succeed");
      }
      expect(status).toBe("cancelled");
      // 零费率：发布一笔（Service Fee 为 0 不写，FEE-009）+ 退款一笔
      expect(await marketplace.getLedger()).toHaveLength(2);
      expect(grab.error).toBeInstanceOf(Error);
    } else {
      if (!grab.ok) {
        throw new Error("expected exactly one of cancel / grab to succeed");
      }
      expect(status).toBe("grabbed");
      expect(await marketplace.getLedger()).toHaveLength(2);
      expect(cancel.error).toBeInstanceOf(Error);
    }
  });

  it("退款账写入失败：状态与账本一起回滚；重试成功且各只有一笔", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    repo.failNextLedgerAppend();
    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /ledger append failed/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(1);

    const cancelled = await marketplace.cancelJob("r1", job.id);
    expect(cancelled.status).toBe("cancelled");
    const refunds = (await marketplace.getLedger()).filter((e) =>
      e.memo.startsWith("Refund"),
    );
    expect(refunds).toHaveLength(1);
  });
});

describe("hideJob：Requester 隐藏支付失败的单（#1413，#695 决定 Q2=A）", () => {
  async function setupPaymentFailedJob() {
    const { clock, repo, marketplace, notifier } = await setup();
    const job = await repo.saveJob({
      requesterId: "r1",
      title: "Move a sofa",
      description: { text: "Sofa move", lang: "en" },
      price: 8_000,
      timeWindow: validTimeWindow(),
      status: "paymentFailed",
      publishedAt: NOW,
    });
    return { clock, repo, marketplace, notifier, job };
  }

  it("隐藏自己的 paymentFailed 单：hiddenAt 取 marketplace 时钟，账本与通知都不动", async () => {
    const { clock, repo, marketplace, notifier, job } =
      await setupPaymentFailedJob();
    const ledgerBefore = await repo.listLedgerEntries();
    const notificationsBefore = notifier.items.length;

    clock.advance(120_000);
    await marketplace.hideJob("r1", job.id);

    const stored = await marketplace.getJob(job.id);
    expect(stored?.status).toBe("paymentFailed");
    expect(stored?.hiddenAt).toEqual(new Date(NOW.getTime() + 120_000));
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore.length);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("重复隐藏已隐藏的单是幂等成功：hiddenAt 保留第一次的时间", async () => {
    const { clock, repo, marketplace, job } = await setupPaymentFailedJob();
    await marketplace.hideJob("r1", job.id);
    const first = (await marketplace.getJob(job.id))?.hiddenAt;
    assert(first !== undefined);

    clock.advance(60_000);
    await marketplace.hideJob("r1", job.id);

    const stored = await marketplace.getJob(job.id);
    expect(stored?.hiddenAt).toEqual(first);
  });

  it.each(["open", "pendingPayment", "grabbed", "cancelled"] as const)(
    "%s 的 Job 不可隐藏：抛 JobNotHideableError 且不写 hiddenAt",
    async (status) => {
      const { repo, marketplace, job } = await setupPaymentFailedJob();
      // 同一张单改成目标状态，避免为每个状态各造一张单。
      await repo.updateJob({ ...job, status });
      const ledgerBefore = await repo.listLedgerEntries();

      const error = await marketplace.hideJob("r1", job.id).catch(
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(JobNotHideableError);
      const stored = await marketplace.getJob(job.id);
      expect(stored?.hiddenAt).toBeUndefined();
      expect(stored?.status).toBe(status);
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore.length);
    },
  );

  it("别人的 Job 不可隐藏：抛 JobNotHideableError 且不写 hiddenAt", async () => {
    const { repo, marketplace, job } = await setupPaymentFailedJob();

    const error = await marketplace.hideJob("r2", job.id).catch(
      (error: unknown) => error,
    );

    expect(error).toBeInstanceOf(JobNotHideableError);
    expect((await marketplace.getJob(job.id))?.hiddenAt).toBeUndefined();
  });

  it("Job 不存在：抛 JobNotHideableError", async () => {
    const { marketplace } = await setupPaymentFailedJob();

    const error = await marketplace
      .hideJob("r1", "no-such-job")
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(JobNotHideableError);
    expect((error as JobNotHideableError).jobId).toBe("no-such-job");
  });
});

describe("cancelJob：Grab 后取消（#19）", () => {
  /** 发布（plumbing：生效费率 5% + $0、Call-out Fee 8_000）→ Grab。 */
  async function grabbedPlumbingAssignment(options?: SetupOptions) {
    const ctx = await setup(options);
    // plumbing 预置要求 plumber（#717）：给 w1 造一张有效的再 Grab。
    await grantPlumberCredential(ctx.repo);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await ctx.marketplace.grab("w1", job.id);
    return { ...ctx, job, assignment };
  }

  /**
   * 发布（plumbing）→ Grab → 在 Time Window（12-09 08:00–12:00Z）内
   * 带定位 Check-in（status = checkedIn，能拿到 Call-out Fee）。照
   * #402 的 inWindowCheckedInWithVariation 造，但不含 Variation。
   */
  async function inWindowCheckedIn() {
    const ctx = await grabbedPlumbingAssignment();
    // No-show 截止（开始 + 30 分钟宽限）之前的窗口内时刻（#2547）
    const checkedInAt = new Date("2026-12-09T08:15:00.000Z");
    ctx.clock.set(checkedInAt);
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: checkedInAt,
      },
    });
    return ctx;
  }

  it("同一 Job 有已放弃的旧 Assignment 时取消：只转当前那条，旧那条不动，整笔退款（#632 review：abandonedAt 过滤）", async () => {
    const { marketplace, repo, clock, job, assignment: abandoned } =
      await grabbedPlumbingAssignment();
    // 造一条已放弃的旧 Assignment（#629 的放弃命令出来前直接走存储）：
    // withdrawn + abandonedAt，Job 回到 open
    clock.advance(60_000);
    const abandonedAt = clock.now();
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      { ...abandoned, status: "withdrawn", abandonedAt },
      preconditionOf("grabbed", abandoned),
      "open",
      [],
    );
    expect(moved).toBeDefined();
    clock.advance(60_000);
    // Job 回到 open 后由 w2 重新 Grab：同样要先过 plumber 门槛（#717）。
    await grantPlumberCredential(repo, "w2");
    const current = await marketplace.grab("w2", job.id);

    clock.advance(60_000);
    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect(await marketplace.getAssignment(current.id)).toMatchObject({
      status: "withdrawn",
    });
    expect(
      (await marketplace.getAssignment(current.id))?.abandonedAt,
    ).toBeUndefined();
    // 旧那条原样不动（仍是放弃时写下的 abandonedAt）
    expect(await marketplace.getAssignment(abandoned.id)).toMatchObject({
      status: "withdrawn",
      abandonedAt,
    });
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
  });

  it("Grab 后、Check-in 前取消：Job 转 cancelled、Assignment 转 withdrawn（不写 abandonedAt），SECURED 净额全额退给 Requester、FEE 不动", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.advance(60_000);
    const cancelledAt = clock.now();

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    expect(await marketplace.getJob(job.id)).toEqual(cancelled);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after?.abandonedAt).toBeUndefined();

    // Check-in 前没有 Call-out Fee：只有一笔 Refund
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
    // Service Fee 不退（ADR 0004：以 Grab 为界），SECURED 归零、账平
    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("FEE")).toBe(500);
    let sumOfAll = 0;
    for (const balance of accountBalances.values()) {
      sumOfAll += balance;
    }
    expect(sumOfAll).toBe(0);
  });

  it("初始费率（270/30）的 Job：Grab 后取消只退 Secured 净额，账本没有动 PAYMENT_FEE 的分录（#2967，ADR 0033 §6 支付手续费随 Service Fee、以 Grab 为界）", async () => {
    const ctx = await setup({ zeroPaymentFee: false });
    await grantPlumberCredential(ctx.repo);
    // plumbing 跟随全局（初始 5% + $0）：Service Fee 600、支付手续费 370
    //（(12000 + 600) × 2.7% = 340.2 → 340 + 30）。
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
      categoryId: "plumbing",
    });
    await ctx.marketplace.grab("w1", job.id);

    await ctx.marketplace.cancelJob("r1", job.id);

    const entries = await ctx.marketplace.getLedger();
    // 退给 Requester 的只有一笔普通 Refund（Secured 净额），没有
    // Refund Payment Fee。
    expect(entries.filter((e) => e.to === "REQUESTER:r1")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 12_000,
        memo: "Refund",
      }),
    ]);
    // PAYMENT_FEE 上只有发布时的进账，没有出账。
    expect(
      entries.filter((e) => e.from === "PAYMENT_FEE" || e.to === "PAYMENT_FEE"),
    ).toEqual([
      expect.objectContaining({
        from: "REQUESTER:r1",
        to: "PAYMENT_FEE",
        amount: 370,
      }),
    ]);
  });

  it("Check-in 后取消但没带定位（不在 Time Window）：Call-out Fee 为 0，照 #402 的规则全额退款", async () => {
    const { marketplace, clock, job, assignment } = await grabbedPlumbingAssignment();
    // 签到时间规则（#1541，#1615 调夹具）：最早拨到开放时刻（开始前 1
    // 小时）签到——仍在窗口外，Call-out Fee 依旧不计
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "withdrawn",
    );
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
    expect(balances(entries).get("FEE")).toBe(500);
  });

  it("Check-in 在窗口内带定位后取消：Call-out Fee（plumbing 8_000）付给 Worker，余额退 Requester、FEE 不动", async () => {
    const { marketplace, clock, job, assignment } = await inWindowCheckedIn();
    clock.advance(60 * 1000);
    const cancelledAt = clock.now();

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "withdrawn",
    );
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: `SECURED:${job.id}`,
        to: "PAYABLE:w1",
        amount: 8_000,
        jobId: job.id,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 2_000,
        jobId: job.id,
      }),
    ]);
    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("FEE")).toBe(500);
    let sumOfAll = 0;
    for (const balance of accountBalances.values()) {
      sumOfAll += balance;
    }
    expect(sumOfAll).toBe(0);
  });

  // #3026（R5-05）：发单方取消已被抢的单时给本单 Worker 发
  // jobCancelledByRequester 站内通知。金额不进事件（#27 红线），
  // callOutPaid 只说有没有 Call-out Fee 入账。
  it("Grab 后、Check-in 前取消：给本单 Worker 发 jobCancelledByRequester（callOutPaid=false）（#3026）", async () => {
    const { marketplace, clock, notifier, job, assignment } =
      await grabbedPlumbingAssignment();

    clock.advance(60_000);
    await marketplace.cancelJob("r1", job.id);

    // 恰好一条、只发给本单 Worker，事件只带 jobId / assignmentId /
    // callOutPaid（写入侧 pickNotificationEvent 白名单守住）。
    expect(
      notifier.items
        .filter((n) => n.event.kind === "jobCancelledByRequester")
        .map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      {
        userId: "w1",
        event: {
          kind: "jobCancelledByRequester",
          jobId: job.id,
          assignmentId: assignment.id,
          callOutPaid: false,
        },
      },
    ]);
  });

  it("Check-in 窗口内带定位后取消：通知 callOutPaid=true；只发给本单 Worker（#3026）", async () => {
    const { marketplace, clock, notifier, job, assignment } =
      await inWindowCheckedIn();

    clock.advance(60 * 1000);
    await marketplace.cancelJob("r1", job.id);

    expect(
      notifier.items
        .filter((n) => n.event.kind === "jobCancelledByRequester")
        .map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      {
        userId: "w1",
        event: {
          kind: "jobCancelledByRequester",
          jobId: job.id,
          assignmentId: assignment.id,
          callOutPaid: true,
        },
      },
    ]);
  });

  it("重复取消不重发；Grab 前取消（无 Worker）不发 jobCancelledByRequester（#3026）", async () => {
    const { marketplace, notifier, job } = await grabbedPlumbingAssignment();
    await marketplace.cancelJob("r1", job.id);
    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow();
    const open = await marketplace.publishJob({ ...publishInput("r1"), categoryId: "plumbing" });
    await marketplace.cancelJob("r1", open.id);
    const sent = notifier.items.filter((n) => n.event.kind === "jobCancelledByRequester");
    expect(sent.map((n) => n.userId)).toEqual(["w1"]);
  });

  it("通知写入失败不影响取消：Job 照常 cancelled，错误只记一条日志且不带错误文本（#3026）", async () => {
    const ctx = await grabbedPlumbingAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const cancelled = await ctx.marketplace.cancelJob("r1", ctx.job.id);

    expect(cancelled.status).toBe("cancelled");
    expect((await ctx.marketplace.getJob(ctx.job.id))?.status).toBe(
      "cancelled",
    );
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.status,
    ).toBe("withdrawn");
    expect(error).toHaveBeenCalledTimes(1);
    // 日志只有 kind 和 jobId，没有错误 message
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  it("批准过 Variation 后取消：金额按托管净额算（10_000 + 2_500 → Call-out 8_000 + Refund 4_500），不按 job.price", async () => {
    const { marketplace, job, assignment } = await inWindowCheckedIn();
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
      expect.objectContaining({ to: "PAYABLE:w1", amount: 8_000 }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({ to: "REQUESTER:r1", amount: 4_500 }),
    ]);
    // Service Fee 是发布 500 + 批准追加 125，两笔都不退
    expect(balances(entries).get("FEE")).toBe(625);
  });

  it("有待批准 Variation 时也能取消（#632 决定）：待批准金额没托管，资金结果与没有 Variation 相同", async () => {
    const { marketplace, job, assignment } = await inWindowCheckedIn();
    const proposed = await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("withdrawn");
    // 待批准的 Variation 原样留着：Assignment 已 withdrawn，批准 /
    // 拒绝都要求 checkedIn，这笔 Variation 自然失效（#632 决定）
    expect(after?.variations).toEqual(proposed.variations);
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
      expect.objectContaining({ to: "PAYABLE:w1", amount: 8_000 }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({ to: "REQUESTER:r1", amount: 2_000 }),
    ]);
  });

  it("别的 Requester 取消被拒：状态不变、账本不动", async () => {
    const { marketplace, job } = await grabbedPlumbingAssignment();

    await expect(marketplace.cancelJob("r2", job.id)).rejects.toThrow(
      /cannot be cancelled/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("已验收（accepted）后取消被拒：状态不变、账本不动", async () => {
    const { marketplace, job, assignment } = await submittedAssignment();
    await marketplace.accept("r1", assignment.id);

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /cannot be cancelled/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    // 零费率：发布一笔（Service Fee 为 0 不写，FEE-009）+ Acceptance 一笔
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("取消与提交完工并发（Promise.all）：恰好一方成功", async () => {
    const { marketplace, clock, job, assignment } = await grabbedPlumbingAssignment();
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const [cancel, submit] = await Promise.all([
      capture(marketplace.cancelJob("r1", job.id)),
      capture(
        marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
          note: { text: "Fridge moved.", lang: "en" },
        }),
      ),
    ]);

    if (cancel.ok) {
      if (submit.ok) {
        throw new Error("expected exactly one of cancel / submit to succeed");
      }
      expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
      expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
        "withdrawn",
      );
      expect(submit.error).toBeInstanceOf(Error);
    } else {
      if (!submit.ok) {
        throw new Error("expected exactly one of cancel / submit to succeed");
      }
      expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
      expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
        "evidenceSubmitted",
      );
      expect(cancel.error).toBeInstanceOf(Error);
    }
  });
});

describe("cancelJob：No-show 后取消并全额退款（#2602，ADR 0022）", () => {
  /**
   * 发布（plumbing：跟随全局费率 5% + $0，FEE 500 才有得退）→ Grab → 拨过
   * No-show 截止并跑一轮 noShowRule 判定。照「No-show 判定后再签到被拒
   * …（#2547）」造：窗口 12-09 08:00–12:00Z，默认宽限 30 分钟，09:00
   * 判定。没有 No-show 种子数据，测试里自己跑 noShowRule。
   */
  async function noShowJudgedPlumbingAssignment(options?: SetupOptions) {
    const ctx = await setup(options);
    await grantPlumberCredential(ctx.repo);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await ctx.marketplace.grab("w1", job.id);
    const judgedAt = new Date("2026-12-09T09:00:00.000Z");
    ctx.clock.set(judgedAt);
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    const judged = await ctx.marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
    return { ...ctx, job, assignment, judgedAt };
  }

  it("取消已判 No-show 的单：Job 转 cancelled，SECURED 与 FEE 全额退给 Requester，状态与分录同事务、账本借贷平衡", async () => {
    const { marketplace, clock, job, assignment, judgedAt } =
      await noShowJudgedPlumbingAssignment();
    const cancelledAt = clock.now();

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    expect(await marketplace.getJob(job.id)).toEqual(cancelled);
    // Assignment 原样保留 withdrawn：noShowAt 不动、不写 abandonedAt。
    const after = await marketplace.getAssignment(assignment.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after?.noShowAt?.getTime()).toBe(judgedAt.getTime());
    expect(after?.abandonedAt).toBeUndefined();
    // 两笔退款（refundEntriesForJob）：SECURED 与 FEE 各一笔、都退给
    // Requester；不是 Grab 后取消的那笔普通「Refund」。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Secured Amount")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: "FEE",
        to: "REQUESTER:r1",
        amount: 500,
        jobId: job.id,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([]);
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([]);
    // 借贷平衡：SECURED 与 FEE 归零。
    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("FEE")).toBe(0);
    let sumOfAll = 0;
    for (const balance of accountBalances.values()) {
      sumOfAll += balance;
    }
    expect(sumOfAll).toBe(0);
  });

  // #3026：No-show 后的取消走 cancelNoShowJob（全额退款给 Requester），
  // 不给 Worker 发 jobCancelledByRequester——单没做成不是发单方撕毁。
  it("取消已判 No-show 的单：不发 jobCancelledByRequester，Worker 一侧没有新通知（#3026）", async () => {
    const { marketplace, clock, notifier, job } =
      await noShowJudgedPlumbingAssignment();
    // 判定用的通知走了规则里另建的 FakeNotifier，ctx 的收件箱里只有
    // Grab 时发给 Requester 的那条；先钉住 Worker 一侧本来就没有。
    expect(notifier.items.filter((n) => n.userId === "w1")).toEqual([]);

    clock.advance(60_000);
    await marketplace.cancelJob("r1", job.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === "w1" ||
          n.event.kind === "jobCancelledByRequester",
      ),
    ).toEqual([]);
  });

  it("初始费率（270/30）的 Job：No-show 取消退 Service Fee 时一并退支付手续费，多一笔 Refund Payment Fee（#2967，ADR 0022 决定 3 沿用 refundEntriesForJob）", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingAssignment({
      zeroPaymentFee: false,
    });
    const cancelledAt = clock.now();

    await marketplace.cancelJob("r1", job.id);

    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Payment Fee")).toEqual([
      expect.objectContaining({
        at: cancelledAt,
        from: "PAYMENT_FEE",
        to: "REQUESTER:r1",
        // (10000 + 500) × 2.7% = 283.5 → 进位 284 + 30 = 314
        amount: 314,
        jobId: job.id,
      }),
    ]);
    // 三笔退款：SECURED、FEE、PAYMENT_FEE 各一笔，PAYMENT_FEE 退干净。
    expect(entries.filter((e) => e.to === "REQUESTER:r1")).toHaveLength(3);
    expect(balances(entries).get("PAYMENT_FEE")).toBe(0);
  });

  it("重复取消：第二次抛错、不追加分录（ABA，#2602）", async () => {
    const { marketplace, job } = await noShowJudgedPlumbingAssignment();
    await marketplace.cancelJob("r1", job.id);
    const ledgerLengthAfterFirst = (await marketplace.getLedger()).length;

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      `job ${job.id} in status cancelled cannot be cancelled by requester r1`,
    );
    expect(await marketplace.getLedger()).toHaveLength(ledgerLengthAfterFirst);
  });

  // #3827（CAN-024）：No-show 分支同样受期望状态约束。去掉比较这个用例
  // 变红（会按 No-show 全额退款、Job 转 cancelled）。
  it("已判 No-show 的单（grabbed）传 expectedStatus=open：抛 JobStatusChangedError，不退款、账本、Job 与 Assignment 都不变（#3827）", async () => {
    const { marketplace, repo, notifier, job, assignment, judgedAt } =
      await noShowJudgedPlumbingAssignment();
    const jobBefore = await marketplace.getJob(job.id);
    expect(jobBefore?.status).toBe("grabbed");
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const notificationsBefore = notifier.items.length;

    const rejection = await marketplace
      .cancelJob("r1", job.id, undefined, "open")
      .then(
        () => {
          throw new Error("expected the stale-status cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobStatusChangedError(rejection)).toBe(true);
    if (isJobStatusChangedError(rejection)) {
      expect(rejection.jobId).toBe(job.id);
      expect(rejection.expectedStatus).toBe("open");
      expect(rejection.recordedStatus).toBe("grabbed");
    }
    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    // No-show 行原样：withdrawn、noShowAt 不动。
    expect(await marketplace.getAssignment(assignment.id)).toMatchObject({
      status: "withdrawn",
      noShowAt: judgedAt,
    });
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  // CAN-024 的现场（#3827，#3753）：Requester 在 No-show 判定后（页面读到
  // grabbed）确认取消，确认之后、Core 读状态之前单被重新放出——不比较
  // 就会按 open 单整单退款，取消与重新放出都成功。去掉比较这个用例变红。
  it("No-show 判定后确认取消、确认后被重新放出（传确认时看到的 grabbed）：抛 JobStatusChangedError，Job 仍是重新放出后的 open，账本不变（#3827）", async () => {
    const { marketplace, repo, notifier, job } =
      await noShowJudgedPlumbingAssignment();
    // 页面确认时看到的状态。
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    // 并发请求先赢：重新放出。
    const reopened = await marketplace.reopenAfterNoShow("r1", job.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const notificationsBefore = notifier.items.length;

    const rejection = await marketplace
      .cancelJob("r1", job.id, undefined, "grabbed")
      .then(
        () => {
          throw new Error("expected the stale-status cancel to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobStatusChangedError(rejection)).toBe(true);
    if (isJobStatusChangedError(rejection)) {
      expect(rejection.jobId).toBe(job.id);
      expect(rejection.expectedStatus).toBe("grabbed");
      expect(rejection.recordedStatus).toBe("open");
    }
    expect(await marketplace.getJob(job.id)).toEqual(reopened);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("并发取消（Promise.all）：恰好一方成功、分录只写一次（#2602）", async () => {
    const { marketplace, job } = await noShowJudgedPlumbingAssignment();

    const [first, second] = await Promise.all([
      capture(marketplace.cancelJob("r1", job.id)),
      capture(marketplace.cancelJob("r1", job.id)),
    ]);
    if (first.ok === second.ok) {
      throw new Error("expected exactly one of the two cancels to succeed");
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 恰好两笔：Refund Secured Amount + Refund Service Fee，各一笔。
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
    // 落败的一方报并发冲突（cancelJob 的通用文案，transition 返回
    // undefined 转的错）。
    if (first.ok) {
      expect(second.ok).toBe(false);
      expect(
        second.ok === false &&
          second.error instanceof Error &&
          /concurrent state change/.test(second.error.message),
      ).toBe(true);
    } else {
      expect(second.ok).toBe(true);
      expect(
        first.error instanceof Error &&
          /concurrent state change/.test(first.error.message),
      ).toBe(true);
    }
  });

  it("No-show 后被重新 Grab 再取消：走 Grab 后原规则（Refund 不退 FEE），只动新 Assignment（#2598）", async () => {
    const { marketplace, clock, repo, job } =
      await noShowJudgedPlumbingAssignment();
    // 重新放出（#2557 的页面做的事，这里照 #2598 契约测试直接改 Job
    // 状态）：No-show 行不占唯一索引位，另一个 Worker 能再 Grab。当前
    // Assignment 是新的 grabbed 行，不是 No-show 行——取消必须挑最新
    // 一条（findLast 口径），否则会按 No-show 全退 FEE。
    await repo.updateJob({ ...job, status: "open" });
    await grantPlumberCredential(repo, "w2");
    const reggrabbed = await marketplace.grab("w2", job.id);
    clock.advance(60_000);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    // 新 Assignment 转 withdrawn、不写 abandonedAt / noShowAt；No-show
    // 行保持原样。
    const after = await marketplace.getAssignment(reggrabbed.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after?.abandonedAt).toBeUndefined();
    expect(after?.noShowAt).toBeUndefined();
    // Grab 后 Service Fee 不退（ADR 0004）：只有普通「Refund」一笔，
    // FEE 保持 500。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(entries.filter((e) => e.memo.startsWith("Refund "))).toEqual([]);
    expect(balances(entries).get("FEE")).toBe(500);
  });
});

// #3299：取消与 No-show 重开不再整表读取。换成计数仓库后，四个入口对
// listAssignments 的调用都必须是 0 次——回归成整表读时计数变红。
describe("取消与 No-show 重开不再整表读取（#3299）", () => {
  it("cancelJob、reopenAfterNoShow、canReopenAfterNoShow、reopenOptionsAfterNoShow 都不调 listAssignments，且同一 Job 有 No-show 行和新 Grab 行时取消取最新一条（#2602）", async () => {
    const repo = new ListAssignmentsCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    await grantPlumberCredential(repo);
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await marketplace.grab("w1", job.id);
    // 拨过 No-show 截止并跑一轮 noShowRule 判定（窗口 12-09 08:00–
    // 12:00Z，默认宽限 30，09:00 判定）。
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeDefined();

    // 重开的三个入口（canReopen / reopenOptions 在发单方详情页加载时
    // 就会被调）：只按 Job 读。时钟拨到门槛刚好满足的时刻（end 12:00
    // − 宽限 30 − 路程 60）。
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    repo.listAssignmentsCalls = 0;
    expect(await marketplace.canReopenAfterNoShow("r1", job.id)).toBe(true);
    expect(repo.listAssignmentsCalls).toBe(0);
    const options = await marketplace.reopenOptionsAfterNoShow("r1", job.id);
    expect(options?.currentEnd.getTime()).toBe(
      new Date("2026-12-09T12:00:00.000Z").getTime(),
    );
    expect(repo.listAssignmentsCalls).toBe(0);
    const reopened = await marketplace.reopenAfterNoShow("r1", job.id);
    expect(reopened.status).toBe("open");
    expect(repo.listAssignmentsCalls).toBe(0);

    // 重开后再被 Grab（#2598 放宽唯一索引）：同一 Job 同时有 No-show
    // 行和新 Grab 行（#2602），cancelJob 必须取最新一条走 Grab 后取消，
    // 仍然只按 Job 读。
    await grantPlumberCredential(repo, "w2");
    const regrabbed = await marketplace.grab("w2", job.id);
    clock.advance(60_000);
    repo.listAssignmentsCalls = 0;
    const cancelled = await marketplace.cancelJob("r1", job.id);
    expect(cancelled.status).toBe("cancelled");
    // 动的是新 Grab 行：转 withdrawn、noShowAt 不写；No-show 行原样。
    const after = await marketplace.getAssignment(regrabbed.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after?.noShowAt).toBeUndefined();
    expect(repo.listAssignmentsCalls).toBe(0);
    // Grab 后取消不退 FEE（ADR 0004）：只有普通「Refund」一笔。取错成
    // No-show 行会走全额退款（多退 FEE），这里一并挡住。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund")).toHaveLength(1);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toEqual([]);
  });
});

// #3576：只看一张单的 Core 规则不再整表读账本，改按单读
//（listLedgerEntriesForJob，#3572 加的端口）。换上计数仓库后，每条
// 规则对整表读的调用必须是 0 次、按单读收到的 jobId 是本 Job；账本里
// 留着别的 Job 的分录当噪声，退款金额与改前相同——回归成整表读时
// 计数大于 0、参数列表为空，两条都变红。
describe("取消、改价、免责退出、放弃不再整表读账本（#3576）", () => {
  /** 造一张别的 Requester 的 open Job：它的分录留在账本里当噪声。 */
  async function publishNoiseJob(marketplace: Marketplace) {
    const noise = await marketplace.publishJob(publishInput("r2"));
    expect(noise.status).toBe("open");
    return noise;
  }

  function resetCounters(repo: ListLedgerEntriesCountingRepo) {
    repo.listLedgerEntriesCalls = 0;
    repo.listLedgerEntriesForJobArgs = [];
  }

  it("cancelJob 的 grabbed 分支：不整表读、按单读只收本 Job，Call-out Fee 前提不满足时托管净额全额退", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    await marketplace.grab("w1", job.id);
    clock.advance(60_000);
    resetCounters(repo);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致：只 grabbed、没带定位 Check-in，Call-out Fee 为 0，
    // 托管净额 10_000 恰好一笔「Refund」退回（零费率 FEE 净额 0 不写）。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        jobId: job.id,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    // 噪声单只有发布那一笔，取消没往它名下写。
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });

  it("cancelNoShowJob（No-show 判定后的整单取消）：不整表读、按单读只收本 Job，全额退款不变", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    const assignment = await marketplace.grab("w1", job.id);
    // 拨过 No-show 截止并跑一轮 noShowRule 判定（窗口 12-09 08:00–
    // 12:00Z，默认宽限 30，09:00 判定），再由发单方取消走
    // cancelNoShowJob。
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeDefined();
    resetCounters(repo);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致（ADR 0022 全额退款）：Secured Amount 10_000 一笔；
    // 零费率下 FEE 净额为 0，Service Fee 那笔不写。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Secured Amount")).toEqual([
      expect.objectContaining({
        jobId: job.id,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });

  it("cancelJob 的 open 分支：不整表读、按单读只收本 Job，退款金额不变", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    resetCounters(repo);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled.status).toBe("cancelled");
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致：托管净额 10_000 一笔「Refund Secured Amount」。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Secured Amount")).toEqual([
      expect.objectContaining({
        jobId: job.id,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });

  it("changeJobPrice：不整表读、按单读只收本 Job，加价入账金额不变", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    resetCounters(repo);

    const result = await marketplace.changeJobPrice("r1", job.id, 12_000);

    // instantPayment 包装：pending 的 Top-up 立即到账生效，返回 changed。
    expect(result.kind).toBe("changed");
    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致：发布 + 加价两笔都只动本 Job，加价一笔「Secured
    // Amount」价差 2_000 进本单托管。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.jobId === job.id)).toEqual([
      expect.objectContaining({ memo: "Secured Amount", amount: 10_000 }),
      expect.objectContaining({
        memo: "Secured Amount",
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: 2_000,
      }),
    ]);
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });

  it("withdrawAfterRejectedVariation：不整表读、按单读只收本 Job，Call-out Fee 与退款金额不变", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    const grabbed = await marketplace.grab("w1", job.id);
    // 窗口内带定位 Check-in（callOutFeeFor 的前提），提一笔 Variation
    // 被拒后免责退出。
    const checkedInAt = new Date("2026-12-09T08:15:00.000Z");
    clock.set(checkedInAt);
    await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: checkedInAt,
      },
    });
    const proposed = await marketplace.proposeVariation("w1", grabbed.id, {
      amount: 2_500,
      note: { text: "Stairs involved, needs a second mover", lang: "en" },
    });
    clock.advance(60_000);
    await marketplace.rejectVariation("r1", proposed.id);
    resetCounters(repo);

    const next = await marketplace.withdrawAfterRejectedVariation(
      "w1",
      proposed.id,
    );

    expect(next.status).toBe("withdrawn");
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致：Call-out Fee = min(4_000, 净额 10_000) 给 Worker，
    // 余额 6_000 退 Requester（零费率，Service Fee 不动）。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
      expect.objectContaining({
        jobId: job.id,
        from: `SECURED:${job.id}`,
        to: "PAYABLE:w1",
        amount: 4_000,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([
      expect.objectContaining({
        jobId: job.id,
        to: "REQUESTER:r1",
        amount: 6_000,
      }),
    ]);
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });

  it("abandon（开始后放弃）：不整表读、按单读只收本 Job，Secured Amount 全额退不变", async () => {
    const repo = new ListLedgerEntriesCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    const job = await marketplace.publishJob(publishInput("r1"));
    const noise = await publishNoiseJob(marketplace);
    const assignment = await marketplace.grab("w1", job.id);
    // 拨过 Time Window 开始（12-09 08:00Z）：走「开始后」分支才读账本
    //（开始前分支退 Top-up、不读账本，不在本票范围）。
    clock.set(new Date("2026-12-09T08:30:00.000Z"));
    resetCounters(repo);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect(abandoned.abandonedAt).toBeDefined();
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(repo.listLedgerEntriesCalls).toBe(0);
    expect(repo.listLedgerEntriesForJobArgs).toEqual([job.id]);
    // 与改前一致：「Refund Secured Amount (Abandonment)」10_000 一笔。
    const entries = await marketplace.getLedger();
    expect(
      entries.filter(
        (e) => e.memo === "Refund Secured Amount (Abandonment)",
      ),
    ).toEqual([
      expect.objectContaining({
        jobId: job.id,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
      }),
    ]);
    expect(entries.filter((e) => e.jobId === noise.id)).toHaveLength(1);
  });
});

// #3541：内置到期规则改按状态窄读。计数用例断言四次窄查询的参数固定、
// 整表读为 0 次、且不随其他状态的行数变化；语义等价用例用整表替身对照
// 同一份历史，挡住「窄读漏行」的改坏。
describe("内置到期规则不再整表读取（#3541）", () => {
  /** 发布 → Grab → 拨到签到开放 → Check-in → 提交 Completion Evidence。 */
  async function grabCheckInSubmit(
    marketplace: Marketplace,
    job: { id: string; timeWindow: TimeWindow },
    workerId: string,
  ): Promise<Assignment> {
    const grabbed = await marketplace.grab(workerId, job.id);
    openCheckInClock(job);
    await marketplace.checkIn(workerId, grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence(workerId, grabbed.id, {
      photos: [
        withCapture("after-photo-bytes-1"),
        withCapture("after-photo-bytes-2"),
      ],
      note: { text: "Done.", lang: "en" },
    });
    return grabbed;
  }

  /** 四次窄查询的调用表：四条规则各一次，ids 恒为空。 */
  const EXPECTED_QUERIES = [
    { statuses: ["evidenceSubmitted"], ids: [] }, // autoAcceptDue
    { statuses: ["rejected"], ids: [] }, // autoDisputeDue
    { statuses: ["evidenceSubmitted"], ids: [] }, // remindDue
    { statuses: ["checkedIn"], ids: [] }, // autoRejectVariationDue
  ];

  /**
   * 以 base 为起点、1 小时后开始的窗口：publishJob 拒绝开始时刻已在
   * 过去的窗口，时钟拨过 validTimeWindow 之后再造数要用它（签到开放
   * 时刻 = start − 1h = base，grab 后立即可签到）。
   */
  function windowFrom(base: Date) {
    return {
      start: new Date(base.getTime() + 3600_000),
      end: new Date(base.getTime() + 5 * 3600_000),
    };
  }

  it("advanceToNow 的四条内置规则按状态窄读：listAssignments 0 次、传入的状态正确，加 100 条其他状态的 Assignment 前后调用表一致", async () => {
    const repo = new StatusOrIdsCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    // remindDue 要查 Requester 的手机号（#104），r1 得是真实用户
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });

    // autoAcceptDue 的行：w1 提交后停在 evidenceSubmitted
    const jobA = await marketplace.publishJob(publishInput("r1"));
    const a1 = await grabCheckInSubmit(marketplace, jobA, "w1");
    const submittedAtA = clock.now();

    // autoDisputeDue 的行：w2 被打回后停在 rejected
    const jobB = await marketplace.publishJob(publishInput("r1"));
    const a2 = await grabCheckInSubmit(marketplace, jobB, "w2");
    await marketplace.reject("r1", a2.id, {
      reason: { text: "Not finished.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    // autoRejectVariationDue 的行：w3 check-in 后停在 checkedIn，
    // 挂一条 pending Variation
    const jobC = await marketplace.publishJob(publishInput("r1"));
    const a3 = await marketplace.grab("w3", jobC.id);
    openCheckInClock(jobC);
    await marketplace.checkIn("w3", a3.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w3", a3.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });

    // remindDue 的行：晚 12 小时提交，推进时落在 [60h, 72h) 提醒窗口
    clock.advance(12 * 3600_000);
    const jobD = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowFrom(clock.now()),
    });
    const a4 = await grabCheckInSubmit(marketplace, jobD, "w4");

    // 推进时刻：w1 满 72 小时、w2 满 48 小时、w3 满 2 小时、w4 满 60 小时
    clock.set(new Date(submittedAtA.getTime() + ACCEPTANCE_WINDOW_MS + 60_000));
    repo.listAssignmentsCalls = 0;
    repo.statusOrIdQueries = [];
    await marketplace.advanceToNow();

    expect(repo.listAssignmentsCalls).toBe(0);
    expect(repo.statusOrIdQueries).toEqual(EXPECTED_QUERIES);
    // 窄读没有漏行：各自到期的行都按规则推进了
    expect((await marketplace.getAssignment(a1.id))?.status).toBe("accepted");
    expect((await marketplace.getAssignment(a2.id))?.status).toBe("disputed");
    // Variation 超时拒绝只回应 Variation，Assignment 停在 checkedIn
    expect((await marketplace.getAssignment(a3.id))?.variations.at(-1)?.status).toBe(
      "rejected",
    );
    const afterRemind = await marketplace.getAssignment(a4.id);
    expect(afterRemind?.status).toBe("evidenceSubmitted");
    expect(afterRemind?.reminderSentAt).toEqual(clock.now());

    // 加 100 条其他状态（grabbed）的 Assignment：查询表不变
    const fillWindow = windowFrom(clock.now());
    for (let i = 0; i < 100; i += 1) {
      const fill = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow: fillWindow,
      });
      await marketplace.grab(`w-fill-${i}`, fill.id);
    }
    repo.listAssignmentsCalls = 0;
    repo.statusOrIdQueries = [];
    clock.advance(60_000);
    await marketplace.advanceToNow();

    expect(repo.listAssignmentsCalls).toBe(0);
    expect(repo.statusOrIdQueries).toEqual(EXPECTED_QUERIES);
    expect(await marketplace.getAssignment(a1.id)).toMatchObject({
      status: "accepted",
    });
  });

  /**
   * 语义等价用例的公共历史：放弃后重抢的旧行、No-show 重开的
   * withdrawn 旧行（带 kind = noShow 的申诉记录）、Rework 中的
   * rejected（带 reworkOrderedAt 的记录）、Rework 重交的
   * evidenceSubmitted，混着四条规则各自到期的行。两个仓库各跑一遍，
   * 时钟与命令序列完全一致。
   */
  async function disputedHistory(repo: StatusOrIdsCountingRepo) {
    const store = new InMemoryDisputeStore();
    const { marketplace, clock } = await setup({ repo, disputes: store });
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    const rejectedAt = new Date("2026-12-09T09:05:00.000Z");

    // 放弃后重抢：w1 开始前放弃（withdrawn + abandonedAt 旧行），Job 回
    // open 后 w2 重抢（窗口定在 12-20，避开下面的 No-show 判定）
    const jobA = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-20T08:00:00.000Z"),
        end: new Date("2026-12-20T12:00:00.000Z"),
      },
    });
    const a1 = await marketplace.grab("w1", jobA.id);
    clock.advance(60_000);
    await marketplace.abandon("w1", a1.id);
    await marketplace.grab("w2", jobA.id);

    // No-show 重开（照 #2658 夹具）：w3 被判 No-show（withdrawn 旧行 +
    // noShowAt），重新放出后 w4 重抢；申诉记录未裁定
    await grantPlumberCredential(repo, "w3");
    const jobB = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const a3 = await marketplace.grab("w3", jobB.id);
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    expect((await marketplace.getAssignment(a3.id))?.status).toBe("withdrawn");
    const judgedJob = await marketplace.getJob(jobB.id);
    await repo.updateJob({
      ...judgedJob!,
      status: "open",
      reopenedAt: new Date("2026-12-09T09:30:00.000Z"),
    });
    await grantPlumberCredential(repo, "w4");
    await marketplace.grab("w4", jobB.id);
    await store.create({
      assignmentId: a3.id,
      jobId: jobB.id,
      photoRefs: [],
      kind: "noShow",
      raisedBy: "w3",
    });

    // 四条规则各自到期的行都造在 rejectedAt（09:05）前后：autoAcceptDue
    // / autoDisputeDue / autoRejectVariationDue 的行造在 09:05，remindDue
    // 的行晚 61 小时提交（推进时在 [60h, 72h) 窗口内）
    clock.set(rejectedAt);
    const makeRejected = async (workerId: string) => {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow: windowFrom(clock.now()),
      });
      const grabbed = await grabCheckInSubmit(marketplace, job, workerId);
      await marketplace.reject("r1", grabbed.id, {
        reason: { text: "Not finished.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      });
      return grabbed;
    };
    /** 打回后手工进 Dispute、下 Rework 留痕（照 rejectedAfterDispute）。 */
    const withDisputeAndRework = async (workerId: string) => {
      const grabbed = await makeRejected(workerId);
      clock.advance(60_000);
      await repo.transitionAssignment(
        { ...grabbed, disputedAt: clock.now() },
        preconditionOf("rejected", grabbed),
      );
      clock.advance(60_000);
      await store.create({
        assignmentId: grabbed.id,
        jobId: grabbed.jobId,
        photoRefs: [],
        reworkOrderedBy: "operator-1",
        reworkOrderedAt: clock.now(),
      });
      return grabbed;
    };

    // autoDisputeDue 第二条分支：带 disputedAt 与 reworkOrderedAt 的
    // rejected 一直停在 rejected，满 48 小时未重交 → 退回 disputed
    await withDisputeAndRework("w5");
    // Rework 重交的 evidenceSubmitted（带 reworkOrderedAt 的记录）：w6
    // 走完打回 → Dispute → Rework 留痕后重交，满 72 小时 → 自动验收
    const a6 = await withDisputeAndRework("w6");
    clock.advance(60_000);
    await marketplace.submitCompletionEvidence("w6", a6.id, {
      photos: [
        withCapture("rework-photo-bytes-1"),
        withCapture("rework-photo-bytes-2"),
      ],
      note: { text: "Fixed.", lang: "en" },
    });
    // 首次打回的 rejected（没有 disputedAt）：满 48 小时 → 自动 Dispute
    await makeRejected("w7");
    // checkedIn 带 pending Variation：满 2 小时 → 超时拒绝
    const jobE = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowFrom(clock.now()),
    });
    const a8 = await marketplace.grab("w8", jobE.id);
    openCheckInClock(jobE);
    await marketplace.checkIn("w8", a8.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w8", a8.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    // remindDue 的行：推进时刻前 61 小时提交（落在 [60h, 72h) 窗口，
    // 不到 72 小时不验收）
    clock.set(new Date(rejectedAt.getTime() + 13 * 3600_000));
    const jobF = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowFrom(clock.now()),
    });
    await grabCheckInSubmit(marketplace, jobF, "w9");

    // 推进：距 09:05 满 74 小时（重交的满 72 小时、打回的满 48 小时）
    clock.set(new Date(rejectedAt.getTime() + 74 * 3600_000));
    await marketplace.advanceToNow();

    // 逐行投影成稳定字段（id / jobId 两趟运行不同，不进比较）
    const rows = await repo.listAssignments();
    return rows
      .map((a) => ({
        workerId: a.workerId,
        status: a.status,
        rejections: a.rejections.length,
        disputedAt: a.disputedAt !== undefined,
        noShowAt: a.noShowAt !== undefined,
        abandonedAt: a.abandonedAt !== undefined,
        acceptedAt: a.acceptedAt !== undefined,
        reminderSentAt: a.reminderSentAt !== undefined,
        lastVariation: a.variations.at(-1)?.status,
        submittedAt: a.evidence?.submittedAt.getTime(),
      }))
      .sort((x, y) => x.workerId.localeCompare(y.workerId));
  }

  it("语义等价：放弃后重抢、No-show 重开与 Rework 历史下，四条规则按窄读与整表读推进出相同的行集合", async () => {
    const narrowRows = await disputedHistory(new StatusOrIdsCountingRepo());
    const fullRows = await disputedHistory(new FullTableStatusRepo());

    expect(narrowRows).toEqual(fullRows);
    // 不是两边都空转：每种到期行都被推进了（窄读没有漏 rejected /
    // evidenceSubmitted / checkedIn 的行），withdrawn 旧行原样保留
    const byWorker = new Map(narrowRows.map((row) => [row.workerId, row]));
    // 放弃后重抢：旧行 withdrawn + abandonedAt，重抢行还在 grabbed
    expect(byWorker.get("w1")).toMatchObject({
      status: "withdrawn",
      abandonedAt: true,
    });
    expect(byWorker.get("w2")).toMatchObject({ status: "grabbed" });
    // No-show 重开：旧行 withdrawn + noShowAt，重抢行还在 grabbed
    expect(byWorker.get("w3")).toMatchObject({
      status: "withdrawn",
      noShowAt: true,
    });
    expect(byWorker.get("w4")).toMatchObject({ status: "grabbed" });
    // Rework 满 48 小时未重交退回 disputed（disputedAt 是进 Dispute 那次）
    expect(byWorker.get("w5")).toMatchObject({
      status: "disputed",
      disputedAt: true,
    });
    // Rework 重交满 72 小时自动验收
    expect(byWorker.get("w6")).toMatchObject({ status: "accepted" });
    // 首次打回自动 Dispute
    expect(byWorker.get("w7")).toMatchObject({
      status: "disputed",
      disputedAt: true,
    });
    // Variation 超时拒绝：Assignment 停在 checkedIn、最后一条 rejected
    expect(byWorker.get("w8")).toMatchObject({
      status: "checkedIn",
      lastVariation: "rejected",
    });
    // 提醒窗口内的发了提醒、还没到 72 小时不验收
    expect(byWorker.get("w9")).toMatchObject({
      status: "evidenceSubmitted",
      reminderSentAt: true,
    });
  });
});

describe("reopenAfterNoShow：No-show 后重新放出（#2658）", () => {
  /**
   * 发布（plumbing：默认宽限 30 分钟）→ Grab → 拨过 No-show 截止并跑
   * 一轮 noShowRule 判定。照「cancelJob：No-show 后取消并全额退款」
   * 的夹具造：窗口 12-09 08:00–12:00Z，09:00 判定。判定后 Job 仍是
   * grabbed，等 Requester 重新放出或取消。
   */
  async function noShowJudgedPlumbingJob() {
    const ctx = await setup();
    await grantPlumberCredential(ctx.repo);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await ctx.marketplace.grab("w1", job.id);
    const judgedAt = new Date("2026-12-09T09:00:00.000Z");
    ctx.clock.set(judgedAt);
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    const judged = await ctx.marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
    return { ...ctx, job, assignment, judgedAt };
  }

  it("门槛边界（成功侧）：剩余时间恰好等于宽限 + 60 分钟时命令成功，canReopenAfterNoShow 返回 true", async () => {
    // end 12:00 − 宽限 30 − 路程 60：10:30 整门槛刚好满足。
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    expect(await marketplace.canReopenAfterNoShow("r1", job.id)).toBe(true);

    const reopened = await marketplace.reopenAfterNoShow("r1", job.id);

    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt?.getTime()).toBe(clock.now().getTime());
  });

  it("门槛边界（拒绝侧）：剩余时间少 1 分钟时命令被拒，Job、Assignment、账本都不变，canReopenAfterNoShow 返回 false", async () => {
    const { marketplace, clock, repo, job, assignment } =
      await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:31:00.000Z"));
    expect(await marketplace.canReopenAfterNoShow("r1", job.id)).toBe(false);
    const jobBefore = await marketplace.getJob(job.id);
    const assignmentBefore = await marketplace.getAssignment(assignment.id);
    const ledgerBefore = await marketplace.getLedger();

    await expect(marketplace.reopenAfterNoShow("r1", job.id)).rejects.toThrow(
      /cannot be reopened/,
    );

    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getAssignment(assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("成功后：价格不变、账本分录条数不变、Job 出现在 listOpenJobs、另一个 Worker Grab 成功、No-show 行原样保留", async () => {
    const { marketplace, clock, repo, job, assignment, judgedAt } =
      await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.reopenAfterNoShow("r1", job.id);

    const after = await marketplace.getJob(job.id);
    expect(after?.status).toBe("open");
    expect(after?.price).toBe(job.price);
    expect(after?.reopenedAt?.getTime()).toBe(clock.now().getTime());
    // 重新放出不动账本（ADR 0004 边界 1：Service Fee 不退，没有可退的）。
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect((await marketplace.listOpenJobs()).map((j) => j.id)).toContain(
      job.id,
    );
    await grantPlumberCredential(repo, "w2");
    const regrabbed = await marketplace.grab("w2", job.id);
    expect(regrabbed.workerId).toBe("w2");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    // No-show 行原样保留：noShowAt 不动、不写 abandonedAt。
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged).toMatchObject({ status: "withdrawn" });
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
    expect(judged?.abandonedAt).toBeUndefined();
    // 放出时刻落在被放出的这条 Assignment 上（#3318），与 Job 的一致。
    expect(judged?.reopenedAt?.getTime()).toBe(clock.now().getTime());
  });

  it("getAssignmentForJob：判定后、重新放出后仍返回 No-show 行；新 Worker 重新 Grab 后返回新的那条（#3063）", async () => {
    const { marketplace, clock, repo, job, assignment } =
      await noShowJudgedPlumbingJob();
    // 判定后、还没人重新 Grab：No-show 行（withdrawn、无 abandonedAt）
    // 仍是本单当前记录（Requester 的 No-show 卡片、原 Worker 申诉靠它）。
    await expect(marketplace.getAssignmentForJob(job.id)).resolves.toMatchObject(
      { id: assignment.id, workerId: "w1" },
    );
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    await marketplace.reopenAfterNoShow("r1", job.id);
    await expect(marketplace.getAssignmentForJob(job.id)).resolves.toMatchObject(
      { id: assignment.id, workerId: "w1" },
    );

    await grantPlumberCredential(repo, "w2");
    const regrabbed = await marketplace.grab("w2", job.id);

    // 两条都没写 abandonedAt：取最新成交的那条（同 currentAssignmentForJob），
    // 不能返回旧的 No-show 行，否则新 Worker 被当成「别人的单」、详情页 404。
    await expect(marketplace.getAssignmentForJob(job.id)).resolves.toMatchObject(
      { id: regrabbed.id, workerId: "w2", status: "grabbed" },
    );
  });

  it("重复提交：第二次抛错、reopenedAt 与账本都停在第一次", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    await marketplace.reopenAfterNoShow("r1", job.id);
    const ledgerAfterFirst = await marketplace.getLedger();
    const reopenedAt = (await marketplace.getJob(job.id))?.reopenedAt;

    await expect(marketplace.reopenAfterNoShow("r1", job.id)).rejects.toThrow(
      `job ${job.id} in status open cannot be reopened by requester r1`,
    );
    expect((await marketplace.getJob(job.id))?.reopenedAt).toEqual(reopenedAt);
    expect(await marketplace.getLedger()).toEqual(ledgerAfterFirst);
  });

  it("并发重新放出与取消（Promise.all）：恰好一方成功、输的一方不改任何东西", async () => {
    const { marketplace, clock, job, assignment } =
      await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    const ledgerBefore = await marketplace.getLedger();

    const [reopen, cancel] = await Promise.all([
      capture(marketplace.reopenAfterNoShow("r1", job.id)),
      capture(marketplace.cancelJob("r1", job.id)),
    ]);
    if (reopen.ok === cancel.ok) {
      throw new Error("expected exactly one of reopen / cancel to succeed");
    }
    // 输的一方一律报并发冲突（transition 返回 undefined 转的错）。
    const loserError = reopen.ok ? cancel : reopen;
    expect(
      loserError.ok === false &&
        loserError.error instanceof Error &&
        /concurrent state change/.test(loserError.error.message),
    ).toBe(true);
    if (reopen.ok) {
      // 重新放出赢：Job 回 open、账本原样（没有取消的退款分录）。
      const after = await marketplace.getJob(job.id);
      expect(after?.status).toBe("open");
      expect(after?.reopenedAt).toBeDefined();
      expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    } else {
      // 取消赢：Job cancelled、恰好两笔退款（SECURED + FEE，#2602）。
      expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
      const entries = await marketplace.getLedger();
      expect(
        entries.filter((e) => e.memo === "Refund Secured Amount"),
      ).toHaveLength(1);
      expect(entries.filter((e) => e.memo === "Refund Service Fee")).toHaveLength(
        1,
      );
    }
    // 两种结局下 No-show 行都原样保留。
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged).toMatchObject({ status: "withdrawn" });
    expect(judged?.abandonedAt).toBeUndefined();
  });

  it("别人的 Job、不存在的 Job、Job 不是 grabbed、当前 Assignment 没有 noShowAt：都抛错且不改动", async () => {
    const { marketplace, repo, job } = await noShowJudgedPlumbingJob();

    // 别人的 Job（r2 调用，Job 是 r1 的）
    await expect(marketplace.reopenAfterNoShow("r2", job.id)).rejects.toThrow(
      `job ${job.id} in status grabbed cannot be reopened by requester r2`,
    );
    expect(await marketplace.canReopenAfterNoShow("r2", job.id)).toBe(false);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");

    // 不存在的 Job
    await expect(marketplace.reopenAfterNoShow("r1", "missing")).rejects.toThrow(
      "job missing not found",
    );
    expect(await marketplace.canReopenAfterNoShow("r1", "missing")).toBe(
      false,
    );

    // Job 不是 grabbed：先整单取消再试
    await marketplace.cancelJob("r1", job.id);
    expect(await marketplace.canReopenAfterNoShow("r1", job.id)).toBe(false);
    await expect(marketplace.reopenAfterNoShow("r1", job.id)).rejects.toThrow(
      `job ${job.id} in status cancelled cannot be reopened by requester r1`,
    );
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");

    // 当前 Assignment 没有 noShowAt：直接把一条新的 grabbed 行转
    // withdrawn（存储层允许），Job 保持 grabbed——重新放出要求
    // withdrawn + noShowAt 的行，这里抛错。时钟还停在判定时刻
    //（09:00），窗口取第二天，避免 startInPast。
    const freshJob = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    await grantPlumberCredential(repo, "w3");
    const freshAssignment = await marketplace.grab("w3", freshJob.id);
    await repo.transitionAssignment(
      { ...freshAssignment, status: "withdrawn" },
      preconditionOf("grabbed", freshAssignment),
    );
    expect(await marketplace.canReopenAfterNoShow("r1", freshJob.id)).toBe(
      false,
    );
    await expect(
      marketplace.reopenAfterNoShow("r1", freshJob.id),
    ).rejects.toThrow(/cannot be reopened/);
    expect((await marketplace.getJob(freshJob.id))?.status).toBe("grabbed");
    const freshJudged = await marketplace.getAssignment(freshAssignment.id);
    expect(freshJudged).toMatchObject({ status: "withdrawn" });
    expect(freshJudged?.noShowAt).toBeUndefined();
  });

  // #2660 验收（#2678 的提示）：重新放出是可重复的流程——A2 也被判
  // No-show 后第二次放出照常成功。窗口拉长到 16:00 结束（门槛 = 14:30），
  // 留出两次放出的时间。
  it("A2 再 No-show 后第二次放出：reopenedAt 更新到第二次时刻、账本不变，A1 / A2 两行都原样保留", async () => {
    const { marketplace, clock, repo } = await setup();
    await grantPlumberCredential(repo);
    // 窗口 08:00–16:00：A1 的截止 = start + 宽限 30 = 08:30，09:00 判定；
    // 第一次放出的门槛 = 16:00 − 30 − 60 = 14:30，10:00 放出。
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T16:00:00.000Z"),
      },
    });
    const first = await marketplace.grab("w1", job.id);
    const judgedAt = new Date("2026-12-09T09:00:00.000Z");
    clock.set(judgedAt);
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    expect((await marketplace.getAssignment(first.id))?.status).toBe(
      "withdrawn",
    );

    // 第一次放出（10:00）→ w2 再 Grab → A2 也被判 No-show（重新放出
    // 后的截止 = grabbedAt + 60 + 宽限 = 11:30，判定时刻取它）。
    clock.set(new Date("2026-12-09T10:00:00.000Z"));
    await marketplace.reopenAfterNoShow("r1", job.id);
    const firstReopenedAt = (await marketplace.getJob(job.id))?.reopenedAt;
    expect(firstReopenedAt?.getTime()).toBe(clock.now().getTime());
    await grantPlumberCredential(repo, "w2");
    const second = await marketplace.grab("w2", job.id);
    const secondJudgedAt = new Date("2026-12-09T11:30:00.000Z");
    clock.set(secondJudgedAt);
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    expect((await marketplace.getAssignment(second.id))?.status).toBe(
      "withdrawn",
    );

    // 第二次放出（12:00，仍在 14:30 门槛内）：reopenedAt 更新到第二次
    // 时刻，账本两轮放出前后一笔没写；A1 / A2 两行 noShowAt 各自保留。
    const ledgerBefore = await marketplace.getLedger();
    clock.set(new Date("2026-12-09T12:00:00.000Z"));
    const reopened = await marketplace.reopenAfterNoShow("r1", job.id);

    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt?.getTime()).toBe(clock.now().getTime());
    expect(reopened.reopenedAt).not.toEqual(firstReopenedAt);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    const firstAfter = await marketplace.getAssignment(first.id);
    expect(firstAfter).toMatchObject({ status: "withdrawn", noShowAt: judgedAt });
    expect(firstAfter?.abandonedAt).toBeUndefined();
    const secondAfter = await marketplace.getAssignment(second.id);
    expect(secondAfter).toMatchObject({
      status: "withdrawn",
      noShowAt: secondJudgedAt,
    });
    expect(secondAfter?.abandonedAt).toBeUndefined();
    // 每轮放出的时刻落在被放出的那条 Assignment 上（#3318）：A1 带
    // 第一次放出的时刻（10:00）、A2 带第二次的（12:00），多次放出
    // 逐条可查。
    expect(firstAfter?.reopenedAt?.getTime()).toBe(
      new Date("2026-12-09T10:00:00.000Z").getTime(),
    );
    expect(secondAfter?.reopenedAt?.getTime()).toBe(clock.now().getTime());
  });

  // #2678 的提示：重新放出 + 被别人再 Grab 之后，命令手里的 A1 快照
  // 全部前置吻合（Job 又是 grabbed、A1 仍 withdrawn + noShowAt）——
  // 这种并发窗口由 #2657 的仓储条件挡下（同一 Job 上有 seq 更大且未
  // 放弃的行就拒绝写），报 concurrent state change，不会把 A2 盖掉。
  it("重新放出再 Grab 后拿 A1 旧快照调用：被 #2657 的仓储条件挡下，报 concurrent state change、不改任何东西", async () => {
    const { marketplace, clock, repo, job, assignment, judgedAt } =
      await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    await marketplace.reopenAfterNoShow("r1", job.id);
    await grantPlumberCredential(repo, "w2");
    const second = await marketplace.grab("w2", job.id);
    const ledgerBefore = await marketplace.getLedger();
    const reopenedAt = (await marketplace.getJob(job.id))?.reopenedAt;

    // 命令手里的 Assignment 快照还是再 Grab 之前的：只有 A1 一行
    //（存储里已有 A2；模拟读快照发生在再 Grab 之前的并发窗口）。
    // #3299 后命令按 Job 读，桩跟着换成 listAssignmentsForJobs。
    const realListAssignments = repo.listAssignmentsForJobs.bind(repo);
    vi.spyOn(repo, "listAssignmentsForJobs").mockImplementationOnce(
      async (jobIds) =>
        (await realListAssignments(jobIds)).filter((a) => a.id !== second.id),
    );

    await expect(marketplace.reopenAfterNoShow("r1", job.id)).rejects.toThrow(
      /concurrent state change/,
    );

    // 什么都不改：Job 仍 grabbed、reopenedAt 停在第一次，A2 仍 grabbed、
    // A1 的 noShowAt 原样，账本一笔没写。
    const jobAfter = await marketplace.getJob(job.id);
    expect(jobAfter?.status).toBe("grabbed");
    expect(jobAfter?.reopenedAt).toEqual(reopenedAt);
    const secondAfter = await marketplace.getAssignment(second.id);
    expect(secondAfter).toMatchObject({ status: "grabbed" });
    expect(secondAfter?.abandonedAt).toBeUndefined();
    const firstAfter = await marketplace.getAssignment(assignment.id);
    expect(firstAfter).toMatchObject({ status: "withdrawn", noShowAt: judgedAt });
    expect(firstAfter?.abandonedAt).toBeUndefined();
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  // ---- #2705：带 newEnd 延长结束时间（上限原结束 + 12 小时）----

  it("延长边界（成功侧）：延到原结束时间后刚好 12 小时成功——结束时间与 originalTimeWindowEnd 更新、价格不变、账本不追加", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    const ledgerBefore = await marketplace.getLedger();
    const priceBefore = (await marketplace.getJob(job.id))?.price;

    const reopened = await marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      // 页面的 datetime-local 只到分钟：用整分钟测「刚好 12 小时」
      //（原结束 12:00 + 12 小时 = 次日 00:00）。
      new Date("2026-12-10T00:00:00.000Z"),
    );

    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt?.getTime()).toBe(clock.now().getTime());
    const stored = await marketplace.getJob(job.id);
    expect(stored?.timeWindow).toEqual({
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-10T00:00:00.000Z"),
    });
    // 第一次延长把原结束时间记下来（originalTimeWindowEnd）。
    expect(stored?.originalTimeWindowEnd?.getTime()).toBe(
      new Date("2026-12-09T12:00:00.000Z").getTime(),
    );
    // 价格不变、账本一笔没追加（重新放出没有可退的钱，ADR 0004）。
    expect(stored?.price).toBe(priceBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("延长边界（拒绝侧）：12 小时 + 1 分钟被拒（tooLate），Job 的状态、timeWindow、originalTimeWindowEnd、reopenedAt 与账本都不变", async () => {
    const { marketplace, clock, job, assignment } =
      await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    const jobBefore = await marketplace.getJob(job.id);
    const assignmentBefore = await marketplace.getAssignment(assignment.id);
    const ledgerBefore = await marketplace.getLedger();

    const attempt = capture(
      marketplace.reopenAfterNoShow(
        "r1",
        job.id,
        new Date("2026-12-10T00:01:00.000Z"),
      ),
    );
    const outcome = await attempt;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ReopenEndInvalidError);
      expect(outcome.error).toHaveProperty("reason", "tooLate");
    }

    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getAssignment(assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("延长目标早于当前结束时间（earlier）、Invalid Date（invalid）都被拒，Job 与账本都不变", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));
    const jobBefore = await marketplace.getJob(job.id);
    const ledgerBefore = await marketplace.getLedger();

    const earlier = capture(
      marketplace.reopenAfterNoShow(
        "r1",
        job.id,
        new Date("2026-12-09T11:00:00.000Z"),
      ),
    );
    const earlierOutcome = await earlier;
    expect(earlierOutcome.ok).toBe(false);
    if (!earlierOutcome.ok) {
      expect(earlierOutcome.error).toBeInstanceOf(ReopenEndInvalidError);
      expect(earlierOutcome.error).toHaveProperty("reason", "earlier");
    }

    const invalid = capture(
      marketplace.reopenAfterNoShow("r1", job.id, new Date("not-a-date")),
    );
    const invalidOutcome = await invalid;
    expect(invalidOutcome.ok).toBe(false);
    if (!invalidOutcome.ok) {
      expect(invalidOutcome.error).toBeInstanceOf(ReopenEndInvalidError);
      expect(invalidOutcome.error).toHaveProperty("reason", "invalid");
      // 校验在门槛与写入之前：isReopenEndInvalidError 按 name 兜底也认得。
      expect(isReopenEndInvalidError(invalidOutcome.error)).toBe(true);
    }

    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("A2 再 No-show 后第二次延长：originalTimeWindowEnd 不被覆盖，上限仍是原结束时间 + 12 小时（刚好等于成功、多 1 分钟被拒）", async () => {
    const { marketplace, clock, repo } = await setup();
    await grantPlumberCredential(repo);
    // 窗口 08:00–16:00：A1 截止 08:30，09:00 判定；第一次延长的门槛按
    // 新结束 18:00 算（10:00 时剩 8 小时，足够）。
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      timeWindow: {
        start: new Date("2026-12-09T08:00:00.000Z"),
        end: new Date("2026-12-09T16:00:00.000Z"),
      },
    });
    const first = await marketplace.grab("w1", job.id);
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());

    // 第一次延长（10:00，延到 18:00）：originalTimeWindowEnd 记下 16:00。
    clock.set(new Date("2026-12-09T10:00:00.000Z"));
    await marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      new Date("2026-12-09T18:00:00.000Z"),
    );
    expect(
      (await marketplace.getJob(job.id))?.originalTimeWindowEnd?.getTime(),
    ).toBe(new Date("2026-12-09T16:00:00.000Z").getTime());

    // A2 也被判 No-show（重新放出后截止 = grabbedAt + 60 + 宽限 = 11:30）。
    await grantPlumberCredential(repo, "w2");
    const second = await marketplace.grab("w2", job.id);
    clock.set(new Date("2026-12-09T11:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    expect((await marketplace.getAssignment(second.id))?.status).toBe(
      "withdrawn",
    );

    // 第二次延长（12:00）：上限仍按 originalTimeWindowEnd（16:00）算，
    // 不按已延长后的 18:00 算——16:00 + 12h = 次日 04:00，多 1 分钟
    // 被拒且什么都不改。
    clock.set(new Date("2026-12-09T12:00:00.000Z"));
    const jobBefore = await marketplace.getJob(job.id);
    const ledgerBefore = await marketplace.getLedger();
    const tooLate = capture(
      marketplace.reopenAfterNoShow(
        "r1",
        job.id,
        new Date("2026-12-10T04:01:00.000Z"),
      ),
    );
    const tooLateOutcome = await tooLate;
    expect(tooLateOutcome.ok).toBe(false);
    if (!tooLateOutcome.ok) {
      expect(tooLateOutcome.error).toBeInstanceOf(ReopenEndInvalidError);
      expect(tooLateOutcome.error).toHaveProperty("reason", "tooLate");
    }
    expect(
      (await marketplace.getJob(job.id))?.timeWindow.end.getTime(),
    ).toBe(new Date("2026-12-09T18:00:00.000Z").getTime());
    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);

    // 刚好等于上限成功：originalTimeWindowEnd 保持 16:00 不被覆盖。
    const reopened = await marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      new Date("2026-12-10T04:00:00.000Z"),
    );
    expect(reopened.status).toBe("open");
    const stored = await marketplace.getJob(job.id);
    expect(stored?.timeWindow.end.getTime()).toBe(
      new Date("2026-12-10T04:00:00.000Z").getTime(),
    );
    expect(stored?.originalTimeWindowEnd?.getTime()).toBe(
      new Date("2026-12-09T16:00:00.000Z").getTime(),
    );
    const firstAfter = await marketplace.getAssignment(first.id);
    expect(firstAfter).toMatchObject({ status: "withdrawn" });
  });

  it("不传 newEnd 时行为与 #2658 一样：按现有结束时间判门槛，timeWindow 与 originalTimeWindowEnd 都不动", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:30:00.000Z"));

    const reopened = await marketplace.reopenAfterNoShow("r1", job.id);

    expect(reopened.status).toBe("open");
    const stored = await marketplace.getJob(job.id);
    expect(stored?.timeWindow.end.getTime()).toBe(
      new Date("2026-12-09T12:00:00.000Z").getTime(),
    );
    expect(stored?.originalTimeWindowEnd).toBeUndefined();
    expect(stored?.reopenedAt?.getTime()).toBe(clock.now().getTime());
  });

  it("门槛按 newEnd 判断：newEnd − now 刚好等于宽限 + 60 分钟时成功（原结束已过去也不影响）", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    // 目标 20:00：now = 18:30 时剩余恰好 90 分钟（宽限 30 + 路程 60）。
    clock.set(new Date("2026-12-09T18:30:00.000Z"));

    const reopened = await marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      new Date("2026-12-09T20:00:00.000Z"),
    );

    expect(reopened.status).toBe("open");
    expect((await marketplace.getJob(job.id))?.timeWindow.end.getTime()).toBe(
      new Date("2026-12-09T20:00:00.000Z").getTime(),
    );
  });

  it("门槛按 newEnd 判断：剩余少 1 分钟被拒（门槛错误，不是延长校验），Job 与账本都不变", async () => {
    const { marketplace, clock, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T18:31:00.000Z"));
    const jobBefore = await marketplace.getJob(job.id);
    const ledgerBefore = await marketplace.getLedger();

    const attempt = marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      new Date("2026-12-09T20:00:00.000Z"),
    );
    // 20:00 在 12 小时上限内，被拒的是门槛（剩 89 分钟 < 90），不是
    // 延长校验的 ReopenEndInvalidError。
    await expect(attempt).rejects.toThrow(/not enough time left/);
    await expect(attempt).rejects.not.toBeInstanceOf(ReopenEndInvalidError);

    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("reopenOptionsAfterNoShow：返回 currentEnd / maxEnd / earliestEnd；延长过后 maxEnd 仍按 originalTimeWindowEnd 算", async () => {
    const { marketplace, clock, repo, job } = await noShowJudgedPlumbingJob();
    clock.set(new Date("2026-12-09T10:00:00.000Z"));

    const options = await marketplace.reopenOptionsAfterNoShow("r1", job.id);
    expect(options?.currentEnd.getTime()).toBe(
      new Date("2026-12-09T12:00:00.000Z").getTime(),
    );
    expect(options?.maxEnd.getTime()).toBe(
      new Date("2026-12-10T00:00:00.000Z").getTime(),
    );
    // earliestEnd = now + 宽限 30 + 路程 60。
    expect(options?.earliestEnd.getTime()).toBe(
      new Date("2026-12-09T11:30:00.000Z").getTime(),
    );

    // 延长到 18:00 后 Job 回 open——还没被再 Grab 时不处于 No-show，
    // 选项查询返回 undefined（同 canReopenAfterNoShow）。
    await marketplace.reopenAfterNoShow(
      "r1",
      job.id,
      new Date("2026-12-09T18:00:00.000Z"),
    );
    expect(await marketplace.reopenOptionsAfterNoShow("r1", job.id)).toBeUndefined();

    // w2 再 Grab 并再判 No-show（放出后截止 = 10:00 + 60 + 宽限 30 =
    // 11:30）：延长过的单再看选项，currentEnd 是已延长的 18:00，
    // maxEnd 仍按 originalTimeWindowEnd（原结束 12:00）+ 12 小时算。
    await grantPlumberCredential(repo, "w2");
    await marketplace.grab("w2", job.id);
    clock.set(new Date("2026-12-09T11:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const after = await marketplace.reopenOptionsAfterNoShow("r1", job.id);
    expect(after?.currentEnd.getTime()).toBe(
      new Date("2026-12-09T18:00:00.000Z").getTime(),
    );
    expect(after?.maxEnd.getTime()).toBe(
      new Date("2026-12-10T00:00:00.000Z").getTime(),
    );
    // earliestEnd 跟着 now 走：11:30 + 90 分钟。
    expect(after?.earliestEnd.getTime()).toBe(
      new Date("2026-12-09T13:00:00.000Z").getTime(),
    );
  });

  it("reopenOptionsAfterNoShow 的权限与 canReopenAfterNoShow 一致：别人的单、不存在、不是 grabbed、没有 noShowAt 都返回 undefined 且 canReopen 为 false", async () => {
    const { marketplace, repo, job } = await noShowJudgedPlumbingJob();

    // 别人的 Job。
    expect(await marketplace.reopenOptionsAfterNoShow("r2", job.id)).toBeUndefined();
    expect(await marketplace.canReopenAfterNoShow("r2", job.id)).toBe(false);
    // 不存在的 Job。
    expect(
      await marketplace.reopenOptionsAfterNoShow("r1", "missing"),
    ).toBeUndefined();
    expect(await marketplace.canReopenAfterNoShow("r1", "missing")).toBe(
      false,
    );
    // 不是 grabbed：整单取消后两者都拒绝。
    await marketplace.cancelJob("r1", job.id);
    expect(await marketplace.reopenOptionsAfterNoShow("r1", job.id)).toBeUndefined();
    expect(await marketplace.canReopenAfterNoShow("r1", job.id)).toBe(false);
    // 当前 Assignment 没有 noShowAt。
    const freshJob = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    await grantPlumberCredential(repo, "w3");
    const freshAssignment = await marketplace.grab("w3", freshJob.id);
    await repo.transitionAssignment(
      { ...freshAssignment, status: "withdrawn" },
      preconditionOf("grabbed", freshAssignment),
    );
    expect(
      await marketplace.reopenOptionsAfterNoShow("r1", freshJob.id),
    ).toBeUndefined();
    expect(await marketplace.canReopenAfterNoShow("r1", freshJob.id)).toBe(
      false,
    );
    expect((await marketplace.getJob(freshJob.id))?.status).toBe("grabbed");
  });
});

// #2659：被判 No-show 的 Worker 不能再 Grab 同一张 Job（重新放出之后
// 也拒）。重新放出照存储直写把 Job 拨回 open（不依赖 #2658 的
// reopenAfterNoShow 命令），锁定 grab 对「本 Job 有本人 noShowAt 行」
// 的拒绝接线；noShowAt 写下后不会被清掉，这个拒绝是永久的。
describe("grab：被判 No-show 的 Worker 不能再抢同一 Job（#2659）", () => {
  /**
   * 发布（plumbing：默认宽限 30 分钟）→ Grab → 拨过 No-show 截止并跑
   * 一轮 noShowRule 判定 → 照「reopenAfterNoShow：No-show 后重新放出」
   * 的夹具，用仓储条件更新把 Job 拨回 open。No-show 行原样保留
   *（withdrawn + noShowAt），Job 回 open 等人再抢。
   */
  async function noShowJudgedReopenedJob() {
    const ctx = await setup();
    await grantPlumberCredential(ctx.repo);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await ctx.marketplace.grab("w1", job.id);
    const judgedAt = new Date("2026-12-09T09:00:00.000Z");
    ctx.clock.set(judgedAt);
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    const judged = await ctx.marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
    // 重新放出的效果照存储直写：Assignment 一字不动，Job 回 open
    //（preconditionOf("withdrawn", …)：判定后行已是 withdrawn）。
    const moved = await ctx.repo.transitionAssignmentAndJobWithEntries(
      judged!,
      preconditionOf("withdrawn", judged!),
      "open",
      [],
    );
    expect(moved).toBeDefined();
    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("open");
    return { ...ctx, job, assignment, judgedAt };
  }

  it("重新放出后原 No-show 的 Worker 再抢：抛 GrabRejectedError(noShowOnThisJob)，不生成 Assignment、Job 仍 open（#2659）", async () => {
    const { marketplace, repo, job, assignment, judgedAt } =
      await noShowJudgedReopenedJob();
    const assignmentsBefore = await repo.listAssignments();

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the no-show worker's grab to be rejected");
      },
      (error: unknown) => error,
    );

    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("noShowOnThisJob");
    }
    // 不生成 Assignment：只有原来的 No-show 行，条数不变、noShowAt 原样。
    const assignmentsAfter = await repo.listAssignments();
    expect(assignmentsAfter).toHaveLength(assignmentsBefore.length);
    expect(
      assignmentsAfter.filter((row) => row.id === assignment.id),
    ).toHaveLength(1);
    expect(await marketplace.getAssignment(assignment.id)).toMatchObject({
      status: "withdrawn",
      noShowAt: judgedAt,
    });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
  });

  it("另一个 Worker 照常 Grab 成功：新 Assignment 是新行，No-show 行原样保留（#2659）", async () => {
    const { marketplace, repo, job, assignment, judgedAt } =
      await noShowJudgedReopenedJob();

    await grantPlumberCredential(repo, "w2");
    const regrabbed = await marketplace.grab("w2", job.id);

    expect(regrabbed.workerId).toBe("w2");
    expect(regrabbed.jobId).toBe(job.id);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    // No-show 行原样保留（#2598 放宽唯一索引后一张 Job 多行并存）。
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged).toMatchObject({ status: "withdrawn" });
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
  });

  it("同一名 Worker 去 Grab 别的 Job 不受影响：照常生成 Assignment（#2659）", async () => {
    const { marketplace, clock, job } = await noShowJudgedReopenedJob();
    // 时钟停在判定时刻（09:00），窗口取第二天，避免 startInPast。
    const other = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });

    const grabbed = await marketplace.grab("w1", other.id);

    expect(grabbed.workerId).toBe("w1");
    expect(grabbed.jobId).toBe(other.id);
    expect(grabbed.jobId).not.toBe(job.id);
    expect((await marketplace.getJob(other.id))?.status).toBe("grabbed");
  });
});

describe("Abandonment（#631）", () => {
  /** 发布（plumbing：生效费率 5% + $0）→ Grab，AC2 的费率断言用。 */
  async function grabbedPlumbingAssignment(options?: SetupOptions) {
    const ctx = await setup(options);
    // plumbing 预置要求 plumber（#717）：给 w1 造一张有效的再 Grab。
    await grantPlumberCredential(ctx.repo);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    // instantPayment: false 的用例（#3048 pending 补付）要手动确认付款
    // 才转 open，其余与包装版一致。
    if (options?.instantPayment === false) {
      await ctx.marketplace.confirmJobPayment(job.id);
    }
    const assignment = await ctx.marketplace.grab("w1", job.id);
    return { ...ctx, job, assignment };
  }

  it("AC1：Time Window 开始前放弃：Assignment 转 withdrawn 并写 abandonedAt、Job 回 open、不记账；非 Favorite 的 Worker 立刻能再 Grab", async () => {
    const { marketplace, clock, job, assignment } = await grabbedAssignment();
    // clock 停在 NOW（12-08 08:00Z），validTimeWindow 的开始是 12-09
    // 08:00Z：默认场景就是「开始前」。
    clock.advance(60_000);
    const abandonedAt = clock.now();
    const entriesBefore = await marketplace.getLedger();

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect(await marketplace.getAssignment(assignment.id)).toMatchObject({
      status: "withdrawn",
      abandonedAt,
    });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 开始前放弃不记账：账本原样不动（零费率发布只有 Secured Amount 一笔，FEE-009）
    expect(await marketplace.getLedger()).toEqual(entriesBefore);
    // 重新开放的 Job 从公开阶段开始，不重走 Favorite 专属期（#19 原
    // AC2 前半）：非 Favorite 的 w2 立刻能在 listOpenJobs 里看到并
    // Grab 成功（Favorite 专属期还没接到 grab / listOpenJobs，#19
    // decided 评论第 3 条）。
    expect((await marketplace.listOpenJobs()).map((item) => item.id)).toContain(
      job.id,
    );
    const reGrabbed = await marketplace.grab("w2", job.id);
    expect(reGrabbed).toMatchObject({
      jobId: job.id,
      workerId: "w2",
      status: "grabbed",
    });
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("getAssignmentForJob：放弃后再 Grab 返回在用的新那条；#402 免责退出（withdrawn 无 abandonedAt）仍返回该条（#774）", async () => {
    const { marketplace, job, assignment } = await grabbedAssignment();
    await marketplace.abandon("w1", assignment.id);
    // 放弃后、还没人重新 Grab：没有在用的 Assignment，返回 undefined
    // （不能退回去取被放弃的旧那条，否则原 Worker 仍被当成本单 Worker）。
    await expect(marketplace.getAssignmentForJob(job.id)).resolves.toBeUndefined();
    const reGrabbed = await marketplace.grab("w2", job.id);

    // 跳过被放弃的旧记录（abandonedAt 有值），只取在用的那条。
    await expect(marketplace.getAssignmentForJob(job.id)).resolves.toMatchObject(
      {
        id: reGrabbed.id,
        workerId: "w2",
        status: "grabbed",
      },
    );

    // #402 免责退出同是 withdrawn 但不写 abandonedAt：那条仍是本 Job
    // 的当前记录，不能按 status 一并筛掉（jobViewFor / getJobContact
    // 靠它裁地址）。
    const ctx2 = await grabbedAssignment();
    await ctx2.marketplace.checkIn("w1", ctx2.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx2.marketplace.proposeVariation("w1", ctx2.assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    await ctx2.marketplace.rejectVariation("r1", ctx2.assignment.id);
    await ctx2.marketplace.withdrawAfterRejectedVariation(
      "w1",
      ctx2.assignment.id,
    );
    const withdrawn = await ctx2.marketplace.getAssignment(
      ctx2.assignment.id,
    );
    expect(withdrawn).toMatchObject({ status: "withdrawn" });
    expect(withdrawn?.abandonedAt).toBeUndefined();
    await expect(
      ctx2.marketplace.getAssignmentForJob(ctx2.job.id),
    ).resolves.toMatchObject({ id: ctx2.assignment.id, status: "withdrawn" });
  });

  // #3424：工人详情路由的精简分支用这个方法区分「与本人无关的单」（走
  // closed 视图）与「本人有过 Assignment 的历史单」（照旧完整详情）。
  // 判定按行不按状态：放弃行（abandonedAt 有值，getAssignmentForJob 已
  // 跳过）也算「本人有过」。
  it("workerHasAssignmentOnJob：本人放弃过的单 true、别人的单 false、没人碰过的单 false（#3424）", async () => {
    const { marketplace, job, assignment } = await grabbedAssignment();
    await marketplace.abandon("w1", assignment.id);
    await expect(
      marketplace.workerHasAssignmentOnJob("w1", job.id),
    ).resolves.toBe(true);
    // 别的 Worker：没碰过这张单。
    await expect(
      marketplace.workerHasAssignmentOnJob("w2", job.id),
    ).resolves.toBe(false);
    // 完全没人抢过的单也 false。
    const untouched = await marketplace.publishJob(publishInput("r1"));
    await expect(
      marketplace.workerHasAssignmentOnJob("w1", untouched.id),
    ).resolves.toBe(false);
  });

  it("AC2：Time Window 开始后放弃：Job 转 expired，SECURED 净额全额退给 Requester、FEE 不动", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    // NOW（12-08 08:00Z）前进 24 小时＝窗口开始 12-09 08:00Z 之后
    clock.advance(24 * 3600_000);
    const abandonedAt = clock.now();

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await marketplace.getLedger();
    // REQUESTER 收到的是 SECURED 净额（Job 价格 10_000，不含 Service
    // Fee：plumbing 跟随全局费率 5% + $0，即 500）
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount (Abandonment)"),
    ).toEqual([
      expect.objectContaining({
        at: abandonedAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
    // Service Fee 不退（ADR 0004：以 Grab 为界），SECURED 归零、账平
    const accountBalances = balances(entries);
    expect(accountBalances.get("FEE")).toBe(500);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    let sumOfAll = 0;
    for (const balance of accountBalances.values()) {
      sumOfAll += balance;
    }
    expect(sumOfAll).toBe(0);
  });

  it("#777 决定 A：开始前放弃回到 open 的 Job 再被 Requester 取消：Service Fee 随 Job 价格照退、Worker 与平台都不留钱", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    // clock 停在 NOW（12-08 08:00Z），窗口开始是 12-09 08:00Z：默认即「开始前」。
    clock.advance(60_000);
    const abandonedAt = clock.now();

    const abandoned = await marketplace.abandon("w1", assignment.id);
    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled).toMatchObject({ status: "cancelled" });
    expect(await marketplace.getJob(job.id)).toMatchObject({
      status: "cancelled",
    });
    // 发布两笔 + 退款恰好两笔（取消发生在放弃后的同一时钟时刻）
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries.slice(2)).toEqual([
      expect.objectContaining({
        at: abandonedAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
        memo: "Refund Secured Amount",
      }),
      expect.objectContaining({
        at: abandonedAt,
        from: "FEE",
        to: "REQUESTER:r1",
        amount: 500,
        jobId: job.id,
        memo: "Refund Service Fee",
      }),
    ]);
    // 整单退干净：托管、Service Fee、Requester 余额归零，Worker 不留钱
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
    expect(after.get("PAYABLE:w1") ?? 0).toBe(0);
    expect(after.get("PAIDOUT:w1") ?? 0).toBe(0);
  });

  it("Check-in 后、窗口开始后放弃：Job 同样转 expired；待批准 Variation 不挡（#632 同款），退款按托管净额算、待批准的追加不退", async () => {
    const { marketplace, clock, repo, job, assignment } =
      await grabbedPlumbingAssignment();
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    clock.advance(24 * 3600_000);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 待批准的追加金额没托管，退的是托管净额 10_000（不是 12_500）
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount (Abandonment)"),
    ).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
    expect(balances(entries).get("FEE")).toBe(500);
    // 放弃时待批准的 Variation 一并改为 rejected（#3321，同免责退出）
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.variations).toHaveLength(1);
    expect(stored?.variations[0]).toMatchObject({
      status: "rejected",
      respondedAt: clock.now(),
    });
  });

  it("Check-in 后、开始前带待批准 Variation 放弃：Variation 改为 rejected、写 respondedAt，Job 回 open（#3321）", async () => {
    const { marketplace, clock, repo, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    expect(
      (await repo.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("pending");
    clock.advance(60_000);
    const abandonedAt = clock.now();

    const ledgerBefore = await marketplace.getLedger();
    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    const stored = await repo.getAssignment(assignment.id);
    expect(stored).toMatchObject({ status: "withdrawn", abandonedAt });
    expect(stored?.variations).toHaveLength(1);
    expect(stored?.variations[0]).toMatchObject({
      status: "rejected",
      respondedAt: abandonedAt,
      amount: 2_500,
    });
    // 未付款的 pending 改 rejected 不产生任何分录（开始前放弃本身也不记账）
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("放弃读到待批准 Variation 后、落库前发单方抢先批准：放弃被拒，Variation 保持 approved、Assignment 仍 checkedIn（#3321）", async () => {
    const { marketplace, clock, repo, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    // 放弃读完 Assignment 快照后第一次 getJob 时插入批准，模拟并发里批准先落库
    const getJob = repo.getJob.bind(repo);
    let approving: Promise<unknown> | undefined;
    repo.getJob = async (id) => {
      if (approving === undefined) {
        approving = marketplace.approveVariation("r1", assignment.id);
        await approving;
      }
      return getJob(id);
    };

    await expect(marketplace.abandon("w1", assignment.id)).rejects.toThrow(
      /no longer abandonable/,
    );
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.status).toBe("checkedIn");
    expect(stored?.abandonedAt).toBeUndefined();
    expect(stored?.variations.at(-1)?.status).toBe("approved");
  });

  it("Check-in 后、开始前放弃：Job 同样回 open、不记账", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到——仍在
    // 窗口开始前，放弃照样回 open、不记账
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const entriesBefore = await marketplace.getLedger();
    clock.advance(60_000);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toEqual(entriesBefore);
  });

  it("正好在 Time Window 开始那一刻放弃算开始后：Job 过期并退 Job 价格", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(new Date("2026-12-09T08:00:00.000Z"));

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount (Abandonment)"),
    ).toEqual([
      expect.objectContaining({ amount: 10_000, jobId: job.id }),
    ]);
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
  });

  it("别的 Worker 放弃被拒：状态、账本不动", async () => {
    const { marketplace, job, assignment } = await grabbedPlumbingAssignment();

    await expect(marketplace.abandon("w2", assignment.id)).rejects.toThrow(
      /cannot be abandoned/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("已验收（accepted）后放弃被拒：状态、账本不动", async () => {
    const { marketplace, job, assignment } = await submittedAssignment();
    await marketplace.accept("r1", assignment.id);

    await expect(marketplace.abandon("w1", assignment.id)).rejects.toThrow(
      /cannot be abandoned/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    // 零费率：发布一笔（Service Fee 为 0 不写，FEE-009）+ Acceptance 一笔
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("已放弃过的 Assignment 不能再放弃：Job 已回 open，状态、账本不动", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.advance(60_000);
    await marketplace.abandon("w1", assignment.id);

    await expect(marketplace.abandon("w1", assignment.id)).rejects.toThrow(
      /cannot be abandoned/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "withdrawn",
    );
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("Assignment 不存在抛错", async () => {
    const { marketplace } = await setup();
    await expect(
      marketplace.abandon("w1", "no-such-assignment"),
    ).rejects.toThrow(/not found/);
  });

  it("批准过 Variation 后、开始后放弃：按 SECURED 净额退（含已批准的追加 12_500），不是 job.price，FEE 不动", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    const feeBefore = balances(await marketplace.getLedger()).get("FEE");
    clock.advance(24 * 3600_000);

    await marketplace.abandon("w1", assignment.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount (Abandonment)"),
    ).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 12_500,
        jobId: job.id,
      }),
    ]);
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
    // 追加金额的 Service Fee 同样不退（ADR 0004）
    expect(balances(entries).get("FEE")).toBe(feeBefore);
  });

  it("并发两次放弃（开始后）：一个成功、一个被拒，只退一笔", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.advance(24 * 3600_000);

    const results = await Promise.allSettled([
      marketplace.abandon("w1", assignment.id),
      marketplace.abandon("w1", assignment.id),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const refunds = (await marketplace.getLedger()).filter(
      (e) => e.memo === "Refund Secured Amount (Abandonment)",
    );
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.amount).toBe(10_000);
  });

  // #3048：开始前放弃时，该 Assignment 已付 Variation 三项退给发单方。
  // 分录与 Job 回 open 同一事务；退款原路退回由 refundDispatchRule 在
  // 事务后派发（异步），分录即事实，派发失败不回滚放弃。
  it("开始前放弃：已付 Variation 的追加金额、Service Fee、支付手续费各退一条（paymentFee 跟随全局 270/30 时 101），Job 回 open、Top-up 仍 applied", async () => {
    const { marketplace, repo, clock, job, assignment } =
      await grabbedPlumbingAssignment({ zeroPaymentFee: false });
    // plumbing 跟随全局（270/30）：追加 2_500 的支付手续费 = (2500 + 125)
    // × 2.7% + 30 → 101，Service Fee 只收比例 125。
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    const approved = await marketplace.approveVariation("r1", assignment.id);
    expect(approved.kind).toBe("approved");
    const [topUp] = (await topUpsOf(repo, job.id)).filter(
      (candidate) => candidate.kind === "variation",
    );
    assert(topUp !== undefined);
    expect(topUp).toMatchObject({
      amount: 2_500,
      fee: 125,
      paymentFee: 101,
      status: "applied",
    });
    clock.advance(60_000);
    const abandonedAt = clock.now();

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((entry) => entry.memo === "Refund Variation (Abandonment)"),
    ).toEqual([
      expect.objectContaining({
        at: abandonedAt,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: 2_500,
        jobId: job.id,
      }),
    ]);
    expect(
      entries.filter(
        (entry) =>
          entry.memo === "Refund Variation Service Fee (Abandonment)",
      ),
    ).toEqual([
      expect.objectContaining({
        from: "FEE",
        to: "REQUESTER:r1",
        amount: 125,
        jobId: job.id,
      }),
    ]);
    expect(
      entries.filter(
        (entry) =>
          entry.memo === "Refund Variation Payment Fee (Abandonment)",
      ),
    ).toEqual([
      expect.objectContaining({
        from: "PAYMENT_FEE",
        to: "REQUESTER:r1",
        amount: 101,
        jobId: job.id,
      }),
    ]);
    // Top-up 保持 applied：不走 markTopUpRefunded 的直退路径，退款由派
    // 发原路退回那笔 Variation 付款。
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    // 托管里已付 Variation 的钱退干净：SECURED 净额回到 Job 价格；
    // PAYMENT_FEE 是首付款 314 + Variation 收款 101 − 放弃退款 101。
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(10_000);
    expect(after.get("PAYMENT_FEE")).toBe(314);
  });

  it("开始前放弃：补付还没到账（Top-up pending）不退，Job 回 open、不写退款分录", async () => {
    const { marketplace, repo, clock, job, assignment } =
      await grabbedPlumbingAssignment({ instantPayment: false });
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    const [topUp] = (await topUpsOf(repo, job.id)).filter(
      (candidate) => candidate.kind === "variation",
    );
    assert(topUp !== undefined);
    expect(topUp.status).toBe("pending");
    const entriesBefore = await marketplace.getLedger();
    clock.advance(60_000);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 没到账的钱不退：账本原样（晚到的补付由 confirmTopUp 全额退回）。
    expect(await marketplace.getLedger()).toEqual(entriesBefore);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");
  });

  it("并发两次放弃（开始前、已付 Variation）：一个成功、一个被拒，Variation 退款各只一笔", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    clock.advance(60_000);

    const results = await Promise.allSettled([
      marketplace.abandon("w1", assignment.id),
      marketplace.abandon("w1", assignment.id),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((entry) => entry.memo === "Refund Variation (Abandonment)"),
    ).toHaveLength(1);
    expect(
      entries.filter(
        (entry) => entry.memo === "Refund Variation Service Fee (Abandonment)",
      ),
    ).toHaveLength(1);
    // 默认排期支付手续费 0：PAYMENT_FEE 分录不写（收款侧没收过）。
    expect(
      entries.filter(
        (entry) =>
          entry.memo === "Refund Variation Payment Fee (Abandonment)",
      ),
    ).toHaveLength(0);
  });

  it("放弃后另一个 Worker Grab 并 Acceptance：SECURED 净额为 0（已退的 Variation 不进新 Assignment 的验收）", async () => {
    const { marketplace, repo, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    await marketplace.abandon("w1", assignment.id);
    await grantPlumberCredential(repo, "w2");
    clock.advance(60_000);
    const reGrabbed = await marketplace.grab("w2", job.id);
    await marketplace.checkIn("w2", reGrabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w2", reGrabbed.id, {
      photos: [
        withCapture("after-photo-bytes-1"),
        withCapture("after-photo-bytes-2"),
      ],
      note: { text: "Done.", lang: "en" },
    });
    await marketplace.accept("r1", reGrabbed.id);

    // 验收只转走 Job 价格 10_000：Variation 的 2_500 已随放弃退给
    // Requester，SECURED 归零、没有多退少补。
    const entries = await marketplace.getLedger();
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
  });

  it("放弃回 open 的 Job 再被 Requester 取消：取消成功（SECURED 净额回到 Job 价格，不再被对账拦下），取消退款不含已退的 Variation", async () => {
    const { marketplace, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    await marketplace.abandon("w1", assignment.id);
    clock.advance(60_000);

    const cancelled = await marketplace.cancelJob("r1", job.id);

    expect(cancelled).toMatchObject({ status: "cancelled" });
    const entries = await marketplace.getLedger();
    // 取消退款按 SECURED / FEE 净额（10_000 / 500）：已退的 Variation
    // 2_500 / 125 不再出现（净额里已经扣掉，assertSecuredMatchesPrice
    // 放行），memo 是取消自己的两笔，不是 Abandonment 的。
    expect(
      entries.filter(
        (entry) =>
          entry.from === `SECURED:${job.id}` &&
          entry.to === "REQUESTER:r1" &&
          entry.memo === "Refund Secured Amount",
      ),
    ).toEqual([
      expect.objectContaining({ amount: 10_000, jobId: job.id }),
    ]);
    expect(
      entries.filter(
        (entry) =>
          entry.from === "FEE" &&
          entry.to === "REQUESTER:r1" &&
          entry.memo === "Refund Service Fee",
      ),
    ).toEqual([expect.objectContaining({ amount: 500, jobId: job.id })]);
    // 整单退干净：托管、Service Fee、Requester 余额归零。
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
    expect(after.get("PAYMENT_FEE") ?? 0).toBe(0);
  });

  it("放弃后退款派发把三条分录原路退回那笔 Variation 付款：parts 指向该付款、合计 = 三项之和，首付款不动", async () => {
    const { marketplace, repo, payments, clock, job, assignment } =
      await grabbedPlumbingAssignment({ zeroPaymentFee: false });
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    const [topUp] = (await topUpsOf(repo, job.id)).filter(
      (candidate) => candidate.kind === "variation",
    );
    assert(topUp !== undefined);
    await marketplace.abandon("w1", assignment.id);
    // Fake 的首付款与补付 PI 都要 succeed 过才能退（confirmTopUp 不查
    // 网关状态，上面已经落账）。
    for (const intent of payments.paymentIntents.filter(
      (item) => item.jobId === job.id,
    )) {
      await payments.succeed(intent.id);
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await refundDispatchRule({ repo, payments })(clock.now());

    const variationIntent = payments.paymentIntents.find(
      (item) => item.topUpId === topUp.id,
    );
    assert(variationIntent !== undefined);
    // 三条分录（2_500 / 125 / 101）合计 2_726 = 那笔 Variation 付款的
    // 实收：全部退回它，首付款一分不退。
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts).toHaveLength(3);
    expect(
      parts.map((part) => part.paymentIntentId),
    ).toEqual([variationIntent.id, variationIntent.id, variationIntent.id]);
    expect(parts.reduce((sum, part) => sum + part.amount, 0)).toBe(2_726);
    expect(await repo.listGatewayRefunds()).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("退款派发失败不影响放弃结果：分录与状态都留着，只打 refund dispatch failed，下一轮重派", async () => {
    const { marketplace, repo, payments, clock, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "Stairs involved", lang: "en" },
    });
    await marketplace.approveVariation("r1", assignment.id);
    await marketplace.abandon("w1", assignment.id);
    for (const intent of payments.paymentIntents.filter(
      (item) => item.jobId === job.id,
    )) {
      await payments.succeed(intent.id);
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(payments, "refund").mockRejectedValue(new Error("gateway down"));

    await refundDispatchRule({ repo, payments })(clock.now());

    // 放弃已落地：状态与分录都不回滚，派发失败只告警、下一轮重派。
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("refund dispatch failed"),
    );
    const pending = await repo.listPendingRefundEntries(
      50,
    );
    expect(pending.map((entry) => entry.memo)).toEqual(
      expect.arrayContaining([
        "Refund Variation (Abandonment)",
        "Refund Variation Service Fee (Abandonment)",
      ]),
    );
    // 网关恢复后下一次重试能退出去。可重试的网关失败按指数退避重试
    // （#3635）：首次失败后 10 秒才再调网关，到点之前整个 Job 不进待派发
    vi.restoreAllMocks();
    clock.advance(10_000);
    await refundDispatchRule({ repo, payments })(clock.now());
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.reduce((sum, part) => sum + part.amount, 0)).toBe(2_625);
  });

  // 通知（#1534 拆 6/9、#1825）：放弃落地后才发（上面的拒绝路径都在条
  // 件更新之前），不发短信，收件人走 recipientsFor（Organization 发给
  // 发布 Member，ADR 0007），写入失败不拖垮放弃（#536 的口径）。开始
  // 前发 assignmentAbandoned（Job 回 open），开始后发
  // assignmentAbandonedExpired（Job 转 expired、不重新开放）。
  it("开始前放弃成功给 Requester 发一条 assignmentAbandoned：事件带 jobId、assignmentId，不发短信（#1783）", async () => {
    const { marketplace, clock, notifier, sms, job, assignment } =
      await grabbedAssignment();
    clock.advance(60_000);
    // 夹具走到放弃为止没有别的短信，整表为空的断言才不是空过
    expect(sms.sent).toHaveLength(0);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // Grab 发过 jobGrabbed：按 kind 过滤出 assignmentAbandoned 再逐字段核对
    const abandonedNotices = notifier.items.filter(
      (n) => n.event.kind === "assignmentAbandoned",
    );
    expect(abandonedNotices).toHaveLength(1);
    expect(abandonedNotices[0]).toEqual({
      userId: "r1",
      event: {
        kind: "assignmentAbandoned",
        jobId: job.id,
        assignmentId: assignment.id,
      },
      id: expect.any(String),
      createdAt: expect.any(Date),
      readAt: null,
    });
    // 放弃之后仍一条短信都没有
    expect(sms.sent).toHaveLength(0);
  });

  it("Organization 名下 Job：开始前放弃只发给发布 Member 一条 assignmentAbandoned，管理员与 orgId 不收（#1783，ADR 0007）", async () => {
    const { marketplace, clock, notifier, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    const grabbed = await marketplace.grab("w1", job.id);
    // 拨到签到开放时刻：仍在 Time Window 开始前
    clock.set(checkInOpensAt(job.timeWindow));

    await marketplace.abandon("w1", grabbed.id);

    const abandonedNotices = notifier.items.filter(
      (n) => n.event.kind === "assignmentAbandoned",
    );
    expect(abandonedNotices).toHaveLength(1);
    expect(abandonedNotices[0]).toEqual({
      userId: "m1",
      event: {
        kind: "assignmentAbandoned",
        jobId: job.id,
        assignmentId: grabbed.id,
      },
      id: expect.any(String),
      createdAt: expect.any(Date),
      readAt: null,
    });
    // org / 管理员一个通知都没有：这里的空数组才不是定位不到时空过
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === org.id || n.userId === "creator" || n.userId === "admin2",
      ),
    ).toEqual([]);
  });

  it("Organization 名下 Job：开始后放弃只发给发布 Member 一条 assignmentAbandonedExpired，管理员与 orgId 不收（#1825，ADR 0007）", async () => {
    const { marketplace, clock, notifier, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    const grabbed = await marketplace.grab("w1", job.id);
    // 拨到 Time Window 开始时刻：进入「开始后放弃」
    clock.set(job.timeWindow.start);

    await marketplace.abandon("w1", grabbed.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const expiredNotices = notifier.items.filter(
      (n) => n.event.kind === "assignmentAbandonedExpired",
    );
    expect(expiredNotices).toHaveLength(1);
    expect(expiredNotices[0]).toEqual({
      userId: "m1",
      event: {
        kind: "assignmentAbandonedExpired",
        jobId: job.id,
        assignmentId: grabbed.id,
      },
      id: expect.any(String),
      createdAt: expect.any(Date),
      readAt: null,
    });
    // org / 管理员一个通知都没有：这里的空数组才不是定位不到时空过
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === org.id || n.userId === "creator" || n.userId === "admin2",
      ),
    ).toEqual([]);
  });

  it("通知写入失败不影响放弃：Job 照常回 open，错误只记一条日志且不带错误文本（#1783，#536）", async () => {
    const { marketplace, clock, job, assignment } = await grabbedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    clock.advance(60_000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 只记一条日志：kind、id 与错误名，不含错误文本
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe(
      `notification assignmentAbandoned ${assignment.id}: Error`,
    );
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  it("通知写入失败不影响放弃（开始后）：Job 照常转 expired，错误只记一条日志且不带错误文本（#1825，#536）", async () => {
    const { marketplace, clock, job, assignment } = await grabbedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    clock.set(job.timeWindow.start);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 只记一条日志：kind、id 与错误名，不含错误文本
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe(
      `notification assignmentAbandonedExpired ${assignment.id}: Error`,
    );
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  // #3890（同 #3874 的 Grab）：查通知收件人（recipientsFor）在放弃的
  // 条件更新提交之后，高并发下撞上连接池超时 / 锁超时时放弃已经落地。
  // 这一步同样兜住：放弃结果不变，只记一条日志（口径同 #536：只带
  // error.name）。不兜的话 Worker 看到的是放弃失败，而他其实已经没有
  // 这张单了。
  it("查通知收件人失败不影响放弃：Assignment 照常 withdrawn、Job 回 open，错误只记一条日志且不带错误文本（#3890）", async () => {
    const repo = new GetOrganizationFailsRepo();
    // 夹具里的 Grab 也会查收件人失败并记一条 jobGrabbed 日志（#3874）：
    // spy 要在夹具跑完之后再装，「恰好一条」才是这次放弃的日志。
    const { marketplace, clock, notifier, job, assignment } =
      await grabbedAssignment({ repo });
    clock.advance(60_000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await repo.getJob(job.id))?.status).toBe("open");
    // 库里的 Assignment 与返回的一致
    expect(await repo.getAssignment(assignment.id)).toEqual(abandoned);
    // 收件人没查到，没有通知可发
    expect(notifier.items).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志完整比对：kind + Assignment id + error.name，不带错误 message
    expect(error.mock.calls).toEqual([
      [`notification assignmentAbandoned ${assignment.id}: Error`],
    ]);
    error.mockRestore();
  });

  it("查通知收件人失败不影响放弃（开始后）：Assignment 照常 withdrawn、Job 转 expired，错误只记一条日志且不带错误文本（#3890）", async () => {
    const repo = new GetOrganizationFailsRepo();
    // 同上：spy 在夹具（含会记 jobGrabbed 日志的 Grab）跑完之后再装
    const { marketplace, clock, notifier, job, assignment } =
      await grabbedAssignment({ repo });
    clock.set(job.timeWindow.start);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await repo.getJob(job.id))?.status).toBe("expired");
    // 库里的 Assignment 与返回的一致
    expect(await repo.getAssignment(assignment.id)).toEqual(abandoned);
    // 收件人没查到，没有通知可发
    expect(notifier.items).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 开始后放弃的 kind 是 assignmentAbandonedExpired，不复用开始前的文案
    expect(error.mock.calls).toEqual([
      [
        `notification assignmentAbandonedExpired ${assignment.id}: Error`,
      ],
    ]);
    error.mockRestore();
  });

  it("放弃被拒（别的 Worker）不发通知（#1783）", async () => {
    const { marketplace, notifier, assignment } = await grabbedAssignment();
    const notificationsBefore = notifier.items.length;

    await expect(
      marketplace.abandon("w2", assignment.id),
    ).rejects.toThrow(/cannot be abandoned by worker w2/);

    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("放弃被拒（已放弃过再放弃）不发通知（#1783）", async () => {
    const { marketplace, clock, notifier, assignment } =
      await grabbedAssignment();
    clock.advance(60_000);
    await marketplace.abandon("w1", assignment.id);
    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandoned"),
    ).toHaveLength(1);

    await expect(
      marketplace.abandon("w1", assignment.id),
    ).rejects.toThrow(/cannot be abandoned/);

    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandoned"),
    ).toHaveLength(1);
  });

  it("开始前放弃时条件更新落空（并发里另一个请求抢先）不发 assignmentAbandoned（#1783）", async () => {
    const { marketplace, repo, notifier, assignment } =
      await grabbedAssignment();
    // 模拟另一个请求抢先改了状态：条件更新落空返回 undefined
    vi.spyOn(
      repo,
      "transitionAssignmentAndJobWithEntries",
    ).mockResolvedValueOnce(undefined);
    await expect(marketplace.abandon("w1", assignment.id)).rejects.toThrow(
      /no longer abandonable/,
    );
    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandoned"),
    ).toHaveLength(0);
    // 开始后的新 kind 同样只在条件更新成功后发
    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandonedExpired"),
    ).toHaveLength(0);
  });

  it("开始后放弃给 Requester 发一条 assignmentAbandonedExpired：事件带 jobId、assignmentId，没有 assignmentAbandoned，不发短信（#1825）", async () => {
    const { marketplace, clock, notifier, sms, job, assignment } =
      await grabbedPlumbingAssignment();
    clock.advance(24 * 3600_000);
    // 夹具走到放弃为止没有别的短信，整表为空的断言才不是空过
    expect(sms.sent).toHaveLength(0);

    const abandoned = await marketplace.abandon("w1", assignment.id);

    expect(abandoned.status).toBe("withdrawn");
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // Grab 发过 jobGrabbed：按 kind 过滤出 assignmentAbandonedExpired 再逐字段核对
    const expiredNotices = notifier.items.filter(
      (n) => n.event.kind === "assignmentAbandonedExpired",
    );
    expect(expiredNotices).toHaveLength(1);
    expect(expiredNotices[0]).toEqual({
      userId: "r1",
      event: {
        kind: "assignmentAbandonedExpired",
        jobId: job.id,
        assignmentId: assignment.id,
      },
      id: expect.any(String),
      createdAt: expect.any(Date),
      readAt: null,
    });
    // 不发开始前的文案：那张单已过期、不会重新开放，不适用「重新回到可抢」
    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandoned"),
    ).toEqual([]);
    // 放弃之后仍一条短信都没有
    expect(sms.sent).toHaveLength(0);
  });

  it("恰好在 start 那一刻放弃（>= 口径）发 assignmentAbandonedExpired 而不是 assignmentAbandoned（#1825）", async () => {
    const { marketplace, clock, notifier, job, assignment } =
      await grabbedAssignment();
    clock.set(job.timeWindow.start);

    await marketplace.abandon("w1", assignment.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const expiredNotices = notifier.items.filter(
      (n) => n.event.kind === "assignmentAbandonedExpired",
    );
    expect(expiredNotices).toHaveLength(1);
    expect(expiredNotices[0]?.event).toEqual({
      kind: "assignmentAbandonedExpired",
      jobId: job.id,
      assignmentId: assignment.id,
    });
    expect(
      notifier.items.filter((n) => n.event.kind === "assignmentAbandoned"),
    ).toEqual([]);
  });
});

/**
 * 败诉事件桩（#437 的 DisputeLossEvent 形状）：只给 w1，按条数在
 * NOW 生成；真流程（confirmVerdict 记败诉）的写法见 dispute.test.ts，
 * 读它的用例不必走真流程。get 兜成「查不到记录」。
 */
function lossEventsStub(count: number): MarketplaceDeps["disputes"] {
  return {
    get: async () => undefined,
    // 桩只管败诉事件（#897）；Rework 到期候选按空处理（#2396）
    listReworkExpiring: async () => [],
    lossEventsForWorker: async (workerId) =>
      workerId === "w1"
        ? Array.from({ length: count }, (_, i) => ({
            workerId,
            assignmentId: `disputed-${i}`,
            at: NOW,
          }))
        : [],
  };
}

/**
 * Recovery 事件桩（#1046 的 WarrantyRecoveryEvent 形状，#1047 计入
 * Reliability）：只给 w1，按传入的原因序列在 NOW 生成；真流程
 *（guarantee / completeRepair 落事件）的写法见 warranty-claim.test.ts，
 * 读它的用例不必走真流程。
 */
function recoveriesStub(
  causes: ReadonlyArray<"refused" | "timedOut">,
): MarketplaceDeps["recoveries"] {
  return {
    recoveryEventsForWorker: async (workerId) =>
      workerId === "w1"
        ? causes.map((cause, i) => ({
            workerId,
            claimId: `wc-${i}`,
            cause,
            // 两种 cause 都可能出自 guarantee 流程（#1046），桩统一用它。
            source: "guarantee" as const,
            at: NOW,
          }))
        : [],
  };
}

/** 三张不重叠的窗口（12-09/10/11 08:00–10:00Z）：同一 Worker 要同时
 * 持有多张单时用它——默认窗口都相同会撞 timeWindowOverlap。 */
const THREE_NON_OVERLAPPING_WINDOWS = [
  {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T10:00:00.000Z"),
  },
  {
    start: new Date("2026-12-10T08:00:00.000Z"),
    end: new Date("2026-12-10T10:00:00.000Z"),
  },
  {
    start: new Date("2026-12-11T08:00:00.000Z"),
    end: new Date("2026-12-11T10:00:00.000Z"),
  },
] as const;

/**
 * 把 grabbed 的单转成 No-show 行（withdrawn + noShowAt，#2548 的形状）：
 * 规则判定的真流程写法见 noShowJudgedPlumbingAssignment，Reliability
 * 只读行的形状，这里直接写库。
 */
async function seedNoShowRow(
  marketplace: Awaited<ReturnType<typeof setup>>["marketplace"],
  repo: InMemoryRepository,
  assignment: Assignment,
  noShowAt: Date,
): Promise<void> {
  const current = await marketplace.getAssignment(assignment.id);
  if (current === undefined) {
    throw new Error("前置 assignment 不存在");
  }
  await repo.transitionAssignment(
    { ...current, status: "withdrawn", noShowAt },
    preconditionOf("grabbed", current),
  );
}

/**
 * 在注入的 Dispute 存储上种一条 No-show 申诉并按给定结果落定（#2692）：
 * store.create 按 kind = noShow 直接种（openNoShowAppeal 的前置与两种
 * 裁定的门面在 dispute-contract.ts 的两个实现上都走全）。verdict 传
 * undefined 表示已开申诉未裁定。
 */
async function seedNoShowAppeal(
  store: InMemoryDisputeStore,
  assignment: Pick<Assignment, "id" | "jobId">,
  verdict: NoShowVerdictKind | undefined,
  at: Date,
): Promise<void> {
  await store.create({
    assignmentId: assignment.id,
    jobId: assignment.jobId,
    kind: "noShow",
    raisedBy: "w1",
    photoRefs: [],
  });
  if (verdict === undefined) return;
  const resolved = await store.resolveNoShowAppeal(assignment.id, {
    verdict,
    operatorId: "operator-1",
    at,
  });
  if (resolved === undefined) {
    throw new Error("前置：申诉未开出或已裁定");
  }
}

/** 暂停到期时刻：最近一次（NOW 判的）No-show 后满 7 天。 */
const SUSPENDED_UNTIL_AT_NOW = new Date(NOW.getTime() + 7 * 24 * 3600_000);

describe("getReliability（#897）", () => {
  it("无事件：100 分、无扣分记录、无 grabBlock；没注入 Dispute 存储时按「没有败诉事件」处理，不抛错", async () => {
    const { marketplace } = await setup();

    const assessment = await marketplace.getReliability("w1");

    expect(assessment).toEqual({
      score: 100,
      factors: [],
      grabBlock: undefined,
    });
  });

  it("开工后放弃 2 次：按对应 Job 的 timeWindow.start 分到 afterStart 档，各扣 30，分数 40、grabBlock reliabilityLow", async () => {
    const { marketplace, clock, assignment: first } = await grabbedAssignment();
    // 默认窗口 12-09 08:00Z 开始，clock 停在 NOW（开始前恰 24 小时）；
    // 推到开始后放弃第一次。
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    const firstAbandonedAt = clock.now();
    await marketplace.abandon("w1", first.id);
    // 第二张窗口更晚的 Job（发布时 start 不得在过去）：同样开始后放弃。
    const secondJob = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    const second = await marketplace.grab("w1", secondJob.id);
    clock.set(new Date("2026-12-10T09:00:00.000Z"));
    const secondAbandonedAt = clock.now();
    await marketplace.abandon("w1", second.id);

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(40);
    expect(assessment.grabBlock).toBe("reliabilityLow");
    expect(assessment.suspendedUntil).toBeUndefined();
    expect(assessment.factors).toEqual([
      {
        kind: "abandonment",
        severity: "afterStart",
        at: firstAbandonedAt,
        deduction: 30,
        assignmentId: first.id,
      },
      {
        kind: "abandonment",
        severity: "afterStart",
        at: secondAbandonedAt,
        deduction: 30,
        assignmentId: second.id,
      },
    ]);
  });

  it("7 天内放弃 3 次（开工前恰 24 小时，light）：暂停到最近一次后满 7 天，grabBlock suspended 优先于分数", async () => {
    const { marketplace, clock } = await setup();
    // 三张窗口相同（12-09 08:00Z 开始）的 Job，都在 NOW 放弃（开工前
    // 恰 24 小时 → light）：放弃后 Job 回 open、Assignment 转
    // withdrawn，再 Grab 下一张不与已放弃的记录重叠。
    const abandoned: { id: string; at: Date }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const job = await marketplace.publishJob(publishInput("r1"));
      const assignment = await marketplace.grab("w1", job.id);
      const at = clock.now();
      await marketplace.abandon("w1", assignment.id);
      abandoned.push({ id: assignment.id, at });
    }

    const assessment = await marketplace.getReliability("w1");

    // 3 × light(5)：分数 85 没到低分线，但 7 天内 3 次照样暂停
    expect(assessment.score).toBe(85);
    expect(assessment.grabBlock).toBe("suspended");
    expect(assessment.suspendedUntil).toEqual(
      new Date(NOW.getTime() + 7 * 24 * 3600_000),
    );
    expect(assessment.factors).toEqual(
      abandoned.map(({ id, at }) => ({
        kind: "abandonment",
        severity: "light",
        at,
        deduction: 5,
        assignmentId: id,
      })),
    );
  });

  it("Dispute 败诉计入：2 次降到 60 还不拦，3 次降到 40 拦 reliabilityLow", async () => {
    const two = await setup({ disputes: lossEventsStub(2) });
    const twoLosses = await two.marketplace.getReliability("w1");
    expect(twoLosses.score).toBe(60);
    expect(twoLosses.grabBlock).toBeUndefined();
    expect(twoLosses.factors).toHaveLength(2);

    const three = await setup({ disputes: lossEventsStub(3) });
    const threeLosses = await three.marketplace.getReliability("w1");
    expect(threeLosses.score).toBe(40);
    expect(threeLosses.grabBlock).toBe("reliabilityLow");
    expect(threeLosses.factors).toEqual([
      { kind: "disputeLoss", at: NOW, deduction: 20, assignmentId: "disputed-0" },
      { kind: "disputeLoss", at: NOW, deduction: 20, assignmentId: "disputed-1" },
      { kind: "disputeLoss", at: NOW, deduction: 20, assignmentId: "disputed-2" },
    ]);
  });

  it("两类事件合并：开工后放弃 1 次（-30）加败诉 1 次（-20）= 50 分，拦 reliabilityLow", async () => {
    const { marketplace, clock, assignment } = await grabbedAssignment({
      disputes: lossEventsStub(1),
    });
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await marketplace.abandon("w1", assignment.id);

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(50);
    expect(assessment.grabBlock).toBe("reliabilityLow");
    expect(assessment.factors.map((factor) => factor.kind)).toEqual([
      "abandonment",
      "disputeLoss",
    ]);
  });

  it("Recovery 计入（#1047）：refused 2 次（各 -20）+ timedOut 1 次（-10）= 50 分拦 reliabilityLow，扣分记录带 claimId、不计入暂停", async () => {
    const { marketplace } = await setup({
      recoveries: recoveriesStub(["refused", "refused", "timedOut"]),
    });

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(50);
    expect(assessment.grabBlock).toBe("reliabilityLow");
    expect(assessment.suspendedUntil).toBeUndefined();
    expect(assessment.factors).toEqual([
      { kind: "recovery", cause: "refused", at: NOW, deduction: 20, claimId: "wc-0" },
      { kind: "recovery", cause: "refused", at: NOW, deduction: 20, claimId: "wc-1" },
      { kind: "recovery", cause: "timedOut", at: NOW, deduction: 10, claimId: "wc-2" },
    ]);
    // 只算该 Worker 自己的事件：w2 没有记录，仍是满分。
    await expect(marketplace.getReliability("w2")).resolves.toMatchObject({
      score: 100,
      grabBlock: undefined,
    });
  });

  it("只算该 Worker 自己的记录：w2 开工后放弃、w1 败诉 1 次，各扣各的（w1 80 分只有败诉，w2 70 分只有放弃）", async () => {
    // 败诉桩只给 w1：查 w2 时必须按 w2 查败诉事件，不能串到 w1 的
    const ctx = await setup({ disputes: lossEventsStub(1) });
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const assignment = await ctx.marketplace.grab("w2", job.id);
    ctx.clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await ctx.marketplace.abandon("w2", assignment.id);

    await expect(ctx.marketplace.getReliability("w1")).resolves.toEqual({
      score: 80,
      factors: [
        {
          kind: "disputeLoss",
          at: NOW,
          deduction: 20,
          assignmentId: "disputed-0",
        },
      ],
      grabBlock: undefined,
    });
    const w2 = await ctx.marketplace.getReliability("w2");
    expect(w2).toMatchObject({ score: 70, grabBlock: undefined });
    expect(w2.factors.map((factor) => factor.kind)).toEqual(["abandonment"]);
  });

  it("免责退出（#402）不算 Abandonment：withdrawn 但没写 abandonedAt 的记录不计入", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("w1", assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    await marketplace.rejectVariation("r1", assignment.id);
    await marketplace.withdrawAfterRejectedVariation("w1", assignment.id);
    // 免责退出同是 withdrawn 但不写 abandonedAt（getAssignmentForJob 的
    // 用例同款场景）：按 status 筛会把它错算成 Abandonment。
    const withdrawn = await marketplace.getAssignment(assignment.id);
    expect(withdrawn).toMatchObject({ status: "withdrawn" });
    expect(withdrawn?.abandonedAt).toBeUndefined();

    await expect(marketplace.getReliability("w1")).resolves.toEqual({
      score: 100,
      factors: [],
      grabBlock: undefined,
    });
  });

  it("No-show 计入（#2548）：noShowAt 有值的 withdrawn 记录只算一条 noShow、不算 Abandonment，扣 RELIABILITY_CONFIG.deductions.noShow", async () => {
    const { marketplace, repo, clock, assignment } = await grabbedAssignment();
    // No-show 行由规则写入（no-show-rule：到点未 Check-in，status 转
    // withdrawn、写 noShowAt，与 abandonedAt 互斥）；测试直接用
    // transitionAssignment 造同一形状。
    const noShowAt = clock.now();
    const current = await marketplace.getAssignment(assignment.id);
    if (current === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    await repo.transitionAssignment(
      { ...current, status: "withdrawn", noShowAt },
      preconditionOf("grabbed", current),
    );

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(100 - RELIABILITY_CONFIG.deductions.noShow);
    // factors 恰好一条 noShow：不读 Job 分档、也不产生 abandonment 事件。
    expect(assessment.factors).toEqual([
      {
        kind: "noShow",
        at: noShowAt,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: assignment.id,
      },
    ]);
  });

  it("noShowAt 与 abandonedAt 同时有值：只算 No-show、不算 Abandonment（#2548）", async () => {
    const { marketplace, repo, clock, assignment } = await grabbedAssignment();
    const noShowAt = clock.now();
    const current = await marketplace.getAssignment(assignment.id);
    if (current === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    await repo.transitionAssignment(
      { ...current, status: "withdrawn", noShowAt, abandonedAt: noShowAt },
      preconditionOf("grabbed", current),
    );

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.factors).toHaveLength(1);
    expect(assessment.factors[0]).toMatchObject({
      kind: "noShow",
      assignmentId: assignment.id,
      at: noShowAt,
    });
  });

  it("误判成立（noShowOverturned）的 No-show 不再计入：分数与 factors 不含该次，7 天 3 次暂停随之解除（#2692）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    // 先连抢 3 张不重叠窗口的单（抢的时候还没有事件，不会被 Reliability
    // 拦），再同刻判 3 次 No-show：扣 40×3 并触发「7 天 3 次」暂停。
    const rows: Assignment[] = [];
    for (const timeWindow of THREE_NON_OVERLAPPING_WINDOWS) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow,
      });
      rows.push(await marketplace.grab("w1", job.id));
    }
    for (const row of rows) {
      await seedNoShowRow(marketplace, repo, row, NOW);
    }
    const before = await marketplace.getReliability("w1");
    expect(before.factors).toHaveLength(3);
    expect(before.score).toBe(0);
    expect(before.suspendedUntil).toEqual(SUSPENDED_UNTIL_AT_NOW);
    expect(before.grabBlock).toBe("suspended");

    // 裁定其一误判成立：该次从扣分与暂停计数里一起消失（同一份事件
    // 列表），剩余两次各扣 40、不足 3 次不再暂停。
    await seedNoShowAppeal(store, rows[0]!, "noShowOverturned", NOW);

    const after = await marketplace.getReliability("w1");
    expect(after.score).toBe(100 - RELIABILITY_CONFIG.deductions.noShow * 2);
    expect(after.factors).toEqual([
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: rows[1]!.id,
      },
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: rows[2]!.id,
      },
    ]);
    expect(after.suspendedUntil).toBeUndefined();
    // 暂停解除后只剩低分拦截（20 < 60），不再因暂停拦。
    expect(after.grabBlock).toBe("reliabilityLow");
    // #3299：按人读取（listAssignmentsForWorker）与整表预取再过滤
    // （getReliabilities 的 listAssignments 路径）在同一份数据上结果一致，
    // 含已撤销的 No-show。
    expect((await marketplace.getReliabilities(["w1"])).get("w1")).toEqual(after);
  });

  it("误判不成立（noShowUpheld）：扣分保留，factors 仍含该次（#2692）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: THREE_NON_OVERLAPPING_WINDOWS[0]!,
    });
    const row = await marketplace.grab("w1", job.id);
    await seedNoShowRow(marketplace, repo, row, NOW);
    await seedNoShowAppeal(store, row, "noShowUpheld", NOW);

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(100 - RELIABILITY_CONFIG.deductions.noShow);
    expect(assessment.factors).toEqual([
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: row.id,
      },
    ]);
  });

  it("已开申诉未裁定：扣分保留（#2692）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: THREE_NON_OVERLAPPING_WINDOWS[0]!,
    });
    const row = await marketplace.grab("w1", job.id);
    await seedNoShowRow(marketplace, repo, row, NOW);
    await seedNoShowAppeal(store, row, undefined, NOW);

    const assessment = await marketplace.getReliability("w1");

    expect(assessment.score).toBe(100 - RELIABILITY_CONFIG.deductions.noShow);
    expect(assessment.factors).toEqual([
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: row.id,
      },
    ]);
  });
});

describe("getReliabilities（#2818 Bonus 候选名单的批量读取）", () => {
  it("两个 Worker 的结果与逐个 getReliability 相同；listAssignmentsForWorkers 只调 1 次（#3544）", async () => {
    const { marketplace, repo, clock } = await setup();
    // w1 开工后放弃 2 次（各 30 分，剩 40 分），w2 放弃 1 次（剩 70 分）：
    // 批量的结果必须与逐个读完全一致（同一份预取列表）。
    const windows = [
      { start: "2026-12-09T09:00:00.000Z", publish: "2026-12-10T08:00:00.000Z", end: "2026-12-10T12:00:00.000Z" },
      { start: "2026-12-11T09:00:00.000Z", publish: "2026-12-12T08:00:00.000Z", end: "2026-12-12T12:00:00.000Z" },
    ];
    for (const window of windows) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow: {
          start: new Date(window.publish),
          end: new Date(window.end),
        },
      });
      const w1Assignment = await marketplace.grab("w1", job.id);
      clock.set(new Date(window.start));
      await marketplace.abandon("w1", w1Assignment.id);
    }
    const w2Job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-13T09:00:00.000Z"),
        end: new Date("2026-12-13T12:00:00.000Z"),
      },
    });
    const w2Assignment = await marketplace.grab("w2", w2Job.id);
    clock.set(new Date("2026-12-13T10:00:00.000Z"));
    await marketplace.abandon("w2", w2Assignment.id);

    const singleW1 = await marketplace.getReliability("w1");
    const singleW2 = await marketplace.getReliability("w2");

    let listCalls = 0;
    const originalListForWorkers = repo.listAssignmentsForWorkers.bind(repo);
    repo.listAssignmentsForWorkers = async (workerIds) => {
      listCalls += 1;
      return originalListForWorkers(workerIds);
    };

    const batch = await marketplace.getReliabilities(["w1", "w2"]);

    expect(listCalls).toBe(1);
    expect(batch.size).toBe(2);
    expect(batch.get("w1")).toEqual(singleW1);
    expect(batch.get("w2")).toEqual(singleW2);
  });

  it("重复 id 去重后仍只读一次，同一 id 一项（#3544）", async () => {
    const { marketplace, repo } = await setup();
    let listCalls = 0;
    const originalListForWorkers = repo.listAssignmentsForWorkers.bind(repo);
    repo.listAssignmentsForWorkers = async (workerIds) => {
      listCalls += 1;
      return originalListForWorkers(workerIds);
    };

    const batch = await marketplace.getReliabilities(["w1", "w1"]);

    expect(listCalls).toBe(1);
    expect(batch.size).toBe(1);
    expect(batch.get("w1")?.score).toBe(100);
  });

  it("空数组：空 Map，不读库（#3544）", async () => {
    const { marketplace, repo } = await setup();
    let listCalls = 0;
    let forWorkersCalls = 0;
    const originalListAssignments = repo.listAssignments.bind(repo);
    repo.listAssignments = async () => {
      listCalls += 1;
      return originalListAssignments();
    };
    const originalListForWorkers = repo.listAssignmentsForWorkers.bind(repo);
    repo.listAssignmentsForWorkers = async (workerIds) => {
      forWorkersCalls += 1;
      return originalListForWorkers(workerIds);
    };

    const batch = await marketplace.getReliabilities([]);

    expect(listCalls).toBe(0);
    expect(forWorkersCalls).toBe(0);
    expect(batch.size).toBe(0);
  });

  // #3544：getReliabilities 不再整表读取。换成计数仓库后，listAssignments
  // 的调用必须是 0 次、listAssignmentsForWorkers 每次调用恰好一次且参数
  // 是去重后的请求 workerIds——回归成整表读或按人逐个查时计数变红。
  it("不再整表读取：listAssignments 0 次、listAssignmentsForWorkers 一次且参数为请求的 workerIds；加 100 条别的工人的 Assignment 前后调用表一致（#3544）", async () => {
    const repo = new GetReliabilitiesCountingRepo();
    const { marketplace, clock } = await setup({ repo });
    // w1 开工后到点放弃 1 次（afterStart，扣 30），w2 无任何行：批量
    // 结果有内容可比对。别的工人的 100 张单在拨钟前发（发布要求窗口
    // 起点在未来），拨钟只为让放弃落在窗口开始后。
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-09T09:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    const w1Assignment = await marketplace.grab("w1", job.id);
    // 加 100 条别的工人的 Assignment（每个别的工人各抢一张单）：查询
    // 次数与参数必须一模一样——不随全表数据量增长（#1101）。
    for (let i = 0; i < 100; i += 1) {
      const otherJob = await marketplace.publishJob(publishInput("r1"));
      await marketplace.grab(`other-${i}`, otherJob.id);
    }
    clock.set(new Date("2026-12-09T09:30:00.000Z"));
    await marketplace.abandon("w1", w1Assignment.id);

    const read = async () => {
      repo.listAssignmentsCalls = 0;
      repo.listAssignmentsForWorkersArgs = [];
      const batch = await marketplace.getReliabilities(["w1", "w2"]);
      return {
        listAssignments: repo.listAssignmentsCalls,
        forWorkersArgs: repo.listAssignmentsForWorkersArgs,
        batch,
      };
    };

    const before = await read();
    expect(before.listAssignments).toBe(0);
    expect(before.forWorkersArgs).toEqual([["w1", "w2"]]);
    expect(before.batch.get("w1")?.score).toBe(
      100 - RELIABILITY_CONFIG.deductions.afterStart,
    );
    expect(before.batch.get("w2")?.score).toBe(100);

    const after = await read();
    expect(after.listAssignments).toBe(0);
    expect(after.forWorkersArgs).toEqual(before.forWorkersArgs);
    expect(after.batch).toEqual(before.batch);
  });

  // 语义等价（#3544）：改前的实现是整表读一条再按人过滤，改后是按工人
  // 批量读一条。放弃后重抢的历史里同一 Job 上旧行在前、新行在后，批量
  // 读的合并列表必须还按 workerId 过滤得干净——各工人的结果与逐个
  // getReliability（按人读，未改的路径）完全一致。
  it("放弃后重抢的历史下：各工人的结果与逐个 getReliability 相同（#3544）", async () => {
    const { marketplace, clock } = await setup();
    // w1 抢后在窗口开始前放弃（Job 回 open；开始后放弃 Job 会转
    // expired、没法重抢），w2 在同一 Job 上重抢：同一 Job 两个工人的
    // 行交错在同一份批量结果里。开始前放弃是 heavy 档（扣 15）。
    const job1 = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-09T09:00:00.000Z"),
        end: new Date("2026-12-09T12:00:00.000Z"),
      },
    });
    const w1First = await marketplace.grab("w1", job1.id);
    clock.set(new Date("2026-12-09T08:00:00.000Z"));
    await marketplace.abandon("w1", w1First.id);
    await marketplace.grab("w2", job1.id);
    // w1 在另一张单再放弃一次（开始后，afterStart 扣 30）：w1 的历史
    // 跨两个 Job、两种档位。
    const job2 = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-11T09:00:00.000Z"),
        end: new Date("2026-12-11T12:00:00.000Z"),
      },
    });
    const w1Second = await marketplace.grab("w1", job2.id);
    clock.set(new Date("2026-12-11T09:30:00.000Z"));
    await marketplace.abandon("w1", w1Second.id);

    const singleW1 = await marketplace.getReliability("w1");
    const singleW2 = await marketplace.getReliability("w2");

    const batch = await marketplace.getReliabilities(["w1", "w2"]);

    expect(batch.get("w1")).toEqual(singleW1);
    expect(batch.get("w2")).toEqual(singleW2);
    // 前置：历史确实被读到——w1 两次到点放弃都计为事件、w2 的重抢行
    // 不产生事件（不是两边都空过）。
    expect(batch.get("w1")?.factors).toHaveLength(2);
    expect(batch.get("w1")?.factors.every((f) => f.kind === "abandonment")).toBe(
      true,
    );
    expect(batch.get("w2")?.factors).toEqual([]);
    expect(batch.get("w2")?.score).toBe(100);
  });

  // 同上（#3544）：No-show 判定后 Job 重开、别的工人重抢——No-show 旧行
  // （withdrawn + noShowAt）与重抢新行在同一 Job 上共存，批量读不得把
  // 别的工人的 No-show 串进来。
  it("No-show 重开历史下：各工人的结果与逐个 getReliability 相同（#3544）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    const w1Row = await marketplace.grab("w1", job.id);
    await seedNoShowRow(marketplace, repo, w1Row, NOW);
    // No-show 的 Job 重开（规则同款：withdrawn + noShowAt 的行拨回 open）。
    const judged = await marketplace.getAssignment(w1Row.id);
    if (judged === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      judged,
      preconditionOf("withdrawn", judged),
      "open",
      [],
    );
    if (moved === undefined) {
      throw new Error("把 Job 拨回 open 的条件更新意外失败");
    }
    // w2 重抢同一 Job。
    await marketplace.grab("w2", job.id);

    const singleW1 = await marketplace.getReliability("w1");
    const singleW2 = await marketplace.getReliability("w2");

    const batch = await marketplace.getReliabilities(["w1", "w2"]);

    expect(batch.get("w1")).toEqual(singleW1);
    expect(batch.get("w2")).toEqual(singleW2);
    // 前置：w1 的 No-show 计一条 noShow 事件（扣 40）、w2 不串到它。
    expect(batch.get("w1")?.factors).toEqual([
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: w1Row.id,
      },
    ]);
    expect(batch.get("w2")?.score).toBe(100);
    expect(batch.get("w2")?.factors).toEqual([]);
  });

  // #3621（STR-031：奖金候选页并发 60 次 2 次 500）：逐人剩余的查询也
  // 批掉——放弃分档要的 Job 整批 getJobsByIds 一次读出（getJob 0 次，
  // 与放弃记录条数无关）、No-show 撤销集合对全部工人一次批量查（1 次）；
  // 剩下的逐人查询（Recovery 事件；Dispute 败诉只在 store 没有批量读法
  // 时才逐人查，见下面 #3861 的用例）分批并发、同时在跑的不超过 4
  // 个——否则并发请求会同时占满连接池（默认 max 10、取连接
  // 超时 5000ms）抛 DrizzleQueryError。去掉批量或分批、改成全量并发或
  // 串行，下面的计数与峰值断言都会变红。
  it("放弃分档的 Job 整批一次读出（getJob 0 次）、撤销集合一次批量查、逐人查询并发峰值 4；结果与逐个 getReliability 相同（#3621）", async () => {
    const repoCalls = countingProxy(new InMemoryRepository());
    // 峰值状态先记录逐人 getReliability 的对照读数，重置后再跑批量。
    const concurrency = { current: 0, peak: 0 };
    const disputesCalls = countingProxy(
      concurrencyTrackingProxy(
        {
          get: async () => undefined,
          listReworkExpiring: async () => [],
          lossEventsForWorker: async () => [],
          overturnedNoShowAssignmentIds: async () => new Set<string>(),
        },
        ["lossEventsForWorker", "overturnedNoShowAssignmentIds"],
        concurrency,
      ),
    );
    const recoveriesCalls = countingProxy(
      concurrencyTrackingProxy(
        { recoveryEventsForWorker: async () => [] },
        ["recoveryEventsForWorker"],
        concurrency,
      ),
    );
    const { marketplace, repo, clock } = await setup({
      repo: repoCalls.proxy,
      disputes: disputesCalls.proxy,
      recoveries: recoveriesCalls.proxy,
    });
    // 10 个工人：w1 两次放弃（两个 Job，afterStart 档）、w2 一次放弃、
    // w4 / w5 各一条 No-show 行、w3 与 w6-w10 无任何行。第一批 4 人
    // （w1-w4）里既有放弃记录也有 No-show 行。
    const abandonWindows = [
      "2026-12-09T09:00:00.000Z",
      "2026-12-11T09:00:00.000Z",
    ];
    for (const start of abandonWindows) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow: {
          start: new Date(start),
          end: new Date(new Date(start).getTime() + 3 * 3600_000),
        },
      });
      const w1Assignment = await marketplace.grab("w1", job.id);
      clock.set(new Date(new Date(start).getTime() + 30 * 60_000));
      await marketplace.abandon("w1", w1Assignment.id);
    }
    const w2Start = "2026-12-13T09:00:00.000Z";
    const w2Job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date(w2Start),
        end: new Date("2026-12-13T12:00:00.000Z"),
      },
    });
    const w2Assignment = await marketplace.grab("w2", w2Job.id);
    clock.set(new Date(new Date(w2Start).getTime() + 30 * 60_000));
    await marketplace.abandon("w2", w2Assignment.id);
    const noShowJobW4 = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-15T09:00:00.000Z"),
        end: new Date("2026-12-15T12:00:00.000Z"),
      },
    });
    const w4Row = await marketplace.grab("w4", noShowJobW4.id);
    await seedNoShowRow(marketplace, repo, w4Row, NOW);
    const noShowJobW5 = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-17T09:00:00.000Z"),
        end: new Date("2026-12-17T12:00:00.000Z"),
      },
    });
    const w5Row = await marketplace.grab("w5", noShowJobW5.id);
    await seedNoShowRow(marketplace, repo, w5Row, NOW);

    const ids = [
      "w1",
      "w2",
      "w3",
      "w4",
      "w5",
      "w6",
      "w7",
      "w8",
      "w9",
      "w10",
    ];
    const single = new Map(
      await Promise.all(
        ids.map(async (workerId) => {
          return [workerId, await marketplace.getReliability(workerId)] as const;
        }),
      ),
    );

    repoCalls.reset();
    disputesCalls.reset();
    recoveriesCalls.reset();
    concurrency.current = 0;
    concurrency.peak = 0;

    const batch = await marketplace.getReliabilities(ids);

    // 三类查询各恰好 1 次（或 0 次）：与放弃记录条数、工人数都无关。
    expect(repoCalls.calls.listAssignments).toBeUndefined();
    expect(repoCalls.calls.listAssignmentsForWorkers).toBe(1);
    expect(repoCalls.calls.getJob).toBeUndefined();
    expect(repoCalls.calls.getJobsByIds).toBe(1);
    expect(disputesCalls.calls.overturnedNoShowAssignmentIds).toBe(1);
    // 逐人查询同时在跑的不超过 4（分批并发）：峰值恰好 4 证明批内
    // 10 人仍并行，改成串行会掉回 1。
    expect(concurrency.peak).toBeLessThanOrEqual(4);
    expect(concurrency.peak).toBe(4);
    // 批量结果与逐个 getReliability 完全一致（含 No-show 与放弃档位）。
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(single.get(workerId));
    }
    // 前置：数据确实被读到——w1 两次放弃、w4 一条 No-show、w6 无事件。
    // 防止用例在两边都空过时假通过。
    expect(batch.get("w1")?.factors).toHaveLength(2);
    expect(batch.get("w4")?.factors).toEqual([
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: w4Row.id,
      },
    ]);
    expect(batch.get("w6")?.score).toBe(100);
    expect(batch.get("w6")?.factors).toEqual([]);
  });

  /**
   * 败诉事件（#3861，DisputeLossEvent 形状）：w1 两条、w2 一条，at 都是
   * NOW。批量路径与「退回逐人查询」的路径共用同一份，两条用例都断言
   * 结果与逐个 getReliability（单人路径照旧逐人读）完全一致。
   */
  const lossEventsByWorker = new Map<string, DisputeLossEvent[]>([
    [
      "w1",
      [
        { workerId: "w1", assignmentId: "loss-w1-0", at: NOW },
        { workerId: "w1", assignmentId: "loss-w1-1", at: NOW },
      ],
    ],
    ["w2", [{ workerId: "w2", assignmentId: "loss-w2-0", at: NOW }]],
  ]);
  const lossDeduction = RELIABILITY_CONFIG.deductions.disputeLoss;
  /** 对照读数：逐个 getReliability 的结果，按工人 id 索引。 */
  async function singlesOf(
    marketplace: Pick<Marketplace, "getReliability">,
    workerIds: readonly string[],
  ) {
    return new Map(
      await Promise.all(
        workerIds.map(
          async (workerId) =>
            [workerId, await marketplace.getReliability(workerId)] as const,
        ),
      ),
    );
  }

  // #3861（#3789 拆 2：奖金候选页 225 人约 225 条败诉事件查询、57 轮
  // 往返）：store 提供批量读法时整批只调一次 lossEventsForWorkers（入参
  // 是去重后的全部工人，不是每批一次）、逐人的 lossEventsForWorker 0 次；
  // 结果与逐个 getReliability 完全一致。改回逐人查、或每批各调一次批量
  // 读法，下面的计数断言都会变红。
  it("Dispute 败诉事件整批一次读出：lossEventsForWorkers 恰 1 次、lossEventsForWorker 0 次；结果与逐个 getReliability 相同（#3861）", async () => {
    /** 批量读法收到的入参：应恰好一次、等于去重后的全部工人。 */
    const batchArgs: string[][] = [];
    const disputesCalls = countingProxy({
      get: async () => undefined,
      listReworkExpiring: async () => [],
      lossEventsForWorker: async (workerId: string) =>
        lossEventsByWorker.get(workerId) ?? [],
      lossEventsForWorkers: async (workerIds: readonly string[]) => {
        batchArgs.push([...workerIds]);
        return new Map(
          [...lossEventsByWorker].filter(([workerId]) =>
            workerIds.includes(workerId),
          ),
        );
      },
    });
    const { marketplace } = await setup({ disputes: disputesCalls.proxy });
    // 10 个工人（三个批：4 + 4 + 2），w3 重复传一次：入参去重后仍是 10 个。
    const ids = [
      "w1",
      "w2",
      "w3",
      "w4",
      "w5",
      "w6",
      "w7",
      "w8",
      "w9",
      "w10",
      "w3",
    ];

    const single = await singlesOf(marketplace, ids);
    disputesCalls.reset();
    const batch = await marketplace.getReliabilities(ids);

    expect(batchArgs).toEqual([
      ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10"],
    ]);
    expect(disputesCalls.calls.lossEventsForWorkers).toBe(1);
    expect(disputesCalls.calls.lossEventsForWorker).toBeUndefined();
    // 批量结果与逐个 getReliability 完全一致
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(single.get(workerId));
    }
    // 前置：败诉事件确实被读到，两边不是都空过（w1 两条 60 分、w2 一条
    // 80 分、w3 满分）。
    expect(batch.get("w1")?.score).toBe(100 - lossDeduction * 2);
    expect(batch.get("w1")?.factors).toEqual([
      {
        kind: "disputeLoss",
        at: NOW,
        deduction: lossDeduction,
        assignmentId: "loss-w1-0",
      },
      {
        kind: "disputeLoss",
        at: NOW,
        deduction: lossDeduction,
        assignmentId: "loss-w1-1",
      },
    ]);
    expect(batch.get("w2")?.score).toBe(100 - lossDeduction);
    expect(batch.get("w2")?.factors).toHaveLength(1);
    expect(batch.get("w3")?.score).toBe(100);
    expect(batch.get("w3")?.factors).toEqual([]);
  });

  // #3861 验收标准 3：store 没有批量读法（旧桩只带 lossEventsForWorker）
  // 时退回逐人查询——每人恰 1 次 lossEventsForWorker，败诉事件照常计入
  // （不能因为「没有批量结果」就当成没有事件），结果与逐个 getReliability
  // 相同。
  it("store 不提供 lossEventsForWorkers 时退回逐人查询：每人恰 1 次 lossEventsForWorker，败诉事件照常计入，结果与逐个 getReliability 相同（#3861）", async () => {
    const disputesCalls = countingProxy({
      get: async () => undefined,
      listReworkExpiring: async () => [],
      lossEventsForWorker: async (workerId: string) =>
        lossEventsByWorker.get(workerId) ?? [],
    });
    const { marketplace } = await setup({ disputes: disputesCalls.proxy });
    const ids = ["w1", "w2", "w3", "w4", "w5"];

    const single = await singlesOf(marketplace, ids);
    disputesCalls.reset();
    const batch = await marketplace.getReliabilities(ids);

    expect(disputesCalls.calls.lossEventsForWorker).toBe(ids.length);
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(single.get(workerId));
    }
    // 前置：退回逐人查询时败诉事件仍被读到
    expect(batch.get("w1")?.factors).toHaveLength(2);
    expect(batch.get("w2")?.score).toBe(100 - lossDeduction);
  });

  // #3861 验收标准 3：没有注入 Dispute 存储（ctx.disputes 是缺省兜底，
  // 只有逐人读法）时同样退回逐人查询，不抛错——批量读法必须按可选
  // 调用。
  it("ctx.disputes 缺省时批量读取不抛错：结果与逐个 getReliability 相同（#3861）", async () => {
    const { marketplace, clock } = await setup();
    // w1 开工后放弃一次：两边都要读到这条放弃记录。
    const start = new Date("2026-12-10T08:00:00.000Z");
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date("2026-12-10T12:00:00.000Z") },
    });
    const assignment = await marketplace.grab("w1", job.id);
    clock.set(start);
    await marketplace.abandon("w1", assignment.id);
    const ids = ["w1", "w2", "w3"];

    const batch = await marketplace.getReliabilities(ids);
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(
        await marketplace.getReliability(workerId),
      );
    }
    expect(batch.get("w1")?.factors).toHaveLength(1);
    expect(batch.get("w2")?.factors).toEqual([]);
  });

  /**
   * Recovery 事件（#3862，WarrantyRecoveryEvent 形状）：w1 两条（拒绝
   * 返修、返修超时各一）、w2 一条，at 都是 NOW。批量路径与「退回逐人
   * 查询」的路径共用同一份，两条用例都断言结果与逐个 getReliability
   * （单人路径照旧逐人读）完全一致。
   */
  const recoveryEventsByWorker = new Map<string, WarrantyRecoveryEvent[]>([
    [
      "w1",
      [
        {
          workerId: "w1",
          claimId: "recovery-w1-0",
          cause: "refused",
          source: "guarantee",
          at: NOW,
        },
        {
          workerId: "w1",
          claimId: "recovery-w1-1",
          cause: "timedOut",
          source: "reassignedRepair",
          at: NOW,
        },
      ],
    ],
    [
      "w2",
      [
        {
          workerId: "w2",
          claimId: "recovery-w2-0",
          cause: "timedOut",
          source: "guarantee",
          at: NOW,
        },
      ],
    ],
  ]);
  const refusedDeduction = RELIABILITY_CONFIG.deductions.recoveryRefused;
  const timedOutDeduction = RELIABILITY_CONFIG.deductions.recoveryTimedOut;

  // #3862（#3789 拆 3：奖金候选页 225 人约 225 条 Recovery 事件查询、
  // 57 轮往返）：store 提供批量读法时整批只调一次 recoveryEventsForWorkers
  // （入参是去重后的全部工人，不是每批一次）、逐人的
  // recoveryEventsForWorker 0 次；结果与逐个 getReliability 完全一致。
  // Dispute 败诉也给批量读法（#3861）：两类事件都预取后逐人计算不再有
  // 任何查库，分批并发随之消失——下面逐人读法逐个数都是 0。改回逐人
  // 查、或每批各调一次批量读法，计数断言都会变红。
  it("Recovery 事件整批一次读出：recoveryEventsForWorkers 恰 1 次、recoveryEventsForWorker 0 次，逐人查询归零；结果与逐个 getReliability 相同（#3862）", async () => {
    const repoCalls = countingProxy(new InMemoryRepository());
    /** 批量读法收到的入参：应恰好一次、等于去重后的全部工人。 */
    const recoveryBatchArgs: string[][] = [];
    const recoveriesCalls = countingProxy({
      recoveryEventsForWorker: async (workerId: string) =>
        recoveryEventsByWorker.get(workerId) ?? [],
      recoveryEventsForWorkers: async (workerIds: readonly string[]) => {
        recoveryBatchArgs.push([...workerIds]);
        return new Map(
          [...recoveryEventsByWorker].filter(([workerId]) =>
            workerIds.includes(workerId),
          ),
        );
      },
    });
    const disputesCalls = countingProxy({
      get: async () => undefined,
      listReworkExpiring: async () => [],
      lossEventsForWorker: async (workerId: string) =>
        lossEventsByWorker.get(workerId) ?? [],
      lossEventsForWorkers: async () => new Map(lossEventsByWorker),
    });
    const { marketplace } = await setup({
      repo: repoCalls.proxy,
      disputes: disputesCalls.proxy,
      recoveries: recoveriesCalls.proxy,
    });
    // 10 个工人（三个批：4 + 4 + 2），w3 重复传一次：入参去重后仍是 10 个。
    const ids = [
      "w1",
      "w2",
      "w3",
      "w4",
      "w5",
      "w6",
      "w7",
      "w8",
      "w9",
      "w10",
      "w3",
    ];

    const single = await singlesOf(marketplace, ids);
    repoCalls.reset();
    disputesCalls.reset();
    recoveriesCalls.reset();
    const batch = await marketplace.getReliabilities(ids);

    expect(recoveryBatchArgs).toEqual([
      ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10"],
    ]);
    // 批量读法各恰 1 次，与工人数、批数无关
    expect(recoveriesCalls.calls.recoveryEventsForWorkers).toBe(1);
    expect(disputesCalls.calls.lossEventsForWorkers).toBe(1);
    expect(repoCalls.calls.listAssignmentsForWorkers).toBe(1);
    // 逐人读法逐个数都是 0：两类事件都预取后不再有要分批并发的查询
    expect(recoveriesCalls.calls.recoveryEventsForWorker).toBeUndefined();
    expect(disputesCalls.calls.lossEventsForWorker).toBeUndefined();
    expect(repoCalls.calls.listAssignmentsForWorker).toBeUndefined();
    expect(repoCalls.calls.getJob).toBeUndefined();
    // 批量结果与逐个 getReliability 完全一致
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(single.get(workerId));
    }
    // 前置：Recovery 事件确实被读到，两边不是都空过——w1 两条败诉加
    // 两条 Recovery（拒绝返修 20、返修超时 10），w2 一条败诉加一条返修
    // 超时，w3 满分。去掉预取里的 Recovery 事件，这几项分数都会变。
    expect(batch.get("w1")?.score).toBe(
      100 - lossDeduction * 2 - refusedDeduction - timedOutDeduction,
    );
    expect(batch.get("w1")?.factors).toEqual([
      {
        kind: "disputeLoss",
        at: NOW,
        deduction: lossDeduction,
        assignmentId: "loss-w1-0",
      },
      {
        kind: "disputeLoss",
        at: NOW,
        deduction: lossDeduction,
        assignmentId: "loss-w1-1",
      },
      {
        kind: "recovery",
        cause: "refused",
        at: NOW,
        deduction: refusedDeduction,
        claimId: "recovery-w1-0",
      },
      {
        kind: "recovery",
        cause: "timedOut",
        at: NOW,
        deduction: timedOutDeduction,
        claimId: "recovery-w1-1",
      },
    ]);
    expect(batch.get("w2")?.score).toBe(
      100 - lossDeduction - timedOutDeduction,
    );
    expect(batch.get("w2")?.factors).toHaveLength(2);
    expect(batch.get("w3")?.score).toBe(100);
    expect(batch.get("w3")?.factors).toEqual([]);
  });

  // #3862 验收标准 3：store 没有批量读法（旧桩只带
  // recoveryEventsForWorker）时退回逐人查询——每人恰 1 次
  // recoveryEventsForWorker，Recovery 事件照常计入（不能因为「没有批量
  // 结果」就当成没有事件），结果与逐个 getReliability 相同。
  it("store 不提供 recoveryEventsForWorkers 时退回逐人查询：每人恰 1 次 recoveryEventsForWorker，Recovery 事件照常计入，结果与逐个 getReliability 相同（#3862 验收标准 3）", async () => {
    const recoveriesCalls = countingProxy({
      recoveryEventsForWorker: async (workerId: string) =>
        recoveryEventsByWorker.get(workerId) ?? [],
    });
    const { marketplace } = await setup({ recoveries: recoveriesCalls.proxy });
    const ids = ["w1", "w2", "w3", "w4", "w5"];

    const single = await singlesOf(marketplace, ids);
    recoveriesCalls.reset();
    const batch = await marketplace.getReliabilities(ids);

    expect(recoveriesCalls.calls.recoveryEventsForWorker).toBe(ids.length);
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(single.get(workerId));
    }
    // 前置：退回逐人查询时 Recovery 事件仍被读到
    expect(batch.get("w1")?.factors).toHaveLength(2);
    expect(batch.get("w2")?.score).toBe(100 - timedOutDeduction);
  });

  // #3862 验收标准 3：没有注入 Recovery 存储（ctx.recoveries 是缺省兜底，
  // 只有逐人读法）时同样退回逐人查询，不抛错——批量读法必须按可选
  // 调用。
  it("ctx.recoveries 缺省时批量读取不抛错：结果与逐个 getReliability 相同（#3862 验收标准 3）", async () => {
    const { marketplace, clock } = await setup();
    // w1 开工后放弃一次：两边都要读到这条放弃记录。
    const start = new Date("2026-12-10T08:00:00.000Z");
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date("2026-12-10T12:00:00.000Z") },
    });
    const assignment = await marketplace.grab("w1", job.id);
    clock.set(start);
    await marketplace.abandon("w1", assignment.id);
    const ids = ["w1", "w2", "w3"];

    const batch = await marketplace.getReliabilities(ids);
    for (const workerId of ids) {
      expect(batch.get(workerId)).toEqual(
        await marketplace.getReliability(workerId),
      );
    }
    expect(batch.get("w1")?.factors).toHaveLength(1);
    expect(batch.get("w2")?.factors).toEqual([]);
  });
});

describe("reliabilityDetailFor（#2820）", () => {
  it("放弃 + No-show + 一条撤销的 No-show：assessment 与 getReliability 同口径（撤销的不进 factors），overturnedNoShows 恰好带出撤销的那条", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    // reliabilityDetailFor 先过 requireBanTarget（照 workerBanHistory），
    // 得先有 Worker 账号；下面的 grab/abandon 用同一个 id。
    await repo.createUser({ id: "w1", phone: "+64219600101", role: "worker" });
    // 先连抢 3 张不重叠窗口的单（抢的时候还没有事件，不会被 Reliability
    // 拦），再同刻造一次放弃（开工前恰 24 小时 → light）、一次 No-show、
    // 一次撤销的 No-show：分数 100 − 5 − 40 = 55。
    const rows: Assignment[] = [];
    for (const timeWindow of THREE_NON_OVERLAPPING_WINDOWS) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow,
      });
      rows.push(await marketplace.grab("w1", job.id));
    }
    await marketplace.abandon("w1", rows[0]!.id);
    await seedNoShowRow(marketplace, repo, rows[1]!, NOW);
    await seedNoShowRow(marketplace, repo, rows[2]!, NOW);
    await seedNoShowAppeal(store, rows[2]!, "noShowOverturned", NOW);

    const detail = await marketplace.reliabilityDetailFor("w1");
    const viaGetReliability = await marketplace.getReliability("w1");

    // 同一份事件列表、同一个现算：两个入口的结果完全一致。
    expect(detail.assessment).toEqual(viaGetReliability);
    expect(detail.assessment.score).toBe(
      100 -
        RELIABILITY_CONFIG.deductions.light -
        RELIABILITY_CONFIG.deductions.noShow,
    );
    expect(detail.assessment.grabBlock).toBe("reliabilityLow");
    expect(detail.assessment.factors).toEqual([
      {
        kind: "abandonment",
        severity: "light",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.light,
        assignmentId: rows[0]!.id,
      },
      {
        kind: "noShow",
        at: NOW,
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: rows[1]!.id,
      },
    ]);
    // 撤销的那条不进 factors（读取层跳过，#2692 口径），单独从
    // overturnedNoShows 带出，页面靠它显示「已撤销，已还分」。
    expect(detail.overturnedNoShows).toEqual([
      { assignmentId: rows[2]!.id, noShowAt: NOW },
    ]);
  });

  it("overturnedNoShows 只带 90 天窗口内的撤销 No-show：91 天前撤销的那条不出现（与 factors 同一窗口）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    await repo.createUser({ id: "w1", phone: "+64219600101", role: "worker" });
    const rows: Assignment[] = [];
    for (const timeWindow of THREE_NON_OVERLAPPING_WINDOWS.slice(0, 2)) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow,
      });
      rows.push(await marketplace.grab("w1", job.id));
    }
    const DAY_MS = 24 * 60 * 60 * 1000;
    const outside = new Date(
      NOW.getTime() - (RELIABILITY_CONFIG.lookbackDays + 1) * DAY_MS,
    );
    const inside = new Date(NOW.getTime() - 10 * DAY_MS);
    await seedNoShowRow(marketplace, repo, rows[0]!, outside);
    await seedNoShowAppeal(store, rows[0]!, "noShowOverturned", NOW);
    await seedNoShowRow(marketplace, repo, rows[1]!, inside);
    await seedNoShowAppeal(store, rows[1]!, "noShowOverturned", NOW);

    const detail = await marketplace.reliabilityDetailFor("w1");

    expect(detail.overturnedNoShows).toEqual([
      { assignmentId: rows[1]!.id, noShowAt: inside },
    ]);
    // getReliability 行为不变：撤销的都不进 factors。
    expect(detail.assessment).toEqual(await marketplace.getReliability("w1"));
  });

  it("查库次数与 getReliability 相同：都是一次 listAssignmentsForWorker（#3299，不整表读取），不随事件条数增长", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    await repo.createUser({ id: "w1", phone: "+64219600101", role: "worker" });
    let listCalls = 0;
    let fullListCalls = 0;
    const originalListAssignmentsForWorker =
      repo.listAssignmentsForWorker.bind(repo);
    repo.listAssignmentsForWorker = async (workerId) => {
      listCalls += 1;
      return originalListAssignmentsForWorker(workerId);
    };
    const originalListAssignments = repo.listAssignments.bind(repo);
    repo.listAssignments = async () => {
      fullListCalls += 1;
      return originalListAssignments();
    };

    await marketplace.reliabilityDetailFor("w1");

    expect(listCalls).toBe(1);
    // #3299：整表 listAssignments 不再出现在这条读路径上。
    expect(fullListCalls).toBe(0);
  });

  it("目标校验照 workerBanHistory：形状非法 / 不存在 / 不是 Worker 都报 invalid_worker", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    await repo.createUser({
      id: "requester-2820",
      phone: "+64219600102",
      role: "requester",
    });
    await expect(
      marketplace.reliabilityDetailFor("worker-404"),
    ).rejects.toMatchObject({ name: "WorkerBanError", code: "invalid_worker" });
    await expect(
      marketplace.reliabilityDetailFor("requester-2820"),
    ).rejects.toMatchObject({ name: "WorkerBanError", code: "invalid_worker" });
    await expect(
      marketplace.reliabilityDetailFor("../etc/passwd"),
    ).rejects.toMatchObject({ name: "WorkerBanError", code: "invalid_worker" });
  });
});

describe("grab 按 Reliability 拦截（#898）", () => {
  it("暂停期内 Grab 被拒（suspended）：7 天内同刻放弃 3 次 → 85 分但仍暂停，Job 仍 open、无新 Assignment；推过暂停期后又能抢", async () => {
    const { marketplace, repo, clock } = await setup();
    // 三张默认窗口（12-09 08:00Z 开始）的 Job 都在 NOW 放弃（开工前恰
    // 24 小时 → light）。必须同一时刻放弃：分散放弃时最早一次滑出 7 天
    // 窗口会提前解除暂停。放弃后 Job 回 open，再 Grab 下一张不与已放弃
    // 的记录重叠。
    for (let i = 0; i < 3; i += 1) {
      const job = await marketplace.publishJob(publishInput("r1"));
      const assignment = await marketplace.grab("w1", job.id);
      await marketplace.abandon("w1", assignment.id);
    }
    // 被抢的目标单事先发好，时间窗晚于暂停到期（NOW + 7 天 = 12-15
    // 08:00Z）：advance 之后 publishJob 不接受过去的开工时间。
    const target = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-16T08:00:00.000Z"),
        end: new Date("2026-12-16T12:00:00.000Z"),
      },
    });

    const rejection = await marketplace.grab("w1", target.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("suspended");
    }
    // 拒绝不留副作用：Job 仍 open，目标单没有 Assignment（库里只有三条
    // 被放弃的记录）。
    expect((await marketplace.getJob(target.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === target.id),
    ).toHaveLength(0);

    // 暂停到最近一次放弃后满 7 天：推过 12-15 08:00Z 后 Grab 成功
    //（3 × light = 85 分仍高于低分线，只挡暂停）。
    clock.advance(7 * 24 * 3600_000 + 60_000);
    expect((await marketplace.grab("w1", target.id)).status).toBe("grabbed");
  });

  it("分数低于 minScoreToGrab 被拒（reliabilityLow）：开工后放弃 2 次降到 40 分，Job 仍 open、无新 Assignment", async () => {
    const { marketplace, repo, clock } = await setup();
    // 第一张默认窗口（12-09 08:00Z）：推到开始后放弃（afterStart −30）。
    const first = await marketplace.publishJob(publishInput("r1"));
    const firstAssignment = await marketplace.grab("w1", first.id);
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await marketplace.abandon("w1", firstAssignment.id);
    // 第二张窗口 12-10：同样开始后放弃（afterStart −30 → 40 分，两次
    // 不足 3 次不触发暂停）。
    const second = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    const secondAssignment = await marketplace.grab("w1", second.id);
    clock.set(new Date("2026-12-10T09:00:00.000Z"));
    await marketplace.abandon("w1", secondAssignment.id);
    const target = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-11T08:00:00.000Z"),
        end: new Date("2026-12-11T12:00:00.000Z"),
      },
    });

    const rejection = await marketplace.grab("w1", target.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("reliabilityLow");
    }
    expect((await marketplace.getJob(target.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === target.id),
    ).toHaveLength(0);
  });

  it("Dispute 败诉 3 次降到 40 分：Grab 抛 reliabilityLow（Abandonment 记录之外的第二条路径）", async () => {
    const { marketplace, repo, notifier } = await setup({
      disputes: lossEventsStub(3),
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    notifier.items.length = 0;

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("reliabilityLow");
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toHaveLength(0);
    // 被拒不发通知（同 credentialMissing，#898 验收补）。
    expect(notifier.items).toEqual([]);
  });

  it("Recovery 扣分也拦 Grab（#1047）：refused 2 次 + timedOut 1 次 = 50 分 → reliabilityLow，Job 仍 open、无 Assignment、不发通知", async () => {
    const { marketplace, repo, notifier } = await setup({
      recoveries: recoveriesStub(["refused", "refused", "timedOut"]),
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    notifier.items.length = 0;

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("reliabilityLow");
    }
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === job.id),
    ).toHaveLength(0);
    expect(notifier.items).toEqual([]);
  });

  it("有未结 Recovery 欠款（RECOVERY:w1 有余额）但 Reliability 不低：Grab 照常成功（欠款本身不限 Grab，#1047）", async () => {
    const { marketplace, repo } = await setup({
      recoveries: recoveriesStub(["refused"]),
    });
    // 欠款账（#1046 的 guarantee 流程会写的形状）：RECOVERY:w1 →
    // GUARANTEE。此时尚未结清，RECOVERY:w1 余额为负（欠着平台）。
    await repo.appendLedgerEntry({
      at: NOW,
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 10_000,
      memo: "Recovery for warranty claim (test fixture)",
    });
    const entries = await repo.listLedgerEntries();
    expect(balances(entries).get("RECOVERY:w1")).toBeLessThan(0);

    // Reliability 只扣一次（-20，90 分）：欠款不拦 Grab。
    const job = await marketplace.publishJob(publishInput("r1"));
    const assignment = await marketplace.grab("w1", job.id);
    expect(assignment.status).toBe("grabbed");
    expect(assignment.workerId).toBe("w1");
  });

  it("Job 已被别人抢走时不查 Reliability：低分 Worker 照旧得到「已被抢走」，不是 grabRejected（#898 验收补）", async () => {
    const { marketplace } = await setup({ disputes: lossEventsStub(3) });
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.grab("w2", job.id);

    const rejection = await marketplace.grab("w1", job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(false);
    expect(String(rejection)).toMatch(/no longer open/);
  });

  it("撤销误判成立的 No-show 后不再以 suspended 拦截：拒绝码变 reliabilityLow（分数 20 的低分路径），撤销到分数回 60 后 Grab 放行（#2692）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    // 先连抢 3 张不重叠窗口的单（抢的时候还没有事件），再同刻判 3 次
    // No-show：触发「7 天 3 次」暂停。
    const rows: Assignment[] = [];
    for (const timeWindow of THREE_NON_OVERLAPPING_WINDOWS) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow,
      });
      rows.push(await marketplace.grab("w1", job.id));
    }
    for (const row of rows) {
      await seedNoShowRow(marketplace, repo, row, NOW);
    }
    // 目标单窗口放在三张之外（12-12）：暂停解除后 Grab 不撞重叠。
    const target = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-12T08:00:00.000Z"),
        end: new Date("2026-12-12T10:00:00.000Z"),
      },
    });

    // 暂停期内：grab 与 grabBlockersFor 都报 suspended。
    const suspendedRejection = await marketplace.grab("w1", target.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(suspendedRejection)).toBe(true);
    if (isGrabRejectedError(suspendedRejection)) {
      expect(suspendedRejection.code).toBe("suspended");
    }
    expect(await marketplace.grabBlockersFor("w1", target.id)).toEqual({
      codes: ["suspended"],
    });
    // 拒绝不留副作用：Job 仍 open、无新 Assignment。
    expect((await marketplace.getJob(target.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === target.id),
    ).toHaveLength(0);

    // 撤销其一（误判成立）：暂停解除——不再报 suspended（分数 20 仍走
    // reliabilityLow，那是低分路径，不再因这次暂停拦）。
    await seedNoShowAppeal(store, rows[0]!, "noShowOverturned", NOW);
    expect(await marketplace.grabBlockersFor("w1", target.id)).toEqual({
      codes: ["reliabilityLow"],
    });

    // 撤销第二条：分数回 60（≥ 60 不算低分）、事件只剩 1 次（< 3 不
    // 暂停）→ Grab 放行。
    await seedNoShowAppeal(store, rows[1]!, "noShowOverturned", NOW);
    expect((await marketplace.grab("w1", target.id)).status).toBe("grabbed");
  });

  it("裁定不成立（noShowUpheld）：3 次 No-show 的暂停与计数保留，Grab 仍被拒（#2692）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, repo } = await setup({ disputes: store });
    const rows: Assignment[] = [];
    for (const timeWindow of THREE_NON_OVERLAPPING_WINDOWS) {
      const job = await marketplace.publishJob({
        ...publishInput("r1"),
        timeWindow,
      });
      rows.push(await marketplace.grab("w1", job.id));
    }
    for (const row of rows) {
      await seedNoShowRow(marketplace, repo, row, NOW);
    }
    const target = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-12T08:00:00.000Z"),
        end: new Date("2026-12-12T10:00:00.000Z"),
      },
    });
    // 裁定其一不成立：计数保留，仍 3 次触发暂停。
    await seedNoShowAppeal(store, rows[0]!, "noShowUpheld", NOW);
    const assessment = await marketplace.getReliability("w1");
    expect(assessment.factors).toHaveLength(3);
    expect(assessment.suspendedUntil).toEqual(SUSPENDED_UNTIL_AT_NOW);

    const rejection = await marketplace.grab("w1", target.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("suspended");
    }
    expect(await marketplace.grabBlockersFor("w1", target.id)).toEqual({
      codes: ["suspended"],
    });
    // 拒绝不留副作用：Job 仍 open、无新 Assignment。
    expect((await marketplace.getJob(target.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === target.id),
    ).toHaveLength(0);
  });
});

// #747 / #1960：被 Ban 的 Worker 手动 Grab 被拒（原因码 banned）。
// 生效与否用 activeBanFor 按读取时刻的 clock.now() 判断：到期即失效，
// 不需要定时任务。原因排序（Ban 排在首位）与「已有 Assignment 照常」
// 由 #1971 在本 describe 补齐。
describe("grab 按 Ban 拦截（#1960）", () => {
  // banWorker 对不存在的用户抛错（#1937），Ban 用例必须先 createUser。
  // 每个 it 都有独立的 setup()，固定手机号不会跨用例撞唯一约束。
  const createBannedWorker = async (
    repo: Awaited<ReturnType<typeof setup>>["repo"],
    overrides?: Partial<Parameters<InMemoryRepository["banWorker"]>[0]>,
  ) => {
    const worker = await repo.createUser({
      phone: "+64219600001",
      role: "worker",
    });
    await repo.banWorker({
      workerId: worker.id,
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: NOW,
      ...overrides,
    });
    return worker.id;
  };

  it("被 Ban 的 Worker 手动 Grab 被拒（banned）：Job 仍 open、无新 Assignment；没被 Ban 的对照 Worker 照常抢到", async () => {
    const { marketplace, repo } = await setup();
    const bannedWorkerId = await createBannedWorker(repo);
    const job = await marketplace.publishJob(publishInput("r1"));

    const rejection = await marketplace.grab(bannedWorkerId, job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("banned");
    }
    // 拒绝不留副作用：Job 仍 open、没有新 Assignment。
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toHaveLength(0);

    // 对照：没被 Ban 的 Worker 对同一张单照常抢到。
    await expect(marketplace.grab("w1", job.id)).resolves.toMatchObject({
      jobId: job.id,
      workerId: "w1",
      status: "grabbed",
    });
  });

  it("Ban 带到期日：到期前被拒，拨过到期时刻后照常抢到（到期按读取时刻判断）", async () => {
    const { marketplace, repo, clock } = await setup();
    const bannedWorkerId = await createBannedWorker(repo, {
      expiresAt: new Date("2026-12-09T00:00:00.000Z"),
    });
    const job = await marketplace.publishJob(publishInput("r1"));

    const rejection = await marketplace.grab(bannedWorkerId, job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("banned");
    }

    // 到期（2026-12-09T00:00Z，NOW + 16 小时）之后同一 Worker 照常抢到：
    // 不需要定时任务，读取时刻一到自动失效。
    clock.advance(16 * 3_600_000 + 60_000);
    await expect(marketplace.grab(bannedWorkerId, job.id)).resolves.toMatchObject(
      { status: "grabbed" },
    );
  });

  it("grabBlockersFor：被 Ban 的 Worker codes 是 [banned]；不存在的用户 id 不报错、按没有 Ban 处理", async () => {
    const { marketplace, repo } = await setup();
    const bannedWorkerId = await createBannedWorker(repo);
    const job = await marketplace.publishJob(publishInput("r1"));

    await expect(
      marketplace.grabBlockersFor(bannedWorkerId, job.id),
    ).resolves.toEqual({ codes: ["banned"] });
    // "w1" 这类测试里的非真实用户：activeBanFor 不抛错、返回未 Ban。
    await expect(marketplace.grabBlockersFor("w1", job.id)).resolves.toEqual({
      codes: [],
    });
  });

  // #1971（#1493 决定 4）：Ban 只拦新 Grab，不溯及已有 Assignment——
  // Grab 之后再下 Ban，签到与提交完工照常走完。
  it("Ban 之前 Grab 的 Assignment：Ban 之后照常签到、提交完工", async () => {
    const { marketplace, repo, clock } = await setup();
    const worker = await repo.createUser({
      phone: "+64219600002",
      role: "worker",
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    const assignment = await marketplace.grab(worker.id, job.id);

    // Grab 之后再下 Ban（不设到期）：已有 Assignment 不受影响。
    await repo.banWorker({
      workerId: worker.id,
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: clock.now(),
    });

    // 签到时间规则（#1541）：拨到开放时刻再签到（写法照 #479 的用例）。
    clock.set(checkInOpensAt(job.timeWindow));
    const checkedIn = await marketplace.checkIn(worker.id, assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    const completed = await marketplace.submitCompletionEvidence(
      worker.id,
      assignment.id,
      {
        photos: [
          withCapture("after-photo-bytes-1"),
          withCapture("after-photo-bytes-2"),
        ],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );
    expect(completed.status).toBe("evidenceSubmitted");
  });

  // #1971（AC：Ban 和暂停期同时成立时报 banned）：暂停照 #898 的口径
  // 造（7 天内放弃 3 次，light 档），再下 Ban 让两种原因同时成立。
  // marketplace.grab 的快速拒绝先查 Ban（占单原子段的判定顺序不动），
  // 事先评估的 codes 按 GRAB_BLOCKER_PRIORITY 排——banned 在 suspended
  // 之前。
  it("Ban 与暂停期同时成立：grab 报 banned，grabBlockersFor 的 codes 是 [banned, suspended]，不发 jobGrabbed 通知", async () => {
    const { marketplace, repo, clock, notifier } = await setup();
    const worker = await repo.createUser({
      phone: "+64219600003",
      role: "worker",
    });
    // 7 天内放弃 3 次（开工前恰 24 小时，light）：触发 Reliability 暂停。
    for (let i = 0; i < 3; i += 1) {
      const suspensionJob = await marketplace.publishJob(publishInput("r1"));
      const suspensionAssignment = await marketplace.grab(
        worker.id,
        suspensionJob.id,
      );
      await marketplace.abandon(worker.id, suspensionAssignment.id);
    }
    // 暂停成立后再下 Ban：两种原因同时存在。
    await repo.banWorker({
      workerId: worker.id,
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: clock.now(),
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    notifier.items.length = 0;

    const rejection = await marketplace.grab(worker.id, job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("banned");
    }
    await expect(
      marketplace.grabBlockersFor(worker.id, job.id),
    ).resolves.toEqual({ codes: ["banned", "suspended"] });
    // 被拒不发 jobGrabbed。
    expect(
      notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
    ).toEqual([]);
    // 拒绝不留副作用：Job 仍 open、没有新 Assignment。
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === job.id),
    ).toHaveLength(0);
  });
});

// #746：事先评估 Worker 现在不能 Grab 的全部原因（不含 openPhase——
// 它在命令层判，#1049；不含 priceChanged——它是提交时的比价，#961）。
// 各项与 grab 的判定同口径；展示优先级的取舍在 grab-eligibility.ts 的
// primaryGrabBlocker（有独立测试），这里只保证把原因收集全。
describe("grabBlockersFor：事先评估不能 Grab 的原因（#746）", () => {
  // 按小时偏移取时间段（validTimeWindow 的 start 是当天 08:00Z），与
  // 「listOpenJobs / grab」describe 里的 windowAt 同款（那里是 describe
  // 内函数，这里不能复用）。
  function windowAt(startHour: number, endHour: number) {
    const at = (hour: number) =>
      new Date(new Date("2026-12-09T08:00:00.000Z").getTime() + hour * 3_600_000);
    return { start: at(startHour - 8), end: at(endHour - 8) };
  }

  // #482：改过 tier_rules 的用例都要恢复默认（tier_rules 是配置数据，
  // fake 的 reset 不清）。
  function withNewcomerLimit(limit: number) {
    return DEFAULT_TIER_RULES.map((rule) =>
      rule.tier === "newcomer"
        ? { ...rule, maxConcurrentAssignments: limit }
        : rule,
    );
  }

  // #3062：造「判过 No-show 的 Job 重新放出」（造数照 #2659 describe 的
  // 夹具）：发布 plumbing → Grab → 拨到 No-show 截止后跑 noShowRule
  // 判定 → 条件更新把 Job 拨回 open；No-show 行原样保留（withdrawn +
  // noShowAt）。
  async function noShowJudgedReopenedJob() {
    const { marketplace, repo, clock } = await setup();
    await grantPlumberCredential(repo);
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const assignment = await marketplace.grab("w1", job.id);
    clock.set(new Date("2026-12-09T09:00:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeDefined();
    const moved = await repo.transitionAssignmentAndJobWithEntries(
      judged!,
      preconditionOf("withdrawn", judged!),
      "open",
      [],
    );
    if (moved === undefined) {
      throw new Error("把 Job 拨回 open 的条件更新意外失败");
    }
    return { marketplace, repo, job, assignment };
  }

  // #3299：Grab 热路径不再整表读取。换成计数仓库后，三个入口对
  // listAssignments 的调用都必须是 0 次——回归成整表读时计数变红。
  it("Grab 热路径不再整表读取：grab、grabBlockersFor、getAssignmentForJob 都不调 listAssignments（#3299）", async () => {
    const repo = new ListAssignmentsCountingRepo();
    const { marketplace } = await setup({ repo });
    const job1 = await marketplace.publishJob(publishInput("r1"));
    repo.listAssignmentsCalls = 0;

    // grab 的 No-show / Reliability 前置检查：按工人读，不整表。
    await marketplace.grab("w1", job1.id);
    expect(repo.listAssignmentsCalls).toBe(0);

    // grabBlockersOf：w1 已有一条进行中，评估 job2 的 blockers 仍只
    // 按工人读。
    const job2 = await marketplace.publishJob(publishInput("r1"));
    repo.listAssignmentsCalls = 0;
    await marketplace.grabBlockersFor("w1", job2.id);
    expect(repo.listAssignmentsCalls).toBe(0);

    // grab 的前置检查在有历史行的 Job 上同样按工人读：w2 没有任何行，
    // 抢 job2 成功，检查路径不整表读。
    repo.listAssignmentsCalls = 0;
    await marketplace.grab("w2", job2.id);
    expect(repo.listAssignmentsCalls).toBe(0);

    // getAssignmentForJob：按 Job 读，不整表；行为仍是取在用的那条。
    repo.listAssignmentsCalls = 0;
    await expect(marketplace.getAssignmentForJob(job1.id)).resolves.toMatchObject({
      workerId: "w1",
    });
    expect(repo.listAssignmentsCalls).toBe(0);
  });

  it("缺 Credential：codes 含 credentialMissing，missing 带缺的类型 id（顺序与 Job 一致）", async () => {
    const { marketplace, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      requiredCredentials: ["electrician", "plumber"],
    });

    const blockers = await marketplace.grabBlockersFor("w1", job.id);

    expect(blockers.codes).toEqual(["credentialMissing"]);
    expect(blockers.missing).toEqual(["electrician", "plumber"]);
    // 只读评估：Job 状态不变，也没有任何写入。
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("Reliability 低分（lossEventsStub 3 次）：codes 是 [reliabilityLow]（#898 同款数据）", async () => {
    const { marketplace } = await setup({ disputes: lossEventsStub(3) });
    const job = await marketplace.publishJob(publishInput("r1"));

    const blockers = await marketplace.grabBlockersFor("w1", job.id);

    expect(blockers.codes).toEqual(["reliabilityLow"]);
    expect(blockers.missing).toBeUndefined();
  });

  it("暂停期内（7 天内放弃 3 次）：codes 是 [suspended]", async () => {
    const { marketplace, clock } = await setup();
    for (let i = 0; i < 3; i += 1) {
      const job = await marketplace.publishJob(publishInput("r1"));
      const assignment = await marketplace.grab("w1", job.id);
      await marketplace.abandon("w1", assignment.id);
    }
    const target = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: {
        start: new Date("2026-12-16T08:00:00.000Z"),
        end: new Date("2026-12-16T12:00:00.000Z"),
      },
    });

    const blockers = await marketplace.grabBlockersFor("w1", target.id);

    expect(blockers.codes).toEqual(["suspended"]);
    // 拨过暂停期后不再拦（与 grab 同口径，读取时自动生效）。
    clock.advance(7 * 24 * 3600_000 + 60_000);
    await expect(marketplace.grabBlockersFor("w1", target.id)).resolves.toEqual(
      { codes: [] },
    );
  });

  it("达到并发上限：codes 含 concurrencyLimit（newcomer 上限改 1，第二张不重叠）", async () => {
    const { marketplace, repo } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 10),
    });
    await marketplace.grab("w1", first.id);
    try {
      await repo.saveTierRules(withNewcomerLimit(1));
      const second = await marketplace.publishJob({
        ...publishInput("r2"),
        timeWindow: windowAt(10, 12),
      });

      const blockers = await marketplace.grabBlockersFor("w1", second.id);

      expect(blockers.codes).toEqual(["concurrencyLimit"]);
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("时间窗与进行中 Assignment 重叠：codes 是 [timeWindowOverlap]", async () => {
    const { marketplace } = await setup();
    const first = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: windowAt(8, 12),
    });
    await marketplace.grab("w1", first.id);
    const second = await marketplace.publishJob({
      ...publishInput("r2"),
      timeWindow: windowAt(10, 14),
    });

    const blockers = await marketplace.grabBlockersFor("w1", second.id);

    expect(blockers.codes).toEqual(["timeWindowOverlap"]);
    // 别的 Worker 时间窗重叠不算：该 Worker 自己没有进行中单。
    await expect(marketplace.grabBlockersFor("w2", second.id)).resolves.toEqual(
      { codes: [] },
    );
  });

  it("本 Job 判过 No-show 的原 Worker 打开重新放出的单（#3062）：codes 是 [noShowOnThisJob]", async () => {
    const { marketplace, repo, job, assignment } =
      await noShowJudgedReopenedJob();

    const blockers = await marketplace.grabBlockersFor("w1", job.id);

    expect(blockers.codes).toEqual(["noShowOnThisJob"]);
    expect(blockers.missing).toBeUndefined();
    // 只读评估：Job 仍 open，只有原来的 No-show 行、一字不改（没有新
    // 写入）。
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === job.id),
    ).toHaveLength(1);
    expect(await marketplace.getAssignment(assignment.id)).toMatchObject({
      status: "withdrawn",
    });
  });

  it("别的 Worker 打开同一张重新放出的单：不命中 noShowOnThisJob，codes 是空数组（#3062）", async () => {
    const { marketplace, repo, job } = await noShowJudgedReopenedJob();
    // plumbing 要求 plumber：给 w2 造一张有效的，排除 credentialMissing。
    await grantPlumberCredential(repo, "w2");

    await expect(marketplace.grabBlockersFor("w2", job.id)).resolves.toEqual({
      codes: [],
    });
  });

  it("多个原因同时成立：codes 全部列出（先后顺序即优先级表），missing 只跟 credentialMissing", async () => {
    const { marketplace } = await setup({ disputes: lossEventsStub(3) });
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      requiredCredentials: ["electrician"],
    });

    const blockers = await marketplace.grabBlockersFor("w1", job.id);

    expect(blockers.codes).toEqual(["credentialMissing", "reliabilityLow"]);
    expect(blockers.missing).toEqual(["electrician"]);
  });

  it("Job 已不是 open：返回空数组（grab 照旧交给 claimJob 报「已被抢走」，谈不上事先原因）", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.grab("w2", job.id);

    await expect(marketplace.grabBlockersFor("w1", job.id)).resolves.toEqual({
      codes: [],
    });
  });

  it("没有原因的 Worker：codes 是空数组、不带 missing 键", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    await expect(marketplace.grabBlockersFor("w1", job.id)).resolves.toEqual({
      codes: [],
    });
  });
});

/**
 * 喂未校验的新价格（#390 恶意输入）：经 newPrice: unknown 的超类型
 * 视图调用（Marketplace 可赋给它，安全的视图转换），值在类型上不再
 * 受限，测 Core 的运行时校验本身。
 */
function changeJobPriceUntrusted(
  marketplace: Marketplace,
  requesterId: string,
  jobId: string,
  newPrice: unknown,
): Promise<ChangeJobPriceResult> {
  const untrusted = marketplace as {
    changeJobPrice(
      requesterId: string,
      jobId: string,
      newPrice: unknown,
    ): Promise<ChangeJobPriceResult>;
  };
  return untrusted.changeJobPrice(requesterId, jobId, newPrice);
}

/**
 * 默认 setup 包了 withInstantPayment（#2041）：加价立即到账生效、返回
 * changed；拿到别的结果说明包装没生效，直接让用例失败。
 */
function changedJob(result: ChangeJobPriceResult): Job {
  if (result.kind !== "changed") {
    throw new Error(`expected changed, got ${result.kind}`);
  }
  return result.job;
}

/** 加价建的 Top-up 收款意图（#2041：加价走 Top-up 的 PI，不再扣款）。 */
function topUpIntents(payments: FakePaymentGateway) {
  return payments.paymentIntents
    .filter((intent) => intent.topUpId !== undefined)
    .map((intent) => ({
      jobId: intent.jobId,
      topUpId: intent.topUpId,
      amount: intent.amount,
    }));
}

/** 这张 Job 的全部 Top-up（按创建顺序）。 */
async function topUpsOf(repo: InMemoryRepository, jobId: string) {
  return (await repo.getTopUpsByJobIds([jobId])).get(jobId) ?? [];
}

describe("changeJobPrice：Grab 前改价（#390）", () => {
  it("加价：记 pending 的 Price Change Top-up（价差与 Service Fee 差额分开存）、建 PI 并落库，Job 价格、账本、阶段都不变，不扣款，旧价仍可 Grab（#2041）", async () => {
    const { marketplace, payments, clock, repo } = await setup({
      instantPayment: false,
    });
    // general-repair 跟随全局（生效费率 5% + $0，10000 的 Service Fee =
    // 500），不要求证照，w1 能直接 Grab
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "general-repair",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const job = await marketplace.getJob(awaiting.id);
    assert(job !== undefined && job.status === "open");
    const ledgerBefore = await marketplace.getLedger();
    expect(ledgerBefore).toHaveLength(2);
    const phaseBefore = await repo.getJobOpenPhase(job.id);

    clock.advance(60_000);
    const result = await marketplace.changeJobPrice("r1", job.id, 20_000);

    // 20000 的 Service Fee = 1000：价差 10000、Fee 差额 500 分开记
    assert(result.kind === "topUpPending");
    expect(result.topUp).toMatchObject({
      jobId: job.id,
      kind: "price_change",
      newPrice: 20_000,
      amount: 10_000,
      fee: 500,
      status: "pending",
    });
    const intent = payments.paymentIntents.find(
      (i) => i.topUpId === result.topUp.id,
    );
    assert(intent !== undefined);
    expect(intent).toMatchObject({ jobId: job.id, amount: 10_500 });
    expect(result.topUp.paymentIntentId).toBe(intent.id);
    expect(result.clientSecret).toBe(intent.clientSecret);
    // PI id 立刻落库
    expect((await repo.getTopUp(result.topUp.id))?.paymentIntentId).toBe(
      intent.id,
    );
    expect(await topUpsOf(repo, job.id)).toHaveLength(1);
    // 不再离线扣款
    // Job 价格、状态、账本、开放阶段都不变
    expect(await marketplace.getJob(job.id)).toEqual(job);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(await repo.getJobOpenPhase(job.id)).toEqual(phaseBefore);

    // 按旧价可 Grab
    const assignment = await marketplace.grab("w1", job.id);
    expect(assignment.jobId).toBe(job.id);
    const grabbed = await marketplace.getJob(job.id);
    expect(grabbed?.status).toBe("grabbed");
    expect(grabbed?.price).toBe(10_000);
  });

  it("加价（默认 setup 包 withInstantPayment）：Top-up 立即到账，返回 changed，追加两笔进账分录，Job 价格更新", async () => {
    const { marketplace, payments, clock, repo } = await setup();
    // plumbing 跟随全局（生效费率 5% + $0）：10000 的 Service Fee = 500
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const result = await marketplace.changeJobPrice("r1", job.id, 20_000);

    // 20000 的 Service Fee = 1000，差额 500；Top-up 的 PI = 价差 10000 + 500
    const [topUp] = await topUpsOf(repo, job.id);
    assert(topUp !== undefined);
    expect(topUp).toMatchObject({ status: "applied", amount: 10_000, fee: 500 });
    expect(topUpIntents(payments)).toEqual([
      { jobId: job.id, topUpId: topUp.id, amount: 10_500 },
    ]);
    expect(result).toEqual({ kind: "changed", job: { ...job, price: 20_000 } });
    expect((await marketplace.getJob(job.id))?.price).toBe(20_000);

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: "REQUESTER:r1",
      to: `SECURED:${job.id}`,
      amount: 10_000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: "REQUESTER:r1",
      to: "FEE",
      amount: 500,
      jobId: job.id,
      memo: "Service Fee",
    });

    // 托管与 Service Fee 账户余额与最终价一致
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(20_000);
    expect(after.get("FEE")).toBe(1_000);
    // 零费率（本文件的默认夹具）：加价 Top-up 不记 PAYMENT_FEE 分录。
    expect(
      entries.filter((e) => e.from === "PAYMENT_FEE" || e.to === "PAYMENT_FEE"),
    ).toEqual([]);
  });

  /** 以 270/30 的初始费率发布一张已付款的 120 元 open 单（plumbing
   * 跟随全局 5% + 0：fee 600、paymentFee 370、首次付款 PI 12970）。 */
  async function publishPaid120Job(
    marketplace: Awaited<ReturnType<typeof setup>>["marketplace"],
  ) {
    const job = await marketplace.publishJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 12_000,
      categoryId: "plumbing",
      timeWindow: validTimeWindow(),
    });
    return job;
  }

  it("加价收支付手续费（初始 270/30）：pending Top-up 三项分开存并落库、PI 三项合计，Job 价格、账本、阶段都不变（#2964）", async () => {
    const { marketplace, payments, clock, repo } = await setup({
      instantPayment: false,
      zeroPaymentFee: false,
    });
    // instantPayment 关掉时发布只建 pendingPayment，手动确认到账。
    const awaiting = await publishPaid120Job(marketplace);
    await marketplace.confirmJobPayment(awaiting.id);
    const job = await marketplace.getJob(awaiting.id);
    assert(job !== undefined && job.status === "open");
    const ledgerBefore = await marketplace.getLedger();
    expect(ledgerBefore.map((e) => e.to)).toEqual([
      `SECURED:${job.id}`,
      "FEE",
      "PAYMENT_FEE",
    ]);

    clock.advance(60_000);
    const result = await marketplace.changeJobPrice("r1", job.id, 15_000);

    // Top-up 三项分开存：价差 3000、Fee 差额 150；paymentFee =
    // (3000 + 150) × 2.7% = 85.05 → 85 + 30 = 115。
    assert(result.kind === "topUpPending");
    expect(result.topUp).toMatchObject({
      jobId: job.id,
      kind: "price_change",
      newPrice: 15_000,
      amount: 3_000,
      fee: 150,
      paymentFee: 115,
      status: "pending",
    });
    // PI 一笔收三项合计 3265，PI id 立刻落库。
    const intent = payments.paymentIntents.find(
      (i) => i.topUpId === result.topUp.id,
    );
    assert(intent !== undefined);
    expect(intent).toMatchObject({ jobId: job.id, amount: 3_265 });
    expect(result.topUp.paymentIntentId).toBe(intent.id);
    expect(result.clientSecret).toBe(intent.clientSecret);
    expect((await repo.getTopUp(result.topUp.id))?.paymentIntentId).toBe(
      intent.id,
    );
    // 到账前：Job 价格、账本不变，不扣款。
    expect(await marketplace.getJob(job.id)).toEqual(job);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("加价 Top-up 到账：账本在 Service Fee 之后多一笔 to PAYMENT_FEE、memo Payment Fee、金额 115 的分录（#2964）", async () => {
    const { marketplace, payments, clock, repo } = await setup({
      zeroPaymentFee: false,
    });
    // 120 元的单先按 270/30 付款（账本三笔），再加价到 150。
    const job = await publishPaid120Job(marketplace);

    clock.advance(60_000);
    const result = await marketplace.changeJobPrice("r1", job.id, 15_000);
    expect(result.kind).toBe("changed");

    const [topUp] = await topUpsOf(repo, job.id);
    assert(topUp !== undefined);
    expect(topUp).toMatchObject({
      status: "applied",
      amount: 3_000,
      fee: 150,
      paymentFee: 115,
    });
    expect(topUpIntents(payments)).toEqual([
      { jobId: job.id, topUpId: topUp.id, amount: 3_265 },
    ]);

    // 加价的三笔排在发布的三笔之后，顺序与首次付款一致：Secured、
    // Service Fee、Payment Fee。
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(6);
    expect(
      entries.slice(3).map((e) => [e.from, e.to, e.amount, e.memo]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${job.id}`, 3_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 150, "Service Fee"],
      ["REQUESTER:r1", "PAYMENT_FEE", 115, "Payment Fee"],
    ]);
    expect(
      entries.slice(3).every((e) => e.at.getTime() === NOW.getTime() + 60_000),
    ).toBe(true);

    // 托管、Service Fee、支付手续费账户余额与账目一致。
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(15_000);
    expect(after.get("FEE")).toBe(750);
    expect(after.get("PAYMENT_FEE")).toBe(370 + 115);
  });

  it("降价不退支付手续费（初始 270/30）：只退 Secured Amount 与 Service Fee 的差额，账本没有动 PAYMENT_FEE 的分录（#2964，ADR 0033 §6）", async () => {
    const { marketplace, payments, clock } = await setup({
      zeroPaymentFee: false,
    });
    const job = await publishPaid120Job(marketplace);

    clock.advance(60_000);
    const changed = changedJob(
      await marketplace.changeJobPrice("r1", job.id, 10_000),
    );
    expect(changed.price).toBe(10_000);

    // 只退两笔：价差 2000 与 Service Fee 差额 100；发布时收的 370
    // 支付手续费不退。
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(5);
    expect(
      entries.slice(3).map((e) => [e.from, e.to, e.amount, e.memo]),
    ).toEqual([
      [`SECURED:${job.id}`, "REQUESTER:r1", 2_000, "Refund Secured Amount"],
      ["FEE", "REQUESTER:r1", 100, "Refund Service Fee"],
    ]);
    expect(
      entries.slice(3).filter((e) => e.from === "PAYMENT_FEE" || e.to === "PAYMENT_FEE"),
    ).toEqual([]);
    // 降价不调网关。
    expect(topUpIntents(payments)).toEqual([]);
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(10_000);
    expect(after.get("FEE")).toBe(500);
    expect(after.get("PAYMENT_FEE")).toBe(370);
  });

  it("降价：不调网关，追加两笔退给 Requester 的反向分录", async () => {
    const { marketplace, payments, clock } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    clock.advance(60_000);
    const result = await marketplace.changeJobPrice("r1", job.id, 6_000);

    // 降价退款在 #24 前只记账、不调网关；发布也只创建 PaymentIntent
    //（金额 10000 + 500）全程没有扣款，也不建 Top-up
    expect(topUpIntents(payments)).toEqual([]);
    expect(result).toEqual({ kind: "changed", job: { ...job, price: 6_000 } });

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 4_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: new Date(NOW.getTime() + 60_000),
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 200,
      jobId: job.id,
      memo: "Refund Service Fee",
    });

    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(6_000);
    expect(after.get("FEE")).toBe(300);
  });

  it("连续两次改价：差额都按账本已收净额算，最终 FEE 净额 = serviceFeeFor(最终价)", async () => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    await marketplace.changeJobPrice("r1", job.id, 15_000);
    await marketplace.changeJobPrice("r1", job.id, 12_000);

    // 只有加价那次建 Top-up 的 PI：15000 的 Fee = 750、差额 250，
    // 金额 5000 + 250；第二次降价不调网关，全程没有扣款
    expect(topUpIntents(payments).map((i) => i.amount)).toEqual([5_250]);

    const after = balances(await marketplace.getLedger());
    expect(after.get(`SECURED:${job.id}`)).toBe(12_000);
    // 快照存的是发单时刻生效的全局费率（5% + $0，#2940），不是
    // DEFAULT_SERVICE_FEE_RATE（5% + $0.30 的初始 Category 费率）
    expect(after.get("FEE")).toBe(serviceFeeFor(12_000, DEFAULT_FEE_RATES.serviceFee));
  });

  it("Fee 差额为 0 的新价（零费率）：只追加 Secured Amount 一笔", async () => {
    const { marketplace, payments } = await setup();
    // 零费率 Category：Fee 恒为 0，改价只有价差那一笔
    const job = await marketplace.publishJob(publishInput("r1"));

    await marketplace.changeJobPrice("r1", job.id, 12_000);

    // 零费率：Top-up 的 PI 只有价差 2000（Fee 差额 0），不扣款
    expect(topUpIntents(payments).map((i) => i.amount)).toEqual([2_000]);
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(2);
    // 零费率首发不写 Service Fee 分录（FEE-009），改价 Fee 差额 0 也不写
    expect(
      entries.filter((e) => e.memo === "Service Fee").map((e) => e.amount),
    ).toEqual([]);
    expect(entries[1]).toMatchObject({
      from: "REQUESTER:r1",
      to: `SECURED:${job.id}`,
      amount: 2_000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(12_000);
  });

  it("已 Grab 的 Job 改价被拒：价格不变、账本不动", async () => {
    const ctx = await grabbedAssignment();
    const { marketplace, payments, job } = ctx;

    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000),
    ).rejects.toThrow(/cannot be changed/);

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(1);
    // 发布只创建 PaymentIntent 不扣款，改价也没有扣款
  });

  it("已取消的 Job 改价被拒：不重复记账", async () => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.cancelJob("r1", job.id);

    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000),
    ).rejects.toThrow(/cannot be changed/);

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(await marketplace.getLedger()).toHaveLength(2);
    // 发布只创建 PaymentIntent 不扣款，改价也没有扣款
  });

  it("新价等于旧价被拒：不产生任何分录", async () => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    await expect(
      marketplace.changeJobPrice("r1", job.id, 10_000),
    ).rejects.toThrow(/already priced at/);

    expect(await marketplace.getLedger()).toHaveLength(1);
    // 发布只创建 PaymentIntent 不扣款，改价也没有扣款
  });

  it("没有 Category 快照的旧 Job 改价被拒（费率无从取，按人的决定拒绝）", async () => {
    const { marketplace, payments, repo } = await setup();
    const legacy = await repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
    });

    await expect(
      marketplace.changeJobPrice("r1", legacy.id, 20_000),
    ).rejects.toThrow(/no category snapshot/);

    expect((await marketplace.getJob(legacy.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(0);
  });

  it("不存在 / 别人的 Job 改价被拒", async () => {
    const { marketplace } = await setup();
    await expect(
      marketplace.changeJobPrice("r1", "missing", 20_000),
    ).rejects.toThrow(/not found/);

    const job = await marketplace.publishJob(publishInput("r1"));
    await expect(
      marketplace.changeJobPrice("r2", job.id, 20_000),
    ).rejects.toThrow(/cannot be changed/);
  });

  it("加价超过单张付款上限：记 Top-up 之前拒绝，不建 Top-up 和 PI、不记账、价格不变（#867）", async () => {
    const { marketplace, payments, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const ledgerBefore = await marketplace.getLedger();

    // 新价 20_000 的 Service Fee = 1000，新总额 21_000：上限 20_999
    // 超 1 分也要拒（发布同口径：价格 + Service Fee）。
    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000, 20_999),
    ).rejects.toThrow(PaymentLimitExceededError);

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore.length);
    expect(topUpIntents(payments)).toEqual([]);
    expect(await topUpsOf(repo, job.id)).toEqual([]);
  });

  it("加价恰好等于单张付款上限：照常改价（含边界值本身，#867）", async () => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    const changed = changedJob(
      await marketplace.changeJobPrice("r1", job.id, 20_000, 21_000),
    );

    expect(changed.price).toBe(20_000);
    // Top-up 的 PI：价差 10_000 + Service Fee 差额 500
    expect(topUpIntents(payments).map((i) => i.amount)).toEqual([10_500]);
  });

  it("加价：新价 + Service Fee 未超上限、加上支付手续费后超——记 Top-up 之前拒绝，不建 Top-up 和 PI、不记账（#2964）；三项恰好等于上限照常放行", async () => {
    const { marketplace, payments, repo } = await setup({
      zeroPaymentFee: false,
    });
    const job = await publishPaid120Job(marketplace);
    const ledgerBefore = await marketplace.getLedger();

    // 新价 20_000：两项合计 21_000 ≤ 21_500；paymentFee =
    // 21_000 × 2.7% = 567 + 30 = 597，三项合计 21_597 > 21_500。
    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000, 21_500),
    ).rejects.toThrow(PaymentLimitExceededError);

    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore.length);
    expect(topUpIntents(payments)).toEqual([]);
    expect(await topUpsOf(repo, job.id)).toEqual([]);

    // 上限恰好等于三项合计：照常加价（含边界值本身）。
    const changed = changedJob(
      await marketplace.changeJobPrice("r1", job.id, 20_000, 21_597),
    );
    expect(changed.price).toBe(20_000);
    // Top-up 的 PI：价差 8_000 + Fee 差额 400 + paymentFee =
    // 8_400 × 2.7% = 226.8 → 227 + 30 = 257
    expect(topUpIntents(payments).map((i) => i.amount)).toEqual([8_657]);
  });

  it("降价不受单张付款上限约束：上限比现价还小也照降（#867）", async () => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    const changed = changedJob(
      await marketplace.changeJobPrice("r1", job.id, 6_000, 1),
    );

    expect(changed.price).toBe(6_000);
    // 降价不调网关（#24 前只记账）
  });

  it("改价与 Grab 并发（Promise.all）：状态与账本一致，改价不会覆盖已 Grab 的 Job", async () => {
    const { marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const [change, grab] = await Promise.all([
      capture(marketplace.changeJobPrice("r1", job.id, 12_000)),
      capture(marketplace.grab("w1", job.id)),
    ]);

    // #482 起 grab 先取 Tier 规则再占单（占单本身仍在原子段），先后
    // 顺序不再恒定，两种交错都合法：改价先落地时 Job 仍 open，grab
    // 可以按新价成功（PG 里同样可能）；grab 先落地时改价的条件更新
    // 撞不上 open，必须失败且不留任何写入。要守的是一致性，不是谁赢。
    const current = await marketplace.getJob(job.id);
    if (change.ok) {
      if (!grab.ok) {
        expect(grab.error).toBeInstanceOf(Error);
        expect(current?.status).toBe("open");
      } else {
        expect(current?.status).toBe("grabbed");
      }
      expect(current?.price).toBe(12_000);
      // 零费率：发布一笔（Service Fee 为 0 不写，FEE-009）+ 加价一笔
      expect(await marketplace.getLedger()).toHaveLength(2);
    } else {
      if (!grab.ok) {
        throw new Error("expected the grab to succeed when the change failed");
      }
      expect(change.error).toBeInstanceOf(Error);
      expect(current?.status).toBe("grabbed");
      expect(current?.price).toBe(10_000);
      expect(await marketplace.getLedger()).toHaveLength(2);
    }
  });

  it("changeJobPrice 加价读账本时插入 Grab：只留下 pending 的 Top-up，Job 按原价 grabbed，账本不动（#482，#2041）", async () => {
    // 未包装：加价只记待补付，到账时 confirmTopUp 见 Job 已 grabbed 会退回
    //（#2040），这里只看 core 层记下的状态。
    const { marketplace, repo } = await setup({ instantPayment: false });
    const awaiting = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(awaiting.id);
    const job = await marketplace.getJob(awaiting.id);
    assert(job !== undefined && job.status === "open");
    const original = repo.listLedgerEntriesForJob.bind(repo);
    vi.spyOn(repo, "listLedgerEntriesForJob").mockImplementationOnce(
      async (jobId) => {
        const snapshot = await original(jobId);
        await marketplace.grab("w1", job.id);
        return snapshot;
      },
    );

    const result = await marketplace.changeJobPrice("r1", job.id, 12_000);

    expect(result.kind).toBe("topUpPending");
    const current = await marketplace.getJob(job.id);
    expect(current?.status).toBe("grabbed");
    expect(current?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(1);
    const topUps = await topUpsOf(repo, job.id);
    expect(topUps.map((t) => t.status)).toEqual(["pending"]);
  });

  it("网关建 Top-up 的 PI 失败：Top-up 没留下 PI id，价格和账本都不动", async () => {
    const { marketplace, payments, repo } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });

    vi.spyOn(payments, "createTopUpPaymentIntent").mockRejectedValueOnce(
      new Error("gateway down"),
    );
    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000),
    ).rejects.toThrow(/gateway down/);

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(2);
    expect(topUpIntents(payments)).toEqual([]);
    const topUps = await topUpsOf(repo, job.id);
    expect(topUps).toHaveLength(1);
    expect(topUps[0]?.status).toBe("pending");
    expect(topUps[0]?.paymentIntentId).toBeUndefined();
  });

  it("沿用没有 PI id 的 pending Top-up（上次建 PI 前中断）：再建一次并补写落库", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    vi.spyOn(payments, "createTopUpPaymentIntent").mockRejectedValueOnce(
      new Error("gateway down"),
    );
    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 20_000),
    ).rejects.toThrow(/gateway down/);

    const result = await marketplace.changeJobPrice("r1", awaiting.id, 20_000);

    assert(result.kind === "topUpPending");
    const [intent] = payments.paymentIntents.filter(
      (i) => i.topUpId === result.topUp.id,
    );
    assert(intent !== undefined);
    expect(result.clientSecret).toBe(intent.clientSecret);
    expect((await repo.getTopUp(result.topUp.id))?.paymentIntentId).toBe(
      intent.id,
    );
    expect(await topUpsOf(repo, awaiting.id)).toHaveLength(1);
  });

  it("加价但账上已收的 Service Fee 偏多（Fee 差额为负）：记 Top-up 之前拒绝，不建 Top-up 和 PI、价格和账本不变（#2041）", async () => {
    const { marketplace, payments, repo, clock } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    // 多收 600 的 Service Fee：新价 11_000 的 Fee = 550，账上已收 500 + 600
    await repo.appendLedgerEntry({
      at: clock.now(),
      from: "REQUESTER:r1",
      to: "FEE",
      amount: 600,
      jobId: job.id,
      memo: "Service Fee",
    });
    const ledgerBefore = await marketplace.getLedger();

    await expect(
      marketplace.changeJobPrice("r1", job.id, 11_000),
    ).rejects.toThrow(/ledger is inconsistent/);

    expect(await topUpsOf(repo, job.id)).toEqual([]);
    expect(topUpIntents(payments)).toEqual([]);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("已有 pending 的 Top-up、同价再加价：沿用那一笔，用 getPaymentIntent 取回 PI，不再建 PI（#2041）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const first = await marketplace.changeJobPrice("r1", awaiting.id, 20_000);
    assert(first.kind === "topUpPending");
    const ledgerBefore = await marketplace.getLedger();
    const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");
    const getSpy = vi.spyOn(payments, "getPaymentIntent");

    const second = await marketplace.changeJobPrice("r1", awaiting.id, 20_000);

    assert(second.kind === "topUpPending");
    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith(first.topUp.paymentIntentId);
    expect(second.topUp.id).toBe(first.topUp.id);
    expect(second.topUp.paymentIntentId).toBe(first.topUp.paymentIntentId);
    expect(second.clientSecret).toBe(first.clientSecret);
    expect(topUpIntents(payments)).toHaveLength(1);
    expect(await topUpsOf(repo, awaiting.id)).toHaveLength(1);
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("沿用的 PI 读回 clientSecret 为 null：抛错，不返回空串", async () => {
    const { marketplace, payments } = await setup({ instantPayment: false });
    const awaiting = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(awaiting.id);
    const first = await marketplace.changeJobPrice("r1", awaiting.id, 12_000);
    assert(first.kind === "topUpPending");
    const real = await payments.getPaymentIntent(
      first.topUp.paymentIntentId ?? "",
    );
    vi.spyOn(payments, "getPaymentIntent").mockResolvedValueOnce({
      ...real,
      clientSecret: null,
    });

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 12_000),
    ).rejects.toThrow(/no client secret/);
  });

  it("已有 pending 的 Top-up、换一个价再加价：抛 TopUpAlreadyPendingError，Top-up、Job、账本都不变（#2041）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const first = await marketplace.changeJobPrice("r1", awaiting.id, 20_000);
    assert(first.kind === "topUpPending");
    const topUpsBefore = await topUpsOf(repo, awaiting.id);
    const jobBefore = await marketplace.getJob(awaiting.id);
    const ledgerBefore = await marketplace.getLedger();
    const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 25_000),
    ).rejects.toThrow(TopUpAlreadyPendingError);

    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(await topUpsOf(repo, awaiting.id)).toEqual(topUpsBefore);
    expect(await marketplace.getJob(awaiting.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("补付期间降过价、再加回 pending 那一笔的同价：差额已过期，抛 TopUpAlreadyPendingError，Top-up、Job、账本都不变（#2041）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const first = await marketplace.changeJobPrice("r1", awaiting.id, 12_000);
    assert(first.kind === "topUpPending");
    // 降价不看 pending Top-up，照旧立即生效
    const lowered = await marketplace.changeJobPrice("r1", awaiting.id, 9_000);
    expect(lowered.kind).toBe("changed");
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(9_000);
    const topUpsBefore = await topUpsOf(repo, awaiting.id);
    const jobBefore = await marketplace.getJob(awaiting.id);
    const ledgerBefore = await marketplace.getLedger();
    const getSpy = vi.spyOn(payments, "getPaymentIntent");

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 12_000),
    ).rejects.toThrow(TopUpAlreadyPendingError);

    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(await topUpsOf(repo, awaiting.id)).toEqual(topUpsBefore);
    expect(topUpsBefore.map((t) => t.status)).toEqual(["pending"]);
    expect(await marketplace.getJob(awaiting.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  // 差额相同、新价不同（#2119 代理验收）：pending 那一笔是 100→120，降到
  // 80 后再加到 100，价差和 Service Fee 差额都与那一笔相同，只有 newPrice
  // 不同。沿用的话到账时 80 + 20 ≠ 120 会被 confirmTopUp 退回，必须拒绝。
  it("补付期间降过价、再加价的差额与 pending 那一笔相同但新价不同：抛 TopUpAlreadyPendingError，不沿用（#2119 代理验收）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const first = await marketplace.changeJobPrice("r1", awaiting.id, 12_000);
    assert(first.kind === "topUpPending");
    const lowered = await marketplace.changeJobPrice("r1", awaiting.id, 8_000);
    expect(lowered.kind).toBe("changed");
    const topUpsBefore = await topUpsOf(repo, awaiting.id);
    const jobBefore = await marketplace.getJob(awaiting.id);
    const ledgerBefore = await marketplace.getLedger();
    const getSpy = vi.spyOn(payments, "getPaymentIntent");
    const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 10_000),
    ).rejects.toThrow(TopUpAlreadyPendingError);

    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(await topUpsOf(repo, awaiting.id)).toEqual(topUpsBefore);
    expect(topUpsBefore).toMatchObject([
      { kind: "price_change", status: "pending", newPrice: 12_000 },
    ]);
    expect(await marketplace.getJob(awaiting.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  // 只有 Service Fee 差额对不上（#2119 代理验收）：newPrice、价差都相同，
  // 单独锁住 fee 的比较。直接造一笔 fee 少 1 分的 pending。
  it("pending 那一笔只有 Service Fee 差额与本次算出的不同：抛 TopUpAlreadyPendingError，不沿用（#2119 代理验收）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
    });
    // general-repair 跟随全局（生效费率 5% + $0）：10000 → 12000 的 Fee 差额是 100
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "general-repair",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    await repo.savePendingTopUp({
      jobId: awaiting.id,
      kind: "price_change",
      newPrice: 12_000,
      amount: 2_000,
      fee: 99,
    });
    const topUpsBefore = await topUpsOf(repo, awaiting.id);
    const jobBefore = await marketplace.getJob(awaiting.id);
    const ledgerBefore = await marketplace.getLedger();
    const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 12_000),
    ).rejects.toThrow(TopUpAlreadyPendingError);

    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(await topUpsOf(repo, awaiting.id)).toEqual(topUpsBefore);
    expect(await marketplace.getJob(awaiting.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("pending 那一笔只有 paymentFee 与本次算出的不同（上线前存的 0）：抛 TopUpAlreadyPendingError，不沿用（#2964）", async () => {
    const { marketplace, payments, repo } = await setup({
      instantPayment: false,
      zeroPaymentFee: false,
    });
    // 10000 → 12000：amount 2000、fee 100 都对得上，本次 paymentFee 87。
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "general-repair",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    await repo.savePendingTopUp({
      jobId: awaiting.id,
      kind: "price_change",
      newPrice: 12_000,
      amount: 2_000,
      fee: 100,
    });
    const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

    await expect(
      marketplace.changeJobPrice("r1", awaiting.id, 12_000),
    ).rejects.toThrow(TopUpAlreadyPendingError);
    expect(createSpy).toHaveBeenCalledTimes(0);
  });

  it.each([
    { label: "负数", price: -100 },
    { label: "小数", price: 100.5 },
    { label: "0（必须正整数）", price: 0 },
    { label: "超上限", price: MAX_JOB_PRICE_CENTS + 1 },
    { label: "NaN", price: Number.NaN },
    // 数字 42 是合法价格，从 nonStrings 里滤掉
    ...nonStrings
      .filter((c) => c.label !== "数字 42")
      .map((c) => ({ label: c.label, price: c.value })),
  ])("非法新价格被拒且不扣款：$label", async ({ price }) => {
    const { marketplace, payments } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    // 不写死错误文案：Symbol 等输入会让拼错误消息时抛 TypeError
    await expect(
      changeJobPriceUntrusted(marketplace, "r1", job.id, price),
    ).rejects.toThrow();

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(1);
    // 校验在扣款前；发布也只创建 PaymentIntent，非法输入没有扣款
  });

  // 加价重开 Priority Window（#745）：以下用例都用 candidateJobInput
  // （带 Ōtāhuhu 地址）让候选 Worker 可见；改过 tier 规则的在 finally
  // 恢复。NOW 是 2026-12-08T08:00Z，Time Window 从 12-09 08:00 开始，
  // 24 小时 lead，阶段不触发压缩。
  it("加价重开：以改价时刻重新起算，只开 Priority Window（有 Priority 候选时 favoriteUntil = 改价时刻、priorityUntil = 改价时刻 + 10 分钟）", async () => {
    const { repo, marketplace, clock } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
    await grantCertifiedCredential(repo, "w-senior", "wc-745-a");
    try {
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());
      // 发布时的阶段：只有 Priority 候选（没有 Favorite），Priority Window
      // 顺接发布时刻。
      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );

      clock.advance(60_000);
      await marketplace.changeJobPrice("r1", job.id, 20_000);

      // 重开以改价时刻（NOW + 1 分钟）为起点，Favorite 专属期不再有。
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 60_000),
        priorityUntil: new Date(NOW.getTime() + 60_000 + 10 * 60_000),
      });
      // 改价本身照旧成功（Job 仍 open、价格已更新）。
      expect((await marketplace.getJob(job.id))?.status).toBe("open");
      expect((await marketplace.getJob(job.id))?.price).toBe(20_000);
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #2217（#2232 代理验收补充）：加价重开走同一道 Ban 过滤（口径同发布）。
  // 唯一的 certified 候选在发布后、改价前被 Ban：发布时照常开了 Priority
  // Window，改价时 Ban 生效中就重开不出；Ban 已解除的对照组照常重开。
  // 被 Ban 的必须是真实 worker 用户（listWorkersWithBan 只列 users 里
  // role='worker' 的人，banWorker 对不存在的用户抛错）。
  it.each([
    {
      label: "Ban 生效中（无到期日）：不重开，priorityUntil = 改价时刻",
      unban: false,
      reopens: false,
    },
    {
      label: "Ban 已解除：照常重开 Priority Window",
      unban: true,
      reopens: true,
    },
  ])("加价重开时唯一的 certified 候选 $label", async ({ unban, reopens }) => {
    const { repo, marketplace, clock } = await setup();
    try {
      const worker = await repo.createUser({
        phone: "+64219622170",
        role: "worker",
      });
      await repo.saveWorkerProfile(candidateProfile({ userId: worker.id }));
      await grantCertifiedCredential(repo, worker.id, "wc-2217-a");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());
      // 发布时没被 Ban：照常开 Priority Window（证明他本来是候选）。
      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );

      clock.advance(30_000);
      expect(
        await repo.banWorker({
          workerId: worker.id,
          operatorId: "operator-1",
          reason: "Repeated no-shows after acceptance",
          expiresAt: null,
          at: new Date(NOW.getTime() + 30_000),
        }),
      ).toBe(true);
      if (unban) {
        expect(
          await repo.unbanWorker({
            workerId: worker.id,
            operatorId: "operator-1",
            reason: "Appeal upheld",
            at: new Date(NOW.getTime() + 40_000),
          }),
        ).toBe(true);
      }

      clock.advance(30_000);
      await marketplace.changeJobPrice("r1", job.id, 20_000);

      const repricedAt = new Date(NOW.getTime() + 60_000);
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: repricedAt,
        priorityUntil: reopens
          ? new Date(repricedAt.getTime() + 10 * 60_000)
          : repricedAt,
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #1611：重开与发布共用同一处候选判定，查库次数同样不能随 Worker 数
  // 增长。发布之后再装 spy，只数加价重开这一段。
  it("加价重开时判 Priority 候选同样不逐人查 Tier（#1611）：多个 Worker 时 workerTierStats 与 listWorkerCredentials 都是 0 次，listWorkerTierInputs 1 次", async () => {
    const { repo, marketplace, clock } = await setup();
    try {
      for (const userId of ["w-skilled-1", "w-skilled-2", "w-skilled-3"]) {
        await repo.saveWorkerProfile(candidateProfile({ userId }));
      }
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-cert" }));
      await grantCertifiedCredential(repo, "w-cert", "wc-1611-b");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());
      clock.advance(60_000);
      await expectTierInputsReadInBatch(repo, async () => {
        await marketplace.changeJobPrice("r1", job.id, 20_000);
        // 结果不变：certified 算候选，以改价时刻（NOW + 1 分钟）重开 Priority Window。
        expect(await repo.getJobOpenPhase(job.id)).toEqual({
          favoriteUntil: new Date(NOW.getTime() + 60_000),
          priorityUntil: new Date(NOW.getTime() + 60_000 + 10 * 60_000),
        });
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #1008：加价重开走同一道 Credential 过滤（口径同发布）。缺 plumber
  // 的 certified 候选重开不出 Priority Window；持有效 plumber 的照常
  // 重开（反例对照）。
  it("加价重开时 Job 要求 plumber 而候选只有 electrician：priorityUntil = 改价时刻", async () => {
    const { repo, marketplace, clock } = await setup();
    try {
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-no-plumber", categoryIds: ["plumbing"] }),
      );
      await grantCertifiedCredential(repo, "w-no-plumber", "wc-1008-d");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });
      // 发布时同样不算候选：两段都等于发布时刻。
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: NOW,
        priorityUntil: NOW,
      });

      clock.advance(60_000);
      await marketplace.changeJobPrice("r1", job.id, 20_000);

      // 缺 Credential：重开不出 Priority Window。
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 60_000),
        priorityUntil: new Date(NOW.getTime() + 60_000),
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("加价重开时候选持有效 plumber：以改价时刻重开 Priority Window（反例对照）", async () => {
    const { repo, marketplace, clock } = await setup();
    try {
      await repo.saveWorkerProfile(
        candidateProfile({ userId: "w-plumber", categoryIds: ["plumbing"] }),
      );
      await repo.createWorkerCredential({
        id: "wc-1008-e",
        workerId: "w-plumber",
        typeId: "plumber",
        licenceNumber: "PW-1008-e",
        photoRef: "photo-1008-e",
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob({
        ...candidateJobInput(),
        categoryId: "plumbing",
      });

      clock.advance(60_000);
      await marketplace.changeJobPrice("r1", job.id, 20_000);

      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 60_000),
        priorityUntil: new Date(NOW.getTime() + 60_000 + 10 * 60_000),
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #1008：加价重开同样在提前量不足 1 小时时不扫描 Worker。
  it("加价重开时距 Time Window 开始不足 1 小时：不扫描 Worker（五个读取 0 次），两段都等于改价时刻", async () => {
    const { repo, marketplace, clock } = await setup();
    try {
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
      await repo.setRequesterMark("r1", "w-fav", "favorite");
      await repo.saveWorkerProfile(candidateProfile({ userId: "w-cert" }));
      await grantCertifiedCredential(repo, "w-cert", "wc-1008-f");
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      // 拨到距 Time Window 开始 55 分钟（24 小时 − 23 小时 5 分钟）。
      clock.advance(23 * 3600_000 + 5 * 60_000);
      const repricedAt = new Date(NOW.getTime() + 23 * 3600_000 + 5 * 60_000);
      const scans = [
        vi.spyOn(repo, "listWorkerProfiles"),
        vi.spyOn(repo, "listWorkerTierInputs"),
        vi.spyOn(repo, "listRequesterMarks"),
        vi.spyOn(repo, "getWorkerProfile"),
        vi.spyOn(repo, "listWorkersWithBan"),
      ];
      try {
        await marketplace.changeJobPrice("r1", job.id, 20_000);
        for (const read of scans) {
          expect(read).not.toHaveBeenCalled();
        }
        // 直接公开：不是 10 分钟的 Priority Window。
        expect(await repo.getJobOpenPhase(job.id)).toEqual({
          favoriteUntil: repricedAt,
          priorityUntil: repricedAt,
        });
      } finally {
        for (const read of scans) read.mockRestore();
      }
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("连续两次加价：每次都重开，第二次以第二次的改价时刻为准", async () => {
    const { repo, marketplace, clock } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
    await grantCertifiedCredential(repo, "w-senior", "wc-745-b");
    try {
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());

      clock.advance(60_000);
      await marketplace.changeJobPrice("r1", job.id, 15_000);
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 60_000),
        priorityUntil: new Date(NOW.getTime() + 60_000 + 10 * 60_000),
      });

      clock.advance(60_000);
      await marketplace.changeJobPrice("r1", job.id, 20_000);
      // 第二次重开覆盖第一次的记录：起点是第二次的改价时刻（NOW + 2 分钟）。
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 2 * 60_000),
        priorityUntil: new Date(NOW.getTime() + 2 * 60_000 + 10 * 60_000),
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("没有 Priority 候选时重开不出 Priority Window（priorityUntil = 改价时刻）；原来的 Favorite 专属期被提前结束（票面决定）", async () => {
    const { repo, marketplace, clock } = await setup();
    // 只有 Favorite 候选（默认规则下 newcomer Worker 不算 Priority 候选）。
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");

    const job = await marketplace.publishJob(candidateJobInput());
    // 发布时的阶段：Favorite 专属期 30 分钟，Priority 段跳过。
    expect(await repo.getJobOpenPhase(job.id)).toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false),
    );

    clock.advance(60_000);
    await marketplace.changeJobPrice("r1", job.id, 20_000);

    // 重开只考虑 Priority Window：没有 Priority 候选时两段都是 0——
    // favoriteUntil = 改价时刻（原专属期 NOW + 30 分钟还没到，被提前
    // 结束），priorityUntil 也是改价时刻，Job 即刻对全体公开。
    expect(await repo.getJobOpenPhase(job.id)).toEqual({
      favoriteUntil: new Date(NOW.getTime() + 60_000),
      priorityUntil: new Date(NOW.getTime() + 60_000),
    });
  });

  it("重开的 Priority Window 同样压缩：离 Time Window 开始不足 10 分钟时缩到 lead − 1 小时，不足 1 小时直接公开", async () => {
    const { repo, marketplace, clock } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
    await grantCertifiedCredential(repo, "w-senior", "wc-745-c");
    try {
      await repo.saveTierRules(credentialGatedTierRules());

      // Time Window 开始距改价时刻 64 分钟：可用 4 分钟 < Priority 10 分钟，
      // Priority Window 压缩到 4 分钟（截止 = 开始前 1 小时 = NOW + 5 分钟）。
      const tight = await marketplace.publishJob({
        ...candidateJobInput(),
        timeWindow: {
          start: new Date(NOW.getTime() + 65 * 60_000),
          end: new Date(NOW.getTime() + 4 * 3600_000),
        },
      });
      clock.advance(60_000);
      const repriceAt = new Date(NOW.getTime() + 60_000);
      await marketplace.changeJobPrice("r1", tight.id, 20_000);
      expect(await repo.getJobOpenPhase(tight.id)).toEqual({
        favoriteUntil: repriceAt,
        priorityUntil: new Date(repriceAt.getTime() + 4 * 60_000),
      });

      // 开始距改价时刻不足 1 小时：两段都是 0，直接公开。
      const tooClose = await marketplace.publishJob({
        ...candidateJobInput(),
        timeWindow: {
          start: new Date(NOW.getTime() + 100 * 60_000),
          end: new Date(NOW.getTime() + 5 * 3600_000),
        },
      });
      clock.advance(45 * 60_000);
      const lateRepriceAt = new Date(NOW.getTime() + 46 * 60_000);
      await marketplace.changeJobPrice("r1", tooClose.id, 25_000);
      expect(await repo.getJobOpenPhase(tooClose.id)).toEqual({
        favoriteUntil: lateRepriceAt,
        priorityUntil: lateRepriceAt,
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("降价：阶段记录不变", async () => {
    const { repo, marketplace, clock } = await setup();
    // 只有 Favorite 候选，让发布时的阶段非平凡（专属期还有 30 分钟）。
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-fav" }));
    await repo.setRequesterMark("r1", "w-fav", "favorite");

    const job = await marketplace.publishJob(candidateJobInput());
    const before = await repo.getJobOpenPhase(job.id);
    assert(before !== undefined);

    clock.advance(60_000);
    await marketplace.changeJobPrice("r1", job.id, 6_000);

    // 降价不重开：仍是发布时那条（favoriteUntil 还在未来）。
    expect(await repo.getJobOpenPhase(job.id)).toEqual(before);
    expect(await repo.getJobOpenPhase(job.id)).toEqual(
      expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, true, false),
    );
  });

  it("网关建 Top-up 的 PI 失败：阶段记录不变（照「网关建 Top-up 的 PI 失败」写法）", async () => {
    const { repo, marketplace, payments, clock } = await setup();
    await repo.saveWorkerProfile(candidateProfile({ userId: "w-senior" }));
    await grantCertifiedCredential(repo, "w-senior", "wc-745-d");
    try {
      await repo.saveTierRules(credentialGatedTierRules());

      const job = await marketplace.publishJob(candidateJobInput());
      const before = await repo.getJobOpenPhase(job.id);
      assert(before !== undefined);

      // 拨一分钟：否则重开算出的阶段与发布时那条相同，阶段被错写也测不出
      clock.advance(60_000);
      vi.spyOn(payments, "createTopUpPaymentIntent").mockRejectedValueOnce(
        new Error("gateway down"),
      );
      await expect(
        marketplace.changeJobPrice("r1", job.id, 20_000),
      ).rejects.toThrow(/gateway down/);

      expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
      expect(await repo.getJobOpenPhase(job.id)).toEqual(before);
      expect(await repo.getJobOpenPhase(job.id)).toEqual(
        expectedPhase(DEFAULT_OPEN_PHASE_CONFIG, false, true),
      );
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  // #3201：改价并发落败不能用重读到的价格重新判断加价降价——确认之后
  // 价格已被并发请求改过时，降价请求会按新价变成加价、留下待补付的
  // Top-up（#3134 验收发现）。expectedPrice 与重读到的 job.price 不同
  // 就按并发修改拒绝，去掉比较这个用例变红（会成功走 topUpPending）。
  it("并发降到 60 生效后再提交降到 70（expectedPrice=12000）：抛 JobPriceChangedError，不留 Top-up、不动账本、价格不变（#3201）", async () => {
    const { marketplace, repo, payments } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
    });
    await marketplace.confirmJobPayment(awaiting.id);
    // 并发方先赢：120 → 60（零费率，账本只多一条退款分录）。
    await marketplace.changeJobPrice("r1", awaiting.id, 6_000);
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejection = await marketplace
      .changeJobPrice("r1", awaiting.id, 7_000, undefined, 12_000)
      .then(
        () => {
          throw new Error("expected the stale-price change to be rejected");
        },
        (error: unknown) => error,
      );
    expect(isJobPriceChangedError(rejection)).toBe(true);
    if (isJobPriceChangedError(rejection)) {
      expect(rejection.jobId).toBe(awaiting.id);
      expect(rejection.expectedPrice).toBe(12_000);
      expect(rejection.recordedPrice).toBe(6_000);
    }
    // 拒绝路径什么都不写：价格留在并发方写的 60，账本只有发布与并发
    // 降价自己的分录，没有 pending 的 price_change Top-up，网关没建
    // Top-up 的 PaymentIntent。
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(6_000);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(await topUpsOf(repo, awaiting.id)).toEqual([]);
    expect(topUpIntents(payments)).toEqual([]);
  });

  it("带 expectedPrice 的正常加价（与当前价一致）：照旧记 pending Top-up（#3201）", async () => {
    const { marketplace, repo } = await setup({ instantPayment: false });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
    });
    await marketplace.confirmJobPayment(awaiting.id);

    const result = await marketplace.changeJobPrice(
      "r1",
      awaiting.id,
      13_000,
      undefined,
      12_000,
    );

    expect(result.kind).toBe("topUpPending");
    expect(await topUpsOf(repo, awaiting.id)).toHaveLength(1);
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(12_000);
  });

  // #3316：加价通过 expectedPrice 比较后、savePendingTopUp 写补付前价格
  // 仍可能被并发改掉，Repository 按 expectedJobPrice 再比一次——去掉
  // 传递（或去掉 Repository 的比价）这个用例变红，会留下旧差额的
  // pending 补付（到账后按 #2066 全额退回，无资金错误，但多一轮退款）。
  it("加价通过 expectedPrice 比较后、savePendingTopUp 写补付前被并发降价：抛 JobPriceChangedError，不留 pending Top-up、未建 PaymentIntent（#3316）", async () => {
    const { marketplace, repo, payments } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const original = repo.savePendingTopUp.bind(repo);
    // 注入点在 repo.savePendingTopUp（Core 的 expectedPrice 比较已通过）：
    // 先还原，让并发降价（60）先赢，再调原方法——带 expectedJobPrice
    // 写入时价格已变，Repository 拒绝。不还原会把并发降价也弄成递归。
    repo.savePendingTopUp = async (...args: Parameters<typeof original>) => {
      repo.savePendingTopUp = original;
      await marketplace.changeJobPrice("r1", awaiting.id, 6_000);
      return original(...args);
    };
    try {
      const rejection = await marketplace
        .changeJobPrice("r1", awaiting.id, 13_000, undefined, 12_000)
        .then(
          () => {
            throw new Error("expected the stale-price top-up to be rejected");
          },
          (error: unknown) => error,
        );
      expect(isJobPriceChangedError(rejection)).toBe(true);
      if (isJobPriceChangedError(rejection)) {
        expect(rejection.jobId).toBe(awaiting.id);
        expect(rejection.expectedPrice).toBe(12_000);
        expect(rejection.recordedPrice).toBe(6_000);
      }
    } finally {
      repo.savePendingTopUp = original;
    }
    // 落败方不动数据：价格是并发方写的 60，没有 pending 的 price_change
    // Top-up、网关没建 PaymentIntent，账本只多并发降价自己的退款分录。
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(6_000);
    expect(await topUpsOf(repo, awaiting.id)).toEqual([]);
    expect(topUpIntents(payments)).toEqual([]);
    const added = (await repo.listLedgerEntries()).slice(ledgerBefore);
    expect(added.length).toBeGreaterThan(0);
    expect(
      added.every((entry) => entry.memo.startsWith("Refund")),
    ).toBe(true);
  });

  it("带 expectedPrice 的正常降价（与当前价一致）：照旧立即生效（#3201）", async () => {
    const { marketplace, repo } = await setup({ instantPayment: false });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 12_000,
    });
    await marketplace.confirmJobPayment(awaiting.id);

    const result = await marketplace.changeJobPrice(
      "r1",
      awaiting.id,
      11_000,
      undefined,
      12_000,
    );

    expect(result.kind).toBe("changed");
    expect((await marketplace.getJob(awaiting.id))?.price).toBe(11_000);
  });

  it("不传 expectedPrice：行为不变（并发价差也按重读价处理，#3201 不改老调用方）", async () => {
    const { marketplace, repo } = await setup({ instantPayment: false });
    const awaiting = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(awaiting.id);
    await marketplace.changeJobPrice("r1", awaiting.id, 6_000);

    // 老调用方不传 expectedPrice：Core 按重读到的价判断，60 → 70 是
    // 加价，照旧走 topUpPending（不在本票保护范围）。
    const result = await marketplace.changeJobPrice("r1", awaiting.id, 7_000);

    expect(result.kind).toBe("topUpPending");
    expect(await topUpsOf(repo, awaiting.id)).toHaveLength(1);
  });
});

describe("abandonTopUp：Requester 放弃补付（#1990）", () => {
  /**
   * 造一张已付款 open 的 Job（price 10_000、general-repair 跟随全局，
   * 生效费率 5% + $0，账上有首次付款的 Secured Amount + Service Fee 两笔），
   * 不加价——pending 由各用例自己造。
   */
  async function seedPaidOpenJob() {
    const { marketplace, repo, clock, payments } = await setup({
      instantPayment: false,
    });
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "general-repair",
    });
    await marketplace.confirmJobPayment(awaiting.id);
    const job = await marketplace.getJob(awaiting.id);
    assert(job !== undefined && job.status === "open");
    return { marketplace, repo, clock, payments, job };
  }

  /** 造一笔加价 pending（10_000 → 20_000：amount 10_000、fee 差 500）。 */
  async function seedPendingIncrease(
    marketplace: Marketplace,
    jobId: string,
  ) {
    const pending = await marketplace.changeJobPrice("r1", jobId, 20_000);
    assert(pending.kind === "topUpPending");
    return pending;
  }

  /**
   * Top-up 到账分录（金额照 seedPendingIncrease 的差额与 Fee；memo 口径
   * 照 confirmTopUp）：给绕过网关、直接用 repo 的 apply 方法造「已到账
   * 生效」的用例用。
   */
  function topUpArrivalEntries(jobId: string, at: Date) {
    return [
      {
        at,
        from: "REQUESTER:r1",
        to: `SECURED:${jobId}`,
        amount: 10_000,
        jobId,
        memo: "Secured Amount",
      },
      {
        at,
        from: "REQUESTER:r1",
        to: "FEE",
        amount: 500,
        jobId,
        memo: "Service Fee",
      },
    ];
  }

  it("放弃：取消 PI、Top-up 转 void，Job 价格、账本、开放阶段都不变（#1990）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = pending.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const jobBefore = await marketplace.getJob(job.id);
    const phaseBefore = await repo.getJobOpenPhase(job.id);

    await marketplace.abandonTopUp("r1", job.id);

    const topUp = await repo.getTopUp(pending.topUp.id);
    expect(topUp?.status).toBe("void");
    expect(topUp?.paymentIntentId).toBe(paymentIntentId);
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "canceled",
    );
    expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(await repo.getJobOpenPhase(job.id)).toEqual(phaseBefore);
    expect(payments.refunds).toHaveLength(0);
  });

  it("放弃后同价再加价：新建一笔 Top-up、建新 PI，不再沿用已作废那一笔（pending 不能把 Job 卡死，#1990、#2119 补充）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const first = await seedPendingIncrease(marketplace, job.id);
    await marketplace.abandonTopUp("r1", job.id);

    const second = await marketplace.changeJobPrice("r1", job.id, 20_000);

    assert(second.kind === "topUpPending");
    expect(second.topUp.id).not.toBe(first.topUp.id);
    expect(second.topUp).toMatchObject({
      kind: "price_change",
      newPrice: 20_000,
      amount: 10_000,
      fee: 500,
      status: "pending",
    });
    expect(second.topUp.paymentIntentId).not.toBe(first.topUp.paymentIntentId);
    expect(second.clientSecret).not.toBe(first.clientSecret);
    expect(topUpIntents(payments)).toHaveLength(2);
    expect((await topUpsOf(repo, job.id)).map((t) => t.status)).toEqual([
      "void",
      "pending",
    ]);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
  });

  it("补付期间降过价、放弃后再加价：差额按降价后的价格重新算（#1990，#2119 补充）", async () => {
    const { marketplace, repo, job } = await seedPaidOpenJob();
    const first = await marketplace.changeJobPrice("r1", job.id, 12_000);
    assert(first.kind === "topUpPending");
    // 降价不看 pending Top-up，照旧立即生效（Job 价格 9_000、Fee 净额 480）
    const lowered = await marketplace.changeJobPrice("r1", job.id, 9_000);
    expect(lowered.kind).toBe("changed");
    expect((await marketplace.getJob(job.id))?.price).toBe(9_000);
    await marketplace.abandonTopUp("r1", job.id);

    const again = await marketplace.changeJobPrice("r1", job.id, 12_000);

    assert(again.kind === "topUpPending");
    // 差额对账本净额算：价差 12_000 − 9_000 = 3_000，Fee 差 630 − 480 = 150
    expect(again.topUp).toMatchObject({
      kind: "price_change",
      newPrice: 12_000,
      amount: 3_000,
      fee: 150,
      status: "pending",
    });
    expect(again.topUp.id).not.toBe(first.topUp.id);
    expect(again.clientSecret).not.toBe(first.clientSecret);
    expect((await topUpsOf(repo, job.id)).map((t) => t.status)).toEqual([
      "void",
      "pending",
    ]);
    expect((await marketplace.getJob(job.id))?.price).toBe(9_000);
  });

  it("PI 已在网关侧被取消（fail）：放弃照常作废，再加价拿到新的 clientSecret（#1990，#2119 补充）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const first = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = first.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    await payments.fail(paymentIntentId);
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "canceled",
    );

    await marketplace.abandonTopUp("r1", job.id);

    expect(await repo.getTopUp(first.topUp.id)).toMatchObject({
      status: "void",
    });
    const second = await marketplace.changeJobPrice("r1", job.id, 20_000);
    assert(second.kind === "topUpPending");
    expect(second.clientSecret).not.toBe(first.clientSecret);
    expect(second.topUp.paymentIntentId).not.toBe(paymentIntentId);
  });

  it("放弃后 PI 才到账：confirmTopUp 全额退回（amount + fee），Top-up 转 refunded，价格与账本不变（#1990）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = pending.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    await marketplace.abandonTopUp("r1", job.id);
    const ledgerBefore = await marketplace.getLedger();

    // 放弃后钱才到网关（晚到的成功事件），confirmTopUp 退回
    await payments.succeed(paymentIntentId);
    await marketplace.confirmTopUp(pending.topUp.id, paymentIntentId);

    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(paymentIntentId);
    expect(refund.amount).toBe(10_500);
    expect(refund.idempotencyKey).toBe(`topup-refund:${pending.topUp.id}`);
    expect(await repo.getTopUp(pending.topUp.id)).toMatchObject({
      status: "refunded",
      refundReference: refund.reference,
    });
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("取消时网关说 PI 已扣款成功：抛 TopUpAlreadyPaidError，不作废、Top-up 留 pending（钱由 confirmTopUp 生效或退回，#1990）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = pending.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    // Requester 刚在付款页付完，放弃撞上已成功
    await payments.succeed(paymentIntentId);
    const topUpsBefore = await topUpsOf(repo, job.id);
    const ledgerBefore = await marketplace.getLedger();

    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      TopUpAlreadyPaidError,
    );

    expect(await topUpsOf(repo, job.id)).toEqual(topUpsBefore);
    expect(await repo.getTopUp(pending.topUp.id)).toMatchObject({
      status: "pending",
    });
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "succeeded",
    );
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(payments.refunds).toHaveLength(0);
  });

  it("取消时网关抛错：原样上抛，Top-up 留 pending、PI 状态不动（#1990）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = pending.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    const cancelSpy = vi
      .spyOn(payments, "cancelPaymentIntent")
      .mockRejectedValueOnce(new Error("gateway unavailable"));

    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      "gateway unavailable",
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith(paymentIntentId);
    expect(await repo.getTopUp(pending.topUp.id)).toMatchObject({
      status: "pending",
    });
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "requires_payment_method",
    );
    expect(payments.refunds).toHaveLength(0);
  });

  it("没有 pending 的 Price Change Top-up、不是这张 Job 的 Requester：拒绝且不调网关（#1990）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    // 从没加过价
    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      /no pending price change top-up/,
    );
    // 别人的 Job
    await expect(marketplace.abandonTopUp("r2", job.id)).rejects.toThrow(
      /cannot be abandoned/,
    );
    // 不存在的 Job
    await expect(marketplace.abandonTopUp("r1", "missing")).rejects.toThrow(
      /not found/,
    );
    expect(cancelSpy).not.toHaveBeenCalled();

    // 已放弃过（Top-up 已 void）：再放弃也没有 pending 可放弃，只有
    // 第一次真的取消过 PI
    const pending = await seedPendingIncrease(marketplace, job.id);
    await marketplace.abandonTopUp("r1", job.id);
    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      /no pending price change top-up/,
    );
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(await topUpsOf(repo, job.id)).toHaveLength(1);
  });

  it("别人的 Job 上确实有 pending 补付：拒绝，不调网关，Top-up 仍 pending、PI 未取消（#2323 代理验收）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const paymentIntentId = pending.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    await expect(marketplace.abandonTopUp("r2", job.id)).rejects.toThrow(
      /cannot be abandoned/,
    );
    expect(cancelSpy).not.toHaveBeenCalled();
    expect((await repo.getTopUp(pending.topUp.id))?.status).toBe("pending");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).not.toBe(
      "canceled",
    );
  });

  // 以 Organization 名义放弃（#2351）：成员行由命令层现查后传进来；这里
  // 直接用 r1 当 orgId（canPayTopUp 只比对 member.orgId 与 job.requesterId）。
  // 新价 20_000 + 费 1_000 = 21_000（生效费率 5% + $0，#2940）。
  it.each([
    ["没有上限键的普通 Member", { orgId: "r1", userId: "u2", role: "member" }],
    [
      "上限比新总额少 1 分的 Member",
      { orgId: "r1", userId: "u2", role: "member", paymentLimitCents: 20_999 },
    ],
  ] as const)(
    "%s 放弃补付：抛 PaymentLimitExceededError，不调网关、Top-up 仍 pending、PI 未取消（#2351）",
    async (_label, member) => {
      const { marketplace, repo, payments, job } = await seedPaidOpenJob();
      const pending = await seedPendingIncrease(marketplace, job.id);
      const paymentIntentId = pending.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);
      const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

      await expect(
        marketplace.abandonTopUp("r1", job.id, member),
      ).rejects.toThrow(PaymentLimitExceededError);

      expect(cancelSpy).toHaveBeenCalledTimes(0);
      expect((await repo.getTopUp(pending.topUp.id))?.status).toBe("pending");
      expect(
        (await payments.getPaymentIntent(paymentIntentId)).status,
      ).not.toBe("canceled");
    },
  );

  it.each([
    ["admin", { orgId: "r1", userId: "u1", role: "admin" }],
    [
      "上限恰好等于新总额的 Member",
      { orgId: "r1", userId: "u2", role: "member", paymentLimitCents: 21_000 },
    ],
  ] as const)(
    "%s 放弃补付：照常取消 PI、Top-up 转 void（#2351）",
    async (_label, member) => {
      const { marketplace, repo, payments, job } = await seedPaidOpenJob();
      const pending = await seedPendingIncrease(marketplace, job.id);
      const paymentIntentId = pending.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);

      await marketplace.abandonTopUp("r1", job.id, member);

      expect((await repo.getTopUp(pending.topUp.id))?.status).toBe("void");
      expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
        "canceled",
      );
    },
  );

  // #2358 代理验收补充：补付期间降过价（stale）的补付，权限照样按这笔的
  // newPrice 判，不按「现价 + 差额」。加价到 20_000（新总额 21_000）后降到
  // 9_000：现价 + 差额 = 19_000（总额 19_980）。上限 20_000 够付后者、
  // 不够付前者，必须拦下。
  it("补付期间降过价的 stale 补付：权限按这笔的 newPrice 判，上限只够「现价 + 差额」的 Member 仍被拦下（#2358 代理验收补充）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const pending = await seedPendingIncrease(marketplace, job.id);
    const lowered = await marketplace.changeJobPrice("r1", job.id, 9_000);
    expect(lowered.kind).toBe("changed");
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    await expect(
      marketplace.abandonTopUp("r1", job.id, {
        orgId: "r1",
        userId: "u2",
        role: "member",
        paymentLimitCents: 20_000,
      }),
    ).rejects.toThrow(PaymentLimitExceededError);

    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect((await repo.getTopUp(pending.topUp.id))?.status).toBe("pending");
  });

  it("只有 pending 的 Variation Top-up：不能经 abandonTopUp 放弃，不调网关、Top-up 仍是 pending（只放弃 Price Change，#2323 代理验收）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const variation = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "variation",
      assignmentId: "assignment-for-variation",
      variationIndex: 0,
      amount: 2_500,
      fee: 125,
    });
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      /no pending price change top-up/,
    );
    expect(cancelSpy).not.toHaveBeenCalled();
    expect((await repo.getTopUp(variation.id))?.status).toBe("pending");
  });

  it("竞态：作废撞上已生效的补付——pending 无 PI 的快照在手、同一笔已转 applied：回 stale、不作废，价格与账本不动、网关零调用（#2326）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    // 建 PI 前中断的加价：一笔 pending、无 PI 的 Price Change Top-up
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: job.price + 10_000,
      amount: 10_000,
      fee: 500,
    });
    const snapshot = await repo.getTopUp(topUp.id);
    assert(snapshot !== undefined && snapshot.paymentIntentId === undefined);
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    // 竞态窗口里同价改价沿用了这笔、钱到账转 applied：价格与账本已生效
    await repo.applyTopUpPriceChange(
      topUp.id,
      { status: "open", price: job.price },
      topUpArrivalEntries(job.id, NOW),
      new Date(),
    );
    const jobAfterArrival = await marketplace.getJob(job.id);
    const ledgerAfterArrival = await marketplace.getLedger();

    // 拿过时快照调「取消 PI 再作废」：这笔已不是 pending，什么都不写
    const outcome = await cancelAndVoidTopUp({ repo, payments }, snapshot);

    expect(outcome).toBe("stale");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect(await marketplace.getJob(job.id)).toEqual(jobAfterArrival);
    expect(await marketplace.getLedger()).toEqual(ledgerAfterArrival);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(payments.refunds).toHaveLength(0);
  });

  it("竞态：abandonTopUp 读到的 pending（无 PI）在作废前已被沿用、到账转 applied——抛「没有可放弃的 pending」，已生效的补付不作废（#2326）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    // 建 PI 前中断的加价：一笔 pending、无 PI 的 Price Change Top-up
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: job.price + 10_000,
      amount: 10_000,
      fee: 500,
    });
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
    // 竞态插进 abandonTopUp 读 Top-up 那一步：读到 pending 快照的同时，
    // 同价改价沿用了这笔、到账转 applied（价格与账本已生效）
    const original = repo.getTopUpsByJobIds.bind(repo);
    let ledgerAtRace: Awaited<
      ReturnType<Marketplace["getLedger"]>
    > | undefined;
    vi.spyOn(repo, "getTopUpsByJobIds").mockImplementationOnce(
      async (jobIds) => {
        const grouped = await original(jobIds);
        await repo.applyTopUpPriceChange(
          topUp.id,
          { status: "open", price: job.price },
          topUpArrivalEntries(job.id, NOW),
          new Date(),
        );
        ledgerAtRace = await marketplace.getLedger();
        return grouped;
      },
    );

    // 作废转不动已 applied 的那笔：没有可放弃的 pending，抛普通 Error
    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      /no pending price change top-up/,
    );

    expect(cancelSpy).not.toHaveBeenCalled();
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect((await marketplace.getJob(job.id))?.price).toBe(20_000);
    expect(await marketplace.getLedger()).toEqual(ledgerAtRace);
    expect(payments.refunds).toHaveLength(0);
  });

  it("竞态：快照带 PI、取消回 canceled，但这笔在作废前已被别处作废——回 stale、不重复写，abandonTopUp 抛「没有可放弃的 pending」（#2330 代理验收补充）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: job.price + 10_000,
      amount: 10_000,
      fee: 500,
    });
    const intent = await payments.createTopUpPaymentIntent({
      jobId: job.id,
      topUpId: topUp.id,
      amount: 10_500,
    });
    await repo.setTopUpPaymentIntent(topUp.id, intent.id);
    const snapshot = await repo.getTopUp(topUp.id);
    assert(snapshot !== undefined && snapshot.paymentIntentId === intent.id);
    // 别处先把这笔作废了（快照仍是 pending）
    expect(await repo.voidTopUp(topUp.id)).toBe(true);
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
    const ledgerBefore = await marketplace.getLedger();

    const outcome = await cancelAndVoidTopUp({ repo, payments }, snapshot);

    expect(outcome).toBe("stale");
    expect(cancelSpy).toHaveBeenCalledWith(intent.id);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);

    // 经 abandonTopUp：读到的 pending 在作废前被别处作废——同一句拒绝
    const topUp2 = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: job.price + 5_000,
      amount: 5_000,
      fee: 250,
    });
    const intent2 = await payments.createTopUpPaymentIntent({
      jobId: job.id,
      topUpId: topUp2.id,
      amount: 5_250,
    });
    await repo.setTopUpPaymentIntent(topUp2.id, intent2.id);
    const original = repo.getTopUpsByJobIds.bind(repo);
    vi.spyOn(repo, "getTopUpsByJobIds").mockImplementationOnce(
      async (jobIds) => {
        const grouped = await original(jobIds);
        await repo.voidTopUp(topUp2.id);
        return grouped;
      },
    );
    await expect(marketplace.abandonTopUp("r1", job.id)).rejects.toThrow(
      /no pending price change top-up/,
    );
    expect(cancelSpy).toHaveBeenCalledWith(intent2.id);
    expect((await repo.getTopUp(topUp2.id))?.status).toBe("void");
  });
});

describe("Grab 前改价 / 取消：托管净额 = job.price 不变式（PR #456 B1）", () => {
  /**
   * 复现 ABA：被测操作读到 job@A 后、读账本时，先插一次改价 A→B，
   * 在 B 的时刻读账本快照，再改回 B→A，把那份快照交回被测操作。条件写
   * 只比 {status, price}，A→B→A 之后条件依然成立。
   */
  function interleaveAbaOnLedgerRead(
    repo: InMemoryRepository,
    marketplace: Marketplace,
    jobId: string,
    prices: { a: number; b: number },
  ) {
    const original = repo.listLedgerEntriesForJob.bind(repo);
    // mockImplementationOnce：插入的两次改价自己读账本时走原实现
    vi.spyOn(repo, "listLedgerEntriesForJob").mockImplementationOnce(
      async (readJobId) => {
        await marketplace.changeJobPrice("r1", jobId, prices.b);
        const snapshot = await original(readJobId);
        await marketplace.changeJobPrice("r1", jobId, prices.a);
        return snapshot;
      },
    );
  }

  /** open Job 的账本不变式：托管净额 = 价格，FEE 净额 = 快照费率算的新价 Fee。 */
  async function expectInvariant(marketplace: Marketplace, jobId: string) {
    const job = await marketplace.getJob(jobId);
    assert(job !== undefined && job.category !== undefined);
    const entries = (await marketplace.getLedger()).filter(
      (e) => e.jobId === jobId,
    );
    const after = balances(entries);
    expect(after.get(`SECURED:${jobId}`)).toBe(job.price);
    expect(after.get("FEE")).toBe(
      serviceFeeFor(job.price, job.category.serviceFeeRate),
    );
  }

  it("cancelJob 读账本时插入 A→B→A 改价：被拒、不多退，不变式成立", async () => {
    const { marketplace, repo, payments } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    interleaveAbaOnLedgerRead(repo, marketplace, job.id, {
      a: 10_000,
      b: 20_000,
    });

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /modified concurrently/,
    );

    const current = await marketplace.getJob(job.id);
    expect(current?.status).toBe("open");
    expect(current?.price).toBe(10_000);
    // 发布 2 笔 + 加价 2 笔 + 降价 2 笔，没有取消的退款分录
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(6);
    await expectInvariant(marketplace, job.id);
    // 网关实收（发布收款意图 10500 + 加价 Top-up PaymentIntent 10500）减去
    // 账本退款 = 当前托管 + Fee
    const charged = payments.paymentIntents.reduce(
      (sum, i) => sum + i.amount,
      0,
    );
    const refunded = entries
      .filter((e) => e.to === "REQUESTER:r1")
      .reduce((sum, e) => sum + e.amount, 0);
    expect(charged - refunded).toBe(10_000 + 500);
  });

  it("changeJobPrice 读账本时插入 A→B→A 改价：被拒、不扣款不记账，不变式成立", async () => {
    const { marketplace, repo, payments } = await setup();
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    interleaveAbaOnLedgerRead(repo, marketplace, job.id, {
      a: 10_000,
      b: 20_000,
    });

    await expect(
      marketplace.changeJobPrice("r1", job.id, 15_000),
    ).rejects.toThrow(/modified concurrently/);

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    // 发布 2 笔 + 插入的加价 2 笔 + 降价 2 笔，被测改价没有写分录
    expect(await marketplace.getLedger()).toHaveLength(6);
    // 只有插入的加价建过 Top-up 的 PI，被测改价没有建（全程没有扣款）
    expect(topUpIntents(payments)).toHaveLength(1);
    await expectInvariant(marketplace, job.id);
  });

  /**
   * 数据异常态：Job 是 open 但账本为空（#694 前旧版本发布时记账失败会
   * 留下这种 Job；现在的结算与记账在同一事务里，正常流程不再产生）。
   * 直接落库构造：未包装的 publishJob 落 pendingPayment，再以空分录
   * 结算成 open。
   */
  async function jobWithEmptyLedger() {
    const ctx = await setup({ instantPayment: false });
    const awaiting = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    await ctx.repo.settleJobPayment(awaiting.id, "succeeded", []);
    const job = await ctx.marketplace.getJob(awaiting.id);
    assert(job !== undefined);
    expect(job.status).toBe("open");
    expect(await ctx.marketplace.getLedger()).toEqual([]);
    return { ...ctx, job };
  }

  it.each([
    { label: "降价", price: 6_000 },
    { label: "加价", price: 20_000 },
  ])("账本为空的 Job 改价被拒（$label）：价格、账本、网关都不动", async ({ price }) => {
    const { marketplace, payments, job } = await jobWithEmptyLedger();

    await expect(
      marketplace.changeJobPrice("r1", job.id, price),
    ).rejects.toThrow(/modified concurrently/);

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toEqual([]);
    // 发布只创建 PaymentIntent，改价也没有扣款
  });

  it("账本为空的 Job 取消被拒：状态、账本、网关都不动", async () => {
    const { marketplace, payments, job } = await jobWithEmptyLedger();

    await expect(marketplace.cancelJob("r1", job.id)).rejects.toThrow(
      /modified concurrently/,
    );

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toEqual([]);
  });

  it("发布时 Fee 那笔没记上的 Job 降价被拒：不凭空记 Service Fee 进账", async () => {
    const { marketplace, repo, payments } = await setup({
      instantPayment: false,
    });
    // 数据异常态（同 jobWithEmptyLedger 的由来）：只记 Secured Amount
    // 那笔、Fee 没记上的 open Job——结算时少给一条 Fee 分录。
    const awaiting = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "plumbing",
    });
    const moved = await repo.settleJobPayment(awaiting.id, "succeeded", [
      {
        at: new Date(NOW),
        from: "REQUESTER:r1",
        to: `SECURED:${awaiting.id}`,
        amount: 10_000,
        jobId: awaiting.id,
        memo: "Secured Amount",
      },
    ]);
    expect(moved).toBe(true);
    const [job] = await marketplace.listOpenJobs();
    assert(job !== undefined);
    expect(await marketplace.getLedger()).toHaveLength(1);

    await expect(
      marketplace.changeJobPrice("r1", job.id, 6_000),
    ).rejects.toThrow(/inconsistent/);

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(1);
    // 发布只创建 PaymentIntent，改价也没有扣款
  });
});

/**
 * 给指定 Worker 造一张有效的 plumber Credential：发到 plumbing 预置的
 * 用例要 Grab 时过 #717 的接单门槛（只读快照 / 费率的用例不 Grab、
 * 不用造）。
 */
async function grantPlumberCredential(
  repo: InMemoryRepository,
  workerId = "w1",
  now = NOW,
) {
  await repo.createWorkerCredential({
    id: `wc-plumber-for-grab-${workerId}`,
    workerId,
    typeId: "plumber",
    licenceNumber: "PL-GRAB",
    photoRef: "photo-plumber-grab",
    status: "verified",
    expiresAt: new Date(now.getTime() + 90 * 24 * 3600_000),
    reviewedBy: "operator-1",
    reviewedAt: now,
    submittedAt: now,
  });
}

/** 发布 → Grab，返回 job 与 Assignment（status = grabbed）。 */
async function grabbedAssignment(options?: SetupOptions) {
  const ctx = await setup(options);
  const job = await ctx.marketplace.publishJob(publishInput("r1"));
  // 关掉立即到账（#2186 的用例）时不包装，publishJob 停在 pendingPayment，
  // 要手动确认付款才能 Grab。
  if (options?.instantPayment === false) {
    await ctx.marketplace.confirmJobPayment(job.id);
  }
  const assignment = await ctx.marketplace.grab("w1", job.id);
  // 签到时间规则（#1541，#1615 调夹具）：最早在 Time Window 开始前 1
  // 小时签到。grab 后拨到开放时刻——仍在窗口开始前，放弃分档、Call-out
  // Fee「签到落在 [start, end] 才计」的口径都不变。不并入 validTimeWindow
  //（改窗口会牵动过期等断言）。
  ctx.clock.set(checkInOpensAt(job.timeWindow));
  return { ...ctx, job, assignment };
}

/**
 * 重新放出的单（#2556）：发布后直接写 reopenedAt 并把 Time Window 结束
 * 延长两小时（命令由 #2557 加），时钟拨到 Time Window 开始之后的
 * REOPEN_GRABBED_AT 再 Grab——grabbedAt 晚于开始，截止才按抢单时刻算。
 */
const REOPEN_GRABBED_AT = new Date("2026-12-09T10:00:00.000Z");
async function reopenedGrabbedAssignment() {
  const ctx = await setup();
  const published = await ctx.marketplace.publishJob(publishInput("r1"));
  const job = {
    ...published,
    reopenedAt: new Date("2026-12-09T09:00:00.000Z"),
    timeWindow: {
      start: published.timeWindow.start,
      end: new Date("2026-12-09T14:00:00.000Z"),
    },
  };
  await ctx.repo.updateJob(job);
  ctx.clock.set(REOPEN_GRABBED_AT);
  const assignment = await ctx.marketplace.grab("w1", job.id);
  return { ...ctx, job, assignment };
}

/** 发布 → Grab → Check-in → 提交 Completion Evidence（status = evidenceSubmitted）。 */
async function submittedAssignment(options?: SetupOptions) {
  const ctx = await grabbedAssignment(options);
  // advanceToNow 的剩 12 小时提醒要查 Requester 的手机号（#104），
  // r1 得是真实用户
  await ctx.repo.createUser({
    id: "r1",
    phone: "+64210000001",
    role: "requester",
  });
  await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
    // 完工照片按 Category 最少张数检查（#405）：预置类目默认 2 张
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
    note: { text: "Fridge moved.", lang: "en" },
  });
  return ctx;
}

/** 发布 → Grab → Check-in → 提交 → 第一次打回（status = rejected，#103）。 */
async function rejectedAssignment(options?: SetupOptions) {
  const ctx = await submittedAssignment(options);
  const rejected = await ctx.marketplace.reject("r1", ctx.assignment.id, {
    reason: { text: "Fridge door is scratched.", lang: "en" },
    photos: ["rejection-photo-bytes"],
  });
  return { ...ctx, rejected };
}

/** 发布后的账本条数（Secured Amount + Service Fee 两笔）。 */
const LEDGER_AFTER_PUBLISH = 2;

/** 零费率单发布后的账本条数（FEE-009：Service Fee 为 0 不写，只有
 * Secured Amount 一笔）。 */
const LEDGER_AFTER_PUBLISH_ZERO_FEE = 1;

/**
 * 可控的照片存储：arm() 之后的第一次 put 停在闸门上等 release()，
 * 其余 put 直通。blockedPutStarted 在那次 put 进入时兑现，用来确定
 * 「慢请求已经读到 current、正在上传」之后再放其他并发操作。复现
 * PR review 指出的 ABA：照片上传慢的打回请求会与之后的打回、Worker
 * 重交并发。
 */
function gatedPhotoStore() {
  const inner = new InMemoryPhotoStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markBlockedPut!: () => void;
  const blockedPutStarted = new Promise<void>((resolve) => {
    markBlockedPut = resolve;
  });
  let armed = false;
  let blocked = false;
  const store: PhotoStore = {
    put(data, contentType) {
      if (armed && !blocked) {
        blocked = true;
        markBlockedPut();
        return gate.then(() => inner.put(data, contentType));
      }
      return inner.put(data, contentType);
    },
    get(ref) {
      return inner.get(ref);
    },
    delete(ref) {
      return inner.delete(ref);
    },
  };
  return { store, arm: () => (armed = true), release, blockedPutStarted };
}


describe("checkIn / submitCompletionEvidence / accept", () => {

  it("正常路径：grabbed → checkedIn → evidenceSubmitted → accepted 逐步推进", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    expect(assignment.status).toBe("grabbed");

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.beforePhotoRefs).toEqual(["photo-1"]);
    expect(checkedIn.workerId).toBe("w1");

    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved downstairs.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence).toEqual({
      photoRefs: ["photo-2", "photo-3"],
      // 拍摄时间随照片存进 evidence（#412）：withCapture 取当前时钟，
      // grab 后已拨到签到开放时刻（#1615 调夹具）
      photoCapturedAt: [CHECK_IN_OPEN_AT, CHECK_IN_OPEN_AT],
      note: { text: "Fridge moved downstairs.", lang: "en" },
      submittedAt: CHECK_IN_OPEN_AT,
    });
    expect(submitted.beforePhotoRefs).toEqual(["photo-1"]);

    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.status).toBe("accepted");
    // 之前的字段不被覆盖
    expect(accepted.beforePhotoRefs).toEqual(["photo-1"]);
    expect(accepted.evidence?.note).toEqual({
      text: "Fridge moved downstairs.",
      lang: "en",
    });
    // 不传操作成员（seed / e2e 夹具这类两参调用）：不写键，与旧数据的
    // 读回一致（#3797 拆 2）。
    expect("acceptedBy" in accepted).toBe(false);
  });

  it("手动验收记录操作成员（#3797 拆 2）：传 actorId 时写 acceptedBy，与验收同一次写入、读回一致；不传时不写键", async () => {
    const { marketplace, repo, assignment, clock } = await submittedAssignment();

    const accepted = await marketplace.accept(
      "r1",
      assignment.id,
      "member-b",
    );
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedBy).toBe("member-b");
    expect("acceptedBy" in accepted).toBe(true);
    // 记的是动手验收的 Member（第 3 参），不是验收方 requesterId：企业单
    // 的 requesterId 是 orgId（ADR 0007）。
    expect(accepted.acceptedBy).not.toBe("r1");
    expect(accepted.requesterId).toBe("r1");
    // 与验收写在同一次 transitionAssignmentWithEntries 里：重新读回也带着
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.status).toBe("accepted");
    expect(stored?.acceptanceMethod).toBe("manual");
    expect(stored?.acceptedAt).toEqual(clock.now());
    expect(stored?.acceptedBy).toBe("member-b");
    // 记操作成员不改变验收本身的资金结果：照旧记一笔 Acceptance。
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
  });

  it("提交 Completion Evidence 后通知 Requester（#104 验收标准①）", async () => {
    const { marketplace, repo, notifier, clock, job, assignment } =
      await grabbedAssignment();
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    clock.advance(60 * 1000);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    // Grab 已通知过 r1 一次；提交完工要再通知一次，事件带 jobId 与
    // assignmentId，别的不带（#27）
    const toRequester = notifier.items.filter((n) => n.userId === "r1");
    expect(toRequester).toHaveLength(2);
    expect(toRequester.map((n) => n.event)).toEqual([
      { kind: "jobGrabbed", jobId: job.id },
      {
        kind: "evidenceSubmitted",
        jobId: job.id,
        assignmentId: assignment.id,
      },
    ]);
  });

  // 重复请求由状态转移拒绝（#1851）：抛错、状态与已存数据不变，也不给
  // Requester 再发一次通知。
  it("重复 checkIn 被拒：状态与 Before Photo 不变，不重复通知 Requester", async () => {
    const { marketplace, repo, notifier, assignment } = await grabbedAssignment();
    // advanceToNow 的提醒要查 Requester 的手机号（#104），r1 得是真实用户
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const notificationsBefore = notifier.items.filter(
      (n) => n.userId === "r1",
    ).length;

    await expect(
      marketplace.checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("another-before-photo")],
      }),
    ).rejects.toThrow(/cannot be checked in/);

    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.status).toBe("checkedIn");
    expect(stored?.beforePhotoRefs).toEqual(["photo-1"]);
    expect(notifier.items.filter((n) => n.userId === "r1")).toHaveLength(
      notificationsBefore,
    );
  });

  it("重复 submitCompletionEvidence 被拒：状态与已存凭证不变，不重复通知 Requester", async () => {
    const { marketplace, repo, notifier, clock, assignment } =
      await grabbedAssignment();
    await repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    clock.advance(60 * 1000);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.status).toBe("evidenceSubmitted");
    const notificationsBefore = notifier.items.filter(
      (n) => n.userId === "r1",
    ).length;

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("more-photo-1"), withCapture("more-photo-2")],
        note: { text: "Second submission.", lang: "en" },
      }),
    ).rejects.toThrow(/cannot receive completion evidence/);

    const after = await repo.getAssignment(assignment.id);
    expect(after?.status).toBe("evidenceSubmitted");
    // 已存凭证（照片、拍摄时间、说明）原样不动。
    expect(after?.evidence).toEqual(stored?.evidence);
    expect(notifier.items.filter((n) => n.userId === "r1")).toHaveLength(
      notificationsBefore,
    );
  });

  it("通知写入失败不影响提交凭证：状态照常推进到 evidenceSubmitted，错误只记一条日志且不带错误文本（#536）", async () => {
    // 从 Grab 起就用会失败的 Notifier：两步的通知都失败，主流程不受影响
    const { marketplace, clock, assignment } = await grabbedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(60 * 1000);
    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    expect(next.status).toBe("evidenceSubmitted");
    expect(error).toHaveBeenCalledTimes(1);
    // 日志只有 kind 和 id，没有错误 message
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  // #3890（同 #3874 的 Grab）：查通知收件人（recipientsFor）在提交凭证
  // 的条件更新提交之后，高并发下撞上连接池超时 / 锁超时时凭证已经提交。
  // 这一步同样兜住：提交结果不变，只记一条日志（口径同 #536：只带
  // error.name）。不兜的话 Worker 看到的是提交失败，而 Assignment 其实
  // 已经是 evidenceSubmitted。
  it("查通知收件人失败不影响提交凭证：状态照常推进到 evidenceSubmitted，错误只记一条日志且不带错误文本（#3890）", async () => {
    const repo = new GetOrganizationFailsRepo();
    // 夹具里的 Grab 也会查收件人失败并记一条 jobGrabbed 日志（#3874）：
    // spy 要在夹具和 Check-in 跑完之后再装，「恰好一条」才是这次提交的日志
    const { marketplace, clock, notifier, assignment } =
      await grabbedAssignment({ repo });
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(60 * 1000);
    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    expect(next.status).toBe("evidenceSubmitted");
    // 库里的 Assignment 与返回的一致（凭证已存、状态已转移）
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
    expect(next.evidence?.submittedAt).toEqual(clock.now());
    // 收件人没查到，没有通知可发
    expect(notifier.items).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志完整比对：kind + Assignment id + error.name，不带错误 message
    expect(error.mock.calls).toEqual([
      [`notification evidenceSubmitted ${assignment.id}: Error`],
    ]);
    error.mockRestore();
  });

  it("每步的时间戳来自时钟：checkedInAt / submittedAt / acceptedAt 递增", async () => {
    const { marketplace, clock, assignment } = await grabbedAssignment();
    const minute = 60 * 1000;

    // grab 后时钟已在签到开放时刻（#1615 调夹具），每步再前进 1 分钟
    clock.advance(minute);
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.checkedInAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + minute,
    );

    clock.advance(minute);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Done", lang: "en" },
      },
    );
    expect(submitted.evidence?.submittedAt.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 2 * minute,
    );

    clock.advance(minute);
    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.acceptedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 3 * minute,
    );
  });

  it("带定位的 Check-in 与提交：坐标 4 位小数、精度取整、采集时间保存，仓库读回字段在", async () => {
    const { marketplace, clock, assignment } = await grabbedAssignment();
    const minute = 60 * 1000;
    const checkInFix = {
      lat: -36.848461,
      lng: 174.763331,
      accuracyM: 12.6,
      capturedAt: new Date(NOW.getTime() + 30_000),
    };
    const evidenceFix = {
      lat: -41.28646,
      lng: 174.77623,
      accuracyM: 0,
      capturedAt: new Date(NOW.getTime() + 90_000),
    };

    clock.advance(minute);
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: checkInFix,
    });
    expect(checkedIn.checkInLocation).toEqual({
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 13,
      capturedAt: checkInFix.capturedAt,
    });

    clock.advance(minute);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
        location: evidenceFix,
      },
    );
    expect(submitted.evidence?.location).toEqual({
      lat: -41.2865,
      lng: 174.7762,
      accuracyM: 0,
      capturedAt: evidenceFix.capturedAt,
    });

    // fake 仓库读回的是深拷贝，定位字段原样在
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.checkInLocation).toEqual({
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 13,
      capturedAt: checkInFix.capturedAt,
    });
    expect(stored?.evidence?.location).toEqual({
      lat: -41.2865,
      lng: 174.7762,
      accuracyM: 0,
      capturedAt: evidenceFix.capturedAt,
    });
  });

  it("定位在精度上限与采集时间容差内的设备误差照收：原样规范化、不加标记（#240）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    const checkInFix = {
      lat: -36.848461,
      lng: 174.763331,
      accuracyM: 99999.6,
      // 设备时钟略快：超前但在 24h 容差内
      capturedAt: new Date(NOW.getTime() + 23 * 60 * 60 * 1000),
    };
    const evidenceFix = {
      lat: -41.28646,
      lng: 174.77623,
      accuracyM: 0,
      // 定位偏旧（缓存的定位）：照收不拒
      capturedAt: new Date("2000-01-01T00:00:00.000Z"),
    };

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: checkInFix,
    });
    expect(checkedIn.checkInLocation).toEqual({
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 100000,
      capturedAt: checkInFix.capturedAt,
    });

    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
        location: evidenceFix,
      },
    );
    expect(submitted.evidence?.location).toEqual({
      lat: -41.2865,
      lng: 174.7762,
      accuracyM: 0,
      capturedAt: evidenceFix.capturedAt,
    });
  });

  it("采集时间容差按注入的时钟判断，不看真实时间（#241 评审）", async () => {
    const { marketplace, clock } = await setup();
    // Time Window 跟着时钟一起放到远未来：#2547 起 Check-in 有 No-show
    // 截止（Time Window 开始 + 宽限），窗口留在 2026 的话 2999 的签到会
    // 被截止规则先拒，测不到容差口径。发布时刻同样拨到远未来（发布
    // 校验 start 不得早于当前时刻、不得晚于 60 天后），签到落在
    // [opensAt, 截止) 内，宽限默认 30 分钟够用。
    clock.set(new Date("2999-05-30T08:00:00.000Z"));
    const farWindow = {
      start: new Date("2999-06-01T09:00:00.000Z"),
      end: new Date("2999-06-01T12:00:00.000Z"),
    };
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: farWindow,
    });
    const assignment = await marketplace.grab("w1", job.id);
    // 把 FakeClock 拨到远未来再提交：capturedAt 按真实时间（2026 年）算
    // 超出 +10 分钟容差、该被拒；按注入的时钟算合法。实现里把 clock.now()
    // 换成 new Date() 的话这条会红（整单拒绝），从而锁住「必须用注入的
    // 时钟」。
    clock.set(checkInOpensAt(farWindow));
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: new Date(clock.now().getTime() + 30_000),
      },
    });
    expect(checkedIn.checkInLocation?.capturedAt.getTime()).toBe(
      clock.now().getTime() + 30_000,
    );

    clock.advance(60 * 1000);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
        location: {
          lat: -41.28646,
          lng: 174.77623,
          accuracyM: 0,
          capturedAt: new Date(clock.now().getTime() + 90_000),
        },
      },
    );
    expect(submitted.evidence?.location?.capturedAt.getTime()).toBe(
      clock.now().getTime() + 90_000,
    );
  });

  it("不带定位照常 Check-in / 提交：checkInLocation 与 evidence.location 字段不存在（未提供定位）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn).not.toHaveProperty("checkInLocation");

    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence).not.toHaveProperty("location");

    // 仓库里的形状一致：「未提供定位」就是没有这个键
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored).not.toHaveProperty("checkInLocation");
    expect(stored?.evidence).not.toHaveProperty("location");
  });

  it("对象形式照片、contentType 在白名单内：put 收到该类型（#319）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [
        {
          data: new Uint8Array([1, 2, 3]),
          contentType: "image/png",
          capturedAt: activeClock.now(),
        },
      ],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        {
          data: new Uint8Array([4, 5]),
          contentType: "image/png",
          capturedAt: activeClock.now(),
        },
        withCapture("after-photo-bytes"),
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });

    expect(photos.puts.map((put) => put.contentType)).toEqual([
      "image/png",
      "image/png",
      undefined,
    ]);
  });

  it("对象形式照片、contentType 不在白名单：put 收到 undefined（#319）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [
        {
          data: new Uint8Array([1, 2, 3]),
          contentType: "text/html",
          capturedAt: activeClock.now(),
        },
      ],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        {
          data: new Uint8Array([4, 5]),
          contentType: "text/html",
          capturedAt: activeClock.now(),
        },
        withCapture("after-photo-bytes"),
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });

    expect(photos.puts.map((put) => put.contentType)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("定位非法被拒：不上传照片、不推进状态、不记账（#165：传了但不合法整单拒绝）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    const baseFix = () => ({
      lat: -36.848461,
      lng: 174.763331,
      accuracyM: 12.6,
      capturedAt: new Date(NOW.getTime() + 30_000),
    });
    const invalidLocations = [
      { label: "纬度超上界", ...baseFix(), lat: 90.00001 },
      { label: "纬度超下界", ...baseFix(), lat: -90.00001 },
      { label: "经度超上界", ...baseFix(), lng: 180.00001 },
      { label: "经度超下界", ...baseFix(), lng: -180.00001 },
      { label: "精度为负", ...baseFix(), accuracyM: -1 },
      { label: "纬度 NaN", ...baseFix(), lat: Number.NaN },
      { label: "经度 Infinity", ...baseFix(), lng: Number.POSITIVE_INFINITY },
      { label: "纬度是字符串数字", ...baseFix(), lat: "-36.848" },
      { label: "经度是数组", ...baseFix(), lng: [174.76] },
      { label: "采集时间是 Invalid Date", ...baseFix(), capturedAt: new Date("x") },
      { label: "采集时间是 ISO 字符串", ...baseFix(), capturedAt: "2026-12-08T08:00:00.000Z" },
      { label: "精度 1e300 米（超上限，#240）", ...baseFix(), accuracyM: 1e300 },
      {
        label: "采集时间公元 275760 年（超容差，#240）",
        ...baseFix(),
        capturedAt: new Date(8.64e15),
      },
      {
        label: "采集时间早于 1970-01-01（超出 timestamptz 落库范围，#241 评审）",
        ...baseFix(),
        capturedAt: new Date(-8.64e15),
      },
    ];
    for (const { label: _label, ...location } of invalidLocations) {
      await expect(
        marketplace.checkIn("w1", assignment.id, {
          beforePhotos: [withCapture("before-photo-bytes")],
          location,
        }),
      ).rejects.toThrow(/location\./);
      expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
        "grabbed",
      );
    }
    expect(photos.puts).toEqual([]);

    // Check-in 成功后，非法定位同样挡住 Completion Evidence（含 Rework 重交前的状态）
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    for (const { label: _label, ...location } of invalidLocations) {
      await expect(
        marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
          note: { text: "Fridge moved.", lang: "en" },
          location,
        }),
      ).rejects.toThrow(/location\./);
      expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
        "checkedIn",
      );
    }
    // 只有 Check-in 那一张照片上传了
    expect(photos.puts).toHaveLength(1);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("完工照片少于 Category 最少张数被拒：不上传照片、不推进状态（#405）", async () => {
    const { marketplace, repo, photos, job, assignment } =
      await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    // publishInput 的类目（general-repair 展开）没有改 minPhotos，默认 2
    expect((await repo.getJob(job.id))?.category?.minPhotos).toBe(2);

    const rejected = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("only-one-completion-photo")],
        note: { text: "Fridge moved.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejected)).toBe(true);
    expect(
      isEvidenceRejectedError(rejected) ? rejected.code : undefined,
    ).toBe("tooFewPhotos");

    // 不上传照片、状态与 evidence 都不变
    expect(photos.puts).toHaveLength(1); // 只有 Check-in 的 Before Photo
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after?.evidence).toBeUndefined();
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Job 没有 Category 快照时按默认下限 2 张：1 张被拒、2 张通过（#405）", async () => {
    const { marketplace, repo, photos, clock } = await setup();
    const legacy = await repo.saveJob({
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
    });
    // 先断言前提：直存的旧 Job 确实没有 Category 快照，走的是
    // `?? DEFAULT_MIN_PHOTOS` 的兜底，不是预置的 minPhotos。
    expect((await repo.getJob(legacy.id))?.category).toBeUndefined();

    // Core 的 grab 不检查 category（#387），旧 Job 照常可抢、签到。
    const assignment = await marketplace.grab("w1", legacy.id);
    clock.set(checkInOpensAt(legacy.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const rejected = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("only-one-completion-photo")],
        note: { text: "Fridge moved.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejected)).toBe(true);
    expect(
      isEvidenceRejectedError(rejected) ? rejected.code : undefined,
    ).toBe("tooFewPhotos");

    // 按默认 2 张拒绝：不上传照片、不推进状态（直存的 Job 没有账本
    // 记录，不套用 LEDGER_AFTER_PUBLISH）。
    expect(photos.puts).toHaveLength(1); // 只有 Check-in 的 Before Photo
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after?.evidence).toBeUndefined();

    // 补到默认下限 2 张后通过。
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture("completion-photo-1"),
        withCapture("completion-photo-2"),
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    const accepted = await marketplace.getAssignment(assignment.id);
    expect(accepted?.status).toBe("evidenceSubmitted");
    expect(accepted?.evidence).toBeDefined();
  });

  // 完工说明的 Core 层校验（#753）：与打回理由同一道底线（非空、无控制
  // 字符），但说明是多行文本，TAB/LF/CR 放行（口径同 Variation 说明）。
  // 拒绝时不上传照片、不推进状态。
  it.each([
    { label: "NUL 夹在说明里", note: { text: "a\u0000b", lang: "en" } },
    { label: "说明只有空白", note: { text: "  \t ", lang: "en" } },
    { label: "说明不是对象", note: "Fridge moved." },
    { label: "text 不是字符串", note: { text: 42, lang: "en" } },
  ])(
    "完工说明不合法（$label）被拒：不上传照片、不推进状态（#753）",
    async ({ note }) => {
      const { marketplace, photos, assignment } = await grabbedAssignment();

      await marketplace.checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      });

      await expect(
        marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
          // note 的类型是 LocalizedText，恶意形状经 as 直接入参（外部
          // 输入不靠类型系统把关，正是本票要堵的口子）
          note: note as { text: string; lang: string },
        }),
      ).rejects.toThrow(/completion note/);

      // 不上传照片、状态与 evidence 都不变（仍只有 Check-in 的 Before Photo）
      expect(photos.puts).toHaveLength(1);
      const after = await marketplace.getAssignment(assignment.id);
      expect(after?.status).toBe("checkedIn");
      expect(after?.evidence).toBeUndefined();
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    },
  );

  it("多行完工说明放行：TAB/LF/CR 不在 Core 拒绝之列，存储不 trim（#753）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    // 首尾空白 + 换行 + TAB 缩进：校验只看底线，存储值原样保留
    const noteText = " Fridge moved:\n\t- doors reattached\n ";
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: noteText, lang: "en" },
      },
    );

    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence?.note.text).toBe(noteText);
  });

  it(`完工照片超过 ${MAX_PHOTOS} 张被拒：不上传照片、不推进状态（#138）`, async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const tooMany = Array.from(
      { length: MAX_PHOTOS + 1 },
      (_, index) => `after-photo-${index}`,
    );
    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: tooMany,
        note: { text: "Fridge moved.", lang: "en" },
      }),
    ).rejects.toThrow(/photos/);

    // 超限的张数一张都不上传（仍只有 Check-in 的 Before Photo）
    expect(photos.puts).toHaveLength(1);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after?.evidence).toBeUndefined();
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("完工 photos 夹着非照片载荷被拒：任何上传发生之前整单拒绝（#138）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    // 夹着的非法元素若在上传循环里才暴露，前几张已经上传、留下孤儿照片
    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: ["after-photo-bytes-1", 123, "after-photo-bytes-2"],
        note: { text: "Fridge moved.", lang: "en" },
      } as unknown as Parameters<Marketplace["submitCompletionEvidence"]>[2]),
    ).rejects.toThrow(/photos/);

    expect(photos.puts).toHaveLength(1); // 只有 Check-in 的 Before Photo
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after?.evidence).toBeUndefined();
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it(`恰好 ${MAX_PHOTOS} 张对象形式照片能提交成功（#138）`, async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    // worker 路由的实际形状：{ data, contentType, capturedAt }
    const next = await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: Array.from({ length: MAX_PHOTOS }, (_, index) => ({
        data: new Uint8Array([index + 1]),
        contentType: "image/jpeg",
        capturedAt: activeClock.now(),
      })),
      note: { text: "Fridge moved.", lang: "en" },
    });
    expect(next.status).toBe("evidenceSubmitted");
    expect(
      (await marketplace.getAssignment(assignment.id))?.evidence?.photoRefs,
    ).toHaveLength(MAX_PHOTOS);
    // Check-in 1 张 + 完工 MAX_PHOTOS 张
    expect(photos.puts).toHaveLength(MAX_PHOTOS + 1);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Check-in 交 0 张 Before Photo 被拒：抛 tooFewPhotos、不上传、不推进状态（#408）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    const rejected = await marketplace
      .checkIn("w1", assignment.id, { beforePhotos: [] })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejected)).toBe(true);
    expect(
      isEvidenceRejectedError(rejected) ? rejected.code : undefined,
    ).toBe("tooFewPhotos");

    // 不上传照片、状态不变
    expect(photos.puts).toEqual([]);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it(`Check-in 的 Before Photo 超过 ${MAX_PHOTOS} 张被拒：不上传照片、不推进状态（#1404）`, async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    const tooMany = Array.from({ length: MAX_PHOTOS + 1 }, (_, index) =>
      withCapture(`before-photo-${index}`),
    );
    await expect(
      marketplace.checkIn("w1", assignment.id, { beforePhotos: tooMany }),
    ).rejects.toThrow(/before photos/);

    // 超限的张数一张都不上传、状态仍是 grabbed、账本不变
    expect(photos.puts).toEqual([]);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it(`Check-in 恰好 ${MAX_PHOTOS} 张 Before Photo 能签到成功（#1404）`, async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    const next = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: Array.from({ length: MAX_PHOTOS }, (_, index) =>
        withCapture(new Uint8Array([index + 1])),
      ),
    });
    expect(next.status).toBe("checkedIn");
    expect(next.beforePhotoRefs).toHaveLength(MAX_PHOTOS);
    expect(next.beforePhotoRefs).toEqual(photos.puts.map((put) => put.ref));
    expect(photos.puts).toHaveLength(MAX_PHOTOS);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("照片拍摄时间越界被拒：抛 capturedOutOfWindow、不上传、不推进状态、不记账（#409）", async () => {
    const { marketplace, photos, assignment, clock } = await grabbedAssignment();

    // grabbedAt 是 NOW；签到开放时刻（#1615 调夹具）再拨后 1 小时提交，
    // 有效期间是 [grabbedAt − 10min, 提交时刻 + 10min]（#20 人工决定 Q2）
    clock.advance(60 * 60 * 1000);
    const submitAt = clock.now();
    const outOfWindowCapturedAt = [
      { label: "比下界早 1ms", capturedAt: new Date(NOW.getTime() - CAPTURE_TOLERANCE_MS - 1) },
      { label: "比上界晚 1ms", capturedAt: new Date(submitAt.getTime() + CAPTURE_TOLERANCE_MS + 1) },
      { label: "Invalid Date", capturedAt: new Date(Number.NaN) },
      { label: "ISO 字符串（非 Date）", capturedAt: "2026-12-08T08:30:00.000Z" },
    ];
    for (const { label: _label, capturedAt } of outOfWindowCapturedAt) {
      const rejected = await marketplace
        .checkIn("w1", assignment.id, {
          beforePhotos: [{ data: new Uint8Array([1]), capturedAt }],
        })
        .catch((error: unknown) => error);
      expect(isEvidenceRejectedError(rejected)).toBe(true);
      expect(
        isEvidenceRejectedError(rejected) ? rejected.code : undefined,
      ).toBe("capturedOutOfWindow");
    }

    // 不上传照片、状态不变、不记账
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);

    // Check-in 成功后，Completion Evidence 同样核对：第二张越界整单拒绝
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [{ data: new Uint8Array([1]), capturedAt: new Date(NOW.getTime() + 30 * 60 * 1000) }],
    });
    const rejectedEvidence = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [
          { data: new Uint8Array([2]), capturedAt: NOW },
          { data: new Uint8Array([3]), capturedAt: new Date(Number.NaN) },
        ],
        note: { text: "Fridge moved.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejectedEvidence)).toBe(true);
    expect(
      isEvidenceRejectedError(rejectedEvidence) ? rejectedEvidence.code : undefined,
    ).toBe("capturedOutOfWindow");

    // 只有 Check-in 的 Before Photo 上传了，状态不变、不记账
    expect(photos.puts).toHaveLength(1);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "checkedIn",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("定位与拍摄时间同时非法：抛的是 capturedOutOfWindow（核对在前，#409）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [
          { data: new Uint8Array([1]), capturedAt: new Date("2020-01-01T00:00:00.000Z") },
        ],
        location: { lat: 90.00001, lng: 174.763331, accuracyM: 12.6, capturedAt: new Date(NOW.getTime() + 30_000) },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejected)).toBe(true);
    expect(
      isEvidenceRejectedError(rejected) ? rejected.code : undefined,
    ).toBe("capturedOutOfWindow");
    expect(photos.puts).toEqual([]);
    // 被拒时不留写入：拍摄时间也不落库（核对在上传、推进状态之前）
    expect((await marketplace.getAssignment(assignment.id))?.beforePhotoCapturedAt).toBeUndefined();
  });

  it("签到早于开放时刻 1ms 被拒：抛 CheckInTooEarlyError（opensAt = start − 1h）、不上传、不推进、不记账、不通知（#1618）", async () => {
    const { marketplace, photos, assignment, clock, job, notifier } =
      await grabbedAssignment();

    // grabbedAssignment 已把时钟拨到开放时刻（start 前 1 小时）：往回
    // 1ms 即过早。照片用 withCapture（拍摄时间取当前时钟）：核对顺序
    // 上时间窗检查在照片校验之前，早到的签到抛的是 CheckInTooEarlyError
    // 而不是照片错误。
    clock.set(new Date(CHECK_IN_OPEN_AT.getTime() - 1));
    const notificationsBefore = notifier.items.length;
    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(isCheckInTooEarlyError(rejected)).toBe(true);
    expect(
      isCheckInTooEarlyError(rejected) ? rejected.opensAt.getTime() : undefined,
    ).toBe(job.timeWindow.start.getTime() - 3_600_000);

    // 不上传照片、状态不变、不记账、不通知
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("送货类 Job 早于开放时刻 1ms 取货被拒：同一个 checkIn 抛 CheckInTooEarlyError、不上传、不推进、不记账、不通知（#1849）", async () => {
    const { marketplace, clock, photos, notifier } = await setup();

    // 送货单照 #690 的取货用例造：publishJob（delivery 字段齐全）→ grab。
    const job = await marketplace.publishJob(deliveryInput());
    const grabbed = await marketplace.grab("w1", job.id);
    // 空过保险：这张单确实是送货类（提货单号在），取货走的就是 checkIn。
    expect(job.pickupReference).toBe("PM-48213");

    // 同一条签到时间规则（GLOSSARY：送货类最早可取货时间同 Check-in）：
    // 时钟拨到开放时刻前 1ms 即过早。核对在照片校验之前，抛的是
    // CheckInTooEarlyError 而不是照片错误。
    clock.set(new Date(checkInOpensAt(job.timeWindow).getTime() - 1));
    const notificationsBefore = notifier.items.length;
    const rejected = await marketplace
      .checkIn("w1", grabbed.id, {
        beforePhotos: [withCapture("pickup-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(isCheckInTooEarlyError(rejected)).toBe(true);
    expect(
      isCheckInTooEarlyError(rejected) ? rejected.opensAt.getTime() : undefined,
    ).toBe(job.timeWindow.start.getTime() - 3_600_000);

    // 不上传照片、状态不变、不记账、不通知
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(grabbed.id))?.status).toBe(
      "grabbed",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("恰好在开放时刻（Time Window 开始前 1 小时）签到放行（#1618）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    // grabbedAssignment 的时钟已在开放时刻：不拨，直接签到
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(CHECK_IN_OPEN_AT.getTime());
  });

  it("截止前 1ms 签到成功：Category 没配宽限，按默认 30 分钟算（#2547）", async () => {
    const { marketplace, assignment, clock, job } = await grabbedAssignment();

    // 测试窗口 08:00–12:00Z、默认宽限 30 分钟：截止 = 08:30Z
    const deadline = noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES);
    expect(deadline.getTime()).toBe(
      new Date("2026-12-09T08:30:00.000Z").getTime(),
    );
    clock.set(new Date(deadline.getTime() - 1));

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(deadline.getTime() - 1);
  });

  it("重新放出的单截止前 1ms 签到成功：截止 = grabbedAt + 60 分钟 + 默认宽限 30 分钟，晚于 Time Window 开始 + 宽限（#2556）", async () => {
    const { marketplace, assignment, clock, job } =
      await reopenedGrabbedAssignment();
    expect(assignment.grabbedAt.getTime()).toBe(REOPEN_GRABBED_AT.getTime());

    // 10:00Z 抢单 + 60 + 30 = 11:30Z；原规则（08:00Z + 30）早已过去
    const deadline = noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES);
    expect(deadline.getTime()).toBe(
      new Date("2026-12-09T11:30:00.000Z").getTime(),
    );
    clock.set(new Date(deadline.getTime() - 1));

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(deadline.getTime() - 1);
  });

  it("重新放出的单到 grabbedAt + 60 分钟 + 宽限整点签到被拒：抛 CheckInPastNoShowDeadlineError、不上传、不推进（#2556）", async () => {
    const { marketplace, photos, assignment, clock } =
      await reopenedGrabbedAssignment();
    const deadline = new Date("2026-12-09T11:30:00.000Z");
    clock.set(deadline);

    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(rejected instanceof CheckInPastNoShowDeadlineError).toBe(true);
    expect(
      rejected instanceof Error ? rejected.message : undefined,
    ).toBe(`check-in deadline passed at ${deadline.toISOString()}`);
    expect(photos.puts).toEqual([]);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(after?.checkedInAt).toBeUndefined();
    expect(after?.noShowAt).toBeUndefined();
  });

  it("截止整点签到被拒：抛 CheckInPastNoShowDeadlineError、不上传、不推进、不写定位（#2547）", async () => {
    const { marketplace, photos, assignment, clock, job } =
      await grabbedAssignment();

    const deadline = noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES);
    clock.set(deadline);
    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
        location: {
          lat: -36.848461,
          lng: 174.763331,
          accuracyM: 12.6,
          capturedAt: clock.now(),
        },
      })
      .catch((error: unknown) => error);
    expect(isCheckInPastNoShowDeadlineError(rejected)).toBe(true);
    expect(
      isCheckInPastNoShowDeadlineError(rejected)
        ? rejected.deadline.getTime()
        : undefined,
    ).toBe(deadline.getTime());
    // 固定 message 完整比对（#1096）
    expect(
      rejected instanceof Error ? rejected.message : undefined,
    ).toBe(`check-in deadline passed at ${deadline.toISOString()}`);
    expect(rejected instanceof CheckInPastNoShowDeadlineError).toBe(true);

    // 不上传照片、状态与签到字段不变、不写定位、规则也没被顺手触发
    expect(photos.puts).toEqual([]);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(after?.checkedInAt).toBeUndefined();
    expect(after?.beforePhotoRefs).toBeUndefined();
    expect(after?.checkInLocation).toBeUndefined();
    expect(after?.noShowAt).toBeUndefined();
  });

  it("截止读 Category 当前宽限：发布后改成 60 分钟，默认截止（+30）时签到放行、+60 整点被拒（#2547，#2533 D2）", async () => {
    const { marketplace, repo, assignment, clock, job } =
      await grabbedAssignment();
    const categoryId = job.category?.categoryId;
    if (categoryId === undefined) throw new Error("fixture job has no category");
    const category = await repo.getCategory(categoryId);
    if (category === undefined) throw new Error("preset category missing");
    // 发布、Grab 之后才改：签到读 Category 当前值、不读 Job 快照，与 noShowRule 一致
    await repo.saveCategory({ ...category, noShowGraceMinutes: 60 });

    const deadline60 = noShowDeadline(job, assignment, 60);
    clock.set(new Date(deadline60.getTime()));
    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(
      isCheckInPastNoShowDeadlineError(rejected)
        ? rejected.deadline.getTime()
        : undefined,
    ).toBe(deadline60.getTime());

    // 默认 30 分钟的截止已过，但 Category 配了 60：仍在宽限内，签到放行
    const at = new Date(
      noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES).getTime(),
    );
    clock.set(at);
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(at.getTime());
  });

  it("No-show 判定后再签到被拒：withdrawn 状态下抛 CheckInPastNoShowDeadlineError，不是普通 Error（#2547）", async () => {
    const { marketplace, repo, notifier, photos, assignment, clock, job } =
      await grabbedAssignment();

    // 推进一轮判定（09:00 已过 08:30Z 截止）：status 转 withdrawn、写 noShowAt
    const judgedAt = new Date("2026-12-09T09:00:00.000Z");
    clock.set(judgedAt);
    await noShowRule({ repo, notifier })(clock.now());
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());

    // 判定后签到：抛固定错误（不落到「in status withdrawn」的普通 Error）
    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(isCheckInPastNoShowDeadlineError(rejected)).toBe(true);
    expect(
      isCheckInPastNoShowDeadlineError(rejected)
        ? rejected.deadline.getTime()
        : undefined,
    ).toBe(noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES).getTime());
    expect(photos.puts).toEqual([]);
  });

  it("送货类 Job 截止前 1ms 取货成功：宽限按默认 30 分钟算（#2547）", async () => {
    const { marketplace, clock } = await setup();

    const job = await marketplace.publishJob(deliveryInput());
    const grabbed = await marketplace.grab("w1", job.id);

    const deadline = noShowDeadline(job, grabbed, DEFAULT_NO_SHOW_GRACE_MINUTES);
    clock.set(new Date(deadline.getTime() - 1));
    const checkedIn = await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("pickup-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(deadline.getTime() - 1);
  });

  it("送货类 Job 截止整点取货被拒：同一个 checkIn 抛 CheckInPastNoShowDeadlineError（#2547）", async () => {
    const { marketplace, photos, clock } = await setup();

    const job = await marketplace.publishJob(deliveryInput());
    const grabbed = await marketplace.grab("w1", job.id);

    const deadline = noShowDeadline(job, grabbed, DEFAULT_NO_SHOW_GRACE_MINUTES);
    clock.set(deadline);
    const rejected = await marketplace
      .checkIn("w1", grabbed.id, {
        beforePhotos: [withCapture("pickup-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(isCheckInPastNoShowDeadlineError(rejected)).toBe(true);
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(grabbed.id))?.status).toBe(
      "grabbed",
    );
  });

  it("窗口内签到放行（#1618）", async () => {
    const { marketplace, assignment, clock } = await grabbedAssignment();
    // 截止（开始 + 30 分钟宽限）之前的窗口内时刻：09:00 已过截止，
    // #2547 起会被拒。
    const inWindow = new Date("2026-12-09T08:15:00.000Z");
    clock.set(inWindow);

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.checkedInAt?.getTime()).toBe(inWindow.getTime());
  });

  it("窗口结束后签到被拒：已过 No-show 截止，#2547 起不再放行迟到签到（收口 #1618）", async () => {
    const { marketplace, photos, assignment, clock, job } =
      await grabbedAssignment();
    const afterEnd = new Date(validTimeWindow().end.getTime() + 1);
    clock.set(afterEnd);

    const rejected = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      })
      .catch((error: unknown) => error);
    expect(isCheckInPastNoShowDeadlineError(rejected)).toBe(true);
    expect(
      isCheckInPastNoShowDeadlineError(rejected)
        ? rejected.deadline.getTime()
        : undefined,
    ).toBe(noShowDeadline(job, assignment, DEFAULT_NO_SHOW_GRACE_MINUTES).getTime());
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
  });

  it("照片拍摄时间在两端边界放行（#409）", async () => {
    const { marketplace, photos, assignment, clock } = await grabbedAssignment();

    // 下界：正好 Grab 前 10 分钟
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [
        { data: new Uint8Array([1]), capturedAt: new Date(NOW.getTime() - CAPTURE_TOLERANCE_MS) },
      ],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.beforePhotoRefs).toHaveLength(1);

    // 上界：正好提交后 10 分钟（提交时刻 NOW + 1h）
    clock.advance(60 * 60 * 1000);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [
          { data: new Uint8Array([2]), capturedAt: new Date(NOW.getTime() + 60 * 60 * 1000 + CAPTURE_TOLERANCE_MS) },
          withCapture(new Uint8Array([3])),
          withCapture("after-photo-bytes"),
        ],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence?.photoRefs).toHaveLength(3);
    expect(photos.puts).toHaveLength(4);
  });

  it("完工照片拍摄时间随 ref 存进 evidence：photoCapturedAt 与 photoRefs 按下标一一对应、每一项是 Date（#412）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    // 每张照片的拍摄时间都不同：按下标核对才抓得住错位。
    // 没拨钟，有效期间是 [NOW − 10min, NOW + 10min]（#20 人工决定 Q2）
    const first = new Date(NOW.getTime() + 60 * 1000);
    const second = new Date(NOW.getTime() + 120 * 1000);
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [
          { data: new Uint8Array([2]), capturedAt: first },
          { data: new Uint8Array([3]), capturedAt: second },
        ],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    const expected = [first, second];
    expect(submitted.evidence?.photoCapturedAt).toEqual(expected);
    for (const at of submitted.evidence?.photoCapturedAt ?? []) {
      expect(at).toBeInstanceOf(Date);
    }
    // 读回的与提交时写入的一致（InMemory 经 copyAssignment 深拷贝）
    const read = await marketplace.getAssignment(assignment.id);
    expect(read?.evidence?.photoCapturedAt).toEqual(expected);
    expect(read?.evidence?.photoRefs).toHaveLength(expected.length);
  });

  it("Check-in 照片拍摄时间随 ref 存进 Assignment：beforePhotoCapturedAt 与 beforePhotoRefs 按下标一一对应、每一项是 Date（#412）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    // 每张照片的拍摄时间都不同：按下标核对才抓得住错位。
    // 没拨钟，有效期间是 [NOW − 10min, NOW + 10min]（#20 人工决定 Q2）
    const first = new Date(NOW.getTime() + 60 * 1000);
    const second = new Date(NOW.getTime() + 120 * 1000);
    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [
        { data: new Uint8Array([1]), capturedAt: first },
        { data: new Uint8Array([2]), capturedAt: second },
      ],
    });

    const expected = [first, second];
    expect(checkedIn.beforePhotoCapturedAt).toEqual(expected);
    // 长度与 beforePhotoRefs 一一对应
    expect(checkedIn.beforePhotoCapturedAt).toHaveLength(
      checkedIn.beforePhotoRefs?.length ?? -1,
    );
    for (const at of checkedIn.beforePhotoCapturedAt ?? []) {
      expect(at).toBeInstanceOf(Date);
    }
    // 读回的与提交时写入的一致（InMemory 经 copyAssignment 深拷贝）
    const read = await marketplace.getAssignment(assignment.id);
    expect(read?.beforePhotoCapturedAt).toEqual(expected);
    expect(read?.beforePhotoCapturedAt).toHaveLength(
      read?.beforePhotoRefs?.length ?? -1,
    );
  });

  it("Rework 重交：photoCapturedAt 随新 photoRefs 整体覆盖，长度与值都是新的（#412）", async () => {
    const { marketplace, clock, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const firstSubmitAt = [
      new Date(NOW.getTime() + 60 * 1000),
      new Date(NOW.getTime() + 120 * 1000),
    ];
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        { data: new Uint8Array([2]), capturedAt: firstSubmitAt[0] },
        { data: new Uint8Array([3]), capturedAt: firstSubmitAt[1] },
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    // 打回后过一段时间重交：拍摄时间取自新照片，张数也可以不同。
    // 重交时刻 NOW + 1h，有效期间上界是 NOW + 1h + 10min
    clock.advance(60 * 60 * 1000);
    const resubmitAt = [
      new Date(NOW.getTime() + 57 * 60 * 1000),
      new Date(NOW.getTime() + 58 * 60 * 1000),
      new Date(NOW.getTime() + 59 * 60 * 1000),
    ];
    const resubmitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: resubmitAt.map((capturedAt, index) => ({
          data: new Uint8Array([index + 4]),
          capturedAt,
        })),
        note: { text: "Fixed and cleaned.", lang: "en" },
      },
    );

    // 整体覆盖：长度（2 → 3）与值都是新的，旧值一个都不在
    expect(resubmitted.evidence?.photoCapturedAt).toEqual(resubmitAt);
    expect(resubmitted.evidence?.photoRefs).toHaveLength(3);
    for (const old of firstSubmitAt) {
      expect(resubmitted.evidence?.photoCapturedAt).not.toContain(old);
    }
    const read = await marketplace.getAssignment(assignment.id);
    expect(read?.evidence?.photoCapturedAt).toEqual(resubmitAt);
  });

  it("缺拍摄时间的照片被拒（capturedAtMissing，#667）：不上传、不推进状态，原始形式与对象缺省都算 missing", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    // 三种形式都算 missing：原始 Uint8Array、原始 string、对象缺 capturedAt
    const missingPhotos: PhotoUpload[] = [
      new Uint8Array([1]),
      "before-photo-bytes",
      { data: new Uint8Array([2]) },
    ];
    for (const photo of missingPhotos) {
      const rejected = await marketplace
        .checkIn("w1", assignment.id, { beforePhotos: [photo] })
        .catch((error: unknown) => error);
      expect(isEvidenceRejectedError(rejected)).toBe(true);
      expect(
        isEvidenceRejectedError(rejected) ? rejected.code : undefined,
      ).toBe("capturedAtMissing");
    }

    // 被拒时不上传照片、状态不变、不记账
    expect(photos.puts).toEqual([]);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);

    // 完工同样拒：混一张合规的，缺的那张（第二张）整单拒绝
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    });
    for (const photo of missingPhotos) {
      const rejected = await marketplace
        .submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture(new Uint8Array([2])), photo],
          note: { text: "Fridge moved.", lang: "en" },
        })
        .catch((error: unknown) => error);
      expect(isEvidenceRejectedError(rejected)).toBe(true);
      expect(
        isEvidenceRejectedError(rejected) ? rejected.code : undefined,
      ).toBe("capturedAtMissing");
    }
    expect(photos.puts).toHaveLength(1);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "checkedIn",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("缺拍摄时间与其他校验的先后：张数下限在前、定位在后，说明校验在前（#667）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();
    const codeOf = (error: unknown) =>
      isEvidenceRejectedError(error) ? error.code : undefined;

    // 签到：缺拍摄时间 + 定位非法 → capturedAtMissing（拍摄时间核对在定位之前）
    const missingWithBadFix = await marketplace
      .checkIn("w1", assignment.id, {
        beforePhotos: [new Uint8Array([1])],
        location: {
          lat: 90.00001,
          lng: 174.763331,
          accuracyM: 12.6,
          capturedAt: new Date(NOW.getTime() + 30_000),
        },
      })
      .catch((error: unknown) => error);
    expect(codeOf(missingWithBadFix)).toBe("capturedAtMissing");

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    });

    // 完工：只交 1 张缺拍摄时间的照片（minPhotos 默认 2）→ tooFewPhotos
    const tooFew = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [new Uint8Array([2])],
        note: { text: "Fridge moved.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(codeOf(tooFew)).toBe("tooFewPhotos");

    // 完工：说明为空白 + 缺拍摄时间 → 说明校验先报错，不是 capturedAtMissing
    const blankNote = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [new Uint8Array([2]), new Uint8Array([3])],
        note: { text: "   ", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(blankNote)).toBe(false);
    expect((blankNote as Error).message).toBe(
      "completion note must not be empty or blank",
    );

    // 完工：缺拍摄时间 + 定位非法 → capturedAtMissing
    const evidenceBadFix = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [new Uint8Array([2]), new Uint8Array([3])],
        note: { text: "Fridge moved.", lang: "en" },
        location: {
          lat: 90.00001,
          lng: 174.763331,
          accuracyM: 12.6,
          capturedAt: new Date(NOW.getTime() + 30_000),
        },
      })
      .catch((error: unknown) => error);
    expect(codeOf(evidenceBadFix)).toBe("capturedAtMissing");

    // 以上被拒都不留写入：只有签到那 1 张上传，状态停在 checkedIn
    expect(photos.puts).toHaveLength(1);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "checkedIn",
    );
  });

  it("Rework 重交缺拍摄时间同样被拒（capturedAtMissing，#667）：状态停在 rejected", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture(new Uint8Array([2])),
        withCapture(new Uint8Array([3])),
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "Corner missed", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    const rejected = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture(new Uint8Array([4])), "after-photo-bytes"],
        note: { text: "Redone.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(rejected)).toBe(true);
    expect(
      isEvidenceRejectedError(rejected) ? rejected.code : undefined,
    ).toBe("capturedAtMissing");
    // 状态停在 rejected，不上传新照片（已传的 4 张：签到 1 + 首次提交 2
    // + 打回 1）
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "rejected",
    );
    expect(photos.puts).toHaveLength(4);
  });

  it("Check-in 交 2 张 Before Photo：beforePhotoRefs 长度 2、旧列不设、字节可取回（#408）", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();
    const first = new Uint8Array([1, 2, 3]);
    const second = new Uint8Array([4, 5, 6, 7]);

    const checkedIn = await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [
        { data: first, contentType: "image/png", capturedAt: activeClock.now() },
        { data: second, contentType: "image/jpeg", capturedAt: activeClock.now() },
      ],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect(checkedIn.beforePhotoRefs).toHaveLength(2);
    expect(checkedIn).not.toHaveProperty("beforePhotoRef");

    // 存储里逐张都能按 ref 取回上传的字节
    expect(photos.puts.map((put) => put.contentType)).toEqual([
      "image/png",
      "image/jpeg",
    ]);
    const [refA, refB] = checkedIn.beforePhotoRefs ?? [];
    expect([...((await photos.get(refA))?.data ?? [])]).toEqual([...first]);
    expect([...((await photos.get(refB))?.data ?? [])]).toEqual([...second]);

    // 仓库里的形状一致：只有新列、没有旧列
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.beforePhotoRefs).toHaveLength(2);
    expect(stored).not.toHaveProperty("beforePhotoRef");
  });

  it("完工照片等于 Category 最少张数（默认 2）照常通过（#405）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();

    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence?.photoRefs).toHaveLength(2);
  });

  it("Rework 重交同样按最少张数检查：1 张被拒后 evidence 保持旧值（#405）", async () => {
    const { marketplace, photos, assignment, rejected } =
      await rejectedAssignment();
    expect(rejected.status).toBe("rejected");
    const putsBefore = photos.puts.length;

    const error = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("only-one-rework-photo")],
        note: { text: "Fixed.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(error)).toBe(true);
    expect(
      isEvidenceRejectedError(error) ? error.code : undefined,
    ).toBe("tooFewPhotos");
    // 被拒时不新增任何上传
    expect(photos.puts).toHaveLength(putsBefore);

    // 状态仍是 rejected，evidence 是上一次提交的旧值（2 张）
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("rejected");
    expect(after?.evidence?.photoRefs).toHaveLength(2);
    expect(after?.evidence?.note.text).toBe("Fridge moved.");
  });

  it("Rework 重交同样校验完工说明：只有空白被拒后 evidence 保持旧值（#753）", async () => {
    const { marketplace, photos, assignment, rejected } =
      await rejectedAssignment();
    expect(rejected.status).toBe("rejected");

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "   ", lang: "en" },
      }),
    ).rejects.toThrow(/completion note/);

    // 状态仍是 rejected，evidence 是上一次提交的旧值，没有新照片上传
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("rejected");
    expect(after?.evidence?.note.text).toBe("Fridge moved.");
    // Check-in 1 张 + 第一次提交 2 张 + 打回 1 张，重交被拒没有新增
    expect(photos.puts).toHaveLength(4);
  });

  it("Operator 调过 minPhotos 的类目按发布时的快照检查：3 张类目交 2 张被拒、3 张放行（#405）", async () => {
    const { repo, marketplace, clock } = await setup();

    // 新建 minPhotos = 3 的类目（createCategory 能建出来的 id 一定过白名单）
    const id = `test-${crypto.randomUUID()}`;
    const category: Category = {
      id,
      sortOrder: 902,
      callOutFee: 6_000,
      minPhotos: 3,
      priceGuide: { min: 9_000, max: 30_000 },
      names: { en: "Fridge hauling", "zh-CN": "冰箱搬运" },
      warrantyDays: 21,
      serviceFeeRate: { bps: 400, fixed: 50 },
      evidenceType: "before-after",
      active: true,
    };
    expect((await repo.createCategory(category)).ok).toBe(true);

    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: id,
    });
    const assignment = await marketplace.grab("w1", job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const error = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      })
      .catch((error: unknown) => error);
    expect(isEvidenceRejectedError(error)).toBe(true);
    expect(
      isEvidenceRejectedError(error) ? error.code : undefined,
    ).toBe("tooFewPhotos");

    const submitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [
          withCapture("after-photo-bytes-1"),
          withCapture("after-photo-bytes-2"),
          withCapture("after-photo-bytes-3"),
        ],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    expect(submitted.evidence?.photoRefs).toHaveLength(3);
  });

  it("Check-in 与提交成功失败都不向 console 输出坐标（隐私数据，#40）", async () => {
    const { marketplace, clock } = await setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const job = await marketplace.publishJob(publishInput("r1"));
      const assignment = await marketplace.grab("w1", job.id);

      // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
      clock.set(checkInOpensAt(job.timeWindow));
      const checkedIn = await marketplace.checkIn("w1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
        location: {
          lat: -36.848461,
          lng: 174.763331,
          accuracyM: 12.6,
          capturedAt: new Date(NOW.getTime() + 30_000),
        },
      });
      expect(checkedIn.checkInLocation?.lat).toBe(-36.8485);

      // 提交带非法定位：被拒（报错文案见 geo-fix.test.ts，不含坐标值）
      await expect(
        marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
          note: { text: "Fridge moved.", lang: "en" },
          location: {
            lat: 91,
            lng: 0,
            accuracyM: 5,
            capturedAt: new Date(NOW.getTime() + 60_000),
          },
        }),
      ).rejects.toThrow(/location\.lat/);

      for (const spy of [log, error, warn]) {
        for (const args of spy.mock.calls) {
          const text = args.map(String).join(" ");
          expect(text).not.toContain("-36.848");
          expect(text).not.toContain("174.763");
          expect(text).not.toContain("12.6");
        }
      }
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("跳步被拒：grabbed 时直接 accept，状态不变、不上传照片、不记账", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(marketplace.accept("r1", assignment.id)).rejects.toThrow(
      /cannot be accepted/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("跳步被拒：grabbed 时提交 Completion Evidence，状态不变、不上传照片", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Done", lang: "en" },
      }),
    ).rejects.toThrow(/completion evidence/);

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("跳步被拒：checkedIn 时再 check-in 一次，状态不变", async () => {
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    await expect(
      ctx.marketplace.checkIn("w1", ctx.assignment.id, {
        beforePhotos: [withCapture("another-before-photo")],
      }),
    ).rejects.toThrow(/cannot be checked in/);

    const stored = await ctx.marketplace.getAssignment(ctx.assignment.id);
    expect(stored?.status).toBe("checkedIn");
    // 第二张照片没被上传
    expect(ctx.photos.puts).toHaveLength(1);
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      LEDGER_AFTER_PUBLISH_ZERO_FEE,
    );
  });

  it("不是该 Assignment 的 Worker 来 check-in 被拒，状态不变", async () => {
    const { marketplace, photos, assignment } = await grabbedAssignment();

    await expect(
      marketplace.checkIn("w2", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      }),
    ).rejects.toThrow(/cannot be checked in/);

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "grabbed",
    );
    expect(photos.puts).toEqual([]);
  });

  it("不是该 Job 的 Requester 来 accept 被拒，状态不变、不记账", async () => {
    const { marketplace, assignment } = await submittedAssignment();

    await expect(marketplace.accept("r2", assignment.id)).rejects.toThrow(
      /cannot be accepted/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("找不到 Assignment 时抛错", async () => {
    const { marketplace } = await setup();
    await expect(
      marketplace.checkIn("w1", "missing", { beforePhotos: [withCapture("x")] }),
    ).rejects.toThrow(/not found/);
  });

  it("带已批准 Variation 时 Acceptance 按 Job 价格 + 已批准金额记账", async () => {
    const { marketplace, repo, job, assignment } = await submittedAssignment();
    // 审批 Variation 的流程在后续票（#18 拆票），直接写进仓库模拟已批准
    const current = await marketplace.getAssignment(assignment.id);
    if (current === undefined) {
      throw new Error("前置 assignment 不存在");
    }
    await repo.transitionAssignment(
      {
        ...current,
        variations: [
          {
            amount: 2_500,
            status: "approved",
            note: { text: "Stairs", lang: "en" },
            proposedAt: NOW,
            respondedAt: NOW,
          },
          {
            amount: 999,
            status: "pending",
            note: { text: "Second mover", lang: "en" },
            proposedAt: NOW,
          },
        ],
      },
      {
        status: "evidenceSubmitted",
        rejections: current.rejections.length,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );

    await marketplace.accept("r1", assignment.id);

    const acceptance = (await marketplace.getLedger()).filter(
      (e) => e.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 12_500,
    });
  });

  it("Acceptance 后 Secured Amount 全额记入 PAYABLE，不扣 Retention、不触发 Payout", async () => {
    const { marketplace, payments, notifier, job, assignment } =
      await submittedAssignment();

    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.status).toBe("accepted");

    const entries = await marketplace.getLedger();
    const acceptance = entries.filter((e) => e.memo === "Acceptance");
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 10_000,
      jobId: job.id,
      at: accepted.acceptedAt,
    });

    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("PAYABLE:w1")).toBe(10_000);

    // Payout 是按周汇总的转账（#38），Acceptance 不触发
    expect(payments.payouts).toEqual([]);
    // 通知发给 Worker：结构化事件，手动 Acceptance 的 auto 是 false
    expect(notifier.items.filter((n) => n.userId === "w1")).toEqual([
      {
        id: expect.any(String),
        userId: "w1",
        event: {
          kind: "jobAccepted",
          jobId: job.id,
          assignmentId: assignment.id,
          auto: false,
        },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);
  });

  it("通知写入失败不影响手动 Acceptance：Assignment 照常验收、账照记，错误只记一条日志且不带错误文本", async () => {
    // 从 Grab 起就用会失败的 Notifier：前面几步的通知也失败，所以
    // spy 装在提交凭证之后，只数手动 Acceptance 这一条日志
    const { marketplace, assignment } = await submittedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const accepted = await marketplace.accept("r1", assignment.id);

    expect(accepted.status).toBe("accepted");
    expect(
      (await marketplace.getLedger()).filter((e) => e.memo === "Acceptance"),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志只有 kind 和 id，没有错误 message
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  it("Job 状态仍是 grabbed：Acceptance 不改 Job", async () => {
    const { marketplace, job, assignment } = await submittedAssignment();

    await marketplace.accept("r1", assignment.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("并发 accept 两次（Promise.all）只有一次成功，账本只有一条 Acceptance", async () => {
    const { marketplace, assignment } = await submittedAssignment();

    const [first, second] = await Promise.all([
      capture(marketplace.accept("r1", assignment.id)),
      capture(marketplace.accept("r1", assignment.id)),
    ]);

    if (first.ok === second.ok) {
      throw new Error("expected exactly one accept to succeed");
    }
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
  });
});

/** Variation 到期未付款的两个通知 kind（VAR-009，#3688 拆 5/5）。 */
const EXPIRED_UNPAID_KINDS = [
  "variationExpiredUnpaidRequester",
  "variationExpiredUnpaidWorker",
] as const;

/**
 * 按 kinds 列出通知里的「userId:kind」，顺序即发出顺序。到期未付款要逐人、
 * 逐 kind 断言条数：用 toEqual 比整份名单，多发、少发、发给谁不对都会红
 * （查不到时是 []，不会空过，#1101）。
 */
function notificationKinds(
  notifier: FakeNotifier,
  kinds: readonly string[],
): string[] {
  return notifier.items
    .filter((n) => kinds.includes(n.event.kind))
    .map((n) => `${n.userId}:${n.event.kind}`);
}


describe("Variation 提出（#18）", () => {
  /** 发布 → Grab → Check-in（status = checkedIn，可以提 Variation）。 */
  async function checkedInAssignment(options?: SetupOptions) {
    const ctx = await grabbedAssignment(options);
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    return ctx;
  }

  const variationInput = (): { amount: number; note: LocalizedText } => ({
    amount: 2_500,
    note: { text: "Stairs involved, needs a second mover", lang: "en" },
  });

  /**
   * 喂未校验的金额 / 说明（#18）：经超类型视图原样写入（类型上不再
   * 受限，同 withUntrustedCategoryId），测 Marketplace 的运行时校验
   * 本身——不合规在写库前整体拒绝，不产生任何写入。
   */
  function withUntrustedVariationInput(
    amount: unknown,
    noteText: unknown,
  ): { amount: number; note: LocalizedText } {
    const input = variationInput();
    (input as { amount?: unknown }).amount = amount;
    (input.note as { text?: unknown }).text = noteText;
    return input;
  }

  it("正常提出：追加一条 pending，proposedAt 来自时钟，说明 trim 后保留原文；状态不动、不记账", async () => {
    const { marketplace, clock, repo, assignment } = await checkedInAssignment();
    // r1 不用是真用户：通知收件人按 Assignment 的 requesterId 算，Fake
    // 渠道照记；本用例只断言写入的 Variation，通知另有专测（#1534 拆 2/9）
    clock.advance(90 * 1000);
    const proposedAt = clock.now();

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "  Stairs involved, needs a second mover  ", lang: "en" },
    });

    // 不动状态、不记账：只是 variations 多一条 pending
    expect(next.status).toBe("checkedIn");
    expect(next.variations).toEqual([
      {
        amount: 2_500,
        status: "pending",
        note: { text: "Stairs involved, needs a second mover", lang: "en" },
        proposedAt,
      },
    ]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
  });

  it("非英文说明带 noteEn：追加的 Variation 带上有约束力的英文版本（#931）", async () => {
    const { marketplace, clock, assignment } = await checkedInAssignment();
    clock.advance(90 * 1000);
    const proposedAt = clock.now();

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      amount: 2_500,
      note: { text: "  需要搬到三楼，加价  ", lang: "zh-CN" },
      noteEn: "  Needs a third-floor move, extra charge  ",
    });

    // 说明照旧 trim 后保留原文；英文版本同样 trim，仅校验非空、
    // 不套说明的长度上限与控制字符规则（那是翻译服务的输出）。
    expect(next.variations).toEqual([
      {
        amount: 2_500,
        status: "pending",
        note: { text: "需要搬到三楼，加价", lang: "zh-CN" },
        noteEn: "Needs a third-floor move, extra charge",
        proposedAt,
      },
    ]);
  });

  it.each([
    { label: "没带 noteEn", noteEn: undefined },
    { label: "noteEn 是非字符串", noteEn: 42 },
    { label: "noteEn 只有空白", noteEn: "   " },
  ])(
    "非英文说明、$label：抛 englishVersionUnavailable，不写入（#931）",
    async ({ noteEn }) => {
      const { marketplace, assignment } = await checkedInAssignment();
      const input: { amount: number; note: LocalizedText; noteEn?: unknown } = {
        amount: 2_500,
        note: { text: "需要搬到三楼，加价", lang: "zh-CN" },
      };
      if (noteEn !== undefined) {
        input.noteEn = noteEn;
      }

      const rejected = marketplace.proposeVariation(
        "w1",
        assignment.id,
        input as Parameters<typeof marketplace.proposeVariation>[2],
      );
      await expect(rejected).rejects.toBeInstanceOf(VariationRejectedError);
      await expect(rejected).rejects.toMatchObject({
        code: "englishVersionUnavailable",
      });
      expect(
        (await marketplace.getAssignment(assignment.id))?.variations,
      ).toEqual([]);
    },
  );

  it("英文说明：即使输入带了 noteEn 也不写入这个键（#931）", async () => {
    const { marketplace, assignment } = await checkedInAssignment();

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      noteEn: "should be dropped",
    });

    expect(next.variations).toHaveLength(1);
    expect(next.variations[0]).not.toHaveProperty("noteEn");
    expect(next.variations[0].note).toEqual({
      text: "Stairs involved, needs a second mover",
      lang: "en",
    });
  });

  it("不是该 Assignment 的 Worker 来提被拒：状态不变、不写入", async () => {
    const { marketplace, assignment } = await checkedInAssignment();
    await expect(
      marketplace.proposeVariation("w2", assignment.id, variationInput()),
    ).rejects.toThrow(/cannot receive a variation from worker w2/);
    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.status).toBe("checkedIn");
    expect(current?.variations).toEqual([]);
  });

  it("还没 Check-in（grabbed）不能提：不写入", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    await expect(
      marketplace.proposeVariation("w1", assignment.id, variationInput()),
    ).rejects.toThrow(/in status grabbed cannot receive a variation/);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual([]);
  });

  it("有待批准的 Variation 时不能再提：只留第一条", async () => {
    const { marketplace, assignment } = await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    await expect(
      marketplace.proposeVariation("w1", assignment.id, variationInput()),
    ).rejects.toThrow(/in status checkedIn cannot receive a variation/);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toHaveLength(1);
  });

  it.each([
    { label: "0", value: 0 },
    { label: "负数", value: -1 },
    { label: "小数", value: 100.5 },
    { label: "超过 MAX_JOB_PRICE_CENTS", value: MAX_JOB_PRICE_CENTS + 1 },
    { label: "数字字符串", value: "2500" },
    { label: "null", value: null },
  ])("金额不合规（$label）：拒绝且不写入", async ({ value }) => {
    const { marketplace, assignment } = await checkedInAssignment();
    await expect(
      marketplace.proposeVariation(
        "w1",
        assignment.id,
        withUntrustedVariationInput(value, "Stairs involved"),
      ),
    ).rejects.toThrow(/variation input for assignment .* is invalid/);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual([]);
  });

  it.each([
    { label: "空串", value: "" },
    { label: "只有空白", value: "   " },
    { label: "控制字符（NUL）", value: "stairs\u0000involved" },
    { label: "超过 1000 字", value: "a".repeat(1001) },
    { label: "非字符串（数字）", value: 42 },
    { label: "缺 text 键", value: undefined },
  ])("说明不合规（$label）：拒绝且不写入", async ({ value }) => {
    const { marketplace, assignment } = await checkedInAssignment();
    await expect(
      marketplace.proposeVariation(
        "w1",
        assignment.id,
        withUntrustedVariationInput(2_500, value),
      ),
    ).rejects.toThrow(/variation input for assignment .* is invalid/);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual([]);
  });

  it("本笔正好等于累计上限（该 Job 的 Job 价格 10_000）：放行", async () => {
    const { marketplace, assignment } = await checkedInAssignment();

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 10_000,
    });

    expect(next.variations).toHaveLength(1);
    expect(next.variations[0]).toMatchObject({
      amount: 10_000,
      status: "pending",
    });
  });

  it("累计超 1 分：抛 cumulativeCapExceeded，不落库、不记账、不发通知", async () => {
    const { marketplace, notifier, assignment } = await checkedInAssignment();
    const notificationsBefore = notifier.items.length;

    const rejected = marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 10_001,
    });
    await expect(rejected).rejects.toBeInstanceOf(VariationRejectedError);
    await expect(rejected).rejects.toMatchObject({
      code: "cumulativeCapExceeded",
    });

    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("已批准的计入累计：批准后再提，正好等于放行、超 1 分被拒", async () => {
    const { marketplace, assignment } = await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 6_000,
    });
    await marketplace.approveVariation("r1", assignment.id);

    const rejected = marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 4_001,
    });
    await expect(rejected).rejects.toMatchObject({
      code: "cumulativeCapExceeded",
    });

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 4_000,
    });
    expect(next.variations).toHaveLength(2);
    expect(next.variations[0]).toMatchObject({
      amount: 6_000,
      status: "approved",
    });
    expect(next.variations[1]).toMatchObject({
      amount: 4_000,
      status: "pending",
    });
  });

  it("被拒的不计入累计（超时视为拒绝同样写成 rejected）：拒绝后再提，本笔仍可到 Job 价格", async () => {
    const { marketplace, assignment } = await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 6_000,
    });
    const responded = await marketplace.rejectVariation("r1", assignment.id);
    expect(responded.variations[0].status).toBe("rejected");

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 10_000,
    });
    expect(next.variations).toHaveLength(2);
    expect(next.variations[1]).toMatchObject({
      amount: 10_000,
      status: "pending",
    });
  });

  it("有待批准的 Variation 时不能提交完工（#18 原 AC1）：状态不变、不上传照片、不记账", async () => {
    const { marketplace, photos, assignment } = await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, variationInput());

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      }),
    ).rejects.toThrow(/has a pending variation/);

    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.status).toBe("checkedIn");
    expect(current?.evidence).toBeUndefined();
    // Check-in 的 before photo 已上传（1 张），被拒的提交不得再上传
    expect(photos.puts).toHaveLength(1);
    expect(
      (await marketplace.getLedger()).filter((e) => e.memo === "Acceptance"),
    ).toEqual([]);
  });

  it("到期未付款（expiredUnpaid）同被拒不计入累计：批准 6_000 没付款、到期推进后再提 10_000（正好是 Job 价格）放行（#3688）", async () => {
    const { marketplace, clock, assignment } =
      await checkedInAssignment({ instantPayment: false });
    await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 6_000,
    });
    const approve = await marketplace.approveVariation("r1", assignment.id);
    assert(approve.kind === "topUpPending");
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    await marketplace.advanceToNow();
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations[0].status,
    ).toBe("expiredUnpaid");

    const next = await marketplace.proposeVariation("w1", assignment.id, {
      ...variationInput(),
      amount: 10_000,
    });
    expect(next.variations).toHaveLength(2);
    expect(next.variations[0]).toMatchObject({
      amount: 6_000,
      status: "expiredUnpaid",
    });
    expect(next.variations[1]).toMatchObject({
      amount: 10_000,
      status: "pending",
    });
  });


  it("超时未推进（advanceToNow 没跑）的 pending 视为拒绝：同一次转移里先写 rejected 再收完工凭证（#811）", async () => {
    const { marketplace, repo, clock, assignment } = await checkedInAssignment();
    const proposed = await marketplace.proposeVariation(
      "w1",
      assignment.id,
      variationInput(),
    );
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    const now = clock.now();

    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    expect(next.status).toBe("evidenceSubmitted");
    expect(next.variations).toHaveLength(1);
    expect(next.variations[0]).toMatchObject({
      amount: proposed.variations[0].amount,
      note: proposed.variations[0].note,
      proposedAt: proposed.variations[0].proposedAt,
      status: "rejected",
      respondedAt: now,
    });
    // respondedAt 与 evidence.submittedAt 是同一时刻（函数开头取一次 now）
    expect(next.evidence?.submittedAt).toEqual(now);
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
  });

  it("提交凭证遇到已批准未付款的超时 pending：写成 expiredUnpaid、双方各一条到期未付款通知、没有 variationResponded，它的待补付 Top-up 同步作废（Top-up 转 void、PI canceled），提交照常成功（#2349）", async () => {
    // 关掉立即到账：包装版会在批准后立即 confirmTopUp 生效，看不到
    // 「记了 Top-up 还没到账」的中间态
    const { marketplace, repo, payments, clock, notifier, assignment } =
      await checkedInAssignment({ instantPayment: false });
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    const approve = await marketplace.approveVariation("r1", assignment.id);
    assert(approve.kind === "topUpPending");
    const paymentIntentId = approve.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    // 超时但不跑 advanceToNow：由提交完工凭证在同一次转移里就地拒绝
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);

    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    // 提交照常成功：已批准未付款的 Variation 在同一次转移里先写 expiredUnpaid
    expect(next.status).toBe("evidenceSubmitted");
    expect(next.variations[0].status).toBe("expiredUnpaid");
    // 它的待补付同步作废：Top-up 转 void、PI 取消
    expect((await repo.getTopUp(approve.topUp.id))?.status).toBe("void");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "canceled",
    );
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
    expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
        expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);
  });

  it("提交凭证遇到已批准未付款的超时 pending、晚到的钱先被 confirmTopUp 退回（Top-up 已 refunded）：仍写 expiredUnpaid、双方各一条到期未付款通知、没有 variationResponded，账本不变，提交照常成功（#3910）", async () => {
    const { marketplace, repo, payments, clock, notifier, assignment } =
      await checkedInAssignment({ instantPayment: false });
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    const approve = await marketplace.approveVariation("r1", assignment.id);
    assert(approve.kind === "topUpPending");
    const paymentIntentId = approve.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    const ledgerBefore = await marketplace.getLedger();

    // 超时但不跑 advanceToNow；钱这时才到，confirmTopUp 判定已不能生效，
    // 先全额退回，Top-up 转 refunded
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    await payments.succeed(paymentIntentId);
    await marketplace.confirmTopUp(approve.topUp.id, paymentIntentId);
    expect(await repo.getTopUp(approve.topUp.id)).toMatchObject({
      status: "refunded",
    });
    expect(payments.refunds).toHaveLength(1);
    // 提交这一步对网关的调用从这之后记（#3931）：已退回的那笔不该再动
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    // 提交照常成功：已批准未付款的 Variation 在同一次转移里先写 expiredUnpaid
    expect(next.status).toBe("evidenceSubmitted");
    expect(next.variations[0].status).toBe("expiredUnpaid");
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
    // 已退回的 Top-up 不再动：仍是 refunded，不重复退款、不取消 PI
    expect(await repo.getTopUp(approve.topUp.id)).toMatchObject({
      status: "refunded",
    });
    expect(payments.refunds).toHaveLength(1);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
      "w1:variationExpiredUnpaidWorker",
      "r1:variationExpiredUnpaidRequester",
    ]);
    expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);
    // 账本不变：条数与内容都与批准后、提交前逐字相等
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("提交凭证作废待补付、取消 PI 时网关出错：提交仍成功，Top-up 留 pending，恰好一条固定告警（#2349）", async () => {
    const { marketplace, repo, payments, clock, notifier, assignment } =
      await checkedInAssignment({ instantPayment: false });
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    const approve = await marketplace.approveVariation("r1", assignment.id);
    assert(approve.kind === "topUpPending");
    const topUpId = approve.topUp.id;
    const paymentIntentId = approve.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    const cancelSpy = vi
      .spyOn(payments, "cancelPaymentIntent")
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      });

      // 整行精确相等：恰好一条告警，只有 topUpId、intentId 与错误名
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] variation-topup-cancel-failed topUpId=${topUpId} intentId=${paymentIntentId} error=Error`,
        ],
      ]);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }

    // 作废失败不影响提交凭证
    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.status).toBe("evidenceSubmitted");
    expect(current?.variations[0].status).toBe("expiredUnpaid");
    // 已批准未付款：两条到期未付款通知照发，没有 variationResponded
    expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
        expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);
    // PI 状态未知就留在 pending：晚到的钱由 confirmTopUp 退回兜底
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "requires_payment_method",
    );
  });

  it("反例：没有超时 pending Variation 的正常提交不碰 Top-up（#2349）", async () => {
    // 批准且已到账生效的 Top-up 不在作废范围：正常提交不动它、不碰网关
    const { marketplace, repo, payments, job, assignment } =
      await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    const approve = await marketplace.approveVariation("r1", assignment.id);
    assert(approve.kind === "approved");
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

    const next = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      },
    );

    expect(next.status).toBe("evidenceSubmitted");
    expect(cancelSpy).not.toHaveBeenCalled();
    const topUps = (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [];
    expect(topUps).toHaveLength(1);
    // 已生效的那笔不动：不是 pending，作废规则碰不到它
    expect(topUps[0].status).toBe("applied");
    expect(topUps[0].kind).toBe("variation");
  });

  it("差 1ms 到期的 pending 仍不能提交完工（#811）：报错文案不变、数据不变", async () => {
    const { marketplace, photos, clock, assignment } =
      await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    clock.advance(VARIATION_RESPONSE_WINDOW_MS - 1);

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      }),
    ).rejects.toThrow(
      /has a pending variation; completion evidence cannot be submitted until it is responded to/,
    );

    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.status).toBe("checkedIn");
    expect(current?.variations[0]).toMatchObject({
      status: "pending",
    });
    expect(current?.variations[0].respondedAt).toBeUndefined();
    expect(current?.evidence).toBeUndefined();
    expect(photos.puts).toHaveLength(1);
    expect(
      (await marketplace.getLedger()).filter((e) => e.memo === "Acceptance"),
    ).toEqual([]);
  });

  // 通知（#1534 拆 2/9）：提出落地后才发（上面的拒绝路径都在条件更新
  // 之前），不发短信，收件人走 recipientsFor（Organization 发给发布
  // Member，ADR 0007），写入失败不拖垮提出（#536 的口径）。
  it("提出成功给 Requester 发一条 variationProposed：事件带 jobId、assignmentId，不发短信（#1534 拆 2/9）", async () => {
    const { marketplace, notifier, sms, assignment } =
      await checkedInAssignment();

    const next = await marketplace.proposeVariation(
      "w1",
      assignment.id,
      variationInput(),
    );
    expect(next.variations).toHaveLength(1);

    // Grab 发过 jobGrabbed：按 kind 过滤出 variationProposed 再逐字段核对
    const proposed = notifier.items.filter(
      (n) => n.event.kind === "variationProposed",
    );
    expect(proposed).toHaveLength(1);
    expect(proposed[0].userId).toBe("r1");
    expect(proposed[0].event).toEqual({
      kind: "variationProposed",
      jobId: assignment.jobId,
      assignmentId: assignment.id,
    });
    // 不发短信：夹具走到提出为止没有别的短信，整表为空的断言才不是空过
    expect(sms.sent).toHaveLength(0);
  });

  it("Organization 名下 Job：提出成功只发给发布 Member 一条 variationProposed，管理员与 orgId 不收（#1534 拆 2/9，ADR 0007）", async () => {
    const { marketplace, clock, notifier, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    const grabbed = await marketplace.grab("w1", job.id);
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    await marketplace.proposeVariation("w1", grabbed.id, variationInput());

    const proposed = notifier.items.filter(
      (n) => n.event.kind === "variationProposed",
    );
    expect(proposed).toHaveLength(1);
    expect(proposed[0]).toEqual({
      userId: "m1",
      event: {
        kind: "variationProposed",
        jobId: job.id,
        assignmentId: grabbed.id,
      },
      id: expect.any(String),
      createdAt: expect.any(Date),
      readAt: null,
    });
    // m1 恰好一条 variationProposed 之后，org / 管理员一个通知都没有：
    // 这里的空数组才不是定位不到时空过
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === org.id ||
          n.userId === "creator" ||
          n.userId === "admin2",
      ),
    ).toEqual([]);
  });

  it("通知写入失败不影响提出：Variation 照常 pending，错误只记一条日志且不带错误文本（#1534 拆 2/9，#536）", async () => {
    const { marketplace, repo, assignment } = await checkedInAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const next = await marketplace.proposeVariation(
      "w1",
      assignment.id,
      variationInput(),
    );

    expect(next.status).toBe("checkedIn");
    expect(next.variations).toHaveLength(1);
    expect(next.variations[0]).toMatchObject({
      amount: 2_500,
      status: "pending",
    });
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
    // 只记一条日志：kind、id 与错误名，不含错误文本
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe(
      `notification variationProposed ${assignment.id}: Error`,
    );
    expect(error.mock.calls.flat().map(String).join(" ")).not.toContain(
      "notification channel down",
    );
    error.mockRestore();
  });

  // #3890（同 #3874 的 Grab）：查通知收件人（recipientsFor）在提出的
  // 条件更新提交之后，高并发下撞上连接池超时 / 锁超时时 Variation 已经
  // 写进 pending。这一步同样兜住：提出结果不变，只记一条日志（口径同
  // #536：只带 error.name）。不兜的话 Worker 看到的是提出失败，而
  // Variation 其实已经 pending。
  it("查通知收件人失败不影响提出：Variation 照常 pending，错误只记一条日志且不带错误文本（#3890）", async () => {
    const repo = new GetOrganizationFailsRepo();
    // 夹具里的 Grab 也会查收件人失败并记一条 jobGrabbed 日志（#3874）：
    // spy 要在夹具和 Check-in 跑完之后再装，「恰好一条」才是这次提出的日志
    const { marketplace, clock, notifier, assignment } =
      await checkedInAssignment({ repo });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(90 * 1000);
    const next = await marketplace.proposeVariation(
      "w1",
      assignment.id,
      variationInput(),
    );

    expect(next.status).toBe("checkedIn");
    expect(next.variations).toHaveLength(1);
    expect(next.variations[0]).toMatchObject({
      amount: 2_500,
      status: "pending",
      proposedAt: clock.now(),
    });
    // 库里的 Assignment 与返回的一致（Variation 已 pending）
    expect(await repo.getAssignment(assignment.id)).toEqual(next);
    // 收件人没查到，没有通知可发
    expect(notifier.items).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 日志完整比对：kind + Assignment id + error.name，不带错误 message
    expect(error.mock.calls).toEqual([
      [`notification variationProposed ${assignment.id}: Error`],
    ]);
    error.mockRestore();
  });

  it("提出被拒（状态不对）不发通知（#1534 拆 2/9）", async () => {
    // 完工提交后状态是 evidenceSubmitted，不再收 Variation
    const { marketplace, notifier, assignment } = await submittedAssignment();
    const notificationsBefore = notifier.items.length;

    await expect(
      marketplace.proposeVariation("w1", assignment.id, variationInput()),
    ).rejects.toThrow(/in status evidenceSubmitted cannot receive a variation/);

    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("提出被拒（已有待批准的 Variation）不发通知（#1534 拆 2/9）", async () => {
    const { marketplace, notifier, assignment } = await checkedInAssignment();
    await marketplace.proposeVariation("w1", assignment.id, variationInput());
    const notificationsBefore = notifier.items.length;

    await expect(
      marketplace.proposeVariation("w1", assignment.id, variationInput()),
    ).rejects.toThrow(/cannot receive a variation/);

    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("提出被拒（输入校验失败）不发通知（#1534 拆 2/9）", async () => {
    const { marketplace, notifier, assignment } = await checkedInAssignment();
    const notificationsBefore = notifier.items.length;

    await expect(
      marketplace.proposeVariation(
        "w1",
        assignment.id,
        withUntrustedVariationInput(-1, "Stairs involved"),
      ),
    ).rejects.toThrow(/variation input for assignment .* is invalid/);

    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  describe("批准与拒绝（#400 拆 1/2）", () => {
    /**
     * 发布（指定 categoryId：非零费率传预置 plumbing（生效费率 5% + $0）；
     * 零费率传 test-zero-fee）→ Grab → Check-in → 提一笔 Variation
     * （variationInput() 的 2_500），回来等 Requester 审批。
     */
    async function pendingVariationOn(categoryId: string, options?: SetupOptions) {
      const ctx = await setup(options);
      // plumbing 预置要求 plumber（#717）：Grab 前给 w1 造一张有效的
      //（ZERO_FEE 用例多这张 Credential 不影响门槛）。
      await grantPlumberCredential(ctx.repo);
      const job = await ctx.marketplace.publishJob({
        ...publishInput("r1"),
        categoryId,
      });
      // 关掉立即到账（#2186 的用例）时不包装，publishJob 停在
      // pendingPayment，要手动确认付款才能 Grab。
      if (options?.instantPayment === false) {
        await ctx.marketplace.confirmJobPayment(job.id);
      }
      const grabbed = await ctx.marketplace.grab("w1", job.id);
      // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到。
      ctx.clock.set(checkInOpensAt(job.timeWindow));
      await ctx.marketplace.checkIn("w1", grabbed.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      });
      const proposed = await ctx.marketplace.proposeVariation(
        "w1",
        grabbed.id,
        variationInput(),
      );
      return { ...ctx, job, assignment: proposed };
    }

    it("批准（关掉立即到账）：只记 pending 的 Variation Top-up（差额与 Service Fee 分开）并建 PI 返回 topUpPending——Variation、账本不动，不扣款、不发通知（#2186）", async () => {
      const { marketplace, payments, repo, notifier, job, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const ledgerBefore = await marketplace.getLedger();
      const notificationsBefore = notifier.items.length;
      const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

      const result = await marketplace.approveVariation("r1", assignment.id);

      // 返回待补付：Top-up 带上 PI id，clientSecret 给付款页用
      expect(result.kind).toBe("topUpPending");
      assert(result.kind === "topUpPending");
      expect(result.topUp).toMatchObject({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 2_500,
        fee: 125,
        status: "pending",
        paymentIntentId: expect.any(String),
      });
      expect(result.clientSecret.length).toBeGreaterThan(0);

      // PI 收「追加金额 + 追加的 Service Fee」（2_500 + 125），按 topUpId 幂等
      expect(topUpIntents(payments)).toEqual([
        { jobId: job.id, topUpId: result.topUp.id, amount: 2_625 },
      ]);
      expect(createSpy).toHaveBeenCalledTimes(1);

      // Assignment 不动：Variation 仍 pending、仍 checkedIn
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations).toEqual([
        {
          amount: 2_500,
          status: "pending",
          note: { text: "Stairs involved, needs a second mover", lang: "en" },
          proposedAt: checkInOpensAt(job.timeWindow),
        },
      ]);
      // 账本不记补付（到账才记账，#2185）、不扣款、不发批准通知
      expect(await marketplace.getLedger()).toEqual(ledgerBefore);
      expect(notifier.items).toHaveLength(notificationsBefore);
      // repo 里的 Top-up 与返回的一致
      expect(await topUpsOf(repo, job.id)).toHaveLength(1);
    });

    it("批准收支付手续费（初始 270/30）：pending Top-up 三项分开存并落库、PI 三项合计——Variation、账本不动（#2965，ADR 0033 §6）", async () => {
      const { marketplace, payments, repo, job, assignment } =
        await pendingVariationOn("plumbing", {
          instantPayment: false,
          zeroPaymentFee: false,
        });
      const ledgerBefore = await marketplace.getLedger();
      const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

      const result = await marketplace.approveVariation("r1", assignment.id);

      // 追加 2_500、Variation Service Fee 只收比例 125；支付手续费按
      //（2_500 + 125）× 2.7% = 70.875 → 71 再加固定 30 = 101——比例与
      // 固定都收，口径与 Variation Service Fee 只收比例不同（用户拍板，
      // 不统一，ADR 0033 §6）。
      expect(result.kind).toBe("topUpPending");
      assert(result.kind === "topUpPending");
      expect(result.topUp).toMatchObject({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 2_500,
        fee: 125,
        paymentFee: 101,
        status: "pending",
      });
      // PI 一笔收三项合计 2_726，PI id 立刻落库
      const intent = payments.paymentIntents.find(
        (i) => i.topUpId === result.topUp.id,
      );
      assert(intent !== undefined);
      expect(intent).toMatchObject({ jobId: job.id, amount: 2_726 });
      expect(result.topUp.paymentIntentId).toBe(intent.id);
      expect(result.clientSecret).toBe(intent.clientSecret);
      expect((await repo.getTopUp(result.topUp.id))?.paymentIntentId).toBe(
        intent.id,
      );
      // 到账前：Variation、账本不动，只建一笔 PI
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations[0].status).toBe("pending");
      expect(await marketplace.getLedger()).toEqual(ledgerBefore);
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    it("pending 那一笔只有 paymentFee 与本次算出的不同（上线前存的 0）：抛 TopUpAlreadyPendingError，不沿用（#2965，同 changeJobPrice #2964）", async () => {
      const { marketplace, payments, repo, job, assignment } =
        await pendingVariationOn("plumbing", {
          instantPayment: false,
          zeroPaymentFee: false,
        });
      // 上线前存的 pending Top-up：amount / fee 都对得上，paymentFee
      // 没有键（读回 0），本次算出 101
      await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 2_500,
        fee: 125,
      });
      const ledgerBefore = await marketplace.getLedger();
      const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

      await expect(
        marketplace.approveVariation("r1", assignment.id),
      ).rejects.toThrow(TopUpAlreadyPendingError);
      // 不另建 PI、不写账，Variation 保持 pending
      expect(createSpy).toHaveBeenCalledTimes(0);
      expect(await marketplace.getLedger()).toEqual(ledgerBefore);
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.variations[0].status).toBe("pending");
    });

    it("Fake 网关下批准立即到账生效：返回 approved，补付记入 SECURED、追加的 Service Fee（只比例部分）记 FEE，Worker 收到批准通知（#2186）", async () => {
      const { marketplace, payments, clock, notifier, job, assignment } =
        await pendingVariationOn("plumbing");
      clock.advance(90 * 1000);
      const respondedAt = clock.now();

      const result = await marketplace.approveVariation("r1", assignment.id);

      expect(result.kind).toBe("approved");
      assert(result.kind === "approved");
      const next = result.assignment;
      expect(next.status).toBe("checkedIn");
      expect(next.variations).toEqual([
        {
          amount: 2_500,
          status: "approved",
          note: { text: "Stairs involved, needs a second mover", lang: "en" },
          proposedAt: checkInOpensAt(job.timeWindow),
          respondedAt,
        },
      ]);

      // 追加的 Service Fee 按发布时同一费率只收比例部分：
      // 2500 × 5% = 125，固定额 $0.30 不计入
      const entries = await marketplace.getLedger();
      expect(entries.filter((e) => e.memo === "Variation")).toEqual([
        expect.objectContaining({
          from: "REQUESTER:r1",
          to: `SECURED:${job.id}`,
          amount: 2_500,
          jobId: job.id,
          at: respondedAt,
        }),
      ]);
      expect(
        entries.filter((e) => e.memo === "Variation Service Fee"),
      ).toEqual([
        expect.objectContaining({
          from: "REQUESTER:r1",
          to: "FEE",
          amount: 125,
          jobId: job.id,
          at: respondedAt,
        }),
      ]);
      // Fake 网关模拟 webhook（#693）：批准不经网关扣款，补付走
      // Top-up 的 PaymentIntent，到账由 confirmTopUp 记账（#2185）
      // SECURED 多了追加金额，FEE 多了追加的 Service Fee（发布时 500）
      const accountBalances = balances(entries);
      expect(accountBalances.get(`SECURED:${job.id}`)).toBe(12_500);
      expect(accountBalances.get("FEE")).toBe(500 + 125);
      // Worker 收到一次批准通知
      expect(
        notifier.items.filter((n) => n.event.kind === "variationResponded"),
      ).toHaveLength(1);
    });

    it("同一条 Variation 再次批准沿用已有的 Top-up 与 PI：不新建（#2186）", async () => {
      const { marketplace, payments, repo, job, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const first = await marketplace.approveVariation("r1", assignment.id);
      assert(first.kind === "topUpPending");
      const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

      const second = await marketplace.approveVariation("r1", assignment.id);

      // 沿用那一笔：Top-up、PI、clientSecret 都不变，不建新 PI
      assert(second.kind === "topUpPending");
      expect(second.topUp.id).toBe(first.topUp.id);
      expect(second.topUp.paymentIntentId).toBe(first.topUp.paymentIntentId);
      expect(second.clientSecret).toBe(first.clientSecret);
      expect(createSpy).not.toHaveBeenCalled();
      expect(await topUpsOf(repo, job.id)).toHaveLength(1);
      expect(topUpIntents(payments)).toHaveLength(1);
    });

    it("已有一笔别的 pending Top-up（属性对不上）不能批准：抛 TopUpAlreadyPendingError，那一笔与 Assignment 都不动（#2041、#2186）", async () => {
      const { marketplace, repo, job, assignment } = await pendingVariationOn(
        "plumbing",
        { instantPayment: false },
      );
      const existing = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: assignment.id,
        variationIndex: 0,
        amount: 999,
        fee: 5,
      });

      await expect(
        marketplace.approveVariation("r1", assignment.id),
      ).rejects.toBeInstanceOf(TopUpAlreadyPendingError);

      // 那一笔原样保留：没有为本次批准另开付款、也没有改属性
      expect(await repo.getTopUpsByJobIds([job.id])).toEqual(
        new Map([[job.id, [existing]]]),
      );
      expect(
        (await marketplace.getAssignment(assignment.id))?.variations[0]
          .status,
      ).toBe("pending");
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
    });

    it.each([
      ["只有追加金额不同", { amount: 2_400 }],
      ["只有 Service Fee 不同", { fee: 124 }],
    ])(
      "已有 pending 的 Variation Top-up %s：不沿用、抛 TopUpAlreadyPendingError，不建 PI（#2186 代理验收）",
      async (_label, override) => {
        const { marketplace, repo, payments, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        // 本条 Variation 应记 2_500 + 125、序号 0；只改一项
        const existing = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
          ...override,
        });
        const createSpy = vi.spyOn(payments, "createTopUpPaymentIntent");

        await expect(
          marketplace.approveVariation("r1", assignment.id),
        ).rejects.toBeInstanceOf(TopUpAlreadyPendingError);

        expect(createSpy).not.toHaveBeenCalled();
        expect(await repo.getTopUpsByJobIds([job.id])).toEqual(
          new Map([[job.id, [existing]]]),
        );
      },
    );

    it("零费率 Category 批准只写 Variation 一笔：Service Fee 为 0 不写 FEE 分录（FEE-009，与首次付款 / Price Change 统一）", async () => {
      const { marketplace, payments, job, assignment } =
        await pendingVariationOn(ZERO_FEE_CATEGORY_ID);

      await marketplace.approveVariation("r1", assignment.id);

      const entries = await marketplace.getLedger();
      expect(entries.filter((e) => e.memo === "Variation")).toHaveLength(1);
      expect(entries.filter((e) => e.memo === "Variation Service Fee")).toEqual(
        [],
      );
      // Fake 网关立即到账（#693）：不扣款，补付走 Top-up 的 PaymentIntent
    });

    it("批准后提交完工并 Acceptance：Worker 应付 = Job 价格 + 已批准金额，SECURED 归零", async () => {
      const { marketplace, job, assignment } =
        await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
      await marketplace.approveVariation("r1", assignment.id);

      // 已批准、无待批准项：可以提交完工（#18）
      await marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Fridge moved.", lang: "en" },
      });
      await marketplace.accept("r1", assignment.id);

      const entries = await marketplace.getLedger();
      expect(entries.filter((e) => e.memo === "Acceptance")).toEqual([
        expect.objectContaining({
          from: `SECURED:${job.id}`,
          to: "PAYABLE:w1",
          amount: 12_500,
        }),
      ]);
      expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
    });

    it("越权：不是该 Job 的 Requester 批准被拒——不记 Top-up、不记账、仍 pending", async () => {
      const { marketplace, payments, repo, assignment } =
        await checkedInAssignment();
      await marketplace.proposeVariation("w1", assignment.id, variationInput());

      await expect(
        marketplace.approveVariation("r2", assignment.id),
      ).rejects.toThrow(
        /cannot have its variation responded to by requester r2/,
      );

      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations).toHaveLength(1);
      expect(current?.variations[0].status).toBe("pending");
      // 越权在记 Top-up 之前抛错：不扣款、不记 Top-up
      expect(await topUpsOf(repo, assignment.jobId)).toHaveLength(0);
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      expect(await repo.getAssignment(assignment.id)).toEqual(current);
    });

    it("超出累计上限（只超 1 分）：已批准 + 本笔 > Job 价格——抛 cumulativeCapExceeded，不记 Top-up、不记账、Variation 保持原状", async () => {
      const { marketplace, payments, repo, assignment } =
        await pendingVariationOn("plumbing");
      // 正常流程走不到超限（提出时已校验，#642）：直接写库在本笔前面
      // 插一条 approved 7_501（7_501 + 2_500 = 10_001，只超 1 分，
      // 放宽阈值哪怕 1 分也会被抓到），本笔仍是最后
      // 一条 pending。InMemoryRepository 不校验上限，能直接写入。
      await repo.transitionAssignment(
        {
          ...assignment,
          variations: [
            {
              amount: 7_501,
              status: "approved",
              note: { text: "Extra movers", lang: "en" },
              proposedAt: NOW,
              respondedAt: NOW,
            },
            ...assignment.variations.slice(-1),
          ],
        },
        preconditionOf("checkedIn", assignment),
      );

      const before = await repo.getAssignment(assignment.id);

      const rejected = marketplace.approveVariation("r1", assignment.id);
      await expect(rejected).rejects.toBeInstanceOf(VariationRejectedError);
      await expect(rejected).rejects.toMatchObject({
        code: "cumulativeCapExceeded",
      });

      // 超限在记 Top-up 之前抛错：不扣款、不记 Top-up，账目也没有新增
      expect(await topUpsOf(repo, assignment.jobId)).toHaveLength(0);
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
      // Variation 保持原状：前一条仍 approved、本笔仍 pending
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations).toHaveLength(2);
      expect(current?.variations[0].status).toBe("approved");
      expect(current?.variations[1].status).toBe("pending");
      expect(current).toEqual(before);
    });

    it("累计正好等于 Job 价格（7_500 + 本笔 2_500 = 10_000）放行，照常批准", async () => {
      const { marketplace, payments, repo, job, assignment } =
        await pendingVariationOn("plumbing");
      // 同上，直接写库插一条 approved 7_500：7_500 + 2_500 正好等于
      // Job 价格 10_000，不超限（variationCapExceeded 是严格大于）
      await repo.transitionAssignment(
        {
          ...assignment,
          variations: [
            {
              amount: 7_500,
              status: "approved",
              note: { text: "Extra movers", lang: "en" },
              proposedAt: NOW,
              respondedAt: NOW,
            },
            ...assignment.variations.slice(-1),
          ],
        },
        preconditionOf("checkedIn", assignment),
      );

      const result = await marketplace.approveVariation("r1", assignment.id);
      assert(result.kind === "approved");
      const next = result.assignment;

      expect(next.variations).toHaveLength(2);
      expect(next.variations[1]).toMatchObject({
        amount: 2_500,
        status: "approved",
      });
      // Fake 网关立即到账（#693）：不扣款，补付走 Top-up 的 PaymentIntent
      // 直接写库的 7_500 没有对应账目，SECURED = Job 价格 + 本笔 2_500
      const entries = await marketplace.getLedger();
      expect(balances(entries).get(`SECURED:${job.id}`)).toBe(12_500);
    });

    it("状态不对：还没 Check-in（grabbed）不能批准——不记 Top-up、不记账", async () => {
      const { marketplace, payments, repo, assignment } =
        await grabbedAssignment();

      await expect(
        marketplace.approveVariation("r1", assignment.id),
      ).rejects.toThrow(/cannot have its variation responded to/);

      // 状态校验在记 Top-up 之前抛错：不扣款、不记 Top-up
      expect(await topUpsOf(repo, assignment.jobId)).toHaveLength(0);
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      expect(
        (await marketplace.getAssignment(assignment.id))?.variations,
      ).toEqual([]);
    });

    it("没有待批准的 Variation（variations 空）不能批准——不记 Top-up、不记账", async () => {
      const { marketplace, payments, repo, assignment } =
        await checkedInAssignment();

      await expect(
        marketplace.approveVariation("r1", assignment.id),
      ).rejects.toThrow(/cannot have its variation responded to/);

      // 校验在记 Top-up 之前抛错：不扣款、不记 Top-up
      expect(await topUpsOf(repo, assignment.jobId)).toHaveLength(0);
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    });

    it("没有 Category 快照的旧 Job 不能批准（费率无从取）——不记 Top-up、不记账、仍 pending；这类 Job 仍可以拒绝", async () => {
      const { marketplace, payments, repo, clock, job, assignment } =
        await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
      await repo.updateJob({ ...job, category: undefined });

      await expect(
        marketplace.approveVariation("r1", assignment.id),
      ).rejects.toThrow(/has no category snapshot/);

      // 校验在记 Top-up 之前抛错：不扣款、不记 Top-up，账目也没有新增
      expect(await topUpsOf(repo, job.id)).toHaveLength(0);
      expect(await marketplace.getLedger()).toHaveLength(
        LEDGER_AFTER_PUBLISH_ZERO_FEE,
      );
      expect(
        (await marketplace.getAssignment(assignment.id))?.variations[0].status,
      ).toBe("pending");

      // 没有快照不影响拒绝：不读 Job、不动钱
      clock.advance(90 * 1000);
      const rejected = await marketplace.rejectVariation("r1", assignment.id);
      expect(rejected.variations[0]).toMatchObject({
        status: "rejected",
        respondedAt: clock.now(),
      });
      // 拒绝不碰网关：不扣款、不动钱
      expect(await marketplace.getLedger()).toHaveLength(
        LEDGER_AFTER_PUBLISH_ZERO_FEE,
      );
    });

    it("拒绝：最后一条变 rejected、respondedAt = 时钟，Assignment 仍 checkedIn，不扣款、不记账", async () => {
      const { marketplace, payments, repo, clock, job, assignment } =
        await checkedInAssignment();
      await marketplace.proposeVariation("w1", assignment.id, variationInput());
      clock.advance(90 * 1000);

      const next = await marketplace.rejectVariation("r1", assignment.id);

      expect(next.status).toBe("checkedIn");
      expect(next.variations).toEqual([
        {
          amount: 2_500,
          status: "rejected",
          note: { text: "Stairs involved, needs a second mover", lang: "en" },
          proposedAt: checkInOpensAt(job.timeWindow),
          respondedAt: clock.now(),
        },
      ]);
      // 拒绝不碰网关：不扣款、不动钱
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      expect(await repo.getAssignment(assignment.id)).toEqual(next);
    });

    it("拒绝有待补付的 Variation：Top-up 转 void、PI canceled，拒绝照常成功、Worker 通知照发（#2349）", async () => {
      // 关掉立即到账：包装版会在批准后立即 confirmTopUp 生效，看不到
      // 「记了 Top-up 还没到账」的中间态
      const { marketplace, repo, payments, notifier, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const approve = await marketplace.approveVariation("r1", assignment.id);
      assert(approve.kind === "topUpPending");
      const paymentIntentId = approve.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);

      const next = await marketplace.rejectVariation("r1", assignment.id);

      // 拒绝照常成功：最后一条变 rejected，Assignment 仍 checkedIn
      expect(next.status).toBe("checkedIn");
      expect(next.variations[0].status).toBe("rejected");
      // 待补付同步作废：Top-up 转 void、PI 取消，晚到的钱不再扣款
      expect((await repo.getTopUp(approve.topUp.id))?.status).toBe("void");
      expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
        "canceled",
      );
      // 拒绝通知照发：只发本单工人一条 approved: false
      const events = notifier.items.filter(
        (n) => n.event.kind === "variationResponded",
      );
      expect(events).toHaveLength(1);
      expect(events[0].userId).toBe("w1");
      expect(events[0].event).toEqual({
        kind: "variationResponded",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
        approved: false,
      });
      // 不扣款、不记 Variation 分录
      expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
      expect(await repo.getAssignment(assignment.id)).toEqual(next);
    });

    it("并发里条件更新落空的那次拒绝不作废待补付：Top-up 留 pending、PI 不取消（#2349 代理验收补充）", async () => {
      const { marketplace, repo, payments, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const approve = await marketplace.approveVariation("r1", assignment.id);
      assert(approve.kind === "topUpPending");
      const paymentIntentId = approve.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);
      const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
      // 模拟另一个请求抢先改了状态：条件更新落空返回 undefined
      vi.spyOn(repo, "transitionAssignment").mockResolvedValueOnce(undefined);

      await expect(
        marketplace.rejectVariation("r1", assignment.id),
      ).rejects.toThrow(/no longer checkedIn/);

      // 转移没落库就绝不作废：Top-up 仍 pending，PI 没被取消
      expect(cancelSpy).not.toHaveBeenCalled();
      expect((await repo.getTopUp(approve.topUp.id))?.status).toBe("pending");
      expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
        "requires_payment_method",
      );
    });

    it("提交凭证时条件更新落空不作废待补付：Top-up 留 pending、PI 不取消（#2349 代理验收补充）", async () => {
      const { marketplace, repo, payments, clock, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const approve = await marketplace.approveVariation("r1", assignment.id);
      assert(approve.kind === "topUpPending");
      const paymentIntentId = approve.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);
      clock.advance(VARIATION_RESPONSE_WINDOW_MS);
      const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
      vi.spyOn(repo, "transitionAssignment").mockResolvedValueOnce(undefined);

      await expect(
        marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [
            withCapture("after-photo-bytes-1"),
            withCapture("after-photo-bytes-2"),
          ],
          note: { text: "Fridge moved.", lang: "en" },
        }),
      ).rejects.toThrow(/no longer/);

      expect(cancelSpy).not.toHaveBeenCalled();
      expect((await repo.getTopUp(approve.topUp.id))?.status).toBe("pending");
      expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
        "requires_payment_method",
      );
    });

    it("拒绝有待补付的 Variation、取消 PI 时网关出错：拒绝仍成功、通知照发，Top-up 留 pending，恰好一条固定告警（#2349）", async () => {
      const { marketplace, repo, payments, notifier, assignment } =
        await pendingVariationOn("plumbing", { instantPayment: false });
      const approve = await marketplace.approveVariation("r1", assignment.id);
      assert(approve.kind === "topUpPending");
      const topUpId = approve.topUp.id;
      const paymentIntentId = approve.topUp.paymentIntentId;
      assert(paymentIntentId !== undefined);
      const cancelSpy = vi
        .spyOn(payments, "cancelPaymentIntent")
        .mockRejectedValueOnce(new Error("gateway unavailable"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        await marketplace.rejectVariation("r1", assignment.id);

        // 整行精确相等：恰好一条告警，只有 topUpId、intentId 与错误名
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] variation-topup-cancel-failed topUpId=${topUpId} intentId=${paymentIntentId} error=Error`,
          ],
        ]);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }

      // 作废失败不挡拒绝，也不挡通知
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations[0].status).toBe("rejected");
      expect(
        notifier.items.filter((n) => n.event.kind === "variationResponded"),
      ).toHaveLength(1);
      // PI 状态未知就留在 pending：晚到的钱由 confirmTopUp 退回兜底
      expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
      expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
        "requires_payment_method",
      );
    });

    it("越权拒绝被拒：最后一条仍 pending", async () => {
      const { marketplace, assignment } = await checkedInAssignment();
      await marketplace.proposeVariation("w1", assignment.id, variationInput());

      await expect(
        marketplace.rejectVariation("r2", assignment.id),
      ).rejects.toThrow(
        /cannot have its variation responded to by requester r2/,
      );

      expect(
        (await marketplace.getAssignment(assignment.id))?.variations[0].status,
      ).toBe("pending");
    });

    it("多笔 Variation 依次批准：SECURED 累计追加金额（合计在累计上限内；上限在提出时校验，#642）", async () => {
      const { marketplace, job, assignment } =
        await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
      await marketplace.approveVariation("r1", assignment.id);

      // 前一条已是终态：可以再提一笔
      await marketplace.proposeVariation("w1", assignment.id, {
        amount: 1_500,
        note: { text: "Second floor", lang: "en" },
      });
      await marketplace.approveVariation("r1", assignment.id);

      const entries = await marketplace.getLedger();
      expect(entries.filter((e) => e.memo === "Variation")).toHaveLength(2);
      expect(balances(entries).get(`SECURED:${job.id}`)).toBe(
        10_000 + 2_500 + 1_500,
      );
    });

    it("并发批准和拒绝（Promise.all）：拒绝总到达终态、账本不记 Variation 分录、不发 approved 通知（#2186）", async () => {
      // 关掉立即到账：包装版的 approveVariation 会紧跟着 confirmTopUp，
      // 拒绝抢先落库时它会把 pending Top-up 当失败到账去退，网关退不了
      // 没成功的 intent，抛出来的就是退款噪音——并发语义看未包装的 Core
      const { marketplace, notifier, assignment } = await checkedInAssignment({
        instantPayment: false,
      });
      await marketplace.proposeVariation("w1", assignment.id, variationInput());

      const [approve, reject] = await Promise.all([
        capture(marketplace.approveVariation("r1", assignment.id)),
        capture(marketplace.rejectVariation("r1", assignment.id)),
      ]);

      // 批准不再写 Assignment（只记待补付，#2186）：拒绝总到达终态；
      // 批准要么成功（只记 pending Top-up）、要么被先落库的拒绝在校验时
      // 挡下，两种都算对
      const current = await marketplace.getAssignment(assignment.id);
      expect(current?.status).toBe("checkedIn");
      expect(current?.variations.at(-1)?.status).toBe("rejected");
      if (approve.ok) {
        expect(approve.value).toMatchObject({ kind: "topUpPending" });
      } else {
        expect(String(approve.error)).toMatch(
          /cannot have its variation responded to/,
        );
      }
      expect(reject.ok).toBe(true);

      // 补付到账才记账（#2185）：账本不记 Variation 分录
      const variationEntries = (await marketplace.getLedger()).filter(
        (e) => e.memo === "Variation" || e.memo === "Variation Service Fee",
      );
      expect(variationEntries).toHaveLength(0);
      // 批准不发 approved 通知（拒绝自己的 approved:false 不算）
      const approvedEvents = notifier.items.filter(
        (n) => n.event.kind === "variationResponded" && n.event.approved,
      );
      expect(approvedEvents).toHaveLength(0);
      // 批准先落库时留下的 pending Top-up 怎么清理（超时视为拒绝时作废）
      // 在 #2187，这里不断言它的状态
    });

    describe("站内通知 variationResponded（#1780）", () => {
      // 只数本票的事件：造数阶段的 grab / check-in 通知也在 items 里
      const respondedEvents = (notifier: FakeNotifier) =>
        notifier.items.filter((n) => n.event.kind === "variationResponded");

      it("批准成功给工人发一条 variationResponded approved: true：只发本单工人一次，事件带 jobId、assignmentId", async () => {
        const { marketplace, notifier, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);

        await marketplace.approveVariation("r1", assignment.id);

        const events = respondedEvents(notifier);
        expect(events).toHaveLength(1);
        // 收件人只有本单工人 w1：Requester 不收
        expect(events.map((n) => n.userId)).toEqual(["w1"]);
        // 事件逐字段核对（多余字段由 tsc 与 notifier 按 kind 挑字段挡）
        expect(events[0].event).toEqual({
          kind: "variationResponded",
          jobId: assignment.jobId,
          assignmentId: assignment.id,
          approved: true,
        });
      });

      it("拒绝成功给工人发一条 variationResponded approved: false：字段同批准，approved 为 false", async () => {
        const { marketplace, notifier, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);

        await marketplace.rejectVariation("r1", assignment.id);

        const events = respondedEvents(notifier);
        expect(events).toHaveLength(1);
        expect(events.map((n) => n.userId)).toEqual(["w1"]);
        expect(events[0].event).toEqual({
          kind: "variationResponded",
          jobId: assignment.jobId,
          assignmentId: assignment.id,
          approved: false,
        });
      });

      it("通知发送失败不拖垮批准：照常落库返回，只记一条日志（kind、id 与错误名，不含错误文本）", async () => {
        // 前面几步的通知也失败，所以 spy 装在造数之后，只数批准这一条日志
        const { marketplace, repo, assignment } = await pendingVariationOn(
          ZERO_FEE_CATEGORY_ID,
          { notifier: new PublishFailsNotifier() },
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const approved = await marketplace.approveVariation(
            "r1",
            assignment.id,
          );
          assert(approved.kind === "approved");
          expect(approved.assignment.variations.at(-1)?.status).toBe(
            "approved",
          );
          expect(
            (await repo.getAssignment(assignment.id))?.variations.at(-1)
              ?.status,
          ).toBe("approved");
          expect(error).toHaveBeenCalledTimes(1);
          expect(error.mock.calls[0][0]).toBe(
            `notification variationResponded ${assignment.id}: Error`,
          );
        } finally {
          error.mockRestore();
        }
      });

      it("通知发送失败不拖垮拒绝：照常落库返回，日志口径同批准", async () => {
        const { marketplace, repo, assignment } = await pendingVariationOn(
          ZERO_FEE_CATEGORY_ID,
          { notifier: new PublishFailsNotifier() },
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const rejected = await marketplace.rejectVariation(
            "r1",
            assignment.id,
          );
          expect(rejected.variations.at(-1)?.status).toBe("rejected");
          expect(
            (await repo.getAssignment(assignment.id))?.variations.at(-1)
              ?.status,
          ).toBe("rejected");
          expect(error).toHaveBeenCalledTimes(1);
          expect(error.mock.calls[0][0]).toBe(
            `notification variationResponded ${assignment.id}: Error`,
          );
        } finally {
          error.mockRestore();
        }
      });

      it("批准被拒不发 variationResponded：越权、超出累计上限、已有不能沿用的 pending Top-up 都一条不发", async () => {
        // 越权（r2 不是本单 Requester）：校验在记 Top-up 之前抛错
        const stranger = await checkedInAssignment();
        await stranger.marketplace.proposeVariation(
          "w1",
          stranger.assignment.id,
          variationInput(),
        );
        await expect(
          stranger.marketplace.approveVariation("r2", stranger.assignment.id),
        ).rejects.toThrow(
          /cannot have its variation responded to by requester r2/,
        );
        expect(respondedEvents(stranger.notifier)).toHaveLength(0);

        // 超出累计上限（照上面「超出累计上限」用例直接写库插一条 approved）
        const capped = await pendingVariationOn("plumbing");
        await capped.repo.transitionAssignment(
          {
            ...capped.assignment,
            variations: [
              {
                amount: 7_501,
                status: "approved",
                note: { text: "Extra movers", lang: "en" },
                proposedAt: NOW,
                respondedAt: NOW,
              },
              ...capped.assignment.variations.slice(-1),
            ],
          },
          preconditionOf("checkedIn", capped.assignment),
        );
        await expect(
          capped.marketplace.approveVariation("r1", capped.assignment.id),
        ).rejects.toBeInstanceOf(VariationRejectedError);
        expect(respondedEvents(capped.notifier)).toHaveLength(0);

        // 已有一笔 pending 的 Top-up、金额对不上（TopUpAlreadyPendingError，
        // #2041 一次只有一笔）：Core 在建 PI 之前抛错，不发通知
        const conflict = await pendingVariationOn("plumbing");
        await conflict.repo.savePendingTopUp({
          jobId: conflict.job.id,
          kind: "variation",
          assignmentId: conflict.assignment.id,
          variationIndex: 0,
          amount: 999,
          fee: 5,
        });
        await expect(
          conflict.marketplace.approveVariation(
            "r1",
            conflict.assignment.id,
          ),
        ).rejects.toBeInstanceOf(TopUpAlreadyPendingError);
        expect(respondedEvents(conflict.notifier)).toHaveLength(0);
      });

      it("超时自动拒绝给工人发一条 variationResponded approved: false：字段与手动拒绝一致，只发站内不发短信（#1784 拆 1/2）", async () => {
        const { marketplace, clock, notifier, sms, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        expect(sms.sent).toHaveLength(0);

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0]
            .status,
        ).toBe("rejected");
        const events = respondedEvents(notifier);
        expect(events).toHaveLength(1);
        expect(events.map((n) => n.userId)).toEqual(["w1"]);
        expect(events[0].event).toEqual({
          kind: "variationResponded",
          jobId: assignment.jobId,
          assignmentId: assignment.id,
          approved: false,
        });
        expect(sms.sent).toHaveLength(0);
      });

      it("超时自动拒绝的通知发送失败不拖垮拒绝：Variation 照常落库，只记通知一条日志，不记 auto-reject failed", async () => {
        // 前面几步的通知也失败，所以 spy 装在造数之后，只数自动拒绝这一条日志
        const { marketplace, repo, clock, assignment } = await pendingVariationOn(
          ZERO_FEE_CATEGORY_ID,
          { notifier: new PublishFailsNotifier() },
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          clock.advance(VARIATION_RESPONSE_WINDOW_MS);
          await marketplace.advanceToNow();

          expect(
            (await repo.getAssignment(assignment.id))?.variations.at(-1)
              ?.status,
          ).toBe("rejected");
          expect(error).toHaveBeenCalledTimes(1);
          expect(error.mock.calls[0][0]).toBe(
            `notification variationResponded ${assignment.id}: Error`,
          );
        } finally {
          error.mockRestore();
        }
      });

      it("不满足条件不发 variationResponded：没满 2 小时不发，Requester 已先回应（含条件更新落空）不多发", async () => {
        // 没满 2 小时：Variation 仍 pending，一条不发
        const early = await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        expect(respondedEvents(early.notifier)).toHaveLength(0);
        early.clock.advance(VARIATION_RESPONSE_WINDOW_MS - 1);
        await early.marketplace.advanceToNow();
        expect(
          (await early.marketplace.getAssignment(early.assignment.id))
            ?.variations[0].status,
        ).toBe("pending");
        expect(respondedEvents(early.notifier)).toHaveLength(0);

        // Requester 先手动拒绝：手动那条已发，超时推进不能再多发
        const manual = await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        await manual.marketplace.rejectVariation("r1", manual.assignment.id);
        const before = respondedEvents(manual.notifier).length;
        expect(before).toBe(1);
        manual.clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await manual.marketplace.advanceToNow();
        expect(respondedEvents(manual.notifier)).toHaveLength(before);

        // 并发下 Requester 抢先回应：条件更新落空返回 undefined，不发
        const raced = await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        vi.spyOn(raced.repo, "transitionAssignment").mockResolvedValueOnce(
          undefined,
        );
        raced.clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await raced.marketplace.advanceToNow();
        expect(respondedEvents(raced.notifier)).toHaveLength(0);
      });

      it("拒绝被拒不发 variationResponded：越权、并发条件更新落空都一条不发", async () => {
        const stranger = await checkedInAssignment();
        await stranger.marketplace.proposeVariation(
          "w1",
          stranger.assignment.id,
          variationInput(),
        );
        await expect(
          stranger.marketplace.rejectVariation("r2", stranger.assignment.id),
        ).rejects.toThrow(
          /cannot have its variation responded to by requester r2/,
        );
        expect(respondedEvents(stranger.notifier)).toHaveLength(0);

        const raced = await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        vi.spyOn(raced.repo, "transitionAssignment").mockResolvedValueOnce(
          undefined,
        );
        await expect(
          raced.marketplace.rejectVariation("r1", raced.assignment.id),
        ).rejects.toThrow(/no longer checkedIn/);
        expect(respondedEvents(raced.notifier)).toHaveLength(0);
      });
    });

    describe("2 小时未回应视为拒绝（advanceToNow，#400 拆 2/2）", () => {
      it("差 1ms 不满 2 小时：advanceToNow 后最后一条仍 pending、状态不动、不记账", async () => {
        const { marketplace, clock, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);

        clock.advance(VARIATION_RESPONSE_WINDOW_MS - 1);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations[0].status).toBe("pending");
        expect(current?.variations[0].respondedAt).toBeUndefined();
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("满 2 小时：最后一条变 rejected、respondedAt 等于推进时刻、Assignment 仍 checkedIn、账本条数不变", async () => {
        const { marketplace, clock, job, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        // 多推进 5 分钟：respondedAt 是推进时的 now，不是 proposedAt + 2h
        clock.advance(VARIATION_RESPONSE_WINDOW_MS + 5 * 60 * 1000);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations[0]).toEqual({
          amount: 2_500,
          status: "rejected",
          note: { text: "Stairs involved, needs a second mover", lang: "en" },
          proposedAt: checkInOpensAt(job.timeWindow),
          respondedAt: clock.now(),
        });
        expect(current?.variations[0].respondedAt?.getTime()).toBe(
          CHECK_IN_OPEN_AT.getTime() + VARIATION_RESPONSE_WINDOW_MS + 5 * 60 * 1000,
        );
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("时钟再前进后重复 advanceToNow：不抛错、不因重复推进改写 respondedAt、不记账", async () => {
        const { marketplace, clock, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();
        const respondedAt = (
          await marketplace.getAssignment(assignment.id)
        )?.variations[0].respondedAt;
        clock.advance(60 * 60 * 1000);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("rejected");
        expect(current?.variations[0].respondedAt).toEqual(respondedAt);
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("Requester 已手动拒绝后再推进：不抛错、不改写手动拒绝的 respondedAt、不记账", async () => {
        const { marketplace, clock, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        clock.advance(90 * 1000);
        await marketplace.rejectVariation("r1", assignment.id);
        const manualRespondedAt = (
          await marketplace.getAssignment(assignment.id)
        )?.variations[0].respondedAt;

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("rejected");
        expect(current?.variations[0].respondedAt).toEqual(manualRespondedAt);
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("没有 Category 快照的旧 Job 也能超时拒绝：不读 Job、不记账", async () => {
        const { marketplace, clock, repo, job, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID);
        await repo.updateJob({ ...job, category: undefined });

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0]
            .status,
        ).toBe("rejected");
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("超时拒绝先于注入的 dueRules 执行：注入规则读到的最后一条已是 rejected", async () => {
        const statusesAtRule: string[] = [];
        let ruleCalls = 0;
        const { marketplace, clock, repo, assignment } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID, {
            dueRules: [
              async () => {
                ruleCalls += 1;
                const list = await repo.listAssignments();
                statusesAtRule.push(
                  list.find((a) => a.id === assignment.id)?.variations.at(-1)
                    ?.status ?? "none",
                );
              },
            ],
          });

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        // 注入规则只跑一次，且跑在内置的 2 小时超时拒绝之后
        expect(ruleCalls).toBe(1);
        expect(statusesAtRule).toEqual(["rejected"]);
      });

      it("单条 transitionAssignment 抛错：advanceToNow 不抛错、另一条照常 rejected、注入的 dueRules 照常执行；去掉故障后再推进，失败那条也 rejected", async () => {
        let ruleCalls = 0;
        const { marketplace, clock, repo, assignment: failing } =
          await pendingVariationOn(ZERO_FEE_CATEGORY_ID, {
            dueRules: [
              async () => {
                ruleCalls += 1;
              },
            ],
          });
        const job2 = await marketplace.publishJob({
          ...publishInput("r1"),
          categoryId: ZERO_FEE_CATEGORY_ID,
        });
        const grabbed2 = await marketplace.grab("w2", job2.id);
        await marketplace.checkIn("w2", grabbed2.id, {
          beforePhotos: [withCapture("before-photo-bytes")],
        });
        const other = await marketplace.proposeVariation(
          "w2",
          grabbed2.id,
          variationInput(),
        );

        // 包一层 repo：只让 failing 那条的条件更新抛错（模拟 PG 序列化失败）
        let faulty = true;
        const original = repo.transitionAssignment.bind(repo);
        repo.transitionAssignment = (next, expected) => {
          if (faulty && next.id === failing.id) {
            return Promise.reject(new Error("could not serialize access"));
          }
          return original(next, expected);
        };
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          clock.advance(VARIATION_RESPONSE_WINDOW_MS);
          await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

          expect(
            (await marketplace.getAssignment(other.id))?.variations[0].status,
          ).toBe("rejected");
          expect(
            (await marketplace.getAssignment(failing.id))?.variations[0].status,
          ).toBe("pending");
          expect(ruleCalls).toBe(1);
          // 日志只写 assignment id 与错误类型，不写 message
          expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining(failing.id),
          );
          expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(
            "could not serialize access",
          );
        } finally {
          errorSpy.mockRestore();
        }

        faulty = false;
        clock.advance(60 * 1000);
        await marketplace.advanceToNow();

        const recovered = await marketplace.getAssignment(failing.id);
        expect(recovered?.variations[0].status).toBe("rejected");
        expect(recovered?.variations[0].respondedAt).toEqual(clock.now());
        expect(ruleCalls).toBe(2);
      });

      it("手动拒绝：FEE 余额不变、账本不新增条目（plumbing 生效费率 5% + $0，非零）", async () => {
        const { marketplace, assignment } =
          await pendingVariationOn("plumbing");
        const feeBefore = balances(await marketplace.getLedger()).get("FEE");
        expect(feeBefore).toBe(500);

        await marketplace.rejectVariation("r1", assignment.id);

        const entries = await marketplace.getLedger();
        expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH);
        expect(balances(entries).get("FEE")).toBe(feeBefore);
      });

      it("超时拒绝：FEE 余额不变、账本不新增条目", async () => {
        const { marketplace, clock, assignment } =
          await pendingVariationOn("plumbing");
        const feeBefore = balances(await marketplace.getLedger()).get("FEE");
        expect(feeBefore).toBe(500);

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        const entries = await marketplace.getLedger();
        expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH);
        expect(balances(entries).get("FEE")).toBe(feeBefore);
      });

      it("参照（#3688）：没批准、单纯超时未回应的仍写 rejected，只给工人发一条 variationResponded（approved: false），没有到期未付款通知", async () => {
        const { marketplace, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("rejected");
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([]);
        expect(
          notifier.items
            .filter((n) => n.event.kind === "variationResponded")
            .map((n) => n.event),
        ).toEqual([
          {
            kind: "variationResponded",
            jobId: assignment.jobId,
            assignmentId: assignment.id,
            approved: false,
          },
        ]);
      });

      it("到期未付款通知：工人那条 publish 抛错，发单方照收，只记一条固定日志，推进不抛错、状态照写（#3688）", async () => {
        const { marketplace, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        await marketplace.approveVariation("r1", assignment.id);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(notifier, "publish").mockRejectedValueOnce(
          new Error("push down"),
        );
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();
          expect(error.mock.calls).toEqual([
            [
              `notification variationExpiredUnpaidWorker ${assignment.id}: Error`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("expiredUnpaid");
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "r1:variationExpiredUnpaidRequester",
        ]);
      });

      it("到期未付款通知：查发单方收件人抛错，工人照收，只记一条固定日志，推进不抛错、状态照写（#3688）", async () => {
        const { marketplace, clock, notifier, repo, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        await marketplace.approveVariation("r1", assignment.id);
        vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
          new TypeError("db down"),
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();
          expect(error.mock.calls).toEqual([
            [
              `notification variationExpiredUnpaidRequester ${assignment.id}: TypeError`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("expiredUnpaid");
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
        ]);
      });

      it("Organization 名下 Job：到期未付款只发给发布 Member 一条 variationExpiredUnpaidRequester，管理员与 orgId 不收（ADR 0007，#3688）", async () => {
        const { marketplace, clock, notifier, org } = await orgWithMembers({
          instantPayment: false,
        });
        const job = await marketplace.publishJob({
          ...publishInput(org.id),
          publishedBy: "m1",
        });
        await marketplace.confirmJobPayment(job.id);
        const grabbed = await marketplace.grab("w1", job.id);
        // 签到时间规则（#1541）：拨到开放时刻再签到
        clock.set(checkInOpensAt(job.timeWindow));
        await marketplace.checkIn("w1", grabbed.id, {
          beforePhotos: [withCapture("before-photo-bytes")],
        });
        await marketplace.proposeVariation("w1", grabbed.id, variationInput());
        const approve = await marketplace.approveVariation(org.id, grabbed.id);
        assert(approve.kind === "topUpPending");

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "m1:variationExpiredUnpaidRequester",
        ]);
      });

      it("超时拒绝与批准并发（Promise.all）：推进不抛错，Variation 终态唯一为 rejected，账本不记 Variation 分录（#2186）", async () => {
        const { marketplace, clock, assignment } =
          await pendingVariationOn("plumbing");
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);

        const [approve, advanced] = await Promise.all([
          capture(marketplace.approveVariation("r1", assignment.id)),
          capture(marketplace.advanceToNow()),
        ]);
        // 超时拒绝被批准抢先时不抛错、不打断整个推进
        expect(advanced.ok).toBe(true);

        // 批准只记待补付、不写 Assignment（#2186）：推进总能把 Variation
        // 视为拒绝；批准要么在校验时被超时挡下（/has expired/）、要么
        // 只记下一笔 pending Top-up，两种都算对
        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations.at(-1)?.status).toBe("rejected");
        if (approve.ok) {
          expect(approve.value).toMatchObject({ kind: "topUpPending" });
        } else {
          expect(String(approve.error)).toMatch(
            /has expired and counts as rejected/,
          );
        }

        // 补付到账才记账（#2185）：账本不记 Variation 分录。批准先落库
        // 时留下的 pending Top-up 由 #2187 作废，这里不断言它的状态。
        const variationEntries = (await marketplace.getLedger()).filter(
          (e) => e.memo === "Variation" || e.memo === "Variation Service Fee",
        );
        expect(variationEntries).toHaveLength(0);
      });

      it("过了 2 小时截止点、推进还没跑时批准：记 Top-up 前抛错，不记 Top-up、不扣款、不记账，Variation 仍待推进", async () => {
        const { marketplace, payments, repo, clock, assignment } =
          await pendingVariationOn("plumbing");
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);

        const approve = await capture(
          marketplace.approveVariation("r1", assignment.id),
        );

        expect(approve.ok).toBe(false);
        if (approve.ok) throw new Error("expected rejection");
        expect(String(approve.error)).toMatch(
          /has expired and counts as rejected/,
        );
        // 不扣款、不记 Top-up，账目也没有新增
        expect(await topUpsOf(repo, assignment.jobId)).toHaveLength(0);
        expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH);
        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("pending");

        // 推进照常把它视为拒绝
        await marketplace.advanceToNow();
        const after = await marketplace.getAssignment(assignment.id);
        expect(after?.variations[0].status).toBe("rejected");
      });

      it("批准记下 Top-up 后推进写成 expiredUnpaid：同时取消 Top-up 的 PI 并作废（Top-up 转 void、PI canceled），不扣款、不记账，发单方和工人各恰一条到期未付款通知、不发 variationResponded（#2278、#3688）", async () => {
        // 关掉立即到账：包装版会在批准后立即 confirmTopUp 生效，看不到
        // 「记了 Top-up 还没到账」的中间态
        const { marketplace, repo, payments, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        // 截止前发起批准：校验都过，只记 pending Top-up 与 PI（#2186 起
        // 不再扣款）——窗口过了没到账，推进拒绝时要连 PI 一起取消
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        const paymentIntentId = approve.topUp.paymentIntentId;
        assert(paymentIntentId !== undefined);
        const ledgerBefore = await marketplace.getLedger();
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        expect(current?.variations[0].respondedAt).toEqual(clock.now());

        // Top-up 作废、PI 取消：晚到的钱不再扣款，也不会再生效
        const topUp = await repo.getTopUp(approve.topUp.id);
        expect(topUp?.status).toBe("void");
        expect(topUp?.paymentIntentId).toBe(paymentIntentId);
        expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
          "canceled",
        );

        // 不扣款、不记 Variation 分录：账本与 FEE 余额不变
        const entries = await marketplace.getLedger();
        expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH);
        expect(balances(entries).get("FEE")).toBe(500);

        // 分录条数与内容都与推进前逐字相等
        expect(entries).toEqual(ledgerBefore);

        // 通知：工人、发单方各恰好一条对应 kind，不再发 variationResponded
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
        expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);
      });

      it("取消时网关报 PI 已成功：Variation 照样写 expiredUnpaid，Top-up 留 pending 等 confirmTopUp 退回，PI 保持 succeeded、不退款（#2278）", async () => {
        const { marketplace, repo, payments, clock, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        const paymentIntentId = approve.topUp.paymentIntentId;
        assert(paymentIntentId !== undefined);
        // 窗口内钱已扣到网关（Requester 刚在付款页付完），作废前取消
        // 撞上已成功
        await payments.succeed(paymentIntentId);

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        // 不作废：钱已在网关到账，留 pending 交给 confirmTopUp 全额退回
        const topUp = await repo.getTopUp(approve.topUp.id);
        expect(topUp?.status).toBe("pending");
        expect(topUp?.paymentIntentId).toBe(paymentIntentId);
        expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
          "succeeded",
        );
        expect(payments.refunds).toHaveLength(0);
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH,
        );
      });

      it("批准后窗口过期、推进还没跑时晚到的钱先被 confirmTopUp 退回（Top-up 已 refunded）：推进仍写 expiredUnpaid，工人、发单方各恰一条到期通知、不发 variationResponded，账本不变（#3910）", async () => {
        const { marketplace, repo, payments, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        const paymentIntentId = approve.topUp.paymentIntentId;
        assert(paymentIntentId !== undefined);
        const ledgerBefore = await marketplace.getLedger();

        // 窗口过了、推进还没跑，钱这时才到：confirmTopUp 判定已不能生效，
        // 先全额退回，Top-up 转 refunded
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await payments.succeed(paymentIntentId);
        await marketplace.confirmTopUp(approve.topUp.id, paymentIntentId);
        expect(await repo.getTopUp(approve.topUp.id)).toMatchObject({
          status: "refunded",
        });
        expect(payments.refunds).toHaveLength(1);
        // 推进这一步对网关的调用从这之后记（#3931）：已退回的那笔不该再动
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");

        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        // 发单方批准过（名下有这条 Variation 的 Top-up）但窗口内没到账：
        // 是到期未付款，不是「已拒绝」
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        expect(current?.variations[0].respondedAt).toEqual(clock.now());
        // 已退回的 Top-up 不再动：仍是 refunded，不重复退款、不取消 PI
        expect(await repo.getTopUp(approve.topUp.id)).toMatchObject({
          status: "refunded",
        });
        expect(payments.refunds).toHaveLength(1);
        expect(cancelSpy).not.toHaveBeenCalled();

        // 通知：工人、发单方各恰好一条对应 kind，不再发 variationResponded
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
        expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);

        // 账本不变：条数与内容都与批准后、推进前逐字相等
        const entries = await marketplace.getLedger();
        expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH);
        expect(entries).toEqual(ledgerBefore);
      });

      it("上一条批准过（到期未付款，Top-up 已作废）后重新提出的新一条从没被批准，超时仍是 rejected、只发 variationResponded：批准与否按槽位（assignmentId + variationIndex）逐条认，不借用上一条的 Top-up（#3910）", async () => {
        const { marketplace, repo, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        // 第一条：批准但窗口内没付款，到期写 expiredUnpaid，Top-up 作废
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();
        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("expiredUnpaid");
        expect((await repo.getTopUp(approve.topUp.id))?.status).toBe("void");

        // 重新提出的新一条占新的槽位（variationIndex 1），发单方没批准过
        await marketplace.proposeVariation("w1", assignment.id, variationInput());
        const notificationsBefore = notifier.items.length;
        const ledgerBefore = await marketplace.getLedger();
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations).toHaveLength(2);
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        // 从没批准就超时：仍是「已拒绝」，不因为上一条有 Top-up 变成到期未付款
        expect(current?.variations[1].status).toBe("rejected");
        // 只多一条给工人的 variationResponded，没有到期未付款通知
        expect(
          notifier.items
            .slice(notificationsBefore)
            .map((n) => `${n.userId}:${n.event.kind}`),
        ).toEqual(["w1:variationResponded"]);
        expect(await marketplace.getLedger()).toEqual(ledgerBefore);
      });

      it.each([
        ["void"],
        ["refunded"],
      ] as const)(
        "别的 Assignment 同 index 的 Top-up（%s）不算本条批准过：上一个 Worker 批准后放弃，重新抢单的 Worker 提出的 index 0 从没被批准，超时仍是 rejected、只发 variationResponded（#3931）",
        async (staleStatus) => {
          const {
            marketplace,
            repo,
            payments,
            clock,
            notifier,
            job,
            assignment,
          } = await pendingVariationOn("plumbing", { instantPayment: false });
          // 上一个 Worker（w1）这条批准过但没付款：槽位（w1 的 Assignment
          // + index 0）上留下一笔 Top-up
          const approve = await marketplace.approveVariation("r1", assignment.id);
          assert(approve.kind === "topUpPending");
          const paymentIntentId = approve.topUp.paymentIntentId;
          assert(paymentIntentId !== undefined);
          // 开始前放弃：Assignment 转 withdrawn、这条 Variation 转 rejected、
          // Job 回 open；这笔 Top-up 不随放弃作废
          await marketplace.abandon("w1", assignment.id);
          const abandoned = await marketplace.getAssignment(assignment.id);
          expect(abandoned?.status).toBe("withdrawn");
          expect(abandoned?.variations[0].status).toBe("rejected");
          expect((await marketplace.getJob(job.id))?.status).toBe("open");
          // 这笔 Top-up 放弃后还是 pending（作废规则 topUpVoidRule 不在这个
          // 夹具的排期里）：手动把它转成不再 pending。void 档直接作废；
          // refunded 档是放弃后钱才到——Assignment 已不是 checkedIn，
          // confirmTopUp 不能让它生效，全额退回
          if (staleStatus === "void") {
            assert(await repo.voidPendingTopUp(approve.topUp.id));
          } else {
            await payments.succeed(paymentIntentId);
            await marketplace.confirmTopUp(approve.topUp.id, paymentIntentId);
          }
          expect(await repo.getTopUp(approve.topUp.id)).toMatchObject({
            status: staleStatus,
          });

          // Job 重新开放，另一个 Worker（w2）Grab、签到、提出自己的
          // Variation：新 Assignment 的 variations 从空起算，index 同样是 0
          await grantPlumberCredential(repo, "w2");
          clock.advance(60_000);
          const reGrabbed = await marketplace.grab("w2", job.id);
          expect(reGrabbed.id).not.toBe(assignment.id);
          await marketplace.checkIn("w2", reGrabbed.id, {
            beforePhotos: [withCapture("before-photo-bytes")],
          });
          const reproposed = await marketplace.proposeVariation(
            "w2",
            reGrabbed.id,
            variationInput(),
          );
          // 场景就位：这个 Job 上只有 w1 那一笔 Top-up（已不是 pending），
          // index 与 w2 这条相同、assignmentId 不同；w2 的这条从没被批准
          const topUpsBefore = await topUpsOf(repo, job.id);
          expect(topUpsBefore).toHaveLength(1);
          expect(topUpsBefore[0]).toMatchObject({
            kind: "variation",
            assignmentId: assignment.id,
            variationIndex: 0,
            status: staleStatus,
          });
          expect(reproposed.variations).toHaveLength(1);
          expect(reproposed.variations[0].status).toBe("pending");

          const notificationsBefore = notifier.items.length;
          const ledgerBefore = await marketplace.getLedger();
          clock.advance(VARIATION_RESPONSE_WINDOW_MS);
          await marketplace.advanceToNow();

          const current = await marketplace.getAssignment(reGrabbed.id);
          expect(current?.status).toBe("checkedIn");
          expect(current?.variations).toHaveLength(1);
          // 从没批准就超时：仍是「已拒绝」，不因为同 index 的别的 Assignment
          // 有 Top-up 变成到期未付款
          expect(current?.variations[0].status).toBe("rejected");
          // 只多一条给 w2 的 variationResponded，没有到期未付款通知
          expect(
            notifier.items
              .slice(notificationsBefore)
              .map((n) => `${n.userId}:${n.event.kind}`),
          ).toEqual(["w2:variationResponded"]);
          expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([]);
          expect(await marketplace.getLedger()).toEqual(ledgerBefore);
        },
      );

      it("取消时网关出错：打恰好一条固定告警，Variation 照样写 expiredUnpaid，Top-up 留 pending、PI 不动，推进不抛错（#2278）", async () => {
        const { marketplace, repo, payments, clock, notifier, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        const topUpId = approve.topUp.id;
        const paymentIntentId = approve.topUp.paymentIntentId;
        assert(paymentIntentId !== undefined);
        const cancelSpy = vi
          .spyOn(payments, "cancelPaymentIntent")
          .mockRejectedValueOnce(new Error("gateway unavailable"));
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();

          // 整行精确相等：恰好一条告警，只有 topUpId、intentId 与错误名
          // （断言放在 restore 之前：mockRestore 会清空 mock.calls）
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] variation-topup-cancel-failed topUpId=${topUpId} intentId=${paymentIntentId} error=Error`,
            ],
          ]);
          expect(cancelSpy).toHaveBeenCalledTimes(1);
        } finally {
          error.mockRestore();
        }

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
        expect(notificationKinds(notifier, ["variationResponded"])).toEqual([]);
        // PI 状态未知就留在 pending：晚到的钱由 confirmTopUp 退回兜底
        expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
        expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
          "requires_payment_method",
        );
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH,
        );
      });

      it("没建 PI 的待补付 Top-up：推进写成 expiredUnpaid 时直接作废，不碰网关（#2278）", async () => {
        const { marketplace, repo, payments, clock, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
        // 直接造一笔没 PI 的 pending Variation Top-up（绕过批准路径）
        const saved = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
        });

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect((await repo.getTopUp(saved.id))?.status).toBe("void");
        expect(cancelSpy).not.toHaveBeenCalled();
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH,
        );
      });

      it("没建 PI 的待补付 Top-up 作废时库抛错：告警只带 topUpId 与错误名、不带 intentId，Top-up 留 pending，推进不抛错（#2333 代理验收补充）", async () => {
        const { marketplace, repo, payments, clock, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
        const saved = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
        });
        const voidSpy = vi
          .spyOn(repo, "voidPendingTopUp")
          .mockRejectedValueOnce(new Error("db unavailable"));
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();

          // 整行精确相等：没 PI 时字段只有 topUpId 与错误名
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] variation-topup-cancel-failed topUpId=${saved.id} error=Error`,
            ],
          ]);
          expect(voidSpy).toHaveBeenCalledTimes(1);
        } finally {
          error.mockRestore();
        }

        expect(cancelSpy).not.toHaveBeenCalled();
        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        expect((await repo.getTopUp(saved.id))?.status).toBe("pending");
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH,
        );
      });

      it("只作废被拒那条 Variation 的槽位：同一 Job 的 Price Change 待补付、别的 variationIndex 的待补付都留 pending（#2290 代理验收）", async () => {
        const { marketplace, repo, payments, clock, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
        const priceChange = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "price_change",
          newPrice: 20_000,
          amount: 2_500,
          fee: 125,
        });
        // 槽位不同（variationIndex 1 不是当前末尾那条 0）：不该被碰
        const otherIndex = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 1,
          amount: 2_500,
          fee: 125,
        });
        const current = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
        });

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        expect((await repo.getTopUp(current.id))?.status).toBe("void");
        expect((await repo.getTopUp(priceChange.id))?.status).toBe("pending");
        expect((await repo.getTopUp(otherIndex.id))?.status).toBe("pending");
        expect(cancelSpy).not.toHaveBeenCalled();
        // 槽位对得上的待补付说明已批准：到期写 expiredUnpaid
        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("expiredUnpaid");
      });

      it("作废前这笔已被别的路径转终态（refunded）：共用函数回 stale，跳过、不告警、不重写作废（#2327）", async () => {
        const { marketplace, repo, payments, clock, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
        // 直接造一笔没 PI 的 pending Variation Top-up（绕过批准路径）
        const saved = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
        });
        const voidTopUpSpy = vi.spyOn(repo, "voidTopUp");
        const voidPendingSpy = vi.spyOn(repo, "voidPendingTopUp");
        // 竞态插进批量查 Top-up 那一步：拿到 pending 快照的同时，退款
        // 登记已把这笔转成 refunded（#1987）——作废前已不是 pending
        const original = repo.getTopUpsByJobIds.bind(repo);
        vi.spyOn(repo, "getTopUpsByJobIds").mockImplementationOnce(
          async (jobIds) => {
            const grouped = await original(jobIds);
            await repo.markTopUpRefunded(saved.id, "re_x");
            return grouped;
          },
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();
          // stale 是「别的路径已处理完」，不是失败：一条告警都不打
          expect(error.mock.calls).toEqual([]);
        } finally {
          error.mockRestore();
        }

        // 走的是共用函数：只试 voidPendingTopUp（恰好 1 次、转不动
        // refunded），不再碰允许 applied → void 的旧入口 voidTopUp；
        // 去 cancelAndVoidTopUp 换回内联实现这两条就会变红
        expect(voidTopUpSpy).not.toHaveBeenCalled();
        expect(voidPendingSpy).toHaveBeenCalledTimes(1);
        expect(cancelSpy).not.toHaveBeenCalled();
        // refunded 不被改写成 void，跳过后维持终态
        expect((await repo.getTopUp(saved.id))?.status).toBe("refunded");
        // Variation 照样到期关闭（expiredUnpaid）、推进不抛错、账本不新增
        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.variations[0].status).toBe("expiredUnpaid");
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH,
        );
      });

      it("批量查 Top-up 出错：按同一个 key 打恰好一条告警（带被拒的 Assignment id），Variation 照样拒绝、Top-up 留 pending、不碰网关、推进不抛错（#2290 代理验收）", async () => {
        const { marketplace, repo, payments, clock, job, assignment } =
          await pendingVariationOn("plumbing", { instantPayment: false });
        const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
        const saved = await repo.savePendingTopUp({
          jobId: job.id,
          kind: "variation",
          assignmentId: assignment.id,
          variationIndex: 0,
          amount: 2_500,
          fee: 125,
        });
        vi.spyOn(repo, "getTopUpsByJobIds").mockRejectedValueOnce(
          new Error("db down"),
        );
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        try {
          await marketplace.advanceToNow();
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] variation-topup-cancel-failed assignmentIds=${assignment.id} error=Error`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }

        const after = await marketplace.getAssignment(assignment.id);
        expect(after?.variations[0].status).toBe("rejected");
        expect((await repo.getTopUp(saved.id))?.status).toBe("pending");
        expect(cancelSpy).not.toHaveBeenCalled();
      });

      it("一轮推进两条到期 Assignment：pending Top-up 只批量查一次（按两条 jobIds），两条都写成 expiredUnpaid、两笔 Top-up 都作废（#1101、#2278）", async () => {
        const { marketplace, repo, clock, notifier } = await setup({
          instantPayment: false,
        });
        await grantPlumberCredential(repo, "w1");
        await grantPlumberCredential(repo, "w2");
        // 两个 Job 用两个 Worker：同一 Time Window 重叠，一个 Worker
        // Grab 不了第二张（#13）
        const jobIds: string[] = [];
        const topUpIds: string[] = [];
        for (const workerId of ["w1", "w2"] as const) {
          const job = await marketplace.publishJob({
            ...publishInput("r1"),
            categoryId: "plumbing",
          });
          await marketplace.confirmJobPayment(job.id);
          const grabbed = await marketplace.grab(workerId, job.id);
          clock.set(checkInOpensAt(job.timeWindow));
          await marketplace.checkIn(workerId, grabbed.id, {
            beforePhotos: [withCapture("before-photo-bytes")],
          });
          const proposed = await marketplace.proposeVariation(
            workerId,
            grabbed.id,
            variationInput(),
          );
          const saved = await repo.savePendingTopUp({
            jobId: job.id,
            kind: "variation",
            assignmentId: proposed.id,
            variationIndex: 0,
            amount: 2_500,
            fee: 125,
          });
          jobIds.push(job.id);
          topUpIds.push(saved.id);
        }
        const querySpy = vi.spyOn(repo, "getTopUpsByJobIds");
        const ledgerBefore = await marketplace.getLedger();

        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();

        // pending Top-up 只批量查一次，jobIds 一并传入
        expect(querySpy).toHaveBeenCalledTimes(1);
        expect(querySpy.mock.calls[0]?.[0]).toEqual(jobIds);
        for (const jobId of jobIds) {
          const assignment = (await repo.listAssignments()).find(
            (a) => a.jobId === jobId,
          );
          assert(assignment !== undefined);
          expect(assignment.variations[0].status).toBe("expiredUnpaid");
        }
        for (const topUpId of topUpIds) {
          expect((await repo.getTopUp(topUpId))?.status).toBe("void");
        }
        // 推进本身不记账：两条都到期未付款，账本分录不变
        expect(await marketplace.getLedger()).toEqual(ledgerBefore);
        // 两条各通知双方：按轮到的顺序，先工人后发单方（两个 Job 同一发单方 r1）
        expect(notificationKinds(notifier, EXPIRED_UNPAID_KINDS)).toEqual([
          "w1:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
          "w2:variationExpiredUnpaidWorker",
          "r1:variationExpiredUnpaidRequester",
        ]);
      });
      it.each([
        ["取消时网关报 PI 已成功", true],
        ["取消时网关出错、之后钱才到账", false],
      ] as const)(
        "%s：超时（expiredUnpaid）之后到账的钱由 confirmTopUp 全额退回——Top-up 转 refunded、Variation 保持 expiredUnpaid、账本不变、不发批准通知（#2278）",
        async (_label, gatewaySaysSucceeded) => {
          const { marketplace, repo, payments, notifier, clock, assignment } =
            await pendingVariationOn("plumbing", { instantPayment: false });
          const approve = await marketplace.approveVariation(
            "r1",
            assignment.id,
          );
          assert(approve.kind === "topUpPending");
          const topUpId = approve.topUp.id;
          const paymentIntentId = approve.topUp.paymentIntentId;
          assert(paymentIntentId !== undefined);
          if (gatewaySaysSucceeded) {
            // 取消撞上已成功：窗口内 Requester 已在付款页付完
            await payments.succeed(paymentIntentId);
          } else {
            // 网关出错（#2290 代理验收：不 mock 的话 Fake 会真把 PI 取消、
            // Top-up 转 void，测到的是 void 退款分支而不是本组声称的
            // 「留 pending 后晚到账」）
            vi.spyOn(payments, "cancelPaymentIntent").mockRejectedValueOnce(
              new Error("gateway unavailable"),
            );
          }
          const error = vi.spyOn(console, "error").mockImplementation(() => {});
          clock.advance(VARIATION_RESPONSE_WINDOW_MS);
          try {
            await marketplace.advanceToNow();
            // 已成功：不告警；出错：恰好一条固定告警（restore 前断言）
            expect(error.mock.calls).toEqual(
              gatewaySaysSucceeded
                ? []
                : [
                    [
                      `[ops-alert] variation-topup-cancel-failed topUpId=${topUpId} intentId=${paymentIntentId} error=Error`,
                    ],
                  ],
            );
          } finally {
            error.mockRestore();
          }
          const rejectedBefore = await repo.getAssignment(assignment.id);
          assert(rejectedBefore !== undefined);
          expect(rejectedBefore.variations[0].status).toBe("expiredUnpaid");
          // 两条路径推进后 Top-up 都留在 pending，晚到的钱才走「Variation
          // 已拒」的退回分支（不是 void 分支）
          expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
          if (!gatewaySaysSucceeded) {
            // 取消失败后钱晚到：网关把 PI 扣款成功（canceled 的 PI 不会
            // 扣款，所以晚到只发生在留 pending 的这两条路径）
            await payments.succeed(paymentIntentId);
          }
          const ledgerBefore = await marketplace.getLedger();
          // 推进本身会发两条到期未付款通知，
          // notificationsBefore 要在推进之后取
          const notificationsBefore = notifier.items.length;

          await marketplace.confirmTopUp(topUpId, paymentIntentId);

          // 全额退款：恰好一笔、amount + fee、幂等键按 Top-up、无分录
          expect(payments.refunds).toHaveLength(1);
          const refund = payments.refunds[0];
          assert(refund !== undefined);
          expect(refund.paymentIntentId).toBe(paymentIntentId);
          expect(refund.amount).toBe(2_625);
          expect(refund.idempotencyKey).toBe(`topup-refund:${topUpId}`);
          expect(refund.ledgerEntryId).toBeNull();
          const topUp = await repo.getTopUp(topUpId);
          expect(topUp?.status).toBe("refunded");
          expect(topUp?.refundReference).toBe(refund.reference);
          // Variation 保持 expiredUnpaid：整条 Assignment 逐字不变
          expect(await repo.getAssignment(assignment.id)).toEqual(
            rejectedBefore,
          );
          // 账本不变
          expect(await marketplace.getLedger()).toEqual(ledgerBefore);
          // 不发别的通知：推进那两条到期未付款之后一条不加
          expect(notifier.items).toHaveLength(notificationsBefore);
          expect(
            notifier.items.some(
              (n) => n.event.kind === "variationResponded" && n.event.approved,
            ),
          ).toBe(false);
        },
      );
    });

    describe("Variation 被拒后免责退出（#402）", () => {
      /**
       * 发布 → Grab → 在 Time Window（12-09 08:00–12:00Z）内带定位
       * Check-in → 提一笔 Variation，等审批。NOW（12-08 08:00Z）早于
       * 窗口开始，默认签到时刻（开始前 1 小时，#1618）仍在窗口外，拿
       * 不到 Call-out Fee——checkIn 只拦早于开始前 1 小时的签到，
       * [start − 1h, start) 内也能签成，是否落在窗口内仍由
       * callOutFeeFor 判定，所以要专门把时钟拨进窗口再签到。
       */
      async function inWindowCheckedInWithVariation(
        overrides?: Partial<PublishJobInput>,
        // #642 起 Variation 金额受累计上限（Job 价格）约束：把价格压低
        // 的用例（Job 价格 2_000 < 默认本笔 2_500）要连带压低本笔。
        variationAmount: number = variationInput().amount,
        // 关掉立即到账（已批准未付款的用例，#3688）时透传给 setup
        options?: SetupOptions,
      ) {
        const ctx = await setup(options);
        // overrides 常带 categoryId: "plumbing"（非零费率 / Call-out 用例）：
        // Grab 前给 w1 造一张有效的 plumber（#717），其余 Category 不受影响。
        await grantPlumberCredential(ctx.repo);
        const job = await ctx.marketplace.publishJob({
          ...publishInput("r1"),
          ...overrides,
        });
        // 关掉立即到账时 publishJob 停在 pendingPayment，要手动确认付款才能 Grab
        if (options?.instantPayment === false) {
          await ctx.marketplace.confirmJobPayment(job.id);
        }
        const grabbed = await ctx.marketplace.grab("w1", job.id);
        // No-show 截止（开始 + 30 分钟宽限）之前的窗口内时刻（#2547）
        const checkedInAt = new Date("2026-12-09T08:15:00.000Z");
        ctx.clock.set(checkedInAt);
        await ctx.marketplace.checkIn("w1", grabbed.id, {
          beforePhotos: [withCapture("before-photo-bytes")],
          location: {
            lat: -36.848461,
            lng: 174.763331,
            accuracyM: 12.6,
            capturedAt: checkedInAt,
          },
        });
        const proposed = await ctx.marketplace.proposeVariation("w1", grabbed.id, {
          ...variationInput(),
          amount: variationAmount,
        });
        return { ...ctx, job, assignment: proposed };
      }

      it("端到端「提出 → 批准 → 再提出 → 拒绝 → 退出」：SECURED 归零、账户余额之和为 0，Call-out Fee 与 Refund 各一笔", async () => {
        const { marketplace, clock, payments, job, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.approveVariation("r1", assignment.id);
        await marketplace.proposeVariation("w1", assignment.id, {
          amount: 1_500,
          note: { text: "Second floor", lang: "en" },
        });
        clock.advance(60 * 1000);
        await marketplace.rejectVariation("r1", assignment.id);
        clock.advance(60 * 1000);
        const withdrawnAt = clock.now();

        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        // 退出改 Assignment（状态 withdrawn、最后一条（被拒那笔）带
        // withdrawnAt）与 Job（同一事务里转 cancelled，不重新开放，#963）
        expect(next.status).toBe("withdrawn");
        expect(next.variations).toHaveLength(2);
        expect(next.variations[0]).toMatchObject({ status: "approved" });
        expect(next.variations[1]).toMatchObject({
          status: "rejected",
          withdrawnAt,
        });
        expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");

        // 金额从账本净额算（netForJob）：发布 10_000 + 批准追加 2_500
        // = 12_500；Call-out Fee = min(4_000, 12_500)，Refund = 8_500
        const entries = await marketplace.getLedger();
        expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
          expect.objectContaining({
            from: `SECURED:${job.id}`,
            to: "PAYABLE:w1",
            amount: 4_000,
            jobId: job.id,
            at: withdrawnAt,
          }),
        ]);
        expect(entries.filter((e) => e.memo === "Refund")).toEqual([
          expect.objectContaining({
            from: `SECURED:${job.id}`,
            to: "REQUESTER:r1",
            amount: 8_500,
            jobId: job.id,
            at: withdrawnAt,
          }),
        ]);
        // SECURED 余额归 0；账本收支平衡：所有账户余额之和为 0
        const accountBalances = balances(entries);
        expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
        let sumOfAll = 0;
        for (const balance of accountBalances.values()) {
          sumOfAll += balance;
        }
        expect(sumOfAll).toBe(0);
        // 不调 payments：批准的追加记在账本里（补付走 Top-up 的 PI，
        // #2186 起不再扣款），退出本身不动钱，没有 payout
        expect(payments.payouts).toEqual([]);
      });

      it("到期未付款（expiredUnpaid）同被拒：已批准但窗口内没到账的 Variation 推进后可以免责退出，最后一条保持 expiredUnpaid 并带 withdrawnAt，Job 转 cancelled、SECURED 归零，Call-out Fee 与被拒退出一致（#3688）", async () => {
        const { marketplace, clock, job, assignment } =
          await inWindowCheckedInWithVariation(undefined, undefined, {
            instantPayment: false,
          });
        const approve = await marketplace.approveVariation("r1", assignment.id);
        assert(approve.kind === "topUpPending");
        clock.advance(VARIATION_RESPONSE_WINDOW_MS);
        await marketplace.advanceToNow();
        expect(
          (await marketplace.getAssignment(assignment.id))?.variations[0].status,
        ).toBe("expiredUnpaid");

        clock.advance(60 * 1000);
        const withdrawnAt = clock.now();
        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        expect(next.status).toBe("withdrawn");
        expect(next.variations).toHaveLength(1);
        expect(next.variations[0]).toMatchObject({
          status: "expiredUnpaid",
          withdrawnAt,
        });
        expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
        const entries = await marketplace.getLedger();
        // 追加没到账，不进账本：Call-out Fee 仍按已托管的 10_000 算出 4_000
        expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
          expect.objectContaining({
            from: `SECURED:${job.id}`,
            to: "PAYABLE:w1",
            amount: 4_000,
            at: withdrawnAt,
          }),
        ]);
        expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
      });


      it("Call-out Fee 为 0（签到没带定位）：不写这一笔，Secured 净额全额退回 Requester", async () => {
        const { marketplace, job, assignment } = await checkedInAssignment();
        await marketplace.proposeVariation("w1", assignment.id, variationInput());
        await marketplace.rejectVariation("r1", assignment.id);

        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        expect(next.status).toBe("withdrawn");
        const entries = await marketplace.getLedger();
        expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([]);
        expect(entries.filter((e) => e.memo === "Refund")).toEqual([
          expect.objectContaining({
            from: `SECURED:${job.id}`,
            to: "REQUESTER:r1",
            amount: 10_000,
            jobId: job.id,
          }),
        ]);
        expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
      });

      it("Job 价格低于 Call-out Fee：付到已托管净额为止，Refund 为 0 不写（decided）", async () => {
        // plumbing 的 Call-out Fee 是 8_000，价格 2_000；本笔 1_500
        // 不超过累计上限（Job 价格 2_000）
        const { marketplace, job, assignment } =
          await inWindowCheckedInWithVariation(
            {
              categoryId: "plumbing",
              price: 2_000,
            },
            1_500,
          );
        await marketplace.rejectVariation("r1", assignment.id);

        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        expect(next.status).toBe("withdrawn");
        const entries = await marketplace.getLedger();
        expect(entries.filter((e) => e.memo === "Call-out Fee")).toEqual([
          expect.objectContaining({
            from: `SECURED:${job.id}`,
            to: "PAYABLE:w1",
            amount: 2_000,
            jobId: job.id,
          }),
        ]);
        expect(entries.filter((e) => e.memo === "Refund")).toEqual([]);
        expect(balances(entries).get(`SECURED:${job.id}`)).toBe(0);
      });

      it("免责退出不扣 Reliability：除 Assignment 转移与两笔记账外，什么都不写（#18 原 AC3）", async () => {
        const { marketplace, repo, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);
        const assignmentsBefore = await repo.listAssignments();
        const jobsBefore = await repo.listJobs();
        const ledgerBefore = await repo.listLedgerEntries();

        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        // Assignment 列表里只有这一条变了（变成返回值），别的一条没动：
        // 没有任何 Reliability / 处罚记录落在 Assignment 或别的聚合上
        const assignmentsAfter = await repo.listAssignments();
        expect(
          assignmentsAfter.filter((a) => a.id === assignment.id),
        ).toEqual([next]);
        expect(
          assignmentsAfter.filter((a) => a.id !== assignment.id),
        ).toEqual(assignmentsBefore.filter((a) => a.id !== assignment.id));
        // Job 只有这一条的 status 变成 cancelled（#963），别的都不动
        const jobsAfter = await repo.listJobs();
        expect(
          jobsAfter.filter((j) => j.id === assignment.jobId).map((j) => j.status),
        ).toEqual(["cancelled"]);
        expect(jobsAfter.filter((j) => j.id !== assignment.jobId)).toEqual(
          jobsBefore.filter((j) => j.id !== assignment.jobId),
        );
        // 账本只多 Call-out Fee 与 Refund 两笔：不多写任何别的账目
        const ledgerAfter = await repo.listLedgerEntries();
        expect(ledgerAfter.slice(0, ledgerBefore.length)).toEqual(
          ledgerBefore,
        );
        expect(
          ledgerAfter.slice(ledgerBefore.length).map((e) => e.memo).sort(),
        ).toEqual(["Call-out Fee", "Refund"]);
      });

      it("超时但还没推进（advanceToNow 没跑）的 pending 也能退出：同一次转移里先视为拒绝再写 withdrawnAt（decided）", async () => {
        const { marketplace, repo, clock, assignment } =
          await inWindowCheckedInWithVariation();
        clock.advance(VARIATION_RESPONSE_WINDOW_MS + 60 * 1000);
        const withdrawnAt = clock.now();

        const next = await marketplace.withdrawAfterRejectedVariation(
          "w1",
          assignment.id,
        );

        expect(next.status).toBe("withdrawn");
        expect(next.variations[0]).toMatchObject({
          status: "rejected",
          respondedAt: withdrawnAt,
          withdrawnAt,
        });
        expect(await repo.getAssignment(assignment.id)).toEqual(next);
        // 退出照样按 Call-out Fee + Refund 记账（在窗口内带定位签到过）
        const entries = await marketplace.getLedger();
        expect(entries.filter((e) => e.memo === "Call-out Fee")).toHaveLength(
          1,
        );
        expect(entries.filter((e) => e.memo === "Refund")).toHaveLength(1);
        expect(balances(entries).get(`SECURED:${assignment.jobId}`)).toBe(0);
      });

      it.each([
        { label: "别的 Worker（w2）", who: "w2" },
        { label: "该 Job 的 Requester（r1）", who: "r1" },
      ])("越权：$label 来退出被拒——状态不变、不记账", async ({ who }) => {
        const { marketplace, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);

        await expect(
          marketplace.withdrawAfterRejectedVariation(who, assignment.id),
        ).rejects.toThrow(
          new RegExp(`cannot be withdrawn from by worker ${who}`),
        );

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations[0].withdrawnAt).toBeUndefined();
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH_ZERO_FEE,
        );
      });

      it("最后一条 Variation 不是被拒（还是 pending、未超时）不能退出：状态不变、不记账", async () => {
        const { marketplace, assignment } =
          await inWindowCheckedInWithVariation();

        await expect(
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
        ).rejects.toThrow(/cannot be withdrawn from/);

        const current = await marketplace.getAssignment(assignment.id);
        expect(current?.status).toBe("checkedIn");
        expect(current?.variations[0].status).toBe("pending");
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH_ZERO_FEE,
        );
      });

      it("最后一条 Variation 是批准不能退出；没有 Variation 也不能退出：状态不变、不记账", async () => {
        const { marketplace, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.approveVariation("r1", assignment.id);
        await expect(
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
        ).rejects.toThrow(/cannot be withdrawn from/);
        expect(
          (await marketplace.getAssignment(assignment.id))?.status,
        ).toBe("checkedIn");

        // 没有 Variation 的 checkedIn Assignment 同样不能退
        const { marketplace: bare, assignment: bareAssignment } =
          await checkedInAssignment();
        await expect(
          bare.withdrawAfterRejectedVariation("w1", bareAssignment.id),
        ).rejects.toThrow(/cannot be withdrawn from/);
        expect(
          (await bare.getAssignment(bareAssignment.id))?.status,
        ).toBe("checkedIn");
        expect(await bare.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
      });

      it("状态不是 checkedIn（已提交完工）不能退出：状态不变、不记账", async () => {
        const { marketplace, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);
        await marketplace.submitCompletionEvidence("w1", assignment.id, {
          photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
          note: { text: "Fridge moved.", lang: "en" },
        });

        await expect(
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
        ).rejects.toThrow(/cannot be withdrawn from/);

        expect(
          (await marketplace.getAssignment(assignment.id))?.status,
        ).toBe("evidenceSubmitted");
        expect(await marketplace.getLedger()).toHaveLength(
          LEDGER_AFTER_PUBLISH_ZERO_FEE,
        );
      });

      // #815（AC3①）：前置检查通过、条件转移却失败——读完快照到落库之间
      // 竞争方（如提交完工）先把状态推走，Core 抛「已不再满足」而不是
      // 半途记账。写法照路由测试 #812 的并发拦截，但断言落在 Core。
      it("条件转移失败（竞争方先动过）：抛「已不再满足」，竞争方的写入保留、这次退出不记账（#815）", async () => {
        const { marketplace, repo, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);
        const ledgerBefore = (await repo.listLedgerEntries()).length;
        const original = repo.transitionAssignmentAndJobWithEntries.bind(repo);
        // 只拦截 Core 的那一次转移 + 记账：竞争方（提交完工）先把状态推
        // 到 evidenceSubmitted，再按 Core 的原参数调原方法——precondition
        // 已不满足，返回 undefined，Core 抛「已不再满足」。
        const spy = vi
          .spyOn(repo, "transitionAssignmentAndJobWithEntries")
          .mockImplementationOnce(async (next, expected, jobTo, entries) => {
            await marketplace.submitCompletionEvidence("w1", next.id, {
              photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
              note: { text: "Fridge moved.", lang: "en" },
            });
            return original(next, expected, jobTo, entries);
          });

        await expect(
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
        ).rejects.toThrow(
          /no longer checkedIn with a rejected variation/,
        );

        // 完工提交走 transitionAssignment（不是 And+WithEntries），被拦的
        // 只有 Core 退出这一次。
        expect(spy).toHaveBeenCalledTimes(1);
        // 竞争方的写入保留：状态 evidenceSubmitted、那条没写 withdrawnAt；
        // 这次的退出没落地，Job 不转 cancelled，账本一笔不多。
        const after = await repo.getAssignment(assignment.id);
        expect(after?.status).toBe("evidenceSubmitted");
        expect(after?.variations[0]?.withdrawnAt).toBeUndefined();
        expect((await repo.getJob(assignment.jobId))?.status).toBe("grabbed");
        expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
      });

      // #815（AC3②）：并发二次退出（双击 / 两个实例）只成功一次、只记
      // 一次账。写法照「并发两次放弃」（abandon）的用例：内存仓库的
      // 条件更新是同步的，两次调用经 Core 中间的 await 交错——都过了
      // 前置检查，先落库的赢，后到的条件更新按旧快照匹配 0 行。
      it("并发两次退出（Promise.allSettled）：恰好一个成功，只记一套账（Call-out Fee / Refund 各一笔）（#815）", async () => {
        const { marketplace, repo, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);
        const ledgerBefore = (await repo.listLedgerEntries()).length;

        const results = await Promise.allSettled([
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
          marketplace.withdrawAfterRejectedVariation("w1", assignment.id),
        ]);

        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect((await repo.getAssignment(assignment.id))?.status).toBe(
          "withdrawn",
        );
        // 窗口内带定位签到过，两笔都该有（金额：Call-out Fee 4_000、
        // Refund 10_000 − 4_000），且各只有一笔——不是空的「≤1」断言。
        const added = (await repo.listLedgerEntries()).slice(ledgerBefore);
        expect(
          added.filter((e) => e.memo === "Call-out Fee"),
        ).toEqual([expect.objectContaining({ amount: 4_000 })]);
        expect(added.filter((e) => e.memo === "Refund")).toEqual([
          expect.objectContaining({ amount: 6_000 }),
        ]);
        expect(added).toHaveLength(2);
        // Job 也只转一次（#963）：cancelled 是终值，两次退出不会写出
        // 别的状态
        expect((await repo.getJob(assignment.jobId))?.status).toBe("cancelled");
      });

      // #963：免责退出把 Job 转 cancelled（终态、不重新开放），写法照
      // cancelJob 的「取消后该 Job 不再出现在 listOpenJobs，也不能再被
      // Grab」。
      it("免责退出后该 Job 不再出现在 listOpenJobs，也不能再被 Grab（#963）", async () => {
        const { marketplace, assignment } =
          await inWindowCheckedInWithVariation();
        await marketplace.rejectVariation("r1", assignment.id);
        // 时钟已被签到推进到 12-09 09:00：对照 Job 用之后的窗口
        const other = await marketplace.publishJob({
          ...publishInput("r1"),
          timeWindow: {
            start: new Date("2026-12-10T08:00:00.000Z"),
            end: new Date("2026-12-10T12:00:00.000Z"),
          },
        });

        await marketplace.withdrawAfterRejectedVariation("w1", assignment.id);

        // 转的是 cancelled，不是停在 grabbed（后者同样不在 open 列表里）
        expect((await marketplace.getJob(assignment.jobId))?.status).toBe(
          "cancelled",
        );
        // 不重新开放：open 列表里只剩别的 Job
        expect((await marketplace.listOpenJobs()).map((j) => j.id)).toEqual([
          other.id,
        ]);
        await expect(
          marketplace.grab("w1", assignment.jobId),
        ).rejects.toThrow(/no longer open/);
        // 别的 Job 不受影响，照常 Grab
        const grabbed = await marketplace.grab("w1", other.id);
        expect(grabbed.jobId).toBe(other.id);
      });
    });
  });
});

describe("reject：Requester 打回完工（#102）", () => {
  const rejectInput = (text = "Fridge door is scratched.") => ({
    reason: { text, lang: "en" },
    photos: ["rejection-photo-bytes"],
  });

  it("第一次打回：evidenceSubmitted → rejected，理由与照片照原文保存、rejectedAt 来自时钟，不记账", async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();

    const rejected = await marketplace.reject("r1", assignment.id, {
      reason: { text: "冰箱门刮花了\\，请重做 ／", lang: "zh-Hans" },
      photos: ["rejection-photo-bytes"],
    });

    expect(rejected.status).toBe("rejected");
    expect(rejected.disputedAt).toBeUndefined();
    // 合法理由（反斜杠、全角字符）照原文保存
    expect(rejected.rejections).toHaveLength(1);
    expect(rejected.rejections[0].reason).toEqual({
      text: "冰箱门刮花了\\，请重做 ／",
      lang: "zh-Hans",
    });
    // before/after 之外新上传的打回照片
    expect(rejected.rejections[0].photoRefs).toEqual(["photo-4"]);
    // 打回发生在签到开放时刻（submittedAssignment 已拨钟，#1615 调夹具）
    expect(rejected.rejections[0].rejectedAt).toEqual(CHECK_IN_OPEN_AT);
    expect(photos.puts).toHaveLength(4);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejections).toHaveLength(1);
    // 打回不碰账本（钱只在 Acceptance 时动，ADR 0004）
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Rework 重交：rejected 时 Worker 重交 Completion Evidence 回 evidenceSubmitted，rejections 保留、submittedAt 重新起算", async () => {
    const { marketplace, clock, assignment } = await submittedAssignment();
    await marketplace.reject("r1", assignment.id, rejectInput());

    clock.advance(60 * 1000);
    const resubmitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Fixed and cleaned.", lang: "en" },
      },
    );

    expect(resubmitted.status).toBe("evidenceSubmitted");
    // 重交整个替换 evidence，72 小时自动 Acceptance 从新提交时刻起算
    expect(resubmitted.evidence).toEqual({
      photoRefs: ["photo-5", "photo-6"],
      // 拍摄时间随照片一起整体覆盖（#412）：withCapture 取当前时钟
      photoCapturedAt: [clock.now(), clock.now()],
      note: { text: "Fixed and cleaned.", lang: "en" },
      submittedAt: clock.now(),
    });
    // 打回记录不被重交抹掉
    expect(resubmitted.rejections).toHaveLength(1);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("打回时快照当时 evidence 的 photoRefs（#321）：重交覆盖 evidence 后历史完工照片 ref 仍在打回记录里", async () => {
    const { marketplace, assignment } = await submittedAssignment();
    await marketplace.reject("r1", assignment.id, rejectInput());

    const resubmitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Fixed and cleaned.", lang: "en" },
      },
    );

    // submittedAssignment 的 ref 按序编号：before=photo-1、evidence=
    // photo-2/3、打回=photo-4、重交=photo-5/6；快照是打回那一刻的
    // evidence.photoRefs
    expect(resubmitted.rejections[0].evidencePhotoRefs).toEqual([
      "photo-2",
      "photo-3",
    ]);
    // 快照和重交后的 evidence 不共用数组，内容也不同
    expect(resubmitted.evidence?.photoRefs).toEqual(["photo-5", "photo-6"]);
    expect(resubmitted.rejections[0].evidencePhotoRefs).not.toBe(
      resubmitted.evidence?.photoRefs,
    );
  });

  it("Rework 重交带新定位：evidence 整体重建，新定位覆盖旧定位", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: new Date(NOW.getTime() + 30_000),
      },
    });
    await marketplace.reject("r1", assignment.id, rejectInput());

    const resubmitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Fixed and cleaned.", lang: "en" },
        location: {
          lat: -41.28646,
          lng: 174.77623,
          accuracyM: 40.4,
          capturedAt: new Date(NOW.getTime() + 60_000),
        },
      },
    );

    // 定位跟 evidence 一起整体替换：旧坐标、旧采集时间都不在
    expect(resubmitted.evidence?.location).toEqual({
      lat: -41.2865,
      lng: 174.7762,
      accuracyM: 40,
      capturedAt: new Date(NOW.getTime() + 60_000),
    });
  });

  it("Rework 重交不带定位：旧定位也清掉；Check-in 定位保留", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: new Date(NOW.getTime() + 30_000),
      },
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: new Date(NOW.getTime() + 45_000),
      },
    });
    await marketplace.reject("r1", assignment.id, rejectInput());

    const resubmitted = await marketplace.submitCompletionEvidence(
      "w1",
      assignment.id,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Fixed and cleaned.", lang: "en" },
      },
    );

    // 新提交没带定位：evidence 整体重建，旧定位也清掉
    expect(resubmitted.evidence).not.toHaveProperty("location");
    // Check-in 定位属于 Check-in，不随重交清掉
    expect(resubmitted.checkInLocation).toEqual({
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 13,
      capturedAt: new Date(NOW.getTime() + 30_000),
    });
  });

  it("Rework 重交后同样通知 Requester（#104 验收标准①）", async () => {
    const { marketplace, notifier, clock, assignment } =
      await submittedAssignment();
    await marketplace.reject("r1", assignment.id, rejectInput());
    const before = notifier.items.filter((n) => n.userId === "r1").length;

    clock.advance(60 * 1000);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed and cleaned.", lang: "en" },
    });

    const toRequester = notifier.items.filter((n) => n.userId === "r1");
    expect(toRequester).toHaveLength(before + 1);
    expect(toRequester.at(-1)).toMatchObject({
      userId: "r1",
      event: {
        kind: "evidenceSubmitted",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
      },
    });
  });

  it("完整流程：打回 → 重交 → 再打回 → disputed、disputedAt 为 clock 当时时间、rejections 两条、账本不动", async () => {
    const { marketplace, clock, assignment } = await submittedAssignment();
    const minute = 60 * 1000;

    clock.advance(minute);
    const first = await marketplace.reject("r1", assignment.id, rejectInput("第一次打回"));
    expect(first.status).toBe("rejected");

    clock.advance(minute);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });

    clock.advance(minute);
    const second = await marketplace.reject("r1", assignment.id, rejectInput("第二次打回"));

    expect(second.status).toBe("disputed");
    expect(second.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 3 * minute,
    );
    expect(second.rejections).toHaveLength(2);
    expect(second.rejections.map((r) => r.reason.text)).toEqual([
      "第一次打回",
      "第二次打回",
    ]);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("disputed");
    expect(stored?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 3 * minute,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("打回不能跳过重交连打两次：rejected 时再 reject 被拒，状态不变、不上传照片、不写 rejections", async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();
    await marketplace.reject("r1", assignment.id, rejectInput());

    await expect(
      marketplace.reject("r1", assignment.id, rejectInput()),
    ).rejects.toThrow(/cannot be rejected/);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejections).toHaveLength(1);
    // 第二次的照片没被上传（第一次 1 张，共 4 张）
    expect(photos.puts).toHaveLength(4);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("理由或照片非法时被拒：状态不变、不上传照片、不写 rejections、不记账", async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();

    // 恶意输入来自外部（表单 / JSON），运行时可以是任何形状，逐类模拟
    const badInputs: unknown[] = [
      // 理由逐类：非字符串、空串、纯空白、超长、控制字符
      { reason: { text: 123, lang: "en" }, photos: ["x"] },
      { reason: { text: "", lang: "en" }, photos: ["x"] },
      { reason: { text: "   ", lang: "en" }, photos: ["x"] },
      { reason: { text: "a".repeat(501), lang: "en" }, photos: ["x"] },
      { reason: { text: "a\tb", lang: "en" }, photos: ["x"] },
      { reason: { text: "a\nb", lang: "en" }, photos: ["x"] },
      { reason: { text: "a\rb", lang: "en" }, photos: ["x"] },
      { reason: { text: "a\0b", lang: "en" }, photos: ["x"] },
      { reason: { text: "a\u007fb", lang: "en" }, photos: ["x"] },
      // 照片：空数组、非数组
      { reason: { text: "Not clean.", lang: "en" }, photos: [] },
      { reason: { text: "Not clean.", lang: "en" }, photos: "x" },
      // 照片：不是照片载荷的元素（#1402 放宽成对象形式后，对象只认
      // data 是 Uint8Array 的）。夹在合法照片后面的也一样整单拒绝——
      // 否则前一张已经上传，留下一张没有 Assignment 引用的孤儿照片。
      { reason: { text: "Not clean.", lang: "en" }, photos: [{ data: "x" }] },
      { reason: { text: "Not clean.", lang: "en" }, photos: [{}] },
      { reason: { text: "Not clean.", lang: "en" }, photos: [{ data: null }] },
      {
        reason: { text: "Not clean.", lang: "en" },
        photos: [{ data: [1, 2] }],
      },
      {
        reason: { text: "Not clean.", lang: "en" },
        photos: [
          "ok-photo",
          { data: new Uint8Array([1]), contentType: "image/png" },
          {},
        ],
      },
      {
        reason: { text: "Not clean.", lang: "en" },
        photos: [{ data: new Uint8Array([1]), contentType: "text/html" }, 42],
      },
    ];
    for (const input of badInputs) {
      await expect(
        marketplace.reject(
          "r1",
          assignment.id,
          input as Parameters<Marketplace["reject"]>[2],
        ),
        JSON.stringify(input),
      ).rejects.toThrow(/rejection/);
    }

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("evidenceSubmitted");
    expect(stored?.rejections).toEqual([]);
    // 校验失败的照片一张都不上传（仍只有 before/after 共 3 张）
    expect(photos.puts).toHaveLength(3);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  // 对象形式照片（#1402）：Requester 详情页打回时上传的照片带客户端
  // File.type，写入走 putPhoto——白名单内的类型原样存下，其余一律存
  // undefined（白名单与 #319 的签到、完工证据照片是同一份）。
  it.each([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
  ])(
    "对象形式照片、contentType %s 在白名单内：put 收到该类型，打回成功（#1402）",
    async (contentType) => {
      const { marketplace, photos, assignment } = await submittedAssignment();

      const rejected = await marketplace.reject("r1", assignment.id, {
        reason: { text: "Fridge door is scratched.", lang: "en" },
        photos: [{ data: new Uint8Array([9, 9, 9]), contentType }],
      });

      expect(rejected.status).toBe("rejected");
      expect(rejected.rejections[0].photoRefs).toEqual(["photo-4"]);
      // submittedAssignment 的 before/after 共 3 张，只看本次新增的那一张
      expect(photos.puts).toHaveLength(4);
      expect(photos.puts.slice(3)).toStrictEqual([
        { ref: "photo-4", contentType },
      ]);
      const stored = await photos.get("photo-4");
      expect(stored?.contentType).toBe(contentType);
      expect(stored?.data).toEqual(new Uint8Array([9, 9, 9]));
    },
  );

  /**
   * 对象形式照片带任意 contentType 打回：contentType 不参与校验，白名单
   * 外的值只会变成 undefined——打回必须照常成功，put 收到 undefined，
   * 字节原样存下（#1402）。
   */
  async function rejectWithContentType(contentType: unknown) {
    const { marketplace, photos, assignment } = await submittedAssignment();

    const rejected = await marketplace.reject("r1", assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: [{ data: new Uint8Array([9, 9, 9]), contentType }],
    });

    expect(rejected.status).toBe("rejected");
    expect(rejected.rejections[0].photoRefs).toEqual(["photo-4"]);
    // 恰好上传了一张（没有因为 contentType 非法多传、少传或抛错）
    expect(photos.puts).toHaveLength(4);
    expect(photos.puts.slice(3).map((put) => put.contentType)).toEqual([
      undefined,
    ]);
    const stored = await photos.get("photo-4");
    expect(stored?.contentType).toBeUndefined();
    expect(stored?.data).toEqual(new Uint8Array([9, 9, 9]));
  }

  it.each([
    { label: "text/html", contentType: "text/html" },
    { label: "image/svg+xml", contentType: "image/svg+xml" },
    { label: "大小写变体 IMAGE/JPEG", contentType: "IMAGE/JPEG" },
    {
      label: "带参数 image/jpeg; charset=x",
      contentType: "image/jpeg; charset=x",
    },
    { label: "空串", contentType: "" },
    { label: "缺失（没有 contentType 字段）", contentType: undefined },
  ])(
    "对象形式照片、contentType 不在白名单（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ contentType }) => {
      await rejectWithContentType(contentType);
    },
  );

  // 共用恶意输入用例集的六个类别逐类过一遍（写法照
  // app/test/malicious-inputs.test.ts）：全部落到 undefined。
  it.each(controlChars)(
    "对象形式照片、contentType 是控制字符（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it.each(slashBackslash)(
    "对象形式照片、contentType 是斜杠 / 反斜杠（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it.each(protocolAndAt)(
    "对象形式照片、contentType 是协议 / @ 形式（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it.each(nonAsciiLookalikes)(
    "对象形式照片、contentType 是非 ASCII 近形字符（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it.each(emptyAndLong)(
    "对象形式照片、contentType 是空串 / 超长串（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it.each(nonStrings)(
    "对象形式照片、contentType 是非字符串（$label）：put 收到 undefined，打回成功（#1402）",
    async ({ value }) => {
      await rejectWithContentType(value);
    },
  );

  it(`被打回后 Rework 重交超过 ${MAX_PHOTOS} 张同样被拒：仍是 rejected、不上传（#138）`, async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: ["rejection-photo"],
    });
    const putsAfterReject = photos.puts.length;

    await expect(
      marketplace.submitCompletionEvidence("w1", assignment.id, {
        photos: Array.from(
          { length: MAX_PHOTOS + 1 },
          (_, index) => `rework-photo-${index}`,
        ),
        note: { text: "Cleaned again.", lang: "en" },
      }),
    ).rejects.toThrow(/photos/);

    expect(photos.puts).toHaveLength(putsAfterReject);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "rejected",
    );
  });

  it("照片少于 minPhotos 且夹着非法元素：先报 photos 载荷错误，不是 tooFewPhotos（#138 校验顺序）", async () => {
    const { marketplace, assignment } = await grabbedAssignment();
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    // 默认 minPhotos 为 2：只交 1 个且是非法元素。上限 / 载荷校验必须排在
    // minPhotos 之前，否则这里会被当成「张数不够」的业务拒绝。
    const rejected = await marketplace
      .submitCompletionEvidence("w1", assignment.id, {
        photos: [123],
        note: { text: "Fridge moved.", lang: "en" },
      } as unknown as Parameters<Marketplace["submitCompletionEvidence"]>[2])
      .catch((error: unknown) => error);

    expect(isEvidenceRejectedError(rejected)).toBe(false);
    expect(String((rejected as Error).message)).toMatch(/photos/);
  });

  it(`打回照片超过 ${MAX_PHOTOS} 张被拒：状态不变、一张照片都不上传（#138）`, async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();

    await expect(
      marketplace.reject("r1", assignment.id, {
        reason: { text: "Not clean.", lang: "en" },
        photos: Array.from(
          { length: MAX_PHOTOS + 1 },
          (_, index) => `rejection-photo-${index}`,
        ),
      }),
    ).rejects.toThrow(/photos/);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("evidenceSubmitted");
    expect(stored?.rejections).toEqual([]);
    // 超限的张数一张都不上传（submittedAssignment 的 before/after 共 3 张）
    expect(photos.puts).toHaveLength(3);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("不是该 Assignment 的 Requester 来 reject 被拒，状态不变、不上传照片、不写 rejections、不记账", async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();

    await expect(
      marketplace.reject("r2", assignment.id, rejectInput()),
    ).rejects.toThrow(/cannot be rejected/);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("evidenceSubmitted");
    expect(stored?.rejections).toEqual([]);
    expect(photos.puts).toHaveLength(3);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Worker、Operator 来 reject 被拒，状态不变、不上传照片、不写 rejections", async () => {
    const { marketplace, photos, assignment } = await submittedAssignment();

    for (const caller of ["w1", "operator-1"]) {
      await expect(
        marketplace.reject(caller, assignment.id, rejectInput()),
        caller,
      ).rejects.toThrow(/cannot be rejected/);
    }

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("evidenceSubmitted");
    expect(stored?.rejections).toEqual([]);
    expect(photos.puts).toHaveLength(3);
  });

  it("跳步被拒：checkedIn 时 reject 被拒，状态不变、不上传照片", async () => {
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    await expect(
      ctx.marketplace.reject("r1", ctx.assignment.id, rejectInput()),
    ).rejects.toThrow(/cannot be rejected/);

    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.status,
    ).toBe("checkedIn");
    expect(ctx.photos.puts).toHaveLength(1);
  });

  it("找不到 Assignment 时抛错", async () => {
    const { marketplace } = await setup();
    await expect(
      marketplace.reject("r1", "missing", rejectInput()),
    ).rejects.toThrow(/not found/);
  });

  it("打回记录的操作成员（#3797）：传 actorId 时写 rejectedBy，与打回同一次写入、读回一致；不传时不写键", async () => {
    const { marketplace, repo, assignment } = await submittedAssignment();

    const rejected = await marketplace.reject(
      "r1",
      assignment.id,
      rejectInput(),
      "member-a",
    );
    expect(rejected.rejections[0]!.rejectedBy).toBe("member-a");
    // 与打回写在同一次 transitionAssignment 里：重新读回也带着
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.rejections[0]?.rejectedBy).toBe("member-a");

    // 不传（seed / e2e 这类 3 个参数的调用）：不写键，与旧数据的读回一致
    const anonymous = await submittedAssignment();
    const plain = await anonymous.marketplace.reject(
      "r1",
      anonymous.assignment.id,
      rejectInput(),
    );
    expect(plain.rejections[0]!.rejectedBy).toBeUndefined();
    expect("rejectedBy" in plain.rejections[0]!).toBe(false);
  });

  it("并发（ABA）：照片上传慢的打回基于最新数据落地，不覆盖期间发生的打回与重交", async () => {
    const gate = gatedPhotoStore();
    const { marketplace, clock, assignment, notifier } =
      await submittedAssignment({
        photos: gate.store,
      });
    const minute = 60 * 1000;

    // 请求 A：读到的还是重交前的 current，武装后的第一次 put 卡在闸门上
    gate.arm();
    const slowReject = marketplace.reject("r1", assignment.id, {
      reason: { text: "慢请求的打回", lang: "zh-Hans" },
      photos: ["slow-rejection-photo"],
    });
    await gate.blockedPutStarted;

    // A 等照片期间：B 打回成功（第一次，→ rejected）
    clock.advance(minute);
    const b = await marketplace.reject(
      "r1",
      assignment.id,
      rejectInput("先落地的打回"),
    );
    expect(b.status).toBe("rejected");

    // Worker 重交（→ evidenceSubmitted）：状态转了一圈回到 A 读到的值
    clock.advance(minute);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed after rework.", lang: "en" },
    });

    // 放行 A：它必须基于最新数据落地为第二次打回（→ disputed），
    // 而不是用旧 current 整体覆盖，抹掉 B 的打回记录与 Worker 的新证据
    clock.advance(minute);
    gate.release();
    const a = await slowReject;

    expect(a.status).toBe("disputed");
    expect(a.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 3 * minute,
    );
    expect(a.rejections.map((r) => r.reason.text)).toEqual([
      "先落地的打回",
      "慢请求的打回",
    ]);

    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("disputed");
    expect(stored?.rejections.map((r) => r.reason.text)).toEqual([
      "先落地的打回",
      "慢请求的打回",
    ]);
    expect(stored?.evidence?.note.text).toBe("Fixed after rework.");
    expect(stored?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 3 * minute,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    // #1176：A 读到的 current 还没有打回记录，但落地结果是 disputed——
    // 通知的 disputed 必须按落库结果算，B 是 false、A 是 true
    expect(
      notifier.items
        .filter((n) => n.event.kind === "evidenceRejected")
        .map((n) => (n.event as { disputed: boolean }).disputed),
    ).toEqual([false, true]);
  });

  it("打回成功给工人发一条 evidenceRejected：只发本单工人一次，事件带 jobId、assignmentId，第一次 disputed 为 false（#1176）", async () => {
    const { marketplace, notifier, assignment } = await submittedAssignment();

    const rejected = await marketplace.reject("r1", assignment.id, rejectInput());
    expect(rejected.status).toBe("rejected");

    const rejectedEvents = notifier.items.filter(
      (n) => n.event.kind === "evidenceRejected",
    );
    expect(rejectedEvents).toHaveLength(1);
    // 收件人只有 w1：Requester、其他用户都没有 evidenceRejected
    expect(rejectedEvents.map((n) => n.userId)).toEqual(["w1"]);
    expect(
      notifier.items.filter(
        (n) => n.userId === "r1" && n.event.kind === "evidenceRejected",
      ),
    ).toHaveLength(0);
    // 事件逐字段核对。挡住「打回原因进事件」（#27 的红线）的是 tsc 的多余
    // 属性检查与 notifier 按 kind 挑字段的白名单，不是这条断言
    expect(rejectedEvents[0].event).toEqual({
      kind: "evidenceRejected",
      jobId: assignment.jobId,
      assignmentId: assignment.id,
      disputed: false,
    });
  });

  it("第二次打回进 Dispute 时 evidenceRejected 的 disputed 为 true，两次都按顺序发给工人（#1176）", async () => {
    const { marketplace, notifier, clock, assignment } =
      await submittedAssignment();
    const minute = 60 * 1000;

    clock.advance(minute);
    await marketplace.reject("r1", assignment.id, rejectInput("第一次打回"));

    clock.advance(minute);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });

    clock.advance(minute);
    await marketplace.reject("r1", assignment.id, rejectInput("第二次打回"));

    const rejectedEvents = notifier.items.filter(
      (n) => n.event.kind === "evidenceRejected",
    );
    expect(rejectedEvents.map((n) => n.userId)).toEqual(["w1", "w1"]);
    expect(rejectedEvents.map((n) => n.event)).toEqual([
      {
        kind: "evidenceRejected",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
        disputed: false,
      },
      {
        kind: "evidenceRejected",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
        disputed: true,
      },
    ]);

    // 第二次打回进 Dispute（#1781）：Requester 一侧收到 disputeOpened，
    // Worker 已经在上面收到 evidenceRejected{disputed:true}，不重复发
    const disputeEvents = notifier.items.filter(
      (n) => n.event.kind === "disputeOpened",
    );
    expect(disputeEvents.map((n) => n.userId)).toEqual(["r1"]);
    expect(disputeEvents.map((n) => n.event)).toEqual([
      {
        kind: "disputeOpened",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
      },
    ]);
  });

  it("打回被拒不发 evidenceRejected：照片超限、连打两次、checkedIn 跳步都一条不发（#1176）", async () => {
    const { marketplace, notifier, assignment } = await submittedAssignment();
    const rejectedEvents = () =>
      notifier.items.filter((n) => n.event.kind === "evidenceRejected");
    expect(rejectedEvents()).toHaveLength(0);

    // 照片超限：400（校验在写入之前），不发
    await expect(
      marketplace.reject("r1", assignment.id, {
        reason: { text: "Too many photos.", lang: "en" },
        photos: Array.from({ length: MAX_PHOTOS + 1 }, (_, i) => `p-${i}`),
      }),
    ).rejects.toThrow(/must not exceed/);
    expect(rejectedEvents()).toHaveLength(0);

    // 合法打回后 rejected 状态连打第二次：409，不发
    await marketplace.reject("r1", assignment.id, rejectInput());
    expect(rejectedEvents()).toHaveLength(1);
    await expect(
      marketplace.reject("r1", assignment.id, rejectInput()),
    ).rejects.toThrow(/cannot be rejected/);
    expect(rejectedEvents()).toHaveLength(1);

    // checkedIn 跳步打回：409，一条不发
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await expect(
      ctx.marketplace.reject("r1", ctx.assignment.id, rejectInput()),
    ).rejects.toThrow(/cannot be rejected/);
    expect(
      ctx.notifier.items.filter((n) => n.event.kind === "evidenceRejected"),
    ).toHaveLength(0);
  });

  it("并发里条件更新落空的那次打回不发 evidenceRejected（#1176）", async () => {
    const { marketplace, repo, notifier, assignment } =
      await submittedAssignment();
    // 模拟另一个请求抢先改了状态：条件更新落空返回 undefined
    vi.spyOn(repo, "transitionAssignment").mockResolvedValueOnce(undefined);
    await expect(
      marketplace.reject("r1", assignment.id, rejectInput()),
    ).rejects.toThrow(/no longer evidenceSubmitted/);
    expect(
      notifier.items.filter((n) => n.event.kind === "evidenceRejected"),
    ).toHaveLength(0);
  });

  it("通知发送失败不拖垮打回：照常落库返回，只记一条日志（kind、id 与错误名，不含错误文本）（#1176）", async () => {
    // 前面几步的通知也失败，所以 spy 装在造数之后，只数打回这一条日志
    const { marketplace, repo, assignment } = await submittedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rejected = await marketplace.reject(
        "r1",
        assignment.id,
        rejectInput(),
      );
      expect(rejected.status).toBe("rejected");
      expect((await repo.getAssignment(assignment.id))?.status).toBe(
        "rejected",
      );
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toBe(
        `notification evidenceRejected ${assignment.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe("raiseDispute：Worker 发起 Dispute（#103）", () => {
  it("首次打回后 Worker 直接发起 Dispute：rejected → disputed、disputedAt 为 clock 当时时间、rejections 保留、不记账", async () => {
    const { marketplace, clock, rejected } = await rejectedAssignment();
    const minute = 60 * 1000;

    clock.advance(minute);
    const disputed = await marketplace.raiseDispute("w1", rejected.id);

    expect(disputed.status).toBe("disputed");
    expect(disputed.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + minute,
    );
    // 打回记录与已提交的证据都保留
    expect(disputed.rejections).toHaveLength(1);
    expect(disputed.evidence?.note.text).toBe("Fridge moved.");

    const stored = await marketplace.getAssignment(rejected.id);
    expect(stored?.status).toBe("disputed");
    expect(stored?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + minute,
    );
    // Dispute 期间资金留在 SECURED（ADR 0004），不写账本
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("不是该 Assignment 的 Worker 来 raiseDispute 被拒，状态不变、不写 disputedAt、不记账", async () => {
    const { marketplace, rejected } = await rejectedAssignment();

    await expect(marketplace.raiseDispute("w2", rejected.id)).rejects.toThrow(
      /cannot be disputed/,
    );

    const stored = await marketplace.getAssignment(rejected.id);
    expect(stored?.status).toBe("rejected");
    expect(stored?.disputedAt).toBeUndefined();
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Requester、Operator 来 raiseDispute 被拒，状态不变", async () => {
    const { marketplace, rejected } = await rejectedAssignment();

    for (const caller of ["r1", "operator-1"]) {
      await expect(
        marketplace.raiseDispute(caller, rejected.id),
        caller,
      ).rejects.toThrow(/cannot be disputed/);
    }

    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "rejected",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("跳步被拒：evidenceSubmitted（含 Rework 重交后）与 disputed 时调用被拒，状态不变", async () => {
    const { marketplace, rejected } = await rejectedAssignment();

    // Rework 重交后（evidenceSubmitted）：不能再发起 Dispute
    await marketplace.submitCompletionEvidence("w1", rejected.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });
    await expect(
      marketplace.raiseDispute("w1", rejected.id),
    ).rejects.toThrow(/cannot be disputed/);
    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "evidenceSubmitted",
    );

    // 第二次打回进入 disputed 后：再次发起被拒
    await marketplace.reject("r1", rejected.id, {
      reason: { text: "Still scratched.", lang: "en" },
      photos: ["second-rejection-photo-bytes"],
    });
    await expect(
      marketplace.raiseDispute("w1", rejected.id),
    ).rejects.toThrow(/cannot be disputed/);
    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "disputed",
    );
  });

  it("找不到 Assignment 时抛错", async () => {
    const { marketplace } = await setup();
    await expect(marketplace.raiseDispute("w1", "missing")).rejects.toThrow(
      /not found/,
    );
  });
});

describe("72 小时自动 Acceptance（advanceToNow）", () => {
  it("差 1ms 不到 72 小时：advanceToNow 后仍是 evidenceSubmitted、不记账", async () => {
    const { marketplace, clock, assignment } = await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS - 1);
    await marketplace.advanceToNow();

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("满 72 小时：advanceToNow 后变为 accepted，资金结果与手动 Acceptance 一致", async () => {
    const { marketplace, clock, payments, notifier, job, assignment } =
      await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.status).toBe("accepted");
    expect(current?.acceptedAt).toEqual(clock.now());
    // 验收方式落库（#3318）：自动推进记 auto。
    expect(current?.acceptanceMethod).toBe("auto");

    const entries = await marketplace.getLedger();
    const acceptance = entries.filter((e) => e.memo === "Acceptance");
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 10_000,
      jobId: job.id,
      at: clock.now(),
    });

    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("PAYABLE:w1")).toBe(10_000);

    // Acceptance 不触发 Payout（#38），通知发给 Worker：自动推进的
    // auto 是 true
    expect(payments.payouts).toEqual([]);
    expect(notifier.items.filter((n) => n.userId === "w1")).toEqual([
      {
        id: expect.any(String),
        userId: "w1",
        event: {
          kind: "jobAccepted",
          jobId: job.id,
          assignmentId: assignment.id,
          auto: true,
        },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);

    // 自动验收还给发单方一侧（recipientsFor：个人 Requester 就是本人，
    // R5-02）发一条 jobAutoAcceptedRequester，带质保截止日——默认类目
    // general-repair 质保 30 天，从验收当天（NZ 本地日）起算，与发单方
    // Job 详情页同口径。
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === "r1" &&
          n.event.kind === "jobAutoAcceptedRequester",
      ),
    ).toEqual([
      {
        id: expect.any(String),
        userId: "r1",
        event: {
          kind: "jobAutoAcceptedRequester",
          jobId: job.id,
          assignmentId: assignment.id,
          warrantyEndsOn: addDays(localDayKey(clock.now()), 30),
        },
        createdAt: expect.any(Date),
        readAt: null,
      },
    ]);
  });

  it("自动验收没有操作成员（#3797 拆 2）：assignment 上没有 acceptedBy 键，不写 undefined / null", async () => {
    const { marketplace, clock, repo, assignment } = await submittedAssignment();

    // 仓库（fake 与 PG）都会把 undefined 的键归一成「没有」，读回看不出
    //「写了 undefined」和「没写」的差别：连同交给仓库的 next 一起看。
    const written = vi.spyOn(repo, "transitionAssignmentWithEntries");

    clock.advance(ACCEPTANCE_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await repo.getAssignment(assignment.id);
    expect(current?.status).toBe("accepted");
    expect(current?.acceptanceMethod).toBe("auto");
    // toEqual 把值为 undefined 的键和没有这个键看成相等，键在不在要单独
    // 断言：自动验收与旧数据的读回一致，都没有这个键。
    expect(Object.hasOwn(current!, "acceptedBy")).toBe(false);
    const next = written.mock.calls.map(([n]) => n).find((n) => n.id === assignment.id);
    expect(next?.status).toBe("accepted");
    expect(Object.hasOwn(next!, "acceptedBy")).toBe(false);
  });

  it("时钟再前进后重复 advanceToNow：不重复记账、不重复通知", async () => {
    const { marketplace, clock, notifier, job, assignment } =
      await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS);
    await marketplace.advanceToNow();
    clock.advance(60 * 60 * 1000);
    await marketplace.advanceToNow();

    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === "w1" &&
          n.event.kind === "jobAccepted" &&
          n.event.assignmentId === assignment.id,
      ),
    ).toHaveLength(1);
    // 发单方一侧的自动验收通知（R5-02）重跑也只有一条
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === "r1" && n.event.kind === "jobAutoAcceptedRequester",
      ),
    ).toHaveLength(1);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
  });

  it("手动验收后超过 72 小时再 advanceToNow：不重复记账、不抛错，也不发自动验收通知", async () => {
    const { marketplace, clock, notifier, job, assignment } =
      await submittedAssignment();

    await marketplace.accept("r1", assignment.id);
    // 验收方式落库（#3318）：手动验收记 manual，超窗的手动单不再被
    // 推断成自动。
    expect((await marketplace.getAssignment(assignment.id))?.acceptanceMethod).toBe(
      "manual",
    );
    clock.advance(ACCEPTANCE_WINDOW_MS + 24 * 3600_000);
    await marketplace.advanceToNow();

    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    // 手动验收不发 jobAutoAcceptedRequester（R5-02）：发单方自己刚验收，
    // 再收一条「已自动验收」是误导；推进也不补发（r1 的收件箱没有这一
    // kind 的任何条目）。
    expect(
      notifier.items.filter(
        (n) => n.userId === "r1" && n.event.kind === "jobAutoAcceptedRequester",
      ),
    ).toEqual([]);
  });

  it("Category 没有质保期（warrantyDays = 0）：自动验收通知的 warrantyEndsOn 为 null（R5-02）", async () => {
    const ctx = await setup();
    // rubbish-removal 预置 warrantyDays = 0（warrantyEndsAt 按无质保
    // 处理，同发单方 Job 详情页口径）：通知不带质保截止日，展示层换
    // 不带日期的文案键。
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      categoryId: "rubbish-removal",
    });
    await ctx.repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    const assignment = await ctx.marketplace.grab("w1", job.id);
    ctx.clock.set(checkInOpensAt(job.timeWindow));
    await ctx.marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture("after-photo-bytes-1"),
        withCapture("after-photo-bytes-2"),
      ],
      note: { text: "Rubbish gone.", lang: "en" },
    });
    ctx.clock.advance(ACCEPTANCE_WINDOW_MS);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    const toRequester = ctx.notifier.items.filter(
      (n) =>
        n.userId === "r1" && n.event.kind === "jobAutoAcceptedRequester",
    );
    expect(toRequester).toHaveLength(1);
    expect(toRequester[0]).toMatchObject({
      userId: "r1",
      event: {
        kind: "jobAutoAcceptedRequester",
        jobId: job.id,
        assignmentId: assignment.id,
        warrantyEndsOn: null,
      },
    });
    // Worker 的 jobAccepted 照旧（本票不改它）。
    expect(
      ctx.notifier.items.filter(
        (n) =>
          n.userId === "w1" && n.event.kind === "jobAccepted",
      ),
    ).toHaveLength(1);
  });

  it("多个 Assignment 同时到期：逐个自动 Acceptance，未到期的保持原状", async () => {
    const ctx = await submittedAssignment();
    // 第二个 Assignment 在 1 小时后提交；再推进 71.5 小时时，第一个距提交
    // 72.5 小时（到期），第二个只过了 71.5 小时（未到期）
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const assignment2 = await ctx.marketplace.grab("w2", job2.id);
    await ctx.marketplace.checkIn("w2", assignment2.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    ctx.clock.advance(60 * 60 * 1000);
    await ctx.marketplace.submitCompletionEvidence("w2", assignment2.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Garden tidy.", lang: "en" },
    });

    ctx.clock.advance(71.5 * 60 * 60 * 1000);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getAssignment(ctx.assignment.id))?.status).toBe(
      "accepted",
    );
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.status,
    ).toBe("evidenceSubmitted");

    const entries = await ctx.marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Acceptance")).toHaveLength(1);
  });

  it("通知写入失败不影响自动 Acceptance：Assignment 照常验收、账照记、推进时间已保存，两侧通知各记一条日志且不带错误文本", async () => {
    // 从 Grab 起就用会失败的 Notifier：前面几步的通知也失败，所以
    // spy 装在提交凭证之后，只数自动 Acceptance 这一轮的日志
    const { marketplace, clock, repo, assignment } = await submittedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(ACCEPTANCE_WINDOW_MS);
    await marketplace.advanceToNow();

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    expect(
      (await marketplace.getLedger()).filter((e) => e.memo === "Acceptance"),
    ).toHaveLength(1);
    // 通知失败不能拖垮收尾：同一轮推进的 saveSystemState 也执行了，
    // 推进时间保存为本轮的 now（下次不再重复执行规则）
    expect((await repo.getSystemState())?.lastAdvancedAt).toEqual(clock.now());
    // 自动验收发两条（Worker 的 jobAccepted + 发单方一侧的
    // jobAutoAcceptedRequester，R5-02）：一个收件人失败不挡另一个，
    // 各自只记一条日志。
    expect(error).toHaveBeenCalledTimes(2);
    // 日志只有 kind 和 id，没有错误 message
    const logged = error.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("notification channel down");
    expect(logged).toContain("notification jobAccepted");
    expect(logged).toContain("notification jobAutoAcceptedRequester");
    error.mockRestore();
  });
});

describe("48 小时自动 Dispute（advanceToNow，#103）", () => {
  it("差 1ms 不满 48 小时：advanceToNow 后仍是 rejected、不记账", async () => {
    const { marketplace, clock, rejected } = await rejectedAssignment();

    clock.advance(REWORK_WINDOW_MS - 1);
    await marketplace.advanceToNow();

    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "rejected",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("满 48 小时：advanceToNow 后变为 disputed，disputedAt 等于推进时的时间、账本不变", async () => {
    const { marketplace, clock, job, rejected } = await rejectedAssignment();
    // 多推进 5 分钟：disputedAt 是推进时的 now，不是 rejectedAt + 48h
    clock.advance(REWORK_WINDOW_MS + 5 * 60 * 1000);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("disputed");
    expect(current?.disputedAt).toEqual(clock.now());
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + REWORK_WINDOW_MS + 5 * 60 * 1000,
    );
    // 打回记录与证据保留
    expect(current?.rejections).toHaveLength(1);
    expect(current?.evidence?.note.text).toBe("Fridge moved.");

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    // Dispute 期间资金留在 SECURED（ADR 0004），不记入任何 retention 类账户
    expect(balances(entries).get(`SECURED:${job.id}`)).toBe(10_000);
  });

  it("时钟再前进后重复 advanceToNow：仍是 disputed、不抛错、不记账", async () => {
    const { marketplace, clock, rejected } = await rejectedAssignment();

    clock.advance(REWORK_WINDOW_MS);
    await marketplace.advanceToNow();
    clock.advance(60 * 60 * 1000);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("disputed");
    // 不因重复推进改写 disputedAt
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + REWORK_WINDOW_MS,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Worker 已手动发起 Dispute 后超过 48 小时再 advanceToNow：仍是 disputed、不记账、不抛错", async () => {
    const { marketplace, clock, rejected } = await rejectedAssignment();

    await marketplace.raiseDispute("w1", rejected.id);
    clock.advance(REWORK_WINDOW_MS + 24 * 3600_000);
    await marketplace.advanceToNow();

    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "disputed",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Worker Rework 重交后超过 48 小时再 advanceToNow：不自动进 Dispute（距重交不满 72 小时）", async () => {
    const { marketplace, clock, rejected } = await rejectedAssignment();

    clock.advance(60 * 1000);
    await marketplace.submitCompletionEvidence("w1", rejected.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });
    // 距打回 49 小时（满 48 小时）、距重交 48 小时 59 分（不满 72 小时）
    clock.advance(49 * 60 * 60 * 1000 - 60 * 1000);
    await marketplace.advanceToNow();

    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("多个 Assignment 同时到期：到期的自动进 Dispute，未到期的保持 rejected", async () => {
    const ctx = await rejectedAssignment();
    // 第二个 Assignment 在 30 分钟后才被打回；再推进 47.5 小时时，第一个距
    // 打回满 48 小时（到期），第二个只过了 47.5 小时（未到期）
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const assignment2 = await ctx.marketplace.grab("w2", job2.id);
    await ctx.marketplace.checkIn("w2", assignment2.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w2", assignment2.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Garden tidy.", lang: "en" },
    });
    ctx.clock.advance(30 * 60 * 1000);
    await ctx.marketplace.reject("r2", assignment2.id, {
      reason: { text: "Border not straight.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    ctx.clock.advance(REWORK_WINDOW_MS - 30 * 60 * 1000);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getAssignment(ctx.rejected.id))?.status).toBe(
      "disputed",
    );
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.status,
    ).toBe("rejected");
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      LEDGER_AFTER_PUBLISH_ZERO_FEE * 2,
    );
  });

  it("一次推进里 72 小时自动 Acceptance 与 48 小时自动 Dispute 同时到期：各转各的，注入的 dueRules 在两条内置规则之后执行", async () => {
    // 规则执行时读到的状态：内置规则应已把两个 Assignment 都转完
    let repo: InMemoryRepository;
    const statusesAtRule: string[] = [];
    let ruleCalls = 0;
    const ctx = await rejectedAssignment({
      dueRules: [
        async () => {
          ruleCalls += 1;
          const list = await repo.listAssignments();
          statusesAtRule.push(...list.map((a) => a.status).sort());
        },
      ],
    });
    repo = ctx.repo;

    // 第二个 Assignment：提交后保持 evidenceSubmitted，与第一个的打回同时到期
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const assignment2 = await ctx.marketplace.grab("w2", job2.id);
    await ctx.marketplace.checkIn("w2", assignment2.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w2", assignment2.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Garden tidy.", lang: "en" },
    });

    // 打回与提交都发生在 NOW；推进到满 72 小时（也满 48 小时）
    ctx.clock.advance(ACCEPTANCE_WINDOW_MS);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getAssignment(ctx.rejected.id))?.status).toBe(
      "disputed",
    );
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.status,
    ).toBe("accepted");
    // 注入规则只跑一次，且跑在内置规则之后（读到的是已转完的状态）
    expect(ruleCalls).toBe(1);
    expect(statusesAtRule).toEqual(["accepted", "disputed"]);
    // 两个零费率 Job 各一笔（FEE-009），加上自动 Acceptance 的一笔
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      LEDGER_AFTER_PUBLISH_ZERO_FEE * 2 + 1,
    );
  });
});

describe("每个 Assignment 至多一次 Dispute：返工期间挡住发起、自动 Dispute 与打回（#547）", () => {
  /**
   * 手工造「进过 Dispute 后被 Rework 退回返工」的 rejected（#547）：
   * Rework 裁决本身在后续子票，这里只把 disputedAt 写进去。
   * 打回发生在 NOW，1 分钟后进过 Dispute；rejections 仍是打回那一条，
   * 不加守卫时 nextAfterRejection / isReworkExpired 都会再进 Dispute。
   */
  async function rejectedAfterDispute(options?: SetupOptions) {
    const ctx = await rejectedAssignment(options);
    ctx.clock.advance(60 * 1000);
    await ctx.repo.transitionAssignment(
      { ...ctx.rejected, disputedAt: ctx.clock.now() },
      preconditionOf("rejected", ctx.rejected),
    );
    return ctx;
  }

  /**
   * rejectedAfterDispute 之上再下 Rework 留痕（#2396）：往注入的
   * Dispute 存储种一条带 reworkOrderedAt 的记录（重交时序测试只需记录
   * 本身，Rework 裁决的门面链路在 dispute.test.ts 走全）。下达时刻取
   * 进 Dispute 后 1 分钟：reworkOrderedAt 比 rejectedAt 晚 2 分钟，
   * 「rejectedAt 起算已满、reworkOrderedAt 起算未满」的窗口有 60 秒宽。
   */
  async function reworkOrderedAfterDispute(options?: SetupOptions) {
    const store = new InMemoryDisputeStore();
    const ctx = await rejectedAfterDispute({ ...options, disputes: store });
    // 下达晚 1 分钟：reworkOrderedAt 比 rejectedAt 晚 2 分钟
    ctx.clock.advance(60 * 1000);
    const reworkOrderedAt = ctx.clock.now();
    await store.create({
      assignmentId: ctx.rejected.id,
      jobId: ctx.rejected.jobId,
      photoRefs: [],
      reworkOrderedBy: "operator-1",
      reworkOrderedAt,
    });
    return { ...ctx, store, reworkOrderedAt };
  }

  /** 断言该单没被自动退回：仍在 rejected、disputedAt 是进 Dispute 那次。 */
  async function expectStillRejected(
    marketplace: Awaited<ReturnType<typeof setup>>["marketplace"],
    rejected: { id: string; disputedAt?: Date },
  ) {
    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("rejected");
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 60 * 1000,
    );
  }

  /** rejectedAfterDispute 之上再让 Worker 重交（evidenceSubmitted、rejections 已 1 条）。 */
  async function resubmittedAfterDispute(options?: SetupOptions) {
    const ctx = await rejectedAfterDispute(options);
    const resubmitted = await ctx.marketplace.submitCompletionEvidence(
      "w1",
      ctx.rejected.id,
      {
        photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
        note: { text: "Fixed.", lang: "en" },
      },
    );
    return { ...ctx, resubmitted };
  }

  it("带 disputedAt 的 rejected：rejectedAt 起算满 48 小时但 reworkOrderedAt 起算未满，advanceToNow 仍跳过、不退回（#2396）", async () => {
    const { marketplace, clock, rejected } = await reworkOrderedAfterDispute();

    // 时钟走到「距 Rework 下达差 60 秒」：距最后一次打回（再早 2 分钟）
    // 已满 48 小时，isReworkExpired 已算到期——按 rejectedAt 起算会让
    // Rework 一下达就已到期（orderRework 不追加打回条目），按
    // reworkOrderedAt 起算未满，仍跳过
    clock.advance(REWORK_WINDOW_MS - 60 * 1000);
    await marketplace.advanceToNow();

    await expectStillRejected(marketplace, rejected);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("带 disputedAt、没下过 Rework（没有记录）的 rejected 满 48 小时：advanceToNow 照 #547 跳过、不退回", async () => {
    const { marketplace, clock, rejected } = await rejectedAfterDispute();

    clock.advance(REWORK_WINDOW_MS + 60 * 60 * 1000);
    await marketplace.advanceToNow();

    await expectStillRejected(marketplace, rejected);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Rework 下达满 48 小时（恰好 >= 边界）未重交：advanceToNow 退回 disputed，disputedAt 不改写、账本不变、不发通知、留痕不动（#2396 验收标准 1）", async () => {
    const { marketplace, clock, rejected, notifier, store, reworkOrderedAt } =
      await reworkOrderedAfterDispute();

    // 时钟现在就停在 reworkOrderedAt：走满 48 小时，恰好 >= 边界
    clock.advance(REWORK_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("disputed");
    // disputedAt 沿用进 Dispute 那次的值（还是同一次 Dispute，#547），
    // 不是本次推进的时刻
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 60 * 1000,
    );
    // 不写账本（资金留在 SECURED，ADR 0004）
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    // 自动退回不发通知（#433 的 sandcastle:decided）：造数没发过
    // disputeOpened，推进后也没有
    expect(
      notifier.items.filter((n) => n.event.kind === "disputeOpened"),
    ).toHaveLength(0);
    // 记录上的 Rework 留痕原样保留：之后还能提交资金类裁决
    const record = await store.get(rejected.id);
    expect(record?.reworkOrderedAt).toEqual(reworkOrderedAt);
    expect(record?.verdictKind).toBeUndefined();
    expect(record?.confirmedAt).toBeUndefined();
  });

  it("Rework 下达差 1 毫秒满 48 小时：不退回、仍是 rejected（#2396 验收标准 1）", async () => {
    const { marketplace, clock, rejected } = await reworkOrderedAfterDispute();

    // 时钟现在就停在 reworkOrderedAt：差 1 毫秒不满 48 小时
    clock.advance(REWORK_WINDOW_MS - 1);
    await marketplace.advanceToNow();

    await expectStillRejected(marketplace, rejected);
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("Rework 期限内已重新提交（状态离开 rejected）：满 48 小时也不退回，照验收流程走（#2396 验收标准 1）", async () => {
    const store = new InMemoryDisputeStore();
    const { marketplace, clock, resubmitted } = await resubmittedAfterDispute({
      disputes: store,
    });
    // 下达时刻取重交那一刻：期限内已重交，规则不得再碰这张单
    const reworkOrderedAt = resubmitted.evidence?.submittedAt;
    assert(reworkOrderedAt !== undefined);
    await store.create({
      assignmentId: resubmitted.id,
      jobId: resubmitted.jobId,
      photoRefs: [],
      reworkOrderedBy: "operator-1",
      reworkOrderedAt,
    });

    // 重交发生在 reworkOrderedAt（= disputedAt）同一时刻：时钟走满 48
    // 小时，重交距自动 Acceptance 的 72 小时还远
    clock.advance(REWORK_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(resubmitted.id);
    expect(current?.status).toBe("evidenceSubmitted");
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 60 * 1000,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("两张返工中的单子同一轮到期都退回：候选恰好一次查出，不随单子数逐条查（#2396 验收标准 2）", async () => {
    // helper 自建并注入的存储：seed 第二条记录与 spy 都得用同一个实例
    const ctx = await reworkOrderedAfterDispute();
    const store = ctx.store;
    // 同一 setup 里推进第二张单到「进过 Dispute、被退回返工」：换 w2
    // 抓（同一 Worker 持有的 in-progress 单与窗口重叠时 Grab 被拒）
    const job2 = await ctx.marketplace.publishJob(publishInput("r1"));
    const grabbed2 = await ctx.marketplace.grab("w2", job2.id);
    await ctx.marketplace.checkIn("w2", grabbed2.id, {
      beforePhotos: [withCapture("before-photo-bytes-2")],
    });
    const submitted2 = await ctx.marketplace.submitCompletionEvidence(
      "w2",
      grabbed2.id,
      {
        photos: [withCapture("after-photo-bytes-3"), withCapture("after-photo-bytes-4")],
        note: { text: "Done again.", lang: "en" },
      },
    );
    const rejected2 = await ctx.marketplace.reject("r1", submitted2.id, {
      reason: { text: "Still broken.", lang: "en" },
      photos: ["rejection-photo-bytes-2"],
    });
    const disputed2At = ctx.clock.now();
    await ctx.repo.transitionAssignment(
      { ...rejected2, disputedAt: disputed2At },
      preconditionOf("rejected", rejected2),
    );
    await store.create({
      assignmentId: rejected2.id,
      jobId: rejected2.jobId,
      photoRefs: [],
      reworkOrderedBy: "operator-1",
      reworkOrderedAt: disputed2At,
    });

    const spy = vi.spyOn(store, "listReworkExpiring");
    // 两个 Job 都发布过：账本条数按推进前取（退回不写账，条数不变）。
    // 时钟停在第二条的 reworkOrderedAt：走满 48 小时两条恰好同时到期
    const ledgerBefore = await ctx.marketplace.getLedger();
    ctx.clock.advance(REWORK_WINDOW_MS);
    await ctx.marketplace.advanceToNow();

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    for (const [rejected, disputedAt] of [
      [ctx.rejected, new Date(CHECK_IN_OPEN_AT.getTime() + 60 * 1000)],
      [rejected2, disputed2At],
    ] as const) {
      const current = await ctx.marketplace.getAssignment(rejected.id);
      expect(current?.status).toBe("disputed");
      // disputedAt 各自沿用进 Dispute 那次的值
      expect(current?.disputedAt?.getTime()).toBe(disputedAt.getTime());
    }
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      ledgerBefore.length,
    );
  });

  it("带 disputedAt 的 rejected：Worker 再调 raiseDispute 抛错、状态不变", async () => {
    const { marketplace, rejected } = await rejectedAfterDispute();

    await expect(marketplace.raiseDispute("w1", rejected.id)).rejects.toThrow(
      /already been disputed/,
    );

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("rejected");
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 60 * 1000,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("带 disputedAt 的 evidenceSubmitted：Requester 再次打回被拒、rejections 条数不变", async () => {
    const { marketplace, rejected, photos } = await resubmittedAfterDispute();
    const putsBefore = photos.puts.length;

    await expect(
      marketplace.reject("r1", rejected.id, {
        reason: { text: "Still scratched.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      }),
    ).rejects.toThrow(/already been disputed/);

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("evidenceSubmitted");
    // 第二次打回没有发生：仍只有返工前那一条
    expect(current?.rejections).toHaveLength(1);
    // 挡在打回照片上传之前：照片仓库没有新增写入
    expect(photos.puts).toHaveLength(putsBefore);
    expect(current?.disputedAt?.getTime()).toBe(
      CHECK_IN_OPEN_AT.getTime() + 60 * 1000,
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
  });

  it("带 disputedAt 的 evidenceSubmitted 满 72 小时：advanceToNow 照常自动 Acceptance、正常记账", async () => {
    const { marketplace, clock, rejected } = await resubmittedAfterDispute();

    // 重交发生在 NOW + 1 分钟；距重交满 72 小时
    clock.advance(ACCEPTANCE_WINDOW_MS);
    await marketplace.advanceToNow();

    const current = await marketplace.getAssignment(rejected.id);
    expect(current?.status).toBe("accepted");
    // Acceptance 记账照常：Secured Amount 全额转 PAYABLE，不扣 Retention（ADR 0004）
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE + 1);
    expect(balances(entries).get("PAYABLE:w1")).toBe(10_000);
  });
});

describe("剩 12 小时验收提醒（advanceToNow，#104）", () => {
  it("距提交差 1ms 不满 60 小时：不发短信、不记 reminderSentAt（验收标准②）", async () => {
    const { marketplace, clock, sms, assignment } = await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS - 1);
    await marketplace.advanceToNow();

    expect(sms.sent).toEqual([]);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toBeUndefined();
  });

  it("距提交满 60 小时：给 Requester 手机号发一条提醒并记 reminderSentAt，再推进不重复发（验收标准②）", async () => {
    const { marketplace, clock, sms, repo, job, assignment } =
      await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();

    const requester = await repo.getUser("r1");
    const sentAt = clock.now();
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].phone).toBe(requester?.phone);
    // 正文是按收件人语言（默认 en）的固定文案，截止时间是奥克兰本地时间
    // （G3 JOB-050）：不带 Job id、不带 ISO 时间，也不带手机号等个人
    // 数据（#16 隐私红线）
    expect(sms.sent[0].message).toBe(
      "Please accept or reject the completion evidence by 12 Dec 2026, 8:00 pm, or it will be accepted automatically. Open Worko to check details.",
    );
    expect(sms.sent[0].message).not.toContain(job.id);
    const submittedAt = (
      await marketplace.getAssignment(assignment.id)
    )?.evidence?.submittedAt;
    assert(submittedAt !== undefined);
    expect(sms.sent[0].message).not.toContain(
      new Date(submittedAt.getTime() + ACCEPTANCE_WINDOW_MS).toISOString(),
    );
    expect(sms.sent[0].message).not.toContain(`${requester?.phone}`);
    expect(sms.sent[0].message).not.toContain("r1");

    const current = await marketplace.getAssignment(assignment.id);
    expect(current?.reminderSentAt).toEqual(sentAt);
    expect(current?.status).toBe("evidenceSubmitted");
    // 提醒不动账本
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);

    clock.advance(6 * 3600_000);
    await marketplace.advanceToNow();
    expect(sms.sent).toHaveLength(1);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(sentAt);
  });

  it("zh-CN 收件人：中文固定文案，截止时间是奥克兰本地时间且跨日（提交在 UTC 11:30 → 本地次日 00:30）（G3 JOB-050）", async () => {
    const ctx = await grabbedAssignment();
    await ctx.repo.createUser({
      id: "r1",
      phone: "+64210000001",
      role: "requester",
    });
    // 收件人语言 zh-CN：正文按 user.lang 取中文文案
    await ctx.repo.updateUserLang("r1", "zh-CN");
    // 签到时间规则（#1541）：时钟已被 grabbedAssignment 拨到签到开放
    // 时刻（UTC 07:00）。提交凭证再拨到 UTC 2026-12-09 11:30（UTC 11
    // 点以后）：截止 = 提交 + 72h = UTC 12月12日 11:30，奥克兰 NZDT 是
    // 12月13日 00:30，本地日期已跨到 UTC 次日
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    ctx.clock.advance(4.5 * 3600_000);
    await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    ctx.clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await ctx.marketplace.advanceToNow();

    const requester = await ctx.repo.getUser("r1");
    expect(ctx.sms.sent).toHaveLength(1);
    expect(ctx.sms.sent[0].phone).toBe(requester?.phone);
    expect(ctx.sms.sent[0].message).toBe(
      "请在 2026年12月13日 00:30 前验收或打回完工凭证，逾期将自动验收。打开 Worko 查看详情。",
    );
    expect(ctx.sms.sent[0].message).not.toContain(ctx.job.id);
    // ISO 时间的 UTC 日期（12-12）也不出现：换算成奥克兰本地是次日
    expect(ctx.sms.sent[0].message).not.toContain("2026-12-12");
    expect(ctx.sms.sent[0].message).not.toContain("12月12日");
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.reminderSentAt,
    ).toEqual(ctx.clock.now());
  });

  it("一次推进直接越过 72 小时：只自动 Acceptance、不发提醒（验收标准③）", async () => {
    const { marketplace, clock, sms, assignment } = await submittedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS + 3600_000);
    await marketplace.advanceToNow();

    expect(sms.sent).toEqual([]);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toBeUndefined();
  });

  it("Requester 已验收后推进到提醒窗口：不发（验收标准③）", async () => {
    const { marketplace, clock, sms, assignment } = await submittedAssignment();

    await marketplace.accept("r1", assignment.id);
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();

    expect(sms.sent).toEqual([]);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toBeUndefined();
  });

  it("Requester 打回后推进到原提交的提醒窗口：不发（验收标准③）", async () => {
    const { marketplace, clock, sms, rejected } = await rejectedAssignment();

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();

    expect(sms.sent).toEqual([]);
    // 打回满 48 小时后已由内置规则进入 Dispute（#103），不是提醒对象
    expect((await marketplace.getAssignment(rejected.id))?.status).toBe(
      "disputed",
    );
    expect(
      (await marketplace.getAssignment(rejected.id))?.reminderSentAt,
    ).toBeUndefined();
  });

  it("Rework 重交后从重交时刻重新起算：重交满 60 小时再提醒一次（每次提交各一次）", async () => {
    const { marketplace, clock, sms, repo, assignment } =
      await submittedAssignment();

    // 第一次提交的提醒窗口（NOW+60h）：发出第一条
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    expect(sms.sent).toHaveLength(1);

    // NOW+61h 打回，NOW+62h 重交：submittedAt 重新起算
    clock.advance(3600_000);
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    clock.advance(3600_000);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });

    // 距重交差 1ms 不满 60 小时：不重复发
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS - 1);
    await marketplace.advanceToNow();
    expect(sms.sent).toHaveLength(1);

    // 距重交满 60 小时：发第二条给同一手机号
    clock.advance(1);
    await marketplace.advanceToNow();
    expect(sms.sent).toHaveLength(2);
    const requester = await repo.getUser("r1");
    expect(sms.sent[1].phone).toBe(requester?.phone);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt?.getTime(),
    ).toBe(clock.now().getTime());
  });

  it("Requester 用户不存在：跳过不抛错、不记 reminderSentAt", async () => {
    // 不建 r1 用户，直接走 发布 → Grab → Check-in → 提交
    const ctx = await grabbedAssignment();
    await ctx.marketplace.checkIn("w1", ctx.assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w1", ctx.assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    ctx.clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await ctx.marketplace.advanceToNow();

    expect(ctx.sms.sent).toEqual([]);
    // 「没有手机号」也算一次没送达：计一次尝试（#1533 决定），只是
    // 不记 reminderSentAt
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBe(1);
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.status,
    ).toBe("evidenceSubmitted");
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.reminderSentAt,
    ).toBeUndefined();
  });

  it("短信发送失败：advanceToNow 不抛错、注入的 dueRules 照常执行、不记 reminderSentAt；渠道恢复后再推进（仍在窗口内）补发且只一条", async () => {
    const inner = new FakeSmsSender();
    let failNext = false;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        if (failNext) {
          failNext = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    let ruleCalls = 0;
    const ctx = await submittedAssignment({
      sms: flaky,
      dueRules: [
        async () => {
          ruleCalls += 1;
        },
      ],
    });

    ctx.clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    failNext = true;
    // 提醒是尽力送达：一条发送失败不能卡住整次推进
    await expect(ctx.marketplace.advanceToNow()).resolves.toBeUndefined();
    // 注入的到期规则（Time Window 过期退款等）照常执行
    expect(ruleCalls).toBe(1);
    // 失败时不记 reminderSentAt（否则下次不会重试）
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.reminderSentAt,
    ).toBeUndefined();
    expect(inner.sent).toEqual([]);

    // 渠道恢复，仍在 [60h, 72h) 窗口内：再推进补发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.reminderSentAt,
    ).toEqual(ctx.clock.now());

    // 已记 reminderSentAt：再推进不重复发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
  });

  it("短信一直失败：同一次提交的验收提醒最多尝试 3 次，第 4 轮起不再调 sendSms，放弃日志只打一次且不带手机号（#1777）", async () => {
    let sendCalls = 0;
    const failing: SmsSender = {
      async sendSms() {
        sendCalls += 1;
        throw new Error("sms gateway down");
      },
    };
    const ctx = await submittedAssignment({ sms: failing });
    const { marketplace, clock, repo, assignment } = ctx;
    const phone = (await repo.getUser("r1"))?.phone;
    expect(phone).toBeTruthy();
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBeUndefined();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 4 轮推进都落在提交后 [60h, 72h) 的提醒窗口内（60h、62h、64h、66h），
    // 区别只在尝试次数是否已达上限
    const stepsMs = [
      ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS,
      2 * 3600_000,
      2 * 3600_000,
      2 * 3600_000,
    ];
    const callsPerRound = [1, 1, 1, 0];
    const attemptsPerRound = [1, 2, 3, 3];
    for (let round = 0; round < 4; round += 1) {
      const before = sendCalls;
      clock.advance(stepsMs[round]);
      await marketplace.advanceToNow();
      expect(sendCalls - before).toBe(callsPerRound[round]);
      expect(
        (await marketplace.getAssignment(assignment.id))
          ?.acceptanceReminderAttempts,
      ).toBe(attemptsPerRound[round]);
    }

    // 前 3 轮各有 1 条 send failed 日志，第 3 轮记上限时多 1 条放弃
    // 日志；第 4 轮起跳过条件直接跳过，日志也不再新增
    expect(error).toHaveBeenCalledTimes(4);
    const givenUp = `acceptance reminder given up for job ${assignment.jobId} (assignment ${assignment.id}) after ${ACCEPTANCE_REMINDER_MAX_ATTEMPTS} attempts`;
    expect(
      error.mock.calls.filter((call) => call.join(" ") === givenUp),
    ).toHaveLength(1);
    // 所有 error 日志（含放弃日志）都不带手机号（隐私红线）
    expect(error.mock.calls.flat().join(" ")).not.toContain(phone);
    // 仍不记送达时间：放弃这个状态由次数表达，不靠 sentAt
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toBeUndefined();
    error.mockRestore();
  });

  it("第 3 次尝试发送期间 Requester 抢先验收：不再计数、不打放弃日志（#1777）", async () => {
    let sendCalls = 0;
    let acceptDuringSend: (() => Promise<unknown>) | undefined;
    const failing: SmsSender = {
      async sendSms() {
        sendCalls += 1;
        // 第 3 次发送时（再失败就到上限）验收抢先落地，remindDue 拿着
        // 旧快照写回次数，前置条件不再满足
        if (sendCalls === ACCEPTANCE_REMINDER_MAX_ATTEMPTS) {
          await acceptDuringSend?.();
        }
        throw new Error("sms gateway down");
      },
    };
    const { marketplace, clock, assignment } = await submittedAssignment({
      sms: failing,
    });
    acceptDuringSend = () => marketplace.accept("r1", assignment.id);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const stepsMs = [
      ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS,
      2 * 3600_000,
      2 * 3600_000,
    ];
    for (const step of stepsMs) {
      clock.advance(step);
      await marketplace.advanceToNow();
    }

    expect(sendCalls).toBe(ACCEPTANCE_REMINDER_MAX_ATTEMPTS);
    const after = await marketplace.getAssignment(assignment.id);
    expect(after?.status).toBe("accepted");
    // 被抢先的那一轮不计数：停在 2，不是 3
    expect(after?.acceptanceReminderAttempts).toBe(
      ACCEPTANCE_REMINDER_MAX_ATTEMPTS - 1,
    );
    expect(
      error.mock.calls.filter((call) =>
        call.join(" ").startsWith("acceptance reminder given up"),
      ),
    ).toHaveLength(0);
    error.mockRestore();
  });

  it("失败 1 次后下一轮成功：照常记 reminderSentAt，acceptanceReminderAttempts 仍是 1 不清零（回归，#1777）", async () => {
    const inner = new FakeSmsSender();
    let failNext = true;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        if (failNext) {
          failNext = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    const { marketplace, clock, assignment } = await submittedAssignment({
      sms: flaky,
    });

    // 第 1 轮（提交后 60h）失败：计一次尝试，不记送达时间
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    expect(inner.sent).toEqual([]);
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBe(1);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toBeUndefined();

    // 第 2 轮（62h）成功：照常记送达时间，次数保留不清零
    clock.advance(2 * 3600_000);
    await marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(clock.now());
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBe(1);

    // 已记 reminderSentAt：再推进不重复发
    clock.advance(2 * 3600_000);
    await marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
  });

  it("Rework 重交后 acceptanceReminderAttempts 清零：新一轮窗口里照常提醒、次数从 1 重新计（#1777）", async () => {
    let sendCalls = 0;
    const failing: SmsSender = {
      async sendSms() {
        sendCalls += 1;
        throw new Error("sms gateway down");
      },
    };
    const { marketplace, clock, assignment } = await submittedAssignment({
      sms: failing,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第 1 轮提交的窗口内把次数打满：60h、62h、64h 三轮都失败
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    clock.advance(2 * 3600_000);
    await marketplace.advanceToNow();
    clock.advance(2 * 3600_000);
    await marketplace.advanceToNow();
    expect(sendCalls).toBe(3);
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBe(3);

    // 65h 打回后重交：submittedAt 重新起算，次数清零（仓库层写 0 读回无键）
    clock.advance(3600_000);
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("rework-photo-bytes-1"), withCapture("rework-photo-bytes-2")],
      note: { text: "Fixed.", lang: "en" },
    });
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts ?? 0,
    ).toBe(0);

    // 新一轮窗口（重交后 60h）照常提醒：若没清零，第 4 轮起会被上限挡住
    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    expect(sendCalls).toBe(4);
    expect(
      (await marketplace.getAssignment(assignment.id))
        ?.acceptanceReminderAttempts,
    ).toBe(1);
    // 两个周期里放弃日志只在第 1 轮打满时出现一次
    const givenUp = `acceptance reminder given up for job ${assignment.jobId} (assignment ${assignment.id}) after ${ACCEPTANCE_REMINDER_MAX_ATTEMPTS} attempts`;
    expect(
      error.mock.calls.filter((call) => call.join(" ") === givenUp),
    ).toHaveLength(1);
    error.mockRestore();
  });

  it("两条 Assignment 同时到期：第一条的短信发送失败不挡第二条的提醒", async () => {
    const inner = new FakeSmsSender();
    let firstSendFailed = false;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        // 只让第一条（r1 的）失败，第二条走真实渠道
        if (!firstSendFailed) {
          firstSendFailed = true;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    const ctx = await submittedAssignment({ sms: flaky });

    // 第二条 Assignment（另一个 Requester / Worker / Job），与第一条同时到期
    await ctx.repo.createUser({
      id: "r2",
      phone: "+64210000005",
      role: "requester",
    });
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const assignment2 = await ctx.marketplace.grab("w2", job2.id);
    await ctx.marketplace.checkIn("w2", assignment2.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w2", assignment2.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Garden tidy.", lang: "en" },
    });

    ctx.clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await ctx.marketplace.advanceToNow();

    // 第一条失败：不记 reminderSentAt（下次推进重试）
    expect(
      (await ctx.marketplace.getAssignment(ctx.assignment.id))?.reminderSentAt,
    ).toBeUndefined();
    // 第二条照常提醒
    expect(inner.sent).toHaveLength(1);
    expect(inner.sent[0].phone).toBe("+64210000005");
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.reminderSentAt,
    ).toEqual(ctx.clock.now());
  });
});

describe("过期前 24 小时加价提醒（advanceToNow，#392）", () => {
  /**
   * 提醒要查 Requester 的手机号（#104 同款约束）：内存 fake 不种子
   * 用户，需要收到短信的用例自建 Requester。
   */
  async function ensureRequester(
    ctx: Awaited<ReturnType<typeof setup>>,
    id: string,
  ) {
    await ctx.repo.createUser({
      id,
      phone: id === "r1" ? "+64210000001" : "+64210000005",
      role: "requester",
    });
  }

  it("距 Time Window 开始差 1ms 不满 24 小时：不发短信、不记 expiryReminderSentAt（验收标准①）", async () => {
    const ctx = await setup();
    // start 距发布 25 小时：推进到 start - 24h - 1ms 时还没进窗口
    const start = new Date(NOW.getTime() + 25 * 3600_000);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date(start.getTime() + 4 * 3600_000) },
    });

    ctx.clock.set(new Date(start.getTime() - EXPIRY_REMINDER_LEAD_MS - 1));
    await ctx.marketplace.advanceToNow();

    expect(ctx.sms.sent).toEqual([]);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toBeUndefined();
  });

  it("Time Window 开始不足 24 小时才发布的 Job：进入窗口（含左边界）就给 Requester 发一条加价提醒并记 expiryReminderSentAt，再推进不重复发（验收标准①）", async () => {
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    // publishInput 的 start 恰为 NOW + 24h：发布后第一次推进就在窗口
    // 左边界上（start - 24h == now）
    const job = await ctx.marketplace.publishJob(publishInput("r1"));

    await ctx.marketplace.advanceToNow();

    const requester = await ctx.repo.getUser("r1");
    expect(ctx.sms.sent).toHaveLength(1);
    expect(ctx.sms.sent[0].phone).toBe(requester?.phone);
    // 正文是按收件人语言（默认 en）的固定文案，开始时间是奥克兰本地时间
    // （G3 JOB-050）：不带 Job id、不带 ISO 时间，也不带标题、手机号等
    // 个人数据（#16 隐私红线）
    expect(ctx.sms.sent[0].message).toBe(
      "No worker has grabbed your job yet. It expires at 9 Dec 2026, 9:00 pm; you can raise the price to attract workers. Open Worko to check details.",
    );
    expect(ctx.sms.sent[0].message).not.toContain(job.id);
    expect(ctx.sms.sent[0].message).not.toContain(
      job.timeWindow.start.toISOString(),
    );
    expect(ctx.sms.sent[0].message).not.toContain(`${requester?.phone}`);
    expect(ctx.sms.sent[0].message).not.toContain("r1");
    expect(ctx.sms.sent[0].message).not.toContain(job.title);

    const sentAt = ctx.clock.now();
    const current = await ctx.marketplace.getJob(job.id);
    expect(current?.expiryReminderSentAt).toEqual(sentAt);
    expect(current?.status).toBe("open");
    // 提醒不动账本
    expect(await ctx.marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);

    // 仍在窗口内再推进：一个 Job 只提醒一次
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(ctx.sms.sent).toHaveLength(1);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toEqual(sentAt);
  });

  it("zh-CN 收件人：中文固定文案，开始时间是奥克兰本地时间且跨日（UTC 12:00 → 本地次日 01:00）（G3 JOB-050）", async () => {
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    // 收件人语言 zh-CN：正文按 user.lang 取中文文案
    await ctx.repo.updateUserLang("r1", "zh-CN");
    // start = UTC 2026-12-09 12:00（UTC 11 点以后）：奥克兰 NZDT 是
    // 2026-12-10 01:00，本地日期已跨到 UTC 次日
    const start = new Date("2026-12-09T12:00:00.000Z");
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date(start.getTime() + 4 * 3600_000) },
    });

    // 拨到窗口左边界（start - 24h）：恰在窗口内
    ctx.clock.set(new Date(start.getTime() - EXPIRY_REMINDER_LEAD_MS));
    await ctx.marketplace.advanceToNow();

    const requester = await ctx.repo.getUser("r1");
    expect(ctx.sms.sent).toHaveLength(1);
    expect(ctx.sms.sent[0].phone).toBe(requester?.phone);
    expect(ctx.sms.sent[0].message).toBe(
      "你的工单还没有人抢，将于 2026年12月10日 01:00 过期，可以加价吸引工人。打开 Worko 查看详情。",
    );
    expect(ctx.sms.sent[0].message).not.toContain(job.id);
    // ISO 时间的 UTC 日期（12-09）也不出现：换算成奥克兰本地是次日
    expect(ctx.sms.sent[0].message).not.toContain(start.toISOString());
    expect(ctx.sms.sent[0].message).not.toContain("2026-12-09");
    expect(ctx.sms.sent[0].message).not.toContain("12月9日");
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toEqual(ctx.clock.now());
  });

  it("一次推进直接越过 Time Window 开始：不提醒（now 已不小于 start）", async () => {
    const ctx = await setup();
    // start 距发布 2 小时：推进到 start 之后，窗口条件 now < start 不成立
    const start = new Date(NOW.getTime() + 2 * 3600_000);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date(start.getTime() + 4 * 3600_000) },
    });

    ctx.clock.set(new Date(start.getTime() + 3600_000));
    await ctx.marketplace.advanceToNow();

    expect(ctx.sms.sent).toEqual([]);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toBeUndefined();
  });

  it("已 Grab / 已取消 / 已过期的 Job 不发（验收标准①）", async () => {
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    const grabbed = await ctx.marketplace.publishJob(publishInput("r1"));
    await ctx.marketplace.grab("w1", grabbed.id);
    const cancelled = await ctx.marketplace.publishJob(publishInput("r1"));
    await ctx.marketplace.cancelJob("r1", cancelled.id);
    const expired = await ctx.marketplace.publishJob(publishInput("r1"));
    await ctx.repo.updateJob({ ...expired, status: "expired" });

    await ctx.marketplace.advanceToNow();

    expect(ctx.sms.sent).toEqual([]);
    for (const job of [grabbed, cancelled, expired]) {
      expect(
        (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
      ).toBeUndefined();
    }
  });

  it("短信发送失败：advanceToNow 不抛错、注入的 dueRules 照常执行、不记 expiryReminderSentAt；渠道恢复后再推进（仍在窗口内）补发且只一条（验收标准②）", async () => {
    const inner = new FakeSmsSender();
    let failNext = false;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        if (failNext) {
          failNext = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    let ruleCalls = 0;
    const ctx = await setup({
      sms: flaky,
      dueRules: [
        async () => {
          ruleCalls += 1;
        },
      ],
    });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const phone = (await ctx.repo.getUser("r1"))?.phone;
    expect(phone).toBeTruthy();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    failNext = true;
    await expect(ctx.marketplace.advanceToNow()).resolves.toBeUndefined();
    expect(ruleCalls).toBe(1);
    // 日志只写 job id 与错误类型，不带手机号，也不打 error.message
    // （短信服务商的错误文本常带收件号码）
    expect(error).toHaveBeenCalledWith(
      `expiry reminder send failed for job ${job.id}: Error`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain(phone);
    expect(logged).not.toContain("sms gateway down");
    error.mockRestore();
    // 一条都没送达：不记时间（否则下次不会重试）
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toBeUndefined();
    expect(inner.sent).toEqual([]);

    // 渠道恢复，仍在 24 小时窗口内：再推进补发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toEqual(ctx.clock.now());

    // 已记时间：再推进不重复发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
  });

  it("短信发送失败带 AWS Reason：日志是 label 加 SmsSendError (REASON)，不带手机号、不打 error.message（#2468）", async () => {
    const inner = new FakeSmsSender();
    // core 不能 import 适配器：按 name 伪造同形状的错误（helper 按
    // name 判定）。message 里故意放手机号，断言日志没把它带出去。
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        throw Object.assign(new Error(`ConflictException ${phone} ${message}`), {
          name: "SmsSendError",
          reason: "DESTINATION_PHONE_NUMBER_NOT_VERIFIED",
        });
      },
    };
    const ctx = await setup({ sms: flaky });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const phone = (await ctx.repo.getUser("r1"))?.phone;
    expect(phone).toBeTruthy();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(ctx.marketplace.advanceToNow()).resolves.toBeUndefined();
    // 日志只写 job id、错误名与 AWS Reason 枚举：完整断言文案和调用次数，
    // 手机号与 error.message（ConflictException 开头）都不出现
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `expiry reminder send failed for job ${job.id}: SmsSendError (DESTINATION_PHONE_NUMBER_NOT_VERIFIED)`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain(phone);
    expect(logged).not.toContain("ConflictException");
    error.mockRestore();
    // 一条都没送达：不记时间（否则下次不会重试）
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toBeUndefined();
    expect(inner.sent).toEqual([]);
  });

  it("一个 Job 记时间时仓库抛错不影响其他 Job：失败的下次推进重试，日志只写 job id 与错误类型（验收标准②）", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    await ensureRequester(ctx, "r2");
    const first = await ctx.marketplace.publishJob(publishInput("r1"));
    const second = await ctx.marketplace.publishJob(publishInput("r2"));

    // 窄读按发布顺序（seq）返回：第一张 Job 记时间时仓库抛错
    vi.spyOn(ctx.repo, "transitionOpenJobWithEntries").mockImplementationOnce(() => {
      throw new TypeError("boom");
    });

    await ctx.marketplace.advanceToNow();

    // 第二张 Job 照常提醒并记时间（正文不带 job id，按收件人手机号认）
    expect(
      (await ctx.marketplace.getJob(second.id))?.expiryReminderSentAt,
    ).toEqual(ctx.clock.now());
    const r2Phone = (await ctx.repo.getUser("r2"))?.phone;
    expect(ctx.sms.sent.filter((s) => s.phone === r2Phone)).toHaveLength(1);
    // 第一张不记时间：先发后记，短信已尽力发出但下次推进仍在窗口内
    // 会重试（与验收提醒同一套「至少一次」语义）
    expect(
      (await ctx.marketplace.getJob(first.id))?.expiryReminderSentAt,
    ).toBeUndefined();

    // 日志只写 job id 与错误类型，不打 message（可能含隐私）
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `expiry reminder failed for job ${first.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();

    // 失败的 Job 下一次推进重试：记上时间，短信不再多一条之外的重发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(
      (await ctx.marketplace.getJob(first.id))?.expiryReminderSentAt,
    ).toEqual(ctx.clock.now());
  });

  it("Organization 名下的 Job：加价提醒只发给发布 Member，不发给 orgId 或管理员（验收标准①，同一套 recipientsFor）", async () => {
    const { marketplace, repo, sms, clock, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });

    await marketplace.advanceToNow();

    const m1 = await repo.getUser("m1");
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].phone).toBe(m1?.phone);
    // 正文是按收件人语言的固定文案（G3 JOB-050）：不带 Job id、ISO 时间
    expect(sms.sent[0].message).toBe(
      "No worker has grabbed your job yet. It expires at 9 Dec 2026, 9:00 pm; you can raise the price to attract workers. Open Worko to check details.",
    );
    expect(sms.sent[0].message).not.toContain(job.id);
    expect(sms.sent[0].message).not.toContain(
      job.timeWindow.start.toISOString(),
    );
    expect(
      (await marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toEqual(clock.now());
  });

  it("短信一直失败：重试按上次尝试退避，不足间隔的推进不调 sendSms、次数不变，跨过间隔才发下一次，最多 3 次、放弃日志只打一次（#3756）", async () => {
    let sendCalls = 0;
    const failing: SmsSender = {
      async sendSms() {
        sendCalls += 1;
        throw new Error("sms gateway down");
      },
    };
    const ctx = await setup({ sms: failing });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const phone = (await ctx.repo.getUser("r1"))?.phone;
    expect(phone).toBeTruthy();
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderAttempts,
    ).toBeUndefined();

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // publishInput 的 start 恰为 NOW + 24h，发布后时钟还在窗口左边界。
    // 分段推进：第 1 次尝试立即发出，之后不足 30 秒 / 2 分钟的 tick 都
    // 不重试（QA 把 ADVANCE_INTERVAL_MS 调小后 3 次在几秒内发完的回归）
    const schedule = [
      // [推进毫秒, 本次尝试次数, 尝试后的总次数]
      [1_000, 1, 1], // 0 次：立即到期
      [10_000, 0, 1], // 距上次尝试 10s < 30s
      [19_000, 0, 1], // 距上次尝试 29s < 30s
      [1_000, 1, 2], // 距上次尝试 30s：第 2 次
      [60_000, 0, 2], // 距上次尝试 60s < 2 分钟
      [59_000, 0, 2], // 距上次尝试 119s < 2 分钟
      [1_000, 1, 3], // 距上次尝试 120s：第 3 次，记上限即放弃
      [30_000, 0, 3], // 距上次尝试 30s < 2 分钟
      [370_000, 0, 3], // 已达 3 次上限，隔再久也不到期
    ] as const;
    let lastAttemptAt: Date | undefined;
    for (const [advanceMs, expectedCalls, expectedAttempts] of schedule) {
      ctx.clock.advance(advanceMs);
      const before = sendCalls;
      await ctx.marketplace.advanceToNow();
      expect(sendCalls - before).toBe(expectedCalls);
      expect(
        (await ctx.marketplace.getJob(job.id))?.expiryReminderAttempts,
      ).toBe(expectedAttempts);
      if (expectedCalls > 0) {
        lastAttemptAt = ctx.clock.now();
        // 上次尝试时间随次数一起写回，退避判定靠它
        expect(
          (await ctx.marketplace.getJob(job.id))?.expiryReminderLastAttemptAt,
        ).toEqual(lastAttemptAt);
      }
    }

    // 3 次尝试各有 1 条 send failed 日志，记上限的那轮多 1 条放弃日志；
    // 不足间隔与已达上限的 tick 筛选直接跳过，日志不再新增
    expect(error).toHaveBeenCalledTimes(4);
    expect(
      error.mock.calls.filter((call) =>
        call
          .join(" ")
          .startsWith(`expiry reminder send failed for job ${job.id}`),
      ),
    ).toHaveLength(3);
    const givenUp = `expiry reminder given up for job ${job.id} after ${EXPIRY_REMINDER_MAX_ATTEMPTS} attempts`;
    expect(
      error.mock.calls.filter((call) => call.join(" ") === givenUp),
    ).toHaveLength(1);
    // 所有 error 日志（含放弃日志）都不带手机号（隐私红线）
    expect(error.mock.calls.flat().join(" ")).not.toContain(phone);
    // 仍不记送达时间：放弃这个状态由次数表达，不靠 sentAt
    const abandoned = await ctx.marketplace.getJob(job.id);
    expect(abandoned?.expiryReminderSentAt).toBeUndefined();
    expect(abandoned?.expiryReminderLastAttemptAt).toEqual(lastAttemptAt);
    error.mockRestore();
  });

  it("失败 1 次后下一轮成功：照常记 expiryReminderSentAt，expiryReminderAttempts 仍是 1 不清零，之后不再发送（回归）", async () => {
    const inner = new FakeSmsSender();
    let failNext = true;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        if (failNext) {
          failNext = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    const ctx = await setup({ sms: flaky });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第 1 轮失败：计一次尝试，不记送达时间
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toEqual([]);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderAttempts,
    ).toBe(1);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toBeUndefined();

    // 第 2 轮成功：照常记送达时间，次数保留不清零
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    const sentAt = ctx.clock.now();
    const current = await ctx.marketplace.getJob(job.id);
    expect(current?.expiryReminderSentAt).toEqual(sentAt);
    expect(current?.expiryReminderAttempts).toBe(1);
    error.mockRestore();

    // 已记时间：再推进不再发送，次数也不变
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderAttempts,
    ).toBe(1);
  });

  it("提醒到期的第一个 tick：给每个收件人写一条 jobExpiringSoon，payload 只带 jobId 不带价格、地址、手机号（#3757）", async () => {
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));

    await ctx.marketplace.advanceToNow();

    // 站内通知收件人与短信相同（recipientsFor）：个人 Requester 只有本人
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);
    // 隐私红线（#27）：payload 只有 kind 与 jobId——价格、地址、手机号
    // 都不进事件（toEqual 已证只有两个字段）
  });

  it("Organization 名下的 Job：站内通知收件人与短信同一套 recipientsFor——发布 Member 一条；发布人不是 Member 时全部管理员各一条（#3757）", async () => {
    const { marketplace, notifier, org } = await orgWithMembers();
    const memberJob = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    // 发布人 r1 不是该 Organization 的 Member：recipientsFor 落到全部
    // 管理员（creator、admin2），通知也要每个收件人一条
    const adminJob = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "r1",
    });

    await marketplace.advanceToNow();

    expect(
      notifier.items
        .filter((n) => n.event.kind === "jobExpiringSoon")
        .map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "m1", event: { kind: "jobExpiringSoon", jobId: memberJob.id } },
      { userId: "creator", event: { kind: "jobExpiringSoon", jobId: adminJob.id } },
      { userId: "admin2", event: { kind: "jobExpiringSoon", jobId: adminJob.id } },
    ]);
  });

  it("短信发送失败：首轮条件写成功后仍发一条 jobExpiringSoon，重试 tick 不再写（#3757）", async () => {
    const failing: SmsSender = {
      async sendSms() {
        throw new Error("sms gateway down");
      },
    };
    const ctx = await setup({ sms: failing });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第 1 轮：短信全失败，条件写记一次尝试成功——站内通知照发
    await ctx.marketplace.advanceToNow();
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);

    // 第 2 轮重试（跨过 30 秒退避）：短信仍失败，不再写第二条
    ctx.clock.advance(30_000);
    await ctx.marketplace.advanceToNow();
    // 第 3 轮（跨过 2 分钟退避，达到上限）：同样不再写
    ctx.clock.advance(120_000);
    await ctx.marketplace.advanceToNow();
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);
    error.mockRestore();
  });

  it("短信首轮失败、重试成功：全程只一条 jobExpiringSoon，再推进不重发（#3757）", async () => {
    const inner = new FakeSmsSender();
    let failNext = true;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        if (failNext) {
          failNext = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    const ctx = await setup({ sms: flaky });
    await ensureRequester(ctx, "r1");
    const job = await ctx.marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第 1 轮失败：首轮，发一条
    await ctx.marketplace.advanceToNow();
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);

    // 第 2 轮重试成功：重试分支不重发，全程仍只有一条
    ctx.clock.advance(30_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);
    error.mockRestore();

    // 再跑一轮（已记送达时间）：短信与站内通知都不重发
    ctx.clock.advance(3600_000);
    await ctx.marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
    expect(
      ctx.notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobExpiringSoon", jobId: job.id } },
    ]);
  });

  it("短信成功但条件写被并发 Grab / 取消抢先（返回 undefined）：不发 jobExpiringSoon（#3757）", async () => {
    const ctx = await setup();
    await ensureRequester(ctx, "r1");
    await ctx.marketplace.publishJob(publishInput("r1"));
    // 模拟读出之后、条件写之前被 Grab 或取消抢先：条件写落空
    vi.spyOn(ctx.repo, "transitionOpenJobWithEntries").mockResolvedValueOnce(
      undefined,
    );

    await ctx.marketplace.advanceToNow();

    // 短信已在条件写之前发出，证明走的是成功分支
    expect(ctx.sms.sent).toHaveLength(1);
    expect(
      ctx.notifier.items.filter((n) => n.event.kind === "jobExpiringSoon"),
    ).toEqual([]);
  });

  it("短信失败且条件写被并发 Grab / 取消抢先（返回 undefined）：不发 jobExpiringSoon（#3757）", async () => {
    let smsCalls = 0;
    const failing: SmsSender = {
      async sendSms() {
        smsCalls += 1;
        throw new Error("sms gateway down");
      },
    };
    const ctx = await setup({ sms: failing });
    await ensureRequester(ctx, "r1");
    await ctx.marketplace.publishJob(publishInput("r1"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ctx.repo, "transitionOpenJobWithEntries").mockResolvedValueOnce(
      undefined,
    );

    await ctx.marketplace.advanceToNow();

    // 短信确实尝试过且失败，证明走的是失败分支
    expect(smsCalls).toBe(1);
    expect(
      ctx.notifier.items.filter((n) => n.event.kind === "jobExpiringSoon"),
    ).toEqual([]);
    error.mockRestore();
  });

  it("窄读（#3618）：候选只经 listOpenJobsStartingBy 取、listJobs 0 次；不在候选状态或窗口外的单不被读到，提醒结果与没有这些单时逐项相同", async () => {
    // proxy 包住同一个 repo 交给 setup：默认 dueRules 为空，advance 里
    // 只有内置 remindExpiryDue 调这个方法，计数就是 1 次
    const repo = new InMemoryRepository();
    const counted = countingProxy(repo);
    const ctx = await setup({ repo: counted.proxy });
    await ensureRequester(ctx, "r1");
    // start 距发布 20 小时：发布后第一次推进（时钟还在 NOW）就在提醒窗口
    // （start − 24h ≤ now < start）内
    const start = new Date(NOW.getTime() + 20 * 3600_000);
    const job = await ctx.marketplace.publishJob({
      ...publishInput("r1"),
      timeWindow: { start, end: new Date(start.getTime() + 4 * 3600_000) },
    });
    // 噪声单 repo 直存：grabbed（已被人抢走）/ cancelled / expired 的
    // start 都在提醒窗口内，只是 status 不在窄读候选里
    const inWindow = {
      start,
      end: new Date(start.getTime() + 4 * 3600_000),
    };
    const saveNoise = (
      status: "grabbed" | "cancelled" | "expired" | "open",
      timeWindow: { start: Date; end: Date },
    ) =>
      ctx.repo.saveJob({
        requesterId: "r1",
        title: "Noise",
        description: { text: "Noise", lang: "en" },
        price: 10_000,
        timeWindow,
        status,
        publishedAt: NOW,
      });
    const grabbed = await saveNoise("grabbed", inWindow);
    const cancelled = await saveNoise("cancelled", inWindow);
    const expiredNoise = await saveNoise("expired", inWindow);
    // 还没进窗口的 open 单：start 晚于窄读参数（now + 24h），窄读不带回
    const futureOpen = await saveNoise("open", {
      start: new Date(NOW.getTime() + 48 * 3600_000),
      end: new Date(NOW.getTime() + 52 * 3600_000),
    });
    // start 已过的 open 单：窄读会带回，但「now < start」的判定必须留下
    // 它（越过 start 的单交给过期规则，不再提醒）——删掉判定它会被误
    // 提醒，本用例变红
    const pastOpen = await saveNoise("open", {
      start: new Date(NOW.getTime() - 3600_000),
      end: new Date(NOW.getTime() + 3 * 3600_000),
    });

    const startingBySpy = vi.spyOn(repo, "listOpenJobsStartingBy");
    counted.reset();
    startingBySpy.mockClear();
    await ctx.marketplace.advanceToNow();

    // 整表读 0 次；窄读恰好 1 次，参数是 now + 提前量（EXPIRY_REMINDER_LEAD_MS）
    expect(counted.calls.listJobs).toBeUndefined();
    expect(counted.calls.listOpenJobsStartingBy).toBe(1);
    expect(startingBySpy).toHaveBeenCalledTimes(1);
    expect(startingBySpy.mock.calls[0]![0]).toEqual(
      new Date(NOW.getTime() + EXPIRY_REMINDER_LEAD_MS),
    );
    // 窄读返回值里没有噪声单：候选内的只有 due 单与 start 已过的 open 单
    const candidates: Job[] = await startingBySpy.mock.results[0]!.value;
    expect(candidates.map((candidate) => candidate.id)).toEqual([
      job.id,
      pastOpen.id,
    ]);

    // 提醒结果与没有噪声单时逐项相同：恰好一条短信给 r1、记下送达时间
    expect(ctx.sms.sent).toHaveLength(1);
    expect(ctx.sms.sent[0].phone).toBe(
      (await ctx.repo.getUser("r1"))?.phone,
    );
    expect(
      (await ctx.marketplace.getJob(job.id))?.expiryReminderSentAt,
    ).toEqual(ctx.clock.now());
    // 噪声单没被提醒：start 已过的 open 单也不发（其余 status 原样）
    for (const noise of [grabbed, cancelled, expiredNoise, futureOpen, pastOpen]) {
      expect(
        (await ctx.marketplace.getJob(noise.id))?.expiryReminderSentAt,
      ).toBeUndefined();
    }
  });
});

/**
 * Organization 夹具（#187，ADR 0007）：creator 建组织并任 admin，另加
 * admin2 当第二个管理员，m1 是普通 Member、作为 publishedBy 发布 Job。
 * 种子数据里没有 Organization，测试自己建。
 */
async function orgWithMembers(options?: SetupOptions) {
  const ctx = await setup(options);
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
  return { ...ctx, org };
}

describe("Organization 名下 Job 的通知与验收提醒（#187）", () => {
  it("发布人仍是 Member：grab、交证通知和验收提醒只发给发布人，不发给 orgId 或管理员", async () => {
    const { marketplace, repo, notifier, sms, clock, org } =
      await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });

    const assignment = await marketplace.grab("w1", job.id);
    expect(
      notifier.items.filter((n) => n.userId === "m1").map((n) => n.event),
    ).toEqual([{ kind: "jobGrabbed", jobId: job.id }]);
    // 通知不再发给 orgId（原来的行为），也不打扰其他 Member
    expect(
      notifier.items.filter(
        (n) => n.userId === org.id || n.userId === "creator" || n.userId === "admin2",
      ),
    ).toEqual([]);

    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    expect(
      notifier.items.filter(
        (n) =>
          n.userId === "m1" &&
          n.event.kind === "evidenceSubmitted" &&
          n.event.jobId === job.id &&
          n.event.assignmentId === assignment.id,
      ),
    ).toHaveLength(1);

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    const m1 = await repo.getUser("m1");
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].phone).toBe(m1?.phone);
    // 正文是按收件人语言的固定文案（G3 JOB-050）：不带 Job id、ISO 时间
    expect(sms.sent[0].message).toBe(
      "Please accept or reject the completion evidence by 12 Dec 2026, 8:00 pm, or it will be accepted automatically. Open Worko to check details.",
    );
    expect(sms.sent[0].message).not.toContain(job.id);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(clock.now());
  });

  it("发布人已被移除：通知与提醒改发全部管理员（两个都收到），不再发给 orgId 或被移除的人", async () => {
    const { marketplace, repo, notifier, sms, clock, org } =
      await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    expect(
      await repo.removeOrganizationMember(org.id, "m1"),
    ).toBe("removed");

    const assignment = await marketplace.grab("w1", job.id);
    expect(notifier.items.map((n) => n.userId).sort()).toEqual([
      "admin2",
      "creator",
    ]);

    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    expect(
      notifier.items
        .filter((n) => n.event.kind === "evidenceSubmitted")
        .map((n) => n.userId)
        .sort(),
    ).toEqual(["admin2", "creator"]);

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    const creator = await repo.getUser("creator");
    const admin2 = await repo.getUser("admin2");
    expect(sms.sent.map((s) => s.phone).sort()).toEqual(
      [creator?.phone, admin2?.phone].sort(),
    );
    // 两位管理员语言默认都是 en（收件人各按自己语言，见下面的 G3
    // JOB-050 用例）；正文不带 Job id（G3 JOB-050）
    expect(
      sms.sent.every(
        (s) =>
          s.message ===
          "Please accept or reject the completion evidence by 12 Dec 2026, 8:00 pm, or it will be accepted automatically. Open Worko to check details.",
      ),
    ).toBe(true);
    expect(sms.sent.every((s) => !s.message.includes(job.id))).toBe(true);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(clock.now());
  });

  it("publishedBy 为空（Organization 发布但没记发布人）：通知与提醒发给全部管理员", async () => {
    const { marketplace, repo, notifier, sms, clock, org } =
      await orgWithMembers();
    // publishedBy 只在有值时写入（ADR 0007）：不带这个键发布
    const job = await marketplace.publishJob(publishInput(org.id));

    const assignment = await marketplace.grab("w1", job.id);
    expect(notifier.items.map((n) => n.userId).sort()).toEqual([
      "admin2",
      "creator",
    ]);

    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();
    expect(sms.sent).toHaveLength(2);
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(clock.now());
  });

  it("两位管理员语言不同：验收提醒各按自己的语言发，都不带 Job id（G3 JOB-050）", async () => {
    const { marketplace, repo, sms, clock, org } = await orgWithMembers();
    // creator 默认 en；admin2 改成 zh-CN——同一提醒各按自己的 lang 取正文
    await repo.updateUserLang("creator", "en");
    await repo.updateUserLang("admin2", "zh-CN");
    // publishedBy 只在有值时写入（ADR 0007）：不带这个键发布，提醒发
    // 全部管理员
    const job = await marketplace.publishJob(publishInput(org.id));

    const assignment = await marketplace.grab("w1", job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await marketplace.advanceToNow();

    const creator = await repo.getUser("creator");
    const admin2 = await repo.getUser("admin2");
    expect(sms.sent).toHaveLength(2);
    const messageFor = (phone: string | undefined) =>
      sms.sent.find((s) => s.phone === phone)?.message;
    expect(messageFor(creator?.phone)).toBe(
      "Please accept or reject the completion evidence by 12 Dec 2026, 8:00 pm, or it will be accepted automatically. Open Worko to check details.",
    );
    expect(messageFor(admin2?.phone)).toBe(
      "请在 2026年12月12日 20:00 前验收或打回完工凭证，逾期将自动验收。打开 Worko 查看详情。",
    );
    expect(sms.sent.every((s) => !s.message.includes(job.id))).toBe(true);
    expect(
      sms.sent.every((s) => !s.message.includes("2026-12-12T07:00:00")),
    ).toBe(true);
  });

  it("发多个管理员时一条 sendSms 抛错：其余照发，advanceToNow 不抛错，仍记 reminderSentAt", async () => {
    const inner = new FakeSmsSender();
    let failFirst = true;
    const flaky: SmsSender = {
      async sendSms(phone, message) {
        // 第一个收件人（按成员顺序是 creator）发送失败，其余照发
        if (failFirst) {
          failFirst = false;
          throw new Error("sms gateway down");
        }
        return inner.sendSms(phone, message);
      },
    };
    const { marketplace, repo, clock, org } = await orgWithMembers({
      sms: flaky,
    });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    await repo.removeOrganizationMember(org.id, "m1");

    const assignment = await marketplace.grab("w1", job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    clock.advance(ACCEPTANCE_WINDOW_MS - REMINDER_BEFORE_MS);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    const admin2 = await repo.getUser("admin2");
    expect(inner.sent).toHaveLength(1);
    expect(inner.sent[0].phone).toBe(admin2?.phone);
    // 至少一条送达就记（#187 决定），下次推进不重发
    expect(
      (await marketplace.getAssignment(assignment.id))?.reminderSentAt,
    ).toEqual(clock.now());
    clock.advance(3600_000);
    await marketplace.advanceToNow();
    expect(inner.sent).toHaveLength(1);
  });
});

describe("Acceptance 账写入失败：状态与账本一起回滚", () => {
  it("手动 accept 遇账本写入失败：状态不变、不记账、不通知；重试成功且只有一条 Acceptance", async () => {
    const { marketplace, repo, notifier, job, assignment } =
      await submittedAssignment();

    repo.failNextLedgerAppend();
    await expect(marketplace.accept("r1", assignment.id)).rejects.toThrow(
      /ledger append failed/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    // Worker 没收到验收通知（通知只在两步都落库后发）
    expect(notifier.items.filter((n) => n.userId === "w1")).toEqual([]);

    // 重试从原状态重做：钱补记上，且只有一条
    const accepted = await marketplace.accept("r1", assignment.id);
    expect(accepted.status).toBe("accepted");
    const acceptance = (await marketplace.getLedger()).filter(
      (e) => e.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 10_000,
    });
    expect(
      notifier.items.filter((n) => n.userId === "w1"),
    ).toHaveLength(1);
  });

  it("自动 Acceptance 遇账本写入失败：advanceToNow 抛错、状态不变、注入规则不执行、推进时间不保存；重试后补记且只有一条", async () => {
    let ruleCalls = 0;
    const { marketplace, repo, clock, job, assignment } =
      await submittedAssignment({
        dueRules: [
          async () => {
            ruleCalls += 1;
          },
        ],
      });

    clock.advance(ACCEPTANCE_WINDOW_MS);
    repo.failNextLedgerAppend();
    await expect(marketplace.advanceToNow()).rejects.toThrow(
      /ledger append failed/,
    );

    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
    expect(await marketplace.getLedger()).toHaveLength(LEDGER_AFTER_PUBLISH_ZERO_FEE);
    expect(ruleCalls).toBe(0);

    // 推进时间没保存：同一时刻重试会重新执行规则，把漏掉的账补上
    await marketplace.advanceToNow();
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
    const acceptance = (await marketplace.getLedger()).filter(
      (e) => e.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 10_000,
    });
    expect(ruleCalls).toBe(1);
  });

  it("多个到期 Assignment 第一个写账失败：推进中止、其余不动、注入规则不执行；重试后逐个补记、各只有一条", async () => {
    let ruleCalls = 0;
    const ctx = await setup({
      dueRules: [
        async () => {
          ruleCalls += 1;
        },
      ],
    });
    const job1 = await ctx.marketplace.publishJob(publishInput("r1"));
    const assignment1 = await ctx.marketplace.grab("w1", job1.id);
    openCheckInClock(job1);
    await ctx.marketplace.checkIn("w1", assignment1.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await ctx.marketplace.submitCompletionEvidence("w1", assignment1.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const assignment2 = await ctx.marketplace.grab("w2", job2.id);
    openCheckInClock(job2);
    await ctx.marketplace.checkIn("w2", assignment2.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    ctx.clock.advance(60 * 60 * 1000);
    await ctx.marketplace.submitCompletionEvidence("w2", assignment2.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Garden tidy.", lang: "en" },
    });

    // 第一个距提交 73h、第二个正好 72h：两个都到期，先处理第一个
    ctx.clock.advance(ACCEPTANCE_WINDOW_MS);
    ctx.repo.failNextLedgerAppend();
    await expect(ctx.marketplace.advanceToNow()).rejects.toThrow(
      /ledger append failed/,
    );

    expect(
      (await ctx.marketplace.getAssignment(assignment1.id))?.status,
    ).toBe("evidenceSubmitted");
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.status,
    ).toBe("evidenceSubmitted");
    // 两个 Job 各两笔（Secured Amount + Service Fee=0），失败路径没多记
    expect(await ctx.marketplace.getLedger()).toHaveLength(
      2 * LEDGER_AFTER_PUBLISH_ZERO_FEE,
    );
    expect(ruleCalls).toBe(0);

    await ctx.marketplace.advanceToNow();
    expect(
      (await ctx.marketplace.getAssignment(assignment1.id))?.status,
    ).toBe("accepted");
    expect(
      (await ctx.marketplace.getAssignment(assignment2.id))?.status,
    ).toBe("accepted");
    const acceptance = (await ctx.marketplace.getLedger()).filter(
      (e) => e.memo === "Acceptance",
    );
    expect(acceptance).toHaveLength(2);
    expect(ruleCalls).toBe(1);
  });
});

describe("advanceToNow / runPayout", () => {
  it("advanceToNow 按注册顺序执行到期规则，拿到的是假时钟的当前时间", async () => {
    const order: string[] = [];
    const received: Date[] = [];
    const { marketplace } = await setup({
      dueRules: [
        async (now) => {
          order.push("rule-1");
          received.push(now);
        },
        async (now) => {
          order.push("rule-2");
          received.push(now);
        },
      ],
    });

    await marketplace.advanceToNow();

    expect(order).toEqual(["rule-1", "rule-2"]);
    expect(received).toEqual([NOW, NOW]);
  });

  it("注册表为空时 advanceToNow 记录推进时间：时钟回拨后抛错", async () => {
    const { marketplace, clock } = await setup();

    await marketplace.advanceToNow();
    clock.advance(-1);

    await expect(marketplace.advanceToNow()).rejects.toThrow(
      /clock moved backwards/,
    );
  });

  it("时钟不动时重复调用 advanceToNow 幂等：规则不再执行", async () => {
    let calls = 0;
    const { marketplace } = await setup({
      dueRules: [
        async () => {
          calls += 1;
        },
      ],
    });

    await marketplace.advanceToNow();
    await marketplace.advanceToNow();

    expect(calls).toBe(1);
  });

  it("时钟前进后再次 advanceToNow：规则按新时间再次执行", async () => {
    const received: Date[] = [];
    const minute = 60 * 1000;
    const { marketplace, clock } = await setup({
      dueRules: [
        async (now) => {
          received.push(now);
        },
      ],
    });

    await marketplace.advanceToNow();
    clock.advance(minute);
    await marketplace.advanceToNow();

    expect(received.map((d) => d.getTime())).toEqual([
      NOW.getTime(),
      NOW.getTime() + minute,
    ]);
  });

  /** 在传入的 marketplace 上把一个 Job 从发布推进到 Acceptance。 */
  async function acceptedJob(
    marketplace: Marketplace,
    requesterId: string,
    workerId: string,
    overrides?: Partial<PublishJobInput>,
  ) {
    const job = await marketplace.publishJob({
      ...publishInput(requesterId),
      ...overrides,
    });
    const assignment = await marketplace.grab(workerId, job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn(workerId, assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence(workerId, assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.accept(requesterId, assignment.id);
    return job;
  }

  /**
   * 给 Worker 造账号与收款银行账户（#1308，ADR 0015）：没有银行账户的
   * Worker 不进批次；fake 的 saveWorkerBankAccount 要求用户已存在。
   * 户名、账号用共用的夹具派生（app/test/worker-routes.ts）。
   */
  async function bankedWorker(repo: InMemoryRepository, workerId: string) {
    await repo.createUser({
      id: workerId,
      phone: `+64219990${workerId.replace(/\D/g, "").padStart(3, "0")}`,
      role: "worker",
    });
    await saveWorkerBankAccountFixture(repo, workerId, NOW);
  }

  /** 账本里记到某账户的条目 id（按账本顺序）。 */
  async function entryIdsTo(marketplace: Marketplace, account: string) {
    return (await marketplace.getLedger())
      .filter((entry) => entry.to === account)
      .map((entry) => entry.id);
  }

  it("runPayout 汇总这次之前的 Acceptance 应付，之后的计入下一次；listPayouts 可查时间与金额", async () => {
    const hour = 60 * 60 * 1000;
    const { marketplace, repo, clock } = await setup();
    // w1 接两个 Job，都 Acceptance：按 Worker 汇总成一行
    await bankedWorker(repo, "w1");
    await bankedWorker(repo, "w2");
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w1");

    const first = await marketplace.runPayout("op-1");

    expect(first.operatorId).toBe("op-1");
    expect(first.at).toEqual(CHECK_IN_OPEN_AT);
    // 新批次的明细在批次行里（payout_lines），批次的 lines 是空数组
    expect(first.lines).toEqual([]);
    const w1Entries = await entryIdsTo(marketplace, "PAYABLE:w1");
    expect(w1Entries).toHaveLength(2);
    // getPayoutBatch 是完整账号的唯一读法（#1722）：export 行带完整账号，
    // 也带掩码；listPayoutLines（下面断言）只回掩码行。
    const firstLines = (await marketplace.getPayoutBatch(first.id))!.lines;
    expect(firstLines).toEqual([
      {
        id: expect.any(String),
        payoutId: first.id,
        lineNo: 1,
        workerId: "w1",
        amount: 20_000,
        recovered: 0,
        status: "pending",
        accountName: "Worker w1",
        accountNumber: "12-3456-0000001-000",
        accountNumberMasked: maskNzBankAccount("12-3456-0000001-000"),
        payableEntryIds: w1Entries,
      },
    ]);

    clock.advance(hour);
    await acceptedJob(marketplace, "r3", "w2");

    const second = await marketplace.runPayout("op-2");

    expect(second.operatorId).toBe("op-2");
    expect(second.at.getTime()).toBe(CHECK_IN_OPEN_AT.getTime() + hour);
    expect(second.lines).toEqual([]);
    const secondLines = (await marketplace.getPayoutBatch(second.id))!.lines;
    expect(secondLines).toMatchObject([
      {
        payoutId: second.id,
        lineNo: 1,
        workerId: "w2",
        amount: 10_000,
        recovered: 0,
        status: "pending",
        accountName: "Worker w2",
        accountNumber: "12-3456-0000002-000",
        accountNumberMasked: maskNzBankAccount("12-3456-0000002-000"),
        payableEntryIds: await entryIdsTo(marketplace, "PAYABLE:w2"),
      },
    ]);

    const payouts = await marketplace.listPayouts();
    expect(payouts.map((p) => p.at)).toEqual([
      CHECK_IN_OPEN_AT,
      new Date(CHECK_IN_OPEN_AT.getTime() + hour),
    ]);
    expect(payouts.map((p) => p.operatorId)).toEqual(["op-1", "op-2"]);
    // listPayoutLines 按批次序号、行号列出全部批次行；行只有掩码（#1722）：
    // 去掉 export 行的完整账号后逐字段相同。
    const stripAccount = ({
      accountNumber: _accountNumber,
      ...masked
    }: (typeof firstLines)[number]) => masked;
    expect(await marketplace.listPayoutLines()).toEqual([
      ...[...firstLines, ...secondLines].map(stripAccount),
    ]);
    // 不存在的批次 undefined
    expect(await marketplace.getPayoutBatch("no-such-batch")).toBeUndefined();
  });

  it("runPayout 不调支付网关（ADR 0015）：payout 一被调用就让用例失败", async () => {
    const { marketplace, repo, payments } = await setup();
    const payoutSpy = vi
      .spyOn(payments, "payout")
      .mockRejectedValue(new Error("Payout 不调支付网关"));
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");

    await marketplace.runPayout("op-1");

    expect(payoutSpy).not.toHaveBeenCalled();
    expect(payments.payouts).toEqual([]);
  });

  it("完整路径（发布 → Grab → Check-in → Completion Evidence → Acceptance → Payout）后账本收支平衡", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    // plumbing 预置要求 plumber（#717）：Grab 前给 w1 造一张有效的。
    await grantPlumberCredential(repo);
    // plumbing 跟随全局（生效费率 5% + $0）：Service Fee = 10000 × 5% = 500，
    // 让 FEE 账户有非零余额可对账。
    const job = await acceptedJob(marketplace, "r1", "w1", {
      categoryId: "plumbing",
    });

    await marketplace.runPayout("op-1");

    const accountBalances = balances(await marketplace.getLedger());
    // 复式账本：所有账户余额之和恒为 0
    let sum = 0;
    for (const amount of accountBalances.values()) {
      sum += amount;
    }
    expect(sum).toBe(0);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("PAYABLE:w1")).toBe(0);
    // 建批只记 PAYOUT_PENDING：财务登记「已转账」后才进 PAIDOUT（#1311）
    expect(accountBalances.get("PAYOUT_PENDING:w1")).toBe(10_000);
    expect(accountBalances.get("PAIDOUT:w1")).toBeUndefined();
    expect(accountBalances.get("FEE")).toBe(500);
    expect(accountBalances.get("REQUESTER:r1")).toBe(-10_500);
  });

  /**
   * 构造 workerId 的未结 Recovery（#333 集成测试夹具）：直接记一条
   * guaranteed 流程会写的 RECOVERY:<w> → GUARANTEE 账，不走完整 Claim
   * 流程。at 可指定（滞留规则按科目最近一条账计时）。
   */
  async function oweRecovery(
    repo: InMemoryRepository,
    workerId: string,
    amount: number,
    at: Date = NOW,
  ) {
    await repo.appendLedgerEntry({
      at,
      from: `RECOVERY:${workerId}`,
      to: "GUARANTEE",
      amount,
      memo: "Recovery for warranty claim (test fixture)",
    });
  }

  it("runPayout 扣回未结 Recovery：扣减额 = min(余额, floor(应付 × 50%))，实付 = 应付 − 扣减额；无 Recovery 的 Worker 全额支付（验收 1）", async () => {
    const { marketplace, repo, payments } = await setup();
    await bankedWorker(repo, "w1");
    await bankedWorker(repo, "w2");
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");
    // w1 欠 8_000：min(8_000, floor(10_000 / 2)) = 5_000，实付 5_000
    await oweRecovery(repo, "w1", 8_000);

    const payout = await marketplace.runPayout("op-1");

    expect(
      (await marketplace.getPayoutBatch(payout.id))!.lines.map((line) => [
        line.lineNo,
        line.workerId,
        line.amount,
        line.recovered,
        line.status,
      ]),
    ).toEqual([
      [1, "w1", 5_000, 5_000, "pending"],
      [2, "w2", 10_000, 0, "pending"],
    ]);
    // 不调网关
    expect(payments.payouts).toEqual([]);

    // 扣回和转出都记入账本，收支平衡；RECOVERY 余额从 -8_000 回到 -3_000
    const accountBalances = balances(await marketplace.getLedger());
    let sum = 0;
    for (const amount of accountBalances.values()) {
      sum += amount;
    }
    expect(sum).toBe(0);
    expect(accountBalances.get("RECOVERY:w1")).toBe(-3_000);
    expect(accountBalances.get("PAYABLE:w1")).toBe(0);
    expect(accountBalances.get("PAYOUT_PENDING:w1")).toBe(5_000);
    expect(accountBalances.get("PAYABLE:w2")).toBe(0);
    expect(accountBalances.get("PAYOUT_PENDING:w2")).toBe(10_000);
    expect(accountBalances.get("PAIDOUT:w1")).toBeUndefined();
    expect(accountBalances.get("PAIDOUT:w2")).toBeUndefined();
    // 账本条目：w1 先扣回（PAYABLE → RECOVERY，memo 照旧）再转出
    // （PAYABLE → PAYOUT_PENDING，净额）；w2 只有一条转出
    const payoutEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to.startsWith("PAYOUT_PENDING:"),
    );
    expect(payoutEntries.map((entry) => [entry.from, entry.to, entry.amount, entry.memo])).toEqual([
      ["PAYABLE:w1", "PAYOUT_PENDING:w1", 5_000, "Payout"],
      ["PAYABLE:w2", "PAYOUT_PENDING:w2", 10_000, "Payout"],
    ]);
    expect(
      (await marketplace.getLedger())
        .filter((entry) => entry.from === "PAYABLE:w1" && entry.to === "RECOVERY:w1")
        .map((entry) => [entry.amount, entry.memo]),
    ).toEqual([[5_000, "Recovery"]]);
  });

  it("多次 Payout 把 Recovery 余额扣清：余额小于 50% 时只扣到余额为止，扣清后恢复全额（验收 2）", async () => {
    const hour = 60 * 60 * 1000;
    const { marketplace, repo, clock } = await setup();
    await bankedWorker(repo, "w1");
    await oweRecovery(repo, "w1", 8_000);

    await acceptedJob(marketplace, "r1", "w1");
    const first = await marketplace.runPayout("op-1");
    expect(
      (await marketplace.getPayoutBatch(first.id))!.lines.map((line) => [line.amount, line.recovered]),
    ).toEqual([[5_000, 5_000]]);

    clock.advance(60 * 1000);
    await acceptedJob(marketplace, "r2", "w1");
    const second = await marketplace.runPayout("op-2");
    // 只剩 3_000：min(3_000, 5_000) = 3_000，实付 7_000
    expect(
      (await marketplace.getPayoutBatch(second.id))!.lines.map((line) => [line.amount, line.recovered]),
    ).toEqual([[7_000, 3_000]]);

    // 只向前拨 1 分钟：签到时钟在窗口开始前 1 小时，再推一整小时会越过
    // Time Window 开始，publishJob 会拒绝过去开始的窗口。
    clock.advance(60 * 1000);
    await acceptedJob(marketplace, "r3", "w1");
    const third = await marketplace.runPayout("op-3");
    expect(
      (await marketplace.getPayoutBatch(third.id))!.lines.map((line) => [line.amount, line.recovered]),
    ).toEqual([[10_000, 0]]);

    const accountBalances = balances(await marketplace.getLedger());
    expect(accountBalances.get("RECOVERY:w1")).toBe(0);
    expect(accountBalances.get("PAYABLE:w1")).toBe(0);
    // 三批都还没登记转账：净额全在 PAYOUT_PENDING（5_000 + 7_000 + 10_000）
    expect(accountBalances.get("PAYOUT_PENDING:w1")).toBe(22_000);
    expect(accountBalances.get("PAIDOUT:w1")).toBeUndefined();
  });

  it("没有应付时 runPayout 抛 NothingToPayError：不写批次、不记账、不调网关（#375）", async () => {
    const { marketplace, repo, payments } = await setup();
    // 有银行账户但没有应付：同样没有可入批的行
    await bankedWorker(repo, "w1");

    await expect(marketplace.runPayout("op-1")).rejects.toBeInstanceOf(
      NothingToPayError,
    );

    expect(payments.payouts).toEqual([]);
    expect(await marketplace.listPayouts()).toEqual([]);
    expect(await marketplace.listPayoutLines()).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
  });

  it("打完一次后再 runPayout：抛 NothingToPayError，批次与账本条数不变（#375）", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    await marketplace.runPayout("op-1");
    const ledgerCount = (await marketplace.getLedger()).length;

    await expect(marketplace.runPayout("op-1")).rejects.toBeInstanceOf(
      NothingToPayError,
    );

    expect(await marketplace.listPayouts()).toHaveLength(1);
    expect(await marketplace.listPayoutLines()).toHaveLength(1);
    expect(await marketplace.getLedger()).toHaveLength(ledgerCount);
  });

  it("预览后另入账一条应付：带旧指纹的 runPayout 抛 PayoutPreviewChangedError，批次、批次行、账本一条都不写（#3531）", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const preview = await marketplace.previewPayout();
    // 预览后另入账一条应付分录（Additional Bonus 记 BONUS → PAYABLE:w1）
    await marketplace.grantAdditionalBonus(
      "op-1",
      "w1",
      "1.00",
      "Thanks for the extra mile",
      "bonus-key-1",
    );
    const ledgerBefore = await marketplace.getLedger();

    let error: unknown;
    try {
      await marketplace.runPayout("op-1", {
        fingerprint: preview.fingerprint,
      });
    } catch (e) {
      error = e;
    }

    expect(isPayoutPreviewChangedError(error)).toBe(true);
    expect(error).toBeInstanceOf(PayoutPreviewChangedError);
    // 预览时确实有可入批的行，拒绝不是空转（防空过）
    expect(preview.lines).toHaveLength(1);
    expect(await marketplace.listPayouts()).toHaveLength(0);
    expect(await marketplace.listPayoutLines()).toHaveLength(0);
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("预览后没有变化：带指纹的 runPayout 照常建批，金额与预览的合计、每人金额一致（#3531）", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await bankedWorker(repo, "w2");
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");
    // w1 欠 8_000：扣 min(8_000, floor(10_000 / 2)) = 5_000，实付 5_000
    await oweRecovery(repo, "w1", 8_000);
    const preview = await marketplace.previewPayout();

    const payout = await marketplace.runPayout("op-1", {
      fingerprint: preview.fingerprint,
    });

    const lines = (await marketplace.getPayoutBatch(payout.id))!.lines;
    expect(lines.map((line) => [line.workerId, line.amount, line.recovered])).toEqual(
      preview.lines.map((line) => [line.workerId, line.amount, line.recovered]),
    );
    expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(
      preview.lines.reduce((sum, line) => sum + line.amount, 0),
    );
    // 不带指纹的调用照旧（判空在先：应付已清零，报 NothingToPayError）
    await expect(marketplace.runPayout("op-1")).rejects.toBeInstanceOf(
      NothingToPayError,
    );
  });

  it("预览后整批已被另一位 finance 打完：带旧指纹的 runPayout 仍抛 NothingToPayError，不再建第二批（#3531）", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const preview = await marketplace.previewPayout();
    await marketplace.runPayout("op-1");

    await expect(
      marketplace.runPayout("op-2", { fingerprint: preview.fingerprint }),
    ).rejects.toBeInstanceOf(NothingToPayError);

    expect(await marketplace.listPayouts()).toHaveLength(1);
  });

  it("有 Recovery 时 planPayout 的实付合计与 Worker 数 = runPayout 写出的批次合计与行数（#375 人工决定 2）", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await bankedWorker(repo, "w2");
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");
    await oweRecovery(repo, "w1", 8_000);
    const plan = planPayout(await marketplace.getLedger());

    const payout = await marketplace.runPayout("op-1");
    const lines = (await marketplace.getPayoutBatch(payout.id))!.lines;

    expect(plan.recoveredTotal).toBe(5_000);
    expect(plan.payableTotal).toBe(20_000);
    expect(plan.payoutTotal).toBe(
      lines.reduce((sum, line) => sum + line.amount, 0),
    );
    expect(plan.payoutTotal).toBe(15_000);
    expect(plan.lines).toHaveLength(lines.length);
    // 批次里没有 PAIDOUT：待转账的净额与实付合计一致
    const snapshot = balances(await marketplace.getLedger());
    expect(
      [...snapshot].filter(([account]) => account.startsWith("PAYOUT_PENDING:")).reduce((sum, [, amount]) => sum + amount, 0),
    ).toBe(plan.payoutTotal);
  });

  it("operatorId 为空时抛错，不保存 Payout", async () => {
    const { marketplace } = await setup();

    await expect(marketplace.runPayout("")).rejects.toThrow(/operator id/);

    expect(await marketplace.listPayouts()).toEqual([]);
  });

  it("账本写入中途失败：整批回滚，账本、批次、批次行都不变，应付留给下一次", async () => {
    const { marketplace, repo, payments } = await setup();
    await bankedWorker(repo, "w1");
    await bankedWorker(repo, "w2");
    await acceptedJob(marketplace, "r1", "w1");
    await oweRecovery(repo, "w1", 8_000);
    await acceptedJob(marketplace, "r2", "w2");
    const ledgerBefore = await marketplace.getLedger();
    const balancesBefore = balances(ledgerBefore);

    // 第一位 Worker（w1）的扣回条目写成功，第二条（w1 的转出）失败
    repo.failNextLedgerAppend(1);
    await expect(marketplace.runPayout("op-1")).rejects.toThrow(
      /ledger append failed/,
    );

    // 先写的扣回条目也一起回滚：账本、余额、批次都没有变化
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(balances(await marketplace.getLedger())).toEqual(balancesBefore);
    expect(await marketplace.listPayouts()).toEqual([]);
    expect(await marketplace.listPayoutLines()).toEqual([]);
    expect(payments.payouts).toEqual([]);

    // 故障过去后重跑：两位 Worker 照常入批（批次序号不跳号）
    const retry = await marketplace.runPayout("op-1");
    expect(retry.seq).toBe(1);
    expect((await marketplace.getPayoutBatch(retry.id))!.lines.map((line) => line.workerId)).toEqual([
      "w1",
      "w2",
    ]);
  });

  it("并发 runPayout（Promise.allSettled）串行执行：只建一批、只记一次账，另一次抛 NothingToPayError（#375）", async () => {
    const { marketplace, repo, payments } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const ledgerBefore = (await marketplace.getLedger()).length;

    const results = await Promise.allSettled([
      marketplace.runPayout("op-1"),
      marketplace.runPayout("op-2"),
    ]);

    expect(payments.payouts).toEqual([]);
    // 一次成功、一次没有应付；不依赖哪次先拿到锁
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      NothingToPayError,
    );
    const payouts = await marketplace.listPayouts();
    expect(payouts).toHaveLength(1);
    const lines = await marketplace.listPayoutLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ payoutId: payouts[0]!.id, amount: 10_000 });
    // 只记一次账：账本只多转出的那一条
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore + 1);
    const snapshot = balances(await marketplace.getLedger());
    expect(snapshot.get("PAYABLE:w1")).toBe(0);
    expect(snapshot.get("PAYOUT_PENDING:w1")).toBe(10_000);
  });

  it("缺银行账户的 Worker 不进批次：PAYABLE 余额不变、不记账；有账户的 Worker 照常入批", async () => {
    const hour = 60 * 60 * 1000;
    const { marketplace, repo, clock } = await setup();
    await bankedWorker(repo, "w1");
    await repo.createUser({ id: "w2", phone: "+64219990002", role: "worker" });
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");

    const payout = await marketplace.runPayout("op-1");

    expect((await marketplace.getPayoutBatch(payout.id))!.lines.map((line) => line.workerId)).toEqual(["w1"]);
    const snapshot = balances(await marketplace.getLedger());
    expect(snapshot.get("PAYABLE:w1")).toBe(0);
    expect(snapshot.get("PAYOUT_PENDING:w1")).toBe(10_000);
    // w2 的应付原样留在 PAYABLE，没有任何 PAYOUT_PENDING 账目
    expect(snapshot.get("PAYABLE:w2")).toBe(10_000);
    expect(snapshot.has("PAYOUT_PENDING:w2")).toBe(false);
    expect(
      (await marketplace.getLedger()).some((entry) => entry.from.includes("w2") && entry.to.startsWith("PAYOUT_PENDING")),
    ).toBe(false);

    // w2 补上银行账户后，下一次批次只有 w2
    clock.advance(hour);
    await repo.saveWorkerBankAccount(
      { userId: "w2", accountName: "Worker w2", accountNumber: "12-3456-0000002-000" },
      clock.now(),
    );
    const second = await marketplace.runPayout("op-2");
    const secondLines = (await marketplace.getPayoutBatch(second.id))!.lines;
    expect(secondLines).toMatchObject([
      {
        workerId: "w2",
        amount: 10_000,
        status: "pending",
        accountName: "Worker w2",
        accountNumber: "12-3456-0000002-000",
        payableEntryIds: await entryIdsTo(marketplace, "PAYABLE:w2"),
      },
    ]);
    expect(balances(await marketplace.getLedger()).get("PAYABLE:w2")).toBe(0);
  });

  it("所有应付 Worker 都没有银行账户时抛 NothingToPayError：不写批次、不记账、不调网关", async () => {
    const { marketplace, repo, payments } = await setup();
    await repo.createUser({ id: "w1", phone: "+64219990001", role: "worker" });
    await acceptedJob(marketplace, "r1", "w1");
    const ledgerBefore = await marketplace.getLedger();

    await expect(marketplace.runPayout("op-1")).rejects.toBeInstanceOf(
      NothingToPayError,
    );

    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(await marketplace.listPayouts()).toEqual([]);
    expect(await marketplace.listPayoutLines()).toEqual([]);
    expect(payments.payouts).toEqual([]);
    expect(balances(ledgerBefore).get("PAYABLE:w1")).toBe(10_000);
  });

  it("previewPayout 返回可入批的行和 missingBankAccount：与随后 runPayout 建出的批次一致，自己不写任何东西", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await repo.createUser({ id: "w2", phone: "+64219990002", role: "worker" });
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");
    await acceptedJob(marketplace, "r3", "w2");
    // w1 欠 8_000：扣 min(8_000, floor(10_000 / 2)) = 5_000，实付 5_000
    await oweRecovery(repo, "w1", 8_000);
    const ledgerBefore = await marketplace.getLedger();

    const preview = await marketplace.previewPayout();

    expect(preview).toEqual({
      lines: [{ workerId: "w1", payable: 10_000, recovered: 5_000, amount: 5_000, entryCount: 1 }],
      missingBankAccount: ["w2"],
      fingerprint: expect.any(String),
    });
    // 只读：账本、批次都不变
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(await marketplace.listPayouts()).toEqual([]);

    // 预览里能入批的行就是随后建批的行（金额、扣回额一致）
    const payout = await marketplace.runPayout("op-1");
    expect(
      (await marketplace.getPayoutBatch(payout.id))!.lines.map((line) => [line.workerId, line.amount, line.recovered]),
    ).toEqual(preview.lines.map((line) => [line.workerId, line.amount, line.recovered]));
  });

  it("previewPayout 没有应付时两边都是空数组", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");

    expect(await marketplace.previewPayout()).toEqual({
      lines: [],
      missingBankAccount: [],
      fingerprint: expect.any(String),
    });
  });

  it("previewPayout 不走解密入口：listWorkerBankAccountsForPayout 调用 0 次，只读普通的 listWorkerBankAccounts", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await repo.createUser({ id: "w2", phone: "+64219990002", role: "worker" });
    await acceptedJob(marketplace, "r1", "w1");
    await acceptedJob(marketplace, "r2", "w2");
    const forPayout = vi.spyOn(repo, "listWorkerBankAccountsForPayout");
    const plain = vi.spyOn(repo, "listWorkerBankAccounts");

    const preview = await marketplace.previewPayout();

    // 预览确实读到了账户并分好了行（防空过）：有账户的 w1 入批，没有的 w2 进 missingBankAccount
    expect(preview).toEqual({
      lines: [{ workerId: "w1", payable: 10_000, recovered: 0, amount: 10_000, entryCount: 1 }],
      missingBankAccount: ["w2"],
      fingerprint: expect.any(String),
    });
    // 预览只看有没有账户、不读账号，按最小权限不解密（ADR 0015）
    expect(forPayout).toHaveBeenCalledTimes(0);
    expect(plain).toHaveBeenCalledTimes(1);
  });

  it("runPayout 建批的完整账号只从 listWorkerBankAccountsForPayout 取：调用 1 次，不调普通的 listWorkerBankAccounts", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const forPayout = vi.spyOn(repo, "listWorkerBankAccountsForPayout");
    const plain = vi.spyOn(repo, "listWorkerBankAccounts");

    const payout = await marketplace.runPayout("op-1");

    // 批次确实建出了行（防空过）
    expect((await marketplace.getPayoutBatch(payout.id))!.lines).toHaveLength(1);
    expect(forPayout).toHaveBeenCalledTimes(1);
    expect(plain).toHaveBeenCalledTimes(0);
  });

  it("runPayout 批次行的 accountNumber 是保存时的完整账号：普通读取只回掩码时也照常（#1462）", async () => {
    const { marketplace, repo } = await setup();
    const full = "12-3456-7890123-045";
    await repo.createUser({ id: "w1", phone: "+64219990001", role: "worker" });
    await repo.saveWorkerBankAccount(
      { userId: "w1", accountName: "Worker w1", accountNumber: full },
      NOW,
    );
    await acceptedJob(marketplace, "r1", "w1");
    // 下一张子票起普通的 listWorkerBankAccounts 只回掩码（ADR 0015）：先把它
    // 换成掩码，确认建批的完整账号取自解密入口、不取自普通读取。
    const masked = maskNzBankAccount(full);
    expect(masked).not.toBe(full);
    vi.spyOn(repo, "listWorkerBankAccounts").mockResolvedValue([
      { userId: "w1", accountName: "Worker w1", accountNumberMasked: masked, updatedAt: NOW },
    ]);

    const payout = await marketplace.runPayout("op-1");

    const lines = (await marketplace.getPayoutBatch(payout.id))!.lines;
    expect(lines).toHaveLength(1);
    expect(lines[0]!.accountNumber).toBe(full);
  });

  it("runPayout 读完整账号失败（解密不了）时把解密入口的错误原样抛出：不写批次、不记账", async () => {
    const { marketplace, repo } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const ledgerBefore = await marketplace.getLedger();
    // 解密入口抛的是固定文案（不带账号、不挂 cause）；这里只模拟它抛出。
    const decryptError = new Error(
      "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker",
    );
    vi.spyOn(repo, "listWorkerBankAccountsForPayout").mockRejectedValue(decryptError);

    // 同一个错误对象：不包一层（包了可能带上账号）。
    await expect(marketplace.runPayout("op-1")).rejects.toBe(decryptError);

    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(await marketplace.listPayouts()).toEqual([]);
    expect(await marketplace.listPayoutLines()).toEqual([]);
    expect(balances(ledgerBefore).get("PAYABLE:w1")).toBe(10_000);
  });

  it("同一 PAYABLE 条目不会进两批：第二批的行只覆盖新入账的条目，金额仍按余额", async () => {
    const hour = 60 * 60 * 1000;
    const { marketplace, repo, clock } = await setup();
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    const first = await marketplace.runPayout("op-1");
    const firstIds = (await marketplace.getPayoutBatch(first.id))!.lines[0]!.payableEntryIds;
    expect(firstIds).toHaveLength(1);

    // 第一批还是待转账；w1 又验收了一单（新的 PAYABLE 入账条目）
    clock.advance(hour);
    await acceptedJob(marketplace, "r2", "w1");
    const second = await marketplace.runPayout("op-2");

    const allPayableIds = await entryIdsTo(marketplace, "PAYABLE:w1");
    expect(allPayableIds).toHaveLength(2);
    const secondLine = (await marketplace.getPayoutBatch(second.id))!.lines[0]!;
    // 只覆盖新条目，第一批已覆盖的那条不再出现；金额是这次的余额 10_000
    expect(secondLine.payableEntryIds).toEqual([allPayableIds[1]]);
    expect(secondLine.amount).toBe(10_000);
    // 全部批次行合起来，同一条目只出现在一行里
    const covered = (await marketplace.listPayoutLines()).flatMap((line) => line.payableEntryIds);
    expect(covered).toHaveLength(2);
    expect(new Set(covered).size).toBe(2);
    expect(new Set(covered)).toEqual(new Set(allPayableIds));
  });

  // #1311：failed 状态由登记引入（纯函数层的用例在 payout-batch.test.ts），
  // 这里端到端走一遍：登记失败 → 钱退回 PAYABLE → 再 runPayout 重新入批。
  /** 建一批并登记为失败：应付 10_000、欠 Recovery 8_000 → 行金额 5_000、扣回 5_000。 */
  async function failedFirstLine(marketplace: Marketplace, repo: InMemoryRepository, clock: FakeClock) {
    await bankedWorker(repo, "w1");
    await acceptedJob(marketplace, "r1", "w1");
    await oweRecovery(repo, "w1", 8_000);
    const first = await marketplace.runPayout("op-1");
    const line = (await marketplace.getPayoutBatch(first.id))!.lines[0]!;
    expect(line).toMatchObject({
      workerId: "w1",
      amount: 5_000,
      recovered: 5_000,
      status: "pending",
    });
    expect(line.payableEntryIds).toHaveLength(1);

    const registered = await recordPayoutResult(
      { repo, now: () => clock.now() },
      {
        lineId: line.id,
        outcome: "failed",
        reason: "Account closed",
        operatorId: "op-2",
      },
    );
    // 登记落在只追加的登记表里，行变成失败（返回值多带的 workerId 只是
    // 给路由审计条目用的，存储记录没有）
    const { workerId: _workerId, ...stored } = registered;
    expect(await repo.listPayoutLineResults()).toEqual([stored]);
    // 登记后应付与未结 Recovery 都回到建批前
    const ledger = await marketplace.getLedger();
    expect(balances(ledger).get("PAYABLE:w1")).toBe(10_000);
    expect(outstandingRecovery(ledger, "w1")).toBe(8_000);
    // 账本最后两条是退回：行金额退回应付、扣回的 Recovery 反记
    const reversalIds = ledger.slice(-2).map((entry) => entry.id);
    expect(
      ledger.slice(-2).map((entry) => [entry.from, entry.to, entry.amount]),
    ).toEqual([
      ["PAYOUT_PENDING:w1", "PAYABLE:w1", 5_000],
      ["RECOVERY:w1", "PAYABLE:w1", 5_000],
    ]);
    return { line, reversalIds };
  }

  it("一行登记为失败、钱退回 PAYABLE 后再 runPayout：原条目和两条退回条目重新入批，金额按恢复后的余额重算（#1311）", async () => {
    const { marketplace, repo, clock } = await setup();
    const { line, reversalIds } = await failedFirstLine(marketplace, repo, clock);

    clock.advance(60 * 60 * 1000);
    const second = await marketplace.runPayout("op-3");

    // 旧行仍是失败；新批次给 w1 生成新的待转账户
    const lines = await marketplace.listPayoutLines();
    expect(lines.map((l) => [l.id, l.status])).toEqual([
      [line.id, "failed"],
      [expect.any(String), "pending"],
    ]);
    const newLine = lines[1]!;
    // 新行覆盖原验收条目和两条退回条目（按账本顺序）
    expect(newLine.payableEntryIds).toEqual([
      ...line.payableEntryIds,
      ...reversalIds,
    ]);
    expect(newLine.payableEntryIds).toEqual(
      await entryIdsTo(marketplace, "PAYABLE:w1"),
    );
    // 金额按恢复后的 PAYABLE（10_000）和未结 Recovery（8_000）重算：扣回 5_000、实付 5_000
    expect(newLine).toMatchObject({
      workerId: "w1",
      amount: 5_000,
      recovered: 5_000,
    });
    const ledger = await marketplace.getLedger();
    expect(balances(ledger).get("PAYABLE:w1")).toBe(0);
    expect(balances(ledger).get("PAYOUT_PENDING:w1")).toBe(5_000);
    expect(outstandingRecovery(ledger, "w1")).toBe(3_000);
  });

  it("重新入批的行按登记失败之后的余额重算：退回后又验收了一单时扣回补足欠款、实付相应变多（#1311）", async () => {
    const hour = 60 * 60 * 1000;
    const { marketplace, repo, clock } = await setup();
    await failedFirstLine(marketplace, repo, clock);

    clock.advance(hour);
    await acceptedJob(marketplace, "r2", "w1");
    const second = await marketplace.runPayout("op-3");

    // PAYABLE 20_000、未结 Recovery 8_000：扣回 min(8_000, 20_000 × 50%) = 8_000，实付 12_000
    const newLine = (await marketplace.getPayoutBatch(second.id))!.lines[0]!;
    expect(newLine).toMatchObject({
      workerId: "w1",
      amount: 12_000,
      recovered: 8_000,
      status: "pending",
    });
    expect(newLine.payableEntryIds).toHaveLength(4);
    const ledger = await marketplace.getLedger();
    expect(balances(ledger).get("PAYABLE:w1")).toBe(0);
    expect(balances(ledger).get("PAYOUT_PENDING:w1")).toBe(12_000);
    expect(outstandingRecovery(ledger, "w1")).toBe(0);
  });
});

describe("grantAdditionalBonus（#161）", () => {
  /**
   * grantAdditionalBonus 查库核对目标角色（fake 不查外键），用例先造
   * 好账号；手机号各不相同（撞唯一约束会抛）。
   */
  async function createUser(
    repo: InMemoryRepository,
    id: string,
    role: UserRole,
  ) {
    await repo.createUser({ id, phone: `+642199${id}`, role });
  }

  /** 与 runPayout 用例同一个夹具：账本追加一条 Worker 未结 Recovery。 */
  async function oweRecovery(repo: InMemoryRepository, workerId: string) {
    await repo.appendLedgerEntry({
      at: NOW,
      from: `RECOVERY:${workerId}`,
      to: "GUARANTEE",
      amount: 8_000,
      memo: "Recovery for warranty claim (test fixture)",
    });
  }

  /**
   * 给已建账号的 Worker 存收款银行账户（#1308）：没有银行账户的 Worker
   * 不进批次，下面几条 runPayout 用例都要先存。
   */
  async function saveBankAccount(repo: InMemoryRepository, workerId: string) {
    await repo.saveWorkerBankAccount(
      {
        userId: workerId,
        accountName: `Worker ${workerId}`,
        accountNumber: "12-3456-0000001-000",
      },
      NOW,
    );
  }

  /** 这一批次的行（按行号），只取金额与扣回额。 */
  async function batchAmounts(marketplace: Marketplace, payout: { id: string }) {
    return (await marketplace.getPayoutBatch(payout.id))!.lines.map((line) => [
      line.workerId,
      line.amount,
      line.recovered,
    ]);
  }

  it("发放成功：账本多一条 BONUS → PAYABLE:<workerId>（不带 jobId），operatorId 记录调用方；下一次 runPayout 把 Bonus 一起打出，只有 Bonus 没有 Job 应付也能打出", async () => {
    const { marketplace, repo, payments } = await setup();
    await createUser(repo, "w1", "worker");
    await saveBankAccount(repo, "w1");

    const bonus = await marketplace.grantAdditionalBonus(
      "op-1",
      "w1",
      "25.50",
      "周末加班",
      "01234567-89ab-cdef-0123-456789abcdef",
    );

    expect(bonus).toMatchObject({
      workerId: "w1",
      amount: 2_550,
      reason: "周末加班",
      operatorId: "op-1",
    });
    // 传入的幂等键（#1282）原样写进返回值和记录
    expect(bonus).toHaveProperty(
      "idempotencyKey",
      "01234567-89ab-cdef-0123-456789abcdef",
    );
    expect(await repo.listAdditionalBonuses()).toEqual([bonus]);
    const entries = await marketplace.getLedger();
    // Bonus 这一条：平台专户 BONUS 出资，不挂 Job（ADR 0004 边界 2）
    expect(entries.at(-1)).toMatchObject({
      from: "BONUS",
      to: "PAYABLE:w1",
      amount: 2_550,
    });
    expect(entries.at(-1)?.jobId).toBeUndefined();

    const payout = await marketplace.runPayout("op-2");

    // 入「待转账」批次，不调网关
    expect(await batchAmounts(marketplace, payout)).toEqual([["w1", 2_550, 0]]);
    expect(payments.payouts).toEqual([]);
  });

  it("打完后再 runPayout：抛 NothingToPayError，批次与账本条数不变（Bonus 的 PAYABLE 已清零）", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    await saveBankAccount(repo, "w1");
    await marketplace.grantAdditionalBonus(
      "op-1",
      "w1",
      "25.50",
      "周末加班",
      "bonus-key-payout-1",
    );
    await marketplace.runPayout("op-1");
    const ledgerCount = (await marketplace.getLedger()).length;

    await expect(marketplace.runPayout("op-1")).rejects.toBeInstanceOf(
      NothingToPayError,
    );

    expect(await marketplace.listPayouts()).toHaveLength(1);
    expect(await marketplace.getLedger()).toHaveLength(ledgerCount);
  });

  it("Bonus 与同一 Worker 的 Job 应付合并成一行打出（批次金额 = 应付 + Bonus）", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    await saveBankAccount(repo, "w1");
    // acceptedJob 在本 describe 外层不可见，这里用完整链路：发布价
    // 10_000（零费率 Category），Acceptance 后 PAYABLE:w1 = 10_000。
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      price: 10_000,
    });
    const assignment = await marketplace.grab("w1", job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到
    openCheckInClock(job);
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.accept("r1", assignment.id);
    await marketplace.grantAdditionalBonus("op-1", "w1", "20.00", "加班", "bonus-key-merge-1");

    const payout = await marketplace.runPayout("op-2");

    expect(await batchAmounts(marketplace, payout)).toEqual([["w1", 12_000, 0]]);
  });

  it("Worker 有未结 Recovery 时 Bonus 照现有规则被扣（决定 3A）：扣减额 = min(未结, floor(应付 × 50%))", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    await saveBankAccount(repo, "w1");
    await oweRecovery(repo, "w1");
    await marketplace.grantAdditionalBonus("op-1", "w1", "20.00", "加班", "bonus-key-recovery-1");

    const payout = await marketplace.runPayout("op-2");

    // 应付 2_000，扣 min(8_000, floor(2_000 / 2)) = 1_000，实付 1_000
    expect(await batchAmounts(marketplace, payout)).toEqual([["w1", 1_000, 1_000]]);
    // 扣回的账照常记：PAYABLE:w1 → RECOVERY:w1
    expect(balances(await marketplace.getLedger()).get("RECOVERY:w1")).toBe(
      -7_000,
    );
  });

  it("金额不合格（0 / 负数 / 超上限 / 非十进制 / 非字符串）抛 AdditionalBonusInputError，账本与 Bonus 记录不变", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    const ledgerBefore = (await marketplace.getLedger()).length;
    const bonusesBefore = await repo.listAdditionalBonuses();

    for (const amount of ["0", "-1", "1000.01", "abc", "1e3", 42]) {
      await expect(
        marketplace.grantAdditionalBonus("op-1", "w1", amount, "加班", "bonus-key-amount-1"),
      ).rejects.toBeInstanceOf(AdditionalBonusInputError);
    }

    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect(await repo.listAdditionalBonuses()).toEqual(bonusesBefore);
  });

  it("原因不合格（空白 / 超长 / 含 NUL）抛 AdditionalBonusInputError 不写库；两端空白按 trim 后入库", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    const ledgerBefore = (await marketplace.getLedger()).length;

    for (const reason of ["", "   ", "あ".repeat(501), "加班\u0000"]) {
      await expect(
        marketplace.grantAdditionalBonus("op-1", "w1", "20.00", reason, "bonus-key-reason-1"),
      ).rejects.toBeInstanceOf(AdditionalBonusInputError);
    }
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect(await repo.listAdditionalBonuses()).toEqual([]);

    // 合法对照：原因 trim 后入库，TAB/LF/CR 保留
    const bonus = await marketplace.grantAdditionalBonus(
      "op-1",
      "w1",
      "20.00",
      "  周末加班\t第二行\n",
      "bonus-key-reason-2",
    );
    expect(bonus.reason).toBe("周末加班\t第二行");
  });

  it("workerId 形状不对 / 用户不存在 / 不是 worker（Requester、Operator）抛 AdditionalBonusWorkerNotFoundError，不写库", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "someone", "requester");
    await createUser(repo, "op-9", "operator");
    const ledgerBefore = (await marketplace.getLedger()).length;

    // 形状不对的串（控制字符 / 斜杠 / 非字符串）在进仓库前按「形状
    // 不对」拒：断言具体 reason（fake 查不到同样会报 not found，删掉
    // 形状关卡这条会变红）
    for (const workerId of ["w\u00001", "w1/..", 42]) {
      await expect(
        marketplace.grantAdditionalBonus("op-1", workerId, "20.00", "加班", "bonus-key-worker-1"),
      ).rejects.toThrow(/invalid id shape/);
    }
    await expect(
      marketplace.grantAdditionalBonus(
        "op-1",
        "no-such-worker",
        "20.00",
        "加班",
        "bonus-key-worker-1",
      ),
    ).rejects.toBeInstanceOf(AdditionalBonusWorkerNotFoundError);
    // 角色不符：Requester / Operator 都不能收 Bonus
    for (const workerId of ["someone", "op-9"]) {
      await expect(
        marketplace.grantAdditionalBonus("op-1", workerId, "20.00", "加班", "bonus-key-worker-1"),
      ).rejects.toThrow(/has role/);
    }

    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect(await repo.listAdditionalBonuses()).toEqual([]);
  });

  it("同一个幂等键第二次发放抛 AdditionalBonusDuplicateError，Bonus 记录与账本条数都不变（#1282）", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    const key = "01234567-89ab-cdef-0123-456789abcdef";

    await marketplace.grantAdditionalBonus("op-1", "w1", "25.00", "周末加班", key);
    const ledgerAfterFirst = (await marketplace.getLedger()).length;

    await expect(
      marketplace.grantAdditionalBonus("op-1", "w1", "25.00", "周末加班", key),
    ).rejects.toBeInstanceOf(AdditionalBonusDuplicateError);

    // 不悄悄去重也不重复发放：重放的调用什么都没写
    expect(await repo.listAdditionalBonuses()).toHaveLength(1);
    expect(await marketplace.getLedger()).toHaveLength(ledgerAfterFirst);
  });

  it("幂等键不合法抛 AdditionalBonusInputError，不写库（#1282）", async () => {
    const { marketplace, repo } = await setup();
    await createUser(repo, "w1", "worker");
    const ledgerBefore = (await marketplace.getLedger()).length;

    for (const key of [
      "",
      "   ",
      "k".repeat(101),
      "key\ttab",
      "key\nlf",
      "key/slash",
      "key\\backslash",
      "ｋｅｙ-fullwidth",
      null,
      42,
    ]) {
      await expect(
        marketplace.grantAdditionalBonus("op-1", "w1", "20.00", "加班", key),
      ).rejects.toBeInstanceOf(AdditionalBonusInputError);
    }

    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect(await repo.listAdditionalBonuses()).toEqual([]);
  });
});

describe("InMemoryRepository.transitionAssignmentWithEntries 中途失败（#18、PR #472 审核）", () => {
  it("第 2 笔账写入失败：状态回滚，第 1 笔也撤回，账本与调用前一致", async () => {
    const ctx = await submittedAssignment();
    const { repo } = ctx;
    const assignment = await repo.getAssignment(ctx.assignment.id);
    assert(assignment !== undefined);
    const before = await repo.listLedgerEntries();
    const at = new Date("2026-12-08T08:00:00.000Z");
    const entries = [
      { at, from: "SECURED", to: "PAYABLE:w1", amount: 100, jobId: assignment.jobId, memo: "first" },
      { at, from: "SECURED", to: "FEE", amount: 25, jobId: assignment.jobId, memo: "second" },
    ];
    // 放行第 1 笔，第 2 笔失败
    repo.failNextLedgerAppend(1);

    await expect(
      repo.transitionAssignmentWithEntries(
        { ...assignment, status: "accepted", acceptedAt: at },
        {
          status: "evidenceSubmitted",
          rejections: assignment.rejections.length,
          variations: assignment.variations.length,
          variationPending: false,
          disputed: false,
        },
        entries,
      ),
    ).rejects.toThrow(/ledger append failed/);

    expect(await repo.getAssignment(assignment.id)).toEqual(assignment);
    expect(await repo.listLedgerEntries()).toEqual(before);
  });
});

/**
 * confirmJobPayment / failJobPayment（#692）：支付结果结算的幂等入口，
 * 供 webhook（#519）调用。Job 用 repo.saveJobAwaitingPayment 直接造
 * （状态 pendingPayment、付款记录 pending），不走 publishJob。
 */
describe("confirmJobPayment / failJobPayment：幂等结算与支付失败通知（#692）", () => {
  /** saveJobAwaitingPayment 的入参（status 固定成 pendingPayment，不看传入值）。 */
  function awaitingPaymentJob(requesterId: string): NewJob {
    return {
      requesterId,
      title: "Fix a leaky tap",
      description: { text: "Kitchen tap drips.", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      // 故意传 open：saveJobAwaitingPayment 不看传入的 status
      status: "open" as const,
      publishedAt: NOW,
    };
  }

  it("failJobPayment：Job 转 paymentFailed、不在可抢列表、不记账，个人 Requester 收到 jobPaymentFailed；重复调用不重复通知", async () => {
    const { marketplace, repo, notifier } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });

    await marketplace.failJobPayment(job.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);
    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);

    // 重复调用：状态不动、不重复通知
    await marketplace.failJobPayment(job.id);
    expect(
      notifier.items.filter((n) => n.event.kind === "jobPaymentFailed"),
    ).toHaveLength(1);
  });

  it("Organization 名下的 Job 支付失败（不带 reason）：经办 Member 照收一条，两位管理员也各收一条（同 kind、同 jobId、事件不带金额字段），orgId 不收（#3428）", async () => {
    const { marketplace, repo, notifier, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
      { price: 10_000, fee: 500 },
    );

    await marketplace.failJobPayment(job.id);

    // 整表比对：管理员收到的事件与经办 Member 的 kind、jobId 一致，事件
    // 只有 kind + jobId（不带金额字段，#27）；orgId 本身一条不收
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "m1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);

    // 重放（webhook 重投 / 对账再跑）：状态没再转移，三人都不重复收
    await marketplace.failJobPayment(job.id);
    expect(notifier.items).toHaveLength(3);
  });

  it("企业单支付失败、发单人本人是管理员：只收一条 jobPaymentFailed，不重复（#3428）", async () => {
    const { marketplace, repo, notifier, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "admin2" },
      { price: 10_000, fee: 500 },
    );

    await marketplace.failJobPayment(job.id);

    // admin2 既是发布人又是管理员：只有一条 jobPaymentFailed
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
  });

  it("企业单支付失败、发单人已被移出企业：全部管理员各收一条 jobPaymentFailed，不重复（#3428）", async () => {
    const { marketplace, repo, notifier, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
      { price: 10_000, fee: 500 },
    );
    expect(await repo.removeOrganizationMember(org.id, "m1")).toBe("removed");

    await marketplace.failJobPayment(job.id);

    // 发布人已移除：只有两位管理员各一条，不发给 orgId、被移除的人不再收
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
  });

  /** 离线扣款用的付款方式：命令层从 Organization 读出来的形状，这里直接给。 */
  const orgSavedMethod = { customerId: "cus_org", paymentMethodId: "pm_org" };

  /**
   * 通知整理成 (userId, event) 并按 userId 排序：收件人的先后不是约定，
   * 谁收到、收到几条才是。整表比对，顺带锁住「别人一条都没收到」。
   */
  function sortedNotifications(notifier: FakeNotifier) {
    return notifier.items
      .map((n) => ({ userId: n.userId, event: n.event }))
      .sort((a, b) => a.userId.localeCompare(b.userId));
  }

  /**
   * 离线扣卡要求验证时管理员收的通知（#1339 / #1450）：回付款方法页
   * 重新验证，orgId 是 Job 的 requesterId（Organization 的 id）。
   */
  function verificationRequired(orgId: string, jobId: string) {
    return { kind: "paymentVerificationRequired" as const, jobId, orgId };
  }

  it("离线扣卡要求验证（requires_action）：Job 不发布，Organization 全部管理员各收到一条 paymentVerificationRequired（jobId、orgId 正确），不是管理员的经办 Member 收到一条 jobPaymentFailed，不发给 orgId（#524，ADR 0010；#1450）", async () => {
    const { marketplace, repo, notifier, payments, org } =
      await orgWithMembers({ instantPayment: false });
    payments.requireActionNextOffSessionPayment();

    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
      customer: orgSavedMethod,
    });

    // Job 不发布：不可抢、不在可抢列表、钱没动
    expect(job.status).toBe("paymentFailed");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    await expect(marketplace.grab("w1", job.id)).rejects.toThrow(
      /no longer open/,
    );
    expect(await marketplace.getLedger()).toEqual([]);
    expect(await repo.listAssignments()).toEqual([]);
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    expect(payment.status).toBe("failed");
    expect(payment.failureReason).toBe("requires_action");

    // 每个管理员恰好一条 paymentVerificationRequired（jobId、orgId 都对），
    // 非管理员的经办 Member 恰好一条 jobPaymentFailed：整表比对，共 3 条
    const expected = [
      { userId: "admin2", event: verificationRequired(org.id, job.id) },
      { userId: "creator", event: verificationRequired(org.id, job.id) },
      { userId: "m1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ];
    expect(sortedNotifications(notifier)).toEqual(expected);
    // 不发给 orgId 本身（Organization 账号）：先确认上面 3 条都发到了，
    // 这里的空数组才不是定位不到时空过
    expect(notifier.items).toHaveLength(3);
    expect(notifier.items.filter((n) => n.userId === org.id)).toEqual([]);

    // 重复调用（发布请求里已失败、webhook 又投一次）：状态不动，管理员
    // 和经办 Member 都不重复收到
    await marketplace.failJobPayment(
      job.id,
      payment.paymentIntentId,
      "requires_action",
    );
    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(sortedNotifications(notifier)).toEqual(expected);
  });

  it("离线扣卡要求验证、经办人本人就是管理员：只收一条 paymentVerificationRequired，不再收 jobPaymentFailed（#524；#1450）", async () => {
    const { marketplace, notifier, payments, org } = await orgWithMembers({
      instantPayment: false,
    });
    payments.requireActionNextOffSessionPayment();

    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "admin2",
      customer: orgSavedMethod,
    });

    expect(job.status).toBe("paymentFailed");
    // 整表比对：经办人 admin2 作为管理员只有 paymentVerificationRequired
    // 这一条，没有任何 jobPaymentFailed，creator 照收一条
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: verificationRequired(org.id, job.id) },
      { userId: "creator", event: verificationRequired(org.id, job.id) },
    ]);
  });

  it("离线扣卡被拒（card_declined）：requires_action 以外的原因，经办 Member 照收一条，两位管理员也各收一条 jobPaymentFailed（#3428；requires_action 仍只走 paymentVerificationRequired）", async () => {
    const { marketplace, repo, notifier, payments, org } = await orgWithMembers({
      instantPayment: false,
    });
    payments.declineNextOffSessionPayment("insufficient_funds");

    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
      customer: orgSavedMethod,
    });

    expect(job.status).toBe("paymentFailed");
    expect((await repo.getJobPayment(job.id))?.failureReason).toBe(
      "card_declined",
    );
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
      {
        userId: "m1",
        event: { kind: "jobPaymentFailed", jobId: job.id },
      },
    ]);
  });

  it("离线扣卡网关抛错（gateway_error）：requires_action 以外的原因，经办 Member 照收一条，两位管理员也各收一条 jobPaymentFailed（#3428）", async () => {
    const { marketplace, repo, notifier, payments, org } = await orgWithMembers({
      instantPayment: false,
    });
    payments.failNextPaymentIntent();

    await expect(
      marketplace.publishJob({
        ...publishInput(org.id),
        publishedBy: "m1",
        customer: orgSavedMethod,
      }),
    ).rejects.toThrow(/createPaymentIntent failed/);

    const [job] = await repo.listJobs();
    assert(job !== undefined);
    expect(job.status).toBe("paymentFailed");
    expect((await repo.getJobPayment(job.id))?.failureReason).toBe(
      "gateway_error",
    );
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
      {
        userId: "m1",
        event: { kind: "jobPaymentFailed", jobId: job.id },
      },
    ]);
  });

  it("发布人已被移除时要求验证：failJobPayment 发给全部管理员，每人一条 paymentVerificationRequired，不夹带 jobPaymentFailed（#524；#1450）", async () => {
    const { marketplace, repo, notifier, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
      { price: 10_000, fee: 500 },
    );
    expect(await repo.removeOrganizationMember(org.id, "m1")).toBe("removed");

    await marketplace.failJobPayment(job.id, undefined, "requires_action");

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    // 发布人已移除时 recipientsFor 本身就返回全部管理员：他们只在 admins
    // 里算一次，各收一条 paymentVerificationRequired（整表比对，共 2 条）
    expect(sortedNotifications(notifier)).toEqual([
      { userId: "admin2", event: verificationRequired(org.id, job.id) },
      { userId: "creator", event: verificationRequired(org.id, job.id) },
    ]);
  });

  // 两种 kind 各一例：管理员收的 paymentVerificationRequired、非管理员
  // 经办 Member 收的 jobPaymentFailed，各自发送失败都只挡自己这一条。
  it.each([
    {
      failing: "creator",
      loggedKind: "paymentVerificationRequired",
      delivered: (orgId: string, jobId: string) => [
        { userId: "admin2", event: verificationRequired(orgId, jobId) },
        { userId: "m1", event: { kind: "jobPaymentFailed", jobId } },
      ],
    },
    {
      failing: "m1",
      loggedKind: "jobPaymentFailed",
      delivered: (orgId: string, jobId: string) => [
        { userId: "admin2", event: verificationRequired(orgId, jobId) },
        { userId: "creator", event: verificationRequired(orgId, jobId) },
      ],
    },
  ])(
    "要求验证的通知里 $failing 的 $loggedKind 发送失败：不挡其他收件人，状态照常推进，只记一条日志（kind、jobId 与错误名，不含个人数据）（#524；#1450）",
    async ({ failing, loggedKind, delivered }) => {
      const notifier = new PublishFailsForNotifier(new Set([failing]));
      const { marketplace, repo, org } = await orgWithMembers({ notifier });
      const job = await repo.saveJobAwaitingPayment(
        { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
        { price: 10_000, fee: 500 },
      );

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.failJobPayment(job.id, undefined, "requires_action");

        expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toBe(
          `notification ${loggedKind} ${job.id}: Error`,
        );
        expect(sortedNotifications(notifier)).toEqual(
          delivered(org.id, job.id),
        );
      } finally {
        error.mockRestore();
      }
    },
  );

  it("通知发送失败不拖垮 failJobPayment：状态照常推进，只记一条日志（kind、jobId 与错误名，不含个人数据）", async () => {
    const { marketplace, repo } = await setup({
      notifier: new PublishFailsNotifier(),
    });
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await marketplace.failJobPayment(job.id);
      expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toBe(
        `notification jobPaymentFailed ${job.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it("旧付款记录（#2959 之前落库、没有 paymentFee）：即使当前全局支付手续费 270/30，结算也按 0 只记两笔、不写 PAYMENT_FEE", async () => {
    const { marketplace, repo } = await setup({ zeroPaymentFee: false });
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });
    expect((await repo.getJobPayment(job.id))?.paymentFee).toBe(0);

    await marketplace.confirmJobPayment(job.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await marketplace.getLedger()).map((e) => [e.to, e.amount]),
    ).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 500],
    ]);
  });
});

describe("confirmJobPayment：按付款记录记账并把 Job 转 open（#692）", () => {
  function awaitingPaymentJob(requesterId: string): NewJob {
    return {
      requesterId,
      title: "Move a fridge",
      description: { text: "Fridge upstairs.", lang: "en" },
      price: 12_345,
      timeWindow: validTimeWindow(),
      status: "open" as const,
      publishedAt: NOW,
    };
  }

  it("两笔分录的金额与 getJobPayment 的 price、fee 一致，Job 转 open 进可抢列表；重复调用只记一次", async () => {
    const { marketplace, repo, clock } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 12_345,
      fee: 617,
    });

    await marketplace.confirmJobPayment(job.id);

    const current = await marketplace.getJob(job.id);
    expect(current?.status).toBe("open");
    expect(await marketplace.listOpenJobs()).toEqual([current]);
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");

    // 金额只取付款记录（price / fee），不是网关或 webhook 回传值
    const payment = await repo.getJobPayment(job.id);
    assert(payment !== undefined);
    const entries = await marketplace.getLedger();
    expect(
      entries.map((e) => ({
        at: e.at,
        from: e.from,
        to: e.to,
        amount: e.amount,
        jobId: e.jobId,
        memo: e.memo,
      })),
    ).toEqual([
      {
        at: clock.now(),
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: payment.price,
        jobId: job.id,
        memo: "Secured Amount",
      },
      {
        at: clock.now(),
        from: "REQUESTER:r1",
        to: "FEE",
        amount: payment.fee,
        jobId: job.id,
        memo: "Service Fee",
      },
    ]);

    // 重复调用：Job 已不在 pendingPayment，什么都不做
    await marketplace.confirmJobPayment(job.id);
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("Organization 名下的 Job 确认支付：from 用 orgId（REQUESTER:<orgId>），记账照付款记录", async () => {
    const { marketplace, repo, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
      { price: 8_000, fee: 400 },
    );

    await marketplace.confirmJobPayment(job.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await marketplace.getLedger()).map((e) => [e.from, e.amount]),
    ).toEqual([
      [`REQUESTER:${org.id}`, 8_000],
      [`REQUESTER:${org.id}`, 400],
    ]);
  });

  it("settleJobPayment 记账抛错：Job 仍 pendingPayment、不在可抢列表、账本没有分录；重试后恰好两笔且不重复", async () => {
    const { marketplace, repo } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });

    repo.failNextLedgerAppend();
    await expect(marketplace.confirmJobPayment(job.id)).rejects.toThrow(
      /ledger append failed/,
    );
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    expect(await marketplace.getLedger()).toEqual([]);

    await marketplace.confirmJobPayment(job.id);
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(2);
    // 再来一次也不重复
    await marketplace.confirmJobPayment(job.id);
    expect(await marketplace.getLedger()).toHaveLength(2);
  });
});

describe("confirm / fail 的边界：数据异常与已结算的 Job 都是安全 no-op（#692）", () => {
  function awaitingPaymentJob(requesterId: string): NewJob {
    return {
      requesterId,
      title: "Paint a fence",
      description: { text: "Front fence.", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open" as const,
      publishedAt: NOW,
    };
  }

  it("pendingPayment 却没有付款记录：confirmJobPayment 抛错并记日志（只写 jobId），Job 不变、账本没有分录", async () => {
    const { marketplace, repo } = await setup();
    // saveJob 不写付款记录：造出「pendingPayment 但没有付款记录」的数据异常
    const job = await repo.saveJob({
      ...awaitingPaymentJob("r1"),
      status: "pendingPayment",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(marketplace.confirmJobPayment(job.id)).rejects.toThrow(
        /no payment record/,
      );
      expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
      expect(await marketplace.listOpenJobs()).toEqual([]);
      expect(await marketplace.getLedger()).toEqual([]);
      // 日志只写 jobId，不带其他数据
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        [`job ${job.id} awaiting payment has no payment record`],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("对 open 或 paymentFailed 的 Job 调用 confirm / fail 都是 no-op：状态、账本、通知都不动", async () => {
    const { marketplace, repo, notifier } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });
    await marketplace.confirmJobPayment(job.id);

    // open 的 Job：两个入口都不动
    await marketplace.failJobPayment(job.id);
    await marketplace.confirmJobPayment(job.id);
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(2);
    expect(notifier.items).toEqual([]);

    // paymentFailed 的 Job：同样不动
    const failed = await repo.saveJobAwaitingPayment(
      awaitingPaymentJob("r2"),
      { price: 5_000, fee: 250 },
    );
    await marketplace.failJobPayment(failed.id);
    const notificationsAfterFail = notifier.items.length;
    await marketplace.failJobPayment(failed.id);
    await marketplace.confirmJobPayment(failed.id);
    expect((await marketplace.getJob(failed.id))?.status).toBe("paymentFailed");
    expect(notifier.items).toHaveLength(notificationsAfterFail);
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("存量 open Job 没有付款记录（#517 之前的发布路径）：confirm 重放是 no-op，不抛错、不记日志（#692 审查）", async () => {
    const { marketplace, repo } = await setup();
    // saveJob 不写付款记录：模拟旧扣款路径发布、已经 open 的存量 Job
    const job = await repo.saveJob(awaitingPaymentJob("r1"));

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(marketplace.confirmJobPayment(job.id)).resolves.toBeUndefined();
      expect((await marketplace.getJob(job.id))?.status).toBe("open");
      expect(await marketplace.getLedger()).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("不存在的 Job：confirm / fail 都不抛错、什么都不做", async () => {
    const { marketplace } = await setup();
    await expect(marketplace.confirmJobPayment("job-missing")).resolves.toBeUndefined();
    await expect(marketplace.failJobPayment("job-missing")).resolves.toBeUndefined();
    expect(await marketplace.getLedger()).toEqual([]);
  });
});

/**
 * confirmTopUp（#1987，ADR 0018）：Price Change Top-up 到账生效的入口，
 * 供 webhook 按 metadata.topUpId 分派调用。Job 用 saveJobAwaitingPayment
 * + confirmJobPayment 造到已付款 open（首次付款两笔分录在账上），Top-up
 * 用 savePendingTopUp + setTopUpPaymentIntent 直接造（不经
 * changeJobPrice：它本票仍是加价立即生效）。
 */
describe("confirmTopUp：Price Change Top-up 到账（#1987）", () => {
  /** Top-up 的意图 id（setTopUpPaymentIntent 补写、事件带回的要一致）。 */
  const TOP_UP_INTENT = "pi_topup_1987";

  function repricedJob(requesterId: string): NewJob {
    return {
      requesterId,
      title: "Paint a fence",
      description: { text: "Front fence.", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open" as const,
      publishedAt: NOW,
    };
  }

  /**
   * 造一张已付款 open 的 Job（price 10_000，账上有首次付款的 Secured
   * Amount + Service Fee 两笔），返回 job 与当时的账本（供各用例断言
   * 「只多 Top-up 的分录」）。
   */
  async function seedPaidOpenJob() {
    const { marketplace, repo, clock, payments } = await setup();
    const job = await repo.saveJobAwaitingPayment(repricedJob("r1"), {
      price: 10_000,
      fee: 500,
    });
    await marketplace.confirmJobPayment(job.id);
    const openJob = await marketplace.getJob(job.id);
    assert(openJob !== undefined);
    assert(openJob.status === "open");
    return { marketplace, repo, clock, payments, job: openJob };
  }

  /**
   * 直接造一笔 pending 的 Price Change Top-up（newPrice 12_000 =
   * 旧价 10_000 + amount 2_000，fee 100）并补写 intent，返回 topUpId
   * 与要随事件带回的 intent id。传 payments 时先在网关里建这笔意图并
   * 标成已支付（退款用例：Fake 网关的退款要求意图已 succeeded），Top-up
   * 记网关返回的 intent id；不传时记常量 TOP_UP_INTENT（生效用例不碰
   * 网关）。
   */
  async function seedPendingTopUp(
    repo: InMemoryRepository,
    jobId: string,
    overrides?: {
      amount?: number;
      fee?: number;
      newPrice?: number;
      paymentFee?: number;
    },
    payments?: FakePaymentGateway,
  ): Promise<{ topUpId: string; paymentIntentId: string }> {
    const topUp = await repo.savePendingTopUp({
      jobId,
      kind: "price_change",
      newPrice: overrides?.newPrice ?? 12_000,
      amount: overrides?.amount ?? 2_000,
      fee: overrides?.fee ?? 100,
      ...(overrides?.paymentFee === undefined
        ? {}
        : { paymentFee: overrides.paymentFee }),
    });
    let paymentIntentId = TOP_UP_INTENT;
    if (payments !== undefined) {
      const intent = await payments.createTopUpPaymentIntent({
        jobId,
        topUpId: topUp.id,
        // 网关意图按三项合计建（收费接入后 Top-up 即如此，#2959）
        amount:
          (overrides?.amount ?? 2_000) +
          (overrides?.fee ?? 100) +
          (overrides?.paymentFee ?? 0),
      });
      await payments.succeed(intent.id);
      paymentIntentId = intent.id;
    }
    await repo.setTopUpPaymentIntent(topUp.id, paymentIntentId);
    return { topUpId: topUp.id, paymentIntentId };
  }

  /**
   * 退款用例的共用断言（#2066，ADR 0018「到账时已不能生效就退回」）：
   * 网关收到恰好一笔全额退款——这笔 Top-up 的 intent、金额
   * amount + fee、幂等键 topup-refund:<topUpId>、无分录（钱从没入账）；
   * Job 价格不变、账本分录逐条不变；Top-up 转 refunded，凭据取网关
   * 返回的 reference。
   */
  async function expectTopUpRefunded(options: {
    marketplace: Marketplace;
    repo: InMemoryRepository;
    payments: FakePaymentGateway;
    jobId: string;
    topUpId: string;
    paymentIntentId: string;
    refundedAmount: number;
    expectedPrice: number;
    ledgerBefore: Awaited<ReturnType<Marketplace["getLedger"]>>;
  }): Promise<void> {
    const {
      marketplace,
      repo,
      payments,
      jobId,
      topUpId,
      paymentIntentId,
      refundedAmount,
      expectedPrice,
      ledgerBefore,
    } = options;
    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(paymentIntentId);
    expect(refund.amount).toBe(refundedAmount);
    expect(refund.idempotencyKey).toBe(`topup-refund:${topUpId}`);
    expect(refund.ledgerEntryId).toBeNull();
    expect((await marketplace.getJob(jobId))?.price).toBe(expectedPrice);
    expect(ledgerRows(await marketplace.getLedger())).toEqual(
      ledgerRows(ledgerBefore),
    );
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe(refund.reference);
  }

  /** 账本分录收敛成可比对的字段（口径同上面 confirmJobPayment 的用例）。 */
  function ledgerRows(entries: Awaited<ReturnType<Marketplace["getLedger"]>>) {
    return entries.map((e) => ({
      at: e.at,
      from: e.from,
      to: e.to,
      amount: e.amount,
      jobId: e.jobId,
      memo: e.memo,
    }));
  }

  it("到账：Job 改成 newPrice、追加 Secured Amount 与 Service Fee 两笔（金额用 Top-up 记录上的 amount / fee）、Top-up 转 applied、重开 Priority Window", async () => {
    const { marketplace, repo, clock, job } = await seedPaidOpenJob();
    // 重开阶段以到账时刻重新起算：把时钟拨到首次付款之后再确认。
    clock.set(new Date("2026-12-08T09:00:00.000Z"));
    assert((await repo.getJobOpenPhase(job.id)) === undefined);
    const { topUpId } = await seedPendingTopUp(repo, job.id);

    await marketplace.confirmTopUp(topUpId, TOP_UP_INTENT);

    const current = await marketplace.getJob(job.id);
    expect(current?.status).toBe("open");
    expect(current?.price).toBe(12_000);
    const entries = await marketplace.getLedger();
    // 首次付款两笔在前，Top-up 追加两笔在后：金额直接用记录上的
    // amount / fee（2_000 / 100，不按费率重算），memo 口径同加价记账。
    expect(ledgerRows(entries)).toEqual([
      {
        at: NOW,
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: 10_000,
        jobId: job.id,
        memo: "Secured Amount",
      },
      {
        at: NOW,
        from: "REQUESTER:r1",
        to: "FEE",
        amount: 500,
        jobId: job.id,
        memo: "Service Fee",
      },
      {
        at: clock.now(),
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: 2_000,
        jobId: job.id,
        memo: "Secured Amount",
      },
      {
        at: clock.now(),
        from: "REQUESTER:r1",
        to: "FEE",
        amount: 100,
        jobId: job.id,
        memo: "Service Fee",
      },
    ]);
    const applied = await repo.getTopUp(topUpId);
    expect(applied?.status).toBe("applied");
    // 生效时间取注入时钟、与上面两笔分录的 at 相同（#2087 review）：退款
    // 派发按「effectiveAt <= 分录 at」筛来源，写宿主机时间的话两边不同源
    expect(applied?.updatedAt).toEqual(clock.now());
    const funding = (await repo.getJobFundingSources([job.id])).get(job.id);
    expect(
      funding?.filter((source) => source.kind === "top_up").map((source) => source.effectiveAt),
    ).toEqual([clock.now()]);
    // 重开 Priority Window（ADR 0018）：以到账时刻起算。空仓库没有
    // Favorite / Priority 候选，两段立即结束（都等于到账时刻）。
    expect(await repo.getJobOpenPhase(job.id)).toEqual({
      favoriteUntil: clock.now(),
      priorityUntil: clock.now(),
    });
  });

  it("fee 为 0 的 Top-up：只写 Secured Amount 一笔（为 0 的不写）", async () => {
    const { marketplace, repo, job } = await seedPaidOpenJob();
    const { topUpId } = await seedPendingTopUp(repo, job.id, { fee: 0 });

    await marketplace.confirmTopUp(topUpId, TOP_UP_INTENT);

    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(3);
    expect(entries.slice(2).map((e) => [e.to, e.amount, e.memo])).toEqual([
      [`SECURED:${job.id}`, 2_000, "Secured Amount"],
    ]);
  });

  it("同一事件重投：Top-up 已 applied 直接返回，账本不再追加，绝不调退款", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId } = await seedPendingTopUp(repo, job.id);
    await marketplace.confirmTopUp(topUpId, TOP_UP_INTENT);
    expect(payments.refunds).toHaveLength(0);
    // 已 applied 的重投是正常幂等，不是对不上：不打告警（#2068）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, TOP_UP_INTENT);
      expect(error.mock.calls).toEqual([]);
    } finally {
      error.mockRestore();
    }

    expect(payments.refunds).toHaveLength(0);
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });

  // 票面要求的顺序（#2068）：applied / refunded 的判断在 PI 核对之前，
  // 已生效的 Top-up 再收到别的 PI 的事件也静默返回、不告警、不退款。
  it("Top-up 已 applied、事件 PI 与记录不同：直接返回，不告警、不退款，什么都不写（#2068 代理验收）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId } = await seedPendingTopUp(repo, job.id);
    await marketplace.confirmTopUp(topUpId, TOP_UP_INTENT);
    const refundSpy = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, "pi_other");
      expect(error.mock.calls).toEqual([]);
    } finally {
      error.mockRestore();
    }

    expect(refundSpy).not.toHaveBeenCalled();
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("applied");
    expect(topUp?.paymentIntentId).toBe(TOP_UP_INTENT);
  });

  it("网关答已全额退款（幂等键过期后的重投）：按已退处理，Top-up 转 refunded、凭据记 already-refunded", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    payments.failNextRefund(new RefundAlreadyCompletedError());
    // 钱已经退了，不是「退款失败」：不打 topup-refund-error（#2067）。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, paymentIntentId);
      expect(errorSpy.mock.calls).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }

    // Fake 网关抛错的那次不记入 refunds：本次退款没被网关受理，但
    // 「已全额退款」意味着钱已经退了，照已退处理。
    expect(payments.refunds).toHaveLength(0);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(2);
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe("already-refunded");
  });

  it("同一事件重投、Top-up 已 refunded：直接返回，不再调退款", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect(payments.refunds).toHaveLength(1);
    // 数 refunds 量不出调用次数：Fake 网关同一幂等键直接返回第一次的
    // 结果、不再记一笔。要断言的是 refund 根本没被调。
    const refundSpy = vi.spyOn(payments, "refund");
    // 已 refunded 的重投也是正常幂等：不打告警（#2068 代理验收）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, paymentIntentId);
      expect(error.mock.calls).toEqual([]);
    } finally {
      error.mockRestore();
    }

    expect(refundSpy).not.toHaveBeenCalled();
    expect(payments.refunds).toHaveLength(1);
    expect((await repo.getTopUp(topUpId))?.status).toBe("refunded");
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it.each([
    ["Top-up 已 void", "void", new Error("gateway down"), "Error"],
    ["Job 已被 Grab", "pending", new Error("gateway down"), "Error"],
    ["Top-up 已 void、网关抛非 Error 的值", "void", "boom", "string"],
  ] as const)(
    "网关退款抛其他错误（%s）：打一行 topup-refund-error 后原样上抛，Top-up 状态保持、不记凭据，Job 价格与账本不变；下次重投退款成功转 refunded、不再多打告警",
    async (_case, expectedStatus, thrown, errorName) => {
      const { marketplace, repo, clock, payments, job } =
        await seedPaidOpenJob();
      const { topUpId, paymentIntentId } = await seedPendingTopUp(
        repo,
        job.id,
        undefined,
        payments,
      );
      if (expectedStatus === "void") {
        expect(await repo.voidTopUp(topUpId)).toBe(true);
      } else {
        assert((await repo.claimJob(job.id, "w1", clock.now())) !== undefined);
      }
      const ledgerBefore = await marketplace.getLedger();
      payments.failNextRefund(thrown as Error);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          marketplace.confirmTopUp(topUpId, paymentIntentId),
        ).rejects.toBe(thrown);

        // 整行精确相等：只有 jobId、topUpId、错误名，不写错误 message
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] topup-refund-error jobId=${job.id} topUpId=${topUpId} error=${errorName}`,
          ],
        ]);

        // 钱没退：不能转 refunded，留给下次重投再试。
        const afterFailure = await repo.getTopUp(topUpId);
        expect(afterFailure?.status).toBe(expectedStatus);
        expect(afterFailure?.refundReference).toBeUndefined();
        expect(payments.refunds).toHaveLength(0);
        expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
        expect(ledgerRows(await marketplace.getLedger())).toEqual(
          ledgerRows(ledgerBefore),
        );

        await marketplace.confirmTopUp(topUpId, paymentIntentId);

        // 重投退款成功：告警只打失败那一次，成功不再多打
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] topup-refund-error jobId=${job.id} topUpId=${topUpId} error=${errorName}`,
          ],
        ]);
        await expectTopUpRefunded({
          marketplace,
          repo,
          payments,
          jobId: job.id,
          topUpId,
          paymentIntentId,
          refundedAmount: 2_100,
          expectedPrice: 10_000,
          ledgerBefore,
        });
      } finally {
        error.mockRestore();
      }
    },
  );

  it("网关退款成功、markTopUpRefunded 落库抛错：不打 topup-refund-error、原样上抛；重投时幂等键回放同一笔退款、落库成功转 refunded", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    const ledgerBefore = await marketplace.getLedger();
    const markRefunded = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockRejectedValueOnce(new Error("db write failed"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        marketplace.confirmTopUp(topUpId, paymentIntentId),
      ).rejects.toThrow("db write failed");

      // 钱已经退了、只是状态没写成：不打「退款失败」的告警，也不重复退
      expect(error.mock.calls).toEqual([]);
      expect(payments.refunds).toHaveLength(1);
      expect((await repo.getTopUp(topUpId))?.status).toBe("void");

      markRefunded.mockRestore();
      await marketplace.confirmTopUp(topUpId, paymentIntentId);

      // 重投时网关按幂等键回放同一笔退款（refunds 不多一笔），落库成功
      await expectTopUpRefunded({
        marketplace,
        repo,
        payments,
        jobId: job.id,
        topUpId,
        paymentIntentId,
        refundedAmount: 2_100,
        expectedPrice: 10_000,
        ledgerBefore,
      });
      expect(payments.refunds).toHaveLength(1);
      expect(error.mock.calls).toEqual([]);
    } finally {
      markRefunded.mockRestore();
      error.mockRestore();
    }
  });

  it("paymentIntentId 与记录不一致：打一行 topup-intent-mismatch、不退款，什么都不写（Job、账本、Top-up 全不变）", async () => {
    const { marketplace, repo, job } = await seedPaidOpenJob();
    const { topUpId } = await seedPendingTopUp(repo, job.id);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, "pi_other");

      // 整行精确相等：只有 topUpId 与事件的 intentId，不带 Job、地址等
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=pi_other`,
        ],
      ]);
    } finally {
      error.mockRestore();
    }

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(2);
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("pending");
    expect(topUp?.paymentIntentId).toBe(TOP_UP_INTENT);
  });

  it.each([
    ["Top-up 已 void、事件 PI 与记录不一致", "void", true],
    ["Job 已被 Grab、事件 PI 与记录不一致", "pending", true],
    ["Top-up 已 void、记录上没有 PI", "void", false],
  ] as const)(
    "%s：绝不退款（PI 核对在退款判断之前）、打一行 topup-intent-mismatch，不抛错，Top-up、Job、账本全不变",
    async (_case, expectedStatus, withIntent) => {
      const { marketplace, repo, clock, payments, job } =
        await seedPaidOpenJob();
      let topUpId: string;
      if (withIntent) {
        ({ topUpId } = await seedPendingTopUp(
          repo,
          job.id,
          undefined,
          payments,
        ));
      } else {
        topUpId = (
          await repo.savePendingTopUp({
            jobId: job.id,
            kind: "price_change",
            newPrice: 12_000,
            amount: 2_000,
            fee: 100,
          })
        ).id;
      }
      if (expectedStatus === "void") {
        expect(await repo.voidTopUp(topUpId)).toBe(true);
      } else {
        assert((await repo.claimJob(job.id, "w1", clock.now())) !== undefined);
      }
      const before = await repo.getTopUp(topUpId);
      const jobBefore = await marketplace.getJob(job.id);
      const ledgerBefore = await marketplace.getLedger();
      const refundSpy = vi.spyOn(payments, "refund");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        await expect(
          marketplace.confirmTopUp(topUpId, "pi_other"),
        ).resolves.toBeUndefined();

        // 三种情况（含记录上没有 PI）都按对不上处理：告警恰好一行，
        // intentId 取事件的 PI（不是记录上的值）
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=pi_other`,
          ],
        ]);
      } finally {
        error.mockRestore();
      }

      expect(refundSpy).not.toHaveBeenCalled();
      const after = await repo.getTopUp(topUpId);
      expect(after).toEqual(before);
      expect(after?.status).toBe(expectedStatus);
      expect(await marketplace.getJob(job.id)).toEqual(jobBefore);
      expect(ledgerRows(await marketplace.getLedger())).toEqual(
        ledgerRows(ledgerBefore),
      );
    },
  );

  it("Top-up 不存在：打一行 topup-intent-mismatch、不抛错、什么都不写", async () => {
    const { marketplace, repo, job } = await seedPaidOpenJob();
    const { topUpId } = await seedPendingTopUp(repo, job.id);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        marketplace.confirmTopUp("topup-missing", TOP_UP_INTENT),
      ).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-intent-mismatch topUpId=topup-missing intentId=${TOP_UP_INTENT}`,
        ],
      ]);
    } finally {
      error.mockRestore();
    }

    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(2);
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
  });

  it("Job 已被 Grab（不是 open）：全额退回，Top-up 转 refunded，Job 价格与账本不变", async () => {
    const { marketplace, repo, clock, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    assert((await repo.claimJob(job.id, "w1", clock.now())) !== undefined);
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("Job 已取消（不是 open）：全额退回，Top-up 转 refunded，Job 价格与账本不变", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    await repo.updateJob({ ...job, status: "cancelled" });
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("Job 已过期（不是 open）：全额退回，Top-up 转 refunded，Job 价格与账本不变", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    await repo.updateJob({ ...job, status: "expired" });
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("价格对不上（补付期间降过价）：全额退回，Top-up 转 refunded（生效差额按旧价→newPrice 收，不能跳价，#2030）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    // 模拟补付期间 Requester 又把价降到 9_000（改价走 transition 的条件
    // 更新，本票的 changeJobPrice 语义不变）。
    await repo.transitionOpenJobWithEntries(
      { ...job, price: 9_000 },
      { status: "open", price: job.price },
      [],
    );
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 9_000,
      ledgerBefore,
    });
  });

  it("Top-up 已 void：全额退回，Top-up 转 refunded，Job 价格与账本不变（作废过的补付事后才到账，钱不能留在平台）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("Top-up 已 void、paymentFee > 0：全额退回三项合计（amount + fee + paymentFee），Top-up 转 refunded，Job 价格与账本不变（#2958）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    // Top-up 记录带支付手续费（收费接入后 Top-up 即如此，#2959）：退款
    // 金额要包含它，钱不能留在平台
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      { amount: 2_000, fee: 100, newPrice: 12_000, paymentFee: 54 },
      payments,
    );
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_154,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("applyTopUpPriceChange 并发返回 undefined（被 Grab / 取消 / 并发改价抢走）：Top-up 还是 pending 时全额退回", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    const ledgerBefore = await marketplace.getLedger();
    // 模拟条件更新没够着：Job 状态已被并发改掉（这里直接让方法返回
    // undefined），Top-up 仍是 pending——不是别的投递已生效。
    const apply = vi
      .spyOn(repo, "applyTopUpPriceChange")
      .mockResolvedValue(undefined);

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    apply.mockRestore();
    await expectTopUpRefunded({
      marketplace,
      repo,
      payments,
      jobId: job.id,
      topUpId,
      paymentIntentId,
      refundedAmount: 2_100,
      expectedPrice: 10_000,
      ledgerBefore,
    });
  });

  it("applyTopUpPriceChange 返回 undefined 但这笔已被别的投递生效：不退款，Top-up 保持 applied", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    // 模拟另一个投递赢下竞争：条件更新实际生效（价格、账本、Top-up
    // 都推进），本次调用仍拿到 undefined。
    const real = repo.applyTopUpPriceChange.bind(repo);
    const apply = vi
      .spyOn(repo, "applyTopUpPriceChange")
      .mockImplementation(async (...args) => {
        await real(...(args as Parameters<typeof real>));
        return undefined;
      });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    apply.mockRestore();
    expect(payments.refunds).toHaveLength(0);
    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });

  it("并发重投：本次读到 pending 后另一投递先生效、再读 Job 时价格已对不上——不退款，Top-up 保持 applied（#2066 代理验收）", async () => {
    const { marketplace, repo, payments, job } = await seedPaidOpenJob();
    const { topUpId, paymentIntentId } = await seedPendingTopUp(
      repo,
      job.id,
      undefined,
      payments,
    );
    // 本次投递 getTopUp 读到 pending 之后、getJob 之前，另一次投递跑完
    // 整个生效（Job 涨到 newPrice、Top-up 转 applied）；本次再读 Job
    // 时「当前价 + 差额 ≠ newPrice」。
    const realGetJob = repo.getJob.bind(repo);
    let raced = false;
    const getJob = vi.spyOn(repo, "getJob").mockImplementation(async (id) => {
      if (!raced) {
        raced = true;
        await marketplace.confirmTopUp(topUpId, paymentIntentId);
      }
      return realGetJob(id);
    });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    getJob.mockRestore();
    expect(raced).toBe(true);
    expect(payments.refunds).toHaveLength(0);
    expect((await marketplace.getJob(job.id))?.price).toBe(12_000);
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });
});

/**
 * Variation Top-up 的到账生效（#1989，ADR 0018）：到账时 Variation 仍
 * 待回应、没过 2 小时、Assignment 仍 checkedIn、Top-up 对应最新一条
 * Variation 才批准；条件不满足全额退回。本票不改 approveVariation，
 * pending 的 Variation Top-up 用 savePendingTopUp 直接造（不经提出
 * Variation 的待补付路径——那是下一张子票）。
 */
describe("confirmTopUp：Variation Top-up 到账（#1989）", () => {
  /** 提出的 Variation 追加金额（Worker 到手部分）。 */
  const VARIATION_AMOUNT = 1_500;
  // 追加的 Service Fee：plumbing（生效费率 5% + $0）只收比例部分
  // 1_500 × 5% = 75，固定额 $0.30 不计入（同 approveVariation）
  const VARIATION_FEE = 75;

  /** seedPendingVariationOn 的返回（withIntent=false 时 paymentIntentId 缺省）。 */
  interface SeedPendingVariationResult {
    marketplace: Marketplace;
    repo: InMemoryRepository;
    clock: FakeClock;
    payments: FakePaymentGateway;
    notifier: FakeNotifier;
    job: Job;
    assignment: Assignment;
    topUpId: string;
    paymentIntentId: string | undefined;
  }

  interface SeedPendingVariationOptions {
    categoryId?: string;
    amount?: number;
    fee?: number;
    /** 记进 pending Top-up 的支付手续费（#2965）：缺省 0。 */
    paymentFee?: number;
    variationIndex?: number;
    /** false 时跳过建 PI、标已支付、回写三步：Top-up 落库后没有 paymentIntentId。 */
    withIntent?: boolean;
    /** 覆盖通知渠道（如让 publish 失败）；setup 返回的仍是默认 FakeNotifier。 */
    notifier?: Notifier;
  }

  /**
   * 造「checkedIn + 最新一条 Variation 待回应 + 一笔已付款的 pending
   * Variation Top-up」：plumbing 发布并付款 → Grab（先补 plumber
   * Credential 过 #717 门槛）→ Check-in → 提一笔 Variation → 直接造
   * pending Top-up 并把网关意图标成已支付（退款要求意图已 succeeded）。
   */
  async function seedPendingVariationOn(
    options?: SeedPendingVariationOptions & { withIntent?: true },
  ): Promise<SeedPendingVariationResult & { paymentIntentId: string }>;
  async function seedPendingVariationOn(
    options: SeedPendingVariationOptions & { withIntent: false },
  ): Promise<SeedPendingVariationResult>;
  async function seedPendingVariationOn(
    options?: SeedPendingVariationOptions,
  ): Promise<SeedPendingVariationResult> {
    const { marketplace, repo, clock, payments, notifier } = await setup({
      instantPayment: false,
      notifier: options?.notifier,
    });
    const categoryId = options?.categoryId ?? "plumbing";
    await grantPlumberCredential(repo);
    const job = await marketplace.publishJob({
      ...publishInput("r1"),
      categoryId,
    });
    await marketplace.confirmJobPayment(job.id);
    const grabbed = await marketplace.grab("w1", job.id);
    // 签到时间规则（#1541，#1615 调夹具）：拨到开放时刻再签到。
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    const assignment = await marketplace.proposeVariation("w1", grabbed.id, {
      amount: options?.amount ?? VARIATION_AMOUNT,
      note: { text: "Stairs involved", lang: "en" },
    });
    const amount = options?.amount ?? VARIATION_AMOUNT;
    const fee = options?.fee ?? VARIATION_FEE;
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "variation",
      assignmentId: assignment.id,
      variationIndex: options?.variationIndex ?? 0,
      amount,
      fee,
      paymentFee: options?.paymentFee,
    });
    let paymentIntentId: string | undefined;
    if (options?.withIntent !== false) {
      const intent = await payments.createTopUpPaymentIntent({
        jobId: job.id,
        topUpId: topUp.id,
        // PI 实收三项合计（#2965，口径同 approveVariation 建的 PI）
        amount: amount + fee + (options?.paymentFee ?? 0),
      });
      await payments.succeed(intent.id);
      await repo.setTopUpPaymentIntent(topUp.id, intent.id);
      paymentIntentId = intent.id;
    }
    return {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      job,
      assignment,
      topUpId: topUp.id,
      paymentIntentId,
    };
  }

  /**
   * 退款用例的共用断言（ADR 0018「到账时已不能生效就全额退回」）：
   * 网关收到恰好一笔全额退款——这笔 Top-up 的 intent、金额
   * amount + fee、幂等键 topup-refund:<topUpId>、无分录（钱从没入账）；
   * Assignment 的 Variation 状态逐字不变、Job 价格不变、账本分录逐条
   * 不变、不发任何通知（造数阶段 rejectVariation 自己发的
   * variationResponded approved:false 不算，confirmTopUp 一条都不加）；
   * Top-up 转 refunded，凭据取网关返回的 reference。
   */
  async function expectVariationTopUpRefunded(options: {
    marketplace: Marketplace;
    repo: InMemoryRepository;
    payments: FakePaymentGateway;
    notifier: FakeNotifier;
    jobId: string;
    assignmentBefore: Assignment;
    topUpId: string;
    paymentIntentId: string;
    refundedAmount: number;
    ledgerBefore: Awaited<ReturnType<Marketplace["getLedger"]>>;
    notificationsBefore: number;
  }): Promise<void> {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      jobId,
      assignmentBefore,
      topUpId,
      paymentIntentId,
      refundedAmount,
      ledgerBefore,
      notificationsBefore,
    } = options;
    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(paymentIntentId);
    expect(refund.amount).toBe(refundedAmount);
    expect(refund.idempotencyKey).toBe(`topup-refund:${topUpId}`);
    expect(refund.ledgerEntryId).toBeNull();
    // Variation 状态不变（被拒的仍被拒、待回应的仍待回应）
    expect(await repo.getAssignment(assignmentBefore.id)).toEqual(
      assignmentBefore,
    );
    expect((await marketplace.getJob(jobId))?.price).toBe(10_000);
    expect(ledgerRows(await marketplace.getLedger())).toEqual(
      ledgerRows(ledgerBefore),
    );
    // 不发通知：confirmTopUp 一条都不加（也不发批准的 variationResponded）
    expect(notifier.items).toHaveLength(notificationsBefore);
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe(refund.reference);
  }

  /** 账本分录收敛成可比对的字段（口径同 Price Change describe 的用例）。 */
  function ledgerRows(entries: Awaited<ReturnType<Marketplace["getLedger"]>>) {
    return entries.map((e) => ({
      at: e.at,
      from: e.from,
      to: e.to,
      amount: e.amount,
      jobId: e.jobId,
      memo: e.memo,
    }));
  }

  it("到账记账按 Top-up 记录上的 amount / fee，不按费率重算（记录上的 fee 与当前费率结果不同）（#2223 代理验收补充）", async () => {
    // 记待补付那一刻定下的 fee（120）与按 plumbing 费率重算的 75 不同：
    // 分录必须取记录上的 120，改成按费率重算会写成 75
    const { marketplace, job, topUpId, paymentIntentId } =
      await seedPendingVariationOn({ fee: 120 });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    const added = (await marketplace.getLedger()).filter(
      (e) =>
        e.jobId === job.id &&
        (e.memo === "Variation" || e.memo === "Variation Service Fee"),
    );
    expect(added.map((e) => [e.memo, e.amount])).toEqual([
      ["Variation", VARIATION_AMOUNT],
      ["Variation Service Fee", 120],
    ]);
  });

  it("Top-up 带 paymentFee 到账：分录在 Variation Service Fee 之后多一笔 to PAYMENT_FEE、memo Variation Payment Fee，金额取记录上的 paymentFee、不按费率重算（#2965，ADR 0033 §6）", async () => {
    // 造数不按费率：记录上的 paymentFee 41 与按当前费率重算的 0 不同，
    // 分录必须取记录上的 41（口径同上面 fee 不重算的 #2223）
    const { marketplace, repo, clock, job, topUpId, paymentIntentId } =
      await seedPendingVariationOn({ paymentFee: 41 });
    clock.advance(90 * 1000);
    const now = clock.now();
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // 获批的三笔按顺序排在发布两笔之后：差额、Service Fee、Payment Fee
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(ledgerBefore.length + 3);
    expect(ledgerRows(entries.slice(-3))).toEqual([
      {
        at: now,
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: VARIATION_AMOUNT,
        jobId: job.id,
        memo: "Variation",
      },
      {
        at: now,
        from: "REQUESTER:r1",
        to: "FEE",
        amount: VARIATION_FEE,
        jobId: job.id,
        memo: "Variation Service Fee",
      },
      {
        at: now,
        from: "REQUESTER:r1",
        to: "PAYMENT_FEE",
        amount: 41,
        jobId: job.id,
        memo: "Variation Payment Fee",
      },
    ]);
    // 托管、Service Fee、支付手续费账户余额与账目一致
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(10_000 + VARIATION_AMOUNT);
    expect(after.get("FEE")).toBe(500 + VARIATION_FEE);
    expect(after.get("PAYMENT_FEE")).toBe(41);
    // Top-up 转 applied
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });

  it("支付手续费比例 0（默认夹具）：到账只有差额与 Service Fee 两笔，没有动 PAYMENT_FEE 的分录，其余分录与改动前完全相同（#2965）", async () => {
    const { marketplace, clock, job, topUpId, paymentIntentId } =
      await seedPendingVariationOn();
    clock.advance(90 * 1000);
    const now = clock.now();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // 发布两笔（默认夹具支付手续费 0、发布也不记 PAYMENT_FEE）+ 获批两笔
    const entries = await marketplace.getLedger();
    expect(ledgerRows(entries)).toEqual([
      {
        at: expect.any(Date),
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: 10_000,
        jobId: job.id,
        memo: "Secured Amount",
      },
      {
        at: expect.any(Date),
        from: "REQUESTER:r1",
        to: "FEE",
        amount: 500,
        jobId: job.id,
        memo: "Service Fee",
      },
      {
        at: now,
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: VARIATION_AMOUNT,
        jobId: job.id,
        memo: "Variation",
      },
      {
        at: now,
        from: "REQUESTER:r1",
        to: "FEE",
        amount: VARIATION_FEE,
        jobId: job.id,
        memo: "Variation Service Fee",
      },
    ]);
    expect(
      entries.filter((e) => e.from === "PAYMENT_FEE" || e.to === "PAYMENT_FEE"),
    ).toEqual([]);
  });

  it("到账：批准最新一条 Variation（respondedAt 用到账时刻）、写两笔分录、Top-up 转 applied、发一次批准通知；Assignment 仍 checkedIn、Job 价格不变、不再扣款", async () => {
    const {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 到账时刻：提出之后、2 小时窗口之内。
    clock.advance(90 * 1000);
    const now = clock.now();
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 提出 Variation 的流程本身不发 variationResponded（那只在回应时发）
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(0);

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // 最新一条 Variation 获批，respondedAt 写到账时刻；状态仍 checkedIn
    const after = await marketplace.getAssignment(assignment.id);
    assert(after !== undefined);
    expect(after.status).toBe("checkedIn");
    expect(after.variations).toEqual([
      {
        amount: VARIATION_AMOUNT,
        status: "approved",
        note: { text: "Stairs involved", lang: "en" },
        proposedAt: checkInOpensAt(job.timeWindow),
        respondedAt: now,
      },
    ]);
    // 分录逐字段：金额用 Top-up 记录上的 amount / fee，at 用同一次时钟
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(ledgerBefore.length + 2);
    expect(ledgerRows(entries.slice(-2))).toEqual([
      {
        at: now,
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: VARIATION_AMOUNT,
        jobId: job.id,
        memo: "Variation",
      },
      {
        at: now,
        from: "REQUESTER:r1",
        to: "FEE",
        amount: VARIATION_FEE,
        jobId: job.id,
        memo: "Variation Service Fee",
      },
    ]);
    // Top-up 转 applied，生效时间取注入时钟（退款派发按它当 effectiveAt）
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("applied");
    expect(topUp?.updatedAt).toEqual(now);
    // Job 价格不变：Variation 的差额在 Acceptance 计入 Worker 应付
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
    // 到账生效不再扣款（钱已在网关到账），发一次批准通知
    expect(notifier.items).toHaveLength(notificationsBefore + 1);
    const approvedNotice = notifier.items[notifier.items.length - 1];
    expect(approvedNotice?.userId).toBe("w1");
    expect(approvedNotice?.event).toEqual({
      kind: "variationResponded",
      jobId: job.id,
      assignmentId: assignment.id,
      approved: true,
    });
  });

  it("同一事件重投：Top-up 已 applied 直接返回，不重复记账、不重复通知，绝不调退款", async () => {
    const {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    clock.advance(90 * 1000);
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect(payments.refunds).toHaveLength(0);
    const notificationsAfterFirst = notifier.items.length;
    const respondedAfterFirst = notifier.items.filter(
      (n) => n.event.kind === "variationResponded",
    ).length;
    expect(respondedAfterFirst).toBe(1);
    // 已 applied 的重投是正常幂等，不是对不上：不打告警（#2068）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, paymentIntentId);
      expect(error.mock.calls).toEqual([]);
    } finally {
      error.mockRestore();
    }

    expect(payments.refunds).toHaveLength(0);
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect(notifier.items).toHaveLength(notificationsAfterFirst);
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(respondedAfterFirst);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });

  it("零费率 Category：FEE 为 0 不写分录，只写 Variation 一笔（FEE-009，与 Price Change「为 0 不写」统一）", async () => {
    const { marketplace, repo, clock, job, topUpId, paymentIntentId } =
      await seedPendingVariationOn({
        categoryId: ZERO_FEE_CATEGORY_ID,
        fee: 0,
      });
    clock.advance(90 * 1000);
    const now = clock.now();
    const ledgerBefore = await marketplace.getLedger();

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(ledgerBefore.length + 1);
    expect(ledgerRows(entries.slice(-1))).toEqual([
      {
        at: now,
        from: "REQUESTER:r1",
        to: `SECURED:${job.id}`,
        amount: VARIATION_AMOUNT,
        jobId: job.id,
        memo: "Variation",
      },
    ]);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });

  it("事件 PI 与记录不同：打同一个告警返回，不退款、什么都不写（#2068 口径同 Price Change）", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    const refundSpy = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, "pi_other");
      expect(error.mock.calls).toHaveLength(1);
    } finally {
      error.mockRestore();
    }

    expect(refundSpy).not.toHaveBeenCalled();
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    // Variation 状态不变
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual(assignment.variations);
  });

  it("事件 PI 一致但金额差 1 分：打同一个告警返回，不退款、不改状态、不记账（SYS-041）", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    const refundSpy = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // 事件金额比 Top-up 记录上的三项合计（amount + fee，paymentFee 0）
      // 少 1 分
      await marketplace.confirmTopUp(topUpId, paymentIntentId, {
        amount: VARIATION_AMOUNT + VARIATION_FEE - 1,
        currency: "nzd",
      });
      // 整行与 intent 不一致同一文案：只有 topUpId 与 intentId
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=${paymentIntentId}`,
        ],
      ]);
    } finally {
      error.mockRestore();
    }

    expect(refundSpy).not.toHaveBeenCalled();
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    // Variation 状态不变
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual(assignment.variations);
  });

  it("事件 PI 一致且金额币种一致：照常批准记账（SYS-041 正向对照，charged 传 webhook 形状）", async () => {
    const { marketplace, repo, clock, job, topUpId, paymentIntentId } =
      await seedPendingVariationOn();
    clock.advance(90 * 1000);
    const now = clock.now();

    await marketplace.confirmTopUp(topUpId, paymentIntentId, {
      amount: VARIATION_AMOUNT + VARIATION_FEE,
      currency: "nzd",
    });

    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
    const entries = await marketplace.getLedger();
    expect(entries.slice(-2).map((e) => [e.amount, e.memo])).toEqual([
      [VARIATION_AMOUNT, "Variation"],
      [VARIATION_FEE, "Variation Service Fee"],
    ]);
    expect(entries.slice(-1)[0]?.at).toEqual(now);
    // Variation 不改 Job 价格（ADR 0004：差额在 Acceptance 计入 Worker 应付）
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
  });

  it("Variation 已被拒：全额退回，Top-up 转 refunded，Variation 状态不变、账本不变、不发批准通知", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    await marketplace.rejectVariation("r1", assignment.id);
    const rejected = await marketplace.getAssignment(assignment.id);
    assert(rejected !== undefined);
    expect(rejected.variations[0]?.status).toBe("rejected");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: rejected,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("已过 2 小时窗口（推进还没跑也算）：全额退回，Variation 保持 pending 留给推进去拒", async () => {
    const {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 超过 VARIATION_RESPONSE_WINDOW_MS：autoRejectVariationDue 还没跑，
    // 到账也不能批准，Variation 留给推进去拒
    clock.advance(VARIATION_RESPONSE_WINDOW_MS + 60_000);
    const stale = await marketplace.getAssignment(assignment.id);
    assert(stale !== undefined);
    expect(stale.variations[0]?.status).toBe("pending");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: stale,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("Top-up 不是最新一条 Variation 的（旧笔被拒后新提了一笔）：全额退回，新笔保持 pending、不发批准通知", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 旧 Variation 被拒后新提一笔：旧笔的 Top-up 没被作废、webhook 晚到，
    // 不能拿旧钱批准新提的那条
    await marketplace.rejectVariation("r1", assignment.id);
    const latest = await marketplace.proposeVariation("w1", assignment.id, {
      amount: 800,
      note: { text: "One more step", lang: "en" },
    });
    assert(latest.variations.length === 2);
    expect(latest.variations[1]?.status).toBe("pending");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: latest,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("Assignment 不是 checkedIn（Variation 被拒后完工证据已提交）：全额退回，状态与账本不变、不发批准通知", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 提交完工要把 pending 的 Variation 先拒掉（#18 原 AC1）
    await marketplace.rejectVariation("r1", assignment.id);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture("after-photo-bytes-1"),
        withCapture("after-photo-bytes-2"),
      ],
      note: { text: "Done with the stairs.", lang: "en" },
    });
    const submitted = await marketplace.getAssignment(assignment.id);
    assert(submitted !== undefined);
    expect(submitted.status).toBe("evidenceSubmitted");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: submitted,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("Top-up 已 void：全额退回，Top-up 转 refunded，Variation 状态与账本不变；已 refunded 的重投不再退第二次", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    expect(await repo.voidTopUp(topUpId)).toBe(true);
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: before,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });

    // 已 refunded 的重投不再退第二次：开头已 refunded 直接 return
    // （jobs.ts:1021，根本走不到退款）
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect(payments.refunds).toHaveLength(1);
    expect((await repo.getTopUp(topUpId))?.status).toBe("refunded");
    expect(notifier.items).toHaveLength(notificationsBefore);
  });

  it("写账失败整体回滚：Top-up 仍是 pending、Variation 仍是 pending、账本不变、不退款不通知；可从原状态重做", async () => {
    const {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    clock.advance(90 * 1000);
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 账本写入抛错（fake 的 failNextLedgerAppend）：applyVariationTopUp
    // 的 Assignment、Top-up、账本一起回滚
    repo.failNextLedgerAppend();

    await expect(
      marketplace.confirmTopUp(topUpId, paymentIntentId),
    ).rejects.toThrow();

    expect(await marketplace.getAssignment(assignment.id)).toEqual(before);
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    expect(ledgerRows(await marketplace.getLedger())).toEqual(
      ledgerRows(ledgerBefore),
    );
    expect(payments.refunds).toHaveLength(0);
    expect(notifier.items).toHaveLength(notificationsBefore);

    // 回滚把原状态让了出来：重做一次成功
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("approved");
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore.length + 2);
    expect(notifier.items).toHaveLength(notificationsBefore + 1);
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(1);
  });

  it("applyVariationTopUp 并发返回 undefined（被拒绝 / 提交完工抢走）：Top-up 还是 pending 时全额退回", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 模拟条件更新没够着：Assignment 状态已被并发改掉（这里直接让方法
    // 返回 undefined），Top-up 仍是 pending——不是别的投递已生效。
    const apply = vi
      .spyOn(repo, "applyVariationTopUp")
      .mockResolvedValue(undefined);

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    apply.mockRestore();
    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: before,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("applyVariationTopUp 返回 undefined 但这笔已被别的投递生效：不退款，Top-up 保持 applied", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 模拟另一个投递赢下竞争：条件更新实际生效（批准、账本、Top-up 都
    // 推进），本次调用仍拿到 undefined。
    const real = repo.applyVariationTopUp.bind(repo);
    const apply = vi
      .spyOn(repo, "applyVariationTopUp")
      .mockImplementation(async (...args) => {
        await real(...(args as Parameters<typeof real>));
        return undefined;
      });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    apply.mockRestore();
    expect(payments.refunds).toHaveLength(0);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("approved");
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
    // 生效的只有别的那次投递；本次读到 applied 后幂等返回，不再补发通知
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(0);
  });

  it("并发重投：本次读到 pending 后另一投递先生效——不退款，只记一轮账、只发一次通知（#2066 口径）", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // 本次投递 getTopUp 读到 pending 之后、getAssignment 之前，另一次
    // 投递跑完整个生效（批准、记账、转 applied、发通知）；spy 的
    // getAssignment 读到的已是批准过的 Assignment，没有待回应
    // Variation，进退款分支，被 refundTopUp 重读（jobs.ts:970）看到
    // applied 挡下；不会调 applyVariationTopUp。
    const realGetAssignment = repo.getAssignment.bind(repo);
    let raced = false;
    const getAssignment = vi
      .spyOn(repo, "getAssignment")
      .mockImplementation(async (id) => {
        if (!raced) {
          raced = true;
          await marketplace.confirmTopUp(topUpId, paymentIntentId);
        }
        return realGetAssignment(id);
      });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    getAssignment.mockRestore();
    expect(raced).toBe(true);
    expect(payments.refunds).toHaveLength(0);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("approved");
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
    // 只发一次批准通知（赢下竞争的那次投递发的）
    const responded = notifier.items.filter(
      (n) => n.event.kind === "variationResponded",
    );
    expect(responded).toHaveLength(1);
    expect(responded[0]?.userId).toBe("w1");
    expect(responded[0]?.event).toEqual({
      kind: "variationResponded",
      jobId: assignment.jobId,
      assignmentId: assignment.id,
      approved: true,
    });
  });

  it("恰好满 2 小时（>= 边界）：到账已不能批准，全额退回，Variation 保持 pending 留给推进去拒", async () => {
    const {
      marketplace,
      repo,
      clock,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    // proposedAt 是 proposeVariation 当时的时钟：从 seed 结束直接推进
    // VARIATION_RESPONSE_WINDOW_MS 正好落在边界（isVariationExpired 用
    // >= 比较，恰好满 2 小时也算过期）
    clock.advance(VARIATION_RESPONSE_WINDOW_MS);
    const stale = await marketplace.getAssignment(assignment.id);
    assert(stale !== undefined);
    expect(stale.variations[0]?.status).toBe("pending");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: stale,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("Assignment 查不到：全额退回，状态与账本不变、不发批准通知", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 内存造不出「库里有 pending Top-up、Assignment 却查不到」：用 spy 造
    const getAssignment = vi
      .spyOn(repo, "getAssignment")
      .mockResolvedValueOnce(undefined);

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // expectVariationTopUpRefunded 内部也调 repo.getAssignment，先还原
    getAssignment.mockRestore();
    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: before,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("Assignment 不是 checkedIn 但最新一条 Variation 仍待回应（真实走不到的中间态）：也全额退回", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 内存造不出这个状态（提交完工前必须先拒掉 pending 的 Variation）：
    // 用 spy 造「evidenceSubmitted + Variation 仍 pending」。删掉
    // checkedIn 判断这条会变红——isVariationExpired 对非 checkedIn
    // 一律返回 false，窗口判断拦不住它。
    const notCheckedIn: Assignment = {
      ...assignment,
      status: "evidenceSubmitted",
    };
    const getAssignment = vi
      .spyOn(repo, "getAssignment")
      .mockResolvedValueOnce(notCheckedIn);

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // expectVariationTopUpRefunded 内部也调 repo.getAssignment，先还原；
    // 库里的 Assignment 仍是 checkedIn + pending，状态逐字不变
    getAssignment.mockRestore();
    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: before,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("记录上没有 paymentIntentId：只打一行 topup-intent-mismatch 返回，不退款、Top-up 仍 pending（#2068 口径）", async () => {
    const { marketplace, repo, payments, notifier, assignment, topUpId } =
      await seedPendingVariationOn({ withIntent: false });
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    const refundSpy = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, "pi_late");
      // 整行精确相等：只有 topUpId 与事件的 intentId，不带别的字段
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=pi_late`,
        ],
      ]);
    } finally {
      error.mockRestore();
    }

    expect(refundSpy).not.toHaveBeenCalled();
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(notifier.items).toHaveLength(notificationsBefore);
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    // Variation 状态不变
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations,
    ).toEqual(assignment.variations);
  });

  it("applyVariationTopUp 返回 undefined 且重读是 void（这笔已被作废）：全额退回", async () => {
    const {
      marketplace,
      repo,
      payments,
      notifier,
      job,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn();
    const before = await marketplace.getAssignment(assignment.id);
    assert(before !== undefined);
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;
    // 条件更新没够着、这笔又已被作废（Variation 被拒时的 void 抢先）：
    // 重读不是 applied，钱要退回（内存仓库允许 void → refunded，#2038）
    const apply = vi
      .spyOn(repo, "applyVariationTopUp")
      .mockImplementation(async (id) => {
        await repo.voidTopUp(id);
        return undefined;
      });

    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    apply.mockRestore();
    await expectVariationTopUpRefunded({
      marketplace,
      repo,
      payments,
      notifier,
      jobId: job.id,
      assignmentBefore: before,
      topUpId,
      paymentIntentId,
      refundedAmount: VARIATION_AMOUNT + VARIATION_FEE,
      ledgerBefore,
      notificationsBefore,
    });
  });

  it("批准通知写入失败：生效不受影响——Top-up applied、Variation approved、账本照记、不退款，只打一行日志", async () => {
    const {
      marketplace,
      repo,
      payments,
      assignment,
      topUpId,
      paymentIntentId,
    } = await seedPendingVariationOn({ notifier: new PublishFailsNotifier() });
    // 造数阶段的 checkIn / proposeVariation 通知也会失败并打日志，所以
    // console spy 只包住 confirmTopUp 这一句
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await marketplace.confirmTopUp(topUpId, paymentIntentId);
      // 整行精确相等（acceptance.ts 的兜底日志，只带错误名不带 message）
      expect(error.mock.calls).toEqual([
        [`notification variationResponded ${assignment.id}: Error`],
      ]);
    } finally {
      error.mockRestore();
    }

    expect(payments.refunds).toHaveLength(0);
    expect(
      (await marketplace.getAssignment(assignment.id))?.variations[0]?.status,
    ).toBe("approved");
    expect(await marketplace.getLedger()).toHaveLength(4);
    expect((await repo.getTopUp(topUpId))?.status).toBe("applied");
  });
});

describe("confirm / fail 核对 paymentIntentId，乱序时 paymentFailed 转回 open（#859，#519 决定 A）", () => {
  function awaitingPaymentJob(requesterId: string): NewJob {
    return {
      requesterId,
      title: "Move a piano",
      description: { text: "Piano downstairs.", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      // 故意传 open：saveJobAwaitingPayment 不看传入的 status
      status: "open" as const,
      publishedAt: NOW,
    };
  }

  it("传一致 intent 的 confirmJobPayment：pendingPayment 转 open、按付款记录记两笔账；正常确认不发通知", async () => {
    const { marketplace, repo, notifier } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 12_345,
      fee: 617,
    });
    await repo.setJobPaymentIntent(job.id, "pi_859_confirm");

    await marketplace.confirmJobPayment(job.id, "pi_859_confirm");

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
    // 金额只取付款记录的 price / fee
    expect(
      (await marketplace.getLedger()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      [`REQUESTER:r1`, `SECURED:${job.id}`, 12_345, "Secured Amount"],
      [`REQUESTER:r1`, "FEE", 617, "Service Fee"],
    ]);
    // jobPaymentSucceeded 只在乱序恢复成功时补发，正常确认不发
    expect(notifier.items).toEqual([]);
  });

  it("intent 不一致：confirm / fail 都发一行 payment-intent-mismatch 运营告警（#1034）；付款记录没有 intent、又没带金额币种：发一行 payment-fallback-mismatch（#1126）——状态、账本、通知都不变", async () => {
    const { marketplace, repo, notifier } = await setup();
    const mismatch = await repo.saveJobAwaitingPayment(
      awaitingPaymentJob("r1"),
      { price: 10_000, fee: 500 },
    );
    await repo.setJobPaymentIntent(mismatch.id, "pi_859_mine");

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // confirm 带别人的 intent：不推进、不抛错
      await marketplace.confirmJobPayment(mismatch.id, "pi_859_other");
      expect((await marketplace.getJob(mismatch.id))?.status).toBe(
        "pendingPayment",
      );
      // fail 同样忽略
      await marketplace.failJobPayment(mismatch.id, "pi_859_other");
      expect((await marketplace.getJob(mismatch.id))?.status).toBe(
        "pendingPayment",
      );
      // #1034：整行精确相等，callback 区分 succeeded（要人工对账退款）
      // 与 failed（钱没扣）
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] payment-intent-mismatch jobId=${mismatch.id} intentId=pi_859_other callback=succeeded`,
        ],
        [
          `[ops-alert] payment-intent-mismatch jobId=${mismatch.id} intentId=pi_859_other callback=failed`,
        ],
      ]);

      // 付款记录没有 intent（setJobPaymentIntent 还没写）、也没带金额
      // 币种：进不了兜底关联（#1126），发 payment-fallback-mismatch——
      // 整行写 jobId、intentId 与 callback（运营凭此判断是否退款）。同样不推进。
      const noIntent = await repo.saveJobAwaitingPayment(
        awaitingPaymentJob("r2"),
        { price: 10_000, fee: 500 },
      );
      await marketplace.confirmJobPayment(noIntent.id, "pi_859_any");
      expect((await marketplace.getJob(noIntent.id))?.status).toBe(
        "pendingPayment",
      );
      await marketplace.failJobPayment(noIntent.id, "pi_859_any");
      expect((await marketplace.getJob(noIntent.id))?.status).toBe(
        "pendingPayment",
      );
      expect(error.mock.calls[2]).toEqual([
        `[ops-alert] payment-fallback-mismatch jobId=${noIntent.id} intentId=pi_859_any callback=succeeded`,
      ]);
      expect(error.mock.calls[3]).toEqual([
        `[ops-alert] payment-fallback-mismatch jobId=${noIntent.id} intentId=pi_859_any callback=failed`,
      ]);
      // 记录上仍然没有 intent：不符时不补写
      expect((await repo.getJobPayment(noIntent.id))?.paymentIntentId).toBeUndefined();

      // 告警行只有 jobId、intentId、callback 三个字段（AC3）：requesterId
      // 不出现；去掉 jobId / intentId 两个值后的骨架没有任何数字，金额
      //（纯数字串）混不进去。
      for (const [line] of error.mock.calls) {
        expect(line).not.toContain("\n");
        expect(line).not.toContain("r1");
        expect(line).not.toContain("r2");
        expect(
          line.replaceAll(/jobId=[^ ]+/g, "").replaceAll(/intentId=[^ ]+/g, ""),
        ).not.toMatch(/\d/);
      }
    } finally {
      error.mockRestore();
    }
    expect(await marketplace.getLedger()).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  // #1126（#523 决定 1 (c)）：付款记录没有 intent（离线扣款时 intent id
  // 存库失败，Job 留在 pendingPayment）时，webhook 按 metadata.jobId 找到
  // 本单，再核对状态、金额、币种；都对上才补写 intent、按原流程推进。
  describe("付款记录没有 intent：按事件金额币种兜底关联（#1126）", () => {
    /**
     * price 10_000、fee 500（应付 10_500）的待付款 Job，付款记录不带
     * intent。customer：发布那一刻用的 Organization 付款方式（ADR 0010，
     * 离线扣款才有），缺省不带。
     */
    async function jobWithoutIntent(
      repo: InMemoryRepository,
      requesterId = "r1",
      customer?: SavedPaymentMethod,
      // 支付手续费（#2958）：三项合计的核对口径用 paymentFee > 0 的记录造。
      paymentFee?: number,
    ): Promise<string> {
      const job = await repo.saveJobAwaitingPayment(
        awaitingPaymentJob(requesterId),
        {
          price: 10_000,
          fee: 500,
          ...(paymentFee === undefined ? {} : { paymentFee }),
          ...(customer === undefined ? {} : { customer }),
        },
      );
      expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBeUndefined();
      return job.id;
    }

    /** 事件带回的金额币种：与上面那张 Job 的 price + fee 一致。 */
    const CHARGED = { amount: 10_500, currency: "nzd" };

    /**
     * 事件带回的金额币种：与 paymentFee 370 的付款记录三项合计一致
     * （10_000 + 500 + 370，#2958）。
     */
    const CHARGED_WITH_PAYMENT_FEE = { amount: 10_870, currency: "nzd" };

    /** 付款记录上的 Organization 付款方式（#1400：离线扣款的记录才带）。 */
    const SAVED_CUSTOMER: SavedPaymentMethod = {
      customerId: "cus_1400",
      paymentMethodId: "pm_1400",
    };

    function ledgerRows(marketplace: Marketplace) {
      return marketplace.getLedger().then((entries) =>
        entries.map((e) => [e.from, e.to, e.amount, e.memo]),
      );
    }

    it("confirm 带上与付款记录一致的金额币种：先补写 intent，再转 open、按付款记录记两笔账；正常确认不发通知", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo);
      const setIntent = vi.spyOn(repo, "setJobPaymentIntent");
      const settle = vi.spyOn(repo, "settleJobPayment");
      try {
        await marketplace.confirmJobPayment(jobId, "pi_1126", CHARGED);

        expect(setIntent).toHaveBeenCalledTimes(1);
        expect(setIntent).toHaveBeenCalledWith(jobId, "pi_1126");
        // 「先补写 intent，再按原流程推进」：结算发生在补写之后
        expect(settle).toHaveBeenCalledTimes(1);
        expect(setIntent.mock.invocationCallOrder[0]).toBeLessThan(
          settle.mock.invocationCallOrder[0]!,
        );
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(
          "pi_1126",
        );
        expect((await repo.getJobPayment(jobId))?.status).toBe("succeeded");
        expect((await marketplace.getJob(jobId))?.status).toBe("open");
        // 金额仍只取付款记录的 price / fee，不取事件带回的金额
        expect(await ledgerRows(marketplace)).toEqual([
          ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
          ["REQUESTER:r1", "FEE", 500, "Service Fee"],
        ]);
        expect(notifier.items).toEqual([]);
      } finally {
        setIntent.mockRestore();
        settle.mockRestore();
      }
    });

    it("fail 带上与付款记录一致的金额币种：先补写 intent，再转 paymentFailed、不记账、发一条 jobPaymentFailed 通知", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo);
      const setIntent = vi.spyOn(repo, "setJobPaymentIntent");
      const settle = vi.spyOn(repo, "settleJobPayment");
      try {
        await marketplace.failJobPayment(jobId, "pi_1126", undefined, CHARGED);

        expect(setIntent).toHaveBeenCalledTimes(1);
        expect(setIntent).toHaveBeenCalledWith(jobId, "pi_1126");
        expect(settle).toHaveBeenCalledTimes(1);
        expect(setIntent.mock.invocationCallOrder[0]).toBeLessThan(
          settle.mock.invocationCallOrder[0]!,
        );
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(
          "pi_1126",
        );
        expect((await repo.getJobPayment(jobId))?.status).toBe("failed");
        expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(
          notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
        ).toEqual([
          { userId: "r1", event: { kind: "jobPaymentFailed", jobId } },
        ]);
      } finally {
        setIntent.mockRestore();
        settle.mockRestore();
      }
    });

    it.each([
      { label: "金额比价格 + Service Fee 少 1 分", jobStatus: "pendingPayment", charged: { amount: 10_499, currency: "nzd" } },
      { label: "金额比价格 + Service Fee 多 1 分", jobStatus: "pendingPayment", charged: { amount: 10_501, currency: "nzd" } },
      { label: "金额只等于 Job 价格、没算 Service Fee", jobStatus: "pendingPayment", charged: { amount: 10_000, currency: "nzd" } },
      { label: "金额只等于 Service Fee", jobStatus: "pendingPayment", charged: { amount: 500, currency: "nzd" } },
      { label: "金额是 0", jobStatus: "pendingPayment", charged: { amount: 0, currency: "nzd" } },
      { label: "币种不是 nzd", jobStatus: "pendingPayment", charged: { amount: 10_500, currency: "aud" } },
      { label: "币种是大写 NZD", jobStatus: "pendingPayment", charged: { amount: 10_500, currency: "NZD" } },
      { label: "没带金额", jobStatus: "pendingPayment", charged: { currency: "nzd" } },
      { label: "没带币种", jobStatus: "pendingPayment", charged: { amount: 10_500 } },
      { label: "传了空对象", jobStatus: "pendingPayment", charged: {} },
      { label: "没传 charged", jobStatus: "pendingPayment", charged: undefined },
      { label: "Job 已是 open", jobStatus: "open", charged: { amount: 10_500, currency: "nzd" } },
      // 原因不是 gateway_error 的 paymentFailed（如在线建 intent 时网关
      // 抛错）：#1126 拆 2/2 的自动退款只认 gateway_error，这里照旧只告警
      { label: "Job 已是 paymentFailed、原因不是 gateway_error", jobStatus: "paymentFailed", charged: { amount: 10_500, currency: "nzd" } },
    ])(
      "$label：confirm / fail 都不推进、各发一行 payment-fallback-mismatch（jobId、intentId、callback），不补写 intent、不退款，账本、通知不变",
      async ({ jobStatus, charged }) => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobWithoutIntent(repo);
        if (jobStatus !== "pendingPayment") {
          // 绕过命令层直接改状态：造出「记录没有 intent、Job 已不在
          // pendingPayment」的数据形状
          await repo.settleJobPayment(
            jobId,
            jobStatus === "open" ? "succeeded" : "failed",
            [],
          );
        }

        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, "pi_1126", charged);
          expect((await marketplace.getJob(jobId))?.status).toBe(jobStatus);
          await marketplace.failJobPayment(jobId, "pi_1126", undefined, charged);
          expect((await marketplace.getJob(jobId))?.status).toBe(jobStatus);
          // 整行精确相等：jobId、intentId 与 callback（succeeded 表示钱已扣、
          // 运营要退款；failed 不用），不写金额、币种
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1126 callback=succeeded`,
            ],
            [
              `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1126 callback=failed`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
        // 只告警、不退款（#1126 拆 2/2）：网关一笔 refund 都没收到
        expect(payments.refunds).toEqual([]);
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(notifier.items).toEqual([]);
      },
    );

    // 兜底核对按三项合计（#2958）：付款记录带支付手续费时，金额要等于
    // price + fee + paymentFee 才放行；只等于 price + fee 的按不一致处理。
    it("confirm 带上与付款记录三项合计一致的金额（含支付手续费）：先补写 intent，再转 open、按付款记录记三笔账（#2958、#2959）", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo, "r1", undefined, 370);
      const setIntent = vi.spyOn(repo, "setJobPaymentIntent");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(
          jobId,
          "pi_2958",
          CHARGED_WITH_PAYMENT_FEE,
        );

        expect(setIntent).toHaveBeenCalledTimes(1);
        expect(setIntent).toHaveBeenCalledWith(jobId, "pi_2958");
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(
          "pi_2958",
        );
        expect((await repo.getJobPayment(jobId))?.status).toBe("succeeded");
        expect((await marketplace.getJob(jobId))?.status).toBe("open");
        // 金额只取付款记录的 price / fee / paymentFee 记三笔：支付手续费
        // 科目随 #2959 落地，paymentFee 370 > 0 在 Service Fee 之后单独
        // 记一笔 PAYMENT_FEE
        expect(await ledgerRows(marketplace)).toEqual([
          ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
          ["REQUESTER:r1", "FEE", 500, "Service Fee"],
          ["REQUESTER:r1", "PAYMENT_FEE", 370, "Payment Fee"],
        ]);
        expect(notifier.items).toEqual([]);
        expect(error.mock.calls).toEqual([]);
      } finally {
        setIntent.mockRestore();
        error.mockRestore();
      }
    });

    it("confirm 只带 price + fee 的金额（少算支付手续费）：payment-fallback-mismatch，不推进、不补写 intent（#2958）", async () => {
      const { marketplace, repo, payments } = await setup();
      const jobId = await jobWithoutIntent(repo, "r1", undefined, 370);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(jobId, "pi_2958", CHARGED);

        expect((await marketplace.getJob(jobId))?.status).toBe(
          "pendingPayment",
        );
        expect(
          (await repo.getJobPayment(jobId))?.paymentIntentId,
        ).toBeUndefined();
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_2958 callback=succeeded`,
          ],
        ]);
        expect(payments.refunds).toEqual([]);
      } finally {
        error.mockRestore();
      }
    });

    it("fail 带上与付款记录三项合计一致的金额（含支付手续费）：先补写 intent，再转 paymentFailed、不记账（#2958）", async () => {
      const { marketplace, repo } = await setup();
      const jobId = await jobWithoutIntent(repo, "r1", undefined, 370);
      const setIntent = vi.spyOn(repo, "setJobPaymentIntent");
      const settle = vi.spyOn(repo, "settleJobPayment");
      try {
        await marketplace.failJobPayment(
          jobId,
          "pi_2958",
          undefined,
          CHARGED_WITH_PAYMENT_FEE,
        );

        expect(setIntent).toHaveBeenCalledWith(jobId, "pi_2958");
        expect(settle).toHaveBeenCalledTimes(1);
        expect((await repo.getJobPayment(jobId))?.status).toBe("failed");
        expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
        expect(await ledgerRows(marketplace)).toEqual([]);
      } finally {
        setIntent.mockRestore();
        settle.mockRestore();
      }
    });

    // #1342：自动退款只认 gateway_error（#1126 拆 2/2），其他原因的
    // paymentFailed + 记录没有 intent（在线发布建 intent 时网关抛错，
    // 原因为空）收不到 succeeded，现实中钱扣不成；真收到就只告警、人工
    // 对账。补上 card_declined / requires_action 两种原因与重投：customer
    // 两边一致，删掉 gateway_error 的条件这条就会变红。
    it.each([
      { label: "原因没有记", reason: undefined },
      { label: "原因是 card_declined", reason: "card_declined" },
      { label: "原因是 requires_action", reason: "requires_action" },
    ])(
      "Job 已是 paymentFailed、$label、记录没有 intent：succeeded 到达只告警、不退款、不补写 intent、不恢复，重投也不变",
      async ({ reason }) => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobWithoutIntent(repo, "r1", SAVED_CUSTOMER);
        await repo.settleJobPayment(jobId, "failed", [], reason);
        // 网关上那条意图其实已扣款成功：钱扣成了才会走到这里
        payments.paymentIntents.push({
          id: "pi_1342",
          jobId,
          amount: 10_500,
          status: "succeeded",
          clientSecret: null,
        });
        const charged = { ...CHARGED, customer: "cus_1400" };

        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          for (let i = 0; i < 2; i++) {
            await marketplace.confirmJobPayment(jobId, "pi_1342", charged);
            // 不恢复成可抢；付款记录原样，intent 也不补写——补写了重投
            // 就会落到乱序恢复把 Job 转回 open（#859）
            expect((await marketplace.getJob(jobId))?.status).toBe(
              "paymentFailed",
            );
            const payment = await repo.getJobPayment(jobId);
            assert(payment !== undefined);
            expect(payment.status).toBe("failed");
            expect(payment.failureReason).toBe(reason);
            expect(payment.paymentIntentId).toBeUndefined();
          }
          // 整行精确相等：重投不重复退款，但每次都各告警一行，只有
          // jobId、intentId、callback，不写金额、币种
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1342 callback=succeeded`,
            ],
            [
              `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1342 callback=succeeded`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
        // 只告警、人工对账（#1342）：网关一笔 refund 都没收到；钱没入账，
        // 不记分录；也不给任何人发通知
        expect(payments.refunds).toEqual([]);
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(notifier.items).toEqual([]);
      },
    );

    // #1400（#1340 验收后续）：兜底关联时再核对 Stripe Customer。严格
    // 相等，两边都缺失才算一致（在线付款的记录与 intent 都不带 Customer）。
    describe("兜底关联时核对 Stripe Customer（#1400）", () => {
      it.each([
        { label: "事件带 Stripe Customer、付款记录没有", record: undefined, event: "cus_1400" },
        { label: "付款记录带 Stripe Customer、事件没有", record: SAVED_CUSTOMER, event: undefined },
        { label: "两边的 Stripe Customer 不同", record: SAVED_CUSTOMER, event: "cus_other" },
        // 原样比较、不归一化：大小写或首尾空白不同就是不同
        { label: "事件的 Stripe Customer 只是大小写不同", record: SAVED_CUSTOMER, event: "CUS_1400" },
        { label: "事件的 Stripe Customer 带首尾空白", record: SAVED_CUSTOMER, event: " cus_1400 " },
      ])(
        "$label：confirm / fail 都不推进、各发一行 payment-fallback-mismatch（jobId、intentId、callback），不补写 intent、不退款，账本、通知不变",
        async ({ record, event }) => {
          const { marketplace, repo, notifier, payments } = await setup();
          const jobId = await jobWithoutIntent(repo, "r1", record);
          const charged = { ...CHARGED, ...(event === undefined ? {} : { customer: event }) };

          const error = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await marketplace.confirmJobPayment(jobId, "pi_1400", charged);
            expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
            await marketplace.failJobPayment(jobId, "pi_1400", undefined, charged);
            expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
            // 整行精确相等：jobId、intentId 与 callback，不写两边的 Customer 值
            expect(error.mock.calls).toEqual([
              [
                `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1400 callback=succeeded`,
              ],
              [
                `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1400 callback=failed`,
              ],
            ]);
          } finally {
            error.mockRestore();
          }
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
          expect(payments.refunds).toEqual([]);
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
        },
      );

      it.each([
        { label: "两边都是同一个 Stripe Customer", charged: { ...CHARGED, customer: "cus_1400" }, withCustomer: SAVED_CUSTOMER },
        { label: "两边都不带 Stripe Customer", charged: CHARGED, withCustomer: undefined },
      ])(
        "$label：行为不变——confirm 照旧补写 intent、转 open、按付款记录记两笔账，不打告警",
        async ({ charged, withCustomer }) => {
          const { marketplace, repo, notifier } = await setup();
          const jobId = await jobWithoutIntent(repo, "r1", withCustomer);
          const error = vi.spyOn(console, "error").mockImplementation(() => {});

          await marketplace.confirmJobPayment(jobId, "pi_1400", charged);

          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_1400");
          expect((await repo.getJobPayment(jobId))?.status).toBe("succeeded");
          expect((await marketplace.getJob(jobId))?.status).toBe("open");
          expect(await ledgerRows(marketplace)).toEqual([
            ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
            ["REQUESTER:r1", "FEE", 500, "Service Fee"],
          ]);
          expect(notifier.items).toEqual([]);
          expect(error.mock.calls).toEqual([]);
        },
      );

      it("两边的 Stripe Customer 一致：fail 照旧补写 intent、转 paymentFailed、不记账、发一条 jobPaymentFailed 通知，不打告警", async () => {
        const { marketplace, repo, notifier } = await setup();
        const jobId = await jobWithoutIntent(repo, "r1", SAVED_CUSTOMER);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        await marketplace.failJobPayment(jobId, "pi_1400", undefined, {
          ...CHARGED,
          customer: "cus_1400",
        });

        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_1400");
        expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(notifier.items.map((n) => n.event)).toEqual([
          { kind: "jobPaymentFailed", jobId },
        ]);
        expect(error.mock.calls).toEqual([]);
      });

      // 核对只加在兜底路径上：付款记录已有同一个 intent（如退款抛错后的
      // 重投）时不再看 Customer。这时拦下来会落到乱序恢复，把已扣款的
      // Job 转回 open 并记账。
      it("付款记录已有同一个 intent 时不核对 Stripe Customer：乱序恢复照旧（failed 先到、succeeded 后到，Job 转回 open）", async () => {
        const { marketplace, repo, notifier } = await setup();
        const jobId = await jobWithoutIntent(repo, "r1", SAVED_CUSTOMER);
        await repo.setJobPaymentIntent(jobId, "pi_1400");
        await marketplace.failJobPayment(jobId, "pi_1400");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        await marketplace.confirmJobPayment(jobId, "pi_1400", {
          ...CHARGED,
          customer: "cus_other",
        });

        expect((await marketplace.getJob(jobId))?.status).toBe("open");
        expect(await ledgerRows(marketplace)).toEqual([
          ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
          ["REQUESTER:r1", "FEE", 500, "Service Fee"],
        ]);
        // 乱序恢复给 Requester 补发 jobPaymentSucceeded（#858），没有别的
        expect(notifier.items.map((n) => n.event)).toEqual([
          { kind: "jobPaymentFailed", jobId },
          { kind: "jobPaymentSucceeded", jobId },
        ]);
        expect(error.mock.calls).toEqual([]);
      });
    });

    // 失败后到账（#1126 拆 2/2，#523 决定 1 (c) 与决定 5）：离线扣款时
    // 网关抛错（如超时），Job 已记成 paymentFailed、原因 gateway_error，
    // 付款记录没有 intent；钱实际扣成了，succeeded 事件按 metadata.jobId
    // 兜底找到本单。这时自动全额退款，Job 不恢复成可抢。
    describe("Job 已是 paymentFailed、原因 gateway_error：succeeded 兜底到达后自动全额退款（#1126 拆 2/2）", () => {
      const INTENT = "pi_1341";

      /**
       * 造出「离线扣款时网关抛错、钱实际扣成了」的形状：Job 已是
       * paymentFailed、原因 gateway_error、付款记录没有 intent，网关上
       * 那条意图其实已扣款成功（10_500）。返回 jobId。
       */
      async function jobFailedAfterGatewayError(
        repo: InMemoryRepository,
        payments: FakePaymentGateway,
        customer?: SavedPaymentMethod,
        // 支付手续费（#2958）：三项合计的核对与退款口径用 paymentFee > 0
        // 的记录造，网关上的意图也按三项合计建（收费接入后的形状）。
        paymentFee?: number,
      ): Promise<string> {
        const jobId = await jobWithoutIntent(repo, "r1", customer, paymentFee);
        await repo.settleJobPayment(jobId, "failed", [], "gateway_error");
        payments.paymentIntents.push({
          id: INTENT,
          jobId,
          amount: paymentFee === undefined ? 10_500 : 10_870,
          status: "succeeded",
          clientSecret: null,
        });
        return jobId;
      }

      it("自动全额退款：先补写 intent、再退 price + fee（幂等键 pf-refund:<jobId>），Job 仍 paymentFailed、不记账、不发通知，只打一行 payment-failed-refunded", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments);
        const setIntent = vi.spyOn(repo, "setJobPaymentIntent");
        const refund = vi.spyOn(payments, "refund");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, INTENT, CHARGED);

          expect(setIntent.mock.calls).toEqual([[jobId, INTENT]]);
          expect(refund.mock.calls).toEqual([
            [
              {
                paymentIntentId: INTENT,
                amount: 10_500,
                idempotencyKey: `pf-refund:${jobId}`,
                // 这笔钱从没入账、没有分录：ledgerEntryId 显式传 null
                // （#1474），网关侧不写 metadata，对账靠幂等键
                ledgerEntryId: null,
              },
            ],
          ]);
          // 「先补写 intent，再退款」：退款抛错时 intent 已经在记录上，
          // 重投靠 failureReason + 同一个 intent 仍命中这一支
          expect(setIntent.mock.invocationCallOrder[0]).toBeLessThan(
            refund.mock.invocationCallOrder[0]!,
          );
          // Job 不恢复成可抢；付款记录只补了 intent，状态和原因码原样保留
          expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
          const payment = await repo.getJobPayment(jobId);
          assert(payment !== undefined);
          expect(payment.paymentIntentId).toBe(INTENT);
          expect(payment.status).toBe("failed");
          expect(payment.failureReason).toBe("gateway_error");
          // 这笔钱从没入账：不记任何分录
          expect(await ledgerRows(marketplace)).toEqual([]);
          // 发布失败时已发过 jobPaymentFailed；这里不再通知任何人
          expect(notifier.items).toEqual([]);
          // 整行精确相等：只有 jobId、intentId、reference。钱已自动退了，
          // 不再打「要人工退款」的 payment-fallback-mismatch
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=refund-1`,
            ],
          ]);
        } finally {
          error.mockRestore();
          setIntent.mockRestore();
          refund.mockRestore();
        }
      });

      // 三项合计的核对与退款口径（#2958）：付款记录带支付手续费时，
      // 到账金额要等于 price + fee + paymentFee 才自动全额退款，退款金额
      // 也是三项合计；只等于 price + fee 的按不一致处理、不退款。
      it("付款记录带支付手续费（paymentFee > 0）：金额等于三项合计才自动全额退款，退的也是三项合计（#2958）", async () => {
        const { marketplace, repo, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(
          repo,
          payments,
          undefined,
          370,
        );
        const refund = vi.spyOn(payments, "refund");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(
            jobId,
            INTENT,
            CHARGED_WITH_PAYMENT_FEE,
          );

          expect(refund.mock.calls).toEqual([
            [
              {
                paymentIntentId: INTENT,
                amount: 10_870,
                idempotencyKey: `pf-refund:${jobId}`,
                ledgerEntryId: null,
              },
            ],
          ]);
          expect((await marketplace.getJob(jobId))?.status).toBe(
            "paymentFailed",
          );
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=refund-1`,
            ],
          ]);
        } finally {
          error.mockRestore();
          refund.mockRestore();
        }
      });

      it("付款记录带支付手续费（paymentFee > 0）、金额只等于 price + fee：payment-fallback-mismatch，不退款、Job 保持 paymentFailed（#2958）", async () => {
        const { marketplace, repo, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(
          repo,
          payments,
          undefined,
          370,
        );
        const refund = vi.spyOn(payments, "refund");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, INTENT, CHARGED);

          expect(refund.mock.calls).toEqual([]);
          expect((await marketplace.getJob(jobId))?.status).toBe(
            "paymentFailed",
          );
          expect(
            (await repo.getJobPayment(jobId))?.paymentIntentId,
          ).toBeUndefined();
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=${INTENT} callback=succeeded`,
            ],
          ]);
        } finally {
          error.mockRestore();
          refund.mockRestore();
        }
      });

      // 退款抛错（网关故障）不能吞掉，也不能当成已退：记一行
      // payment-failed-refund-error 后原样抛出，webhook 据此回 5xx、Stripe
      // 重投。抛错之前 intent 已经补写，重投时记录与事件一致，仍靠
      // failureReason 命中这一支；重复退款由网关的幂等键挡。
      it.each([
        {
          label: "网关的 Error",
          thrown: new TypeError("fetch failed"),
          errorName: "TypeError",
        },
        {
          // 端口实现抛出非 Error 的值：告警的字段值只能是 string，不能
          // 因此再抛出别的错、把原错误盖掉
          label: "非 Error 的值",
          thrown: "boom",
          errorName: "string",
        },
      ])(
        "退款时网关抛错（$label）：记一行 payment-failed-refund-error（只带 jobId、intentId、错误名）后原样抛出；intent 已补写、Job 仍 paymentFailed、不记账、不通知；重投后退款成功、只有一笔",
        async ({ thrown, errorName }) => {
          const { marketplace, repo, notifier, payments } = await setup();
          const jobId = await jobFailedAfterGatewayError(repo, payments);
          payments.failNextRefund(thrown as Error);
          const error = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await expect(
              marketplace.confirmJobPayment(jobId, INTENT, CHARGED),
            ).rejects.toBe(thrown);

            // 整行精确相等：只有 jobId、intentId、错误名，不写事件体、
            // customer、卡信息
            expect(error.mock.calls).toEqual([
              [
                `[ops-alert] payment-failed-refund-error jobId=${jobId} intentId=${INTENT} error=${errorName}`,
              ],
            ]);
            // 网关这次没受理：没有退款。intent 已在记录上，Job 不恢复成可抢
            expect(payments.refunds).toEqual([]);
            expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(
              INTENT,
            );
            expect((await marketplace.getJob(jobId))?.status).toBe(
              "paymentFailed",
            );
            expect(await ledgerRows(marketplace)).toEqual([]);
            expect(notifier.items).toEqual([]);

            // Stripe 重投同一个事件：退款成功，网关上只有这一笔
            await marketplace.confirmJobPayment(jobId, INTENT, CHARGED);

            expect(error.mock.calls).toEqual([
              [
                `[ops-alert] payment-failed-refund-error jobId=${jobId} intentId=${INTENT} error=${errorName}`,
              ],
              [
                `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=refund-1`,
              ],
            ]);
            expect(payments.refunds).toEqual([
              {
                paymentIntentId: INTENT,
                amount: 10_500,
                idempotencyKey: `pf-refund:${jobId}`,
                ledgerEntryId: null,
                reference: "refund-1",
              },
            ]);
            expect((await marketplace.getJob(jobId))?.status).toBe(
              "paymentFailed",
            );
            expect(await ledgerRows(marketplace)).toEqual([]);
            expect(notifier.items).toEqual([]);
          } finally {
            error.mockRestore();
          }
        },
      );

      // 幂等键过期后的重投（Stripe 的键只存 24 小时）：网关明确答「已全额
      // 退款」，钱已经退了。按成功处理、不抛错——webhook 回 200、Stripe
      // 停止重投；再抛只会让它无限重投。
      it("网关以「已全额退款」拒绝（RefundAlreadyCompletedError）：视为已退——记一行 payment-failed-refunded（reference=already-refunded）、不抛错；Job 仍 paymentFailed、不记账、不通知", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments);
        payments.failNextRefund(new RefundAlreadyCompletedError());
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await expect(
            marketplace.confirmJobPayment(jobId, INTENT, CHARGED),
          ).resolves.toBe(undefined);

          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=already-refunded`,
            ],
          ]);
          expect(payments.refunds).toEqual([]);
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(
            INTENT,
          );
          expect((await marketplace.getJob(jobId))?.status).toBe(
            "paymentFailed",
          );
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
        } finally {
          error.mockRestore();
        }
      });

      // #1400：退款分支在记录没有 intent 时同样核对 Stripe Customer。
      const GATEWAY_ERROR_MATCHING_CUSTOMER = {
        amount: 10_500,
        currency: "nzd",
        customer: "cus_1400",
      };

      it("事件的 Stripe Customer 与付款记录一致：自动全额退款照旧（先补写 intent、再退 price + fee），只打一行 payment-failed-refunded", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments, SAVED_CUSTOMER);
        const refund = vi.spyOn(payments, "refund");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, INTENT, GATEWAY_ERROR_MATCHING_CUSTOMER);

          expect(refund.mock.calls).toEqual([
            [
              {
                paymentIntentId: INTENT,
                amount: 10_500,
                idempotencyKey: `pf-refund:${jobId}`,
                ledgerEntryId: null,
              },
            ],
          ]);
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(INTENT);
          expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=refund-1`,
            ],
          ]);
        } finally {
          error.mockRestore();
          refund.mockRestore();
        }
      });

      it.each([
        { label: "事件带 Stripe Customer、付款记录没有", record: undefined, event: "cus_1400" },
        { label: "付款记录带 Stripe Customer、事件没有", record: SAVED_CUSTOMER, event: undefined },
        { label: "两边的 Stripe Customer 不同", record: SAVED_CUSTOMER, event: "cus_other" },
      ])(
        "gateway_error、金额币种都对，但$label：不退款、不补写 intent，只打一行 payment-fallback-mismatch（callback=succeeded），Job 仍 paymentFailed、账本、通知不变",
        async ({ record, event }) => {
          const { marketplace, repo, notifier, payments } = await setup();
          const jobId = await jobFailedAfterGatewayError(repo, payments, record);
          const charged = {
            ...CHARGED,
            ...(event === undefined ? {} : { customer: event }),
          };

          const error = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await marketplace.confirmJobPayment(jobId, INTENT, charged);

            // 整行精确相等：只有这一行，不写两边的 Customer 值；也没有
            // payment-intent-mismatch（记录上没有 intent 可对不上）
            expect(error.mock.calls).toEqual([
              [
                `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=${INTENT} callback=succeeded`,
              ],
            ]);
          } finally {
            error.mockRestore();
          }
          expect(payments.refunds).toEqual([]);
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
          expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
        },
      );

      // 核对只加在兜底路径上：第一次投递已经补写 intent、只是退款抛错，
      // 重投时记录与事件的 intent 一致，不再看 Customer。这时拦下来会
      // 落到乱序恢复，把已扣款的 Job 转回 open 并记账。
      it("退款抛错后重投（记录已有同一个 intent）：事件的 Stripe Customer 与记录不同也照旧重试退款，Job 仍 paymentFailed、账本空", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments, SAVED_CUSTOMER);
        payments.failNextRefund(new TypeError("fetch failed"));
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await expect(
            marketplace.confirmJobPayment(jobId, INTENT, GATEWAY_ERROR_MATCHING_CUSTOMER),
          ).rejects.toThrow("fetch failed");
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe(INTENT);

          await marketplace.confirmJobPayment(jobId, INTENT, {
            ...GATEWAY_ERROR_MATCHING_CUSTOMER,
            customer: "cus_other",
          });

          expect(payments.refunds).toEqual([
            {
              paymentIntentId: INTENT,
              amount: 10_500,
              idempotencyKey: `pf-refund:${jobId}`,
              ledgerEntryId: null,
              reference: "refund-1",
            },
          ]);
          expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-failed-refund-error jobId=${jobId} intentId=${INTENT} error=TypeError`,
            ],
            [
              `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${INTENT} reference=refund-1`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
      });

      it.each([
        { label: "金额比 price + fee 少 1 分", charged: { amount: 10_499, currency: "nzd" } },
        { label: "金额比 price + fee 多 1 分", charged: { amount: 10_501, currency: "nzd" } },
        { label: "币种是 aud", charged: { amount: 10_500, currency: "aud" } },
        { label: "只带金额", charged: { amount: 10_500 } },
        { label: "没带金额币种", charged: undefined },
      ])(
        "gateway_error 但$label：不退款、不补写 intent，照旧只打一行 payment-fallback-mismatch（callback=succeeded），Job、账本、通知不变",
        async ({ charged }) => {
          const { marketplace, repo, notifier, payments } = await setup();
          const jobId = await jobFailedAfterGatewayError(repo, payments);

          const error = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await marketplace.confirmJobPayment(jobId, INTENT, charged);

            expect(error.mock.calls).toEqual([
              [
                `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=${INTENT} callback=succeeded`,
              ],
            ]);
          } finally {
            error.mockRestore();
          }
          expect(payments.refunds).toEqual([]);
          expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
          expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
          expect(await ledgerRows(marketplace)).toEqual([]);
          expect(notifier.items).toEqual([]);
        },
      );

      it("付款记录已有别的 intent：事件的金额币种都对、原因也是 gateway_error，仍不退款，打一行 payment-intent-mismatch，记录上的 intent 不动", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments);
        await repo.setJobPaymentIntent(jobId, "pi_first");

        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, INTENT, CHARGED);

          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=${INTENT} callback=succeeded`,
            ],
          ]);
        } finally {
          error.mockRestore();
        }
        expect(payments.refunds).toEqual([]);
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_first");
        expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(notifier.items).toEqual([]);
      });

      it("补写 intent 时被别的 intent 抢先（setJobPaymentIntent 抛 PaymentIntentConflictError）：按「已有别的 intent」处理——payment-intent-mismatch、不退款、不抛错", async () => {
        const { marketplace, repo, notifier, payments } = await setup();
        const jobId = await jobFailedAfterGatewayError(repo, payments);
        // 模拟竞态（写法同上面的同名用例）：命令层读到的是还没有 intent
        // 的记录，读完之后别的写入方先存了自己的 intent
        const readPayment = repo.getJobPayment.bind(repo);
        const getJobPayment = vi
          .spyOn(repo, "getJobPayment")
          .mockImplementation(async (id) => {
            const payment = await readPayment(id);
            return payment === undefined
              ? undefined
              : { ...payment, paymentIntentId: undefined };
          });
        await repo.setJobPaymentIntent(jobId, "pi_first");

        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await marketplace.confirmJobPayment(jobId, INTENT, CHARGED);

          expect(error.mock.calls).toEqual([
            [
              `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=${INTENT} callback=succeeded`,
            ],
          ]);
        } finally {
          error.mockRestore();
          getJobPayment.mockRestore();
        }
        expect(payments.refunds).toEqual([]);
        expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_first");
        expect((await marketplace.getJob(jobId))?.status).toBe("paymentFailed");
        expect(await ledgerRows(marketplace)).toEqual([]);
        expect(notifier.items).toEqual([]);
      });
    });

    it("付款记录已有别的 intent：金额币种都对也不兜底，仍是 payment-intent-mismatch，不推进、不改动记录上的 intent", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo);
      await repo.setJobPaymentIntent(jobId, "pi_first");

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(jobId, "pi_late", CHARGED);
        expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
        await marketplace.failJobPayment(jobId, "pi_late", undefined, CHARGED);
        expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
        // 保持 #1034 的告警：整行只有 jobId、intentId、callback
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_late callback=succeeded`,
          ],
          [
            `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_late callback=failed`,
          ],
        ]);
      } finally {
        error.mockRestore();
      }
      expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_first");
      expect(await ledgerRows(marketplace)).toEqual([]);
      expect(notifier.items).toEqual([]);
    });

    it("补写 intent 时被别的 intent 抢先（setJobPaymentIntent 抛 PaymentIntentConflictError）：按「已有别的 intent」处理——payment-intent-mismatch、不推进、不抛错", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo);
      // 模拟竞态：命令层读到的是还没有 intent 的记录，读完之后别的写入
      // 方先存了自己的 intent。真正的冲突由仓储抛出，不 mock 抛错。
      const readPayment = repo.getJobPayment.bind(repo);
      const getJobPayment = vi
        .spyOn(repo, "getJobPayment")
        .mockImplementation(async (id) => {
          const payment = await readPayment(id);
          return payment === undefined
            ? undefined
            : { ...payment, paymentIntentId: undefined };
        });
      await repo.setJobPaymentIntent(jobId, "pi_first");
      const setIntent = vi.spyOn(repo, "setJobPaymentIntent");

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(jobId, "pi_late", CHARGED);
        expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
        await marketplace.failJobPayment(jobId, "pi_late", undefined, CHARGED);
        expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
        expect(setIntent.mock.calls).toEqual([[jobId, "pi_late"], [jobId, "pi_late"]]);
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_late callback=succeeded`,
          ],
          [
            `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_late callback=failed`,
          ],
        ]);
      } finally {
        error.mockRestore();
        setIntent.mockRestore();
        getJobPayment.mockRestore();
      }
      // 先写入的 intent 原样保留；钱没动、没通知
      expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBe("pi_first");
      expect(await ledgerRows(marketplace)).toEqual([]);
      expect(notifier.items).toEqual([]);
    });

    it("补写 intent 时仓储抛别的错误（数据库断开）：原样冒出去让 Stripe 重投，不伪装成不符、不推进", async () => {
      const { marketplace, repo, notifier } = await setup();
      const jobId = await jobWithoutIntent(repo);
      const setIntent = vi
        .spyOn(repo, "setJobPaymentIntent")
        .mockRejectedValue(new Error("数据库连接断开"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          marketplace.confirmJobPayment(jobId, "pi_1126", CHARGED),
        ).rejects.toThrow("数据库连接断开");
        await expect(
          marketplace.failJobPayment(jobId, "pi_1126", undefined, CHARGED),
        ).rejects.toThrow("数据库连接断开");
        expect(error.mock.calls).toEqual([]);
      } finally {
        error.mockRestore();
        setIntent.mockRestore();
      }
      expect((await marketplace.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await ledgerRows(marketplace)).toEqual([]);
      expect(notifier.items).toEqual([]);
    });

    it("没有付款记录：金额币种都对也不兜底（兜底的前提是记录存在），仍是 payment-intent-mismatch", async () => {
      const { marketplace, repo, notifier } = await setup();
      // saveJob 不写付款记录
      const job = await repo.saveJob({
        ...(await awaitingPaymentJob("r1")),
        status: "pendingPayment",
      });

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(job.id, "pi_1126", CHARGED);
        await marketplace.failJobPayment(job.id, "pi_1126", undefined, CHARGED);
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] payment-intent-mismatch jobId=${job.id} intentId=pi_1126 callback=succeeded`,
          ],
          [
            `[ops-alert] payment-intent-mismatch jobId=${job.id} intentId=pi_1126 callback=failed`,
          ],
        ]);
      } finally {
        error.mockRestore();
      }
      expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
      expect(await marketplace.getLedger()).toEqual([]);
      expect(notifier.items).toEqual([]);
    });

    it("记录已有同一个 intent：没带 charged 照常推进（进程内可信调用）；金额币种不符不推进、打 payment-intent-mismatch（SYS-041）", async () => {
      const { marketplace, repo } = await setup();
      const jobId = await jobWithoutIntent(repo);
      await repo.setJobPaymentIntent(jobId, "pi_mine");

      // 没带 charged：进程内可信调用（Fake 网关、对账），不核对金额币种
      await marketplace.confirmJobPayment(jobId, "pi_mine");
      expect((await marketplace.getJob(jobId))?.status).toBe("open");
      expect(await marketplace.getLedger()).toHaveLength(2);

      // 另一单：intent 一致但金额币种不符（SYS-041）——不推进、打告警
      const jobId2 = await jobWithoutIntent(repo);
      await repo.setJobPaymentIntent(jobId2, "pi_mine2");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await marketplace.confirmJobPayment(jobId2, "pi_mine2", {
          amount: 1,
          currency: "aud",
        });
        expect(error.mock.calls).toEqual([
          [
            `[ops-alert] payment-intent-mismatch jobId=${jobId2} intentId=pi_mine2 callback=succeeded`,
          ],
        ]);
      } finally {
        error.mockRestore();
      }
      expect((await marketplace.getJob(jobId2))?.status).toBe("pendingPayment");
      // 账本仍是第一单的两笔，第二单一笔未记
      expect(await marketplace.getLedger()).toHaveLength(2);
    });

    it("同一个兜底调用重复两次：第二次记录上已是同一个 intent，走原逻辑幂等——账本仍只有两笔，失败通知只发一次", async () => {
      const { marketplace, repo, notifier } = await setup();
      const paid = await jobWithoutIntent(repo, "r1");
      await marketplace.confirmJobPayment(paid, "pi_1126_paid", CHARGED);
      await marketplace.confirmJobPayment(paid, "pi_1126_paid", CHARGED);
      expect((await marketplace.getJob(paid))?.status).toBe("open");
      expect(await ledgerRows(marketplace)).toEqual([
        ["REQUESTER:r1", `SECURED:${paid}`, 10_000, "Secured Amount"],
        ["REQUESTER:r1", "FEE", 500, "Service Fee"],
      ]);

      const failed = await jobWithoutIntent(repo, "r2");
      // intent id 换一个：同一个 intent 不能挂两张单（仓储会判冲突）
      await marketplace.failJobPayment(failed, "pi_1126_failed", undefined, CHARGED);
      await marketplace.failJobPayment(failed, "pi_1126_failed", undefined, CHARGED);
      expect((await marketplace.getJob(failed))?.status).toBe("paymentFailed");
      // 两张单合起来账本仍只有上面那两笔（失败不记账）
      expect(await marketplace.getLedger()).toHaveLength(2);
      expect(
        notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
      ).toEqual([
        { userId: "r2", event: { kind: "jobPaymentFailed", jobId: failed } },
      ]);
    });
  });

  it("没有付款记录：confirm / fail 带 intent 同样只发运营告警，不推进、不抛错（#1034）", async () => {
    const { marketplace, repo, notifier } = await setup();
    // saveJob 不写付款记录：模拟发布时写付款记录失败留下的异常数据
    //（Job 卡在 pendingPayment、记录丢了）
    const job = await repo.saveJob({
      ...awaitingPaymentJob("r3"),
      status: "pendingPayment",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await marketplace.confirmJobPayment(job.id, "pi_1034_orphan");
      await marketplace.failJobPayment(job.id, "pi_1034_orphan");
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] payment-intent-mismatch jobId=${job.id} intentId=pi_1034_orphan callback=succeeded`,
        ],
        [
          `[ops-alert] payment-intent-mismatch jobId=${job.id} intentId=pi_1034_orphan callback=failed`,
        ],
      ]);
      expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    } finally {
      error.mockRestore();
    }
    expect(await marketplace.getLedger()).toEqual([]);
    expect(notifier.items).toEqual([]);
  });

  it("乱序恢复：failed 先到、succeeded 后到（带一致 intent）——Job 转回 open、付款记录 succeeded、记两笔账、Requester 收到一条 jobPaymentSucceeded；重放不再增加", async () => {
    const { marketplace, repo, notifier, clock } = await setup();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });
    await repo.setJobPaymentIntent(job.id, "pi_859_recover");
    await marketplace.failJobPayment(job.id, "pi_859_recover");
    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");

    await marketplace.confirmJobPayment(job.id, "pi_859_recover");

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
    expect(
      (await marketplace.getLedger()).map((e) => [
        e.at,
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      [
        clock.now(),
        `REQUESTER:r1`,
        `SECURED:${job.id}`,
        10_000,
        "Secured Amount",
      ],
      [clock.now(), `REQUESTER:r1`, "FEE", 500, "Service Fee"],
    ]);
    // 先到的 failed 发过一条 jobPaymentFailed，恢复补发一条
    // jobPaymentSucceeded（各一条，不重复）
    expect(
      notifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "r1", event: { kind: "jobPaymentSucceeded", jobId: job.id } },
    ]);

    // 重放（webhook 重投）：settle 与 recover 都没够着，账本和通知不再增加
    await marketplace.confirmJobPayment(job.id, "pi_859_recover");
    expect(await marketplace.getLedger()).toHaveLength(2);
    expect(
      notifier.items.filter((n) => n.event.kind === "jobPaymentSucceeded"),
    ).toHaveLength(1);
  });

  it("乱序恢复（企业单）：failed 先到、succeeded 后到——经办 Member 与全部管理员各收到 failed、succeeded 一对，orgId 不收（#3428）", async () => {
    const { marketplace, repo, notifier, org } = await orgWithMembers();
    const job = await repo.saveJobAwaitingPayment(
      { ...awaitingPaymentJob(org.id), publishedBy: "m1" },
      { price: 10_000, fee: 500 },
    );
    await repo.setJobPaymentIntent(job.id, "pi_859_org_recover");
    await marketplace.failJobPayment(job.id, "pi_859_org_recover");
    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");

    await marketplace.confirmJobPayment(job.id, "pi_859_org_recover");

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 先到的 failed 与恢复补发的 succeeded 收件人相同（paymentRecipientsFor）：
    // 每人恰好一对，事件只有 kind + jobId（不带金额），orgId 本身不收
    expect(
      notifier.items
        .map((n) => ({ userId: n.userId, event: n.event }))
        .sort((a, b) => a.userId.localeCompare(b.userId)),
    ).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId: job.id } },
      {
        userId: "admin2",
        event: { kind: "jobPaymentSucceeded", jobId: job.id },
      },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId: job.id } },
      {
        userId: "creator",
        event: { kind: "jobPaymentSucceeded", jobId: job.id },
      },
      { userId: "m1", event: { kind: "jobPaymentFailed", jobId: job.id } },
      { userId: "m1", event: { kind: "jobPaymentSucceeded", jobId: job.id } },
    ]);

    // succeeded 重放：已是 open，recover 不再生效，不重复补发
    await marketplace.confirmJobPayment(job.id, "pi_859_org_recover");
    expect(notifier.items).toHaveLength(6);
  });

  it("通知发送失败不拖垮恢复：Job 照常转 open、账本照记，只记一条日志（kind、jobId 与错误名）", async () => {
    const { marketplace, repo } = await setup({
      notifier: new PublishFailsNotifier(),
    });
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob("r1"), {
      price: 10_000,
      fee: 500,
    });
    await repo.setJobPaymentIntent(job.id, "pi_859_notify");
    await marketplace.failJobPayment(job.id, "pi_859_notify");

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await marketplace.confirmJobPayment(job.id, "pi_859_notify");
      expect((await marketplace.getJob(job.id))?.status).toBe("open");
      expect(await marketplace.getLedger()).toHaveLength(2);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toBe(
        `notification jobPaymentSucceeded ${job.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe("站内通知 disputeOpened（#1781）", () => {
  // 只数本票的事件：造数阶段的 grab / evidenceRejected 等通知也在 items 里
  const disputeEvents = (notifier: FakeNotifier) =>
    notifier.items.filter((n) => n.event.kind === "disputeOpened");

  it("Worker 发起 Dispute：Requester 一侧与 Worker 各一条 disputeOpened，事件带 jobId、assignmentId，不发短信", async () => {
    const { marketplace, notifier, sms, rejected } = await rejectedAssignment();

    const disputed = await marketplace.raiseDispute("w1", rejected.id);
    expect(disputed.status).toBe("disputed");

    const events = disputeEvents(notifier);
    expect(events.map((n) => n.userId)).toEqual(["r1", "w1"]);
    // 事件逐字段核对（多余字段由 tsc 与 notifier 按 kind 挑字段挡）
    expect(events.map((n) => n.event)).toEqual([
      {
        kind: "disputeOpened",
        jobId: rejected.jobId,
        assignmentId: rejected.id,
      },
      {
        kind: "disputeOpened",
        jobId: rejected.jobId,
        assignmentId: rejected.id,
      },
    ]);
    // 不发短信（#1781：Dispute 通知只走站内）
    expect(sms.sent).toEqual([]);
  });

  it("raiseDispute 被拒（不是本单 Worker、已进过 Dispute）不发 disputeOpened", async () => {
    const { marketplace, notifier, rejected } = await rejectedAssignment();

    await expect(
      marketplace.raiseDispute("w2", rejected.id),
    ).rejects.toThrow(/cannot be disputed/);
    expect(disputeEvents(notifier)).toHaveLength(0);

    await marketplace.raiseDispute("w1", rejected.id);
    await expect(
      marketplace.raiseDispute("w1", rejected.id),
    ).rejects.toThrow(/cannot be disputed/);

    // 只有成功那一次的两条，失败重试不追加
    expect(disputeEvents(notifier)).toHaveLength(2);
  });

  it("48 小时自动 Dispute：满 48 小时给 Requester 一侧与 Worker 各一条，差 1ms 不发；推进过的 Assignment 不重发，不发短信", async () => {
    const { marketplace, clock, notifier, sms, rejected } =
      await rejectedAssignment();

    clock.advance(REWORK_WINDOW_MS - 1);
    await marketplace.advanceToNow();
    expect(disputeEvents(notifier)).toHaveLength(0);

    clock.advance(5 * 60 * 1000);
    await marketplace.advanceToNow();
    const events = disputeEvents(notifier);
    expect(events.map((n) => n.userId)).toEqual(["r1", "w1"]);
    expect(events.map((n) => n.event)).toEqual([
      {
        kind: "disputeOpened",
        jobId: rejected.jobId,
        assignmentId: rejected.id,
      },
      {
        kind: "disputeOpened",
        jobId: rejected.jobId,
        assignmentId: rejected.id,
      },
    ]);

    // 已是 disputed：重复推进不再发（isReworkExpired 对非 rejected 为 false）
    clock.advance(60 * 60 * 1000);
    await marketplace.advanceToNow();
    expect(disputeEvents(notifier)).toHaveLength(2);
    expect(sms.sent).toEqual([]);
  });

  it("48 小时自动 Dispute 的条件更新落空（并发里另一个请求抢先）不发 disputeOpened，推进照常完成", async () => {
    const { marketplace, clock, repo, notifier, rejected } =
      await rejectedAssignment();
    clock.advance(REWORK_WINDOW_MS);
    // 模拟另一个请求抢先改了状态：条件更新落空返回 undefined
    const transition = vi
      .spyOn(repo, "transitionAssignment")
      .mockResolvedValueOnce(undefined);
    await marketplace.advanceToNow();
    // 确实走到了 48 小时自动 Dispute 的那次条件更新，只是落空
    expect(transition).toHaveBeenCalledWith(
      expect.objectContaining({ status: "disputed" }),
      expect.anything(),
    );
    expect(disputeEvents(notifier)).toHaveLength(0);
    expect((await repo.getAssignment(rejected.id))?.status).toBe("rejected");
  });

  it("48 小时自动 Dispute 时查 Requester 一侧收件人失败：推进照常完成，Worker 照发，只记一条日志", async () => {
    const { marketplace, clock, repo, notifier, rejected } =
      await rejectedAssignment();
    clock.advance(REWORK_WINDOW_MS);
    vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
      new TypeError("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await marketplace.advanceToNow();
      expect(disputeEvents(notifier).map((n) => n.userId)).toEqual(["w1"]);
      expect(error.mock.calls).toEqual([
        [`notification disputeOpened ${rejected.id}: TypeError`],
      ]);
    } finally {
      error.mockRestore();
    }
    expect((await repo.getAssignment(rejected.id))?.status).toBe("disputed");
  });

  it("第二次打回进 Dispute：Requester 一侧收到一条 disputeOpened，Worker 只有两条 evidenceRejected、没有 disputeOpened", async () => {
    const { marketplace, notifier, clock, assignment } =
      await submittedAssignment();
    const minute = 60 * 1000;

    clock.advance(minute);
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "第一次打回", lang: "en" },
      photos: ["rejection-photo-bytes-1"],
    });
    clock.advance(minute);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture("rework-photo-bytes-1"),
        withCapture("rework-photo-bytes-2"),
      ],
      note: { text: "Fixed.", lang: "en" },
    });
    clock.advance(minute);
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "第二次打回", lang: "en" },
      photos: ["rejection-photo-bytes-2"],
    });

    const events = disputeEvents(notifier);
    // 只发 Requester 一侧；Worker 不重复收（已有 evidenceRejected{disputed:true}）
    expect(events.map((n) => n.userId)).toEqual(["r1"]);
    expect(events.map((n) => n.event)).toEqual([
      {
        kind: "disputeOpened",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
      },
    ]);
    expect(
      notifier.items.filter((n) => n.event.kind === "evidenceRejected"),
    ).toHaveLength(2);
    expect(
      disputeEvents(notifier).some((n) => n.userId === "w1"),
    ).toBe(false);
  });

  it("第一次打回（不进 Dispute）不发 disputeOpened", async () => {
    const { marketplace, notifier, assignment } = await submittedAssignment();

    await marketplace.reject("r1", assignment.id, {
      reason: { text: "第一次打回", lang: "en" },
      photos: ["rejection-photo-bytes-1"],
    });

    expect(
      (await marketplace.getAssignment(assignment.id))?.status,
    ).toBe("rejected");
    expect(disputeEvents(notifier)).toHaveLength(0);
  });

  it("publish 失败不拖垮 raiseDispute：照常转 disputed，两个收件人各记一条日志（kind、id 与错误名，不含错误文本）", async () => {
    // 前面几步的通知也失败，所以 spy 装在造数之后，只数 Dispute 这两条日志
    const { marketplace, repo, rejected } = await rejectedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const disputed = await marketplace.raiseDispute("w1", rejected.id);
      expect(disputed.status).toBe("disputed");
      expect((await repo.getAssignment(rejected.id))?.status).toBe("disputed");
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[0][0]).toBe(
        `notification disputeOpened ${rejected.id}: Error`,
      );
      expect(error.mock.calls[1][0]).toBe(
        `notification disputeOpened ${rejected.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it("一个收件人 publish 失败不挡其他收件人：Worker 照常收到，失败方只记一条日志", async () => {
    // setup 返回的是默认 notifier，断言要用调用方自建的这个实例
    const failing = new PublishFailsForNotifier(new Set(["r1"]));
    const { marketplace, rejected } = await rejectedAssignment({
      notifier: failing,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await marketplace.raiseDispute("w1", rejected.id);
      expect(disputeEvents(failing).map((n) => n.userId)).toEqual(["w1"]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toBe(
        `notification disputeOpened ${rejected.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it("publish 失败不拖垮 48 小时自动 Dispute：advanceToNow 照常推进到 disputed，两个收件人各记一条日志", async () => {
    // 造数阶段的通知也失败，spy 装在造数之后，只数自动 Dispute 这两条日志
    const { marketplace, repo, clock, rejected } = await rejectedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      clock.advance(REWORK_WINDOW_MS);
      await marketplace.advanceToNow();
      expect((await repo.getAssignment(rejected.id))?.status).toBe("disputed");
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[0][0]).toBe(
        `notification disputeOpened ${rejected.id}: Error`,
      );
      expect(error.mock.calls[1][0]).toBe(
        `notification disputeOpened ${rejected.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it("publish 失败不拖垮第二次打回：打回照常进 disputed，evidenceRejected 与 disputeOpened 各记一条日志", async () => {
    const { marketplace, repo, clock, assignment } = await submittedAssignment({
      notifier: new PublishFailsNotifier(),
    });
    const minute = 60 * 1000;
    clock.advance(minute);
    await marketplace.reject("r1", assignment.id, {
      reason: { text: "第一次打回", lang: "en" },
      photos: ["rejection-photo-bytes-1"],
    });
    clock.advance(minute);
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [
        withCapture("rework-photo-bytes-1"),
        withCapture("rework-photo-bytes-2"),
      ],
      note: { text: "Fixed.", lang: "en" },
    });

    // spy 装在造数之后：只数第二次打回的两条日志（Worker 的
    // evidenceRejected + Requester 一侧的 disputeOpened）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      clock.advance(minute);
      const rejected = await marketplace.reject("r1", assignment.id, {
        reason: { text: "第二次打回", lang: "en" },
        photos: ["rejection-photo-bytes-2"],
      });
      expect(rejected.status).toBe("disputed");
      expect((await repo.getAssignment(assignment.id))?.status).toBe(
        "disputed",
      );
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[0][0]).toBe(
        `notification evidenceRejected ${assignment.id}: Error`,
      );
      expect(error.mock.calls[1][0]).toBe(
        `notification disputeOpened ${assignment.id}: Error`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it("Organization 名下 Job：disputeOpened 发给发布 Member 与 Worker，不发给 orgId，不发短信", async () => {
    const { marketplace, notifier, sms, clock, org } = await orgWithMembers();
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    const assignment = await marketplace.grab("w1", job.id);
    // 签到最早在 Time Window 开始前 1 小时（#1541）：拨到开放时刻
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("w1", assignment.id, {
      photos: [withCapture("evidence-photo-bytes-1"), withCapture("evidence-photo-bytes-2")],
      note: { text: "Done.", lang: "en" },
    });
    // 打回命令认 orgId（Assignment 的 requesterId 是 Organization），
    // 通知的收件人才按 recipientsFor 展开成发布 Member
    await marketplace.reject(org.id, assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    await marketplace.raiseDispute("w1", assignment.id);

    const events = disputeEvents(notifier);
    expect(events.map((n) => n.userId)).toEqual(["m1", "w1"]);
    expect(events.every((n) => n.userId !== org.id)).toBe(true);
    expect(sms.sent).toEqual([]);
  });
});

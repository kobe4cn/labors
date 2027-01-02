// 按角色收口的命令门面（#75）：操作者 id 一律取自会话用户（调用方传不
// 进来），角色不符抛 data(null, {status:403})（与 requireRole 一致）。
// Marketplace 用内存 fake 组装，夹具写法同 app/core/marketplace.test.ts。
// #250 的 PostgreSQL 用例（非法 id 不冒成 PG 原始错误）按 #129 守卫放在
// app/db/postgres-repository.test.ts。
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PNG_BYTES } from "../test/photo-bytes";
// 支付手续费保持 0（#2959 前的口径）：扣款金额/上限边界/账本断言都是
// 两相加口径写的；三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { withoutIds } from "../test/without-ids";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import {
  createChat,
  InMemoryChatStore,
} from "../core/chat";
import {
  createDisputes,
  DisputeSelfConfirmationError,
  DisputeStateError,
  DisputeVerdictError,
  type Disputes,
  InMemoryDisputeStore,
  validateDisputeStatement,
} from "../core/dispute";
import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import {
  createMarketplace,
  isGrabRejectedError,
  NothingToPayError,
  type Marketplace,
} from "../core/marketplace";
import {
  isJobPriceChangedError,
  isJobStatusChangedError,
  JobNotHideableError,
  JobPriceChangedError,
  JobStatusChangedError,
  TopUpAlreadyPendingError,
  type ChangeJobPriceResult,
} from "../core/marketplace/jobs";
import {
  PayoutLineAlreadySettledError,
  PayoutLineNotFoundError,
  PayoutResultInputError,
} from "../core/payout-result";
import { checkInOpensAt } from "../core/check-in-rejected";
import { noShowRule } from "../core/no-show-rule";
import { haversineKm } from "../core/geo";
import { lookupSuburb } from "../core/nz-suburbs";
// #3088：分页方法与全量版的排序基准用同一份纯函数。
import { sortOpenJobs } from "../worker/open-job-sort";
import type { TimeWindow } from "../core/ports";
import { RatingRejectedError, type RatingRejectedCode } from "../core/rating";
import { DEFAULT_TIER_RULES } from "../core/tier";
import {
  createOrganizations,
  PaymentMethodSetupRejectedError,
} from "../core/organization";
import { MAX_PAYMENT_LIMIT_CENTS } from "../core/payment-limit";
import type { Assignment, Job, User, UserRole } from "../core/ports";
import { DEFAULT_OPEN_PHASE_CONFIG } from "../core/ports/open-phase";
import {
  createWarrantyClaims,
  InMemoryWarrantyClaimStore,
  GuaranteeAmountError,
  WarrantyClaimAccessError,
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
  WarrantyDisputeConfirmStateError,
  WarrantyDisputeRejectStateError,
  WarrantyDisputeVerdictStateError,
  WarrantyPeriodEndedError,
} from "../core/warranty-claim";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import { localDayKey } from "../i18n/datetime";
import { requesterJobRows } from "../requester/job-rows";
import {
  IDENTITY_EXPIRED_ON,
  IDENTITY_VALID_UNTIL,
  seedIdentityRecord,
} from "../test/identity-fixtures";
import { workerEarnings } from "../worker/earnings";
import {
  saveWorkerBankAccountFixture,
  saveWorkerProfileFixture,
  seedOpenJob,
  snapshotOfPreset,
} from "../test/worker-routes";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  commandsFor,
  type Commands,
  type OnBehalfOfOpts,
  type PublishJobCommand,
} from "./commands";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/**
 * 测试照片统一带拍摄时间（#666）：核对窗口是 [grabbedAt − 容差, 提交
 * 时刻 + 容差]，取提交那一刻的 clock.now() 一定在窗口内。activeClock 由
 * setup() 登记；故意越界 / forbidden 的用例自带对象形式，不走这里。
 */
let activeClock: FakeClock = new FakeClock(NOW);
const withCapture = (data: Uint8Array | string) => ({
  // PhotoUpload 对象形式的 data 只能是 Uint8Array：字符串先编码成字节
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: activeClock.now(),
});

/**
 * 把时钟拨到该 Job 开放签到的时间（#1615：签到最早在 Time Window 开始
 * 前 1 小时）。只向前拨：时钟已在开放时刻之后的用例不动——既有流程把
 * 时钟推得更晚（自动验收、Rework 窗口），不能拨回去。
 */
function openCheckInClock(job: { timeWindow: TimeWindow }): void {
  const opensAt = checkInOpensAt(job.timeWindow);
  if (activeClock.now().getTime() < opensAt.getTime()) {
    activeClock.set(opensAt);
  }
}

/**
 * 默认 setup 包了 withInstantPayment（#2041）：加价立即到账生效，
 * changeJobPrice 返回 changed；别的结果说明包装没生效，直接让用例失败。
 */
function changedJob(result: ChangeJobPriceResult): Job {
  if (result.kind !== "changed") {
    throw new Error(`expected changed, got ${result.kind}`);
  }
  return result.job;
}

function setup(opts?: { sharePhotos?: boolean }) {
  const repo = new InMemoryRepository();
  // setup 是同步的、两百余个调用点直接解构：InMemory 的
  // appendFeeRateSchedule 无内部 await，入列同步完成，这里不 await 也
  // 在本用例任何发布之前生效。
  void useZeroPaymentFee(repo);
  const clock = new FakeClock(NOW);
  activeClock = clock;
  const payments = new FakePaymentGateway();
  const photos = new InMemoryPhotoStore();
  const notifier = new FakeNotifier();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    photos,
    sms: new FakeSmsSender(),
  }));
  // #250：命令门面第三个参数（Organizations）在这里造好，按用例决定传不传。
  const organizations = createOrganizations({ repo, clock, payments });
  // #356：第四个参数（WarrantyClaims）同样按用例决定传不传；#331 起
  // guarantee 要原子记账，store 传同一个 repo；#458 起用例还要直接读
  // store 断言落下的返修单，把它暴露出来。
  const warrantyStore = new InMemoryWarrantyClaimStore(repo);
  const warrantyClaims = createWarrantyClaims({
    clock,
    repo,
    store: warrantyStore,
    // 质保期 Dispute 的照片上传（#1334）：与生产同构，共用 marketplace
    // 的同一个照片存储。
    photos,
  });
  // #424：第五个参数（Disputes）同样按用例决定传不传；confirm 要写
  // 账本，store 同样传 repo（不传时 confirm 会抛错）。#426 起用例还要
  // 直接 store.create 造进行中的记录（Rework / escalate 的命令在后续票），
  // 把 store 暴露出来。#657 起 recordRaise 上传说明照片：默认与
  // marketplace 各用一个照片仓库（Dispute 照片的 ref 从 photo-1 起数），
  // sharePhotos 时共用同一个（断言照片 refs 的用例）。
  const disputeStore = new InMemoryDisputeStore(repo);
  const disputePhotos = opts?.sharePhotos
    ? photos
    : new InMemoryPhotoStore();
  const disputes = createDisputes({
    clock,
    repo,
    store: disputeStore,
    photos: disputePhotos,
  });
  // #105：第六个参数（Chat）同样按用例决定传不传；store 暴露出来供
  // 断言「校验失败 / 403 不写库」。
  const chatStore = new InMemoryChatStore();
  const chat = createChat({
    clock,
    repo,
    store: chatStore,
    notifier: new FakeNotifier(),
  });
  return {
    repo,
    clock,
    marketplace,
    payments,
    photos,
    disputePhotos,
    notifier,
    organizations,
    warrantyStore,
    warrantyClaims,
    disputeStore,
    disputes,
    chatStore,
    chat,
  };
}

// 会话里的三个用户；id 与 npm run db:seed 的种子账号一致。
const USERS: Record<UserRole, User> = {
  requester: {
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
    sessionVersion: 0,
    createdAt: NOW,
  },
  worker: {
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
    sessionVersion: 0,
    createdAt: NOW,
  },
  operator: {
    id: "operator-1",
    phone: "+64210000003",
    role: "operator",
    sessionVersion: 0,
    createdAt: NOW,
  },
};

/**
 * 财务命令的 403 用例逐个过一遍的非财务身份清单（ADR 0006）：权限列
 * 为空值和脏值（大小写不同、带空格、未知值）都按最小权限（普通运营）
 * 处理；Worker / Requester 即使带 finance 权限也一律 403（纵深防御）。
 * 这一层不涉及数据库，直接用 as never 造脏值。
 */
const NON_FINANCE_USERS: ReadonlyArray<readonly [string, User]> = [
  ["general", { ...USERS.operator, operatorPermission: "general" }],
  ["未设权限", USERS.operator],
  ["null", { ...USERS.operator, operatorPermission: null as never }],
  [
    "大写 FINANCE",
    { ...USERS.operator, operatorPermission: "FINANCE" as never },
  ],
  [
    "大小写不同",
    { ...USERS.operator, operatorPermission: "Finance" as never },
  ],
  [
    "带空格",
    { ...USERS.operator, operatorPermission: " finance " as never },
  ],
  ["未知值", { ...USERS.operator, operatorPermission: "admin" as never }],
  ["Worker", USERS.worker],
  ["Requester", USERS.requester],
  // 纵深防御：即使非 Operator 身上带了 finance 权限也一律 403
  [
    "带 finance 的 Worker",
    { ...USERS.worker, operatorPermission: "finance" as never },
  ],
  [
    "带 finance 的 Requester",
    { ...USERS.requester, operatorPermission: "finance" as never },
  ],
];

function validTimeWindow() {
  return {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T12:00:00.000Z"),
  };
}

const CHECK_IN_OPEN_AT = checkInOpensAt(validTimeWindow());

function publishInput(): PublishJobCommand {
  return {
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: validTimeWindow(),
  };
}

/** 地址样例（#164）：字段形状与取值照 app/core/marketplace.test.ts。 */
const ADDRESS = {
  street: "2/15 Queen St",
  suburb: "Ōtāhuhu",
  city: "Auckland",
  postcode: "1062",
};

/** Claim 说明样例：形状照 app/core/warranty-claim.test.ts 的 DESCRIPTION。 */
const CLAIM_DESCRIPTION = { text: "Tap is leaking again.", lang: "en" };

/** 「别的 Worker」「别的 Requester」：与种子账号同角色、不同 id。 */
function commandsAs(
  marketplace: Marketplace,
  base: UserRole,
  id: string,
): Commands {
  return commandsFor({ ...USERS[base], id }, marketplace);
}

/** 命令层抛 data(null, {status}) 时断言具体状态码。 */
async function expectStatus(
  label: string,
  status: number,
  call: () => Promise<unknown>,
) {
  let caught: unknown;
  try {
    await call();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).not.toBeUndefined();
  expect((caught as { init?: ResponseInit }).init?.status, label).toBe(status);
}

/** 命令层应把 Core 的 RatingRejectedError 原样透传（code 一致，#734）。 */
async function expectRatingRejected(
  code: RatingRejectedCode,
  call: () => Promise<unknown>,
) {
  let caught: unknown;
  try {
    await call();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RatingRejectedError);
  expect((caught as RatingRejectedError).code).toBe(code);
}

/** 角色不符时应抛 data(null, {status:403})。 */
async function expectForbidden(label: string, call: () => Promise<unknown>) {
  await expectStatus(label, 403, call);
}

/** 用底层 Marketplace 直接发布一个 Job，供 403 用例当靶子；withAddress
 * 时带地址（#387：Worker 可见性要求 suburb 查得到）。 */
async function openJob(marketplace: Marketplace, withAddress = false) {
  return marketplace.publishJob({
    requesterId: "requester-1",
    ...publishInput(),
    ...(withAddress ? { address: ADDRESS } : {}),
  });
}

/** worker-1 的单走真实命令推进到 accepted（#587 评分的前提）。 */
async function acceptedAssignment(marketplace: Marketplace) {
  const job = await openJob(marketplace);
  const assignment = await marketplace.grab("worker-1", job.id);
  openCheckInClock(job);
  await marketplace.checkIn("worker-1", assignment.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
    note: { text: "Fridge moved.", lang: "en" },
  });
  return marketplace.accept("requester-1", assignment.id);
}

/** 评分造数（#975：saveRating 要求 assignmentId 指向真实 Assignment，
 * 与 PG 外键一致）：另发一张单并让 worker-2 直接走仓库层 Grab——不经
 * 命令门面，不需要 worker-2 的资料与可见性，不传 limits 也不限并发。
 * 单被 claim 后是 grabbed、不出现在可抢列表里。同一用例内多次调用时
 * timeWindow 必须互不重叠（#479 同 Worker 重叠占单会被 claimJob 拒）。 */
async function claimedForRating(
  repo: InMemoryRepository,
  marketplace: Marketplace,
  requesterId: string,
  timeWindow: { start: Date; end: Date },
): Promise<Assignment> {
  const job = await marketplace.publishJob({
    requesterId,
    ...publishInput(),
    address: ADDRESS,
    timeWindow,
  });
  const claimed = await repo.claimJob(job.id, "worker-2", NOW);
  if (claimed === undefined) {
    throw new Error(`claimJob(${job.id}, worker-2) 意外返回 undefined`);
  }
  return claimed;
}

/** worker-1 的单走真实命令推进到第一次打回（#657 raiseDispute 用 input
 * 用例的公共起点）：disputes 传入时 Worker 命令接了第五个参数。 */
async function rejectedForDisputeRaise(
  repo: InMemoryRepository,
  marketplace: Marketplace,
  disputes?: Disputes,
): Promise<{ worker: Commands; assignmentId: string }> {
  await saveWorkerProfileFixture(repo, "worker-1");
  const requester = commandsFor(USERS.requester, marketplace);
  const worker = commandsFor(
    USERS.worker,
    marketplace,
    undefined,
    undefined,
    disputes,
  );
  const job = await requester.publishJob({
    ...publishInput(),
    address: ADDRESS,
  });
  const assignment = await worker.grab(job.id);
  openCheckInClock(job);
  await worker.checkIn(assignment.id, {
    beforePhotos: [withCapture("before-photo-bytes")],
  });
  await worker.submitCompletionEvidence(assignment.id, {
    photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
    note: { text: "Fridge moved.", lang: "en" },
  });
  const rejected = await requester.reject(assignment.id, {
    reason: { text: "Fridge door is scratched.", lang: "en" },
    photos: ["rejection-photo-bytes"],
  });
  return { worker, assignmentId: rejected.id };
}

/** worker-1 的单推进到 No-show 判定（withdrawn + noShowAt，#2619
 * raiseNoShowAppeal 用例的公共起点）：不 Check-in，拨过 Time Window
 * 开始 + 默认宽限 30 分钟（start 08:00Z → 截止 08:30Z），跑一轮
 * noShowRule（造法同 app/core/marketplace.test.ts）。disputes 传入时
 * Worker 命令接了第五个参数。 */
async function noShowJudgedForAppeal(
  repo: InMemoryRepository,
  marketplace: Marketplace,
  disputes?: Disputes,
): Promise<{ worker: Commands; assignmentId: string }> {
  await saveWorkerProfileFixture(repo, "worker-1");
  const requester = commandsFor(USERS.requester, marketplace);
  const worker = commandsFor(
    USERS.worker,
    marketplace,
    undefined,
    undefined,
    disputes,
  );
  const job = await requester.publishJob({
    ...publishInput(),
    address: ADDRESS,
  });
  const assignment = await worker.grab(job.id);
  activeClock.set(new Date("2026-12-09T08:30:00.000Z"));
  await noShowRule({ repo, notifier: new FakeNotifier() })(activeClock.now());
  const judged = await marketplace.getAssignment(assignment.id);
  if (judged?.status !== "withdrawn" || judged.noShowAt === undefined) {
    throw new Error("expected the assignment to be judged no-show");
  }
  return { worker, assignmentId: judged.id };
}

// 角色 × 命令矩阵：每个命令列出不得调用的角色，逐格断言 403。
// deny 在进 Marketplace 之前发生，参数随便给也到不了底层。
const FORBIDDEN_CELLS: Array<{
  command: keyof Commands;
  roles: UserRole[];
  call: (commands: Commands) => Promise<unknown>;
}> = [
  {
    command: "publishJob",
    roles: ["worker", "operator"],
    call: (c) => c.publishJob(publishInput()),
  },
  {
    command: "accept",
    roles: ["worker", "operator"],
    call: (c) => c.accept("assignment-1"),
  },
  {
    command: "reject",
    roles: ["worker", "operator"],
    call: (c) =>
      c.reject("assignment-1", {
        reason: { text: "Not clean.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      }),
  },
  {
    command: "grab",
    roles: ["requester", "operator"],
    call: (c) => c.grab("job-1"),
  },
  {
    command: "grabBlockerFor",
    roles: ["requester", "operator"],
    call: (c) => c.grabBlockerFor("job-1"),
  },
  {
    // 不存在的 assignmentId 照常 resolve undefined（不抛错）：403 只能
    // 来自角色检查（#2816）。
    command: "noShowDeadline",
    roles: ["requester", "operator"],
    call: (c) => c.noShowDeadline("assignment-1"),
  },
  {
    command: "checkIn",
    roles: ["requester", "operator"],
    call: (c) => c.checkIn("assignment-1", { beforePhotos: [withCapture("x")] }),
  },
  {
    command: "submitCompletionEvidence",
    roles: ["requester", "operator"],
    call: (c) =>
      c.submitCompletionEvidence("assignment-1", {
        photos: [withCapture("x"), withCapture("x")],
        note: { text: "done", lang: "en" },
      }),
  },
  {
    command: "raiseDispute",
    roles: ["requester", "operator"],
    call: (c) => c.raiseDispute("assignment-1"),
  },
  {
    command: "raiseNoShowAppeal",
    roles: ["requester", "operator"],
    call: (c) =>
      c.raiseNoShowAppeal("assignment-1", {
        text: "I was there on time.",
        lang: "en",
      }),
  },
  {
    command: "proposeVariation",
    roles: ["requester", "operator"],
    call: (c) =>
      c.proposeVariation("assignment-1", {
        amount: 5000,
        note: { text: "Extra parts.", lang: "en" },
      }),
  },
  {
    command: "withdrawAfterRejectedVariation",
    roles: ["requester", "operator"],
    call: (c) => c.withdrawAfterRejectedVariation("assignment-1"),
  },
  {
    command: "abandonAssignment",
    roles: ["requester", "operator"],
    call: (c) => c.abandonAssignment("assignment-1"),
  },
  {
    command: "approveVariation",
    roles: ["worker", "operator"],
    call: (c) => c.approveVariation("assignment-1"),
  },
  {
    command: "rejectVariation",
    roles: ["worker", "operator"],
    call: (c) => c.rejectVariation("assignment-1"),
  },
  {
    command: "rateRequester",
    roles: ["requester", "operator"],
    call: (c) => c.rateRequester("assignment-1", 4),
  },
  {
    command: "rateWorker",
    roles: ["worker", "operator"],
    call: (c) => c.rateWorker("assignment-1", 4),
  },
  {
    command: "myRating",
    roles: ["requester", "operator"],
    call: (c) => c.myRating("assignment-1"),
  },
  {
    command: "changeJobPrice",
    roles: ["worker", "operator"],
    call: (c) => c.changeJobPrice("job-1", 20_000),
  },
  {
    command: "abandonTopUp",
    roles: ["worker", "operator"],
    call: (c) => c.abandonTopUp("job-1"),
  },
  {
    command: "cancelJob",
    roles: ["worker", "operator"],
    call: (c) => c.cancelJob("job-1"),
  },
  {
    command: "reopenAfterNoShow",
    roles: ["worker", "operator"],
    call: (c) => c.reopenAfterNoShow("job-1"),
  },
  {
    command: "canReopenAfterNoShow",
    roles: ["worker", "operator"],
    call: (c) => c.canReopenAfterNoShow("job-1"),
  },
  {
    command: "reopenOptionsAfterNoShow",
    roles: ["worker", "operator"],
    call: (c) => c.reopenOptionsAfterNoShow("job-1"),
  },
  {
    command: "hideJob",
    roles: ["worker", "operator"],
    call: (c) => c.hideJob("job-1"),
  },
  {
    command: "runPayout",
    roles: ["requester", "worker"],
    call: (c) => c.runPayout(),
  },
  {
    command: "advanceToNow",
    roles: ["requester", "worker"],
    call: (c) => c.advanceToNow(),
  },
  {
    command: "listPayouts",
    roles: ["requester", "worker"],
    call: (c) => c.listPayouts(),
  },
  // 财务的三个只读查询（#1309）：空账本下都照常 resolve（不抛错），
  // 403 只能来自角色检查。
  {
    command: "previewPayout",
    roles: ["requester", "worker"],
    call: (c) => c.previewPayout(),
  },
  {
    command: "getPayoutBatch",
    roles: ["requester", "worker"],
    call: (c) => c.getPayoutBatch("no-such-batch"),
  },
  {
    command: "listPayoutLines",
    roles: ["requester", "worker"],
    call: (c) => c.listPayoutLines(),
  },
  // 登记转账结果的三个命令（#1440）：空账本下两个登记命令进 core 后抛
  // PayoutLineNotFoundError、只读查询返回空数组，403 只能来自角色检查。
  {
    command: "recordPayoutLineResult",
    roles: ["requester", "worker"],
    call: (c) =>
      c.recordPayoutLineResult("no-such-batch", {
        lineId: "no-such-line",
        outcome: "paid",
      }),
  },
  {
    command: "recordPayoutBatchResult",
    roles: ["requester", "worker"],
    call: (c) => c.recordPayoutBatchResult("no-such-batch", { outcome: "paid" }),
  },
  {
    command: "listPayoutLineResults",
    roles: ["requester", "worker"],
    call: (c) => c.listPayoutLineResults("no-such-batch"),
  },
  {
    command: "getLedger",
    roles: ["requester", "worker"],
    call: (c) => c.getLedger(),
  },
  {
    command: "listRecoveries",
    roles: ["requester", "worker"],
    call: (c) => c.listRecoveries(),
  },
  {
    command: "writeOffRecovery",
    roles: ["requester", "worker"],
    call: (c) => c.writeOffRecovery("worker-1", "10.00", "核销"),
  },
  {
    command: "collectRecovery",
    roles: ["requester", "worker"],
    call: (c) => c.collectRecovery("worker-1", "10.00", "收回"),
  },
  {
    command: "markRecoveryCollecting",
    roles: ["requester", "worker"],
    call: (c) => c.markRecoveryCollecting("worker-1", "催收中"),
  },
  {
    command: "listRegistrableRefundEntries",
    roles: ["requester", "worker"],
    call: (c) => c.listRegistrableRefundEntries("job-1"),
  },
  {
    // denyIfNotFinance 先挡角色：参数随便给也进不了 core。
    command: "registerExternalRefund",
    roles: ["requester", "worker"],
    call: (c) =>
      c.registerExternalRefund("job-1", "entry-1", "re_x", "登记", false),
  },
  {
    // worker-1 在 repo 里不存在：去掉角色检查后命令进 core 报
    // invalid_worker（不是 403），这条才会变红（守得住 denyIfNot 在最前）。
    command: "banWorker",
    roles: ["worker", "requester"],
    call: (c) => c.banWorker("worker-1", { reason: "No-shows", expiresAt: null }),
  },
  {
    // 同上：worker-1 不存在时去掉角色检查是 invalid_worker（不是 403）。
    command: "unbanWorker",
    roles: ["worker", "requester"],
    call: (c) => c.unbanWorker("worker-1", { reason: "Appeal accepted" }),
  },
  {
    // 空列表照常 resolve（不抛错）：403 只能来自角色检查。
    command: "listWorkersWithBan",
    roles: ["worker", "requester"],
    call: (c) => c.listWorkersWithBan(),
  },
  {
    // 同 listWorkersWithBan（#3805）：搜索词合法，没建 Worker 时空数组照常
    // resolve（不抛错）：403 只能来自角色检查。
    command: "searchWorkersWithBan",
    roles: ["worker", "requester"],
    call: (c) => c.searchWorkersWithBan("aroha"),
  },
  {
    // 同 banWorker：worker-1 不存在时去掉角色检查是 invalid_worker（不是 403）。
    command: "workerBanHistory",
    roles: ["worker", "requester"],
    call: (c) => c.workerBanHistory("worker-1"),
  },
  {
    // 同 workerBanHistory：worker-1 不存在时去掉角色检查是 invalid_worker
    // （不是 403），这条才会变红（#2820 Worker 详情页的 Reliability 明细）。
    command: "workerReliability",
    roles: ["worker", "requester"],
    call: (c) => c.workerReliability("worker-1"),
  },
  {
    command: "registerOrganization",
    roles: ["worker", "operator"],
    call: (c) =>
      c.registerOrganization({ name: "Acme", nzbn: "1234567890123" }),
  },
  {
    command: "addOrganizationMember",
    roles: ["worker", "operator"],
    call: (c) =>
      c.addOrganizationMember(
        "00000000-0000-0000-0000-000000000000",
        "021 000 0001",
      ),
  },
  {
    command: "removeOrganizationMember",
    roles: ["worker", "operator"],
    call: (c) =>
      c.removeOrganizationMember(
        "00000000-0000-0000-0000-000000000000",
        "requester-1",
      ),
  },
  {
    command: "setOrganizationMemberPaymentLimit",
    roles: ["worker", "operator"],
    call: (c) =>
      c.setOrganizationMemberPaymentLimit(
        "00000000-0000-0000-0000-000000000000",
        "requester-1",
        "50000",
      ),
  },
  {
    command: "revokeOrganizationMemberPaymentLimit",
    roles: ["worker", "operator"],
    call: (c) =>
      c.revokeOrganizationMemberPaymentLimit(
        "00000000-0000-0000-0000-000000000000",
        "requester-1",
      ),
  },
  {
    command: "startOrganizationPaymentMethodSetup",
    roles: ["worker", "operator"],
    call: (c) =>
      c.startOrganizationPaymentMethodSetup(
        "00000000-0000-0000-0000-000000000000",
      ),
  },
  {
    command: "getOrganizationPaymentMethodSummary",
    roles: ["worker", "operator"],
    call: (c) =>
      c.getOrganizationPaymentMethodSummary(
        "00000000-0000-0000-0000-000000000000",
      ),
  },
  {
    command: "confirmOrganizationPaymentMethodSetup",
    roles: ["worker", "operator"],
    call: (c) =>
      c.confirmOrganizationPaymentMethodSetup(
        "00000000-0000-0000-0000-000000000000",
        "seti_fake_1",
      ),
  },
  {
    command: "removeOrganizationPaymentMethod",
    roles: ["worker", "operator"],
    call: (c) =>
      c.removeOrganizationPaymentMethod(
        "00000000-0000-0000-0000-000000000000",
      ),
  },
  {
    // 空列表照常 resolve（不抛错）：403 只能来自角色检查（#2177）。
    command: "listMyOrganizations",
    roles: ["worker", "operator"],
    call: (c) => c.listMyOrganizations(),
  },
  {
    command: "listOrganizationJobs",
    roles: ["worker", "operator"],
    call: (c) => c.listOrganizationJobs("00000000-0000-0000-0000-000000000000"),
  },
  {
    command: "raiseWarrantyClaim",
    roles: ["worker", "operator"],
    call: (c) =>
      c.raiseWarrantyClaim("assignment-1", {
        text: "Leaking again.",
        lang: "en",
      }),
  },
  {
    // claim-1 不存在：input 合法（校验能过），去掉角色检查后命令会进
    // core 抛 WarrantyClaimAccessError（不是 403），这条才会变红
    //（守得住 denyIfNot 在最前，与 raiseWarrantyClaim 同款）。
    command: "raiseWarrantyDispute",
    roles: ["worker", "operator"],
    call: (c) =>
      c.raiseWarrantyDispute("claim-1", {
        statement: { text: "Refused but still leaking.", lang: "en" },
        photos: [],
      }),
  },
  {
    command: "confirmWarrantyRepair",
    roles: ["worker", "operator"],
    call: (c) => c.confirmWarrantyRepair("claim-1"),
  },
  {
    command: "acceptWarrantyClaim",
    roles: ["requester", "operator"],
    call: (c) => c.acceptWarrantyClaim("claim-1"),
  },
  {
    command: "refuseWarrantyClaim",
    roles: ["requester", "operator"],
    call: (c) => c.refuseWarrantyClaim("claim-1"),
  },
  {
    command: "submitWarrantyRepair",
    roles: ["requester", "operator"],
    call: (c) => c.submitWarrantyRepair("claim-1", { photos: [PNG_BYTES] }),
  },
  {
    command: "submitAssignedWarrantyRepair",
    roles: ["requester", "operator"],
    call: (c) => c.submitAssignedWarrantyRepair("claim-1"),
  },
  {
    command: "assignWarrantyRepair",
    roles: ["requester", "worker"],
    call: (c) => c.assignWarrantyRepair("claim-1", "worker-2", "80.00"),
  },
  {
    command: "cancelWarrantyRepair",
    roles: ["requester", "worker"],
    call: (c) => c.cancelWarrantyRepair("claim-1"),
  },
  {
    command: "submitWarrantyDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.submitWarrantyDisputeVerdict("claim-1", { kind: "reject" }),
  },
  {
    command: "confirmWarrantyDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.confirmWarrantyDisputeVerdict("claim-1", NOW),
  },
  {
    // claim-1 不存在：去掉角色检查后进 core 抛 WarrantyClaimAccessError
    //（不是 403），这条才会变红（守得住 denyIfNot 在最前，与
    // confirmWarrantyDisputeVerdict 同款）。
    command: "rejectWarrantyDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.rejectWarrantyDisputeVerdict("claim-1", NOW),
  },
  {
    command: "submitDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.submitDisputeVerdict("assignment-1", { kind: "payWorker" }),
  },
  {
    command: "orderDisputeRework",
    roles: ["requester", "worker"],
    call: (c) => c.orderDisputeRework("assignment-1"),
  },
  {
    // assignment-1 不存在：去掉角色检查后进 core 抛 DisputeStateError
    //（不是 403），这条才会变红（守得住 denyIfNot 在最前，与
    // orderDisputeRework 同款）。
    command: "resolveNoShowAppeal",
    roles: ["requester", "worker"],
    call: (c) => c.resolveNoShowAppeal("assignment-1", "noShowOverturned"),
  },
  {
    // requester-1 没有被标记：去掉角色检查后进 core 抛
    // BadFaithFlagStateError（不是 403），这条才会变红（守得住
    // denyIfNot 在最前，与 submitDisputeVerdict 同款）。
    command: "revokeBadFaithFlag",
    roles: ["requester", "worker"],
    call: (c) => c.revokeBadFaithFlag("requester-1", "flag was mistaken"),
  },
  {
    command: "escalateDispute",
    roles: ["worker", "operator"],
    call: (c) => c.escalateDispute("assignment-1"),
  },
  {
    command: "confirmDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.confirmDisputeVerdict("assignment-1"),
  },
  {
    // assignment-1 没有待确认裁决：去掉角色检查后进 core 抛
    // DisputeStateError（不是 403），这条才会变红（守得住
    // denyIfNotFinance 在最前，与 confirmDisputeVerdict 同款）。
    command: "rejectDisputeVerdict",
    roles: ["requester", "worker"],
    call: (c) => c.rejectDisputeVerdict("assignment-1"),
  },
  {
    command: "getJobContact",
    roles: ["requester", "operator"],
    call: (c) => c.getJobContact("job-1"),
  },
  {
    // job-1 不存在：去掉角色检查后命令返回 undefined 不抛错，
    // 这条才会变红（守得住 denyIfNot 在最前，与 getJobContact 同款）。
    command: "getJobAddress",
    roles: ["requester", "operator"],
    call: (c) => c.getJobAddress("job-1"),
  },
  {
    // job-1 不存在：去掉角色检查后命令返回 undefined 不抛错，
    // 这条才会变红（守得住 denyIfNot 在最前）。
    command: "getJobRequesterRating",
    roles: ["requester", "operator"],
    call: (c) => c.getJobRequesterRating("job-1"),
  },
  {
    // 空列表照常 resolve（不抛错）：403 只能来自角色检查，
    // 拿掉 denyIfNot 这条才会变红。
    command: "listOpenJobsWithRequesterRating",
    roles: ["requester", "operator"],
    call: (c) => c.listOpenJobsWithRequesterRating(),
  },
  {
    // 空列表照常 resolve（不抛错）：403 只能来自角色检查（#3088）。
    command: "listOpenJobsPageWithRequesterRating",
    roles: ["requester", "operator"],
    call: (c) =>
      c.listOpenJobsPageWithRequesterRating({ sort: "start", page: 1, pageSize: 3 }),
  },
  {
    // worker-1 不存在：去掉角色检查后命令返回 404（不是 403），
    // 这条才会变红（守得住 denyIfNot 在最前，与 getJobAddress 同款）。
    command: "markWorker",
    roles: ["worker", "operator"],
    call: (c) => c.markWorker("worker-1", "favorite"),
  },
  {
    // 同上：worker-1 不存在时去掉角色检查是 404，403 只能来自角色检查。
    command: "unmarkWorker",
    roles: ["worker", "operator"],
    call: (c) => c.unmarkWorker("worker-1"),
  },
  {
    // 空列表照常 resolve（不抛错）：403 只能来自角色检查。
    command: "listWorkerMarks",
    roles: ["worker", "operator"],
    call: (c) => c.listWorkerMarks(),
  },
];

describe("命令门面的角色收口", () => {
  it("角色 × 命令逐格断言：不属该角色的命令一律 403", async () => {
    const { marketplace, warrantyClaims, disputes } = setup();

    for (const { command, roles, call } of FORBIDDEN_CELLS) {
      for (const role of roles) {
        // 门面带全五个参数：让 403 只能来自角色检查（denyIfNot 在最前，
        // 拿掉它调用会进 core / 下层抛非 403，这条测试才守得住）。
        const commands = commandsFor(
          USERS[role],
          marketplace,
          undefined,
          warrantyClaims,
          disputes,
        );
        await expectForbidden(`${role} 调 ${command} 应被拒`, () =>
          call(commands),
        );
      }
    }
  });

  it("publishJob、accept：Requester 自己能走到底（发布 → 验收）", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const otherJob = await openJob(marketplace);

    const ownJob = await requester.publishJob(publishInput());
    expect(ownJob.status).toBe("open");
    const assignment = await marketplace.grab("worker-1", ownJob.id);
    openCheckInClock(ownJob);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    const accepted = await requester.accept(assignment.id);
    expect(accepted.status).toBe("accepted");
    expect(otherJob.status).toBe("open");
  });

  // 已有不能沿用的 pending Top-up 时 core 抛的错原样上抛，不映射成 400/403、
  // 不吞（#2119 代理验收，票面 Implementation guide）。
  it("changeJobPrice：core 抛 TopUpAlreadyPendingError 时命令原样上抛同一个错误", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    const pending = new TopUpAlreadyPendingError(ownJob.id, "topup-1");
    vi.spyOn(marketplace, "changeJobPrice").mockRejectedValueOnce(pending);

    await expect(requester.changeJobPrice(ownJob.id, 20_000)).rejects.toBe(
      pending,
    );
  });

  // #3201：opts.expectedPrice（页面确认时的旧价）原样透传给 Core 第 5
  // 参，并发落败时 Core 抛的 JobPriceChangedError 原样上抛（路由映射
  // 409），不映射成 400/403、不吞。
  it("changeJobPrice：opts.expectedPrice 透传给 Core 第 5 参，JobPriceChangedError 原样上抛", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    const stale = new JobPriceChangedError(ownJob.id, 10_000, 6_000);
    const spy = vi
      .spyOn(marketplace, "changeJobPrice")
      .mockRejectedValueOnce(stale);

    await expect(
      requester.changeJobPrice(ownJob.id, 7_000, { expectedPrice: 10_000 }),
    ).rejects.toSatisfy(isJobPriceChangedError);
    expect(spy).toHaveBeenCalledWith(
      "requester-1",
      ownJob.id,
      7_000,
      undefined,
      10_000,
    );
  });

  // #3827（CAN-024）：opts.expectedStatus（页面确认取消时看到的 Job 状态）
  // 原样透传给 Core 第 4 参，状态已被并发改过时 Core 抛的
  // JobStatusChangedError 原样上抛（路由映射 409），不映射成 400/403、不吞。
  // 命令层漏传第 4 参时 toHaveBeenCalledWith 变红。
  it("cancelJob：opts.expectedStatus 透传给 Core 第 4 参，JobStatusChangedError 原样上抛", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    const stale = new JobStatusChangedError(ownJob.id, "grabbed", "open");
    const spy = vi.spyOn(marketplace, "cancelJob").mockRejectedValueOnce(stale);

    await expect(
      requester.cancelJob(ownJob.id, { expectedStatus: "grabbed" }),
    ).rejects.toBe(stale);
    expect(spy).toHaveBeenCalledWith(
      "requester-1",
      ownJob.id,
      undefined,
      "grabbed",
    );
  });

  // 不带期望状态的调用（#3828 接入前的路由）：第 4 参是 undefined。
  it("cancelJob：不带 expectedStatus 时 Core 收到的第 4 参是 undefined（不传、行为不变）", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    const spy = vi.spyOn(marketplace, "cancelJob");

    const cancelled = await requester.cancelJob(ownJob.id, {
      expectedPrice: ownJob.price,
    });

    expect(cancelled.status).toBe("cancelled");
    expect(spy).toHaveBeenCalledWith(
      "requester-1",
      ownJob.id,
      ownJob.price,
      undefined,
    );
  });

  it("cancelJob、changeJobPrice：Requester 自己能走到底（发布 → 改价 → 取消）", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());

    const changed = changedJob(await requester.changeJobPrice(ownJob.id, 20_000));
    expect(changed.price).toBe(20_000);
    expect(changed.status).toBe("open");

    const cancelled = await requester.cancelJob(ownJob.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.price).toBe(20_000);
  });

  it("abandonTopUp：Requester 自己能走到底（pending 补付 → 放弃 → 再加价）", async () => {
    const { marketplace, repo, payments } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    // withInstantPayment 会把加价立即确认生效、造不出 pending，直接在
    // 仓库与网关里造一笔（口径同 marketplace.test.ts 的 seedPendingTopUp）
    const topUp = await repo.savePendingTopUp({
      jobId: ownJob.id,
      kind: "price_change",
      newPrice: 20_000,
      amount: 10_000,
      fee: 500,
    });
    const intent = await payments.createTopUpPaymentIntent({
      jobId: ownJob.id,
      topUpId: topUp.id,
      amount: 10_500,
    });
    await repo.setTopUpPaymentIntent(topUp.id, intent.id);

    await requester.abandonTopUp(ownJob.id);

    expect(await repo.getTopUp(topUp.id)).toMatchObject({ status: "void" });
    expect((await payments.getPaymentIntent(intent.id)).status).toBe(
      "canceled",
    );

    // 放弃解开了 pending 槽位：再加价不再卡在已作废的那笔上
    const changed = changedJob(await requester.changeJobPrice(ownJob.id, 20_000));
    expect(changed.price).toBe(20_000);
    expect(changed.status).toBe("open");
  });

  it("hideJob：Requester 能隐藏自己支付失败的单（#1413）；finance Operator 同样被拒", async () => {
    const { repo, marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const job = await repo.saveJob({
      requesterId: USERS.requester.id,
      title: "Move a sofa",
      description: { text: "Sofa move", lang: "en" },
      price: 8_000,
      timeWindow: validTimeWindow(),
      status: "paymentFailed",
      publishedAt: NOW,
    });

    await requester.hideJob(job.id);

    const stored = await marketplace.getJob(job.id);
    expect(stored?.status).toBe("paymentFailed");
    expect(stored?.hiddenAt).toBeInstanceOf(Date);

    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    await expectForbidden("finance Operator 调 hideJob 应被拒", () =>
      financeOperator.hideJob(job.id),
    );
  });

  it("reject：Requester 自己能打回（发布 → 交证 → 打回）；rejectedBy 是发单人本人（#3797）", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const ownJob = await requester.publishJob(publishInput());
    const assignment = await marketplace.grab("worker-1", ownJob.id);
    openCheckInClock(ownJob);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    const rejected = await requester.reject(assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejections).toHaveLength(1);
    // 个人单打回的操作成员是发单人本人（#3797）：个人单没有 Member，
    // rejectedBy 就是会话里的 user.id。
    expect(rejected.rejections[0]!.rejectedBy).toBe(USERS.requester.id);
  });

  it("reject：别的 Requester 调用走 Core 抛错（Assignment 级权限），不是 403", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const otherRequester: User = {
      ...USERS.requester,
      id: "requester-2",
    };
    const other = commandsFor(otherRequester, marketplace);
    const job = await requester.publishJob(publishInput());
    const assignment = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });

    // requester-2 角色对、但不是该 Assignment 的 Requester：Core 层抛错
    await expect(
      other.reject(assignment.id, {
        reason: { text: "Not mine.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      }),
    ).rejects.toThrow(/cannot be rejected/);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
  });

  it("grab、checkIn、submitCompletionEvidence：Worker 自己能走到底", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);

    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
    expect(assignment.workerId).toBe("worker-1");
    openCheckInClock(job);
    const checkedIn = await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    const submitted = await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    expect(submitted.status).toBe("evidenceSubmitted");
  });

  it("grab 带 expectedPrice 透传给 Core：改价后用旧价格 Grab 抛 priceChanged，Job 仍 open（#961）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    await marketplace.changeJobPrice("requester-1", job.id, 12_000);

    const rejection = await worker
      .grab(job.id, { expectedPrice: 10_000 })
      .then(
        () => {
          throw new Error("expected the stale-price grab to be rejected");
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

  it("raiseDispute：Worker 在首次打回后自己能发起 Dispute", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await requester.reject(assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    const disputed = await worker.raiseDispute(assignment.id);

    expect(disputed.status).toBe("disputed");
    expect(disputed.workerId).toBe("worker-1");
    expect(disputed.disputedAt).toEqual(CHECK_IN_OPEN_AT);
  });

  it("raiseDispute：别的 Worker 调用走 Core 抛错（Assignment 级权限），不是 403", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await requester.reject(assignment.id, {
      reason: { text: "Fridge door is scratched.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });

    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);
    await expect(other.raiseDispute(assignment.id)).rejects.toThrow(
      /cannot be disputed/,
    );
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "rejected",
    );
  });

  it("raiseDispute 带 input：说明与照片写进 Dispute 记录，照片 refs 能从照片仓库读到（#657 验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore, photos } = setup({
      sharePhotos: true,
    });
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
      disputes,
    );

    const disputed = await worker.raiseDispute(assignmentId, {
      statement: { text: "Scratch was there before I moved it.", lang: "en" },
      photos: ["dispute-photo-bytes"],
    });

    expect(disputed.status).toBe("disputed");
    const record = await disputeStore.get(assignmentId);
    expect(record?.raisedBy).toBe("worker-1");
    expect(record?.statement).toEqual({
      text: "Scratch was there before I moved it.",
      lang: "en",
    });
    // 照片真实落在照片仓库：ref 能读回上传的字节（与 marketplace 共用
    // 同一个仓库，ref 续着 marketplace 的计数）
    const ref = record?.photoRefs[0];
    const stored = ref === undefined ? undefined : await photos.get(ref);
    expect(stored && new TextDecoder().decode(stored.data)).toBe(
      "dispute-photo-bytes",
    );
  });

  it("raiseDispute 带 input：别的 Worker 发起、或已 disputed 后再次发起都抛错，不写记录、不上传照片（#787 审查）", async () => {
    const { repo, marketplace, disputes, disputeStore, disputePhotos } =
      setup();
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
      disputes,
    );
    const input = {
      statement: { text: "Scratch was there before.", lang: "en" },
      photos: ["dispute-photo-bytes"],
    };

    const other = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await expect(other.raiseDispute(assignmentId, input)).rejects.toThrow();
    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "rejected",
    );
    expect(await disputeStore.listAll()).toEqual([]);
    expect(disputePhotos.puts).toEqual([]);

    // 本人先不带 input 发起，再带 input 重复发起：第二次被挡，记录与照片都没有
    await worker.raiseDispute(assignmentId);
    await expect(worker.raiseDispute(assignmentId, input)).rejects.toThrow();
    expect(await disputeStore.listAll()).toEqual([]);
    expect(disputePhotos.puts).toEqual([]);
  });

  // ── raiseNoShowAppeal（#2619，Worker 对被判 No-show 的单申诉）────────

  const APPEAL_STATEMENT = {
    text: "I arrived at 08:10 but check-in kept failing.",
    lang: "en",
  };

  it("raiseNoShowAppeal：Worker 本人对已判 No-show 的单发起申诉，生成 kind = noShow 的 Dispute，Assignment 仍 withdrawn（验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    expect(await disputeStore.listAll()).toEqual([]);

    const record = await worker.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT);

    expect(record.kind).toBe("noShow");
    expect(record.raisedBy).toBe("worker-1");
    expect(record.statement).toEqual(APPEAL_STATEMENT);
    expect(record.photoRefs).toEqual([]);
    const stored = await disputeStore.listAll();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(record);
    // No-show 单停在 withdrawn、noShowAt 不动
    const after = await marketplace.getAssignment(assignmentId);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toBeDefined();
  });

  it("raiseNoShowAppeal：同一 No-show 重复申诉抛冲突，记录仍只有一条、statement 不被覆盖（验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    await worker.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT);

    await expect(
      worker.raiseNoShowAppeal(assignmentId, {
        text: "Second attempt overwrites?",
        lang: "en",
      }),
    ).rejects.toThrow();

    const stored = await disputeStore.listAll();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.statement).toEqual(APPEAL_STATEMENT);
  });

  // #2622 验收后续（#2667）：别的 Worker 拿这张单的 id 申诉，命令层按
  // 「不是本人」拒（写法照上面 raiseDispute 的 otherWorker 用例）——
  // 面向用户文案不透露该单存在（路由层收口成与不存在 id 同一个 404）。
  it("raiseNoShowAppeal：别的 Worker 用这张单的 id 申诉被拒，disputeStore.listAll() 为空", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    const otherWorker = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    await expect(
      otherWorker.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT),
    ).rejects.toThrow();

    expect(await disputeStore.listAll()).toEqual([]);
  });

  it("raiseNoShowAppeal：Disputes 没接进门面时 403，且 403 不留记录、不挡后续申诉（验收标准 2）", async () => {
    const { repo, marketplace, disputes } = setup();
    const { worker: unwired, assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
    );
    await expectForbidden("未接 disputes、合法输入", () =>
      unwired.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT),
    );
    // 403 无副作用：单子不动、之后接上 Disputes 照常发起
    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "withdrawn",
    );
    const wired = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const record = await wired.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT);
    expect(record.kind).toBe("noShow");
  });

  // ── 说明的恶意输入（验收标准 2，类别照 app/test/malicious-inputs.ts）：
  // 命令透传给 Core 的 validateDisputeStatement，以它的裁决为准（LF 多行
  // 正文放行、#1328）：拒的抛错且不写记录，放行的按归一后的值保存。
  async function expectAppealStatementFollowsValidator(value: unknown) {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    const verdict = (() => {
      try {
        return {
          accepted: true,
          parsed: validateDisputeStatement({ text: value, lang: "en" }),
        } as const;
      } catch {
        return { accepted: false } as const;
      }
    })();
    const outcome = await worker
      .raiseNoShowAppeal(assignmentId, { text: value as never, lang: "en" })
      .then(
        (record) => ({ record }),
        () => ({ rejected: true }),
      );

    if (!verdict.accepted) {
      expect(outcome).toEqual({ rejected: true });
      expect(await disputeStore.listAll()).toEqual([]);
      return;
    }
    expect(outcome).toEqual({
      record: expect.objectContaining({ statement: verdict.parsed }),
    });
    expect(await disputeStore.listAll()).toHaveLength(1);
  }

  it.each(controlChars)(
    "raiseNoShowAppeal 说明含控制字符（$label）：按 validateDisputeStatement 的裁决处理，拒的无 Dispute（验收标准 2）",
    async ({ value }) => expectAppealStatementFollowsValidator(value),
  );
  it.each(emptyAndLong)(
    "raiseNoShowAppeal 说明为空或超长（$label）：被拒、无 Dispute（验收标准 2）",
    async ({ value }) => expectAppealStatementFollowsValidator(value),
  );
  it.each(nonStrings)(
    "raiseNoShowAppeal 说明不是字符串（$label）：被拒、无 Dispute（验收标准 2）",
    async ({ value }) => expectAppealStatementFollowsValidator(value),
  );

  // ── resolveNoShowAppeal（#2691，Operator 裁定 No-show 误判申诉）──────

  it.each([
    { label: "general", operatorPermission: "general" as const },
    { label: "finance", operatorPermission: "finance" as const },
  ])(
    "$label Operator 能裁定 No-show 误判申诉（不动钱，ADR 0006）：verdict 写入、审计一条、账本不变（验收标准 3）",
    async ({ operatorPermission }) => {
      const { repo, marketplace, disputes, disputeStore, clock } = setup();
      const { assignmentId } = await noShowJudgedForAppeal(
        repo,
        marketplace,
        disputes,
      );
      const worker = commandsFor(
        USERS.worker,
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      await worker.raiseNoShowAppeal(assignmentId, APPEAL_STATEMENT);
      const ledgerBefore = (await repo.listLedgerEntries()).length;

      clock.advance(60_000);
      const operator = commandsFor(
        { ...USERS.operator, operatorPermission },
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      const resolved = await operator.resolveNoShowAppeal(
        assignmentId,
        "noShowOverturned",
      );

      expect(resolved).toMatchObject({
        assignmentId,
        noShowVerdict: "noShowOverturned",
        submittedBy: "operator-1",
        resolvedAt: clock.now(),
      });
      // 不动钱、不写账（Requester 已拿到的退款不追回，ADR 0022）
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
      // 审计恰好一条
      expect(disputeStore.allNoShowVerdictEvents()).toHaveLength(1);
      // 单子停在 withdrawn，noShowAt 不动
      const after = await marketplace.getAssignment(assignmentId);
      expect(after?.status).toBe("withdrawn");
      expect(after?.noShowAt).toBeDefined();
    },
  );

  it("resolveNoShowAppeal：Worker 与 Requester 调用被拒，记录、审计不动（验收标准 3）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    const appealed = await worker.raiseNoShowAppeal(
      assignmentId,
      APPEAL_STATEMENT,
    );
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const otherWorker = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    await expectForbidden("Requester 调 resolveNoShowAppeal 应被拒", () =>
      requester.resolveNoShowAppeal(assignmentId, "noShowOverturned"),
    );
    await expectForbidden("Worker 调 resolveNoShowAppeal 应被拒", () =>
      otherWorker.resolveNoShowAppeal(assignmentId, "noShowUpheld"),
    );

    // 403 无副作用：记录原样（还没裁过）、审计为空
    expect(await disputeStore.listAll()).toEqual([appealed]);
    expect(disputeStore.allNoShowVerdictEvents()).toEqual([]);
  });

  it("resolveNoShowAppeal：Disputes 没接进门面时 403，且 403 先于输入校验、不留记录（验收标准 3）", async () => {
    const { repo, marketplace, disputeStore } = setup();
    const { assignmentId } = await noShowJudgedForAppeal(repo, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);

    await expectForbidden("未接 disputes、合法输入", () =>
      operator.resolveNoShowAppeal(assignmentId, "noShowOverturned"),
    );
    await expectForbidden("未接 disputes、非法输入", () =>
      operator.resolveNoShowAppeal(assignmentId, "not-a-verdict"),
    );

    expect(await disputeStore.listAll()).toEqual([]);
  });

  it("resolveNoShowAppeal verdict 非白名单取值：core 抛 DisputeVerdictError 原样上抛，不留裁定（验收标准 3）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const appealed = await worker.raiseNoShowAppeal(
      assignmentId,
      APPEAL_STATEMENT,
    );
    const operator = commandsFor(
      USERS.operator,
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    await expect(
      operator.resolveNoShowAppeal(assignmentId, "overturned"),
    ).rejects.toBeInstanceOf(DisputeVerdictError);

    expect(await disputeStore.listAll()).toEqual([appealed]);
    expect(disputeStore.allNoShowVerdictEvents()).toEqual([]);
  });

  it("resolveNoShowAppeal：记录还没申诉过时 core 抛 DisputeStateError 原样上抛（验收标准 3）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { assignmentId } = await noShowJudgedForAppeal(
      repo,
      marketplace,
      disputes,
    );
    const operator = commandsFor(
      USERS.operator,
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    await expect(
      operator.resolveNoShowAppeal(assignmentId, "noShowOverturned"),
    ).rejects.toBeInstanceOf(DisputeStateError);

    expect(await disputeStore.listAll()).toEqual([]);
    expect(disputeStore.allNoShowVerdictEvents()).toEqual([]);
  });

  it("submitWarrantyDisputeVerdict：WarrantyClaims 没接进门面时 Operator 也 403，且 403 先于输入校验（#1337）", async () => {
    const { marketplace } = setup();
    for (const user of [
      { ...USERS.operator, operatorPermission: "general" as const },
      { ...USERS.operator, operatorPermission: "finance" as const },
    ]) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden("未接 warrantyClaims、合法输入", () =>
        commands.submitWarrantyDisputeVerdict("claim-1", { kind: "reject" }),
      );
      await expectForbidden("未接 warrantyClaims、非法输入", () =>
        commands.submitWarrantyDisputeVerdict("claim-1", null as never),
      );
    }
  });

  it("raiseDispute 带 input 但 Disputes 没接进门面时 403，不带 input 的旧调用照常（#657 验收标准 1）", async () => {
    const { repo, marketplace } = setup();
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
    );
    await expectForbidden("带 input、未接 disputes", () =>
      worker.raiseDispute(assignmentId, {
        statement: { text: "Scratch was there.", lang: "en" },
      }),
    );
    // 403 不产生副作用：单子仍在 rejected，之后不带 input 照常发起
    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "rejected",
    );
    const disputed = await worker.raiseDispute(assignmentId);
    expect(disputed.status).toBe("disputed");
  });

  it("raiseDispute 带不合法 input：校验先于推进——Assignment 仍 rejected、无 Dispute 记录、照片仓库无写入（#657 验收标准 2）", async () => {
    const { repo, marketplace, disputes, disputeStore, disputePhotos } =
      setup();
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
      disputes,
    );

    // 说明带控制字符、照片超 5 张各挡一次（恶意输入类别的代表，完整
    // 类别在 app/core/dispute.test.ts 的 validateDisputeRaiseInput）
    await expect(
      worker.raiseDispute(assignmentId, {
        statement: { text: "scratch\twas there", lang: "en" },
      }),
    ).rejects.toThrow(/control characters/);
    await expect(
      worker.raiseDispute(assignmentId, {
        statement: { text: "ok", lang: "en" },
        photos: ["1", "2", "3", "4", "5", "6"],
      }),
    ).rejects.toThrow(/must not exceed 5/);

    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "rejected",
    );
    expect(await disputeStore.listAll()).toEqual([]);
    expect(disputePhotos.puts).toEqual([]);
  });

  it("raiseDispute 不带 input：单子进 disputed 但不写 Dispute 记录（#657 验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
      disputes,
    );

    const disputed = await worker.raiseDispute(assignmentId);

    expect(disputed.status).toBe("disputed");
    expect(await disputeStore.get(assignmentId)).toBeUndefined();
  });

  it("48 小时自动 Dispute 进 disputed 后没有 Dispute 记录（说明只随 Worker 主动发起写入，#657 验收标准 1）", async () => {
    const { repo, marketplace, clock, disputeStore } = setup();
    const { assignmentId } = await rejectedForDisputeRaise(repo, marketplace);

    clock.advance(48 * 3600_000 + 60_000);
    const operator = commandsFor(USERS.operator, marketplace);
    await operator.advanceToNow();

    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "disputed",
    );
    expect(await disputeStore.listAll()).toEqual([]);
  });

  it("Requester 第二次打回进入 disputed 后没有 Dispute 记录（Requester 的说明沿用打回理由与照片，#657 验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const { worker, assignmentId } = await rejectedForDisputeRaise(
      repo,
      marketplace,
      disputes,
    );
    const requester = commandsFor(USERS.requester, marketplace);

    // Worker 返工：从 rejected 重交完工证据，Requester 再次打回
    await worker.submitCompletionEvidence(assignmentId, {
      photos: [withCapture("after-photo-bytes-rework-1"), withCapture("after-photo-bytes-rework-2")],
      note: { text: "Fridge moved again.", lang: "en" },
    });
    const secondRejected = await requester.reject(assignmentId, {
      reason: { text: "Still scratched.", lang: "en" },
      photos: ["second-rejection-photo-bytes"],
    });

    expect(secondRejected.status).toBe("disputed");
    expect((await marketplace.getAssignment(assignmentId))?.status).toBe(
      "disputed",
    );
    expect(await disputeStore.listAll()).toEqual([]);
  });

  it("proposeVariation：Worker 在 checkedIn 的自己单上能提出，追加一条 pending Variation（#399）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const proposed = await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });

    expect(proposed.status).toBe("checkedIn");
    expect(proposed.variations).toHaveLength(1);
    expect(proposed.variations[0]).toMatchObject({
      amount: 5000,
      status: "pending",
      note: { text: "Tap needs replacing.", lang: "en" },
    });
  });

  it("proposeVariation：别的 Worker 调用走 Core 抛错（Assignment 级权限），不是 403", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });

    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);
    await expect(
      other.proposeVariation(assignment.id, {
        amount: 5000,
        note: { text: "Not my assignment.", lang: "en" },
      }),
    ).rejects.toThrow(/cannot receive a variation/);
    // 失败路径无副作用：variations 仍为空、状态不变。
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.variations).toEqual([]);
    expect(stored?.status).toBe("checkedIn");
  });

  it("withdrawAfterRejectedVariation：别的 Worker 调用走 Core 抛错（Assignment 级权限），不是 403", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    // 免责退出的前提：最后一条 Variation 已被拒。
    await requester.rejectVariation(assignment.id);

    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);
    await expect(
      other.withdrawAfterRejectedVariation(assignment.id),
    ).rejects.toThrow(/cannot be withdrawn from/);
    // 失败路径无副作用：状态不变、不记账（Refund 不落账）。
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("checkedIn");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });

  it("approveVariation：Requester 自己能批准（提出 → 批准，Fake 网关立即到账，账本两笔）（#401、#2186）", async () => {
    const { repo, marketplace, payments } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });

    const approved = await requester.approveVariation(assignment.id);

    // Fake 网关下批准立即到账（#693）：返回 approved。
    if (approved.kind !== "approved") {
      throw new Error(`expected approved, got ${approved.kind}`);
    }
    // 批准不动 Assignment 状态（仍是 checkedIn，等 Worker 提交完工），
    // 最后一条 Variation 变 approved。
    expect(approved.assignment.status).toBe("checkedIn");
    expect(approved.assignment.variations).toHaveLength(1);
    expect(approved.assignment.variations[0]).toMatchObject({
      status: "approved",
    });
    // 不扣款（#2186：批准只记待补付，补付走 Top-up 的 PI）。
    // 账本两笔：Variation 进 SECURED、Variation Service Fee 进 FEE
    //（到账由 confirmTopUp 记，#2185）。
    const memos = (await repo.listLedgerEntries()).map((e) => e.memo);
    expect(memos.filter((m) => m === "Variation")).toHaveLength(1);
    expect(memos.filter((m) => m === "Variation Service Fee")).toHaveLength(1);
  });

  it("rejectVariation：Requester 自己能拒绝（提出 → 拒绝，不扣款、不记账）（#401）", async () => {
    const { repo, marketplace, payments } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const rejected = await requester.rejectVariation(assignment.id);

    expect(rejected.status).toBe("checkedIn");
    expect(rejected.variations).toHaveLength(1);
    expect(rejected.variations[0]).toMatchObject({ status: "rejected" });
    // 拒绝不动钱：不扣款、不记账（ADR 0004：Grab 之后 Service Fee 不退）。
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("rateRequester：Worker 在自己 accepted 的单上给 Requester 评分，落一行、状态不变（#587）", async () => {
    const { repo, marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    const assignment = await acceptedAssignment(marketplace);

    await worker.rateRequester(assignment.id, 4);

    // count=1 且 average=4：恰好一行、分数 4，记在该 Job 的 Requester
    //（requester-1）名下——评的是 worker 方（Requester 方评会记到
    // worker-1 名下）。
    await expect(repo.ratingSummaryFor("requester-1")).resolves.toEqual({
      average: 4,
      count: 1,
    });
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
  });

  it("rateRequester：不是本单 Worker 或单不存在 → 404，不写库（#587）", async () => {
    const { repo, marketplace } = setup();
    const assignment = await acceptedAssignment(marketplace);
    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);

    await expectStatus("别的 Worker 调 rateRequester", 404, () =>
      other.rateRequester(assignment.id, 4),
    );
    await expectStatus("单不存在", 404, () =>
      commandsFor(USERS.worker, marketplace).rateRequester(
        "assignment-does-not-exist",
        4,
      ),
    );
    await expect(repo.ratingSummaryFor("requester-1")).resolves.toEqual({
      average: null,
      count: 0,
    });
  });

  it("rateWorker：Requester 在自己已验收的单上给 Worker 评分，落一行、状态不变（#590）", async () => {
    const { repo, marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const assignment = await acceptedAssignment(marketplace);

    await requester.rateWorker(assignment.id, 4);

    // 落下的一行：requester 方（raterSide requester、raterId 是 Job 的
    // requesterId）、被评方是该 Assignment 的 workerId（#590 验收标准 1）。
    const stored = await repo.getRating(assignment.id, "requester");
    expect(stored).toMatchObject({
      score: 4,
      raterId: "requester-1",
      rateeId: "worker-1",
    });
    // count=1 且 average=4：恰好一行、分数 4，记在 worker-1 名下
    //（Worker 方评才会记到 requester-1 名下）。
    await expect(repo.ratingSummaryFor("worker-1")).resolves.toEqual({
      average: 4,
      count: 1,
    });
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "accepted",
    );
  });

  it("rateWorker：不是本单 Requester 或单不存在 → 404，不写库（#590）", async () => {
    const { repo, marketplace } = setup();
    const assignment = await acceptedAssignment(marketplace);
    const other = commandsAs(marketplace, "requester", "requester-2");

    await expectStatus("别的 Requester 调 rateWorker", 404, () =>
      other.rateWorker(assignment.id, 4),
    );
    // 归属门在 core 的分数校验之前：别人的单连非法分数也是 404（路由
    // 层不会把它映射成 400，#590 验收标准 2）。
    await expectStatus("别的 Requester 带非法分数调 rateWorker", 404, () =>
      other.rateWorker(assignment.id, 0),
    );
    await expectStatus("单不存在", 404, () =>
      commandsFor(USERS.requester, marketplace).rateWorker(
        "assignment-does-not-exist",
        4,
      ),
    );
    await expect(repo.ratingSummaryFor("worker-1")).resolves.toEqual({
      average: null,
      count: 0,
    });
  });

  it("myRating：本单 Worker 未评分得 null、评后得分数；别的 Worker 或单不存在 → 404（#589）", async () => {
    const { repo, marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    const assignment = await acceptedAssignment(marketplace);
    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);

    // 未评分：null；评分后：只返回数字（不带 Rating 对象 / raterId /
    // rateeId，#588 验收要求）。
    await expect(worker.myRating(assignment.id)).resolves.toBeNull();
    await worker.rateRequester(assignment.id, 4);
    await expect(worker.myRating(assignment.id)).resolves.toBe(4);

    // 归属门在 getRating 之前（getRating 本身不鉴权）：别人的单与不存在
    // 的 id 同 404。
    await expectStatus("别的 Worker 调 myRating", 404, () =>
      other.myRating(assignment.id),
    );
    await expectStatus("单不存在", 404, () =>
      worker.myRating("assignment-does-not-exist"),
    );
    // 别人的查询不写库（评分仍只有本单 Worker 那一行）。
    await expect(repo.ratingSummaryFor("requester-1")).resolves.toEqual({
      average: 4,
      count: 1,
    });
  });

  // #734 的评论要求：命令层把 Core 的 RatingRejectedError 原样透传
  //（路由按 code 映射 404 / 409 / 400），两个命令 × 两种错误码各一条。
  it("rateRequester：状态不可评 → RatingRejectedError notAccepted 原样抛出", async () => {
    const { marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);

    await expectRatingRejected("notAccepted", () =>
      worker.rateRequester(grabbed.id, 4),
    );
  });

  it("rateRequester：重复评分 → RatingRejectedError alreadyRated 原样抛出", async () => {
    const { marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    const assignment = await acceptedAssignment(marketplace);
    await worker.rateRequester(assignment.id, 4);

    await expectRatingRejected("alreadyRated", () =>
      worker.rateRequester(assignment.id, 5),
    );
  });

  it("rateWorker：状态不可评 → RatingRejectedError notAccepted 原样抛出", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const job = await openJob(marketplace);
    const grabbed = await marketplace.grab("worker-1", job.id);

    await expectRatingRejected("notAccepted", () =>
      requester.rateWorker(grabbed.id, 4),
    );
  });

  it("rateWorker：重复评分 → RatingRejectedError alreadyRated 原样抛出", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const assignment = await acceptedAssignment(marketplace);
    await requester.rateWorker(assignment.id, 4);

    await expectRatingRejected("alreadyRated", () =>
      requester.rateWorker(assignment.id, 5),
    );
  });

  // #592：Worker 查可见 Job 的 Requester 评分汇总。评分直接落仓库造数
  //（Assignment 用 claimedForRating 真实建出来），命令只做角色、可见性
  // 和聚合透传。
  it("getJobRequesterRating：可见 Job 返回 Requester 的 { average, count }，键只有这两个；无评分 { average: null, count: 0 }（#592）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);

    // 无评分：{ average: null, count: 0 }，键只有 average / count。
    const empty = await worker.getJobRequesterRating(job.id);
    expect(Object.keys(empty ?? {}).sort()).toEqual(["average", "count"]);
    expect(empty).toEqual({ average: null, count: 0 });

    // 两条评分（不同 Assignment，时间窗错开）：平均 4.5、count 2。
    const first = await claimedForRating(repo, marketplace, "requester-1", {
      start: new Date("2026-12-09T13:00:00.000Z"),
      end: new Date("2026-12-09T17:00:00.000Z"),
    });
    const second = await claimedForRating(repo, marketplace, "requester-1", {
      start: new Date("2026-12-09T18:00:00.000Z"),
      end: new Date("2026-12-09T22:00:00.000Z"),
    });
    await repo.saveRating({
      assignmentId: first.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: NOW,
    });
    await repo.saveRating({
      assignmentId: second.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 5,
      createdAt: NOW,
    });
    await expect(worker.getJobRequesterRating(job.id)).resolves.toEqual({
      average: 4.5,
      count: 2,
    });
  });

  it("getJobRequesterRating：Organization 名下的 Job 返回该 Organization 的聚合评分（#592）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    // requesterId 直接给 orgId（ADR 0007：Organization 名下的 Job
    // requesterId 就是 orgId，不用 publishedBy），评分也记在 orgId 名下。
    const job = await marketplace.publishJob({
      requesterId: "org-1",
      ...publishInput(),
      address: ADDRESS,
    });
    // 评分的 Assignment 也从 org-1 名下的单 claim 来，保持语义一致。
    const assignment = await claimedForRating(repo, marketplace, "org-1", {
      start: new Date("2026-12-09T13:00:00.000Z"),
      end: new Date("2026-12-09T17:00:00.000Z"),
    });
    await repo.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "org-1",
      score: 4,
      createdAt: NOW,
    });
    await expect(worker.getJobRequesterRating(job.id)).resolves.toEqual({
      average: 4,
      count: 1,
    });
  });

  it("getJobRequesterRating：Job 不可见或不存在 → undefined，不查评分（#592）", async () => {
    const { repo, marketplace } = setup();
    // 没存 Worker 资料：对所有 Job 不可见（#387）。
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    const summary = vi.spyOn(repo, "ratingSummaryFor");

    await expect(
      worker.getJobRequesterRating(job.id),
    ).resolves.toBeUndefined();
    await expect(
      worker.getJobRequesterRating("job-does-not-exist"),
    ).resolves.toBeUndefined();
    // 不可见与不存在都不进评分查询，不泄露 Job 存不存在。
    expect(summary).not.toHaveBeenCalled();
  });

  // #711（#592 验收）：下面两条原先只靠 getJob 的用例（#581 状态过滤、
  // #387 本单 Worker 例外）间接覆盖，getJobRequesterRating 自己的用例
  // 在变异下仍是绿的。都先建 Worker 资料并用带地址的 openJob，测的才
  // 是对应的那条可见性规则，不是 Service Area 过滤。
  it.each(["pendingPayment", "paymentFailed"] as const)(
    "%s 的 Job：getJobRequesterRating 返回 undefined，不查评分（#581、#711）",
    async (status) => {
      const { repo, marketplace } = setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const worker = commandsFor(USERS.worker, marketplace);
      const published = await openJob(marketplace, true);
      const job = await repo.updateJob({ ...published, status });
      // 先存一条评分：若可见性漏了状态过滤，会返回聚合而不是 undefined。
      const assignment = await claimedForRating(
        repo,
        marketplace,
        "requester-1",
        {
          start: new Date("2026-12-09T13:00:00.000Z"),
          end: new Date("2026-12-09T17:00:00.000Z"),
        },
      );
      await repo.saveRating({
        assignmentId: assignment.id,
        raterSide: "worker",
        raterId: "worker-2",
        rateeId: "requester-1",
        score: 4,
        createdAt: NOW,
      });
      const summary = vi.spyOn(repo, "ratingSummaryFor");

      await expect(
        worker.getJobRequesterRating(job.id),
      ).resolves.toBeUndefined();
      // 不可见不进评分查询，不泄露 Job 存不存在。
      expect(summary).not.toHaveBeenCalled();
    },
  );

  it("getJobRequesterRating：本单 Worker Grab 之后改了 Service Area，仍能拿到 Requester 的评分（#387、#711）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    await worker.grab(job.id);

    // Grab 后挪到 Christchurch：评分命令不受 Service Area 过滤。
    await saveWorkerProfileFixture(repo, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    // 被测单已被 worker-1 Grab：评分的 Assignment 用 worker-2 另种一张。
    const assignment = await claimedForRating(repo, marketplace, "requester-1", {
      start: new Date("2026-12-09T13:00:00.000Z"),
      end: new Date("2026-12-09T17:00:00.000Z"),
    });
    await repo.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: NOW,
    });
    // 断言非空评分：无评分时返回 { average: null, count: 0 }，也是 defined。
    await expect(worker.getJobRequesterRating(job.id)).resolves.toEqual({
      average: 4,
      count: 1,
    });
  });

  // #490：可抢列表卡片显示 Requester 评分。命令返回可见 Job + 每张单
  // Requester 的聚合（键只有 average / count，同 getJobRequesterRating）；
  // 同一 Requester 名下多张单只查一次评分（loader 不逐卡重复查）。
  it("listOpenJobsWithRequesterRating：可见 Job 带 Requester 的 { average, count }，键只有这两个；无评分 { average: null, count: 0 }；同一 Requester 只查一次（#490）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    const summarySingle = vi.spyOn(repo, "ratingSummaryFor");
    const summaryBatch = vi.spyOn(repo, "ratingSummariesFor");

    // 无评分：{ average: null, count: 0 }，键只有 average / count。
    const empty = await worker.listOpenJobsWithRequesterRating();
    expect(empty).toHaveLength(1);
    expect(empty[0].job.id).toBe(job.id);
    expect(Object.keys(empty[0].requesterRating).sort()).toEqual([
      "average",
      "count",
    ]);
    expect(empty[0].requesterRating).toEqual({ average: null, count: 0 });

    // 两条评分（不同 Assignment，时间窗错开）：平均 4.5、count 2。
    // 为评分另发的单 claim 后是 grabbed，不进下面的可抢列表断言。
    const first = await claimedForRating(repo, marketplace, "requester-1", {
      start: new Date("2026-12-09T13:00:00.000Z"),
      end: new Date("2026-12-09T17:00:00.000Z"),
    });
    const second = await claimedForRating(repo, marketplace, "requester-1", {
      start: new Date("2026-12-09T18:00:00.000Z"),
      end: new Date("2026-12-09T22:00:00.000Z"),
    });
    await repo.saveRating({
      assignmentId: first.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 4,
      createdAt: NOW,
    });
    await repo.saveRating({
      assignmentId: second.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "requester-1",
      score: 5,
      createdAt: NOW,
    });
    const rated = await worker.listOpenJobsWithRequesterRating();
    expect(rated[0].requesterRating).toEqual({ average: 4.5, count: 2 });

    // 同一 Requester 名下再发一张（时间窗错开）：两张卡都有评分，本页
    // 评分聚合批量查一次（#3357：去重在每次命令调用内，前两次调用的
    // 计数先清掉），不再逐个 ratingSummaryFor。
    await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    summarySingle.mockClear();
    summaryBatch.mockClear();
    const two = await worker.listOpenJobsWithRequesterRating();
    expect(two).toHaveLength(2);
    expect(two.map((row) => row.requesterRating)).toEqual([
      { average: 4.5, count: 2 },
      { average: 4.5, count: 2 },
    ]);
    expect(summaryBatch).toHaveBeenCalledTimes(1);
    expect(summaryBatch).toHaveBeenCalledWith(["requester-1"]);
    expect(summarySingle).toHaveBeenCalledTimes(0);
  });

  it("listOpenJobsWithRequesterRating：Organization 名下的 Job 返回该 Organization 的聚合评分（#490）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    // requesterId 直接给 orgId（ADR 0007：Organization 名下的 Job
    // requesterId 就是 orgId），评分也记在 orgId 名下。
    await marketplace.publishJob({
      requesterId: "org-1",
      ...publishInput(),
      address: ADDRESS,
    });
    // 评分的 Assignment 也从 org-1 名下的单 claim 来，保持语义一致。
    const assignment = await claimedForRating(repo, marketplace, "org-1", {
      start: new Date("2026-12-09T13:00:00.000Z"),
      end: new Date("2026-12-09T17:00:00.000Z"),
    });
    await repo.saveRating({
      assignmentId: assignment.id,
      raterSide: "worker",
      raterId: "worker-2",
      rateeId: "org-1",
      score: 4,
      createdAt: NOW,
    });
    await expect(worker.listOpenJobsWithRequesterRating()).resolves.toEqual([
      {
        job: expect.objectContaining({ requesterId: "org-1" }),
        requesterRating: { average: 4, count: 1 },
        // #1828：地址样例（ADDRESS）与 worker-1 常驻同 suburb，距离 0。
        toJobKm: 0,
      },
    ]);
  });

  it("listOpenJobsWithRequesterRating：不可见 Job 不出现在结果里，也不查评分（#490）", async () => {
    const { repo, marketplace } = setup();
    // 没存 Worker 资料：对所有 Job 不可见（#387）。
    const worker = commandsFor(USERS.worker, marketplace);
    await openJob(marketplace, true);
    const summary = vi.spyOn(repo, "ratingSummaryFor");

    await expect(
      worker.listOpenJobsWithRequesterRating(),
    ).resolves.toEqual([]);
    expect(summary).not.toHaveBeenCalled();
  });

  // #3088（STR-017 1/2）：命令层分页——可见单先过滤、再排序、再切页，
  // 评分只查本页涉及的 Requester。7 张可见单 + 2 张不可见（一张 Category
  // 不匹配、一张被 Block），pageSize 3 切三页；两种排序下各页拼起来都
  // 与全量结果调 sortOpenJobs 的顺序一致；page 越界压回最后一页。
  it("listOpenJobsPageWithRequesterRating：可见单先排序再切页，评分只查本页的 Requester，不可见单任何一页都不出现（#3088）", async () => {
    const { repo, marketplace } = setup();
    // markWorker 要求目标存在（找不到 Worker 账号 404），先建账号；
    // 资料只订阅 general-repair：Category 不匹配用 gardening 的单。
    await createWorker(repo, "worker-1", "+64210000002");
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: ["car", "ute"],
    });
    const worker = commandsFor(USERS.worker, marketplace);
    const requester3 = commandsAs(marketplace, "requester", "requester-3");
    // 7 张可见单（requester-1 四张、requester-2 三张）：suburb 互不相同、
    // 都在 50km 半径内（toJobKm 各不相同，sort=distance 区分得开）。
    // 发布顺序（= 门面去重后的原顺序）、开始时间序、距离序三者互不一致：
    // 去掉排序、或切成页再排序的写法，下面的顺序断言都会变红。
    const seeds = [
      // [suburb, 开始时间偏移（小时）, requester]（km 为到 Ōtāhuhu 的距离）
      ["Ōtāhuhu", 18, "requester-1"], // 0
      ["Ponsonby", 6, "requester-1"], // 14.01
      ["Manurewa", 30, "requester-2"], // 9.63
      ["Remuera", 12, "requester-1"], // 8.19
      ["Onehunga", 36, "requester-2"], // 5.51
      ["Papatoetoe", 24, "requester-1"], // 3.79
      ["Mount Wellington", 0, "requester-2"], // 3.48
    ] as const;
    const publishedIds: string[] = [];
    for (const [i, [suburb, offsetHours, requesterId]] of seeds.entries()) {
      const start = new Date(
        new Date("2026-12-09T08:00:00.000Z").getTime() + offsetHours * 3600_000,
      );
      const job = await marketplace.publishJob({
        requesterId,
        ...publishInput(),
        categoryId: "general-repair",
        address: {
          street: `${i + 1} Test St`,
          suburb,
          city: "Auckland",
          postcode: "1060",
        },
        timeWindow: {
          start,
          end: new Date(start.getTime() + 4 * 3600_000),
        },
      });
      publishedIds.push(job.id);
    }
    // 不可见 1：Category 不匹配（worker-1 只订阅 general-repair）。
    const wrongCategory = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      categoryId: "gardening",
      address: ADDRESS,
    });
    // 不可见 2：requester-3 的单（其余可见条件都满足），发单方标 Block。
    const blocked = await requester3.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
    });
    await requester3.markWorker("worker-1", "block");
    // 前置：两张不可见单都在库里、且是 open（过滤不是因为单不存在）。
    expect(await repo.getJob(wrongCategory.id)).toMatchObject({
      status: "open",
    });
    expect(await repo.getJob(blocked.id)).toMatchObject({ status: "open" });

    const summarySingle = vi.spyOn(repo, "ratingSummaryFor");
    const summaryBatch = vi.spyOn(repo, "ratingSummariesFor");
    const pageSize = 3;
    // 基准序列：全量版（旧方法，行为不变）结果调同一份 sortOpenJobs
    // （sortOpenJobs 不改入参，同一份全量结果排两次）。
    const full = await worker.listOpenJobsWithRequesterRating();
    const baseline = {
      start: sortOpenJobs(full, "start").map((row) => row.job.id),
      distance: sortOpenJobs(full, "distance").map((row) => row.job.id),
    };
    // 基准互不相同、也都不等于发布顺序：种子或 suburb 表一变这里先红，
    // 下面的页序断言才区分得开排序（#1101：断言要能失败）。
    expect(baseline.start).not.toEqual(baseline.distance);
    expect(baseline.start).not.toEqual(publishedIds);
    expect(baseline.distance).not.toEqual(publishedIds);
    for (const sort of ["start", "distance"] as const) {
      const expectedIds = baseline[sort];
      expect(expectedIds).toHaveLength(7);
      const collected: string[] = [];
      let page = 0;
      while (collected.length < 7) {
        page += 1;
        summarySingle.mockClear();
        summaryBatch.mockClear();
        const result = await worker.listOpenJobsPageWithRequesterRating({
          sort,
          page,
          pageSize,
        });
        expect(result.total).toBe(7);
        expect(result.page).toBe(page);
        expect(result.pageSize).toBe(pageSize);
        // 本页张数：7 张按 pageSize 3 切三页是 3、3、1。
        expect(result.rows).toHaveLength(
          Math.min(pageSize, 7 - (page - 1) * pageSize),
        );
        // 不可见的单任何一页都不出现。
        expect(result.rows.map((row) => row.job.id)).not.toContain(
          wrongCategory.id,
        );
        expect(result.rows.map((row) => row.job.id)).not.toContain(
          blocked.id,
        );
        // 评分汇总只查本页涉及的 Requester（#3357：去重后一条批量查询，
        // 不再逐个）：调用参数恰好是本页行的 requesterId 去重集合。
        const pageRequesters = [
          ...new Set(result.rows.map((row) => row.job.requesterId)),
        ];
        expect(summaryBatch).toHaveBeenCalledTimes(1);
        expect([...summaryBatch.mock.calls[0]![0]].sort()).toEqual(
          [...pageRequesters].sort(),
        );
        expect(summarySingle).toHaveBeenCalledTimes(0);
        collected.push(...result.rows.map((row) => row.job.id));
      }
      // 各页拼起来与全量排序一致（先排序再切页，不是切页再排序）。
      expect(collected).toEqual(expectedIds);
      // 恰好三页：3、3、1。
      expect(page).toBe(3);
    }

    // page 越界压回最后一页：返回第 3 页（只剩 1 张），page 回报 3；
    // page 压到下界：0 / 负数回第 1 页。
    const sortedIds = baseline.start;
    const last = await worker.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 99,
      pageSize,
    });
    expect(last.page).toBe(3);
    expect(last.rows.map((row) => row.job.id)).toEqual(sortedIds.slice(6));
    const first = await worker.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 0,
      pageSize,
    });
    expect(first.page).toBe(1);
    expect(first.rows.map((row) => row.job.id)).toEqual(sortedIds.slice(0, 3));
  });

  // #3115（Availability 6/10）：filter（「只看我有空的」，#3116 由路由
  // 用 jobFitsWorkerSchedule 构造，命令层只要求 (job) => boolean 的纯
  // 谓词）在可见性过滤之后、排序与切页之前执行：total 与各页都是过滤
  // 后的条数，被滤掉的请求方不查评分。不传 filter 的行为由上面 #3088
  // 的用例守住，这里不重复。
  it("listOpenJobsPageWithRequesterRating：filter 在切页前生效，total 是过滤后的条数，两页拼起来等于过滤后全量排序，被滤掉的请求方不查评分（#3115）", async () => {
    const { repo, marketplace } = setup();
    // 夹具同 #3088 的种子：7 张可见单（requester-1 四张、requester-2
    // 三张），suburb 互不相同、都在 50km 半径内。
    await createWorker(repo, "worker-1", "+64210000002");
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: ["general-repair"],
      equipment: ["car", "ute"],
    });
    const worker = commandsFor(USERS.worker, marketplace);
    const seeds = [
      ["Ōtāhuhu", 18, "requester-1"],
      ["Ponsonby", 6, "requester-1"],
      ["Manurewa", 30, "requester-2"],
      ["Remuera", 12, "requester-1"],
      ["Onehunga", 36, "requester-2"],
      ["Papatoetoe", 24, "requester-1"],
      ["Mount Wellington", 0, "requester-2"],
    ] as const;
    for (const [i, [suburb, offsetHours, requesterId]] of seeds.entries()) {
      const start = new Date(
        new Date("2026-12-09T08:00:00.000Z").getTime() + offsetHours * 3600_000,
      );
      await marketplace.publishJob({
        requesterId,
        ...publishInput(),
        categoryId: "general-repair",
        address: {
          street: `${i + 1} Test St`,
          suburb,
          city: "Auckland",
          postcode: "1060",
        },
        timeWindow: {
          start,
          end: new Date(start.getTime() + 4 * 3600_000),
        },
      });
    }

    // filter：只留 requester-1 的 4 张（真实 filter 按日程判定，命令层
    // 不关心谓词内容；#3365 起谓词只拿到 Pick<Job, "timeWindow">，与路由
    // 只读 timeWindow 一致，这里按开始时间挑出 requester-1 的那 4 张）。
    // 基准顺序：对全量结果先 filter 再 sortOpenJobs。
    const full = await worker.listOpenJobsWithRequesterRating();
    const keepStarts = new Set(
      full
        .filter((row) => row.job.requesterId === "requester-1")
        .map((row) => row.job.timeWindow.start.getTime()),
    );
    const filter = (job: Pick<Job, "timeWindow">) =>
      keepStarts.has(job.timeWindow.start.getTime());
    const expectedIds = sortOpenJobs(
      full.filter((row) => filter(row.job)),
      "start",
    ).map((row) => row.job.id);
    // 前置：7 张可见单里 filter 恰好留 4 张（种子一变这里先红）。
    expect(full).toHaveLength(7);
    expect(expectedIds).toHaveLength(4);

    const summarySingle = vi.spyOn(repo, "ratingSummaryFor");
    const summaryBatch = vi.spyOn(repo, "ratingSummariesFor");
    const pageSize = 3;
    const collected: string[] = [];
    let page = 0;
    while (collected.length < 4) {
      page += 1;
      summarySingle.mockClear();
      summaryBatch.mockClear();
      const result = await worker.listOpenJobsPageWithRequesterRating({
        sort: "start",
        page,
        pageSize,
        filter,
      });
      // total 是过滤后的 4（不是可见单的 7，也不是页数）。
      expect(result.total).toBe(4);
      expect(result.page).toBe(page);
      expect(result.pageSize).toBe(pageSize);
      // 本页张数：4 张按 pageSize 3 切两页是 3、1。
      expect(result.rows).toHaveLength(
        Math.min(pageSize, 4 - (page - 1) * pageSize),
      );
      // 被滤掉的 requester-2 的单任何一页都不出现：本页每一行都是
      // requester-1 的。
      for (const row of result.rows) {
        expect(row.job.requesterId).toBe("requester-1");
      }
      // 评分只查过滤后本页涉及的 Requester（#3357 批量一次）：requester-2
      // 从不被查，逐个的 ratingSummaryFor 也不被调。
      expect(summaryBatch).toHaveBeenCalledTimes(1);
      expect(summaryBatch).toHaveBeenCalledWith(["requester-1"]);
      expect(summarySingle).toHaveBeenCalledTimes(0);
      collected.push(...result.rows.map((row) => row.job.id));
    }
    // 恰好两页：3、1。两页拼起来等于对 filter 后全量 sortOpenJobs 的顺序。
    expect(page).toBe(2);
    expect(collected).toEqual(expectedIds);
    // 全程没查过 requester-2 的评分（逐个与批量都不查）。
    expect(
      summarySingle.mock.calls.some((call) => call[0] === "requester-2"),
    ).toBe(false);
    expect(
      summaryBatch.mock.calls.some(
        (call) => call[0].includes("requester-2"),
      ),
    ).toBe(false);
  });

  // #3646（第八轮 G1 mutation）：#3568 的快照改造——pick 里一律按
  // 「Tier 不放行」判 waiting，事务结束后只在本页有 waiting 行时才调
  // tierAllowsPriority，把 waiting 行改回 open（opensAt 键一并去掉）。
  // 这组用例锁三个行为：混页改回、快照丢行不静默、没有 waiting 行不查
  // Tier。前置断言（newcomer 行带 opensAt）保证夹具真的造出了 waiting
  // 行，senior 侧的否定断言不会空过（#1101）。
  it("listOpenJobsPageWithRequesterRating：senior 的同一页混有 Priority Window 的 waiting 行与公开 open 行时，Tier 放行只把 waiting 行改回 open（opensAt 键去掉），open 行其余字段不变（#3646）", async () => {
    const { repo, marketplace } = setup();
    // worker-1 持有效 Credential（zeroBars(true) 判到 certified，有
    // Priority 资格）；worker-2 没有 Credential（最高 skilled，判
    // waiting）。同一夹具下两条查询互为对照。
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    // 公开阶段的 open 行：发布时还没有 Priority 候选（Tier 规则仍是
    // 默认，worker-1 判不出 senior / certified），computeOpenPhases 两段
    // 都为 0 → favoriteUntil = priorityUntil = 发布时刻，直接公开。
    // 开始时间早，排在前。它必须在 saveTierRules 之前发布，否则发布会
    // 给它算出 10 分钟 Priority Window，newcomer 看它也是 waiting。
    const publicJob = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
    });
    await repo.saveTierRules(zeroBars(true));
    await repo.createWorkerCredential(
      createWorkerCredential("worker-1", "wc-3646-a"),
    );
    const senior = commandsFor(USERS.worker, marketplace);
    const newcomer = commandsAs(marketplace, "worker", "worker-2");
    // Priority Window 内的 waiting 行（非 Favorite）：now === favoriteUntil
    // 算进入下一阶段、priorityUntil 未到；开始时间晚 4 小时，排在后。
    const windowStart = new Date(
      validTimeWindow().start.getTime() + 4 * 3600_000,
    );
    const windowJob = await marketplace.publishJob({
      requesterId: "requester-2",
      ...publishInput(),
      address: {
        street: "3 Test St",
        suburb: "Mount Wellington",
        city: "Auckland",
        postcode: "1060",
      },
      timeWindow: {
        start: windowStart,
        end: new Date(windowStart.getTime() + 4 * 3600_000),
      },
    });
    const priorityUntil = new Date(NOW.getTime() + 10 * 60_000);
    await repo.saveJobOpenPhase(windowJob.id, {
      favoriteUntil: NOW,
      priorityUntil,
    });
    const tierStats = vi.spyOn(repo, "workerTierStats");

    // 前置对照（newcomer）：waiting 行带 opensAt，open 行不带；本页有
    // waiting 行，Tier 算了一次（只是结果是不放行）。
    const newcomerPage = await newcomer.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 1,
      pageSize: 10,
    });
    expect(newcomerPage.rows.map((row) => row.job.id)).toEqual([
      publicJob.id,
      windowJob.id,
    ]);
    expect(newcomerPage.rows[1].opensAt).toEqual(priorityUntil);
    expect(newcomerPage.rows[0]).not.toHaveProperty("opensAt");
    expect(tierStats).toHaveBeenCalledTimes(1);
    tierStats.mockClear();

    // senior：Tier 放行，两行都不带 opensAt。
    const seniorPage = await senior.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 1,
      pageSize: 10,
    });
    // 两行都在（顺序同 newcomer）、id 唯一：改回逻辑不得丢行或重复行。
    const ids = seniorPage.rows.map((row) => row.job.id);
    expect(ids).toEqual([publicJob.id, windowJob.id]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(seniorPage.rows[0]).not.toHaveProperty("opensAt");
    expect(seniorPage.rows[1]).not.toHaveProperty("opensAt");
    // open 行的其余字段（job 视图、评分、toJobKm）与不放行时逐字段一致。
    expect(seniorPage.rows[0]).toEqual(newcomerPage.rows[0]);
    // 本页有 waiting 行，Tier 照算（没有 waiting 行的口径见下一个用例）。
    expect(tierStats).toHaveBeenCalledTimes(1);
  });

  it("listOpenJobsPageWithRequesterRating：本页没有 waiting 行时一次都不算 Tier（#3646）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    // 只有一张无阶段记录的公开单：整页没有 waiting 行。
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
    });
    const tierStats = vi.spyOn(repo, "workerTierStats");
    const page = await worker.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 1,
      pageSize: 10,
    });
    // 行照常返回（行存在再断言否定项，#1101）。
    expect(page.rows.map((row) => row.job.id)).toEqual([job.id]);
    expect(page.rows[0]).not.toHaveProperty("opensAt");
    // Tier 一次都不算（tierForWorker 的三查里以 workerTierStats 代表）。
    expect(tierStats).toHaveBeenCalledTimes(0);
  });

  it("listOpenJobsPageWithRequesterRating：没有资料的 Worker 用空 categoryIds 走端口的空表快路径，返回空列表（#3646）", async () => {
    const { repo, marketplace } = setup();
    // 账号存在但没有 Worker 资料：profile undefined，categoryIds 回落
    // 空数组。
    await createWorker(repo, "worker-1", "+64210000002");
    // 库里有可见条件的 open 单：回落值如果被换成别的东西，端口入参
    // 就不是空数组（结果的空列表两边一样，断言要落在入参上）。
    await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
    });
    const browseSpy = vi.spyOn(repo, "browseOpenJobs");
    const worker = commandsFor(USERS.worker, marketplace);
    const page = await worker.listOpenJobsPageWithRequesterRating({
      sort: "start",
      page: 1,
      pageSize: 10,
    });
    expect(page.rows).toEqual([]);
    // 端口入参是空数组（browseOpenJobs 的空表快路径，#3360）。
    expect(browseSpy).toHaveBeenCalledTimes(1);
    expect(browseSpy.mock.calls[0][0]).toEqual([]);
  });

  it("listOpenJobsPageWithRequesterRating：browseOpenJobs 的快照丢了本页 Job 时抛契约破坏错误，不让 undefined 静默缺行（#3646）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
    });
    // 展开 marketplace 只覆盖 browseOpenJobs：快照的 result 照常返回、
    // pageJobs 置空——候选选了本页 id，但同一快照取不回完整行，命令层
    // 的防御性断言必须把缺行报出来（#3360 契约）。
    const broken = commandsFor(USERS.worker, {
      ...marketplace,
      browseOpenJobs: async (categoryIds, now, pick) => ({
        ...(await marketplace.browseOpenJobs(categoryIds, now, pick)),
        pageJobs: [],
      }),
    });
    await expect(
      broken.listOpenJobsPageWithRequesterRating({
        sort: "start",
        page: 1,
        pageSize: 10,
      }),
    ).rejects.toThrow(
      /browseOpenJobs 的快照里丢了本页 Job .*（#3360 契约破坏）/,
    );
  });

  // #1828：可抢列表每行带大约距离（原始 km，suburb 中心点估算，取整
  // 在展示层）。普通单只有 toJobKm；送货单按取货点算 toJobKm、另有
  // pickupToDropoffKm；行里的 Job 走 ADR 0019 的浏览视图（送达
  // suburb / city 可见，街道门牌与 Pickup Reference 仍裁掉）。
  it("listOpenJobsWithRequesterRating：普通单带 toJobKm，送货单另有 pickupToDropoffKm；送货单行带送达 suburb/city、不带街道门牌与 Pickup Reference（#1828，ADR 0019）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    // 普通单：地址 Ōtāhuhu（与 worker-1 常驻同 suburb，中心点相同）。
    await openJob(marketplace, true);
    // 送货单：取货 Mount Wellington、送达 Ponsonby（release 里的演示
    // 取值），发单人与普通单相同、时间窗同为 validTimeWindow（列表不
    // 按 Time Window 去重）。
    await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      categoryId: "delivery",
      address: {
        street: "12 Main Street",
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

    const rows = await worker.listOpenJobsWithRequesterRating();
    // 先确认两张单都在列表里且唯一，再做否定断言。
    expect(rows).toHaveLength(2);
    const normal = rows.find((row) => row.job.category?.categoryId !== "delivery");
    const delivery = rows.find((row) => row.job.category?.categoryId === "delivery");
    expect(normal?.job.addressSuburb).toBe("Ōtāhuhu");
    expect(delivery?.job.addressSuburb).toBe("Mount Wellington");

    // 普通单：只有 toJobKm（常驻 suburb 中心点到 Job suburb 中心点）。
    expect(normal?.toJobKm).toBeCloseTo(
      haversineKm(
        lookupSuburb("Ōtāhuhu", "Auckland")!,
        lookupSuburb("Ōtāhuhu", "Auckland")!,
      ),
      6,
    );
    expect("pickupToDropoffKm" in (normal ?? {})).toBe(false);

    // 送货单：toJobKm 按取货点算，pickupToDropoffKm 是两个 suburb 中心点。
    expect(delivery?.toJobKm).toBeCloseTo(
      haversineKm(
        lookupSuburb("Ōtāhuhu", "Auckland")!,
        lookupSuburb("Mount Wellington", "Auckland")!,
      ),
      6,
    );
    expect(delivery?.pickupToDropoffKm).toBeCloseTo(
      haversineKm(
        lookupSuburb("Mount Wellington", "Auckland")!,
        lookupSuburb("Ponsonby", "Auckland")!,
      ),
      6,
    );
    // ADR 0019：送货单行带送达区域（suburb / city），Worker 抢单前
    // 能判断方向；街道门牌与取货凭证仍不下发。
    expect(delivery?.job.dropoffSuburb).toBe("Ponsonby");
    expect(delivery?.job.dropoffCity).toBe("Auckland");
    const deliveryText = JSON.stringify(delivery);
    expect(deliveryText).not.toContain("128 Ponsonby Road");
    expect(deliveryText).not.toContain("PM-48213");
    expect(Object.keys(delivery?.job ?? {})).toEqual(
      expect.not.arrayContaining([
        "dropoffStreet",
        "dropoffPostcode",
        "pickupReference",
      ]),
    );
  });

  it("runPayout、advanceToNow、listPayouts、previewPayout、getPayoutBatch、listPayoutLines、recordPayoutLineResult、recordPayoutBatchResult、listPayoutLineResults、getLedger：财务 Operator 自己能调（空账本 runPayout 进 core 后抛 NothingToPayError、不落批次）", async () => {
    const { marketplace } = setup();
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

    await expect(financeOperator.advanceToNow()).resolves.toBeUndefined();
    // 空账本：runPayout 能进 core（不是 403），core 因没有应付拒绝、不落批次
    await expect(financeOperator.runPayout()).rejects.toBeInstanceOf(
      NothingToPayError,
    );
    await expect(financeOperator.listPayouts()).resolves.toHaveLength(0);
    // 三个只读查询原样返回 core 的结果（空账本：没有可入批的行、没有
    // 缺银行账户的 Worker、没有批次行；批次不存在是 undefined）。
    await expect(financeOperator.previewPayout()).resolves.toEqual({
      lines: [],
      missingBankAccount: [],
      fingerprint: expect.any(String),
    });
    await expect(financeOperator.getPayoutBatch("no-such-batch")).resolves.toBeUndefined();
    await expect(financeOperator.listPayoutLines()).resolves.toEqual([]);
    await expect(financeOperator.getLedger()).resolves.toHaveLength(0);
    // 登记转账结果（#1440）：批次 / 行不存在时进 core 后抛
    // PayoutLineNotFoundError（不是 403）；只读查询对不存在的批次是空数组。
    await expect(
      financeOperator.recordPayoutLineResult("no-such-batch", {
        lineId: "no-such-line",
        outcome: "paid",
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    await expect(
      financeOperator.recordPayoutBatchResult("no-such-batch", {
        outcome: "paid",
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    await expect(
      financeOperator.listPayoutLineResults("no-such-batch"),
    ).resolves.toEqual([]);
  });

  it("普通运营（含未设权限）调财务命令 runPayout / listPayouts / previewPayout / getPayoutBatch / listPayoutLines / getLedger / assignWarrantyRepair / cancelWarrantyRepair / confirmWarrantyDisputeVerdict 一律 403，advanceToNow 两种权限都能调（ADR 0006）", async () => {
    const { marketplace, warrantyClaims } = setup();
    // USERS.operator 没设 operatorPermission：两种普通运营只差有没有键。
    // 门面带全第四个参数：403 只能来自财务检查，不是「未接 WarrantyClaims」。
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const unsetOperator = commandsFor(
      USERS.operator,
      marketplace,
      undefined,
      warrantyClaims,
    );

    for (const commands of [generalOperator, unsetOperator]) {
      await expectForbidden("general Operator 调 runPayout", () =>
        commands.runPayout(),
      );
      await expectForbidden("未设权限 Operator 调 listPayouts", () =>
        commands.listPayouts(),
      );
      await expectForbidden("Operator 调 previewPayout", () =>
        commands.previewPayout(),
      );
      await expectForbidden("Operator 调 getPayoutBatch", () =>
        commands.getPayoutBatch("payout-1"),
      );
      await expectForbidden("Operator 调 listPayoutLines", () =>
        commands.listPayoutLines(),
      );
      await expectForbidden("Operator 调 getLedger", () =>
        commands.getLedger(),
      );
      await expectForbidden("Operator 调 assignWarrantyRepair", () =>
        commands.assignWarrantyRepair("claim-1", "worker-2", "80.00"),
      );
      await expectForbidden("Operator 调 cancelWarrantyRepair", () =>
        commands.cancelWarrantyRepair("claim-1"),
      );
      await expectForbidden("Operator 调 confirmWarrantyDisputeVerdict", () =>
        commands.confirmWarrantyDisputeVerdict("claim-1", NOW),
      );
      // advanceToNow 不分权限：去掉财务判断时这行不能跟着变 403。
      await expect(commands.advanceToNow()).resolves.toBeUndefined();
    }
  });

  it("财务的三个只读查询 previewPayout / getPayoutBatch / listPayoutLines：空值、脏权限（大小写不同 / 带空格 / 未知值）与 Worker / Requester 一律 403（#1309）", async () => {
    const { repo, marketplace } = setup();
    // 造出三个查询都查得到的数据：一位有银行账户的 Worker（入批）、一位
    // 没有银行账户的 Worker（预览里列为缺银行账户）和一个已建好的批次。
    // 非财务身份若漏过门禁会带着数据 resolve（不是抛别的错），这条测试
    // 才守得住。
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await saveWorkerBankAccountFixture(repo, "worker-1", NOW);
    await repo.appendLedgerEntry({
      at: NOW,
      from: "PLATFORM",
      to: "PAYABLE:worker-1",
      amount: 10_000,
      memo: "Payable (test fixture)",
    });
    await repo.appendLedgerEntry({
      at: NOW,
      from: "PLATFORM",
      to: "PAYABLE:worker-2",
      amount: 5_500,
      memo: "Payable (test fixture)",
    });
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    // 基准：财务查得到预览（入批行 + 缺银行账户）。
    expect(await financeOperator.previewPayout()).toEqual({
      lines: [{ workerId: "worker-1", payable: 10_000, recovered: 0, amount: 10_000, entryCount: 1 }],
      missingBankAccount: ["worker-2"],
      fingerprint: expect.any(String),
    });
    const payout = await financeOperator.runPayout();
    const ledgerAfter = await repo.listLedgerEntries();
    const lines = await financeOperator.listPayoutLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      payoutId: payout.id,
      workerId: "worker-1",
      amount: 10_000,
      status: "pending",
    });
    const batch = await financeOperator.getPayoutBatch(payout.id);
    expect(batch?.payout.id).toBe(payout.id);
    // getPayoutBatch 是完整账号的唯一读法（#1722）：export 行比掩码行多
    // 建批那一刻的完整账号，其余字段一致。
    expect(batch?.lines).toEqual([
      { ...lines[0], accountNumber: "12-3456-0000001-000" },
    ]);

    for (const [label, user] of NON_FINANCE_USERS) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 调 previewPayout`, () =>
        commands.previewPayout(),
      );
      await expectForbidden(`${label} 调 getPayoutBatch`, () =>
        commands.getPayoutBatch(payout.id),
      );
      await expectForbidden(`${label} 调 listPayoutLines`, () =>
        commands.listPayoutLines(),
      );
    }
    // 三个都是只读查询：被拒的调用跑完之后批次行与账本一条都不多。
    expect(await repo.listPayoutLines()).toEqual(lines);
    expect(await repo.listLedgerEntries()).toEqual(ledgerAfter);
    // worker-1 的应付已入批：预览里只剩缺银行账户的 worker-2。
    expect(await financeOperator.previewPayout()).toEqual({
      lines: [],
      missingBankAccount: ["worker-2"],
      fingerprint: expect.any(String),
    });
  });

  it("非财务 Operator 取消真实处于 assigned 的另派返修单：403，返修单仍是 assigned、Claim 仍是 reassigned（#759 验收 3）", async () => {
    const { repo, marketplace, warrantyStore, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    // USERS.operator 没设 operatorPermission：普通运营与未设权限各测一次
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const unsetOperator = commandsFor(
      USERS.operator,
      marketplace,
      undefined,
      warrantyClaims,
    );

    // 造一张真实处于 assigned 的另派返修单（#758 流程），替代不存在的
    // claim-1：403 用例也要测到真单上被拒后状态不变
    const assignment = await acceptedAssignment(marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000099",
      role: "worker",
    });
    await financeOperator.assignWarrantyRepair(raised.id, "worker-2", "80.00");
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    for (const commands of [generalOperator, unsetOperator]) {
      await expectForbidden("general Operator 取消另派返修单", () =>
        commands.cancelWarrantyRepair(raised.id),
      );
    }

    // 403 不留副作用：返修单仍 assigned、Claim 仍 reassigned、不记账
    expect(await warrantyStore.getRepairByClaim(raised.id)).toMatchObject({
      status: "assigned",
      workerId: "worker-2",
    });
    expect((await warrantyStore.get(raised.id))?.status).toBe("reassigned");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("getJob、listOpenJobs、getAssignment 所有登录用户都可调；地址按查看者裁剪：open 单 Worker 只见 Suburb 和城市（AC1），Grab 后本单 Worker 完整、别人只见 Suburb 和城市（AC2）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // worker-2 也要有资料：下面的「别的 Worker」断言测的是地址裁剪（#164），
    // 没资料会被可见性过滤整个挡掉、测不到裁剪本身。
    await saveWorkerProfileFixture(repo, "worker-2");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    const otherWorker = commandsAs(marketplace, "worker", "worker-2");
    const otherRequester = commandsAs(marketplace, "requester", "requester-2");

    const grabbed = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    // publishJob 只有本单 Requester 能调，返回完整地址。
    expect(grabbed.addressStreet).toBe("2/15 Queen St");
    const assignment = await marketplace.grab("worker-1", grabbed.id);
    const stillOpen = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });

    // AC1：open 单对 Worker 只给 Suburb 和城市，没有街道和邮编。
    const workerOpenView = await worker.getJob(stillOpen.id);
    expect(workerOpenView).not.toHaveProperty("addressStreet");
    expect(workerOpenView).not.toHaveProperty("addressPostcode");
    expect(workerOpenView).toMatchObject({
      id: stillOpen.id,
      status: "open",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
    const workerOpenList = await worker.listOpenJobs();
    expect(workerOpenList).toMatchObject([
      { id: stillOpen.id, addressSuburb: "Ōtāhuhu", addressCity: "Auckland" },
    ]);
    expect(workerOpenList[0]).not.toHaveProperty("addressStreet");
    expect(workerOpenList[0]).not.toHaveProperty("addressPostcode");
    // 发布这单的 Requester 和 Operator 查同一单拿到完整地址。
    await expect(requester.getJob(stillOpen.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
    await expect(operator.getJob(stillOpen.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
    await expect(requester.listOpenJobs()).resolves.toMatchObject([
      {
        id: stillOpen.id,
        addressStreet: "2/15 Queen St",
        addressPostcode: "1062",
      },
    ]);

    // AC2：Grab 之后本单 Worker 拿到完整地址（要去干活）。
    await expect(worker.getJob(grabbed.id)).resolves.toMatchObject({
      id: grabbed.id,
      status: "grabbed",
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
    // 安全检查：别的 Worker 拿不到街道（拿掉检查这条就红）。
    const otherWorkerView = await otherWorker.getJob(grabbed.id);
    expect(otherWorkerView).not.toHaveProperty("addressStreet");
    expect(otherWorkerView).not.toHaveProperty("addressPostcode");
    expect(otherWorkerView).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
    // 别的 Requester 也只见 Suburb 和城市；本单 Requester、Operator 完整。
    const otherRequesterView = await otherRequester.getJob(grabbed.id);
    expect(otherRequesterView).not.toHaveProperty("addressStreet");
    expect(otherRequesterView).not.toHaveProperty("addressPostcode");
    await expect(requester.getJob(grabbed.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
    await expect(operator.getJob(grabbed.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });

    // getAssignment 仍对所有登录用户开放；定位按查看者裁剪见下一条用例。
    for (const commands of [requester, worker, operator, otherWorker]) {
      await expect(
        commands.getAssignment(assignment.id),
      ).resolves.toMatchObject({ id: assignment.id, workerId: "worker-1" });
    }
  });

  it("getAssignment 按查看者裁剪定位、照片与备注：当事人和 Operator 原样拿到，别的 Worker / 别的 Requester 没有这些键（#167 AC1、#236）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await saveWorkerProfileFixture(repo, "worker-2");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    const otherWorker = commandsAs(marketplace, "worker", "worker-2");
    const otherRequester = commandsAs(marketplace, "requester", "requester-2");

    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    // 定位样例照 app/core/marketplace.test.ts：存库时坐标 4 位小数、精度取整。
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
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: checkInFix,
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
      location: evidenceFix,
    });

    // 本单 Requester、本单 Worker、Operator 原样拿到定位。
    for (const commands of [requester, worker, operator]) {
      const view = await commands.getAssignment(assignment.id);
      expect(view?.checkInLocation).toEqual({
        lat: -36.8485,
        lng: 174.7633,
        accuracyM: 13,
        capturedAt: checkInFix.capturedAt,
      });
      expect(view?.evidence?.location).toEqual({
        lat: -41.2865,
        lng: 174.7762,
        accuracyM: 0,
        capturedAt: evidenceFix.capturedAt,
      });
    }

    // 安全检查：别的 Worker / 别的 Requester 拿不到定位、照片与备注
    // （拿掉裁剪这条就红），但 Assignment 本身仍可见（getAssignment 对
    // 所有登录用户开放）。
    for (const commands of [otherWorker, otherRequester]) {
      const view = await commands.getAssignment(assignment.id);
      expect(view).not.toHaveProperty("checkInLocation");
      expect(view).not.toHaveProperty("beforePhotoRef");
      expect(view).not.toHaveProperty("evidence");
      expect(view?.rejections).toEqual([]);
      expect(view).toMatchObject({
        id: assignment.id,
        workerId: "worker-1",
        requesterId: "requester-1",
        status: "evidenceSubmitted",
        checkedInAt: CHECK_IN_OPEN_AT,
      });
    }
  });

  it("getAssignment 对组织工单的 Member（含管理员）返回完整数据；非成员、被移出后、没接 organizations 都照旧裁剪（#1135）", async () => {
    const { marketplace, organizations, repo } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // A（requester-1）建组织，B（requester-2）是已授权付款的 Member
    // （写法同下面 #250 describe 的 orgWithMemberB）。
    const admin = commandsFor(USERS.requester, marketplace, organizations);
    const org = await admin.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    await admin.addOrganizationMember(org.id, "+64210000011");
    await admin.setOrganizationMemberPaymentLimit(
      org.id,
      "requester-2",
      String(MAX_PAYMENT_LIMIT_CENTS),
    );
    // #1125 起以 org 名义发布要 Organization 已绑定付款方式（否则 409）：
    // 写法同下面 orgWithMemberB 的绑定。
    await repo.setOrganizationStripeCustomer(org.id, "cus_test_org");
    await repo.setOrganizationPaymentMethod(org.id, "pm_test_org", null);
    const member = commandsFor(
      { ...USERS.requester, id: "requester-2", phone: "+64210000011" },
      marketplace,
      organizations,
    );
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    // 同一带了 organizations 门面但不是成员的 Requester。
    const nonMember = commandsFor(
      { ...USERS.requester, id: "requester-3", phone: "+64210000031" },
      marketplace,
      organizations,
    );
    // 没接 organizations 的调用（现有路由的两参写法）：哪怕是组织的管理
    // 员，命令层查不了成员关系，也照旧裁剪。
    const noOrganizations = commandsFor(USERS.requester, marketplace);

    // Worker 只看得到可见的 Job（#387）：带上与夹具 Worker 常驻 suburb
    // 同城的地址，可见性预检才放行（写法同上面 #167 的裁剪用例）。
    const job = await member.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    const assignment = await worker.grab(job.id);
    const checkInFix = {
      lat: -36.848461,
      lng: 174.763331,
      accuracyM: 12.6,
      capturedAt: new Date(NOW.getTime() + 30_000),
    };
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
      location: checkInFix,
    });
    // 提一条 Variation 并由管理员以组织名义拒绝（不扣款），让 variations
    // 非空：完整视图要带 Variation（#1135 部分 2 验收标准）。
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    await admin.rejectVariation(assignment.id, { onBehalfOf: org.id });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [
        withCapture("after-photo-bytes-1"),
        withCapture("after-photo-bytes-2"),
      ],
      note: { text: "Fridge moved.", lang: "en" },
    });
    // 打回一次，让 rejections 非空：完整视图要带打回记录（#321）。
    await admin.reject(
      assignment.id,
      {
        reason: { text: "Photo is blurry.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      },
      { onBehalfOf: org.id },
    );

    // Member 与管理员拿到完整数据：照片 ref、定位、完工说明、打回记录。
    for (const commands of [member, admin, worker, operator]) {
      const view = await commands.getAssignment(assignment.id);
      // Check-in 的新数据只写 beforePhotoRefs（#407，不再设旧列）；
      // 传入的字节经照片仓库存成 ref（fake 从 photo-1 起编号）。
      expect(view, String(view?.requesterId)).toHaveProperty(
        "beforePhotoRefs",
        ["photo-1"],
      );
      expect(view).toHaveProperty("checkInLocation");
      expect(view?.evidence?.photoRefs).toEqual(["photo-2", "photo-3"]);
      expect(view?.rejections).toHaveLength(1);
      expect(view?.rejections[0]?.photoRefs).toEqual(["photo-4"]);
      expect(view?.variations).toHaveLength(1);
      expect(view?.variations[0]?.note.text).toBe("Tap needs replacing.");
    }

    // 非成员照旧裁剪（拿掉裁剪这条就红），Assignment 本身仍可见。
    const trimmed = await nonMember.getAssignment(assignment.id);
    expect(trimmed).not.toHaveProperty("beforePhotoRefs");
    expect(trimmed).not.toHaveProperty("checkInLocation");
    expect(trimmed).not.toHaveProperty("evidence");
    expect(trimmed?.rejections).toEqual([]);
    expect(trimmed?.variations).toEqual([]);
    expect(trimmed).toMatchObject({ id: assignment.id, workerId: "worker-1" });

    // 被移出后下一次回到裁剪结果（成员关系实时查，ADR 0007）。
    await admin.removeOrganizationMember(org.id, "requester-2");
    const afterRemoval = await member.getAssignment(assignment.id);
    expect(afterRemoval).not.toHaveProperty("beforePhotoRefs");
    expect(afterRemoval).not.toHaveProperty("evidence");
    expect(afterRemoval?.rejections).toEqual([]);
    expect(afterRemoval?.variations).toEqual([]);

    // 没接 organizations：命令层无从查成员关系，管理员视角也裁剪。
    const withoutOrgs = await noOrganizations.getAssignment(assignment.id);
    expect(withoutOrgs).not.toHaveProperty("beforePhotoRefs");
    expect(withoutOrgs).not.toHaveProperty("evidence");
    expect(withoutOrgs?.rejections).toEqual([]);
    expect(withoutOrgs?.variations).toEqual([]);
  });

  it("publishJob 落库的 requesterId 是会话用户，忽略输入里夹带的值", async () => {
    const { repo, marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);

    // 类型上 requesterId 不可传；运行时可能来自表单展开，模拟夹带别人的 id。
    const smuggled = {
      ...publishInput(),
      requesterId: "requester-999",
    } as unknown as PublishJobCommand;

    const job = await requester.publishJob(smuggled);

    expect(job.requesterId).toBe("requester-1");
    await expect(repo.getJob(job.id)).resolves.toMatchObject({
      requesterId: "requester-1",
    });
  });

  // 扣款 = 价格 10_000 + general-repair 的 Service Fee（预置跟随全局 #2884，5% + $0 = 500）。
  it("不带 onBehalfOf 发布时 requesterId 是本人、没有 publishedBy 键，夹带的 publishedBy 被去掉（#250 AC2）", async () => {
    const { repo, marketplace, payments } = setup();
    const requester = commandsFor(USERS.requester, marketplace);

    // 运行时夹带 publishedBy（类型上不可传）：个人发布绝不能落这个键。
    const smuggled = {
      ...publishInput(),
      requesterId: "requester-999",
      publishedBy: "requester-999",
    } as unknown as PublishJobCommand;

    const job = await requester.publishJob(smuggled);

    expect(job.requesterId).toBe("requester-1");
    // 用 hasOwn 而不是 toMatchObject：键存在但值是 undefined 也算没去掉。
    expect(Object.hasOwn(job, "publishedBy")).toBe(false);
    const stored = await repo.getJob(job.id);
    expect(Object.hasOwn(stored!, "publishedBy")).toBe(false);
    // 发布只创建挂在 Job 上的收款意图（不带付款方身份），金额照认证后
    // 本人（requester-1）的 Job 价格 + Service Fee 算。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
  });

  it("正常路径全程走门面：发布 → Grab → Check-in → 交证 → 验收 → Payout（建待转账批次）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // setup() 不往 repo 里写 worker-1 用户；runPayout 只给有银行账户的
    // Worker 建批（#1308，ADR 0015），先建账号并存一份收款账户。
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await saveWorkerBankAccountFixture(repo, "worker-1", NOW);
    // 普通读取只回掩码（#1463）：批次行快照里的完整账号自己持有。
    const bankAccount = {
      accountName: "Worker worker-1",
      accountNumber: "12-3456-0000001-000",
    };
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    // Payout 只有财务 Operator 能调（ADR 0006）。
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    const accepted = await requester.accept(assignment.id);
    expect(accepted.status).toBe("accepted");

    // 打款前的预览（#1309）：worker-1 有银行账户，这一单会入批。
    expect(await financeOperator.previewPayout()).toEqual({
      lines: [{ workerId: "worker-1", payable: 10_000, recovered: 0, amount: 10_000, entryCount: 1 }],
      missingBankAccount: [],
      fingerprint: expect.any(String),
    });

    const payout = await financeOperator.runPayout();
    expect(payout.operatorId).toBe("operator-1");
    // 建的是「待转账」批次：明细在批次行里，带收款账户快照（#1308）。
    expect(payout.lines).toEqual([]);
    expect((await marketplace.getPayoutBatch(payout.id))!.lines).toEqual([
      expect.objectContaining({
        workerId: "worker-1",
        amount: 10_000,
        recovered: 0,
        status: "pending",
        accountName: bankAccount.accountName,
        accountNumber: bankAccount.accountNumber,
      }),
    ]);
    // 命令层的只读查询原样委托 core（#1309）：批次与行、全部批次行、
    // 入批后的预览（PAYABLE 已转出，可入批行为空）。
    expect(await financeOperator.getPayoutBatch(payout.id)).toEqual(
      await marketplace.getPayoutBatch(payout.id),
    );
    expect(await financeOperator.listPayoutLines()).toEqual(
      await marketplace.listPayoutLines(),
    );
    expect((await financeOperator.listPayoutLines()).map((line) => [line.workerId, line.status])).toEqual([
      ["worker-1", "pending"],
    ]);
    expect(await financeOperator.previewPayout()).toEqual({
      lines: [],
      missingBankAccount: [],
      fingerprint: expect.any(String),
    });
  });

  it("Acceptance 后本单 Worker 的 getJob 只剩 Suburb 和城市，本单 Requester 和 Operator 仍是完整地址（AC3）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);

    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    const accepted = await requester.accept(assignment.id);
    expect(accepted.status).toBe("accepted");

    const workerView = await worker.getJob(job.id);
    expect(workerView).not.toHaveProperty("addressStreet");
    expect(workerView).not.toHaveProperty("addressPostcode");
    expect(workerView).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
    await expect(requester.getJob(job.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    });
    await expect(operator.getJob(job.id)).resolves.toMatchObject({
      addressStreet: "2/15 Queen St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
    });
  });

  it("本单 Worker 在 Acceptance 前用 getJobContact 拿到地址四字段和电话（#508 AC1 对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // setup() 不往 repo 里写 requester-1 用户（USERS 只是会话对象），
    // 不建用户的话 getJobContactPhone 取不到电话。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    // #576：getJobContact 必须传 disputes，不传一律 undefined。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    await worker.grab(job.id);

    await expect(worker.getJobContact(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
      phone: "+64210000001",
    });
  });

  it("commandsFor 没传 disputes：本单 Worker 在 Acceptance 前调 getJobContact 也返回 undefined（#576）；requester / operator 仍是 403", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    await worker.grab(job.id);

    // Dispute 结案检查是必需项：缺 disputes 就拒绝下发联系方式，
    // 不泄露原因（undefined，与 Job 不存在的口径一致）。
    await expect(worker.getJobContact(job.id)).resolves.toBeUndefined();
    // 拒绝依赖的判断在角色检查之后：其他角色拿到的仍是 403。
    await expectStatus("requester 调 getJobContact", 403, () =>
      requester.getJobContact(job.id),
    );
    await expectStatus("operator 调 getJobContact", 403, () =>
      operator.getJobContact(job.id),
    );
  });

  it("没 Grab 的 Worker（以及别的 Worker）从 getJob、listOpenJobs、getJobContact 都拿不到街道、postcode 和电话（#508 AC1）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    // #576：getJobContact 必须传 disputes，不传一律 undefined。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });

    // 没 Grab 的 Worker：Job 可见（suburb / 城市），但三个命令的结果里
    // 都不能出现街道、postcode、电话这些特征串。
    // 结果里的 job id 是随机 UUID，先去掉再查 postcode，否则 id 碰巧含
    // 同样数字会误报（#3853）。
    const strangerViews = withoutIds(
      JSON.stringify({
        getJob: await worker.getJob(job.id),
        listOpenJobs: await worker.listOpenJobs(),
        getJobContact: await worker.getJobContact(job.id),
      }),
      job.id,
    );
    expect(strangerViews).not.toContain("2/15 Queen St");
    expect(strangerViews).not.toContain("1062");
    expect(strangerViews).not.toContain("+64210000001");

    // 别的 Worker：worker-1 Grab 之后，worker-2 对这张单仍拿不到联系方式。
    await worker.grab(job.id);
    const other = commandsAs(marketplace, "worker", "worker-2");
    await expect(other.getJobContact(job.id)).resolves.toBeUndefined();
    const otherViews = withoutIds(
      JSON.stringify({
        getJob: await other.getJob(job.id),
        getJobContact: await other.getJobContact(job.id),
      }),
      job.id,
    );
    expect(otherViews).not.toContain("2/15 Queen St");
    expect(otherViews).not.toContain("1062");
    expect(otherViews).not.toContain("+64210000001");
  });

  it("本单 Worker 在 Acceptance 之后调 getJobContact，返回 undefined（#508 AC2）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    // #576：getJobContact 必须传 disputes，不传一律 undefined——这里
    // 传了才测得到「Acceptance 之后返回 undefined」本身。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    const accepted = await requester.accept(assignment.id);
    expect(accepted.status).toBe("accepted");

    await expect(worker.getJobContact(job.id)).resolves.toBeUndefined();
  });

  it("本单 Worker 免责退出后调 getJobContact 返回 undefined、getJob 不再下发街道和 postcode（#616）；退出前能拿到（对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // setup() 不往 repo 里写 requester-1 用户（USERS 只是会话对象），
    // 不建用户的话 getJobContactPhone 取不到电话。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    // #576：getJobContact 必须传 disputes，不传一律 undefined——
    // 不传的话退出后的断言会假绿。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    // 免责退出的前提：最后一条 Variation 已被拒。
    await requester.rejectVariation(assignment.id);

    // 对照（#508 AC1 同款断言）：退出前本单 Worker 拿得到地址四字段和电话。
    await expect(worker.getJobContact(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
      phone: "+64210000001",
    });

    const withdrawn = await worker.withdrawAfterRejectedVariation(assignment.id);
    expect(withdrawn.status).toBe("withdrawn");

    // #616：退出后联系方式不下发，getJob 也只剩 Suburb 和城市。
    await expect(worker.getJobContact(job.id)).resolves.toBeUndefined();
    const workerView = await worker.getJob(job.id);
    expect(workerView).not.toHaveProperty("addressStreet");
    expect(workerView).not.toHaveProperty("addressPostcode");
    expect(workerView).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
  });

  it("免责退出后 Job 已转 cancelled（#963）：jobIfContactVisible 仍按 withdrawn 拒绝，getJobContact / getJobAddress 都不下发（#1065）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // getJobContact 要取 Requester 的电话，先建用户（同上一条用例）。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    // 对照：退出前本单 Worker 拿得到联系方式和完整地址
    await expect(worker.getJobContact(job.id)).resolves.toBeDefined();
    expect(await worker.getJob(job.id)).toMatchObject({
      addressStreet: ADDRESS.street,
    });
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    await requester.rejectVariation(assignment.id);
    await worker.withdrawAfterRejectedVariation(assignment.id);

    // #1064 起退出时 Job 同事务转 cancelled：不是旧的「Job 停在 grabbed」。
    expect((await repo.getJob(job.id))?.status).toBe("cancelled");
    // Job 变成 cancelled 不能让联系方式重新可见：判定仍按 Assignment 的
    // withdrawn（jobIfContactVisible），地址与电话都不下发。
    await expect(worker.getJobContact(job.id)).resolves.toBeUndefined();
    await expect(worker.getJobAddress(job.id)).resolves.toBeUndefined();
    const workerView = await worker.getJob(job.id);
    // 正面锚点：Job 本身仍下发，只剩 Suburb 和城市
    expect(workerView).toMatchObject({
      addressSuburb: ADDRESS.suburb,
      addressCity: ADDRESS.city,
    });
    expect(workerView).not.toHaveProperty("addressStreet");
    expect(workerView).not.toHaveProperty("addressPostcode");
  });

  it("本单 Worker abandonAssignment 后 getJobContact 返回 undefined、getJob 不再下发街道；重新 Grab 的新 Worker 能拿到；Requester 列表行显示 Job 的 open（#774）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // 重新 Grab 的新 Worker 也要有资料，否则 Job 被 Service Area 过滤。
    await saveWorkerProfileFixture(repo, "worker-2");
    // setup() 不往 repo 里写 requester-1 用户（USERS 只是会话对象），
    // 不建用户的话 getJobContactPhone 取不到电话。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    // #576：getJobContact 必须传 disputes，不传一律 undefined——
    // 不传的话放弃后的断言会假绿。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);

    // 对照（安全测试要先证明放弃前拿得到）：本单 Worker 拿得到地址
    // 四字段和电话（#508 AC1 同款断言）。
    await expect(worker.getJobContact(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
      phone: "+64210000001",
    });

    // 测试 NOW（12-08 08:00Z）在窗口开始（12-09 08:00Z）之前：放弃后
    // Assignment 转 withdrawn 并写 abandonedAt、Job 回 open（开始后
    // 转 expired 并退净额在 marketplace.test.ts 的 Abandonment 已覆盖）。
    const abandoned = await worker.abandonAssignment(assignment.id);
    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect(abandoned.abandonedAt).toBeInstanceOf(Date);

    // 放弃后原 Worker 看不到地址和电话（getJob 只剩 Suburb 和城市）。
    await expect(worker.getJobContact(job.id)).resolves.toBeUndefined();
    const workerView = await worker.getJob(job.id);
    expect(workerView).not.toHaveProperty("addressStreet");
    expect(workerView).not.toHaveProperty("addressPostcode");
    expect(workerView).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });

    // Requester 的列表行显示 Job 的 open，不显示被放弃那条 Assignment
    // 的 withdrawn（requesterJobRows 与 requester.jobs 路由同一份）。
    const [jobs, assignments, ledger] = await Promise.all([
      repo.listJobs(),
      repo.listAssignments(),
      repo.listLedgerEntries(),
    ]);
    expect(
      requesterJobRows("requester-1", jobs, assignments, ledger),
    ).toMatchObject([{ id: job.id, status: "open" }]);

    // 重新 Grab 的新 Worker 拿得到地址和电话：getAssignmentForJob 必须
    // 跳过被放弃的旧记录（去掉 abandonedAt 过滤这条会变红）。
    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(
      otherWorker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const reGrabbed = await other.grab(job.id);
    expect(reGrabbed).toMatchObject({
      jobId: job.id,
      workerId: "worker-2",
      status: "grabbed",
    });
    await expect(other.getJobContact(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
      phone: "+64210000001",
    });
    expect(await other.getJob(job.id)).toHaveProperty(
      "addressStreet",
      "2/15 Queen St",
    );
  });

  it("本单 Worker 在 Acceptance 前用 getJobAddress 拿到地址四字段，结果里没有 phone 键（#800，#508 AC1 对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // 建 requester 用户：电话在库里真实存在，getJobAddress 不查它才
    // 算数——不建的话「没有 phone」恒真，测不出新命令没查电话。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    await worker.grab(job.id);

    const address = await worker.getJobAddress(job.id);
    expect(address).toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    });
    // toEqual 之外单独点明（AC）：电话键不能出现。
    expect(address).not.toHaveProperty("phone");
  });

  it("commandsFor 没传 disputes：本单 Worker 在 Acceptance 前调 getJobAddress 也返回 undefined（#576 同规则，#800）；requester / operator 仍是 403", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    await worker.grab(job.id);

    await expect(worker.getJobAddress(job.id)).resolves.toBeUndefined();
    await expectStatus("requester 调 getJobAddress", 403, () =>
      requester.getJobAddress(job.id),
    );
    await expectStatus("operator 调 getJobAddress", 403, () =>
      operator.getJobAddress(job.id),
    );
  });

  it("别的 Worker 调 getJobAddress 拿不到地址（#800，#508 AC1 对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    await worker.grab(job.id);

    // worker-1 Grab 之后，worker-2 对这张单不是本单 Worker，拿不到地址，
    // 也不泄露街道 / postcode / 电话这些特征串。这里必须给 worker-2 也
    // 传 disputes：只缺依赖时 undefined 是 #576 的口径，测不出
    // 「不是本单 Worker」这条判定本身。
    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(
      otherWorker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const view = await other.getJobAddress(job.id);
    expect(view).toBeUndefined();
    expect(JSON.stringify({ view })).not.toContain("2/15 Queen St");
    expect(JSON.stringify({ view })).not.toContain("1062");
    expect(JSON.stringify({ view })).not.toContain("+64210000001");
  });

  it("本单 Worker 在 Acceptance 之后调 getJobAddress，返回 undefined（#800，#508 AC2 对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    const accepted = await requester.accept(assignment.id);
    expect(accepted.status).toBe("accepted");

    await expect(worker.getJobAddress(job.id)).resolves.toBeUndefined();
  });

  it("本单 Worker 免责退出后调 getJobAddress 返回 undefined（#800，#616 同规则）；退出前能拿到（对照）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    openCheckInClock(job);
    await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.proposeVariation(assignment.id, {
      amount: 5000,
      note: { text: "Tap needs replacing.", lang: "en" },
    });
    await requester.rejectVariation(assignment.id);

    await expect(worker.getJobAddress(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    });

    const withdrawn = await worker.withdrawAfterRejectedVariation(assignment.id);
    expect(withdrawn.status).toBe("withdrawn");

    await expect(worker.getJobAddress(job.id)).resolves.toBeUndefined();
  });

  it("本单 Worker abandonAssignment 后 getJobAddress 返回 undefined；重新 Grab 的新 Worker 拿到四字段（#800，#774 同规则）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // 重新 Grab 的新 Worker 也要有资料，否则 Job 被 Service Area 过滤。
    await saveWorkerProfileFixture(repo, "worker-2");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    await expect(worker.getJobAddress(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    });

    const abandoned = await worker.abandonAssignment(assignment.id);
    expect(abandoned.status).toBe("withdrawn");

    // 放弃后原 Worker 拿不到地址；被放弃的记录轮空，新 Worker 拿得到。
    await expect(worker.getJobAddress(job.id)).resolves.toBeUndefined();
    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(
      otherWorker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await other.grab(job.id);
    await expect(other.getJobAddress(job.id)).resolves.toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    });
  });

  it("abandonAssignment：别的 Worker 调用得 404、Assignment 不变；响应体为空，不带 Assignment 的状态名（#774）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);

    const otherWorker: User = { ...USERS.worker, id: "worker-2" };
    const other = commandsFor(otherWorker, marketplace);
    let caught: unknown;
    try {
      await other.abandonAssignment(assignment.id);
    } catch (error) {
      caught = error;
    }
    // #773 审查后续：别的 Worker 的单与不存在的 id 同 404，Core 的报错
    // 文案（含状态名）不交给客户端——响应体是 null。
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect((caught as { data?: unknown }).data).toBeNull();
    // 失败路径无副作用：Assignment 不变（仍 grabbed、未写 abandonedAt，
    // fake 读回未写的键不带）。
    const stored = await marketplace.getAssignment(assignment.id);
    expect(stored?.status).toBe("grabbed");
    expect(stored?.abandonedAt).toBeUndefined();
    // 单不存在同样 404（写法同 rateRequester）。
    await expectStatus(
      "单不存在",
      404,
      () => worker.abandonAssignment("assignment-404"),
    );
  });

  it("abandonAssignment：本人对不可放弃状态（accepted）与已放弃过的单得 409、响应体为空（#774）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const acceptedJob = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const accepted = await worker.grab(acceptedJob.id);
    openCheckInClock(acceptedJob);
    await worker.checkIn(accepted.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await worker.submitCompletionEvidence(accepted.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    expect((await requester.accept(accepted.id)).status).toBe("accepted");

    let caught: unknown;
    try {
      await worker.abandonAssignment(accepted.id);
    } catch (error) {
      caught = error;
    }
    // 本人的单但状态不可放弃 → 409，响应体 null：不含 Core 报错里的
    // 状态名（#773 审查后续）。
    expect((caught as { init?: ResponseInit }).init?.status).toBe(409);
    expect((caught as { data?: unknown }).data).toBeNull();
    expect(await marketplace.getAssignment(accepted.id)).toMatchObject({
      status: "accepted",
    });

    // 已放弃过的再放弃同样 409（abandonedAt 有值，Job 已回 open）。
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    await worker.abandonAssignment(assignment.id);
    await expectStatus(
      "已放弃过的单再放弃",
      409,
      () => worker.abandonAssignment(assignment.id),
    );
  });

  it("abandonAssignment：Core 抛出与状态无关的异常（如数据库错误）时原样冒出，不吞成 409（#774）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const assignment = await worker.grab(job.id);
    const dbError = new Error("connection terminated unexpectedly");
    vi.spyOn(marketplace, "abandon").mockRejectedValueOnce(dbError);

    // 重读后仍属本人、仍可放弃：说明不是业务拒绝，要原样冒出让上层按
    // 500 处理，而不是告诉 Worker「状态不可放弃」。
    await expect(worker.abandonAssignment(assignment.id)).rejects.toBe(dbError);
    expect(await marketplace.getAssignment(assignment.id)).toMatchObject({
      status: "grabbed",
    });
  });

  it("Worker 对不可见的 Job 调 grab 抛 404、Job 仍是 open：没资料、以及改到远处 suburb 后都不可见（#387）", async () => {
    const { repo, marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);

    // 没资料：listOpenJobs 空、getJob undefined、grab 404（与不存在一致）。
    await expect(worker.listOpenJobs()).resolves.toHaveLength(0);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("没资料的 Worker grab", 404, () => worker.grab(job.id));
    expect((await repo.getJob(job.id))?.status).toBe("open");

    // 补了资料（Ōtāhuhu、50km）：Job 可见，列表里有。
    await saveWorkerProfileFixture(repo, "worker-1");
    await expect(worker.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);

    // 挪到 Christchurch：同一张 Job 不可见，grab 仍 404、状态不变。
    await saveWorkerProfileFixture(repo, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    await expect(worker.listOpenJobs()).resolves.toHaveLength(0);
    await expectStatus("远处 suburb 的 Worker grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("本单 Worker Grab 之后改了 Service Area，仍能通过 getJob 看到自己那张单（#387）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);

    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");

    // Grab 后挪到 Christchurch：自己那张单不受可见性过滤。
    await saveWorkerProfileFixture(repo, "worker-1", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    await expect(worker.getJob(job.id)).resolves.toMatchObject({
      id: job.id,
      status: "grabbed",
      // 本单 Worker 拿完整地址（要去干活）。
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
  });

  // 送货字段（#473）：Pickup Reference 和送达地址的街道门牌、邮编对没
  // Grab 的 Worker 不下发（restricted，#12 决定 5），尺寸和重量公开；
  // 送达 suburb / city 只在「Worker 浏览开放中的 Job」的视图可见
  //（ADR 0019），getJob 默认档位照旧不下发。发布命令还不接收这些字段
  //（#474），用 repo 直接存一张 delivery 类 open Job。
  it("没 Grab 的 Worker 通过 getJob 拿不到 Pickup Reference 和送达地址；listOpenJobs 按 ADR 0019 带送达 suburb/city、仍拿不到街道门牌与 Pickup Reference；本单 Worker（Acceptance 前）、Requester、Operator 拿得到；cargoSize / cargoWeightKg 公开（#473）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const requester = commandsFor(USERS.requester, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);

    const delivery = PRESET_CATEGORIES.find((c) => c.id === "delivery")!;
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Deliver a parcel",
      description: { text: "Parcel delivery", lang: "en" },
      price: 10_000,
      timeWindow: validTimeWindow(),
      status: "open",
      publishedAt: NOW,
      // 取货地址照旧（Service Area 按它判断，#12 决定 2）。
      addressStreet: "2/15 Queen St",
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
      addressPostcode: "1062",
      category: snapshotOf(delivery),
      dropoffStreet: "88 Anzac Ave",
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      dropoffPostcode: "1010",
      pickupReference: "PKG-772019",
      cargoSize: "Fits in a station wagon",
      cargoWeightKg: 12,
    });

    // 没 Grab 的 Worker：getJob 里没有 restricted 的送货字段。
    const view = await worker.getJob(job.id);
    const RESTRICTED = [
      "pickupReference",
      "dropoffStreet",
      "dropoffSuburb",
      "dropoffCity",
      "dropoffPostcode",
    ] as const;
    for (const key of RESTRICTED) {
      expect(view, key).not.toHaveProperty(key);
    }
    // 特征串也不在任何值里（裁剪是删键，不留残余）。
    expect(JSON.stringify(view)).not.toContain("PKG-772019");
    expect(JSON.stringify(view)).not.toContain("88 Anzac Ave");
    expect(view).toMatchObject({
      cargoSize: "Fits in a station wagon",
      cargoWeightKg: 12,
    });

    // listOpenJobs 走浏览视图（ADR 0019）：suburb / city 可见，街道
    // 门牌、邮编、Pickup Reference 仍裁掉，cargo 保留。
    const open = await worker.listOpenJobs();
    expect(open).toHaveLength(1);
    const OPEN_RESTRICTED = [
      "pickupReference",
      "dropoffStreet",
      "dropoffPostcode",
    ] as const;
    for (const key of OPEN_RESTRICTED) {
      expect(open[0], key).not.toHaveProperty(key);
    }
    expect(JSON.stringify(open)).not.toContain("PKG-772019");
    expect(JSON.stringify(open)).not.toContain("88 Anzac Ave");
    expect(open[0]).toMatchObject({
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      cargoSize: "Fits in a station wagon",
      cargoWeightKg: 12,
    });

    // 对照：本单 Worker Grab 之后（Acceptance 前）拿全部送货字段。
    await worker.grab(job.id);
    await expect(worker.getJob(job.id)).resolves.toMatchObject({
      pickupReference: "PKG-772019",
      dropoffStreet: "88 Anzac Ave",
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      dropoffPostcode: "1010",
    });
    // 对照：本单 Requester、Operator 都拿得到。
    await expect(requester.getJob(job.id)).resolves.toMatchObject({
      pickupReference: "PKG-772019",
      dropoffStreet: "88 Anzac Ave",
    });
    await expect(operator.getJob(job.id)).resolves.toMatchObject({
      pickupReference: "PKG-772019",
      dropoffStreet: "88 Anzac Ave",
    });
  });

  // getJob 的显式选项（#2428，ADR 0019，详情页子票 #2430 接上）：未
  // Grab 的 Worker 看开放中的 Job 时补回送达 suburb / city，街道门牌、
  // 邮编、Pickup Reference、坐标仍裁掉；Grab 之后选项不收窄完整视图。
  it("getJob 带 openJobBrowsing：未 Grab 的 Worker 看开放中的 Job 带送达 suburb/city、不带街道门牌与 Pickup Reference；Grab 后仍完整（#2428）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await seedOpenJob(repo, snapshotOfPreset("delivery"), {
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

    const view = await worker.getJob(job.id, { openJobBrowsing: true });
    // 带送达区域，不带门牌级字段（坐标 ADR 0017 绝不下发）。
    expect(view).toMatchObject({
      dropoffSuburb: "Ponsonby",
      dropoffCity: "Auckland",
      cargoSize: "12 lengths of 4.8 m timber",
    });
    for (const key of [
      "dropoffStreet",
      "dropoffPostcode",
      "pickupReference",
      "dropoffLat",
      "dropoffLng",
    ] as const) {
      expect(view, key).not.toHaveProperty(key);
    }
    const viewText = JSON.stringify(view);
    expect(viewText).not.toContain("128 Ponsonby Road");
    expect(viewText).not.toContain("PM-48213");

    // Grab 之后（Acceptance 前）选项不收窄完整视图：本单 Worker 拿全部
    // 送货字段，与不带选项一致。
    await worker.grab(job.id);
    await expect(
      worker.getJob(job.id, { openJobBrowsing: true }),
    ).resolves.toMatchObject({
      dropoffStreet: "128 Ponsonby Road",
      dropoffSuburb: "Ponsonby",
      dropoffCity: "Auckland",
      dropoffPostcode: "1011",
      pickupReference: "PM-48213",
    });
  });

  // 送货类可见性回归（#474 AC3，#12）：发一张字段齐全、要求 trailer 的
  // delivery 单（经 publishJob，送货字段从本票起必填），对没有 trailer
  // 的 Worker 不可见——与不存在一致；装备齐全的 Worker 能看到。
  it("要求 trailer 的 delivery 单：没 trailer 的 Worker listOpenJobs 不出现、getJob undefined、grab 404；装备齐全的 Worker 能看到（#474）", async () => {
    const { repo, marketplace } = setup();
    // saveWorkerProfileFixture 固定给全部装备，没 trailer 的 Worker 直接
    // 写 repo（常驻照夹具：Ōtāhuhu，50km 内，Category 全选）。
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: ["ute", "car"],
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "delivery",
      address: ADDRESS,
      requiredEquipment: ["trailer"],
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

    // 没 trailer：列表里不出现、getJob 拿不到、grab 与不存在同款 404，
    // Job 仍是 open、没有 Assignment。
    await expect(worker.listOpenJobs()).resolves.toHaveLength(0);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("没 trailer 的 Worker grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);

    // 装备齐全（补上 trailer）：同一张单可见，能 Grab。
    await saveWorkerProfileFixture(repo, "worker-1");
    await expect(worker.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);
    await expect(worker.getJob(job.id)).resolves.toMatchObject({
      id: job.id,
      cargoSize: "12 lengths of 4.8 m timber",
    });
    // Grab 前装备齐全也拿不到送货隐私字段（Pickup Reference、送达地址）。
    for (const seen of [
      await worker.getJob(job.id),
      await worker.listOpenJobs(),
    ]) {
      const text = JSON.stringify(seen);
      expect(text).not.toContain("PM-48213");
      expect(text).not.toContain("128 Ponsonby Road");
    }
    await expect(worker.grab(job.id)).resolves.toMatchObject({
      status: "grabbed",
    });
  });

  // #718（#183 决定 4）：Job 要求 Credential（Category 预置并入的或
  // Requester 手选的）时，缺有效 Credential 的 Worker 在可抢列表里看不到
  // 该 Job；详情页直开仍可见、Grab 照旧被 marketplace 以
  // credentialMissing 拒（#624 的门槛不变）。列表过滤在命令层
  // visibleOpenJobsForWorker，isJobVisibleToWorker 本身不看 Credential
  //（getJob / grab 预检共用它，塞进去详情页就变 404 了）。
  it.each([
    ["没有对应记录", "none"],
    ["记录在 pending 状态", "pending"],
    ["记录被 rejected", "rejected"],
  ] as const)(
    "要求 Credential 的 Job（%s 的 Worker）：listOpenJobs / listOpenJobsWithRequesterRating 都不出现，getJob 仍能取到、grab credentialMissing（#718）",
    async (_label, credentialState) => {
      const { repo, marketplace } = setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const requester = commandsFor(USERS.requester, marketplace);
      const worker = commandsFor(USERS.worker, marketplace);
      if (credentialState !== "none") {
        for (const typeId of ["plumber", "electrician"]) {
          await repo.createWorkerCredential({
            id: `wc-${credentialState}-${typeId}`,
            workerId: "worker-1",
            typeId,
            licenceNumber: `LIC-${typeId}`,
            photoRef: "photo-1",
            status: credentialState,
            ...(credentialState === "rejected"
              ? { reviewedBy: "operator-1", reviewedAt: NOW }
              : {}),
            submittedAt: NOW,
          });
        }
      }
      // 一张 plumbing：Category 预置并入 plumber（#717）；一张
      // general-repair 手选 electrician。资料 / 装备 / 地址都满足，
      // 测的才是 Credential 过滤而不是其他可见性门槛。
      const plumbing = await requester.publishJob({
        ...publishInput(),
        categoryId: "plumbing",
        address: ADDRESS,
      });
      const electrical = await requester.publishJob({
        ...publishInput(),
        address: ADDRESS,
        requiredCredentials: ["electrician"],
      });

      for (const job of [plumbing, electrical]) {
        const listed = await worker.listOpenJobs();
        expect(listed.map((open) => open.id)).not.toContain(job.id);
        const rated = await worker.listOpenJobsWithRequesterRating();
        expect(rated.map((open) => open.job.id)).not.toContain(job.id);
        // 详情页直开不受影响（#183 决定 4）。
        await expect(worker.getJob(job.id)).resolves.toMatchObject({
          id: job.id,
        });
        // Grab 照旧被拒（#624），拒绝不留副作用：Job 仍 open。
        const rejection = await worker.grab(job.id).then(
          () => {
            throw new Error("expected the grab to be rejected");
          },
          (error: unknown) => error,
        );
        expect(isGrabRejectedError(rejection)).toBe(true);
        if (isGrabRejectedError(rejection)) {
          expect(rejection.code).toBe("credentialMissing");
        }
        expect((await repo.getJob(job.id))?.status).toBe("open");
      }
    },
  );

  it("Job 要求多项 Credential、Worker 只持有其中一部分有效的：列表看不到（缺任一项即过滤，#718）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    // 只持有有效的 electrician，没有 plumber。
    await repo.createWorkerCredential({
      id: "wc-partial-electrician",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "LIC-electrician",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    // plumbing 预置 plumber（#717），再手选 electrician：手选在前、
    // 预置在后，要求 ["electrician","plumber"]——持有的是第一项、缺的是
    // 第二项，只看第一项的实现会漏掉（顺序也断言住，防夹具悄悄失效）。
    const both = await requester.publishJob({
      ...publishInput(),
      categoryId: "plumbing",
      address: ADDRESS,
      requiredCredentials: ["electrician"],
    });
    expect(both.requiredCredentials).toEqual(["electrician", "plumber"]);
    // 对照：只要求 electrician 的 Job 能看到（证明过滤看的是缺项，而非一概隐藏）。
    const electricianOnly = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
      requiredCredentials: ["electrician"],
    });

    const listed = (await worker.listOpenJobs()).map((open) => open.id);
    expect(listed).toContain(electricianOnly.id);
    expect(listed).not.toContain(both.id);
    const rated = (await worker.listOpenJobsWithRequesterRating()).map(
      (open) => open.job.id,
    );
    expect(rated).toContain(electricianOnly.id);
    expect(rated).not.toContain(both.id);
  });

  it("Credential 过期后列表同样过滤：推过 expiresAt 前能看到、推过后看不到，getJob 仍能取到（#718）", async () => {
    const { repo, clock, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const expiresAt = new Date(NOW.getTime() + 24 * 3600_000);
    for (const typeId of ["plumber", "electrician"]) {
      await repo.createWorkerCredential({
        id: `wc-expiring-${typeId}`,
        workerId: "worker-1",
        typeId,
        licenceNumber: `LIC-${typeId}`,
        photoRef: "photo-1",
        status: "verified",
        expiresAt,
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }
    const plumbing = await requester.publishJob({
      ...publishInput(),
      categoryId: "plumbing",
      address: ADDRESS,
    });
    const before = await worker.listOpenJobs();
    expect(before.map((open) => open.id)).toContain(plumbing.id);

    clock.advance(expiresAt.getTime() - NOW.getTime() + 1);

    const after = await worker.listOpenJobs();
    expect(after.map((open) => open.id)).not.toContain(plumbing.id);
    // 详情页直开不受影响（#183 决定 4）。
    await expect(worker.getJob(plumbing.id)).resolves.toMatchObject({
      id: plumbing.id,
    });
  });

  it("持有全部有效 Credential 的 Worker 能看到要求 Credential 的 Job；不要求的 Job 照常可见；Requester / Operator 的列表不受影响（#718）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await saveWorkerProfileFixture(repo, "worker-2");
    const requester = commandsFor(USERS.requester, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    const holder = commandsAs(marketplace, "worker", "worker-2");
    const lacking = commandsFor(USERS.worker, marketplace);
    for (const typeId of ["plumber", "electrician"]) {
      await repo.createWorkerCredential({
        id: `wc-holder-${typeId}`,
        workerId: "worker-2",
        typeId,
        licenceNumber: `LIC-${typeId}`,
        photoRef: "photo-1",
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }
    const plumbing = await requester.publishJob({
      ...publishInput(),
      categoryId: "plumbing",
      address: ADDRESS,
    });
    const electrical = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
      requiredCredentials: ["electrician"],
    });
    const plain = await requester.publishJob({
      ...publishInput(),
      address: ADDRESS,
    });
    const allIds = [plumbing.id, electrical.id, plain.id].sort();

    // 持有全部有效 Credential：三张都在（评分版列表同样）。
    const holderListed = await holder.listOpenJobs();
    expect(holderListed.map((open) => open.id).sort()).toEqual(allIds);
    const holderRated = await holder.listOpenJobsWithRequesterRating();
    expect(holderRated.map((open) => open.job.id).sort()).toEqual(allIds);

    // 缺 Credential 的 Worker：只剩不要求 Credential 的那张。
    await expect(lacking.listOpenJobs()).resolves.toMatchObject([
      { id: plain.id },
    ]);

    // Requester / Operator 的列表不受影响：三张都在。
    for (const commands of [requester, operator]) {
      const listed = await commands.listOpenJobs();
      expect(listed.map((open) => open.id).sort()).toEqual(allIds);
    }
  });

  it("非本单 Worker 对别人已 Grab、但对自己不可见的单调 getJob 返回 undefined（本单例外只给本单 Worker，#387）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    await saveWorkerProfileFixture(repo, "worker-2", {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const worker = commandsFor(USERS.worker, marketplace);
    const otherWorker = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);

    await worker.grab(job.id);

    await expect(otherWorker.getJob(job.id)).resolves.toBeUndefined();
  });

  it("operator 调 getJob 能拿到查不到 suburb 的 Job；Worker 对它 grab 404（#387）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    // suburb 不在内置中心点表里：对所有 Worker 不可见（ADR 0009），
    // 发布只警告不拦（#382），Operator / Requester 照常可见。
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: { ...ADDRESS, suburb: "Not A Real Suburb" },
    });

    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("查不到 suburb 的 Job，Worker grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    await expect(operator.getJob(job.id)).resolves.toMatchObject({
      id: job.id,
      status: "open",
      addressSuburb: "Not A Real Suburb",
    });
  });

  // #581：待付款 / 支付失败的 Job 对 Worker 按不存在处理。先建一张
  // 本来对 Worker 可见的单（带地址、有资料）再改状态，测的才是状态
  // 过滤而不是 Service Area 过滤；Requester（本人）与 Operator 照常可见。
  it.each(["pendingPayment", "paymentFailed"] as const)(
    "%s 的 Job 对 Worker 不可见：getJob undefined、grab 404 且状态不变；Requester 与 Operator 照常可见（#581）",
    async (status) => {
      const { repo, marketplace } = await setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const worker = commandsFor(USERS.worker, marketplace);
      const requester = commandsFor(USERS.requester, marketplace);
      const operator = commandsFor(USERS.operator, marketplace);
      const published = await openJob(marketplace, true);
      const job = await repo.updateJob({ ...published, status });

      await expect(worker.getJob(job.id)).resolves.toBeUndefined();
      await expect(worker.listOpenJobs()).resolves.toHaveLength(0);
      await expectStatus(`${status} 的 Job，Worker grab`, 404, () =>
        worker.grab(job.id),
      );
      expect((await repo.getJob(job.id))?.status).toBe(status);
      expect(await repo.listAssignments()).toEqual([]);

      await expect(requester.getJob(job.id)).resolves.toMatchObject({
        id: job.id,
        status,
      });
      await expect(operator.getJob(job.id)).resolves.toMatchObject({
        id: job.id,
        status,
      });
    },
  );
});

/** 建一个 Worker 账号（setup 的 InMemoryRepository 里没有用户，
 * 不先 createUser 的话 markWorker 一律 404）。
 * （#745 起提到模块层：Favorite / Block 与开放阶段全链路共用。） */
async function createWorker(
  repo: InMemoryRepository,
  id: string,
  phone: string,
) {
  await repo.createUser({ id, phone, role: "worker" });
}

/**
 * 门槛归零、senior / certified 要求 Credential 的 tier 规则：持有效
 * Credential 的 Worker 判到 certified（Priority 资格），没有的最高
 * skilled。#1049 的 Priority Window 用例与开放阶段全链路（#15）共用；
 * 改过规则的用例在 finally 恢复默认。
 */
const zeroBars = (requiresCredential: boolean) =>
  DEFAULT_TIER_RULES.map((rule) => ({
    ...rule,
    minCompletedJobs: 0,
    minAverageRating: null,
    requiresCredential:
      requiresCredential &&
      (rule.tier === "senior" || rule.tier === "certified"),
  }));

/** 给 Worker 一条有效（未过期）的 verified Credential：判到 certified。 */
function createWorkerCredential(workerId: string, id: string) {
  return {
    id,
    workerId,
    typeId: "electrician",
    licenceNumber: `EW-${id}`,
    photoRef: `photo-${id}`,
    status: "verified" as const,
    expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
    reviewedBy: "operator-1",
    reviewedAt: NOW,
    submittedAt: NOW,
  };
}

// #2808（UAT4 X4）：只缺 Equipment 时直链打开详情不再 404，改显示说明
// 卡——命令层 missingEquipmentForJob 只在这条例外成立时返回缺的 id；
// 有任何别的不可见原因（Block、Service Area、Category、Favorite 专属
// 期、非 open）照旧 undefined，详情页 404，不借说明卡泄露原因。
describe("missingEquipmentForJob：只缺 Equipment 的直链说明（#2808，UAT4 X4）", () => {
  // 没有全部装备的 Worker 资料：常驻照夹具（Ōtāhuhu、50km），Category
  // 全选，装备只留 car / ute（少 van 和 trailer）。
  async function savePartialEquipmentProfile(repo: InMemoryRepository) {
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: ["car", "ute"],
    });
  }

  it("只缺 Equipment：返回缺的 id（顺序照 Job 的 requiredEquipment）；列表 / 详情 / grab 照旧不可见，装备补齐后 undefined", async () => {
    const { repo, marketplace } = setup();
    await savePartialEquipmentProfile(repo);
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van", "trailer"],
    });

    // 缺 Equipment 的可抢列表 / 详情 / grab 行为不变（#474 的口径），
    // 只有 missingEquipmentForJob 给出缺的 id（顺序照 requiredEquipment）。
    await expect(worker.listOpenJobs()).resolves.toEqual([]);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("缺 Equipment 的 Worker grab", 404, () =>
      worker.grab(job.id),
    );
    await expect(worker.missingEquipmentForJob(job.id)).resolves.toEqual([
      "van",
      "trailer",
    ]);

    // 装备补齐（夹具给全部装备）：不再缺，返回 undefined，详情恢复可见。
    await saveWorkerProfileFixture(repo, "worker-1");
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
    await expect(worker.getJob(job.id)).resolves.toMatchObject({ id: job.id });
  });

  it("装备齐全：undefined（不算缺，详情本来就能打开）", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van", "trailer"],
    });
    await expect(worker.getJob(job.id)).resolves.toMatchObject({ id: job.id });
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });

  it("Job 不存在：undefined（与不可见同口径）", async () => {
    const { marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    await expect(
      worker.missingEquipmentForJob("no-such-job"),
    ).resolves.toBeUndefined();
  });

  it("非 Worker 角色：undefined（只有 Worker 可调）", async () => {
    const { repo, marketplace } = setup();
    await savePartialEquipmentProfile(repo);
    const requester = commandsFor(USERS.requester, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    await expect(
      requester.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
    const operator = commandsFor(USERS.operator, marketplace);
    await expect(
      operator.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });

  it("缺 Equipment 且被该 Requester Block：undefined（照旧 404，不泄露被 Block）", async () => {
    const { repo, marketplace } = setup();
    await savePartialEquipmentProfile(repo);
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    // markWorker 要求 Worker 账号存在（requester-marks 的前置）。
    await createWorker(repo, "worker-1", "+64210000002");
    await requester.markWorker("worker-1", "block");
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });

  it("缺 Equipment 且不在 Service Area：undefined（照旧 404，不泄露位置距离）", async () => {
    const { repo, marketplace } = setup();
    // 常驻 Christchurch：Ōtāhuhu 的 Job 远超 50km。
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Riccarton",
      homeCity: "Christchurch",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: ["car", "ute"],
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });

  it("缺 Equipment 且 Category 不符：undefined（照旧 404，不泄露原因）", async () => {
    const { repo, marketplace } = setup();
    await repo.saveWorkerProfile({
      userId: "worker-1",
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      // Category 只留 gardening：general-repair 的单对它不可见。
      categoryIds: ["gardening"],
      equipment: ["car", "ute"],
    });
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });

  it("缺 Equipment 且在 Favorite 专属期内（非 Favorite）：undefined；拨过专属期后返回缺的 id", async () => {
    const { repo, marketplace, clock } = setup();
    await savePartialEquipmentProfile(repo);
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    // 发布时该 owner 已有 Favorite（worker-2）：新 Job 进入 Favorite
    // 专属期，非 Favorite 的 worker-1 暂时不可见。Favorite 候选要求
    // 持有资料（可见性判定要 Category / Service Area / Equipment），
    // worker-2 照夹具补齐。
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    await requester.markWorker("worker-2", "favorite");
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    expect((await repo.getJobOpenPhase(job.id))?.favoriteUntil).toEqual(
      new Date(NOW.getTime() + 30 * 60_000),
    );
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();

    // 拨过专属期：剩下的唯一不可见原因是缺 Equipment，说明卡数据放行。
    clock.advance(30 * 60_000);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(worker.missingEquipmentForJob(job.id)).resolves.toEqual([
      "van",
    ]);
  });

  it("缺 Equipment 且 Job 已不是 open（被抢走）：undefined（照旧 404）", async () => {
    const { repo, marketplace } = setup();
    await savePartialEquipmentProfile(repo);
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const equipped = commandsAs(marketplace, "worker", "worker-2");
    const job = await requester.publishJob({
      ...publishInput(),
      categoryId: "general-repair",
      address: ADDRESS,
      requiredEquipment: ["van"],
    });
    await equipped.grab(job.id);
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(
      worker.missingEquipmentForJob(job.id),
    ).resolves.toBeUndefined();
  });
});

// #2816（UAT4 X10）：Worker 页迟到提示的签到截止时刻只给本单 Worker——
// 别的 Worker、不存在的单一律 undefined（不泄露别人的单），非 Worker
// 角色 403。截止 = Time Window 开始 + Category 当前宽限（与拒签同口径）。
describe("noShowDeadline：迟到提示的签到截止时刻（#2816，UAT4 X10）", () => {
  /** worker-1 抢到一单，Category 宽限改成 45 分钟（非默认值，守住读的是
   * Category 当前值）。 */
  async function grabbedWithGrace(
    repo: InMemoryRepository,
    marketplace: Marketplace,
  ) {
    const job = await openJob(marketplace);
    const category = await repo.getCategory(job.category!.categoryId);
    expect(category).toBeDefined();
    await repo.saveCategory({ ...category!, noShowGraceMinutes: 45 });
    const assignment = await marketplace.grab("worker-1", job.id);
    return { job, assignment };
  }

  it("本单 Worker：Time Window 开始 + Category 当前宽限", async () => {
    const { repo, marketplace } = setup();
    const { job, assignment } = await grabbedWithGrace(repo, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    await expect(worker.noShowDeadline(assignment.id)).resolves.toEqual(
      new Date(job.timeWindow.start.getTime() + 45 * 60_000),
    );
  });

  it("别的 Worker 调同一个 assignmentId：undefined（不给别人的单）", async () => {
    const { repo, marketplace } = setup();
    const { assignment } = await grabbedWithGrace(repo, marketplace);
    const other = commandsAs(marketplace, "worker", "worker-2");
    await expect(
      other.noShowDeadline(assignment.id),
    ).resolves.toBeUndefined();
  });

  it("assignmentId 不存在：undefined", async () => {
    const { marketplace } = setup();
    const worker = commandsFor(USERS.worker, marketplace);
    await expect(
      worker.noShowDeadline("no-such-assignment"),
    ).resolves.toBeUndefined();
  });

  it("requester / operator 调用：403（真实 assignmentId 也进不了 core）", async () => {
    const { repo, marketplace } = setup();
    const { assignment } = await grabbedWithGrace(repo, marketplace);
    await expectForbidden("requester 调 noShowDeadline 应被拒", () =>
      commandsFor(USERS.requester, marketplace).noShowDeadline(assignment.id),
    );
    await expectForbidden("operator 调 noShowDeadline 应被拒", () =>
      commandsFor(USERS.operator, marketplace).noShowDeadline(assignment.id),
    );
  });
});

describe("Requester 对 Worker 的 Favorite / Block 标记（#874）", () => {

  it("markWorker / unmarkWorker / listWorkerMarks：标记、按 workerId 升序返回、后写覆盖、取消；owner 固定是会话用户（#874）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await createWorker(repo, "worker-2", "+64210000099");
    const requester = commandsFor(USERS.requester, marketplace);

    await expect(requester.listWorkerMarks()).resolves.toEqual([]);
    await requester.markWorker("worker-2", "block");
    await requester.markWorker("worker-1", "favorite");
    await expect(requester.listWorkerMarks()).resolves.toEqual([
      {
        ownerId: "requester-1",
        workerId: "worker-1",
        kind: "favorite",
        createdAt: expect.any(Date),
        markedBy: null,
      },
      {
        ownerId: "requester-1",
        workerId: "worker-2",
        kind: "block",
        createdAt: expect.any(Date),
        markedBy: null,
      },
    ]);

    // 同一 (owner, worker) 后写覆盖：kind 改变也是覆盖，不新增一条。
    await requester.markWorker("worker-2", "favorite");
    await expect(requester.listWorkerMarks()).resolves.toMatchObject([
      { workerId: "worker-1", kind: "favorite" },
      { workerId: "worker-2", kind: "favorite" },
    ]);

    await requester.unmarkWorker("worker-1");
    await expect(requester.listWorkerMarks()).resolves.toMatchObject([
      { workerId: "worker-2" },
    ]);

    // owner 固定是会话用户（不接受 onBehalfOf）：别的 Requester 看不到。
    const other = commandsAs(marketplace, "requester", "requester-2");
    await expect(other.listWorkerMarks()).resolves.toEqual([]);
  });

  it.each([
    ...controlChars,
    ...emptyAndLong,
    ...nonStrings,
  ])("markWorker / unmarkWorker：workerId 形状不对（$label）→ 404 且不写库（#874）", async ({ value }) => {
    const { repo, marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);

    await expectStatus("markWorker 形状不对的 id", 404, () =>
      requester.markWorker(value as string, "favorite"),
    );
    await expectStatus("unmarkWorker 形状不对的 id", 404, () =>
      requester.unmarkWorker(value as string),
    );
    await expect(repo.listRequesterMarks("requester-1")).resolves.toEqual([]);
  });

  it("markWorker / unmarkWorker：workerId 不存在、是 Requester、是 Operator → 404 且不写库（#874）", async () => {
    const { repo, marketplace } = setup();
    await repo.createUser({
      id: "requester-2",
      phone: "+64210000088",
      role: "requester",
    });
    await repo.createUser({
      id: "operator-9",
      phone: "+64210000089",
      role: "operator",
    });
    const requester = commandsFor(USERS.requester, marketplace);

    await expectStatus("不存在的 id", 404, () =>
      requester.markWorker("worker-x", "favorite"),
    );
    await expectStatus("Requester 的 id", 404, () =>
      requester.markWorker("requester-2", "block"),
    );
    await expectStatus("Operator 的 id", 404, () =>
      requester.markWorker("operator-9", "favorite"),
    );
    await expectStatus("unmarkWorker 对 Requester 的 id", 404, () =>
      requester.unmarkWorker("requester-2"),
    );
    await expect(repo.listRequesterMarks("requester-1")).resolves.toEqual([]);
  });

  it("Requester 标 Block 后：该 Requester 的 Job 从可抢列表消失、getJob / getJobRequesterRating undefined、grab 404 且 Job 仍 open；改 Favorite 或取消标记后恢复可见（#874）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);

    // 前置：没标记时对这名 Worker 可见（#387 的口径都满足）。
    await expect(worker.listOpenJobs()).resolves.toMatchObject([{ id: job.id }]);
    await expect(
      worker.listOpenJobsWithRequesterRating(),
    ).resolves.toHaveLength(1);
    await expect(worker.getJob(job.id)).resolves.toMatchObject({ id: job.id });
    await expect(worker.getJobRequesterRating(job.id)).resolves.toEqual({
      average: null,
      count: 0,
    });

    await requester.markWorker("worker-1", "block");

    // 不可见与不存在同口径（ADR 0009）：列表过滤、getJob / 评分 undefined、
    // grab 404 且状态不变（在 marketplace.grab 之前拒绝）。
    await expect(worker.listOpenJobs()).resolves.toEqual([]);
    await expect(worker.listOpenJobsWithRequesterRating()).resolves.toEqual([]);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expect(worker.getJobRequesterRating(job.id)).resolves.toBeUndefined();
    await expectStatus("被 Block 的 Worker grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);

    // 改成 Favorite：Job 恢复可见（favorite 不挡）。
    await requester.markWorker("worker-1", "favorite");
    await expect(worker.listOpenJobs()).resolves.toMatchObject([{ id: job.id }]);

    // 再标 Block 后取消标记：同样恢复可见，并且这次能 Grab 成功。
    await requester.markWorker("worker-1", "block");
    await requester.unmarkWorker("worker-1");
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("Favorite 专属期（#742）：非 Favorite 的 Worker 看不到新发的 Job（列表 / 详情 / grab 同 Block 口径），拨过专属期后恢复可见、能 Grab", async () => {
    const { repo, marketplace, clock } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const requester = commandsFor(USERS.requester, marketplace);
    await requester.markWorker("worker-1", "favorite");
    const favorite = commandsFor(USERS.worker, marketplace);
    const other = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);

    // 前置：发布时 worker-1 是可见的 Favorite 候选，专属期没被跳过
    //（默认配置 30 分钟；两人都是 newcomer，Priority 没有候选）。
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase?.favoriteUntil).toEqual(new Date(NOW.getTime() + 30 * 60_000));

    // 专属期内：该 owner 的 Favorite 照常可见（逐级放开，#15 的决定）。
    await expect(favorite.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);
    await expect(favorite.getJob(job.id)).resolves.toMatchObject({
      id: job.id,
    });

    // 非 Favorite 的 Worker：不可见与不存在同口径（ADR 0009，沿用
    // #874 的写法），grab 在 marketplace.grab 之前拒绝、Job 仍是 open。
    await expect(other.listOpenJobs()).resolves.toEqual([]);
    await expect(other.listOpenJobsWithRequesterRating()).resolves.toEqual([]);
    await expect(other.getJob(job.id)).resolves.toBeUndefined();
    await expect(other.getJobRequesterRating(job.id)).resolves.toBeUndefined();
    await expectStatus("专属期内的非 Favorite grab", 404, () =>
      other.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);

    // 拨过专属期（NOW + 30 分钟 = favoriteUntil = priorityUntil）：
    // 边界算进入下一阶段，非 Favorite 恢复可见、能 Grab。
    clock.advance(30 * 60_000);
    await expect(other.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);
    const assignment = await other.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("Favorite 专属期（#742）：该 owner 的 Favorite 能直接 Grab 新发的 Job", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    await requester.markWorker("worker-1", "favorite");
    const favorite = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    expect((await repo.getJobOpenPhase(job.id))?.favoriteUntil).toEqual(
      new Date(NOW.getTime() + 30 * 60_000),
    );

    const assignment = await favorite.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("Block 优先于开放阶段（#742）：专属期内把 Favorite 改成 Block，同一个人立刻看不到（同一 owner 只有一种标记，#735）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    await requester.markWorker("worker-1", "favorite");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    await expect(worker.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);

    // 同一 (owner, worker) 后写覆盖：改成 Block 后先判 Block、不看阶段。
    await requester.markWorker("worker-1", "block");
    await expect(worker.listOpenJobs()).resolves.toEqual([]);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("被改标 Block 的 Favorite grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
  });

  it("Block 优先于开放阶段（#1050）：被 Block 的 Worker 列表与 Grab 都不读阶段记录（先 Block 再阶段）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    await requester.markWorker("worker-1", "block");

    // spy 装在 markWorker 之后（标记写入不读阶段记录）；标记查询
    //（#3355 起是 listRequesterMarksForWorker 一次查完）用来立靶子：
    // 请求确实走到了 Block 判定，否定断言不是空过。
    const markSpy = vi.spyOn(repo, "listRequesterMarksForWorker");
    const phaseSpy = vi.spyOn(repo, "getJobOpenPhase");

    // 列表：被 Block 的 Requester 的 Job 按不存在处理（#874），且不查
    // 阶段记录。
    await expect(worker.listOpenJobs()).resolves.toEqual([]);
    expect(markSpy).toHaveBeenCalled();
    expect(phaseSpy).not.toHaveBeenCalled();

    // Grab：同样先判 Block（404），也不查阶段记录——404 且阶段查询一次
    // 没发生，说明拒绝来自 Block 判定而不是 hidden。
    await expectStatus("被 Block 的 grab", 404, () => worker.grab(job.id));
    expect(phaseSpy).not.toHaveBeenCalled();
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("Priority Window 内（#742）：非 Favorite、没有 Priority 资格的 Worker 仍看得到，Grab 被拒 openPhase（#1049）（#742 验收补）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const other = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);
    // 直接写阶段记录：专属期已过（边界算进入下一阶段），处在 Priority
    // Window 内；worker-2 是 newcomer，openPhaseAccess 判为 waiting。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    await expect(
      marketplace.openPhaseAccessFor(job, "worker-2", undefined),
    ).resolves.toMatchObject({ kind: "waiting" });

    // 列表 / 详情仍可见（waiting 不隐藏，逐级放开 #15 的决定），但 Grab
    // 被命令层拦下（#1049）：Job 不被写、仍 open、没有新 Assignment。
    await expect(other.listOpenJobs()).resolves.toMatchObject([{ id: job.id }]);
    await expect(other.getJob(job.id)).resolves.toMatchObject({ id: job.id });
    const rejection = await other.grab(job.id).then(
      () => {
        throw new Error("expected the priority-window grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("openPhase");
    }
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("Priority Window 内（#1049）：certified Worker 与该 owner 的 Favorite 同一时刻能 Grab；拨过 Priority Window 后原先被拒的 Worker Grab 成功", async () => {
    const { repo, marketplace, clock } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    await createWorker(repo, "worker-3", "+64210000099");
    await saveWorkerProfileFixture(repo, "worker-3");
    // 门槛归零、senior / certified 都要求 Credential（写法照
    // app/core/marketplace.test.ts #742 的 zeroBars 第一轮）：持有效
    // Credential 的 worker-1 判到 certified（Priority 资格），没有的
    // worker-2 / worker-3 最高 skilled，Priority Window 内判 waiting。
    await repo.saveTierRules(zeroBars(true));
    await repo.createWorkerCredential(
      createWorkerCredential("worker-1", "wc-1049-a"),
    );
    const requester = commandsFor(USERS.requester, marketplace);
    await requester.markWorker("worker-3", "favorite");
    const senior = commandsAs(marketplace, "worker", "worker-1");
    const other = commandsAs(marketplace, "worker", "worker-2");
    const favorite = commandsAs(marketplace, "worker", "worker-3");
    const job = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });

    // 同一时刻：senior（有 Priority 资格）与该 owner 的 Favorite 都能
    // 直接 Grab 成功——各拿一张同配置的单验证，互不挤占。
    const seniorJob = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(seniorJob.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    const favoriteJob = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(favoriteJob.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    await expect(senior.grab(seniorJob.id)).resolves.toMatchObject({
      status: "grabbed",
    });
    await expect(favorite.grab(favoriteJob.id)).resolves.toMatchObject({
      status: "grabbed",
    });

    // waiting 的 worker-2 对第三张单被拒（#1049）：Job 仍 open、无新
    // Assignment。
    const rejection = await other.grab(job.id).then(
      () => {
        throw new Error("expected the priority-window grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("openPhase");
    }
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === job.id),
    ).toEqual([]);

    // 拨过 Priority Window（NOW + 10 分钟 = priorityUntil）：边界算进入
    // 下一阶段，原先被拒的 worker-2 Grab 成功。
    clock.advance(10 * 60_000);
    await expect(other.grab(job.id)).resolves.toMatchObject({
      status: "grabbed",
    });
  });

  it("同一请求里 Tier 只算一次（#1050）：可抢列表里 3 张 Priority Window 内的 Job 也只读一次 workerTierStats，不在窗口的 Job 不读", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    // Tier 够格（写法照上面 #1049 的用例）：certified，Priority Window
    // 内的 Job 判 open 而不是 waiting。
    await repo.saveTierRules(zeroBars(true));
    await repo.createWorkerCredential(
      createWorkerCredential("worker-1", "wc-1050-a"),
    );
    const inWindowIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const job = await openJob(marketplace, true);
      // 阶段记录直接写（写法照 #1049 的用例）：专属期已过（边界算进入
      // 下一阶段），正处 Priority Window 内。
      await repo.saveJobOpenPhase(job.id, {
        favoriteUntil: NOW,
        priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
      });
      inWindowIds.push(job.id);
    }
    // 不在窗口的 Job：阶段已过（边界算公开），不触发 Tier 计算。
    const pastJob = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(pastJob.id, {
      favoriteUntil: NOW,
      priorityUntil: NOW,
    });

    const worker = commandsAs(marketplace, "worker", "worker-1");
    // spy 装在发布与写阶段之后：发布时候选判定也会读 Tier（#1049 口径）。
    const tierStats = vi.spyOn(repo, "workerTierStats");
    try {
      const rows = await worker.listOpenJobs();
      expect(rows).toHaveLength(4);
      expect(rows.map((row) => row.id)).toEqual(
        expect.arrayContaining([...inWindowIds, pastJob.id]),
      );
      // 3 张在窗口的 Job 共用同一个请求内的缓存格：Tier 整个请求只算
      // 一次；不在窗口的那张不参与。
      expect(tierStats).toHaveBeenCalledTimes(1);
    } finally {
      tierStats.mockRestore();
    }
  });

  it("同一请求里不在 Priority Window 的 Job 不触发 Tier 计算（#1050）：列表只有这类 Job 时 workerTierStats 一次都不读", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const job = await openJob(marketplace, true);
    // 阶段已过（边界算公开）：openPhaseAccessFor 在读 Tier 之前就放行。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: NOW,
    });
    const worker = commandsAs(marketplace, "worker", "worker-1");
    const tierStats = vi.spyOn(repo, "workerTierStats");
    try {
      await expect(worker.listOpenJobs()).resolves.toMatchObject([
        { id: job.id },
      ]);
      expect(tierStats).not.toHaveBeenCalled();
    } finally {
      tierStats.mockRestore();
    }
  });

  it("Priority Window 内的 Grab（#1050）：开放阶段判定、事先评估与 core grab 共用缓存格，workerTierStats 只读一次", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.saveTierRules(zeroBars(true));
    await repo.createWorkerCredential(
      createWorkerCredential("worker-1", "wc-1050-b"),
    );
    const job = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    const worker = commandsAs(marketplace, "worker", "worker-1");
    // spy 装在发布与写阶段之后，只计 Grab 这一段。
    const tierStats = vi.spyOn(repo, "workerTierStats");
    try {
      await expect(worker.grab(job.id)).resolves.toMatchObject({
        status: "grabbed",
      });
      // 命令层开放阶段判定算过一次后，grabBlockersFor 与 core grab 的
      // 并发上限都复用同一个请求内的判定。
      expect(tierStats).toHaveBeenCalledTimes(1);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      tierStats.mockRestore();
    }
  });

  it("详情页 grabBlockerFor 在 Priority Window 内（#1050）：开放阶段判定与事先评估共用缓存格，workerTierStats 只读一次", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.saveTierRules(zeroBars(true));
    await repo.createWorkerCredential(
      createWorkerCredential("worker-1", "wc-1050-d"),
    );
    const job = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    const worker = commandsAs(marketplace, "worker", "worker-1");
    const tierStats = vi.spyOn(repo, "workerTierStats");
    try {
      await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();
      expect(tierStats).toHaveBeenCalledTimes(1);
    } finally {
      tierStats.mockRestore();
    }
  });

  // #744：开放时刻只对 waiting 下发。命令层的口径是「键只在 waiting 行
  // 存在」（路由层再转成 null），这里断言键的有无——只断言值会被路由
  // 的 undefined → null 归一化盖住，区分不出 open 行多带了键。
  it("开放时刻（#744）：waiting 的行带 opensAt = priorityUntil、getJobOpenPhase 回 { opensAt }；公开阶段 / Favorite / Tier 够 / 本单 Worker 都不带这个键；Requester 403；专属期内非 Favorite 看不到（#742 回归）", async () => {
    const { repo, marketplace, clock } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsAs(marketplace, "worker", "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const job = await openJob(marketplace, true);
    // 专属期已过（边界算进入下一阶段）、Priority Window 剩 10 分钟：
    // worker-1 是 newcomer（默认规则够不着 senior / certified）→ waiting。
    const priorityUntil = new Date(NOW.getTime() + 10 * 60_000);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil,
    });

    // waiting：行的 opensAt 键存在、值是 priorityUntil（Date 原样，不
    // 换形）；详情命令回 { opensAt }，键只有这一个。
    const rows = await worker.listOpenJobsWithRequesterRating();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.job.id).toBe(job.id);
    expect(rows[0]?.opensAt).toEqual(priorityUntil);
    await expect(worker.getJobOpenPhase(job.id)).resolves.toEqual({
      opensAt: priorityUntil,
    });

    // Priority Window 内的 Favorite：可见但行不带 opensAt 键（键不存在，
    // 不是 undefined 值），详情命令 undefined——不区分 Favorite 与 Tier
    // 够，也不暴露设过 Favorite（#15 的顾虑）。
    await requester.markWorker("worker-1", "favorite");
    const favoriteRows = await worker.listOpenJobsWithRequesterRating();
    expect(favoriteRows).toHaveLength(1);
    expect("opensAt" in (favoriteRows[0] ?? {})).toBe(false);
    await expect(worker.getJobOpenPhase(job.id)).resolves.toBeUndefined();
    await requester.unmarkWorker("worker-1");

    // Tier 够（skilled / senior 降到 0 单 / 无评分，阈值单调）：同样
    // 可见、没有时刻；降档规则保留，本单 Worker 分支要用（窗口内抢）。
    await repo.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "skilled" || rule.tier === "senior"
          ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
          : rule,
      ),
    );
    const tierRows = await worker.listOpenJobsWithRequesterRating();
    expect(tierRows).toHaveLength(1);
    expect("opensAt" in (tierRows[0] ?? {})).toBe(false);
    await expect(worker.getJobOpenPhase(job.id)).resolves.toBeUndefined();

    // 本单 Worker（#387 例外不走阶段判定）：窗口内也 undefined。
    await worker.grab(job.id);
    await expect(worker.listOpenJobsWithRequesterRating()).resolves.toEqual(
      [],
    );
    await expect(worker.getJobOpenPhase(job.id)).resolves.toBeUndefined();

    // 拨过 Priority Window（公开阶段）：行不带 opensAt 键，详情命令
    // undefined。
    clock.advance(10 * 60_000);
    const openRows = await worker.listOpenJobsWithRequesterRating();
    expect(openRows).toHaveLength(0); // 已被自己抢走，不在可抢列表
    await expect(worker.getJobOpenPhase(job.id)).resolves.toBeUndefined();

    // Requester 不能查（#744：Worker 的查询）。
    await expectForbidden("requester getJobOpenPhase", () =>
      requester.getJobOpenPhase(job.id),
    );

    // 专属期内非 Favorite（#742 回归，验收标准 1 前半句）：另一张专属
    // 期内的单——该 owner 的 Favorite（worker-2）可见、无时刻；非
    // Favorite（worker-1）列表为空、详情 undefined、开放时刻 undefined。
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    await requester.markWorker("worker-2", "favorite");
    const job2 = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(job2.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 60 * 60_000),
    });
    const favorite = commandsAs(marketplace, "worker", "worker-2");
    const favoriteRows2 = await favorite.listOpenJobsWithRequesterRating();
    expect(favoriteRows2.map((row) => row.job.id)).toEqual([job2.id]);
    expect("opensAt" in (favoriteRows2[0] ?? {})).toBe(false);
    await expect(favorite.getJobOpenPhase(job2.id)).resolves.toBeUndefined();
    const hidden = commandsAs(marketplace, "worker", "worker-1");
    await expect(hidden.listOpenJobsWithRequesterRating()).resolves.toEqual(
      [],
    );
    await expect(hidden.getJob(job2.id)).resolves.toBeUndefined();
    await expect(hidden.getJobOpenPhase(job2.id)).resolves.toBeUndefined();
  });

  it("Worker 在被 Block 之前已经接下的那一单，自己仍然看得到（#874，#738 的决定）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");

    await requester.markWorker("worker-1", "block");

    // 本单 Worker 例外：已接下的单不受 Block 影响（照 #387 的 Service
    // Area 例外同款写法断言 getJob 仍可见，地址完整下发）。
    await expect(worker.getJob(job.id)).resolves.toMatchObject({
      id: job.id,
      status: "grabbed",
      addressStreet: "2/15 Queen St",
      addressPostcode: "1062",
    });
  });

  it("Block 只挡标记人自己的 Job，标记写在会话用户名下：requester-1 的 Block 不影响 requester-2 的 Job，requester-2 的 unmark 删不掉 requester-1 的标记（#874）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const other = commandsAs(marketplace, "requester", "requester-2");
    const worker = commandsFor(USERS.worker, marketplace);
    const blockedJob = await openJob(marketplace, true);
    const otherJob = await marketplace.publishJob({
      requesterId: "requester-2",
      ...publishInput(),
      address: ADDRESS,
    });

    await requester.markWorker("worker-1", "block");
    // 写在会话用户名下，不写到别人名下
    await expect(repo.listRequesterMarks("requester-1")).resolves.toMatchObject(
      [{ workerId: "worker-1", kind: "block" }],
    );
    await expect(repo.listRequesterMarks("requester-2")).resolves.toEqual([]);

    // 混合列表里只滤掉 requester-1 的单
    await expect(worker.listOpenJobs()).resolves.toMatchObject([
      { id: otherJob.id },
    ]);
    await expect(
      worker.listOpenJobsWithRequesterRating(),
    ).resolves.toHaveLength(1);
    await expect(worker.getJob(otherJob.id)).resolves.toMatchObject({
      id: otherJob.id,
    });
    await expect(worker.getJob(blockedJob.id)).resolves.toBeUndefined();

    // requester-2 的 unmark 只动自己名下（本来就没有），requester-1 的 Block 还在
    await other.unmarkWorker("worker-1");
    await expect(
      repo.getRequesterMark("requester-1", "worker-1"),
    ).resolves.toBe("block");
    // requester-2 自己标 Favorite 也只写到 requester-2 名下
    await other.markWorker("worker-1", "favorite");
    await expect(
      repo.getRequesterMark("requester-2", "worker-1"),
    ).resolves.toBe("favorite");
    await expect(
      repo.getRequesterMark("requester-1", "worker-1"),
    ).resolves.toBe("block");

    const assignment = await worker.grab(otherJob.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("Block 过滤按 job.requesterId 查标记（与 owner 同口径）：直接写仓储的 Organization 标记挡住 orgId 名下的 Job（#874，ADR 0007）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    // requesterId 直接给 orgId（照 #186 的用例）：Member 以 Organization
    // 名义发布的 Job，requesterId 也是这个 orgId。
    const job = await marketplace.publishJob({
      requesterId: "org-1",
      ...publishInput(),
      address: ADDRESS,
    });
    await expect(worker.listOpenJobs()).resolves.toMatchObject([{ id: job.id }]);

    // Organization 名义的标记（谁能管理见 #740）直接写仓储：写进来就
    // 自动对所有 Member 发布的 Job 生效——过滤按 job.requesterId 查，
    // 不按发布人。
    await repo.setRequesterMark("org-1", "worker-1", "block");

    await expect(worker.listOpenJobs()).resolves.toEqual([]);
    await expect(
      worker.listOpenJobsWithRequesterRating(),
    ).resolves.toEqual([]);
    await expect(worker.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("被组织 Block 的 Worker grab", 404, () =>
      worker.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
  });

  it("同一次可抢列表请求里，标记整批查一次（#3355：listRequesterMarksForWorker 1 次，getRequesterMark 0 次）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);
    await openJob(marketplace, true);
    await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    await requester.markWorker("worker-1", "block");

    const spy = vi.spyOn(repo, "listRequesterMarksForWorker");
    const perMarkSpy = vi.spyOn(repo, "getRequesterMark");
    await expect(
      worker.listOpenJobsWithRequesterRating(),
    ).resolves.toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("worker-1");
    expect(perMarkSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["别的词", "ban"],
    ["空串", ""],
    ["大写", "Favorite"],
    ["带空格", " block"],
    ["数字", 42],
    ["null", null],
    ["对象", {}],
  ])("markWorker：kind 不合法（%s）→ 400 且不写库（#874）", async (_label, kind) => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    const requester = commandsFor(USERS.requester, marketplace);

    await expectStatus("kind 不合法", 400, () =>
      requester.markWorker("worker-1", kind),
    );
    await expect(repo.listRequesterMarks("requester-1")).resolves.toEqual([]);
  });
});

// #746：Worker 打开 Job 详情时事先评估不能 Grab 的唯一原因，与 grab
// 的直接 POST 同一套判定（AC3：页面显示的原因 = POST 返回的 409 码）。
// 展示优先级的取舍在 grab-eligibility.ts（独立测试）；这里锁命令层的
// 接法——openPhase 由命令层并入同一张优先级表。
describe("grabBlockerFor 与 grab 的事先评估（#746）", () => {
  /** 造一张正处 Priority Window 且要求 electrician 的 open Job：等待
   * （openPhase）与缺 Credential（credentialMissing）两个原因同时成立。 */
  async function seedWaitingJobMissingCredential() {
    const { repo, marketplace, clock, notifier } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const job = await openJob(marketplace, true);
    // 阶段记录直接写（写法照 #1049 的 openPhase 用例）：专属期已过
    //（边界算进入下一阶段），处在 Priority Window 内；worker-2 是
    // newcomer（默认规则够不着 senior / certified）→ waiting。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: clock.now(),
      priorityUntil: new Date(clock.now().getTime() + 10 * 60_000),
    });
    // Job 要求 Credential：worker-2 没有任何有效 Credential，缺项成立。
    await repo.updateJob({ ...job, requiredCredentials: ["electrician"] });
    return {
      repo,
      marketplace,
      clock,
      notifier,
      job,
      worker: commandsAs(marketplace, "worker", "worker-2"),
    };
  }

  it("Priority Window 等待中且缺 Credential：grabBlockerFor 返回 credentialMissing（优先级高于 openPhase），missing 带缺的类型", async () => {
    const { repo, job, worker } = await seedWaitingJobMissingCredential();

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "credentialMissing",
      missing: ["electrician"],
    });
    // 只读评估：Job 仍 open、没有 Assignment。
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("同场景直接 grab（AC3）：也拒 credentialMissing 而不是 openPhase——多个原因只返回优先级最高的一个，Job 仍 open、没有 Assignment", async () => {
    const { repo, job, worker } = await seedWaitingJobMissingCredential();

    const rejection = await worker.grab(job.id).then(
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
    // 拒绝不留副作用：Job 不被写、没有 Assignment。
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("waiting 只有 openPhase 一个原因：grabBlockerFor 返回 openPhase，grab 同样拒 openPhase（#1049 行为不变）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const worker = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "openPhase",
    });
    const rejection = await worker.grab(job.id).then(
      () => {
        throw new Error("expected the priority-window grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("openPhase");
    }
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  // 并发上限与时间窗重叠同时成立：claimJob 原子段先判重叠（会拒
  // timeWindowOverlap），事先评估按优先级给 concurrencyLimit。grab 必须
  // 先走事先评估，直接 POST 的 409 码才与详情页一致（AC3）。
  it("并发上限与时间窗重叠同时成立：grabBlockerFor 与 grab 都给 concurrencyLimit（grab 先走事先评估，不落到原子段的 timeWindowOverlap）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsAs(marketplace, "worker", "worker-1");
    // newcomer 上限降到 1；两张单同一时间窗（publishInput 相同）。
    await repo.saveTierRules(
      DEFAULT_TIER_RULES.map((rule) =>
        rule.tier === "newcomer"
          ? { ...rule, maxConcurrentAssignments: 1 }
          : rule,
      ),
    );
    const first = await openJob(marketplace, true);
    await worker.grab(first.id);
    const second = await openJob(marketplace, true);

    await expect(worker.grabBlockerFor(second.id)).resolves.toEqual({
      code: "concurrencyLimit",
    });
    const rejection = await worker.grab(second.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("concurrencyLimit");
    }
    expect((await repo.getJob(second.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toHaveLength(1);
  });

  it("可抢、没有原因：grabBlockerFor 返回 undefined，grab 照常成功", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsAs(marketplace, "worker", "worker-1");
    const job = await openJob(marketplace, true);

    await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();

    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
    expect(assignment.jobId).toBe(job.id);
  });

  it("Job 已不是 open：grabBlockerFor 返回 undefined（被抢走的单没有「不能 Grab 的原因」可显示）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const worker2 = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);
    await marketplace.grab("worker-1", job.id);

    await expect(worker2.grabBlockerFor(job.id)).resolves.toBeUndefined();
  });

  it("不可见的 Job（Favorite 专属期内的非 Favorite）：grabBlockerFor 404，与 grab 同口径（不泄露存在性）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const worker = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);
    // 阶段记录直接写：worker-2 不是 Favorite 候选，publishJob 会跳过
    // 专属期（没有记录按直接公开处理）；要测 hidden 必须自己种一条。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 60 * 60_000),
    });

    await expectStatus("专属期内的非 Favorite grabBlockerFor", 404, () =>
      worker.grabBlockerFor(job.id),
    );
    await expectStatus("专属期内的非 Favorite grab", 404, () =>
      worker.grab(job.id),
    );
  });

  // #1971：Ban 排在不能 Grab 原因首位——Ban 与缺 Credential 同时成立
  // 时，grabBlockerFor 与 grab 都只报 banned，missing 为 undefined
  //（missing 只属于 credentialMissing）。
  it("被 Ban + 缺 Credential 同时成立：grabBlockerFor 与 grab 都报 banned、missing 为 undefined，不发 jobGrabbed 通知", async () => {
    const { repo, notifier, job, worker } =
      await seedWaitingJobMissingCredential();
    await repo.banWorker({
      workerId: "worker-2",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: NOW,
    });
    // 造数据阶段 publishJob 可能已发通知，先清空再评估 / 提交。
    notifier.items.length = 0;

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "banned",
    });
    const rejection = await worker.grab(job.id).then(
      () => {
        throw new Error("expected the banned grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("banned");
      expect(rejection.missing).toBeUndefined();
    }
    // 被拒不发 jobGrabbed。
    expect(
      notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
    ).toEqual([]);
    // 拒绝不留副作用：Job 仍 open、没有 Assignment。
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });

  it("被 Ban + Priority Window 等待中同时成立：grabBlockerFor 与 grab 都报 banned 而不是 openPhase，不发 jobGrabbed 通知", async () => {
    const { repo, marketplace, notifier } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const worker = commandsAs(marketplace, "worker", "worker-2");
    const job = await openJob(marketplace, true);
    // worker-2 是 newcomer → Priority Window 内 waiting（#1049）。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: NOW,
      priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
    });
    await repo.banWorker({
      workerId: "worker-2",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: NOW,
    });
    notifier.items.length = 0;

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "banned",
    });
    const rejection = await worker.grab(job.id).then(
      () => {
        throw new Error("expected the banned grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("banned");
      expect(rejection.missing).toBeUndefined();
    }
    expect(
      notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
    ).toEqual([]);
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
  });
});

describe("开放阶段全链路（#15）：一条假时钟走完各阶段与加价重开", () => {
  it("Favorite 专属期（非 Favorite 看不到）→ Priority Window（newcomer 看得到但 Grab 被拒 openPhase）→ 公开（都能 Grab），一条假时钟走完", async () => {
    const { repo, marketplace, clock } = setup();
    // worker-1：持有效 Credential → certified（Priority 资格）；worker-2：
    // newcomer（Priority Window 内 waiting）；worker-3：requester-1 的
    // Favorite。资料照 saveWorkerProfileFixture（Ōtāhuhu、半径 50，
    // openJob 的地址在 Service Area 内）。
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    await createWorker(repo, "worker-3", "+64210000099");
    await saveWorkerProfileFixture(repo, "worker-3");
    try {
      await repo.saveTierRules(zeroBars(true));
      await repo.createWorkerCredential(
        createWorkerCredential("worker-1", "wc-15-a"),
      );
      const requester = commandsFor(USERS.requester, marketplace);
      await requester.markWorker("worker-3", "favorite");
      const senior = commandsAs(marketplace, "worker", "worker-1");
      const newcomer = commandsAs(marketplace, "worker", "worker-2");
      const favorite = commandsAs(marketplace, "worker", "worker-3");

      // 发布：Favorite 与 Priority 候选都有（favorite 标记 + certified），
      // 两段都不跳过；Time Window 12-09 08:00 距发布 24 小时，不压缩。
      // 期望值锚定默认配置（favorite 30 分钟 + Priority 10 分钟）。
      const job = await openJob(marketplace, true);
      expect(await repo.getJobOpenPhase(job.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
        priorityUntil: new Date(NOW.getTime() + 40 * 60_000),
      });
      // senior 用同一配置的另一张单在 Priority Window 里验证 Grab（各拿
      // 一张，互不挤占），本张留给全链路走完。
      const seniorJob = await openJob(marketplace, true);

      // Favorite 专属期（NOW）：非 Favorite（senior / newcomer）看不到，
      // Favorite 看得到；newcomer 直接 Grab 按不存在处理（404）。
      await expect(newcomer.listOpenJobs()).resolves.not.toContainEqual(
        expect.objectContaining({ id: job.id }),
      );
      await expect(senior.listOpenJobs()).resolves.not.toContainEqual(
        expect.objectContaining({ id: job.id }),
      );
      await expect(favorite.listOpenJobs()).resolves.toContainEqual(
        expect.objectContaining({ id: job.id }),
      );
      await expectStatus("专属期内 newcomer grab", 404, () =>
        newcomer.grab(job.id),
      );

      // Priority Window（NOW + 30 分钟，边界算进入）：newcomer 看得到但
      // Grab 被拒 openPhase，Job 仍 open、没有新 Assignment；senior 能
      // Grab（NOW 发布的 seniorJob 也在自己的 Priority Window 里）。
      clock.advance(30 * 60_000);
      await expect(newcomer.listOpenJobs()).resolves.toContainEqual(
        expect.objectContaining({ id: job.id }),
      );
      await expect(senior.grab(seniorJob.id)).resolves.toMatchObject({
        status: "grabbed",
      });
      const rejection = await newcomer.grab(job.id).then(
        () => {
          throw new Error("expected the priority-window grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("openPhase");
      }
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === job.id),
      ).toEqual([]);

      // 公开（NOW + 40 分钟 = priorityUntil，边界算公开）：原先被拒的
      // newcomer Grab 成功。
      clock.advance(10 * 60_000);
      await expect(newcomer.grab(job.id)).resolves.toMatchObject({
        status: "grabbed",
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });

  it("阶段跳过：发布时没有 Favorite、没有 senior（默认规则下 newcomer 不算），两段都是 0，newcomer 不拨时钟即可见并能 Grab", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    const newcomer = commandsAs(marketplace, "worker", "worker-2");

    const job = await openJob(marketplace, true);

    expect(await repo.getJobOpenPhase(job.id)).toEqual({
      favoriteUntil: NOW,
      priorityUntil: NOW,
    });
    await expect(newcomer.listOpenJobs()).resolves.toContainEqual(
      expect.objectContaining({ id: job.id }),
    );
    await expect(newcomer.grab(job.id)).resolves.toMatchObject({
      status: "grabbed",
    });
  });

  it("加价重开 Priority Window：公开后 Requester 加价，newcomer 重新只看得到、Grab 被拒 openPhase（Job 仍 open、没有新 Assignment），certified 能 Grab；拨过新截止时刻后 newcomer 也能 Grab", async () => {
    const { repo, marketplace, clock } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await saveWorkerProfileFixture(repo, "worker-1");
    await createWorker(repo, "worker-2", "+64210000003");
    await saveWorkerProfileFixture(repo, "worker-2");
    try {
      await repo.saveTierRules(zeroBars(true));
      await repo.createWorkerCredential(
        createWorkerCredential("worker-1", "wc-15-b"),
      );
      const requester = commandsFor(USERS.requester, marketplace);
      const senior = commandsAs(marketplace, "worker", "worker-1");
      const newcomer = commandsAs(marketplace, "worker", "worker-2");

      // 发布（有 certified 候选、没有 Favorite）：Priority Window 顺接
      // 发布时刻 10 分钟。
      const jobA = await openJob(marketplace, true);
      expect(await repo.getJobOpenPhase(jobA.id)).toEqual({
        favoriteUntil: NOW,
        priorityUntil: new Date(NOW.getTime() + 10 * 60_000),
      });

      // 拨过原 Priority Window（NOW + 10 分钟）：Job 公开，newcomer 可见
      //（这一步不 Grab，留给重开后被拒）。
      clock.advance(10 * 60_000);
      await expect(newcomer.listOpenJobs()).resolves.toContainEqual(
        expect.objectContaining({ id: jobA.id }),
      );

      // 公开后加价：重开以改价时刻（NOW + 10 分钟）起算，只开 Priority
      // Window（10 分钟）；价格更新、Job 仍 open。
      await requester.changeJobPrice(jobA.id, 20_000);
      expect(await repo.getJobOpenPhase(jobA.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 10 * 60_000),
        priorityUntil: new Date(NOW.getTime() + 20 * 60_000),
      });
      expect((await repo.getJob(jobA.id))?.price).toBe(20_000);
      expect((await repo.getJob(jobA.id))?.status).toBe("open");

      // 重开期间：newcomer 看得到（waiting 不藏）但 Grab 被拒 openPhase，
      // Job 仍 open、没有新 Assignment；certified 的 senior 能 Grab。
      await expect(newcomer.listOpenJobs()).resolves.toContainEqual(
        expect.objectContaining({ id: jobA.id }),
      );
      const rejection = await newcomer.grab(jobA.id).then(
        () => {
          throw new Error("expected the reopened-window grab to be rejected");
        },
        (error: unknown) => error,
      );
      expect(isGrabRejectedError(rejection)).toBe(true);
      if (isGrabRejectedError(rejection)) {
        expect(rejection.code).toBe("openPhase");
      }
      expect((await repo.getJob(jobA.id))?.status).toBe("open");
      expect(
        (await repo.listAssignments()).filter((a) => a.jobId === jobA.id),
      ).toEqual([]);
      await expect(senior.grab(jobA.id)).resolves.toMatchObject({
        status: "grabbed",
      });

      // 另起一张 Job：发布后 5 分钟再加价，重写出真正「新的」截止时刻
      //（priorityUntil = 改价时刻 + 10 分钟 = NOW + 25 分钟）。
      const jobB = await openJob(marketplace, true);
      clock.advance(5 * 60_000);
      await requester.changeJobPrice(jobB.id, 20_000);
      expect(await repo.getJobOpenPhase(jobB.id)).toEqual({
        favoriteUntil: new Date(NOW.getTime() + 15 * 60_000),
        priorityUntil: new Date(NOW.getTime() + 25 * 60_000),
      });

      // 拨过新的 priorityUntil（NOW + 25 分钟，边界算公开）：newcomer 能
      // Grab。
      clock.advance(10 * 60_000);
      await expect(newcomer.grab(jobB.id)).resolves.toMatchObject({
        status: "grabbed",
      });
    } finally {
      await repo.saveTierRules([...DEFAULT_TIER_RULES]);
    }
  });
});

describe("Warranty Claim 命令（#356）", () => {
  /**
   * 把一个 Job 从发布推进到 Acceptance（质保阶段的起点），返回 accepted
   * Assignment。写法照 app/core/warranty-claim.test.ts 的 acceptOne：
   * categoryId 用 general-repair（30 天质保），时钟不推进（NOW 在期内）。
   */
  async function acceptOne(marketplace: Marketplace) {
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
    });
    const assignment = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    return marketplace.accept("requester-1", assignment.id);
  }

  it("当事人全程走门面：Requester 提出 Claim、确认返修，Worker 接受、提交返修", async () => {
    const { marketplace, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);

    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    expect(raised.status).toBe("open");
    expect(raised.assignmentId).toBe(assignment.id);
    expect(raised.requesterId).toBe("requester-1");
    // workerId 从 Assignment 复制：返修只找原 Worker。
    expect(raised.workerId).toBe("worker-1");
    expect(raised.raisedAt).toEqual(CHECK_IN_OPEN_AT);

    const accepted = await worker.acceptWarrantyClaim(raised.id);
    expect(accepted.status).toBe("accepted");
    const submitted = await worker.submitWarrantyRepair(raised.id, { photos: [PNG_BYTES] });
    expect(submitted.status).toBe("repairSubmitted");
    const closed = await requester.confirmWarrantyRepair(raised.id);
    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(CHECK_IN_OPEN_AT);
  });

  it("submitWarrantyRepair 带 input：原样透传给 core，照片上传、说明与 refs 落库（#2802）", async () => {
    const { marketplace, warrantyClaims, warrantyStore, photos } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);

    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.acceptWarrantyClaim(raised.id);

    const putsBefore = photos.puts.length;
    const submitted = await worker.submitWarrantyRepair(raised.id, {
      note: { text: "Replaced the washer.", lang: "en" },
      photos: [withCapture("repair-photo-bytes")],
    });
    expect(submitted.status).toBe("repairSubmitted");
    expect(submitted.repairPhotoRefs).toEqual(
      photos.puts.slice(putsBefore).map((p) => p.ref),
    );
    expect(submitted.repairNote).toEqual({
      text: "Replaced the washer.",
      lang: "en",
    });
    const stored = await warrantyStore.get(raised.id);
    expect(stored?.repairPhotoRefs).toEqual(submitted.repairPhotoRefs);
    expect(stored?.repairNote).toEqual(submitted.repairNote);
  });

  it("submitWarrantyRepair 带 input：core 的校验照常生效——0 张照片抛错、Claim 仍 accepted、不上传照片（#2802）", async () => {
    const { marketplace, warrantyClaims, warrantyStore, photos } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);

    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.acceptWarrantyClaim(raised.id);
    const putsBefore = photos.puts.length;

    await expect(
      worker.submitWarrantyRepair(raised.id, { photos: [] }),
    ).rejects.toThrow(/repair photos/);
    expect(await warrantyStore.get(raised.id)).toMatchObject({
      status: "accepted",
    });
    expect(photos.puts).toHaveLength(putsBefore);
  });

  it.each([
    { label: "不传 input", input: undefined },
    { label: "input 是 null", input: null },
  ])(
    "submitWarrantyRepair 不传 input（$label）→ core 抛 /repair photos/ 校验错误、Claim 仍 accepted、不上传照片（#2926）",
    async ({ input }) => {
      const { marketplace, warrantyClaims, warrantyStore, photos } = setup();
      const requester = commandsFor(
        USERS.requester,
        marketplace,
        undefined,
        warrantyClaims,
      );
      const worker = commandsFor(
        USERS.worker,
        marketplace,
        undefined,
        warrantyClaims,
      );
      const assignment = await acceptOne(marketplace);

      const raised = await requester.raiseWarrantyClaim(
        assignment.id,
        CLAIM_DESCRIPTION,
      );
      await worker.acceptWarrantyClaim(raised.id);
      const putsBefore = photos.puts.length;

      // `as never` 绕过编译期必填：命令层透传，运行时由 core 挡下
      await expect(
        worker.submitWarrantyRepair(raised.id, input as never),
      ).rejects.toThrow(/repair photos/);
      const stored = await warrantyStore.get(raised.id);
      expect(stored?.status).toBe("accepted");
      expect(stored?.repairSubmittedAt).toBeUndefined();
      expect(photos.puts).toHaveLength(putsBefore);
    },
  );

  it("Worker 拒绝 Claim：open → refused，回应时间落在 refused 上", async () => {
    const { marketplace, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );

    const refused = await worker.refuseWarrantyClaim(raised.id);

    expect(refused.status).toBe("refused");
    expect(refused.respondedAt).toEqual(CHECK_IN_OPEN_AT);
  });

  it("财务 Operator 对 refused 的 Claim 指派另一名 Worker 返修（#458）：Claim 变 reassigned、返修单 assigned 落库且不记账，操作者取自会话用户", async () => {
    const { repo, marketplace, warrantyStore, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, id: "operator-1", operatorPermission: "finance" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    // 被指派者必须是真实存在的 Worker 账号：core 用 getUser 校验角色
    //（setup 不建用户，原 Worker 是 marketplace.grab 之外不落 users 行）。
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000099",
      role: "worker",
    });
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const reassigned = await financeOperator.assignWarrantyRepair(
      raised.id,
      "worker-2",
      "80.00",
    );

    expect(reassigned.status).toBe("reassigned");
    const repair = await warrantyStore.getRepairByClaim(raised.id);
    expect(repair).toMatchObject({
      claimId: raised.id,
      jobId: assignment.jobId,
      workerId: "worker-2",
      fee: 8_000,
      status: "assigned",
      // 指派人是会话用户（财务 Operator），不是表单传进来的
      assignedBy: "operator-1",
      assignedAt: CHECK_IN_OPEN_AT,
    });
    // 指派只占用 Guarantee 累计额度、不记账（#332 决定 4A）
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("财务 Operator 取消 assigned 的另派返修单（#758）：返修单变 cancelled、Claim 退回 refused 且不记账，退回待处理", async () => {
    const { repo, marketplace, warrantyStore, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, id: "operator-1", operatorPermission: "finance" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000099",
      role: "worker",
    });
    await financeOperator.assignWarrantyRepair(raised.id, "worker-2", "80.00");
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const cancelled = await financeOperator.cancelWarrantyRepair(raised.id);

    expect(cancelled).toMatchObject({
      claimId: raised.id,
      status: "cancelled",
      endedAt: CHECK_IN_OPEN_AT,
      // 取消人 = 会话里的财务 Operator（#884）
      cancelledBy: "operator-1",
    });
    expect(await warrantyStore.getRepairByClaim(raised.id)).toEqual(cancelled);
    // 指派前是 refused：退回 refused，重新进 listPending 由财务再选
    const claim = await warrantyStore.get(raised.id);
    expect(claim?.status).toBe("refused");
    expect(claim?.closedAt).toBeUndefined();
    // 取消不退款、不追偿、不记账（#460 决定 Q1 = A）
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("被指派的新 Worker 提交另派返修、Requester 确认后关闭 Claim（#459）：返修费两条账，操作者取自会话用户", async () => {
    const { repo, marketplace, warrantyStore, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, id: "operator-1", operatorPermission: "finance" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000099",
      role: "worker",
    });
    await financeOperator.assignWarrantyRepair(raised.id, "worker-2", "80.00");
    const assignee = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 只有返修单上的新 Worker 能提交；原 Worker 调走 core 的 AccessError
    //（不是 403：Assignment / Claim 级当事人判断在 core）
    await expect(
      worker.submitAssignedWarrantyRepair(raised.id),
    ).rejects.toThrow(WarrantyClaimAccessError);
    const submitted = await assignee.submitAssignedWarrantyRepair(raised.id);

    expect(submitted).toMatchObject({
      claimId: raised.id,
      workerId: "worker-2",
      status: "submitted",
      submittedAt: CHECK_IN_OPEN_AT,
    });
    // 提交不记账：费用在 Requester 确认后才入账（#332 决定 3A）
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect((await warrantyStore.get(raised.id))?.status).toBe("reassigned");

    const closed = await requester.confirmWarrantyRepair(raised.id);

    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toEqual(CHECK_IN_OPEN_AT);
    expect(await warrantyStore.getRepairByClaim(raised.id)).toMatchObject({
      status: "completed",
      completedAt: CHECK_IN_OPEN_AT,
    });
    // 确认时同一事务两条账：平台出资付新 Worker、原 Worker 等额 Recovery
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 2);
    expect(entries.at(-2)).toMatchObject({
      from: "GUARANTEE",
      to: "PAYABLE:worker-2",
      amount: 8_000,
      jobId: assignment.jobId,
    });
    expect(entries.at(-1)).toMatchObject({
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 8_000,
      jobId: assignment.jobId,
    });
  });

  it("非当事人的同角色用户走 Core 抛错（Assignment / Claim 级权限），不是 403", async () => {
    const { marketplace, warrantyClaims } = setup();
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const otherRequester = commandsFor(
      { ...USERS.requester, id: "requester-2" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const otherWorker = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      warrantyClaims,
    );
    const assignment = await acceptOne(marketplace);

    // Assignment 级：角色对、但不是该 Assignment 的 Requester。
    await expect(
      otherRequester.raiseWarrantyClaim(assignment.id, CLAIM_DESCRIPTION),
    ).rejects.toThrow(/not available for this user/);

    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    // Claim 级：不是这张 Claim 的当事人（别的 Worker / 别的 Requester）。
    await expect(otherWorker.acceptWarrantyClaim(raised.id)).rejects.toThrow(
      /not available for this user/,
    );
    await expect(
      otherRequester.confirmWarrantyRepair(raised.id),
    ).rejects.toThrow(/not available for this user/);
  });

  it("未接 WarrantyClaims 的三参 commandsFor，五个 Claim 命令一律 403（对应两参调用的先例）", async () => {
    const { marketplace } = setup();
    const requester = commandsFor(USERS.requester, marketplace);
    const worker = commandsFor(USERS.worker, marketplace);

    await expectForbidden("三参调用发起 Claim", () =>
      requester.raiseWarrantyClaim("assignment-1", CLAIM_DESCRIPTION),
    );
    await expectForbidden("三参调用确认返修", () =>
      requester.confirmWarrantyRepair("claim-1"),
    );
    await expectForbidden("三参调用接受 Claim", () =>
      worker.acceptWarrantyClaim("claim-1"),
    );
    await expectForbidden("三参调用拒绝 Claim", () =>
      worker.refuseWarrantyClaim("claim-1"),
    );
    await expectForbidden("三参调用提交返修", () =>
      worker.submitWarrantyRepair("claim-1", { photos: [PNG_BYTES] }),
    );
    // 质保期 Dispute（#1334）同样要接线后才能调：未接时 403
    await expectForbidden("三参调用发起质保期 Dispute", () =>
      requester.raiseWarrantyDispute("claim-1", {
        statement: CLAIM_DESCRIPTION,
        photos: [],
      }),
    );
  });
});

describe("质保期 Dispute 命令（#1334）", () => {
  const DISPUTE_STATEMENT = {
    text: "Refused but the tap still leaks.",
    lang: "en",
  } as const;

  /**
   * 公共起点：worker-1 的单走命令推进到 accepted（general-repair 30 天
   * 质保，acceptedAt 是签到开放时刻，NOW 在期内）。
   */
  async function acceptedCtx() {
    const ctx = setup();
    const requester = commandsFor(
      USERS.requester,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const assignment = await acceptedAssignment(ctx.marketplace);
    return { ...ctx, requester, worker, assignment };
  }

  /** acceptedCtx 之上提出并拒绝一张 Claim。 */
  async function refusedClaimCtx() {
    const ctx = await acceptedCtx();
    const raised = await ctx.requester.raiseWarrantyClaim(
      ctx.assignment.id,
      CLAIM_DESCRIPTION,
    );
    await ctx.worker.refuseWarrantyClaim(raised.id);
    return { ...ctx, raised };
  }

  it("Requester 对自己 refused 的 Claim 发起：warranty_disputes 新增一条记录；Claim 状态、Assignment 状态、账本分录数都不变（验收标准 1）", async () => {
    const ctx = await refusedClaimCtx();
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const assignmentBefore = await ctx.marketplace.getAssignment(
      ctx.assignment.id,
    );
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    expect(claimBefore?.status).toBe("refused");
    expect(assignmentBefore?.status).toBe("accepted");

    ctx.clock.advance(60_000);
    const dispute = await ctx.requester.raiseWarrantyDispute(
      ctx.raised.id,
      { statement: DISPUTE_STATEMENT, photos: [] },
    );

    expect(dispute.claimId).toBe(ctx.raised.id);
    expect(dispute.assignmentId).toBe(ctx.assignment.id);
    expect(dispute.jobId).toBe(ctx.assignment.jobId);
    expect(dispute.raisedBy).toBe("requester-1");
    expect(dispute.raisedAt).toEqual(ctx.clock.now());
    expect(dispute.statement).toEqual(DISPUTE_STATEMENT);
    expect(dispute.photoRefs).toEqual([]);
    // warranty_disputes 新增一条记录：按 Claim 能读回
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      dispute,
    );

    // 发起不动任何现有状态（三项各断言一次）
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.marketplace.getAssignment(ctx.assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("timedOut 的 Claim 同样能发起（验收标准 1）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.requester.raiseWarrantyClaim(
      ctx.assignment.id,
      CLAIM_DESCRIPTION,
    );
    // setup() 没注 dueRules（advanceToNow 不跑超时规则）：照
    // warrantyClaimTimeoutRule 写入的字段把 Claim 标成 timedOut
    ctx.clock.advance(7 * 24 * 3600_000);
    await ctx.warrantyStore.transition(raised.id, ["open", "accepted"], {
      status: "timedOut",
      closedAt: ctx.clock.now(),
    });

    const dispute = await ctx.requester.raiseWarrantyDispute(raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });
    expect(dispute.claimId).toBe(raised.id);
    expect(dispute.raisedAt).toEqual(ctx.clock.now());
  });

  it("说明可附最多 5 张照片：refs 按上传顺序落进记录，照片进了共享的照片存储（验收标准 1）", async () => {
    const ctx = await refusedClaimCtx();
    const putsBefore = ctx.photos.puts.length;

    const dispute = await ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [
        withCapture("dispute-photo-1"),
        withCapture("dispute-photo-2"),
        withCapture("dispute-photo-3"),
        withCapture("dispute-photo-4"),
        withCapture("dispute-photo-5"),
      ],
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

  it("状态不是 refused / timedOut 的 Claim 不能发起：拒绝且不落库（验收标准 2）", async () => {
    const ctx = await acceptedCtx();
    const raised = await ctx.requester.raiseWarrantyClaim(
      ctx.assignment.id,
      CLAIM_DESCRIPTION,
    );

    await expect(
      ctx.requester.raiseWarrantyDispute(raised.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyClaimStateError);
    expect(await ctx.warrantyStore.getDisputeByClaim(raised.id)).toBeUndefined();
  });

  it("已过质保期才发起：拒绝且不落库（验收标准 2）", async () => {
    const ctx = await refusedClaimCtx();
    // general-repair 30 天质保从 acceptedAt（签到开放时刻）起算：
    // 2026-12-09 + 30 天 → 2027-01-08；拨到 2 月肯定出期
    ctx.clock.set(new Date("2027-02-01T00:00:00.000Z"));

    await expect(
      ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyPeriodEndedError);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
  });

  it("同一 Claim 第二次发起：拒绝，库里还是第一条（每个 Claim 至多一次，验收标准 2）", async () => {
    const ctx = await refusedClaimCtx();
    const first = await ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
      statement: DISPUTE_STATEMENT,
      photos: [],
    });

    // 第二次带合法照片：重复检查必须在上传照片之前挡下（不能只靠
    // insertDispute 兜底，那时照片已经传上去了）
    const putsBefore = ctx.photos.puts.length;
    await expect(
      ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
        statement: { text: "Second try.", lang: "en" },
        photos: [
          withCapture("second-dispute-photo-1"),
          withCapture("second-dispute-photo-2"),
        ],
      }),
    ).rejects.toThrow(WarrantyDisputeAlreadyExistsError);
    expect(ctx.photos.puts).toHaveLength(putsBefore);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      first,
    );
  });

  it("不是该 Claim 的 Requester：走 core 的 AccessError（不是 403），不落库（验收标准 2）", async () => {
    const ctx = await refusedClaimCtx();
    const other = commandsFor(
      { ...USERS.requester, id: "requester-2" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );

    await expect(
      other.raiseWarrantyDispute(ctx.raised.id, {
        statement: DISPUTE_STATEMENT,
        photos: [],
      }),
    ).rejects.toThrow(WarrantyClaimAccessError);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
  });

  it(
    "input 不合法：校验先于一切——不落库、不上传照片（验收标准 2；" +
      "完整类别在 app/core/dispute.test.ts 的 validateDisputeRaiseInput，" +
      "两个命令共用同一校验函数）",
    async () => {
      const ctx = await refusedClaimCtx();
      const putsBefore = ctx.photos.puts.length;

      // input 不是普通对象（校验错误原样抛出，路由层负责映射 400）
      await expect(
        ctx.requester.raiseWarrantyDispute(ctx.raised.id, 42 as never),
      ).rejects.toThrow(/must be an object/);
      // 说明带控制字符（TAB；LF 是合法正文，见 dispute.test.ts 的说明）
      await expect(
        ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
          statement: { text: "still\tleaking", lang: "en" },
          photos: [],
        }),
      ).rejects.toThrow(/control characters/);
      // 照片超过 5 张
      await expect(
        ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
          statement: DISPUTE_STATEMENT,
          photos: ["1", "2", "3", "4", "5", "6"],
        }),
      ).rejects.toThrow(/must not exceed 5/);
      // photos 不是数组
      await expect(
        ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
          statement: DISPUTE_STATEMENT,
          photos: "photo-bytes" as never,
        }),
      ).rejects.toThrow(/must be an array/);

      expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toBeUndefined();
      expect(ctx.photos.puts).toHaveLength(putsBefore);
    },
  );

  // ── 恶意输入：每个类别一个 it.each（验收标准 2，用法照
  // app/test/malicious-inputs.test.ts）。claimId 五类都按 not found 拒。

  /** claimId 是恶意值：AccessError（not found），不落库、不上传照片。 */
  async function expectClaimIdRejected(value: unknown) {
    const ctx = await refusedClaimCtx();
    const putsBefore = ctx.photos.puts.length;
    await expect(
      ctx.requester.raiseWarrantyDispute(value as string, {
        statement: DISPUTE_STATEMENT,
        photos: [withCapture("dispute-photo")],
      }),
    ).rejects.toThrow(WarrantyClaimAccessError);
    expect(await ctx.warrantyStore.listOpenDisputes()).toEqual([]);
    expect(ctx.photos.puts).toHaveLength(putsBefore);
  }

  it.each(controlChars)(
    "claimId 含控制字符（$label）：not found 且不落库（验收标准 2）",
    async ({ value }) => expectClaimIdRejected(value),
  );
  it.each(slashBackslash)(
    "claimId 是斜杠 / 反斜杠（$label）：not found 且不落库（验收标准 2）",
    async ({ value }) => expectClaimIdRejected(value),
  );
  it.each(nonAsciiLookalikes)(
    "claimId 是近形字符（$label）：不当成合法 id，not found 且不落库（验收标准 2）",
    async ({ value }) => expectClaimIdRejected(value),
  );
  it.each(emptyAndLong)(
    "claimId 为空或超长（$label）：not found 且不落库（验收标准 2）",
    async ({ value }) => expectClaimIdRejected(value),
  );
  it.each(nonStrings)(
    "claimId 不是字符串（$label）：not found 且不落库（验收标准 2）",
    async ({ value }) => expectClaimIdRejected(value),
  );

  /**
   * input 是恶意值：命令层的 validateDisputeRaiseInput 抛校验错误，
   * Claim 上没有 Dispute、照片一张没上传（input 里放一张合法照片，
   * 绕过校验时它会被上传，用来证明校验先于上传）。
   */
  async function expectInputRejected(input: unknown, message: RegExp) {
    const ctx = await refusedClaimCtx();
    const putsBefore = ctx.photos.puts.length;
    await expect(
      ctx.requester.raiseWarrantyDispute(ctx.raised.id, input as never),
    ).rejects.toThrow(message);
    expect(
      await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id),
    ).toBeUndefined();
    expect(ctx.photos.puts).toHaveLength(putsBefore);
  }

  /** input 被当成合法正文：按原文（换行规范化后）保存。 */
  async function expectStatementSaved(text: string) {
    const ctx = await refusedClaimCtx();
    const dispute = await ctx.requester.raiseWarrantyDispute(ctx.raised.id, {
      statement: { text, lang: "en" },
      photos: [],
    });
    expect(dispute.statement.text).toBe(text.replace(/\r\n?/g, "\n"));
    expect(
      await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id),
    ).toEqual(dispute);
  }

  // 说明允许换行（#1374，CR / CRLF 规范化成 LF）：controlChars 里含
  // LF / CR 的那几条是合法正文，照 app/core/dispute.test.ts 的方式按
  // value 过滤出会被拒的，并锁住过滤后仍有用例——全被滤掉时 it.each 会空过。
  const rejectedStatementControlChars = controlChars.filter(
    ({ value }) => /[\u0000-\u001f\u007f]/.test(value.replace(/[\r\n]/g, "")),
  );
  const acceptedStatementControlChars = controlChars.filter(
    ({ value }) => !rejectedStatementControlChars.some((c) => c.value === value),
  );
  it("controlChars 过滤掉只含换行的用例后仍非空（否则下面的 it.each 空过）", () => {
    expect(rejectedStatementControlChars.length).toBeGreaterThan(0);
    expect(rejectedStatementControlChars.map(({ value }) => value)).toContain(
      "\u0000",
    );
    expect(rejectedStatementControlChars.map(({ value }) => value)).toContain(
      "\t",
    );
    expect(acceptedStatementControlChars.length).toBeGreaterThan(0);
  });

  it.each(rejectedStatementControlChars)(
    "statement.text 含控制字符（$label）：校验失败，不落库、不上传照片（验收标准 2）",
    async ({ value }) =>
      expectInputRejected(
        {
          statement: { text: value, lang: "en" },
          photos: [withCapture("dispute-photo")],
        },
        /empty|blank|control characters/,
      ),
  );
  it.each(acceptedStatementControlChars)(
    "statement.text 只含换行（$label）：是合法正文，按原文保存",
    async ({ value }) => {
      // 单独的 LF / CR 去掉后是空白，按空说明拒，其余照原文保存
      if (value.trim().length === 0) {
        await expectInputRejected(
          { statement: { text: value, lang: "en" }, photos: [] },
          /empty|blank/,
        );
      } else {
        await expectStatementSaved(value);
      }
    },
  );
  it.each(slashBackslash)(
    "statement.text 是斜杠 / 反斜杠（$label）：合法正文，按原文保存",
    async ({ value }) => expectStatementSaved(value),
  );
  it.each(nonAsciiLookalikes)(
    "statement.text 是近形字符（$label）：合法正文，按原文保存",
    async ({ value }) => expectStatementSaved(value),
  );
  it.each(emptyAndLong)(
    "statement.text 为空或超长（$label）：校验失败，不落库、不上传照片（验收标准 2）",
    async ({ value }) =>
      expectInputRejected(
        {
          statement: { text: value, lang: "en" },
          photos: [withCapture("dispute-photo")],
        },
        /empty|blank|exceed/,
      ),
  );
  it.each(nonStrings)(
    "statement.text 不是字符串（$label）：校验失败，不落库、不上传照片（验收标准 2）",
    async ({ value }) =>
      expectInputRejected(
        {
          statement: { text: value, lang: "en" },
          photos: [withCapture("dispute-photo")],
        },
        /must be a string/,
      ),
  );
  it.each(nonStrings)(
    "statement.lang 不是字符串（$label）：校验失败，不落库、不上传照片（验收标准 2）",
    async ({ value }) =>
      expectInputRejected(
        {
          statement: { text: DISPUTE_STATEMENT.text, lang: value },
          photos: [withCapture("dispute-photo")],
        },
        /lang must be/,
      ),
  );
  it.each(nonStrings)(
    "photos 元素不是照片（$label）：校验失败，前面的合法照片也不上传、不落库（验收标准 2）",
    async ({ value }) =>
      expectInputRejected(
        {
          statement: DISPUTE_STATEMENT,
          photos: [withCapture("dispute-photo"), value],
        },
        /photo payloads/,
      ),
  );
});

describe("质保期 Dispute 裁决命令（#1337）", () => {
  const AMOUNT = "80.00"; // 8_000 分：上限（Job 价格 10_000 分）内的部分退款

  /**
   * 公共起点：refused 的 Claim 已发起质保期 Dispute（写法照上面
   * #1334 describe 的 refusedClaimCtx）。裁决只由 Operator 提交。
   */
  async function disputedClaimCtx() {
    const ctx = setup();
    const requester = commandsFor(
      USERS.requester,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const assignment = await acceptedAssignment(ctx.marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    const dispute = await requester.raiseWarrantyDispute(raised.id, {
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photos: [],
    });
    return { ...ctx, requester, worker, assignment, raised, dispute };
  }

  function operatorCommands(ctx: ReturnType<typeof setup>, tier?: "general" | "finance") {
    return commandsFor(
      tier === undefined
        ? USERS.operator
        : { ...USERS.operator, operatorPermission: tier },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
  }

  it("普通运营提交 refund：Dispute 记下 verdictKind / amountCents / submittedBy / submittedAt；Claim 状态、Assignment 状态、账本分录数都不变（验收标准 1）", async () => {
    const ctx = await disputedClaimCtx();
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const assignmentBefore = await ctx.marketplace.getAssignment(
      ctx.assignment.id,
    );
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    const updated = await operatorCommands(ctx).submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );

    expect(updated.verdictKind).toBe("refund");
    expect(updated.amountCents).toBe(8_000);
    expect(updated.submittedBy).toBe("operator-1");
    expect(updated.submittedAt).toEqual(ctx.clock.now());
    // 逐条断言：裁决只留痕，Claim / Assignment / 账本都不动
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.marketplace.getAssignment(ctx.assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      updated,
    );
  });

  it("提交 reject：amountCents 为空，其余裁决字段照记；Claim 状态、账本分录数不变（验收标准 1）", async () => {
    const ctx = await disputedClaimCtx();
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    const updated = await operatorCommands(ctx).submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );

    expect(updated.verdictKind).toBe("reject");
    expect(updated.amountCents).toBeUndefined();
    expect(updated.submittedBy).toBe("operator-1");
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      updated,
    );
  });

  // 两档 Operator（ADR 0006）：普通运营与财务都能提交裁决（只留痕，
  // 动钱要等财务确认）。USERS.operator 本身没设权限档（按普通运营
  // 对待），两行都显式设（写法照「Ban 命令」的 TIERS）。
  const TIERS = [
    ["general", "general"],
    ["finance", "finance"],
  ] as const;

  it.each(TIERS)(
    "%s Operator 能提交 refund 裁决（两档都能调，ADR 0006）",
    async (_label, tier) => {
      const ctx = await disputedClaimCtx();
      const updated = await operatorCommands(ctx, tier).submitWarrantyDisputeVerdict(
        ctx.raised.id,
        { kind: "refund", amount: AMOUNT },
      );
      expect(updated.verdictKind).toBe("refund");
      expect(updated.submittedBy).toBe("operator-1");
    },
  );

  it("已提交过再提交被拒（WarrantyDisputeVerdictStateError），原记录不变（验收标准 2）", async () => {
    const ctx = await disputedClaimCtx();
    const operator = operatorCommands(ctx);
    await operator.submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "reject",
    });
    const before = await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id);

    await expect(
      operator.submitWarrantyDisputeVerdict(ctx.raised.id, {
        kind: "refund",
        amount: AMOUNT,
      }),
    ).rejects.toThrow(WarrantyDisputeVerdictStateError);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      before,
    );
  });

  it("已结案（resolvedAt 已设）的 Dispute 再提交被拒，原记录不变（验收标准 2）", async () => {
    const ctx = setup();
    const requester = commandsFor(
      USERS.requester,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const worker = commandsFor(
      USERS.worker,
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const assignment = await acceptedAssignment(ctx.marketplace);
    const raised = await requester.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await worker.refuseWarrantyClaim(raised.id);
    // 结案 = 财务确认（下一张票才接）：这里直接经存储造一条已结案的
    await ctx.warrantyStore.insertDispute({
      claimId: raised.id,
      assignmentId: assignment.id,
      jobId: raised.jobId,
      raisedBy: "requester-1",
      raisedAt: ctx.clock.now(),
      statement: { text: "Refused but the tap still leaks.", lang: "en" },
      photoRefs: [],
      resolvedAt: new Date(ctx.clock.now().getTime() + 86_400_000),
    });
    const before = await ctx.warrantyStore.getDisputeByClaim(raised.id);

    await expect(
      operatorCommands(ctx).submitWarrantyDisputeVerdict(raised.id, {
        kind: "reject",
      }),
    ).rejects.toThrow(WarrantyDisputeVerdictStateError);
    expect(await ctx.warrantyStore.getDisputeByClaim(raised.id)).toEqual(
      before,
    );
  });

  it("kind 白名单外的值与不是对象的 input 一律 DisputeVerdictError，不落裁决（写法照 Job Dispute 的 submitDisputeVerdict）", async () => {
    const ctx = await disputedClaimCtx();

    const badInputs: unknown[] = [
      { kind: "bogus" },
      { kind: "payWorker" },
      {},
      "reject",
      null,
      42,
    ];
    for (const input of badInputs) {
      await expect(
        operatorCommands(ctx).submitWarrantyDisputeVerdict(
          ctx.raised.id,
          input as never,
        ),
        JSON.stringify(input),
      ).rejects.toBeInstanceOf(DisputeVerdictError);
    }
    // 被挡下后 Dispute 原样：没提交过裁决
    expect(
      (await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id))?.submittedAt,
    ).toBeUndefined();
  });

  // ── 退款金额的恶意输入（验收标准 3，每类一个 it.each，用法照
  // app/test/malicious-inputs.test.ts）：全部校验失败、不落库。

  /** 金额是恶意值：GuaranteeAmountError，Dispute 仍未提交。 */
  async function expectAmountRejected(amount: unknown) {
    const ctx = await disputedClaimCtx();
    await expect(
      operatorCommands(ctx).submitWarrantyDisputeVerdict(ctx.raised.id, {
        kind: "refund",
        amount,
      }),
    ).rejects.toThrow(GuaranteeAmountError);
    expect(
      (await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id))?.submittedAt,
    ).toBeUndefined();
  }

  it.each(controlChars)(
    "退款金额含控制字符（$label）：校验失败，不落库（验收标准 3）",
    async ({ value }) => expectAmountRejected(value),
  );
  it.each(nonAsciiLookalikes)(
    "退款金额是近形字符（$label）：校验失败，不落库（验收标准 3）",
    async ({ value }) => expectAmountRejected(value),
  );
  it.each(emptyAndLong)(
    "退款金额为空或超长（$label）：校验失败，不落库（验收标准 3）",
    async ({ value }) => expectAmountRejected(value),
  );
  it.each(nonStrings)(
    "退款金额不是字符串（$label）：校验失败，不落库（验收标准 3）",
    async ({ value }) => expectAmountRejected(value),
  );
  it.each([
    ["负数", "-1"],
    ["0", "0"],
    ["超上限 1 分", "100.01"],
  ])(
    "退款金额是%s：校验失败，不落库（验收标准 3）",
    async (_label, value) => expectAmountRejected(value),
  );

  // ── 财务确认（#1337 拆 4c-1）：确认即结案，只有财务能调 ──

  it("财务确认驳回裁决：confirmedBy / resolvedAt 写上；Claim 状态、账本分录数、dispute_loss_events 都不变（验收标准 1，ADR 0006）", async () => {
    const ctx = await disputedClaimCtx();
    // 提交人是另一位 Operator（general）：提交与确认各是各的人（四眼，
    // #1512 / #1608）
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const submittedVerdict = await submitter.submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );
    if (submittedVerdict.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    const confirmed = await operatorCommands(
      ctx,
      "finance",
    ).confirmWarrantyDisputeVerdict(ctx.raised.id, submittedVerdict.submittedAt);

    expect(confirmed.submittedBy).toBe("operator-2");
    expect(confirmed.confirmedBy).toBe("operator-1");
    expect(confirmed.resolvedAt).toEqual(ctx.clock.now());
    // 逐条断言：确认只留痕，Claim / 账本不动
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 质保期 Dispute 的确认不走 Job Dispute 的败诉事件（#437）：一张都不写
    expect(await ctx.disputeStore.lossEventsForWorker("worker-1")).toEqual([]);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      confirmed,
    );
  });

  it("财务确认 refund 裁决：Claim 变 guaranteed，同一写入写 Guarantee 两条账与一条 Recovery 事件；dispute_loss_events 一张不写（验收标准 1，ADR 0006）", async () => {
    const ctx = await disputedClaimCtx();
    // 提交人是另一位 Operator（general）：提交与确认各是各的人（四眼，
    // #1512 / #1608）
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    const submittedVerdict = await submitter.submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );
    if (submittedVerdict.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    const confirmed = await operatorCommands(
      ctx,
      "finance",
    ).confirmWarrantyDisputeVerdict(ctx.raised.id, submittedVerdict.submittedAt);

    expect(confirmed.submittedBy).toBe("operator-2");
    expect(confirmed.confirmedBy).toBe("operator-1");
    expect(confirmed.resolvedAt).toEqual(ctx.clock.now());
    // Claim 结成 guaranteed（确认前是 refused）
    expect((await ctx.warrantyStore.get(ctx.raised.id))?.status).toBe(
      "guaranteed",
    );
    // Guarantee 两条账：金额 = 提交裁决时的 amountCents（8_000 分），
    // Requester 收款、原 Worker 产生等额 Recovery（组织单 requesterId
    // 存的就是 orgId，个人单这里就是 requester-1）
    const entries = await ctx.repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore.length + 2);
    const [payout, recovery] = entries.slice(-2);
    expect(payout).toMatchObject({
      from: "GUARANTEE",
      to: `REQUESTER:${USERS.requester.id}`,
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
    expect(recovery).toMatchObject({
      from: `RECOVERY:${USERS.worker.id}`,
      to: "GUARANTEE",
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
    // 恰好一条 Recovery 事件，记在原 Worker 头上
    expect(
      await ctx.warrantyStore.recoveryEventsForWorker(USERS.worker.id),
    ).toEqual([
      {
        claimId: ctx.raised.id,
        workerId: USERS.worker.id,
        cause: "refused",
        source: "guarantee",
        at: ctx.clock.now(),
      },
    ]);
    // 质保期 Dispute 的确认不走 Job Dispute 的败诉事件（#437）：一张都不写
    expect(await ctx.disputeStore.lossEventsForWorker(USERS.worker.id)).toEqual(
      [],
    );
  });

  it("普通运营（含未设权限）确认裁决 403，确认留痕不落（验收标准 2）", async () => {
    const ctx = await disputedClaimCtx();
    await operatorCommands(ctx).submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "reject",
    });
    const before = await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id);
    if (before === undefined) throw new Error("dispute missing");

    await expectForbidden(
      "general Operator 调 confirmWarrantyDisputeVerdict",
      () =>
        operatorCommands(ctx, "general").confirmWarrantyDisputeVerdict(
          ctx.raised.id,
          ctx.clock.now(),
        ),
    );
    await expectForbidden(
      "未设权限 Operator 调 confirmWarrantyDisputeVerdict",
      () =>
        operatorCommands(ctx).confirmWarrantyDisputeVerdict(
          ctx.raised.id,
          ctx.clock.now(),
        ),
    );
    // 被拒的两次不落任何确认
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      before,
    );
  });

  it("权限脏值与带 finance 的 Worker / Requester 确认 refund 裁决：一律 403，Dispute、Claim、账本都不变（#2113 代理验收）", async () => {
    const ctx = await disputedClaimCtx();
    // 待确认的是 refund 裁决：一旦放行就会写 Guarantee 两条账。
    await operatorCommands(ctx, "general").submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );
    const disputeBefore = await ctx.warrantyStore.getDisputeByClaim(
      ctx.raised.id,
    );
    if (disputeBefore === undefined) throw new Error("dispute missing");
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    for (const [label, user] of NON_FINANCE_USERS) {
      // 换掉 id：不让四眼规则（自确认）先于权限检查把调用挡下。
      const commands = commandsFor(
        { ...user, id: `confirm-${label}` },
        ctx.marketplace,
        undefined,
        ctx.warrantyClaims,
      );
      await expectForbidden(`${label} 调 confirmWarrantyDisputeVerdict`, () =>
        commands.confirmWarrantyDisputeVerdict(ctx.raised.id, ctx.clock.now()),
      );
    }
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      disputeBefore,
    );
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("财务确认自己提交的裁决：抛 DisputeSelfConfirmationError，Dispute 与账本都不变；另一位财务照常确认（验收标准 2，#1512 / #1608）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      finance.confirmWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    // 被拒后什么都不写：账本不多分录，裁决仍待确认、确认人未设
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      submitted,
    );
    // 提交人之外的另一位财务照常确认（种子里 operator-2 是普通运营，
    // 这里自造第二个财务账号）
    const confirmed = await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    ).confirmWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt);
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-2");
  });

  it("财务确认自己提交的 refund 裁决：抛 DisputeSelfConfirmationError，Dispute 与账本都不变；另一位财务照常确认并写 Guarantee 两条账（验收标准 1，#1512 / #1608）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      finance.confirmWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    // 被拒后什么都不写：账本不多分录，退款裁决仍待确认、确认人未设
    //（不能被自确认绕成无账结案或写账）
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    const stuck = await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id);
    expect(stuck).toEqual(submitted);
    expect(stuck?.resolvedAt).toBeUndefined();
    // 提交人之外的另一位财务照常确认（种子里 operator-2 是普通运营，
    // 这里自造第二个财务账号）
    const confirmed = await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    ).confirmWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt);
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-2");
    // Guarantee 两条账：Requester 收款、原 Worker 等额 Recovery
    const entries = await ctx.repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore.length + 2);
    const [payout, recovery] = entries.slice(-2);
    expect(payout).toMatchObject({
      from: "GUARANTEE",
      to: `REQUESTER:${USERS.requester.id}`,
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
    expect(recovery).toMatchObject({
      from: `RECOVERY:${USERS.worker.id}`,
      to: "GUARANTEE",
      amount: 8_000,
      jobId: ctx.raised.jobId,
    });
  });

  // ---- 财务驳回（#3122 拆 1/3）：清裁决四列回待提交 ----

  it("财务按读到的提交驳回：Dispute 清裁决四列回待提交；Claim、Assignment、账本分录数都不变（验收标准 1）", async () => {
    const ctx = await disputedClaimCtx();
    await operatorCommands(ctx, "finance").submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );
    const submitted = await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id);
    if (submitted?.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const assignmentBefore = await ctx.marketplace.getAssignment(
      ctx.assignment.id,
    );
    const ledgerBefore = await ctx.repo.listLedgerEntries();
    ctx.clock.advance(60_000);

    // 驳回人是提交人之外的另一位财务（四眼原则）
    const rejected = await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    ).rejectWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt);

    expect(rejected.verdictKind).toBeUndefined();
    expect(rejected.amountCents).toBeUndefined();
    expect(rejected.submittedBy).toBeUndefined();
    expect(rejected.submittedAt).toBeUndefined();
    // 逐条断言：驳回只清裁决四列，Claim / Assignment / 账本都不动
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.marketplace.getAssignment(ctx.assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      rejected,
    );
  });

  it("驳回后原提交人重新提交、另一位财务确认结案：命令层全链路走通（验收标准 1）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "reject",
    });
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    // 驳回人是提交人之外的另一位财务（四眼原则）
    await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    ).rejectWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt);

    const resubmitted = await operatorCommands(ctx).submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: AMOUNT },
    );
    expect(resubmitted.submittedBy).toBe("operator-1");
    expect(resubmitted.resolvedAt).toBeUndefined();
    if (resubmitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const confirmed = await commandsFor(
      { ...USERS.operator, id: "operator-3", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    ).confirmWarrantyDisputeVerdict(ctx.raised.id, resubmitted.submittedAt);
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-3");
    expect(confirmed.resolvedAt).toEqual(ctx.clock.now());
  });

  it("提交人本人（finance）驳回：抛 DisputeSelfConfirmationError，裁决四列保留（验收标准 1，#1512 / #1608）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "reject",
    });
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    await expect(
      finance.rejectWarrantyDisputeVerdict(ctx.raised.id, submitted.submittedAt),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);
    // 被拒后什么都不写：裁决仍是提交人那次
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      submitted,
    );
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("普通运营（含未设权限）驳回裁决 403，裁决四列不落（验收标准 2）", async () => {
    const ctx = await disputedClaimCtx();
    await operatorCommands(ctx, "finance").submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );
    const before = await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id);
    if (before === undefined) throw new Error("dispute missing");

    await expectForbidden(
      "general Operator 调 rejectWarrantyDisputeVerdict",
      () =>
        operatorCommands(ctx, "general").rejectWarrantyDisputeVerdict(
          ctx.raised.id,
          ctx.clock.now(),
        ),
    );
    await expectForbidden(
      "未设权限 Operator 调 rejectWarrantyDisputeVerdict",
      () =>
        operatorCommands(ctx).rejectWarrantyDisputeVerdict(
          ctx.raised.id,
          ctx.clock.now(),
        ),
    );
    // 被拒的两次不清裁决
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      before,
    );
  });

  it("权限脏值与带 finance 的 Worker / Requester 驳回裁决：一律 403，Dispute、Claim、账本都不变（#2113 代理验收）", async () => {
    const ctx = await disputedClaimCtx();
    await operatorCommands(ctx, "finance").submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );
    const disputeBefore = await ctx.warrantyStore.getDisputeByClaim(
      ctx.raised.id,
    );
    if (disputeBefore === undefined) throw new Error("dispute missing");
    const claimBefore = await ctx.warrantyStore.get(ctx.raised.id);
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    for (const [label, user] of NON_FINANCE_USERS) {
      // 换掉 id：不让四眼规则（自驳回）先于权限检查把调用挡下。
      const commands = commandsFor(
        { ...user, id: `reject-${label}` },
        ctx.marketplace,
        undefined,
        ctx.warrantyClaims,
      );
      await expectForbidden(`${label} 调 rejectWarrantyDisputeVerdict`, () =>
        commands.rejectWarrantyDisputeVerdict(
          ctx.raised.id,
          disputeBefore.submittedAt ?? ctx.clock.now(),
        ),
      );
    }
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      disputeBefore,
    );
    expect(await ctx.warrantyStore.get(ctx.raised.id)).toEqual(claimBefore);
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });

  it("expectedSubmittedAt 与提交时刻对不上（已被驳回后重新提交）：驳回被拒（WarrantyDisputeRejectStateError），新裁决保留（验收标准 1，防 ABA）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "reject",
    });
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    // 第一次驳回由另一位财务执行（四眼原则）
    const anotherFinance = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    await anotherFinance.rejectWarrantyDisputeVerdict(
      ctx.raised.id,
      submitted.submittedAt,
    );
    // 重新提交发生在之后：推进时钟，让新裁决的提交时刻与读到的不同
    ctx.clock.advance(60_000);
    const resubmitted = await operatorCommands(ctx).submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "reject" },
    );

    // 拿着驳回前那次提交的时刻再来驳回：挡下，不写
    await expect(
      anotherFinance.rejectWarrantyDisputeVerdict(
        ctx.raised.id,
        submitted.submittedAt,
      ),
    ).rejects.toBeInstanceOf(WarrantyDisputeRejectStateError);
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      resubmitted,
    );
  });

  it("expectedSubmittedAt 与提交时刻对不上（已被驳回后重新提交）：确认被拒（WarrantyDisputeConfirmStateError），新裁决保留、账本不变（验收标准 1，防 ABA，#3185 2/2）", async () => {
    const ctx = await disputedClaimCtx();
    const finance = operatorCommands(ctx, "finance");
    const submitted = await finance.submitWarrantyDisputeVerdict(ctx.raised.id, {
      kind: "refund",
      amount: AMOUNT,
    });
    if (submitted.submittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    // 驳回由另一位财务执行（四眼原则）
    const anotherFinance = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      ctx.marketplace,
      undefined,
      ctx.warrantyClaims,
    );
    await anotherFinance.rejectWarrantyDisputeVerdict(
      ctx.raised.id,
      submitted.submittedAt,
    );
    // 重新提交发生在之后：推进时钟，让新裁决的提交时刻与读到的不同
    ctx.clock.advance(60_000);
    const resubmitted = await operatorCommands(ctx).submitWarrantyDisputeVerdict(
      ctx.raised.id,
      { kind: "refund", amount: "60.00" },
    );
    const ledgerBefore = await ctx.repo.listLedgerEntries();

    // 拿着驳回前那次提交的时刻再来确认：挡下，不结案、不写账
    await expect(
      anotherFinance.confirmWarrantyDisputeVerdict(
        ctx.raised.id,
        submitted.submittedAt,
      ),
    ).rejects.toBeInstanceOf(WarrantyDisputeConfirmStateError);
    // 新裁决保留（金额是重提后的新值）
    expect(await ctx.warrantyStore.getDisputeByClaim(ctx.raised.id)).toEqual(
      resubmitted,
    );
    // 账本条数不变（refund 结案会写 Guarantee 两条账）
    expect(await ctx.repo.listLedgerEntries()).toEqual(ledgerBefore);
  });
});

describe("Dispute 裁决命令（#424）", () => {
  /**
   * 把一个 Job 推到 disputed（裁决命令的前置状态）：写法照
   * app/core/dispute.test.ts 的 disputedCtx，直接走底层 marketplace。
   * 同一测试里要推两单时传错开的时间窗（rejected 仍算进行中，同一
   * Worker 抢重叠时间窗会被 claimJob 拒）。
   */
  async function disputedAssignmentId(
    marketplace: Marketplace,
    timeWindow = validTimeWindow(),
  ) {
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      timeWindow,
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.reject("requester-1", grabbed.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    const disputed = await marketplace.raiseDispute("worker-1", grabbed.id);
    return disputed.id;
  }

  it("general Operator 能提交资金类裁决（#22 决定 2A）：只留提交痕、不写账本", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    const submitted = await generalOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });

    expect(submitted).toMatchObject({
      assignmentId,
      verdictKind: "payWorker",
      submittedBy: "operator-1",
      submittedAt: CHECK_IN_OPEN_AT,
    });
    expect(submitted.confirmedBy).toBeUndefined();
    expect(submitted.resolvedAt).toBeUndefined();
    // 提交不动钱：确认时才写账本（#22 决定 2A）
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("general 与 finance Operator 都能下 Rework（#548，#22 决定 2A）：立即退回返工、不动钱", async () => {
    const { repo, marketplace, disputes } = setup();
    // 第二单时间窗错开一天，避开 worker-1 的进行中重叠检查
    //（rejected 仍算进行中）
    const financeTimeWindow = {
      start: new Date("2026-12-10T08:00:00.000Z"),
      end: new Date("2026-12-10T12:00:00.000Z"),
    };
    // 造数表在构造时就把两个 helper 都跑完：finance 行的窗口更晚，其
    // 开放时刻把时钟推得更晚（openCheckInClock 只向前拨），两行 Rework
    // 都落在 12-10T07:00。
    const reworkOrderedAt = checkInOpensAt(financeTimeWindow);
    const operators = [
      [
        "general",
        { ...USERS.operator, operatorPermission: "general" as const },
        await disputedAssignmentId(marketplace),
      ],
      [
        "finance",
        { ...USERS.operator, operatorPermission: "finance" as const },
        await disputedAssignmentId(marketplace, financeTimeWindow),
      ],
    ] as const;
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    for (const [label, operator, assignmentId] of operators) {
      const disputed = await repo.getAssignment(assignmentId);
      const commands = commandsFor(
        operator,
        marketplace,
        undefined,
        undefined,
        disputes,
      );

      const ordered = await commands.orderDisputeRework(assignmentId);

      // 留痕：只有 Rework 两件套，裁决与结案都为空
      expect(ordered, `${label} Operator 下 Rework`).toMatchObject({
        assignmentId,
        reworkOrderedBy: "operator-1",
        reworkOrderedAt,
      });
      expect(ordered.verdictKind).toBeUndefined();
      expect(ordered.resolvedAt).toBeUndefined();
      // 立即生效：disputed → rejected，disputedAt 保留（#547：Rework 后
      // 不能再发起第二次 Dispute）
      const stored = await repo.getAssignment(assignmentId);
      expect(stored?.status, label).toBe("rejected");
      expect(stored?.disputedAt, label).toEqual(disputed?.disputedAt);
    }
    // 不动钱：两单 Rework 后账本条数不变
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("submitDisputeVerdict 的 kind: rework 转调同一段 Rework 逻辑（#548）", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    const ordered = await financeOperator.submitDisputeVerdict(assignmentId, {
      kind: "rework",
    });

    expect(ordered).toMatchObject({
      assignmentId,
      reworkOrderedBy: "operator-1",
      reworkOrderedAt: CHECK_IN_OPEN_AT,
    });
    expect(ordered.verdictKind).toBeUndefined();
    expect((await repo.getAssignment(assignmentId))?.status).toBe("rejected");
  });

  it("confirmDisputeVerdict 只有财务能调：general、未设权限与脏权限一律 403，账本不变（ADR 0006）", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await financeOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 权限列为空值和脏值（大小写不同、带空格、未知值）都按最小权限
    // （普通运营）处理；这一层不涉及数据库，直接用 as never 造脏值。
    const denied = [
      ["general", { ...USERS.operator, operatorPermission: "general" }],
      ["未设权限", USERS.operator],
      ["null", { ...USERS.operator, operatorPermission: null as never }],
      [
        "大小写不同",
        { ...USERS.operator, operatorPermission: "Finance" as never },
      ],
      [
        "带空格",
        { ...USERS.operator, operatorPermission: " finance " as never },
      ],
      ["未知值", { ...USERS.operator, operatorPermission: "admin" as never }],
    ] as const;
    for (const [label, user] of denied) {
      const commands = commandsFor(
        user,
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      await expectForbidden(
        `${label}的 Operator 调 confirmDisputeVerdict`,
        () => commands.confirmDisputeVerdict(assignmentId),
      );
    }
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("rejectDisputeVerdict 只有财务能调：general、未设权限与脏权限一律 403，裁决与留痕都不变（ADR 0006，#2395）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await financeOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 权限列为空值和脏值（大小写不同、带空格、未知值）都按最小权限
    // （普通运营）处理；这一层不涉及数据库，直接用 as never 造脏值。
    const denied = [
      ["general", { ...USERS.operator, operatorPermission: "general" }],
      ["未设权限", USERS.operator],
      ["null", { ...USERS.operator, operatorPermission: null as never }],
      [
        "大小写不同",
        { ...USERS.operator, operatorPermission: "Finance" as never },
      ],
      [
        "带空格",
        { ...USERS.operator, operatorPermission: " finance " as never },
      ],
      ["未知值", { ...USERS.operator, operatorPermission: "admin" as never }],
    ] as const;
    for (const [label, user] of denied) {
      const commands = commandsFor(
        user,
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      await expectForbidden(
        `${label}的 Operator 调 rejectDisputeVerdict`,
        () => commands.rejectDisputeVerdict(assignmentId),
      );
    }
    // 403 之外什么都没写：留痕空、裁决仍待确认、账本不动
    expect(await disputeStore.allVerdictRejections()).toEqual([]);
    expect((await disputes.get(assignmentId))?.verdictKind).toBe("payWorker");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  it("另一位财务驳回待确认裁决：回到未裁决、留痕落一行，重新提交后照常确认（#2395 验收标准 1）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const ledgerBefore = await repo.listLedgerEntries();

    const rejected = await financeOperator.rejectDisputeVerdict(assignmentId);

    // 回到未裁决：裁决四字段清空，确认字段也没动过
    expect(rejected.verdictKind).toBeUndefined();
    expect(rejected.workerBps).toBeUndefined();
    expect(rejected.submittedBy).toBeUndefined();
    expect(rejected.submittedAt).toBeUndefined();
    expect(rejected.confirmedAt).toBeUndefined();
    expect(rejected.resolvedAt).toBeUndefined();
    // 留痕一行：提交人与驳回人各是各的
    const trails = await disputeStore.allVerdictRejections();
    expect(trails).toHaveLength(1);
    expect(trails[0]).toMatchObject({
      assignmentId,
      verdictKind: "payWorker",
      submittedBy: "operator-2",
      rejectedBy: "operator-1",
    });
    // 驳回不动账本
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);

    // 可以重新提交，另一位财务照常确认记账
    const resubmitted = await submitter.submitDisputeVerdict(assignmentId, {
      kind: "refundRequester",
    });
    expect(resubmitted.verdictKind).toBe("refundRequester");
    const confirmed = await financeOperator.confirmDisputeVerdict(assignmentId);
    expect(confirmed.submittedBy).toBe("operator-2");
    expect(confirmed.confirmedBy).toBe("operator-1");
    // refundRequester 确认时记一条账（退回 Requester）
    expect(await repo.listLedgerEntries()).toHaveLength(
      ledgerBefore.length + 1,
    );
  });

  it("同一个 finance 提交后驳回自己提交的裁决：抛 DisputeSelfConfirmationError，留痕与裁决都不变；换另一位财务驳得掉（#2395 验收标准 2）", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const submitted = await financeOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    const ledgerBefore = await repo.listLedgerEntries();

    await expect(
      financeOperator.rejectDisputeVerdict(assignmentId),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);

    // 被拒后什么都不写：留痕空、裁决仍待确认、账本不动
    expect(await disputeStore.allVerdictRejections()).toEqual([]);
    expect(await disputes.get(assignmentId)).toEqual(submitted);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    // 提交人之外的另一位财务驳得掉
    const rejected = await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    ).rejectDisputeVerdict(assignmentId);
    expect(rejected.verdictKind).toBeUndefined();
    const trails = await disputeStore.allVerdictRejections();
    expect(trails).toHaveLength(1);
    expect(trails[0]).toMatchObject({
      submittedBy: "operator-1",
      rejectedBy: "operator-2",
    });
  });

  it("confirmDisputeVerdict 按读到的提交记账（#2395 验收标准 3）：读到之后被驳回并重新提交，旧提交时刻的确认抛 DisputeStateError、不记账；当前时刻照常确认", async () => {
    const { repo, marketplace, disputes, clock } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const read = await disputes.get(assignmentId);
    const readSubmittedAt = read?.submittedAt;
    expect(readSubmittedAt).toBeInstanceOf(Date);
    // 读之后：另一位财务驳回、时钟走一步、重新提交（提交时刻已变）
    await financeOperator.rejectDisputeVerdict(assignmentId);
    clock.advance(60_000);
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const ledgerBefore = await repo.listLedgerEntries();

    await expect(
      financeOperator.confirmDisputeVerdict(assignmentId, readSubmittedAt),
    ).rejects.toBeInstanceOf(DisputeStateError);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    const pending = await disputes.get(assignmentId);
    expect(pending?.confirmedAt).toBeUndefined();
    expect(pending?.resolvedAt).toBeUndefined();
    expect(pending?.submittedAt).toEqual(clock.now());

    // 传入当前提交时刻：照常确认、记账
    const confirmed = await financeOperator.confirmDisputeVerdict(
      assignmentId,
      clock.now(),
    );
    expect(confirmed.submittedBy).toBe("operator-2");
    expect(confirmed.confirmedBy).toBe("operator-1");
    expect(await repo.listLedgerEntries()).toHaveLength(
      ledgerBefore.length + 1,
    );
  });

  it("rejectDisputeVerdict 按读到的提交驳回（#2407 验收标准 2）：读到之后被驳回并重新提交，旧提交时刻的驳回抛 DisputeStateError、留痕不写；当前时刻照常驳回", async () => {
    const { repo, marketplace, disputes, clock, disputeStore } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const read = await disputes.get(assignmentId);
    const readSubmittedAt = read?.submittedAt;
    expect(readSubmittedAt).toBeInstanceOf(Date);
    // 读之后：另一位财务驳回、时钟走一步、重新提交（提交时刻已变）
    await financeOperator.rejectDisputeVerdict(assignmentId);
    clock.advance(60_000);
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const ledgerBefore = await repo.listLedgerEntries();
    const trailsBefore = await disputeStore.allVerdictRejections();
    expect(trailsBefore).toHaveLength(1);

    // 不透传就等于按 core 自己读到的新提交驳回，会成功：这条用例锁住
    // 参数确实传到了 core
    await expect(
      financeOperator.rejectDisputeVerdict(assignmentId, readSubmittedAt),
    ).rejects.toBeInstanceOf(DisputeStateError);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputeStore.allVerdictRejections()).toEqual(trailsBefore);
    const pending = await disputes.get(assignmentId);
    expect(pending?.verdictKind).toBe("payWorker");
    expect(pending?.submittedAt).toEqual(clock.now());

    // 传入当前提交时刻：照常驳回、留痕
    const rejected = await financeOperator.rejectDisputeVerdict(
      assignmentId,
      clock.now(),
    );
    expect(rejected.submittedAt).toBeUndefined();
    expect(await disputeStore.allVerdictRejections()).toHaveLength(2);
  });

  it("rejectDisputeVerdict 的原因（#3813）透传给 core：这层不校验，合法原因 trim 后进留痕，非法原因由 core 抛 DisputeVerdictError、留痕不写", async () => {
    const { repo, marketplace, disputes, disputeStore } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await submitter.submitDisputeVerdict(assignmentId, { kind: "payWorker" });
    const pending = await disputes.get(assignmentId);
    const ledgerBefore = await repo.listLedgerEntries();

    // 非法原因（尾随换行是控制字符）：这层不拦、core 拦。原因没传到
    // core 时这次驳回会直接成功，下面的断言变红
    await expect(
      financeOperator.rejectDisputeVerdict(assignmentId, undefined, "看错金额\n"),
    ).rejects.toBeInstanceOf(DisputeVerdictError);
    expect(await disputeStore.allVerdictRejections()).toEqual([]);
    expect(await disputes.get(assignmentId)).toStrictEqual(pending);
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);

    // 合法原因：trim 后进留痕
    const rejected = await financeOperator.rejectDisputeVerdict(
      assignmentId,
      undefined,
      "  Split ratio does not match the photos  ",
    );
    expect(rejected.submittedAt).toBeUndefined();
    const trails = await disputeStore.allVerdictRejections();
    expect(trails).toHaveLength(1);
    expect(trails[0]).toMatchObject({
      verdictKind: "payWorker",
      rejectedBy: USERS.operator.id,
      reason: "Split ratio does not match the photos",
    });
  });

  it("未接 disputes 的四参 commandsFor，四个裁决命令对任何角色一律 403", async () => {
    const { marketplace, warrantyClaims } = setup();
    const callers = [
      ["worker", USERS.worker],
      ["requester", USERS.requester],
      ["general Operator", USERS.operator],
      [
        "finance Operator",
        { ...USERS.operator, operatorPermission: "finance" },
      ],
    ] as const;

    for (const [label, user] of callers) {
      // 第四参照现有路由的接法带上，第五参 disputes 不传（#424 还没接进路由）
      const commands = commandsFor(
        user,
        marketplace,
        undefined,
        warrantyClaims,
      );
      await expectForbidden(`${label} 调 submitDisputeVerdict`, () =>
        commands.submitDisputeVerdict("assignment-1", { kind: "payWorker" }),
      );
      await expectForbidden(`${label} 调 orderDisputeRework`, () =>
        commands.orderDisputeRework("assignment-1"),
      );
      await expectForbidden(`${label} 调 confirmDisputeVerdict`, () =>
        commands.confirmDisputeVerdict("assignment-1"),
      );
      await expectForbidden(`${label} 调 rejectDisputeVerdict`, () =>
        commands.rejectDisputeVerdict("assignment-1"),
      );
      await expectForbidden(`${label} 调 escalateDispute`, () =>
        commands.escalateDispute("assignment-1"),
      );
    }
  });

  it("escalateDispute 只有 Requester 能调：两种 Operator 权限档位都 403（#549）", async () => {
    const { marketplace, disputes } = setup();
    for (const permission of ["general", "finance"] as const) {
      const commands = commandsFor(
        { ...USERS.operator, operatorPermission: permission },
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      await expectForbidden(`${permission} Operator 调 escalateDispute`, () =>
        commands.escalateDispute("assignment-1"),
      );
    }
  });

  it("Requester 在返工提交证据后 escalateDispute：Assignment 送回 disputed、沿用同一次 Dispute（#549 验收标准 1）", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const before = await repo.getAssignment(assignmentId);
    // Operator 下 Rework，Worker 返工提交证据（evidenceSubmitted）
    const operator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await operator.orderDisputeRework(assignmentId);
    await marketplace.submitCompletionEvidence("worker-1", assignmentId, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved again.", lang: "en" },
    });

    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const escalated = await requester.escalateDispute(assignmentId);

    // 送回 disputed，沿用原 disputedAt（终裁还是同一次 Dispute）
    expect(escalated.status).toBe("disputed");
    expect(escalated.disputedAt).toEqual(before?.disputedAt);
    const stored = await repo.getAssignment(assignmentId);
    expect(stored?.status).toBe("disputed");
    expect(stored?.disputedAt).toEqual(before?.disputedAt);
    // 沿用同一条 Dispute 记录（Rework 建的那条），escalate 不新建
    const record = await disputes.get(assignmentId);
    expect(record?.reworkOrderedBy).toBe("operator-1");
    expect(record?.verdictKind).toBeUndefined();
  });

  it("另一个 Operator 提交、财务确认：submittedBy 与 confirmedBy 各是各的，确认时才写账本（AC3，#1608）", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const submitter = commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    const submitted = await submitter.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    const confirmed = await financeOperator.confirmDisputeVerdict(assignmentId);

    // 两步都留痕，各是各的人（#1608：四眼原则取代 #22 决定 2A）
    expect(submitted.submittedBy).toBe("operator-2");
    expect(confirmed.submittedBy).toBe("operator-2");
    expect(confirmed.confirmedBy).toBe("operator-1");
    expect(confirmed.confirmedAt).toEqual(CHECK_IN_OPEN_AT);
    expect(confirmed.resolvedAt).toEqual(CHECK_IN_OPEN_AT);
    // 确认即写账本：全付 Worker 一条分录，金额 = Job 价格（基数）
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(ledgerBefore + 1);
    expect(entries.at(-1)).toMatchObject({
      from: `SECURED:${submitted.jobId}`,
      to: "PAYABLE:worker-1",
      amount: 10_000,
      jobId: submitted.jobId,
    });
  });

  it("同一个 finance 先提交、再确认自己提交的裁决：抛 DisputeSelfConfirmationError，账本与记录都不变，换另一位财务才确认得了（#1608 验收标准 1）", async () => {
    const { repo, marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const submitted = await financeOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    const ledgerBefore = await repo.listLedgerEntries();

    await expect(
      financeOperator.confirmDisputeVerdict(assignmentId),
    ).rejects.toBeInstanceOf(DisputeSelfConfirmationError);

    // 被拒后什么都不写：账本不多分录，裁决仍待确认、确认人未设
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await disputes.get(assignmentId)).toEqual(submitted);
    // 提交人之外的另一位财务照常确认
    const confirmed = await commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    ).confirmDisputeVerdict(assignmentId);
    expect(confirmed.submittedBy).toBe("operator-1");
    expect(confirmed.confirmedBy).toBe("operator-2");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore.length + 1);
  });

  it("kind 非法时提交抛 DisputeVerdictError 且不留任何写入：未知值与非对象输入都挡下", async () => {
    const { marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const badInputs = [{ kind: "bogus" }, "payWorker", null, 42];

    for (const input of badInputs) {
      await expect(
        generalOperator.submitDisputeVerdict(assignmentId, input),
        JSON.stringify(input),
      ).rejects.toBeInstanceOf(DisputeVerdictError);
    }
    // submitMoneyVerdict 运行时不查 kind，乱写的值也会落库——白名单必须
    // 在命令层挡下：这里断言被挡后连 Dispute 记录都没建。
    expect(await disputes.get(assignmentId)).toBeUndefined();
  });

  // 「恶意发起」透传（#1323）：命令层只负责把 badFaith 原样递给 core，
  // 规则（非空、≤500 字符、无控制字符）只有 core parseBadFaithReason 一份。
  it("general 与 finance 带恶意发起理由提交：flag 事件落库，裁决照常待确认", async () => {
    const { repo, marketplace, disputes } = setup();
    for (const permission of ["general", "finance"] as const) {
      // 两单时间窗错开一天，避开 worker-1 的进行中重叠检查
      const timeWindow = {
        start: new Date(
          `2026-12-1${permission === "general" ? 0 : 1}T08:00:00.000Z`,
        ),
        end: new Date(
          `2026-12-1${permission === "general" ? 0 : 1}T12:00:00.000Z`,
        ),
      };
      const assignmentId = await disputedAssignmentId(marketplace, timeWindow);
      const ledgerBefore = (await repo.listLedgerEntries()).length;
      const operator = commandsFor(
        { ...USERS.operator, operatorPermission: permission },
        marketplace,
        undefined,
        undefined,
        disputes,
      );

      await operator.submitDisputeVerdict(assignmentId, {
        kind: "payWorker",
        badFaith: { reason: "Worker faked the photos." },
      });

      const events = await disputes.badFaithFlagEventsFor("requester-1");
      expect(
        events.filter((event) => event.assignmentId === assignmentId),
      ).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        action: "flag",
        requesterId: "requester-1",
        assignmentId,
        operatorId: "operator-1",
        reason: "Worker faked the photos.",
      });
      // 裁决照常落库待确认；flag 事件不写账本。
      expect((await disputes.get(assignmentId))?.verdictKind).toBe("payWorker");
      expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    }
  });

  it("不带 badFaith 提交资金裁决：不产生 flag 事件", async () => {
    const { marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    await generalOperator.submitDisputeVerdict(assignmentId, {
      kind: "refundRequester",
    });

    expect(await disputes.badFaithFlagEventsFor("requester-1")).toHaveLength(0);
  });

  it("恶意发起理由不合法：抛 DisputeVerdictError，裁决、Dispute 记录与 flag 事件都不写（core 校验先于建记录）", async () => {
    const { marketplace, disputes } = setup();
    const assignmentId = await disputedAssignmentId(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    const badReasons = [
      ["只有空白", " \t "],
      ["超过 500 字符", "x".repeat(501)],
      ["含 TAB", "dodges\tpayment"],
      ["非字符串", 42],
    ] as const;

    for (const [label, reason] of badReasons) {
      await expect(
        financeOperator.submitDisputeVerdict(assignmentId, {
          kind: "payWorker",
          badFaith: { reason },
        }),
        `${label} 的理由应被拒`,
      ).rejects.toBeInstanceOf(DisputeVerdictError);
    }
    // 被拒后什么都不写：没有 Dispute 记录、没有 flag 事件。
    expect(await disputes.get(assignmentId)).toBeUndefined();
    expect(await disputes.badFaithFlagEventsFor("requester-1")).toHaveLength(0);
  });
});

describe("Ban 命令（#1938）", () => {
  // 两档 Operator（ADR 0006）：普通运营与财务都能调四个 Ban 命令。
  // USERS.operator 本身没设权限档（按普通运营对待），两行都显式设。
  const TIERS = [
    ["general", { ...USERS.operator, operatorPermission: "general" as const }],
    ["finance", { ...USERS.operator, operatorPermission: "finance" as const }],
  ] as const;

  it.each(TIERS)(
    "%s Operator 能走完下 Ban → 查列表 → 查历史 → 解除",
    async (_label, operator) => {
      const { repo, marketplace } = setup();
      await createWorker(repo, "worker-1", "+64210000002");
      const commands = commandsFor(operator, marketplace);
      const expiresAt = new Date(NOW.getTime() + 7 * 24 * 60 * 60_000);

      const banned = await commands.banWorker("worker-1", {
        reason: "Repeated no-shows",
        expiresAt,
      });
      expect(banned).toMatchObject({
        workerId: "worker-1",
        action: "ban",
        operatorId: "operator-1",
        reason: "Repeated no-shows",
        expiresAt,
      });

      const rows = await commands.listWorkersWithBan();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: "worker-1", name: null });
      expect(rows[0].ban).toMatchObject({
        reason: "Repeated no-shows",
        expiresAt,
      });

      const history = await commands.workerBanHistory("worker-1");
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ action: "ban", operatorId: "operator-1" });

      const unbanned = await commands.unbanWorker("worker-1", {
        reason: "Appeal accepted",
      });
      expect(unbanned).toMatchObject({ workerId: "worker-1", action: "unban" });
      expect(await commands.workerBanHistory("worker-1")).toHaveLength(2);
    },
  );

  it.each(TIERS)(
    "%s Operator 能按搜索词筛运营列表（显示名 / 手机号后缀），结果带 Ban 状态、不含手机号",
    async (_label, operator) => {
      const { repo, marketplace } = setup();
      await createWorker(repo, "worker-1", "+64210000002");
      await createWorker(repo, "worker-2", "+64210000003");
      await repo.updateUserDisplayName("worker-2", "Aroha Ngata");
      const commands = commandsFor(operator, marketplace);
      await commands.banWorker("worker-2", {
        reason: "Repeated no-shows",
        expiresAt: null,
      });

      // 显示名（大小写不敏感）命中的 Worker 带着生效中的 Ban
      expect(await commands.searchWorkersWithBan("AROHA")).toEqual([
        {
          id: "worker-2",
          name: "Aroha Ngata",
          ban: expect.objectContaining({
            reason: "Repeated no-shows",
            operatorId: operator.id,
          }),
        },
      ]);
      // 手机号后 4 位命中的是没存显示名的 worker-1
      expect(await commands.searchWorkersWithBan("0002")).toEqual([
        { id: "worker-1", name: null, ban: null },
      ]);
      // 不命中：空数组；返回值只有 id / name / ban，没有手机号（ADR 0013）
      expect(await commands.searchWorkersWithBan("hone")).toEqual([]);
      expect(Object.keys((await commands.searchWorkersWithBan("0002"))[0])).toEqual([
        "id",
        "name",
        "ban",
      ]);
    },
  );

  it("searchWorkersWithBan：搜索词不合法（超长）时仓库的 RangeError 原样抛出，不包装成 403 / 400", async () => {
    const { marketplace } = setup();
    const commands = commandsFor(USERS.operator, marketplace);
    await expect(commands.searchWorkersWithBan("a".repeat(51))).rejects.toThrow(
      RangeError,
    );
  });

  it("操作人取会话用户 id，不从输入读：命令签名上就不收 operatorId，事件记录会话里的 operator", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    const commands = commandsFor(
      { ...USERS.operator, id: "operator-2" },
      marketplace,
    );

    await commands.banWorker("worker-1", { reason: "No-shows", expiresAt: null });
    await commands.unbanWorker("worker-1", { reason: "Appeal accepted" });

    const events = await repo.listWorkerBanEvents("worker-1");
    expect(events.map((event) => event.operatorId)).toEqual([
      "operator-2",
      "operator-2",
    ]);
  });
});

describe("myActiveBan（#2008）", () => {
  it("Worker 读到自己当前生效的 Ban（理由、到期时刻）；没 Ban、解除后为 null", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    const worker = commandsFor(USERS.worker, marketplace);
    const operator = commandsFor(USERS.operator, marketplace);
    expect(await worker.myActiveBan()).toBeNull();

    const expiresAt = new Date(NOW.getTime() + 7 * 24 * 60 * 60_000);
    await operator.banWorker("worker-1", { reason: "Repeated no-shows", expiresAt });
    // 只给理由与到期时刻：操作人 id、下 Ban 时刻不下发给 Worker（#1493 Q5）
    expect(await worker.myActiveBan()).toEqual({
      reason: "Repeated no-shows",
      expiresAt,
    });

    await operator.unbanWorker("worker-1", { reason: "Appeal accepted" });
    expect(await worker.myActiveBan()).toBeNull();
  });

  it("只查会话用户自己：别的 Worker 被 Ban 时本人仍为 null", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1", "+64210000002");
    await createWorker(repo, "worker-2", "+64210000004");
    await commandsFor(USERS.operator, marketplace).banWorker("worker-2", {
      reason: "No-shows",
      expiresAt: null,
    });
    const worker1 = commandsFor(USERS.worker, marketplace);
    const worker2 = commandsFor(
      { ...USERS.worker, id: "worker-2", phone: "+64210000004" },
      marketplace,
    );
    expect(await worker1.myActiveBan()).toBeNull();
    expect(await worker2.myActiveBan()).toMatchObject({ reason: "No-shows", expiresAt: null });
  });

  const FORBIDDEN = [
    ["requester", USERS.requester],
    ["general Operator", { ...USERS.operator, operatorPermission: "general" as const }],
    ["finance Operator", { ...USERS.operator, operatorPermission: "finance" as const }],
  ] as const;

  it.each(FORBIDDEN)("%s 调用抛 403", async (label, user) => {
    const { marketplace } = setup();
    await expectForbidden(label, () => commandsFor(user, marketplace).myActiveBan());
  });
});

describe("Dispute 结案后的地址可见性（#426）", () => {
  /**
   * 把一个带地址的 Job 推到 disputed：disputedAssignmentId 发布时不带
   * address，这里带上 ADDRESS，好对 getJob 的裁剪结果做断言。
   */
  async function disputedWithAddress(marketplace: Marketplace) {
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
    });
    const grabbed = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    await marketplace.reject("requester-1", grabbed.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    const disputed = await marketplace.raiseDispute("worker-1", grabbed.id);
    return { jobId: job.id, assignmentId: disputed.id };
  }

  function workerCommands(marketplace: Marketplace, disputes?: Disputes) {
    return commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );
  }

  /**
   * 提交裁决的另一位 Operator（普通运营，不是 USERS.operator 本人）：
   * 四眼原则下提交人与确认人不能是同一个人（#1512，#1608），这组用例
   * 要的是「财务已确认结案」的数据，提交换成别人、确认仍由财务做。
   */
  function submitterCommands(marketplace: Marketplace, disputes?: Disputes) {
    return commandsFor(
      { ...USERS.operator, id: "operator-2", operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
  }

  function expectSuburbOnly(label: string, view: Job | undefined) {
    expect(view, label).not.toHaveProperty("addressStreet");
    expect(view, label).not.toHaveProperty("addressPostcode");
    expect(view, label).toMatchObject({
      addressSuburb: "Ōtāhuhu",
      addressCity: "Auckland",
    });
  }

  function expectFullAddress(label: string, view: Job | undefined) {
    expect(view, label).toMatchObject({
      addressStreet: ADDRESS.street,
      addressSuburb: ADDRESS.suburb,
      addressCity: ADDRESS.city,
      addressPostcode: ADDRESS.postcode,
    });
  }

  it.each(["payWorker", "refundRequester", "split"] as const)(
    "资金类裁决 %s 经财务确认结案后，本单 Worker 的 getJob 只剩 Suburb 和城市（AC1）",
    async (kind) => {
      const { repo, marketplace, disputes } = setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const { jobId, assignmentId } = await disputedWithAddress(marketplace);
      const financeOperator = commandsFor(
        { ...USERS.operator, operatorPermission: "finance" },
        marketplace,
        undefined,
        undefined,
        disputes,
      );
      await submitterCommands(marketplace, disputes).submitDisputeVerdict(assignmentId, {
        kind,
        ...(kind === "split" ? { workerBps: 5_000 } : {}),
      });
      const confirmed =
        await financeOperator.confirmDisputeVerdict(assignmentId);
      expect(confirmed.resolvedAt).toEqual(CHECK_IN_OPEN_AT);

      expectSuburbOnly(
        kind,
        await workerCommands(marketplace, disputes).getJob(jobId),
      );
    },
  );

  it("已提交、未经财务确认的资金类裁决：本单 Worker 仍拿完整地址（AC2）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const { jobId, assignmentId } = await disputedWithAddress(marketplace);
    const generalOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    const submitted = await generalOperator.submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    expect(submitted.resolvedAt).toBeUndefined();

    expectFullAddress(
      "已提交未确认",
      await workerCommands(marketplace, disputes).getJob(jobId),
    );
  });

  it("Rework 裁决后的返工期：本单 Worker 仍拿完整地址（AC2，记录直接造，命令在 #548）", async () => {
    const { repo, marketplace, disputeStore, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const { jobId, assignmentId } = await disputedWithAddress(marketplace);
    const record = await disputeStore.create({
      assignmentId,
      jobId,
      raisedBy: "requester-1",
      photoRefs: [],
      verdictKind: "rework",
      reworkOrderedBy: "operator-1",
      reworkOrderedAt: NOW,
    });
    expect(record.resolvedAt).toBeUndefined();

    expectFullAddress(
      "Rework 返工期",
      await workerCommands(marketplace, disputes).getJob(jobId),
    );
  });

  it("escalate 之后等终裁：本单 Worker 仍拿完整地址（AC2，记录直接造，命令在 #549）", async () => {
    const { repo, marketplace, disputeStore, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const { jobId, assignmentId } = await disputedWithAddress(marketplace);
    const record = await disputeStore.create({
      assignmentId,
      jobId,
      raisedBy: "requester-1",
      photoRefs: [],
      reworkOrderedBy: "operator-1",
      reworkOrderedAt: NOW,
    });
    expect(record.verdictKind).toBeUndefined();
    expect(record.resolvedAt).toBeUndefined();

    expectFullAddress(
      "escalate 等终裁",
      await workerCommands(marketplace, disputes).getJob(jobId),
    );
  });

  it("结案后：Operator 和本单 Requester 完整地址，别的 Worker 和别的 Requester 只剩 Suburb 和城市（AC2）", async () => {
    const { repo, marketplace, disputes } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    // 别的 Worker 要过 #387 的可见性检查，先存资料。
    await saveWorkerProfileFixture(repo, "worker-2");
    const { jobId, assignmentId } = await disputedWithAddress(marketplace);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await submitterCommands(marketplace, disputes).submitDisputeVerdict(assignmentId, {
      kind: "payWorker",
    });
    await financeOperator.confirmDisputeVerdict(assignmentId);

    expectFullAddress(
      "Operator",
      await commandsFor(
        { ...USERS.operator, operatorPermission: "finance" },
        marketplace,
        undefined,
        undefined,
        disputes,
      ).getJob(jobId),
    );
    expectFullAddress(
      "本单 Requester",
      await commandsFor(
        USERS.requester,
        marketplace,
        undefined,
        undefined,
        disputes,
      ).getJob(jobId),
    );
    expectSuburbOnly(
      "别的 Worker",
      await commandsFor(
        { ...USERS.worker, id: "worker-2" },
        marketplace,
        undefined,
        undefined,
        disputes,
      ).getJob(jobId),
    );
    expectSuburbOnly(
      "别的 Requester",
      await commandsFor(
        { ...USERS.requester, id: "requester-2" },
        marketplace,
        undefined,
        undefined,
        disputes,
      ).getJob(jobId),
    );
  });

  it("commandsFor 没传 disputes 时行为与现状一致：同一份结案数据下本单 Worker 仍是完整地址（AC3）", async () => {
    const { repo, marketplace, disputeStore } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const { jobId, assignmentId } = await disputedWithAddress(marketplace);
    // 同一份「已结案」数据：不走 disputes 门面的提交 / 确认，直接落在
    // store 里——要验的是 commandsFor 不传第五参时读路径不查 Dispute。
    const record = await disputeStore.create({
      assignmentId,
      jobId,
      raisedBy: "requester-1",
      photoRefs: [],
      verdictKind: "payWorker",
      resolvedAt: NOW,
    });
    expect(record.resolvedAt).toEqual(NOW);

    expectFullAddress(
      "不传 disputes",
      await commandsFor(USERS.worker, marketplace).getJob(jobId),
    );
  });

  it.each(["payWorker", "refundRequester", "split"] as const)(
    "资金类裁决 %s 经财务确认结案后，本单 Worker 的 getJobContact 返回 undefined（#508）",
    async (kind) => {
      const { repo, marketplace, disputes } = setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const { jobId, assignmentId } = await disputedWithAddress(marketplace);
      const worker = workerCommands(marketplace, disputes);
      const financeOperator = commandsFor(
        { ...USERS.operator, operatorPermission: "finance" },
        marketplace,
        undefined,
        undefined,
        disputes,
      );

      // 结案前：disputed、未 Acceptance，本单 Worker 仍拿得到联系方式。
      await expect(worker.getJobContact(jobId)).resolves.toMatchObject({
        street: "2/15 Queen St",
        postcode: "1062",
      });

      await submitterCommands(marketplace, disputes).submitDisputeVerdict(assignmentId, {
        kind,
        ...(kind === "split" ? { workerBps: 5_000 } : {}),
      });
      // 已提交裁决、财务未确认：Dispute 记录已存在但未结案，仍是完整
      // 联系方式——区分「有记录」与「已结案」，防止判断误写成
      // dispute !== undefined 时进行中的 Dispute 被提前收窄。
      expect(await disputes.get(assignmentId)).toBeDefined();
      await expect(worker.getJobContact(jobId)).resolves.toMatchObject({
        street: "2/15 Queen St",
        postcode: "1062",
      });
      await financeOperator.confirmDisputeVerdict(assignmentId);

      // 结案后（Assignment 停在 disputed、没有 acceptedAt，#426）：
      // getJobContact 与 getJob 的裁剪对齐，不再下发街道和电话。
      await expect(worker.getJobContact(jobId)).resolves.toBeUndefined();
    },
  );

  it.each(["payWorker", "refundRequester", "split"] as const)(
    "资金类裁决 %s 进行中本单 Worker 的 getJobAddress 拿四字段，经财务确认结案后返回 undefined（#800，#508 同规则）",
    async (kind) => {
      const { repo, marketplace, disputes } = setup();
      await saveWorkerProfileFixture(repo, "worker-1");
      const { jobId, assignmentId } = await disputedWithAddress(marketplace);
      const worker = workerCommands(marketplace, disputes);
      const financeOperator = commandsFor(
        { ...USERS.operator, operatorPermission: "finance" },
        marketplace,
        undefined,
        undefined,
        disputes,
      );

      // 结案前：disputed、未 Acceptance，本单 Worker 仍拿得到地址。
      await expect(worker.getJobAddress(jobId)).resolves.toEqual({
        street: "2/15 Queen St",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: "1062",
      });

      await submitterCommands(marketplace, disputes).submitDisputeVerdict(assignmentId, {
        kind,
        ...(kind === "split" ? { workerBps: 5_000 } : {}),
      });
      // 已提交裁决、财务未确认：仍是完整地址——区分「有记录」与「已结案」。
      await expect(worker.getJobAddress(jobId)).resolves.toMatchObject({
        street: "2/15 Queen St",
        postcode: "1062",
      });
      await financeOperator.confirmDisputeVerdict(assignmentId);

      // 结案后：getJobAddress 与 getJobContact 的裁剪对齐。
      await expect(worker.getJobAddress(jobId)).resolves.toBeUndefined();
    },
  );
});

describe("聊天命令（#105）", () => {
  /** worker-1 抢走的单（requester-1 发布）：聊天双方就是这两人。 */
  async function grabbedAssignment(marketplace: Marketplace) {
    const job = await openJob(marketplace, true);
    return marketplace.grab("worker-1", job.id);
  }

  it("Requester 与 Worker 双方都能发送，list 按先后返回双方的消息", async () => {
    const { marketplace, chat, chatStore } = setup();
    const assignment = await grabbedAssignment(marketplace);
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      undefined,
      undefined,
      chat,
    );
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      undefined,
      chat,
    );

    await worker.sendChatMessage(assignment.id, "On my way");
    await requester.sendChatMessage(assignment.id, "Great, see you soon");

    const messages = await requester.listChatMessages(assignment.id);
    expect(messages.map((m) => m.body.text)).toEqual([
      "On my way",
      "Great, see you soon",
    ]);
    expect(messages.map((m) => m.senderId)).toEqual(["worker-1", "requester-1"]);
    // Worker 一侧看到的列表一致（Operator 只读查看见下一用例）。
    await expect(worker.listChatMessages(assignment.id)).resolves.toHaveLength(2);
    // 只写了两条，没多落库。
    expect(await chatStore.listByAssignment(assignment.id)).toHaveLength(2);
  });

  it("Operator 两档权限都能看（canSend 由路由按当事人算，恒为 false），但发送得 403", async () => {
    const { marketplace, chat } = setup();
    const assignment = await grabbedAssignment(marketplace);
    const operators = [
      ["finance", { ...USERS.operator, operatorPermission: "finance" }],
      ["general", { ...USERS.operator, operatorPermission: "general" }],
      ["未设权限", USERS.operator],
    ] as const;

    for (const [label, user] of operators) {
      const commands = commandsFor(
        user,
        marketplace,
        undefined,
        undefined,
        undefined,
        chat,
      );
      await expect(
        commands.listChatMessages(assignment.id),
        `${label} 的 Operator 应能看`,
      ).resolves.toEqual([]);
      await expectForbidden(
        `${label} 的 Operator 调 sendChatMessage`,
        () => commands.sendChatMessage(assignment.id, "hi"),
      );
    }
  });

  it("非当事 Worker（worker-2）list 和 send 都得 403，不写库", async () => {
    const { marketplace, chat, chatStore } = setup();
    const assignment = await grabbedAssignment(marketplace);
    const other = commandsFor(
      { ...USERS.worker, id: "worker-2" },
      marketplace,
      undefined,
      undefined,
      undefined,
      chat,
    );

    await expectForbidden("非当事 Worker 调 listChatMessages", () =>
      other.listChatMessages(assignment.id),
    );
    await expectForbidden("非当事 Worker 调 sendChatMessage", () =>
      other.sendChatMessage(assignment.id, "let me in"),
    );
    expect(await chatStore.listByAssignment(assignment.id)).toEqual([]);
  });

  it("Assignment 已 accepted：send 得 409，list 仍可看（历史消息）", async () => {
    const { marketplace, chat } = setup();
    // 先在未验收时发一条留作历史，再把单推进到 accepted。
    const job = await openJob(marketplace, true);
    const grabbed = await marketplace.grab("worker-1", job.id);
    const requester = commandsFor(
      USERS.requester,
      marketplace,
      undefined,
      undefined,
      undefined,
      chat,
    );
    await requester.sendChatMessage(grabbed.id, "before acceptance");
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.submitCompletionEvidence("worker-1", grabbed.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
    const accepted = await marketplace.accept("requester-1", grabbed.id);

    await expectStatus("accepted 后发送", 409, () =>
      requester.sendChatMessage(accepted.id, "after acceptance"),
    );
    // 只读不是不可见：历史消息照常列出（AC1）。
    await expect(requester.listChatMessages(accepted.id)).resolves.toHaveLength(1);
  });

  it("未传 chat 的五参 commandsFor：两个命令对任何角色一律 403", async () => {
    const { marketplace } = setup();
    const assignment = await grabbedAssignment(marketplace);
    const callers = [
      ["requester", USERS.requester],
      ["worker", USERS.worker],
      ["operator", USERS.operator],
    ] as const;

    for (const [label, user] of callers) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 调 listChatMessages`, () =>
        commands.listChatMessages(assignment.id),
      );
      await expectForbidden(`${label} 调 sendChatMessage`, () =>
        commands.sendChatMessage(assignment.id, "hi"),
      );
    }
  });

  it("正文校验失败映射 400 且不写库：空串、只有空白、超长串、非字符串", async () => {
    const { marketplace, chat, chatStore } = setup();
    const assignment = await grabbedAssignment(marketplace);
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      undefined,
      chat,
    );
    const badBodies: Array<[string, unknown]> = [
      ...emptyAndLong.map((c) => [c.label, c.value] as [string, unknown]),
      ...nonStrings.map((c) => [c.label, c.value] as [string, unknown]),
    ];

    for (const [label, body] of badBodies) {
      await expectStatus(`发送「${label}」应得 400`, 400, () =>
        worker.sendChatMessage(assignment.id, body),
      );
    }
    expect(await chatStore.listByAssignment(assignment.id)).toEqual([]);
  });
});

describe("Organization：以组织名义发布、验收、打回与 Job 列表（#250、#186）", () => {
  /** Worker 从 Grab 走到交证，返回 evidenceSubmitted 的 Assignment。 */
  async function submitEvidence(marketplace: Marketplace, jobId: string) {
    const assignment = await marketplace.grab("worker-1", jobId);
    // 造数 helper 里的 Job 用默认 Time Window 发布：直接拨到它的开放时刻。
    openCheckInClock({ timeWindow: validTimeWindow() });
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    return marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved.", lang: "en" },
    });
  }

  /**
   * 注册一个组织（A = requester-1 是管理员），把 B 建为用户、加为
   * Member 并授权用 Organization 付款方式（#866 起以 org 名义发布要
   * 授权）：上限给到最大值，B 发布任意合法金额的现有用例不受影响。
   */
  async function orgWithMemberB() {
    const {
      repo,
      marketplace,
      payments,
      organizations,
      warrantyClaims,
      warrantyStore,
      disputes,
    } = setup();
    const a = commandsFor(
      USERS.requester,
      marketplace,
      organizations,
      warrantyClaims,
    );
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await a.addOrganizationMember(org.id, userB.phone);
    await a.setOrganizationMemberPaymentLimit(
      org.id,
      userB.id,
      String(MAX_PAYMENT_LIMIT_CENTS),
    );
    // #1125 起以 org 名义发布要 Organization 已绑定付款方式（否则 409）：
    // helper 一并绑好，不影响本文件的既有用例。先有 Customer 才能写付款
    // 方式（#1120 的仓库约束）。
    await repo.setOrganizationStripeCustomer(org.id, "cus_test_org");
    await repo.setOrganizationPaymentMethod(org.id, "pm_test_org", null);
    const b = commandsFor(userB, marketplace, organizations, warrantyClaims);
    return {
      repo,
      marketplace,
      payments,
      organizations,
      warrantyClaims,
      warrantyStore,
      disputes,
      a,
      b,
      userB,
      org,
    };
  }

  it("B 以 Organization 名义发布：requesterId 是 orgId、publishedBy 是 B，扣款和账本账户都在 Organization 上；夹带的 requesterId / publishedBy 被覆盖；管理员 A 能验收、也能打回 B 发布的单（AC1、AC2）", async () => {
    const { marketplace, payments, organizations, a, b, org, userB } =
      await orgWithMemberB();

    // 类型上 requesterId / publishedBy 不可传；运行时模拟表单展开夹带。
    const job = await b.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      requesterId: "requester-999",
      publishedBy: "requester-999",
    } as unknown as PublishJobCommand);

    expect(job.requesterId).toBe(org.id);
    expect(job.publishedBy).toBe("requester-2");
    // 「共享付款方」做到这一步：REQUESTER:<orgId> 账户记账的是
    // Organization（ADR 0007），真实付款绑定归 #23。发布不扣款，
    // 只创建挂在 Job 上的收款意图（金额 = 价格 + Service Fee）。
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    expect((await financeOperator.getLedger()).map((e) => e.from)).toEqual([
      `REQUESTER:${org.id}`,
      `REQUESTER:${org.id}`,
    ]);

    // 同一个 B 不带 onBehalfOf 发布：requesterId 是本人、没有 publishedBy
    // 键（个人 Requester 与 Org Member 两个身份并存，AC2）。
    const personal = await b.publishJob(publishInput());
    expect(personal.requesterId).toBe("requester-2");
    expect(Object.hasOwn(personal, "publishedBy")).toBe(false);
    // 收款意图挂在 B 个人的 Job 上（金额 = 价格 + Service Fee）
    expect(payments.paymentIntents.at(-1)).toMatchObject({
      jobId: personal.id,
      amount: 10_500,
    });

    // 不是发布者的管理员 A 验收 B 发布的 Organization Job。
    const assignment = await submitEvidence(marketplace, job.id);
    const accepted = await a.accept(assignment.id, { onBehalfOf: org.id });
    expect(accepted.status).toBe("accepted");
    // 验收的操作成员记在 Assignment 上（#3797 拆 2，ACC-021）：是动手
    // 验收的管理员 A 的 userId，不是 orgId（Assignment.requesterId 才是
    // orgId，ADR 0007），也不是发布人 B。
    expect(accepted.acceptedBy).toBe(USERS.requester.id);
    expect(accepted.acceptedBy).not.toBe(org.id);
    expect(accepted.acceptedBy).not.toBe(userB.id);

    // 第二单走打回：同样是别的 Member 打回 B 发布的单。
    const job2 = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment2 = await submitEvidence(marketplace, job2.id);
    const rejected = await a.reject(
      assignment2.id,
      {
        reason: { text: "Fridge door is scratched.", lang: "en" },
        photos: ["rejection-photo-bytes"],
      },
      { onBehalfOf: org.id },
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejections).toHaveLength(1);
    // 打回的操作成员记在打回记录上（#3797，ACC-021）：是动手的管理员 A
    // 的 userId，不是 orgId（Assignment.requesterId 才是 orgId，ADR
    // 0007），也不是发布人 B。
    expect(rejected.rejections[0]!.rejectedBy).toBe(USERS.requester.id);
    expect(rejected.rejections[0]!.rejectedBy).not.toBe(org.id);
    expect(rejected.rejections[0]!.rejectedBy).not.toBe(userB.id);
  });

  it("accept：企业成员经验收后 acceptedBy 是动手成员的 userId，不是 orgId、也不是发布人；读回一致（#3797 拆 2）", async () => {
    const { repo, marketplace, a, b, org, userB } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    // 前提：企业单 Assignment 的 requesterId 是 orgId（ADR 0007）。
    expect(assignment.requesterId).toBe(org.id);

    // 发布人 B 自己验收：记的是 B。
    const byPublisher = await b.accept(assignment.id, { onBehalfOf: org.id });
    expect(byPublisher.status).toBe("accepted");
    expect(byPublisher.acceptedBy).toBe(userB.id);
    expect(byPublisher.acceptedBy).not.toBe(org.id);
    expect(Object.hasOwn(byPublisher, "acceptedBy")).toBe(true);
    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.acceptanceMethod).toBe("manual");
    expect(stored?.acceptedBy).toBe(userB.id);

    // 第二张单由管理员 A（不是发布人）验收：记的是 A，不是发布人 B。
    const job2 = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment2 = await submitEvidence(marketplace, job2.id);
    const byAdmin = await a.accept(assignment2.id, { onBehalfOf: org.id });
    expect(byAdmin.status).toBe("accepted");
    expect(byAdmin.acceptedBy).toBe(USERS.requester.id);
    expect(byAdmin.acceptedBy).not.toBe(userB.id);
    expect((await repo.getAssignment(assignment2.id))?.acceptedBy).toBe(
      USERS.requester.id,
    );
  });

  it("accept：acceptedBy 只取会话里的成员，opts 里夹带的值不采信（#3797 拆 2）", async () => {
    const { marketplace, a, b, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);

    // 类型上 opts 只有 onBehalfOf；运行时模拟表单展开夹带。
    const accepted = await a.accept(assignment.id, {
      onBehalfOf: org.id,
      acceptedBy: "requester-999",
    } as OnBehalfOfOpts);
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedBy).toBe(USERS.requester.id);
  });

  it("autoAcceptDue 自动验收不写操作成员：assignment 上没有 acceptedBy 键（#3797 拆 2）", async () => {
    const { repo, marketplace, b, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    expect(assignment.requesterId).toBe(org.id);

    // 满 72 小时窗口后由调度推进（advanceToNow 内置 autoAcceptDue）验收。
    activeClock.advance(72 * 3600_000 + 60_000);
    const operator = commandsFor(USERS.operator, marketplace);
    await operator.advanceToNow();

    const stored = await repo.getAssignment(assignment.id);
    expect(stored?.status).toBe("accepted");
    // 验收方式落库（#3318）是 auto，且没有操作成员：不写 undefined /
    // null，键不存在（与旧数据的读回一致，页面显示「System」）。
    expect(stored?.acceptanceMethod).toBe("auto");
    expect(Object.hasOwn(stored!, "acceptedBy")).toBe(false);
  });

  it("reject：rejectedBy 只取会话里的成员，input 里夹带的值不采信（#3797）", async () => {
    const { marketplace, a, b, org, userB } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);

    // 类型上 input 没有 rejectedBy；运行时模拟表单展开夹带（写法同上面
    // 发布时夹带 requesterId / publishedBy）。
    const rejected = await a.reject(
      assignment.id,
      {
        reason: { text: "Fridge door is scratched.", lang: "en" },
        photos: ["rejection-photo-bytes"],
        rejectedBy: "requester-999",
      } as Parameters<typeof a.reject>[1],
      { onBehalfOf: org.id },
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejections).toHaveLength(1);
    expect(rejected.rejections[0]!.rejectedBy).toBe(USERS.requester.id);
  });

  it("以 Organization 名义给 Worker 评分（#590）：Member B 评的一行 raterId 是 orgId；被移除的 Member、非 Member 带 onBehalfOf → 403，不落库", async () => {
    const { repo, marketplace, a, b, userB, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    await a.accept(assignment.id, { onBehalfOf: org.id });

    // B 不带 onBehalfOf：组织单 Assignment 的 requesterId 是 orgId（Grab
    // 时从 Job 复制），个人身份不是这张 Job 的 Requester → 404（与看不
    // 到一致，写法同 accept）。
    await expectStatus("B 以个人身份评组织单", 404, () =>
      b.rateWorker(assignment.id, 5),
    );

    // B 以 Organization 名义评分：落的一行以 orgId 为 raterId（ADR
    // 0007），被评方是该 Assignment 的 workerId。
    await b.rateWorker(assignment.id, 5, { onBehalfOf: org.id });
    const stored = await repo.getRating(assignment.id, "requester");
    expect(stored).toMatchObject({
      score: 5,
      raterId: org.id,
      rateeId: "worker-1",
    });

    // 第二单走到 accepted 后移除 B：成员关系实时查库，B 再以组织名义
    // 评分一律 403。
    const job2 = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment2 = await submitEvidence(marketplace, job2.id);
    await a.accept(assignment2.id, { onBehalfOf: org.id });
    await a.removeOrganizationMember(org.id, userB.id);
    await expectForbidden("被移除的 B 以 org 名义评分", () =>
      b.rateWorker(assignment2.id, 4, { onBehalfOf: org.id }),
    );

    // 不是 Member 的 requester 带 onBehalfOf → 403。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace);
    await expectForbidden("非 Member 以 org 名义评分", () =>
      c.rateWorker(assignment2.id, 4, { onBehalfOf: org.id }),
    );

    // 被拒的调用都没写库：第二张单仍未评分，worker-1 名下只有第一行。
    await expect(
      repo.getRating(assignment2.id, "requester"),
    ).resolves.toBeUndefined();
    await expect(repo.ratingSummaryFor("worker-1")).resolves.toEqual({
      average: 5,
      count: 1,
    });
  });

  it("以 Organization 名义取消已被 Grab 的 Job（#632）：Member B 带 onBehalfOf 能取消，Job 转 cancelled、Assignment 转 withdrawn、Job 价格退给 Organization；个人身份被拒", async () => {
    const { repo, marketplace, b, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await marketplace.grab("worker-1", job.id);

    // B 不带 onBehalfOf：个人身份不是这张 Job 的 Requester（orgId），
    // Core 拒绝（抛普通 Error，同批准 / 拒绝 Variation）
    await expect(b.cancelJob(job.id)).rejects.toThrow();
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");

    const cancelled = await b.cancelJob(job.id, { onBehalfOf: org.id });

    expect(cancelled).toEqual({ ...job, status: "cancelled" });
    expect((await repo.getAssignment(assignment.id))?.status).toBe(
      "withdrawn",
    );
    // Grab 后 Check-in 前取消：只有一笔 Refund，退给 Organization
    //（Job 的 requesterId 就是 orgId），Service Fee 不退
    const refunds = (await repo.listLedgerEntries()).filter((e) =>
      e.memo.startsWith("Refund"),
    );
    expect(refunds).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: `REQUESTER:${org.id}`,
        amount: 10_000,
        jobId: job.id,
      }),
    ]);
  });

  // #3827（CAN-024）：代 Organization 取消同样带期望状态——页面读到 open、
  // 确认后被 Grab。命令层把 onBehalfOf 时的 expectedStatus 丢掉的话，
  // 这个用例会按 Grab 后规则取消成功（退款、Job 转 cancelled）、变红。
  it("以 Organization 名义取消带 expectedStatus（#3827）：页面读到的 open 已被 Grab 改掉，Core 抛 JobStatusChangedError，不退款、Job 仍 grabbed", async () => {
    const { repo, marketplace, b, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    await marketplace.grab("worker-1", job.id);
    const spy = vi.spyOn(marketplace, "cancelJob");
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    await expect(
      b.cancelJob(job.id, { onBehalfOf: org.id, expectedStatus: "open" }),
    ).rejects.toSatisfy(isJobStatusChangedError);
    expect(spy).toHaveBeenCalledWith(org.id, job.id, undefined, "open");
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
  });

  // #2660（#2678 验收的提示）：重新放出不动钱，Organization 名义同
  // cancelJob——任何 Member 都可以，不要求付款权限。
  it("以 Organization 名义重新放出 No-show 单（#2660）：未授予付款上限的 Member B 带 onBehalfOf 能放出，Job 回 open、reopenedAt 有值、不动账；个人身份被拒", async () => {
    const { repo, marketplace, organizations, warrantyClaims } = setup();
    const a = commandsFor(
      USERS.requester,
      marketplace,
      organizations,
      warrantyClaims,
    );
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await a.addOrganizationMember(org.id, userB.phone);
    // B 没有被授予付款上限（#866）：重新放出不动钱，不该被付款权限挡。
    const b = commandsFor(userB, marketplace, organizations, warrantyClaims);
    await repo.setOrganizationStripeCustomer(org.id, "cus_test_org");
    await repo.setOrganizationPaymentMethod(org.id, "pm_test_org", null);
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    await saveWorkerProfileFixture(repo, "worker-1");
    const assignment = await marketplace.grab("worker-1", job.id);
    // 拨过 No-show 截止（Time Window 开始 + 默认宽限 30 → 08:30）并判定；
    // 判定时刻在 09:00，离结束 12:00 还剩 3 小时 ≥ 宽限 30 + 路程 60，
    // 门槛满足（写法同上面的 noShowJudgedForAppeal）。
    activeClock.set(new Date("2026-12-09T08:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(activeClock.now());
    activeClock.set(new Date("2026-12-09T09:00:00.000Z"));
    const judged = await marketplace.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeDefined();

    // B 以个人身份：不是这张 Job 的 Requester（requesterId 是 orgId），
    // Core 拒绝，Job 不动。
    await expect(b.reopenAfterNoShow(job.id)).rejects.toThrow();
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    const ledgerBefore = (await repo.listLedgerEntries()).length;

    // 门槛查询与放出同口径：B 以 org 名义查得到 true，随后放出成功。
    expect(await b.canReopenAfterNoShow(job.id, { onBehalfOf: org.id })).toBe(
      true,
    );
    const reopened = await b.reopenAfterNoShow(job.id, { onBehalfOf: org.id });

    expect(reopened.status).toBe("open");
    expect(reopened.reopenedAt).toEqual(activeClock.now());
    // No-show 行原样保留，账本一笔没写（放出不动钱）。
    expect((await repo.getAssignment(assignment.id))?.status).toBe("withdrawn");
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    // 放出后门槛查询翻 false（Job 已不是 grabbed）。
    expect(await b.canReopenAfterNoShow(job.id, { onBehalfOf: org.id })).toBe(
      false,
    );
  });

  // #2706：newEnd 经命令层透传给 Core；门槛查询与放出同口径、
  // onBehalfOf 同解析。
  it("以 Organization 名义延长重新放出（#2706）：reopenAfterNoShow 带 newEnd 透传、Job 按新结束时间放出；reopenOptionsAfterNoShow 个人身份 undefined、Member 带 onBehalfOf 返回 currentEnd / maxEnd / earliestEnd", async () => {
    const { repo, marketplace, organizations, warrantyClaims } = setup();
    const a = commandsFor(
      USERS.requester,
      marketplace,
      organizations,
      warrantyClaims,
    );
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await a.addOrganizationMember(org.id, userB.phone);
    const b = commandsFor(userB, marketplace, organizations, warrantyClaims);
    await repo.setOrganizationStripeCustomer(org.id, "cus_test_org");
    await repo.setOrganizationPaymentMethod(org.id, "pm_test_org", null);
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    await saveWorkerProfileFixture(repo, "worker-1");
    const assignment = await marketplace.grab("worker-1", job.id);
    activeClock.set(new Date("2026-12-09T08:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(
      activeClock.now(),
    );
    // 判定后把时钟拨到 10:31：剩 89 分钟 < 宽限 30 + 路程 60，门槛
    // 不满足；延长到 12:01（earliestEnd）就满足。上限是原结束 12:00
    // + 12 小时 = 次日 00:00。
    activeClock.set(new Date("2026-12-09T10:31:00.000Z"));

    // B 以个人身份：不是这张 Job 的 Requester（requesterId 是 orgId），
    // 门槛查询返回 undefined 且不抛错。
    expect(await b.reopenOptionsAfterNoShow(job.id)).toBeUndefined();
    expect(
      await b.reopenOptionsAfterNoShow(job.id, { onBehalfOf: org.id }),
    ).toEqual({
      currentEnd: new Date("2026-12-09T12:00:00.000Z"),
      maxEnd: new Date("2026-12-10T00:00:00.000Z"),
      earliestEnd: new Date("2026-12-09T12:01:00.000Z"),
    });

    const reopened = await b.reopenAfterNoShow(
      job.id,
      { onBehalfOf: org.id },
      new Date("2026-12-09T12:01:00.000Z"),
    );
    expect(reopened.status).toBe("open");
    expect(reopened.timeWindow.end).toEqual(
      new Date("2026-12-09T12:01:00.000Z"),
    );
    expect(reopened.originalTimeWindowEnd).toEqual(
      new Date("2026-12-09T12:00:00.000Z"),
    );
    // 放出后门槛查询与放出同口径：Job 已不是 grabbed，返回 undefined。
    expect(
      await b.reopenOptionsAfterNoShow(job.id, { onBehalfOf: org.id }),
    ).toBeUndefined();
  });

  it("以 Organization 名义隐藏支付失败的单（#1413）：Member B 带 onBehalfOf 能隐藏；个人身份被拒", async () => {
    const { repo, marketplace, b, org } = await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    await repo.updateJob({ ...job, status: "paymentFailed" });

    // B 不带 onBehalfOf：个人身份不是这张 Job 的 Requester（orgId），
    // Core 拒绝（JobNotHideableError；不能放过别的异常）
    await expect(b.hideJob(job.id)).rejects.toBeInstanceOf(JobNotHideableError);
    expect((await marketplace.getJob(job.id))?.hiddenAt).toBeUndefined();

    await b.hideJob(job.id, { onBehalfOf: org.id });

    expect((await marketplace.getJob(job.id))?.hiddenAt).toBeInstanceOf(Date);
  });

  it("以 Organization 名义批准 / 拒绝 Variation（#601）：Member B 能批准、能拒绝；个人身份被拒；被移除的 Member、非 Member 带 onBehalfOf → 403，不扣款、不记账", async () => {
    const { repo, marketplace, payments, a, b, userB, org } =
      await orgWithMemberB();
    async function pendingVariation() {
      const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
      const assignment = await marketplace.grab("worker-1", job.id);
      openCheckInClock(job);
      await marketplace.checkIn("worker-1", assignment.id, {
        beforePhotos: [withCapture("before-photo-bytes")],
      });
      await marketplace.proposeVariation("worker-1", assignment.id, {
        amount: 2000,
        note: { text: "Extra panel.", lang: "en" },
      });
      return assignment;
    }
    /** 回应后走完验收，腾出 worker-1 的时间窗给下一张单。 */
    async function finish(assignmentId: string) {
      await marketplace.submitCompletionEvidence("worker-1", assignmentId, {
        photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
        note: { text: "Done.", lang: "en" },
      });
      await a.accept(assignmentId, { onBehalfOf: org.id });
    }

    const first = await pendingVariation();
    // B 不带 onBehalfOf：个人身份不是这张 Job 的 Requester，Core 拒绝
    //（同 accept，抛普通 Error；页面按 user.id 过滤，组织单进不来），
    // 不扣款。
    await expect(b.approveVariation(first.id)).rejects.toThrow();
    const approved = await b.approveVariation(first.id, { onBehalfOf: org.id });
    if (approved.kind !== "approved") {
      throw new Error(`expected approved, got ${approved.kind}`);
    }
    expect(approved.assignment.variations.at(-1)).toMatchObject({
      status: "approved",
    });
    await finish(first.id);

    const second = await pendingVariation();
    const rejected = await a.rejectVariation(second.id, { onBehalfOf: org.id });
    expect(rejected.variations.at(-1)).toMatchObject({ status: "rejected" });
    await finish(second.id);

    const third = await pendingVariation();
    await a.removeOrganizationMember(org.id, userB.id);
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    await expectForbidden("被移除的 B 以 org 名义批准", () =>
      b.approveVariation(third.id, { onBehalfOf: org.id }),
    );
    await expectForbidden("被移除的 B 以 org 名义拒绝", () =>
      b.rejectVariation(third.id, { onBehalfOf: org.id }),
    );
    await expectForbidden("非 Member 以 org 名义批准", () =>
      c.approveVariation(third.id, { onBehalfOf: org.id }),
    );
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(
      (await repo.getAssignment(third.id))!.variations.at(-1),
    ).toMatchObject({ status: "pending" });
  });

  it("A 移除 B 后，B 再以 Organization 名义发布 / 验收 / 打回一律 403，不落库、不扣款（AC1）", async () => {
    const { repo, marketplace, payments, a, b, userB, org } =
      await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);

    // 「立即」靠每次实时查成员关系（ADR 0007），会话和闭包里都不缓存。
    await a.removeOrganizationMember(org.id, userB.id);

    const jobsBefore = (await repo.listJobs()).length;
    await expectForbidden("被移除的 B 再以 org 名义发布", () =>
      b.publishJob({ ...publishInput(), onBehalfOf: org.id }),
    );
    await expectForbidden("被移除的 B 以 org 名义验收", () =>
      b.accept(assignment.id, { onBehalfOf: org.id }),
    );
    await expectForbidden("被移除的 B 以 org 名义打回", () =>
      b.reject(
        assignment.id,
        {
          reason: { text: "Not clean.", lang: "en" },
          photos: ["rejection-photo-bytes"],
        },
        { onBehalfOf: org.id },
      ),
    );
    // 拒绝时不产生任何副作用：Job 数、网关不动（发布也不扣款），
    // Assignment 原样。
    expect((await repo.listJobs()).length).toBe(jobsBefore);
    expect((await marketplace.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
  });

  it("未授权的 Member 以 Organization 名义发布 403：不落库、网关没有 PaymentIntent；管理员 A 没设上限照常发布任意合法金额（#866 AC1）", async () => {
    const { repo, payments, a, b, userB, org } = await orgWithMemberB();
    // 撤销 B 的授权（键消失，ADR 0010）：普通 Member 回到未授权状态。
    await a.revokeOrganizationMemberPaymentLimit(org.id, userB.id);

    const jobsBefore = (await repo.listJobs()).length;
    await expectForbidden("未授权的 B 以 org 名义发布", () =>
      b.publishJob({ ...publishInput(), onBehalfOf: org.id }),
    );
    // 不产生任何副作用：Job 数不变、网关一个意图都没有。
    expect((await repo.listJobs()).length).toBe(jobsBefore);
    expect(payments.paymentIntents).toEqual([]);

    // 管理员 A 没有（也不能有）上限键，照常以 org 名义发布大额单：
    // 价格 900_000 + general-repair 的 Service Fee（5% + $0.30）一笔收全。
    const job = await a.publishJob({
      ...publishInput(),
      price: 900_000,
      onBehalfOf: org.id,
    });
    expect(job.requesterId).toBe(org.id);
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 945_000 },
    ]);
    expect((await repo.listJobs()).length).toBe(jobsBefore + 1);
  });

  it("已授权的 Member 发布：价格 + Service Fee 超上限 400、恰好等于上限放行；上限比的是 core 算出的总额，输入夹带的 paymentLimitCents 被覆盖（#866 AC2）", async () => {
    const { repo, payments, a, b, userB, org } = await orgWithMemberB();
    // general-repair 预置跟随全局（#2884，5% + $0）：价格 10_000 → 总额 10_500。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "10499");

    const jobsBefore = (await repo.listJobs()).length;
    await expectStatus("超上限 1 分", 400, () =>
      b.publishJob({
        ...publishInput(),
        onBehalfOf: org.id,
        // 夹带更大的上限也不能越过授权值：命令层显式覆盖。
        paymentLimitCents: 999_999_999,
      } as unknown as PublishJobCommand),
    );
    expect((await repo.listJobs()).length).toBe(jobsBefore);
    expect(payments.paymentIntents).toEqual([]);

    // 恰好等于上限：放行（含边界值本身）。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "10500");
    const job = await b.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      // 反向夹带更小的上限同样无效。
      paymentLimitCents: 1,
    } as unknown as PublishJobCommand);
    expect(job.requesterId).toBe(org.id);
    expect(payments.paymentIntents).toMatchObject([
      { jobId: job.id, amount: 10_500 },
    ]);
    expect((await repo.listJobs()).length).toBe(jobsBefore + 1);
  });

  it("已授权的 Member 以 Organization 名义发布离线扣款：网关收到 Organization 的付款方式、夹带的 customer 被覆盖，返回值与页面不泄露付款方式细节（#1125）", async () => {
    const { repo, payments, b, org } = await orgWithMemberB();
    const spy = vi.spyOn(payments, "createPaymentIntent");

    const job = await b.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      // 运行时模拟表单展开夹带别人的付款方式：命令层显式覆盖
      customer: { customerId: "cus_hijack", paymentMethodId: "pm_hijack" },
    } as unknown as PublishJobCommand);
    // mockRestore 会清调用记录，先取值再恢复
    const gatewayInput = spy.mock.calls[0]?.[0];
    spy.mockRestore();

    // 离线扣款用的是 Organization 已绑定的付款方式，不是夹带值
    expect(gatewayInput).toMatchObject({
      jobId: job.id,
      customer: { customerId: "cus_test_org", paymentMethodId: "pm_test_org" },
    });
    // Member 在任何页面和 .data 响应里都看不到卡号或账号（#23 验收 8）：
    // Job 命令的返回值不出现付款方式 id、Customer id 或 last4
    const serialized = JSON.stringify(job);
    expect(serialized).not.toContain("pm_test_org");
    expect(serialized).not.toContain("cus_test_org");
    expect(serialized).not.toContain("pm_hijack");
    expect(serialized).not.toContain("cus_hijack");
    expect(serialized).not.toContain("last4");
    // 付款记录存的是 Organization 的绑定（重放 #1127 用）
    const payment = await repo.getJobPayment(job.id);
    expect(payment?.customer).toEqual({
      customerId: "cus_test_org",
      paymentMethodId: "pm_test_org",
    });
  });

  it("Organization 还没绑定付款方式：以它名义发布 409（data 带 reason=noPaymentMethod），不落库、网关没有 PaymentIntent；个人名义发布不受影响（#1125，#2006）", async () => {
    const { repo, payments, a, b, org } = await orgWithMemberB();
    // 解绑付款方式（Customer 保留）：回到「没绑定」状态
    await a.removeOrganizationPaymentMethod(org.id);

    const jobsBefore = (await repo.listJobs()).length;
    let caught: unknown;
    try {
      await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(409);
    // 409 带原因（#2006）：路由按 reason 区分「没绑付款方式」与别人的
    // 提交令牌（后者 data 仍是 null），不再靠查库反推。响应体只有 reason。
    expect((caught as { data?: unknown }).data).toEqual({
      reason: "noPaymentMethod",
    });
    // 不产生任何副作用：Job 数不变、网关一个意图都没有
    expect((await repo.listJobs()).length).toBe(jobsBefore);
    expect(payments.paymentIntents).toEqual([]);

    // 个人名义照常发布（B 的个人单，requesterId 是本人）
    const personal = await b.publishJob(publishInput());
    expect(personal.requesterId).toBe("requester-2");
    expect(payments.paymentIntents).toHaveLength(1);
  });

  it("同一提交令牌以 Organization 名义发布两次：只落一张 Job、建一个 PaymentIntent，两次都返回同一张（#1433）", async () => {
    const { repo, payments, b, org } = await orgWithMemberB();
    const token = "01234567-89ab-cdef-0123-456789abcdef";

    const first = await b.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      submissionToken: token,
    });
    // 连点（同一令牌重提，路由目前不传 onBehalfOf，选择器在 #1128，只能在
    // 这一层测组织场景）：core 撞唯一索引后按归属返回已有那张，不再调网关。
    const second = await b.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      submissionToken: token,
    });

    expect(second.id).toBe(first.id);
    expect(second.requesterId).toBe(org.id);
    expect(await repo.listJobs()).toHaveLength(1);
    expect(payments.paymentIntents).toHaveLength(1);
  });

  it("别人的提交令牌：以 Organization 名义发布 409、响应体不带对方的 Job id、不落库、网关没有新 PaymentIntent（#1433）", async () => {
    const { repo, payments, a, b, org } = await orgWithMemberB();
    const token = "01234567-89ab-cdef-0123-456789abcdef";

    // A 先以 org 名义发布（publishedBy = A）；B 拿同一个令牌重提，两人的
    // publishedBy 不同——归属不一致按拒绝处理。
    const first = await a.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
      submissionToken: token,
    });
    let caught: unknown;
    try {
      await b.publishJob({
        ...publishInput(),
        onBehalfOf: org.id,
        submissionToken: token,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(409);
    // 响应体是 null：不带对方的 jobId 或令牌，不泄露那张单是否存在
    expect((caught as { data?: unknown }).data).toBeNull();
    expect(JSON.stringify(caught)).not.toContain(first.id);

    // 不落库、不建新 PaymentIntent：存储侧唯一索引回滚了第二次的写入，
    // core 按归属比对不过、在网关之前原样抛出，命令层映射 409。
    expect(await repo.listJobs()).toHaveLength(1);
    expect(payments.paymentIntents).toHaveLength(1);
    expect(payments.paymentIntents[0]?.jobId).toBe(first.id);
  });

  it("已授权的 Member 以 Organization 名义加价：新总额（新价 + 按新价重算的 Service Fee）超本人上限 400、恰好等于上限放行；上限用操作人的（B 400、发布人 A 同价放行）、每次实时读取、夹带的 paymentLimitCents 被覆盖；个人名义不受影响（#867 AC1、AC3）", async () => {
    const { marketplace, payments, a, b, userB, org } = await orgWithMemberB();
    // 管理员 A 发布（不受限），B 的上限偏小：general-repair 预置
    // 跟随全局（#2884）5% + $0，10_000 的总额 10_500；加价到 12_000 → 新总额
    // 12_600（12_000 + 600）。
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "12599");
    const ledgerBefore = (await marketplace.getLedger()).length;

    await expectStatus("B 加价超本人上限 1 分", 400, () =>
      b.changeJobPrice(job.id, 12_000, {
        onBehalfOf: org.id,
        // 运行时夹带更大的上限也越不过授权值：命令层只认成员表。
        paymentLimitCents: 999_999_999,
      } as unknown as OnBehalfOfOpts),
    );
    // 失败无副作用：不扣款、不记账、价格不变。
    // 加价走 Top-up（#2041）：被拒时也没有建 Top-up 的 PaymentIntent。
    expect(payments.paymentIntents.filter((i) => i.topUpId !== undefined)).toEqual([]);
    expect((await marketplace.getLedger())).toHaveLength(ledgerBefore);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);

    // 管理员 A 加到同一个价：不受上限约束，照常放行（操作人的上限，
    // 不是发布人的——这张单本来就是 A 发布的）。
    const changed = changedJob(await a.changeJobPrice(job.id, 12_000, {
      onBehalfOf: org.id,
    }));
    expect(changed.price).toBe(12_000);
    // 加价走 Top-up 的 PaymentIntent（#2041）：价差 2_000 + Service Fee
    // 差额 100。
    expect(
      payments.paymentIntents
        .filter((intent) => intent.topUpId !== undefined)
        .map((intent) => ({ jobId: intent.jobId, amount: intent.amount })),
    ).toEqual([{ jobId: job.id, amount: 2_100 }]);
    expect((await marketplace.getLedger())).toHaveLength(ledgerBefore + 2);

    // 降价不检查上限（#867 决定）：上限比现价还小也照降。
    const lowered = changedJob(await b.changeJobPrice(job.id, 6_000, {
      onBehalfOf: org.id,
    }));
    expect(lowered.price).toBe(6_000);
    expect(
      payments.paymentIntents.filter((intent) => intent.topUpId !== undefined),
    ).toHaveLength(1);

    // 上限每次实时读成员表：A 把 B 的上限提到恰好等于新总额
    //（12_000 + 600 = 12_600）后，B 加价放行。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "12600");
    const raised = changedJob(await b.changeJobPrice(job.id, 12_000, {
      onBehalfOf: org.id,
    }));
    expect(raised.price).toBe(12_000);

    // 个人名义（不带 onBehalfOf）不受上限影响：B 自己的个人单，
    // 上限再小也照常加价。
    const personal = await b.publishJob(publishInput());
    const personalRaised = changedJob(await b.changeJobPrice(personal.id, 20_000));
    expect(personalRaised.price).toBe(20_000);
    expect(personalRaised.requesterId).toBe("requester-2");
  });

  it("已授权的 Member 以 Organization 名义批准 Variation：累计总额超本人上限也照常成功——#1038 B1 撤掉 #867 的单张上限检查（含已授权 Member）", async () => {
    const { marketplace, payments, a, b, userB, org } = await orgWithMemberB();
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("worker-1", assignment.id, {
      amount: 2000,
      note: { text: "Extra panel.", lang: "en" },
    });
    // 累计总额 = 10_500 + 本笔（2_000 + 100）= 12_600，远超 B 授权的
    // 上限：#1038 B1 之后批准不比本人上限，1 分的授权也照常放行。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "1");
    const ledgerBefore = (await marketplace.getLedger()).length;

    const approved = await b.approveVariation(assignment.id, {
      onBehalfOf: org.id,
      // 请求里夹带的 paymentLimitCents 只是多余字段：core 已不收该参数
      //（#1038 B1），命令层也不读它——若单张上限检查回来了，这里会
      // 按成员表的 1 分上限拒绝、本用例变红。
      paymentLimitCents: 999_999_999,
    } as unknown as OnBehalfOfOpts);
    if (approved.kind !== "approved") {
      throw new Error(`expected approved, got ${approved.kind}`);
    }
    expect(approved.assignment.variations.at(-1)).toMatchObject({
      status: "approved",
    });
    // 不扣款（#2186：批准只记待补付，补付走 Top-up 的 PI），账本两
    // 笔：补付进 SECURED、追加费进 FEE（Fake 网关立即到账，#693）。
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore + 2);

    // 第二笔：累计 = 10_500 + 已批准 2_100 + 本笔 2_100 = 14_700，
    // 更超 B 的上限，也照常成功。
    await marketplace.proposeVariation("worker-1", assignment.id, {
      amount: 2000,
      note: { text: "Another panel.", lang: "en" },
    });
    const second = await b.approveVariation(assignment.id, {
      onBehalfOf: org.id,
    });
    if (second.kind !== "approved") {
      throw new Error(`expected approved, got ${second.kind}`);
    }
    expect(second.assignment.variations.at(-1)).toMatchObject({
      status: "approved",
    });
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore + 4);
  });

  it("方案 B 决定（#1038）：未授权的普通 Member（payment_limit_cents 为 NULL）以 Organization 名义批准 Variation 照常成功，不受上限约束", async () => {
    const { marketplace, payments, a, b, userB, org } = await orgWithMemberB();
    // 撤销 B 的授权（键消失，ADR 0010）：#1038 B1 之后批准不设单张
    // 上限，未授权 Member 照常批准、照常扣款——发布仍是 403（#866）。
    await a.revokeOrganizationMemberPaymentLimit(org.id, userB.id);
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await marketplace.grab("worker-1", job.id);
    openCheckInClock(job);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    await marketplace.proposeVariation("worker-1", assignment.id, {
      amount: 2000,
      note: { text: "Extra panel.", lang: "en" },
    });
    const ledgerBefore = (await marketplace.getLedger()).length;
    const approved = await b.approveVariation(assignment.id, {
      onBehalfOf: org.id,
    });
    if (approved.kind !== "approved") {
      throw new Error(`expected approved, got ${approved.kind}`);
    }
    expect(approved.assignment.variations.at(-1)).toMatchObject({
      status: "approved",
    });
    // 不扣款（#2186：批准只记待补付，补付走 Top-up 的 PI），账本两
    // 笔：补付进 SECURED、追加费进 FEE（Fake 网关立即到账，#693）。
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore + 2);
  });

  it("方案 B 决定（#1038）：未授权的普通 Member（payment_limit_cents 为 NULL）以 Organization 名义加价 403，不扣款、不记账、价格不变；同一人降价照常成功", async () => {
    const { marketplace, payments, a, b, userB, org } = await orgWithMemberB();
    // 撤销 B 的授权（键消失，ADR 0010）：决定 B 只拦加价——未授权
    // Member 加价 403（权限问题，不是 #867 的金额问题 400），降价不受限。
    // 发布同样 403（#866）；批准 Variation 已在 #1038 B1 撤掉上限检查。
    await a.revokeOrganizationMemberPaymentLimit(org.id, userB.id);
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const ledgerBefore = (await marketplace.getLedger()).length;

    await expectForbidden("未授权 Member 加价", () =>
      b.changeJobPrice(job.id, 12_000, { onBehalfOf: org.id }),
    );
    // 无副作用：没扣款、没记账、价格不变（删掉命令层的 0 上限或 403
    // 映射，这里的任何一个断言都会变红）。
    // 加价走 Top-up（#2041）：被拒时也没有建 Top-up 的 PaymentIntent。
    expect(payments.paymentIntents.filter((i) => i.topUpId !== undefined)).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);

    // 同一人降价放行（决定 B 只拦加价），降价不扣款。
    const lowered = changedJob(await b.changeJobPrice(job.id, 9_000, {
      onBehalfOf: org.id,
    }));
    expect(lowered.price).toBe(9_000);
  });

  it("以 Organization 名义加价时两次查询之间被移出 Organization（成员校验通过、取上限时成员行已消失）：403，不扣款、不记账、价格不变（#1137 验收补）", async () => {
    const {
      marketplace,
      payments,
      organizations,
      warrantyClaims,
      a,
      userB,
      org,
    } = await orgWithMemberB();
    const job = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const ledgerBefore = (await marketplace.getLedger()).length;
    // 只让 getMember 返回 undefined，isMember 照旧为真：模拟成员校验之后、
    // 读单张上限之前被移除。
    const racing = new Proxy(organizations, {
      get(target, prop, receiver) {
        if (prop === "getMember") return async () => undefined;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const b = commandsFor(userB, marketplace, racing, warrantyClaims);

    await expectForbidden("取上限时已不是 Member 的加价", () =>
      b.changeJobPrice(job.id, 12_000, { onBehalfOf: org.id }),
    );
    // 加价走 Top-up（#2041）：被拒时也没有建 Top-up 的 PaymentIntent。
    expect(payments.paymentIntents.filter((i) => i.topUpId !== undefined)).toEqual([]);
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
    expect((await marketplace.getJob(job.id))?.price).toBe(10_000);
  });

  it("escalateDispute 可由 Member 以 Organization 名义发起；不带 onBehalfOf 不算本人，非 Member 带 onBehalfOf 403（#549 审查）", async () => {
    const { repo, marketplace, organizations, disputes, b, userB, org } =
      await orgWithMemberB();
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    await marketplace.reject(org.id, assignment.id, {
      reason: { text: "Not clean.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    });
    await marketplace.raiseDispute("worker-1", assignment.id);
    const operator = commandsFor(
      { ...USERS.operator, operatorPermission: "general" },
      marketplace,
      undefined,
      undefined,
      disputes,
    );
    await operator.orderDisputeRework(assignment.id);
    await marketplace.submitCompletionEvidence("worker-1", assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved again.", lang: "en" },
    });

    const member = commandsFor(
      userB,
      marketplace,
      organizations,
      undefined,
      disputes,
    );
    // 不带 onBehalfOf：以 B 本人名义，Job 的 requesterId 是 orgId，不是本人
    await expect(member.escalateDispute(assignment.id)).rejects.toThrow();
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const outsider = commandsFor(
      userC,
      marketplace,
      organizations,
      undefined,
      disputes,
    );
    await expectForbidden("非 Member 以 org 名义 escalate", () =>
      outsider.escalateDispute(assignment.id, { onBehalfOf: org.id }),
    );
    expect((await repo.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );

    const escalated = await member.escalateDispute(assignment.id, {
      onBehalfOf: org.id,
    });
    expect(escalated.status).toBe("disputed");

    // 终裁留痕记实际操作的 Member 的 user id，不是 orgId（#1349，ADR 0007）
    const record = await disputes.get(assignment.id);
    expect(record).toBeDefined();
    expect(record?.escalatedBy).toBe(userB.id);
    expect(record?.escalatedBy).not.toBe(org.id);
    expect(record?.escalatedAt).toBeDefined();
  });

  it("不是 Member 的 requester 带 onBehalfOf 一律 403；未接 Organizations 的两参 commandsFor，以 Organization 名义的操作和组织管理一律 403（AC2、#9）", async () => {
    const { repo, marketplace, payments, organizations, a, userB, org } =
      await orgWithMemberB();
    // userB 已是 Member；另建一个从没入组织的 requester-3。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, organizations);
    await expectForbidden("非 Member 以 org 名义发布", () =>
      c.publishJob({ ...publishInput(), onBehalfOf: org.id }),
    );
    await expectForbidden("非 Member 以 org 名义验收", () =>
      c.accept("assignment-1", { onBehalfOf: org.id }),
    );

    // 非成员改价同样进不来（orgIdIfMember 403，#1038 拆 3/3 补用例）：
    // 先有一张 org 名义的单，C 对它加价。
    const orgJob = await a.publishJob({
      ...publishInput(),
      onBehalfOf: org.id,
    });
    const ledgerBefore = (await marketplace.getLedger()).length;
    await expectForbidden("非 Member 以 org 名义改价", () =>
      c.changeJobPrice(orgJob.id, 20_000, { onBehalfOf: org.id }),
    );
    // 非 Member 隐藏同样进不来（orgIdIfMember 403，#1413）：单转成
    // 支付失败后再试，hiddenAt 不写。
    await repo.updateJob({ ...orgJob, status: "paymentFailed" });
    await expectForbidden("非 Member 以 org 名义隐藏", () =>
      c.hideJob(orgJob.id, { onBehalfOf: org.id }),
    );
    // 无副作用：不扣款、价格不变、账本不动、hiddenAt 没写。
    expect(payments.paymentIntents.filter((i) => i.topUpId !== undefined)).toEqual([]);
    expect((await marketplace.getJob(orgJob.id))?.price).toBe(10_000);
    expect((await marketplace.getJob(orgJob.id))?.hiddenAt).toBeUndefined();
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);

    // 现有路由都是两参调用（#9 的决定）：Organization 能力整体关闭。
    const plain = commandsFor(USERS.requester, marketplace);
    await expectForbidden("两参调用以 org 名义发布", () =>
      plain.publishJob({ ...publishInput(), onBehalfOf: org.id }),
    );
    await expectForbidden("两参调用以 org 名义验收", () =>
      plain.accept("assignment-1", { onBehalfOf: org.id }),
    );
    await expectForbidden("两参调用以 org 名义打回", () =>
      plain.reject(
        "assignment-1",
        {
          reason: { text: "Not clean.", lang: "en" },
          photos: ["rejection-photo-bytes"],
        },
        { onBehalfOf: org.id },
      ),
    );
    await expectForbidden("两参调用注册组织", () =>
      plain.registerOrganization({ name: "X Ltd", nzbn: "1234567890123" }),
    );
    await expectForbidden("两参调用加成员", () =>
      plain.addOrganizationMember(org.id, userB.phone),
    );
    await expectForbidden("两参调用移除成员", () =>
      plain.removeOrganizationMember(org.id, userB.id),
    );
    // #865：付款方式授权同样只有带 Organizations 门面才有。
    await expectForbidden("两参调用设付款上限", () =>
      plain.setOrganizationMemberPaymentLimit(org.id, userB.id, "50000"),
    );
    await expectForbidden("两参调用撤销付款上限", () =>
      plain.revokeOrganizationMemberPaymentLimit(org.id, userB.id),
    );
    // #1242：发起绑定与读掩码同样只有带 Organizations 门面才有。
    await expectForbidden("两参调用发起绑定付款方式", () =>
      plain.startOrganizationPaymentMethodSetup(org.id),
    );
    await expectForbidden("两参调用读付款方式掩码", () =>
      plain.getOrganizationPaymentMethodSummary(org.id),
    );
  });

  it("组织管理命令的 core 错误映射：校验 400、角色 / 管理员 403、查无 404、冲突 409（#185 选 A）", async () => {
    const { repo, marketplace, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);

    // 注册输入非法 → 400。
    await expectStatus("名称为空串", 400, () =>
      a.registerOrganization({ name: "", nzbn: "1234567890123" }),
    );
    // 组织不存在（形状合法的未知 orgId）→ 与「不是管理员」同为 403，
    // 非法 id 也统一走这里（AC3：按不存在处理）。
    await expectStatus("组织不存在", 403, () =>
      a.addOrganizationMember(
        "00000000-0000-0000-0000-000000000000",
        "+64210000011",
      ),
    );

    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const workerUser = await repo.createUser({
      id: "worker-9",
      phone: "+64210000012",
      role: "worker",
    });

    // 手机号未注册 → 404。
    await expectStatus("手机号未注册", 404, () =>
      a.addOrganizationMember(org.id, "+6499999999"),
    );
    // 被加的用户不是 requester → 404，与未注册同一状态码（#2288 代理验收：
    // 不能凭状态码探测某号码是不是 Worker / Operator）。
    await expectStatus("worker 不能成为 Member", 404, () =>
      a.addOrganizationMember(org.id, workerUser.phone),
    );
    // 正常加入后重复加入 → 409。
    await a.addOrganizationMember(org.id, userB.phone);
    await expectStatus("重复加 Member", 409, () =>
      a.addOrganizationMember(org.id, userB.phone),
    );

    // 普通 Member（非管理员）加成员 → 403。
    const b = commandsFor(userB, marketplace, organizations);
    await expectStatus("非管理员加 Member", 403, () =>
      b.addOrganizationMember(org.id, "+64210000001"),
    );
    // 移除不是 Member 的用户 → 404；移除最后一个管理员 → 409。
    await expectStatus("移除非 Member", 404, () =>
      a.removeOrganizationMember(org.id, "requester-999"),
    );
    await expectStatus("移除最后一个管理员", 409, () =>
      a.removeOrganizationMember(org.id, "requester-1"),
    );
  });

  // #2179（人已拍板 2026-12-19）：成员名单只有管理员能读——普通 Member、
  // 非成员 Requester、Worker / Operator、不存在的 org、形状非法的 id 都
  // 是 403，不区分不存在与无权；读到的行只带角色与身份（显示名 + 完整
  // 手机号），不带付款上限等字段。
  it("listOrganizationMembers：只有管理员能读（403 一组），行带角色与身份", async () => {
    const { repo, marketplace, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    // 名单要连用户资料一起读：管理员本人也得在用户表里（PG 有外键，
    // 内存 fake 不拦，这里照真实顺序先建人再注册组织）。
    await repo.createUser({
      id: USERS.requester.id,
      phone: USERS.requester.phone,
      role: "requester",
    });

    // 组织不存在（形状合法的未知 orgId）与非法 id → 同为 403。
    await expectStatus("组织不存在", 403, () =>
      a.listOrganizationMembers("00000000-0000-0000-0000-000000000000"),
    );
    await expectStatus("id 形状非法", 403, () =>
      a.listOrganizationMembers("a\u0000b"),
    );

    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
      displayName: "乙",
    });
    const workerUser = await repo.createUser({
      id: "worker-9",
      phone: "+64210000012",
      role: "worker",
    });
    await a.addOrganizationMember(org.id, userB.phone);

    const rows = await a.listOrganizationMembers(org.id);
    expect(rows).toEqual([
      {
        userId: USERS.requester.id,
        role: "admin",
        displayName: USERS.requester.displayName,
        phone: USERS.requester.phone,
        paymentLimitCents: null,
      },
      {
        userId: userB.id,
        role: "member",
        displayName: "乙",
        phone: userB.phone,
        paymentLimitCents: null,
      },
    ]);
    // 设上限后行里带分数（#2181）；撤销后回到 null（未授权）。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "50050");
    expect(
      (await a.listOrganizationMembers(org.id)).map((r) => r.paymentLimitCents),
    ).toEqual([null, 50_050]);
    await a.revokeOrganizationMemberPaymentLimit(org.id, userB.id);
    expect(
      (await a.listOrganizationMembers(org.id)).map((r) => r.paymentLimitCents),
    ).toEqual([null, null]);

    // 普通 Member（非管理员）→ 403。
    const b = commandsFor(userB, marketplace, organizations);
    await expectStatus("非管理员读成员名单", 403, () =>
      b.listOrganizationMembers(org.id),
    );
    // 非成员 Requester → 403。
    const outsider = await repo.createUser({
      id: "requester-9",
      phone: "+64210000019",
      role: "requester",
    });
    await expectStatus("非成员 Requester 读成员名单", 403, () =>
      commandsFor(outsider, marketplace, organizations).listOrganizationMembers(
        org.id,
      ),
    );
    // Worker / Operator → 403（角色门禁在最前）。
    await expectStatus("Worker 读成员名单", 403, () =>
      commandsFor(
        workerUser,
        marketplace,
        organizations,
      ).listOrganizationMembers(org.id),
    );
    await expectStatus("Operator 读成员名单", 403, () =>
      commandsFor(
        USERS.operator,
        marketplace,
        organizations,
      ).listOrganizationMembers(org.id),
    );
  });

  // #3918（#3711 拆 1）：企业名下的「工人标记」只有本 org 的管理员能读——
  // 普通 Member、非成员、别的 org 的管理员、Worker / Operator、不存在的
  // org、形状非法的 id 都是 403，不区分不存在与无权。行带类型、标记
  // 时间、标记人（显示名）与认人的企业单，不带 workerId（ADR 0013）。
  it("listOrganizationWorkerMarks：只有本 org 的管理员能读（403 一组）；成员被移出后他做的标记仍在、标记人照常；行不带 workerId", async () => {
    const { repo, marketplace, organizations, a, b, userB, org } =
      await orgWithMemberB();
    await repo.updateUserDisplayName(userB.id, "乙");
    await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker1 = commandsAs(marketplace, "worker", "worker-1");
    // 成员 B 以 Organization 名义发布、worker-1 Grab；B 在这张企业单上拉黑。
    const job = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    await worker1.grab(job.id);
    await b.markWorker("worker-1", "block", { onBehalfOf: org.id });

    const rows = await a.listOrganizationWorkerMarks(org.id);
    expect(rows).toEqual([
      {
        kind: "block",
        createdAt: expect.any(Date),
        markedByUser: { displayName: "乙" },
        jobId: job.id,
        jobTitle: "Move a fridge",
      },
    ]);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      "createdAt",
      "jobId",
      "jobTitle",
      "kind",
      "markedByUser",
    ]);

    // 门禁：组织不存在（形状合法的未知 orgId）与非法 id → 同为 403。
    await expectStatus("组织不存在", 403, () =>
      a.listOrganizationWorkerMarks("00000000-0000-0000-0000-000000000000"),
    );
    await expectStatus("id 形状非法", 403, () =>
      a.listOrganizationWorkerMarks("a\u0000b"),
    );
    // 普通 Member（非管理员）→ 403。
    await expectStatus("非管理员读企业标记", 403, () =>
      b.listOrganizationWorkerMarks(org.id),
    );
    // 非成员 Requester、别的 org 的管理员 → 403。
    const outsider = await repo.createUser({
      id: "requester-9",
      phone: "+64210000019",
      role: "requester",
    });
    const otherAdmin = commandsFor(outsider, marketplace, organizations);
    await otherAdmin.registerOrganization({
      name: "Other Ltd",
      nzbn: "1234567890124",
    });
    await expectStatus("非成员 Requester 读企业标记", 403, () =>
      otherAdmin.listOrganizationWorkerMarks(org.id),
    );
    // Worker / Operator → 403（角色门禁在最前）。
    await expectStatus("Worker 读企业标记", 403, () =>
      commandsAs(marketplace, "worker", "worker-1").listOrganizationWorkerMarks(org.id),
    );
    await expectStatus("Operator 读企业标记", 403, () =>
      commandsFor(USERS.operator, marketplace, organizations).listOrganizationWorkerMarks(
        org.id,
      ),
    );

    // 标记人 B 被移出企业：他做的企业标记还在，标记人照常带出。
    await a.removeOrganizationMember(org.id, userB.id);
    expect(await a.listOrganizationWorkerMarks(org.id)).toEqual([
      {
        kind: "block",
        createdAt: expect.any(Date),
        markedByUser: { displayName: "乙" },
        jobId: job.id,
        jobTitle: "Move a fridge",
      },
    ]);
  });

  // #2179：加成员的手机号按不可信处理——非字符串（含数组、Symbol）与
  // 一切格式非法的输入都是同一个 404，不查用户表、成员数不变。
  it("addOrganizationMember 的手机号是非字符串（含数组）时拒绝：404、成员数不变", async () => {
    const { repo, marketplace, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const getByPhone = vi.spyOn(repo, "getUserByPhone");
    const orgId = org.id;
    for (const { label, value } of nonStrings) {
      await expectStatus(`非字符串手机号（${label}）`, 404, () =>
        a.addOrganizationMember(orgId, value),
      );
    }
    expect(getByPhone).not.toHaveBeenCalled();
    expect(await repo.listOrganizationMembers(orgId)).toHaveLength(1);
    // 合法输入照常能加（上面的拒绝没有破坏正常路径）。
    await a.addOrganizationMember(orgId, userB.phone);
    expect(await repo.listOrganizationMembers(orgId)).toHaveLength(2);
  });

  it("付款方式授权命令（#865，ADR 0010）：非法上限 / 目标是管理员 400、非管理员 403、非成员 404；成功路径设 → 改 → 撤销后读值生效", async () => {
    const { repo, a, b, userB, org } = await orgWithMemberB();

    // 普通 Member（非管理员）设上限 / 撤销 → 403（权限在最前）。
    await expectStatus("非管理员设上限", 403, () =>
      b.setOrganizationMemberPaymentLimit(org.id, userB.id, "50000"),
    );
    await expectStatus("非管理员撤销上限", 403, () =>
      b.revokeOrganizationMemberPaymentLimit(org.id, userB.id),
    );

    // 表单值不可信：非法上限 → 400，先校验后写入。
    await expectStatus("上限非法（小数串）", 400, () =>
      a.setOrganizationMemberPaymentLimit(org.id, userB.id, "1.5"),
    );
    await expectStatus("上限非法（number）", 400, () =>
      a.setOrganizationMemberPaymentLimit(org.id, userB.id, 42),
    );

    // 目标是管理员（本人）→ 400：管理员不受上限约束（#865 的决定 A）。
    await expectStatus("目标是管理员本人", 400, () =>
      a.setOrganizationMemberPaymentLimit(org.id, "requester-1", "50000"),
    );

    // 目标不是 Member → 404（设与撤销都一样）。
    await expectStatus("目标不是 Member", 404, () =>
      a.setOrganizationMemberPaymentLimit(org.id, "requester-999", "50000"),
    );
    await expectStatus("撤销目标不是 Member", 404, () =>
      a.revokeOrganizationMemberPaymentLimit(org.id, "requester-999"),
    );

    // 被拒的调用都没写：B 的上限仍是 orgWithMemberB 预设的最大值
    //（#866 起该 helper 给 B 授权，被拒的设 / 撤销都不改这个值）。
    const rejected = await repo.getOrganizationMember(org.id, userB.id);
    expect(rejected).toMatchObject({
      paymentLimitCents: MAX_PAYMENT_LIMIT_CENTS,
    });

    // 成功路径：设 → 读值；改 → 新值；撤销 → 键消失（AC3）。
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "500000");
    expect(await repo.getOrganizationMember(org.id, userB.id)).toEqual({
      orgId: org.id,
      userId: userB.id,
      role: "member",
      paymentLimitCents: 500_000,
    });
    await a.setOrganizationMemberPaymentLimit(org.id, userB.id, "600000");
    expect(await repo.getOrganizationMember(org.id, userB.id)).toEqual({
      orgId: org.id,
      userId: userB.id,
      role: "member",
      paymentLimitCents: 600_000,
    });
    await a.revokeOrganizationMemberPaymentLimit(org.id, userB.id);
    const revoked = await repo.getOrganizationMember(org.id, userB.id);
    expect("paymentLimitCents" in revoked!).toBe(false);
  });

  it("绑定付款方式命令（#1242，ADR 0010）：worker / operator 即使是 org 的管理员也 403；Member、非成员、不存在的 org 403，网关零调用；管理员走通发起与读掩码", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await organizations.register(USERS.requester, {
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });

    // worker 直接造成 org 的管理员（addMember 只收 requester）：去掉
    // denyIfNot 后命令会真的建 Customer（core 的 requireAdmin 会放行），
    // 这条才会变红——403 只能来自角色检查。
    const workerUser = await repo.createUser({
      id: "worker-9",
      phone: "+64210000099",
      role: "worker",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: workerUser.id,
      role: "admin",
    });
    const w = commandsFor(workerUser, marketplace, organizations);
    await expectForbidden("worker 管理员发起绑定", () =>
      w.startOrganizationPaymentMethodSetup(org.id),
    );
    await expectForbidden("worker 管理员读掩码", () =>
      w.getOrganizationPaymentMethodSummary(org.id),
    );

    // Member（非管理员）被 core 的 requireAdmin 拒（403）。
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: userB.id,
      role: "member",
    });
    const b = commandsFor(userB, marketplace, organizations);
    await expectForbidden("Member 发起绑定", () =>
      b.startOrganizationPaymentMethodSetup(org.id),
    );
    await expectForbidden("Member 读掩码", () =>
      b.getOrganizationPaymentMethodSummary(org.id),
    );

    // 非成员 requester 同样 403。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, organizations);
    await expectForbidden("非成员发起绑定", () =>
      c.startOrganizationPaymentMethodSetup(org.id),
    );
    await expectForbidden("非成员读掩码", () =>
      c.getOrganizationPaymentMethodSummary(org.id),
    );

    // 形状合法但不存在的 org：与「不是管理员」同为 403。
    await expectForbidden("不存在的 org 发起绑定", () =>
      a.startOrganizationPaymentMethodSetup(
        "00000000-0000-0000-0000-000000000000",
      ),
    );
    await expectForbidden("不存在的 org 读掩码", () =>
      a.getOrganizationPaymentMethodSummary(
        "00000000-0000-0000-0000-000000000000",
      ),
    );

    // 被拒的调用网关零调用、库零写入（AC：网关一次都没被调用）。
    expect(payments.customers.size).toBe(0);
    expect(payments.setupIntents.size).toBe(0);
    expect(
      await repo.getOrganizationStripeCustomerId(org.id),
    ).toBeUndefined();

    // 管理员走通：拿到 clientSecret；summary 未绑定为 null，绑定后是掩码。
    const started = await a.startOrganizationPaymentMethodSetup(org.id);
    expect(started).toEqual({
      clientSecret: expect.stringMatching(/^seti_fake_/),
    });
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toBeNull();
    const intentId = [...payments.setupIntents.keys()][0];
    await payments.completeSetupIntent(intentId, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    await repo.setOrganizationPaymentMethod(
      org.id,
      payments.setupIntents.get(intentId)!.paymentMethodId!,
      null,
    );
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toEqual({
      type: "card",
      brand: "visa",
      last4: "4242",
    });
  });

  it.each(allMaliciousStrings)(
    "绑定 / 读掩码的 orgId 形状不合法（$label）：一律先 403，不碰网关（AC3）",
    async ({ value }) => {
      const { marketplace, payments, organizations } = setup();
      const a = commandsFor(USERS.requester, marketplace, organizations);
      await expectForbidden(`发起绑定 orgId ${value}`, () =>
        a.startOrganizationPaymentMethodSetup(value),
      );
      await expectForbidden(`读掩码 orgId ${value}`, () =>
        a.getOrganizationPaymentMethodSummary(value),
      );
      expect(payments.customers.size).toBe(0);
      expect(payments.setupIntents.size).toBe(0);
    },
  );

  it("确认绑定 / 解绑命令（#1243，ADR 0010）：worker / operator 即使是 org 的管理员也 403；Member、非成员、不存在的 org 403，网关零调用；管理员走通确认与解绑", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await organizations.register(USERS.requester, {
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });

    // 管理员先发起一个 SetupIntent（本 org 有了 Customer）：被拒的调用
    // 带的是真实存在的 intent id，权限检查若晚于 getSetupIntent，下面
    // 的 spy 能看出来。spy 在所有被拒调用之前建。
    const started = await a.startOrganizationPaymentMethodSetup(org.id);
    const intentId = [...payments.setupIntents.keys()][0];
    const getSetupIntent = vi.spyOn(payments, "getSetupIntent");
    const detach = vi.spyOn(payments, "detachPaymentMethod");

    // worker 直接造成 org 的管理员：403 只能来自角色检查（同 #1242）。
    const workerUser = await repo.createUser({
      id: "worker-9",
      phone: "+64210000099",
      role: "worker",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: workerUser.id,
      role: "admin",
    });
    const w = commandsFor(workerUser, marketplace, organizations);
    await expectForbidden("worker 管理员确认绑定", () =>
      w.confirmOrganizationPaymentMethodSetup(org.id, intentId),
    );
    await expectForbidden("worker 管理员解绑", () =>
      w.removeOrganizationPaymentMethod(org.id),
    );

    // Member（非管理员）与 非成员 requester 被 core 的 requireAdmin 拒（403）。
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: userB.id,
      role: "member",
    });
    const b = commandsFor(userB, marketplace, organizations);
    await expectForbidden("Member 确认绑定", () =>
      b.confirmOrganizationPaymentMethodSetup(org.id, intentId),
    );
    await expectForbidden("Member 解绑", () =>
      b.removeOrganizationPaymentMethod(org.id),
    );
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, organizations);
    await expectForbidden("非成员确认绑定", () =>
      c.confirmOrganizationPaymentMethodSetup(org.id, intentId),
    );
    await expectForbidden("非成员解绑", () =>
      c.removeOrganizationPaymentMethod(org.id),
    );

    // 形状合法但不存在的 org：与「不是管理员」同为 403。
    await expectForbidden("不存在的 org 确认绑定", () =>
      a.confirmOrganizationPaymentMethodSetup(
        "00000000-0000-0000-0000-000000000000",
        intentId,
      ),
    );
    await expectForbidden("不存在的 org 解绑", () =>
      a.removeOrganizationPaymentMethod(
        "00000000-0000-0000-0000-000000000000",
      ),
    );

    // 被拒的调用网关零调用（getSetupIntent 连读都没有，解绑没 detach）。
    expect(getSetupIntent).toHaveBeenCalledTimes(0);
    expect(detach).toHaveBeenCalledTimes(0);
    getSetupIntent.mockClear();
    detach.mockClear();

    // 管理员走通：客户端完成 → 确认写入；summary 读得到掩码。
    expect(started.clientSecret).toBe(
      payments.setupIntents.get(intentId)!.clientSecret,
    );
    // 没完成绑定的 SetupIntent：确认是 400（不是 403）。
    await expectStatus("没成功的 SetupIntent 400", 400, () =>
      a.confirmOrganizationPaymentMethodSetup(org.id, intentId),
    );
    await payments.completeSetupIntent(intentId, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    // 别的 org 的 SetupIntent：确认也是 400。
    const other = await organizations.register(USERS.requester, {
      name: "Other Ltd",
      nzbn: "1234567890124",
    });
    const otherStart = await a.startOrganizationPaymentMethodSetup(other.id);
    const otherIntentId = [...payments.setupIntents.keys()].at(-1)!;
    await payments.completeSetupIntent(otherIntentId, {
      type: "card",
      last4: "4243",
    });
    await expectStatus("不存在的 SetupIntent 400（#1317）", 400, () =>
      a.confirmOrganizationPaymentMethodSetup(
        org.id,
        "seti_1317_no_such_intent",
      ),
    );

    await expectStatus("别人的 SetupIntent 400", 400, () =>
      a.confirmOrganizationPaymentMethodSetup(org.id, otherIntentId),
    );
    expect(otherStart.clientSecret).toBe(
      payments.setupIntents.get(otherIntentId)!.clientSecret,
    );

    // 本 org 的 SetupIntent：确认成功，解绑后 summary 回到 null。
    await a.confirmOrganizationPaymentMethodSetup(org.id, intentId);
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toEqual({
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    await a.removeOrganizationPaymentMethod(org.id);
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(
      payments.setupIntents.get(intentId)!.paymentMethodId!,
    );
  });

  it.each(allMaliciousStrings)(
    "确认绑定的 setupIntentId 形状不合法（$label）：一律先 403，不碰网关（AC）",
    async ({ value }) => {
      const { marketplace, payments, organizations } = setup();
      const a = commandsFor(USERS.requester, marketplace, organizations);
      const org = await a.registerOrganization({
        name: "Acme Ltd",
        nzbn: "1234567890123",
      });
      const getSetupIntent = vi.spyOn(payments, "getSetupIntent");
      await expectForbidden(`确认绑定 setupIntentId ${value}`, () =>
        a.confirmOrganizationPaymentMethodSetup(org.id, value),
      );
      expect(getSetupIntent).not.toHaveBeenCalled();
      expect(payments.setupIntents.size).toBe(0);
    },
  );

  // #1317：格式合法、但网关上没有的 SetupIntent id。命令层的形状校验
  // 放得过它，400 只能来自 core 把端口的 SetupIntentNotFoundError 转成
  // PaymentMethodSetupRejectedError；网关自己的故障照旧原样冒出。
  it("确认绑定传不存在的 SetupIntent（#1317）：400、库不变、不 detach；网关出别的错时同一个错误原样冒出，不报成 400", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await organizations.register(USERS.requester, {
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    // 本 org 先有一个 Customer 和一条没完成的 SetupIntent；下面的 id 与
    // 它形状相同，只是网关上没有（形状不对的在上一组用例里是 403）。
    await a.startOrganizationPaymentMethodSetup(org.id);
    const missingId = "seti_1317_no_such_intent";
    expect(payments.setupIntents.has(missingId)).toBe(false);
    const getSetupIntent = vi.spyOn(payments, "getSetupIntent");
    const detach = vi.spyOn(payments, "detachPaymentMethod");
    const attach = vi.spyOn(repo, "setOrganizationPaymentMethod");
    const before = await repo.getOrganization(org.id);

    await expectStatus("不存在的 SetupIntent 400", 400, () =>
      a.confirmOrganizationPaymentMethodSetup(org.id, missingId),
    );

    // 只问了网关这一次；Organization 行没变，仍是未绑定，不 detach。
    expect(getSetupIntent).toHaveBeenCalledTimes(1);
    expect(getSetupIntent).toHaveBeenCalledWith(missingId);
    expect(await repo.getOrganization(org.id)).toEqual(before);
    expect(attach).toHaveBeenCalledTimes(0);
    expect(detach).toHaveBeenCalledTimes(0);
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toBeNull();

    // 网关故障（不是「不存在」）：同一个错误原样冒出——不是 400 的
    // data 响应，调用方按失败处理。
    const gatewayError = new Error("stripe unreachable");
    getSetupIntent.mockRejectedValueOnce(gatewayError);
    const error: unknown = await a
      .confirmOrganizationPaymentMethodSetup(org.id, missingId)
      .catch((caught: unknown) => caught);

    expect(error).toBe(gatewayError);
    expect(error).not.toBeInstanceOf(PaymentMethodSetupRejectedError);
    expect(await repo.getOrganization(org.id)).toEqual(before);
    expect(attach).toHaveBeenCalledTimes(0);
    expect(detach).toHaveBeenCalledTimes(0);
  });

  // #1318：两个管理员同时替换付款方式，后到的一方带旧值作条件的写库
  // 不成功。命令层把它报成 400（PaymentMethodSetupRejectedError 的既有
  // 映射），不是 500；库保持在并发方写入的值，只收回本次的新付款方式。
  it("确认绑定撞上并发替换（#1318）：400，库是并发方写入的付款方式，在用的不被解绑，只 detach 本次的新付款方式；响应不带 pm_ / cus_", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await organizations.register(USERS.requester, {
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    /** 发起并完成一条 SetupIntent，返回 id 与挂上的付款方式 id。 */
    const completedSetup = async (last4: string) => {
      await a.startOrganizationPaymentMethodSetup(org.id);
      const intentId = [...payments.setupIntents.keys()].at(-1)!;
      await payments.completeSetupIntent(intentId, {
        type: "card",
        brand: "visa",
        last4,
      });
      return {
        intentId,
        paymentMethodId: payments.setupIntents.get(intentId)!.paymentMethodId!,
      };
    };
    const first = await completedSetup("4242");
    await a.confirmOrganizationPaymentMethodSetup(org.id, first.intentId);
    const stale = await repo.getOrganization(org.id);
    const other = await completedSetup("0002");
    const mine = await completedSetup("0003");
    expect(other.paymentMethodId).not.toBe(first.paymentMethodId);
    expect(mine.paymentMethodId).not.toBe(other.paymentMethodId);
    // 并发方带着同一个旧值先写了库；本次命令读到的仍是写之前的快照。
    vi.spyOn(repo, "getOrganization").mockImplementationOnce(async () => {
      await repo.setOrganizationPaymentMethod(
        org.id,
        other.paymentMethodId,
        first.paymentMethodId,
      );
      return stale;
    });
    const detach = vi.spyOn(payments, "detachPaymentMethod");

    const rejected: unknown = await a
      .confirmOrganizationPaymentMethodSetup(org.id, mine.intentId)
      .catch((caught: unknown) => caught);

    // 400（不是 500）：响应里不带付款方式 / Customer id。
    const status = (rejected as { init?: ResponseInit }).init?.status;
    expect(status).toBe(400);
    const serialized = JSON.stringify(rejected);
    expect(serialized).toContain("400");
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");
    // 库里是并发方写入的值，它仍挂在 Customer 上、没被解绑。
    const customerId = await repo.getOrganizationStripeCustomerId(org.id);
    expect((await repo.getOrganization(org.id))?.paymentMethod).toEqual({
      customerId,
      paymentMethodId: other.paymentMethodId,
    });
    expect(
      await payments.getPaymentMethodCustomerId(other.paymentMethodId),
    ).toBe(customerId);
    // 只收回本次的新付款方式：detach 恰好 1 次，参数是它。
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(mine.paymentMethodId);
    expect(
      await payments.getPaymentMethodCustomerId(mine.paymentMethodId),
    ).toBeUndefined();
    // 用户刷新后看到的是并发方绑定的那张卡。
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toEqual({
      type: "card",
      brand: "visa",
      last4: "0002",
    });
  });

  // #1389：解绑付款方式撞上并发替换，写库条件不满足。命令层把它报成
  // 409（提示刷新后重试），不再静默成功；网关零 detach，库保持在并发
  // 方写入的值。
  it("解绑撞上并发替换（#1389）：409，库是并发方写入的付款方式，不 detach；响应体为空、不带 pm_ / cus_", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const completedSetup = async (last4: string) => {
      await a.startOrganizationPaymentMethodSetup(org.id);
      const intentId = [...payments.setupIntents.keys()].at(-1)!;
      await payments.completeSetupIntent(intentId, {
        type: "card",
        brand: "visa",
        last4,
      });
      return {
        intentId,
        paymentMethodId: payments.setupIntents.get(intentId)!.paymentMethodId!,
      };
    };
    const first = await completedSetup("4242");
    await a.confirmOrganizationPaymentMethodSetup(org.id, first.intentId);
    const stale = await repo.getOrganization(org.id);
    const other = await completedSetup("0002");
    expect(other.paymentMethodId).not.toBe(first.paymentMethodId);
    // 并发方带着同一个旧值先写了库；解绑命令读到的仍是写之前的快照。
    vi.spyOn(repo, "getOrganization").mockImplementationOnce(async () => {
      await repo.setOrganizationPaymentMethod(
        org.id,
        other.paymentMethodId,
        first.paymentMethodId,
      );
      return stale;
    });
    const detach = vi.spyOn(payments, "detachPaymentMethod");

    const conflict: unknown = await a
      .removeOrganizationPaymentMethod(org.id)
      .catch((caught: unknown) => caught);

    // 409（不是静默成功，也不是 500）：响应体为空，不带 pm / Customer id。
    const status = (conflict as { init?: ResponseInit }).init?.status;
    expect(status).toBe(409);
    expect((conflict as { data?: unknown }).data).toBeNull();
    const serialized = JSON.stringify(conflict);
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("cus_");
    // 库里是并发方写入的值，它仍挂在 Customer 上；解绑方零 detach。
    const customerId = await repo.getOrganizationStripeCustomerId(org.id);
    expect((await repo.getOrganization(org.id))?.paymentMethod).toEqual({
      customerId,
      paymentMethodId: other.paymentMethodId,
    });
    expect(
      await payments.getPaymentMethodCustomerId(other.paymentMethodId),
    ).toBe(customerId);
    expect(detach).toHaveBeenCalledTimes(0);
    // 用户刷新后看到的是并发方绑定的那张卡。
    expect(await a.getOrganizationPaymentMethodSummary(org.id)).toEqual({
      type: "card",
      brand: "visa",
      last4: "0002",
    });
  });

  it("命令层的 id 校验：NUL 和非字符串各一条走完整路径，一律 403、不落库、不扣款（AC3）", async () => {
    const { repo, marketplace, payments, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const org = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    const rejectInput = {
      reason: { text: "Not clean.", lang: "en" },
      photos: ["rejection-photo-bytes"],
    };

    // onBehalfOf / orgId / userId：非字符串或含 NUL 都按「不存在」处理。
    await expectForbidden("onBehalfOf 含 NUL 发布", () =>
      a.publishJob({ ...publishInput(), onBehalfOf: "a\u0000b" }),
    );
    await expectForbidden("onBehalfOf 非字符串（数字）发布", () =>
      a.publishJob({
        ...publishInput(),
        onBehalfOf: 42,
      } as unknown as PublishJobCommand),
    );
    await expectForbidden("onBehalfOf 含 NUL 验收", () =>
      a.accept("assignment-1", { onBehalfOf: "a\u0000b" }),
    );
    await expectForbidden("onBehalfOf 非字符串（对象）打回", () =>
      a.reject("assignment-1", rejectInput, {
        onBehalfOf: {} as unknown as string,
      }),
    );
    // #740：标记命令的 onBehalfOf 走同一形状校验（403 在 core 之前，
    // 目标 Worker 是否存在根本不查）。
    await expectForbidden("onBehalfOf 含 NUL 标记 Worker", () =>
      a.markWorker("worker-1", "block", { onBehalfOf: "a\u0000b" }),
    );
    await expectForbidden("onBehalfOf 非字符串（数字）列标记", () =>
      a.listWorkerMarks({ onBehalfOf: 42 as unknown as string }),
    );
    await expectForbidden("orgId 含 NUL 加成员", () =>
      a.addOrganizationMember("a\u0000b", "+64210000001"),
    );
    await expectForbidden("orgId 非字符串（null）加成员", () =>
      a.addOrganizationMember(null as unknown as string, "+64210000001"),
    );
    await expectForbidden("userId 含 NUL 移成员", () =>
      a.removeOrganizationMember(org.id, "a\u0000b"),
    );
    await expectForbidden("userId 非字符串（数组）移成员", () =>
      a.removeOrganizationMember(org.id, ["requester-1"] as unknown as string),
    );
    await expectForbidden("orgId 含 NUL 设付款上限", () =>
      a.setOrganizationMemberPaymentLimit("a\u0000b", "requester-1", "50000"),
    );
    await expectForbidden("userId 非字符串（数组）设付款上限", () =>
      a.setOrganizationMemberPaymentLimit(
        org.id,
        ["requester-1"] as unknown as string,
        "50000",
      ),
    );
    await expectForbidden("orgId 含 NUL 撤销付款上限", () =>
      a.revokeOrganizationMemberPaymentLimit("a\u0000b", "requester-1"),
    );
    await expectForbidden("userId 含 NUL 撤销付款上限", () =>
      a.revokeOrganizationMemberPaymentLimit(org.id, "requester-\u00001"),
    );
    // 被挡下的调用没有副作用：没发布 Job、没扣款。
    expect(await repo.listJobs()).toHaveLength(0);
  });

  it("Organization 的 Job 列表：两个 Member 各以组织名义发一单、各再发一单个人 Job，任一 Member 和管理员都恰好列出那两单组织 Job（AC1）", async () => {
    const { a, b, org } = await orgWithMemberB();
    const byA = await a.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const byB = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    // 同两个人以个人名义各发一单：requesterId 是本人，不属于组织。
    await a.publishJob(publishInput());
    await b.publishJob(publishInput());

    // 列表对全体 Member 可见（管理员也是 Member，#9 的决定）；长度 +
    // arrayContaining 恰好锁定两单组织 Job，顺序不固定也没关系。
    for (const [label, who] of [
      ["管理员 A", a],
      ["Member B", b],
    ] as const) {
      const { rows, total } = await who.listOrganizationJobs(org.id);
      expect(rows, label).toHaveLength(2);
      // #3616 拆 2：默认第 1 页、每页 50 条，total 与行数一致。
      expect(total, label).toBe(2);
      expect(
        rows.map((row) => row.id),
        label,
      ).toEqual(expect.arrayContaining([byA.id, byB.id]));
    }
  });

  it("非 Member、被移除的 Member、未接 Organizations 的两参调用、非法 orgId 列组织的 Job 一律 403（AC1）", async () => {
    const { repo, marketplace, organizations, a, b, userB, org } =
      await orgWithMemberB();
    await b.publishJob({ ...publishInput(), onBehalfOf: org.id });

    // 从没入组织的第三个 requester。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, organizations);
    await expectForbidden("非 Member 列组织的 Job 列表", () =>
      c.listOrganizationJobs(org.id),
    );

    // 被移除的 Member：成员关系每次实时查库，立即被拒（ADR 0007）。
    await a.removeOrganizationMember(org.id, userB.id);
    await expectForbidden("被移除的 Member 列组织的 Job 列表", () =>
      b.listOrganizationJobs(org.id),
    );

    // 未接 Organizations 的两参 commandsFor（#9 的决定，现有路由都这样调）。
    const plain = commandsFor(USERS.requester, marketplace);
    await expectForbidden("两参调用列组织的 Job 列表", () =>
      plain.listOrganizationJobs(org.id),
    );

    // 非法 orgId（含 NUL）：形状不合法按不存在处理，不进仓库。
    await expectForbidden("非法 orgId 列组织的 Job 列表", () =>
      a.listOrganizationJobs("a\u0000b"),
    );
  });

  it("以 Organization 名义发起和确认 Claim（#356）：requesterId 是 orgId；被移除的 Member、非 Member 一律 403 且不落库；不带 onBehalfOf 确认走 Core 抛错", async () => {
    const { repo, marketplace, warrantyClaims, a, b, userB, org } =
      await orgWithMemberB();
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    await a.accept(assignment.id, { onBehalfOf: org.id });

    // Member B 以组织名义发起：Claim 存的 requesterId 是 orgId（ADR 0007）。
    const raised = await b.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
      { onBehalfOf: org.id },
    );
    expect(raised.requesterId).toBe(org.id);
    expect(raised.workerId).toBe("worker-1");
    expect(raised.status).toBe("open");

    await worker.acceptWarrantyClaim(raised.id);
    await worker.submitWarrantyRepair(raised.id, { photos: [PNG_BYTES] });
    // 别的 Member（管理员 A，不是发起者）以组织名义确认：成员关系实时查。
    const closed = await a.confirmWarrantyRepair(raised.id, {
      onBehalfOf: org.id,
    });
    expect(closed.status).toBe("closed");

    // 第二单：B 被移除后再以组织名义发起 → 403。
    const job2 = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment2 = await submitEvidence(marketplace, job2.id);
    await a.accept(assignment2.id, { onBehalfOf: org.id });
    await a.removeOrganizationMember(org.id, userB.id);
    await expectForbidden("被移除的 B 以 org 名义发起 Claim", () =>
      b.raiseWarrantyClaim(assignment2.id, CLAIM_DESCRIPTION, {
        onBehalfOf: org.id,
      }),
    );

    // 不是 Member 的 requester 带 onBehalfOf → 403。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, undefined, warrantyClaims);
    await expectForbidden("非 Member 以 org 名义发起 Claim", () =>
      c.raiseWarrantyClaim(assignment2.id, CLAIM_DESCRIPTION, {
        onBehalfOf: org.id,
      }),
    );
    // 被拒的调用没有留 Claim：组织单还能由 A 再发起。
    const raised2 = await a.raiseWarrantyClaim(
      assignment2.id,
      CLAIM_DESCRIPTION,
      { onBehalfOf: org.id },
    );

    // 组织单的 Claim 存的 requesterId 是 orgId：A 不带 onBehalfOf 确认时
    // 拿本人 id 去 core 比较，走 WarrantyClaimAccessError（不是 403），
    // 这是预期行为（Watch out）。
    await worker.acceptWarrantyClaim(raised2.id);
    await worker.submitWarrantyRepair(raised2.id, { photos: [PNG_BYTES] });
    await expect(a.confirmWarrantyRepair(raised2.id)).rejects.toThrow(
      /not available for this user/,
    );
    await expect(
      a.confirmWarrantyRepair(raised2.id, { onBehalfOf: org.id }),
    ).resolves.toMatchObject({ status: "closed" });
  });

  it("以 Organization 名义发起质保期 Dispute（#1334）：raisedBy 是 orgId、成员关系实时查；发起后 Claim 状态与账本分录数不变（验收标准 1）", async () => {
    const {
      repo,
      marketplace,
      warrantyClaims,
      warrantyStore,
      a,
      b,
      userB,
      org,
    } = await orgWithMemberB();
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      warrantyClaims,
    );
    const job = await b.publishJob({ ...publishInput(), onBehalfOf: org.id });
    const assignment = await submitEvidence(marketplace, job.id);
    await a.accept(assignment.id, { onBehalfOf: org.id });
    const raised = await b.raiseWarrantyClaim(
      assignment.id,
      CLAIM_DESCRIPTION,
      { onBehalfOf: org.id },
    );
    await worker.refuseWarrantyClaim(raised.id);
    const claimBefore = await warrantyStore.get(raised.id);
    const assignmentBefore = await marketplace.getAssignment(assignment.id);
    const ledgerBefore = await repo.listLedgerEntries();
    expect(claimBefore?.status).toBe("refused");

    // Member B 以组织名义发起：Dispute 存的 raisedBy 是 orgId（ADR 0007，
    // 同 raiseWarrantyClaim 的 requesterId）
    const dispute = await b.raiseWarrantyDispute(
      raised.id,
      {
        statement: { text: "Refused but still leaking.", lang: "en" },
        photos: [],
      },
      { onBehalfOf: org.id },
    );

    expect(dispute.claimId).toBe(raised.id);
    expect(dispute.raisedBy).toBe(org.id);
    expect(await warrantyStore.getDisputeByClaim(raised.id)).toEqual(dispute);
    // 发起不动任何现有状态
    expect(await warrantyStore.get(raised.id)).toEqual(claimBefore);
    expect(await marketplace.getAssignment(assignment.id)).toEqual(
      assignmentBefore,
    );
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);

    // 不带 onBehalfOf：个人身份不是 Claim 的 Requester（存的是 orgId），
    // 走 core 的 AccessError（不是 403，同组织单 Claim 的 Watch out）
    await expect(
      b.raiseWarrantyDispute(raised.id, {
        statement: { text: "Personal try.", lang: "en" },
        photos: [],
      }),
    ).rejects.toThrow(WarrantyClaimAccessError);

    // 被移除的 Member 再以组织名义发起 → 403，成员关系实时查（ADR 0007）；
    // 被拒的调用不碰已有的 Dispute（每个 Claim 至多一次，B 发起的那条还在）
    await a.removeOrganizationMember(org.id, userB.id);
    await expectForbidden("被移除的 B 以 org 名义发起 Dispute", () =>
      b.raiseWarrantyDispute(
        raised.id,
        {
          statement: { text: "Removed member try.", lang: "en" },
          photos: [],
        },
        { onBehalfOf: org.id },
      ),
    );
    expect(await warrantyStore.getDisputeByClaim(raised.id)).toEqual(dispute);
  });

  it("getJobContact 的电话（#508 AC3）：组织单取 publishedBy 用户，个人单取 requester 本人", async () => {
    const { repo, marketplace, organizations, disputes, b, org } =
      await orgWithMemberB();
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    // #576：getJobContact 必须传 disputes（Worker 侧不接 organizations）。
    const worker = commandsFor(
      USERS.worker,
      marketplace,
      undefined,
      undefined,
      disputes,
    );

    // Organization 名义：requesterId 是 orgId（不是用户，取它的电话会
    // 拿到 undefined），电话必须来自 publishedBy（B，+64210000011）。
    const orgJob = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    await worker.grab(orgJob.id);
    await expect(worker.getJobContact(orgJob.id)).resolves.toMatchObject({
      street: "2/15 Queen St",
      postcode: "1062",
      phone: "+64210000011",
    });

    // 个人名义（另一个 requester，电话不同才能证明取值路径）：
    // 时间窗口错开——同一 Worker 手里的单不能重叠（#479）。
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const personal = await a.publishJob({
      ...publishInput(),
      address: ADDRESS,
      timeWindow: {
        start: new Date("2026-12-10T08:00:00.000Z"),
        end: new Date("2026-12-10T12:00:00.000Z"),
      },
    });
    await worker.grab(personal.id);
    await expect(worker.getJobContact(personal.id)).resolves.toMatchObject({
      street: "2/15 Queen St",
      postcode: "1062",
      phone: "+64210000001",
    });
  });

  it("Member 以 Organization 名义标 Block：该 Organization 名下发布的 Job 对被标 Worker 按不存在处理（列表空、getJob undefined、grab 404 且 Job 仍 open），另一个 Worker 不受影响（AC1）", async () => {
    const { repo, marketplace, a, b, org } = await orgWithMemberB();
    for (const [id, phone] of [
      ["worker-1", "+64210000002"],
      ["worker-2", "+64210000003"],
    ] as const) {
      await repo.createUser({ id, phone, role: "worker" });
      // 可见性要资料（#387）；两个 Worker 都用同一份基准资料。
      await saveWorkerProfileFixture(repo, id);
    }
    const worker1 = commandsAs(marketplace, "worker", "worker-1");
    const worker2 = commandsAs(marketplace, "worker", "worker-2");

    // 管理员 A 以组织名义标 Block：落库的 owner 是 orgId（不是 A 本人），
    // 标记人记 A（#3708）。
    await a.markWorker("worker-1", "block", { onBehalfOf: org.id });
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([
      {
        ownerId: org.id,
        workerId: "worker-1",
        kind: "block",
        createdAt: expect.any(Date),
        markedBy: USERS.requester.id,
      },
    ]);

    // Member B（另一个 Member）以组织名义发布：Job 的 requesterId 是
    // orgId，被 Block 的 worker-1 与「Job 不存在」同口径（ADR 0009），
    // grab 在 marketplace 之前被拒、Job 仍 open、没有 Assignment。
    const job = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    await expect(worker1.listOpenJobs()).resolves.toEqual([]);
    await expect(worker1.getJob(job.id)).resolves.toBeUndefined();
    await expectStatus("被 Block 的 Worker grab", 404, () =>
      worker1.grab(job.id),
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);

    // Block 只作用于被标的人：worker-2 照常看得到、能 Grab。
    await expect(worker2.listOpenJobs()).resolves.toMatchObject([
      { id: job.id },
    ]);
    expect((await worker2.grab(job.id)).status).toBe("grabbed");
  });

  it("markWorker / unmarkWorker 接受 onBehalfOf：标记人记操作者（#3708）；普通 Member 只能改、撤自己做的企业标记（含 marked_by 为 NULL 的旧行一律 403），Org Admin 可改、撤任何一条；读不限；非 Member、被移除的 Member、两参门面一律 403 且不写库（AC2）", async () => {
    const {
      repo,
      marketplace,
      organizations,
      warrantyClaims,
      a,
      b,
      userB,
      org,
    } = await orgWithMemberB();
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });

    // 管理员 A 以组织名义标 Favorite：owner 是 orgId，标记人记 A；
    // B（普通 Member）读得到（读不限），但覆盖、撤销 A 的标记被拒。
    await a.markWorker("worker-1", "favorite", { onBehalfOf: org.id });
    const aMark = {
      ownerId: org.id,
      workerId: "worker-1",
      kind: "favorite",
      createdAt: expect.any(Date),
      markedBy: USERS.requester.id,
    };
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([aMark]);
    await expect(
      b.listWorkerMarks({ onBehalfOf: org.id }),
    ).resolves.toMatchObject([
      { ownerId: org.id, workerId: "worker-1", kind: "favorite" },
    ]);
    await expectForbidden("Member 覆盖别人的企业标记", () =>
      b.markWorker("worker-1", "block", { onBehalfOf: org.id }),
    );
    await expectForbidden("Member 撤销别人的企业标记", () =>
      b.unmarkWorker("worker-1", { onBehalfOf: org.id }),
    );
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([aMark]);

    // marked_by 为 NULL 的旧行（#3707 之前写入的）同样按「不是本人
    // 做的」处理：三参覆盖写直接造一条 NULL 行。
    await repo.setRequesterMark(org.id, "worker-2", "block");
    await expectForbidden("Member 覆盖 NULL 旧行", () =>
      b.markWorker("worker-2", "favorite", { onBehalfOf: org.id }),
    );
    await expectForbidden("Member 撤销 NULL 旧行", () =>
      b.unmarkWorker("worker-2", { onBehalfOf: org.id }),
    );
    // Org Admin 可以覆盖、撤销任何一条企业标记（含 NULL 旧行）。
    await a.markWorker("worker-2", "favorite", { onBehalfOf: org.id });
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([
      aMark,
      {
        ownerId: org.id,
        workerId: "worker-2",
        kind: "favorite",
        createdAt: expect.any(Date),
        markedBy: USERS.requester.id,
      },
    ]);
    await a.unmarkWorker("worker-2", { onBehalfOf: org.id });

    // 普通 Member 能新建企业标记，改、撤自己的不受限：标记人记 B。
    await b.markWorker("worker-2", "block", { onBehalfOf: org.id });
    await b.markWorker("worker-2", "favorite", { onBehalfOf: org.id });
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual([
      aMark,
      {
        ownerId: org.id,
        workerId: "worker-2",
        kind: "favorite",
        createdAt: expect.any(Date),
        markedBy: userB.id,
      },
    ]);
    await b.unmarkWorker("worker-2", { onBehalfOf: org.id });
    expect((await repo.listRequesterMarks(org.id)).length).toBe(1);

    // 不带 opts 时 owner 仍是会话用户：个人标记与组织标记分开存
    //（合并是被否掉的选项 C），互不作用也互不可见；个人名义不记
    // 标记人（marked_by 保持 NULL，行为不变）。
    await a.markWorker("worker-1", "favorite");
    await b.markWorker("worker-1", "block");
    await expect(a.listWorkerMarks()).resolves.toMatchObject([
      { ownerId: "requester-1", kind: "favorite" },
    ]);
    await expect(b.listWorkerMarks()).resolves.toMatchObject([
      { ownerId: "requester-2", kind: "block" },
    ]);
    await expect(repo.listRequesterMarks("requester-1")).resolves.toMatchObject([
      { workerId: "worker-1", kind: "favorite", markedBy: null },
    ]);
    await expect(repo.listRequesterMarks("requester-2")).resolves.toMatchObject([
      { workerId: "worker-1", kind: "block", markedBy: null },
    ]);
    expect((await repo.listRequesterMarks(org.id)).length).toBe(1);

    // 403 基线：A 再以组织名义标一条，后面的拒绝都不能动它。
    await a.markWorker("worker-1", "block", { onBehalfOf: org.id });
    const baseline = await repo.listRequesterMarks(org.id);

    // 校验顺序：kind 白名单（400）在成员关系（403）之前；403 在 core
    // 的 Worker 校验（404）之前——「非 Member + 不存在的 Worker」是 403。
    const userC = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const c = commandsFor(userC, marketplace, organizations, warrantyClaims);
    await expectStatus("非 Member + 非法 kind", 400, () =>
      c.markWorker("worker-1", "bogus", { onBehalfOf: org.id }),
    );
    await expectForbidden("非 Member + 不存在的 Worker", () =>
      c.markWorker("worker-x", "favorite", { onBehalfOf: org.id }),
    );

    // 非 Member（接了 Organizations 的三参门面）三个命令都 403。
    await expectForbidden("非 Member markWorker", () =>
      c.markWorker("worker-1", "favorite", { onBehalfOf: org.id }),
    );
    await expectForbidden("非 Member unmarkWorker", () =>
      c.unmarkWorker("worker-1", { onBehalfOf: org.id }),
    );
    await expectForbidden("非 Member listWorkerMarks", () =>
      c.listWorkerMarks({ onBehalfOf: org.id }),
    );

    // 未接 Organizations 的两参 commandsFor（#9 的决定）：一律 403。
    const plain = commandsFor(userC, marketplace);
    await expectForbidden("两参门面 markWorker", () =>
      plain.markWorker("worker-1", "favorite", { onBehalfOf: org.id }),
    );
    await expectForbidden("两参门面 listWorkerMarks", () =>
      plain.listWorkerMarks({ onBehalfOf: org.id }),
    );
    await expectForbidden("两参门面 unmarkWorker", () =>
      plain.unmarkWorker("worker-1", { onBehalfOf: org.id }),
    );

    // 被移除的 Member：成员关系实时查库，立即被拒（ADR 0007）。
    await a.removeOrganizationMember(org.id, userB.id);
    await expectForbidden("被移除的 Member markWorker", () =>
      b.markWorker("worker-1", "favorite", { onBehalfOf: org.id }),
    );
    await expectForbidden("被移除的 Member unmarkWorker", () =>
      b.unmarkWorker("worker-1", { onBehalfOf: org.id }),
    );
    await expectForbidden("被移除的 Member listWorkerMarks", () =>
      b.listWorkerMarks({ onBehalfOf: org.id }),
    );

    // 拒绝一律不写库：组织的标记保持基线。
    await expect(repo.listRequesterMarks(org.id)).resolves.toEqual(baseline);
  });

  it("Organization 名义的 Favorite 参与该 Organization 发布 Job 的 Favorite 专属期：标过 Favorite 的有专属期，没标的没有（AC3）", async () => {
    const { repo, marketplace, a, b, org } = await orgWithMemberB();
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    // Favorite 候选要「这张 Job 对 TA 可见」（#741 的口径）：资料常驻
    // Ōtāhuhu、半径 50，Job 带 ADDRESS；时刻锚定写法同 #741 的用例。
    await saveWorkerProfileFixture(repo, "worker-1");

    // 对照组：组织没有 Favorite 标记，B 以组织名义发布的 Job 没有
    // 专属期（favoriteUntil 等于发布时刻 NOW）。
    const control = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    await expect(repo.getJobOpenPhase(control.id)).resolves.toMatchObject({
      favoriteUntil: new Date(NOW.getTime()),
    });

    // A 以组织名义标 Favorite（owner 是 orgId）后 B 再发布：这次有
    // 专属期——按默认配置顺延 favoriteMinutes（favorite 30 分钟）。
    await a.markWorker("worker-1", "favorite", { onBehalfOf: org.id });
    const job = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    await expect(repo.getJobOpenPhase(job.id)).resolves.toMatchObject({
      favoriteUntil: new Date(
        NOW.getTime() + DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes * 60_000,
      ),
    });
  });

  it("以 Organization 名义标的 Favorite 在专属期内能 Grab、非 Favorite 拿到 404（#1050）", async () => {
    const { repo, marketplace, a, b, org } = await orgWithMemberB();
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await saveWorkerProfileFixture(repo, "worker-1");
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    await saveWorkerProfileFixture(repo, "worker-2");
    // A 以组织名义标 Favorite（owner 是 orgId，ADR 0007）。
    await a.markWorker("worker-1", "favorite", { onBehalfOf: org.id });
    // 两张同配置的组织 Job：各验一边，互不挤占（写法照 #1049 的用例）。
    const favoriteJob = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    const otherJob = await b.publishJob({
      ...publishInput(),
      address: ADDRESS,
      onBehalfOf: org.id,
    });
    // 先锁前提：两张单都正处组织专属期内（favoriteUntil 在未来）。
    for (const saved of [favoriteJob, otherJob]) {
      const phase = await repo.getJobOpenPhase(saved.id);
      expect(phase?.favoriteUntil.getTime()).toBeGreaterThan(NOW.getTime());
    }

    // 该 Organization 的 Favorite：专属期内直接 Grab 成功。
    const favorite = commandsAs(marketplace, "worker", "worker-1");
    await expect(favorite.grab(favoriteJob.id)).resolves.toMatchObject({
      status: "grabbed",
    });
    expect((await repo.getJob(favoriteJob.id))?.status).toBe("grabbed");

    // 非 Favorite 的 worker-2：专属期内 hidden，按不存在处理（ADR 0009
    // 不透露没轮到），Job 保持 open、没有新 Assignment。
    const other = commandsAs(marketplace, "worker", "worker-2");
    await expectStatus("Organization 专属期内的非 Favorite grab", 404, () =>
      other.grab(otherJob.id),
    );
    expect((await repo.getJob(otherJob.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter(
        (item) => item.jobId === otherJob.id,
      ),
    ).toEqual([]);
  });
});

describe("grantAdditionalBonus 只有财务能调（#1018，ADR 0006）", () => {
  /** grantAdditionalBonus 进 core 前查库核对目标角色，先造好账号。 */
  async function createWorker(repo: InMemoryRepository, id: string) {
    await repo.createUser({ id, phone: `+642199${id}`, role: "worker" });
  }

  it("财务发放成功：operatorId 是会话用户 id，账本多一条 BONUS → PAYABLE:<workerId>", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1");
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

    const bonus = await financeOperator.grantAdditionalBonus(
      "worker-1",
      "10.00",
      "加班",
      "bonus-key-success-1",
    );

    // 命令层不接 operatorId 参数：操作者记录为会话用户
    expect(bonus.operatorId).toBe(USERS.operator.id);
    const entries = await repo.listLedgerEntries();
    expect(entries.at(-1)).toMatchObject({
      from: "BONUS",
      to: "PAYABLE:worker-1",
      amount: 1_000,
    });
  });

  it("general、未设权限与脏权限、Worker、Requester 一律 403，账本与 Bonus 记录不变", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1");
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    // 财务先成功发一笔当基准，被拒的调用不得多记任何一笔
    await financeOperator.grantAdditionalBonus("worker-1", "10.00", "加班", "bonus-key-baseline-1");
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const bonusesBefore = await repo.listAdditionalBonuses();

    for (const [label, user] of NON_FINANCE_USERS) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 发放 Additional Bonus`, () =>
        commands.grantAdditionalBonus("worker-1", "10.00", "加班", "bonus-key-forbidden-1"),
      );
    }
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(await repo.listAdditionalBonuses()).toEqual(bonusesBefore);
  });

  it("workerId 指向 Requester 映射 404、金额不合格映射 400，都不写库", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1");
    await repo.createUser({
      id: USERS.requester.id,
      phone: USERS.requester.phone,
      role: "requester",
    });
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

    await expectStatus("workerId 指向 Requester 得 404", 404, () =>
      financeOperator.grantAdditionalBonus(USERS.requester.id, "10.00", "加班", "bonus-key-404-1"),
    );
    await expectStatus("金额为 0 得 400", 400, () =>
      financeOperator.grantAdditionalBonus("worker-1", "0", "加班", "bonus-key-400-1"),
    );
    await expectStatus("原因只有空白得 400", 400, () =>
      financeOperator.grantAdditionalBonus("worker-1", "10.00", "  ", "bonus-key-400-2"),
    );
    // 404 / 400 都不写 Bonus 记录
    expect(await repo.listAdditionalBonuses()).toEqual([]);
  });

  it("同一个幂等键第二次发放得 409，Bonus 记录与账本条数都不变（#1282）", async () => {
    const { repo, marketplace } = setup();
    await createWorker(repo, "worker-1");
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    const key = "01234567-89ab-cdef-0123-456789abcdef";

    await financeOperator.grantAdditionalBonus("worker-1", "10.00", "加班", key);
    const ledgerAfterFirst = (await repo.listLedgerEntries()).length;

    await expectStatus("同一键重放得 409", 409, () =>
      financeOperator.grantAdditionalBonus("worker-1", "10.00", "加班", key),
    );

    // 不悄悄去重也不重复发放：重放的调用什么都没写
    expect(await repo.listAdditionalBonuses()).toHaveLength(1);
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerAfterFirst);
  });
});

describe("Recovery 处理命令只有财务 Operator 能调（#1025，ADR 0006 / 0012）", () => {
  /** 种子欠款：RECOVERY:<workerId> 负余额即未结（同 recovery-actions.test.ts）。 */
  function seedOutstanding(
    repo: InMemoryRepository,
    workerId: string,
    amount: number,
  ) {
    return repo.appendLedgerEntry({
      at: new Date(NOW.getTime() - 24 * 60 * 60_000),
      from: `RECOVERY:${workerId}`,
      to: "GUARANTEE",
      amount,
      memo: "Guarantee refund recovery",
    });
  }

  it("finance 放行：核销 / 收回 / 催收中都进 core，operatorId 是会话用户，处理记录与账本各多一条", async () => {
    const { clock, repo, marketplace } = setup();
    // 欠款 $150：核销 $120.50、收回 $10 之后还剩 $19.50 可查。
    await seedOutstanding(repo, "worker-1", 15_000);
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    clock.advance(5 * 60_000);

    const writeOff = await financeOperator.writeOffRecovery(
      "worker-1",
      "120.50",
      "核销",
    );
    const collected = await financeOperator.collectRecovery(
      "worker-1",
      "10.00",
      "现金收回",
    );
    const collecting = await financeOperator.markRecoveryCollecting(
      "worker-1",
      "催收中",
    );

    // 命令层不接 operatorId 参数：操作者记录为会话用户
    expect(writeOff.operatorId).toBe(USERS.operator.id);
    expect(collected.operatorId).toBe(USERS.operator.id);
    expect(collecting.operatorId).toBe(USERS.operator.id);
    expect(writeOff).toMatchObject({
      workerId: "worker-1",
      kind: "write_off",
      amount: 12_050,
      reason: "核销",
    });
    expect(collected).toMatchObject({
      kind: "collection",
      amount: 1_000,
    });
    // 催收中只是标记：金额为空、不记账
    expect(collecting).toMatchObject({ kind: "collecting", amount: null });

    const entries = await repo.listLedgerEntries();
    // 种子 1 条 + 核销 1 条 + 收回 1 条；催收中不写账本
    expect(entries).toHaveLength(ledgerBefore + 2);
    expect(entries.at(-2)).toMatchObject({
      from: "WRITEOFF",
      to: "RECOVERY:worker-1",
      amount: 12_050,
    });
    expect(entries.at(-1)).toMatchObject({
      from: "EXTERNAL_RECEIPT",
      to: "RECOVERY:worker-1",
      amount: 1_000,
    });

    const actions = await repo.listRecoveryActions();
    expect(actions).toHaveLength(3);
    expect(actions.map((a) => a.kind)).toEqual([
      "write_off",
      "collection",
      "collecting",
    ]);
    const recoveries = await financeOperator.listRecoveries();
    expect(recoveries).toEqual([
      {
        workerId: "worker-1",
        outstanding: 1_950,
        latest: collecting,
      },
    ]);
  });

  it("general、未设、null、脏权限（FINANCE / 带空格 / 未知值）与 Worker / Requester 一律 403：四个命令都不写账本、不写处理记录", async () => {
    const { repo, marketplace } = setup();
    // 欠款真实够用：去掉门禁后 writeOff 会真写库，这条测试才会变红。
    await seedOutstanding(repo, "worker-1", 15_000);
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );
    await financeOperator.writeOffRecovery("worker-1", "1.00", "基准");
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const actionsBefore = await repo.listRecoveryActions();

    for (const [label, user] of NON_FINANCE_USERS) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 查 Recovery 列表`, () =>
        commands.listRecoveries(),
      );
      await expectForbidden(`${label} 核销`, () =>
        commands.writeOffRecovery("worker-1", "10.00", "核销"),
      );
      await expectForbidden(`${label} 收回`, () =>
        commands.collectRecovery("worker-1", "10.00", "收回"),
      );
      await expectForbidden(`${label} 标催收中`, () =>
        commands.markRecoveryCollecting("worker-1", "催收中"),
      );
    }
    // 403 全部发生在进 core 之前：账本与处理记录一条都不多
    expect(await repo.listLedgerEntries()).toHaveLength(ledgerBefore);
    expect(await repo.listRecoveryActions()).toEqual(actionsBefore);
  });
});

describe("网关外退款登记命令只有财务 Operator 能调（#2134，ADR 0006 / 0018）", () => {
  const REASON = "Refunded manually in the Stripe dashboard";

  /**
   * 造「门禁去掉就能登记成功」的数据（口径同
   * refund-registration.test.ts 的 seedRegistrable）：已付款 Job +
   * 一条退给 Requester 的分录（to = REQUESTER:*、from = SECURED:*，
   * listRegistrableRefundEntries 认的形状）+ 网关上一笔已成功、退在
   * 该 Job 首次付款上的外退款。分录金额与 Job 价格一致（全额退款）。
   */
  async function seedRegistrable(
    repo: InMemoryRepository,
    marketplace: Marketplace,
    payments: FakePaymentGateway,
  ) {
    const requester = commandsFor(USERS.requester, marketplace);
    const job = await requester.publishJob(publishInput());
    const intent = payments.paymentIntents.find(
      (item) => item.jobId === job.id,
    );
    if (intent === undefined) {
      throw new Error(`payment intent for job ${job.id} not found`);
    }
    await payments.succeed(intent.id);
    const entry = await repo.appendLedgerEntry({
      at: NOW,
      from: `SECURED:${job.id}`,
      to: `REQUESTER:${USERS.requester.id}`,
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    const refundId = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intent.id,
      amount: 10_000,
      status: "succeeded",
    });
    return { job, entry, refundId };
  }

  it("finance 放行：待登记分录能查到，登记成功写库，operatorId 是会话用户、多传的参数进不去", async () => {
    const { repo, marketplace, payments } = setup();
    const { job, entry, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    // 财务用户用独立 id：断言 operatorId 等于它，证明取自会话用户
    // （#2144 代理验收补充）
    const financeUser = {
      ...USERS.operator,
      id: "op-finance-2144",
      operatorPermission: "finance" as const,
    };
    const financeOperator = commandsFor(financeUser, marketplace);

    const registrable = await financeOperator.listRegistrableRefundEntries(
      job.id,
    );
    expect(registrable).toEqual([
      {
        id: entry.id,
        amount: 10_000,
        at: entry.at,
        memo: "Refund Secured Amount",
        source: "jobPrice",
        path: "original",
        registeredAmount: 0,
        remainingAmount: 10_000,
      },
    ]);

    const storageSpy = vi.spyOn(repo, "registerExternalRefund");
    // 签名上不收 operatorId：多传的参数必须被丢弃，操作者仍是会话用户。
    const register = financeOperator.registerExternalRefund as (
      ...args: unknown[]
    ) => Promise<void>;
    await register(job.id, entry.id, refundId, REASON, "op-smuggled");

    expect(storageSpy).toHaveBeenCalledTimes(1);
    expect(storageSpy.mock.calls[0]?.[0]).toMatchObject({
      operatorId: financeUser.id,
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId,
      reason: REASON,
    });
    expect(await repo.listGatewayRefunds()).toMatchObject([
      { ledgerEntryId: entry.id, reference: refundId, amount: 10_000 },
    ]);
  });

  // #2334（#2274 的登记页接）：差额确认是调用方判定好的布尔，门面原样
  // 透传——true 时首次付款上的部分退款能登记（同事务写差额记录），
  // false / 不带时 core 按「退款金额小于分录」拒绝，general 带确认也 403。
  it("registerExternalRefund 的 acceptShortfall 原样透传：finance 带 true 能登记部分退款（差额表同落），带 false 拒，general 带 true 403", async () => {
    const { repo, marketplace, payments } = setup();
    const { job, entry } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    // 部分退款：金额比分录少 100 分，挂在同一首次付款上、已成功。
    const intentId = payments.paymentIntents.find(
      (item) => item.jobId === job.id,
    )!.id;
    const partialRefundId = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: partialRefundId,
      paymentIntentId: intentId,
      amount: 9_900,
      status: "succeeded",
    });
    const financeOperator = commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

    // false：未确认差额，core 拒（shortfallConfirmable 的 amountMismatch）。
    await expect(
      financeOperator.registerExternalRefund(
        job.id,
        entry.id,
        partialRefundId,
        REASON,
        false,
      ),
    ).rejects.toMatchObject({
      name: "RefundRegistrationError",
      code: "amountMismatch",
      shortfallConfirmable: true,
      refundAmount: 9_900,
    });
    expect(await repo.listGatewayRefunds()).toEqual([]);

    // true：门面把确认透传给 core，登记成功，gateway_refunds 与差额记录
    // 各一条（写库口径由 core 与 repository 契约测试守住）。
    await financeOperator.registerExternalRefund(
      job.id,
      entry.id,
      partialRefundId,
      REASON,
      true,
    );
    expect(await repo.listGatewayRefunds()).toMatchObject([
      { ledgerEntryId: entry.id, reference: partialRefundId, amount: 9_900 },
    ]);
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 10_000,
        refundedAmount: 9_900,
        shortfall: 100,
      },
    ]);

    // general Operator 带确认也是 403：门禁在透传之前，不写库。
    const refundsBefore = await repo.listGatewayRefunds();
    await expectForbidden("general 登记部分退款（带确认）", () =>
      commandsFor(
        { ...USERS.operator, operatorPermission: "general" },
        marketplace,
      ).registerExternalRefund(job.id, entry.id, partialRefundId, REASON, true),
    );
    expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
  });

  it("general、未设、null、脏权限（FINANCE / 大小写不同 / 带空格 / 未知值）与 Worker / Requester 一律 403：两个命令都不写库", async () => {
    const { repo, marketplace, payments } = setup();
    const { job, entry, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundsBefore = await repo.listGatewayRefunds();

    for (const [label, user] of NON_FINANCE_USERS) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 查待登记分录`, () =>
        commands.listRegistrableRefundEntries(job.id),
      );
      await expectForbidden(`${label} 登记网关外退款`, () =>
        commands.registerExternalRefund(
          job.id,
          entry.id,
          refundId,
          REASON,
          false,
        ),
      );
    }
    // 403 全部发生在进 core 之前：gateway_refunds 一条不多。
    expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
  });
});

describe("网关退款作废命令只有财务 Operator 能调（#2345，ADR 0006）", () => {
  const REASON = "Refund failed on Stripe, re-dispatching";

  /**
   * 造「门禁去掉就能作废成功」的数据：一条平台退款（createdAt = NOW）
   * 带 failed 事件，时钟推进满 24 小时。
   */
  async function seedVoidable(
    repo: InMemoryRepository,
    clock: FakeClock,
  ) {
    const jobId = randomUUID();
    const ledgerEntryId = randomUUID();
    const refundId = "refund-void-2345";
    await repo.recordGatewayRefund({
      ledgerEntryId,
      jobId,
      paymentIntentId: "pi_void",
      amount: 10_000,
      reference: refundId,
      createdAt: NOW,
    });
    await repo.recordGatewayRefundEvent({
      refundId,
      paymentIntentId: "pi_void",
      amount: 10_000,
      origin: "platform",
      status: "failed",
      at: NOW,
    });
    clock.advance(24 * 60 * 60 * 1000);
    return { jobId, ledgerEntryId, refundId };
  }

  it("finance 放行：作废成功，operatorId 是会话用户、多传的参数进不去", async () => {
    const { repo, clock, marketplace } = setup();
    const { jobId, ledgerEntryId, refundId } = await seedVoidable(repo, clock);
    const financeUser = {
      ...USERS.operator,
      id: "op-finance-2345",
      operatorPermission: "finance" as const,
    };
    const storageSpy = vi.spyOn(repo, "voidGatewayRefund");
    const voidRefund = commandsFor(financeUser, marketplace)
      .voidGatewayRefund as (...args: unknown[]) => Promise<void>;

    await voidRefund(jobId, ledgerEntryId, refundId, REASON, "op-smuggled");

    expect(storageSpy).toHaveBeenCalledTimes(1);
    expect(storageSpy.mock.calls[0]?.[0]).toMatchObject({
      operatorId: financeUser.id,
      ledgerEntryId,
      refundId,
      reason: REASON,
    });
    expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual([]);
  });

  it("general、未设、null、脏权限（FINANCE / Finance / 带空格 / admin）与 Worker / Requester 一律 403，不写库", async () => {
    const { repo, clock, marketplace } = setup();
    const { jobId, ledgerEntryId, refundId } = await seedVoidable(repo, clock);
    const storageSpy = vi.spyOn(repo, "voidGatewayRefund");
    const voidableBefore = await repo.listVoidableGatewayRefunds(jobId);
    expect(voidableBefore).toHaveLength(1);

    for (const [label, user] of NON_FINANCE_USERS) {
      await expectForbidden(`${label} 作废网关退款`, () =>
        commandsFor(user, marketplace).voidGatewayRefund(
          jobId,
          ledgerEntryId,
          refundId,
          REASON,
        ),
      );
    }
    expect(storageSpy).not.toHaveBeenCalled();
    expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual(
      voidableBefore,
    );
  });
});

describe("Guarantee 线下转账登记命令只有财务 Operator 能调（#3057，ADR 0006）", () => {
  /**
   * 造「门禁去掉就能登记成功」的数据：一条 Guarantee 赔付分录
   * （GUARANTEE → REQUESTER）挂在该 Job 名下，一条平台退款带 failed
   * 事件。登记金额由 core 按失败记录合计算，转账日期用过去的固定日
   * （不晚于今天的 Auckland 当地日，FakeClock 在 NOW）。
   */
  async function seedFailedGuaranteeRefund(repo: InMemoryRepository) {
    const jobId = randomUUID();
    const entry = await repo.appendLedgerEntry({
      at: NOW,
      from: "GUARANTEE",
      to: `REQUESTER:requester-1`,
      amount: 10_000,
      jobId,
      memo: "Guarantee payout",
    });
    const refundId = "refund-offline-3057";
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: "pi_offline",
      amount: 10_000,
      reference: refundId,
      createdAt: NOW,
    });
    await repo.recordGatewayRefundEvent({
      refundId,
      paymentIntentId: "pi_offline",
      amount: 10_000,
      origin: "platform",
      status: "failed",
      at: NOW,
    });
    return { jobId, ledgerEntryId: entry.id, refundId };
  }

  it("finance 放行：登记成功，operatorId 是会话用户、金额等于失败记录合计", async () => {
    const { repo, marketplace } = setup();
    const { jobId, ledgerEntryId } = await seedFailedGuaranteeRefund(repo);
    const financeUser = {
      ...USERS.operator,
      id: "op-finance-3057",
      operatorPermission: "finance" as const,
    };
    const storageSpy = vi.spyOn(repo, "recordGuaranteeOfflineTransfer");
    const record = commandsFor(financeUser, marketplace)
      .recordGuaranteeOfflineTransfer as (...args: unknown[]) => Promise<void>;

    await record(
      jobId,
      ledgerEntryId,
      "2026-12-01",
      "GT-0001",
      "Paid manually",
      "op-smuggled",
    );

    expect(storageSpy).toHaveBeenCalledTimes(1);
    expect(storageSpy.mock.calls[0]?.[0]).toMatchObject({
      operatorId: financeUser.id,
      ledgerEntryId,
      jobId,
      amount: 10_000,
      transferDate: "2026-12-01",
      bankReference: "GT-0001",
      note: "Paid manually",
    });
    const transfers = await repo.listGuaranteeOfflineTransfers([jobId]);
    expect(transfers).toHaveLength(1);
    // 登记后该分录的失败退款退出可作废列表。
    expect(await repo.listVoidableGatewayRefunds(jobId)).toEqual([]);
  });

  it("general、未设、null、脏权限（FINANCE / Finance / 带空格 / admin）与 Worker / Requester 一律 403，不写库", async () => {
    const { repo, marketplace } = setup();
    const { jobId, ledgerEntryId } = await seedFailedGuaranteeRefund(repo);
    const storageSpy = vi.spyOn(repo, "recordGuaranteeOfflineTransfer");
    const transfersBefore = await repo.listGuaranteeOfflineTransfers([jobId]);
    expect(transfersBefore).toHaveLength(0);

    for (const [label, user] of NON_FINANCE_USERS) {
      await expectForbidden(`${label} 登记 Guarantee 线下转账`, () =>
        commandsFor(user, marketplace).recordGuaranteeOfflineTransfer(
          jobId,
          ledgerEntryId,
          "2026-12-01",
          "GT-0001",
          "",
        ),
      );
    }
    expect(storageSpy).not.toHaveBeenCalled();
    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual(
      transfersBefore,
    );
  });
});

describe("登记转账结果命令只有财务 Operator 能调（#1440，ADR 0006 / 0015）", () => {
  type LineResultInput = Parameters<Commands["recordPayoutLineResult"]>[1];
  type BatchResultInput = Parameters<Commands["recordPayoutBatchResult"]>[1];

  const financeOperatorOf = (marketplace: Marketplace) =>
    commandsFor(
      { ...USERS.operator, operatorPermission: "finance" },
      marketplace,
    );

  /**
   * 造一个「待转账」批次：worker-<n> 各有 10 000 应付并存了银行账户
   *（runPayout 只给这样的 Worker 建批；setup() 不往 repo 里写账号），
   * 财务 runPayout 建批。
   */
  async function pendingBatch(
    repo: InMemoryRepository,
    marketplace: Marketplace,
    ...workerNumbers: number[]
  ) {
    for (const n of workerNumbers) {
      const workerId = `worker-${n}`;
      await repo.createUser({
        id: workerId,
        phone: `+642100001${String(n).padStart(2, "0")}`,
        role: "worker",
      });
      await saveWorkerBankAccountFixture(repo, workerId, NOW);
      await repo.appendLedgerEntry({
        at: NOW,
        from: "PLATFORM",
        to: `PAYABLE:${workerId}`,
        amount: 10_000,
        memo: "Payable (test fixture)",
      });
    }
    const payout = await financeOperatorOf(marketplace).runPayout();
    const lines = (await repo.getPayoutBatch(payout.id))!.lines;
    // 夹具自检：行号顺序与入参一致、都是待转账——否则后面的断言会空过。
    expect(
      lines.map((line) => [line.workerId, line.status]),
    ).toEqual(workerNumbers.map((n) => [`worker-${n}`, "pending"]));
    return { payout, lines };
  }

  /** 账本、批次行、登记记录的当前内容：被拒的调用前后必须逐项一致。 */
  async function storedState(repo: InMemoryRepository) {
    const [ledger, lines, results] = await Promise.all([
      repo.listLedgerEntries(),
      repo.listPayoutLines(),
      repo.listPayoutLineResults(),
    ]);
    return { ledger, lines, results };
  }

  /** workerId 的已打款累计（收入页口径）：登记「已转账」后才增加。 */
  async function paidTotalOf(repo: InMemoryRepository, workerId: string) {
    const [ledgerEntries, payouts] = await Promise.all([
      repo.listLedgerEntries(),
      repo.listPayouts(),
    ]);
    return workerEarnings(workerId, [], ledgerEntries, payouts, []).paidTotal;
  }

  it("逐行登记「已转账」：finance 能调，登记记录的 operatorId 是会话用户（夹带的 operatorId / payoutId 不生效），该 Worker 的 paidTotal 增加这一行的金额（验收 1）", async () => {
    const { clock, repo, marketplace } = setup();
    const { payout, lines } = await pendingBatch(repo, marketplace, 1, 2);
    const financeOperator = financeOperatorOf(marketplace);
    expect(await paidTotalOf(repo, "worker-1")).toBe(0);
    expect(await paidTotalOf(repo, "worker-2")).toBe(0);
    clock.advance(5 * 60_000);

    // 运行时夹带 operatorId / payoutId（类型上不可传）：批次与操作者
    // 只能来自参数（路由参数与会话用户）。
    const smuggled = {
      lineId: lines[0].id,
      outcome: "paid",
      bankReference: "BANK-20261214-001",
      operatorId: "operator-999",
      payoutId: "payout-999",
    } as unknown as LineResultInput;

    const result = await financeOperator.recordPayoutLineResult(
      payout.id,
      smuggled,
    );

    expect(result).toEqual({
      id: expect.any(String),
      payoutLineId: lines[0].id,
      outcome: "paid",
      bankReference: "BANK-20261214-001",
      operatorId: USERS.operator.id,
      at: clock.now(),
      // 命令多带 workerId 给审计条目（#3281）；夹带的不生效，行属于 worker-1。
      workerId: "worker-1",
    });
    expect(await paidTotalOf(repo, "worker-1")).toBe(10_000);
    // 只登记了 worker-1 这一行：worker-2 仍在待转账。
    expect(await paidTotalOf(repo, "worker-2")).toBe(0);
    expect(
      (await repo.getPayoutBatch(payout.id))!.lines.map((line) => line.status),
    ).toEqual(["paid", "pending"]);
    expect((await repo.listLedgerEntries()).at(-1)).toMatchObject({
      at: clock.now(),
      from: "PAYOUT_PENDING:worker-1",
      to: "PAIDOUT:worker-1",
      amount: 10_000,
    });
    // 仓库记录没有命令多带的 workerId（#3281）：去掉再比。
    const { workerId: _w, ...stored } = result;
    expect(await financeOperator.listPayoutLineResults(payout.id)).toEqual([
      stored,
    ]);
  });

  it("逐行登记被拒都不写库，core 的错误原样抛出：行不属于这个批次 / 行不存在（PayoutLineNotFoundError）、已登记过（PayoutLineAlreadySettledError）、失败不带原因或已转账带原因（PayoutResultInputError）（验收 1）", async () => {
    const { repo, marketplace } = setup();
    const financeOperator = financeOperatorOf(marketplace);
    const first = await pendingBatch(repo, marketplace, 1, 2);
    // 第二个批次：它的行不属于第一个批次。
    const second = await pendingBatch(repo, marketplace, 3);
    // 先登记第一行，之后它就是「已登记过」的行。
    await financeOperator.recordPayoutLineResult(first.payout.id, {
      lineId: first.lines[0].id,
      outcome: "paid",
    });
    const before = await storedState(repo);
    expect(before.results).toHaveLength(1);

    // 行属于别的批次：即使内容合法也不登记，第二批次的那一行也不动。
    await expect(
      financeOperator.recordPayoutLineResult(first.payout.id, {
        lineId: second.lines[0].id,
        outcome: "failed",
        reason: "户名与账号不符",
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    expect(await storedState(repo)).toEqual(before);

    // 行不存在。
    await expect(
      financeOperator.recordPayoutLineResult(first.payout.id, {
        lineId: "no-such-line",
        outcome: "paid",
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    expect(await storedState(repo)).toEqual(before);

    // 已登记过的行。
    await expect(
      financeOperator.recordPayoutLineResult(first.payout.id, {
        lineId: first.lines[0].id,
        outcome: "failed",
        reason: "户名与账号不符",
      }),
    ).rejects.toBeInstanceOf(PayoutLineAlreadySettledError);
    expect(await storedState(repo)).toEqual(before);

    // 「失败」不带原因；「已转账」带原因——命令不替财务补 reason，
    // 也不把它抹掉，交给 core 拒掉。
    const invalid = [
      ["失败不带原因", { outcome: "failed" }],
      ["失败原因只有空白", { outcome: "failed", reason: "   " }],
      ["已转账带原因", { outcome: "paid", reason: "多余的原因" }],
    ] as const;
    for (const [label, input] of invalid) {
      const promise = financeOperator.recordPayoutLineResult(first.payout.id, {
        lineId: first.lines[1].id,
        ...input,
      });
      await expect(promise, label).rejects.toBeInstanceOf(
        PayoutResultInputError,
      );
      await expect(promise, label).rejects.toMatchObject({
        name: "PayoutResultInputError",
        code: "invalid_reason",
      });
      expect(await storedState(repo), label).toEqual(before);
    }
  });

  it("全批登记「已转账」：只登记仍是待转账的行，返回 { recorded: 1, skipped: 2 }，已登记过的行跳过不报错、登记记录不变，操作者是会话用户（夹带的不生效），批次只读一次、不逐行全表读（验收 2）", async () => {
    const { clock, repo, marketplace } = setup();
    const financeOperator = financeOperatorOf(marketplace);
    const { payout, lines } = await pendingBatch(repo, marketplace, 1, 2, 3);
    clock.advance(5 * 60_000);
    // 第一行已转账、第二行失败：两行都登记过了。
    const paid = await financeOperator.recordPayoutLineResult(payout.id, {
      lineId: lines[0].id,
      outcome: "paid",
      bankReference: "BANK-1",
    });
    const failed = await financeOperator.recordPayoutLineResult(payout.id, {
      lineId: lines[1].id,
      outcome: "failed",
      reason: "账号已注销",
    });
    const ledgerBefore = await repo.listLedgerEntries();
    expect(await paidTotalOf(repo, "worker-3")).toBe(0);

    const fullBatchReads = vi.spyOn(repo, "getPayoutBatch");
    const batchReads = vi.spyOn(repo, "getPayoutBatchMasked");
    const lineListReads = vi.spyOn(repo, "listPayoutLines");
    // 运行时夹带 operatorId / payoutId（类型上不可传）：批次与操作者
    // 只能来自参数（路由参数与会话用户）。
    const smuggled = {
      outcome: "paid",
      bankReference: "BANK-BATCH",
      operatorId: "operator-999",
      payoutId: "payout-999",
    } as unknown as BatchResultInput;

    await expect(
      financeOperator.recordPayoutBatchResult(payout.id, smuggled),
    ).resolves.toEqual({
      recorded: 1,
      skipped: 2,
      // 明细（#3281）：只有本次实际登记的第 3 行（worker-3），跳过的两行不在。
      recordedLines: [{ lineId: lines[2].id, workerId: "worker-3" }],
    });

    // 批次只读一次（掩码读法 getPayoutBatchMasked，不读完整账号，ADR 0015），
    // 不逐行全表读批次行。
    expect(batchReads).toHaveBeenCalledTimes(1);
    expect(fullBatchReads).not.toHaveBeenCalled();
    expect(lineListReads).not.toHaveBeenCalled();
    // 已登记的两行原样不动，第三行是这一次登记的。
    const results = await repo.listPayoutLineResults();
    expect(results).toHaveLength(3);
    // 仓库记录没有命令多带的 workerId（#3281）：去掉再比。
    const { workerId: _paidWorker, ...paidStored } = paid;
    const { workerId: _failedWorker, ...failedStored } = failed;
    expect(results.slice(0, 2)).toEqual([paidStored, failedStored]);
    expect(results[2]).toEqual({
      id: expect.any(String),
      payoutLineId: lines[2].id,
      outcome: "paid",
      bankReference: "BANK-BATCH",
      operatorId: USERS.operator.id,
      at: clock.now(),
    });
    expect(
      (await repo.getPayoutBatch(payout.id))!.lines.map((line) => line.status),
    ).toEqual(["paid", "failed", "paid"]);
    // 账本只多第三行的一条，worker-3 的已打款累计增加这一行的金额。
    expect(await repo.listLedgerEntries()).toEqual([
      ...ledgerBefore,
      expect.objectContaining({
        from: "PAYOUT_PENDING:worker-3",
        to: "PAIDOUT:worker-3",
        amount: 10_000,
      }),
    ]);
    expect(await paidTotalOf(repo, "worker-3")).toBe(10_000);
  });

  it("全批登记被拒时一行都不写：「失败」不带原因抛 PayoutResultInputError，「已转账」带原因同样拒绝，批次不存在抛 PayoutLineNotFoundError（验收 2）", async () => {
    const { repo, marketplace } = setup();
    const financeOperator = financeOperatorOf(marketplace);
    const { payout } = await pendingBatch(repo, marketplace, 1, 2);
    // 两行都还是待转账：去掉校验时全批登记会真写库，这条测试才会变红。
    const before = await storedState(repo);

    const invalid = [
      ["失败不带原因", { outcome: "failed" }],
      ["失败原因只有空白", { outcome: "failed", reason: "   " }],
      ["已转账带原因", { outcome: "paid", reason: "多余的原因" }],
    ] as const;
    for (const [label, input] of invalid) {
      const promise = financeOperator.recordPayoutBatchResult(
        payout.id,
        input,
      );
      await expect(promise, label).rejects.toBeInstanceOf(
        PayoutResultInputError,
      );
      await expect(promise, label).rejects.toMatchObject({
        name: "PayoutResultInputError",
        code: "invalid_reason",
      });
      expect(await storedState(repo), label).toEqual(before);
    }

    await expect(
      financeOperator.recordPayoutBatchResult("no-such-batch", {
        outcome: "paid",
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    expect(await storedState(repo)).toEqual(before);
  });

  it.each(allMaliciousStrings)("恶意输入 $label：全批登记的 payoutId、逐行登记的 lineId 抛 PayoutResultInputError（原文不进错误信息），listPayoutLineResults 返回空数组；三者都不读不写", async ({ value }) => {
    const { repo, marketplace } = setup();
    const financeOperator = financeOperatorOf(marketplace);
    const { payout } = await pendingBatch(repo, marketplace, 1);
    const before = await storedState(repo);
    // 三个命令对恶意 id 都在查库前就拒绝：批次读法（listPayoutLineResults
    // 走掩码读法 getPayoutBatchMasked，#1760；登记走 getPayoutBatch）不发生。
    const batchReads = vi.spyOn(repo, "getPayoutBatchMasked");
    const exportBatchReads = vi.spyOn(repo, "getPayoutBatch");
    const lineListReads = vi.spyOn(repo, "listPayoutLines");
    const writes = vi.spyOn(repo, "recordPayoutLineResult");

    const rejected = async (
      label: string,
      call: () => Promise<unknown>,
      code: string,
    ) => {
      let caught: unknown;
      try {
        await call();
      } catch (error) {
        caught = error;
      }
      // 命令层原样抛 core 的 PayoutResultInputError：不是 403，也不是 5xx。
      expect(caught, label).toBeInstanceOf(PayoutResultInputError);
      expect(caught, label).toMatchObject({ code });
      const raw = value.trim();
      if (raw !== "") {
        expect(String(caught), label).not.toContain(raw);
      }
    };
    await rejected(
      "全批登记 payoutId",
      () => financeOperator.recordPayoutBatchResult(value, { outcome: "paid" }),
      "invalid_payout",
    );
    await rejected(
      "逐行登记 lineId",
      () =>
        financeOperator.recordPayoutLineResult(payout.id, {
          lineId: value,
          outcome: "paid",
        }),
      "invalid_line",
    );

    await expect(
      financeOperator.listPayoutLineResults(value),
    ).resolves.toEqual([]);
    expect(batchReads).not.toHaveBeenCalled();
    expect(exportBatchReads).not.toHaveBeenCalled();
    expect(lineListReads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(await storedState(repo)).toEqual(before);
  });

  it("listPayoutLineResults：finance 能调，返回本批各行的登记记录（别的批次的记录不混进来），批次不存在时是空数组；查库固定两次（验收 3）", async () => {
    const { repo, marketplace } = setup();
    const financeOperator = financeOperatorOf(marketplace);
    const first = await pendingBatch(repo, marketplace, 1, 2);
    const second = await pendingBatch(repo, marketplace, 3);
    const firstResult = await financeOperator.recordPayoutLineResult(
      first.payout.id,
      { lineId: first.lines[1].id, outcome: "failed", reason: "账号已注销" },
    );
    const secondResult = await financeOperator.recordPayoutLineResult(
      second.payout.id,
      { lineId: second.lines[0].id, outcome: "paid", bankReference: "BANK-2" },
    );

    const batchReads = vi.spyOn(repo, "getPayoutBatchMasked");
    const exportBatchReads = vi.spyOn(repo, "getPayoutBatch");
    const resultReads = vi.spyOn(repo, "listPayoutLineResults");
    const lineListReads = vi.spyOn(repo, "listPayoutLines");
    // 命令返回值多带 workerId（#3281，审计条目用），仓库记录上没有：去掉再比。
    const { workerId: _firstWorker, ...firstStored } = firstResult;
    const { workerId: _secondWorker, ...secondStored } = secondResult;
    expect(await financeOperator.listPayoutLineResults(first.payout.id)).toEqual([
      firstStored,
    ]);
    expect(await financeOperator.listPayoutLineResults(second.payout.id)).toEqual([
      secondStored,
    ]);
    // 每次查库固定两次（批次一次、全部登记记录一次），不读全部批次行。
    expect(batchReads).toHaveBeenCalledTimes(2);
    expect(resultReads).toHaveBeenCalledTimes(2);
    expect(lineListReads).not.toHaveBeenCalled();

    // 批次不存在：读一次批次就返回空数组，不再读登记记录。
    expect(await financeOperator.listPayoutLineResults("no-such-batch")).toEqual(
      [],
    );
    expect(batchReads).toHaveBeenCalledTimes(3);
    expect(resultReads).toHaveBeenCalledTimes(2);
    // 不碰带完整账号的读法（#1760，ADR 0015）。
    expect(exportBatchReads).not.toHaveBeenCalled();
  });

  it("Worker、Requester、general、未设权限、空值与脏权限的 Operator 调三个命令一律 403，账本、批次行、登记记录都不变（验收 3）", async () => {
    const { repo, marketplace } = setup();
    const { payout, lines } = await pendingBatch(repo, marketplace, 1, 2);
    // 两行都还是待转账、登记记录为空：去掉门禁后这些调用会真写库。
    const before = await storedState(repo);
    expect(before.results).toEqual([]);

    for (const [label, user] of NON_FINANCE_USERS) {
      const commands = commandsFor(user, marketplace);
      await expectForbidden(`${label} 逐行登记已转账`, () =>
        commands.recordPayoutLineResult(payout.id, {
          lineId: lines[0].id,
          outcome: "paid",
        }),
      );
      await expectForbidden(`${label} 全批登记失败`, () =>
        commands.recordPayoutBatchResult(payout.id, {
          outcome: "failed",
          reason: "账号已注销",
        }),
      );
      await expectForbidden(`${label} 查登记记录`, () =>
        commands.listPayoutLineResults(payout.id),
      );
    }
    // 403 全部发生在进 core 之前：账本、批次行、登记记录一条都不多。
    expect(await storedState(repo)).toEqual(before);
  });
});

describe("listMyOrganizations：「我的 Organization」列表（#2177）", () => {
  /**
   * 统计 repo 上所有 async 方法（仓库接口的查库方法；同步的私有读
   * helper 不算查库）的调用次数，作为查库次数的代理指标。
   */
  function countRepoCalls(repo: InMemoryRepository): () => number {
    // InMemoryRepository 由多层基类拼成：沿原型链收集全部方法名。
    const names = new Set<string>();
    for (
      let proto = Object.getPrototypeOf(repo) as object | null;
      proto !== null && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
    }
    const spies = [...names]
      .filter(
        (name) =>
          name !== "constructor" &&
          isAsyncFunction((repo as unknown as Record<string, unknown>)[name]),
      )
      .map((name) =>
        vi.spyOn(repo as unknown as Record<string, () => unknown>, name),
      );
    return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  }

  function isAsyncFunction(v: unknown): boolean {
    return typeof v === "function" && v.constructor.name === "AsyncFunction";
  }

  it("只列本人所属的 Organization，带名称与本人角色（管理员 / Member），按加入顺序", async () => {
    const { repo, marketplace, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    const userB = await repo.createUser({
      id: "requester-2",
      phone: "+64210000011",
      role: "requester",
    });
    const outsider = await repo.createUser({
      id: "requester-3",
      phone: "+64210000012",
      role: "requester",
    });
    const b = commandsFor(userB, marketplace, organizations);
    const acme = await a.registerOrganization({
      name: "Acme Ltd",
      nzbn: "1234567890123",
    });
    await a.addOrganizationMember(acme.id, userB.phone);
    const beta = await b.registerOrganization({
      name: "Beta Ltd",
      nzbn: "1234567890124",
    });
    // 别人的、本人不在其中的 Organization 不出现。
    await commandsFor(
      outsider,
      marketplace,
      organizations,
    ).registerOrganization({ name: "Other Ltd", nzbn: "1234567890125" });

    expect(await a.listMyOrganizations()).toEqual([
      { orgId: acme.id, name: "Acme Ltd", role: "admin" },
    ]);
    expect(await b.listMyOrganizations()).toEqual([
      { orgId: acme.id, name: "Acme Ltd", role: "member" },
      { orgId: beta.id, name: "Beta Ltd", role: "admin" },
    ]);
  });

  it("不属于任何 Organization 时返回空数组", async () => {
    const { marketplace, organizations } = setup();
    expect(
      await commandsFor(
        USERS.requester,
        marketplace,
        organizations,
      ).listMyOrganizations(),
    ).toEqual([]);
  });

  it("查库次数固定：1 个和 5 个 Organization 都只调一次仓库", async () => {
    const { repo, marketplace, organizations } = setup();
    const a = commandsFor(USERS.requester, marketplace, organizations);
    await a.registerOrganization({ name: "Org 0 Ltd", nzbn: "1234567890100" });
    let calls = countRepoCalls(repo);
    expect(await a.listMyOrganizations()).toHaveLength(1);
    expect(calls()).toBe(1);
    vi.restoreAllMocks();

    for (let i = 1; i < 5; i++) {
      await a.registerOrganization({
        name: `Org ${i} Ltd`,
        nzbn: `123456789010${i}`,
      });
    }
    calls = countRepoCalls(repo);
    expect(await a.listMyOrganizations()).toHaveLength(5);
    expect(calls()).toBe(1);
    vi.restoreAllMocks();
  });

  it.each(["worker", "operator"] as const)(
    "%s 调用时 403（接了 Organizations 门面，403 只能来自角色检查），不查成员关系",
    async (role) => {
      const { repo, marketplace, organizations } = setup();
      const memberships = vi.spyOn(repo, "listOrganizationMembershipsForUser");
      await expectForbidden(`${role} 列我的 Organization`, () =>
        commandsFor(
          USERS[role],
          marketplace,
          organizations,
        ).listMyOrganizations(),
      );
      expect(memberships).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    },
  );

  it("没接 Organizations 门面（两参调用）时 403", async () => {
    const { marketplace } = setup();
    await expectForbidden("两参调用列我的 Organization", () =>
      commandsFor(USERS.requester, marketplace).listMyOrganizations(),
    );
  });
});

describe("手动 Grab 的身份核验门槛（#2519，ADR 0021）", () => {
  // Grab 门槛的「今天」取的是真实时钟（commandsFor 里 localDayKey(new Date())），
  // 夹具的 Marketplace 时钟却固定在 NOW：两者不钉在一起，签证 / 证件到期日
  // 写成字面量就会随真实日期推移由「未来」变「过去」（2027-01-12 起
  // visaExpiresBeforeJob 几例就会挂）。把真实时钟也钉在 NOW，只伪造 Date、
  // 不伪造定时器。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function seedIdentityGate() {
    const ctx = setup();
    await saveWorkerProfileFixture(ctx.repo, "worker-1");
    const identity = new InMemoryIdentityVerificationStore();
    const worker = commandsFor(
      USERS.worker,
      ctx.marketplace,
      undefined,
      undefined,
      undefined,
      undefined,
      identity,
    );
    const job = await openJob(ctx.marketplace, true);
    ctx.notifier.items.length = 0;
    return { ...ctx, identity, worker, job };
  }

  async function expectIdentityRejected(
    worker: Commands,
    jobId: string,
    // #3029（R5-08）：工作权利（签证）过期的已核验 Worker 单独报
    // workRightsExpired，不再归为 identityUnverified；#3073：过期但已
    // 重新提交、正在审核时报 workRightsPendingReview；其余未核验情形
    // 仍报 identityUnverified。
    expected:
      | "identityUnverified"
      | "workRightsExpired"
      | "workRightsPendingReview" = "identityUnverified",
  ): Promise<void> {
    await expect(worker.grabBlockerFor(jobId)).resolves.toEqual({
      code: expected,
    });
    const rejection = await worker.grab(jobId).then(
      () => {
        throw new Error("expected the unverified grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe(expected);
      expect(rejection.missing).toBeUndefined();
    }
  }

  const UNVERIFIED: {
    name: string;
    seed: (store: InMemoryIdentityVerificationStore) => Promise<void>;
  }[] = [
    { name: "未提交", seed: async () => {} },
    {
      name: "待审核",
      seed: (store) => seedIdentityRecord(store, "worker-1", "pending"),
    },
    {
      name: "已驳回",
      seed: (store) => seedIdentityRecord(store, "worker-1", "rejected"),
    },
    {
      name: "已过期",
      seed: (store) =>
        seedIdentityRecord(store, "worker-1", "verified", IDENTITY_EXPIRED_ON),
    },
    {
      // #2756：身份核验通过但工作权利列为空的存量记录读作「未提交」。
      name: "身份已通过但工作权利未提交（存量空列）",
      seed: (store) =>
        seedIdentityRecord(
          store,
          "worker-1",
          "verified",
          IDENTITY_VALID_UNTIL,
          null,
        ),
    },
    {
      // #2756：身份此前已通过，重新提交的工作权利待审核（最新记录不是
      // verified）——工作权利仍未通过。
      name: "工作权利待审核（身份此前已通过）",
      seed: async (store) => {
        await seedIdentityRecord(
          store,
          "worker-1",
          "verified",
          IDENTITY_VALID_UNTIL,
          null,
        );
        await seedIdentityRecord(store, "worker-1", "pending");
      },
    },
    {
      // #2756：重新提交被驳回后，最新一条 verified 仍是没带工作权利的
      // 存量记录——工作权利仍未通过。
      name: "工作权利已驳回（身份此前已通过）",
      seed: async (store) => {
        await seedIdentityRecord(
          store,
          "worker-1",
          "verified",
          IDENTITY_VALID_UNTIL,
          null,
        );
        await seedIdentityRecord(store, "worker-1", "rejected");
      },
    },
    {
      // #3029：证件与签证都已过期——身份本身未核验，按优先级报
      // identityUnverified，不报 workRightsExpired。
      name: "证件与签证都已过期",
      seed: (store) =>
        seedIdentityRecord(store, "worker-1", "verified", IDENTITY_EXPIRED_ON, {
          type: "open_work_visa",
          visaExpiresOn: IDENTITY_EXPIRED_ON,
        }),
    },
  ];

  it.each(UNVERIFIED)(
    "$name：grabBlockerFor 与 grab 都报 identityUnverified，Job 仍 open、没有 Assignment、不发 jobGrabbed",
    async ({ seed }) => {
      const { repo, notifier, identity, worker, job } = await seedIdentityGate();
      await seed(identity);

      await expectIdentityRejected(worker, job.id);
      expect((await repo.getJob(job.id))?.status).toBe("open");
      expect(await repo.listAssignments()).toEqual([]);
      expect(
        notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
      ).toEqual([]);
    },
  );

  // #3029（R5-08）+#3073 的查库次数口径：固定几次、不随数据量增长。
  // verified 主路径（currentWorkRights 直接命中）两条单行查询都不查；
  // 查不到有效记录的分支只多查一次 latestVerifiedFor；只有签证过期的
  // 分支再为待审判断多查一次 latestFor（#3073）。以后再加查询这条会红。
  it("查库次数：verified 主路径与未核验分支不查 latestFor，只有签证过期分支多查一次 latestFor（#3073）", async () => {
    // 未核验（没有任何记录）：只查 latestVerifiedFor 一次。
    const fresh = await seedIdentityGate();
    const freshLatestFor = vi.spyOn(fresh.identity, "latestFor");
    const freshLatestVerifiedFor = vi.spyOn(fresh.identity, "latestVerifiedFor");
    await expect(fresh.worker.grabBlockerFor(fresh.job.id)).resolves.toEqual({
      code: "identityUnverified",
    });
    expect(freshLatestFor).toHaveBeenCalledTimes(0);
    expect(freshLatestVerifiedFor).toHaveBeenCalledTimes(1);

    // 签证过期（证件仍有效）：latestVerifiedFor 之外多查一次 latestFor。
    const { identity, worker, job } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    const latestFor = vi.spyOn(identity, "latestFor");
    const latestVerifiedFor = vi.spyOn(identity, "latestVerifiedFor");

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "workRightsExpired",
    });
    expect(latestFor).toHaveBeenCalledTimes(1);
    expect(latestVerifiedFor).toHaveBeenCalledTimes(1);

    // verified 主路径（签证仍有效）：两条单行查询都不查。
    const valid = await seedIdentityGate();
    await seedIdentityRecord(valid.identity, "worker-1", "verified");
    const validLatestFor = vi.spyOn(valid.identity, "latestFor");
    const validLatestVerifiedFor = vi.spyOn(valid.identity, "latestVerifiedFor");
    await expect(
      valid.worker.grabBlockerFor(valid.job.id),
    ).resolves.toBeUndefined();
    expect(validLatestFor).toHaveBeenCalledTimes(0);
    expect(validLatestVerifiedFor).toHaveBeenCalledTimes(0);
  });

  // #3073：签证过期但已重新提交新工作权利、正在等运营审核——照样拒绝
  // （ADR 0023：审核通过前不能接单），原因改报 workRightsPendingReview，
  // 页面显示「审核中」而不是「请更新」。
  it("签证过期且新提交待审核：grabBlockerFor 与 grab 都报 workRightsPendingReview，Job 仍 open、没有 Assignment、不发 jobGrabbed（#3073）", async () => {
    const { repo, notifier, identity, worker, job } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    // 待审提交带类型才算「审核中」（类型用公民即可，判断只看是否带
    // 类型，open_work_visa 的待审在审核录入签证到期日之前过不了
    // SeedWorkRights 的形状）。
    await seedIdentityRecord(identity, "worker-1", "pending", IDENTITY_VALID_UNTIL, {
      type: "citizen",
    });

    await expectIdentityRejected(worker, job.id, "workRightsPendingReview");
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
    expect(
      notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
    ).toEqual([]);
  });

  // #3073 与核验页同口径（workRightsStatusFrom）：待审提交不带
  // workRightsType（存量提交）不算待审，仍报 workRightsExpired。
  it("签证过期且待审提交不带工作权利类型：仍报 workRightsExpired（#3073）", async () => {
    const { identity, worker, job } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    await seedIdentityRecord(identity, "worker-1", "pending", IDENTITY_VALID_UNTIL, null);

    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "workRightsExpired",
    });
  });

  // #3029（R5-08）：证件仍有效但签证（工作权利）已过期的已核验 Worker
  // 单独成受限原因 workRightsExpired，不再误报 identityUnverified。
  it("签证已过期（证件仍有效）：grabBlockerFor 与 grab 都报 workRightsExpired，Job 仍 open、没有 Assignment、不发 jobGrabbed（#3029）", async () => {
    const { repo, notifier, identity, worker, job } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });

    await expectIdentityRejected(worker, job.id, "workRightsExpired");
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(await repo.listAssignments()).toEqual([]);
    expect(
      notifier.items.filter((n) => n.event.kind === "jobGrabbed"),
    ).toEqual([]);
  });

  it("核验通过后同一个 Worker 能正常 Grab", async () => {
    const { repo, identity, worker, job } = await seedIdentityGate();
    await expectIdentityRejected(worker, job.id);

    await seedIdentityRecord(identity, "worker-1", "verified");
    await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
    expect(assignment.workerId).toBe("worker-1");
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
  });

  it("有效期当天仍算通过：expiresOn 为新西兰今天时能 Grab", async () => {
    const { identity, worker, job } = await seedIdentityGate();
    await seedIdentityRecord(
      identity,
      "worker-1",
      "verified",
      localDayKey(new Date()),
    );
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("证件过期后新的 Grab 被拒，已持有的 Assignment 照常推进到交付", async () => {
    const { repo, marketplace, identity, worker, job } =
      await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified");
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");

    // 更新的一条通过记录已过期：最新 verified 记录决定是否通过。
    await seedIdentityRecord(
      identity,
      "worker-1",
      "verified",
      IDENTITY_EXPIRED_ON,
    );
    const second = await openJob(marketplace, true);
    await expectIdentityRejected(worker, second.id);
    expect((await repo.getJob(second.id))?.status).toBe("open");

    openCheckInClock(job);
    const checkedIn = await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    expect((await repo.getAssignment(assignment.id))?.status).toBe("checkedIn");
    const submitted = await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    expect(submitted.status).toBe("evidenceSubmitted");
    expect((await repo.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
  });

  it("签证过期后新的 Grab 被拒，已持有的 Assignment 照常推进到交付（#2756）", async () => {
    const { repo, marketplace, identity, worker, job } =
      await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2090-01-01",
    });
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");

    // 更新的一条通过记录签证已过期：最新 verified 记录的工作权利决定
    // 是否还能 Grab（#3029 起单独报 workRightsExpired），已持有的
    // Assignment 不受影响。
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: IDENTITY_EXPIRED_ON,
    });
    const second = await openJob(marketplace, true);
    await expectIdentityRejected(worker, second.id, "workRightsExpired");
    expect((await repo.getJob(second.id))?.status).toBe("open");

    openCheckInClock(job);
    const checkedIn = await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    const submitted = await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    expect(submitted.status).toBe("evidenceSubmitted");
    expect((await repo.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
  });

  // #2757：Time Window 在远期的 open 单。签证到期比较用真实时钟（本 describe
  // 已把它钉在 NOW），到期
  // 日放远期但在结束日之前（票面 watch-out：validTimeWindow 已在过去，
  // 过期的签证先被 identityUnverified 拦下，比不到 visaExpiresBeforeJob）。
  // 结束时刻 2027-01-11T22:00Z 在奥克兰是 2027-01-12（夏令时 UTC+13）；
  // 距夹具时钟 NOW（2026-12-08）34 天，在发布提前期 60 天内。
  async function openFarFutureJob(marketplace: Marketplace) {
    return marketplace.publishJob({
      requesterId: "requester-1",
      ...publishInput(),
      address: ADDRESS,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00.000Z"),
        end: new Date("2027-01-11T22:00:00.000Z"),
      },
    });
  }

  it("开放工签到期早于 Time Window 结束：Grab 被拒 visaExpiresBeforeJob，grabBlockerFor 给同因与到期日（#2757）", async () => {
    const { marketplace, repo, identity, worker } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2027-01-11",
    });
    const job = await openFarFutureJob(marketplace);
    // 详情页同口径（#746）：同一原因，并带签证到期日给页面显示文案。
    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "visaExpiresBeforeJob",
      visaExpiresOn: "2027-01-11",
    });
    const rejection = await worker.grab(job.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("visaExpiresBeforeJob");
      expect(rejection.missing).toBeUndefined();
    }
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).filter((a) => a.jobId === job.id),
    ).toHaveLength(0);
  });

  it("结束日等于到期日可以 Grab：到期当天仍算覆盖（#2757）", async () => {
    const { marketplace, identity, worker } = await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2027-01-12",
    });
    const job = await openFarFutureJob(marketplace);
    await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it.each([
    { name: "公民", type: "citizen" },
    { name: "居民签证", type: "resident_visa" },
  ] as const)(
    "工作权利 $name（没有到期日）不受此限：同一张 Job 可以 Grab（#2757）",
    async ({ type }) => {
      const { marketplace, identity, worker } = await seedIdentityGate();
      await seedIdentityRecord(
        identity,
        "worker-1",
        "verified",
        IDENTITY_VALID_UNTIL,
        { type },
      );
      const job = await openFarFutureJob(marketplace);
      await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();
      const assignment = await worker.grab(job.id);
      expect(assignment.status).toBe("grabbed");
    },
  );

  it("Grab 后签证到期日改短但仍未过期：新 Grab 被拒，已持有的 Assignment 照常推进到交付（#2757）", async () => {
    const { marketplace, repo, identity, worker, job } =
      await seedIdentityGate();
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2090-12-31",
    });
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");

    // 更新的一条通过记录签证到期改短（仍在未来）：只拦新的 Grab——
    // 远期结束日的单被拒 visaExpiresBeforeJob；已持有的 Assignment 不受
    // 影响，照常推进到交付。
    await seedIdentityRecord(identity, "worker-1", "verified", IDENTITY_VALID_UNTIL, {
      type: "open_work_visa",
      visaExpiresOn: "2027-01-11",
    });
    const farJob = await openFarFutureJob(marketplace);
    const rejection = await worker.grab(farJob.id).then(
      () => {
        throw new Error("expected the grab to be rejected");
      },
      (error: unknown) => error,
    );
    expect(isGrabRejectedError(rejection)).toBe(true);
    if (isGrabRejectedError(rejection)) {
      expect(rejection.code).toBe("visaExpiresBeforeJob");
    }
    expect((await repo.getJob(farJob.id))?.status).toBe("open");

    openCheckInClock(job);
    const checkedIn = await worker.checkIn(assignment.id, {
      beforePhotos: [withCapture("before-photo-bytes")],
    });
    expect(checkedIn.status).toBe("checkedIn");
    const submitted = await worker.submitCompletionEvidence(assignment.id, {
      photos: [withCapture("after-photo-bytes-1"), withCapture("after-photo-bytes-2")],
      note: { text: "Fridge moved downstairs.", lang: "en" },
    });
    expect(submitted.status).toBe("evidenceSubmitted");
    expect((await repo.getAssignment(assignment.id))?.status).toBe(
      "evidenceSubmitted",
    );
  });

  it("不传 identity 时不拦：没有任何核验记录也能 Grab", async () => {
    const { repo, marketplace } = setup();
    await saveWorkerProfileFixture(repo, "worker-1");
    const worker = commandsFor(USERS.worker, marketplace);
    const job = await openJob(marketplace, true);
    await expect(worker.grabBlockerFor(job.id)).resolves.toBeUndefined();
    const assignment = await worker.grab(job.id);
    expect(assignment.status).toBe("grabbed");
  });

  it("被 Ban 且未核验：报 banned（Ban 优先级更高）", async () => {
    const { repo, worker, job } = await seedIdentityGate();
    await createWorker(repo, "worker-1", "+64210000002");
    await repo.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
      at: NOW,
    });
    await expect(worker.grabBlockerFor(job.id)).resolves.toEqual({
      code: "banned",
    });
  });
});

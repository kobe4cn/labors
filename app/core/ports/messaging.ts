// 通知、短信、翻译等消息类外部端口（#466 从 ports.ts 拆出）。
import type { Cents } from "../money";
import { nzLocalToUtc } from "../../i18n/nz-time";

/**
 * 结构化通知事件（#536 起）：参数只放 id 和布尔值，不放电话、地址、
 * 聊天正文（#27 的红线，展示层拿 id 再查详情）。
 */
export type NotificationEvent =
  | { kind: "jobGrabbed"; jobId: string }
  | { kind: "newJobAvailable"; jobId: string }
  | { kind: "evidenceSubmitted"; jobId: string; assignmentId: string }
  | {
      kind: "jobAccepted";
      jobId: string;
      assignmentId: string;
      auto: boolean;
    }
  // chatMessage 是存量 kind（#1785 拆 1/2）：jobId 是后加的可选字段，
  // 旧行没有它，读写侧都只在它是字符串时才带上，不能整条拒掉。
  | { kind: "chatMessage"; assignmentId: string; jobId?: string }
  | { kind: "jobPaymentFailed"; jobId: string }
  | { kind: "jobPaymentSucceeded"; jobId: string }
  // 退款已原路退回（#2885，#2826 拆 1/3）：发给 Requester，只带 jobId，
  // 退款金额不进事件（#27 的红线，金额与状态在 Job 详情页看）。发出
  // 事件的退款派发规则由 #2826 的下一片接上，本票只做存储、文案与跳转。
  | { kind: "jobRefunded"; jobId: string }
  // No-show 自动取消（#2897，#2828 拆 1/3）：发给 Requester，只带 jobId，
  // 扣分与取消原因不进事件（#27 的红线，详情在 Job 详情页看）。发出
  // 事件的 No-show 自动取消规则由 #2828 的下一片接上，本票只做存储、
  // 文案与跳转。
  | { kind: "jobNoShowAutoCancelled"; jobId: string }
  // 工单无人抢单过期（#3313）：发给 Requester，只带 jobId，金额不进
  // 事件（#27 的红线，金额与状态在 Job 详情页看）。发出事件的 Job 过期
  // 规则在本票接上；网关退款到账时另发 jobRefunded（说「退款已到账」，
  // 与本条内容不重复）。
  | { kind: "jobExpiredUnclaimed"; jobId: string }
  // 过期前 24 小时的加价提醒（#3757，#3686 拆 5，JOB-050）：发给
  // Requester，只带 jobId，价格、地址不进事件（#27 的红线，详情在
  // Job 详情页看）。发出事件的提醒规则在本票接上。
  | { kind: "jobExpiringSoon"; jobId: string }
  // Guarantee 线下转账已退款（#3195，#3056 拆 2/6 之二）：发给
  // Requester，只带 jobId，退款金额与银行流水号不进事件（#27 的红线，
  // 金额与状态在 Job 详情页看）。发出事件的登记命令由 #3196 接上，
  // 本票只做存储、文案与跳转。
  | { kind: "jobRefundedOffline"; jobId: string }
  // 发单方取消已被抢的单（#3026，R5-05）：发给本单 Worker，callOutPaid
  // 只说有没有 Call-out Fee 入账（Time Window 内带定位签到后取消为
  // true），金额不进事件（#27 的红线，金额与状态在 Assignment 详情页看，
  // #3027）。No-show 后的取消走 cancelNoShowJob，不发本事件。
  | {
      kind: "jobCancelledByRequester";
      jobId: string;
      assignmentId: string;
      callOutPaid: boolean;
    }
  | {
      kind: "evidenceRejected";
      jobId: string;
      assignmentId: string;
      disputed: boolean;
    }
  // 离线扣卡需要验证（requires_action，#1339 / #1449）：发给 Organization
  // 管理员，回付款方式页重新绑卡。orgId 是 Organization 的 id。
  | { kind: "paymentVerificationRequired"; jobId: string; orgId: string }
  // 以下六类是站内通知基建票（#1778，#1534 拆 1/9）加的：本票只做类型、
  // 存取、文案与跳转，触发点由后面的子票接。参数同样只放 id 和布尔值
  // （#27 的红线）：Credential 只带 credentialId，不带类型名、执照号和
  // 照片；Variation / Dispute / Abandonment 只带 jobId 与 assignmentId。
  | { kind: "variationProposed"; jobId: string; assignmentId: string }
  | {
      kind: "variationResponded";
      jobId: string;
      assignmentId: string;
      approved: boolean;
    }
  // Variation 到期未付款的两个 kind（VAR-009，#3688 拆 1）：已批准但
  // 发单方在回应窗口内未付款的 Variation 到期自动关闭后，发给发单方
  // （Requester）与工人（Worker）。只带 jobId 与 assignmentId，金额
  // 不进事件、不进文案（#27 的红线，ADR 0004），账本不新增分录；
  // 到期发送由 #3762 接上，本票只做类型、存取、文案与跳转。
  | {
      kind: "variationExpiredUnpaidRequester";
      jobId: string;
      assignmentId: string;
    }
  | {
      kind: "variationExpiredUnpaidWorker";
      jobId: string;
      assignmentId: string;
    }
  | { kind: "disputeOpened"; jobId: string; assignmentId: string }
  | { kind: "disputeResolved"; jobId: string; assignmentId: string }
  | { kind: "credentialReviewed"; credentialId: string; verified: boolean }
  // 身份核验的审核结果（#2516）：只带 verificationId 与 verified，
  // 不带驳回理由和证件信息（#27 的红线，理由在核验页上看）。发出
  // 事件的审核 action 由 #2517 接上，本票只做类型、存取、文案与跳转。
  | {
      kind: "identityVerificationReviewed";
      verificationId: string;
      verified: boolean;
    }
  | { kind: "assignmentAbandoned"; jobId: string; assignmentId: string }
  | { kind: "assignmentAbandonedExpired"; jobId: string; assignmentId: string }
  // No-show 的两个站内事件（#2612，ADR 0022）：assignmentNoShowWorker
  // 发给本单 Worker，assignmentNoShow 发给 Requester。只带 jobId 与
  // assignmentId，扣分数由文案从 RELIABILITY_CONFIG 取，不进 params。
  | { kind: "assignmentNoShowWorker"; jobId: string; assignmentId: string }
  | { kind: "assignmentNoShow"; jobId: string; assignmentId: string }
  // No-show 申诉裁定的两个站内事件（#2732，ADR 0022）：noShowAppealResolved
  // 发给本单 Worker，overturned 表示裁定结果（true = 申诉成立、No-show
  // 撤销）；noShowOverturnedRequester 发给 Requester（No-show 已撤销）。
  // 只带 jobId、assignmentId 与布尔值（#27 的红线），裁定理由不进事件、
  // 在 Dispute 详情页看；发出事件的裁定 action 由 #2733 接上。
  | {
      kind: "noShowAppealResolved";
      jobId: string;
      assignmentId: string;
      overturned: boolean;
    }
  | { kind: "noShowOverturnedRequester"; jobId: string; assignmentId: string }
  // No-show 申诉维持（#3312，CAN-031）：申诉不成立时发给 Requester，
  // 与 noShowOverturnedRequester 同形（只带 jobId、assignmentId，#27 的
  // 红线），文案与跳转不同（结果相反，不复用 Worker 的
  // noShowAppealResolved：那是第二人称、跳 Worker 页）。
  | { kind: "noShowUpheldRequester"; jobId: string; assignmentId: string }
  // 自动抢单的两个站内事件（#1951，#1114 拆 3/9，ADR 0014）：autoGrabbed
  // 是系统替 Worker 抢到 Job（直接成交，不需要确认），带 jobId 与
  // assignmentId；autoGrabPaused 是规则因 Reliability 掉到门槛以下被自动
  // 暂停，不带任何业务数据（不写分数，#27 的红线）。发出事件的是 #1114
  // 的调度规则子票和暂停子票，本票只做存储、文案与跳转。
  | { kind: "autoGrabbed"; jobId: string; assignmentId: string }
  | { kind: "autoGrabPaused" }
  // Ban 的两个站内事件（#2011，#1504 拆 4/5）：Worker 被 Operator 下
  // Ban / 解除 Ban。都不带业务数据——理由与到期日在「我的」页的暂停
  // 提示区块显示（锚点 #2009 已落地），不进通知（#27 的红线）；发出
  // 事件的下 Ban / 解除命令由 #2012 接上，本票只做存储、文案与跳转。
  | { kind: "workerBanned" }
  | { kind: "workerUnbanned" }
  // 工作权利到期（#2752，ADR 0023）：发给该 Worker，提醒重新提交签证
  // 信息。只带签证到期日（visaExpiresOn，新西兰当地日 dayKey，与
  // IdentityVerification.expiresOn 同口径）；签证号码、证件号码一概
  // 不进事件（#27 的红线）。发出事件的调度规则由 #2759 接上，本票只做
  // 类型、存取、文案与跳转。
  | { kind: "workRightsExpired"; visaExpiresOn: string }
  // 收入已转账（#2829 1/2，ADR 0015）：批次里某一行登记为「已转账」后发给该
  // Worker。只带批次行 id（payoutLineId）；金额、银行账号、流水号
  // 一概不进事件（#27 的红线），收入页已有这些信息。发出事件的打款
  // action 由 #2829 的下一片接上，本片只做类型、存取、文案与跳转。
  | { kind: "payoutTransferred"; payoutLineId: string }
  // 打款失败（#2919，#2831 拆 1/2，ADR 0015）：批次里某一行登记为
  // 「失败」后发给该 Worker，提醒检查银行账户信息。带批次行 id 和金额
  // ——金额进事件是 #27「金额不进事件」红线的例外（票面明确要求，
  // 用户 2026-12-25 拍板，只限这个 kind：文案要把金额说清楚）；银行
  // 账号、户名、失败原因、流水号仍一概不进事件。发出事件的登记
  // action 由 #2831 的下一片接上，本票只做类型、存取、文案与跳转。
  | { kind: "payoutFailed"; payoutLineId: string; amount: Cents }
  // Warranty Claim 流程的四个站内事件（#2850，#2823 拆 1/3）：只带 id
  // 与布尔值（#27 的红线），Claim 描述原文、姓名、金额一概不进事件，
  // 详情在各自的详情页看。发出事件的 Warranty Claim action 由 #2823 的
  // 下一张子票接上，本票只做类型、存取、文案与跳转。accepted /
  // assignedRepair 决定文案与跳转目标，读写两侧都校验布尔类型。
  | {
      kind: "warrantyClaimRaised";
      jobId: string;
      assignmentId: string;
      claimId: string;
    }
  | {
      kind: "warrantyClaimResponded";
      jobId: string;
      claimId: string;
      accepted: boolean;
    }
  | { kind: "warrantyRepairSubmitted"; jobId: string; claimId: string }
  // 另派返修（WAR-046，#3644 拆 1）：平台为 Claim 安排了其他工人返修
  // 后发给发单方。只带两个 id（#27 的红线），文案不写退款、金额；详情
  // 在 Job 详情页看。发出事件的 action 由 #3664 接上，本票只做类型、
  // 存取、文案与跳转。
  | { kind: "warrantyRepairReassigned"; jobId: string; claimId: string }
  | {
      kind: "warrantyClaimClosed";
      jobId: string;
      assignmentId: string;
      claimId: string;
      assignedRepair: boolean;
    }
  // 质保 Recovery 已记录（WAR-038，#3328）：Guarantee 赔付并为原 Worker
  // 记 Recovery 后发给原 Worker。只带三个 id（#27 的红线），金额一概
  // 不进事件——通知不写赔付金额；详情在工单页看。
  | {
      kind: "warrantyRecoveryRecorded";
      jobId: string;
      assignmentId: string;
      claimId: string;
    }
  // 72 小时自动验收（R5-02）：发给发单方一侧（recipientsFor），Worker
  // 的 jobAccepted 不变；手动验收不发这条。只带 jobId、assignmentId 与
  // 质保到期日（warrantyEndsOn，NZ 本地日 dayKey，与 workRightsExpired
  // 同口径；没有质保期时为 null，展示层换不带日期的文案）——金额、
  // 验收方式一概不进事件（#27 的红线），详情在 Job 详情页看。
  | {
      kind: "jobAutoAcceptedRequester";
      jobId: string;
      assignmentId: string;
      warrantyEndsOn: string | null;
    };

/**
 * pickNotificationEvent 的字段校验（#1778）：缺字段或字段类型错时抛
 * TypeError，事件被拒（publish 不落库）。新 kind 的写入侧校验与读回侧
 * （PostgresNotifier 的 eventFromRow 按坏行跳过）对称：写坏的事件当场
 * 拒掉，而不是落一行读不回来的数据。存量 kind 没有这层（读回侧照旧
 * 兜底），只给新 kind 加。
 */
function requireString(kind: string, field: string, value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`${kind} 需要 string 类型的 ${field}`);
  }
  return value;
}

/**
 * payoutFailed 的金额校验（#2919）：内部金额一律用「分」（Cents，
 * 非负整数，app/core/money）。Cents 在类型上是 number 的别名，挡不住
 * 运行时塞进来的字符串 / 小数 / 负数，所以运行时也要校验：坏参数
 * 抛 TypeError（写入侧拒掉、不落库），与读回侧（eventFromRow 按坏行
 * 跳过）对称。
 */
function requireCents(kind: string, field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${kind} 需要非负整数（Cents）类型的 ${field}`);
  }
  return value;
}

function requireBoolean(kind: string, field: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${kind} 需要 boolean 类型的 ${field}`);
  }
  return value;
}

/** dayKey 的形状：四位年-两位月-两位日，不收 `2027-2-3` 一类。 */
const DAY_KEY_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * workRightsExpired 的签证到期日校验（#2752）：必须是存在的
 * YYYY-MM-DD（新西兰当地日 dayKey，与 IdentityVerification.expiresOn
 * 同口径）。写入侧（pickNotificationEvent）抛 TypeError 拒掉；读回侧
 * （PostgresNotifier 的 eventFromRow）返回 false 按坏行跳过——两边都
 * 不能把不存在的日期（2027-02-30）放出去，formatDayKey 拿到会抛
 * RangeError、整个通知页 500。不用 parseIdentityExpiresOn：它要求日期
 * 晚于今天，已到期的日期会被拒，与「到期提醒」的语义相反。
 */
export function isValidDayKey(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_KEY_FORMAT.test(value)) {
    return false;
  }
  // 00:00 在 Auckland 任何真实日期都存在（夏令时在 2-3 点切换），
  // 换算返回 null 就说明日期本身不存在（02-30、月越界等）。
  return nzLocalToUtc(value, "00:00") !== null;
}

function requireDayKey(kind: string, field: string, value: unknown): string {
  if (!isValidDayKey(value)) {
    throw new TypeError(`${kind} 需要 YYYY-MM-DD 类型的 ${field}`);
  }
  return value;
}

/**
 * 按 kind 白名单只留该 kind 声明的字段（#1053）：publish 的入参类型
 * 虽是 NotificationEvent，但调用方可能塞进多余字段（电话、地址一类，
 * #27 的红线）。写入侧（Fake 与 PostgreSQL 的 publish）先过本函数，
 * 和读回时的校验（PostgresNotifier 的 eventFromRow）对称：多余字段
 * 不落库。#1778 起新 kind 还在本函数里校验字段类型：缺字段或类型错
 * 抛 TypeError（事件被拒、不落库），见 requireString / requireBoolean。
 * NotificationEvent 新增 kind 时这里的穷举 switch 会编译报错。
 */
export function pickNotificationEvent(
  event: NotificationEvent,
): NotificationEvent {
  switch (event.kind) {
    case "jobGrabbed":
      return { kind: event.kind, jobId: event.jobId };
    case "newJobAvailable":
      return { kind: event.kind, jobId: event.jobId };
    case "evidenceSubmitted":
      return {
        kind: event.kind,
        jobId: event.jobId,
        assignmentId: event.assignmentId,
      };
    case "jobAccepted":
      return {
        kind: event.kind,
        jobId: event.jobId,
        assignmentId: event.assignmentId,
        auto: event.auto,
      };
    case "chatMessage":
      // jobId 可选（存量 kind，#1785 拆 1/2）：只在是字符串时展开，
      // 不能写死 jobId: event.jobId——否则没有 jobId 时会存进一个
      // jobId: undefined 键（没开 exactOptionalPropertyTypes）。
      return {
        kind: event.kind,
        assignmentId: event.assignmentId,
        ...(typeof event.jobId === "string" ? { jobId: event.jobId } : {}),
      };
    case "jobPaymentFailed":
      return { kind: event.kind, jobId: event.jobId };
    case "jobPaymentSucceeded":
      return { kind: event.kind, jobId: event.jobId };
    case "jobRefunded":
      // 新 kind（#2885）：与上面两个存量支付 kind 同形（只带 jobId），
      // 但走 requireString（新 kind 才有写入侧校验，见 requireString
      // 的注释），退款金额等多余字段丢弃、不落库（#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
      };
    case "jobNoShowAutoCancelled":
      // 新 kind（#2897）：与 jobRefunded 同形（只带 jobId），走
      // requireString 做写入侧校验；assignmentId 等多余字段丢弃、不落库
      // （#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
      };
    case "jobExpiredUnclaimed":
      // 新 kind（#3313）：与 jobRefunded 同形（只带 jobId），走
      // requireString 做写入侧校验；金额等多余字段丢弃、不落库（#27
      // 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
      };
    case "jobExpiringSoon":
      // 新 kind（#3757）：与 jobRefunded 同形（只带 jobId），走
      // requireString 做写入侧校验；价格、地址等多余字段丢弃、不落库
      // （#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
      };
    case "jobRefundedOffline":
      // 新 kind（#3195）：与 jobRefunded 同形（只带 jobId），走
      // requireString 做写入侧校验；金额、银行流水号等多余字段丢弃、
      // 不落库（#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
      };
    case "jobCancelledByRequester":
      // 发单方取消（#3026）：id 与布尔值走写入侧校验，金额等多余字段
      // 丢弃、不落库（#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        callOutPaid: requireBoolean(event.kind, "callOutPaid", event.callOutPaid),
      };
    case "evidenceRejected":
      return {
        kind: event.kind,
        jobId: event.jobId,
        assignmentId: event.assignmentId,
        disputed: event.disputed,
      };
    case "paymentVerificationRequired":
      return {
        kind: event.kind,
        jobId: event.jobId,
        orgId: event.orgId,
      };
    case "variationProposed":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "variationResponded":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        approved: requireBoolean(event.kind, "approved", event.approved),
      };
    // 到期未付款的两个 kind（VAR-009，#3688 拆 1）与 variationProposed
    // 同形：只留两个 id，金额等多余字段丢弃、不落库（#27 的红线）。
    case "variationExpiredUnpaidRequester":
    case "variationExpiredUnpaidWorker":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "disputeOpened":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "disputeResolved":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "credentialReviewed":
      return {
        kind: event.kind,
        credentialId: requireString(
          event.kind,
          "credentialId",
          event.credentialId,
        ),
        verified: requireBoolean(event.kind, "verified", event.verified),
      };
    case "identityVerificationReviewed":
      return {
        kind: event.kind,
        verificationId: requireString(
          event.kind,
          "verificationId",
          event.verificationId,
        ),
        verified: requireBoolean(event.kind, "verified", event.verified),
      };
    case "assignmentAbandoned":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "assignmentAbandonedExpired":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "assignmentNoShowWorker":
    case "assignmentNoShow":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "noShowAppealResolved":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        overturned: requireBoolean(event.kind, "overturned", event.overturned),
      };
    // 两个 Requester 一侧的裁定通知同形同校验（#3312 把 noShowUpheldRequester
    // 并进来，与 noShowOverturnedRequester 合并 case）。
    case "noShowOverturnedRequester":
    case "noShowUpheldRequester":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "autoGrabbed":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
      };
    case "autoGrabPaused":
      // 没有 params（不带 Reliability 分数等业务数据，#1951）。
      return { kind: event.kind };
    case "workerBanned":
      // 没有 params（理由、到期日不进通知，#27 的红线，#2011）。
      return { kind: event.kind };
    case "workerUnbanned":
      // 没有 params（理由、到期日不进通知，#27 的红线，#2011）。
      return { kind: event.kind };
    case "workRightsExpired":
      // 只留签证到期日（#2752）；签证号码、证件号码等多余字段丢弃，
      // 不落库（#27 的红线）。
      return {
        kind: event.kind,
        visaExpiresOn: requireDayKey(
          event.kind,
          "visaExpiresOn",
          event.visaExpiresOn,
        ),
      };
    case "payoutTransferred":
      // 新 kind（#2829 1/2）：只留批次行 id（ADR 0015），金额、银行
      // 账号、流水号等多余字段丢弃、不落库（#27 的红线）。
      return {
        kind: event.kind,
        payoutLineId: requireString(event.kind, "payoutLineId", event.payoutLineId),
      };
    case "payoutFailed":
      // 打款失败（#2919）：只留批次行 id 和金额。金额进事件是 #27 红线
      // 的例外（票面明确要求，文案要说清金额）；银行账号、账号掩码、
      // 户名、失败原因、流水号等多余字段丢弃、不落库（ADR 0015）。
      return {
        kind: event.kind,
        payoutLineId: requireString(
          event.kind,
          "payoutLineId",
          event.payoutLineId,
        ),
        amount: requireCents(event.kind, "amount", event.amount),
      };
    // Warranty Claim 的四个 kind（#2850）：只留声明的 id 与布尔值，
    // Claim 描述原文、姓名、金额等多余字段丢弃，不落库（#27 的红线）。
    case "warrantyClaimRaised":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        claimId: requireString(event.kind, "claimId", event.claimId),
      };
    case "warrantyClaimResponded":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        claimId: requireString(event.kind, "claimId", event.claimId),
        accepted: requireBoolean(event.kind, "accepted", event.accepted),
      };
    // 返修提交（#2850）与另派返修（WAR-046，#3663）同形：只留两个 id，
    // 金额等多余字段丢弃、不落库（#27 的红线）。
    case "warrantyRepairSubmitted":
    case "warrantyRepairReassigned":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        claimId: requireString(event.kind, "claimId", event.claimId),
      };
    case "warrantyClaimClosed":
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        claimId: requireString(event.kind, "claimId", event.claimId),
        assignedRepair: requireBoolean(
          event.kind,
          "assignedRepair",
          event.assignedRepair,
        ),
      };
    case "warrantyRecoveryRecorded":
      // Recovery 已记录（WAR-038，#3328）：只留三个 id，金额等多余字段
      // 丢弃、不落库（#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        claimId: requireString(event.kind, "claimId", event.claimId),
      };
    case "jobAutoAcceptedRequester":
      // 自动验收（R5-02）：warrantyEndsOn 是 NZ 本地日 dayKey 或 null
      //（无质保期）；jobId、assignmentId 走 requireString，多余字段
      // 丢弃、不落库（#27 的红线）。
      return {
        kind: event.kind,
        jobId: requireString(event.kind, "jobId", event.jobId),
        assignmentId: requireString(
          event.kind,
          "assignmentId",
          event.assignmentId,
        ),
        warrantyEndsOn:
          event.warrantyEndsOn === null
            ? null
            : requireDayKey(event.kind, "warrantyEndsOn", event.warrantyEndsOn),
      };
    default: {
      // 穷举检查：联合类型加了新 kind 而 switch 没跟上时，这里编译报错。
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

/** 通知箱里的一条通知（#536）。 */
export interface Notification {
  id: string;
  userId: string;
  event: NotificationEvent;
  createdAt: Date;
  readAt: Date | null;
}

/** listFor 每页条数上限（#780 审查：通知页会从 URL 读 limit，必须有上限）。 */
export const MAX_NOTIFICATION_PAGE_LIMIT = 100;

/**
 * 校验 listFor 的 page.limit：必须是 1 到 MAX_NOTIFICATION_PAGE_LIMIT 的整数，
 * 否则抛 RangeError。Fake 与 PostgreSQL 两个实现开头都调用它，保证边界上
 * 行为一致（之前负数、小数、NaN 在两边结果不同）。
 */
export function assertNotificationPageLimit(limit: number): void {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_NOTIFICATION_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listFor 的 limit 必须是 1 到 ${MAX_NOTIFICATION_PAGE_LIMIT} 的整数`,
    );
  }
}

/**
 * listPageFor 的一页（#539 方案 a）：items 是能解析的通知；nextCursor
 * 是翻下一页的游标（传回 page.before），没有更早的原始行时为 null。
 */
export type NotificationPage = {
  items: Notification[];
  nextCursor: string | null;
};

/** 通知渠道（站内信 / 邮件 / 推送的具体实现在外围）。 */
export interface Notifier {
  /** 发一条结构化通知事件。 */
  publish(userId: string, event: NotificationEvent): Promise<void>;
  /**
   * 该用户的通知，新的在前。page.limit 是本页条数上限；page.before
   * 是不透明游标（一条通知的 id），只返回比它严格更早的。before 不
   * 属于这个用户（别人的通知 id）或不存在时返回 []，不会把别人的
   * 通知漏出来。limit 必须是 1 到 MAX_NOTIFICATION_PAGE_LIMIT 的整数，
   * 否则抛 RangeError。PostgreSQL 版会跳过坏行（记日志），返回条数可能
   * 少于 limit，所以「少于 limit」不代表没有更早的通知（见 #539）。
   */
  listFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<Notification[]>;
  /**
   * listFor 的翻页版（#539 方案 a）：多返回一个 nextCursor。内部按
   * limit+1 条**原始行**判断还有没有更早的（PostgreSQL 的坏行也算）：
   * 原始行数大于 limit 时 nextCursor 取本页原始窗口的最后一行（第
   * limit 行，可能是坏行的 id），否则为 null；不能取第 limit+1 行——
   * before 是严格小于，用它会把那一行漏掉。items 是前 limit 条原始行
   * 里能解析的那些，所以 items 少于 limit 不代表没有下一页。before 与
   * limit 的校验、游标找不到时的行为都和 listFor 一致（返回空页）。
   */
  listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ): Promise<NotificationPage>;
  /** 该用户的未读数：坏行不计入，与 listFor 同一口径（#1795）。 */
  unreadCount(userId: string): Promise<number>;
  /**
   * 标一条已读：通知不存在或不属于这个用户时返回 false、不改任何
   * 数据；自己的已读通知再标一次返回 true。
   */
  markRead(userId: string, id: string): Promise<boolean>;
  /**
   * 拿这个用户的一条通知：不存在或不属于这个用户时返回
   * undefined（通知页 action 拿事件、拼跳转地址用）。
   */
  findFor(userId: string, id: string): Promise<Notification | undefined>;
}

/** 短信渠道：验证码的发送口（#7 的决定：验证码走短信）。 */
export interface SmsSender {
  sendSms(phone: string, message: string): Promise<void>;
}

/** 翻译服务：用户内容保存原文，展示时可按语言翻译。 */
export interface Translator {
  /**
   * fromLang 是原文语言（#3676，可选）：上游知道了原文语言才不会把带
   * 中文术语 span 的 html 送翻判成中文、英文部分原样返回。不传时由
   * 上游自动检测。
   */
  translate(text: string, toLang: string, fromLang?: string): Promise<string>;
}

// 两个通知页（/requester/notifications、/worker/notifications）共用的
// loader / action 逻辑（#654，站内通知 4b；#655 翻页）。
// 列表只按登录用户的 id 查（listPageFor / unreadCount 都收 userId），不
// 接受用户传入的 userId；下发给页面的每条只有 { id, text, read,
// createdAt }——文案在服务端按事件算好，event 原文（含 jobId /
// assignmentId 之外的参数）不下发，电话、地址、聊天正文本来就不在
// 事件里（#27 的红线）。#1052：带 jobId 的文案插 Job 标题，一页只查
// 一次 getJobTitles（不在进程里缓存——多实例部署），取不到时回落编号。
// #3034（1/2）：被驳回的 Credential 通知在文案里插运营填写的驳回理由
//（渲染时批量读取，理由不进事件也不进下发的行——#27 的红线），查不到
// 或查询失败时回落原文案。#3314：新单类通知（newJobAvailable /
// autoGrabbed）的文案带城区、Ban 通知带到期日与理由，都是渲染时批量
// 读取（不进事件——#27 的红线），查不到或查询失败时回落原文案。
// #3396：Ban 通知的到期日与理由按这条通知自己对应的那次 Ban 取（按
// createdAt 对 Ban 事件），不是当前生效中的那次——历史 Ban 通知不随
// 后来的 Ban 变文案。
// #3536：文案里插的运营文字（驳回理由、Ban 理由）按阅读者语言机器
// 翻译：一页用到的理由合成一批、只调一次批量翻译（缓存 getMany 1 次），
// 拿到译文时正文插译文（去尾标点、截断口径照旧）、行另带未截断的
// 原文（页面收进「查看原文」展开区并标「机器翻译」）；同语言或上游
// 失败照旧插原文、不下发 original。送去翻译的是完整原文（不去标点、
// 不截断），与「我的」页共用同一条缓存。
// #994：翻页游标 before 的解析（parseBefore）供 loader（查询串）与
// action（表单字段）共用；点通知落回本页时保留游标，翻页位置不丢。
import { data, redirect } from "react-router";

import { isPlausibleId } from "../core/ids";
import { getServerNotifier } from "../core/marketplace.server";
import type { NotificationEvent, User } from "../core/ports";
import { RELIABILITY_CONFIG } from "../core/reliability";
import {
  banForNotification,
  type NotificationBan,
  type WorkerBanEvent,
} from "../core/worker-ban-state";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { operatorTextContent } from "../i18n/content-lang";
import { formatDateTime, formatDayKey, localDayKey } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { getServerBatchContentTranslator } from "../translate/translator.server";
import {
  notificationHref,
  notificationTextKey,
  type NotificationRole,
} from "./notification-link";

/** 一页条数（票面：每页 20 条，#655）。 */
export const NOTIFICATION_PAGE_SIZE = 20;

/** loader 下发给页面的行：文案与时间都在服务端算好。 */
export interface NotificationRow {
  id: string;
  text: string;
  /**
   * 正文插的是运营文字（驳回理由 / Ban 理由）的机器译文时下发的未截断
   * 原文（#3536）：页面在条目下标「机器翻译」并把原文收进「查看原文」
   * 展开区。正文插的是原文（同语言 / 翻译上游失败 / 没有理由）时不带
   * 这个字段，行内不出现标记与展开区。
   */
  original?: string;
  read: boolean;
  /** 服务端按用户语言格式化的创建时间（formatDateTime）。 */
  createdAt: string;
}

export interface NotificationsPageData {
  lang: Lang;
  rows: NotificationRow[];
  unread: number;
  /**
   * 校验后的当前页游标（URL ?before= 的值，非法 / 缺省为 null）：
   * 页面把它放进每条通知的 Form（hidden before），action 收到后跳回
   * 本页时原样保留，翻页位置不丢（#994）。
   */
  before: string | null;
  /**
   * 还有更早的通知时下一页的地址（?before=<nextCursor>），没有更早的
   * 通知时为 null。nextCursor 由 listPageFor 按**原始行**判断（#539），
   * 所以本页为空（整页坏行）时也可能非空。游标只放在 URL 里，
   * 不进进程内状态（多实例部署）。
   */
  olderHref: string | null;
}

/**
 * 事件里取 Job 标题用的 jobId（#1052、#1785）：带 jobId 的事件返回
 * event.jobId——chatMessage 自 #1809 起也带 jobId（旧行可能没有）；
 * credentialReviewed 只带 credentialId（资质页自己展示状态，文案不插
 * 标题，#1778；驳回理由不是标题，由 loadNotificationsPage 另行批量
 * 读取再插文案，#3034 1/2），返回 undefined。穷尽 switch，新 kind 漏写
 * 时 typecheck 报错。
 */
function jobIdForTitle(event: NotificationEvent): string | undefined {
  switch (event.kind) {
    case "jobGrabbed":
    case "newJobAvailable":
    case "evidenceSubmitted":
    case "jobAccepted":
    case "jobPaymentFailed":
    case "jobPaymentSucceeded":
    // 退款已原路退回（#2885）的文案插 Job 标题。
    case "jobRefunded":
    // No-show 自动取消（#2897）的文案插 Job 标题。
    case "jobNoShowAutoCancelled":
    // 无人抢单过期（#3313）的文案插 Job 标题。
    case "jobExpiredUnclaimed":
    // 过期前 24 小时加价提醒（#3757）的文案插 Job 标题。
    case "jobExpiringSoon":
    // Guarantee 线下转账已退款（#3195）的文案插 Job 标题。
    case "jobRefundedOffline":
    // 发单方取消已被抢的单（#3026，R5-05）的文案插 Job 标题。
    case "jobCancelledByRequester":
    // 自动验收（R5-02）的文案插 Job 标题（质保截止日在文案里按语言
    // 格式化，不插标题）。
    case "jobAutoAcceptedRequester":
    case "evidenceRejected":
    case "paymentVerificationRequired":
    case "variationProposed":
    case "variationResponded":
    // 到期未付款的两个 kind（VAR-009，#3688 拆 1）的文案也只插 Job
    // 标题，不写金额（#27 的红线）。
    case "variationExpiredUnpaidRequester":
    case "variationExpiredUnpaidWorker":
    case "disputeOpened":
    case "disputeResolved":
    case "assignmentAbandoned":
    case "assignmentAbandonedExpired":
    case "assignmentNoShowWorker":
    case "assignmentNoShow":
    // No-show 申诉裁定（#2732）的文案插 Job 标题（loadNotificationsPage
    // 把整页的 jobId 合并后只查一次 getJobTitles）。#3312 把申诉维持
    // 的 noShowUpheldRequester 并进同一组。
    case "noShowAppealResolved":
    case "noShowOverturnedRequester":
    case "noShowUpheldRequester":
    // Warranty Claim 的四个 kind（#2850）与另派返修（WAR-046，#3663）的
    // 文案都插 Job 标题：claimId / assignmentId 不进文案（详情页自己
    // 展示）。
    case "warrantyClaimRaised":
    case "warrantyClaimResponded":
    case "warrantyRepairSubmitted":
    case "warrantyRepairReassigned":
    case "warrantyClaimClosed":
    // Recovery 已记录（WAR-038，#3328）：文案只插 Job 标题，赔付金额
    // 不进通知（#27）。
    case "warrantyRecoveryRecorded":
      return event.jobId;
    case "autoGrabbed":
      // 自动抢到（#1951）的文案插 Job 标题（loadNotificationsPage 已把
      // 整页的 jobId 合并后只查一次 getJobTitles，这里返回 jobId 即有标题）。
      return event.jobId;
    case "chatMessage":
      return event.jobId;
    // autoGrabPaused（#1951）不带业务数据，文案没有占位符；
    // credentialReviewed 只带 credentialId（资质页自己展示状态），不插
    // 标题（驳回理由由 loadNotificationsPage 另行批量读取，#3034 1/2）。
    // identityVerificationReviewed 只带 verificationId（核验页自己展示
    // 状态，#2516），同样不插。workerBanned / workerUnbanned（#2011）
    // 同样不带业务数据（理由与到期日在「我的」页显示），不插。
    // workRightsExpired（#2752）的到期日在文案里按语言格式化，不插标题。
    // payoutTransferred（#2829 1/2）只带批次行 id，金额、账号等信息收入页
    // 已有（ADR 0015），文案不需要标题，同样不插。payoutFailed（#2919）
    // 的金额在文案里按语言格式化，不需要标题，同样不插。
    case "autoGrabPaused":
    case "credentialReviewed":
    case "identityVerificationReviewed":
    case "workerBanned":
    case "workerUnbanned":
    case "workRightsExpired":
    case "payoutTransferred":
    case "payoutFailed":
      return undefined;
  }
}

/**
 * 驳回理由在通知文案里的截断上限（码点数，#3034 1/2）：理由本身命令层
 * 已限 500 字符（MAX_REJECTION_REASON_LENGTH），这里再限到 140，长的
 * 理由完整内容仍在资质审核记录里。超出时末尾加 …。
 */
const CREDENTIAL_REJECT_REASON_MAX_LENGTH = 140;

/** 按码点截断（Array.from，不切坏代理对），超出上限时末尾加 …。 */
function truncateCredentialRejectReason(reason: string): string {
  const points = Array.from(reason);
  if (points.length <= CREDENTIAL_REJECT_REASON_MAX_LENGTH) {
    return reason;
  }
  return `${points
    .slice(0, CREDENTIAL_REJECT_REASON_MAX_LENGTH)
    .join("")}…`;
}

/**
 * 拼接前处理理由的句末标点（#3648 拆 4）：理由只 trim 末尾空白、原样
 * 拼接，不改原文的句末标点——末尾已经是句末标点（半角与全角的句号 /
 * 叹号 / 问号，连续多个都算）时 reasonEnd 为空串，否则补模板语言的
 * 句号（zh-CN「。」/ en「.」）。既不把理由自带的 "." 换成「。」，也
 * 不出现「。。」「..」（#3314 的效果保持）；理由中间的标点不动。
 * 模板里先替换 {reasonEnd} 再替换 {reason}：理由是 Operator 填的
 * 自由文本，原文里出现字面的「{reasonEnd}」也不会被改写。
 */
function reasonWithEnd(
  reason: string,
  lang: Lang,
): { reason: string; reasonEnd: string } {
  const trimmed = reason.replace(/\s+$/, "");
  if (/[。．.！!？?]$/.test(trimmed)) {
    return { reason: trimmed, reasonEnd: "" };
  }
  return { reason: trimmed, reasonEnd: lang === "zh-CN" ? "。" : "." };
}

/**
 * 一条通知的文案：带 jobId 的事件插 Job 标题（titles 里取不到时回落
 * 编号——Job 已删除等脏数据、取标题的查询失败都不能让整页 500）；
 * chatMessage 带 jobId 且查到标题时也插标题（#1785），旧行（没有
 * jobId）与取不到标题的行回落到插 Assignment 编号的旧文案。被驳回的
 * credentialReviewed 插驳回理由（rejectReasons 里取不到时回落到不带
 * 理由的原文案，#3034 1/2）。#3314：newJobAvailable / autoGrabbed 查到
 * 城区时换带城区的文案（suburbs 里取不到时回落不带城区的原文案）；
 * workerBanned 对上这条通知对应的那次 Ban 时换带到期日与理由的文案
 *（ban 是「这条通知当次」的 Ban，#3396，不是当前生效中的那次；为
 * null 时回落原文案）。穷尽 switch。
 *
 * #3536：插进文案的理由按 reasonTranslations（原文 → 译文，由
 * loadNotificationsPage 一批算好）换成机器译文——正文插译文（驳回
 * 理由对译文先截断再算句尾，口径与原文一致；Ban 理由不截断），
 * 返回值带 original（未截断的原始理由，页面收进「查看原文」展开区）。
 * 拿不到译文（同语言 / 上游失败，Map 里没有该条）照旧插原文，不带
 * original——同一条理由整页只会出现同一种形态（译文或原文），不存在
 * 同一页两种口径混排。
 */
function textFor(
  event: NotificationEvent,
  lang: Lang,
  titles: ReadonlyMap<string, string>,
  rejectReasons: ReadonlyMap<string, string>,
  suburbs: ReadonlyMap<string, string>,
  ban: NotificationBan | null,
  reasonTranslations: ReadonlyMap<string, string>,
): { text: string; original?: string } {
  // 字典文案不支持下划线插值：占位符在服务端替换（split/join，值里的
  // $ 等字符不会被当作替换模式，写法同 worker.credentials）。
  const template = t(lang, notificationTextKey(event));
  switch (event.kind) {
    case "jobGrabbed":
    case "evidenceSubmitted":
    case "jobAccepted":
    case "jobPaymentFailed":
    case "jobPaymentSucceeded":
    // 退款已原路退回（#2885）：文案只插 Job 标题，金额与状态在 Job
    // 详情页看。
    case "jobRefunded":
    // No-show 自动取消（#2897）：文案只插 Job 标题，取消原因与退款
    // 状态在 Job 详情页看。
    case "jobNoShowAutoCancelled":
    // 无人抢单过期（#3313）：文案只插 Job 标题，退款金额与「重新发单」
    // 入口在通知里，状态在 Job 详情页看。
    case "jobExpiredUnclaimed":
    // 过期前 24 小时加价提醒（#3757）：文案只插 Job 标题，金额不进
    // 文案（#27 的红线），加价入口在 Job 详情页。
    case "jobExpiringSoon":
    // Guarantee 线下转账已退款（#3195）：文案只插 Job 标题，金额与
    // 状态在 Job 详情页看。
    case "jobRefundedOffline":
    // 发单方取消已被抢的单（#3026，R5-05）：callOutPaid 已在文案键的
    // 选择里用掉，文案只插 Job 标题，金额在 Assignment 详情页看。
    case "jobCancelledByRequester":
    case "evidenceRejected":
    case "paymentVerificationRequired":
    case "variationProposed":
    case "variationResponded":
    // 到期未付款的两个 kind（VAR-009，#3688 拆 1）：同样只插 Job 标题，
    // 金额不进文案（#27 的红线）。
    case "variationExpiredUnpaidRequester":
    case "variationExpiredUnpaidWorker":
    case "disputeOpened":
    case "disputeResolved":
    case "assignmentAbandoned":
    case "assignmentAbandonedExpired":
    case "assignmentNoShow":
    case "noShowAppealResolved":
    case "noShowOverturnedRequester":
    case "noShowUpheldRequester":
    // Warranty Claim 的四个 kind（#2850）与另派返修（WAR-046，#3663）：
    // 文案只插 Job 标题，accepted / assignedRepair 已在文案键的选择里
    // 用掉，claimId 不进文案。
    case "warrantyClaimRaised":
    case "warrantyClaimResponded":
    case "warrantyRepairSubmitted":
    case "warrantyRepairReassigned":
    case "warrantyClaimClosed":
    // Recovery 已记录（WAR-038，#3328）：同样只插 Job 标题。
    case "warrantyRecoveryRecorded":
      return {
        text: template
          .split("{title}")
          .join(titles.get(event.jobId) ?? event.jobId),
      };
    case "newJobAvailable":
    case "autoGrabbed": {
      // 新单类通知带城区（#3314，NOTI-006）：城区是 Worker 浏览开放 Job
      // 时可见的字段（ADR 0019），渲染时从 suburbs 取（loadNotificationsPage
      // 已把整页的 jobId 合并后只查一次 getJobSuburbs）。查到城区时换带
      // {suburb} 的文案；查不到（Job 未填地址、已删除等脏数据、查询失败）
      // 回落不带城区的原文案。标题的回落写法与上面共用分支一致。
      const suburb = suburbs.get(event.jobId);
      const title = titles.get(event.jobId) ?? event.jobId;
      if (suburb !== undefined) {
        return {
          text: t(
            lang,
            event.kind === "newJobAvailable"
              ? "notifications.event.newJobAvailableWithSuburb"
              : "notifications.event.autoGrabbedWithSuburb",
          )
            .split("{title}")
            .join(title)
            .split("{suburb}")
            .join(suburb),
        };
      }
      return { text: template.split("{title}").join(title) };
    }
    case "jobAutoAcceptedRequester": {
      // 自动验收（R5-02）：文案插 Job 标题；有质保期时再插质保到期日
      //（按用户语言格式化，写法同 workRightsExpired）。无质保期的文案
      //（notificationTextKey 已按 warrantyEndsOn 换键）没有 {date}
      // 占位符，不再替换。日期已过写入与读回两侧校验，这里不会再遇到
      // 非法日期。
      const text = template
        .split("{title}")
        .join(titles.get(event.jobId) ?? event.jobId);
      return {
        text:
          event.warrantyEndsOn === null
            ? text
            : text.split("{date}").join(formatDayKey(event.warrantyEndsOn, lang)),
      };
    }
    case "assignmentNoShowWorker":
      // 扣分数取自 RELIABILITY_CONFIG（#2612）：不进 params，改了配置
      // 文案跟着变，旧通知也按当前配置显示。
      return {
        text: template
          .split("{title}")
          .join(titles.get(event.jobId) ?? event.jobId)
          .split("{points}")
          .join(String(RELIABILITY_CONFIG.deductions.noShow)),
      };
    case "chatMessage": {
      // #1785：查到标题才换带标题的文案；回落不能照搬上面
      // titles.get(jobId) ?? jobId 的写法——那会把回落文案插成 Job
      // 编号，旧行语义是插 Assignment 编号。
      const title =
        event.jobId === undefined ? undefined : titles.get(event.jobId);
      if (title !== undefined) {
        return {
          text: t(lang, "notifications.event.chatMessageWithTitle")
            .split("{title}")
            .join(title),
        };
      }
      return { text: template.split("{id}").join(event.assignmentId) };
    }
    case "credentialReviewed": {
      // 被驳回的通知插运营填写的驳回理由（#3034 1/2）：理由渲染时批量
      // 读取（loadNotificationsPage 按 user.id 一次查回），不进事件也不
      // 进下发的行（#27 的红线，ADR 0015）。查不到理由（credentialId
      // 不存在 / 不属于本人 / 行已不是 rejected）、查询失败时回落到不
      // 带理由的原文案，页面不报错。理由按纯文本插值，交给 React 转义，
      // 不手动转义 HTML。
      if (event.verified === false) {
        const reason = rejectReasons.get(event.credentialId);
        if (reason !== undefined) {
          // 理由按阅读者语言机翻（#3536）：有译文时正文插译文——先截
          // 断（与原文同一口径，#3034 1/2）再算句尾，reasonEnd 按实际
          // 插入的那段文字算（截断后以「…」结尾，照旧补句号）；
          // original 带未截断的完整原文（页面收进「查看原文」）。空串
          // 译文按没有译文处理（与 TranslatedText 同口径）。同语言 /
          // 上游失败时 Map 里没有该条，照旧插原文、不下发 original。
          const translated = reasonTranslations.get(reason);
          const inserted = reasonWithEnd(
            truncateCredentialRejectReason(translated ?? reason),
            lang,
          );
          return {
            text: t(
              lang,
              "notifications.event.credentialReviewedRejectedWithReason",
            )
              .split("{reasonEnd}")
              .join(inserted.reasonEnd)
              .split("{reason}")
              .join(inserted.reason),
            ...(translated ? { original: reason } : {}),
          };
        }
      }
      return { text: template };
    }
    case "workerBanned": {
      // Ban 通知带到期日与理由（#3314、#3396）：这条通知对应的那次 Ban
      // 渲染时算出（loadNotificationsPage 按登录用户自己的 id 一次查回
      // 事件历史，再按通知的 createdAt 对出当次），不进事件（#27 的红
      // 线）。有到期日插 {date}（最后生效日，按用户语言格式化，写法同
      // workRightsExpired 的日期）；不设到期（持续到平台解除）换不带日
      // 期的键。理由原样保留（不改句末标点，#3648 拆 4），末尾没有标
      // 点时由 {reasonEnd} 补模板语言的句号，不与理由自带的标点重复。
      // 对不上那次 Ban（通知早于第一次 Ban 发出 / 它之前已解除 / 查询
      // 失败）回落原文案，文案要能单独看懂（解除后提示区块消失，#2011）。
      if (ban !== null) {
        // 理由按阅读者语言机翻（#3536）：有译文时正文插译文（Ban 理由
        // 不截断），reasonEnd 按实际插入的那段文字算，original 带完整
        // 原文；同语言 / 上游失败照旧插原文，不下发 original。
        const translated = reasonTranslations.get(ban.reason);
        const inserted = reasonWithEnd(translated ?? ban.reason, lang);
        if (ban.expiresAt === null) {
          return {
            text: t(
              lang,
              "notifications.event.workerBannedIndefiniteWithReason",
            )
              .split("{reasonEnd}")
              .join(inserted.reasonEnd)
              .split("{reason}")
              .join(inserted.reason),
            ...(translated ? { original: ban.reason } : {}),
          };
        }
        return {
          text: t(lang, "notifications.event.workerBannedWithReason")
            .split("{date}")
            // 与「我的」页 Ban 区块同口径（ban-notice.tsx）：写最后生效的 NZ
            // 本地日（expiresAt 前 1ms 所在日，含当天），不写次日 00:00。
            .join(
              formatDayKey(
                localDayKey(new Date(ban.expiresAt.getTime() - 1)),
                lang,
              ),
            )
            .split("{reasonEnd}")
            .join(inserted.reasonEnd)
            .split("{reason}")
            .join(inserted.reason),
          ...(translated ? { original: ban.reason } : {}),
        };
      }
      return { text: template };
    }
    // autoGrabPaused 没有占位符（不带 Reliability 分数等业务数据，
    // #1951）。identityVerificationReviewed 同样没有占位符（不带驳回
    // 理由，#2516）。workerUnbanned 同样不带业务数据（解除通知没有
    // 期限与理由可写，#2011）。workerBanned 上面单独处理（#3314）；
    // credentialReviewed 也单独处理（#3034 1/2）。
    case "autoGrabPaused":
    case "identityVerificationReviewed":
    case "workerUnbanned":
    // 收入已转账（#2829 1/2）没有占位符：批次行 id 不进文案
    // （#27 的红线，ADR 0015）。
    case "payoutTransferred":
      return { text: template };
    case "payoutFailed":
      // 打款失败（#2919）：金额按用户语言格式化（NZ$ 前缀由 formatNzd
      // 统一提供，#507）；amount 已经过写入与读回两侧校验，这里不会再
      // 遇到非非负整数的值。批次行 id、账号、失败原因不进文案
      // （ADR 0015）。
      return {
        text: template.split("{amount}").join(formatNzd(event.amount, lang)),
      };
    case "workRightsExpired":
      // 签证到期日按用户语言格式化（#2752）：dayKey 已经过写入与读回
      // 两侧校验，这里不会再遇到非法日期。
      return {
        text: template
          .split("{date}")
          .join(formatDayKey(event.visaExpiresOn, lang)),
      };
  }
}

/** 通知页自己的地址（notificationHref 返回 null 时跳回这里）。 */
export function notificationsPagePath(role: NotificationRole): string {
  return role === "requester"
    ? "/requester/notifications"
    : "/worker/notifications";
}

/**
 * 翻页游标 before 的解析（loader 的查询串与 action 的表单字段共用，
 * #994）：恰好 1 个值且形状合法（isPlausibleId：控制字符、斜杠、非
 * ASCII 近形字符、空串、超长串、File 都过不了）才返回它，否则 null
 * （= 第一页）。同名参数出现两次按非法处理，写法同 action 里的
 * getAll("id")。值会进 302 的 Location 头，调用方拼 URL 前必须经过
 * 这一关，拼时另加 encodeURIComponent。
 */
export function parseBefore(
  values: readonly (FormDataEntryValue | string)[],
): string | null {
  if (values.length !== 1 || !isPlausibleId(values[0])) {
    return null;
  }
  return values[0];
}

/**
 * 通知页的 loader 共用体：取一页（NOTIFICATION_PAGE_SIZE 条，?before=
 * 游标之前的）和未读数（全部通知的未读数，不随翻页变化）。读路径
 * 永远只按 user.id 查（Notifier 的归属检查在 listPageFor /
 * unreadCount 里）；?before= 是唯一的外部输入，非法（形状不过 /
 * 重复参数）时回落第一页而不是报错——GET 列表页不该因为一个链接
 * 参数 500。
 */
export async function loadNotificationsPage(
  user: User,
  lang: Lang,
  url: URL,
): Promise<NotificationsPageData> {
  const before = parseBefore(url.searchParams.getAll("before")) ?? undefined;
  const notifier = getServerNotifier();
  // listPageFor 内部自己多取 1 条原始行判断「还有更早的通知」并给出
  // nextCursor（#539）：PG 版会跳过坏行（记日志），一页坏行时 items
  // 不满 limit 甚至为空，但 nextCursor 仍指向更早的原始行，翻页不断。
  const [firstPage, unread] = await Promise.all([
    notifier.listPageFor(user.id, {
      limit: NOTIFICATION_PAGE_SIZE,
      before,
    }),
    notifier.unreadCount(user.id),
  ]);
  // #3312（NOTI-040）：before 形状合法但查不到（别人的或不存在的 id）
  // 时整页为空，页头 Unread 数却照旧，看起来像通知丢了。游标是别人
  // 的 id 还是本人最早一条的 id 无法不另查一次就区分，两种都回落第一
  // 页（before 置 null，地址栏的旧游标不再被页面保留）。items 为空但
  // nextCursor 非 null 是「整页坏行」（见上），照旧翻页，不回落。
  let page = firstPage;
  let effectiveBefore = before;
  if (
    before !== undefined &&
    page.items.length === 0 &&
    page.nextCursor === null
  ) {
    page = await notifier.listPageFor(user.id, {
      limit: NOTIFICATION_PAGE_SIZE,
      before: undefined,
    });
    effectiveBefore = undefined;
  }
  const rows = page.items;
  // #1052：本页去重后的 jobId 只查一次标题（不是每条一个 getJob 的
  // N+1）。getJobTitles 抛错（查库失败）时整页回落编号，不 500；日志
  // 不带 id（不泄露哪个 Job 被谁关注）和错误文本（可能带连接信息）。
  const jobIds = [
    ...new Set(
      rows.flatMap((notification) => {
        const jobId = jobIdForTitle(notification.event);
        return jobId === undefined ? [] : [jobId];
      }),
    ),
  ];
  let titles: ReadonlyMap<string, string> = new Map();
  if (jobIds.length > 0) {
    try {
      titles = await getServerRepository().getJobTitles(jobIds);
    } catch {
      console.warn("[notifications] 取 Job 标题失败，本页文案回落编号");
    }
  }
  // #3314（NOTI-006）：本页有新单类通知（newJobAvailable / autoGrabbed）
  // 时一次批量查城区（jobId 集合与 getJobTitles 共用上面的去重结果）。
  // 城区渲染时才读，不进事件（#27 的红线）。getJobSuburbs 抛错（查库
  // 失败）时整页回落不带城区的文案，不 500；日志只写一条固定文案（整页
  // 一次，不是每条通知一条），不带 id 和错误文本。
  let suburbs: ReadonlyMap<string, string> = new Map();
  const hasNewJobNotice = rows.some(
    (notification) =>
      notification.event.kind === "newJobAvailable" ||
      notification.event.kind === "autoGrabbed",
  );
  if (hasNewJobNotice && jobIds.length > 0) {
    try {
      suburbs = await getServerRepository().getJobSuburbs(jobIds);
    } catch {
      console.warn("[notifications] 取 Job 城区失败，本页文案回落不带城区");
    }
  }
  // #3034 1/2：本页有被驳回的 Credential 通知时，按登录用户自己的 id
  // 一次批量查（listWorkerCredentials 一条 SQL 天然限定本人），把
  // status === "rejected" 且有理由的行做成 Map。理由不进通知事件
  //（#27 的红线、ADR 0015），渲染时才读；Credential 被驳回后又重新
  // 提交并通过时，旧行已不是 rejected，旧通知回落原文案。查询失败时
  // catch：Map 留空、文案回落原文案，页面不 500；日志只写一条固定
  // 文案（整页一次，不是每条通知一条），不带 credentialId 与错误文本
  //（理由是用户内容，也不进日志）。
  let rejectReasons: ReadonlyMap<string, string> = new Map();
  const hasRejectedCredentialNotice = rows.some(
    (notification) =>
      notification.event.kind === "credentialReviewed" &&
      notification.event.verified === false,
  );
  if (hasRejectedCredentialNotice) {
    try {
      const reasons = new Map<string, string>();
      for (const credential of await getServerRepository().listWorkerCredentials(
        user.id,
      )) {
        if (
          credential.status === "rejected" &&
          credential.rejectReason !== undefined
        ) {
          reasons.set(credential.id, credential.rejectReason);
        }
      }
      rejectReasons = reasons;
    } catch {
      console.warn(
        "[notifications] 取 Credential 驳回理由失败，本页文案回落原文案",
      );
    }
  }
  // #3314、#3396：本页有 Ban 通知时按登录用户自己的 id 查一次 Ban 事件
  // 历史（理由与到期日渲染时才读，不进事件——#27 的红线），再按每条
  // 通知的 createdAt 对出它对应的那次 Ban（#3396：历史通知显示当次的
  // 理由与到期日，不按当前生效中的那次）。对不上（早于第一次 Ban 发的
  // / 那次已解除）为 null，文案回落原文案；查询失败整页当没对上，不
  // 500；日志只写一条固定文案，不带理由与 userId（理由是用户内容，
  // 不进日志）。
  let banEvents: WorkerBanEvent[] = [];
  const hasBanNotice = rows.some(
    (notification) => notification.event.kind === "workerBanned",
  );
  if (hasBanNotice) {
    try {
      banEvents = await getServerRepository().listWorkerBanEvents(user.id);
    } catch {
      console.warn("[notifications] 取 Ban 期限与理由失败，本页文案回落原文案");
    }
  }
  // 每条 Ban 通知各自的那次 Ban；其他 kind 不进 Map（textFor 只在
  // workerBanned 分支读）。
  const banByNotice = new Map<string, NotificationBan | null>();
  for (const notification of rows) {
    if (notification.event.kind === "workerBanned") {
      banByNotice.set(
        notification.id,
        banForNotification(banEvents, notification.createdAt),
      );
    }
  }
  // #3536：本页文案里用到的运营文字（Credential 驳回理由与 Ban 理由）
  // 按阅读者语言合成一批机器翻译。先推断每条理由的原文语言
  //（operatorTextContent，判断不出按阅读者语言处理——批量翻译器视为
  // 同语言、不调上游），送去翻译的是完整原文（不去标点、不截断），
  // 与「我的」页共用同一条缓存；同一页里相同理由合成同一批键，重复
  // 出现由批量翻译器按 sourceHash 去重。结果建成「原文 → 译文」的
  // Map 供 textFor 查。理由不进日志（用户内容）。
  const reasons = new Set<string>();
  for (const notification of rows) {
    if (
      notification.event.kind === "credentialReviewed" &&
      notification.event.verified === false
    ) {
      const reason = rejectReasons.get(notification.event.credentialId);
      if (reason !== undefined) {
        reasons.add(reason);
      }
    } else if (notification.event.kind === "workerBanned") {
      const ban = banByNotice.get(notification.id) ?? null;
      if (ban !== null) {
        reasons.add(ban.reason);
      }
    }
  }
  const reasonTranslations = new Map<string, string>();
  if (reasons.size > 0) {
    // 数组为空时不取批量翻译器：没配 Key 的进程（生产由启动判定挡住，
    // 这里兜测试与脚本）它直接抛错；Requester 通知页不会有理由，靠这
    // 一条不走到翻译。上游失败 / 同语言由批量翻译器收口成 undefined
    //（失败自己记日志），Map 里没有该条 → textFor 照旧插原文。
    const translated = await getServerBatchContentTranslator()(
      [...reasons].map((reason) => operatorTextContent(reason, lang)),
      lang,
    );
    for (const [index, reason] of [...reasons].entries()) {
      const text = translated[index];
      // 空串译文按没有译文处理（与 TranslatedText 同口径）。
      if (text) {
        reasonTranslations.set(reason, text);
      }
    }
  }
  return {
    lang,
    unread,
    before: effectiveBefore ?? null,
    rows: rows.map((notification) => {
      const { text, original } = textFor(
        notification.event,
        lang,
        titles,
        rejectReasons,
        suburbs,
        banByNotice.get(notification.id) ?? null,
        reasonTranslations,
      );
      return {
        id: notification.id,
        text,
        // original 只在用了译文时下发：JSON 序列化后没有译文的行不带
        // 该字段，页面不渲染标记与展开区。
        ...(original === undefined ? {} : { original }),
        read: notification.readAt !== null,
        createdAt: formatDateTime(notification.createdAt, lang),
      };
    }),
    olderHref:
      page.nextCursor === null
        ? null
        : `?before=${encodeURIComponent(page.nextCursor)}`,
  };
}

/**
 * 通知页的 action 共用体：点一条通知 = 先标记已读，再跳到跳转表的
 * 地址。归属检查只靠 findFor / markRead（都收 userId，别人的通知与
 * 不存在的 id 走同一个 404，不泄露「这条通知存在」），不用 listFor
 * 的结果判断。id 先过 isPlausibleId 形状检查再碰库——含 \0 的串传进
 * PostgreSQL 会抛编码错误变成 500；同名 id 出现两次（数组）与 File
 * 都在「长度不是 1 / 形状不过」这一步挡下。跳转地址只由服务端按
 * 事件算出，不接受用户传入的地址；唯一例外是落回本页时的翻页游标
 * before（#994）：先过 parseBefore 校验再 encodeURIComponent 拼进
 * Location，非法值回落第一页。
 */
export async function markReadAndRedirect(
  user: User,
  role: NotificationRole,
  formData: FormData,
): Promise<Response> {
  const all = formData.getAll("id");
  if (all.length !== 1 || !isPlausibleId(all[0])) {
    throw data(null, { status: 404 });
  }
  // 跳转表有目的地时 before 无用（不拼）；表单里的 before 只在落回
  // 本页时决定回哪一页（#994）。放这里解析而不是开头：id 校验 / 归属
  // 检查失败走 404，用不到它。非法值只回落第一页，不 404。
  const before = parseBefore(formData.getAll("before"));
  const id = all[0];
  const notifier = getServerNotifier();
  const notification = await notifier.findFor(user.id, id);
  if (notification === undefined) {
    throw data(null, { status: 404 });
  }
  if (!(await notifier.markRead(user.id, id))) {
    throw data(null, { status: 404 });
  }
  const href = notificationHref(role, notification.event);
  if (href !== null) {
    return redirect(href);
  }
  // 没有目的地：回本通知页，翻页中（表单带合法 before）保留游标。
  // before 已过 parseBefore 校验，encodeURIComponent 只处理保留字。
  return redirect(
    before === null
      ? notificationsPagePath(role)
      : `${notificationsPagePath(role)}?before=${encodeURIComponent(before)}`,
  );
}

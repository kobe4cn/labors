// Requester 的工单详情页（#143，design-system/labors/pages/requester.md
// 「工单详情 / 验收」）：工单标题、描述、状态徽章、新西兰本地时间的时间
// 窗口、PriceBreakdown（Job 价格与 Service Fee 分两行、合计单独一行，
// ADR 0004）。Service Fee 不按当前费率重算，取账本里这单实际收的净额
//（经 requesterJobRows 汇总，#394：改价 / 取消退掉的差额要扣掉）。
// #239 加验收：待验收（evidenceSubmitted）
// 时显示开工前 / 完工后照片对比（#407：Check-in 照片两列合并，照片区
// sm 以上左右两栏并排、窄屏上下排；PhotoWatermark 叠加水印，照片没有
// 定位时按 #49 决定 4 对 Requester 显示「未提供定位」；#412 起照片带
// 拍摄时间时显示「拍摄时间 · 未提供定位」，旧数据没有拍摄时间的仍只
// 显示「未提供定位」）、完工说明与「确认
// 验收」按钮；确认走二次确认弹窗，写明将向 Worker 支付的金额（ADR 0004：
// Job 价格 + 已批准 Variation，不扣 Retention）。发布页付款成功后跳到这里。
// #394 加 Grab 前的改价与取消：open 时显示入口，改价与发布页共用
// parsePrice 的判定；取消走二次确认弹窗（写明退款两行金额），成功后
// 显示退款金额区。加价依赖网关（未接入时前后端都拦），降价与取消
// 只记账，生产也能用。
// #601 加批准 / 拒绝待批准 Variation 的 action（intent=approveVariation /
// rejectVariation）；#602（#401 拆 2/2）加 Variation 区块与按钮：待批准
// 时显示追加金额、说明与批准要付的追加 Service Fee（单独一行），批准后
// 价格区把发布时的 Service Fee 与追加部分分开展示（ADR 0004 第 4 条，
// 不合并成一个数），拒绝后显示「已拒绝」。
// #739 加收藏 / 拉黑接单的 Worker（intent=markWorker / unmarkWorker）：
// 有未放弃 Assignment 时显示标记卡（未标记两个按钮、已标记显示当前
// 状态和「取消」，Favorite 与 Block 互斥）；目标 Worker 由服务端按本单
// Assignment 取，表单不提交 workerId。
// #768（拆 1+2）加打回：待验收的 Assignment 在验收卡里可填理由、附
// 照片打回（intent=reject，multipart），状态进入 Rework（rejected）；Core
// 的每条校验在表单层先挡成 400 字段错误，状态不对 409（conflict +
// intent），文案 en / zh-CN。
// #990：已经打回过一次的单再提交会直接进 Dispute（nextAfterRejection），
// 第二轮表单换成 Dispute 文案；表单带回页面加载时的打回条数，与当前
// 值不一致 409（页面过期防护）。
// #1542（#1484 拆 1/2）加质保区块（intent=raiseWarrantyClaim）：已验收的
// Job 显示质保到期日与这张 Assignment 的全部 Warranty Claim（#1543，拆
// 2/2 起含已结束的，新的在上）；仍在质保期内且没有未结束的 Claim 时给
// 发起表单。说明在表单层先挡成 400 字段错误，未验收 /
// 质保期已过 / 已有未结束的 Claim 是 409（conflict + intent + reason）。
// #2186 起批准 Variation 改为先记待补付（ADR 0018）：Fake 网关下经
// withInstantPayment 立即到账照旧回本页，其他网关返回 topUpPending 时
// 跳付款页的 ?topUp= 分支完成补付；已有另一笔待补付时跳那一笔的付款页。
import { useLayoutEffect, useState } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/requester.jobs.$jobId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  currentAssignmentForJob,
  isJobPriceChangedError,
  isReopenEndInvalidError,
  isTopUpAlreadyPaidError,
  isTopUpAlreadyPendingError,
} from "../core/marketplace";
import { parseExpectedPriceCents } from "../core/expected-price";
import { canPublishOnBehalf } from "../core/organization";
import { currentAssignmentForRow } from "../core/marketplace/current-assignment-for-row";
import type {
  Assignment,
  DistanceBand,
  GeoFix,
  Job,
  JobStatus,
  TopUp,
  VariationStatus,
} from "../core/ports";
import type { Cents } from "../core/money";
import type {
  GatewayRefundPartRecord,
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
} from "../core/ports/ledger";
import { beforePhotoRefsOf } from "../core/before-photos";
import { capturedAtByRef } from "../core/photo-captured-at";
import { isDispatchableGuaranteePayout } from "../core/guarantee-refund";
import {
  guaranteeRefundsOf,
  type GuaranteeRefundView,
} from "../requester/guarantee-refund";
import {
  MAX_REJECTION_REASON_LENGTH,
  rejectionOpensDispute,
} from "../core/acceptance";
import {
  MAX_CLAIM_DESCRIPTION_LENGTH,
  RAISE_BLOCKING_CLAIM_STATUSES,
  guaranteePaidForJob,
  isGuaranteeExhausted,
  type WarrantyClaimStatus,
} from "../core/warranty-claim";
import {
  getServerDisputes,
  getServerIdentityVerificationStore,
  getServerMarketplace,
  getServerOrganizations,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
  isPaymentCollectionAvailable,
} from "../core/marketplace.server";
import { isWithinWarranty, warrantyEndsAt } from "../core/warranty";
import { workerPayableOnAcceptance } from "../core/payable";
// 聊天入口只读口径（#2685）：chatHistoryOnly 由核心 chatReadOnlyReason 推出，
// 不在路由里另写判断。
import { chatReadOnlyReason } from "../core/chat";
import { roundDistanceKm } from "../core/distance-rounding";
import { SPOKEN_LANGUAGE_IDS } from "../core/spoken-language";
import { selfieWindowOpen } from "../core/selfie-access";
import type { LatLng } from "../core/geo";
import {
  locationCheck,
  locationCheckTarget,
  type LocationCheckPhase,
} from "../core/location-check";
import { isRatable, isRatingRejectedError } from "../core/rating";
import { isVariationRejectedError } from "../core/variation-rejected";
import {
  hasPendingVariation,
  isVariationExpired,
  variationServiceFee,
} from "../core/variation";
import { postGrabCancelSplit } from "../core/call-out-settlement";
import { netForJob } from "../core/job-refund";
import { ABANDONMENT_VARIATION_SERVICE_FEE_MEMO } from "../core/abandonment-variation-refund";
import { isEffectiveTopUp } from "../core/refund-ledger";
import { noShowAutoCancelAt } from "../core/no-show-auto-cancel";
import { canPayTopUp } from "../core/payment-limit";
import {
  PAYMENT_FEE_ACCOUNT,
  paymentFeeFor,
  paymentTotal,
} from "../core/payment-fee";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { workerAvatarSrc as loadWorkerAvatarSrc } from "../photos/avatar-src";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { titleContent } from "../i18n/title-content";
import { isPlausibleId } from "../core/ids";
import { formatExactDistance } from "../i18n/distance-format";
import { formatDayKey, formatDateTime, formatTimeWindow } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import {
  abandonedAfterStart,
  abandonmentRefundLine,
  abandonmentVariationRefundGroups,
  postGrabCancelAmounts,
  refundCardAmounts,
  type RefundCardLine,
} from "../requester/cancel-settlement";
import {
  requesterDisputeView,
  type FeeRefundView,
  type RequesterDisputeView,
} from "../requester/dispute-status";
import {
  offsetExternalRefundsInLedgerOrder,
  type LedgerOrderedRefundLine,
} from "../requester/external-refund-offset";
import { originalAmountsFor } from "../requester/original-amounts";
import { parseRejectForm } from "../requester/reject-form";
// 延长超上限的最晚时刻（#2816 X11）：maxReopenEnd 与 Core 校验同一来源，
// 路由不另写「+ 12 小时」。
import { maxReopenEnd } from "../core/no-show-reopen-extension";
import { priceReductionRefundGroups } from "../requester/price-reduction-refunds";
import {
  ceilToMinute,
  parseReopenEnd,
  toDateTimeLocalValue,
} from "../requester/reopen-end-form";
import {
  refundLineDisplay,
  settledPartsCentsByEntry,
  type RefundLineDisplay,
} from "../requester/refund-status";
import { loadRequesterJobAccess } from "../requester/job-access";
import { auditedIfOrg, workerAuditEntry } from "../requester/worker-mark-audit";
import { parseClaimDescription } from "../requester/warranty-claim-form";
import { parseWarrantyDisputeForm } from "../requester/warranty-dispute-form";
import {
  warrantyClaimStatusText,
  type WarrantyClaimDisplayStatus,
} from "../requester/warranty-claim-status";
import { requesterStatusKey } from "../requester/status-label";
import {
  parsePrice,
  type PublishErrorCode,
} from "../requester/publish-form";
import {
  isConfirmingPayment,
  isPaymentReturn,
} from "../requester/payment-return";
import { usePaymentReturnPolling } from "../requester/payment-return-poller";
import { getServerContentTranslator } from "../translate/translator.server";
import {
  MachineTranslatedMark,
  TranslatedText,
  TranslatedTitleOriginal,
} from "../ui/translated-text";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { Field, Input, Textarea } from "../ui/field";
import { preHydrationValue } from "../ui/hydration";
import { MoneyInput } from "../ui/money-input";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { VariationNoteText } from "../ui/variation-note-text";
import { WorkerAvatar } from "../ui/worker-avatar";
import { PhotoWatermark } from "../ui/photo-watermark";
import { PriceBreakdown } from "../ui/price-breakdown";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { noShowTimelineItems } from "../ui/no-show-timeline";
import { StatusBadge } from "../ui/status-badge";
import { Timeline, type TimelineItem } from "../ui/timeline";

/** GeoFix 下发前的串行化：capturedAt 转 ISO 字符串，组件里 new Date 还原
 *（loader 数据要过 JSON 序列化；写法同 worker.assignments.$assignmentId.tsx）。 */
type SerializedGeoFix = {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: string;
};

function geoFixData(location: GeoFix | undefined): SerializedGeoFix | undefined {
  return location === undefined
    ? undefined
    : {
        lat: location.lat,
        lng: location.lng,
        accuracyM: location.accuracyM,
        capturedAt: location.capturedAt.toISOString(),
      };
}

/** 组件侧还原 GeoFix（PhotoWatermark 要 Date 形式的 capturedAt）。 */
function toGeoFix(
  serialized: SerializedGeoFix | undefined,
): GeoFix | undefined {
  if (serialized === undefined) {
    return undefined;
  }
  return { ...serialized, capturedAt: new Date(serialized.capturedAt) };
}

/** 照片 src → 拍摄时间的 ISO 字符串（#412）：Check-in 照片（两列合并）
 * 和完工照片里带拍摄时间的那些，旧数据没有拍摄时间的照片不放键。
 * 配对在 capturedAtByRef 里按新列自己的下标做，这里只拿合并后的 ref
 * 列表逐个查表（合并列表把旧单值列排在最前，不能拿它的下标配对）。 */
function photoCapturedAtData(assignment: Assignment): Record<string, string> {
  const capturedAt = capturedAtByRef(assignment);
  const refs = [
    ...beforePhotoRefsOf(assignment),
    ...(assignment.evidence?.photoRefs ?? []),
  ];
  const data: Record<string, string> = {};
  for (const ref of refs) {
    const at = capturedAt.get(ref);
    if (at !== undefined) {
      data[`/photos/${ref}`] = at.toISOString();
    }
  }
  return data;
}

/** 组件侧还原某张照片的拍摄时间（PhotoWatermark 要 Date）；旧数据
 * 没有拍摄时间时为 undefined。 */
function toCapturedAt(
  photoCapturedAt: Record<string, string>,
  src: string,
): Date | undefined {
  const iso = photoCapturedAt[src];
  return iso === undefined ? undefined : new Date(iso);
}

/** 地址四字段（Job 的扁平可选字段）滤掉 undefined / null / 空串后用
 *  ", " 拼成一行；全空返回 null，页面不渲染该行（不出现悬空逗号）。
 *  只挑字符串字段：坐标数值是隐私数据（ADR 0017），不会经这里下发。 */
function addressLineOf(parts: Array<string | null | undefined>): string | null {
  const line = parts
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(", ");
  return line === "" ? null : line;
}

/** 定位核对行（#1901，ADR 0017）下发前的形状：只有状态与取整后的数字，
 * 原始浮点距离和坐标不出 loader（坐标是隐私数据，ADR 0017）；估算的
 * km 沿用列表距离的取整口径（distance-rounding.ts 的「<1」/ 整公里）。 */
type AcceptanceDistanceData =
  | { kind: "exact"; meters: number; mismatch: boolean }
  | { kind: "estimate"; km: ReturnType<typeof roundDistanceKm> }
  | { kind: "noLocation" }
  | { kind: "unknown" }
  // 定位已按保留期清理（#3325 第 7 项，4/4）：坐标删了、距离档还在。
  | { kind: "purged"; band: DistanceBand };

/** 一栏的距离行数据（#1901）：locationCheckTarget 选对比点后判定；
 * 没有精确坐标才查 suburb 中心点（nz-suburbs 大表只在服务端动态
 * import，不进客户端 bundle，写法同 app/auth/commands.ts）。导出供
 * 测试与运营证据页（locationCheckView）对口径（#3347）。
 * band（#3325 第 7 项，4/4）可选：清理时落库的距离档。fix 已清理
 * （undefined）而 band 还在时下发 purged，不再查对比点；band 未给
 * （从未提供定位，或清理时该相本来就没有定位）时照旧。不传 band
 * 时行为与之前逐字相同（运营证据页对口径依赖这一点）。 */
export async function acceptanceDistanceRow(
  job: Job,
  phase: LocationCheckPhase,
  fix: GeoFix | undefined,
  band?: DistanceBand,
): Promise<AcceptanceDistanceData> {
  if (fix === undefined && band !== undefined) {
    return { kind: "purged", band };
  }
  const { target, suburb, city } = locationCheckTarget(job, phase);
  let suburbCenter: LatLng | undefined;
  if (target === undefined) {
    const { lookupSuburb } = await import("../core/nz-suburbs");
    suburbCenter = lookupSuburb(suburb, city);
  }
  const check = locationCheck(target, suburbCenter, fix);
  switch (check.kind) {
    case "exact":
      return {
        kind: "exact",
        meters: Math.round(check.meters),
        mismatch: check.mismatch,
      };
    case "estimate":
      return { kind: "estimate", km: roundDistanceKm(check.km) };
    default:
      return check;
  }
}

/** 网关退款与差额记录（listGatewayRefundOutcomes 的返回，#1873），加上
 * 按资金来源拆退的 parts 按 ledgerEntryId 汇总的合计（#2090：有 Top-up
 * 的 Job 只写 parts、不写 refunds）；parts 原始行也留着——抵扣网关外
 * 退款时要按 reference 排除财务已登记的（#3127）。 */
interface GatewayRefundOutcomes {
  readonly refunds: readonly GatewayRefundRecord[];
  readonly shortfalls: readonly GatewayRefundShortfallRecord[];
  readonly partsCentsByEntry: ReadonlyMap<string, Cents>;
  readonly parts: readonly GatewayRefundPartRecord[];
}

/** 带金额的抵扣行（#3850、#3883）：分录金额 + 三格网关结果 + 差额分录
 * 的 PI + 分录 id，降价退款卡与 Variation 退款卡的每行下发都是这个形
 * 状再加 externalRefundedCents。 */
type OffsetCentsLine = { readonly cents: number } & LedgerOrderedRefundLine;

/** 一条抵扣行的下发形状（#3850、#3883；#3903 起 Dispute 全退的工单金额
 *  行也是它）：分录金额 + 网关外退款抵扣后的三格 + 抵扣额。降价退款卡、
 *  Variation 退款卡每行与全退明细的工单金额行共用，页面用
 *  offsetRefundLineRows 拆成状态格。 */
type OffsetLineView = RefundLineDisplay & {
  readonly cents: number;
  readonly externalRefundedCents: number;
};

/**
 * 一条退款分录按网关结果拆成 Refunded / Refund processing / 终态差额
 * 三格（#1875，#2335）。分录 id 未知（没有退款分录）时不去配对，按无
 * 网关记录处理；网关原始记录不出这个函数，只有三格金额往下走（#1875
 * 约定）。
 */
function refundLineOf(
  line: RefundCardLine,
  outcomes: GatewayRefundOutcomes,
): RefundLineDisplay {
  const match = <T extends { ledgerEntryId: string }>(
    records: readonly T[],
  ): T | undefined =>
    line.ledgerEntryId === undefined
      ? undefined
      : records.find((record) => record.ledgerEntryId === line.ledgerEntryId);
  return refundLineDisplay(
    line.cents,
    match(outcomes.refunds),
    match(outcomes.shortfalls),
    line.ledgerEntryId === undefined
      ? undefined
      : outcomes.partsCentsByEntry.get(line.ledgerEntryId),
  );
}

/** 一条退款分录配对的差额分录上的 PaymentIntent（#3127）：网关外退款按
 * 它抵扣该行差额。配对口径与 refundLineOf 相同（按 ledgerEntryId）；没
 * 有差额记录或分录 id 未知时为 null，抵扣函数对这样的行原样返回。 */
function shortfallIntentOf(
  line: RefundCardLine,
  outcomes: GatewayRefundOutcomes,
): string | null {
  return line.ledgerEntryId === undefined
    ? null
    : (outcomes.shortfalls.find(
          (record) => record.ledgerEntryId === line.ledgerEntryId,
        )?.paymentIntentId ?? null);
}

/** 降价退款卡、Variation 退款卡、全退明细工单金额行（#3903）一行的状态格
 *  （#3850、#3883）：「已退」按
 * 网关外退款抵扣拆成两格（口径照 Refunded 卡的合计拆分）——平台退的
 *（已退 − 已在 Stripe 直接退回）与已在 Stripe 直接退回的，之和仍等于该
 * 行已退；之后是处理中与不会自动退回。零格由调用处的 filter 挡掉，
 * 「已在 Stripe 直接退回」只在抵扣额 > 0 时出现。 */
function offsetRefundLineRows(
  lang: Lang,
  line: {
    readonly refundedCents: number;
    readonly processingCents: number;
    readonly notAutoRefundedCents: number;
    readonly externalRefundedCents: number;
  },
) {
  return [
    {
      status: t(lang, "requester.jobDetail.variationRefund.refundedLabel"),
      cents: line.refundedCents - line.externalRefundedCents,
    },
    {
      status: t(lang, "requester.jobDetail.refundTotal.outsideStripe"),
      cents: line.externalRefundedCents,
    },
    {
      status: t(lang, "requester.jobDetail.variationRefund.processingLabel"),
      cents: line.processingCents,
    },
    {
      status: t(lang, "requester.jobDetail.variationRefund.notAutoRefundedLabel"),
      cents: line.notAutoRefundedCents,
    },
  ];
}

// 取消确认框正文（#2810）按「这次实际要付的 Call-out Fee 是否大于 0」
// 选，不再按「是否已签到」：签到没带定位或不在 Time Window 内时不付
// Call-out Fee，正文要说明原因——正文与 Call-out Fee 金额行同出
// postGrabCancelSplit，两边不能分叉。
function cancelConfirmBodyKey(
  callOutFeeCents: number,
  checkedIn: boolean,
): "requester.jobDetail.cancelJob.afterCheckInBody" | "requester.jobDetail.cancelJob.afterCheckInNoCallOutBody" | "requester.jobDetail.cancelJob.afterGrabBody" {
  if (callOutFeeCents > 0) {
    return "requester.jobDetail.cancelJob.afterCheckInBody";
  }
  if (checkedIn) {
    return "requester.jobDetail.cancelJob.afterCheckInNoCallOutBody";
  }
  return "requester.jobDetail.cancelJob.afterGrabBody";
}

// guaranteed 行的主状态文案（#3038）：对上了 Guarantee 赔付分录时带
// 金额（fillTemplate + formatNzd，写法同退款卡；金额行与下面的状态行
// 分开写不合并，ADR 0004），没对上分录时兜底用原状态文案
//（status.guaranteed，还并被 warranty-claim-status.ts 无参复用）。
function guaranteeClaimStatusText(
  lang: Lang,
  claim: WarrantyClaimView,
): string {
  const refund = claim.guaranteeRefund;
  if (
    claim.displayStatus === "guaranteed" &&
    refund !== null &&
    refund !== undefined
  ) {
    // REC-012（#2975 方案 A）：退款处理中（网关 pending / failed /
    // 作废待重派在 view 层都归 processing）标题不写 Refunded；已退 /
    // 已线下转账（#3059）/ 存量分录（status null）仍用原标题。
    if (refund.status === "processing") {
      return fillTemplate(
        t(
          lang,
          "requester.jobDetail.warranty.guaranteeRefund.amountProcessing",
        ),
        { amount: formatNzd(refund.amountCents, lang) },
      );
    }
    return fillTemplate(
      t(lang, "requester.jobDetail.warranty.guaranteeRefund.amount"),
      { amount: formatNzd(refund.amountCents, lang) },
    );
  }
  return warrantyClaimStatusText(lang, claim.displayStatus);
}

// guaranteed 行的退款状态键（#3038）：已退回 / 已线下转账（#3059）/
// 处理中各一条；存量分录（status null）与非 guaranteed 行没有退款
// 状态，返回 undefined——状态行整行不显示。
function guaranteeRefundStatusKey(
  claim: WarrantyClaimView,
):
  | "requester.jobDetail.warranty.guaranteeRefund.refunded"
  | "requester.jobDetail.warranty.guaranteeRefund.offlineTransferred"
  | "requester.jobDetail.warranty.guaranteeRefund.processing"
  | undefined {
  const status = claim.guaranteeRefund?.status;
  if (status === "refunded") {
    return "requester.jobDetail.warranty.guaranteeRefund.refunded";
  }
  if (status === "offlineTransferred") {
    return "requester.jobDetail.warranty.guaranteeRefund.offlineTransferred";
  }
  if (status === "processing") {
    return "requester.jobDetail.warranty.guaranteeRefund.processing";
  }
  return undefined;
}

/** 全退裁决里一项费用的值（#3773，ACC-018）：不退就写「不退（金额）」，
 *  金额是 loader 按账本净额下发的；发布时就不收的（notCharged）不显示
 *  金额，沿用 #3658 的两条文案——Service Fee「不收」、Payment Fee「不收
 *  （平台承担）」——所以调用处按费用传入 notChargedKey。 */
function disputeFeeRefundText(
  fee: FeeRefundView,
  notChargedKey: MessageKey,
  lang: Lang,
): string {
  if (fee.kind === "notCharged") {
    return t(lang, notChargedKey);
  }
  return fillTemplate(
    t(lang, "requester.jobDetail.dispute.resolved.feeNotRefunded"),
    { amount: formatNzd(fee.cents, lang) },
  );
}

/** 全退裁决的退款明细（#3773，ACC-018）：引导句 + 三行（工单金额 /
 *  Service Fee / Payment Fee 各自的退回情况）+ 裁决为终局。全退不退两项
 *  费用（ADR 0004 边界 1），不能再只写一句「已全额退款」。只读 loader
 *  下发的 requesterDisputeView 结果，金额不在这里另算。明细是 <dl>，
 *  块级元素放不进 <p>，所以全退单独渲染这一块，不走结案段落那条路。
 *  外层 div 的 data-testid 给渲染测试限定断言范围（#1101）。
 *
 *  工单金额行按网关结果分格（#3903，#3902 审核发现）：财务确认裁决只是
 *  记账，钱要等退款派发；裁决确认了就写「已退」会在派发失败、记了差额
 *  时误导 Requester。行数据是 loader 下发的 jobAmountRefund（Dispute 全退
 *  分录的三格 + 网关外退款抵扣额），写法同 Variation 退款卡：已退（扣除
 *  已在 Stripe 直接退回的部分）/ 已在 Stripe 直接退回 / 退款处理中 / 不会
 *  自动退回，零格不渲染。网关 failed / canceled 在发单方一律算处理中
 *  （app/requester/refund-status.ts）。账本里没有全退分录（loader 下发
 *  null，如金额为 0 的裁决）时退回 #3773 的写法——按已退显示裁决金额。 */
function FullRefundBreakdown({
  dispute,
  jobAmountRefund,
  lang,
}: {
  dispute: Extract<
    RequesterDisputeView,
    { kind: "resolved"; verdictKind: "refundRequester" }
  >;
  jobAmountRefund: OffsetLineView | null;
  lang: Lang;
}) {
  const jobAmountRows =
    jobAmountRefund === null
      ? [
          {
            status: t(lang, "requester.jobDetail.variationRefund.refundedLabel"),
            cents: dispute.refundCents,
          },
        ]
      : offsetRefundLineRows(lang, jobAmountRefund).filter(
          (row) => row.cents > 0,
        );
  const feeRows: ReadonlyArray<readonly [string, string]> = [
    [
      t(lang, "common.term.serviceFee"),
      disputeFeeRefundText(
        dispute.serviceFee,
        "operator.categoryEdit.feeMode.off",
        lang,
      ),
    ],
    [
      t(lang, "common.term.paymentFee"),
      disputeFeeRefundText(
        dispute.paymentFee,
        "operator.feeRates.notCharged",
        lang,
      ),
    ],
  ];
  return (
    <div data-testid="requester-dispute-refund-breakdown">
      <p>
        {t(lang, "requester.jobDetail.dispute.resolvedPrefix")}
        {t(
          lang,
          "requester.jobDetail.dispute.resolved.refundRequester.intro",
        )}
      </p>
      <dl className="mt-2 flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-muted-foreground">
            {t(lang, "requester.jobDetail.dispute.resolved.jobAmountLabel")}
          </dt>
          <dd className="tabular-nums">
            <span className="flex flex-col items-end gap-0.5">
              {jobAmountRows.map((row) => (
                <span key={row.status} className="flex items-baseline gap-2">
                  <span className="text-xs text-muted-foreground">
                    {row.status}
                  </span>
                  <Money cents={row.cents} lang={lang} />
                </span>
              ))}
            </span>
          </dd>
        </div>
        {feeRows.map(([label, value]) => (
          <div key={label} className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-muted-foreground">
        {t(lang, "requester.jobDetail.dispute.final")}
      </p>
    </div>
  );
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  const repo = getServerRepository();
  // 归属门（#767 拆 2+3）：本人的单放行；Organization 名下的单实时查
  // 成员关系（admin / member 都放行，ADR 0007）；其余——别人的个人单、
  // 非成员、被移出者、不存在的 id——都得不到行，走同一个 404（不区分
  // 两者，响应不带该单内容）。行 / 账本等由门一并带出，门后不再重查。
  const access = await loadRequesterJobAccess(repo, user, params.jobId);
  if (access === undefined) {
    throw data(null, { status: 404 });
  }
  // job 单独取：{ job, ... } 解构会被 conventions.test.ts 误判成
  // 整体下发 Job 的简写键（JOB_IN_BRACES 不区分对象字面量与解构）。
  const { row, assignments, ledger } = access;
  const job = access.job;
  // Organization 名（页头时间窗卡里显示，#767 拆 2+3）：只有以 Organization
  // 名义放行（onBehalfOf）时才查；查不到（org 行被删）回落 null，页面
  // 不显示这一行。本人的单不下发 Organization 信息。
  const organizationName =
    access.onBehalfOf === undefined
      ? null
      : ((await repo.getOrganization(access.onBehalfOf))?.name ?? null);
  // 验收数据（#239）在 404 门之后取：照片 / 定位 / 完工说明只给本单
  // Requester。其余状态为 null，页面不渲染验收区、不显示确认按钮。
  // assignmentId 不下发：accept 由 action 在服务端按 jobId 找。#629 之后
  // 一张 Job 可能有多条 Assignment：只看未放弃的最后一条（#2602 的
  // currentAssignmentForJob，和 cancelJob 的找法一致）。聊天入口（#1529）
  // 只下发拼好的链接（chatHref），同样不另外下发裸的 assignmentId。
  const assignment = currentAssignmentForJob(assignments, job.id);
  // 列表行的「当前 Assignment」（#2661 口径，#2687）：工人卡片（收藏 /
  // 拉黑）与 markWorker action 用它——重新放出、还没人再 Grab（Job open、
  // 当前是带 noShowAt 的 A1）时为 undefined，工人卡片不显示、强行 POST
  // 409；再次 Grab 后自然指向 A2。不能并进上面的 assignment：No-show 卡片
  // （Job 仍是 grabbed）、取消阶段和聊天链接要拿到 A1。
  const workerAssignment = currentAssignmentForRow(job, assignments);
  // 聊天入口在当前 Assignment 被判 No-show 或 Job 已取消时改成「查看聊天
  // 记录」（#2685）：原因判断复用核心 chatReadOnlyReason；accepted 单入口
  // 照旧显示「聊天」（聊天页本身只读）。No-show 单重新放出、还没人再
  // Grab 时当前 Assignment 仍是带 noShowAt 的 A1（#2687 拍板：入口保持
  // 「查看聊天记录」指向 A1 的只读历史）；有人新 Grab 后当前 Assignment
  // 换成新那条，入口恢复「聊天」。
  const chatReadOnly =
    assignment === undefined ? null : chatReadOnlyReason(assignment, job.status);
  const chatHistoryOnly =
    chatReadOnly === "noShow" || chatReadOnly === "jobCancelled";
  // 重新发布（#637）：只有本人的单且已过期才给链接——发布页只在
  // requesterId === user.id 时按 ?from= 预填，Organization Member 代看的
  // 单不显示链接，点了只会看到空表单。提示只在开工后 Abandonment 过期
  // 时显示：withdrawn + abandonedAt 有值还要 >= timeWindow.start——开工
  // 前放弃的 Assignment 也是 withdrawn + abandonedAt（#631），Job 回到
  // open、之后没人抢而过期的单没有「Service Fee 不退」一说，只显示
  // 链接。assignments 已由 loadRequesterJobAccess 带出，不另查库。
  const canRepublish =
    job.status === "expired" && access.onBehalfOf === undefined;
  // 再发一单（#3095，ADR 0026：首发不做草稿，用复制旧单预填替代）：
  // 本人的非过期单都给「再发一单」入口（发布页 ?from= 只比对归属、不看
  // 状态，预填照常生效）。expired 排除——那张单已有「重新发布」链接
  //（同一个 ?from= href），不重复；paymentFailed 排除——只读卡已有
  // 一条不带 ?from= 的新单链接（#1414），同一页不出现两条去发布页的
  // 链接。Organization 名义的单（#3334）本企业有发单权限的成员也给
  // 入口——发布页按 ?from= 预填并预选该企业；权限按 access.member
  //（归属门刚现查到的成员行）判 canPublishOnBehalf，与发布页
  // listPublishableOrganizations 名单同一条规则，不另查库；无发单权限
  // 的成员不显示，显示了就是空表单死链。纯布尔计算，不另查库。
  const canCopy =
    job.status !== "expired" &&
    job.status !== "paymentFailed" &&
    (access.onBehalfOf === undefined ||
      (access.member !== undefined && canPublishOnBehalf(access.member)));
  // 去付款（#1482）：只有本人的单且待付款才给按钮——付款页对 Organization
  // 名义的单一律 404（ADR 0007），Member 代看的单显示了就是死链；
  // paymentFailed 的单付款页不放行（302 回详情），同样不给。这里不再查
  // 付款记录：待付款但还没补 Payment Intent 的异常单点进去会被付款页
  // 送回详情页，属付款页现有的门禁。
  const canPay =
    job.status === "pendingPayment" && access.onBehalfOf === undefined;
  // 隐藏支付失败的单（#1414）：只读不拦查看，只给隐藏入口。已隐藏的
  // （hiddenAt 有值）不再显示按钮——重复 POST 虽然幂等，入口消失更符合
  // 「已从我的单里移除」的状态。Organization Member 代看的单照样显示：
  // hideJob 允许 Member 代 Organization 隐藏，与取消同一口径。
  const canHide = job.status === "paymentFailed" && job.hiddenAt === undefined;
  // 付款回跳的自动等待（#1874）：URL 带 ?paid=1（付款页 return_url 拼的，
  // Stripe 会再追加自己的参数）且是本人待付款的单时，查一次付款记录，
  // pending 或 succeeded（#3406：回跳先到、webhook 后到的乱序，记录已
  // 成功但 Job 还没推进）都让浏览器端每 2 秒重新取数、等 webhook 推进
  // （约 1 秒后到），页面显示「付款确认中」。failed 不等待（Job 即将转
  // paymentFailed）、没有付款记录（还没补 Payment Intent 的异常单）或
  // 不是回跳打开都不等待，行为不变；Organization 代看的单 canPay 为
  // false，不查、不轮询。只读 paid 一个参数，Stripe 的 client secret
  // 不读、不下发、不打日志。
  const returnedPayment =
    canPay && isPaymentReturn(new URL(request.url).searchParams)
      ? await repo.getJobPayment(job.id)
      : undefined;
  const awaitingPaymentConfirmation =
    returnedPayment?.status === "pending" ||
    returnedPayment?.status === "succeeded";
  // Organization 名义扣款的中间态（#2809）：以 Organization 名义发布
  // （publishedBy 有值，ADR 0007）的单由平台对 Organization 绑定的付款
  // 方式离线扣款（ADR 0010），扣款结果靠 Stripe webhook 推进（约 1 秒），
  // 发布后跳到详情页时状态还是 pendingPayment——下发 true 让组件把状态
  // 签换成「付款处理中」并自动重新取数，等 webhook 把状态推进成 open。
  // 个人发布的待付款单（publishedBy 没有）要本人去付款页付款，行为不变；
  // 付款页对 Organization 名义的单一律 404，canPay 已是 false，不轮询、
  // 不查付款记录。
  const orgChargeProcessing =
    job.status === "pendingPayment" && job.publishedBy !== undefined;
  // 内容翻译（#807）：标题 / 描述 / 完工说明按阅读者语言取译文，逐个
  // 串行 await（#806 的决定；#2475 起翻译不再占数据库连接，串行仍保留）。同语言、翻译失败（记 `console.error`）都返回
  // undefined，页面照常显示原文（#28 人的决定）。标题语言按标题内容
  // 单独识别（#3677，jobs 表的标题没有语言字段，#28 评论的代拍板），
  // 识别不出回落描述的语言。
  const translateContent = getServerContentTranslator();
  const translatedTitle = await translateContent(
    titleContent(row.title, job.description.lang),
    lang,
  );
  const translatedDescription = await translateContent(job.description, lang);
  // 已验收（accepted）也走这段（#2437）：只读完工凭证块沿用译文 /
  // 原文展示，条件与 acceptance 一致（要求 evidence 存在）。
  const translatedNoteText =
    (assignment?.status === "evidenceSubmitted" ||
      assignment?.status === "accepted") &&
    assignment.evidence !== undefined
      ? await translateContent(assignment.evidence.note, lang)
      : undefined;
  const acceptance =
    assignment?.status === "evidenceSubmitted" &&
    assignment.evidence !== undefined
      ? {
          beforePhotoSrcs: beforePhotoRefsOf(assignment).map(
            (ref) => `/photos/${ref}`,
          ),
          checkInLocation: geoFixData(assignment.checkInLocation),
          // 定位核对（#1901，ADR 0017）：两栏各一条距离行——Check-in
          // （施工类）对比 Job 地址、送货类取货对比取货地址，完工对比
          // 施工类 Job 地址 / 送货类送达地址。只下发取整后的距离与状态。
          checkInDistance: await acceptanceDistanceRow(
            job,
            "checkIn",
            assignment.checkInLocation,
            assignment.checkInDistanceBand,
          ),
          // 距离档（#3325 第 7 项，4/4）：给水印用，与距离行同一段档位
          // 文案。没有值（未清理、或清理时该相本来就没有定位）时不放键。
          // 键名不带 Distance：completionEvidence 的序列化断言锁
          // 「只读块不下发距离行（Distance）」，档位只是枚举、不是距离
          // 行数据。
          ...(assignment.checkInDistanceBand !== undefined && {
            checkInLocationBand: assignment.checkInDistanceBand,
          }),
          evidencePhotoSrcs: assignment.evidence.photoRefs.map(
            (ref) => `/photos/${ref}`,
          ),
          // 说明按原文下发（用户内容保存原文与原文语言，#5），
          // 译文由阅读者语言算出（#807）。
          noteText: assignment.evidence.note.text,
          translatedNoteText,
          evidenceLocation: geoFixData(assignment.evidence.location),
          // 完工栏的距离行（#1901）：对比点已按送货类送达 / 施工类
          // Job 地址在 helper 里选好。
          evidenceDistance: await acceptanceDistanceRow(
            job,
            "evidence",
            assignment.evidence.location,
            assignment.evidenceDistanceBand,
          ),
          ...(assignment.evidenceDistanceBand !== undefined && {
            evidenceLocationBand: assignment.evidenceDistanceBand,
          }),
          // 照片自己的拍摄时间（#412）：没有定位时水印显示在「未提供
          // 定位」前面；有定位时仍以定位里的采集时间为准。
          photoCapturedAt: photoCapturedAtData(assignment),
          // ADR 0004：Worker 应得 = Job 价格 + 已批准 Variation，不扣
          // Retention，也不和 Service Fee 合并展示。
          payableCents: workerPayableOnAcceptance(
            job.price,
            assignment.variations,
          ),
          // 打回表单（#768）只对没进过 Dispute 的待验收单显示：
          // reworkSubmitted（disputedAt 已设）的单只剩确认 / 终裁（#824）。
          canReject: assignment.disputedAt === undefined,
          // 第几轮（#990）：已经打回过一次的单再提交不是返工，而是直接
          // 进 Dispute（nextAfterRejection），表单换成 Dispute 文案。
          rejectionRound: rejectionOpensDispute(assignment)
            ? ("dispute" as const)
            : ("first" as const),
          // 页面过期防护（#990）：打回表单原样带回页面加载时的打回条数，
          // action 与当前值比对，不一致 409（页面上看到的是哪一轮就按哪
          // 一轮提交，不按新状态直接执行）。
          rejectionCount: assignment.rejections.length,
        }
      : null;
  // 已验收的只读完工凭证（#2437）：acceptance 只在待验收时有值，已验收
  // 后整块消失；这里另发一份数据给只读块，照片两栏和完工说明沿用验收
  // 卡的写法（照片 src、定位串行化、拍摄时间都同一口径）。不下发验收卡
  // 的距离行（ADR 0017：距离只在验收时核对）、Worker 应付与打回表单
  // 字段——只读块里没有这些操作。不要改 acceptance：它为 null 就表示
  // 「不出验收和打回表单」。
  const completionEvidence =
    assignment?.status === "accepted" && assignment.evidence !== undefined
      ? {
          beforePhotoSrcs: beforePhotoRefsOf(assignment).map(
            (ref) => `/photos/${ref}`,
          ),
          checkInLocation: geoFixData(assignment.checkInLocation),
          // 距离档（#3325 第 7 项，4/4）：只读块的水印用（距离行不下发，
          // ADR 0017）。没有值时不放键；键名同验收卡不带 Distance。
          ...(assignment.checkInDistanceBand !== undefined && {
            checkInLocationBand: assignment.checkInDistanceBand,
          }),
          ...(assignment.evidenceDistanceBand !== undefined && {
            evidenceLocationBand: assignment.evidenceDistanceBand,
          }),
          evidencePhotoSrcs: assignment.evidence.photoRefs.map(
            (ref) => `/photos/${ref}`,
          ),
          noteText: assignment.evidence.note.text,
          translatedNoteText,
          evidenceLocation: geoFixData(assignment.evidence.location),
          photoCapturedAt: photoCapturedAtData(assignment),
        }
      : null;
  // 签到进度卡（#3834，CHK-001/007）：工人已签到、还没交完工证据时，把
  // 验收区要等完工证据才出现的签到时间与定位核对行提前给发单方看。
  // 只在 checkedIn 下发——交了证据后由验收区显示签到距离，同页不出现
  // 两次。签到时间取服务端记录的 checkedInAt（没有定位时也有值，
  // #3834 的 sandcastle:decided），按阅读者语言格式化成展示串再下发
  // （写法同 raisedAtText）。距离行与验收区同一个 helper、同一口径；
  // 坐标是隐私数据（ADR 0017），这里不经 geoFixData、不下发 lat/lng。
  const checkInProgress =
    assignment?.status === "checkedIn"
      ? {
          checkedInAtText:
            assignment.checkedInAt === undefined
              ? null
              : formatDateTime(assignment.checkedInAt, lang),
          checkInDistance: await acceptanceDistanceRow(
            job,
            "checkIn",
            assignment.checkInLocation,
            assignment.checkInDistanceBand,
          ),
        }
      : null;
  // 打回记录（#1614）：本单全部打回按先后下发——Worker 端只看最新一条，
  // Requester 自己的单要能回看每一次的原因和照片。原因按阅读者语言取
  // 译文，逐条串行 await（#806）。照片只下发打回照片 rejections[].
  // photoRefs 的 /photos/<ref>：evidencePhotoRefs 是打回时完工照片的快照
  //（#321），不是打回照片，不下发。没有未放弃的 Assignment 时为空数组。
  const rejections: Array<{
    reason: string;
    reasonLang: string;
    translatedReason?: string;
    rejectedAtText: string;
    photos: Array<{ src: string }>;
  }> = [];
  for (const rejection of assignment?.rejections ?? []) {
    const translatedReason = await translateContent(rejection.reason, lang);
    rejections.push({
      reason: rejection.reason.text,
      reasonLang: rejection.reason.lang,
      // 没有译文时不放键（序列化后与 undefined 同形）。
      ...(translatedReason === undefined
        ? {}
        : { translatedReason }),
      // loader 数据要过 JSON 序列化：打回时间在服务端按阅读者语言格式化
      // 成展示串再下发（写法同质保 Claim 的 raisedAtText）。
      rejectedAtText: formatDateTime(rejection.rejectedAt, lang),
      photos: rejection.photoRefs.map((ref) => ({ src: `/photos/${ref}` })),
    });
  }
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发。
  // #394：open（有 Assignment 时 row.status 已取 Assignment 的）才给
  // 改价 / 取消入口；加价 / 批准 Variation 依赖收款开关（#1993 拆 1/3
  // 起与发布同一口径），入口显隐由 paymentAvailable 下发。
  // 取消 / 过期后的退款金额（#782、#1574、#1872）：Grab 前取消（没有
  // 未放弃的 Assignment）与没人抢、到点过期的单（开工前放弃回 open 的
  // 也算）显示同一张退款卡；Grab 后取消（ADR 0004：Service Fee 不退）
  // 与开工后放弃而过期的单不下发——改由下面的 postGrabCancel 按账本
  // 显示，或只给重新发布的退款提示。金额与分录 id 都由 refundCardAmounts
  // 算（与 My jobs 列表两格同一口径）；每行再按网关结果拆成 Refunded /
  // Refund processing / 终态差额三格（#1875，#2335）：账本记了退款分录、
  // 网关还没退时显示处理中；有差额记录的行不再算处理中（#2335 拍板：
  // 终态，推翻 #1852 的「差额按处理中显示」），差额按 notAutoRefundedCents
  // 下发、页面按「不会自动退回」显示。
  const refundCard = refundCardAmounts(job, assignments, ledger);
  // Grab 后取消的金额卡（#893）：有未放弃的 Assignment 且 Job 已取消
  //（#963 起免责退出的单 Job 同样是 cancelled，自动进来；Abandonment
  // 回 open 的不算）。No-show 后取消的单不算（#2602）：那笔走的是
  // 全额退款（含 Service Fee），postGrabCancelAmounts 只认普通「Refund」
  // 分录、会显示「退款 0」，正确的退款卡由下一张子票补。
  // 金额全部取自账本——批准过 Variation 的单托管净额大于
  // job.price，不能按价格推算；Service Fee 用 row.serviceFeeCents（账本
  // FEE 净额，含追加部分），Grab 后一律不退（ADR 0004）。退回的每笔
  // 分录在 refundLines 里（#1876），下面按网关结果拆成两格金额。
  const postGrabCancelBase =
    row.status === "cancelled" &&
    assignment !== undefined &&
    assignment.noShowAt === undefined
      ? postGrabCancelAmounts(job.id, ledger)
      : null;
  // 开工后放弃（#631）：决定重新发布区要不要退款提示；#1876 起提示按
  // 网关结果区分已退 / 处理中。
  const abandoned = abandonedAfterStart(job, assignments);
  // 开始前放弃退回的 Variation 三项（#3049，#3015 拆 2/4）：分组先算
  //（纯函数，账本已在手，不新增查库），下面按网关结果给每行拆三格。
  const variationRefundGroups = abandonmentVariationRefundGroups(
    job.id,
    ledger,
  );
  // 降价退款行（#3702，REF-007/REF-051）：Grab 前降价立即退差价，写的
  // 两条分录与取消 / 过期的整单退款同 memo（上面的 refundCard 只取每种
  // memo 的最后一条，降价的那几条取不到），按 at 分组前先排除 refundCard
  // 各行指到的分录 id。开工后放弃而过期的单 refundCard 是 null，但放弃
  // 写的退款 memo 带 "(Abandonment)" 后缀、不写同 memo 的整单退款，账本
  // 里同 memo 的只剩降价分录，不用另外排除。
  const priceReductionGroups = priceReductionRefundGroups(
    job.id,
    ledger,
    new Set(
      refundCard === null
        ? []
        : [refundCard.jobPrice, refundCard.serviceFee, refundCard.paymentFee]
            .map((line) => line.ledgerEntryId)
            .filter((id) => id !== undefined),
    ),
  );
  // 网关结果一次查询（#1875、#1876）：退款卡、Grab 后取消卡、开工后
  // 放弃的提示三者互斥，每次请求最多命中一个；#3038 起再加三项——本
  // Job 有可派发的 Guarantee 赔付分录（质保区块要显示赔付金额与退款
  // 状态）、有开始前放弃退回的 Variation 分录（#3049 的退款卡要显示
  // 各行退款状态）、有降价退的差价分录（#3702 的降价退款卡同样按真实
  // 退款状态显示）。命中才查（refunds、shortfalls、parts 三张表各一条
  // SQL，不随全表增长），不命中不查。claims 到下面才查，这里按账本
  // 判断（access.ledger 已在手，不新增查库）；存量分录不派发、不显示
  // 状态，不触发。只按分录 id 配对算金额，网关原始记录（shortfall、
  // paymentIntentId 等）不进 Requester 页面；parts 只留每条分录的合计
  //（#2090）。
  // Dispute 全额退款给 Requester 的分录（#3903，#3902 审核发现）：财务确
  // 认裁决时写入（app/core/dispute.ts），钱要等 refund-dispatch 派发。
  // 全退明细的「工单金额」行原先只看分录金额、确认就写「已退」；现在
  // 与别的退款卡同一口径——按网关结果拆成已退 / 处理中 / 不会自动退
  // 回，有差额记录时同样参与网关外退款抵扣。金额与裁决视图的
  // refundCents 同出这些分录（裁决记录到下面才读，这里只按账本判断）。
  // 每个 Assignment 至多一次全退、只有一条分录；万一有多条，金额取合
  // 计、不配对网关记录（按处理中显示，偏保守）。
  const disputeFullRefundEntries =
    assignment === undefined
      ? []
      : ledger.filter(
          (entry) =>
            entry.jobId === job.id &&
            entry.from === `SECURED:${job.id}` &&
            entry.to === `REQUESTER:${assignment.requesterId}` &&
            entry.memo === "Dispute: Refund Requester",
        );
  const disputeFullRefundLine: RefundCardLine | null =
    disputeFullRefundEntries.length === 0
      ? null
      : {
          cents: disputeFullRefundEntries.reduce(
            (sum, entry) => sum + entry.amount,
            0,
          ),
          ledgerEntryId:
            disputeFullRefundEntries.length === 1
              ? disputeFullRefundEntries[0]!.id
              : undefined,
        };
  const outcomes: GatewayRefundOutcomes =
    refundCard !== null ||
    postGrabCancelBase !== null ||
    abandoned ||
    variationRefundGroups.length > 0 ||
    priceReductionGroups.length > 0 ||
    disputeFullRefundLine !== null ||
    ledger.some(
      (entry) =>
        entry.jobId === job.id && isDispatchableGuaranteePayout(entry),
    )
      ? await (async () => {
          const [{ refunds, shortfalls }, parts] = await Promise.all([
            repo.listGatewayRefundOutcomes([job.id]),
            repo.listGatewayRefundParts([job.id]),
          ]);
          // 还没退到账的 part（#2946、#2975，#3498 起与运营流水共用
          // isSettledRefundPart）不进已退合计，该笔金额由
          // refundLineDisplay 落到处理中
          const partsCentsByEntry = settledPartsCentsByEntry(parts);
          return { refunds, shortfalls, partsCentsByEntry, parts };
        })()
      : { refunds: [], shortfalls: [], partsCentsByEntry: new Map(), parts: [] };
  // 线下转账登记（#3059，5/6）：本 Job 有可派发的 Guarantee 赔付分录才
  // 查（一条 SQL，#1101），不命中不查。与上面的 outcomes 查询分开——
  // 那边对退款卡 / Variation 等也会触发，并进去会给无关 Job 多一次查库。
  // 只按 ledgerEntryId 对回分录，银行参考号等登记明细不下发页面。
  const guaranteeTransfers = ledger.some(
    (entry) => entry.jobId === job.id && isDispatchableGuaranteePayout(entry),
  )
    ? await repo.listGuaranteeOfflineTransfers([job.id])
    : [];
  // 网关外退款抵扣差额（#3127，REF-036，方案 A）：取消前有人在 Stripe
  // 后台对该单的 PaymentIntent 做了退款（origin=external，不挂在退款分
  // 录上），取消后派发按可退余额封顶、只退了剩余部分，其余写成差额
  // 记录——这部分发单方实际已拿回，按行序把各行差额抵扣成「已退」，
  // 抵扣后仍剩的才显示「不会自动退回」，与 Stripe 实际到账、运营 Totals
  // 一致（#3187：Grab 后取消卡与开工后放弃提示同样抵扣；#3850：降价
  // 退款卡同样抵扣，与原退款卡口径一致；#3883：开始前放弃退回的
  // Variation 卡同样抵扣）。只在退款卡、Grab 后取消卡、放弃提示、降价退
  // 款卡或 Variation 退款卡有差额记录时才查（没有差额就没有要抵扣
  // 的，这几张卡都没有的单不查），一次查询、只按本 Job 差额分录的 PI
  //（次数不随全表增长，#1101）。#3903 起全退明细的工单金额行（Dispute
  // 全退分录）有差额记录时同样查。
  const externalByIntent = new Map<string, Cents>();
  if (
    (refundCard !== null ||
      postGrabCancelBase !== null ||
      abandoned ||
      priceReductionGroups.length > 0 ||
      variationRefundGroups.length > 0 ||
      disputeFullRefundLine !== null) &&
    outcomes.shortfalls.length > 0
  ) {
    // 财务已登记的网关外退款（registerExternalRefund，#2093/#2274）会
    // 写 gateway_refunds / gateway_refund_parts，reference 就是退款号，
    // 金额已经算进该行「已退」，不能重复计算。webhook 可能被伪造或金
    // 额偏大：只认 succeeded，每行封顶到本行差额（抵扣函数里做）。
    const alreadyCounted = new Set([
      ...outcomes.refunds.map((record) => record.reference),
      ...outcomes.parts.map((part) => part.reference),
    ]);
    const events = await repo.listExternalGatewayRefundEvents([
      ...new Set(outcomes.shortfalls.map((s) => s.paymentIntentId)),
    ]);
    for (const event of events) {
      if (event.status !== "succeeded" || alreadyCounted.has(event.refundId)) {
        continue;
      }
      externalByIntent.set(
        event.paymentIntentId,
        (externalByIntent.get(event.paymentIntentId) ?? 0) + event.amount,
      );
    }
  }
  // 一条分录 → 抵扣行（#3127/#3187）：三格网关结果 + 该行配对的差额分录
  // PI + 分录 id（#3883，抵扣按分录先后排），写法在退款卡、Grab 后取消
  // 卡、放弃提示、降价退款卡、Variation 退款卡、Dispute 全退的工单金额
  // 行（#3903）六处相同。
  const offsetLine = (line: RefundCardLine): LedgerOrderedRefundLine => ({
    display: refundLineOf(line, outcomes),
    paymentIntentId: shortfallIntentOf(line, outcomes),
    ledgerEntryId: line.ledgerEntryId,
  });
  // 带金额的抵扣行（降价退款卡、Variation 退款卡的每行）：没有分录的
  // 行（某项为 0）没有网关记录、不进分配。
  const offsetLineWithCents = (
    line: RefundCardLine | null,
  ): OffsetCentsLine | null =>
    line === null ? null : { cents: line.cents, ...offsetLine(line) };
  // 网关外退款共用一次分配（#3850、#3883）：降价退款行、取消 / 过期 /
  // 放弃的退款行、开始前放弃退回的 Variation 行可能同时有差额（如降价
  // 退派发失败，运营又在 Stripe 后台把这笔直接退了），同一笔网关外退
  // 款只能抵一处。各卡的行拼成一个列表只调一次抵扣（同一 PI 的额度在
  // 行间递减，#3323），再按构造行序切回各卡。抵扣顺序按分录先后，与
  // 运营侧一致（app/operator/job-ledger.ts：分录时刻正序，同刻按写入
  // 先后）——同一 PI 的额度只够补一处时，两侧落在同一条分录上；各卡在
  // 下面怎么排不影响谁先抵。
  const priceReductionOffsetLines = priceReductionGroups.map((group) => ({
    at: group.at,
    jobPrice: offsetLineWithCents(group.jobPrice),
    serviceFee: offsetLineWithCents(group.serviceFee),
  }));
  const variationOffsetLines = variationRefundGroups.map((group) => ({
    at: group.at,
    amount: offsetLineWithCents(group.amount),
    serviceFee: offsetLineWithCents(group.serviceFee),
    paymentFee: offsetLineWithCents(group.paymentFee),
  }));
  const refundCardOffsetLines =
    refundCard === null
      ? []
      : [
          offsetLine(refundCard.jobPrice),
          offsetLine(refundCard.serviceFee),
          offsetLine(refundCard.paymentFee),
        ];
  const postGrabCancelOffsetLines =
    postGrabCancelBase === null
      ? []
      : postGrabCancelBase.refundLines.map(offsetLine);
  const abandonedOffsetLine = (() => {
    if (!abandoned) return null;
    const line = abandonmentRefundLine(job.id, ledger);
    return line === null ? null : offsetLine(line);
  })();
  // Dispute 全退的工单金额行（#3903）：带金额（页面要显示分录金额与网关
  // 外抵扣额），与各卡同属下面那一次分配。
  const disputeOffsetLine = offsetLineWithCents(disputeFullRefundLine);
  const offsetDisplays = offsetExternalRefundsInLedgerOrder(
    [
      ...priceReductionOffsetLines.flatMap((group) =>
        [group.jobPrice, group.serviceFee].flatMap((line) =>
          line === null ? [] : [line],
        ),
      ),
      ...refundCardOffsetLines,
      ...variationOffsetLines.flatMap((group) =>
        [group.amount, group.serviceFee, group.paymentFee].flatMap((line) =>
          line === null ? [] : [line],
        ),
      ),
      ...postGrabCancelOffsetLines,
      ...(abandonedOffsetLine === null ? [] : [abandonedOffsetLine]),
      ...(disputeOffsetLine === null ? [] : [disputeOffsetLine]),
    ],
    ledger,
    externalByIntent,
  );
  // 按构造行序取回各卡抵扣后的行（抵扣函数一行进一行出、结果按入参
  // 顺序返回）。取的顺序必须与上面构造的顺序相同。
  let offsetAt = 0;
  const nextDisplay = (): RefundLineDisplay => {
    const display = offsetDisplays[offsetAt];
    if (display === undefined) {
      throw new Error("offsetExternalRefundsInLedgerOrder 返回的行数少于输入");
    }
    offsetAt += 1;
    return display;
  };
  // 一条抵扣行下发：金额 + 抵扣后的三格 + externalRefundedCents
  //（#3850、#3883）：网关外退款抵扣额 = 抵扣前后 refundedCents 之差（抵
  // 扣只从「不会自动退回」挪进「已退」，三格之和不变），页面把「已退」
  // 拆成「已退 / 已在 Stripe 直接退回」两格。降价退款卡与 Variation 退
  // 款卡共用。
  const offsetLineView = (line: OffsetCentsLine): OffsetLineView => {
    const display = nextDisplay();
    return {
      cents: line.cents,
      ...display,
      externalRefundedCents:
        display.refundedCents - line.display.refundedCents,
    };
  };
  // 降价退款按网关结果拆三格（#3702，REF-007/REF-051）：每组一次降价，
  // 两行各自拆（写法同下面的 Variation 退款卡），合计是两条分录金额之
  // 和（支付手续费降价不退，ADR 0033 §6）。时间在服务端按阅读者语言格
  // 式化（loader 数据要过 JSON 序列化），atMs 供组件当 React key。
  const priceReductionRefunds = priceReductionOffsetLines.map((group) => {
    return {
      atMs: group.at.getTime(),
      atText: formatDateTime(group.at, lang),
      jobPrice:
        group.jobPrice === null ? null : offsetLineView(group.jobPrice),
      serviceFee:
        group.serviceFee === null ? null : offsetLineView(group.serviceFee),
      totalCents:
        (group.jobPrice?.cents ?? 0) + (group.serviceFee?.cents ?? 0),
    };
  });
  const refund =
    refundCard === null
      ? null
      : (() => {
          // 三行按卡上行序（Job price → Service Fee → Payment Fee）依次
          // 取回抵扣结果（与降价组、Variation 退款卡共用上面那一次分配，
          // 见 offsetDisplays）。没有网关外退款时 externalByIntent 为
          // 空、三行原样返回，与既有行为一致。
          const [jobPrice, serviceFee, paymentFee] = [
            nextDisplay(),
            nextDisplay(),
            nextDisplay(),
          ];
          // 网关外已退合计（#3718，REF-035 方案 A）：每行的抵扣额是抵
          // 扣前后 refundedCents 之差（抵扣只从「不会自动退回」挪进
          // 「已退」，processingCents 不动），三行合计下发给 Refunded
          // 卡拆「平台已退 / 已在 Stripe 直接退回」两行。没有网关外退
          // 款时为 0，卡不显示拆分。
          const externalRefundedCents =
            jobPrice.refundedCents +
            serviceFee.refundedCents +
            paymentFee.refundedCents -
            refundCardOffsetLines.reduce(
              (sum, line) => sum + line.display.refundedCents,
              0,
            );
          return { jobPrice, serviceFee, paymentFee, externalRefundedCents };
        })();
  // 开始前放弃退回的 Variation 三项按网关结果拆三格（#3049）：每组一次
  // 放弃，三行各自拆（写法同上面的退款卡）；金额与分录 id 都取自分组
  //（refundLineDisplay 只拆状态，不动金额），合计是三条分录金额之和，
  // 与拆出的三格之和恒等。时间在服务端按阅读者语言格式化（loader 数据
  // 要过 JSON 序列化），atMs 供组件当 React key。有差额记录的行同样参
  // 与网关外退款抵扣（#3883，口径同上面的降价退款卡：与各卡共用一次分
  // 配、按分录先后抵扣，每行带 externalRefundedCents）——原先这张卡不
  // 参与，运营账本页抵掉的部分在发单方这里仍显示「不会自动退回」。
  const variationAbandonmentRefunds = variationOffsetLines.map((group) => {
    return {
      atMs: group.at.getTime(),
      atText: formatDateTime(group.at, lang),
      amount:
        group.amount === null ? null : offsetLineView(group.amount),
      serviceFee:
        group.serviceFee === null ? null : offsetLineView(group.serviceFee),
      paymentFee:
        group.paymentFee === null ? null : offsetLineView(group.paymentFee),
      totalCents:
        (group.amount?.cents ?? 0) +
        (group.serviceFee?.cents ?? 0) +
        (group.paymentFee?.cents ?? 0),
    };
  });
  // 「已批准 Variation」一节里前任 Assignment 已退款的 Variation 行
  //（#3049 拍板方案 A）：本 Job 中开始前放弃（withdrawn + abandonedAt）
  // 且放弃时刻恰好对上一组退款分录的 Assignment（#3048 写分录与
  // abandonedAt 用同一个 now，分录 at 可能读回字符串，统一过
  // new Date(...)），列出其中 status="approved" 的 Variation 金额
  //（Variation 嵌在 Assignment.variations[]，没有 assignmentId，按
  // abandonedAt 归属）。只下发展示需要的金额；不进当前 Assignment 的
  // approvedVariationCents 与小计（#3014 口径不变）。
  const variationRefundAtMs = new Set(
    variationRefundGroups.map((group) => group.at.getTime()),
  );
  const refundedVariationsOfPriorAssignments = assignments
    .filter(
      (candidate) =>
        candidate.jobId === job.id &&
        candidate.status === "withdrawn" &&
        candidate.abandonedAt !== undefined &&
        variationRefundAtMs.has(new Date(candidate.abandonedAt).getTime()),
    )
    .flatMap((abandonedAssignment) =>
      abandonedAssignment.variations
        .filter((entry) => entry.status === "approved")
        .map((entry) => ({ amountCents: entry.amount })),
    );
  // Grab 后取消卡的退回行按网关结果拆两格加总（#1876）：金额口径仍是
  // 账本分录的合计，多笔分录逐行配对后相加。有网关外退款时按行序抵扣
  //（#3187，同上面的退款卡；#3850 起与各卡共用一次分配、按分录先后抵
  // 扣，见上面的 offsetDisplays）。只下发金额数字（loader 数据要过 JSON
  // 序列化）。
  const postGrabCancel = (() => {
    if (postGrabCancelBase === null) return null;
    let refundedCents = 0;
    let processingCents = 0;
    let notAutoRefundedCents = 0;
    for (const display of postGrabCancelOffsetLines.map(() => nextDisplay())) {
      refundedCents += display.refundedCents;
      processingCents += display.processingCents;
      notAutoRefundedCents += display.notAutoRefundedCents;
    }
    return {
      refundCents: postGrabCancelBase.refundCents,
      callOutFeeCents: postGrabCancelBase.callOutFeeCents,
      serviceFeeCents: row.serviceFeeCents,
      // 支付手续费 Grab 后不退（ADR 0033 §6，#3020）：取账本 PAYMENT_FEE
      // 净额（netForJob），含批准 Variation 时补付的 "Variation Payment
      // Fee"——不能用 row.paymentFeeCents（只认 memo 恰为 "Payment Fee"
      // 的发布时分录），否则批准过 Variation 的单少写不退的金额。
      paymentFeeCents: netForJob(job.id, ledger).paymentFeeNet,
      refundedCents,
      processingCents,
      notAutoRefundedCents,
    };
  })();
  // 开工后放弃的退款提示（#1876，#2335）：网关还在退（processingCents
  // 大于 0）提示处理中；有差额记录（终态，#2335 拍板：推翻 #1852 的
  // 「差额按处理中显示」）提示 partial，把已退与差额两个金额一并下发，
  // 页面按「不会自动退回」写；退完（两格都是 0 且没有差额）才恢复
  // 「已退回」。没有退款分录（托管净额 0）同样按已退处理——没有钱
  // 在途，不夸大成处理中。
  const abandonedAfterStartHint = (() => {
    if (!abandoned) return null;
    // 退款分录上面已取过一次（abandonedOffsetLine），不重复扫账本。
    if (abandonedOffsetLine === null) {
      return {
        status: "refunded" as const,
        refundedCents: 0,
        notAutoRefundedCents: 0,
      };
    }
    // 有网关外退款时同样抵扣（#3187，方案与口径同上面的退款卡；#3850
    // 起与各卡共用一次分配、按分录先后抵扣，见上面的 abandonedOffsetLine
    // 与 offsetDisplays）
    const display = nextDisplay();
    let status: "refunded" | "processing" | "partial";
    if (display.processingCents > 0) {
      status = "processing";
    } else if (display.notAutoRefundedCents > 0) {
      status = "partial";
    } else {
      status = "refunded";
    }
    return {
      status,
      refundedCents: display.refundedCents,
      notAutoRefundedCents: display.notAutoRefundedCents,
    };
  })();
  // Dispute 全额退款的工单金额行（#3903）：抵扣结果最后一个取（上面入
  // 参里排最后），分录金额 + 抵扣后的三格 + externalRefundedCents，形状
  // 与 Variation 退款卡的每行相同。只在裁决视图是「全退已结案」时下发，
  // 到下面 disputeView 算出后再定。
  const disputeJobAmountLine =
    disputeOffsetLine === null ? null : offsetLineView(disputeOffsetLine);
  // 开工后放弃提示里不退的支付手续费（ADR 0033 §6，#3020）：同 Grab 后
  // 取消卡，取账本 PAYMENT_FEE 净额——放弃前可能批准过 Variation，补付的
  // "Variation Payment Fee" 一样不退。没有开工后放弃时 null。
  const abandonedPaymentFeeCents = abandoned
    ? netForJob(job.id, ledger).paymentFeeNet
    : null;
  // 发布时金额（#695 拆 4d-4，#1412）：Grab 前取消的单显示发布那一刻的
  // Job 价格与 Service Fee，让 Requester 看到「当初付了多少」。条件不能
  // 只看 refundCard：没人抢、到点过期的单也有退款卡（#1574），不在本票
  // 范围，下发 null；Grab 后取消（有未放弃的 Assignment）refundCard 本来
  // 就是 null。金额取数见 originalAmountsFor——付款记录优先（改价不改它），
  // 账本回落。只在 Grab 前取消的单多查这一次 getJobPayment，其他状态
  // 不查；查不到记录也查不到分录时下发 null，页面不渲染这张卡。
  const originalAmounts =
    job.status === "cancelled" && refundCard !== null
      ? originalAmountsFor(job.id, await repo.getJobPayment(job.id), ledger)
      : null;
  // Grab 后取消的预估金额（#784）：只在 Assignment 处于 grabbed /
  // checkedIn，或已判 No-show（#2602：withdrawn + noShowAt 的当前
  // Assignment，Job 还停在 grabbed）时下发；open 时确认块照旧用 Job
  // 价格 / Service Fee 两行，金额为 null。金额与 Core 的 cancelJob
  // （Grab 后分支）用同一个函数 postGrabCancelSplit（#2810，不各算
  // 一遍）：托管净额按账本算（批准过 Variation 的单净额大于
  // job.price，不能按价格推算），Call-out Fee 只在 Assignment 仍是
  // checkedIn 时可能非零（Time Window 内带定位签到，按净额封顶），
  // 余额退回。No-show 时全额退：Call-out Fee 恒为 0（Worker 没
  // Check-in），Service Fee 的净额另下发给确认块的两行金额（ADR 0004
  // 分开展示）。不要复用 postGrabCancel——那是取消之后从账本分录汇总
  // 的结果，不能当取消前的预估。
  // Dispute 记录（#824）：只对有 Assignment 的单读一次（Disputes 以
  // assignmentId 为主键）。上面的 No-show 撤销标记（#2734）与下面的
  // 评分、自拍窗口、裁决状态视图共用这一条，不重复读。
  const disputeRecord =
    assignment === undefined
      ? undefined
      : await getServerDisputes().get(assignment.id);
  // No-show 误判成立（#2734）：当前 Assignment 被判 No-show、记录是
  // noShow 行且裁定为 noShowOverturned 时，裁定时刻取 resolvedAt。
  // 写法同 Worker 页（#2729）；维持裁定或未裁定保持 undefined。
  const noShowOverturnedAt =
    assignment !== undefined &&
    assignment.noShowAt !== undefined &&
    disputeRecord?.kind === "noShow" &&
    disputeRecord.noShowVerdict === "noShowOverturned" &&
    disputeRecord.resolvedAt !== undefined
      ? disputeRecord.resolvedAt
      : undefined;
  const cancelNoShow =
    job.status === "grabbed" &&
    assignment !== undefined &&
    assignment.status === "withdrawn" &&
    assignment.noShowAt !== undefined;
  const cancelGrabbed =
    cancelNoShow || row.status === "grabbed" || row.status === "checkedIn";
  const cancelCheckedIn = row.status === "checkedIn";
  const cancelNets = cancelGrabbed ? netForJob(job.id, ledger) : null;
  const cancelSecuredNet = cancelNets?.securedNet ?? null;
  const cancelFeeNetCents = cancelNets?.feeNet ?? null;
  // No-show 弹窗的第三行（#3020）：支付手续费净额，No-show 全退（ADR 0033 §6）。
  const cancelPaymentFeeNetCents = cancelNets?.paymentFeeNet ?? null;
  const cancelSplit =
    cancelGrabbed && assignment !== undefined && cancelSecuredNet !== null
      ? postGrabCancelSplit(job, assignment, cancelSecuredNet)
      : null;
  const cancelCallOutFeeCents = cancelSplit?.callOutFee ?? null;
  const cancelRefundCents = cancelSplit?.refund ?? null;
  // No-show 卡片（#2603）：当前 Assignment 已判 No-show 且 Job 仍是
  // grabbed 时下发（cancelNoShow 为真时 noShowAt 必有值；取消后 Job 是
  // cancelled，卡片不再出现）。判定时间与自动取消时限在服务端按阅读者
  // 语言格式化成展示串再下发（loader 数据要过 JSON 序列化，写法同打回
  // 记录的 rejectedAtText）；自动取消时限只做展示，真到期由 #2553 的
  // 调度进程取消。退款金额用 cancelNets 的两笔净额（netForJob，与
  // #2602 确认框同一口径）。
  const noShowOverturned = noShowOverturnedAt !== undefined;
  // 误判成立（#2734）时完整卡数据置 null：卡片只显示撤销标记、裁定时间
  // 与时间线，时限、退款金额和按钮都不再下发。
  const noShowAt =
    cancelNoShow && !noShowOverturned ? assignment?.noShowAt : undefined;
  const noShow =
    noShowAt === undefined
      ? null
      : {
          noShowAtText: formatDateTime(noShowAt, lang),
          autoCancelAtText: formatDateTime(noShowAutoCancelAt(noShowAt, job), lang),
          refundCents: cancelRefundCents ?? 0,
          serviceFeeCents: cancelFeeNetCents ?? 0,
          // 支付手续费净额（netForJob，不新算）：No-show 全退（ADR 0033
          // §6），卡片与取消退款卡一样列出这一行；为 0（旧快照平台承担）
          // 时页面不渲染该行。
          paymentFeeCents: cancelPaymentFeeNetCents ?? 0,
        };
  // No-show 取消后的说明（#2684）：Job 已取消（手动取消与 #2553 的自动
  // 取消落库后都是 cancelled，ADR 0022：价格与 Service Fee 全额退款）
  // 且当前 Assignment 就是那条已判 No-show 的 withdrawn 记录时，卡片
  // 继续显示标题与判定时间，再加一句「本单已取消，将全额退还」。重新放出
  // 后 Job 回 open，那条记录在被新 Grab 取代之前仍是「当前 Assignment」，
  // 所以条件必须限定 cancelled（#2660：完整卡片消失，按钮与时限不再
  // 出现）。只下发拼好的展示文字，不下发 workerId、名字、手机号。
  const noShowCancelledAtText =
    !noShowOverturned &&
    job.status === "cancelled" &&
    assignment !== undefined &&
    assignment.status === "withdrawn" &&
    assignment.noShowAt !== undefined
      ? formatDateTime(assignment.noShowAt, lang)
      : null;
  // 重新放出、还没人再 Grab 的说明（#2687 拍板）：Job 回 open 且当前
  // Assignment 是带 noShowAt 的 withdrawn 记录时，No-show 卡片退化为
  // 一张精简说明卡——只有标题与判定时间，没有时限、退款和任何按钮，
  // 也不显示工人名字。再次 Grab 后当前 Assignment 换成新那条，条件
  // 自然不成立。同 #2684 只下发展示文字，不下发 workerId。
  const noShowReopenedAtText =
    !noShowOverturned &&
    job.status === "open" &&
    assignment !== undefined &&
    assignment.status === "withdrawn" &&
    assignment.noShowAt !== undefined
      ? formatDateTime(assignment.noShowAt, lang)
      : null;
  // 误判成立（#2734）：卡片在三种 Job 状态（grabbed / cancelled /
  // open）下都换成撤销卡——只显示标记、裁定时间一行与时间线（No-show
  // 节点 + 申诉成立节点）。节点标签在服务端按阅读者语言拼成串再下发
  //（noShowTimelineItems 只收字符串，loader 数据要过 JSON 序列化）；
  // 时间线本身由共用纯函数编排（三方详情页同一套）。
  const noShowOverturnedAtText =
    noShowOverturnedAt !== undefined
      ? formatDateTime(noShowOverturnedAt, lang)
      : null;
  const noShowTimeline: TimelineItem[] | null =
    noShowOverturnedAt === undefined || assignment?.noShowAt === undefined
      ? null
      : noShowTimelineItems(
          { noShowAt: assignment.noShowAt, overturnedAt: noShowOverturnedAt },
          lang,
          {
            noShow: t(lang, "requester.jobDetail.noShow.timelineNode"),
            appealUpheld: t(
              lang,
              "requester.jobDetail.noShow.timelineNode.appealUpheld",
            ),
          },
        );
  // 重新放出（#2660，ADR 0022）：已判 No-show 且门槛满足（Time Window
  // 剩余 ≥ 宽限 + 60 分钟路程，#2533 已拍板）时 No-show 卡片里才给
  // 「重新放出」按钮；差 1 分钟时按钮不显示，强行 POST 由 action 侧的
  // Core 门槛拒绝。查询走命令层（onBehalfOf 的解析与 cancelJob 同口径，
  // Organization 名义任何 Member 都放行——放出不动钱），只在 cancelNoShow
  // 时多这一次只读查询。
  // 误判成立（#2734）时不查：撤销卡没有任何操作，重新放出的门槛查询
  // 可以整个跳过（查库只会更少）。
  const canReopen = cancelNoShow && !noShowOverturned
    ? await commandsFor(
        user,
        getServerMarketplace(),
        getServerOrganizations(),
      ).canReopenAfterNoShow(job.id, { onBehalfOf: access.onBehalfOf })
    : false;
  // 延长重新放出（#2706）：门槛不满足但延长到 earliestEnd（now + 宽限
  // + 60 分钟路程）就满足时，No-show 卡片给「延长到 X 之后即可重新
  // 放出」提示与结束时间输入框；延长到上限（原结束时间 + 12 小时，
  // #2533）也不够时只给「最多只能延长到 Y」提示。X 与上限都用 Core 的
  // 时钟算（与 canReopen 同一套取数与权限判定），route 不另外用
  // new Date() 判门槛；每个页面请求只多这一次固定查询。
  const reopenOptions = cancelNoShow && !noShowOverturned
    ? await commandsFor(
        user,
        getServerMarketplace(),
        getServerOrganizations(),
      ).reopenOptionsAfterNoShow(job.id, { onBehalfOf: access.onBehalfOf })
    : undefined;
  const reopen = reopenCardData(reopenOptions, canReopen, lang);
  // Variation 展示数据（#602）：全部从 repo / ledger 现算，不留进程内
  // 状态（多实例部署）。只下发展示需要的字段；超时判定与 action 同源
  // 用 new Date()（生产时钟，见 marketplace.server.ts）。
  const latestVariation = assignment?.variations.at(-1) ?? null;
  const variation: {
    amount: number;
    noteText: string;
    noteLang: string;
    noteEn?: string;
    translatedNote?: string;
    status: VariationStatus;
  } | null =
    latestVariation === null
      ? null
      : {
          amount: latestVariation.amount,
          noteText: latestVariation.note.text,
          // 原文不是英文时带英文版本（#809 拆 3/3）：有约束力的版本，
          // 待批准卡片的主文字显示它并标注「以英文版本为准」。
          noteLang: latestVariation.note.lang,
          ...(latestVariation.noteEn === undefined
            ? {}
            : { noteEn: latestVariation.noteEn }),
          // 满 2 小时的 pending 按规则视为拒绝；调度推进前库里仍是
          // pending，这里按「已拒绝」展示，免得页面什么都不显示（#602 验收）。
          status:
            latestVariation.status === "pending" &&
            assignment !== undefined &&
            isVariationExpired(assignment, new Date())
              ? "rejected"
              : latestVariation.status,
        };
  // 页面上这条 Variation 的序号（#602 验收）：批准 / 拒绝表单带回，
  // action 比对当前最后一条，页面过期时不会按另一条新提的金额扣款。
  const variationIndex =
    assignment === undefined ? null : assignment.variations.length - 1;
  const variationActionable =
    assignment !== undefined &&
    assignment.status === "checkedIn" &&
    hasPendingVariation(assignment) &&
    !isVariationExpired(assignment, new Date());
  // 待批准 Variation 说明的原文译文（#809 拆 3/3）：只在待批准卡片会
  // 显示说明时才翻译。有英文版本且阅读者语言是 en 时不翻——提出时缓存
  // 的译文基本等于 noteEn，展开后英文会出现两遍；没有 noteEn 时照旧
  // （同语言自然返回 undefined）。串行 await（#806 的决定）。
  if (
    variationActionable &&
    variation !== null &&
    !(variation.noteEn !== undefined && lang === "en")
  ) {
    variation.translatedNote = await translateContent(
      { text: variation.noteText, lang: variation.noteLang },
      lang,
    );
  }
  // 没有 Category 快照的旧单算不出追加 Service Fee（批准也必然失败）：
  // null，页面只渲染「拒绝」。
  const pendingVariationFeeCents =
    variationActionable &&
    assignment !== undefined &&
    job.category !== undefined
      ? variationServiceFee(
          assignment.variations[assignment.variations.length - 1].amount,
          job.category.serviceFeeRate,
        )
      : null;
  // 待批准补付的支付手续费（#2994，ADR 0033 §6）：算法照 approveVariation
  //（acceptance 的批准路径）——基数是追加金额 + 追加 Service Fee，比例与
  // 固定额都收。快照没有 paymentFeeRate 时 null（旧单批准也必然收 0，
  // 照父票 sandcastle:decided：这一行不显示、合计两项）；费率为 0/0 时
  // 算出 0，卡片同样不显示这一行（与价格区「为 0 不显示」一致）。
  const pendingVariationPaymentFeeCents =
    pendingVariationFeeCents !== null &&
    assignment !== undefined &&
    job.category?.paymentFeeRate !== undefined
      ? paymentFeeFor(
          assignment.variations[assignment.variations.length - 1].amount +
            pendingVariationFeeCents,
          job.category.paymentFeeRate,
        )
      : null;
  const approvedVariationCents = (assignment?.variations ?? [])
    .filter((entry) => entry.status === "approved")
    .reduce((sum, entry) => sum + entry.amount, 0);
  // 上面这些 Variation 的批准时刻集合（#3014）：账本分录没有
  // assignmentId，靠时间归属——confirmTopUp 的时钟只读一次，分录 at
  // 与 respondedAt 是同一个 now（jobs.ts「时钟只读一次」）。respondedAt
  // 经 jsonb 存取可能是字符串，统一过 new Date(...)。
  const approvedVariationAtMs = new Set(
    (assignment?.variations ?? [])
      .filter(
        (entry): entry is typeof entry & { respondedAt: Date } =>
          entry.status === "approved" && entry.respondedAt !== undefined,
      )
      .map((entry) => new Date(entry.respondedAt).getTime()),
  );
  // 已收的追加 Service Fee（#3014 起只算当前 Assignment）：本 Job 账本
  // 里 memo "Variation Service Fee" 且汇入 FEE、批准时刻在上面集合里的
  // 合计——与追加金额同一批 Variation，前一个 Assignment（放弃前）批的
  // 不算（那笔不延续到新 Assignment：A2 验收只付 job.price + A2 追加）。
  // 过滤写法同上面的退款区。
  const variationServiceFeeCents = ledger
    .filter(
      (entry) =>
        entry.jobId === job.id &&
        entry.memo === "Variation Service Fee" &&
        entry.to === "FEE" &&
        approvedVariationAtMs.has(entry.at.getTime()),
    )
    .reduce((sum, entry) => sum + entry.amount, 0);
  // 全单的追加 Service Fee：只给发布 Service Fee 的净额用——
  // row.serviceFeeCents 是全单合计，减数也得是全单口径，前一个
  // Assignment 的追加才不会混进价格区的发布 Service Fee（ADR 0004
  // 分列展示）。开始前放弃已从 FEE 退回前任 Assignment 的追加 Service
  // Fee（#3048）：row.serviceFeeCents 是 FEE 净额、已扣掉这笔，减数也
  // 按净额（收 − 放弃退款），否则发布 Service Fee 被多减一次。
  const allVariationServiceFeeCents = ledger
    .filter((entry) => entry.jobId === job.id)
    .reduce((sum, entry) => {
      if (entry.memo === "Variation Service Fee" && entry.to === "FEE") {
        return sum + entry.amount;
      }
      if (
        entry.memo === ABANDONMENT_VARIATION_SERVICE_FEE_MEMO &&
        entry.from === "FEE"
      ) {
        return sum - entry.amount;
      }
      return sum;
    }, 0);
  // 已收的追加支付手续费（#3012，D3：每笔 Variation Top-up 单独收；
  // #3014 起只算当前 Assignment，时刻归属同上面）：本 Job 账本里 memo
  // 恰为 "Variation Payment Fee" 且汇入 PAYMENT_FEE 的合计——按实际
  // 已收，不按当前费率重算。过滤写法同 job-rows 的
  // paymentFeeCollectedCents，只换 memo（价格区 "Payment Fee" 与退款
  // "Refund Payment Fee" 是别的 memo，精确比对自然排除）。旧快照批准时
  // paymentFee 为 0、不写分录，求和为 0、页面不显示这一行。
  const variationPaymentFeeCents = ledger
    .filter(
      (entry) =>
        entry.jobId === job.id &&
        entry.memo === "Variation Payment Fee" &&
        entry.to === PAYMENT_FEE_ACCOUNT &&
        approvedVariationAtMs.has(entry.at.getTime()),
    )
    .reduce((sum, entry) => sum + entry.amount, 0);
  // 本方（Requester）对这张 Assignment 的评分（#591、#850）：可评口径
  // 复用 Core 的 isRatable——Acceptance 通过或 Dispute 结案（resolvedAt
  // 已设）都可评，只提交裁决不算（GLOSSARY「Rating」），路由不另写一套。
  // disputeRecord 已在上面（No-show 撤销标记，#2734）读过一次，这里复用。
  // canRate 为假时连分都不查（「只提交裁决」不下发分数）；只下发数字——
  // 不把 Rating 对象（raterId / rateeId）展开下发，页面只需要「已评分 N」。
  const canRate = assignment !== undefined && isRatable(assignment, disputeRecord);
  const myRating = canRate
    ? ((await repo.getRating(assignment.id, "requester"))?.score ?? null)
    : null;
  // 对接单 Worker 的 Favorite / Block 标记（#739）：有未放弃 Assignment 的
  // 单才有这张卡（canMarkWorker，布尔开关 + 可空值的写法同 canRate /
  // myRating），Grab 后取消的单（Assignment withdrawn 但未放弃）也算。
  // #2687：口径换成列表行的 currentAssignmentForRow——重新放出、还没人
  // 再 Grab（Job open、当前是带 noShowAt 的 A1）时没有「对接的 Worker」，
  // 卡片连同头像一起不显示；再次 Grab 后指向 A2。
  // 标记每次请求现查、不缓存（多实例部署）；不下发 workerId 或其他
  // Worker 信息（例外是下面的头像与会说的语言）。owner 是工单所属方
  // （个人单是会话用户，企业单是 orgId，#3708）。
  const canMarkWorker = workerAssignment !== undefined;
  // Worker 头像（#2522，ADR 0021「头像的可见窗口」）：ADR 0013 / #739 /
  // #874 下 Requester 页不暴露 Worker 身份，头像与「会说的语言」是仅有的
  // 两个例外，都只下发展示所需的最小数据（拼好的 /photos/<selfieRef>、
  // 排好序的语言 id 数组），不带 workerId 或名字。窗口判断与 /photos 的
  // 自拍授权复用同一个 selfieWindowOpen，用同一条未放弃的 Assignment 和
  // 同一个 disputeRecord；窗口关着（含 withdrawn 但未放弃的单）就不查
  // 核验记录。#2687：随 canMarkWorker 一起换 workerAssignment 口径。
  const workerAvatarSrc =
    workerAssignment !== undefined &&
    selfieWindowOpen(workerAssignment, disputeRecord?.resolvedAt, new Date())
      ? await loadWorkerAvatarSrc(
          getServerIdentityVerificationStore(),
          workerAssignment.workerId,
        )
      : null;
  // 会说的语言（#2814，UAT 第四轮 Q4）：语言不是身份信息（用户 2026-12-25
  // 在 #2814 确认），只在有对接 Worker 卡片时查资料（canMarkWorker 同口径，
  // 不另外查库），按 SPOKEN_LANGUAGE_IDS 顺序排好再下发（不依赖存储顺序）；
  // 显示名在界面按语言字典取，loader 只发 id。没接单（或重新放出后没人
  // 再 Grab）时值为 null，页面不渲染这一行。
  const workerProfile =
    workerAssignment === undefined
      ? undefined
      : await repo.getWorkerProfile(workerAssignment.workerId);
  const workerSpokenLanguages =
    workerProfile === undefined
      ? null
      : SPOKEN_LANGUAGE_IDS.filter(
          (id) => (workerProfile.spokenLanguages ?? []).includes(id),
        );
  // 页面过期防护（PROJECT.md「防页面过期」）：页面不显示是哪位 Worker，
  // 原 Worker 放弃、别人重新接单后，旧页面上的按钮会落到新接单的人身上。
  // 表单带回本单 Assignment 的条数（每次 Grab 新增一条，放弃的旧记录
  // 保留），action 比对不一致就 409；条数不暴露 Worker 身份，写法同
  // variationIndex。
  const markWorkerSeq = assignments.filter((a) => a.jobId === job.id).length;
  // #3708：读工单所属方的标记（个人单 owner 是 user.id，企业单是
  // orgId）。detail 带 markedBy，供 canChangeWorkerMark 判断；workerMark
  // 仍只下发 kind，标记人的 userId 不出 loader。
  const mark =
    workerAssignment === undefined
      ? undefined
      : await repo.getRequesterMarkDetail(
          access.onBehalfOf ?? user.id,
          workerAssignment.workerId,
        );
  const workerMark = mark?.kind ?? null;
  // 能不能改、撤这条标记（#3708，#3662 的口径）：个人单总能；企业单
  // 要 Org Admin、或还没有标记（成员可新建）、或这条就是自己标的
  // （markedBy 为 NULL 的旧行算别人做的）。不能改时页面不渲染改写和
  // 撤销入口；命令层不信任这里的判断，仍会现查成员角色与归属。
  const canChangeWorkerMark =
    access.onBehalfOf === undefined ||
    access.member?.role === "admin" ||
    mark === undefined ||
    mark.markedBy === user.id;
  // 全退的退款构成（#3773）要按发布快照判断两项费用是否「不收」，把
  // 本 Job 的 Category 快照一起传进去（没有快照的旧单是 undefined）。
  const disputeView =
    assignment === undefined
      ? null
      : requesterDisputeView(assignment, disputeRecord, ledger, job.category);
  const dispute = disputeView !== null && disputeView.kind !== "none"
    ? disputeView
    : null;
  // 全退明细的工单金额行只跟「全退已结案」的裁决视图一起下发（#3903）。
  // 独立 key、不并进 dispute：裁决视图只描述裁决结果，网关结果另走。
  const disputeJobAmountRefund =
    disputeView !== null &&
    disputeView.kind === "resolved" &&
    disputeView.verdictKind === "refundRequester"
      ? disputeJobAmountLine
      : null;
  // 质保区块（#1542，#1484 拆 1/2；#1543，拆 2/2 补上完整历史）：只对
  // 已验收（status === "accepted"）且有质保的 Job 下发——以资金类裁决结
  // 案的单状态是 disputed，不进质保期；到期日取自 Job 发布时的 Category
  // 快照（口径同 Worker 详情页，#329），无质保为 null（页面不渲染区块）。
  // 列出这个 Assignment 的全部 Claim（含已结束的），按发起时间倒序：
  // listByAssignment 每次请求只查 1 次，不随 Claim 数量增长。发起表单的
  // 规则同 #1685 的 Core（#1699）：看有没有挡住再发起的 Claim——
  // RAISE_BLOCKING_CLAIM_STATUSES 比「未结束」多 reassigned（另派返修
  // 进行中也不给发），查回来在内存里判断。只下发
  // 格式化好的串、状态、id（只给列表项当 React key）、canRaise，和 #1978
  // 起逐条 Claim 的 Dispute 状态（dispute / canRaiseDispute）：不带
  // Date、workerId、requesterId、assignmentId 或整条 Claim（loader 数据
  // 要过 JSON 序列化）。「现在」用生产时钟 new Date()（同上面 Variation
  // 的过期判断）；提交时是否仍在期内由 action 调 Core 再判一次。
  const acceptedAssignment =
    assignment !== undefined &&
    assignment.status === "accepted" &&
    assignment.acceptedAt !== undefined
      ? assignment
      : undefined;
  // TS 不能从上面三元的条件里收窄属性：acceptedAt 单独取出来再判空。
  const acceptedAt = acceptedAssignment?.acceptedAt;
  const warrantyDayKey =
    acceptedAt === undefined
      ? null
      : warrantyEndsAt(acceptedAt, job.category?.warrantyDays);
  // 质保期过了也可能有未结束的 Claim（期内提出、Worker 还在返修），所以
  // 只要进了质保期就查，不按是否在期内短路。
  const assignmentClaims =
    acceptedAssignment === undefined || warrantyDayKey === null
      ? []
      : await getServerWarrantyClaimStore().listByAssignment(
          acceptedAssignment.id,
        );
  // 质保期 Dispute（#1978，#1335 拆 1/2）：每次请求与 Claim 一样一次查回
  //（listDisputesByAssignment，不随 Claim 数量增长），按 claimId 建 Map，
  // 逐条 Claim 判断有没有 Dispute、还在等裁决。
  const assignmentDisputes =
    acceptedAssignment === undefined || warrantyDayKey === null
      ? []
      : await getServerWarrantyClaimStore().listDisputesByAssignment(
          acceptedAssignment.id,
        );
  const disputeByClaim = new Map(
    assignmentDisputes.map(({ dispute, claim }) => [claim.id, dispute]),
  );
  const openClaim = assignmentClaims.find((claim) =>
    RAISE_BLOCKING_CLAIM_STATUSES.includes(claim.status),
  );
  // 「还在质保期内」按页面加载时刻算（生产时钟 new Date()，同上面的
  // Variation 过期判断）；提交时是否仍在期内由 action 调 Core 再判一次。
  // 发起 Dispute 的表单按它逐条 Claim 下发 canRaiseDispute。
  const warrantyActiveNow =
    acceptedAt !== undefined &&
    isWithinWarranty(acceptedAt, job.category?.warrantyDays, new Date());
  // 新的在前：store 按写入顺序返回，这里按发起时间倒序（同刻按 id，
  // 比较写法同 app/requester/job-rows.ts）。说明是用户内容：原文下发，
  // 译文按阅读者语言算（#807），逐条串行 await（#806 的决定）。
  // Guarantee 赔付对回 Claim（#3038）：一次算完（分录已在手的 ledger
  // 里按 jobId 过滤，不新增查库），下面只按 claimId 取。
  const guaranteeRefunds = guaranteeRefundsOf(
    assignmentClaims,
    ledger,
    outcomes,
    guaranteeTransfers,
  );
  const claimViews: WarrantyClaimView[] = [];
  for (const claim of [...assignmentClaims].sort(
    (a, b) =>
      b.raisedAt.getTime() - a.raisedAt.getTime() ||
      a.id.localeCompare(b.id),
  )) {
    const translated = await translateContent(claim.description, lang);
    // 另派返修（reassigned，#1595）要看最新返修单是否已提交：只对
    // reassigned 的 Claim 逐条取，次数以这一单的 Claim 数为上限，不随全表
    // 增长（没有按 assignment 批量取返修单的方法；listRepairsByWorker /
    // listRepairsByStatuses 会随全表增长，不能用）。
    const repair =
      claim.status === "reassigned"
        ? await getServerWarrantyClaimStore().getRepairByClaim(claim.id)
        : undefined;
    const repairSubmitted =
      claim.status === "reassigned" && repair?.status === "submitted";
    // 这张 Claim 的质保期 Dispute（#1978）：有记录就下发 { pending }——
    // 「等待裁决」按 Dispute 存在且 resolvedAt 为空判断，不看 Claim 状态
    //（有 Dispute 时 Claim 仍是 refused）；「等待裁决」之外（没有记录）
    // 是 null。canRaiseDispute 的口径同 Core 的 raiseDispute（#432 决定
    // 2A）：refused / timedOut、还在质保期内、还没有 Dispute。
    const claimDispute = disputeByClaim.get(claim.id) ?? null;
    // 返修凭证（#2804）：原 Worker 已提交返修（repairSubmitted）的 Claim
    // 在确认按钮上方显示 Worker 交的照片和说明。是否带只看状态与照片
    // refs——另派返修已提交的 reassigned 也能确认，但它没有照片，不出现
    // 这一块；旧数据（input 必填之前）repairPhotoRefs 是 []。说明的译文
    // 排在 Claim 说明之后串行 await（#806），有说明才调用，不新增查库。
    const hasRepairEvidence =
      claim.status === "repairSubmitted" && claim.repairPhotoRefs.length > 0;
    const translatedRepairNote =
      hasRepairEvidence && claim.repairNote !== undefined
        ? await translateContent(claim.repairNote, lang)
        : undefined;
    claimViews.push({
      id: claim.id,
      descriptionText: claim.description.text,
      // 没有译文时不放键（序列化后与 undefined 同形）。
      ...(translated === undefined
        ? {}
        : { translatedDescriptionText: translated }),
      raisedAtText: formatDateTime(claim.raisedAt, lang),
      status: claim.status,
      displayStatus: repairSubmitted ? "reassignedRepairSubmitted" : claim.status,
      canConfirm: claim.status === "repairSubmitted" || repairSubmitted,
      // 返修凭证（#2804）：只在带照片时下发；说明有原文（lang 是原文
      // 语言）、没有译文时不放 translated。
      ...(hasRepairEvidence
        ? {
            repairPhotos: claim.repairPhotoRefs.map((ref) => ({
              src: `/photos/${ref}`,
            })),
            repairNote:
              claim.repairNote === undefined
                ? null
                : {
                    lang: claim.repairNote.lang,
                    original: claim.repairNote.text,
                    ...(translatedRepairNote === undefined
                      ? {}
                      : { translated: translatedRepairNote }),
                  },
          }
        : {}),
      dispute:
        claimDispute === null
          ? null
          : {
              pending:
                claimDispute.resolvedAt === undefined,
            },
      canRaiseDispute:
        (claim.status === "refused" || claim.status === "timedOut") &&
        warrantyActiveNow &&
        claimDispute === null,
      // Guarantee 赔付（#3038）：只有 guaranteed 行下发；没对上分录
      // （如旧种子里漏了分录）是 null，页面兜底用原状态文案。
      ...(claim.status === "guaranteed"
        ? { guaranteeRefund: guaranteeRefunds.get(claim.id) ?? null }
        : {}),
    });
  }
  // 本单剩余 Guarantee 额度（#3320）：Worker 到手价 − 该 Job 已赔合计
  // （GUARANTEE → REQUESTER / PAYABLE:* 分录，含平台出资返修）。进行中
  // 返修费不算：有进行中返修单时 Claim 是 reassigned，已被 openClaim 挡
  // 住（canRaise false），表单本来就不出现。额度用尽只隐藏表单并说明
  // 原因——提交时 Core 用同一个 isGuaranteeExhausted 拒绝（#3647）。
  const guaranteeCap = workerPayableOnAcceptance(
    job.price,
    acceptedAssignment?.variations ?? [],
  );
  const guaranteePaid = guaranteePaidForJob(ledger, job.id);
  // 额度用尽只在质保期内才算原因：质保期已过时仍显示「质保期已结束」。
  const inWarranty =
    acceptedAt !== undefined &&
    isWithinWarranty(acceptedAt, job.category?.warrantyDays, new Date());
  const warranty =
    acceptedAssignment === undefined || warrantyDayKey === null
      ? null
      : {
          endsOnText: formatDayKey(warrantyDayKey, lang),
          canRaise:
            inWarranty &&
            openClaim === undefined &&
            !isGuaranteeExhausted(guaranteeCap, guaranteePaid),
          guaranteeExhausted:
            inWarranty && isGuaranteeExhausted(guaranteeCap, guaranteePaid),
          claims: claimViews,
        };
  // 待补付（#2124，ADR 0018）：open 的单才有——补付期间 Job 仍按旧价
  // 开放、可抢；Grab 后（row.status 已取 Assignment 的）页面不再显示
  // 待补付与付款链接，库里留着的 pending Top-up 由到账 / 退款流程照常
  // 推进。一次 getTopUpsByJobIds 查回（#1101：不按全表逐个查），只挑
  // Price Change 加价那一笔（ADR 0018：一次只有一笔 pending）。
  const pendingPriceChangeTopUp =
    row.status === "open"
      ? ((await repo.getTopUpsByJobIds([job.id]))
          .get(job.id)
          ?.find(
            (topUp): topUp is Extract<TopUp, { kind: "price_change" }> =>
              topUp.kind === "price_change" && topUp.status === "pending",
          ) ?? null)
      : null;
  // Job 发布照片（#2266）：按 listJobPhotoRefs 的顺序（position 升序）
  // 只下发拼好的地址；ref 已是 UUID，不另编码（同上面验收照片的拼法）。
  // 本页的归属门已放行，/photos/:ref 再按 canViewJobPhoto 自己判一次。
  const photoSrcs = (await repo.listJobPhotoRefs(job.id)).map(
    (ref) => `/photos/${ref}`,
  );
  return {
    lang,
    title: row.title,
    translatedTitle,
    description: job.description,
    photoSrcs,
    translatedDescription,
    organizationName,
    status: row.status,
    // 送货类的 Check-in 是取货（#958 拆 3）：徽章文案用。
    isDelivery: row.isDelivery,
    // 取货 / 送达地址（#1890 拆 1/2；用户 2026-12-17 在 #1890 拍板显示
    // 四个字段、不显示坐标）：从已读出的 job 逐字段挑字符串拼好再下发，
    // 整条 Job 与坐标数值（ADR 0017 隐私数据）都不出 loader。非送货类
    // 固定 null（页面不渲染送达这一行）。
    pickupAddress: addressLineOf([
      job.addressStreet,
      job.addressSuburb,
      job.addressCity,
      job.addressPostcode,
    ]),
    dropoffAddress: row.isDelivery
      ? addressLineOf([
          job.dropoffStreet,
          job.dropoffSuburb,
          job.dropoffCity,
          job.dropoffPostcode,
        ])
      : null,
    timeWindowText: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
    // 支付手续费（#2994）：价格区单列一行（row 上已按付款记录 / 账本
    // 求和取好，#3007），为 0 时 PriceBreakdown 自己不渲染。
    paymentFeeCents: row.paymentFeeCents,
    publishServiceFeeCents: row.serviceFeeCents - allVariationServiceFeeCents,
    variation,
    variationIndex,
    variationActionable,
    pendingVariationFeeCents,
    pendingVariationPaymentFeeCents,
    approvedVariationCents,
    variationServiceFeeCents,
    variationPaymentFeeCents,
    acceptance,
    // 已验收的只读完工凭证（#2437）：null 时整块不渲染。
    completionEvidence,
    // 签到进度卡（#3834）：已签到未交证据时才有值，null 时不渲染。
    checkInProgress,
    // 打回记录（#1614）：空数组时页面不渲染「打回记录」块。
    rejections,
    myRating,
    canRate,
    canMarkWorker,
    workerMark,
    canChangeWorkerMark,
    markWorkerSeq,
    // 头像窗口外、没有通过的核验时为 null，卡里不渲染头像（#2522）。
    workerAvatarSrc,
    // 没有对接 Worker 时为 null；有但没填语言时是空数组，卡里不渲染
    // 这一行（#2814）。
    workerSpokenLanguages,
    dispute,
    // 质保区块（#1542）：未验收或没有质保时为 null，页面不渲染区块。
    warranty,
    canEdit: row.status === "open",
    // 取消入口（#784）：open（Grab 前）与 Assignment 处于 grabbed /
    // checkedIn（Grab 后）、已判 No-show（#2602）都可取消；预估金额只在
    // open 之外的几种状态下发。
    canCancel: cancelGrabbed || row.status === "open",
    // 加价权限（#3421，ADR 0010）：个人单（access.member 为 undefined）
    // 与有发单权限的企业成员可加价；无 paymentLimitCents 键的 Member
    // 加价会被命令层拒（403 paymentNotAuthorized，判定与服务端的
    // paymentLimitFor 同一条规则的 canPublishOnBehalf），页面用它提前
    // 禁提交并显示提示。降价与取消不受影响。纯布尔计算，不另查库。
    canIncreasePrice:
      access.member === undefined || canPublishOnBehalf(access.member),
    // No-show 全额退（#2602）：确认框换全退正文与两行金额，action 侧
    // 不需要单独分支（Core 的 cancelJob 自己分派）。
    cancelNoShow,
    // No-show 卡片（#2603）：判定时间、自动取消时限与两行退款金额，
    // null 时整块不渲染。
    noShow,
    // No-show 取消后的说明（#2684）：Job 已取消且当前 Assignment 是已判
    // No-show 的 withdrawn 记录时下发判定时间，卡片只剩标题、判定时间
    // 与「本单已取消，将全额退还」；null 时这块不渲染。
    noShowCancelledAtText,
    // 重新放出、还没人再 Grab 的精简说明（#2687）：下发判定时间，卡片
    // 只有标题与判定时间一行，没有时限、退款和任何按钮；null 时不渲染。
    noShowReopenedAtText,
    // No-show 误判成立（#2734）：撤销标记（状态签与卡片标记共用
    // requester.status.noShowOverturned 文案）、裁定时间与时间线
    //（No-show 节点 + 申诉成立节点，已在服务端拼好串）。成立时上面
    // 三组 No-show 卡数据都是 null，整卡换成这两条；null 时照旧。
    noShowOverturnedAtText,
    noShowTimeline,
    // 重新放出（#2660）：门槛满足（canReopenAfterNoShow）时 No-show
    // 卡片里才有「重新放出」按钮；false 时按钮不渲染，强行 POST 由
    // action 的 Core 门槛拒绝。
    canReopen,
    // 延长重新放出（#2706）：门槛不满足时的提示文字与输入框（可以延长）
    // 或「最多只能延长到 Y」提示（上限也不够）；门槛满足时 null。
    reopen,
    cancelCheckedIn,
    // 确认块按这个阶段算的金额（#784 审查）：提交时带回，action 发现
    // 阶段已变（如打开页面后 Worker 才 Check-in）就 409 重读，不按旧
    // 金额确认新结算。No-show 时 row.status 是 withdrawn，原样带回。
    cancelPhase: cancelGrabbed || row.status === "open" ? row.status : null,
    // 同上（#3200）：确认时带回的价格，action 发现价格已变（先后执行的
    // 降价）就 409 重读。Grab 后价格不能改（Variation 改托管净额），带
    // 出去不会误伤。
    cancelPrice: job.price,
    cancelCallOutFeeCents,
    cancelRefundCents,
    // No-show 全退确认块的两行金额之一（#2602）：Service Fee 按账本
    // FEE 净额（Job 价格行复用 cancelRefundCents = SECURED 净额）。
    cancelFeeNetCents,
    // No-show 全退确认块的第三行（#3020）：支付手续费净额（ADR 0033 §6
    // No-show 全退）。
    cancelPaymentFeeNetCents,
    paymentAvailable: isPaymentCollectionAvailable(),
    // 待补付（#2124）：id 拼付款页链接、newPrice 显示到账后生效的新价格；
    // 非 open 不查、不下发（null 时页面不渲染区块）。stale 是补付期间
    // 降过价（#2154）：按现价 + 差额已不等于 newPrice 判定（口径与付款
    // 页相同），页面不再给付款链接，只给放弃。
    pendingTopUp:
      pendingPriceChangeTopUp === null
        ? null
        : {
            id: pendingPriceChangeTopUp.id,
            newPrice: pendingPriceChangeTopUp.newPrice,
            stale: priceChangeTopUpStale(job, pendingPriceChangeTopUp),
            // 补付权限（#2353，ADR 0010）：有权付这笔补付的人（个人单
            // 发单方、admin、额度足够的 Member）页面才给「去付款」与
            //「放弃补付」，其余 Member 只看到待补付与金额。
            canPay: canPayTopUp(access.member, pendingPriceChangeTopUp, job),
            // 确认框写明金额（MASTER.md 第 7 节）：差额 + Service Fee +
            // 支付手续费（#2964），与这笔 Top-up PaymentIntent 的金额
            // 同一口径。
            totalCents: paymentTotal({
              price: pendingPriceChangeTopUp.amount,
              fee: pendingPriceChangeTopUp.fee,
              paymentFee: pendingPriceChangeTopUp.paymentFee,
            }),
          },
    refund,
    // 开始前放弃退回的 Variation 三项（#3049）：空数组时整卡不渲染。
    variationAbandonmentRefunds,
    // Dispute 全退明细的工单金额行（#3903）：全退已结案时是分录金额 +
    // 三格网关结果 + 网关外抵扣额，其余为 null。
    disputeJobAmountRefund,
    // Grab 前降价退的差价（#3702）：空数组时整卡不渲染。
    priceReductionRefunds,
    // 前任 Assignment 已退款的 Variation 行（#3049 方案 A）：空数组时
    //「已批准 Variation」一节维持原样。
    refundedVariationsOfPriorAssignments,
    postGrabCancel,
    // 发布时金额（#695 拆 4d-4）：只有 Grab 前取消的单非 null。
    originalAmounts,
    // 重新发布（#637）：链接 href 要 job.id，从 loader 下发（组件不用
    // useParams，渲染数据统一走 loader）。
    jobId: job.id,
    canRepublish,
    // 再发一单（#3095）：只下发布尔值，不下发 Job（restricted 字段）。
    canCopy,
    // 开工后放弃的提示数据（#1876）：null 是没有放弃（只显示链接），
    // processing 区分「已退回」与「处理中」两种提示文案。
    abandonedAfterStart: abandonedAfterStartHint,
    abandonedPaymentFeeCents,
    // 去付款按钮（#1482）：href 用同一个 jobId 拼。
    canPay,
    // 隐藏支付失败的单（#1414）：只下发布尔值，不下发 hiddenAt
    //（app/core/job-view.ts 把它列为 restricted）。
    canHide,
    // 付款回跳的自动等待（#1874）：true 时组件轮询等付款结果，期间隐藏
    // Pay now、状态签与提示显示「付款确认中」（#3406）；付款推进后
    // loader 重跑自然变 false。
    awaitingPaymentConfirmation,
    // Organization 名义扣款的中间态（#2809）：true 时状态签换成「付款
    // 处理中」、显示扣款提示并轮询等 webhook；状态推进成 open 后 loader
    // 重跑自然变 false。不下发 PaymentIntent、client secret 等付款细节。
    orgChargeProcessing,
    // 聊天入口（#1529）：有未放弃的 Assignment 才给链接，本人的单和
    // Organization 的 Member 代看都一样。不看 Job 状态（已取消、已验收
    // 的单只要 Assignment 还在就照样能进聊天页）；能否查看由聊天页自己
    // 的门禁判定，规则与本页归属门一致，这里不再查成员关系。重新放出、
    // 还没人再 Grab 时 assignment 仍是带 noShowAt 的 A1，链接指向 A1
    // 的只读历史（#2687 拍板）；再次 Grab 后自然指向新 Assignment。
    chatHref: assignment === undefined ? null : `/assignments/${assignment.id}/chat`,
    // 入口文案在「聊天」与「查看聊天记录」间切换（#2685），链接不变。
    chatHistoryOnly,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），但 loaderData
  // 仍是 undefined：照列表页直接写 loaderData.lang 会崩，回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "requester.jobDetail.metaTitle") },
  ];
}

/** action 认识的 intent（#394，#590 加 rate，#601 加 approveVariation /
 * rejectVariation，#431 拆 1/2 加 escalate，#739 加 markWorker /
 * unmarkWorker，#768 加 reject，#1542 加 raiseWarrantyClaim，#1583 加
 * confirmWarrantyRepair，#1414 加 hide，#2294 加 abandonTopUp）：必填——
 * 缺失（null）或未知都 400。验收的 POST
 * 由 useSubmit({ intent: "accept" }) 显式发出。 */
const KNOWN_INTENTS = new Set([
  "accept",
  "changePrice",
  "abandonTopUp",
  "cancel",
  "reopen",
  "hide",
  "rate",
  "approveVariation",
  "rejectVariation",
  "escalate",
  "markWorker",
  "unmarkWorker",
  "reject",
  "raiseWarrantyClaim",
  "confirmWarrantyRepair",
  "raiseWarrantyDispute",
]);

/** 改价的字段错误码：parsePrice 的三种之外，本页自有的四个（等于原价、
 * 收款开关关着不能加价、以 Organization 名义加价没权限 #1038 决定 B、超
 * 本人单张上限 #867）。集中成一个类型，action 的返回与组件的回显共用。 */
type PriceFieldErrorCode =
  | PublishErrorCode
  | "priceUnchanged"
  | "priceIncreaseUnavailable"
  | "paymentNotAuthorized"
  | "paymentLimitExceeded";

/** 改价的字段错误：字段错误码 + 原样回传的输入（组件只在输入未变时回
 * 显）。默认 400；付款权限 / 上限带命令层的原状态码（403 / 400），页面
 * 请求与 .data 请求都按它返回。 */
function priceErrorData(
  price: PriceFieldErrorCode,
  priceValue: string,
  status = 400,
) {
  return data({ fieldErrors: { price }, priceValue }, { status });
}

/** 改价 / 取消 / 重新放出 / 隐藏撞上状态变化的 409（不回显 Core 的英文
 * message）。 */
function editConflictData(
  intent: "changePrice" | "cancel" | "reopen" | "hide",
) {
  return data({ conflict: true, intent }, { status: 409 });
}

/** 改价撞上并发改动的 409（#3435，写法照 #3388 的 cancelStaleData）：
 * reason=price 是状态没变、只有价格被并发请求改走（页面用价格专用文案，
 * 带服务端重读的当前价，分——只下发分、组件按阅读者语言格式化，同
 * topUpErrorAlertText）；reason=phase 是状态真的变了（已被抢、已取消
 * 等），不带价，页面仍用原来的通用 editConflict 文案。都不回显 Core
 * 的英文 message。 */
function changePriceStaleData(
  reason: "price" | "phase",
  currentPriceCents?: number,
) {
  return data(
    currentPriceCents === undefined
      ? { conflict: true, intent: "changePrice" as const, reason }
      : {
          conflict: true,
          intent: "changePrice" as const,
          reason,
          currentPrice: currentPriceCents,
        },
    { status: 409 },
  );
}

/** No-show 卡片的延长重新放出数据（#2706）：门槛满足时不下发（卡片
 *  只给 #2660 的「重新放出」按钮，不再给输入框——#2706 的
 *  sandcastle:decided 选 A）；可以延长时 kind extend，带「延长到 X
 *  之后即可重新放出」提示文字与 datetime-local 输入框的 min / max /
 *  默认值（Pacific/Auckland 本地墙钟串，服务端已取整到分钟）；延长到
 *  上限也不够时 kind impossible，只有「最多只能延长到 Y」提示。文字
 *  都在服务端按阅读者语言拼好，不下发 Date。 */
type ReopenExtendCard =
  | {
      kind: "extend";
      hint: string;
      inputMin: string;
      inputMax: string;
      inputValue: string;
    }
  | { kind: "impossible"; text: string };

/** 把 Core 的延长选项（#2706）拼成卡片数据：门槛已满足（canReopen）时
 *  null——卡片只给 #2660 的按钮；earliestEnd 向上取整到分钟后还挤得进
 *  上限（maxEnd）时给输入框（min 与默认值都是 X、max 是上限向下取整到
 *  分钟——带秒的上限向上取整会让 max 本身越界），否则按
 *  「延长到上限也不够」处理：取整后已超出上限时，输入框里不再有合法值。 */
function reopenCardData(
  options: {
    currentEnd: Date;
    maxEnd: Date;
    earliestEnd: Date;
  } | undefined,
  canReopen: boolean,
  lang: Lang,
): ReopenExtendCard | null {
  if (options === undefined || canReopen) {
    return null;
  }
  if (
    ceilToMinute(options.earliestEnd).getTime() <=
    options.maxEnd.getTime()
  ) {
    return {
      kind: "extend",
      hint: fillTemplate(t(lang, "requester.jobDetail.noShow.extendHint"), {
        time: formatDateTime(options.earliestEnd, lang),
      }),
      inputMin: toDateTimeLocalValue(options.earliestEnd),
      inputMax: toDateTimeLocalValue(options.maxEnd, "floor"),
      inputValue: toDateTimeLocalValue(options.earliestEnd),
    };
  }
  return {
    kind: "impossible",
    text: fillTemplate(
      t(lang, "requester.jobDetail.noShow.extendImpossible"),
      { time: formatDateTime(options.maxEnd, lang) },
    ),
  };
}

/** 补付撞上状态变化的 409（#2294）：带机器码，页面显示对应的一行提示。
 * pendingFirst（PCH-007，改价撞上一笔目标价不同的待补付）带那笔的新价，
 * 提示里按发单方语言格式化。 */
function topUpErrorData(
  error: "abandonFailed" | "abandonFirst" | "pendingFirst",
  pendingNewPrice?: number,
) {
  return data(
    pendingNewPrice === undefined
      ? { topUpError: error }
      : { topUpError: error, pendingNewPrice },
    { status: 409 },
  );
}

/** 补付期间降过价（#2154 代理验收补充）：差额按「加价时的旧价 →
 * newPrice」算，现价 + 差额已不等于 newPrice，付完会被 confirmTopUp
 * 全额退回、白扣一次。不必问网关，直接按不能付处理。判定式与付款页
 * loaderTopUp（requester.jobs.$jobId.pay.tsx）相同，两处一起改。 */
function priceChangeTopUpStale(
  job: Pick<Job, "price">,
  topUp: Extract<TopUp, { kind: "price_change" }>,
): boolean {
  return job.price + topUp.amount !== topUp.newPrice;
}

/** 补付 409 的一行提示（#2294 / PCH-007）：pendingFirst 的金额在这里
 * 按发单方语言格式化（fillTemplate + formatNzd，写法同退款卡）。
 * pendingNewPrice 由 action 一定带上，?? 0 只是给类型收窄的兜底。 */
function topUpErrorAlertText(
  lang: Lang,
  error: "abandonFailed" | "abandonFirst" | "pendingFirst",
  pendingNewPrice: number | undefined,
): string {
  switch (error) {
    case "abandonFailed":
      return t(lang, "requester.jobDetail.topUp.abandonFailed");
    case "abandonFirst":
      return t(lang, "requester.jobDetail.topUp.abandonFirst");
    case "pendingFirst":
      return fillTemplate(
        t(lang, "requester.jobDetail.topUp.pendingFirst"),
        { price: formatNzd(pendingNewPrice ?? 0, lang) },
      );
  }
}

/** 取消确认块的金额是按页面加载时的阶段算的（#784 审查）：提交时阶段
 * 已变（open → grabbed、grabbed → checkedIn 等），金额可能已不同，409
 * 让页面重读（shouldRevalidate），Requester 看到新金额后再确认。
 * reason 告诉组件落败原因：只有确定是价格变化（阶段没变、价格变了）
 * 才传 "price" 用价格专用文案，阶段和价格都变时按阶段文案。
 * currentStatus（CAN-024，#3828）是服务端重读到的当前 Job 状态（Core
 * 视角）：只在重读后已知阶段落败时随 reason="phase" 一起下发，页面据此
 * 点明「现在是 X 状态」；路由开头按 cancelPhase 早退时不带（#3828 定的
 * 取向，范围更窄），页面用通用 stale 文案。 */
function cancelStaleData(
  reason: "phase" | "price",
  currentStatus?: JobStatus,
) {
  return data(
    currentStatus === undefined
      ? { conflict: true, intent: "cancelStale" as const, reason }
      : {
          conflict: true,
          intent: "cancelStale" as const,
          reason,
          currentStatus,
        },
    { status: 409 },
  );
}

/** escalate 撞上状态变化的 409（conflict + intent，不回显 Core 的英文
 * message；组件按 intent 区分文案）。accept 的 409 不带 intent——组件
 * 靠这个区分 accept，不要给它加。 */
function escalateConflictData() {
  return data({ conflict: true, intent: "escalate" as const }, { status: 409 });
}

/** 打回撞上状态变化（已验收 / 已进过 Dispute / 状态被别处推进）的 409
 * （#768；形状同 escalate：conflict + intent，不回显 Core 的英文 message）。 */
function rejectConflictData() {
  return data({ conflict: true, intent: "reject" as const }, { status: 409 });
}

/** 质保区块下发的一张 Claim（#1543）：只带格式化好的串、状态和 id
 *  （id 只给列表项当 React key；没有译文时不放 translatedDescriptionText）。 */
type WarrantyClaimView = {
  id: string;
  descriptionText: string;
  translatedDescriptionText?: string;
  raisedAtText: string;
  status: WarrantyClaimStatus;
  /** 显示用的状态（#1595）：另派返修已提交时是 reassignedRepairSubmitted，
   *  其余等于 status。status 仍是 Core 的状态——hasBlockingClaim 按它
   *  判断。 */
  displayStatus: WarrantyClaimDisplayStatus;
  /** 是否带「确认返修完成」按钮（#1595）：原 Worker 返修已提交，或另派
   *  返修的返修单已提交。 */
  canConfirm: boolean;
  /** 这张 Claim 的质保期 Dispute（#1978）：有记录时 { pending }——
   *  pending 按 resolvedAt 为空判断（不看 Claim 状态）；没有记录是
   *  null。整条 Dispute 不下发。 */
  dispute: { pending: boolean } | null;
  /** 是否带「发起 Dispute」表单（#1978）：refused / timedOut、还在质保
   *  期内（按页面加载时刻）、还没有 Dispute。 */
  canRaiseDispute: boolean;
  /** 返修凭证（#2804）：原 Worker 已提交返修（repairSubmitted）且带照片
   *  时才下发，src 是 /photos/<ref>；另派返修能确认但没有照片，旧数据
   *  是空 refs，都不下发。 */
  repairPhotos?: Array<{ src: string }>;
  /** 返修说明（#2804）：repairPhotos 存在时才有这个键——有说明是
   *  { lang（原文语言）, original, translated? }（没有译文时不放
   *  translated），没写说明是 null；没有照片时整个键不下发。 */
  repairNote?: { lang: string; original: string; translated?: string } | null;
  /** Guarantee 赔付（#3038）：只有 guaranteed 的 Claim 下发。status 是
   *  四态——refunded 已退回原支付方式；offlineTransferred 已通过线下
   *  转账退回（#3059，财务已登记）；processing 退款处理中（含
   *  pending / failed / 作废待重派，#2975 方案 A）；null 是 #3035 之前
   *  的存量分录，只显示金额不显示状态。没对上分录时整个键是 null，
   *  状态行兜底用 status.guaranteed 的原文案。只带金额与状态，网关
   *  内部字样（paymentIntentId、reference 等）与登记明细
   *  （bankReference、note 等，#3059）不下发。 */
  guaranteeRefund?: GuaranteeRefundView | null;
};

/** 发起 Warranty Claim 的四种冲突（#1542；guaranteeExhausted 为 #3647）：
 * 未验收、质保期已过、已有未结束的 Claim、Guarantee 额度用尽。 */
type WarrantyClaimConflictReason =
  | "notAccepted"
  | "periodEnded"
  | "alreadyOpen"
  | "guaranteeExhausted";

/** 发起 Warranty Claim 撞上状态变化的 409（#1542；形状同 escalate：
 * conflict + intent，另带 reason 区分三种文案——三种都要 Requester 看到
 * 不同的说明，光靠 intent 分不出来；不回显 Core 的英文 message）。 */
function warrantyClaimConflictData(reason: WarrantyClaimConflictReason) {
  return data(
    { conflict: true, intent: "raiseWarrantyClaim" as const, reason },
    { status: 409 },
  );
}

const WARRANTY_CLAIM_CONFLICT_REASONS: readonly WarrantyClaimConflictReason[] =
  ["notAccepted", "periodEnded", "alreadyOpen", "guaranteeExhausted"];

/** 确认返修完成撞上状态变化的 409（#1583，#1487 拆 2/2；#1595 起另派返修
 * 已提交的也能确认；形状同 escalate：conflict + intent，不带 reason——页面
 * 加载后 Claim 已不是可确认的状态（被别处确认、claimId 不在本单的 Claim
 * 里、另派返修的返修单还没提交）时都用这一条，不回显 Core 的英文
 * message）。 */
function confirmRepairConflictData() {
  return data(
    { conflict: true, intent: "confirmWarrantyRepair" as const },
    { status: 409 },
  );
}

/** 发起质保期 Dispute 撞上状态变化的 409（#1978；形状同确认返修完成：
 *  conflict + intent，不带 reason——Claim 已不是可争议的状态（被别处
 *  处理、质保期已过或已有 Dispute）时都用这一条，不回显 Core 的英文
 *  message）。 */
function warrantyDisputeConflictData() {
  return data(
    { conflict: true, intent: "raiseWarrantyDispute" as const },
    { status: 409 },
  );
}

/** actionData 里发起 Warranty Claim 的冲突原因（组件取 409 文案用）。
 *  accept 的 409 不带 intent，TS 的 in 收窄排不掉它，按 reason 键读出来
 *  只剩 unknown——这里改按白名单在运行时读；不是这三种时返回 undefined
 *（组件落到通用的冲突文案）。 */
function claimConflictReason(
  actionData: unknown,
): WarrantyClaimConflictReason | undefined {
  if (
    typeof actionData !== "object" ||
    actionData === null ||
    !("reason" in actionData)
  ) {
    return undefined;
  }
  const reason: unknown = actionData.reason;
  return WARRANTY_CLAIM_CONFLICT_REASONS.find(
    (candidate) => candidate === reason,
  );
}

// ---- 审计补写（#3105，Audit Log 8/11；#3709 加标记 / 撤销 Worker）：
// 以组织身份对 Worker 的操作（重新放出 / 评分 / 交终裁 / 打回 / 发起
// 质保 / 发起质保 Dispute / 标记或撤销 Worker）成功后补写一条审计
// （ADR 0027）。auditedIfOrg / workerAuditEntry 在
// app/requester/worker-mark-audit.ts（#3710：「我的工人」页共用）。

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能动状态、不能记账：先挡来源再读会话。403 要 throw 交给
  // root ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const repo = getServerRepository();
  // 与 loader 同一个归属门（#767 拆 2+3）：本人的单放行；Organization
  // 名下的单实时查成员关系放行并带 onBehalfOf；非成员、被移出者与不存在
  // 的 id 同一个 404（不带该单内容）。
  const access = await loadRequesterJobAccess(repo, user, params.jobId);
  if (access === undefined) {
    throw data(null, { status: 404 });
  }
  // 同 loader：job 单独取，避免 { job, ... } 解构触发简写键约定检查。
  const { row, onBehalfOf, assignments, ledger } = access;
  const job = access.job;
  // intent 分发（#394、#590、#601、#431 拆 1/2）：七种 intent 共用上面的
  // 同源校验、角色与归属门。没有 content-type 的空 POST 直接 formData() 会抛
  // TypeError：无 content-type 当空表单；有 content-type 的畸形请求体由
  // readFormData 统一收口成 400（#326）。#601 起 intent 必填：缺失
  //（空表单 / 空 POST）与未知、非字符串一样 400。
  const form =
    request.headers.get("content-type") === null
      ? new FormData()
      : await readFormData(request);
  const intent = form.get("intent");
  if (typeof intent !== "string" || !KNOWN_INTENTS.has(intent)) {
    throw data(null, { status: 400 });
  }
  // #431 拆 1/2 起 escalate 走 Disputes 门面（escalateDispute）：
  // 不传时 commandsFor 对它一律 403；#767 拆 2+3 起 organizations 传
  // getServerOrganizations（onBehalfOf 的成员关系由命令层实时查库）。
  // #1542 起 raiseWarrantyClaim、#1583 起 confirmWarrantyRepair 走
  // WarrantyClaims 门面（同样不传就 403）。
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
    getServerWarrantyClaims(),
    getServerDisputes(),
  );
  if (intent === "changePrice") {
    // 页面确认时的旧价（#3201，#784「动钱操作的确认金额以页面加载时
    // 为准」）：改价表单带隐藏的 expectedPrice（页面加载时的价格，分）。
    // 不可信输入：字段缺失保持现状（不比较）；存在但不合法 400，在
    // 扣款、记账之前返回，不动任何数据；与当前读到的 job.price 不同
    // 说明期间价格已被并发请求改过 → 409，不 500、不建 Top-up。
    const expectedPrice = form.has("expectedPrice")
      ? parseExpectedPriceCents(form.get("expectedPrice"))
      : undefined;
    if (expectedPrice === null) {
      return data({ invalidExpectedPrice: true }, { status: 400 });
    }
    // action 自己读到的价格与确认时的旧价不同：并发改价在提交前已经
    // 生效，不再往下走（409 不调命令、不建 Top-up PaymentIntent，账本
    // 与价格都不动）；两边一致时也把 expectedPrice 透传给 Core，挡住
    // action 读价之后、Core 重读之前的窄窗口。
    if (expectedPrice !== undefined && expectedPrice !== job.price) {
      // 并发改价在提交前已生效（#3201）：状态没变、价格变了，用价格
      // 专用 409 下发当前价（action 自己读到的 job.price，#3435）。
      return changePriceStaleData("price", job.price);
    }
    // 新价是不可信输入：先过 parsePrice（与发布页同一判定、同一上限），
    // 字段错误 400 在扣款、记账之前返回，不动任何数据（#394 验收标准 2）。
    // priceValue 原样回传，组件只在输入没变时回显服务端错误。
    const rawPrice = form.get("price");
    const priceValue = typeof rawPrice === "string" ? rawPrice : "";
    if (typeof rawPrice !== "string") {
      return priceErrorData("invalidPrice", priceValue);
    }
    const parsed = parsePrice(rawPrice);
    if ("error" in parsed) {
      return priceErrorData(parsed.error, priceValue);
    }
    // priceUnchanged、收款开关、付款上限都以确认时的旧价为基准：action
    // 自己读到的价格与它不同时已经在上面按并发修改 409，走到这里两者
    // 一致（expectedPrice 缺省时 base 就是 job.price，行为不变）。
    const base = expectedPrice ?? job.price;
    if (parsed.cents === base) {
      return priceErrorData("priceUnchanged", priceValue);
    }
    // 加价要先补付差额（ADR 0018：Core 只记待补付，收款在付款页完成）：
    // 收款开关关着（Stripe 密钥没配齐）时没有收款通道，待补付会一直
    // 挂着，入口隐藏之外服务端也在调命令前拦下。降价只记账，开关关着
    // 也能用。
    if (!isPaymentCollectionAvailable() && parsed.cents > base) {
      return priceErrorData("priceIncreaseUnavailable", priceValue);
    }
    try {
      // Organization 名下的单以 onBehalfOf 发到命令层（#767 拆 2+3）；
      // 个人单它是 undefined，行为不变。expectedPrice（#3201）透传给
      // Core 第 5 参：Core 重读到不同价格时抛 JobPriceChangedError，
      // 下面的 catch 映射 409。
      const result = await commands.changeJobPrice(job.id, parsed.cents, {
        onBehalfOf,
        expectedPrice,
      });
      // 加价只记待补付（#2041，ADR 0018）：跳付款页的 ?topUp= 分支完成
      // 补付（#2123、#2124）；降价立即生效，照旧回本页。
      return result.kind === "topUpPending"
        ? redirect(
            `/requester/jobs/${params.jobId}/pay?topUp=${encodeURIComponent(result.topUp.id)}`,
          )
        : redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 已有另一笔待补付（ADR 0018 一次只有一笔）。先判失效（#2154）：
      // 那笔已付不出去时提示先放弃——失效优先于价格不同，对失效的笔说
      // 「先付款」走不通。再判目标价（PCH-007）：这次输入的价与那笔的
      // newPrice 不同时留在详情页 409 提示先付款或放弃——付款页只列那
      // 笔的金额，静默跳过去会让人以为在为这次的价付款；不建第二笔补
      // 付。目标价相同（重复提交）、pending 没取到或不是 price_change
      // 时照旧跳那一笔的付款页继续付款。放在状态码映射与重读核对之前
      // ——此时 Job 还是 open，落到下面的核对会被原样抛成 500。
      if (isTopUpAlreadyPendingError(error)) {
        const pending = await repo.getTopUp(error.topUpId);
        if (
          pending !== undefined &&
          pending.kind === "price_change" &&
          priceChangeTopUpStale(job, pending)
        ) {
          return topUpErrorData("abandonFirst");
        }
        if (
          pending !== undefined &&
          pending.kind === "price_change" &&
          pending.newPrice !== parsed.cents
        ) {
          return topUpErrorData("pendingFirst", pending.newPrice);
        }
        return redirect(
          `/requester/jobs/${params.jobId}/pay?topUp=${encodeURIComponent(error.topUpId)}`,
        );
      }
      // 并发落败（#3201）：Core 重读到的价格与表单确认的旧价不同。要
      // 放在重读核对之前：action 自己读到的价格与 expected 一致时，
      // 重读结果也一致，靠重读会落到下面的原样抛出变 500。
      if (isJobPriceChangedError(error)) {
        // Core 重读到的价格与确认价不同（#3201）：状态没变、价格变了，
        // 当前价用错误上的 recordedPrice（Core 重读到的价，#3435）。
        return changePriceStaleData("price", error.recordedPrice);
      }
      // 先按状态码回表单字段错误（#1038 决定 B、#867）：未授权 Member
      // 以 Organization 名义加价 403、已授权 Member 超本人上限 400——
      // 命令层抛的是 data(null, { status })（DataWithResponseInit 不是
      // Response，读 init.status，写法同 worker.assignments.
      // $assignmentId）。要放在重读 Job 之前：这两种情况 Job 仍是 open，
      // 落到下面的核对会原样抛出、冒到根 ErrorBoundary。
      // 只在确实加价时映射：命令层的 403 还可能来自别处（如核对之后被
      // 移出 Organization，requesterIdFor / paymentLimitFor 抛 403），
      // 降价遇到时不能显示「没有加价的权限」，照旧往下走。基准价与
      // 前面的拦截一致（#3201：以确认时的旧价为准）。
      const status = (error as { init?: ResponseInit } | null)?.init?.status;
      if (parsed.cents > base) {
        if (status === 403) {
          return priceErrorData("paymentNotAuthorized", priceValue, 403);
        }
        if (status === 400) {
          return priceErrorData("paymentLimitExceeded", priceValue, 400);
        }
      }
      // 同 accept 的写法：Core 抛普通 Error，重读 Job 区分落败原因
      //（#3435）：状态已不是 open → reason=phase（通用文案）；仍 open
      // 但价格已变（并发降价落败，PCH-018）→ reason=price + 当前价。
      // 两种都 409：确认块按提交前读到的价格算，页面重读后再确认
      //（#784 审查口径）。仍 open 且价格没变 → 原样抛。
      const latest = await repo.getJob(job.id);
      if (latest !== undefined && latest.status !== "open") {
        return changePriceStaleData("phase");
      }
      if (latest !== undefined && latest.price !== job.price) {
        return changePriceStaleData("price", latest.price);
      }
      throw error;
    }
  }
  if (intent === "abandonTopUp") {
    // 放弃补付（#2294，ADR 0018）：取消 PI、Top-up 转 void，价格与账本
    // 都不动；成功回本页，「待补付」消失，放弃后可再加价。归属与角色
    // 门在命令层（Worker / Operator 403、别人的单由上面的归属门 404）。
    try {
      await commands.abandonTopUp(job.id, { onBehalfOf });
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // PI 已扣款成功（Requester 正在付款的竞态）：取消不了、不得作废，
      // Top-up 留 pending 由 confirmTopUp 兜底——409 回一行提示，不跳转、
      //「待补付」仍在。放在通用错误处理之前（同 hide：按 name 判断，
      // 不用 instanceof，路由测试 vi.resetModules 后两边类身份不一致）。
      if (isTopUpAlreadyPaidError(error)) {
        return topUpErrorData("abandonFailed");
      }
      // 其余错误（重复提交、已 void / applied 的竞态，以及角色 403 /
      // 归属 404 的 data 对象）不能一律吞掉：重读 pending——已经没有了
      // 说明别处已把这笔处理完（幂等成功），302 回本页；还在就原样抛
      //（网关故障冒 500 但数据没动，403 / 404 也在这里上抛）。
      const topUps = await repo.getTopUpsByJobIds([job.id]);
      const stillPending = (topUps.get(job.id) ?? []).some(
        (candidate) =>
          candidate.kind === "price_change" && candidate.status === "pending",
      );
      if (!stillPending) {
        // webhook 抢先（PAY-040，#3407）：已没有 pending 时，这笔
        // 可能已被 confirmTopUp 推进生效（钱已入账、价格已变）。
        // 确认框带回提交时看到的那笔 topUpId，按 id 核对是本单的 Price
        // Change 补付且已生效 → 409「无法放弃」，不静默跳回。topUpId
        // 是页面带来的，不当信任输入：非字符串 / 空串忽略，按 id 查到后
        // 还要核对 jobId——void、别的单的补付都不在此列，照旧走下面的
        // 幂等回退。只在没有 pending 时判：还有别的 pending（网关故障等）
        // 不映射成「已付款」，照旧上抛。
        // 「已生效」的口径同资金来源（isEffectiveTopUp，#3780）：生效后退
        // 满的补付钱入过账、价格变过，照样 409；没生效就退回的 refunded
        // 没有 appliedAt，和 void 一样走幂等回退。
        const topUpId = form.get("topUpId");
        if (typeof topUpId === "string" && topUpId !== "") {
          const byId = await repo.getTopUp(topUpId);
          if (
            byId !== undefined &&
            byId.jobId === job.id &&
            byId.kind === "price_change" &&
            isEffectiveTopUp(byId)
          ) {
            return topUpErrorData("abandonFailed");
          }
        }
        return redirect(`/requester/jobs/${params.jobId}`);
      }
      throw error;
    }
  }
  if (intent === "cancel") {
    // 页面带回确认时的阶段：和当前不一致就不取消（#784 审查）。不带
    //（非页面调用方）时按当前状态结算，Core 自己判断能否取消。
    const expectedPhase = form.get("cancelPhase");
    if (expectedPhase !== null && expectedPhase !== row.status) {
      return cancelStaleData("phase");
    }
    // 页面还带回确认时的价格：先后执行的「降价 + 取消」两个请求都能
    // 成功，取消会按新价退款，确认框按旧价显示的金额与实际不符
    //（#3200）。与 cancelPhase 同口径：带了但不一致就 409 重读；不带
    //（非页面调用方）不强制，Core 自己按当前价结算。
    const expectedPrice = form.get("cancelPrice");
    if (expectedPrice !== null && expectedPrice !== String(job.price)) {
      return cancelStaleData("price");
    }
    try {
      // 整单退款只在 Core 里记账（#11 人的决定；网关退款留给 #24）。
      // Grab 前后都能取消（#784）：入口见 loader 的 canCancel，Core 的
      // cancelJob 自己按 Job / Assignment 状态分派。onBehalfOf 同上。
      // 页面带了 cancelPrice 时把确认时的旧价透传给 Core（#3316）：Core
      // 重读价已变时抛 JobPriceChangedError；没带（非页面调用方）不传，
      // 行为不变。
      // 页面带了 cancelPhase 时把确认时的 Job 状态也透传给 Core
      //（CAN-024，#3828）：这里读完状态之后、Core 读之前被并发请求改过
      //（No-show 判定后重新放出）时，Core 抛 JobStatusChangedError，不按
      // 重读到的状态分派（否则 No-show 单会按 open 单整单退款）。传 Core
      // 视角的 job.status，不是展示用的 row.status（No-show 单是
      // "withdrawn"）；没带 cancelPhase（非页面调用方）不传，行为不变。
      const cancelOpts: NonNullable<Parameters<typeof commands.cancelJob>[1]> =
        { onBehalfOf };
      if (expectedPrice !== null) {
        cancelOpts.expectedPrice = job.price;
      }
      if (expectedPhase !== null) {
        cancelOpts.expectedStatus = job.status;
      }
      await commands.cancelJob(job.id, cancelOpts);
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 并发改价落败（#3316）：路由比较 cancelPrice 通过后、Core 读价前
      // 被并发改价时抛 JobPriceChangedError——此时重读价格必然已变，
      // 直接按价格落败 409（放在重读判断之前，不用再查库）。
      if (isJobPriceChangedError(error)) {
        return cancelStaleData("price");
      }
      // Core 抛的都是普通 Error（状态不可取消、并发落败一样），不能匹配
      // message：重读 Job 和未放弃的 Assignment，按与 canCancel 相同的
      // 口径判断已经不能取消才 409（evidenceSubmitted 时 Job 仍是
      // grabbed，只看 Job 状态会把别的错误也吞成 409，#784）；仍可取消
      //（如下游其他故障）→ 原样抛出。当前 Assignment 取未放弃的最后
      // 一条（#2602，与 cancelJob 一致），已判 No-show 的也算可取消。
      const [latestJob, latestAssignments] = await Promise.all([
        repo.getJob(job.id),
        // 只读本 Job 的 Assignment（#3539）：与开头 loadRequesterJobAccess
        // 的读法同口径，不整表扫。
        repo.listAssignmentsForJobs([job.id]),
      ]);
      const latestActive = currentAssignmentForJob(latestAssignments, job.id);
      const stillCancellable =
        latestJob !== undefined &&
        (latestJob.status === "open" ||
          (latestJob.status === "grabbed" &&
            (latestActive?.status === "grabbed" ||
              latestActive?.status === "checkedIn" ||
              (latestActive?.status === "withdrawn" &&
                latestActive?.noShowAt !== undefined))));
      if (!stillCancellable) {
        return editConflictData("cancel");
      }
      // 仍可取消但提交后状态或价格已变（CAN-024：No-show 单同时提交
      // 重新放出与取消，重新放出赢；PCH-018：与降价并发）→ 409 让页面
      // 重读新金额再确认；重读后状态与价格都没变的才是真正的下游故障，
      // 原样抛出。状态按 job.status 比对——row.status 是 No-show 行
      // Assignment 的 "withdrawn"，不是 Job 状态。当前 Assignment 换人
      // 也算 stale（#3317：重新放出后被别的 Worker 再 Grab，Job 又是
      // grabbed、价格不变，只比状态与价格区分不出，会把落败当下游故障
      // 抛 500）；提交时的一份必须用 action 开头读到的 assignments——
      // 这里再读一遍就总是和 latestAssignments 相同，比不出换人。
      // Core 的 JobStatusChangedError（CAN-024）也落到这里，不另开分支：
      // 重读后的状态可能已不可取消（上面的 editConflict），仍可取消才
      // 是阶段落败。
      // 阶段没变、只有价格变时是价格落败（#3324），其余按阶段文案。
      const priceOnly =
        latestJob !== undefined &&
        latestJob.status === job.status &&
        latestJob.price !== job.price;
      if (priceOnly) {
        return cancelStaleData("price");
      }
      if (
        latestJob !== undefined &&
        (latestJob.status !== job.status ||
          currentAssignmentForJob(assignments, job.id)?.id !==
            latestActive?.id)
      ) {
        // 阶段落败（#3324 的另一种）：带上重读到的当前状态，页面点明现在
        // 是什么状态。
        return cancelStaleData("phase", latestJob.status);
      }
      throw error;
    }
  }
  if (intent === "reopen") {
    // No-show 后重新放出（#2660，ADR 0022）：Job 回 open、写
    // reopenedAt，No-show 行与账本都原样保留。门槛（Time Window 剩余
    // ≥ 宽限 + 60 分钟路程）由 Core 在写之前判——按钮在门槛满足时才
    // 显示，差 1 分钟时强行 POST 在这里被拒。不动钱、没有金额确认块，
    // 不需要 #784 那样的页面过期核对。
    // 延长目标 newEnd（#2706）：可选字段，没有时按 #2660 不延长。
    // getAll 挡多值字段（重复键、非字符串含 File），parseReopenEnd
    // 挡格式 / 控制字符 / 不存在的日期与夏令时跳过的时刻——非法一律
    // 400，在调命令之前返回，Job、Assignment、账本都不动。
    const newEndValues = form.getAll("newEnd");
    let newEnd: Date | undefined = undefined;
    if (newEndValues.length > 1 || (newEndValues.length === 1 && typeof newEndValues[0] !== "string")) {
      return data({ error: "reopenEnd" as const }, { status: 400 });
    }
    if (newEndValues.length === 1) {
      const parsed = parseReopenEnd(newEndValues[0]);
      if (parsed === null) {
        return data({ error: "reopenEnd" as const }, { status: 400 });
      }
      newEnd = parsed;
    }
    // No-show 的 Withdrawal 不算 Abandonment，原记录仍是当前 Assignment，
    // 作为审计的对象。审计 fail-closed：Organization 的单在快照里找不到
    // 原 Assignment 时不调命令，按冲突口径 409——不能放出成功却漏写审计。
    // 个人单不写审计，不受此限，照常交给命令层判。
    const original = currentAssignmentForJob(assignments, job.id);
    if (onBehalfOf !== undefined && original === undefined) {
      return editConflictData("reopen");
    }
    try {
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => {
          // 上面已按 409 挡住，这里只为类型收窄；万一走到也是抛错
          //（runAudited 回滚、不写 0 条），不静默放行。
          if (original === undefined) {
            throw new Error("noShow.reopen audit: original assignment missing");
          }
          return [
            workerAuditEntry(
              user.id,
              "noShow.reopen",
              original.workerId,
              original.id,
              orgId,
            ),
          ];
        },
        () => commands.reopenAfterNoShow(job.id, { onBehalfOf }, newEnd),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 延长目标越界（早于当前结束时间、超原结束 + 12 小时上限，#2705
      // 的 ReopenEndInvalidError）：400，Job 不动。超上限（Core tooLate，
      // #2816 X11）是单独的错误码，带 maxReopenEnd 按阅读者语言格式化的
      // 最晚时刻，字段错误就近写明；早于当前结束时间等其他非法情况仍是
      // 原文案。上限由 action 读到的 Job 算——延长写入只在 Core 校验通过
      // 后发生，走到这里 Job 的时间窗没动，两边一致。
      if (isReopenEndInvalidError(error)) {
        if (error.reason === "tooLate") {
          const lang = await getLang(request);
          return data(
            {
              error: "reopenEndTooLate" as const,
              maxEndText: formatDateTime(maxReopenEnd(job), lang),
            },
            { status: 400 },
          );
        }
        return data({ error: "reopenEnd" as const }, { status: 400 });
      }
      // Core 抛的都是普通 Error：门槛不足、已被自动取消、当前
      // Assignment 已变（并发再 Grab）都落到这里。重读后已不能重新
      // 放出才 409（写法同 cancel），其余错误原样抛出。
      const stillReopenable = await commands.canReopenAfterNoShow(job.id, {
        onBehalfOf,
      });
      if (!stillReopenable) {
        return editConflictData("reopen");
      }
      throw error;
    }
  }
  if (intent === "hide") {
    // 隐藏支付失败的单（#1414）：命令层写 hiddenAt，已隐藏的幂等成功。
    // 成功跳回列表（单子已不在里面）。没有确认块、没有金额，不需要
    // #784 那样的过期核对——隐藏不按页面上的金额执行。
    try {
      await commands.hideJob(job.id, { onBehalfOf });
      return redirect("/requester/jobs");
    } catch (error) {
      // 状态已不是 paymentFailed（如 webhook 并发转回 open）→ 409。
      // 按 name 判断，不用 instanceof：路由测试 vi.resetModules 后两边
      // 类身份不一致（写法同 JobSubmissionDuplicateError，见
      // app/auth/commands.ts 的同款注释）。其余错误原样抛出。
      if (error instanceof Error && error.name === "JobNotHideableError") {
        return editConflictData("hide");
      }
      throw error;
    }
  }
  if (intent === "rate") {
    // 分数先过正则（#590，写法同 Worker 端 #587）：直接 Number() 会放行
    // " 3"、"+3"、"3e0"、"0x3" 一类形态。getAll 挡重复字段，typeof 挡缺
    // 字段与 File（表单值只可能是字符串或 File）。开头的「别人的单 404」
    // 门已在分数校验之前，别的 Requester 连非法分数也是 404。
    const scores = form.getAll("score");
    const score = scores.length === 1 ? scores[0] : undefined;
    if (typeof score !== "string" || !/^[1-5]$/.test(score)) {
      return data(
        { fieldErrors: { score: "invalid" as const } },
        { status: 400 },
      );
    }
    // assignmentId 不从表单里取（写法同 accept 分支）：服务端按 jobId 取
    // 本单在用的 Assignment（跳过 Abandonment 的旧记录，#775）。没有
    // Assignment 的单不可能已验收，按冲突处理而不是 404（能走到这里的
    // 通常是状态已被别处推进）。
    const assignment = currentAssignmentForJob(assignments, job.id);
    if (assignment === undefined) {
      return data({ conflict: true, intent: "rate" as const }, { status: 409 });
    }
    try {
      // onBehalfOf 时命令层把 raterId 解析成 orgId（写库的 raterId 与
      // Assignment 的 requesterId 一致），个人单 undefined 行为不变。
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => [
          workerAuditEntry(
            user.id,
            "worker.rate",
            assignment.workerId,
            assignment.id,
            orgId,
          ),
        ],
        () => commands.rateWorker(assignment.id, Number(score), { onBehalfOf }),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // Rating 被拒（app/core/rating.ts 的错误码）映射：查无此单 / 不是
      // 本单一方 → 404；状态不可评 / 重复评分 → 409（形状同 accept 分支
      // 的响应）；分数非法 → 400（正则已挡，core 的 parseRatingScore 兜
      // 底）。用 isRatingRejectedError 而不是 instanceof：测试的
      // resetModules 后 class 不是同一个。其余错误原样抛出。
      if (isRatingRejectedError(error)) {
        if (error.code === "notFound" || error.code === "notParty") {
          throw data(null, { status: 404 });
        }
        if (error.code === "notAccepted" || error.code === "alreadyRated") {
          return data(
            { conflict: true, intent: "rate" as const },
            { status: 409 },
          );
        }
        return data(
          { fieldErrors: { score: "invalid" as const } },
          { status: 400 },
        );
      }
      throw error;
    }
  }
  // 批准 / 拒绝待批准的 Variation（#601）：UI 在 5b 票里做，先收服务端。
  if (intent === "approveVariation" || intent === "rejectVariation") {
    // assignmentId 同 accept 不从表单里取：按 jobId 取本单在用的
    // Assignment（跳过 Abandonment 的旧记录，#775）。没有 Assignment 的
    // 单不可能有待批准 Variation，按冲突处理而不是 404（能走到这里的
    // 通常是状态已被别处推进）。
    const assignment = currentAssignmentForJob(assignments, job.id);
    if (assignment === undefined) {
      return data({ conflict: true, intent }, { status: 409 });
    }
    // 页面带回的 Variation 序号（#602 验收）：与当前最后一条不符说明
    // 页面已过期（原来那条已被拒 / 超时，Worker 又提了新的一条），
    // 按冲突处理，不按新那条的金额扣款或拒绝。不带时沿用 #601 的契约。
    const variationIndex = form.get("variationIndex");
    if (
      variationIndex !== null &&
      variationIndex !== String(assignment.variations.length - 1)
    ) {
      return data({ conflict: true, intent }, { status: 409 });
    }
    // 批准要先补付差额（#2186 起 ADR 0018 先记待补付，收款在付款页
    // 完成）：收款开关关着时没有收款通道，在调命令前拦下（同
    // changePrice 加价的思路），返回 503。拒绝不碰网关，不查。
    if (intent === "approveVariation" && !isPaymentCollectionAvailable()) {
      throw data(null, { status: 503 });
    }
    try {
      // 批准只记待补付（#2186，ADR 0018）：跳付款页的 ?topUp= 分支完成
      // 补付，到账由 confirmTopUp 批准 Variation（#2185）；Fake 网关下
      // withInstantPayment 立即到账，返回 approved，照旧回本页。拒绝
      // 立即生效，照旧回本页。
      if (intent === "approveVariation") {
        const result = await commands.approveVariation(assignment.id, {
          onBehalfOf,
        });
        if (result.kind === "topUpPending") {
          return redirect(
            `/requester/jobs/${params.jobId}/pay?topUp=${encodeURIComponent(result.topUp.id)}`,
          );
        }
      } else {
        await commands.rejectVariation(assignment.id, { onBehalfOf });
      }
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 同槽位已有金额对不上的待补付（ADR 0018 一次只有一笔）：Core 这
      // 次什么都不写（不另记 Top-up、不建 PI），跳已有那一笔的付款页继续
      // 付款，不是 500；topUpId 就是已有那一笔。放在状态码映射与重读核对
      // 之前——此时 Assignment 仍是带待批准 Variation 的 checkedIn，落到
      // 下面的核对会被原样抛成 500。
      if (isTopUpAlreadyPendingError(error)) {
        return redirect(
          `/requester/jobs/${params.jobId}/pay?topUp=${encodeURIComponent(error.topUpId)}`,
        );
      }
      // Core 抛普通 Error（同 accept）：重读 Assignment，已不是带待批准
      // Variation 的 checkedIn → 409 + 字典文案；满 2 小时已视为拒绝、
      // 推进还没跑到的（Core 在记 Top-up 前拒批准，#529）同样是状态已变
      // → 409（生产时钟就是 new Date()，见 marketplace.server.ts）；仍可
      // 回应（如网关建 PI 失败）→ 原样抛出。
      //
      // 批准时超出累计上限（#643 的防御路径，#727）要先认出来：Core 在
      // 记 Top-up 之前抛 VariationRejectedError，这时 Assignment 仍是带
      // 待批准 Variation 的 checkedIn，落到下面的重读会一路走到原样抛出
      //（500）。只收 cumulativeCapExceeded，返回固定错误码 + intent，
      // 不带 conflict 键（页面按它显示「状态已变」的冲突文案），也不回显
      // 英文 message。englishVersionUnavailable 是提出时的拒绝码，批准
      // 走不到；其他错误照旧。
      if (
        isVariationRejectedError(error) &&
        error.code === "cumulativeCapExceeded"
      ) {
        return data(
          { variationRejected: "cumulativeCapExceeded" as const, intent },
          { status: 409 },
        );
      }
      const latest = await repo.getAssignment(assignment.id);
      if (
        latest === undefined ||
        latest.status !== "checkedIn" ||
        !hasPendingVariation(latest) ||
        isVariationExpired(latest, new Date())
      ) {
        return data({ conflict: true, intent }, { status: 409 });
      }
      throw error;
    }
  }
  if (intent === "escalate") {
    // Rework 后 Worker 再交证据：Requester 把单子交 Operator 终裁
    //（#431 拆 1/2，按钮和裁决展示在下一张子票，先收服务端）。
    // assignmentId 同 accept 不从表单里取：服务端按 jobId 取本单在用的
    // 那条 Assignment（跳过 Abandonment 的旧记录，#775）。没有
    // Assignment 的单不可能处于 evidenceSubmitted，按冲突处理而不是
    // 404（能走到这里的通常是状态已被别处推进）。
    const assignment = currentAssignmentForJob(assignments, job.id);
    if (assignment === undefined) {
      return escalateConflictData();
    }
    try {
      // 归属由 Core 比对 requesterId（ADR 0007：onBehalfOf 时是 orgId）；
      // escalate 不动钱、不记账，escalatedAt / escalatedBy 留痕留给
      // Operator 终裁页的票。
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => [
          workerAuditEntry(
            user.id,
            "dispute.escalate",
            assignment.workerId,
            assignment.id,
            orgId,
          ),
        ],
        () => commands.escalateDispute(assignment.id, { onBehalfOf }),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 映射按 error.name 判断、不用 instanceof：测试 resetModules 后
      // class 不是同一个（写法同 rate 分支的 isRatingRejectedError）。
      // 不存在与非本人（Core 的 DisputeAccessError）→ 404：入口归属门
      // 之外的第二道防线；状态不符 / 并发落败（DisputeStateError，如
      // 撞上 72 小时自动 Acceptance）→ 409（conflict + intent），不回显
      // Core 的英文 message；其他错误原样抛出。
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "DisputeAccessError") {
        throw data(null, { status: 404 });
      }
      if (errorName === "DisputeStateError") {
        return escalateConflictData();
      }
      throw error;
    }
  }
  if (intent === "reject") {
    // 打回（#768）：待验收的 Assignment 填理由、附照片 → Rework（状态值
    // rejected）。assignmentId 同 accept 不从表单里取：服务端按 jobId 取
    // 本单在用的那条 Assignment（跳过 Abandonment 的旧记录，#775）。
    // 409 先按快照预判（没有 Assignment / 不是 evidenceSubmitted /
    // disputedAt 已设——进过 Dispute 的单再次打回会直接进第二次 Dispute，
    // Core 在 ensureRejectable 里挡），预判命中时不读照片字节（multipart
    // 体可能很大）。
    const assignment = currentAssignmentForJob(assignments, job.id);
    if (
      assignment === undefined ||
      assignment.status !== "evidenceSubmitted" ||
      assignment.disputedAt !== undefined
    ) {
      return rejectConflictData();
    }
    // 页面过期防护（#990）：表单带回页面加载时的打回条数。第一次打回是
    // 返工、第二次直接进 Dispute（nextAfterRejection），页面上看到的是哪
    // 一轮由条数决定；与当前值不一致（期间被打回又重交）、缺失或不是
    // 数字串都按过期处理 → 409，同样不读照片字节。
    const seenRejections = form.get("rejectionCount");
    if (
      typeof seenRejections !== "string" ||
      !/^\d+$/.test(seenRejections) ||
      Number(seenRejections) !== assignment.rejections.length
    ) {
      return rejectConflictData();
    }
    // 表单层先挡住 Core 的每条校验（validateRejection 抛普通 Error，下面
    // 的冲突处理会把非冲突错误原样重抛成 500）。400 只带固定错误码：不
    // 回显理由或照片（可能含隐私内容），也不把表单内容写进日志。
    const parsed = await parseRejectForm(form);
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    try {
      // 理由记原文与原文语言（LocalizedText，#5）：lang 取当前界面语言
      // （同 worker 端 evidence 表单的取法）。照片是对象形式，带客户端
      // 类型的 contentType 由 Core 在 put 前过白名单（#1402）。ADR 0004：
      // 打回不动账本，只有 Acceptance 时才把钱从 SECURED 转到 PAYABLE。
      const lang = await getLang(request);
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => [
          workerAuditEntry(
            user.id,
            "assignment.reject",
            assignment.workerId,
            assignment.id,
            orgId,
          ),
        ],
        () =>
          commands.reject(
            assignment.id,
            { reason: { text: parsed.reason, lang }, photos: parsed.photos },
            { onBehalfOf },
          ),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // Core 抛普通 Error（同 accept）：照片上传耗时期间状态可能已被推进
      //（如 72 小时自动 Acceptance）。重读 Assignment，确实不可再打回 →
      // 409；仍可打回（如表单层漏挡、被 validateRejection 拒）→ 原样抛出，
      // 不吞成 409。
      const latest = await repo.getAssignment(assignment.id);
      if (
        latest === undefined ||
        latest.status !== "evidenceSubmitted" ||
        latest.disputedAt !== undefined
      ) {
        return rejectConflictData();
      }
      throw error;
    }
  }
  if (intent === "raiseWarrantyClaim") {
    // 发起 Warranty Claim（#1542，#1484 拆 1/2）。说明是不可信输入：先过
    // parseClaimDescription——Core 的 validateClaimDescription 抛普通
    // Error，不先挡会冒成 500。400 只带固定错误码：不回显说明（用户
    // 内容，可能含隐私），也不把表单内容写进日志。
    const parsed = parseClaimDescription(form.get("description"));
    if ("error" in parsed) {
      return data(
        { fieldErrors: { description: parsed.error } },
        { status: 400 },
      );
    }
    // assignmentId 同 accept 不从表单里取：服务端按 jobId 取本单在用的
    // 那条 Assignment（跳过 Abandonment 的旧记录，#775）。没有 Assignment
    // 的单不可能已验收，按冲突处理而不是 404（写法同 escalate）。
    const assignment = currentAssignmentForJob(assignments, job.id);
    if (assignment === undefined) {
      return warrantyClaimConflictData("notAccepted");
    }
    try {
      // 归属由 Core 比对 requesterId（ADR 0007：onBehalfOf 时是 orgId，
      // 组织单以 Organization 名义发起）；是否已验收、是否仍在质保期
      //（按提交时刻）、有没有未结束的 Claim 都由 Core 按当前数据判定。
      // 说明记原文与原文语言（LocalizedText，#5）：lang 取当前界面语言。
      // 不动钱、不记账（ADR 0004：质保只是期限，不扣 Retention）。
      const lang = await getLang(request);
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => [
          workerAuditEntry(
            user.id,
            "warrantyClaim.raise",
            assignment.workerId,
            assignment.id,
            orgId,
          ),
        ],
        () =>
          commands.raiseWarrantyClaim(
            assignment.id,
            { text: parsed.text, lang },
            { onBehalfOf },
          ),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 映射按 error.name 判断、不用 instanceof（写法同 escalate 分支）。
      // 不存在与非本人（WarrantyClaimAccessError）→ 404：归属门之外的
      // 第二道防线；未验收 / 质保期已过 / 已有未结束的 Claim（含并发
      // 落败）/ Guarantee 额度用尽（#3647）→ 409（conflict + intent +
      // reason）；其他错误原样抛出。
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "WarrantyClaimAccessError") {
        throw data(null, { status: 404 });
      }
      if (errorName === "AssignmentNotAcceptedError") {
        return warrantyClaimConflictData("notAccepted");
      }
      if (errorName === "WarrantyPeriodEndedError") {
        return warrantyClaimConflictData("periodEnded");
      }
      if (errorName === "WarrantyClaimAlreadyOpenError") {
        return warrantyClaimConflictData("alreadyOpen");
      }
      if (errorName === "GuaranteeExhaustedError") {
        return warrantyClaimConflictData("guaranteeExhausted");
      }
      throw error;
    }
  }
  if (intent === "confirmWarrantyRepair") {
    // 确认返修完成（#1583，#1487 拆 2/2；#1595，#1488 拆 3/3 放宽到另派
    // 返修已提交）。表单带 claimId：同一单可能同时有一张 repairSubmitted
    // 和一张 reassigned 的 Claim，不能只按 jobId 猜。claimId 是不可信输入，
    // 先整体校验再读库：getAll 挡重复字段与 File，isPlausibleId 挡控制
    // 字符、斜杠、非 ASCII 近形字符、超长串；不合格按冲突处理（409，不
    // 回显提交值）。assignmentId 同发起，服务端按 jobId 取本单在用的那条
    // Assignment，再用 listByAssignment 在本单的 Claim 里找（别单的
    // claimId 也算找不到；不用 findOpenByAssignment——它只返回 open /
    // accepted / repairSubmitted）。可确认的只有两种：原 Worker 返修已
    // 提交（repairSubmitted，不动钱，ADR 0004：原 Worker 返修只是期限），
    // 或已另派且最新返修单已提交（reassigned + 返修单 submitted，Core 的
    // confirm 走另派确认 #459，记返修费两条账——路由不自己记账）。返修单
    // 还没提交（assigned / cancelled / timedOut）时路由先挡：记账由 Core
    // 按最新数据在同一事务里完成。
    const claimIds = form.getAll("claimId");
    const claimId = claimIds.length === 1 ? claimIds[0] : undefined;
    const store = getServerWarrantyClaimStore();
    const assignment = currentAssignmentForJob(assignments, job.id);
    const claim =
      isPlausibleId(claimId) && assignment !== undefined
        ? (await store.listByAssignment(assignment.id)).find(
            (candidate) => candidate.id === claimId,
          )
        : undefined;
    const confirmable =
      claim !== undefined &&
      (claim.status === "repairSubmitted" ||
        (claim.status === "reassigned" &&
          (await store.getRepairByClaim(claim.id))?.status === "submitted"));
    if (!confirmable) {
      return confirmRepairConflictData();
    }
    try {
      // 归属由 Core 比对 requesterId（ADR 0007：onBehalfOf 时是 orgId，
      // 组织单以 Organization 名义确认）；是否仍可确认由 Core 按最新数据
      // 条件更新。
      await commands.confirmWarrantyRepair(claim.id, { onBehalfOf });
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 映射按 error.name 判断、不用 instanceof（写法同发起分支）。
      // 不存在与非本人（WarrantyClaimAccessError）→ 404：归属门之外的
      // 第二道防线；并发落败（预检之后被别处确认，WarrantyClaimStateError）
      // → 409；其他错误原样抛出。
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "WarrantyClaimAccessError") {
        throw data(null, { status: 404 });
      }
      if (errorName === "WarrantyClaimStateError") {
        return confirmRepairConflictData();
      }
      throw error;
    }
  }
  if (intent === "raiseWarrantyDispute") {
    // 发起质保期 Dispute（#1978，#1335 拆 1/2）：对 refused / timedOut、
    // 还在质保期内且没有 Dispute 的 Claim 交 Operator 裁决。表单先整体
    // 校验再动任何东西：claimId 同确认返修完成（getAll 挡重复字段与
    // File，isPlausibleId 挡控制字符、斜杠、非 ASCII 近形字符、超长串），
    // 不合格 404、不回显提交值；说明与照片走 parseWarrantyDisputeForm
    //（包 Worker 发起 Dispute 的同一层解析）——Core 的
    // validateDisputeRaiseInput 抛普通 Error，不先挡会冒成 500，400 只
    // 带固定错误码。
    const lang = await getLang(request);
    const parsed = await parseWarrantyDisputeForm(form, lang);
    if (!parsed.ok) {
      if (parsed.kind === "claimId") {
        throw data(null, { status: 404 });
      }
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    // 页面上的表单只作用于本单（口径同确认返修完成）：claimId 必须是
    // 这张 Job 的 Claim，别的单（即便同一 Requester / 组织）一律 404，
    // 与「不存在」不可区分，不落库。
    const targetClaim = await getServerWarrantyClaimStore().get(
      parsed.value.claimId,
    );
    if (targetClaim === undefined || targetClaim.jobId !== job.id) {
      throw data(null, { status: 404 });
    }
    try {
      // 归属由 Core 比对 Claim 的 requesterId（ADR 0007：onBehalfOf 时是
      // orgId，组织成员可代发）；状态、质保期（按提交时刻）、有没有
      // Dispute 都由 Core 按当前数据判定。照片 put 在 Core 里做，路由不
      // 调 photo-store；发起不改 Claim / Assignment 状态、不动账本
      //（#432 决定 2A）。
      await auditedIfOrg(
        onBehalfOf,
        (orgId) => [
          workerAuditEntry(
            user.id,
            "warrantyDispute.raise",
            targetClaim.workerId,
            targetClaim.assignmentId,
            orgId,
          ),
        ],
        () =>
          commands.raiseWarrantyDispute(
            parsed.value.claimId,
            { statement: parsed.value.statement, photos: parsed.value.photos },
            { onBehalfOf },
          ),
      );
      return redirect(`/requester/jobs/${params.jobId}`);
    } catch (error) {
      // 映射按 error.name 判断、不用 instanceof（写法同发起 Claim 分支）。
      // 不存在与非本人（WarrantyClaimAccessError）→ 404：归属门之外的
      // 第二道防线；状态不对（WarrantyClaimStateError）、质保期已过
      //（WarrantyPeriodEndedError）、已有 Dispute（含并发落败，
      // WarrantyDisputeAlreadyExistsError）→ 409；其他错误原样抛出。
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "WarrantyClaimAccessError") {
        throw data(null, { status: 404 });
      }
      if (
        errorName === "WarrantyClaimStateError" ||
        errorName === "WarrantyPeriodEndedError" ||
        errorName === "WarrantyDisputeAlreadyExistsError"
      ) {
        return warrantyDisputeConflictData();
      }
      throw error;
    }
  }
  // 收藏 / 拉黑接单的 Worker（#739）：目标 Worker 取自服务端读到的本单
  // 在用的 Assignment（#2687 起与页面同口径：currentAssignmentForRow——
  // 重新放出、还没人再 Grab 时取不到，409；再次 Grab 后落在 A2 上），
  // 表单不提交 workerId——夹带的字段被忽略。kind 用 getAll 取（挡重复
  // 字段与 File，写法同 rate 的 score），原样传给命令层由它的白名单抛
  // 400（路由不重复校验）；目标不是 Worker 账号已由命令层映射成 404，
  // 这里不接。
  if (intent === "markWorker" || intent === "unmarkWorker") {
    const assignment = currentAssignmentForRow(job, assignments);
    if (assignment === undefined) {
      return data({ conflict: true, intent }, { status: 409 });
    }
    // 页面带回的 Assignment 条数与当前不符：页面打开后换了接单的人，
    // 按冲突处理，不标到页面上没看到的 Worker 身上。不带时沿用原契约
    //（同 variationIndex）。
    const markWorkerSeq = form.get("markWorkerSeq");
    if (
      markWorkerSeq !== null &&
      markWorkerSeq !==
        String(assignments.filter((a) => a.jobId === job.id).length)
    ) {
      return data({ conflict: true, intent }, { status: 409 });
    }
    // #3708：onBehalfOf 是工单所属方（个人单 undefined → 会话用户，
    // 企业单是 orgId）；归属与成员角色的权限、标记人都由命令层现查。
    // #3709：企业单上成功后补写一条审计（标记 requesterMark.set、撤销
    // requesterMark.remove；主体是接单的 Worker、对象是当前 Assignment、
    // 范围是企业）。命令整个包在 fn 里：400 / 403 / 404 都在命令层抛，
    // 被拒就不写。个人单不写。
    // #3912：审计只记真实发生的变化。fn 里先读企业名下原来的标记 kind
    //（和写入在同一个审计事务里）：没有标记时撤销（仓储删 0 行）、和原来
    // 同 kind 再标一次都不写审计，照常 302。已知偏差，本票接受：一是先读
    // 后写在 PG 的 READ COMMITTED 下不原子，并发时条目可能差一条——两个
    // 并发撤销会都读到标记、各写一条 remove；撤销和同 kind 重标撞在一起
    // 时，重标读到的是旧标记，却会把刚删掉的标记写回去，反而少写一条
    // set（严格做法要让仓储方法返回实际改没改，要改端口和两个实现）；
    // 二是同 kind 但换了操作人时（如 Admin 重标 Member 做的同 kind 标记）
    // markedBy 会被覆盖，按这个口径也不写审计。
    await auditedIfOrg(
      onBehalfOf,
      (orgId, changed) => {
        if (!changed) {
          return [];
        }
        return [
          workerAuditEntry(
            user.id,
            intent === "markWorker"
              ? "requesterMark.set"
              : "requesterMark.remove",
            assignment.workerId,
            assignment.id,
            orgId,
          ),
        ];
      },
      // fn 的返回值就是「有没有真实变化」，原样传给上面的回调：false 不写。
      async () => {
        // 个人单没有 onBehalfOf，也不写审计，不读。
        const prev =
          onBehalfOf === undefined
            ? undefined
            : await repo.getRequesterMark(onBehalfOf, assignment.workerId);
        if (intent === "markWorker") {
          const kinds = form.getAll("kind");
          const kind = kinds.length === 1 ? kinds[0] : undefined;
          await commands.markWorker(assignment.workerId, kind, { onBehalfOf });
          return prev !== kind;
        }
        await commands.unmarkWorker(assignment.workerId, { onBehalfOf });
        return prev !== undefined;
      },
    );
    return redirect(`/requester/jobs/${params.jobId}`);
  }
  // 显式 intent=accept（#239、#601 起必填）。
  // assignmentId 不从表单里取：服务端按 jobId 取本单在用的那条
  // Assignment（跳过 Abandonment 的旧记录，#629 之后一张 Job 可能有多
  // 条）。没有 Assignment 的单不可能处于待验收，按冲突处理而不是 404
  //（能走到这里的通常是状态已被别处推进）。
  const assignment = currentAssignmentForJob(assignments, job.id);
  if (assignment === undefined) {
    return data({ conflict: true }, { status: 409 });
  }
  try {
    // 归属由 Core 比对 requesterId（onBehalfOf 时是 orgId）；accept 只记
    // 一笔 SECURED→PAYABLE 账，不调支付网关（ADR 0004）。
    await commands.accept(assignment.id, { onBehalfOf });
    return redirect(`/requester/jobs/${params.jobId}`);
  } catch (error) {
    // Core 拒绝抛的都是普通 Error（app/core/marketplace.ts），没有错误类
    // 可以区分：重读 Assignment，状态确实不是待验收 → 409 + 字典文案
    //（组件渲染，不回显 Core 的英文 message）；仍允许 → 原样抛出。
    const latest = await repo.getAssignment(assignment.id);
    if (latest !== undefined && latest.status !== "evidenceSubmitted") {
      return data({ conflict: true }, { status: 409 });
    }
    throw error;
  }
}

// action 返回 409 时 React Router 默认不重跑 loader：状态已被别处推进
//（比如两个标签页同时打开）页面还停在旧状态。409 时强制重读（写法同
// worker.assignments.$assignmentId.tsx）。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

/** 验收两栏照片下的定位核对行（#1901，ADR 0017）：有精确坐标显示精确
 * 距离、超过 500 米（500 米整不算）加 Location Mismatch 标记；没有精确
 * 坐标显示按 suburb 中心点的估算、不判定。没有定位时照片水印已显示
 * 「未提供定位」、连中心点都查不到时无可展示的距离——两者都不渲染，
 * 不重复显示；定位已清理（#3325 第 7 项，4/4）时显示距离档或「定位已
 * 按保留期清理」。精确距离文字与 Worker 弹窗、Operator 证据页共用
 * formatExactDistance（米数满 1 km 换算成一位小数的公里，#2847）。 */
function AcceptanceDistanceRow({
  lang,
  check,
}: {
  lang: Lang;
  check: AcceptanceDistanceData;
}) {
  if (check.kind === "exact") {
    const distance = formatExactDistance(check.meters, {
      meters: t(
        lang,
        "requester.jobDetail.acceptance.checkDistance.exact.meters",
      ),
      km: t(lang, "requester.jobDetail.acceptance.checkDistance.exact.km"),
    });
    return (
      <p className="text-sm text-muted-foreground">
        {distance}
        {check.mismatch && (
          <span className="ml-2 rounded-control bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
            {t(lang, "requester.jobDetail.acceptance.checkDistance.mismatch")}
          </span>
        )}
      </p>
    );
  }
  if (check.kind === "estimate") {
    return (
      <p className="text-sm text-muted-foreground">
        {t(lang, "requester.jobDetail.acceptance.checkDistance.estimate")
          .split("{km}")
          .join(String(check.km))}
      </p>
    );
  }
  // 定位已按保留期清理（#3325 第 7 项，4/4）：有距离档显示档位文案
  //（与照片水印同一段字典文案），unavailable 没有档位、共用
  // 「定位已按保留期清理」。noLocation / unknown 照旧不渲染。
  if (check.kind === "purged") {
    return (
      <p className="text-sm text-muted-foreground">
        {t(
          lang,
          check.band === "unavailable"
            ? "common.location.purged"
            : `common.location.band.${check.band}`,
        )}
      </p>
    );
  }
  return null;
}

/** 验收卡与已验收只读凭证块（#2437）共用的照片两栏 + 完工说明：照片
 * src、定位、拍摄时间与说明的口径完全一致。定位核对行（#1901）只在
 * 验收卡有——只读块不下发距离（ADR 0017），不传两个 distance 就不渲染。
 * 距离档（#3325 第 7 项，4/4）两块都传：定位已清理时照片水印显示档位
 * 文案。照片两栏并排（#407）：sm 以上左 Before、右 After，窄屏上下排；
 * 栏内单列。没有 Check-in 照片时不渲染左栏（进入待验收前都已签到）。 */
function CompletionEvidencePhotos({
  lang,
  beforePhotoSrcs,
  checkInLocation,
  checkInDistance,
  checkInLocationBand,
  evidencePhotoSrcs,
  evidenceLocation,
  evidenceDistance,
  evidenceLocationBand,
  photoCapturedAt,
  noteText,
  translatedNoteText,
}: {
  lang: Lang;
  beforePhotoSrcs: string[];
  checkInLocation: SerializedGeoFix | undefined;
  checkInDistance?: AcceptanceDistanceData;
  /** 定位清理时留下的距离档（#3325 第 7 项，4/4）：只给水印，
   * 没有值（未清理 / 从未提供）时不传。 */
  checkInLocationBand?: DistanceBand;
  evidencePhotoSrcs: string[];
  evidenceLocation: SerializedGeoFix | undefined;
  evidenceDistance?: AcceptanceDistanceData;
  evidenceLocationBand?: DistanceBand;
  photoCapturedAt: Record<string, string>;
  noteText: string;
  translatedNoteText: string | undefined;
}) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        {beforePhotoSrcs.length > 0 && (
          <section
            aria-label={t(lang, "requester.jobDetail.acceptance.before")}
          >
            <h3 className="text-sm font-medium">
              {t(lang, "requester.jobDetail.acceptance.before")}
            </h3>
            <div className="mt-2 flex flex-col gap-2">
              {beforePhotoSrcs.map((src) => (
                <PhotoWatermark
                  key={src}
                  src={src}
                  alt={t(lang, "requester.jobDetail.acceptance.before")}
                  location={toGeoFix(checkInLocation)}
                  lang={lang}
                  // 没有定位时对 Requester 显示「未提供定位」（#49 决定 4）；
                  // 定位已清理时显示距离档（#3325 第 7 项，4/4）。
                  showNoLocation={true}
                  capturedAt={toCapturedAt(photoCapturedAt, src)}
                  distanceBand={checkInLocationBand}
                />
              ))}
            </div>
            {/* 定位核对行（#1901）：没有定位时照片水印已显示
                「未提供定位」，这一行自己不渲染。 */}
            {checkInDistance !== undefined && (
              <AcceptanceDistanceRow lang={lang} check={checkInDistance} />
            )}
          </section>
        )}
        <section aria-label={t(lang, "requester.jobDetail.acceptance.after")}>
          <h3 className="text-sm font-medium">
            {t(lang, "requester.jobDetail.acceptance.after")}
          </h3>
          <div className="mt-2 flex flex-col gap-2">
            {evidencePhotoSrcs.map((src) => (
              <PhotoWatermark
                key={src}
                src={src}
                alt={t(lang, "requester.jobDetail.acceptance.after")}
                location={toGeoFix(evidenceLocation)}
                lang={lang}
                showNoLocation={true}
                capturedAt={toCapturedAt(photoCapturedAt, src)}
                distanceBand={evidenceLocationBand}
              />
            ))}
          </div>
          {evidenceDistance !== undefined && (
            <AcceptanceDistanceRow lang={lang} check={evidenceDistance} />
          )}
        </section>
      </div>
      <section>
        <h3 className="text-sm font-medium">
          {t(lang, "requester.jobDetail.acceptance.note")}
        </h3>
        {/* 完工说明的原文收进 <details>（#807），原文始终可查看（#5）。 */}
        <div className="mt-1 text-sm">
          <TranslatedText
            lang={lang}
            original={noteText}
            translated={translatedNoteText}
          />
        </div>
      </section>
    </>
  );
}

/**
 * 首次水合时读回用户在水合完成前已输入的改价新价，其余情况回落原价
 * （#3878，同 #3507 发单页的做法）。详情页的改价框是受控 input：慢网 /
 * 慢机上用户在水合前填的新价，会在水合提交时被 React 改回 state 里的
 * 原价，提交变成 priceUnchanged 停在详情页。只在带
 * data-form="change-price" 的表单里找 price——从发单页客户端导航进来
 * 的瞬间旧 DOM 里也有 name="price"。什么时候读、何时回落（服务端、已
 * 水合、表单不在、值为空）由 preHydrationValue 判定；doc 由调用方传，
 * 服务端传 undefined。读回的值不能直接当受控 state 的初值（理由见
 * app/ui/hydration.ts），先存着、水合后在 layout effect 里写回。
 */
export function changePricePreHydrationValue(
  doc: Document | undefined,
  fallbackPrice: string,
): string {
  const form = doc?.querySelector('form[data-form="change-price"]') ?? null;
  return preHydrationValue(form, "price", fallbackPrice);
}

export default function RequesterJobDetailPage() {
  const {
    lang,
    title,
    description,
    translatedTitle,
    translatedDescription,
    photoSrcs,
    organizationName,
    status,
    isDelivery,
    // 地址行（#1890 拆 1/2）：loader 已按四字段拼好，非送货类是 null。
    pickupAddress,
    dropoffAddress,
    timeWindowText,
    jobPriceCents,
    serviceFeeCents,
    paymentFeeCents,
    publishServiceFeeCents,
    variation,
    variationIndex,
    variationActionable,
    pendingVariationFeeCents,
    pendingVariationPaymentFeeCents,
    approvedVariationCents,
    variationServiceFeeCents,
    variationPaymentFeeCents,
    acceptance,
    completionEvidence,
    // 签到进度卡（#3834）：null（还没签到，或已交完工证据）时整块不渲染。
    checkInProgress,
    rejections,
    myRating,
    canRate,
    canMarkWorker,
    workerMark,
    canChangeWorkerMark,
    markWorkerSeq,
    workerAvatarSrc,
    workerSpokenLanguages,
    dispute,
    warranty,
    canEdit,
    canCancel,
    canIncreasePrice,
    cancelNoShow,
    noShow,
    noShowCancelledAtText,
    noShowReopenedAtText,
    noShowOverturnedAtText,
    noShowTimeline,
    canReopen,
    reopen,
    cancelCheckedIn,
    cancelPhase,
    cancelPrice,
    cancelCallOutFeeCents,
    cancelRefundCents,
    cancelFeeNetCents,
    cancelPaymentFeeNetCents,
    paymentAvailable,
    pendingTopUp,
    refund,
    // 开始前放弃退回的 Variation 三项（#3049）、Grab 前降价退的差价
    // （#3702）与前任 Assignment 已退款的 Variation 行（方案 A）：空数组
    // / 空列表时区块不渲染。
    variationAbandonmentRefunds,
    disputeJobAmountRefund,
    priceReductionRefunds,
    refundedVariationsOfPriorAssignments,
    postGrabCancel,
    originalAmounts,
    jobId,
    canRepublish,
    canCopy,
    abandonedAfterStart,
    abandonedPaymentFeeCents,
    canPay,
    canHide,
    awaitingPaymentConfirmation,
    orgChargeProcessing,
    chatHref,
    chatHistoryOnly,
  } = useLoaderData<typeof loader>();
  // 付款回跳的自动等待（#1874）：取数次数留在页面里，计满上限后
  // isConfirmingPayment 变 false，提示换回 Pay now（loader 仍下发 true
  // 也一样）。Organization 代看 canPay 为 false，loader 不会要求等待。
  // #2809：Organization 名义扣款的等 webhook 期间共用同一条轮询（每 2
  // 秒重取、最多 15 次），webhook 把状态推进成 open 后 loader 重跑把
  // orgChargeProcessing 变 false，轮询停。
  const paymentPollAttempts = usePaymentReturnPolling(
    awaitingPaymentConfirmation || orgChargeProcessing,
    jobId,
  );
  const confirmingPayment = isConfirmingPayment(
    awaitingPaymentConfirmation,
    paymentPollAttempts,
  );
  // 扣款提示只在还在轮询时显示：计满上限（webhook 迟迟不到）就停，
  // 状态签保留「付款处理中」，Member 手动刷新仍能看到最新状态。
  const orgCharging = isConfirmingPayment(
    orgChargeProcessing,
    paymentPollAttempts,
  );
  const actionData = useActionData<typeof action>();
  const submit = useSubmit();
  const navigation = useNavigation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  // 放弃补付的确认（#2294）：涉及资金流向的不可逆操作，同样二次确认。
  const [abandonOpen, setAbandonOpen] = useState(false);
  // 提交期间禁用改价与取消（并发双扣已由 #1491 / #2041 修掉：
  // 加价只记待补付、PI 按幂等键建，重复提交不再各扣一次）：
  // ConfirmDialog 没有 pending 属性，在弹窗外先禁用触发按钮。
  const busy = navigation.state !== "idle";

  // 改价的客户端判定（#394）与发布页共用 parsePrice（同一判定、同一
  // 上限），提交前后提示的错误码一致；输入 trim 后为空时不判定。
  // 原价 = loader 下发的当前价：改价框的初值，也是慢水合读回的回落值。
  const originalPrice = (jobPriceCents / 100).toFixed(2);
  // 慢水合读回（#3878，写法同 #3507 发单页）：慢网 / 慢机上用户在 JS
  // 水合接管前就能在 SSR 出来的改价框里输入；它是受控 input，水合提交时
  // React 把 DOM 改回 state 里的原价，水合前填的新价被悄悄改回，提交变成
  // priceUnchanged。惰性初始化跑在水合提交之前（DOM 还是用户输入后的
  // 样子），由 changePricePreHydrationValue 读回、只存起来；首次渲染的
  // state 仍用原价，与 SSR 输出一致（直接拿读回值当初值会 hydration
  // mismatch、整棵重建），水合后在 layout effect 里（绘制前，不闪）再写
  // 进 state。服务端渲染、客户端导航进来等情况读回值就是原价。
  const [preHydrationPrice] = useState(() =>
    changePricePreHydrationValue(
      typeof document === "undefined" ? undefined : document,
      originalPrice,
    ),
  );
  const [price, setPrice] = useState(originalPrice);
  // 重读后价格变了（本页改价成功、别的标签页改价后 409 重读，#3200 验收）
  // 输入框跟着同步到新价，不停在旧值或之前手输的值上。渲染期按上一次
  // 的价格比对后调整 state（React 文档「props 变化时调整 state」写法），
  // 价格没变的重读不碰正在输入的值。
  const [priceSyncedCents, setPriceSyncedCents] = useState(jobPriceCents);
  if (priceSyncedCents !== jobPriceCents) {
    setPriceSyncedCents(jobPriceCents);
    setPrice(originalPrice);
  }
  // 只在挂载时补一次（#3878）：依赖留空是有意的——挂载之后 loader 的价格
  // 会变（本页改价成功、别的标签页改价后重读），上面的同步负责把输入框
  // 带到新价；若在这里跟着重跑，会把新价盖成水合前读回的那个旧输入。
  useLayoutEffect(() => {
    if (preHydrationPrice !== originalPrice) {
      setPrice(preHydrationPrice);
    }
  }, []);
  const parsedPrice = price.trim() === "" ? undefined : parsePrice(price);
  const clientPriceError =
    parsedPrice !== undefined && "error" in parsedPrice
      ? parsedPrice.error
      : undefined;
  const parsedCents =
    parsedPrice !== undefined && "cents" in parsedPrice
      ? parsedPrice.cents
      : null;
  // 加价在收款开关关着时前后端都拦（action 同判定）：提示同一键、禁提交。
  const increaseUnavailable =
    parsedCents !== null && !paymentAvailable && parsedCents > jobPriceCents;
  // 无付款权限的企业 Member 加价（#3421）：客户端提前拦，与服务端同一
  // 判定（命令层拒 403 paymentNotAuthorized）；提示同一键、禁提交。
  // 拦截顺序与 action 一致（收款开关先于权限）。降价与取消不受影响。
  const increaseNotAuthorized =
    parsedCents !== null && !canIncreasePrice && parsedCents > jobPriceCents;
  // 服务端字段错误只在输入没变时回显（priceValue 是 action 收到的原值），
  // 客户端错误优先。#590 起 action 的 fieldErrors 是改价 / 评分两套的联合
  //（键不重叠）：只有改价的错误带 priceValue，按它收窄再取 price（键存
  // 在性检查，运行时语义同直接访问，写法同 worker.assignments.$assignmentId）。
  const serverPriceError =
    actionData !== undefined &&
    "priceValue" in actionData &&
    price === actionData.priceValue
      ? actionData.fieldErrors.price
      : undefined;
  let priceError: PriceFieldErrorCode | undefined =
    clientPriceError ?? serverPriceError;
  if (priceError === undefined && increaseUnavailable) {
    priceError = "priceIncreaseUnavailable";
  }
  if (priceError === undefined && increaseNotAuthorized) {
    priceError = "paymentNotAuthorized";
  }
  const priceSubmitDisabled =
    busy || price.trim() === "" || priceError !== undefined;
  // 字段错误码 → 文案：本页自有的四个键之外复用发布页的价格文案。
  let priceErrorText: string | undefined = undefined;
  if (priceError !== undefined) {
    switch (priceError) {
      case "priceUnchanged":
      case "priceIncreaseUnavailable":
      case "paymentNotAuthorized":
      case "paymentLimitExceeded":
        priceErrorText = t(
          lang,
          `requester.jobDetail.changePrice.error.${priceError}`,
        );
        break;
      default:
        priceErrorText = t(lang, `requester.postJob.error.${priceError}`);
    }
  }

  // Job 价格 / Service Fee 用术语键、合计用价格键（同 dev.ui 的用法）。
  // 合计行按状态换文案（#695 决定 Q1=A）：待付款、支付失败的单还没记账，
  // 两行金额取付款记录（loader 经 loadRequesterJobAccess 取），合计行
  // 写明「待付款」/「未扣款」；其余状态照旧「Total due」。
  // #2809：Organization 名义等扣款结果的单合计行写「付款处理中」，与状态签
  // 一致，页面不出现「待付款」。
  // #3423：个人付款回跳等 webhook（#3406 的 confirming 状态）合计行同样
  // 换「付款确认中」，与状态签一致；用 confirmingPayment（带轮询次数
  // 上限）而不是 loader 的 awaitingPaymentConfirmation，计满后与状态签
  // 一起回落「待付款」。
  let totalLabel = t(lang, "common.price.total");
  if (status === "pendingPayment" && orgChargeProcessing) {
    totalLabel = t(lang, "requester.jobDetail.totalProcessingPayment");
  } else if (status === "pendingPayment" && confirmingPayment) {
    totalLabel = t(lang, "requester.jobDetail.totalConfirmingPayment");
  } else if (status === "pendingPayment") {
    totalLabel = t(lang, "requester.jobDetail.totalAwaitingPayment");
  } else if (status === "paymentFailed") {
    totalLabel = t(lang, "requester.jobDetail.totalNotCharged");
  }
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    paymentFee: t(lang, "common.term.paymentFee"),
    total: totalLabel,
  };
  // 退款区三区（#1875，#2335）：已退的行显示 Refunded，网关还在处理的
  // 行显示 Refund processing；有差额记录的行（终态，#2335）单独成一类，
  // 按「已退 X、差额 Y 不会自动退回」显示两个金额。每行只进一个区，
  // 分开展示（ADR 0004）。没有已退行时 Refunded 区整区
  // 不渲染（退款还没派发时不许显示「Refunded」）；两格都是 0 的行
  //（如没有退款分录的 0 元 Service Fee）跟着 Refunded 区按现状显示，
  // 不显示成「处理中 NZ$0」。Refunded 区在三项全退齐全时给一行退款
  // 合计；三项都还在途时 Refund processing 区给（#3020，口径见下）。
  const refundCardLines =
    refund === null
      ? []
      : [
          {
            label: priceLabels.jobPrice,
            kind: "jobPrice" as const,
            ...refund.jobPrice,
          },
          {
            label: priceLabels.serviceFee,
            kind: "serviceFee" as const,
            ...refund.serviceFee,
          },
          // 支付手续费随整单退款一起退（ADR 0033，#2996）：有三笔格金额
          // 才显示这一行，旧单（没有 Refund Payment Fee 分录）三格都是
          // 0，维持两行。照旧分开展示（ADR 0004）。
          ...(refund.paymentFee !== undefined &&
          refund.paymentFee.refundedCents +
            refund.paymentFee.processingCents +
            refund.paymentFee.notAutoRefundedCents >
            0
            ? [
                {
                  label: priceLabels.paymentFee,
                  kind: "paymentFee" as const,
                  ...refund.paymentFee,
                },
              ]
            : []),
        ];
  const partialRefundLines = refundCardLines.filter(
    (line) => line.notAutoRefundedCents > 0,
  );
  const refundedRefundLines = refundCardLines.filter(
    (line) =>
      line.notAutoRefundedCents === 0 &&
      (line.refundedCents > 0 || line.processingCents === 0),
  );
  const showRefundedCard = refundedRefundLines.some(
    (line) => line.refundedCents > 0,
  );
  const processingRefundLines = refundCardLines.filter(
    (line) => line.notAutoRefundedCents === 0 && line.processingCents > 0,
  );
  // 退款合计行（#3020）：只在三项全退齐全——Job 价格、Service Fee、
  // 支付手续费三行都已退，没有在途（Refund processing 区为空）、没有
  // 差额（差额行不进 Refunded 区）——的 Refunded 卡给一行「退款合计」，
  // 等于三项退款之和。旧单没有支付手续费行、处理中卡、差额卡都不出
  // 合计（分项照旧分开展示，ADR 0004；#3020 验收：合计只在全退路径
  // 出现）。
  const refundedKinds = new Set(refundedRefundLines.map((line) => line.kind));
  const refundTotalCents =
    processingRefundLines.length === 0 &&
    refundedKinds.has("jobPrice") &&
    refundedKinds.has("serviceFee") &&
    refundedKinds.has("paymentFee")
      ? refundedRefundLines.reduce((sum, line) => sum + line.refundedCents, 0)
      : null;
  // 刚取消、三项全退都还在途时（Refunded 区不渲染）同样在 Refund
  // processing 卡三行下给一行退款合计，等于三项处理中金额之和（#3020
  // 验收：确认取消后退款卡就有合计行）。三项分在两张卡里（部分已退、
  // 部分在途）或有差额时哪张都不出合计。
  const processingKinds = new Set(
    processingRefundLines.map((line) => line.kind),
  );
  const processingRefundTotalCents =
    refundedRefundLines.length === 0 &&
    partialRefundLines.length === 0 &&
    processingKinds.has("jobPrice") &&
    processingKinds.has("serviceFee") &&
    processingKinds.has("paymentFee")
      ? processingRefundLines.reduce(
          (sum, line) => sum + line.processingCents,
          0,
        )
      : null;
  // 发布时金额卡显不显示合计行（#3020）：Job 价格、
  // Service Fee、支付手续费三项的退款金额（已退 + 处理中，即发单方
  // 实际拿到手的钱，与网关进度无关）逐项等于发布时金额才显示——没改
  // 过价的单两张卡合计一致；改过价的单退款按新价退，逐项不等，卡上
  // 不显示合计行（人工决定），免得同一页出现两个金额不同的合计。
  // 有差额（notAutoRefundedCents > 0，#3221）时也不显示：差额不自动
  // 退回，合计口径只有已退 + 处理中，逐项小于发布时金额，合计行会把
  // 差额当成已退金额。
  const refundLineCents = (
    line:
      | {
          refundedCents: number;
          processingCents: number;
          notAutoRefundedCents: number;
        }
      | undefined,
  ) =>
    line === undefined ? 0 : line.refundedCents + line.processingCents;
  const originalAmountsAreRefund =
    originalAmounts !== null &&
    refund !== null &&
    refundLineCents(refund.jobPrice) === originalAmounts.jobPriceCents &&
    refundLineCents(refund.serviceFee) === originalAmounts.serviceFeeCents &&
    refundLineCents(refund.paymentFee) === originalAmounts.paymentFeeCents;
  // 开工后放弃的提示按终态三分（#1876，#2335）：差额（partial）把已退
  // 与差额两个金额填进文案（fillTemplate + formatNzd），分开写不合并
  //（ADR 0004）。支付手续费 Grab 后不退（ADR 0033 §6）：发布时付了
  // 支付手续费的单用 *PaymentFee 变体写明「不退」及金额（#3020 验收
  // 2）；0（旧快照平台承担）用不提支付手续费的原文案。
  let abandonedAfterStartHintText: string | undefined = undefined;
  if (abandonedAfterStart !== null) {
    const abandonedPaymentFee = abandonedPaymentFeeCents ?? 0;
    const withPaymentFee = abandonedPaymentFee > 0;
    let hintKey:
      | "requester.jobDetail.republish.hintProcessingPaymentFee"
      | "requester.jobDetail.republish.hintProcessing"
      | "requester.jobDetail.republish.hintShortfallPaymentFee"
      | "requester.jobDetail.republish.hintShortfall"
      | "requester.jobDetail.republish.hintPaymentFee"
      | "requester.jobDetail.republish.hint";
    switch (abandonedAfterStart.status) {
      case "processing":
        hintKey = withPaymentFee
          ? "requester.jobDetail.republish.hintProcessingPaymentFee"
          : "requester.jobDetail.republish.hintProcessing";
        break;
      case "partial":
        hintKey = withPaymentFee
          ? "requester.jobDetail.republish.hintShortfallPaymentFee"
          : "requester.jobDetail.republish.hintShortfall";
        break;
      case "refunded":
        hintKey = withPaymentFee
          ? "requester.jobDetail.republish.hintPaymentFee"
          : "requester.jobDetail.republish.hint";
        break;
    }
    abandonedAfterStartHintText = fillTemplate(t(lang, hintKey), {
      refunded: formatNzd(abandonedAfterStart.refundedCents, lang),
      shortfall: formatNzd(abandonedAfterStart.notAutoRefundedCents, lang),
      paymentFee: formatNzd(abandonedPaymentFee, lang),
    });
  }

  // 评分表单（#591）的字段错误：分数只有 invalid 一个错误码。fieldErrors
  // 是改价 / 评分两套的联合（键不重叠），按 score 键收窄（运行时语义同
  // 直接访问，写法同 worker.assignments.$assignmentId）。
  const scoreError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "score" in actionData.fieldErrors &&
    actionData.fieldErrors.score !== undefined
      ? t(lang, `worker.assignment.rating.error.${actionData.fieldErrors.score}`)
      : undefined;

  // 打回表单（#768）的字段错误：fieldErrors 是本页各表单的联合（键不
  // 重叠），按 reason / photo 键收窄（运行时语义同直接访问，写法同
  // scoreError）。照片错误码与 Worker 完工表单同一套（collectPhotos），
  // 文案共用 worker.assignment.error.photo.*，不重复定义。
  const rejectReasonError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "reason" in actionData.fieldErrors &&
    actionData.fieldErrors.reason !== undefined
      ? t(
          lang,
          `requester.jobDetail.reject.error.reason.${actionData.fieldErrors.reason}`,
        )
      : undefined;
  const rejectPhotoError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "photo" in actionData.fieldErrors &&
    actionData.fieldErrors.photo !== undefined
      ? t(lang, `worker.assignment.error.photo.${actionData.fieldErrors.photo}`)
      : undefined;

  // 发起 Warranty Claim 的说明字段错误（#1542）：同上按 description 键
  // 收窄；错误码只有 parseStrictText 的三种，文案键由模板字符串的类型
  // 兜住（字典缺键是编译错误）。
  const claimDescriptionError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "description" in actionData.fieldErrors &&
    actionData.fieldErrors.description !== undefined
      ? t(
          lang,
          `requester.jobDetail.warranty.error.${actionData.fieldErrors.description}`,
        )
      : undefined;
  // 发起质保期 Dispute 表单（#1978）的字段错误：同上按
  // disputeStatement / disputePhoto 键收窄（fieldErrors 是本页各表单的
  // 联合，键不重叠）。照片错误码与 Worker 完工表单同一套
  //（collectPhotos），文案用 requester 自己的键。
  const disputeStatementError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "disputeStatement" in actionData.fieldErrors &&
    actionData.fieldErrors.disputeStatement !== undefined
      ? t(
          lang,
          `requester.jobDetail.warranty.dispute.error.statement.${actionData.fieldErrors.disputeStatement}`,
        )
      : undefined;
  const disputePhotoError =
    actionData !== undefined &&
    "fieldErrors" in actionData &&
    "disputePhoto" in actionData.fieldErrors &&
    actionData.fieldErrors.disputePhoto !== undefined
      ? t(
          lang,
          `requester.jobDetail.warranty.dispute.error.photo.${actionData.fieldErrors.disputePhoto}`,
        )
      : undefined;
  // 发起表单和「已结束」提示只跟挡住再发起的 Claim 互斥（#1543，#1699
  // 改用 RAISE_BLOCKING_CLAIM_STATUSES、与 Core 同口径）：区块列出全部
  // Claim 之后，已结束（含另派取消退回 refused）的不拦表单，reassigned
  // 时既不给表单也不显示「已结束」提示。
  const hasBlockingClaim =
    warranty !== null &&
    warranty.claims.some((claim) =>
      RAISE_BLOCKING_CLAIM_STATUSES.includes(claim.status),
    );

  // 409 的冲突文案按 intent 区分（#591、#602、#824、#768）：rate 是评分
  // 专用的（已评过 / 状态不可评共用一条），批准 / 拒绝 Variation、
  // escalate、reject、raiseWarrantyClaim（再按 reason 分三种，#1542）、
  // confirmWarrantyRepair（#1583）的各自一条，accept（无 intent）与改价 /
  // 取消沿用各自文案。不用嵌套三元，这里先算好再渲染。
  //
  // 批准超出累计上限（#727）的提示单独算（#2162 挪进待批准卡片）：它不是
  // 状态冲突（Assignment 没变），action 返回的是 variationRejected 而不是
  // conflict，文案各用各的键。卡片在渲染时（下面 variationActionable &&
  // variation 非 null，与卡片同一条件）提示显示在卡片内按钮区上方
  //（decided 选 A）；409 重读 loader 后卡片不再渲染（Variation 过期或已变
  // rejected / expiredUnpaid，此时已拒绝或已过期（未付款）卡片仍占着
  // #variation 锚点）时回落到下面共用 alert，不吞掉提示。
  const capExceededText =
    actionData !== undefined && "variationRejected" in actionData
      ? t(lang, "requester.jobDetail.variation.capExceeded")
      : undefined;
  const claimConflict = claimConflictReason(actionData);
  // 放弃补付的 409 提示（#2294）：机器码 → 区块内一行文案（渲染处取键）。
  // pendingFirst（PCH-007）另带那笔待补付的目标价，在页面按发单方语言
  // 格式化（action 只传分值）。
  const topUpError =
    actionData !== undefined && "topUpError" in actionData
      ? actionData.topUpError
      : undefined;
  const pendingNewPrice =
    actionData !== undefined && "pendingNewPrice" in actionData
      ? actionData.pendingNewPrice
      : undefined;
  // 延长重新放出的 400（#2706）：表单里的 newEnd 非法（格式、控制字
  // 符、不存在的日期 / 夏令时跳过的时刻、越界）→ No-show 卡片的结束
  // 时间输入框就近显示一条「结束时间无效」（Field 的 error）。超上限
  //（#2816 X11）是单独的 400：带服务端按阅读者语言格式化好的最晚时刻，
  // 字段错误写明「最晚只能延到 <时间>」，不走「无效」那条。
  const reopenEndInvalid =
    actionData !== undefined &&
    "error" in actionData &&
    actionData.error === "reopenEnd";
  const reopenEndTooLateMaxEndText =
    actionData !== undefined &&
    "error" in actionData &&
    actionData.error === "reopenEndTooLate"
      ? actionData.maxEndText
      : undefined;
  const reopenEndTooLateText =
    reopenEndTooLateMaxEndText === undefined
      ? undefined
      : fillTemplate(t(lang, "requester.jobDetail.noShow.extendTooLate"), {
          time: reopenEndTooLateMaxEndText,
        });
  let conflictText: string | undefined = undefined;
  if (actionData !== undefined && "conflict" in actionData) {
    if (!("intent" in actionData)) {
      conflictText = t(lang, "requester.jobDetail.acceptance.conflict");
    } else if (actionData.intent === "rate") {
      conflictText = t(lang, "requester.jobDetail.rating.conflict");
    } else if (actionData.intent === "cancelStale") {
      // 价格变化导致的落败（#3203、#3324）用专用文案：提示金额可能已变，
      // 别和阶段变化的「工人的状态有变化」混在一起。reason / currentStatus
      // 按键运行时读（useActionData 的合并类型排不出它们，同
      // claimConflictReason）。
      const staleReason: unknown =
        "reason" in actionData ? actionData.reason : undefined;
      const staleStatus: unknown =
        "currentStatus" in actionData ? actionData.currentStatus : undefined;
      if (staleReason === "price") {
        conflictText = t(lang, "requester.jobDetail.cancelJob.priceStale");
      } else if (staleStatus === "open" || staleStatus === "grabbed") {
        // 阶段落败且服务端重读到了当前状态（CAN-024，#3828）：点明现在是
        // 什么状态，别只说「状态或价格有变化」。action 只在重读后仍可取消
        // 时才下发，取值只有 open / grabbed；状态名与标题徽章同一条文案
        //（isDelivery 同口径）。
        conflictText = fillTemplate(
          t(lang, "requester.jobDetail.cancelJob.statusStale"),
          { status: t(lang, requesterStatusKey(staleStatus, isDelivery)) },
        );
      } else {
        conflictText = t(lang, "requester.jobDetail.cancelJob.stale");
      }
    } else if (actionData.intent === "changePrice") {
      // 改价落败且价格被并发改动（#3435）：价格专用文案，带服务端重读
      // 的当前价。reason / currentPrice 按键运行时读（useActionData 的
      // 合并类型排不出它们，同上面的 cancelStale）；reason=phase（状态
      // 真的变了）仍落到通用的 editConflict。
      const staleReason: unknown =
        "reason" in actionData ? actionData.reason : undefined;
      const currentPrice: unknown =
        "currentPrice" in actionData ? actionData.currentPrice : undefined;
      conflictText =
        staleReason === "price" && typeof currentPrice === "number"
          ? fillTemplate(
              t(lang, "requester.jobDetail.changePrice.priceStale"),
              { price: formatNzd(currentPrice, lang) },
            )
          : t(lang, "requester.jobDetail.editConflict");
    } else if (actionData.intent === "escalate") {
      conflictText = t(lang, "requester.jobDetail.dispute.escalateConflict");
    } else if (actionData.intent === "reject") {
      conflictText = t(lang, "requester.jobDetail.reject.conflict");
    } else if (actionData.intent === "hide") {
      // 隐藏撞上状态变化（#1414）：一条自己的文案，不落到通用的
      // editConflict（那里说的是「改价或取消」）。
      conflictText = t(lang, "requester.jobDetail.paymentFailed.hideConflict");
    } else if (actionData.intent === "confirmWarrantyRepair") {
      // 确认返修完成的冲突（#1583）一条文案：不能落到通用的 editConflict。
      conflictText = t(lang, "requester.jobDetail.warranty.confirmConflict");
    } else if (actionData.intent === "raiseWarrantyDispute") {
      // 发起质保期 Dispute 的冲突（#1978）一条文案：Claim 已不是可争议
      // 的状态（被别处处理、质保期已过或已有 Dispute）。
      conflictText = t(lang, "requester.jobDetail.warranty.dispute.conflict");
    } else if (claimConflict !== undefined) {
      // 发起 Warranty Claim 的三种冲突（#1542）按 reason 各一条文案。
      conflictText = t(
        lang,
        `requester.jobDetail.warranty.conflict.${claimConflict}`,
      );
    } else if (
      actionData.intent === "approveVariation" ||
      actionData.intent === "rejectVariation"
    ) {
      conflictText = t(lang, "requester.jobDetail.variation.conflict");
    } else if (
      actionData.intent === "markWorker" ||
      actionData.intent === "unmarkWorker"
    ) {
      conflictText = t(lang, "requester.jobDetail.workerMark.conflict");
    } else {
      conflictText = t(lang, "requester.jobDetail.editConflict");
    }
  }

  // 改价 / 取消的 409 文案显示位置（#3435）：「改价或取消」卡片正在渲染
  //（canEdit || canCancel，#3445 起已判 No-show 时整卡不渲染，加
  // noShow === null）且冲突的 intent 属于改价 / 取消时，红字放进卡片内、
  // 按钮附近，离表单近、手机上看得到；409 会强制重读 loader，状态已被
  // 别处推进、卡片消失（已取消、evidenceSubmitted 之后）时卡片外的回退
  // 仍要显示（PR #370 review 的原始动机）。同一条提示只出现一处。
  const conflictInManageCard =
    conflictText !== undefined &&
    (canEdit || canCancel) &&
    noShow === null &&
    actionData !== undefined &&
    "conflict" in actionData &&
    "intent" in actionData &&
    (actionData.intent === "changePrice" ||
      actionData.intent === "cancel" ||
      actionData.intent === "cancelStale");

  // 结案的裁决文案（#824）：全付 Worker 与拆分各一句；拆分带金额，用
  // 前后缀键拼（t 不支持插值，写法同验收的 payPrefix）。全退不走这里：
  // 引导句和逐项金额在下面的 FullRefundBreakdown 里（#3773）。
  let resolvedText: string | undefined = undefined;
  if (dispute?.kind === "resolved" && dispute.verdictKind !== "refundRequester") {
    if (dispute.verdictKind === "payWorker") {
      resolvedText = t(lang, "requester.jobDetail.dispute.resolved.payWorker");
    } else {
      resolvedText =
        t(lang, "requester.jobDetail.dispute.resolved.splitPrefix") +
        formatNzd(dispute.refundCents, lang) +
        t(lang, "requester.jobDetail.dispute.resolved.splitSuffix");
    }
  }

  // 标题旁徽章（#2163，#956 拆）：资金裁决经财务确认结案后 Assignment 仍
  // 停在 disputed（#22 决定 2A），徽章按共用口径换成 disputeResolved。
  const badgeStatus = disputeBadgeStatus(status, dispute?.kind === "resolved");
  // 误判成立且 Job 仍是 grabbed（#2770）：状态签换成 disputeResolved 的
  // 色调与图标（neutral + CheckCircle）——「已撤销」不是灰色叉的口气。
  // 与撤销文案同用这个组合条件切换；Job 已取消 / 已放出的 No-show 单
  // （cancelNoShow 为假）不走这里，状态签照旧显示 Job 状态。
  const noShowOverturnedGrabbed =
    cancelNoShow && noShowOverturnedAtText !== null;
  // 状态签文案（#2734）：判了 No-show 且 Job 仍是 grabbed 时用 No-show
  // 专用文案，误判成立换成撤销文案；其余（含取消 / 放出后的 No-show
  // 单）按共用映射显示 Job 状态。
  let statusBadgeKey: MessageKey;
  if (cancelNoShow) {
    statusBadgeKey = noShowOverturnedGrabbed
      ? "requester.status.noShowOverturned"
      : "requester.status.noShow";
  } else {
    statusBadgeKey = requesterStatusKey(badgeStatus, isDelivery, {
      orgCharge: orgChargeProcessing,
      // 付款回跳的确认中（#3406）：用带轮询次数上限的 confirmingPayment，
      // 不用 loader 的 awaitingPaymentConfirmation——计满 15 次后提示
      // 换回 Pay now，状态签也要回到「Awaiting payment」，不能卡在
      // 「Confirming payment」。与 orgCharge 互斥（代看的单不轮询）。
      confirming: confirmingPayment,
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {/* 标题只放译文纯文本：TranslatedText 是块级元素进不了
                PageHeader 的 h1，原标题收进标题下方的「Show original」
                展开区（#807、#3373）。 */}
            {translatedTitle ?? title}
            {/* 标题是机翻内容时同样加标记（#3303，JOB-052）：写法同
                Worker 详情页标题下方的标记，全站样式一致；译文为空串按
                无译文处理（同 TranslatedText 的口径）。 */}
            {translatedTitle ? <MachineTranslatedMark lang={lang} /> : null}
            {/* 已判 No-show 且 Job 仍是 grabbed（#2660 #2651 验收遗留）：
                状态签用 No-show 专用文案，不再显示「工人已退出」——
                Worker 并没有主动退出，是被规则判定的。误判成立（#2734）
                时换成撤销文案，色调与图标同用 disputeResolved 的
                neutral + CheckCircle（#2770）；Job 已取消 / 重新放出成
                open 时状态签照旧显示 Job 状态——那才是 Requester 要知道
                的当前状态，撤销这件事在 No-show 卡片里完整展示（#2734
                的 sandcastle:decided 选 A）。 */}
            <StatusBadge
              status={noShowOverturnedGrabbed ? "disputeResolved" : badgeStatus}
              label={t(lang, statusBadgeKey)}
            />
          </span>
        }
        actions={
          /* PageHeader 的 actions 容器只收缩不换行：「查看聊天记录」比
             「聊天」长（#2685），393 宽的 iPhone 上两个按钮超出可用宽度，
             这里自己包一层 flex-wrap——放得下时仍并排、放不下时换行。 */
          <div className="flex flex-wrap items-center gap-2">
            {/* 聊天入口（#1529）：有未放弃的 Assignment 才渲染（loader 给
                chatHref）。与返回按钮同为 secondary——本页的主操作（确认
                验收、去付款等）在下面的卡片里，这里不放 primary。No-show /
                Job 取消后文案换成「查看聊天记录」（#2685），链接不变。 */}
            {chatHref !== null && (
              <Button as="link" variant="secondary" to={chatHref}>
                {t(lang, chatHistoryOnly ? "chat.viewHistory" : "chat.open")}
              </Button>
            )}
            <Button as="link" variant="secondary" to="/requester/jobs">
              {t(lang, "requester.jobDetail.backToList")}
            </Button>
          </div>
        }
      />
      {/* 标题的原文（#3373）：机翻标记只属于标题字段，原标题由标题
          下方自己的「Show original」展开；描述字段的标记与展开区由
          TranslatedText 按描述自身判断，两者互不影响。 */}
      <TranslatedTitleOriginal
        lang={lang}
        translatedTitle={translatedTitle}
        original={title}
      />
      {/* 时间窗口单独成块（#159）：不再挂在「工单描述」标题下面，
          免得被当成描述的一部分；写法同 Worker 详情页的时间窗口 Card。
          Organization 名义的单加一行 Organization 名（#767 拆 2+3）：
          Member 打开时能看到单子归属的组织；本人的单不下发这行。 */}
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
        {organizationName !== null && (
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "requester.jobDetail.organizationLabel")}
            <span className="ml-2 text-foreground">{organizationName}</span>
          </p>
        )}
      </Card>
      {/* 取货 / 送达地址（#1890 拆 1/2）：时间窗口卡之后、描述卡之前，
          写法同 Worker 详情页的地址卡。坐标是隐私数据（ADR 0017），
          loader 不下发坐标，这里只显示拼好的地址行；非送货类的送达行
          loader 固定 null，不渲染。字段为空的行不渲染，没有悬空逗号。 */}
      {(pickupAddress !== null || dropoffAddress !== null) && (
        <Card>
          {pickupAddress !== null && (
            <p className="text-sm text-muted-foreground">
              {/* 非送货类没有「取货」，标签用「地址」（同发单页：只有
                  送货类才给这四字段加「取货地址」小标题）。 */}
              {t(
                lang,
                isDelivery
                  ? "requester.jobDetail.pickupAddress"
                  : "requester.jobDetail.address",
              )}
              <span className="ml-2 text-foreground">{pickupAddress}</span>
            </p>
          )}
          {/* 兜底：送达行只在送货类渲染，loader 写错也不会给非送货单多一行。 */}
          {isDelivery && dropoffAddress !== null && (
            <p className="mt-1 text-sm text-muted-foreground">
              {t(lang, "requester.jobDetail.dropoffAddress")}
              <span className="ml-2 text-foreground">{dropoffAddress}</span>
            </p>
          )}
        </Card>
      )}
      {/* 签到进度卡（#3834，CHK-001/007）：工人已签到、还没交完工证据时
          显示签到时间与定位核对行（#1901 的同一个组件、同一口径：精确
          距离超 500 米带 Location Mismatch 标记，没有精确坐标显示按
          suburb 的估算，没提供定位时距离行不渲染）。地址卡之后、描述卡
          之前。交了证据后 loader 收回这块，签到距离只在验收区出现一次。
          坐标是隐私数据（ADR 0017）：loader 只下发格式化好的时间与距离
          行，这里没有坐标可显示。 */}
      {checkInProgress !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.checkIn.title")}
          </h2>
          <div className="mt-3 flex flex-col gap-1 empty:mt-0">
            {checkInProgress.checkedInAtText !== null && (
              <p className="text-sm text-muted-foreground">
                {t(lang, "requester.jobDetail.checkIn.time")}
                <span className="ml-2 text-foreground tabular-nums">
                  {checkInProgress.checkedInAtText}
                </span>
              </p>
            )}
            <AcceptanceDistanceRow
              lang={lang}
              check={checkInProgress.checkInDistance}
            />
          </div>
        </Card>
      )}
      <Card>
        <h2 className="text-base font-semibold">
          {t(lang, "requester.jobDetail.descriptionTitle")}
        </h2>
        {/* 描述的原文收进 <details>（#807）：用户内容保存原文，界面上
            始终可以查看原文（#5）。标记与展开按描述字段自身判断（#3373）：
            描述没有译文时只显示原文，不挂标题的标记；原标题在标题下方
            的 TranslatedTitleOriginal 里。 */}
        <div className="mt-3 text-sm">
          <TranslatedText
            lang={lang}
            original={description.text}
            translated={translatedDescription}
          />
        </div>
      </Card>
      {/* Job 发布照片（#2266）：不是现场证据，不加 PhotoWatermark；没有
          照片的单整块不渲染。网格同打回照片（sm 以上两栏）。 */}
      {photoSrcs.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.photosTitle")}
          </h2>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {photoSrcs.map((src, index) => (
              <img
                key={src}
                src={src}
                alt={`${t(lang, "requester.jobDetail.photoAlt")} ${index + 1}`}
                className="h-auto w-full"
              />
            ))}
          </div>
        </Card>
      )}
      {/* 已取消的单一律不渲染带「合计应付」的 PriceBreakdown（#783 的
          决定）：Grab 后取消（#893）金额由取消金额卡按账本分行列出，
          Grab 前取消只看下面的发布时金额卡（#695）与退款区（取消后服务
          费取账本净额会是 0，「合计应付」对不上退款金额）；已批准
          Variation 一节仍照常显示。两者都没有时整张卡不渲染。没人抢、
          到点过期并已退款的单（#1574）同理，只看下面的退款区。 */}
      {((status !== "cancelled" && refund === null) ||
        approvedVariationCents > 0 ||
        // 前任 Assignment 已退款的 Variation（#3049 方案 A）：当前没有
        // 已批准金额时这一节也要显示，标签行有地方渲染。
        refundedVariationsOfPriorAssignments.length > 0) && (
        <Card>
          {status !== "cancelled" && refund === null && (
            <PriceBreakdown
              audience="requester"
              jobPriceCents={jobPriceCents}
              serviceFeeCents={publishServiceFeeCents}
              paymentFeeCents={paymentFeeCents}
              labels={priceLabels}
              lang={lang}
            />
          )}
          {/* 去付款（#1482）：本人待付款的单在明细下方给回付款页的按钮
             （金额与确认扣款都在付款页，这里只放链接，按钮本身不写金额）。
             只跟 loader 的 canPay 走、不看 status：Organization Member 代看
             的待付款单付款页是 404，不能显示。付款回跳的等待期间（#1874）
             不显示按钮——付款可能已在推进，再点会建新的 PaymentIntent；
             换成「付款确认中」提示（#3406：状态签同换）。usePaymentReturnPolling 在浏览器端每
             2 秒重取一次，计满 15 次（confirmingPayment 变 false）恢复按钮；
             付款推进后 loader 重跑把 awaitingPaymentConfirmation 变 false，
             提示消失、轮询停。 */}
          {canPay && confirmingPayment && (
            <div className="mt-4">
              <Alert
                tone="info"
                title={t(lang, "requester.jobDetail.confirmingPayment.title")}
              >
                {t(lang, "requester.jobDetail.confirmingPayment.body")}
              </Alert>
            </div>
          )}
          {canPay && !confirmingPayment && (
            <div className="mt-4">
              <Button as="link" to={`/requester/jobs/${jobId}/pay`}>
                {t(lang, "requester.jobDetail.payNow")}
              </Button>
            </div>
          )}
          {/* Organization 名义扣款的中间态（#2809）：待付款但扣款在平台
             侧进行（ADR 0010），等 webhook（约 1 秒）的期间在明细下方
             显示 info 提示——「待付款」状态签已换成「付款处理中」，这
             条解释扣款在做什么、页面会自动更新。计满轮询上限（webhook
             迟迟不到）就停，不再显示；状态推进后 loader 重跑把
             orgChargeProcessing 变 false，提示消失。canPay 与
             orgChargeProcessing 互斥（付款页对 Organization 名义的单一律
             404），不会与上面的提示 / 按钮同时出现。 */}
          {orgCharging && (
            <div className="mt-4">
              <Alert
                tone="info"
                title={t(lang, "requester.jobDetail.orgCharging.title")}
              >
                {t(lang, "requester.jobDetail.orgCharging.body")}
              </Alert>
            </div>
          )}
          {/* 待补付（#2124，ADR 0018）：加价只记待补付期间，明细仍是
             旧价；下方一行「待补付」徽章 + 到账后生效的新价格，再给去
             付款页的链接（差额与确认都在付款页，这里只放入口）。Top-up
             applied 后 loader 不再下发，区块消失、只剩新价格；Job 不是
             open（被 Grab 等）时 loader 也不下发，组件再按状态挡一道——
             库里留着的 pending 由到账 / 退款流程照常推进，页面不显示。 */}
          {pendingTopUp !== null && status === "open" && (
            <div className="mt-3 border-t border-border pt-3 text-sm">
              <div className="flex items-center justify-between gap-4 py-1.5">
                <span className="inline-flex items-center whitespace-nowrap rounded-full bg-warning-soft px-2.5 py-1 text-[13px] font-semibold text-warning">
                  {t(lang, "requester.jobDetail.topUp.pendingBadge")}
                </span>
                <Money cents={pendingTopUp.newPrice} lang={lang} />
              </div>
              {/* 补付期间降过价（#2154）：付了也会被 confirmTopUp 全额退
                 回，不给付款链接，只给放弃。 */}
              {pendingTopUp.stale && (
                <p className="mt-2 text-muted-foreground">
                  {t(lang, "requester.jobDetail.topUp.stale")}
                </p>
              )}
              {/* 补付权限（#2353，ADR 0010）：有权付这笔补付的人（个人单
                  发单方、admin、额度足够的 Member）给「去付款」「放弃补
                  付」；没有的 Member 仍看到待补付与金额，按钮换一行提示。 */}
              {pendingTopUp.canPay ? (
                <div className="mt-2 flex flex-wrap gap-3">
                  {!pendingTopUp.stale && (
                    <Button
                      as="link"
                      to={`/requester/jobs/${jobId}/pay?topUp=${encodeURIComponent(pendingTopUp.id)}`}
                    >
                      {t(lang, "requester.jobDetail.topUp.payLink")}
                    </Button>
                  )}
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() => setAbandonOpen(true)}
                  >
                    {t(lang, "requester.jobDetail.topUp.abandon")}
                  </Button>
                </div>
              ) : (
                <p className="mt-2 text-muted-foreground">
                  {t(lang, "requester.jobDetail.topUp.noPermission")}
                </p>
              )}
              {/* 涉及资金的确认（MASTER.md 第 7 节：写明金额与对象）——
                  还没扣款，正文写明是取消待补付的付款、价格保持现价，再
                  跟一行这笔待补付的金额（差额 + Service Fee + 支付手续费）；POST 用
                  useSubmit 提交到本路由（同上面取消工单的写法）。 */}
              {pendingTopUp.canPay && (
                <ConfirmDialog
                  open={abandonOpen}
                  onOpenChange={setAbandonOpen}
                  tone="destructive"
                  title={t(
                    lang,
                    "requester.jobDetail.topUp.abandonConfirmTitle",
                  )}
                  confirmLabel={t(lang, "requester.jobDetail.topUp.abandon")}
                  cancelLabel={t(lang, "common.ui.cancel")}
                  onConfirm={() => {
                    const formData = new FormData();
                    formData.set("intent", "abandonTopUp");
                    // 提交时看到的那笔（#3407）：action 拿它区分「webhook
                    // 已把这笔推进成 applied」（409 无法放弃）与幂等的
                    // 重复提交（302 回本页）。
                    formData.set("topUpId", pendingTopUp.id);
                    submit(formData, { method: "post", action: "." });
                  }}
                >
                  <p>
                    {t(lang, "requester.jobDetail.topUp.abandonConfirmBody")}
                  </p>
                  <div className="mt-2 flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.topUp.abandonConfirmAmount",
                      )}
                    </span>
                    <Money cents={pendingTopUp.totalCents} lang={lang} />
                  </div>
                  {/* 放弃后价格（R5-18，#3021）：Job 恢复到的价格——当前
                      已付的 jobPriceCents，不随这笔待补付变。 */}
                  <div className="mt-1.5 flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.topUp.abandon.priceAfter",
                      )}
                    </span>
                    <Money cents={jobPriceCents} lang={lang} />
                  </div>
                </ConfirmDialog>
              )}
            </div>
          )}
          {/* 409 的提示（放弃失败 / 先放弃再改价，#2353）：价格卡内、
              待补付区块下方（区块不渲染时提示仍在价格卡内）——409 后
              页面重读，这笔可能已被 webhook 转为 applied（pendingTopUp
              变 null、上面的区块不再渲染），提示不能跟着一起消失。 */}
          {topUpError !== undefined && (
            <p role="alert" className="mt-3 text-destructive">
              {topUpErrorAlertText(lang, topUpError, pendingNewPrice)}
            </p>
          )}
          {/* 已批准的追加金额与追加 Service Fee（#602）：在明细下方手写这几行
             （PriceBreakdown 的 props 固定为价格 / 费用 / 合计三行）。#3012
              起按节汇总显示支付手续费与小计：小计只合计本节（追加金额 +
              追加 Service Fee + 追加支付手续费），不并入上方的「合计应付」
             ——合并仍违反 ADR 0004 第 4 条，分节小计正是「另行扣款」的
              金额，与运营资金流水的「已收款」对得上。 */}
          {/* 小节标题与分隔线（#602 验收）：追加两行紧贴在「合计应付」下方时
              容易被读成合计已含追加；单列一节并写明另行扣款、不含在上方合计。 */}
          {/* #variation 锚点（#1534 拆 2/9）：同一时刻只给一处加 id——
              优先级：待批准卡片 > 已拒绝 / 已过期（未付款）卡片 > 这里
              （前面几张卡片都不显示时才加，见本票 sandcastle:decided 评论）。 */}
          {(approvedVariationCents > 0 ||
            refundedVariationsOfPriorAssignments.length > 0) && (
            <div
              className="mt-3 border-t border-border pt-3 text-sm"
              {...(variation === null ||
                (!variationActionable &&
                  variation.status !== "rejected" &&
                  variation.status !== "expiredUnpaid")
                ? { id: "variation" }
                : {})}
            >
              <p className="pb-1 font-medium">
                {t(lang, "requester.jobDetail.variation.approvedSection")}
              </p>
              {/* 当前 Assignment 的三项与小计（#3014 起只算当前
                  Assignment）：没有已批准金额（如 A1 开始前放弃、A2 还没
                  批过）时整段不渲染，下面只列前任的已退款行。 */}
              {approvedVariationCents > 0 && (
                <>
                  <div className="flex items-baseline justify-between gap-4 py-1.5">
                    <span className="text-muted-foreground">
                      {t(
                        lang,
                        "requester.jobDetail.variation.approvedAmountLabel",
                      )}
                    </span>
                    <Money cents={approvedVariationCents} lang={lang} />
                  </div>
                  <div className="flex items-baseline justify-between gap-4 py-1.5">
                    <span className="text-muted-foreground">
                      {t(lang, "requester.jobDetail.variation.serviceFeeLabel")}
                    </span>
                    <Money cents={variationServiceFeeCents} lang={lang} />
                  </div>
                  {/* 支付手续费（#3012，D3）：取自账本已收分录，为 0（旧快照
                      平台承担）不显示；小计照常显示、按两项算。 */}
                  {variationPaymentFeeCents > 0 && (
                    <div className="flex items-baseline justify-between gap-4 py-1.5">
                      <span className="text-muted-foreground">
                        {t(lang, "common.term.paymentFee")}
                      </span>
                      <Money cents={variationPaymentFeeCents} lang={lang} />
                    </div>
                  )}
                  <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                    <span>
                      {t(lang, "requester.jobDetail.variation.subtotal")}
                    </span>
                    <Money
                      cents={
                        approvedVariationCents +
                        variationServiceFeeCents +
                        variationPaymentFeeCents
                      }
                      lang={lang}
                    />
                  </div>
                </>
              )}
              {/* 前任 Assignment 已退款的 Variation（#3049 方案 A）：A1
                  开始前放弃后 #3048 把已付三项退回，这笔 Variation 不延续
                  到新 Assignment，逐笔列在三项与小计下面并带标签——金额
                  与小计口径都不变（不进小计、不进 approvedVariationCents）。 */}
              {refundedVariationsOfPriorAssignments.map((row, index) => (
                <div
                  key={index}
                  className="flex items-baseline justify-between gap-4 py-1.5"
                >
                  <span className="text-muted-foreground">
                    {t(
                      lang,
                      "requester.jobDetail.variation.refundedByAbandonment",
                    )}
                  </span>
                  <Money cents={row.amountCents} lang={lang} />
                </div>
              ))}
            </div>
          )}
        </Card>
      )}
      {/* 待批准的 Variation（#602）：追加金额、说明与批准要付的追加
          Service Fee 单独一行（ADR 0004 分列），批准 / 拒绝走 #601 的
          action。没有 Category 快照（fee 为 null）或收款开关关着时批准
          走不通（action 是 503），只渲染「拒绝」；开关关着时按钮区上方
          另有一行说明（#1854）。 */}
      {/* 锚点加在包裹层（#1534 拆 2/9）：Card 不收 id，锚点优先级最高——
          点通知落在审批卡片上。 */}
      {variationActionable && variation !== null && (
        <div id="variation">
          <Card>
            <h2 className="text-base font-semibold">
              {t(lang, "requester.jobDetail.variation.title")}
            </h2>
            <div className="mt-2 text-sm">
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.variation.amountLabel")}
                </span>
                <Money cents={variation.amount} lang={lang} />
              </div>
              {/* 说明（#809 拆 3/3）：有英文版本时以英文为准，见 VariationNoteText。 */}
              <p className="mt-2 text-sm text-muted-foreground">
                {t(lang, "requester.jobDetail.variation.noteLabel")}
              </p>
              <VariationNoteText
                lang={lang}
                original={variation.noteText}
                noteEn={variation.noteEn}
                translated={variation.translatedNote}
              />
              {pendingVariationFeeCents !== null && (
                <>
                  <div className="mt-2 flex items-baseline justify-between gap-4 py-1.5">
                    <span className="text-muted-foreground">
                      {t(lang, "requester.jobDetail.variation.serviceFeeLabel")}
                    </span>
                    <Money cents={pendingVariationFeeCents} lang={lang} />
                  </div>
                  {/* 支付手续费（#2994，ADR 0033 §6）：批准后补付
                     PaymentIntent 实收的一项，批准前先亮出来——看到的
                     金额与实际扣款一致。快照没有费率或费率为 0（null /
                     0）时不显示；合计仍按三项算、这一项记 0。 */}
                  {pendingVariationPaymentFeeCents !== null &&
                    pendingVariationPaymentFeeCents > 0 && (
                      <div className="flex items-baseline justify-between gap-4 py-1.5">
                        <span className="text-muted-foreground">
                          {t(lang, "common.term.paymentFee")}
                        </span>
                        <Money
                          cents={pendingVariationPaymentFeeCents}
                          lang={lang}
                        />
                      </div>
                    )}
                  {/* 合计（口径同付款页的三项 Total due）：批准后按这个
                     数建 PaymentIntent（paymentFeeFor 的算法与批准路径
                     一致，loader 已对齐）。 */}
                  <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                    <span>{t(lang, "common.price.total")}</span>
                    <Money
                      cents={paymentTotal({
                        price: variation.amount,
                        fee: pendingVariationFeeCents,
                        paymentFee: pendingVariationPaymentFeeCents ?? 0,
                      })}
                      lang={lang}
                    />
                  </div>
                </>
              )}
            </div>
            {!paymentAvailable && (
              <p className="mt-3 text-sm text-muted-foreground">
                {t(lang, "requester.jobDetail.variation.approveUnavailable")}
              </p>
            )}
            {/* 批准超出累计上限的 409（#727，#2162 挪进卡片）：显示在按钮
                区上方；卡片不渲染时由页面底部共用 alert 回落显示。 */}
            {capExceededText !== undefined && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {capExceededText}
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-3">
              {paymentAvailable && pendingVariationFeeCents !== null && (
                <Form method="post">
                  <input
                    type="hidden"
                    name="intent"
                    value="approveVariation"
                  />
                  <input
                    type="hidden"
                    name="variationIndex"
                    value={variationIndex ?? ""}
                  />
                  <Button type="submit" disabled={busy}>
                    {t(lang, "requester.jobDetail.variation.approve")}
                  </Button>
                </Form>
              )}
              <Form method="post">
                <input type="hidden" name="intent" value="rejectVariation" />
                <input
                  type="hidden"
                  name="variationIndex"
                  value={variationIndex ?? ""}
                />
                <Button type="submit" variant="secondary" disabled={busy}>
                  {t(lang, "requester.jobDetail.variation.reject")}
                </Button>
              </Form>
            </div>
          </Card>
        </div>
      )}
      {/* 最后一条已被拒绝（#602；含满 2 小时视为拒绝、免责退出）：显示
          「已拒绝」，没有按钮——再提一条由 Worker 发起。 */}
      {!variationActionable && variation?.status === "rejected" && (
        <div id="variation">
          <Card>
            <h2 className="text-base font-semibold">
              {t(lang, "requester.jobDetail.variation.title")}
            </h2>
            <div className="mt-2 flex items-baseline justify-between gap-4 py-1.5 text-sm">
              <span className="text-muted-foreground">
                {t(lang, "requester.jobDetail.variation.amountLabel")}
              </span>
              <Money cents={variation.amount} lang={lang} />
            </div>
            <p className="text-sm text-muted-foreground">
              {t(lang, "requester.jobDetail.variation.rejected")}
            </p>
          </Card>
        </div>
      )}
      {/* 最后一条已过期（未付款）（#3761；状态名口径见 ADR 0018、#3760，
          写库在 #3762）：批准后没在期限内付款，Variation 自动过期——照
          被拒卡片显示标题与金额，加状态名与说明，不放任何表单 / 按钮：
          批准与拒绝入口随过期关闭，对应的补付也已被取消，不能再付。 */}
      {!variationActionable && variation?.status === "expiredUnpaid" && (
        <div id="variation">
          <Card>
            <h2 className="text-base font-semibold">
              {t(lang, "requester.jobDetail.variation.title")}
            </h2>
            <div className="mt-2 flex items-baseline justify-between gap-4 py-1.5 text-sm">
              <span className="text-muted-foreground">
                {t(lang, "requester.jobDetail.variation.amountLabel")}
              </span>
              <Money cents={variation.amount} lang={lang} />
            </div>
            <p className="text-sm font-medium">
              {t(lang, "requester.jobDetail.variation.expiredUnpaid")}
            </p>
            <p className="text-sm text-muted-foreground">
              {t(lang, "requester.jobDetail.variation.expiredUnpaidBody")}
            </p>
          </Card>
        </div>
      )}
      {/* No-show 卡片（#2603、#2684、#2687）：当前 Assignment 已判
          No-show 且 Job 处于 grabbed 时显示完整卡——判定时间、自动取消
          时限（判定后 2 小时与 Time Window 结束取较早者，只做展示，真
          到期由调度进程取消，Web 进程里不起定时器）与退款金额（Job
          价格与 Service Fee 分两行，ADR 0004）。按钮打开 #2602 已接好的
          取消确认框；底部通用「取消 Job」按钮保留（cancelNoShow 时确认
          框本身就是全退正文）。Job 已取消（手动取消与自动取消，ADR 0022
          落库结果相同）后卡片仍在，只剩标题、判定时间与「本单已取消，
          将全额退还」一句，时限、金额和按钮都不出现；重新放出、还没人
          再 Grab（#2687）时退化为精简说明卡——只有标题与判定时间一行，
          没有时限、退款和任何按钮，也不显示工人名字（#2660 去掉的是
          带操作的完整卡片）。误判申诉成立（#2734）时三种 Job 状态
          （grabbed / cancelled / open）都换成撤销卡：标记、裁定时间与
          时间线，见下面的分支。 */}
      {(noShow !== null ||
        noShowOverturnedAtText !== null ||
        noShowCancelledAtText !== null ||
        noShowReopenedAtText !== null) && (
        <Card>
          <h2 className="text-base font-semibold">
            {/* 标题（#2770）：只有误判成立且 Job 仍 grabbed 才换成「已
                撤销」口气；已取消 / 已放出的撤销卡走同一个分支，标题
                照旧——canReopen 之类的说明不出现（#2734 的决定），当前
                状态由状态签表达。 */}
            {noShowOverturnedGrabbed
              ? t(lang, "requester.jobDetail.noShow.titleOverturned")
              : t(lang, "requester.jobDetail.noShow.title")}
          </h2>
          {noShowOverturnedAtText !== null ? (
            /* 误判成立（#2734）：整卡换成撤销标记、裁定时间一行与时间线
               （No-show 节点 + 申诉成立节点），口径同 #2684 的已取消
               分支——没有时限、退款金额和任何按钮，已取消 / 已放出的
               说明也不出现（Job 的当前状态由状态签表达）。标记文案与
               状态签共用一条 key。 */
            <>
              <p className="mt-2 text-sm font-medium">
                {t(lang, "requester.status.noShowOverturned")}
              </p>
              <dl className="mt-2 text-sm">
                <div className="flex items-baseline justify-between gap-4 py-1.5">
                  <dt className="text-muted-foreground">
                    {t(lang, "requester.jobDetail.noShow.overturnedAt")}
                  </dt>
                  <dd>{noShowOverturnedAtText}</dd>
                </div>
              </dl>
              {noShowTimeline !== null && (
                <div className="mt-3">
                  <Timeline items={noShowTimeline} />
                </div>
              )}
            </>
          ) : (
            <>
          <dl className="mt-2 text-sm">
            <div className="flex items-baseline justify-between gap-4 py-1.5">
              <dt className="text-muted-foreground">
                {t(lang, "requester.jobDetail.noShow.markedAt")}
              </dt>
              <dd>
                {noShow?.noShowAtText ??
                  noShowCancelledAtText ??
                  noShowReopenedAtText}
              </dd>
            </div>
            {noShow !== null && (
              <>
                <div className="flex items-baseline justify-between gap-4 py-1.5">
                  <dt className="text-muted-foreground">
                    {t(lang, "requester.jobDetail.noShow.autoCancelAt")}
                  </dt>
                  <dd>{noShow.autoCancelAtText}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-1.5">
                  <dt className="text-muted-foreground">
                    {priceLabels.jobPrice}
                  </dt>
                  <dd>
                    <Money cents={noShow.refundCents} lang={lang} />
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-1.5">
                  <dt className="text-muted-foreground">
                    {priceLabels.serviceFee}
                  </dt>
                  <dd>
                    <Money cents={noShow.serviceFeeCents} lang={lang} />
                  </dd>
                </div>
                {/* 支付手续费净额为 0（旧快照平台承担）时不渲染该行，同
                    确认框的写法；合计行加总显示的分项，金额不新算。 */}
                {noShow.paymentFeeCents > 0 && (
                  <div className="flex items-baseline justify-between gap-4 py-1.5">
                    <dt className="text-muted-foreground">
                      {priceLabels.paymentFee}
                    </dt>
                    <dd>
                      <Money cents={noShow.paymentFeeCents} lang={lang} />
                    </dd>
                  </div>
                )}
                <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                  <dt>{t(lang, "requester.jobDetail.refundTotal")}</dt>
                  <dd>
                    <Money
                      cents={
                        noShow.refundCents +
                        noShow.serviceFeeCents +
                        noShow.paymentFeeCents
                      }
                      lang={lang}
                    />
                  </dd>
                </div>
              </>
            )}
          </dl>
          {noShow !== null && (
            <>
              {/* 全退说明（#3445）与卡片金额行同一判定（上面 Payment Fee
                  行）：净额大于 0 时写明三项一起全退，为 0（旧快照平台
                  承担、卡片没有该行）时说明也不提支付手续费。 */}
              <p className="mt-2 text-sm text-muted-foreground">
                {noShow.paymentFeeCents > 0
                  ? t(
                      lang,
                      "requester.jobDetail.noShow.refundNoteWithPaymentFee",
                    )
                  : t(lang, "requester.jobDetail.noShow.refundNote")}
              </p>
              <div className="mt-3 flex flex-col gap-2">
                {/* destructive：取消是不可逆的资金操作（MASTER.md 第 4 节）。 */}
                <Button variant="destructive" disabled={busy} onClick={() => setCancelOpen(true)}>
                  {t(lang, "requester.jobDetail.noShow.cancelAndRefund")}
                </Button>
                {/* 重新放出（#2660）：loader 按门槛（剩余 ≥ 宽限 + 60 分钟）
                    下发 canReopen，不满足时按钮不渲染，强行 POST 由 action
                    侧的 Core 门槛拒绝。次要样式：卡片的主操作是取消全退。 */}
                {canReopen && (
                  <Form method="post" action=".">
                    <input type="hidden" name="intent" value="reopen" />
                    <Button type="submit" variant="secondary" disabled={busy}>
                      {t(lang, "requester.jobDetail.noShow.reopen")}
                    </Button>
                  </Form>
                )}
                {/* 延长重新放出（#2706）：门槛不满足但延长到 X（now +
                    宽限 + 60 分钟）就满足时，给提示、结束时间输入框
                    （min / max / 默认值由 loader 按 Core 的延长选项算好，
                    datetime-local 的 min / max 只是浏览器提示，越界以
                    服务端 400 为准）和「延长并重新放出」按钮；延长到
                    上限也不够时只给「最多只能延长到 Y」提示、没有输入
                    框。门槛已满足时 reopen 为 null，不加输入框
                    （#2706 的 sandcastle:decided 选 A）。
                    noValidate（#2816 X11）：max 只给选择器作提示，不让
                    浏览器原生校验气泡拦下提交——填超上限时请求照常发出，
                    由服务端 400（reopenEndTooLate）在字段下按阅读者语言
                    写明最晚能延到几点。 */}
                {reopen?.kind === "extend" && (
                  <Form method="post" action="." noValidate>
                    <input type="hidden" name="intent" value="reopen" />
                    <p className="text-sm text-muted-foreground">
                      {reopen.hint}
                    </p>
                    <div className="mt-2">
                      <Field
                        label={t(
                          lang,
                          "requester.jobDetail.noShow.extendEndLabel",
                        )}
                        error={
                          reopenEndInvalid
                            ? t(
                                lang,
                                "requester.jobDetail.noShow.extendInvalid",
                              )
                            : reopenEndTooLateText
                        }
                      >
                        {(control) => (
                          <Input
                            type="datetime-local"
                            name="newEnd"
                            min={reopen.inputMin}
                            max={reopen.inputMax}
                            defaultValue={reopen.inputValue}
                            {...control}
                          />
                        )}
                      </Field>
                    </div>
                    <div className="mt-3">
                      <Button type="submit" variant="secondary" disabled={busy}>
                        {t(lang, "requester.jobDetail.noShow.extendReopen")}
                      </Button>
                    </div>
                  </Form>
                )}
                {reopen?.kind === "impossible" && (
                  <p className="text-sm text-muted-foreground">
                    {reopen.text}
                  </p>
                )}
              </div>
            </>
          )}
          {/* 已取消（#2684）：只读说明，不动钱也不再有任何操作入口。
              #2687 的精简说明卡（重新放出、还没人再 Grab）没有任何
              说明文字，只有上面的标题与判定时间一行。 */}
          {noShowCancelledAtText !== null && (
            // 取消后的说明（#3582）与取消前 refundNote 同口径：按
            // loader 的 paymentFeeCents（收过的手续费毛额，取消后
            // 不归零）二选一。不能用 noShow.paymentFeeCents——
            // noShow 只在 grabbed 时下发（取消后为 null），且其
            // 净额已被 "Refund Payment Fee" 冲成 0。
            <p className="mt-2 text-sm text-muted-foreground">
              {paymentFeeCents > 0
                ? t(
                    lang,
                    "requester.jobDetail.noShow.cancelledNoteWithPaymentFee",
                  )
                : t(lang, "requester.jobDetail.noShow.cancelledNote")}
            </p>
          )}
            </>
          )}
        </Card>
      )}
      {/* 改价 / 取消入口（#394 改价只对 open；#784 起取消在 Assignment
          处于 grabbed / checkedIn 时也显示，canCancel）：改价表单消失后
          取消入口和确认块仍在（evidenceSubmitted 及之后两者都消失）。
          #3445：已判 No-show（noShow 非 null）时整卡不渲染——改价本就
          不可用（canEdit 只对 open），通用取消入口与 No-show 卡的
          「取消并全额退款」重复且看不出区别，收敛到后者的一个入口。
          判定用 noShow 不用 cancelNoShow：误判申诉成立（撤销卡）时
          noShow 为 null 而 cancelNoShow 为真，通用取消还要保留。 */}
      {(canEdit || canCancel) && noShow === null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.manage.title")}
          </h2>
          <div className="mt-3 flex flex-col gap-4">
            {canEdit && (
              <Form
                method="post"
                // 本页专用标识（#3878）：changePricePreHydrationValue 惰性
                // 初始化时只在这张表单里按 name 找 price（发单页等别处
                // 也有 name="price"，同页其他表单的 hidden 字段也不碰）。
                data-form="change-price"
                className="flex flex-col gap-4 sm:flex-row sm:items-start"
              >
                <input type="hidden" name="intent" value="changePrice" />
                {/* 页面加载时的价格（#3201）：action 与 Core 拿它判断
                    是否被并发改价（#784「动钱操作的确认金额以页面加载
                    时为准」），整数分，不是输入框里的元字符串。 */}
                <input
                  type="hidden"
                  name="expectedPrice"
                  value={String(jobPriceCents)}
                />
                <div className="flex-1">
                  <Field
                    label={t(lang, "requester.jobDetail.changePrice.label")}
                    error={priceErrorText}
                  >
                    {(control) => (
                      <MoneyInput
                        {...control}
                        name="price"
                        value={price}
                        onChange={(event) => setPrice(event.target.value)}
                      />
                    )}
                  </Field>
                  {/* 无付款权限的 Member（#3421）：表单保留降价，提示常驻
                      输入框下方；加价输入时由上面的 priceError 禁提交。 */}
                  {!canIncreasePrice && (
                    <p className="mt-2 text-sm text-muted-foreground">
                      {t(
                        lang,
                        "requester.jobDetail.changePrice.noIncreasePermission",
                      )}
                    </p>
                  )}
                </div>
                {/* secondary：改价不是主操作（MASTER.md 第 4 节的 accent 只给
                    Worker 抢单，页面的 primary 已是「确认验收」场景）。 */}
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={priceSubmitDisabled}
                >
                  {t(lang, "requester.jobDetail.changePrice.submit")}
                </Button>
              </Form>
            )}
            {canCancel && (
              <div>
                {/* destructive：取消是不可逆的资金操作（MASTER.md 第 4
                    节）。#3445 起已判 No-show 时整卡不渲染（入口收敛到
                    No-show 卡），不再有与「取消并全额退款」并排的场景，
                    #2660 的次要样式分支随之删去。 */}
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setCancelOpen(true)}
                >
                  {t(lang, "requester.jobDetail.cancelJob.submit")}
                </Button>
              </div>
            )}
          </div>
          {/* 改价 / 取消的 409 文案（#3435）：卡片正在渲染时放在按钮
              附近——页面最底部的红字离表单太远，手机上看不到。卡片不
              渲染时回落到页面底部（见下方 conflictInManageCard）。 */}
          {conflictInManageCard && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {conflictText}
            </p>
          )}
        </Card>
      )}
      {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明金额；POST 用
          useSubmit 提交到本路由（action "."，同验收的理由）。#3445：放
          在「改价或取消」卡外——该卡在已判 No-show 时整卡不渲染，而
          No-show 卡的「取消并全额退款」与这里的通用取消打开的是同一个
          确认框（共用 cancelOpen），留在卡里 No-show 场景就打不开了。 */}
      {canCancel && (
        <ConfirmDialog
          open={cancelOpen}
          onOpenChange={setCancelOpen}
          tone="destructive"
          title={t(lang, "requester.jobDetail.cancelJob.confirmTitle")}
          confirmLabel={t(lang, "requester.jobDetail.cancelJob.submit")}
          cancelLabel={t(lang, "common.ui.cancel")}
          onConfirm={() => {
            const formData = new FormData();
            formData.set("intent", "cancel");
            if (cancelPhase !== null) {
              formData.set("cancelPhase", cancelPhase);
            }
            // 确认时的价格（#3200）：先后执行的「降价 + 取消」会让
            // 确认金额与实际退款不符，action 比对不一致就 409 重读。
            formData.set("cancelPrice", String(cancelPrice));
            submit(formData, { method: "post", action: "." });
          }}
        >
          {/* No-show（#2602，ADR 0022）：全额退款——Job 价格、
              Service Fee、支付手续费各一行，金额按账本净额（批准过
              Variation 的单净额大于 job.price），分开展示（ADR 0004）。
              退款标签与 Grab 前取消确认框共用同一组（#3808）。 */}
          {cancelNoShow ? (
            <>
              <p>
                {t(
                  lang,
                  "requester.jobDetail.cancelJob.noShowRefundBody",
                )}
              </p>
              <div className="mt-2 flex flex-col gap-1">
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(lang, "requester.jobDetail.cancelJob.jobPriceRefunded")}
                  </span>
                  <Money cents={cancelRefundCents ?? 0} lang={lang} />
                </div>
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(lang, "requester.jobDetail.cancelJob.serviceFeeRefunded")}
                  </span>
                  <Money cents={cancelFeeNetCents ?? 0} lang={lang} />
                </div>
                {/* 支付手续费 No-show 也全退（ADR 0033 §6，#3020）：
                    旧快照（平台承担）净额为 0 时不渲染该行；合计行
                    加总显示的分项。 */}
                {(cancelPaymentFeeNetCents ?? 0) > 0 && (
                  <div className="flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.cancelJob.paymentFeeRefunded",
                      )}
                    </span>
                    <Money cents={cancelPaymentFeeNetCents ?? 0} lang={lang} />
                  </div>
                )}
                <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                  <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                  <Money
                    cents={
                      (cancelRefundCents ?? 0) +
                      (cancelFeeNetCents ?? 0) +
                      (cancelPaymentFeeNetCents ?? 0)
                    }
                    lang={lang}
                  />
                </div>
              </div>
            </>
          ) : null}
          {/* Grab 后（#784）：按实际资金后果写明，金额行复用取消后
              金额卡的标签（取消结算卡，#893）——确认时看到的行
              就是取消后页面上的行；Service Fee 不退（ADR 0004），
              支付手续费也不退（ADR 0033 §6，#3020）。
              Call-out Fee 为 0（没签到 / 签到没带定位 / 签到在
              Time Window 外）时不出该行，正文按 postGrabCancelSplit
              的结果选键（#2810）。 */}
          {!cancelNoShow &&
            (cancelCallOutFeeCents !== null && cancelRefundCents !== null ? (
            <>
              <p>
                {t(
                  lang,
                  cancelConfirmBodyKey(
                    cancelCallOutFeeCents,
                    cancelCheckedIn,
                  ),
                )}
              </p>
              <div className="mt-2 flex flex-col gap-1">
                {cancelCallOutFeeCents > 0 && (
                  <div className="flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.postGrabCancel.callOutFee",
                      )}
                    </span>
                    <Money cents={cancelCallOutFeeCents} lang={lang} />
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(lang, "requester.jobDetail.postGrabCancel.refund")}
                  </span>
                  <Money cents={cancelRefundCents} lang={lang} />
                </div>
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(
                      lang,
                      "requester.jobDetail.postGrabCancel.serviceFeeKept",
                    )}
                  </span>
                  <Money cents={serviceFeeCents} lang={lang} />
                </div>
                {/* 支付手续费 Grab 后不退（ADR 0033 §6，#3020）：取账本
                    PAYMENT_FEE 净额（loader 的 cancelPaymentFeeNetCents，
                    含 Variation Payment Fee），同 Service Fee 行用 FEE
                    净额的口径；大于 0 才出该行（旧快照平台承担时没有
                    这笔）。 */}
                {(cancelPaymentFeeNetCents ?? 0) > 0 && (
                  <div className="flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.postGrabCancel.paymentFeeKept",
                      )}
                    </span>
                    <Money cents={cancelPaymentFeeNetCents ?? 0} lang={lang} />
                  </div>
                )}
              </div>
            </>
          ) : (
            /* open（Grab 前，#394）：照旧退款分项金额；支付手续费
                全退（ADR 0033 §6），旧快照（平台承担）为 0 时不渲染
                该行，合计行加总显示的分项（#3020）。 */
            <>
              <p>{t(lang, "requester.jobDetail.cancelJob.refundBody")}</p>
              <div className="mt-2 flex flex-col gap-1">
                {/* 退款标签与 No-show 全退确认框共用同一组，都标明「退回」
                    （#3808，REF-005 / REF-015）；价格明细卡照旧用
                    priceLabels，不带后缀。 */}
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(lang, "requester.jobDetail.cancelJob.jobPriceRefunded")}
                  </span>
                  <Money cents={jobPriceCents} lang={lang} />
                </div>
                <div className="flex items-baseline justify-between gap-4">
                  <span>
                    {t(lang, "requester.jobDetail.cancelJob.serviceFeeRefunded")}
                  </span>
                  <Money cents={serviceFeeCents} lang={lang} />
                </div>
                {/* 支付手续费全退（ADR 0033 §6，#3020）：净额为 0（旧快照
                    平台承担）时不渲染该行。 */}
                {paymentFeeCents > 0 && (
                  <div className="flex items-baseline justify-between gap-4">
                    <span>
                      {t(
                        lang,
                        "requester.jobDetail.cancelJob.paymentFeeRefunded",
                      )}
                    </span>
                    <Money cents={paymentFeeCents} lang={lang} />
                  </div>
                )}
                <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                  <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                  <Money
                    cents={
                      jobPriceCents +
                      serviceFeeCents +
                      (paymentFeeCents > 0 ? paymentFeeCents : 0)
                    }
                    lang={lang}
                  />
                </div>
              </div>
            </>
          ))}
        </ConfirmDialog>
      )}
      {/* 发布时金额（#695 拆 4d-4）：Grab 前取消的单显示发布那一刻的
          Job 价格、Service Fee 与支付手续费（#3020，旧快照没有手续费
          记账时两行）分项（ADR 0004 分开展示），退款区另列——退款是
          退回的净额，降过价的单两处金额不同。没改过价的单分项下加一行
          退款合计（#3020，只加总显示的分项，不含任何「应付」语义；已
          取消的单不出现「合计应付」，#783）；改过价的单不加。 */}
      {originalAmounts !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.originalAmounts.title")}
          </h2>
          <div className="mt-2 text-sm">
            <div className="flex items-baseline justify-between gap-4 py-1.5">
              <span className="text-muted-foreground">
                {priceLabels.jobPrice}
              </span>
              <Money cents={originalAmounts.jobPriceCents} lang={lang} />
            </div>
            <div className="flex items-baseline justify-between gap-4 py-1.5">
              <span className="text-muted-foreground">
                {priceLabels.serviceFee}
              </span>
              <Money cents={originalAmounts.serviceFeeCents} lang={lang} />
            </div>
            {/* 支付手续费（ADR 0033 §6，#3020）：旧快照（平台承担、没
                记账）为 0，与 PriceBreakdown 一致不渲染这一行。 */}
            {originalAmounts.paymentFeeCents > 0 && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {priceLabels.paymentFee}
                </span>
                <Money cents={originalAmounts.paymentFeeCents} lang={lang} />
              </div>
            )}
            {/* 合计行（#3020）：只在没改过价（分项与退款逐项相等，见
                originalAmountsAreRefund）时显示，标「退款合计」，样式照
                PriceBreakdown 的合计行；不用「Total due」——已取消的单
                不出现「合计应付」（#783）。改过价的单不显示合计行（#3020
                人工决定）：发布时三项之和不含 Top-up，既不是实付也不是
                退款合计，实际金额合计以 Refunded 卡的退款合计为准。
                有差额（#3221）时也不显示：差额不自动退回，合计不等于
                实际退回金额。 */}
            {originalAmountsAreRefund && (
              <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                <Money
                  cents={
                    originalAmounts.jobPriceCents +
                    originalAmounts.serviceFeeCents +
                    (originalAmounts.paymentFeeCents > 0
                      ? originalAmounts.paymentFeeCents
                      : 0)
                  }
                  lang={lang}
                />
              </div>
            )}
          </div>
        </Card>
      )}
      {/* Grab 前取消成功（302 回本页、loader 重读）后，以及没人抢、到点
          过期的单（#1574）显示退款金额：Job 价格、Service Fee 与支付
          手续费（有 Refund Payment Fee 分录的单，ADR 0033；旧单两行）
          分行显示（ADR 0004），净额来自账本；按网关结果拆成 Refunded、
          终态差额与 Refund processing 三区（#1875，#2335）。三项全退
          齐全（没有在途、没有差额）时加一行退款合计（#3020），等于
          三项退款之和；三项都还在途时合计行加在 Refund processing 卡。 */}
      {showRefundedCard && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.refund.title")}
          </h2>
          <div className="mt-2 text-sm">
            {refundedRefundLines.map((line) => (
              <div
                key={line.label}
                className="flex items-baseline justify-between gap-4 py-1.5"
              >
                <span className="text-muted-foreground">{line.label}</span>
                <Money cents={line.refundedCents} lang={lang} />
              </div>
            ))}
            {refundTotalCents !== null && (
              <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                <Money cents={refundTotalCents} lang={lang} />
              </div>
            )}
            {/* 合计的拆分（#3718，REF-035 方案 A）：取消前有人在 Stripe
                后台网关外退过款时，合计里分出「平台已退」与「已在
                Stripe 直接退回」两行，之和等于合计（= 原金额）；只有
                网关外抵扣额 > 0 才显示，样式照上面的分项行。refund 在
                Refunded 卡渲染时非 null（showRefundedCard 由它推出）。 */}
            {refundTotalCents !== null &&
              refund !== null &&
              refund.externalRefundedCents > 0 && (
                <>
                  <div className="flex items-baseline justify-between gap-4 py-1.5">
                    <span className="text-muted-foreground">
                      {t(lang, "requester.jobDetail.refundTotal.platform")}
                    </span>
                    <Money
                      cents={refundTotalCents - refund.externalRefundedCents}
                      lang={lang}
                    />
                  </div>
                  <div className="flex items-baseline justify-between gap-4 py-1.5">
                    <span className="text-muted-foreground">
                      {t(lang, "requester.jobDetail.refundTotal.outsideStripe")}
                    </span>
                    <Money cents={refund.externalRefundedCents} lang={lang} />
                  </div>
                </>
              )}
          </div>
        </Card>
      )}
      {/* 差额（#2335）：差额记录是终止状态，不会自动补退（端口注释、
          #2096 Q2）——单独成卡，每行先出分录标签，再出已退与差额两个
          金额（fillTemplate 填充，分开写不合并，ADR 0004）。文案只说
          「不会自动退回」，不承诺人工跟进；差额表分不出来源，登记入口
          写的和派发封顶写的同一套文案（#2335 拍板）。 */}
      {partialRefundLines.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.refundShortfall.title")}
          </h2>
          <div className="mt-2 text-sm">
            {partialRefundLines.map((line) => (
              <div key={line.label} className="py-1.5">
                <div className="text-muted-foreground">{line.label}</div>
                <p>
                  {fillTemplate(
                    t(lang, "requester.jobDetail.refundShortfall.line"),
                    {
                      refunded: formatNzd(line.refundedCents, lang),
                      shortfall: formatNzd(line.notAutoRefundedCents, lang),
                    },
                  )}
                </p>
              </div>
            ))}
          </div>
        </Card>
      )}
      {processingRefundLines.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.refundProcessing.title")}
          </h2>
          <div className="mt-2 text-sm">
            {processingRefundLines.map((line) => (
              <div
                key={line.label}
                className="flex items-baseline justify-between gap-4 py-1.5"
              >
                <span className="text-muted-foreground">{line.label}</span>
                <Money cents={line.processingCents} lang={lang} />
              </div>
            ))}
            {processingRefundTotalCents !== null && (
              <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                <Money cents={processingRefundTotalCents} lang={lang} />
              </div>
            )}
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "requester.jobDetail.refundProcessing.note")}
          </p>
        </Card>
      )}
      {/* 开始前放弃退回的 Variation（#3049，#3015 拆 2/4）：Worker 在
          Time Window 开始前放弃时，该 Assignment 已付的 Variation 三项
          由 #3048 的退款分录退回（某项为 0 不写分录、不显示该行），Job
          回 open 后这张卡按每次放弃（分录 at）一组列出三项与合计，金额
          等于三条退款分录（ADR 0004 分列展示）。每行按网关结果显示已退
          / 处理中（#2975：failed / canceled 算处理中，运营作废重派成功
          后翻回已退），有差额记录（终态，#2335）的行另标不会自动退回；
          网关外退过款的差额按 #3883 抵扣，「已退」再拆出「已在 Stripe
          直接退回」（口径同降价退款卡与 Refunded 卡）；合计行是三条分
          录金额之和，与各行的三格之和恒等。 */}
      {variationAbandonmentRefunds.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.variationRefund.title")}
          </h2>
          <div className="mt-2 flex flex-col gap-3 text-sm">
            {variationAbandonmentRefunds.map((group) => (
              <div
                key={group.atMs}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <p className="pb-1 text-muted-foreground">{group.atText}</p>
                {(
                  [
                    { label: t(lang, "requester.jobDetail.variationRefund.amountLabel"), line: group.amount },
                    { label: t(lang, "requester.jobDetail.variationRefund.serviceFeeLabel"), line: group.serviceFee },
                    { label: t(lang, "requester.jobDetail.variationRefund.paymentFeeLabel"), line: group.paymentFee },
                  ] as const
                ).map(
                  ({ label, line }) =>
                    line !== null && (
                      <div
                        key={label}
                        className="flex items-baseline justify-between gap-4 py-1.5"
                      >
                        <span className="text-muted-foreground">{label}</span>
                        <span className="flex flex-col items-end gap-0.5">
                          {offsetRefundLineRows(lang, line)
                            .filter((row) => row.cents > 0)
                            .map((row) => (
                              <span
                                key={row.status}
                                className="flex items-baseline gap-2"
                              >
                                <span className="text-xs text-muted-foreground">
                                  {row.status}
                                </span>
                                <Money cents={row.cents} lang={lang} />
                              </span>
                            ))}
                        </span>
                      </div>
                    ),
                )}
                <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                  <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                  <Money cents={group.totalCents} lang={lang} />
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      {/* 降价退款（#3702，REF-007/REF-051）：Grab 前降价立即退差价（两
          条分录与整单退款同 memo，退款卡的口径取不到），每次降价一组两
          行：Job 价格与 Service Fee（支付手续费降价不退，ADR 0033 §6），
          金额与分录一致、合计是两条分录金额之和。每行按网关结果显示已
          退 / 处理中（#2975），有差额记录（终态，#2335）的行另标不会自
          动退回；网关外退过款的差额按 #3850 抵扣，「已退」再拆出「已在
          Stripe 直接退回」（口径同 Refunded 卡的合计拆分）；组按降价时
          间先后排列。 */}
      {priceReductionRefunds.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.priceReductionRefund.title")}
          </h2>
          <div className="mt-2 flex flex-col gap-3 text-sm">
            {priceReductionRefunds.map((group) => (
              <div
                key={group.atMs}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <p className="pb-1 text-muted-foreground">{group.atText}</p>
                {(
                  [
                    { label: t(lang, "requester.jobDetail.priceReductionRefund.jobPriceLabel"), line: group.jobPrice },
                    { label: t(lang, "requester.jobDetail.priceReductionRefund.serviceFeeLabel"), line: group.serviceFee },
                  ] as const
                ).map(
                  ({ label, line }) =>
                    line !== null && (
                      <div
                        key={label}
                        className="flex items-baseline justify-between gap-4 py-1.5"
                      >
                        <span className="text-muted-foreground">{label}</span>
                        <span className="flex flex-col items-end gap-0.5">
                          {offsetRefundLineRows(lang, line)
                            .filter((row) => row.cents > 0)
                            .map((row) => (
                              <span
                                key={row.status}
                                className="flex items-baseline gap-2"
                              >
                                <span className="text-xs text-muted-foreground">
                                  {row.status}
                                </span>
                                <Money cents={row.cents} lang={lang} />
                              </span>
                            ))}
                        </span>
                      </div>
                    ),
                )}
                <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                  <span>{t(lang, "requester.jobDetail.refundTotal")}</span>
                  <Money cents={group.totalCents} lang={lang} />
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      {/* Grab 后取消的金额卡（#893）：退回的 Job 价格、Check-in 后付给
          Worker 的 Call-out Fee、不退的 Service Fee、不退的支付手续费
          （#3020，金额大于 0 才出）各一行，金额全部
          取自账本（loader 的 postGrabCancel），不加合计行（ADR 0004
          第 4 条）。Call-out Fee 为 0（没 Check-in 就取消）时不出该行。
          退回的 Job 价格按网关结果拆行（#1876，#2335）：网关退了的
          部分显示已退金额；还没退的另显示处理中行，和退款卡同一规则；
          有差额记录的（终态，#2335 拍板）再多一行差额金额，不算处理中；
          两格都是 0（Call-out Fee ≥ 托管净额，没有退款分录）照旧只显示
          NZ$0.00 的已退行。 */}
      {postGrabCancel !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.postGrabCancel.title")}
          </h2>
          <div className="mt-2 text-sm">
            {(postGrabCancel.refundedCents > 0 ||
              (postGrabCancel.processingCents === 0 &&
                postGrabCancel.notAutoRefundedCents === 0)) && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.postGrabCancel.refund")}
                </span>
                <Money cents={postGrabCancel.refundedCents} lang={lang} />
              </div>
            )}
            {postGrabCancel.notAutoRefundedCents > 0 && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.postGrabCancel.refundShortfall")}
                </span>
                <Money cents={postGrabCancel.notAutoRefundedCents} lang={lang} />
              </div>
            )}
            {postGrabCancel.processingCents > 0 && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.postGrabCancel.refundProcessing")}
                </span>
                <Money cents={postGrabCancel.processingCents} lang={lang} />
              </div>
            )}
            {postGrabCancel.callOutFeeCents > 0 && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.postGrabCancel.callOutFee")}
                </span>
                <Money cents={postGrabCancel.callOutFeeCents} lang={lang} />
              </div>
            )}
            <div className="flex items-baseline justify-between gap-4 py-1.5">
              <span className="text-muted-foreground">
                {t(lang, "requester.jobDetail.postGrabCancel.serviceFeeKept")}
              </span>
              <Money cents={postGrabCancel.serviceFeeCents} lang={lang} />
            </div>
            {/* 支付手续费 Grab 后不退（ADR 0033 §6，#3020）：金额大于 0
                才出该行（旧快照平台承担时没有这笔）。 */}
            {postGrabCancel.paymentFeeCents > 0 && (
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.jobDetail.postGrabCancel.paymentFeeKept")}
                </span>
                <Money cents={postGrabCancel.paymentFeeCents} lang={lang} />
              </div>
            )}
          </div>
        </Card>
      )}
      {/* 重新发布（#637）：过期单给「重新发布」链接（发布页按 ?from=
          预填原内容，日期 / 时段重新选）；开工后 Abandonment 过期的另外
          提示退款说明（工单价格与 Service Fee 分开写，ADR 0004）。网关
          还在退时提示处理中、有差额记录时按终态写已退与差额（#1876，
          #2335 拍板：推翻 #1852 的「差额按处理中显示」），不在钱没退全
          时说「已退回」。开工前放弃、之后没人抢而过期的单只显示链接。
          Organization Member 代看的单不显示链接（loader 的 canRepublish
          已挡），退款提示照常显示。 */}
      {(canRepublish || abandonedAfterStart !== null) && (
        <Card>
          {abandonedAfterStartHintText !== undefined && (
            <p className="text-sm text-muted-foreground">
              {abandonedAfterStartHintText}
            </p>
          )}
          {canRepublish && (
            <div className={abandonedAfterStart !== null ? "mt-3" : undefined}>
              <Button
                as="link"
                variant="secondary"
                to={`/requester/jobs/new?from=${jobId}`}
              >
                {t(lang, "requester.jobDetail.republish.link")}
              </Button>
            </div>
          )}
        </Card>
      )}
      {/* 再发一单（#3095，ADR 0026：首发不做草稿，用复制旧单预填替代）：
          本人所有状态的非过期单都给一个次级链接，打开发布页并按这张旧单
          预填（?from=，#637 的机制；日期 / 时段不预填）。expired（已有
          「重新发布」）与 paymentFailed（#1414 只读卡已有不带 ?from= 的新
          单链接）不显示，避免同一页两条去发布页的链接；Organization
          名义的单对无发单权限的 Member 不显示（loader 的 canCopy 已挡），
          有发单权限的成员照常预填并预选该企业（#3334）。 */}
      {canCopy && (
        <Card>
          <Button
            as="link"
            variant="secondary"
            to={`/requester/jobs/new?from=${jobId}`}
          >
            {t(lang, "requester.jobDetail.copyJob.link")}
          </Button>
        </Card>
      )}
      {/* 支付失败的单只读（#1414，#695 决定 Q2=A）：给提示、「从我的单里
          隐藏」按钮（成功跳回列表）和去发布页的链接——要继续就重新发布
          一张新单。不提供重试付款或改价入口。链接不带 ?from=：只有本人
          的单才按 from 预填（同 canRepublish 的口径），支付失败单这里
          只给普通的新单链接。 */}
      {canHide && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "requester.jobDetail.paymentFailed.hint")}
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            <Form method="post">
              <Button type="submit" name="intent" value="hide">
                {t(lang, "requester.jobDetail.paymentFailed.hide")}
              </Button>
            </Form>
            <Button as="link" variant="secondary" to="/requester/jobs/new">
              {t(lang, "requester.jobDetail.paymentFailed.newJob")}
            </Button>
          </div>
        </Card>
      )}
      {/* 409 的冲突文案放在操作区外：409 时会强制重读 loader，状态已被别处
          推进，验收 / 评分区随之消失，文案放在里面就看不到了（PR #370
          review）。accept 的 409 不带 intent（acceptance.conflict），改价 /
          取消 / 评分的各带自己的 intent（conflictText 上面先算好）。#3435
          起改价 / 取消的文案在「改价或取消」卡片正在渲染时改放卡片内
         （见 conflictInManageCard），这里只留卡片消失时的回退，同一条提示
          不出现两次。
          capExceeded 平时在待批准卡片内显示；卡片不渲染时（#2162，重读后
          Variation 过期或已变 rejected）回落到这里。conflict 与
          variationRejected 不会同时出现在一个 actionData 里（一次 action
          只返回一种形状），卡片内显示时不会把 capExceeded 挤掉。 */}
      {(conflictText !== undefined ||
        (capExceededText !== undefined &&
          !(variationActionable && variation !== null))) &&
        !conflictInManageCard && (
          <p role="alert" className="text-sm text-destructive">
            {conflictText ?? capExceededText}
          </p>
        )}
      {/* 裁决状态卡（#824）：三种要显示的状态（等待裁决 / 已要求返工 /
          已结案）之外不渲染——reworkSubmitted 时操作在下方验收区（确认
          / 交 Operator 终裁）。结案（resolved）后 Assignment 仍停在
          disputed，但页面不再有任何能改变裁决的表单。拆分的金额用前后缀
          键拼（ADR 0004：与 Service Fee 分开展示、写明不退）；全退逐项
          列出工单金额与两项费用各自的退回情况（#3773）。 */}
      {dispute !== null && dispute.kind !== "reworkSubmitted" && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.dispute.title")}
          </h2>
          <div className="mt-3 text-sm text-foreground">
            {dispute.kind === "awaitingOperator" && (
              <p>{t(lang, "requester.jobDetail.dispute.awaitingOperator")}</p>
            )}
            {dispute.kind === "reworkOrdered" && (
              <p>{t(lang, "requester.jobDetail.dispute.reworkOrdered")}</p>
            )}
            {dispute.kind === "resolved" &&
              dispute.verdictKind === "refundRequester" && (
                <FullRefundBreakdown
                  dispute={dispute}
                  jobAmountRefund={disputeJobAmountRefund}
                  lang={lang}
                />
              )}
            {resolvedText !== undefined && (
              <p>
                {t(lang, "requester.jobDetail.dispute.resolvedPrefix")}
                {resolvedText}
                <span className="block text-muted-foreground">
                  {t(lang, "requester.jobDetail.dispute.final")}
                </span>
              </p>
            )}
          </div>
        </Card>
      )}
      {/* 验收区（#239）只在待验收时渲染；已验收后（含 accept 成功重定向
          回来）整块消失，状态徽章换成「已验收」。 */}
      {acceptance !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.acceptance.title")}
          </h2>
          <div className="mt-3 flex flex-col gap-5">
            <CompletionEvidencePhotos
              lang={lang}
              beforePhotoSrcs={acceptance.beforePhotoSrcs}
              checkInLocation={acceptance.checkInLocation}
              checkInDistance={acceptance.checkInDistance}
              checkInLocationBand={acceptance.checkInLocationBand}
              evidencePhotoSrcs={acceptance.evidencePhotoSrcs}
              evidenceLocation={acceptance.evidenceLocation}
              evidenceDistance={acceptance.evidenceDistance}
              evidenceLocationBand={acceptance.evidenceLocationBand}
              photoCapturedAt={acceptance.photoCapturedAt}
              noteText={acceptance.noteText}
              translatedNoteText={acceptance.translatedNoteText}
            />
            {/* primary 不用 accent：accent 只给 Worker 抢单（MASTER.md 第 4 节）。 */}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="primary"
                onClick={() => setConfirmOpen(true)}
              >
                {t(lang, "requester.jobDetail.acceptance.submit")}
              </Button>
              {/* Rework 后 Worker 再交证据（#824）：这里只剩「确认」和
                  「交 Operator 终裁」两个操作。escalate 不动钱，直接 POST
                  （隐藏字段 intent），不需要二次确认弹窗；只在
                  reworkSubmitted 渲染，等待裁决 / 结案后随验收区一起消失。 */}
              {dispute?.kind === "reworkSubmitted" && (
                <Form method="post">
                  <input type="hidden" name="intent" value="escalate" />
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={busy}
                  >
                    {t(lang, "requester.jobDetail.dispute.escalate")}
                  </Button>
                </Form>
              )}
            </div>
            {/* 打回表单（#768）：理由 + 多选照片，multipart 提交到
                intent=reject（文件输入必须放在 multipart 表单里，否则
                action 读不到照片）。canReject 为假（reworkSubmitted 等
                disputedAt 已设的单）不渲染，只剩确认 / 终裁（#824）。400 后
                浏览器不保留已选文件，理由也不回填（不回显可能含隐私的
                提交值，写法同 Worker 完工表单）；字段错误就地上屏（Field
                的 error → aria-invalid）。提交按钮 secondary：确认验收才是
                primary（design-system/labors/pages/requester.md「待验收时」）。
                #990：理由是单行文本（Core 拒绝换行），用单行 Input——
                textarea 里回车会换行、提交即 400；已经打回过一次的单
                （rejectionRound=dispute）再提交会直接进 Dispute，标题、说明
                和按钮换成 Dispute 文案；隐藏的 rejectionCount 供 action 防
                页面过期。 */}
            {acceptance.canReject && (
              <Form
                method="post"
                encType="multipart/form-data"
                className="flex flex-col gap-4 border-t border-border pt-5"
              >
                <input type="hidden" name="intent" value="reject" />
                <input
                  type="hidden"
                  name="rejectionCount"
                  value={acceptance.rejectionCount}
                />
                <h3 className="text-sm font-medium">
                  {acceptance.rejectionRound === "dispute"
                    ? t(lang, "requester.jobDetail.reject.disputeTitle")
                    : t(lang, "requester.jobDetail.reject.title")}
                </h3>
                {acceptance.rejectionRound === "dispute" && (
                  <p className="text-sm text-muted-foreground">
                    {t(lang, "requester.jobDetail.reject.disputeHint")}
                  </p>
                )}
                <Field
                  label={t(lang, "requester.jobDetail.reject.reasonLabel")}
                  error={rejectReasonError}
                >
                  {(control) => (
                    <Input
                      name="reason"
                      required
                      maxLength={MAX_REJECTION_REASON_LENGTH}
                      {...control}
                    />
                  )}
                </Field>
                <Field
                  label={t(lang, "requester.jobDetail.reject.photoLabel")}
                  error={rejectPhotoError}
                >
                  {(control) => (
                    <Input
                      type="file"
                      name="photos"
                      accept="image/*"
                      multiple
                      required
                      {...control}
                    />
                  )}
                </Field>
                <div>
                  <Button type="submit" variant="secondary" disabled={busy}>
                    {acceptance.rejectionRound === "dispute"
                      ? t(lang, "requester.jobDetail.reject.disputeSubmit")
                      : t(lang, "requester.jobDetail.reject.submit")}
                  </Button>
                </div>
              </Form>
            )}
          </div>
          {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明金额；onConfirm 只是
              回调，POST 用 useSubmit 提交到本路由。 */}
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={t(lang, "requester.jobDetail.acceptance.confirmTitle")}
            confirmLabel={t(lang, "requester.jobDetail.acceptance.confirm")}
            cancelLabel={t(lang, "common.ui.cancel")}
            onConfirm={() =>
              // action 要显式给 "."（提交到本路由）：target 传 null 时
              // getFormSubmissionInfo 解析不出 action，导航目标是 null、
              // POST 根本不发（e2e 实测）。#601 起 intent 必填：验收
              // 显式带 intent=accept。
              submit({ intent: "accept" }, { method: "post", action: "." })
            }
          >
            <p>
              {t(lang, "requester.jobDetail.acceptance.payPrefix")}
              <span className="font-semibold text-foreground">
                {formatNzd(acceptance.payableCents, lang)}
              </span>
            </p>
          </ConfirmDialog>
        </Card>
      )}
      {/* 已验收的只读完工凭证（#2437）：放在验收区的位置——验收区已随
          acceptance 为 null 消失，这里只剩照片两栏与完工说明，没有确认
          验收、打回等任何操作。质保、返修等后续阶段 Assignment 一直是
          accepted，这个块始终显示。 */}
      {completionEvidence !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.completionEvidence.title")}
          </h2>
          <div className="mt-3 flex flex-col gap-5">
            <CompletionEvidencePhotos
              lang={lang}
              beforePhotoSrcs={completionEvidence.beforePhotoSrcs}
              checkInLocation={completionEvidence.checkInLocation}
              checkInLocationBand={completionEvidence.checkInLocationBand}
              evidencePhotoSrcs={completionEvidence.evidencePhotoSrcs}
              evidenceLocation={completionEvidence.evidenceLocation}
              evidenceLocationBand={completionEvidence.evidenceLocationBand}
              photoCapturedAt={completionEvidence.photoCapturedAt}
              noteText={completionEvidence.noteText}
              translatedNoteText={completionEvidence.translatedNoteText}
            />
          </div>
        </Card>
      )}
      {/* 打回记录（#1614）：Requester 自己打回过的每一次都在这里，内容和
          Worker 看到的一致（原因原文 / 译文 + 打回照片），按打回先后排列。
          放在验收区外：验收区只在待验收时渲染，打回后、重交后待验收、
          disputed、已验收之后记录都还在；没有记录时整块不渲染。照片照
          Worker 端的打回卡片：打回照片没有定位也没有拍摄时间（Rejection
          不带 location / capturedAt），showNoLocation=false 且不传
          showCapturedAtWithoutLocation，不渲染文字层（#1279）。 */}
      {rejections.length > 0 && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.rejections.title")}
          </h2>
          <ol className="mt-3 list-decimal space-y-5 pl-5">
            {/* 打回记录只追加、不重排，用下标作 key：同一分钟内用同一条理由
                打回两次时，时间串 + 理由会撞 key（#2163 浏览器验收）。 */}
            {rejections.map((rejection, index) => (
              <li key={index}>
                <h3 className="text-sm font-medium">
                  {t(lang, "requester.jobDetail.rejections.rejectedAtPrefix")}
                  {rejection.rejectedAtText}
                </h3>
                <div className="mt-1 text-sm">
                  <TranslatedText
                    lang={lang}
                    original={rejection.reason}
                    translated={rejection.translatedReason}
                  />
                </div>
                {/* 照片尺寸对齐验收区（sm 以上两栏），不撑满整张卡片。 */}
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {rejection.photos.map((photo) => (
                    <PhotoWatermark
                      key={photo.src}
                      src={photo.src}
                      alt={t(lang, "requester.jobDetail.rejections.photoAlt")}
                      location={undefined}
                      lang={lang}
                      showNoLocation={false}
                    />
                  ))}
                </div>
              </li>
            ))}
          </ol>
        </Card>
      )}
      {/* 给 Worker 的评分（#591、#850）：Acceptance 通过或 Dispute 结案
          （canRate，口径复用 Core 的 isRatable）且未评分时显示 1–5 的评分
          表单；评过只显示「已评分 N」（一次不可改）。409 的冲突文案在上方
          冲突区——「已评过」时 409 会强制重读 loader，卡片随之换成
          「已评分 N」。提交 / 已评分 / 分数无效的文案与 Worker 端（#589）
          共用字典。 */}
      {canRate && myRating === null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.rating.title")}
          </h2>
          <div className="mt-3">
            <Form method="post" className="flex flex-col gap-4">
              <input type="hidden" name="intent" value="rate" />
              {/* 单选组写法同 worker.assignments.$assignmentId：legend 用
                  sr-only（区块标题已在 h2）；错误 aria-invalid 标在每个选项上。 */}
              <fieldset>
                <legend className="sr-only">
                  {t(lang, "requester.jobDetail.rating.title")}
                </legend>
                <div className="flex flex-wrap gap-2">
                  {[1, 2, 3, 4, 5].map((score) => (
                    <label
                      key={score}
                      className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground"
                    >
                      <input
                        type="radio"
                        name="score"
                        value={score}
                        required
                        aria-invalid={
                          scoreError !== undefined ? "true" : undefined
                        }
                        aria-describedby={
                          scoreError !== undefined
                            ? "rating-score-error"
                            : undefined
                        }
                        className="size-4 accent-primary"
                      />
                      <span className="tabular-nums">{score}</span>
                    </label>
                  ))}
                </div>
                {scoreError !== undefined && (
                  <p
                    id="rating-score-error"
                    className="mt-1.5 text-[13px] text-destructive"
                  >
                    {scoreError}
                  </p>
                )}
              </fieldset>
              <Button type="submit">
                {t(lang, "worker.assignment.rating.submit")}
              </Button>
            </Form>
          </div>
        </Card>
      )}
      {/* 已评分（#591、#850）：Acceptance 通过或 Dispute 结案后评过，只
          显示文案和数字，不再给表单。t 不支持插值，数字照本页 payPrefix
          的写法单独渲染。 */}
      {myRating !== null && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.rating.rated")}
            <span className="ml-2 text-foreground tabular-nums">{myRating}</span>
          </p>
        </Card>
      )}
      {/* 质保区块（#1542，#1484 拆 1/2；#1543，拆 2/2）：已验收且有质保
          的 Job 才有（warranty 为 null 时不渲染）。显示到期日；列出这个
          Assignment 的全部 Warranty Claim（含已结束的，新的在前；每条
          状态、发起时间、说明——用户内容，译文按阅读者语言，原文可
          展开；列表骨架同 Worker 详情页的返修区块；状态是「已提交返
          修」的那条带「确认返修完成」，#1583）。没有未结束的 Claim 时，
          仍在质保期内给发起表单，期外只显示到期日和「已结束」。说明
          框是单行
          Input：Core 拒绝 TAB / 换行，不用 textarea。assignmentId 不从
          表单取（服务端按 jobId 找本单在用的 Assignment）。409 的冲突
          文案在上方冲突区——409 会强制重读 loader，表单可能已换成
          Claim 或「已结束」。#1978 起 refused / timedOut、还在质保期内、
          还没有 Dispute 的 Claim 带「发起 Dispute」表单（说明加照片），
          已提交的说「等待 Operator 裁决」。 */}
      {warranty !== null && (
        <Card>
          <h2 className="text-base font-semibold">
            {t(lang, "requester.jobDetail.warranty.title")}
          </h2>
          <p className="mt-3 text-sm text-foreground">
            {t(lang, "requester.jobDetail.warranty.endsOnPrefix")}
            <span className="font-semibold tabular-nums">
              {warranty.endsOnText}
            </span>
          </p>
          {warranty.claims.length > 0 && (
            <ul className="mt-3 flex flex-col gap-4">
              {warranty.claims.map((claim) => (
                <li
                  key={claim.id}
                  className="flex flex-col gap-2 border-t border-border pt-4 first:border-t-0 first:pt-0"
                >
                  <div className="flex flex-col gap-0.5 text-sm">
                    <span className="text-muted-foreground">
                      {t(lang, "requester.jobDetail.warranty.statusLabel")}
                    </span>
                    <span className="font-medium text-foreground">
                      {guaranteeClaimStatusText(lang, claim)}
                    </span>
                    {/* 退款状态行（#3038）：已退回原支付方式 / 退款处理中；
                        存量分录（无状态）与非 guaranteed 行不显示。 */}
                    {guaranteeRefundStatusKey(claim) !== undefined && (
                      <span className="text-muted-foreground">
                        {t(lang, guaranteeRefundStatusKey(claim)!)}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-foreground">
                    {t(lang, "requester.jobDetail.warranty.raisedAtPrefix")}
                    {claim.raisedAtText}
                  </p>
                  <div>
                    <h3 className="text-sm font-medium">
                      {t(lang, "requester.jobDetail.warranty.claimDescriptionTitle")}
                    </h3>
                    <div className="mt-1 text-sm text-foreground">
                      <TranslatedText
                        lang={lang}
                        original={claim.descriptionText}
                        translated={claim.translatedDescriptionText}
                      />
                    </div>
                  </div>
                  {/* 返修凭证（#2804）：原 Worker 已提交返修的 Claim 在确认
                      按钮上方显示 Worker 交的照片与说明。是否显示只看
                      loader 下发的 repairPhotos——另派返修已提交的
                      reassigned 也能确认，但没有照片，不出现这一块。
                      「点开大图」是新标签页打开 /photos/<ref>（#2924 的
                      返修分支授权本单 Requester 可看）；说明按阅读者语言
                      显示译文，没有译文时只有原文（TranslatedText）。 */}
                  {claim.repairPhotos !== undefined &&
                    claim.repairPhotos.length > 0 && (
                      <div className="flex flex-col gap-2">
                        <h3 className="text-sm font-medium">
                          {t(lang, "requester.jobDetail.warranty.repairEvidence")}
                        </h3>
                        <div className="grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2">
                          {claim.repairPhotos.map((photo) => (
                            <a
                              key={photo.src}
                              href={photo.src}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <img
                                src={photo.src}
                                alt={t(
                                  lang,
                                  "requester.jobDetail.warranty.repairPhotoAlt",
                                )}
                                className="aspect-square w-full object-cover rounded-control border border-border"
                              />
                            </a>
                          ))}
                        </div>
                        {claim.repairNote !== undefined &&
                          claim.repairNote !== null && (
                            <div>
                              <h3 className="text-sm font-medium">
                                {t(
                                  lang,
                                  "requester.jobDetail.warranty.repairNote",
                                )}
                              </h3>
                              <div className="mt-1 text-sm text-foreground">
                                <TranslatedText
                                  lang={lang}
                                  original={claim.repairNote.original}
                                  translated={claim.repairNote.translated}
                                />
                              </div>
                            </div>
                          )}
                      </div>
                    )}
                  {/* 确认返修完成（#1583，#1487 拆 2/2；#1595 起另派返修已提交
                      的那条也带）：按 loader 算好的 canConfirm 出现——原
                      Worker 返修已提交的至多一张，另派已提交的也可能同
                      时有一张，所以表单带 claimId 指明是哪一条。状态被
                      别处推进时 409，文案在上方冲突区——409 会强制重读
                      loader，按钮可能已换成关闭的 Claim 或发起表单。 */}
                  {claim.canConfirm && (
                    <Form method="post">
                      <input
                        type="hidden"
                        name="intent"
                        value="confirmWarrantyRepair"
                      />
                      <input type="hidden" name="claimId" value={claim.id} />
                      <Button type="submit" disabled={busy}>
                        {t(lang, "requester.jobDetail.warranty.confirmRepair")}
                      </Button>
                    </Form>
                  )}
                  {/* 发起质保期 Dispute（#1978，#1335 拆 1/2）：按 loader
                      算好的 canRaiseDispute 出现——refused / timedOut、
                      还在质保期内、还没有 Dispute 的那条。同一单可能同时
                      有多条这样的 Claim，表单带 claimId 指明是哪一条。
                      说明可以分行（Textarea），照片是辅证、0–5 张；状态
                      被别处推进时 409，文案在上方冲突区——409 会强制重读
                      loader，表单可能已换成「等待裁决」。字段错误只带固
                      定错误码、不回显提交值。 */}
                  {claim.canRaiseDispute && (
                    <Form
                      method="post"
                      encType="multipart/form-data"
                      className="flex flex-col gap-3"
                    >
                      <input
                        type="hidden"
                        name="intent"
                        value="raiseWarrantyDispute"
                      />
                      <input type="hidden" name="claimId" value={claim.id} />
                      <Field
                        label={t(
                          lang,
                          "requester.jobDetail.warranty.dispute.statementLabel",
                        )}
                        error={disputeStatementError}
                      >
                        {(control) => (
                          <Textarea
                            name="statement"
                            required
                            maxLength={MAX_CLAIM_DESCRIPTION_LENGTH}
                            {...control}
                          />
                        )}
                      </Field>
                      <Field
                        label={t(
                          lang,
                          "requester.jobDetail.warranty.dispute.photoLabel",
                        )}
                        error={disputePhotoError}
                      >
                        {(control) => (
                          <Input
                            type="file"
                            name="photos"
                            accept="image/*"
                            multiple
                            {...control}
                          />
                        )}
                      </Field>
                      <div>
                        <Button type="submit" disabled={busy}>
                          {t(
                            lang,
                            "requester.jobDetail.warranty.dispute.submit",
                          )}
                        </Button>
                      </div>
                    </Form>
                  )}
                  {/* 已提交 Dispute、还没裁决（#1978）：按 loader 下发的
                      dispute.pending 显示——有 Dispute 时 Claim 状态仍是
                      refused，不能拿 Claim 状态判断。裁决由后续子票接上
                      （#1335 拆 2/2）。 */}
                  {claim.dispute?.pending && (
                    <p className="text-sm text-muted-foreground">
                      {t(
                        lang,
                        "requester.jobDetail.warranty.dispute.pending",
                      )}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!hasBlockingClaim && warranty.canRaise && (
            <Form method="post" className="mt-3 flex flex-col gap-4">
              <input type="hidden" name="intent" value="raiseWarrantyClaim" />
              <p className="text-sm text-muted-foreground">
                {t(lang, "requester.jobDetail.warranty.hint")}
              </p>
              <Field
                label={t(lang, "requester.jobDetail.warranty.descriptionLabel")}
                error={claimDescriptionError}
              >
                {(control) => (
                  <Input
                    name="description"
                    required
                    maxLength={MAX_CLAIM_DESCRIPTION_LENGTH}
                    {...control}
                  />
                )}
              </Field>
              <Button type="submit" disabled={busy}>
                {t(lang, "requester.jobDetail.warranty.submit")}
              </Button>
            </Form>
          )}
          {!hasBlockingClaim && !warranty.canRaise && (
            // 额度用尽（#3320）与质保期结束共用一个段落位置：文案按原因
            // 分开，testid 只标额度用尽这一种（给 e2e / 组件测试定位）。
            <p
              className="mt-3 text-sm text-muted-foreground"
              {...(warranty.guaranteeExhausted
                ? { "data-testid": "requester-warranty-guarantee-exhausted" }
                : {})}
            >
              {t(
                lang,
                warranty.guaranteeExhausted
                  ? "requester.jobDetail.warranty.guaranteeExhausted"
                  : "requester.jobDetail.warranty.ended",
              )}
            </p>
          )}
        </Card>
      )}
      {/* 对接单 Worker 的 Favorite / Block 标记（#739）：有未放弃
          Assignment 时显示（含 Grab 后取消的单，Assignment withdrawn 但
          未放弃，与评分分支同口径）。#2687：重新放出、还没人再 Grab
          （Job open、当前是带 noShowAt 的 A1）时不显示——canMarkWorker
          已随 workerAssignment 换成列表行口径。Favorite 与 Block 互斥
          （后写覆盖），未标记时给两个按钮、已标记时只显示当前状态和
          「取消」；标 Block 不影响这张已接下的单（#874 的设计）。文案
          不带 Worker 名字（loader 不下发 Worker 名字等身份信息）。例外是
          头像（#2522，ADR 0021）：可见窗口内才有，alt 用不带名字的通用
          文案；以及会说的语言（#2814，不是身份信息，用户已确认）：只
          下发排好序的语言 id，显示名按界面语言字典取。 */}
      {canMarkWorker && (
        <Card>
          <div className="flex items-center gap-3">
            {workerAvatarSrc !== null && (
              <WorkerAvatar
                src={workerAvatarSrc}
                alt={t(lang, "identity.avatar.altFallback")}
              />
            )}
            <h2 className="text-base font-semibold">
              {t(lang, "requester.jobDetail.workerMark.title")}
            </h2>
          </div>
          {/* 会说的语言（#2814）：没填（空数组）或没有对接 Worker（null）
              时不渲染这一行。 */}
          {workerSpokenLanguages !== null &&
            workerSpokenLanguages.length > 0 && (
              <p
                className="mt-3 text-sm text-muted-foreground"
                data-testid="requester-worker-spoken-languages"
              >
                {t(lang, "spokenLanguage.requesterLabel")}
                {workerSpokenLanguages
                  .map((id) => t(lang, `spokenLanguage.${id}`))
                  .join(t(lang, "spokenLanguage.separator"))}
              </p>
            )}
          {workerMark === null ? (
            <div className="mt-3 flex flex-wrap gap-2">
              <Form method="post">
                <input type="hidden" name="intent" value="markWorker" />
                <input
                  type="hidden"
                  name="markWorkerSeq"
                  value={markWorkerSeq}
                />
                <input type="hidden" name="kind" value="favorite" />
                <Button type="submit" variant="secondary" disabled={busy}>
                  {t(lang, "requester.jobDetail.workerMark.markFavorite")}
                </Button>
              </Form>
              <Form method="post">
                <input type="hidden" name="intent" value="markWorker" />
                <input
                  type="hidden"
                  name="markWorkerSeq"
                  value={markWorkerSeq}
                />
                <input type="hidden" name="kind" value="block" />
                <Button type="submit" variant="secondary" disabled={busy}>
                  {t(lang, "requester.jobDetail.workerMark.markBlock")}
                </Button>
              </Form>
            </div>
          ) : (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-sm text-muted-foreground">
                {t(
                  lang,
                  workerMark === "favorite"
                    ? "requester.jobDetail.workerMark.markedFavorite"
                    : "requester.jobDetail.workerMark.markedBlock",
                )}
              </p>
              {/* #3708：改、撤不了这条企业标记（普通成员看别人的标记）
                时不渲染撤销入口；页面没有单独的改写按钮，新建入口在
                workerMark 为 null 的分支，同样受命令层权限保护。 */}
              {canChangeWorkerMark && (
                <Form method="post">
                  <input type="hidden" name="intent" value="unmarkWorker" />
                  <input
                    type="hidden"
                    name="markWorkerSeq"
                    value={markWorkerSeq}
                  />
                  <Button type="submit" variant="secondary" disabled={busy}>
                    {t(lang, "requester.jobDetail.workerMark.unmark")}
                  </Button>
                </Form>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

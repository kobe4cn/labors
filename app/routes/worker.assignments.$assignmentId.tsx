// Worker 的 Assignment 详情（#235 最小版 + #320 操作）：抢单成功后 302 跳
// 到这里，显示工单标题、状态徽章、5 节点 Timeline（#301）与时间窗口；
// 操作表单有到场签到（开工前照片）与提交完工凭证（照片 +
// 说明，返工 rejected 时同样显示），checkedIn 且没有待批准 Variation 时
// 还可以提出 Variation（#399：追加金额 + 说明，待 Requester 批准；待批准
// 期间完工凭证表单不显示，#18）。前两个表单都在提交前用浏览器
// getCurrentPosition 采集定位：成功回调里才写 location.* 隐藏字段，拿不到
// 就不带定位照常提交（#40 人工确认）；请求带 10 秒 timeout，另有一个同长
// 的兜底定时器——权限框一直没人理时浏览器的 timeout 不开始计时，10 秒内
// 拿不到定位一律按未提供处理、照常提交，页面不会卡在「采集中」（#1403）；
// Variation 表单不涉及照片 / 到场，
// 不采集定位。action 另接了 intent=withdraw（#403 拆 1/2，本票补页面）：
// 最后一条 Variation 被拒（含超时视为拒绝）时页面显示被拒提示与「免责
// 退出」按钮（旁注 Call-out Fee 预算，为 0 时注明不支付；loader 用
// callOutFeeFor 预算、formatNzd 格式化）；pending 已超时还没被调度推进时
// 显示超时视为拒绝，完工凭证表单照常显示、提交能走通（#812：Core 的
// submitCompletionEvidence 在同一次转移里把它视为拒绝，#811）；并发下
// 调度先把那条写成 rejected 时提交落 409（decided 选 A，见 #812）。
// 退出后是 withdrawn 终态：退出按钮与完工凭证表单都不再显示。已上传的照片用
// PhotoWatermark 展示（Check-in 照片两列合并 beforePhotoRefsOf，#407；
// showNoLocation=false 保持按 #40 决定 2-A、#49 决定 4 不向 Worker 显示
// 「未提供定位」，Worker 自己的 Check-in / 完工照片传 capturedAt 与
// showCapturedAtWithoutLocation，无定位时只显示拍摄时间，#1279 决定 1；
// 无拍摄时间的旧数据和打回照片仍不渲染文字层）。定位是隐私数据：错误响应只带固定
// 错误码、不回填提交值、不进日志。getAssignment 对所有登录用户开放
// （只按查看者裁剪隐私数据，#236），不校验本人——「不是本人的
// Assignment」由本路由挡成 404，与不存在的 id 走同一个 404（响应不带该
// 单内容）。Assignment 上没有标题，要用 jobId 经查询门面取 Job（地址同
// 样按查看者裁剪）。送货类单（#690，按 Category 快照判断）：Check-in
// 就是取货——区块文案换成取货、照片卡显示取货照片与取货时间
// （checkedInAt，不新增列）；Acceptance 之前另显示提货单号、送达地址、
// 尺寸与重量（restricted 字段由 getJob 的 Job 视图裁剪，之后自动消失）。
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Form,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/worker.assignments.$assignmentId";

import { commandsFor, type Commands } from "../auth/commands";
import { requireRole } from "../auth/session.server";
// 聊天入口只读口径（#2685）：chatHistoryOnly 由核心 chatReadOnlyReason 推出，
// 不在路由里另写判断。
import { chatReadOnlyReason } from "../core/chat";
import {
  isEvidenceRejectedError,
  type EvidenceRejectedCode,
} from "../core/evidence-rejected";
import {
  isVariationRejectedError,
} from "../core/variation-rejected";
import { isRatingRejectedError, isRatable } from "../core/rating";
import { beforePhotoRefsOf } from "../core/before-photos";
import { capturedAtByRef } from "../core/photo-captured-at";
import { abandonmentSeverity, RELIABILITY_CONFIG } from "../core/reliability";
// 过早签到（#1619）：checkInOpensAt 判放行、isCheckInTooEarlyError 收口
// Core 的拒绝，常量与错误类都只在 check-in-rejected 一处。
import {
  checkInOpensAt,
  isCheckInTooEarlyError,
} from "../core/check-in-rejected";
// 截止后签到（#2547）：isCheckInPastNoShowDeadlineError 收口 Core 的拒绝。
import { isCheckInPastNoShowDeadlineError } from "../core/no-show-errors";
// 申诉期限（#2671）：入口的过期判断与 Core 同一常量，不在页面重复写 7。
import { NO_SHOW_APPEAL_WINDOW_MS } from "../core/dispute";
import { mapSearchUrl } from "../core/map-link";
import type { Assignment, GeoFix, LocalizedText } from "../core/ports";
import {
  getServerDisputes,
  getServerMarketplace,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import {
  callOutFeeFor,
  hasPendingVariation,
  latestVariationCountsAsRejected,
} from "../core/variation";
import { readFormData } from "../form.server";
import { isNetworkErrorResult, withNetworkError } from "../form-network-error";
import { rejectCrossSitePost } from "../http.server";
// 被发单方取消的 Call-out 金额（#3027）：按账本实付求和，与收入页同一
// 个函数（取消后不能按费率重算，见 loader 里的注释）。实得金额卡
//（#3735）也走收入页的 workerAssignmentFunds，两处口径不会分叉。
import { getServerRepository } from "../db/repository.server";
import {
  BREAKDOWN_KEYS,
  workerAssignmentFunds,
  workerCallOutFeeOnJob,
} from "../worker/assignment-funds";
import { DEFAULT_MIN_PHOTOS } from "../core/photo-limits";
import { warrantyEndsAt } from "../core/warranty";
import {
  MAX_CLAIM_DESCRIPTION_LENGTH,
  MAX_REPAIR_PHOTOS,
  type WarrantyClaimStatus,
} from "../core/warranty-claim";
import { isPlausibleId } from "../core/ids";
import {
  locationCheck,
  locationCheckTarget,
} from "../core/location-check";
import { resolveVariationNoteEn } from "../core/variation-english";
import { t, type Lang } from "../i18n";
import {
  formatCheckInOpensAt,
  formatDateTime,
  formatDayKey,
  formatTimeWindow,
} from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { titleContent } from "../i18n/title-content";
import { formatExactDistance } from "../i18n/distance-format";
import { formatNzd } from "../i18n/money";
import { fillTemplate } from "../i18n/template";
import { getServerContentTranslator } from "../translate/translator.server";
import { MachineTranslatedMark, TranslatedText } from "../ui/translated-text";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/dialog";
import { Field, Input, Textarea } from "../ui/field";
import { CameraPhotoInput } from "../ui/camera-photo-input";
import { MoneyInput } from "../ui/money-input";
import { PageHeader } from "../ui/page-header";
import { VariationNoteText } from "../ui/variation-note-text";
import { PhotoWatermark } from "../ui/photo-watermark";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { StatusBadge } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";
import { assignmentTimeline } from "../worker/assignment-timeline";
import { requestLocation } from "../worker/request-location";
import { warrantyClaimStatusText } from "../worker/warranty-claim-status";
import {
  workerDisputeView,
  type WorkerDisputeViewData,
} from "../worker/dispute-status";
import {
  parseCheckInForm,
  parseEvidenceForm,
  type EvidenceFieldErrors,
} from "../worker/evidence-form";
import {
  parseDisputeForm,
  parseNoShowAppealForm,
  type DisputeFieldErrors,
  type NoShowAppealFieldErrors,
} from "../worker/dispute-form";
import {
  parseVariationForm,
  type VariationFieldErrors,
} from "../worker/variation-form";
import {
  parseRepairForm,
  type RepairFieldErrors,
} from "../worker/repair-form";

/** GeoFix 下发前的串行化：capturedAt 转 ISO 字符串，组件里 new Date 还原。 */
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

/** 地址行：四字段滤掉 null / 空串后用 ", " 拼成一行，全空时是空串。
 *  loader 拼地图链接和组件显示地址用同一个函数，两边不会漂移。 */
function addressLineOf(parts: Array<string | null>): string {
  return parts
    .filter((part) => part !== null && part !== "")
    .join(", ");
}

/** 在地图中打开（#1522）：地址行下方的 Google Maps 跳转链接。新标签页
 *  打开、noopener noreferrer；地址只在用户点击时发给 Google，服务端不
 *  调 Google。放在地址所在的那个 <p> 里。文字按用途分开（EXE-008，
 *  #3833）：送货单的取货、送达地址各有一个链接，无障碍名称就是链接
 *  自己的文字，读屏软件不用再靠同一行的地址标签区分；非送货单只有一个
 *  「地址」链接，用默认文字。点击区按 MASTER.md 做 44px 高，下边的负
 *  外边距抵掉多出来的高度，卡片下内边距和别的卡一致。 */
function OpenInMapsLink({
  href,
  lang,
  labelKey = "worker.assignment.openInMaps",
}: {
  href: string;
  lang: Lang;
  labelKey?:
    | "worker.assignment.openInMaps"
    | "worker.assignment.openPickupInMaps"
    | "worker.assignment.openDropoffInMaps";
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-1 -mb-3 flex w-fit min-h-11 items-center font-medium text-primary hover:underline"
    >
      {t(lang, labelKey)}
    </a>
  );
}

/** 返修区块下发给页面的一条 Warranty Claim（#1569）：只有展示要用的
 *  字段，不带 requesterId / workerId。repairPhotos / repairNote 是提交
 *  返修后的凭证（#2925）：src 只带 `/photos/<ref>` 形式，说明按阅读者
 *  语言附译文（没有译文时不留键，写法同上面的 translated）。 */
type WarrantyClaimView = {
  id: string;
  status: WarrantyClaimStatus;
  raisedAt: string;
  description: { text: string; lang: string };
  translated?: string;
  repairPhotos: Array<{ src: string }>;
  repairNote?: { text: string; lang: string };
  translatedRepairNote?: string;
};

/** 返修区块的三个 intent：回应两个（#1569）、提交返修（#1582）。409 的
 *  专用文案按它选。 */
type WarrantyClaimIntent =
  | "acceptWarrantyClaim"
  | "refuseWarrantyClaim"
  | "submitWarrantyRepair";

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  // disputes 接进 getJob（#426）：下面取 Job 时 Dispute 结案后地址只剩
  // Suburb 和城市；评分的可评判定（#849）也用它读 Dispute 记录。
  // action 只在放弃分支调 getJob（读 Time Window 重算放弃档位），
  // Dispute 分支不调，但发起 Dispute 的命令要走它（#1213），所以这里
  // 接进门面后 action 复用同一个 commandsFor 参数列表。
  const disputes = getServerDisputes();
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    getServerWarrantyClaims(),
    disputes,
  );
  const assignment = await commands.getAssignment(params.assignmentId);
  if (assignment === undefined || assignment.workerId !== user.id) {
    throw data(null, { status: 404 });
  }
  const job = await commands.getJob(assignment.jobId);
  if (job === undefined) {
    throw data(null, { status: 404 });
  }
  // 地址（#577）：Acceptance 之前、Dispute 未结案时 getJobAddress 给全
  // 四字段；之后（或不是本单 Worker）返回 undefined，退回 Job 视图里
  // 对所有人可见的 suburb / city（JOB_FIELD_ACCESS 的 public 字段）。
  // 页面不查电话（#577 用户决定：任何时候都不下发）：getJobAddress
  // 只返回地址四字段，不会走到 getJobContactPhone；字段逐个写、
  // 不展开对象。
  const contact = await commands.getJobAddress(assignment.jobId);
  const address = {
    street: contact?.street ?? null,
    suburb: contact?.suburb ?? job.addressSuburb ?? null,
    city: contact?.city ?? job.addressCity ?? null,
    postcode: contact?.postcode ?? null,
  };
  // 送货信息（#690）：isDelivery 按 Category 快照判断（#12 决定 1）。
  // Pickup Reference 与送达地址四字段是 restricted：commands.getJob 已按
  // jobViewFor 裁剪（Acceptance / Dispute 结案 / 免责退出后自动消失），
  // 路由逐个字段读、?? null，不自己判断状态；尺寸和重量是公开字段，
  // Acceptance 之后仍可见。取货时间只在送货类有 checkedInAt 时下发
  // （送货类的 Check-in 就是取货，GLOSSARY「Check-in」），时间窗口一样
  // 在服务端格式化；非送货单 Check-in 仍是签到，不发这个键。
  const isDelivery = job.category?.categoryId === "delivery";
  const pickupReference = job.pickupReference ?? null;
  const dropoff = {
    street: job.dropoffStreet ?? null,
    suburb: job.dropoffSuburb ?? null,
    city: job.dropoffCity ?? null,
    postcode: job.dropoffPostcode ?? null,
  };
  // 在地图中打开（#1522）：链接只跟着详细地址出现，不跟着地址行——
  // Acceptance 之后取货地址行仍是 suburb + city，那时 contact 是
  // undefined、送达四字段都是 null，两个链接都下发 null（页面不渲染）。
  // query 用页面显示的同一串完整地址（addressLineOf），不另拼。
  const pickupMapUrl =
    contact === undefined
      ? null
      : mapSearchUrl(
          addressLineOf([address.street, address.suburb, address.city, address.postcode]),
        );
  const dropoffMapUrl =
    dropoff.street === null
      ? null
      : mapSearchUrl(
          addressLineOf([dropoff.street, dropoff.suburb, dropoff.city, dropoff.postcode]),
        );
  const cargoSize = job.cargoSize ?? null;
  const cargoWeightKg = job.cargoWeightKg ?? null;
  const pickedUpAt =
    isDelivery && assignment.checkedInAt !== undefined
      ? formatDateTime(assignment.checkedInAt, lang)
      : null;
  // 字段逐个列（conventions：不整体下发 Job）；时间窗口在服务端格式化。
  // Timeline 同样：纯函数在服务端算好 5 个节点并把时间格式化成串——
  // loader 只下发 { label, time?, state }，不下发 assignment / evidence /
  // 定位（组件里也不格式化 Date，app/ui/timeline.tsx 头注释）。已上传的
  // 照片只下发 /photos/<ref> 的 src、按 ref 配对的拍摄时间 ISO 串
  // （#1279，没有时不放键）；定位（如有）经 geoFixData 串行化。
  // 质保到期日（#329）同样在服务端算好：只在已验收（accepted）时下发，
  // 天数取自 Job 发布时的 Category 快照，无质保时为 null（页面不显示）。
  // #2419 起按阅读者语言本地化（与 Requester 端同一 formatDayKey），
  // 不再下发原始 dayKey。
  const warrantyEndsOn =
    assignment.status === "accepted" && assignment.acceptedAt !== undefined
      ? warrantyEndsAt(assignment.acceptedAt, job.category?.warrantyDays)
      : null;
  const warrantyEndDate =
    warrantyEndsOn === null ? null : formatDayKey(warrantyEndsOn, lang);
  // 完工凭据的最少张数（#2419）：与服务端校验同一个来源——Job 发布时的
  // Category 快照（Core 的 submitCompletionEvidence 用同一个表达式，
  // #405），旧 Job 没有快照回落 DEFAULT_MIN_PHOTOS。
  const minPhotos = job.category?.minPhotos ?? DEFAULT_MIN_PHOTOS;
  // 可评状态（#849）：accepted，或 disputed 且 Dispute 已结案——判定复用
  // Core 的 isRatable，路由不另写口径。进过 Dispute（disputedAt 有值）就
  // 读一次记录（get 返回 Promise，必须 await），评分判定与下面的裁决视图
  // 共用这次读取，不读两次；没进过的不读。
  // 裁决状态（#1214）：判定用 disputedAt 不是 status——Rework 后单子回到
  // rejected、disputedAt 保留（GLOSSARY「Dispute」：每个 Assignment 至多
  // 一次），这时也要显示「已要求返工」。记录整体不下发：raisedBy、
  // photoRefs、Operator 的 id 都不出 loader，页面只拿算好的 disputeView
  //（金额已在服务端 formatNzd 成串）。
  let canRate = isRatable(assignment);
  let disputeView: WorkerDisputeViewData | null = null;
  // Worker 自己写的 Dispute 说明（#1330，#1315 决定 B）：裁决状态卡里按
  // 阅读者语言显示译文、原文可展开。只认发起 Dispute 的就是本人
  //（raisedBy === user.id）且记录带说明的；第二次打回自动进的 Dispute
  // 没有记录、照片上传失败时记录里没有说明，都是 undefined（页面不显示
  // 这一块）。整条记录不下发，译文在下面与别的用户内容一起串行取。
  // 裁决状态卡不渲染（disputeView 为 null，例如 Rework 后重交回到
  // evidenceSubmitted、disputedAt 保留）时不取说明、不翻译（#1394）。
  let ownStatement: LocalizedText | undefined = undefined;
  // 时间线的结案时刻（#2150）：与上面的 disputeView 同一个口径——只认
  // 资金类裁决经财务确认（view.kind === "resolved"）的记录，把
  // resolvedAt 交给 assignmentTimeline；只提交未确认、Rework 都没有值，
  // 时间线维持「Dispute 中」。不新增查库（复用这次 disputes.get）。
  let disputeResolvedAt: Date | undefined = undefined;
  if (assignment.disputedAt !== undefined) {
    const dispute = await disputes.get(assignment.id);
    canRate = isRatable(assignment, dispute);
    const view = workerDisputeView(assignment, dispute, job);
    if (view?.kind === "resolved") {
      disputeResolvedAt = dispute?.resolvedAt;
      disputeView = {
        kind: "resolved",
        verdict: view.verdict,
        workerAmount: formatNzd(view.workerAmountCents, lang),
      };
    } else if (view !== null) {
      disputeView = view;
    }
    if (
      disputeView !== null &&
      dispute?.raisedBy === user.id &&
      dispute.statement !== undefined
    ) {
      ownStatement = dispute.statement;
    }
  }
  // No-show 申诉的状态（#2622）：按记录的 kind 分流，不走上面的
  // disputeView / workerDisputeView——No-show 单的 disputedAt 为空，那个
  // 分支进不来（#2604 验收）；裁定也在 noShowVerdict 不在 verdictKind。
  // kind 不是 noShow（不存在这种组合，fail-closed）或没有记录都算 none：
  // 没判 No-show 时不读存储。每种状态最多查一次库，不随数据量增长。
  let noShowAppeal: "none" | "pending" | "resolved" = "none";
  // 申诉期限（#2671）：判定（noShowAt）后 7×24 小时内可申诉，过期后入口
  // 换成「申诉期已过」说明行。期限 Core 也用同一常量拒（双保险），这里
  // 只负责隐藏入口；已经提过申诉的（pending / resolved）不受期限影响。
  let appealWindowClosed = false;
  // No-show 撤销（#2677 验收）：裁定撤销后 noShowAt 不会清（裁定只写
  // disputes 表），−40 只看 noShowAt 会一直挂着。产品口径已确认（#2729）：
  // 撤销后状态签换文案、时间线加「申诉成立」节点，扣分行仍是撤销说明。
  let noShowOverturned = false;
  // 误判成立的裁定时刻（DisputeRecord.resolvedAt，#2729）：复用这次
  // disputes.get，不加查库。维持裁定或未裁定保持 undefined。
  let noShowOverturnedAt: Date | undefined;
  if (assignment.noShowAt !== undefined) {
    const record = await disputes.get(assignment.id);
    if (record === undefined || record.kind !== "noShow") {
      noShowAppeal = "none";
    } else if (record.noShowVerdict === undefined) {
      noShowAppeal = "pending";
    } else {
      noShowAppeal = "resolved";
      noShowOverturned = record.noShowVerdict === "noShowOverturned";
      if (noShowOverturned && record.resolvedAt !== undefined) {
        noShowOverturnedAt = record.resolvedAt;
      }
    }
    appealWindowClosed =
      new Date().getTime() >
      assignment.noShowAt.getTime() + NO_SHOW_APPEAL_WINDOW_MS;
  }
  // 发起 Dispute 的入口（#1213）：只在 rejected 且从未进过 Dispute
  //（disputedAt === undefined）时下发 true——Rework 裁决退回返工的单
  //（status 又回到 rejected，disputedAt 保留）不能再发起第二次
  //（GLOSSARY「Dispute」：每个 Assignment 至多一次），页面不渲染表单。
  // 与 action 的 409 判定（allowsIntent）同口径。
  const canRaiseDispute =
    assignment.status === "rejected" && assignment.disputedAt === undefined;
  // 自己已打的评分（#589）：accepted 与 disputed 都可能已评（disputed
  // 结案后也能显示「已评分 N」），这两个状态查，其余 null。loader 只经
  // 命令层拿数字，不直接调 marketplace.getRating，也不下发 Dispute 细节
  //（#588 验收：不下发 Rating 对象、raterId、rateeId）。
  const myRating =
    assignment.status === "accepted" || assignment.status === "disputed"
      ? await commands.myRating(assignment.id)
      : null;
  // 待批准的 Variation（#399）：判定复用 hasPendingVariation（只看最后
  // 一条，与 Core 的提出条件同源）；金额在服务端 formatNzd，说明按原文
  // 下发（用户内容保存原文与原文语言，#5）。
  // 只在 checkedIn 时下发：Check-in 后 Job 被 Requester 取消（#632）时
  // Assignment 转 withdrawn、最后一条 Variation 原样留在 pending（已失效），
  // 不能再显示「等待 Requester 批准」。与 Requester 页的判定一致。
  let pendingVariation: {
    amount: string;
    note: string;
    noteLang: string;
    noteEn?: string;
    translatedNote?: string;
  } | null = null;
  if (assignment.status === "checkedIn" && hasPendingVariation(assignment)) {
    // hasPendingVariation 已保证最后一条存在且为 pending。
    const latest = assignment.variations[assignment.variations.length - 1];
    pendingVariation = {
      amount: formatNzd(latest.amount, lang),
      note: latest.note.text,
      // 原文不是英文时带英文版本（#809 拆 3/3）：有约束力的版本，
      // 页面主文字显示它并标注「以英文版本为准」。
      noteLang: latest.note.lang,
      ...(latest.noteEn === undefined ? {} : { noteEn: latest.noteEn }),
    };
  }
  // 最后一条 Variation 是否算作被拒（#403 拆 2/2 的展示前提）：与 action
  // 的 409 判定同口径（latestVariationCountsAsRejected，含 pending 已超时
  // 视为拒绝）。免责退出的 Call-out Fee 只在被拒时预算：callOutFeeFor 为
  // 0 时下发 null（页面注明不支付），非 0 时在服务端 formatNzd——组件不
  // 格式化金额，loader 也不下发整条 assignment。
  const rejectedVariation = latestVariationCountsAsRejected(
    assignment,
    new Date(),
  );
  let withdrawCallOutFee: string | null = null;
  if (rejectedVariation) {
    const fee = callOutFeeFor(job, assignment);
    withdrawCallOutFee = fee === 0 ? null : formatNzd(fee, lang);
  }
  // 已批准的 Variation（#1780，#3735 放宽）：checkedIn 照旧只看最后一条；
  // 已验收（accepted）与 Dispute 结案（资金裁决经财务确认后状态仍停在
  // disputed，#22 决定 2A）时，已批准的全部以只读卡片保留（金额、说明），
  // 供与实得金额卡 / Earnings 对照——批准是终态，验收后不会消失。已提交
  // 完工待验收（evidenceSubmitted）维持不下发：验收口径未定，卡片等验收
  // 后回来。只用已加载的 assignment，不加查库。金额在服务端 formatNzd
  //（组件不格式化金额），说明按原文下发（用户内容保存原文与原文语言，
  // #5；有英文版本带英文版本，VariationNoteText 以英文为准）。
  const toApprovedCard = (variation: Assignment["variations"][number]) => ({
    amount: formatNzd(variation.amount, lang),
    note: variation.note.text,
    noteLang: variation.note.lang,
    ...(variation.noteEn === undefined ? {} : { noteEn: variation.noteEn }),
  });
  const latestVariation = assignment.variations.at(-1);
  let approvedVariation: Array<{
    amount: string;
    note: string;
    noteLang: string;
    noteEn?: string;
  }> = [];
  if (assignment.status === "checkedIn") {
    if (latestVariation?.status === "approved") {
      approvedVariation = [toApprovedCard(latestVariation)];
    }
  } else if (
    assignment.status === "accepted" ||
    assignment.status === "disputed"
  ) {
    approvedVariation = assignment.variations
      .filter((variation) => variation.status === "approved")
      .map(toApprovedCard);
  }
  // 最后一条 Variation 到期未付款（#3763）：Requester 批准后未在期限内
  // 付款，业务处理同拒绝（ADR 0018），页面显示「已过期（未付款）」卡。
  // 与上面的 rejectedVariation 各自独立下发：Core 还没放开（
  // latestVariationCountsAsRejected 只认 rejected，#3762 才改），现在
  // 只有一个为 true；#3762 放开后 expiredUnpaid 两个都为 true，卡片
  // 显隐靠组件里的互斥条件，免责退出区块自动挂到新卡片上，本文件
  // 不用再改。
  const expiredUnpaidVariation =
    assignment.status === "checkedIn" &&
    latestVariation?.status === "expiredUnpaid";
  // 放弃档位（#631 Abandonment 6/9）：确认文案按「现在离 Time Window 开始
  // 多久」分三档，服务端算好下发（不用浏览器时间）；只有 grabbed /
  // checkedIn 可放弃（其余状态 null，页面不渲染放弃入口）。有待批准的
  // Variation 也可以放弃（#19 决定，档位不看 Variation）。
  const abandonSeverity =
    assignment.status === "grabbed" || assignment.status === "checkedIn"
      ? abandonmentSeverity(new Date(), job.timeWindow.start)
      : null;
  // 内容翻译（#807）：标题与完工说明按阅读者语言取译文，串行 await（#806
  // 的决定；#2475 起翻译不再占数据库连接，串行仍保留）。
  // 同语言、翻译失败（记 `console.error`）都返回 undefined，页面照常
  // 显示原文（#28 人的决定）。标题语言按标题内容单独识别（#3677）：
  // jobs 表的标题没有语言字段，识别不出回落描述的语言。
  const translateContent = getServerContentTranslator();
  const translatedTitle = await translateContent(
    titleContent(job.title, job.description.lang),
    lang,
  );
  const translatedNote =
    assignment.evidence === undefined
      ? undefined
      : await translateContent(assignment.evidence.note, lang);
  // 待批准 Variation 说明的原文译文（#809 拆 3/3）：原文收进「原文」
  // 展开区时按阅读者语言附译文。有英文版本且阅读者语言是 en 时不翻
  // ——提出时缓存的译文基本等于 noteEn，展开后英文会出现两遍。没有
  // noteEn 时照旧翻译（同语言自然返回 undefined）。串行 await（#806）。
  if (
    pendingVariation !== null &&
    !(pendingVariation.noteEn !== undefined && lang === "en")
  ) {
    pendingVariation.translatedNote = await translateContent(
      { text: pendingVariation.note, lang: pendingVariation.noteLang },
      lang,
    );
  }
  // 最近一次打回（#1173）：rejections 非空时只取最后一条（Rework 重交
  // 会再打回，Worker 要看的是最新意见）。原因按阅读者语言取译文，串行
  // await（#806）；照片只下发 /photos/<ref> 的 src（同完工照片）。
  // evidencePhotoRefs 是打回时完工照片的快照（#321），不是打回照片，
  // 不下发；打回没有定位，页面照片不渲染水印文字层。
  let lastRejection: {
    reason: string;
    reasonLang: string;
    translatedReason?: string;
    photos: Array<{ src: string }>;
  } | null = null;
  if (assignment.rejections.length > 0) {
    const rejection = assignment.rejections[assignment.rejections.length - 1];
    const translatedReason = await translateContent(rejection.reason, lang);
    lastRejection = {
      reason: rejection.reason.text,
      reasonLang: rejection.reason.lang,
      ...(translatedReason === undefined ? {} : { translatedReason }),
      photos: rejection.photoRefs.map((ref) => ({ src: `/photos/${ref}` })),
    };
  }
  // Worker 自己写的 Dispute 说明（#1330）：按阅读者语言取译文，排在打回
  // 原因之后串行 await（#806）；没有说明时不调翻译。只下发原文 text 与
  // 译文，译文缺省时不留键（写法同 #810）。
  let disputeStatement: { text: string; translated?: string } | null = null;
  if (ownStatement !== undefined) {
    const translatedStatement = await translateContent(ownStatement, lang);
    disputeStatement = {
      text: ownStatement.text,
      ...(translatedStatement === undefined
        ? {}
        : { translated: translatedStatement }),
    };
  }
  // 返修区块（#1569，#1486 拆 2/3）：已验收的单列出这个 Assignment 的
  // 全部 Warranty Claim（含已结束的），一次查回；没进质保期的单不查
  //（空列表）。说明是用户内容：原文下发，译文按阅读者语言算（#807），
  // 接在上面逐条串行 await（#806 的决定）。只下发 id、状态、发起时间与
  // 说明——不下发 requesterId / workerId，也不下发整条 Claim。
  const claims =
    assignment.status === "accepted"
      ? await getServerWarrantyClaimStore().listByAssignment(assignment.id)
      : [];
  const warrantyClaims: WarrantyClaimView[] = [];
  for (const claim of claims) {
    const translated = await translateContent(claim.description, lang);
    // 返修凭证（#2925）：照片 src 与打回照片同一写法；说明的译文排在
    // Claim 说明之后串行 await（#806），不新增查库。
    const translatedRepairNote =
      claim.repairNote === undefined
        ? undefined
        : await translateContent(claim.repairNote, lang);
    warrantyClaims.push({
      id: claim.id,
      status: claim.status,
      raisedAt: formatDateTime(claim.raisedAt, lang),
      description: {
        text: claim.description.text,
        lang: claim.description.lang,
      },
      // 没有译文时不放键（序列化后与 undefined 同形）。
      ...(translated === undefined ? {} : { translated }),
      // 没提交过返修（open 等）时是空列表。
      repairPhotos: (claim.repairPhotoRefs ?? []).map((ref) => ({
        src: `/photos/${ref}`,
      })),
      ...(claim.repairNote === undefined
        ? {}
        : {
            repairNote: {
              text: claim.repairNote.text,
              lang: claim.repairNote.lang,
            },
            ...(translatedRepairNote === undefined
              ? {}
              : { translatedRepairNote }),
          }),
    });
  }
  const byRef = capturedAtByRef(assignment);
  // 签到开放判定（#1619，GLOSSARY「Check-in」）：当前时刻不早于 Time
  // Window 开始前 1 小时。常量与计算复用 Core 的 checkInOpensAt，不另写
  // 一个 1 小时。页面用 new Date()、Core 用注入时钟，两边有毫秒级不一致：
  // 页面刚放行时 Core 仍可能拒，action 把 CheckInTooEarlyError 收口成
  // 400 带同样的提示（catch 里），这条不是纯展示。
  const now = new Date();
  const checkInOpens = checkInOpensAt(job.timeWindow);
  // 已判 No-show（#2550）：status 已是 withdrawn，Check-in 卡片本就不渲染，
  // 这里兜底——noShowAt 有值时一律不能签到。
  const canCheckIn =
    assignment.noShowAt === undefined &&
    now.getTime() >= checkInOpens.getTime();
  // 迟到提示（#2816 X10）：grabbed 且当前时刻已进 No-show 窗口（开始 ≤
  // now < 截止）时，Check-in 卡片上方提示「已迟到，请在 HH:MM 前签到」。
  // 截止时刻复用 noShowDeadline（本票只改提示，不改判定）：一般单从
  // Time Window 开始起算，重新放出的单按同一口径从 grabbedAt 起算
  //（+60 分钟路程 + 宽限），窗口起点按 reopenedAt 选，不另写判定。截止
  // 时刻由命令层 noShowDeadline 取（Core 内 noShowGraceFor 读 Category
  // 当前值，与拒签同口径——Job 快照不带宽限，#2533 D2）。开始前、已签到（离开
  // grabbed）、已判 No-show 都不下发；过截止但规则还没跑时也不下发
  //（此时页面会由 409 收起签到卡，与 #2663 一致）。格式化同
  // checkInOpensAtText：同一天只写时间、跨天带日期。
  // 重新放出的单（#3063）：reopenedAt 有值即 Job 判 No-show 后重新放出
  // 过——现在的工人是重新 Grab 的人，并不迟到，签到提示换成只报截止
  // 时刻的文案（不含 late / 迟到）；截止时刻计算不变（noShowDeadline
  // 已按 reopenedAt 从 grabbedAt 起算，见下面的窗口起点）。
  const reopened = job.reopenedAt !== undefined;
  let lateCheckInDeadlineText: string | null = null;
  if (assignment.status === "grabbed" && assignment.noShowAt === undefined) {
    const windowStart = reopened ? assignment.grabbedAt : job.timeWindow.start;
    if (now.getTime() >= windowStart.getTime()) {
      const deadline = await commands.noShowDeadline(assignment.id);
      if (deadline !== undefined && now.getTime() < deadline.getTime()) {
        lateCheckInDeadlineText = formatCheckInOpensAt(deadline, now, lang);
      }
    }
  }
  // 提交前定位核对的对比点（#1903，ADR 0017）：Check-in（送货类是取货）
  // 与完工（送货类是送达）各一个，用 #1901 的 locationCheckTarget 选点。
  // 坐标是 restricted 字段，getJob 已按 jobViewFor 裁剪——Worker 看不到
  // 完整地址时（contact === undefined 是同一规则）这里自然是 null，路由
  // 不另写状态判断；Job 没存精确坐标也下发 null（只有 suburb 估算不弹框）。
  // 逐字段下发，不下发整个 Job；弹框只比较，服务端提交逻辑不变。
  const checkInTarget = locationCheckTarget(job, "checkIn").target ?? null;
  const evidenceTarget = locationCheckTarget(job, "evidence").target ?? null;
  // 聊天入口在 No-show / Job 已取消时改成「查看聊天记录」（#2685）：原因
  // 判断复用核心 chatReadOnlyReason；accepted 单入口照旧显示「聊天」
  // （聊天页本身只读），入口只在这两种情况下变文案。
  const chatReadOnly = chatReadOnlyReason(assignment, job.status);
  const chatHistoryOnly =
    chatReadOnly === "noShow" || chatReadOnly === "jobCancelled";
  // 被发单方取消（#3027）：Assignment 停在 withdrawn、Job 已 cancelled，
  // 且不是工人自己的退出路径——abandonedAt（放弃，#629）、noShowAt
  //（No-show，#2550）、variations[].withdrawnAt（免责退出，#403）各有值。
  // 发单方取消（jobs.ts 的 cancelJob 与 ADR 0022 的整单取消）都不写这三个
  // 标记，所以这三个守卫刚好把两类 withdrawn 分开；Job 没关（放弃回
  // open、No-show 未整单取消）的也进不了这里。
  const cancelledByRequester =
    assignment.status === "withdrawn" &&
    job.status === "cancelled" &&
    assignment.abandonedAt === undefined &&
    assignment.noShowAt === undefined &&
    !assignment.variations.some((v) => v.withdrawnAt !== undefined);
  // 免责退出（#3130）：withdrawnAt 守卫把它排除在 cancelledByRequester
  // 之外的那一类——同样是 withdrawn + Job 已 cancelled（#403 的免责退出
  // 同事务转 cancelled），但原因是 Variation 被拒后工人自己退出。显示
  // 「已免责退出 · 工单已取消」，Call-out 行与被发单方取消同一行文案、
  // 同一金额来源。
  const withdrewPenaltyFree =
    assignment.status === "withdrawn" &&
    job.status === "cancelled" &&
    assignment.variations.some((v) => v.withdrawnAt !== undefined);
  // Call-out 金额按账本实付求和（#3027）：与收入页（#2811）同一个
  // workerCallOutFeeOnJob，不从费率重算——取消后 Assignment 已
  // withdrawn，postGrabCancelSplit 的 status 守卫挡住重算路径，取消瞬间
  // 结算的分录是唯一事实（两处金额不会分叉）。只在被发单方取消或免责
  // 退出时查一次账本（两类共用这一次读取）；金额在服务端 formatNzd
  //（组件不格式化金额），为 0（只 Grab 未签到，或签到不在窗口）下发
  // null、页面不加行。
  // 本单账本读一次（#3735，原 #3577 的窄读不变）：实得金额卡与被取消 /
  // 免责退出的 Call-out 行（#3027）共用这一份 entries。任何状态都读
  //（查库次数固定 1 次、不随状态分叉，也不随数据量增长）；没有分录的
  //（未结算）两处都自然为空。
  const jobLedgerEntries = await getServerRepository().listLedgerEntriesForJob(
    job.id,
  );
  let cancelledCallOutFee: string | null = null;
  if (cancelledByRequester || withdrewPenaltyFree) {
    const fee = workerCallOutFeeOnJob(user.id, job.id, jobLedgerEntries);
    cancelledCallOutFee = fee === 0 ? null : formatNzd(fee, lang);
  }
  // 实得金额与构成（#3735 WRK-065）：口径与收入页按单列表同源——同一个
  // workerAssignmentFunds（batchLines / payouts 传空数组只影响 status，
  // 不影响金额），不自己另算（范围说明：不新增计算口径，ADR 0004 只
  // 展示、不改金额，ADR 0018 价格与 Variation 拆分照账本 memo）。行不
  // 存在（withdrawn 又没有 Call-out 等）、已锁定（还没结算）或金额为 0
  //（全额退给发单方等）不下发，页面不渲染卡片。分项只放非 0 项、金额在
  // 服务端 formatNzd；账本分录与 memo 不下发（memo 含 claimId 与别人的
  // Worker id，#3446 口径）。
  const fundRow = workerAssignmentFunds(
    user.id,
    [assignment],
    jobLedgerEntries,
    [],
    [],
    [job],
  )[0];
  const earned =
    fundRow !== undefined && fundRow.status !== "locked" && fundRow.amount !== 0
      ? {
          total: formatNzd(fundRow.amount, lang),
          breakdown: BREAKDOWN_KEYS.filter(
            (key) => fundRow.breakdown[key] !== 0,
          ).map((key) => ({
            key,
            amount: formatNzd(fundRow.breakdown[key], lang),
          })),
        }
      : null;
  return {
    lang,
    title: job.title,
    translatedTitle,
    status: assignment.status,
    timeline: assignmentTimeline(
      assignment,
      lang,
      isDelivery,
      disputeResolvedAt,
      noShowOverturnedAt,
    ),
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    // 签到未开放时的提示时间（#1619）：服务端按 Pacific/Auckland 格式化，
    // 同一天只写时间、跨天带日期（写法同 timeWindowText）。
    canCheckIn,
    checkInOpensAtText: formatCheckInOpensAt(checkInOpens, now, lang),
    // 迟到提示（#2816 X10）：No-show 截止时刻的展示串；不在窗口内时为
    // null（页面不渲染）。串在服务端拼好，组件只做 {time} 替换。
    lateCheckInDeadlineText,
    // 重新放出的单（#3063）：组件据此选签到提示文案（见上面 reopened）。
    reopened,
    // No-show 状态卡（#2550）：判定时刻在服务端格式化（水合一致）；扣分
    // 取自 RELIABILITY_CONFIG，不写死在文案里。没判 No-show 时都为 null。
    noShowAtText:
      assignment.noShowAt === undefined
        ? null
        : formatDateTime(assignment.noShowAt, lang),
    // 扣分只在没撤销时下发；撤销后（#2677 验收）为 null，页面改显撤销
    // 说明行，不再显示 −40。
    noShowDeduction:
      assignment.noShowAt === undefined || noShowOverturned
        ? null
        : RELIABILITY_CONFIG.deductions.noShow,
    // No-show 申诉（#2622）：none 渲染表单、pending 渲染「申诉处理中」、
    // resolved 两者都不渲染。申诉期已过（#2671）时 none 改渲染说明行。
    noShowAppeal,
    appealWindowClosed,
    noShowOverturned,
    // Check-in 照片两列合并（#407）：Assignment 上没有按照片区分的
    // 定位，全部共用同一个 checkInLocation；都没有时为 []。拍摄时间
    // （#412 / #1279）按 ref 查表，避免合并列表里旧单值列排在最前导致
    // 下标错位；没有时不放 capturedAt 键。
    beforePhotos: beforePhotoRefsOf(assignment).map((ref) => {
      const capturedAt = byRef.get(ref);
      return {
        src: `/photos/${ref}`,
        location: geoFixData(assignment.checkInLocation),
        ...(capturedAt === undefined
          ? {}
          : { capturedAt: capturedAt.toISOString() }),
      };
    }),
    evidence:
      assignment.evidence === undefined
        ? null
        : {
            photos: assignment.evidence.photoRefs.map((ref) => {
              const capturedAt = byRef.get(ref);
              return {
                src: `/photos/${ref}`,
                ...(capturedAt === undefined
                  ? {}
                  : { capturedAt: capturedAt.toISOString() }),
              };
            }),
            note: assignment.evidence.note.text,
            translatedNote,
            location: geoFixData(assignment.evidence.location),
          },
    lastRejection,
    warrantyEndDate,
    minPhotos,
    myRating,
    canRate,
    canRaiseDispute,
    disputeView,
    disputeStatement,
    warrantyClaims,
    pendingVariation,
    rejectedVariation,
    expiredUnpaidVariation,
    approvedVariation,
    withdrawCallOutFee,
    abandonSeverity,
    address,
    isDelivery,
    pickupReference,
    dropoff,
    pickupMapUrl,
    dropoffMapUrl,
    cargoSize,
    cargoWeightKg,
    pickedUpAt,
    // 提交前定位核对的对比点（#1903）：{ lat, lng } | null，组件在
    // 浏览器里算距离弹确认框。
    checkInTarget,
    evidenceTarget,
    // 聊天入口（#1528）：链接 href 要 assignment.id，从 loader 下发
    //（组件不用 useParams，渲染数据统一走 loader，写法同 requester 详情的
    // jobId）。入口无条件显示：上面已保证只有本单 Worker 能走到这里。
    assignmentId: assignment.id,
    // 入口文案在「聊天」与「查看聊天记录」间切换（#2685），链接不变。
    chatHistoryOnly,
    // 被发单方取消（#3027）：徽章换「发单方已取消」的开关，与徽章下
    // Call-out 行的金额（已 formatNzd；null 不渲染行）。
    cancelledByRequester,
    // 免责退出（#3130）：徽章换「已免责退出 · 工单已取消」的开关，
    // 与 cancelledByRequester 互斥（withdrawnAt 守卫分开两类 withdrawn）。
    withdrewPenaltyFree,
    cancelledCallOutFee,
    // 实得金额与构成（#3735）：合计与分项都已是 formatNzd 的串、分项
    // key 对应 worker.earnings.list.breakdown.* 的文案键；null 不渲染卡。
    earned,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 requester.jobs.$jobId.tsx）。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.assignment.metaTitle") },
  ];
}

/**
 * Core 对「状态不对」「定位不合法」抛的都是普通 Error（app/core/
 * marketplace.ts），没有错误类可以判断——定位已在解析模块里先校验成
 * 400，所以 catch 后重读 Assignment：状态确实不允许这个操作 → 409 +
 * 字典文案（组件渲染，不匹配、不回显 Core 的英文 message）；状态仍允许
 * （错误另有原因）→ 原样抛出。写法同 worker.jobs.$jobId.tsx 的 grab。
 *
 * before 是 action 开头读到的快照（Worker 读完到 Core 写库之间隔着
 * 上传照片等耗时步骤）：快照里还有 pending、重读时已没有，说明这条
 * pending 在窗口内被调度进程的 autoRejectVariationDue（或 Requester
 * 回应）抢先写成终态，Core 的条件更新（precondition 带
 * variationPending）因此冲突——同样是普通 Error，与「前提不满足」
 * 无法按错误区分，用快照对比判 409（#812 decided 选 A：409 触发重新
 * 加载，页面随后显示完工表单，Worker 重提一次即可；不自动重试——
 * 照片已在 Core 里上传过一次，重试会再传一遍）。
 */
async function conflictOrRethrow(
  commands: Commands,
  assignmentId: string,
  intent:
    | "checkIn"
    | "evidence"
    | "proposeVariation"
    | "withdraw"
    | "abandon"
    | "raiseDispute"
    | "raiseNoShowAppeal",
  error: unknown,
  before?: Assignment,
  at: Date = new Date(),
) {
  const latest = await commands.getAssignment(assignmentId);
  if (
    before !== undefined &&
    hasPendingVariation(before) &&
    (latest === undefined || !hasPendingVariation(latest))
  ) {
    return data({ conflict: true }, { status: 409 });
  }
  if (latest !== undefined && !allowsIntent(intent, latest, at)) {
    return data({ conflict: true }, { status: 409 });
  }
  throw error;
}

/**
 * 重读到的 Assignment 是否仍允许该 intent 的操作（409 判定）。at 是判
 * 超时用的时刻：evidence / withdraw 传调用 Core 之前取的时间——Core 自己
 * 取 clock.now() 在它之后，若 Core 判「未超时」抛错，路由用更早的 at
 * 判也一定是未超时，落 409；catch 里再 new Date() 可能刚好跨过 2 小时，
 * 把 Core 的拒绝误判成「本该放行」原样重抛成 500（#925 验收）。
 */
function allowsIntent(
  intent:
    | "checkIn"
    | "evidence"
    | "proposeVariation"
    | "withdraw"
    | "abandon"
    | "raiseDispute"
    | "raiseNoShowAppeal",
  latest: Assignment,
  at: Date,
): boolean {
  switch (intent) {
    case "checkIn":
      return latest.status === "grabbed";
    case "evidence":
      // #811 起，超时还没被调度推进的 pending 由 Core 在同一次转移里
      // 视为拒绝并收下完工凭证，这里同步放行（口径同免责退出 #402
      // decided 第 1 条）。仍待批准（未超时）的 pending 才收窄成 409
      //（#18：追加金额没定，完工金额无从算起）。不能只看
      // latestVariationCountsAsRejected——没有 Variation、或最后一条是
      // approved 时它返回 false，正常提交会被误判成 409。返工
      // rejected 那条路不受影响。
      return (
        latest.status === "rejected" ||
        (latest.status === "checkedIn" &&
          (!hasPendingVariation(latest) ||
            latestVariationCountsAsRejected(latest, at)))
      );
    case "proposeVariation":
      // 不能只看状态：已有待批准的 Variation 时 Core 同样拒绝（#18），
      // 重复提交要走 409 冲突提示，不能让 Core 抛错冒成 500。
      return latest.status === "checkedIn" && !hasPendingVariation(latest);
    case "withdraw":
      // 最后一条被拒（含超时视为拒绝，Core 的 ensureWithdrawable 同
      // 口径）才能免责退出；重复提交时状态已是 withdrawn，同样落
      // 这里 → 409。不满足时 Core 在记账之前抛错，不会留半套副作用。
      return latestVariationCountsAsRejected(latest, at);
    case "abandon":
      // #631：grabbed / checkedIn 且未放弃过才能放弃。withdrawn（#402
      // 免责退出 / #632 Requester 取消）不再可放弃；已放弃过
      // （abandonedAt 有值）同样 409。有待批准的 Variation 不挡——
      // pending 也可以放弃（#19 决定），与 loader 的档位判定同口径。
      return (
        (latest.status === "grabbed" || latest.status === "checkedIn") &&
        latest.abandonedAt === undefined
      );
    case "raiseDispute":
      // #1213：rejected 且从未进过 Dispute 才能发起（GLOSSARY
      // 「Dispute」：每个 Assignment 至多一次）。Rework 裁决退回返工的
      // 单 status 回到 rejected 但 disputedAt 保留（#547），同样 409
      // 不能再次发起——与 loader 的 canRaiseDispute 同口径。
      return latest.status === "rejected" && latest.disputedAt === undefined;
    case "raiseNoShowAppeal":
      // #2622：免责退出后被判 No-show（withdrawn + noShowAt，#2619 的
      // 前置）才能申诉。重复申诉（记录已存在）时 Assignment 前置仍满足，
      // 这里判不出「记录已存在」——Core 抛 DisputeAlreadyExistsError，
      // action 的 catch 按类型收口成 409，不能靠这里挡。
      return latest.status === "withdrawn" && latest.noShowAt !== undefined;
  }
}

/**
 * Core 的照片证据被拒错误码 → 表单字段错误码（#404）：tooFewPhotos 在
 * 表单层叫 tooFew（与张数上限 tooMany 相对），拍摄时间两类同名直传。
 * 后续错误码加进 EvidenceRejectedCode 时，类型会在这里兜住漏改。
 */
function photoFieldError(code: EvidenceRejectedCode): EvidenceFieldErrors["photo"] {
  if (code === "tooFewPhotos") {
    return "tooFew";
  }
  return code;
}

/**
 * Core 拒绝照片证据（张数下限、拍摄时间核对，#372 规则）：400 照片字段
 * 错误，形状与表单校验错误一致（组件按同一 key 渲染字典文案）。要在
 * conflictOrRethrow 之前判断，否则会被当成 500 抛出。
 */
function evidenceRejected(error: unknown) {
  if (!isEvidenceRejectedError(error)) {
    return undefined;
  }
  // 显式标 EvidenceFieldErrors：让 actionData 的联合成员形状与表单校验
  // 错误一致（note / location 是可选键，内联字面量会把它们收窄掉）。
  const fieldErrors: EvidenceFieldErrors = {
    photo: photoFieldError(error.code),
  };
  return data({ fieldErrors }, { status: 400 });
}

/**
 * Core 拒绝过早签到（#1619，CheckInTooEarlyError 由 #1618 引入）：400 带
 * 可签到时间文本，与按钮置灰时的提示同一段文案。opensAt 是由 Time Window
 * 推出的时间不是提交值，响应里不回显定位、拍摄时间等提交值（#49 / #40）。
 * 必须在 conflictOrRethrow 之前判断——被拒时单子仍是 grabbed，allowsIntent
 * 放行后会原样重抛成 500。页面用 new Date()、Core 用注入时钟，页面刚放行
 * 时 Core 仍可能拒（毫秒级不一致），所以这条 400 不能省。
 */
function checkInTooEarlyRejected(error: unknown, lang: Lang) {
  if (!isCheckInTooEarlyError(error)) {
    return undefined;
  }
  return data(
    {
      checkInOpensAtText: formatCheckInOpensAt(
        error.opensAt,
        new Date(),
        lang,
      ),
    },
    { status: 400 },
  );
}

/**
 * Core 拒绝截止后签到（#2547，CheckInPastNoShowDeadlineError）：已判
 * No-show、或已过截止但规则还没跑时，单子可能仍是 grabbed——allowsIntent
 * 会放行并原样重抛成 500，所以必须在 conflictOrRethrow 之前判断。收口成
 * 409（触发重新加载，页面按最新状态渲染），用专用键而不是通用的
 * conflict：页面显示固定提示「签到截止时间已过」（#2550；#2663 起不再说
 * 已判定——规则可能还没跑）并收起签到卡，不同时显示通用冲突提示。
 */
function checkInPastNoShowDeadlineRejected(error: unknown) {
  if (!isCheckInPastNoShowDeadlineError(error)) {
    return undefined;
  }
  return data({ checkInPastNoShowDeadline: true }, { status: 409 });
}

/**
 * Core 拒绝申诉期外的 No-show 申诉（#2671，DisputeStateError
 * "appeal window closed"）：窗口在 loader 渲染与 POST 之间关上时（页面
 * 过期），allowsIntent 只看 withdrawn + noShowAt 会放行——必须在按类型
 * 收口 409 之前判断。返回专用键 appealWindowClosed 而不是通用的
 * conflict：这是表单级错误（期限过了，不是状态冲突），loader 重新加载后
 * 申诉表单会被「申诉期已过」说明行替换。按 error.name + 消息片段判断、
 * 不用 instanceof：测试 resetModules 后 class 不是同一个（写法同
 * raiseNoShowAppeal 分支的其他 DisputeStateError）。
 */
function appealWindowClosedRejected(error: unknown) {
  if (
    !(error instanceof Error) ||
    error.name !== "DisputeStateError" ||
    !error.message.includes("appeal window closed")
  ) {
    return undefined;
  }
  return data({ appealWindowClosed: true }, { status: 409 });
}

/**
 * Variation 表单的字段错误（#644）：金额码在表单层的三个价格码之外
 * 多一个 Core 的 cumulativeCapExceeded（#642），说明码多一个拿不到
 * 英文译文的 englishUnavailable（#932）。不改 variation-form
 * 的导出类型（并行票在改它），路由里局部放宽；字段保持可选，否则
 * actionData 联合形状被收窄、渲染处 `"variationNote" in fieldErrors`
 * 之后取值报类型错。
 */
type RouteVariationFieldErrors = Omit<
  VariationFieldErrors,
  "variationAmount" | "variationNote"
> & {
  variationAmount?:
    | VariationFieldErrors["variationAmount"]
    | "cumulativeCapExceeded";
  variationNote?:
    | VariationFieldErrors["variationNote"]
    | "englishUnavailable";
};

/**
 * action 各表单 400 带回的 fieldErrors 的联合（键互不重叠）：页面与
 * 返修卡片都逐键用 in 判存在再取值（联合类型收窄），运行时语义同直接
 * 访问。返修卡片只按 repairPhoto / repairNote 两个键取（#2925）；评分
 * 的 { score } 是 action 里的内联字面量（没有对应的表单层类型）。
 */
type RouteFieldErrors =
  | EvidenceFieldErrors
  | RouteVariationFieldErrors
  | DisputeFieldErrors
  | NoShowAppealFieldErrors
  | RepairFieldErrors
  | { score?: "invalid" };

/**
 * Core 拒绝 Variation 提出（累计上限 #642、英文版本 #931）：400 对应
 * 字段错误，形状与表单校验错误一致（组件按同一 key 渲染字典文案）。
 * 必须在 conflictOrRethrow 之前判断——被拒时单子仍是 checkedIn 且无
 * 待批准，allowsIntent 放行后会原样重抛成 500。
 */
function variationRejected(error: unknown) {
  if (!isVariationRejectedError(error)) {
    return undefined;
  }
  // 显式标 RouteVariationFieldErrors：内联字面量会把可选键收窄掉
  // （写法同上 evidenceRejected 的注释）。
  const fieldErrors: RouteVariationFieldErrors = {};
  if (error.code === "cumulativeCapExceeded") {
    fieldErrors.variationAmount = error.code;
  } else {
    // englishVersionUnavailable：路由已在调 core 之前用
    // resolveVariationNoteEn 挡掉拿不到译文的情况，这里是 core 的
    // 兜底（译文到了 core 一侧被判空），同样 400 说明字段，不冒 500。
    fieldErrors.variationNote = "englishUnavailable";
  }
  return data({ fieldErrors }, { status: 400 });
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能动状态：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  // disputes 要接进 commandsFor（#1213）：不带它时带 input 的
  // raiseDispute 被 denyIfNoDisputes 挡成 403（写法同 loader）。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    // 返修区块的 acceptWarrantyClaim / refuseWarrantyClaim 要走它（#1569）：
    // 不接的话 denyIfNoWarrantyClaims 把命令一律挡成 403。
    getServerWarrantyClaims(),
    getServerDisputes(),
  );
  // 与 loader 同一个 404 门：不是本人的 Assignment 与不存在的 id 同响应。
  const assignment = await commands.getAssignment(params.assignmentId);
  if (assignment === undefined || assignment.workerId !== user.id) {
    throw data(null, { status: 404 });
  }
  // 畸形请求体（boundary 不符等）由 readFormData 统一收口成 400（#347）。
  const fd = await readFormData(request);
  const intent = fd.get("intent");

  if (intent === "checkIn") {
    const parsed = await parseCheckInForm(fd, new Date());
    if (!parsed.ok) {
      // 不回填任何提交值（定位是隐私数据，#40 决定 2-A）。
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    try {
      await commands.checkIn(params.assignmentId, parsed.input);
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 照片证据被拒先收口成 400，过早签到（#1619）也是 400，截止后
      // 签到（#2547）收口成 409；其余照旧按状态判 409 或重抛。
      return (
        evidenceRejected(error) ??
        checkInTooEarlyRejected(error, lang) ??
        checkInPastNoShowDeadlineRejected(error) ??
        conflictOrRethrow(commands, params.assignmentId, "checkIn", error)
      );
    }
  }

  if (intent === "evidence") {
    const parsed = await parseEvidenceForm(fd, lang, new Date());
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    // 判超时的时刻取在调用 Core 之前（见 allowsIntent 的注释）。
    const coreCalledAt = new Date();
    try {
      await commands.submitCompletionEvidence(
        params.assignmentId,
        parsed.input,
      );
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 照片证据被拒先收口成 400，其余照旧按状态判 409 或重抛
      //（before 传开头的快照：并发推进把 pending 抢先写成终态时
      // 判 409，不冒 500，见 conflictOrRethrow 的注释）。
      return (
        evidenceRejected(error) ??
        conflictOrRethrow(
          commands,
          params.assignmentId,
          "evidence",
          error,
          assignment,
          coreCalledAt,
        )
      );
    }
  }

  if (intent === "proposeVariation") {
    // 金额与说明先在解析模块整体校验（#399），失败 400 字段错误、不
    // 回填提交值（写法同 evidence 分支）；错误键用 variationAmount /
    // variationNote，与同页 evidence 表单的 note / photo 不串。
    const parsed = parseVariationForm(fd, lang);
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    // 英文版本（#932，规则 #809 决定 A）：说明原文不是英文时先拿英文
    // 译文，连同原文交给 core；拿不到译文就拒绝提交（不降级存原文），
    // 400 说明字段错误，不调 core、不动状态。单独 await 在表单校验之后、
    // core 之前，不与其他翻译并发（#806：译文缓存的事务占连接）。
    const noteEn = await resolveVariationNoteEn(
      parsed.note,
      getServerContentTranslator(),
    );
    if (!noteEn.ok) {
      // 错误响应只带固定错误码，不回显说明内容（用户内容不进响应）。
      return data(
        { fieldErrors: { variationNote: "englishUnavailable" as const } },
        { status: 400 },
      );
    }
    try {
      await commands.proposeVariation(params.assignmentId, {
        amount: parsed.amount,
        note: parsed.note,
        ...(noteEn.noteEn === undefined ? {} : { noteEn: noteEn.noteEn }),
      });
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 累计超限（#644）、core 兜底的英文版本缺失（#932）先收口成 400
      // 字段错误（不动钱、不上传照片，Core 在写库前拒绝），其余照旧按
      // 状态判 409 或重抛。
      return (
        variationRejected(error) ??
        conflictOrRethrow(
          commands,
          params.assignmentId,
          "proposeVariation",
          error,
        )
      );
    }
  }

  if (intent === "withdraw") {
    // 免责退出（#403 拆 1/2）：没有要校验的表单字段，直接调命令；
    // 前提不满足（Core 抛普通 Error）由 conflictOrRethrow 重读后判
    // 409。页面按钮与提示见组件里的被拒卡片（#403 拆 2/2）。
    // 判超时的时刻取在调用 Core 之前（见 allowsIntent 的注释）。
    const coreCalledAt = new Date();
    try {
      await commands.withdrawAfterRejectedVariation(params.assignmentId);
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // before 传开头的快照：并发推进把 pending 抢先写成终态时判
      // 409 而不是冒 500（同 evidence 分支，见 conflictOrRethrow）。
      return conflictOrRethrow(
        commands,
        params.assignmentId,
        "withdraw",
        error,
        assignment,
        coreCalledAt,
      );
    }
  }

  if (intent === "abandon") {
    // 放弃这单（#631 6/9）：先按开头读到的状态预判（grabbed /
    // checkedIn 且未放弃过），不放行直接 409，不进命令层；命令层把
    // 「别人的单 / 不存在」映射成空体 404、「不可放弃 / 已放弃」映射成
    // 空体 409（data(null, {status}) 是 DataWithResponseInit 不是
    // Response，读 init.status，写法同 assignments.$assignmentId.chat），
    // 其余原样抛。成功后跳回列表并带 ?abandoned=1：原 Worker 再开本页
    // 返回 200，显示 Withdrawn，没有放弃入口（#905，PR #914 验收时
    // 实测）。
    if (!allowsIntent("abandon", assignment, new Date())) {
      return data({ conflict: true }, { status: 409 });
    }
    // 确认框里的后果文案是页面加载时算的档位：页面开着放过 24 小时
    // 或 Time Window 开始的边界再点确认，实际档位已经变了（最坏是开工
    // 前看到重度、开工后确认 → Job 过期）。表单带上页面显示的档位，
    // 这里用现在的时间重算，不一致就 409：shouldRevalidate 遇 409 重跑
    // loader，确认框换成新档位的文案，Worker 重新确认（PR #914 审查）。
    const job = await commands.getJob(assignment.jobId);
    if (job === undefined) {
      throw data(null, { status: 404 });
    }
    if (
      fd.get("severity") !==
      abandonmentSeverity(new Date(), job.timeWindow.start)
    ) {
      return data({ abandonSeverityChanged: true }, { status: 409 });
    }
    try {
      await commands.abandonAssignment(params.assignmentId);
      return redirect("/worker/assignments?abandoned=1");
    } catch (error) {
      if ((error as { init?: ResponseInit } | null)?.init?.status === 409) {
        return data({ conflict: true }, { status: 409 });
      }
      throw error;
    }
  }

  if (intent === "rate") {
    // 分数先过正则（#587）：直接 Number() 会放行 " 3"、"+3"、"3e0"、
    // "0x3" 一类形态。getAll 挡重复字段，typeof 挡缺字段与 File（表单值
    // 只可能是字符串或 File）。开头的「别人的单 404」门已在分数校验
    // 之前，别的 Worker 连非法分数也是 404。
    const scores = fd.getAll("score");
    const score = scores.length === 1 ? scores[0] : undefined;
    if (typeof score !== "string" || !/^[1-5]$/.test(score)) {
      return data(
        { fieldErrors: { score: "invalid" as const } },
        { status: 400 },
      );
    }
    try {
      await commands.rateRequester(params.assignmentId, Number(score));
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // Rating 被拒（app/core/rating.ts 的错误码）映射：查无此单 / 不是
      // 本单一方 → 404；状态不可评 / 重复评分 → 409（带 intent:"rate"，
      // 形状同 requester.jobs.$jobId.tsx）；分数非法 → 400（正则已挡，
      // core 的 parseRatingScore 兜底）。用 isRatingRejectedError 而不是
      // instanceof：测试的 resetModules 后 class 不是同一个。其余错误
      // 原样抛出。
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

  if (intent === "raiseDispute") {
    // 发起 Dispute（#1213）：说明与照片先整体校验（400 字段错误、不
    // 回填提交值，写法同 evidence 分支），状态前提在路由预判（409），
    // 剩下的才交给命令层。Core 对「输入非法 / 状态不对 / 已发起过」抛
    // 的都是普通 Error（app/core/marketplace/disputes.ts），按类型区分
    // 不出 400 与 409，所以前两步必须先在这里判掉。
    const parsed = await parseDisputeForm(fd, lang);
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    if (!allowsIntent("raiseDispute", assignment, new Date())) {
      return data({ conflict: true }, { status: 409 });
    }
    try {
      await commands.raiseDispute(params.assignmentId, parsed.value);
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // before 传开头的快照：并发推进（Requester 重交窗口内的取消等）
      // 把 rejected 抢先写成别的状态时判 409 而不是冒 500。照片上传
      // 或写 Dispute 记录失败时单子已推进、记录缺失——#427 已接受的
      // 降级，重读后 allowsIntent 为 false，落 409 触发重载，不补救。
      return conflictOrRethrow(
        commands,
        params.assignmentId,
        "raiseDispute",
        error,
        assignment,
      );
    }
  }

  if (intent === "raiseNoShowAppeal") {
    // No-show 申诉（#2622）：说明先整体校验（400 字段错误、不回填提交
    // 值，写法同 raiseDispute 分支），状态前提在路由预判（409），剩下的
    // 才交给命令层。Core 抛的都是普通 Error：DisputeAlreadyExistsError
    //（重复申诉，任何 kind 已有记录）与 DisputeStateError（并发推进过
    // 状态）收口成 409——重复申诉时重读的前置仍满足，走
    // conflictOrRethrow 会被原样重抛成 500，必须先按类型挡。映射按
    // error.name 判断、不用 instanceof：测试 resetModules 后 class 不是
    // 同一个（写法同 operator.disputes.$assignmentId），其余错误（并发
    // 推进等）走 conflictOrRethrow，重读后前置不满足判 409。
    const parsed = parseNoShowAppealForm(fd, lang);
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    if (!allowsIntent("raiseNoShowAppeal", assignment, new Date())) {
      return data({ conflict: true }, { status: 409 });
    }
    try {
      await commands.raiseNoShowAppeal(
        params.assignmentId,
        parsed.value.statement,
      );
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 申诉期已过（#2671）：先于按类型的 409 判断——同样是
      // DisputeStateError，但语义是表单错误不是状态冲突。
      const windowClosed = appealWindowClosedRejected(error);
      if (windowClosed !== undefined) {
        return windowClosed;
      }
      const errorName = error instanceof Error ? error.name : undefined;
      if (
        errorName === "DisputeAlreadyExistsError" ||
        errorName === "DisputeStateError"
      ) {
        return data({ conflict: true }, { status: 409 });
      }
      return conflictOrRethrow(
        commands,
        params.assignmentId,
        "raiseNoShowAppeal",
        error,
        assignment,
      );
    }
  }

  // 回应 Warranty Claim（#1569，#1486 拆 2/3）：接受返修 / 拒绝；原 Worker
  // 提交返修（#1582，#1487 拆 1/2，不动钱）。三个 intent 只差最后调的
  // 命令，claimId 的校验与错误映射共用。
  if (
    intent === "acceptWarrantyClaim" ||
    intent === "refuseWarrantyClaim" ||
    intent === "submitWarrantyRepair"
  ) {
    // 进了这个分支 intent 就是三个之一。try / catch 里 TS 不保留 === 的
    // 收窄，先落到带类型的常量上，409 的返回体和分发都用它。
    const claimIntent: WarrantyClaimIntent = intent;
    // claimId 是不可信输入，先整体校验再做有副作用的事：getAll 挡重复
    // 字段（只取第一个会让「同一个合法值两遍」落库），typeof 挡缺字段与
    // File；isPlausibleId 挡控制字符、斜杠、非 ASCII 近形字符、超长串。
    // 400 只带固定错误码：不回显提交的 claimId（可能夹带用户内容），
    // 也不写日志。
    const claimIds = fd.getAll("claimId");
    const claimId = claimIds.length === 1 ? claimIds[0] : undefined;
    if (!isPlausibleId(claimId)) {
      return data({ intentError: true }, { status: 400 });
    }
    // Core 只校验 claimId 是不是本人（workerId）的 Claim，不认路由参数：
    // 本人另一张单的 Claim 也要挡成 404。归属核对本 Assignment，一次
    // 查回（形状没过不会走到这里，不查库）。
    const owned = (
      await getServerWarrantyClaimStore().listByAssignment(
        params.assignmentId,
      )
    ).some((claim) => claim.id === claimId);
    if (!owned) {
      throw data(null, { status: 404 });
    }
    try {
      if (claimIntent === "acceptWarrantyClaim") {
        await commands.acceptWarrantyClaim(claimId);
      } else if (claimIntent === "refuseWarrantyClaim") {
        await commands.refuseWarrantyClaim(claimId);
      } else {
        // 提交返修（#2925）：解析放在归属检查之后——形状没过就 404 的
        // 用例不用带照片。失败 400 只带字段错误码，不回显提交值（照片
        // 与说明都可能含隐私内容）。input 从本票起每次都带（#2926 再把
        // commands 的 input 改成必填）。
        const parsed = await parseRepairForm(fd, lang);
        if (!parsed.ok) {
          return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
        }
        await commands.submitWarrantyRepair(claimId, {
          ...(parsed.note === undefined ? {} : { note: parsed.note }),
          photos: parsed.photos,
        });
      }
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 映射按 error.name 判断、不用 instanceof（测试的 resetModules 后
      // class 不是同一个，写法同 requester.jobs.$jobId.tsx）。Claim 不存在
      // 或不是本人的（WarrantyClaimAccessError）→ 404：归属门之外的
      // 第二道防线；状态不对（回应时已经不是 open、提交返修时已经不是
      // accepted：重复提交、页面过期）→ 409。409 不用 conflict 键：组件
      // 见到它会另显示整单级的通用冲突文案；带上的 intent 用来选文案。
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "WarrantyClaimAccessError") {
        throw data(null, { status: 404 });
      }
      if (errorName === "WarrantyClaimStateError") {
        return data(
          { warrantyClaimConflict: true, intent: claimIntent },
          { status: 409 },
        );
      }
      throw error;
    }
  }

  // 既不是 checkIn、evidence、proposeVariation、withdraw、abandon、
  // raiseDispute、rate、回应 Warranty Claim、提交返修的 intent：只可能是
  // 手工构造的请求体。
  return data({ intentError: true }, { status: 400 });
}

// 网络中断留在原页（#3133，R6 CHK-014；#3217 补漏）：断网点签到约 14 秒
// 后整页跳 root 的 500 错误页、已选照片丢失。clientAction 把中断转成
// { networkError: true, intent, claimId } 结果（shouldRevalidate 配合返回
// false），对应表单的提交按钮上方显示网络提示，照片控件不重挂载、已选
// 文件保留，再点提交即可重试（服务端没有重复签到，重发不会产生第二份）。
// 对所有 intent 生效。intent / claimId 在调 serverAction 之前从 request
// 的克隆里读出：一是提示要按表单区分（完工凭证失败不能点亮签到卡），
// 二是 serverAction 因断网抛 TypeError 后就只剩一个读不出结果的请求了。
// 读不出来（手工构造的请求体等）时字段是 undefined，各表单的提示都对
// 不上、全部不显示。服务端返回的 403 / 校验错误 / 409 / redirect 原样
// 抛出或返回，行为不变（写法同 worker.identity.tsx，#3082）。
export async function clientAction({
  request,
  serverAction,
}: Route.ClientActionArgs) {
  const { intent, claimId } = await intentFieldsOf(request);
  const result = await withNetworkError(serverAction);
  return isNetworkErrorResult(result)
    ? { networkError: true as const, intent, claimId }
    : result;
}

/** 从提交的表单里读 intent / claimId（只给断网提示按表单区分用）。body
 *  解析不了（重复读、手工构造的请求）就当没有：提示对不上 intent 不显
 *  示，和旧行为（不区分）一样安全。值只做相等比较、不回显不落日志。 */
async function intentFieldsOf(request: Request): Promise<{
  intent: string | undefined;
  claimId: string | undefined;
}> {
  try {
    const form = await request.clone().formData();
    return {
      intent: formFieldOf(form, "intent"),
      claimId: formFieldOf(form, "claimId"),
    };
  } catch {
    return { intent: undefined, claimId: undefined };
  }
}

function formFieldOf(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === "string" && value !== "" ? value : undefined;
}

// action 返回 409 时 React Router 默认不重跑 loader：状态已推进（比如
// 手机上重复提交）页面还停在旧状态。409 时强制重读（写法同
// worker.jobs.$jobId.tsx）；400 不重读——表单留在原地显示字段错误。
export function shouldRevalidate({
  actionResult,
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  // 网络中断（#3133）：中断结果按 200 处理、框架默认会重跑 loader，中断
  // 还在时 loader 的 .data GET 也失败，整页照样跳 500。返回 false 留在
  // 原页面，已选照片保留。
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

const LOCATION_FIELDS = [
  "location.lat",
  "location.lng",
  "location.accuracyM",
  "location.capturedAt",
] as const;

/** 把四个隐藏定位字段清成空串（解析模块视同未提供）。 */
function clearLocationFields(form: HTMLFormElement) {
  for (const name of LOCATION_FIELDS) {
    const field = form.elements.namedItem(name);
    if (field instanceof HTMLInputElement) {
      field.value = "";
    }
  }
}

/**
 * 按当前选中的非空文件重建 photoCapturedAt 隐藏字段（#555）：值取
 * File.lastModified（客户端可伪造，只用于 Core 的拍摄时间窗核对 #409，
 * 不回显不落日志）。每次提交先删旧再生成：400 打回后重交时文件数可能
 * 变了，个数对不上服务端会整组忽略。字段个数跟着文件数走，所以动态
 * 生成、不放进 JSX（定位字段是固定四个，才可以写死）。
 */
function writeCapturedAtFields(form: HTMLFormElement) {
  for (const field of form.querySelectorAll<HTMLInputElement>(
    'input[name="photoCapturedAt"]',
  )) {
    field.remove();
  }
  // 只取带 name 的 file input（#411）：可见拍照 input 不带 name，带 name
  // 的是提交用的隐藏 input；不带 [name] 时没有 name 的可见 input 排在
  // 前面会被读到，photoCapturedAt 的个数和 lastModified 都会错。
  const fileInput = form.querySelector<HTMLInputElement>(
    'input[type="file"][name]',
  );
  if (fileInput === null) {
    return;
  }
  for (const file of Array.from(fileInput.files ?? [])) {
    if (file.size === 0) {
      continue;
    }
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = "photoCapturedAt";
    field.value = String(file.lastModified);
    form.appendChild(field);
  }
}

/** 定位偏离弹框的两档正文（#3324）：送货单（isDelivery）的完工凭证
 *  对比点是送达地址，写明「送达地址」；签到与施工单的对比点是取货 /
 *  工单地址，沿用原文案。导出供测试锁选键——改回固定原文案时测试变红。 */
export function locationMismatchTemplates(
  lang: Lang,
  targetIsDropoff: boolean,
): { meters: string; km: string } {
  return targetIsDropoff
    ? {
        meters: t(lang, "worker.assignment.location.mismatch.bodyDropoff"),
        km: t(lang, "worker.assignment.location.mismatch.bodyDropoffKm"),
      }
    : {
        meters: t(lang, "worker.assignment.location.mismatch.body"),
        km: t(lang, "worker.assignment.location.mismatch.bodyKm"),
      };
}

/**
 * 提交前在浏览器采集定位（#320 验收 2）：只有 getCurrentPosition 成功
 * 回调里才把 location.* 写进隐藏字段再提交；拿不到（拒绝、失败、浏览器
 * 不支持、10 秒内拿不到——#1403 请求带 timeout 另有兜底定时器，权限框
 * 被忽略时按未提供定位提交）时不写、照常提交（#40 人工确认：视为
 * 「未提供定位」）。隐藏字段不预填默认值，每次采集前先清空（防 400
 * 重交带上次的旧坐标）。采集期间和提交请求进行中（React Router 的
 * navigation 不在 idle）都禁用提交按钮，防双击与重复提交。
 *
 * 采集完用 requestSubmit 重发：它同样会走本组件的 onSubmit——没有标记的
 * 话会再次 preventDefault、再次采集，死循环卡在「采集中」。resubmitRef
 * 只放行我们自己触发的这一次（用户下次提交重新采集，比如 400 改完重交）。
 * requestSubmit 会被浏览器表单校验拦下（比如采集期间必填项被清空），
 * 那次 onSubmit 不会跑、复位不会发生，所以调用返回后立刻复位——校验
 * 放行时 onSubmit 里已经复位过，这里再复位是幂等的；不复位的话标记
 * 停在 true，下一次提交会绕过采集、带着旧坐标或空坐标直接提交。
 */
function GeoLocatingForm({
  intent,
  submitLabel,
  locatingLabel,
  children,
  submitDisabled = false,
  lang,
  target = null,
  networkError = false,
  targetIsDropoff = false,
}: {
  intent: "checkIn" | "evidence";
  submitLabel: string;
  locatingLabel: string;
  children: React.ReactNode;
  /** 提交按钮的常驻禁用条件（#1619 签到未开放）；采集定位的临时禁用
   *  与它叠加。evidence 表单不用。 */
  submitDisabled?: boolean;
  /** 弹框文案的语言（#1903 的确认框在本组件里渲染）。 */
  lang: Lang;
  /** 提交前定位核对的对比点（#1903）：loader 在 Worker 看得到完整地址
   *  且 Job 存了精确坐标时下发，null 不核对。拿到定位且精确距离超过
   *  500 米（Location Mismatch，locationCheck 判定）时先弹确认框：
   *  确认后照常提交，取消不提交——只提示、不拦截（ADR 0017）。 */
  target?: { lat: number; lng: number } | null;
  /** 这次提交网络中断（#3217，clientAction 按 intent 判定）：提交按钮
   *  上方显示可重试提示。签到与完工凭证共用本组件。 */
  networkError?: boolean;
  /** 对比点是送达地址时（送货单的完工凭证，#3324）偏离弹框正文用
   *  bodyDropoff / bodyDropoffKm，写明「送达地址」；签到与工单的
   *  对比点是取货或工单地址，用原文案。 */
  targetIsDropoff?: boolean;
}) {
  const [locating, setLocating] = useState(false);
  // 确认框的偏离米数（取整后）：null = 不弹框。距离只在浏览器里算，
  // 只进弹框文案，不进日志。
  const [mismatchMeters, setMismatchMeters] = useState<number | null>(null);
  const navigation = useNavigation();
  const resubmitRef = useRef(false);
  // 确认框的确认与取消最后都走 onOpenChange(false)（ConfirmDialog 的
  // 确认按钮先 onConfirm 再 close）：置标记区分——确认路径不清定位
  // 字段（提交正在用），取消才清掉这次拿到的定位。
  const mismatchConfirmedRef = useRef(false);
  // 确认框的回调里也要拿表单元素（event.currentTarget 只在 handleSubmit
  // 的同步段有效），Form 的 ref 与它指向同一个元素。
  const formRef = useRef<HTMLFormElement>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    if (resubmitRef.current) {
      // 采集回调里 requestSubmit 触发的重发：放行给 React Router 提交。
      resubmitRef.current = false;
      return;
    }
    event.preventDefault();
    // currentTarget 在异步回调里会失效，先同步取住表单元素。
    const form = event.currentTarget;
    // 每次采集前清空上一次写入的定位：400 打回后重交时如果这次拿不到
    // 定位，不能把上次的旧坐标一起提交。
    clearLocationFields(form);
    // 拍摄时间同样每次提交按当前文件重建（文件选择在两次提交间可能变）。
    writeCapturedAtFields(form);
    setLocating(true);
    // 写 location.* 的逻辑必须放在 done 里（不能留在原生回调）：10 秒
    // 兜底到点后才到的 success 也会走 done，写到那里去就不会绕过 settled
    // 把晚到的坐标写进已经提交过的表单。done 由 requestLocation 保证只
    // 调一次，resubmitRef 只置一次 true、只 requestSubmit 一次。
    requestLocation(navigator.geolocation, (position) => {
      let fix: { lat: number; lng: number } | undefined;
      if (position !== undefined) {
        const { latitude, longitude, accuracy } = position.coords;
        if (
          typeof latitude === "number" &&
          typeof longitude === "number" &&
          typeof accuracy === "number"
        ) {
          const values: Record<string, string> = {
            "location.lat": String(latitude),
            "location.lng": String(longitude),
            "location.accuracyM": String(accuracy),
            // position.timestamp 是毫秒数，解析模块按纯数字串还原成 Date。
            "location.capturedAt": String(position.timestamp),
          };
          for (const [name, value] of Object.entries(values)) {
            const field = form.elements.namedItem(name);
            if (field instanceof HTMLInputElement) {
              field.value = value;
            }
          }
          fix = { lat: latitude, lng: longitude };
        }
      }
      // 定位核对（#1903）：有对比点且拿到定位才算，只有 suburb 估算、
      // 没定位都直接提交；偏离超过 500 米先弹确认框——locating 保持
      // true（按钮禁用防重复采集），确认后走下面的提交，取消时复位并
      // 清掉这次定位。
      if (fix !== undefined && target !== null) {
        const check = locationCheck(target, undefined, fix);
        if (check.kind === "exact" && check.mismatch) {
          setMismatchMeters(Math.round(check.meters));
          return;
        }
      }
      setLocating(false);
      resubmitRef.current = true;
      form.requestSubmit();
      // 校验拦下时 onSubmit 不跑，复位要放在调用之后（见组件注释）。
      resubmitRef.current = false;
    });
  };

  /** 确认后的提交（#1903）：定位字段已在采集回调里写好，走与采集回调
   *  相同的 resubmitRef 放行路径；校验拦下时复位逻辑同上。 */
  const submitAfterConfirm = () => {
    setMismatchMeters(null);
    setLocating(false);
    const form = formRef.current;
    if (form === null) return;
    resubmitRef.current = true;
    form.requestSubmit();
    resubmitRef.current = false;
  };

  /** 取消（按钮 / Esc / 关闭都走 onOpenChange(false)）：不提交，复位
   *  采集中状态并清掉这次拿到的定位——下次提交重新采集。 */
  const closeMismatchDialog = () => {
    setMismatchMeters(null);
    setLocating(false);
    const form = formRef.current;
    if (form !== null) clearLocationFields(form);
  };

  return (
    <>
      <Form
        ref={formRef}
        method="post"
        encType="multipart/form-data"
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
      >
        <input type="hidden" name="intent" value={intent} />
        {/* 隐藏定位字段：成功回调里才写值，默认空串视同未提供。 */}
        <input type="hidden" name="location.lat" />
        <input type="hidden" name="location.lng" />
        <input type="hidden" name="location.accuracyM" />
        <input type="hidden" name="location.capturedAt" />
        {children}
        {/* 网络中断（#3217）：提交失败时留在本表单（不跳错误页），再点
            提交即可重试。插在 children 末尾、按钮上方：往前插会让照片
            控件换位重挂载、已选照片丢失（#3133 签到卡同款写法）。 */}
        {networkError && (
          <p
            role="alert"
            data-testid={
              intent === "checkIn"
                ? "check-in-network-error"
                : "evidence-network-error"
            }
            className="text-[13px] text-destructive"
          >
            {t(lang, "common.error.network")}
          </p>
        )}
        <Button
          type="submit"
          disabled={locating || submitDisabled || navigation.state !== "idle"}
        >
          {locating ? locatingLabel : submitLabel}
        </Button>
      </Form>
      {/* 偏离确认框（#1903）放在 Form 外面：ConfirmDialog 的按钮不带
          type，放进表单会被当成提交按钮触发新一次采集。 */}
      <ConfirmDialog
        open={mismatchMeters !== null}
        onOpenChange={(open) => {
          if (open) return;
          if (mismatchConfirmedRef.current) {
            // 确认后的关框：提交已在 onConfirm 里发起，只收掉弹框状态。
            mismatchConfirmedRef.current = false;
            setMismatchMeters(null);
            return;
          }
          closeMismatchDialog();
        }}
        title={t(lang, "worker.assignment.location.mismatch.title")}
        confirmLabel={t(lang, "worker.assignment.location.mismatch.confirm")}
        cancelLabel={t(lang, "worker.assignment.location.mismatch.cancel")}
        onConfirm={() => {
          mismatchConfirmedRef.current = true;
          submitAfterConfirm();
        }}
      >
        <p>
          {formatExactDistance(
            mismatchMeters ?? 0,
            locationMismatchTemplates(lang, targetIsDropoff),
          )}
        </p>
      </ConfirmDialog>
    </>
  );
}

/** 返修区块（#1569，#1486 拆 2/3）：这个 Assignment 的全部 Warranty
 *  Claim（含已结束的），每条显示状态、发起时间和说明（用户内容，按阅读者
 *  语言带译文）；open 的那张给「接受返修」「拒绝」两个按钮，accepted（返修
 *  中）的那张给「提交返修」（#1582，#1487 拆 1/2：原 Worker 返修不动钱，
 *  ADR 0004）。撞上状态变化（409）的专用文案按 intent 选，显示在区块里，
 *  不走整单级的通用冲突提示。网络中断（#3217）的提示按 intent + claimId
 *  命中后显示在对应操作按钮上方。 */
function WarrantyClaimsCard({
  lang,
  claims,
  conflictIntent,
  fieldErrors,
  busy,
  networkErrorFor,
}: {
  lang: Lang;
  claims: WarrantyClaimView[];
  /** 撞上 409 的那个 intent；没有冲突时 undefined。 */
  conflictIntent: WarrantyClaimIntent | undefined;
  /** action 400 带回的字段错误（#2925）：只按 repairPhoto / repairNote
   *  两个键取值（in 收窄，写法同页面其他字段错误）。 */
  fieldErrors: RouteFieldErrors | undefined;
  busy: boolean;
  /** 网络中断判定（#3217）：页面的 networkErrorFor 原样传入；undefined
   *  不判定（loader story / 单测直渲染时省一个必填 prop）。 */
  networkErrorFor?: (intent: WarrantyClaimIntent, claimId: string) => boolean;
}) {
  // 提交返修表单的字段错误文案：错误码是固定集合，字典 key 直接拼
  //（同页面其他表单的写法）。
  const repairPhotoError =
    fieldErrors !== undefined &&
    "repairPhoto" in fieldErrors &&
    fieldErrors.repairPhoto !== undefined
      ? t(
          lang,
          `worker.assignment.warranty.repair.error.photo.${fieldErrors.repairPhoto}`,
        )
      : undefined;
  const repairNoteError =
    fieldErrors !== undefined &&
    "repairNote" in fieldErrors &&
    fieldErrors.repairNote !== undefined
      ? t(
          lang,
          `worker.assignment.warranty.repair.error.note.${fieldErrors.repairNote}`,
        )
      : undefined;
  // 网络中断提示（#3217）：这个 Claim 的这个操作命中中断时返回提示元素
  //（最多一条，三个 intent 的 testid 不同）。提示必须在照片控件之后、
  // 按钮之前渲染，往前插会让照片控件换位重挂载、已选照片丢失。
  const networkAlert = (intent: WarrantyClaimIntent, claimId: string) => {
    if (networkErrorFor === undefined || !networkErrorFor(intent, claimId)) {
      return null;
    }
    let testId = "warranty-repair-network-error";
    if (intent === "acceptWarrantyClaim") {
      testId = "warranty-claim-accept-network-error";
    } else if (intent === "refuseWarrantyClaim") {
      testId = "warranty-claim-refuse-network-error";
    }
    return (
      <p
        role="alert"
        data-testid={testId}
        className="text-[13px] text-destructive"
      >
        {t(lang, "common.error.network")}
      </p>
    );
  };
  return (
    <Card>
      <h3 className="text-base font-semibold">
        {t(lang, "worker.assignment.warranty.title")}
      </h3>
      <ul className="mt-3 flex flex-col gap-4">
        {claims.map((claim) => (
          <li
            key={claim.id}
            className="flex flex-col gap-2 border-t border-border pt-4 first:border-t-0 first:pt-0"
          >
            <div className="flex flex-col gap-0.5 text-sm">
              <span className="text-muted-foreground">
                {t(lang, "worker.assignment.warranty.statusLabel")}
              </span>
              <span className="font-medium text-foreground">
                {warrantyClaimStatusText(lang, claim.status)}
              </span>
            </div>
            <p className="text-sm text-foreground">
              {t(lang, "worker.assignment.warranty.raisedAtPrefix")}
              <span className="tabular-nums">{claim.raisedAt}</span>
            </p>
            <div>
              <h4 className="text-sm font-medium">
                {t(lang, "worker.assignment.warranty.descriptionLabel")}
              </h4>
              <div className="mt-1 text-sm text-foreground">
                <TranslatedText
                  lang={lang}
                  original={claim.description.text}
                  translated={claim.translated}
                />
              </div>
            </div>
            {/* 只有 open 的 Claim 能回应：接受 / 拒绝之后（以及已结束的
                Claim）按钮消失。两个表单只差 intent，各带隐藏的 claimId。
                网络中断（#3217）的提示显示在按钮行上方（最多一条：中断
                结果里只有一个 intent）。 */}
            {claim.status === "open" && (
              <>
                {networkAlert("acceptWarrantyClaim", claim.id)}
                {networkAlert("refuseWarrantyClaim", claim.id)}
                <div className="flex flex-wrap gap-2">
                  <Form method="post">
                    <input
                      type="hidden"
                      name="intent"
                      value="acceptWarrantyClaim"
                    />
                    <input type="hidden" name="claimId" value={claim.id} />
                    <Button type="submit" disabled={busy}>
                      {t(lang, "worker.assignment.warranty.accept")}
                    </Button>
                  </Form>
                  <Form method="post">
                    <input
                      type="hidden"
                      name="intent"
                      value="refuseWarrantyClaim"
                    />
                    <input type="hidden" name="claimId" value={claim.id} />
                    <Button type="submit" variant="secondary" disabled={busy}>
                      {t(lang, "worker.assignment.warranty.refuse")}
                    </Button>
                  </Form>
                </div>
              </>
            )}
            {/* 提交返修（#2925）：accepted（返修中）的那张带照片（必填，
                1–MAX_REPAIR_PHOTOS 张）加说明（选填）的表单，不再是单独
                的按钮。encType 让文件以 multipart 提交；不套
                GeoLocatingForm——返修不采集定位。提交之后和已结束的
                Claim 都没有这个表单。 */}
            {claim.status === "accepted" && (
              <Form
                method="post"
                encType="multipart/form-data"
                className="mt-1 flex flex-col gap-3"
              >
                <input
                  type="hidden"
                  name="intent"
                  value="submitWarrantyRepair"
                />
                <input type="hidden" name="claimId" value={claim.id} />
                <Field
                  label={t(
                    lang,
                    "worker.assignment.warranty.repair.photoLabel",
                  )}
                  error={repairPhotoError}
                >
                  {(control) => (
                    <CameraPhotoInput
                      name="repairPhotos"
                      lang={lang}
                      required
                      maxCount={MAX_REPAIR_PHOTOS}
                      {...control}
                    />
                  )}
                </Field>
                <Field
                  label={t(
                    lang,
                    "worker.assignment.warranty.repair.noteLabel",
                  )}
                  help={t(lang, "worker.assignment.warranty.repair.noteHint")}
                  error={repairNoteError}
                >
                  {(control) => (
                    <Textarea
                      name="repairNote"
                      maxLength={MAX_CLAIM_DESCRIPTION_LENGTH}
                      {...control}
                    />
                  )}
                </Field>
                {/* 网络中断（#3217）：插在照片与说明控件之后、按钮之前。 */}
                {networkAlert("submitWarrantyRepair", claim.id)}
                <div>
                  <Button type="submit" disabled={busy}>
                    {t(lang, "worker.assignment.warranty.submitRepair")}
                  </Button>
                </div>
              </Form>
            )}
            {/* 提交后的凭证（#2925）：缩略图与说明。照片 src 是 loader
                下发的 `/photos/<ref>`（#2924 的返修分支：原 Worker 一直
                能看自己提交的）；水印不渲染「未提供定位」（#40 决定
                2-A，写法同打回照片）；说明按阅读者语言显示译文，没有
                译文时只有原文。 */}
            {claim.status === "repairSubmitted" &&
              (claim.repairPhotos.length > 0 ||
                claim.repairNote !== undefined) && (
                <div className="mt-1 flex flex-col gap-2">
                  {claim.repairPhotos.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <h4 className="text-sm font-medium">
                        {t(
                          lang,
                          "worker.assignment.warranty.repair.photoTitle",
                        )}
                      </h4>
                      {claim.repairPhotos.map((photo) => (
                        <PhotoWatermark
                          key={photo.src}
                          src={photo.src}
                          alt={t(
                            lang,
                            "worker.assignment.warranty.repair.photoAlt",
                          )}
                          location={undefined}
                          lang={lang}
                          showNoLocation={false}
                        />
                      ))}
                    </div>
                  )}
                  {claim.repairNote !== undefined && (
                    <div>
                      <h4 className="text-sm font-medium">
                        {t(lang, "worker.assignment.warranty.repair.noteTitle")}
                      </h4>
                      <div className="mt-1 text-sm text-foreground">
                        <TranslatedText
                          lang={lang}
                          original={claim.repairNote.text}
                          translated={claim.translatedRepairNote}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
          </li>
        ))}
      </ul>
      {conflictIntent !== undefined && (
        <p className="mt-3 text-sm text-destructive">
          {t(
            lang,
            conflictIntent === "submitWarrantyRepair"
              ? "worker.assignment.warranty.submitConflict"
              : "worker.assignment.warranty.conflict",
          )}
        </p>
      )}
    </Card>
  );
}

/** 免责退出区块（#403 拆 2/2）：被拒卡片与到期未付款卡片（#3763）共用。
 *  显隐由调用方决定——expiredUnpaid 卡上只在 rejectedVariation 为 true
 *  时渲染（与 action 的 409 判定同口径，sandcastle:decided），Core 放开
 *  （#3762）后自动出现。网络中断（#3217）：确认框提交走 useSubmit，失败
 *  后框已关，提示显示在触发按钮上方，重开确认框再确认即可重试；提示在
 *  确认框外面，只进卡片、不进弹窗。按钮不在 <Form> 里，确认时经
 *  onConfirm 用 useSubmit 提交 intent=withdraw 到本路由（action "."），
 *  写法同放弃这单的 onConfirm。 */
function WithdrawPenaltyFreeBlock({
  lang,
  networkError,
  busy,
  withdrawOpen,
  onWithdrawOpenChange,
  onConfirm,
  callOutLine,
}: {
  lang: Lang;
  /** 该 intent 的提交撞上网络中断（页面的 networkErrorFor 算好传入）。 */
  networkError: boolean;
  busy: boolean;
  withdrawOpen: boolean;
  onWithdrawOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  /** Call-out Fee 说明行（fee 为 0 时 loader 下发 null，这里显示
      「不支付」那句），按钮旁与确认框正文共用同一句。 */
  callOutLine: ReactNode;
}) {
  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      {networkError && (
        <p
          role="alert"
          data-testid="withdraw-network-error"
          className="text-[13px] text-destructive"
        >
          {t(lang, "common.error.network")}
        </p>
      )}
      <Button disabled={busy} onClick={() => onWithdrawOpenChange(true)}>
        {t(lang, "worker.assignment.variation.withdraw.submit")}
      </Button>
      <p className="text-[13px] text-muted-foreground">{callOutLine}</p>
      <ConfirmDialog
        open={withdrawOpen}
        onOpenChange={onWithdrawOpenChange}
        title={t(lang, "worker.assignment.variation.withdraw.confirmTitle")}
        confirmLabel={t(lang, "worker.assignment.variation.withdraw.confirm")}
        cancelLabel={t(lang, "worker.assignment.variation.withdraw.cancel")}
        onConfirm={onConfirm}
      >
        <p>{t(lang, "worker.assignment.variation.withdraw.confirmBody")}</p>
        <p>{callOutLine}</p>
      </ConfirmDialog>
    </div>
  );
}

export default function WorkerAssignmentPage() {
  const { lang, title, translatedTitle, status, timeline, timeWindowText, warrantyEndDate, minPhotos, myRating, canRate, canRaiseDispute, disputeView, disputeStatement, warrantyClaims, beforePhotos, evidence, lastRejection, pendingVariation, rejectedVariation, expiredUnpaidVariation, approvedVariation, withdrawCallOutFee, abandonSeverity, address, isDelivery, pickupReference, dropoff, pickupMapUrl, dropoffMapUrl, cargoSize, cargoWeightKg, pickedUpAt, assignmentId, canCheckIn, checkInOpensAtText, lateCheckInDeadlineText, noShowAtText, noShowDeduction, noShowAppeal, appealWindowClosed, noShowOverturned, checkInTarget, evidenceTarget, chatHistoryOnly, cancelledByRequester, withdrewPenaltyFree, cancelledCallOutFee, earned, reopened } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof clientAction>();
  // 网络中断（#3133、#3217）：按 intent（返修的三个操作再按 claimId）判
  // 定是哪个表单的中断，提示只显示在那个表单的提交按钮上方——完工凭证
  // 失败不能点亮签到卡，工人才能看清没交上的是哪一份。intent 对不上或
  // 没读出来（intentFieldsOf 的退化值）时全部判否，各表单都不提示。
  // actionData 的 400 / 409 业务分支不带 networkError 键，对它们都判否，
  // 行为不变。
  const networkErrorFor = (intent: string, claimId?: string): boolean => {
    if (actionData === undefined || !isNetworkErrorResult(actionData)) {
      return false;
    }
    if (!("intent" in actionData) || actionData.intent !== intent) {
      return false;
    }
    if (claimId === undefined) return true;
    return "claimId" in actionData && actionData.claimId === claimId;
  };
  const submit = useSubmit();
  const navigation = useNavigation();
  const [abandonOpen, setAbandonOpen] = useState(false);
  // 免责退出的确认框（VAR-006，#3758）：开合状态同 abandonOpen。
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  // 提交期间禁用按钮（防双击重复 POST），写法同 requester 详情的取消。
  const busy = navigation.state !== "idle";
  // 上门费说明：被拒卡片与确认框正文共用同一句（fee 为 0 时 loader
  // 下发 null → 显示「不支付」那句）。
  const withdrawCallOutLine =
    withdrawCallOutFee === null ? (
      t(lang, "worker.assignment.variation.withdraw.noCallOutFee")
    ) : (
      <>
        {t(lang, "worker.assignment.variation.withdraw.callOutFee")}
        <span className="ml-2 text-foreground tabular-nums">
          {withdrawCallOutFee}
        </span>
      </>
    );
  // 回应 / 提交返修撞上状态变化（409，#1569、#1582）：专用文案显示在
  // 返修区块里（按 intent 选），不走下面 "conflict" 的整单级提示（否则两段
  // 重复出现）。
  const warrantyClaimConflictIntent =
    actionData !== undefined && "warrantyClaimConflict" in actionData
      ? actionData.intent
      : undefined;
  // 地址行（#577）：拼接写法同 worker.jobs.$jobId 的 location；空串表示
  // 四个字段都没有，地址卡片整块不渲染。
  const addressLine = addressLineOf([
    address.street,
    address.suburb,
    address.city,
    address.postcode,
  ]);
  // 送达地址行（#690）：对送货类单，地址卡片是取货地址，送达地址单独
  // 一块；restricted 字段 Acceptance 之后由 loader 置 null，空串时该行
  // 不渲染（与取货地址卡片的写法一致）。
  const dropoffLine = addressLineOf([
    dropoff.street,
    dropoff.suburb,
    dropoff.city,
    dropoff.postcode,
  ]);
  // action 的 fieldErrors 是 evidence / variation 两套表单错误的联合（键
  // 不重叠：photo/note/location vs variationAmount/variationNote）：逐键用
  // in 判存在再取值（键存在性检查，联合类型收窄），运行时语义同直接访问。
  const fieldErrors =
    actionData !== undefined && "fieldErrors" in actionData
      ? actionData.fieldErrors
      : undefined;
  // 过早签到被拒（#1619）：action 400 带回的可签到时间文本。页面与 Core
  // 的时钟有毫秒级不一致（页面 new Date()、Core 注入时钟），页面刚放行时
  // Core 仍可能拒——400 也显示同样的提示，文本取 actionData 的（这一刻
  // Core 认为 opensAt 还没到，比 loader 的更准）。
  const checkInTooEarlyOpensAtText =
    actionData !== undefined && "checkInOpensAtText" in actionData
      ? actionData.checkInOpensAtText
      : null;
  // 签到未开放的提示（#1619）：普通单与送货单（取货）各一段文案，{time}
  // 由这里替换（t 不支持插值，写法同 worker.jobs.$jobId 的 opensInMinutes）。
  const checkInOpensAtHint = t(
    lang,
    isDelivery
      ? "worker.assignment.pickUp.opensAt"
      : "worker.assignment.checkIn.opensAt",
  )
    .split("{time}")
    .join(checkInTooEarlyOpensAtText ?? checkInOpensAtText);
  const showCheckInHint = !canCheckIn || checkInTooEarlyOpensAtText !== null;

  // 迟到提示（#2816 X10）：{time} 是 loader 下发的截止时刻串，用
  // fillTemplate 插值（同 Requester 页 reopenEndTooLateText）。迟到时签到
  // 已开放（canCheckIn true），与未开放提示互斥，不会同时出现。
  // 重新放出的单（#3063）：新工人并不迟到，文案换成只报截止时刻的
  // deadlineHint；截止串同源，仍由 fillTemplate 替换 {time}。
  const lateCheckInHintKey = reopened
    ? "worker.assignment.checkIn.deadlineHint"
    : "worker.assignment.checkIn.lateHint";
  const lateCheckInHint =
    lateCheckInDeadlineText === null
      ? null
      : fillTemplate(t(lang, lateCheckInHintKey), {
          time: lateCheckInDeadlineText,
        });

  // 字段错误文案：错误码是固定集合，字典 key 直接拼（同发布页的写法）。
  // tooFew 的文案带本类别最少张数（#2419）：{n} 在这里按 loader 下发的
  // minPhotos 替换（t 不支持插值，写法同 checkInOpensAtHint）——取值来
  // 自 Category 快照，不是提交值。UI 上只有完工表单真能收到 tooFew
  // （签到表单 0 张被浏览器 required 挡下，Core 只在伪造请求时才拒）。
  const photoFieldError =
    fieldErrors !== undefined &&
    "photo" in fieldErrors &&
    fieldErrors.photo !== undefined
      ? fieldErrors.photo
      : undefined;
  let photoError: string | undefined;
  if (photoFieldError === undefined) {
    photoError = undefined;
  } else {
    const text = t(lang, `worker.assignment.error.photo.${photoFieldError}`);
    photoError =
      photoFieldError === "tooFew"
        ? text.split("{n}").join(String(minPhotos))
        : text;
  }
  // 完工凭据区的最少张数提示（#2419）：N 与服务端校验同源（loader 下发
  // 的 minPhotos），提交前就告诉 Worker 要拍几张。
  const evidenceMinPhotosHint = t(lang, "worker.assignment.evidence.minPhotos")
    .split("{n}")
    .join(String(minPhotos));
  const noteError =
    fieldErrors !== undefined &&
    "note" in fieldErrors &&
    fieldErrors.note !== undefined
      ? t(lang, `worker.assignment.error.note.${fieldErrors.note}`)
      : undefined;
  const locationHint = t(lang, "worker.assignment.location.hint");
  const locatingLabel = t(lang, "worker.assignment.location.locating");
  const locationError =
    fieldErrors !== undefined &&
    "location" in fieldErrors &&
    fieldErrors.location !== undefined
      ? t(lang, "worker.assignment.error.location.invalid")
      : undefined;
  // Variation 表单（#399）的字段错误：金额三个价格码 + 说明三个文本码。
  const variationAmountError =
    fieldErrors !== undefined &&
    "variationAmount" in fieldErrors &&
    fieldErrors.variationAmount !== undefined
      ? t(
          lang,
          `worker.assignment.variation.error.amount.${fieldErrors.variationAmount}`,
        )
      : undefined;
  const variationNoteError =
    fieldErrors !== undefined &&
    "variationNote" in fieldErrors &&
    fieldErrors.variationNote !== undefined
      ? t(
          lang,
          `worker.assignment.variation.error.note.${fieldErrors.variationNote}`,
        )
      : undefined;
  // 评分表单（#589）的字段错误：分数只有 invalid 一个错误码。
  const scoreError =
    fieldErrors !== undefined &&
    "score" in fieldErrors &&
    fieldErrors.score !== undefined
      ? t(lang, `worker.assignment.rating.error.${fieldErrors.score}`)
      : undefined;
  // Dispute 表单（#1213）的字段错误：键 disputeStatement / disputePhoto，
  // 与同页其他表单的键（photo / note / location / variationAmount /
  // variationNote / score）不重叠，in 收窄写法同上。
  const disputeStatementError =
    fieldErrors !== undefined &&
    "disputeStatement" in fieldErrors &&
    fieldErrors.disputeStatement !== undefined
      ? t(
          lang,
          `worker.assignment.dispute.raise.error.statement.${fieldErrors.disputeStatement}`,
        )
      : undefined;
  const disputePhotoError =
    fieldErrors !== undefined &&
    "disputePhoto" in fieldErrors &&
    fieldErrors.disputePhoto !== undefined
      ? t(
          lang,
          `worker.assignment.dispute.raise.error.photo.${fieldErrors.disputePhoto}`,
        )
      : undefined;
  // No-show 申诉表单（#2622）的字段错误：键 noShowAppealStatement，与同页
  // 其他表单的键不重叠，in 收窄写法同上。
  const noShowAppealStatementError =
    fieldErrors !== undefined &&
    "noShowAppealStatement" in fieldErrors &&
    fieldErrors.noShowAppealStatement !== undefined
      ? t(
          lang,
          `worker.assignment.noShow.appeal.error.statement.${fieldErrors.noShowAppealStatement}`,
        )
      : undefined;
  // 裁决状态卡（#1214）的标题与已确认结果文案：不用嵌套三元，先算好
  //（写法同 requester 详情的 resolvedText）。拆分金额 loader 已格式化成
  // 串，这里只拼前后缀。
  let disputeHeading: string | undefined = undefined;
  let resolvedText: string | undefined = undefined;
  if (disputeView !== null) {
    if (disputeView.kind === "awaiting") {
      disputeHeading = t(
        lang,
        "worker.assignment.dispute.status.title.awaiting",
      );
    } else if (disputeView.kind === "rework") {
      disputeHeading = t(lang, "worker.assignment.dispute.status.title.rework");
    } else {
      disputeHeading = t(
        lang,
        "worker.assignment.dispute.status.title.resolved",
      );
      if (disputeView.verdict === "payWorker") {
        resolvedText = t(
          lang,
          "worker.assignment.dispute.status.resolved.payWorker",
        );
      } else if (disputeView.verdict === "refundRequester") {
        resolvedText = t(
          lang,
          "worker.assignment.dispute.status.resolved.refundRequester",
        );
      } else {
        resolvedText =
          t(lang, "worker.assignment.dispute.status.resolved.splitPrefix") +
          disputeView.workerAmount +
          t(lang, "worker.assignment.dispute.status.resolved.splitSuffix");
      }
    }
  }

  // 标题旁徽章（#2165，#956 拆）：资金裁决经财务确认结案后 Assignment 仍
  // 停在 disputed（#22 决定 2A），徽章按共用口径换成 disputeResolved。
  const badgeStatus = disputeBadgeStatus(
    status,
    disputeView?.kind === "resolved",
  );
  // 被判 No-show 的单（#2663）：status 仍是 withdrawn，徽章文案与「我的
  // 任务」列表一致换成 No-show（#2551），优先于上面的 Dispute 口径。
  // 误判申诉成立（#2729）后换成撤销文案；色调与图标也换成 disputeResolved
  //（neutral + CheckCircle，#2769）——「已撤销」不是灰叉的口气，只借
  // 外观、文案不变，其余情况照旧 withdrawn。checkedIn 的取货文案仍按
  // 上面的原口径判断。
  const headerBadgeStatus =
    noShowAtText !== null && noShowOverturned ? "disputeResolved" : badgeStatus;
  let badgeLabel: string;
  if (noShowAtText !== null) {
    badgeLabel = t(
      lang,
      noShowOverturned
        ? "worker.assignments.noShowOverturned"
        : "worker.assignments.noShow",
    );
  } else if (cancelledByRequester) {
    // 被发单方取消（#3027）：灰叉的 Withdrawn 会读成工人自己退出，换成
    // 「发单方已取消」；外观（withdrawn 的色调与 XCircle 图标）不变，只
    // 换 label（headerBadgeStatus 不动）。列表页（worker.assignments.tsx）
    // 仍显示 Withdrawn，本票只改详情页。
    badgeLabel = t(lang, "worker.assignment.status.cancelledByRequester");
  } else if (withdrewPenaltyFree) {
    // 免责退出（#3130）：灰叉的 Withdrawn 读不出「Job 已取消」与
    // Call-out 已入账，换成「已免责退出 · 工单已取消」；徽章下的
    // Call-out 行与被发单方取消共用（cancelledCallOutFee 同源）。外观
    // （withdrawn 的色调与 XCircle 图标）不变，只换 label。
    badgeLabel = t(lang, "worker.assignment.status.withdrewPenaltyFree");
  } else if (isDelivery && badgeStatus === "checkedIn") {
    // 送货类的 Check-in 是取货（#1060）：徽章只显示当前状态，所以只有
    // checkedIn 这一档换文案，其余状态照旧。
    badgeLabel = t(lang, "common.status.pickedUp");
  } else {
    badgeLabel = t(lang, `common.status.${badgeStatus}`);
  }
  // 截止后签到被拒（#2663）：409 后 shouldRevalidate 会重跑 loader，但
  // 到期规则没跑过时单子仍是 grabbed，所以按 actionData 收起签到卡，只留
  // 下面的提示。
  const checkInPastDeadline =
    actionData !== undefined && "checkInPastNoShowDeadline" in actionData;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {/* 标题只放译文纯文本：TranslatedText 是块级元素进不了
                PageHeader 的 h1（#807）。 */}
            {translatedTitle ?? title}
            <StatusBadge status={headerBadgeStatus} label={badgeLabel} />
          </span>
        }
        description={
          /* 被发单方取消且实拿了 Call-out Fee（#3027）：徽章下另起一行
             说明金额已计入收入（金额是 loader 按账本实付 formatNzd 好的
             串，与收入页同源）；只 Grab 未签到被取消（null）时不渲染。
             放 PageHeader 的 description（标题列里、h1 正下方），不放在
             PageHeader 之后——否则手机上会被换行的两个按钮隔开、离徽章
             太远（浏览器验收 R5-05）。 */
          cancelledCallOutFee !== null
            ? fillTemplate(t(lang, "worker.assignment.cancelled.callOut"), {
                amount: cancelledCallOutFee,
              })
            : undefined
        }
        actions={
          /* PageHeader 的 actions 容器只收缩不换行：「查看聊天记录」比
             「聊天」长（#2685），393 宽的 iPhone 上两个按钮超出可用宽度，
             这里自己包一层 flex-wrap——放得下时仍并排、放不下时换行。 */
          <div className="flex flex-wrap items-center gap-2">
            {/* 聊天入口（#1528）：与返回按钮同为 secondary——本页的主操作
                （签到、提交凭证）在底部固定栏，这里不放 primary。No-show /
                Job 取消后文案换成「查看聊天记录」（#2685），链接不变。 */}
            <Button
              as="link"
              variant="secondary"
              to={`/assignments/${assignmentId}/chat`}
            >
              {t(lang, chatHistoryOnly ? "chat.viewHistory" : "chat.open")}
            </Button>
            <Button as="link" variant="secondary" to="/worker/assignments">
              {t(lang, "worker.assignment.backToAssignments")}
            </Button>
          </div>
        }
      />
      {/* 标题的原文（#807）：本页不显示 Job 描述，没有描述区的
          <details> 可收；有标题译文时在 PageHeader 下方单独放标记加
          展开区（代拍板，见 #807 的 decided 评论），结构与 TranslatedText
          一致（#929 补标记）。空串译文按无译文处理（同 TranslatedText）。 */}
      {translatedTitle ? (
        <div className="flex flex-col gap-1">
          <MachineTranslatedMark lang={lang} />
          <details>
            <summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground underline">
              {t(lang, "common.translation.showOriginal")}
            </summary>
            <p className="mt-1 whitespace-pre-line text-sm">{title}</p>
          </details>
        </div>
      ) : null}
      {/* 实得金额与构成（#3735 WRK-065）：已结算单在徽章下方显示工人
          实得金额卡，合计与分项都是 loader 按账本算好的串（与 Earnings
          按单列表、运营资金流水同一口径）；未结算（锁定中）不下发、
          不渲染。组件不做金额算术，分项标签复用收入页的六个分项键。 */}
      {earned !== null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.earned.title")}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.earned.total")}
            <span className="ml-2 text-foreground text-lg font-semibold tabular-nums">
              {earned.total}
            </span>
          </p>
          {earned.breakdown.map((item) => (
            <div
              key={item.key}
              data-testid={`earned-breakdown-${item.key}`}
              className="mt-1 text-sm text-muted-foreground"
            >
              <span className="whitespace-nowrap">
                {t(lang, `worker.earnings.list.breakdown.${item.key}`)}
              </span>{" "}
              <span className="whitespace-nowrap tabular-nums">
                {item.amount}
              </span>
            </div>
          ))}
        </Card>
      )}
      {/* 设计稿「Assignment 详情」：顶部 Timeline（PageHeader 之后、
          时间窗口 Card 之前）。 */}
      <Card>
        <Timeline items={timeline} />
      </Card>
      {/* No-show 状态卡（#2550）：时间线之后、时间窗口之前。只显示判定
          时间与扣分，不额外显示地址、电话、Pickup Reference（No-show 后
          联系信息已不可见，jobIfContactVisible）。{n} 在这里替换（t 不支持
          插值，写法同 checkInOpensAtHint）。申诉（#2622）按 loader 下发的
          noShowAppeal 分流：none 渲染申诉表单（只收说明、不收照片，#2619），
          pending 显示「申诉处理中」，已裁定的两者都不显示。提交后单子仍是
          withdrawn，表单随 loader 重跑换成「申诉处理中」。申诉期已过
          （#2671）时 none 不再渲染表单，换成「申诉期已过」说明行；期限
          判断与 Core 同一常量，loader 已算好。判定被撤销（#2677 验收）时
          扣分行换成撤销说明（loader 下发 noShowDeduction = null）；状态签
          与时间线的撤销标注在 #2729 落地（徽章换文案、时间线加「申诉
          成立」节点），撤销口气（标题与徽章色调 / 图标）在 #2769 落地。 */}
      {noShowAtText !== null && (
        <Card>
          {/* 标题（#2769）：误判申诉成立换「已撤销」口气；裁定维持、
              未申诉、申诉中仍用「已判定 No-show」。 */}
          <h3 className="text-base font-semibold">
            {t(
              lang,
              noShowOverturned
                ? "worker.assignment.noShow.titleOverturned"
                : "worker.assignment.noShow.title",
            )}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.noShow.markedAtLabel")}
            <span className="ml-2 text-foreground tabular-nums">
              {noShowAtText}
            </span>
          </p>
          {noShowDeduction !== null && (
            <p className="mt-1 text-sm font-medium text-destructive">
              {t(lang, "worker.assignment.noShow.deduction")
                .split("{n}")
                .join(String(noShowDeduction))}
            </p>
          )}
          {noShowOverturned && (
            <p className="mt-1 text-sm font-medium">
              {t(lang, "worker.assignment.noShow.overturned")}
            </p>
          )}
          {noShowAppeal === "none" && !appealWindowClosed && (
            <Form
              method="post"
              encType="multipart/form-data"
              className="mt-3 flex flex-col gap-3"
            >
              <input
                type="hidden"
                name="intent"
                value="raiseNoShowAppeal"
              />
              <Field
                label={t(
                  lang,
                  "worker.assignment.noShow.appeal.statementLabel",
                )}
                error={noShowAppealStatementError}
              >
                {(control) => (
                  <Textarea
                    name="noShowAppealStatement"
                    required
                    maxLength={MAX_CLAIM_DESCRIPTION_LENGTH}
                    {...control}
                  />
                )}
              </Field>
              {/* 网络中断（#3217）：提示显示在提交按钮上方，已填说明保留。 */}
              {networkErrorFor("raiseNoShowAppeal") && (
                <p
                  role="alert"
                  data-testid="no-show-appeal-network-error"
                  className="text-[13px] text-destructive"
                >
                  {t(lang, "common.error.network")}
                </p>
              )}
              <Button type="submit" disabled={busy}>
                {t(lang, "worker.assignment.noShow.appeal.button")}
              </Button>
            </Form>
          )}
          {noShowAppeal === "none" && appealWindowClosed && (
            <p className="mt-3 text-sm text-muted-foreground">
              {t(lang, "worker.assignment.noShow.appeal.windowClosed")}
            </p>
          )}
          {noShowAppeal === "pending" && (
            <p className="mt-3 text-sm font-medium">
              {t(lang, "worker.assignment.noShow.appeal.pending")}
            </p>
          )}
        </Card>
      )}
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
      </Card>
      {/* 地址（#577）：Acceptance 之前、Dispute 未结案时是完整地址，
          之后只剩 suburb 和 city；四个字段都没有时整块不渲染。送货类
          单这是取货地址（#12 决定 2：沿用现有四字段）。 */}
      {addressLine !== "" && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.address")}
            <span className="ml-2 text-foreground">{addressLine}</span>
            {/* 在地图中打开（#1522）：loader 只在有详细地址时下发链接，
                Acceptance 之后地址行还在但链接是 null，不渲染。送货单的
                取货地址写明「取货」（#3833）；非送货单只有一个地址，用
                默认文字。 */}
            {pickupMapUrl !== null && (
              <OpenInMapsLink
                href={pickupMapUrl}
                lang={lang}
                labelKey={
                  isDelivery
                    ? "worker.assignment.openPickupInMaps"
                    : undefined
                }
              />
            )}
          </p>
        </Card>
      )}
      {/* 送货信息（#690）：提货单号 + 送达地址，都是 restricted 字段，
          Acceptance 之后 loader 置 null、整块不渲染；非送货单本来就没有，
          也不渲染。 */}
      {(pickupReference !== null || dropoffLine !== "") && (
        <Card>
          {pickupReference !== null && (
            <p className="text-sm text-muted-foreground">
              {t(lang, "worker.assignment.pickupReference")}
              <span className="ml-2 text-foreground">{pickupReference}</span>
            </p>
          )}
          {dropoffLine !== "" && (
            <p className="mt-1 text-sm text-muted-foreground">
              {t(lang, "worker.assignment.dropoffAddress")}
              <span className="ml-2 text-foreground">{dropoffLine}</span>
              {/* 在地图中打开（#1522）：与取货地址的链接同写法。送达地址
                  只有送货单才有，文字写明「送达」（#3833）。 */}
              {dropoffMapUrl !== null && (
                <OpenInMapsLink
                  href={dropoffMapUrl}
                  lang={lang}
                  labelKey="worker.assignment.openDropoffInMaps"
                />
              )}
            </p>
          )}
        </Card>
      )}
      {/* 货物尺寸与重量（#690，键复用 #689 的 worker.jobDetail.*）：公开
          字段，Acceptance 之后仍可见；非送货单两个都是 null，不渲染。 */}
      {isDelivery && (cargoSize !== null || cargoWeightKg !== null) && (
        <Card>
          {cargoSize !== null && (
            <p className="text-sm text-muted-foreground">
              {t(lang, "worker.jobDetail.cargoSize")}
              <span className="ml-2 text-foreground">{cargoSize}</span>
            </p>
          )}
          {cargoWeightKg !== null && (
            <p className="mt-1 text-sm text-muted-foreground">
              {t(lang, "worker.jobDetail.cargoWeight")}
              <span className="ml-2 text-foreground tabular-nums">
                {cargoWeightKg} {t(lang, "worker.jobDetail.kgUnit")}
              </span>
            </p>
          )}
        </Card>
      )}
      {/* 质保到期日（#329）：Acceptance 之后才有；没有质保（快照 N = 0 /
          旧 Job 没有快照）时 loader 下发 null，整块不渲染。 */}
      {warrantyEndDate !== null && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.warrantyEndsAt")}
            <span className="ml-2 text-foreground tabular-nums">
              {warrantyEndDate}
            </span>
          </p>
        </Card>
      )}
      {/* 返修区块（#1569）：已验收且这个单有 Warranty Claim 时显示。409 的
          专用文案要显示在区块里，所以有冲突提示时也渲染。 */}
      {(warrantyClaims.length > 0 ||
        warrantyClaimConflictIntent !== undefined) && (
        <WarrantyClaimsCard
          lang={lang}
          claims={warrantyClaims}
          conflictIntent={warrantyClaimConflictIntent}
          fieldErrors={fieldErrors}
          busy={busy}
          networkErrorFor={networkErrorFor}
        />
      )}
      {/* 409 / 未知 intent：表单外的整单级提示。 */}
      {actionData !== undefined && "conflict" in actionData && (
        <p className="text-sm text-destructive">
          {t(lang, "worker.assignment.error.conflict")}
        </p>
      )}
      {/* 截止后签到被拒（#2550）：固定提示，代替通用冲突提示。 */}
      {checkInPastDeadline && (
        <Alert tone="destructive">
          {t(lang, "worker.assignment.noShow.checkInPastDeadline")}
        </Alert>
      )}
      {actionData !== undefined && "abandonSeverityChanged" in actionData && (
        <p className="text-sm text-destructive">
          {t(lang, "worker.assignment.abandon.severityChanged")}
        </p>
      )}
      {actionData !== undefined && "intentError" in actionData && (
        <p className="text-sm text-destructive">
          {t(lang, "worker.assignment.error.intent")}
        </p>
      )}
      {/* Check-in 照片（送货类是取货照片，#690）：标题 / alt 按类目切换，
          取货后另显示取货时间（loader 已按语言格式化）。 */}
      {beforePhotos.length > 0 && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(
              lang,
              isDelivery
                ? "worker.assignment.pickupPhoto.title"
                : "worker.assignment.beforePhoto.title",
            )}
          </h3>
          {pickedUpAt !== null && (
            <p className="mt-1 text-sm text-muted-foreground">
              {t(lang, "worker.assignment.pickedUpAt")}
              <span className="ml-2 text-foreground tabular-nums">
                {pickedUpAt}
              </span>
            </p>
          )}
          <div className="mt-2 flex flex-col gap-2">
            {beforePhotos.map((photo) => (
              <PhotoWatermark
                key={photo.src}
                src={photo.src}
                alt={t(
                  lang,
                  isDelivery
                    ? "worker.assignment.pickupPhoto.title"
                    : "worker.assignment.beforePhoto.title",
                )}
                location={toGeoFix(photo.location)}
                lang={lang}
                showNoLocation={false}
                capturedAt={
                  photo.capturedAt ? new Date(photo.capturedAt) : undefined
                }
                showCapturedAtWithoutLocation
              />
            ))}
          </div>
        </Card>
      )}
      {evidence !== null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.submittedEvidence.title")}
          </h3>
          <div className="mt-2 flex flex-col gap-2">
            {evidence.photos.map((photo) => (
              <PhotoWatermark
                key={photo.src}
                src={photo.src}
                alt={t(lang, "worker.assignment.submittedEvidence.title")}
                location={toGeoFix(evidence.location)}
                lang={lang}
                showNoLocation={false}
                capturedAt={
                  photo.capturedAt ? new Date(photo.capturedAt) : undefined
                }
                showCapturedAtWithoutLocation
              />
            ))}
          </div>
          {/* 完工说明的原文收进 <details>（#807），原文始终可查看（#5）。 */}
          <div className="mt-3 text-sm">
            <TranslatedText
              lang={lang}
              original={evidence.note}
              translated={evidence.translatedNote}
            />
          </div>
        </Card>
      )}
      {/* 最近一次打回（#1173）：Requester 打回后 Worker 在这里看到原因
          （原文 / 译文，TranslatedText）与打回照片；打回照片没有定位也
          没有拍摄时间（Rejection 不带 location / capturedAt），
          showNoLocation=false 且不传 showCapturedAtWithoutLocation，仍
          不渲染文字层（#1279）。 */}
      {lastRejection !== null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.lastRejection.title")}
          </h3>
          <div className="mt-3 text-sm">
            <TranslatedText
              lang={lang}
              original={lastRejection.reason}
              translated={lastRejection.translatedReason}
            />
          </div>
          <div className="mt-2 flex flex-col gap-2">
            {lastRejection.photos.map((photo) => (
              <PhotoWatermark
                key={photo.src}
                src={photo.src}
                alt={t(lang, "worker.assignment.lastRejection.photoAlt")}
                location={undefined}
                lang={lang}
                showNoLocation={false}
              />
            ))}
          </div>
        </Card>
      )}
      {/* 发起 Dispute（#1213）：只在 rejected 且从未进过 Dispute 时显示
          （loader 的 canRaiseDispute，与 action 的 409 判定同口径）；
          Rework 退回返工的单（disputedAt 保留）不渲染表单。独立表单、
          不与返工完工凭证共用：Dispute 不采集定位、照片可 0 张（不是
          完工证据的最少张数），所以不用 GeoLocatingForm /
          CameraPhotoInput，用普通多选文件控件。提交后状态进 disputed，
          本块随 loader 重跑消失。 */}
      {canRaiseDispute && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.dispute.raise.title")}
          </h3>
          <Form
            method="post"
            encType="multipart/form-data"
            className="mt-2 flex flex-col gap-3"
          >
            <input type="hidden" name="intent" value="raiseDispute" />
            <Field
              label={t(lang, "worker.assignment.dispute.raise.statementLabel")}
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
              label={t(lang, "worker.assignment.dispute.raise.photoLabel")}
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
            {/* 网络中断（#3217）：插在照片控件之后、按钮之前，已选照片
                与已填说明保留。 */}
            {networkErrorFor("raiseDispute") && (
              <p
                role="alert"
                data-testid="raise-dispute-network-error"
                className="text-[13px] text-destructive"
              >
                {t(lang, "common.error.network")}
              </p>
            )}
            <div>
              <Button type="submit" disabled={busy}>
                {t(lang, "worker.assignment.dispute.raise.submit")}
              </Button>
            </div>
          </Form>
        </Card>
      )}
      {/* 裁决状态卡（#1214）：Worker 视角的 Dispute 状态，与上面的发起卡
          天然互斥（发起卡要求 disputedAt 为空，本卡要求有 disputedAt）。
          loader 只下发算好的 disputeView（金额已格式化成串），不整条下发
          记录：raisedBy、photoRefs 与 Operator 的 id 都不出 loader。
          rework 时返工凭证表单（status === "rejected" 的 evidence 表单）
          照常显示，打回卡也不隐藏（Rework 不新增打回条目，#548）。
          卡内在结果文案之后显示 Worker 自己写的 Dispute 说明
          （#1330，#1315 决定 B）：awaiting / rework / resolved 都显示，
          loader 只在发起人是本人且有说明时下发（否则 null，不渲染）。
          TranslatedText 自带 whitespace-pre-line，换行保留；根节点是块级
          元素，外层用 div。 */}
      {disputeView !== null && (
        <Card>
          <h3 className="text-base font-semibold">{disputeHeading}</h3>
          <div className="mt-3 flex flex-col gap-3 text-sm text-foreground">
            {disputeView.kind === "resolved" && (
              <p>
                {resolvedText}
                <span className="block text-muted-foreground">
                  {t(lang, "worker.assignment.dispute.status.final")}
                </span>
              </p>
            )}
            {disputeStatement !== null && (
              <div className="flex flex-col gap-1">
                <p className="text-sm text-muted-foreground">
                  {t(lang, "worker.assignment.dispute.status.statementTitle")}
                </p>
                <TranslatedText
                  lang={lang}
                  original={disputeStatement.text}
                  translated={disputeStatement.translated}
                />
              </div>
            )}
          </div>
        </Card>
      )}
      {/* 到场签到（#320）；送货类单这是取货（#690，GLOSSARY「Check-in」）：
          区块标题、按钮与照片标签换成取货文案，action 仍是 intent=checkIn
          （不新增列，取货时间就是 checkedInAt）。 */}
      {status === "grabbed" && !checkInPastDeadline && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(
              lang,
              isDelivery
                ? "worker.assignment.pickUp.title"
                : "worker.assignment.checkIn.title",
            )}
          </h3>
          {/* 签到未开放（#1619）时的提示放在卡片顶部（#2425：原来只是按钮
              上方的一行小字，手机上容易看不到，用户以为拍照坏了）：Alert
              说明开放时间（title）与现在不能签到、拍照的原因（正文）。400
              打回时（canCheckIn 已 true）提示也显示，但拍照与按钮可用。 */}
          <div className="mt-2 flex flex-col gap-3">
            {/* 迟到提示（#2816 X10）：Time Window 开始后、No-show 截止前
                仍未签到时显示在卡片顶部。此刻签到已开放，与未开放提示
                （showCheckInHint）互斥；过截止后 loader 不再下发，页面
                由截止后签到的 409 收起整卡（#2663）。 */}
            {lateCheckInHint !== null && (
              <Alert tone="warning">{lateCheckInHint}</Alert>
            )}
            {showCheckInHint && (
              <Alert tone="warning" title={checkInOpensAtHint}>
                {t(
                  lang,
                  isDelivery
                    ? "worker.assignment.pickUp.notOpenReason"
                    : "worker.assignment.checkIn.notOpenReason",
                )}
              </Alert>
            )}
            <GeoLocatingForm
              intent="checkIn"
              submitLabel={t(
                lang,
                isDelivery
                  ? "worker.assignment.pickUp.submit"
                  : "worker.assignment.checkIn.submit",
              )}
              locatingLabel={locatingLabel}
              lang={lang}
              // 网络中断（#3133、#3217）：提示由 GeoLocatingForm 渲染在
              // 提交按钮上方，只在本卡出现。
              networkError={networkErrorFor("checkIn")}
              // 提交前定位核对（#1903）：施工单对比 Job 地址，送货单
              // 取货对比取货地址。
              target={checkInTarget}
              // 未到可签到时间（#1619）：按钮置灰；#2425 起照片也不让拍
              //（禁用条件用 canCheckIn，不是 showCheckInHint——400 打回时
              // 提示显示，但拍照与按钮都可用）。
              submitDisabled={!canCheckIn}
            >
              <Field
                label={t(
                  lang,
                  isDelivery
                    ? "worker.assignment.pickUp.photoLabel"
                    : "worker.assignment.checkIn.photoLabel",
                )}
                error={photoError}
                disabled={!canCheckIn}
              >
                {(control) => (
                  <CameraPhotoInput name="photo" lang={lang} required {...control} />
                )}
              </Field>
              {locationError !== undefined && (
                <p className="text-[13px] text-destructive">{locationError}</p>
              )}
              <p className="text-[13px] text-muted-foreground">{locationHint}</p>
            </GeoLocatingForm>
          </div>
        </Card>
      )}
      {/* 完工凭证表单（#320）：checkedIn 且没有待批准（未超时）的
          Variation（#399：待批准期间不能提交完工，#18），或返工
          rejected；#812/#811 起，最后一条 pending 已超时还没被调度推进
          时视为拒绝，表单照常显示（Core 在同一次转移里收下提交）。 */}
      {((status === "checkedIn" &&
        (pendingVariation === null || rejectedVariation)) ||
        status === "rejected") && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.evidence.title")}
          </h3>
          <div className="mt-2">
            <GeoLocatingForm
              intent="evidence"
              submitLabel={t(lang, "worker.assignment.evidence.submit")}
              locatingLabel={locatingLabel}
              lang={lang}
              // 网络中断（#3217）：提示渲染在提交按钮上方，已选照片与
              // 说明保留，再点提交即可重试。
              networkError={networkErrorFor("evidence")}
              // 提交前定位核对（#1903）：施工单完工对比 Job 地址，送货单
              // 完工对比送达地址。偏离弹框正文按单型选（#3324）：送货单
              // 写明「送达地址」，施工单沿用「工单地址」。
              target={evidenceTarget}
              targetIsDropoff={isDelivery}
            >
              <Field
                label={t(lang, "worker.assignment.evidence.photoLabel")}
                help={evidenceMinPhotosHint}
                error={photoError}
              >
                {(control) => (
                  <CameraPhotoInput name="photos" lang={lang} required {...control} />
                )}
              </Field>
              <Field
                label={t(lang, "worker.assignment.evidence.noteLabel")}
                error={noteError}
              >
                {(control) => <Textarea name="note" required {...control} />}
              </Field>
              {locationError !== undefined && (
                <p className="text-[13px] text-destructive">{locationError}</p>
              )}
              <p className="text-[13px] text-muted-foreground">{locationHint}</p>
            </GeoLocatingForm>
          </div>
        </Card>
      )}
      {/* 待批准的 Variation（#399）：显示追加金额与说明原文。最后一条
          pending 已超时（rejectedVariation 仍为 true）时不显示，改由下方
          的「已被拒绝」卡片接管（#403 拆 2/2）。 */}
      {pendingVariation !== null && !rejectedVariation && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.variation.pending.title")}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.variation.pending.amountLabel")}
            <span className="ml-2 text-foreground tabular-nums">
              {pendingVariation.amount}
            </span>
          </p>
          {/* 说明（#809 拆 3/3）：有英文版本时以英文为准，见 VariationNoteText。 */}
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.variation.pending.noteLabel")}
          </p>
          <VariationNoteText
            lang={lang}
            original={pendingVariation.note}
            noteEn={pendingVariation.noteEn}
            translated={pendingVariation.translatedNote}
          />
          <p className="mt-3 text-[13px] text-muted-foreground">
            {t(lang, "worker.assignment.variation.pending.hint")}
          </p>
        </Card>
      )}
      {/* 被拒的 Variation（#403 拆 2/2）：被拒提示 + 免责退出按钮（action
          的 withdraw 分支已接好）。pendingVariation 仍非 null 说明是超时
          视为拒绝（调度还没推进）：补一句说明；完工表单照常显示、提交
          能走通（#812），不再提示「稍后刷新」。普通表单、不采集定位
          （退出不涉及照片 / 到场）。最后一条是 expiredUnpaid 时让位给
          下面的「已过期（未付款）」卡片（#3763）——#3762 放开 Core 后
          rejectedVariation 对 expiredUnpaid 也为 true，不加这个条件两张
          卡会同时出现。 */}
      {rejectedVariation && !expiredUnpaidVariation && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.variation.rejected.title")}
          </h3>
          {pendingVariation !== null && (
            <p className="mt-2 text-sm text-muted-foreground">
              {t(lang, "worker.assignment.variation.rejected.timeoutHint")}
            </p>
          )}
          <WithdrawPenaltyFreeBlock
            lang={lang}
            networkError={networkErrorFor("withdraw")}
            busy={busy}
            withdrawOpen={withdrawOpen}
            onWithdrawOpenChange={setWithdrawOpen}
            onConfirm={() => {
              const formData = new FormData();
              formData.set("intent", "withdraw");
              submit(formData, { method: "post", action: "." });
            }}
            callOutLine={withdrawCallOutLine}
          />
        </Card>
      )}
      {/* 最后一条 Variation 到期未付款（#3763）：Requester 批准后未在
          期限内付款（expiredUnpaid，写入在 #3762），业务处理同拒绝
          （ADR 0018）。本票只显示状态与说明，不带金额操作；免责退出
          区块与被拒卡片同口径、只在 rejectedVariation 为 true 时显示
          （Core 放开前为 false，sandcastle:decided）——#3762 放开后
          latestVariationCountsAsRejected 对 expiredUnpaid 返回 true，
          这里自动出现按钮、上面的被拒卡片让位，本文件不用再改。
          pendingVariation 此时为 null：完工凭证与提出 Variation 表单
          照常显示，同 rejected。 */}
      {expiredUnpaidVariation && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.variation.expiredUnpaid.title")}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.variation.expiredUnpaid.hint")}
          </p>
          {rejectedVariation && (
            <WithdrawPenaltyFreeBlock
              lang={lang}
              networkError={networkErrorFor("withdraw")}
              busy={busy}
              withdrawOpen={withdrawOpen}
              onWithdrawOpenChange={setWithdrawOpen}
              onConfirm={() => {
                const formData = new FormData();
                formData.set("intent", "withdraw");
                submit(formData, { method: "post", action: "." });
              }}
              callOutLine={withdrawCallOutLine}
            />
          )}
        </Card>
      )}
      {/* 已批准的 Variation（#1780，#3735 放宽）：checkedIn 与已验收 /
          Dispute 结案都显示（只读卡片，验收后没有操作按钮），金额与
          说明由 loader 下发；说明照待批准卡片走 VariationNoteText（有
          英文版本时以英文为准、原文可展开）。 */}
      {approvedVariation.map((variation, index) => (
        <Card key={index}>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.variation.approved.title")}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.variation.approved.amountLabel")}
            <span className="ml-2 text-foreground tabular-nums">
              {variation.amount}
            </span>
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "worker.assignment.variation.pending.noteLabel")}
          </p>
          <VariationNoteText
            lang={lang}
            original={variation.note}
            noteEn={variation.noteEn}
          />
        </Card>
      ))}
      {/* 提出 Variation（#399）：仅 checkedIn 且没有待批准项；普通表单，
          不采集定位（不涉及照片 / 到场）。 */}
      {status === "checkedIn" && pendingVariation === null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.variation.title")}
          </h3>
          <div className="mt-2">
            <Form method="post" className="flex flex-col gap-4">
              <input type="hidden" name="intent" value="proposeVariation" />
              <Field
                label={t(lang, "worker.assignment.variation.amountLabel")}
                error={variationAmountError}
              >
                {(control) => (
                  <MoneyInput name="variationAmount" required {...control} />
                )}
              </Field>
              <Field
                label={t(lang, "worker.assignment.variation.noteLabel")}
                error={variationNoteError}
              >
                {(control) => (
                  <Textarea name="variationNote" required {...control} />
                )}
              </Field>
              {/* 网络中断（#3217）：提示显示在提交按钮上方，已填金额与
                  说明保留。 */}
              {networkErrorFor("proposeVariation") && (
                <p
                  role="alert"
                  data-testid="variation-network-error"
                  className="text-[13px] text-destructive"
                >
                  {t(lang, "common.error.network")}
                </p>
              )}
              <Button type="submit">
                {t(lang, "worker.assignment.variation.submit")}
              </Button>
            </Form>
          </div>
        </Card>
      )}
      {/* 给 Requester 的评分（#589、#849）：可评（accepted，或 Dispute
          已结案——loader 的 canRate）且未评分时显示 1–5 的评分表单；评过
          只显示「已评分 N」（一次不可改）。409（状态不可评 / 重复评分）
          复用上方 conflict 整单级提示。 */}
      {canRate && myRating === null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.rating.title")}
          </h3>
          <div className="mt-2">
            <Form method="post" className="flex flex-col gap-4">
              <input type="hidden" name="intent" value="rate" />
              {/* 单选组写法同 worker.me 的复选框组：legend 用 sr-only，
                  区块标题已在 h3；错误 aria-invalid 标在每个选项上。 */}
              <fieldset>
                <legend className="sr-only">
                  {t(lang, "worker.assignment.rating.title")}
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
              {/* 网络中断（#3217）：提示显示在提交按钮上方，已选分数保留。 */}
              {networkErrorFor("rate") && (
                <p
                  role="alert"
                  data-testid="rating-network-error"
                  className="text-[13px] text-destructive"
                >
                  {t(lang, "common.error.network")}
                </p>
              )}
              <Button type="submit">
                {t(lang, "worker.assignment.rating.submit")}
              </Button>
            </Form>
          </div>
        </Card>
      )}
      {/* 已评分（#589、#849）：只显示文案和数字，不再给表单。 */}
      {myRating !== null && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.rating.rated")}
            <span className="ml-2 text-foreground tabular-nums">{myRating}</span>
          </p>
        </Card>
      )}
      {/* 放弃这单（#631 6/9）：grabbed / checkedIn 都有（loader 的
          abandonSeverity 非空就是这两个状态；有待批准或被拒的 Variation
          也可以放弃，#19 决定），所以独立一张卡放在页面末尾，不塞进
          各状态的操作卡片、也不和 rejectedVariation 的免责退出卡片混在
          一起（那是另一条不扣分的路径）。destructive 按钮 + 确认弹窗
          （MASTER.md 第 7 节），确认正文按服务端算好的档位显示
          Reliability 后果；POST 用 useSubmit 提交到本路由（action "."，
          写法同 requester 详情的取消确认）。 */}
      {abandonSeverity !== null && (
        <Card>
          {/* 网络中断（#3217）：确认框提交走 useSubmit，失败后框已关，
              提示显示在「放弃」按钮上方，重开确认框再点一次即可重试。 */}
          {networkErrorFor("abandon") && (
            <p
              role="alert"
              data-testid="abandon-network-error"
              className="text-[13px] text-destructive"
            >
              {t(lang, "common.error.network")}
            </p>
          )}
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => setAbandonOpen(true)}
          >
            {t(lang, "worker.assignment.abandon.submit")}
          </Button>
          <ConfirmDialog
            open={abandonOpen}
            onOpenChange={setAbandonOpen}
            tone="destructive"
            title={t(lang, "worker.assignment.abandon.confirmTitle")}
            confirmLabel={t(lang, "worker.assignment.abandon.confirm")}
            cancelLabel={t(lang, "worker.assignment.abandon.cancel")}
            onConfirm={() => {
              const formData = new FormData();
              formData.set("intent", "abandon");
              formData.set("severity", abandonSeverity);
              submit(formData, { method: "post", action: "." });
            }}
          >
            <p>{t(lang, `worker.assignment.abandon.severity.${abandonSeverity}`)}</p>
          </ConfirmDialog>
        </Card>
      )}
    </div>
  );
}

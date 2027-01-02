// 工单详情页的渲染测试（143）：标题、描述、状态徽章文字、时间窗口都在，
// PriceBreakdown 里 Job 价格、Service Fee、合计三个金额分开出现（ADR 0004
// 价格透明：分两行、合计单独一行）。写法照 app/routes/requester.jobs.render.
// test.tsx（createRoutesStub + 两层 hydrationData + renderToStaticMarkup 查串）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PAYMENT_POLL_MAX_ATTEMPTS } from "../requester/payment-return";

// 轮询次数从 0 起算（SSR 下 effect 不执行，真实 hook 也恒返回 0），已有
// 用例不受默认值影响；要覆盖「计满后回落待付款」（#3547）就得能控制
// 次数——mock 掉 hook，真实判断仍走 isConfirmingPayment。次数放在
// vi.hoisted 里，mock 工厂提升到文件顶部后还能读到。
const poll = vi.hoisted(() => ({ attempts: 0 }));
vi.mock("../requester/payment-return-poller", () => ({
  usePaymentReturnPolling: () => poll.attempts,
}));

import RequesterLayout from "./requester";
import RequesterJobDetailPage, {
  changePricePreHydrationValue,
} from "./requester.jobs.$jobId";
import type { DistanceBand, JobStatus } from "../core/ports";
import type { FeeRefundView } from "../requester/dispute-status";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";
import type { TimelineItem } from "../ui/timeline";
import type { WarrantyClaimStatus } from "../core/warranty-claim";
import {
  buttonTagsByName,
  headingTagsByName,
  linkHrefsByName,
  linkTagsByName,
  imgSrcsByName,
  inputTagsByName,
  unescapeEntities,
} from "../test/markup";

/** 退款卡下发数据（#1875）：每行按网关结果拆 Refunded / Refund
 *  processing 两格，只有金额、没有网关原始记录。paymentFee 是支付手续费
 *  一行（ADR 0033，#2996）；可选——旧夹具（没有这笔分录的单）不写它，
 *  页面维持两行。 */
interface RefundCardData {
  jobPrice: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  serviceFee: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  paymentFee?: {
    refundedCents: number;
    processingCents: number;
    notAutoRefundedCents: number;
  };
  /** 网关外已退合计（#3718）：loader 恒下发（没有网关外退款时 0）；
   *  夹具省略按 0 处理（合计下不拆两行）。 */
  externalRefundedCents?: number;
}

// 与 requester.jobs.$jobId.tsx loader 下发的结构一致（timeWindow 已格式化）。
// acceptance 是 #239 的验收数据（GeoFix 已串行化；这里不带定位，
// 「未提供定位」要显示）。
const DETAIL_BASE = {
  title: "Garden tidy-up",
  description: { text: "Mow the lawn", lang: "en" },
  // #807 译文：undefined 键序列化后消失，按可选处理；有译文时标题 /
  // 描述显示译文，原文收进「查看原文」。
  translatedTitle: undefined as string | undefined,
  translatedDescription: undefined as string | undefined,
  // #2266 loader 新增：Job 发布照片的地址（按 listJobPhotoRefs 顺序）；
  // 默认没有照片（照片区块不渲染），要照片的用例自己带值。
  photoSrcs: [] as string[],
  status: "open" as BadgeStatus,
  // 送货类 Job：checkedIn 的徽章换取货文案（#958 拆 3）。
  isDelivery: false,
  // #1890 拆 1/2 loader 新增：拼好的取货 / 送达地址行（坐标数值不出
  // loader，ADR 0017）；非送货类 dropoffAddress 固定 null。默认没有
  // 地址（地址卡不渲染），要地址卡的用例自己带值。
  pickupAddress: null as string | null,
  dropoffAddress: null as string | null,
  timeWindowText: "9 Jan 2027, 9:00 am – 11:00 am",
  // Organization 名（#767 拆 2+3）：以 Organization 名义放行时 loader 下发
  // 企业名，时间窗卡里加一行；本人的单是 null，不显示这一行。
  organizationName: null as string | null,
  jobPriceCents: 12000,
  serviceFeeCents: 900,
  // #2994 loader 新增：支付手续费（价格区单列一行）；默认 0（旧快照
  // 平台承担）——PriceBreakdown 为 0 不渲染这一行，行数断言照旧。
  paymentFeeCents: 0,
  // #394 loader 新增：open 时才有改价 / 取消入口；退款区在 Grab 前取消
  // 与没人抢、到点过期的单（#1574）。
  canEdit: true,
  // #784 loader 新增：取消入口在 open 与 Assignment 处于 grabbed /
  // checkedIn 时显示；预估金额（Call-out Fee / 退回）只在 grabbed /
  // checkedIn 下发，open 时确认块照旧用价格明细两行。
  canCancel: true,
  // #3421 loader 新增：加价权限（个人单 / admin / 有 paymentLimitCents
  // 键的 Member 是 true）。默认 true——现有改价用例都按有权限的人渲染；
  // false 时改价表单保留，输入框下方多一行提示（用例自己覆盖）。
  canIncreasePrice: true,
  // #2602 loader 新增：已判 No-show 的 grabbed 单走全额退款确认块
  //（Job 价格与 Service Fee 两行退回金额）；false 时确认块按 #784 的
  // Grab 后 / open 文案。
  cancelNoShow: false,
  // #2660 loader 新增：No-show 放出门槛满足（canReopenAfterNoShow，
  // #2533 已拍板的宽限 + 60 分钟路程）时 No-show 卡片给「重新放出」
  // 按钮；false 时按钮不渲染，强行 POST 由 action 的 Core 门槛拒绝。
  canReopen: false,
  // #2706 loader 新增：No-show 卡片的延长重新放出数据——门槛满足时
  // null（只有 #2660 的按钮，不加输入框）；kind extend 带提示文字与
  // datetime-local 输入框的 min / max / 默认值；kind impossible 只有
  // 「最多只能延长到 Y」提示。
  reopen: null as
    | null
    | {
        kind: "extend";
        hint: string;
        inputMin: string;
        inputMax: string;
        inputValue: string;
      }
    | { kind: "impossible"; text: string },
  // #2603 loader 新增：No-show 卡片（当前 Assignment 已判 No-show 且
  // Job 仍是 grabbed 时非 null）；时间已在服务端按阅读者语言格式化。
  noShow: null as {
    noShowAtText: string;
    autoCancelAtText: string;
    refundCents: number;
    serviceFeeCents: number;
    // #3366 loader 新增：支付手续费净额（netForJob 的 paymentFeeNet，
    // No-show 全退，ADR 0033 §6）；为 0 时页面不出 Payment Fee 行。
    paymentFeeCents: number;
  } | null,
  // #2684 loader 新增：Job 已取消且当前 Assignment 是已判 No-show 的
  // withdrawn 记录时下发判定时间（只下发展示文字，不带工人身份），
  // 卡片只剩标题、判定时间与「本单已取消，将全额退还」。
  noShowCancelledAtText: null as string | null,
  // #2687 loader 新增：重新放出、还没人再 Grab（Job open、当前 Assignment
  // 是带 noShowAt 的 withdrawn 记录）时下发判定时间，卡片退化为精简
  // 说明卡——只有标题与判定时间一行，没有时限、退款和任何按钮。
  noShowReopenedAtText: null as string | null,
  // #2734 loader 新增：No-show 误判申诉成立时下发裁定时间与时间线
  //（No-show 节点 + 申诉成立节点，标签与时间都是拼好的串），卡片整体
  // 换成撤销卡；null 时照旧。
  noShowOverturnedAtText: null as string | null,
  noShowTimeline: null as TimelineItem[] | null,
  cancelCheckedIn: false,
  cancelCallOutFeeCents: null as number | null,
  cancelRefundCents: null as number | null,
  // #2602 loader 新增：No-show 全退确认块的 Service Fee 行（账本 FEE
  // 净额；Job 价格行复用 cancelRefundCents 的 SECURED 净额）。
  cancelFeeNetCents: null as number | null,
  // #3020 loader 新增：No-show 全退确认块的支付手续费行（账本
  // PAYMENT_FEE 净额；旧快照平台承担为 0 时不渲染该行）。
  cancelPaymentFeeNetCents: null as number | null,
  paymentAvailable: true,
  refund: null as RefundCardData | null,
  // #893 loader 新增：Grab 后取消的金额卡（只有未放弃 Assignment 的
  // cancelled 单才有）；金额全部取自账本。
  postGrabCancel: null as {
    refundCents: number;
    callOutFeeCents: number;
    serviceFeeCents: number;
    // #3020 loader 新增：支付手续费（Grab 后不退，ADR 0033 §6）；0
    // （旧快照平台承担）时不渲染该行。
    paymentFeeCents: number;
    // #1876 loader 新增：按网关结果拆的已退 / 处理中两格。
    refundedCents: number;
    processingCents: number;
    // #2335 loader 新增：差额记录的终态金额（不会自动退回）。
    notAutoRefundedCents: number;
  } | null,
  // #695 拆 4d-4 loader 新增：发布时金额卡（只有 Grab 前取消的单非
  // null；到点过期、Grab 后取消都是 null）。
  originalAmounts: null as {
    jobPriceCents: number;
    serviceFeeCents: number;
    // #3020 loader 新增：支付手续费；0（旧快照平台承担）时不渲染该行，
    // 合计只算两项。
    paymentFeeCents: number;
  } | null,
  // #637 loader 新增：过期单的「重新发布」入口（jobId 拼 ?from= 的 href；
  // canRepublish = expired 且是本人的单，Organization Member 代看是 false）；
  // abandonedAfterStart = 开工后 Abandonment 过期（才显示退款提示）。
  jobId: "job-1",
  canRepublish: false,
  // #3095 loader 新增：本人非过期单的「再发一单」入口（expired /
  // paymentFailed / Organization Member 代看都是 false）。默认 false，
  // 现有「不包含 ?from=」的断言（如进行中的单）照旧成立。
  canCopy: false,
  // #2335 loader 改形状：null 是没有开工后放弃；status 三分——
  // processing 网关还在退（处理中文案）、partial 差额终态（已退与差额
  // 两个金额，「不会自动退回」文案）、refunded 退完（「已退回」文案）。
  abandonedAfterStart: null as {
    status: "refunded" | "processing" | "partial";
    refundedCents: number;
    notAutoRefundedCents: number;
  } | null,
  // #3020 loader 新增：开工后放弃提示里不退的支付手续费（账本
  // PAYMENT_FEE 净额，含 Variation Payment Fee）；没有开工后放弃时 null。
  abandonedPaymentFeeCents: null as number | null,
  // #1482 loader 新增：本人待付款的单的「去付款」入口（canPay =
  // pendingPayment 且是本人的单；支付失败、Organization Member 代看是
  // false），按钮在价格卡里。
  canPay: false,
  // #2124 loader 新增：open 的单有 pending 的 Price Change Top-up 时下发
  // { id, newPrice }（id 拼付款页链接、newPrice 是到账后生效的新价格）；
  // applied、Job 不是 open 是 null，页面不渲染待补付区块。
  pendingTopUp: null as {
    id: string;
    newPrice: number;
    // #2294 loader 新增：补付期间降过价（现价 + 差额 ≠ newPrice）——
    // 页面不给付款链接，只给放弃。
    stale: boolean;
    // #2353 loader 新增：补付权限（个人单发单方、admin、额度足够的
    // Member）——false 时按钮换成「需要由有付款权限的成员完成补付」。
    canPay: boolean;
    // #2353 loader 新增：这笔待补付的金额（差额 + Service Fee + 支付手续费），确认
    // 框写明用。
    totalCents: number;
  } | null,
  // #1414 loader 新增：支付失败且未隐藏的单才有「从我的单里隐藏」卡
  //（canHide = paymentFailed 且 hiddenAt 为空；hiddenAt 不下发，
  // app/core/job-view.ts 把它列为 restricted）。
  canHide: false,
  // #1874 loader 新增：付款回跳（URL 带 ?paid=1）且付款记录仍是 pending
  // 时 true——轮询等 webhook 期间隐藏按钮、显示「付款确认中」提示。
  awaitingPaymentConfirmation: false,
  // #2809 loader 新增：以 Organization 名义发布（publishedBy 有值）且
  // 状态 pendingPayment 时 true——平台对 Organization 绑定的付款方式
  // 离线扣款（ADR 0010），等 webhook 的期间状态签换成「付款处理中」并
  // 显示 info 提示，页面自动轮询到状态推进；个人发布的待付款单是 false。
  orgChargeProcessing: false,
  // #1529 loader 新增：页头「聊天」链接的地址（有未放弃的 Assignment
  // 才有值；没有、或只有已放弃的 Assignment 是 null，不渲染链接）。
  chatHref: null as string | null,
  // #2685 loader 新增：No-show 或 Job 已取消时 true，入口文案换成
  //「查看聊天记录」（链接不变，聊天页只读、可看历史）。
  chatHistoryOnly: false,
  // #591 loader 新增：本方（Requester）已打的分，未评是 null。
  myRating: null as number | null,
  // #850 loader 新增：Acceptance 通过或 Dispute 结案后可评（isRatable），
  // 未结案 / 只提交裁决等其他状态是 false。
  canRate: false,
  // #739 loader 新增：有未放弃 Assignment 时才能标记接单的 Worker；
  // workerMark 是当前标记（互斥，后写覆盖），未标记是 null。
  canMarkWorker: false,
  workerMark: null as "favorite" | "block" | null,
  // #3708 loader 新增：能不能改、撤当前这条标记（个人单恒 true；
  // 企业单要 Org Admin、没标记、或自己标的）。
  canChangeWorkerMark: true,
  // #2522 loader 新增：可见窗口内且有通过的核验时是 /photos/<ref>。
  workerAvatarSrc: null as string | null,
  // #2814 loader 新增：有对接 Worker 时是排好序的语言 id 数组（没填是
  // 空数组），没有对接 Worker 时 null，卡里不渲染这一行。
  workerSpokenLanguages: null as string[] | null,
  // 页面过期防护：本单 Assignment 条数，标记表单原样带回。
  markWorkerSeq: 1,
  // #602 loader 新增：Variation 展示数据（没有 Variation 时全为空；
  // 发布时的 Service Fee 没有追加时与 serviceFeeCents 相同）。
  // #809 拆 3/3：noteEn 是英文版本（原文非英文时才有），translatedNote
  // 是原文按阅读者语言的译文（「原文」展开区用）。
  variation: null as {
    amount: number;
    noteText: string;
    noteLang?: string;
    noteEn?: string;
    translatedNote?: string;
    status: "pending" | "approved" | "rejected" | "expiredUnpaid";
  } | null,
  variationIndex: null as number | null,
  variationActionable: false,
  pendingVariationFeeCents: null as number | null,
  // #2994 loader 新增：待批准补付的支付手续费（快照没有 paymentFeeRate
  // 时 null，卡片不显示这一行、合计两项）。
  pendingVariationPaymentFeeCents: null as number | null,
  approvedVariationCents: 0,
  variationServiceFeeCents: 0,
  // #3012 loader 新增：已批准 Variation 的支付手续费（账本已收合计；为 0
  // ——旧快照平台承担——时该行不显示，小计仍渲染）。
  variationPaymentFeeCents: 0,
  publishServiceFeeCents: 900,
  // #824 loader 新增：裁决状态（没有可显示的裁决信息时 null）。
  dispute: null as DisputeView | null,
  // #3903 loader 新增：全退明细的工单金额行（Dispute 全退分录按网关结果
  // 拆的三格，形状见 JobAmountRefundView）；没有全退分录时 null。
  disputeJobAmountRefund: null as JobAmountRefundView | null,
  // #1542 loader 新增：质保区块（不是已验收的单、或 Category 没有质保期
  // 时 null，整块不显示）。
  warranty: null as WarrantyView | null,
  // #1614 loader 新增：本单全部打回记录，按打回先后（空数组时整块不渲染）。
  rejections: [] as RejectionView[],
  // #2437 loader 新增：已验收（accepted）的只读完工凭证数据（照片两栏 +
  // 完工说明）；其他状态是 null，整块不渲染。
  completionEvidence: null as CompletionEvidenceData | null,
  // #3834 loader 新增：签到进度卡的数据（已签到未交证据时才有）；其他
  // 状态是 null，整块不渲染。
  checkInProgress: null as CheckInProgressData | null,
  // #3049 loader 新增：开始前放弃退回的 Variation（一次放弃一组，at 已
  // 在服务端格式化、atMs 供 React key；每行按网关结果拆三格）。默认没有
  // 放弃（整卡不渲染），要卡的用例自己带值。
  variationAbandonmentRefunds: [] as {
    atMs: number;
    atText: string;
    amount: VariationRefundLineData | null;
    serviceFee: VariationRefundLineData | null;
    paymentFee: VariationRefundLineData | null;
    totalCents: number;
  }[],
  // #3049 loader 新增：前任 Assignment 已退款（开始前放弃）的 Variation
  // 金额（方案 A：列在已批准一节三项与小计下面，不进小计）。
  refundedVariationsOfPriorAssignments: [] as { amountCents: number }[],
  // #3702 loader 新增：Grab 前降价退的差价（一次降价一组，at 已在服务端
  // 格式化、atMs 供 React key；每行按网关结果拆三格，支付手续费不退、
  // 只有两行）。默认没有降价（整卡不渲染），要卡的用例自己带值。
  priceReductionRefunds: [] as {
    atMs: number;
    atText: string;
    jobPrice: PriceReductionRefundLineData | null;
    serviceFee: PriceReductionRefundLineData | null;
    totalCents: number;
  }[],
};

/** #3049 退款卡一行的三格（同 RefundCardData 的行，外加账面金额
 * cents；行是 null 表示 #3048 没写这项分录——为 0 不写）。#3883 起恒带
 *  externalRefundedCents：同 PaymentIntent 上 succeeded 网关外退款的抵
 *  扣额（没有抵扣时为 0），页面把「已退」拆出「已在 Stripe 直接退回」
 *  格，写法同降价退款卡。 */
type VariationRefundLineData = {
  cents: number;
  refundedCents: number;
  processingCents: number;
  notAutoRefundedCents: number;
  externalRefundedCents: number;
};

/** #3702 降价退款卡的一行（#3850 起恒带 externalRefundedCents：同
 *  PaymentIntent 上 succeeded 网关外退款的抵扣额，页面把「已退」拆出
 *  「已在 Stripe 直接退回」格）。#3883 起与 Variation 退款卡的行同一
 *  形状。 */
type PriceReductionRefundLineData = VariationRefundLineData;

/** #1614 loader 下发的一条打回记录：原因原文与原文语言、按阅读者语言
 *  的译文（没有时不放键）、已格式化的打回时间、打回照片的 src。 */
type RejectionView = {
  reason: string;
  reasonLang: string;
  translatedReason?: string;
  rejectedAtText: string;
  photos: Array<{ src: string }>;
};

/** #1542 loader 下发的质保区块：endsOnText 是已格式化的到期日；canRaise
 * = 在质保期内且没有未结束的 Claim；claims 是这个 Assignment 的全部
 *  Claim，按发起时间倒序（#1543）。#1978 起每张还带这张 Claim 的质保期
 *  Dispute 状态（无记录是 null）与 canRaiseDispute（refused / timedOut、
 *  期内、还没有 Dispute）。 */
type WarrantyView = {
  endsOnText: string;
  canRaise: boolean;
  /** Guarantee 已赔满（#3320）：canRaise false 时按它区分「额度用尽」
   *  与「质保期已结束」两种文案。 */
  guaranteeExhausted: boolean;
  claims: {
    id: string;
    descriptionText: string;
    translatedDescriptionText?: string;
    raisedAtText: string;
    status: WarrantyClaimStatus;
    displayStatus: WarrantyClaimStatus | "reassignedRepairSubmitted";
    canConfirm: boolean;
    dispute: { pending: boolean } | null;
    canRaiseDispute: boolean;
    // 返修凭证（#2804）：原 Worker 已提交返修且带照片时 loader 才下发；
    // 没有说明是 null。
    repairPhotos?: Array<{ src: string }>;
    repairNote?: { lang: string; original: string; translated?: string } | null;
    // Guarantee 赔付（#3038）：只有 guaranteed 的 Claim 下发；null 是没
    // 对上分录（兜底用原状态文案），status null 是存量分录（无状态），
    // offlineTransferred 是财务已登记线下转账（#3059）。
    guaranteeRefund?: {
      amountCents: number;
      status: "refunded" | "offlineTransferred" | "processing" | null;
    } | null;
  }[];
};

/** #824 loader 下发的裁决状态（app/requester/dispute-status.ts 的视图；
 * loader 已把 none 归一成 null）。 */
type DisputeView =
  | { kind: "awaitingOperator" }
  | { kind: "reworkOrdered" }
  | { kind: "reworkSubmitted" }
  | {
      kind: "resolved";
      verdictKind: "payWorker" | "split";
      refundCents: number;
    }
  | {
      kind: "resolved";
      verdictKind: "refundRequester";
      refundCents: number;
      serviceFee: FeeRefundView;
      paymentFee: FeeRefundView;
    };

/** #3903 loader 下发的全退明细「工单金额」行：Dispute 全退分录按网关
 *  结果拆的三格（与 Variation 退款卡的每行同一形状）。externalRefundedCents
 *  是 refundedCents 里由网关外退款抵扣进来的部分（页面把「已退」拆成
 *  平台已退 / 已在 Stripe 直接退回两格）。没有 Dispute 全退分录、或裁决
 *  不是全退结案时是 null。 */
type JobAmountRefundView = {
  refundedCents: number;
  processingCents: number;
  notAutoRefundedCents: number;
  externalRefundedCents: number;
};

/** GeoFix 过了 loader 序列化后的形状（capturedAt 是 ISO 字符串）。 */
type SerializedGeoFixData = {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: string;
};

/** 定位核对行（#1901）过了 loader 序列化后的形状：只有状态与取整后的
 * 数字（同 loader 的 AcceptanceDistanceData，km 是「<1」或整公里）。
 * purged（#3325 第 7 项，4/4）：定位已按保留期清理，只剩距离档。 */
type DistanceRowData =
  | { kind: "exact"; meters: number; mismatch: boolean }
  | { kind: "estimate"; km: "<1" | number }
  | { kind: "noLocation" }
  | { kind: "unknown" }
  | { kind: "purged"; band: DistanceBand };

/** 待验收（evidenceSubmitted）的验收数据：照片不带定位（#407 合并后的
 * Check-in 照片 2 张 + 完工照片 2 张）。#768 的 canReject 默认 true
 * （disputedAt 未设的普通待验收单）；reworkSubmitted 一类 disputedAt
 * 已设的单由用例覆写成 false（同 loader 的下发）。 */
const ACCEPTANCE = {
  beforePhotoSrcs: ["/photos/before-1", "/photos/before-2"],
  checkInLocation: undefined as SerializedGeoFixData | undefined,
  // 定位核对行（#1901）：默认没有定位（照片水印显示「未提供定位」，
  // 距离行自己不渲染）；别的状态由用例覆写。
  checkInDistance: { kind: "noLocation" } as DistanceRowData,
  // 距离档（#3325 第 7 项，4/4）：定位已清理时水印用；默认没有值
  //（loader 没值时不放键，夹具 undefined 同效）。
  checkInLocationBand: undefined as DistanceBand | undefined,
  evidencePhotoSrcs: ["/photos/evidence-1", "/photos/evidence-2"],
  // 照片自己的拍摄时间（#412）：键是照片 src、值是 ISO 字符串（同 loader
  // 的下发）。一部分照片有、一部分是旧数据没有（不放键）。
  photoCapturedAt: {
    "/photos/before-2": "2026-12-09T08:30:00.000Z",
    "/photos/evidence-1": "2026-12-09T08:45:00.000Z",
    "/photos/evidence-2": "2026-12-09T08:45:00.000Z",
  } as Record<string, string>,
  noteText: "All done.",
  translatedNoteText: undefined as string | undefined,
  evidenceLocation: undefined as SerializedGeoFixData | undefined,
  evidenceDistance: { kind: "noLocation" } as DistanceRowData,
  evidenceLocationBand: undefined as DistanceBand | undefined,
  payableCents: 12000,
  canReject: true,
  // #990：第几轮与页面加载时的打回条数（第一轮：first / 0；已经打回过
  // 一次的单是 dispute / 1，再提交直接进 Dispute）。
  rejectionRound: "first" as "first" | "dispute",
  rejectionCount: 0,
};

/** #2437 loader 下发的已验收只读完工凭证：照片两栏与完工说明的口径同
 * ACCEPTANCE（GeoFix 已串行化、拍摄时间键是照片 src），没有验收卡的
 * 距离行、Worker 应付与表单字段（ADR 0017：距离行不进只读块）。
 * 距离档（#3325 第 7 项，4/4）可选：定位已清理时水印用。 */
type CompletionEvidenceData = {
  beforePhotoSrcs: string[];
  checkInLocation: SerializedGeoFixData | undefined;
  checkInLocationBand?: DistanceBand;
  evidencePhotoSrcs: string[];
  photoCapturedAt: Record<string, string>;
  noteText: string;
  translatedNoteText?: string;
  evidenceLocation: SerializedGeoFixData | undefined;
  evidenceLocationBand?: DistanceBand;
};

/** 已验收（accepted）的只读凭证夹具：开工前 1 张（旧数据没有拍摄
 * 时间）、完工 2 张，与 loader 测试的 seedAcceptedJob 张数一致。 */
const COMPLETION_EVIDENCE: CompletionEvidenceData = {
  beforePhotoSrcs: ["/photos/before-1"],
  checkInLocation: undefined,
  evidencePhotoSrcs: ["/photos/evidence-1", "/photos/evidence-2"],
  photoCapturedAt: {
    "/photos/evidence-1": "2026-12-09T08:45:00.000Z",
    "/photos/evidence-2": "2026-12-09T08:45:00.000Z",
  },
  noteText: "All done.",
  translatedNoteText: undefined,
  evidenceLocation: undefined,
};

/** 签到进度卡（#3834）过了 loader 序列化后的形状：服务端按阅读者语言
 * 格式化好的签到时间（checkedInAt 缺失时 null，时间行不渲染）与定位
 * 核对行数据（同验收区的 DistanceRowData）。没有坐标键（ADR 0017）。 */
type CheckInProgressData = {
  checkedInAtText: string | null;
  checkInDistance: DistanceRowData;
};

type DetailData = typeof DETAIL_BASE & { acceptance: typeof ACCEPTANCE | null };

const DETAIL: DetailData = { ...DETAIL_BASE, acceptance: null };

/** action 返回的数据形状（#394 / #591 / #602 / #739 / #768）：accept 的
 * 409 不带 intent，改价 / 取消 / 评分 / 批准拒绝 Variation / 标记 Worker /
 * 打回的各带自己的 intent；改价的 400 带字段错误码与原样回传的输入，
 * 评分 / 打回的只有字段错误码。 */
type DetailActionData =
  | { conflict: true }
  | {
      conflict: true;
      intent:
        | "changePrice"
        | "cancel"
        | "cancelStale"
        | "hide"
        | "rate"
        | "escalate";
    }
  // 取消确认时阶段 / 价格已变的 409（#784 审查、#3200）：reason 区分
  // 落败原因，价格变化用专用文案（#3324）。
  | { conflict: true; intent: "cancelStale"; reason: "phase" | "price" }
  // 阶段落败且服务端重读到了当前状态（CAN-024，#3828）：currentStatus 是
  // Core 视角的 Job 状态，文案带与标题徽章同一条状态名。
  | {
      conflict: true;
      intent: "cancelStale";
      reason: "phase";
      currentStatus: JobStatus;
    }
  // 改价撞上并发改动的 409（#3435）：reason 区分价格 / 阶段，price 带
  // 服务端重读的当前价（分），文案带按语言格式化的金额。
  | {
      conflict: true;
      intent: "changePrice";
      reason: "phase" | "price";
      currentPrice?: number;
    }
  | {
      conflict: true;
      intent: "approveVariation" | "rejectVariation";
    }
  | { conflict: true; intent: "markWorker" | "unmarkWorker" }
  | { conflict: true; intent: "reject" }
  // 批准超出累计上限的 409（#727）：不带 conflict，页面按 variationRejected 显示。
  | { variationRejected: "cumulativeCapExceeded"; intent: "approveVariation" }
  | { fieldErrors: { price: string }; priceValue: string }
  | { fieldErrors: { score: string } }
  | { fieldErrors: { reason?: string; photo?: string } }
  // #2294 放弃补付的 409：机器码 → 待补付区块里的一行提示。
  // pendingFirst（PCH-007）另带那笔待补付的目标价，文案里按语言格式化。
  | { topUpError: "abandonFailed" | "abandonFirst" }
  | { topUpError: "pendingFirst"; pendingNewPrice: number }
  // #1542 发起 Warranty Claim：409 带冲突原因（#3647 加 guaranteeExhausted），
  // 400 只有说明字段的错误码。
  | {
      conflict: true;
      intent: "raiseWarrantyClaim";
      reason: "notAccepted" | "periodEnded" | "alreadyOpen" | "guaranteeExhausted";
    }
  // #1583 确认返修完成：409 只有一种（这张 Claim 已不是「已提交返修」），
  // 不带 reason。
  | { conflict: true; intent: "confirmWarrantyRepair" }
  // #1978 发起质保期 Dispute：409 只有一种（这张 Claim 已不可争议），
  // 400 只有说明 / 照片的错误码。
  | { conflict: true; intent: "raiseWarrantyDispute" }
  | { fieldErrors: { disputeStatement?: string; disputePhoto?: string } }
  | { fieldErrors: { description: string } }
  // #2706 延长重新放出的 400：newEnd 非法（格式 / 控制字符 / 不存在的
  // 日期 / 越界），No-show 卡片的输入框就近显示「结束时间无效」。
  | { error: "reopenEnd" }
  // #2816 延长超上限的 400：单独错误码 + 服务端格式化好的最晚时刻，
  // 字段错误就近写明最晚能延到几点。
  | { error: "reopenEndTooLate"; maxEndText: string };

function renderDetail(
  loaderData: DetailData,
  lang: Lang = "en",
  actionData?: DetailActionData,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs.$jobId",
          path: "jobs/:jobId",
          Component: RequesterJobDetailPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs.$jobId": { lang, ...loaderData },
        },
        ...(actionData
          ? { actionData: { "routes/requester.jobs.$jobId": actionData } }
          : {}),
      }}
    />,
  );
}

/** 照片 src → 水印文字层的完整文字（紧跟在 img 后面的 <p>；这张照片
 * 没有文字层时不含这个 src）。按元素断言水印文案，不做全页子串匹配
 *（#1101）。 */
function watermarkTexts(html: string): Record<string, string> {
  const texts: Record<string, string> = {};
  const pattern = /<img [^>]*src="(\/photos\/[^"]+)"[^>]*>(?:<p[^>]*>([^<]*)<\/p>)?/g;
  for (const match of html.matchAll(pattern)) {
    if (match[2] !== undefined) {
      texts[match[1]] = match[2];
    }
  }
  return texts;
}

/** 打回表单（#768，唯一的 multipart 表单）的 HTML 片段；没有时 undefined。 */
function rejectFormHtml(html: string): string | undefined {
  return html.match(
    /<form[^>]*encType="multipart\/form-data"[^>]*>[\s\S]*?<\/form>/,
  )?.[0];
}

/** 片段里某种元素（不含子元素）的文本列表：按元素断言文案，不做全页
 *  子串匹配（#990）。 */
function textsOf(html: string, tag: string): string[] {
  return [
    ...html.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "g")),
  ].map((m) => m[1]);
}

/** role="alert" 段落（409 / 字段错误的提示）各自的完整文字：按元素比对
 *  文案，不做全页子串匹配（#1101）。撇号与 & 在 HTML 里被转义，这里
 *  还原成字典里的原文。 */
function alertTexts(html: string): string[] {
  return [
    ...html.matchAll(/<p[^>]*role="alert"[^>]*>([^<]*)<\/p>/g),
  ].map((m) => m[1].replaceAll("&#x27;", "'").replaceAll("&amp;", "&"));
}

/** 「改价或取消」卡（manage.title 那段 Card）：#3435 起改价 / 取消的
 *  409 提示要落在卡片内；卡片不渲染时 undefined（回落到页面底部）。 */
function manageCardOf(html: string, title: string): string | undefined {
  return cardContents(html).find((card) => card.includes(title));
}

/** 含 title 的那张卡里、marker（提示文案里不含撇号的片段）所在位置的
 *  div 嵌套深度：> 0 说明 alert 在卡的开标签之内；落在卡之后（页面
 *  底部回退）则是 0。不能只看切段 toContain——cardContents 的最后一段
 *  会把最后一张卡之后的外溢内容（页面底部的回退 alert）也算进去。
 *  marker 要选不含撇号的片段：HTML 里撇号被转义成 &#x27;。 */
function alertDepthInCardOf(
  html: string,
  title: string,
  marker: string,
): number {
  let cardStart = -1;
  for (
    let i = html.indexOf('<div class="bg-card');
    i !== -1;
    i = html.indexOf('<div class="bg-card', i + 1)
  ) {
    const nextCard = html.indexOf('<div class="bg-card', i + 1);
    const segment = html.slice(i, nextCard === -1 ? html.length : nextCard);
    if (segment.includes(title)) {
      cardStart = i;
      break;
    }
  }
  if (cardStart === -1) {
    return -1;
  }
  const markerIdx = html.indexOf(marker, cardStart);
  if (markerIdx === -1) {
    return -1;
  }
  const between = html.slice(cardStart, markerIdx);
  const opens = (between.match(/<div\b/g) ?? []).length;
  const closes = (between.match(/<\/div>/g) ?? []).length;
  return opens - closes;
}

/** 把 HTML 按 Card 开标签切段（app/ui/card.tsx 的 class 固定以
 *  bg-card 开头；详情页的 Card 平铺不嵌套，每段到下一个 Card 为止），
 *  用来断言「某段内容在哪个 Card 里」。 */
function cardContents(html: string): string[] {
  const parts = html.split(/<div class="bg-card /);
  // 第 0 段是第一个 Card 之前的外壳，丢弃。
  return parts.slice(1);
}

/** 页面里第一个以 openTag 开头的 <div>（含子元素）的完整 HTML：按 <div>
 *  的开闭配对找结尾。cardContents 的每段会一直延伸到下一张卡，把卡片
 *  后面的外壳内容（如底部导航的链接）也算进来，所以「这个区块里没有
 *  按钮 / 链接」这类否定断言要用它限定范围（#1101）。找不到、或开闭
 *  配不上时 undefined。 */
function elementHtml(html: string, openTag: string): string | undefined {
  const start = html.indexOf(openTag);
  if (start === -1) {
    return undefined;
  }
  let depth = 0;
  for (const match of html.slice(start).matchAll(/<div\b[^>]*>|<\/div>/g)) {
    depth += match[0] === "</div>" ? -1 : 1;
    if (depth === 0) {
      return html.slice(start, start + (match.index ?? 0) + match[0].length);
    }
  }
  return undefined;
}

/** 地址卡（#1890 拆 1/2）里的行：标签（<p> 开头的字典文案）与紧随
 *  <span> 里的地址值成对返回。按行断言标签与值，不做全页子串匹配
 * （#1101）；只对筛出来的地址卡段用，整页上会误配别的卡的行。 */
function addressRows(card: string): string[][] {
  return [
    ...card.matchAll(/<p[^>]*>([^<]*)<span[^>]*>([^<]*)<\/span><\/p>/g),
  ].map((m) => [m[1]!, m[2]!]);
}

/** 验收卡（#239）：含验收标题的那段 Card——定位核对行在照片两栏里，
 * 按 Card 段断言，避免别的区块碰巧出现同样的词（#1101：否定断言之前
 * 先确认目标存在）。 */
function acceptanceCardOf(html: string, title: string): string {
  const card = cardContents(html).find((card) => card.includes(title));
  expect(card, "验收卡没渲染").toBeDefined();
  return card!;
}

/** 验收卡里「完工后」那一栏（After 标题到该 <section> 结束）：送货单
 * 完工对比的是送达地址（#1901 review），按栏断言距离行文案。 */
function afterColumnOf(card: string, afterTitle: string): string {
  const start = card.indexOf(`>${afterTitle}</h3>`);
  expect(start, "完工栏没渲染").toBeGreaterThanOrEqual(0);
  return card.slice(start, card.indexOf("</section>", start));
}

/** 定位核对行（#1901）各自的完整文字：距离行是 text-sm
 * text-muted-foreground 的 <p>，exact 的 Mismatch 徽章是嵌套 span
 *（正则不跨子元素，带徽章的行不在结果里，需要时按整行子串断言）。
 * 照片水印文字层的 class 是 absolute …，不会混进来。 */
function distanceRowTexts(scope: string): string[] {
  return [
    ...scope.matchAll(
      /<p class="text-sm text-muted-foreground">([^<]*)<\/p>/g,
    ),
  ].map((m) => m[1]!);
}

/** 价格卡（PriceBreakdown 所在的 Card）：按 Job 价格标签的那一行筛
 *（改价 / 取消入口关掉时整页只有价格卡有它），恰好一张时返回它——
 *  调用方随后在这张卡里按元素断言标签与金额（#1101：否定断言之前先
 *  确认目标存在且唯一）。 */
function priceCard(html: string, jobPriceLabel: string): string {
  const cards = cardContents(html).filter((card) =>
    card.includes(
      `<span class="text-muted-foreground">${jobPriceLabel}</span><span class="tabular-nums">`,
    ),
  );
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

/** 价格卡里 PriceBreakdown 的行（按出现顺序）：每行是标签 <span> 紧跟
 *  Money 的 <span class="tabular-nums">，成对返回。恰好三行——Job 价格、
 *  Service Fee、合计（ADR 0004 分两行、合计单独一行，不加别的总计）。 */
function priceRows(card: string): string[][] {
  return [
    ...card.matchAll(
      /<span(?: class="[^"]*")?>([^<]*)<\/span><span class="tabular-nums">([^<]*)<\/span>/g,
    ),
  ].map((match) => [match[1]!, match[2]!]);
}

/** 标题为 title 的确认框（原生 <dialog>）的完整 HTML。关闭状态的确认框
 *  也在静态标记里（打开靠 effect 里的 showModal），所以 SSR 输出就能断言
 *  弹窗里的内容。找不到时直接失败，不让后面的断言空过（#1101）。 */
function dialogHtml(html: string, title: string): string {
  const dialog = [
    ...html.matchAll(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/g),
  ]
    .map((match) => match[0])
    .find((candidate) => textsOf(candidate, "h2").includes(title));
  if (dialog === undefined) {
    throw new Error(`页面上没有标题为「${title}」的确认框`);
  }
  return dialog;
}

/** 确认框里的金额行：每行 div 的第一个子元素 <span>（标签）与紧随其后的
 *  金额，按出现顺序成对返回。只认「行以 <span> 开头」，按元素取标签，
 *  不在整段 HTML 里搜字（#1101）。 */
function dialogRows(dialog: string): string[][] {
  return [
    ...dialog.matchAll(
      /<div(?: class="[^"]*")?><span>([^<]*)<\/span><span class="tabular-nums">([^<]*)<\/span><\/div>/g,
    ),
  ].map((match) => [match[1]!, match[2]!]);
}

describe("/requester/jobs/:jobId 渲染（en）", () => {
  it("标题、描述、状态徽章文字、时间窗口都显示", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mow the lawn");
    // StatusBadge 的文字（requester.status.open，Requester 视角，#159）。
    expect(html).toContain("Waiting for a worker");
    expect(html).toContain("9 Jan 2027, 9:00 am – 11:00 am");
    expect(html).toContain("Time Window");
  });

  // 地址卡（#1890 拆 1/2）：在时间窗口卡下面，送货单取货 + 送达两行；
  // 坐标数值不出 loader（ADR 0017），渲染测试喂 loaderData 本就不带，
  // 真正锁住坐标的是 loader 测试里的 JSON 断言。
  it("送货单在时间窗口卡后面显示地址卡：取货与送达两行，一行一个标签一个值", () => {
    const html = renderDetail({
      ...DETAIL,
      isDelivery: true,
      pickupAddress: "12 Main Street, Parnell, Auckland, 1010",
      dropoffAddress: "8 Queen Street, Auckland Central, Auckland, 1010",
    });

    // 地址卡存在且唯一，且排在时间窗口卡之后（#1101：否定断言之前
    // 先确认目标存在且唯一）。
    const cards = cardContents(html);
    const addressCards = cards.filter((card) =>
      card.includes("Pick-up address"),
    );
    expect(addressCards).toHaveLength(1);
    expect(
      cards.findIndex((card) => card.includes("Time Window")),
    ).toBeLessThan(cards.findIndex((card) => card.includes("Pick-up address")));

    // 按行断言：标签是字典文案，值是拼好的四字段地址行。
    expect(addressRows(addressCards[0]!)).toEqual([
      ["Pick-up address", "12 Main Street, Parnell, Auckland, 1010"],
      ["Drop-off address", "8 Queen Street, Auckland Central, Auckland, 1010"],
    ]);
  });

  it("非送货单只有一行地址，标签是 Address 不是 Pick-up address，没有送达这一行", () => {
    const html = renderDetail({
      ...DETAIL,
      pickupAddress: "12 Main Street, Parnell, Auckland, 1010",
    });

    // 先确认地址卡存在且唯一，再做否定断言（#1101）。
    const addressCards = cardContents(html).filter((card) =>
      card.includes("12 Main Street, Parnell"),
    );
    expect(addressCards).toHaveLength(1);
    expect(addressRows(addressCards[0]!)).toEqual([
      ["Address", "12 Main Street, Parnell, Auckland, 1010"],
    ]);
    expect(addressCards[0]).not.toContain("Pick-up address");
    expect(addressCards[0]).not.toContain("Drop-off address");
  });

  it("标题旁的徽章是 Requester 视角的文字，不再是「Open」（#159）", () => {
    const html = renderDetail(DETAIL);

    // 精确到徽章元素：整页查「不含 Open」会撞上别的英文。
    const badges = html.match(
      /<span class="[^"]*whitespace-nowrap[^"]*">[\s\S]*?<\/span>/g,
    );
    expect(badges).toHaveLength(1);
    expect(badges![0]).toContain("Waiting for a worker");
    expect(badges![0]).not.toContain("Open");
  });

  it("时间窗口在独立的 Card 里，不挂在描述标题下面（#159）", () => {
    const html = renderDetail(DETAIL);

    const cards = cardContents(html);
    // 描述 Card（h2 是 descriptionTitle）不含时间窗口的任何文字。
    const descriptionCard = cards.find((card) =>
      card.includes(">Description</h2>"),
    );
    expect(descriptionCard).toBeDefined();
    expect(descriptionCard).not.toContain("Time Window");
    expect(descriptionCard).not.toContain("9 Jan 2027");
    // 时间窗口在自己的 Card 里：无 h2，带 timeWindowText，排在描述之前。
    const windowIndex = cards.findIndex((card) =>
      card.includes("9 Jan 2027, 9:00 am – 11:00 am"),
    );
    expect(windowIndex).toBeGreaterThan(-1);
    expect(cards[windowIndex]).not.toContain("<h2");
    expect(cards[windowIndex]).toContain("Time Window");
    expect(windowIndex).toBeLessThan(cards.indexOf(descriptionCard!));
  });

  it("价格明细：Job 价格、Service Fee、合计三个金额分开出现", () => {
    const html = renderDetail(DETAIL);

    // PriceBreakdown 的三个标签（common.term.* / common.price.total）。
    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Total due");
    // Job 价格 / Service Fee 各两次：明细行 + 取消确认框里的退款两行
    //（#394，弹窗关闭也在 DOM 里）；NZ$129.00 两次：明细合计 +
    // 取消确认框的退款合计（#3020，支付手续费 0 时合计只算两项）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(2);
  });

  it("价格明细（#2994）：paymentFeeCents 370 时 Service Fee 之后多 Payment Fee 一行，合计按三项算", () => {
    const html = renderDetail({ ...DETAIL, paymentFeeCents: 370 });

    const rows = priceRows(priceCard(html, "Job price"));
    expect(rows).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Payment Fee", "NZ$3.70"],
      ["Total due", "NZ$132.70"],
    ]);
  });

  it("价格明细（#2994）：paymentFeeCents 为 0（旧快照平台承担）时没有 Payment Fee 行，合计仍是两项", () => {
    const html = renderDetail(DETAIL);

    const card = priceCard(html, "Job price");
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$129.00"],
    ]);
    // 否定断言不空过：上面的 toEqual 已确认抓到了三行，这里补卡内
    // 整卡不含 Payment Fee 标签。
    expect(card).not.toContain("Payment Fee");
  });

  it("返回列表链接指向 /requester/jobs", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain('href="/requester/jobs"');
    expect(html).toContain("Back to my jobs");
  });

  it("grabbed 的徽章用 Requester 视角的文字（#159）", () => {
    const html = renderDetail({ ...DETAIL, status: "grabbed", canEdit: false });

    expect(html).toContain("Worker assigned");
    expect(html).not.toContain(">Grabbed</span>");
  });

  it("送货类 checkedIn 的徽章是「Picked up」，不再是签到文案（#958 拆 3）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      isDelivery: true,
      canEdit: false,
    });

    expect(html).toContain("Picked up");
    expect(html).not.toContain(">Checked in</span>");
  });

  it("非送货类 checkedIn 的徽章仍是签到文案「Checked in」（#958 拆 3）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      isDelivery: false,
      canEdit: false,
    });

    expect(html).toContain("Checked in");
    expect(html).not.toContain("Picked up");
  });

  // #1259：被打回（rejected）的徽章与 Worker、Operator 共用同一个键
  //（common.status.rejected）——「Sent back」；「Rejected」只留给 Variation
  // 被拒、Credential 被驳回。
  it("被打回（rejected）的徽章是「Sent back」，不再是「Rejected」（#1259）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "rejected",
      canEdit: false,
      canCancel: false,
    });

    expect(html.match(/>Sent back</g)).toHaveLength(1);
    expect(html).not.toContain(">Rejected<");
  });
});

describe("/requester/jobs/:jobId 渲染（zh-CN）", () => {
  it("中文文案与三个金额分开显示", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("工单描述");
    expect(html).toContain("时间窗口");
    expect(html).toContain("等待接单");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("合计应付");
    expect(html).toContain("返回我的工单");
    // 同 en：明细行 + 取消确认框各一次；NZ$129.00 两次：明细合计 +
    // 取消确认框的退款合计（#3020，支付手续费 0 时合计只算两项）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(2);
  });

  // 地址卡（#1890 拆 1/2，同 en 的用例）：标签用 zh-CN 文案；地址值
  // 是数据不是文案，两种语言同形。
  it("送货单显示取货地址与送达地址两行，非送货单只有「地址」一行", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        isDelivery: true,
        pickupAddress: "12 Main Street, Parnell, Auckland, 1010",
        dropoffAddress: "8 Queen Street, Auckland Central, Auckland, 1010",
      },
      "zh-CN",
    );

    const addressCards = cardContents(html).filter((card) =>
      card.includes("取货地址"),
    );
    expect(addressCards).toHaveLength(1);
    expect(addressRows(addressCards[0]!)).toEqual([
      ["取货地址", "12 Main Street, Parnell, Auckland, 1010"],
      ["送达地址", "8 Queen Street, Auckland Central, Auckland, 1010"],
    ]);

    const nonDelivery = renderDetail(
      {
        ...DETAIL,
        pickupAddress: "12 Main Street, Parnell, Auckland, 1010",
      },
      "zh-CN",
    );
    const nonDeliveryCards = cardContents(nonDelivery).filter((card) =>
      card.includes("12 Main Street, Parnell"),
    );
    expect(nonDeliveryCards).toHaveLength(1);
    expect(addressRows(nonDeliveryCards[0]!)).toEqual([
      ["地址", "12 Main Street, Parnell, Auckland, 1010"],
    ]);
    expect(nonDeliveryCards[0]).not.toContain("取货地址");
    expect(nonDeliveryCards[0]).not.toContain("送达地址");
  });

  // #1259：被打回（rejected）的徽章是「被打回」；「已拒绝」只留给 Variation 被拒。
  it("中文：被打回（rejected）的徽章是「被打回」，不再是「已拒绝」（#1259）", () => {
    const html = renderDetail(
      { ...DETAIL, status: "rejected", canEdit: false, canCancel: false },
      "zh-CN",
    );

    expect(html.match(/>被打回</g)).toHaveLength(1);
    expect(html).not.toContain(">已拒绝<");
  });

  it("中文：徽章是「等待接单」，时间窗口在独立 Card 里（#159）", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    const badges = html.match(
      /<span class="[^"]*whitespace-nowrap[^"]*">[\s\S]*?<\/span>/g,
    );
    expect(badges).toHaveLength(1);
    expect(badges![0]).toContain("等待接单");
    expect(badges![0]).not.toContain("可抢");
    // 描述 Card 不含时间窗口；时间窗口在自己的无 h2 Card 里、在描述之前。
    const cards = cardContents(html);
    const descriptionCard = cards.find((card) =>
      card.includes(">工单描述</h2>"),
    );
    expect(descriptionCard).toBeDefined();
    expect(descriptionCard).not.toContain("时间窗口");
    expect(descriptionCard).not.toContain("9 Jan 2027");
    const windowIndex = cards.findIndex((card) =>
      card.includes("9 Jan 2027, 9:00 am – 11:00 am"),
    );
    expect(windowIndex).toBeGreaterThan(-1);
    expect(cards[windowIndex]).not.toContain("<h2");
    expect(cards[windowIndex]).toContain("时间窗口");
    expect(windowIndex).toBeLessThan(cards.indexOf(descriptionCard!));
  });
});

describe("/requester/jobs/:jobId 渲染：Job 发布照片（#2266）", () => {
  const SRCS = [
    "/photos/9b2c1e4a-0000-4000-8000-000000000003",
    "/photos/1a2b3c4d-0000-4000-8000-000000000001",
  ];
  const COPY = {
    en: { description: "Description", title: "Photos", alt: "Job photo" },
    "zh-CN": { description: "工单描述", title: "照片", alt: "工单照片" },
  } as const;

  /** 页面上所有 <img> 的 [src, alt]，按出现顺序。 */
  function images(html: string): string[][] {
    return [...html.matchAll(/<img\b[^>]*>/g)].map((m) => [
      /src="([^"]*)"/.exec(m[0])?.[1] ?? "",
      /alt="([^"]*)"/.exec(m[0])?.[1] ?? "",
    ]);
  }

  it.each(["en", "zh-CN"] as const)(
    "%s：有照片时照片区块标题唯一，区块里按顺序是每张照片的 <img>（src、带序号的 alt），排在描述卡之后",
    (lang) => {
      const copy = COPY[lang];
      const html = renderDetail({ ...DETAIL, photoSrcs: SRCS }, lang);

      expect(headingTagsByName(html, 2, copy.title)).toHaveLength(1);
      const cards = cardContents(html);
      const photoCards = cards.filter(
        (card) => headingTagsByName(card, 2, copy.title).length === 1,
      );
      expect(photoCards).toHaveLength(1);
      expect(images(photoCards[0]!)).toEqual([
        [SRCS[0], `${copy.alt} 1`],
        [SRCS[1], `${copy.alt} 2`],
      ]);
      // 整页也只有这两张（没有水印层之类的额外 <img>）。
      expect(images(html)).toHaveLength(2);
      expect(
        cards.findIndex(
          (card) => headingTagsByName(card, 2, copy.description).length === 1,
        ),
      ).toBeLessThan(cards.indexOf(photoCards[0]!));
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "%s：没有照片时描述卡在，照片区块标题和 <img> 都不渲染",
    (lang) => {
      const copy = COPY[lang];
      const html = renderDetail({ ...DETAIL, photoSrcs: [] }, lang);

      expect(headingTagsByName(html, 2, copy.description)).toHaveLength(1);
      expect(headingTagsByName(html, 2, copy.title)).toEqual([]);
      expect(images(html)).toEqual([]);
    },
  );
});

// #1529 聊天入口 2/3：页头操作区的「聊天」链接，排在「返回我的工单」
// 前面（写法同 Worker 的 Assignment 详情页，#1528）。地址由 loader 下发
// （chatHref）：有未放弃的 Assignment 才有值，没有就是 null、不渲染。
describe("/requester/jobs/:jobId 渲染：聊天入口（#1529）", () => {
  const BACK_LABEL = {
    en: "Back to my jobs",
    "zh-CN": "返回我的工单",
  } as const;

  // 按链接的可访问名找（vitest 没有 DOM，用 linkHrefsByName 代替
  // getByRole("link", { name })）：必须恰好一个，地址就是 loader 下发的
  // chatHref——组件改去读 useParams 拼地址就会变红。
  it.each([
    ["en", "Chat"],
    ["zh-CN", "聊天"],
  ] as const)(
    "%s：chatHref 有值时渲染「聊天」链接，指向 loader 下发的地址",
    (lang, label) => {
      const html = renderDetail(
        {
          ...DETAIL,
          status: "grabbed",
          canEdit: false,
          chatHref: "/assignments/a-1/chat",
        },
        lang,
      );

      expect(linkHrefsByName(html, label)).toEqual([
        "/assignments/a-1/chat",
      ]);
      // 原有的返回链接不受影响：还是指向我的工单列表。
      expect(linkHrefsByName(html, BACK_LABEL[lang])).toEqual([
        "/requester/jobs",
      ]);
    },
  );

  // 没有 Assignment、或只有已放弃 Assignment 的单：loader 给 null。
  it.each([
    ["en", "Chat"],
    ["zh-CN", "聊天"],
  ] as const)(
    "%s：chatHref 为 null（没有未放弃的 Assignment）时不渲染「聊天」链接",
    (lang, label) => {
      const html = renderDetail(DETAIL, lang);

      // 否定断言之前先确认详情页主内容渲染出来了：标题 h1 存在且唯一、
      // 就是本页的标题。不用 textsOf——h1 里有 span 和 StatusBadge 子元素，
      // 它只认不带子元素的元素，会匹配不到、断言空过。
      const headings = html.match(/<h1\b[\s\S]*?<\/h1>/g);
      expect(headings).toHaveLength(1);
      expect(headings![0]).toContain("Garden tidy-up");
      expect(linkHrefsByName(html, label)).toEqual([]);
    },
  );

  // #2685：No-show 或 Job 已取消的单，入口文案换成「查看聊天记录」，
  // 链接仍指向同一个聊天页（历史还能看）。组件只看 chatHistoryOnly
  // 布尔值；原因判断在 loader（chatReadOnlyReason），chat 页测试覆盖。
  it.each([
    ["en", "View chat history"],
    ["zh-CN", "查看聊天记录"],
  ] as const)(
    "%s：chatHistoryOnly=true 时入口是「查看聊天记录」，链接不变",
    (lang, label) => {
      const html = renderDetail(
        {
          ...DETAIL,
          status: "grabbed",
          canEdit: false,
          chatHref: "/assignments/a-1/chat",
          chatHistoryOnly: true,
        },
        lang,
      );

      expect(linkHrefsByName(html, label)).toEqual([
        "/assignments/a-1/chat",
      ]);
      // 原文案不再出现（否则入口出现两个按钮）。
      expect(linkHrefsByName(html, lang === "en" ? "Chat" : "聊天")).toEqual(
        [],
      );
    },
  );
});

// #695 决定 Q1=A（#1411）：待付款、支付失败的单还没记账，价格卡的两行
// 金额是付款记录的金额（loader 经 loadRequesterJobAccess 取），合计行
// 写明还没扣款；其余状态照旧「Total due」/「合计应付」。ADR 0004：Job
// 价格与 Service Fee 仍分两行。关掉改价 / 取消入口——这两种状态下 loader
// 本来就不给入口，开着的话确认块里会再出现一次 Job 价格与 Service Fee。
describe("/requester/jobs/:jobId 渲染：待付款 / 支付失败的单金额取付款记录（#695 Q1=A）", () => {
  const noEntry = { canEdit: false, canCancel: false };
  // mock 的轮询次数只在新用例里临时改，用完复位，别让后面的用例继承。
  afterEach(() => {
    poll.attempts = 0;
  });
  /** 待付款单：付款记录 price 30000 / fee 1500。 */
  const PENDING: DetailData = {
    ...DETAIL,
    ...noEntry,
    status: "pendingPayment",
    jobPriceCents: 30_000,
    serviceFeeCents: 1_500,
    publishServiceFeeCents: 1_500,
  };
  /** 支付失败单：付款记录 price 50000 / fee 2500。 */
  const FAILED: DetailData = {
    ...DETAIL,
    ...noEntry,
    status: "paymentFailed",
    jobPriceCents: 50_000,
    serviceFeeCents: 2_500,
    publishServiceFeeCents: 2_500,
  };
  /** 已记账、照旧渲染价格卡的状态（合计标签不变）。已取消的单不渲染
   *  PriceBreakdown（#783），不在这里。 */
  const POSTED_STATUSES = ["open", "grabbed", "expired", "accepted"] as const;

  // #1482：去付款按钮只给本人待付款的单（loader 的 canPay），放在价格卡
  // 里三行金额之下，不改三行的内容（ADR 0004）。
  /** 全页里指向本单付款页的 <a>（开标签到闭标签），用来按元素断言文案
   *  与个数，不在整页里搜字（#1101）。 */
  function payLinks(html: string): string[] {
    return (
      html.match(
        /<a\b[^>]*href="\/requester\/jobs\/job-1\/pay"[^>]*>[\s\S]*?<\/a>/g,
      ) ?? []
    );
  }

  it("en 待付款（本人的单，canPay）：价格卡里三行金额之下是「Pay now」按钮，指向本单的付款页", () => {
    const html = renderDetail({ ...PENDING, canPay: true });
    const card = priceCard(html, "Job price");

    // 按钮不改动三行金额（ADR 0004：Job 价格与 Service Fee 仍分两行）。
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$300.00"],
      ["Service Fee", "NZ$15.00"],
      ["Total due (awaiting payment)", "NZ$315.00"],
    ]);
    // 全页只有这一个指向付款页的 <a>，在价格卡里，文字是「Pay now」。
    const links = payLinks(html);
    expect(links).toHaveLength(1);
    expect(card).toContain(links[0]!);
    expect(links[0]).toMatch(/^<a\b[^>]*>Pay now<\/a>$/);
  });

  it("en 支付失败（canPay false）：价格卡存在且唯一，没有去付款按钮", () => {
    const html = renderDetail(FAILED);

    // 否定断言之前先确认价格卡存在且唯一、三行齐全（#1101）。
    expect(priceRows(priceCard(html, "Job price"))).toHaveLength(3);
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("Pay now");
  });

  it("en Organization Member 代看的待付款单（状态是 pendingPayment 但 canPay false）：价格卡在，按钮不显示", () => {
    // PENDING 夹具不带 canPay：按钮只能跟 canPay 走，不能自己看状态下发。
    const html = renderDetail(PENDING);

    expect(priceRows(priceCard(html, "Job price"))).toHaveLength(3);
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("Pay now");
  });

  it.each(POSTED_STATUSES)(
    "en %s（canPay false）：价格卡存在且唯一，没有去付款按钮",
    (status) => {
      const html = renderDetail({ ...DETAIL, ...noEntry, status });

      expect(priceRows(priceCard(html, "Job price"))).toHaveLength(3);
      expect(payLinks(html)).toHaveLength(0);
      expect(textsOf(html, "a")).not.toContain("Pay now");
    },
  );

  it("zh-CN 待付款（本人的单，canPay）：价格卡里的按钮是「去付款」", () => {
    const html = renderDetail({ ...PENDING, canPay: true }, "zh-CN");
    const card = priceCard(html, "工单价格");

    const links = payLinks(html);
    expect(links).toHaveLength(1);
    expect(card).toContain(links[0]!);
    expect(links[0]).toMatch(/^<a\b[^>]*>去付款<\/a>$/);
    // 英文文案不出现（字典按语言取，不串）。
    expect(textsOf(html, "a")).not.toContain("Pay now");
  });

  // #1874：付款回跳的等待期间（awaitingPaymentConfirmation）不显示
  // Pay now——付款可能已在推进，再点会建新的 PaymentIntent；换成
  // 「付款确认中」提示（info，role="status"，整页只有这一个）。
  // #3406：状态签同换「Confirming payment」，不再停在「Awaiting payment」。
  // #3423：合计行也换成「Total due (confirming payment)」，整页不再出现
  // 「awaiting payment」（验收标准 1）。
  it("en 待付款、付款回跳等待中：状态签、提示与合计行都是「Confirming payment」，没有 Pay now 按钮", () => {
    const html = renderDetail({
      ...PENDING,
      canPay: true,
      awaitingPaymentConfirmation: true,
    });

    // 状态签存在且唯一（#1101），按元素断言文字：不再是「Awaiting
    // payment」。
    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Confirming payment");
    // 提示存在且唯一：状态签与提示标题同文案，正好各一次（共 2），
    // 再做按钮的否定断言。
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
    expect((html.match(/Confirming payment/g) ?? []).length).toBe(2);
    expect(html).toContain("updates automatically");
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("Pay now");
    // 合计行也换成「付款确认中」（#3423）：三行金额的标签依次是 Job
    // 价格、Service Fee、合计；整页不出现「awaiting payment」。
    const card = priceCard(html, "Job price");
    expect(priceRows(card).map((row) => row[0])).toEqual([
      "Job price",
      "Service Fee",
      "Total due (confirming payment)",
    ]);
    expect(html.toLowerCase()).not.toContain("awaiting payment");
  });

  it("zh-CN 待付款、付款回跳等待中：状态签、提示与合计行都是「付款确认中」，没有「去付款」按钮", () => {
    const html = renderDetail(
      { ...PENDING, canPay: true, awaitingPaymentConfirmation: true },
      "zh-CN",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("付款确认中");
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
    // 状态签、提示标题、合计行「合计（付款确认中）」各一次（共 3）。
    expect((html.match(/付款确认中/g) ?? []).length).toBe(3);
    expect(html).toContain("无需手动刷新");
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("去付款");
    // 英文文案不出现（字典按语言取，不串）。
    expect(textsOf(html, "a")).not.toContain("Pay now");
    // 合计行换成「合计（付款确认中）」（#3423），整页不出现「待付款」。
    expect((html.match(/合计（付款确认中）/g) ?? []).length).toBe(1);
    expect(html).not.toContain("待付款");
  });

  // #3547：轮询计满（webhook 一直没到）后 isConfirmingPayment 变 false，
  // 合计行与状态签要一起回到「待付款」，Pay now 重新出现。合计行若改回
  // 只看 loader 的 awaitingPaymentConfirmation，这两条用例会变红（合计
  // 行停在「付款确认中」）。
  it("en 待付款、轮询计满：合计行与状态签一起回到「Awaiting payment」，Pay now 重新出现", () => {
    poll.attempts = PAYMENT_POLL_MAX_ATTEMPTS;
    const html = renderDetail({
      ...PENDING,
      canPay: true,
      awaitingPaymentConfirmation: true,
    });

    // 状态签回到待付款：恰好 1 个，按元素断言文字（#1101）。
    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Awaiting payment");
    // 合计行回到「Total due (awaiting payment)」：三行金额的标签依次是
    // Job 价格、Service Fee、合计。
    const card = priceCard(html, "Job price");
    expect(priceRows(card).map((row) => row[0])).toEqual([
      "Job price",
      "Service Fee",
      "Total due (awaiting payment)",
    ]);
    // 付款按钮重新出现：恰好 1 个，在价格卡里。
    const links = payLinks(html);
    expect(links).toHaveLength(1);
    expect(card).toContain(links[0]!);
    expect(links[0]).toMatch(/^<a\b[^>]*>Pay now<\/a>$/);
    // 三处一致之后，确认中的一面全部退场：没有 role="status" 提示条，
    // 也没有任何大小写形式的「confirming payment」（合计行改回只看
    // loader 布尔值时这里变红）。
    expect(html.match(/role="status"/g) ?? []).toHaveLength(0);
    expect(html.toLowerCase()).not.toContain("confirming payment");
  });

  it("zh-CN 待付款、轮询计满：合计行与状态签一起回到「待付款」，「去付款」重新出现", () => {
    poll.attempts = PAYMENT_POLL_MAX_ATTEMPTS;
    const html = renderDetail(
      { ...PENDING, canPay: true, awaitingPaymentConfirmation: true },
      "zh-CN",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("待付款");
    const card = priceCard(html, "工单价格");
    expect(priceRows(card).map((row) => row[0])).toEqual([
      "工单价格",
      "平台服务费",
      "合计（待付款）",
    ]);
    const links = payLinks(html);
    expect(links).toHaveLength(1);
    expect(card).toContain(links[0]!);
    expect(links[0]).toMatch(/^<a\b[^>]*>去付款<\/a>$/);
    // 确认中的一面全部退场：没有提示条、没有任何「付款确认中」。
    expect(html.match(/role="status"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain("付款确认中");
    // 英文文案不出现（字典按语言取，不串）。
    expect(textsOf(html, "a")).not.toContain("Pay now");
  });

  // #2809：以 Organization 名义发布（publishedBy 有值）的待付款单，平台
  // 对 Organization 绑定的付款方式离线扣款（ADR 0010），等 webhook（约
  // 1 秒）的期间状态签换成「付款处理中」并显示 info 提示，页面自动轮询
  // 到状态推进；不出现「Awaiting payment」也没有付款按钮（付款页对
  // Organization 名义的单一律 404）。
  it("en Organization 名义待付款（orgChargeProcessing）：状态签是「Processing payment」+ info 提示，没有 Awaiting payment", () => {
    const html = renderDetail({ ...PENDING, orgChargeProcessing: true });

    // 状态签存在且唯一（#1101），再按元素断言文字——状态签不再回落
    // 「Awaiting payment」。
    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Processing payment");
    expect(badgeText(badge[0]!)).not.toContain("Awaiting payment");
    // info 提示存在且唯一（Alert info 用 role="status"），标题正文按
    // 元素各出现一次。
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
    expect((html.match(/Charging the Organization/g) ?? []).length).toBe(1);
    expect(html).toContain("updates automatically");
    // 没有指向付款页的链接（付款页对 Organization 名义的单一律 404）。
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("Pay now");
    // 合计行也换成「付款处理中」：整页不出现「awaiting payment」（验收
    // 标准 1），三行金额的标签依次是 Job 价格、Service Fee、合计。
    const card = priceCard(html, "Job price");
    expect(priceRows(card).map((row) => row[0])).toEqual([
      "Job price",
      "Service Fee",
      "Total due (processing payment)",
    ]);
    expect(html.toLowerCase()).not.toContain("awaiting payment");
  });

  it("zh-CN Organization 名义待付款：状态签是「付款处理中」+「正在扣款」提示，没有「待付款」", () => {
    const html = renderDetail(
      { ...PENDING, orgChargeProcessing: true },
      "zh-CN",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("付款处理中");
    expect(badgeText(badge[0]!)).not.toContain("待付款");
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
    expect((html.match(/正在扣款/g) ?? []).length).toBe(1);
    expect(html).toContain("正在向企业的付款方式扣款");
    expect(html).toContain("稍后自动更新");
    expect(payLinks(html)).toHaveLength(0);
    expect(textsOf(html, "a")).not.toContain("去付款");
    // 合计行换成「合计（付款处理中）」，整页不出现「待付款」。
    expect((html.match(/合计（付款处理中）/g) ?? []).length).toBe(1);
    expect(html).not.toContain("待付款");
  });

  // 回归（#2809）：个人发布的待付款单（publishedBy 没有）不受影响，
  // 状态签仍是「Awaiting payment」，「去付款」按钮照常。
  it("en 个人待付款（orgChargeProcessing false）：状态签仍是 Awaiting payment，Pay now 照常", () => {
    const html = renderDetail({ ...PENDING, canPay: true });

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Awaiting payment");
    expect(html).not.toContain("Processing payment");
    expect(html.match(/role="status"/g) ?? []).toHaveLength(0);
    expect(payLinks(html)).toHaveLength(1);
  });

  it("en 待付款、非回跳打开（awaitingPaymentConfirmation false）：没有确认提示，Pay now 照常", () => {
    const html = renderDetail({ ...PENDING, canPay: true });

    expect(html.match(/role="status"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain("Confirming payment");
    expect(payLinks(html)).toHaveLength(1);
  });

  it("en 待付款：三行依次是付款记录的 Job 价格、Service Fee 和合计，合计标签是「Total due (awaiting payment)」；页面不出现 NZ$0.00", () => {
    const html = renderDetail(PENDING);
    const card = priceCard(html, "Job price");

    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$300.00"],
      ["Service Fee", "NZ$15.00"],
      ["Total due (awaiting payment)", "NZ$315.00"],
    ]);
    expect(html).not.toContain("NZ$0.00");
  });

  it("en 支付失败：三行依次是付款记录的 Job 价格、Service Fee 和合计，合计标签是「Total (not charged)」；页面不出现 NZ$0.00", () => {
    const html = renderDetail(FAILED);
    const card = priceCard(html, "Job price");

    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$500.00"],
      ["Service Fee", "NZ$25.00"],
      ["Total (not charged)", "NZ$525.00"],
    ]);
    expect(html).not.toContain("NZ$0.00");
  });

  it.each(POSTED_STATUSES)("en %s：合计标签照旧是「Total due」，不带「待付款」「未扣款」括注", (status) => {
    const html = renderDetail({ ...DETAIL, ...noEntry, status });
    const card = priceCard(html, "Job price");

    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$129.00"],
    ]);
  });

  it("zh-CN 待付款：三行金额同上，合计标签是「合计（待付款）」", () => {
    const html = renderDetail(PENDING, "zh-CN");
    const card = priceCard(html, "工单价格");

    expect(priceRows(card)).toEqual([
      ["工单价格", "NZ$300.00"],
      ["平台服务费", "NZ$15.00"],
      ["合计（待付款）", "NZ$315.00"],
    ]);
    expect(html).not.toContain("NZ$0.00");
  });

  it("zh-CN 支付失败：三行金额同上，合计标签是「合计（未扣款）」", () => {
    const html = renderDetail(FAILED, "zh-CN");
    const card = priceCard(html, "工单价格");

    expect(priceRows(card)).toEqual([
      ["工单价格", "NZ$500.00"],
      ["平台服务费", "NZ$25.00"],
      ["合计（未扣款）", "NZ$525.00"],
    ]);
    expect(html).not.toContain("NZ$0.00");
  });

  it.each(POSTED_STATUSES)("zh-CN %s：合计标签照旧是「合计应付」", (status) => {
    const html = renderDetail({ ...DETAIL, ...noEntry, status }, "zh-CN");
    const card = priceCard(html, "工单价格");

    expect(priceRows(card)).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$9.00"],
      ["合计应付", "NZ$129.00"],
    ]);
  });
});

// 支付失败单的隐藏卡（#1414，#695 决定 Q2=A）：提示、「从我的单里隐藏」
// 按钮（name="intent" value="hide"）、去发布页的链接。open /
// pendingPayment / cancelled 与已隐藏（canHide false）的单都不显示按钮。
describe("/requester/jobs/:jobId 渲染：支付失败单的隐藏卡（#1414）", () => {
  /** 支付失败单：付款记录 price 50000 / fee 2500（照上面 FAILED 的口径）。 */
  const FAILED: DetailData = {
    ...DETAIL,
    canEdit: false,
    canCancel: false,
    status: "paymentFailed",
    jobPriceCents: 50_000,
    serviceFeeCents: 2_500,
    publishServiceFeeCents: 2_500,
  };

  /** 全页里 name="intent" value="hide" 的提交按钮文字列表：按元素断言
   *  文案与个数，不在整页里搜字（#1101）。属性顺序不固定，先抓 button
   *  开标签再同时认 name 与 value。 */
  function hideButtons(html: string): string[] {
    return [
      ...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g),
    ]
      .filter(
        ([tag]) =>
          tag!.includes('name="intent"') && tag!.includes('value="hide"'),
      )
      .map((m) => m[2]!);
  }

  /** 隐藏卡（含 value="hide" 按钮的 Card 段）：提示按卡断言——外壳导航
   *  本就有指向发布页的链接，不能在整页数（#1101）。 */
  function hideCard(html: string): string {
    const card = cardContents(html).find((c) => c.includes('value="hide"'));
    expect(card).toBeDefined();
    return card!;
  }

  /** 隐藏卡里「去发布页」的链接（href + 文字）：紧跟在隐藏按钮的
   *  </form> 之后。外壳导航也有指向发布页的链接，只能按「与隐藏按钮
   *  相邻」定位，不在整页数（#1101）。 */
  function newJobLinkOf(
    html: string,
    buttonText: string,
  ): { href: string; text: string } | undefined {
    const m = html.match(
      new RegExp(
        `<button[^>]*>${buttonText}</button></form><a[^>]*href="([^"]*)"[^>]*>([^<]*)</a>`,
      ),
    );
    return m === null ? undefined : { href: m[1]!, text: m[2]! };
  }

  it("en 支付失败未隐藏：提示与按钮在同一张卡里，按钮唯一、链接指向发布页", () => {
    const html = renderDetail({ ...FAILED, canHide: true });

    // 按钮存在且唯一，名字按元素断言（先于其他用例的否定断言）。
    expect(hideButtons(html)).toEqual(["Hide from my jobs"]);
    // 提示按元素断言（<p> 无子元素，textsOf 取到全文），且与按钮同一张卡。
    const hint =
      "Payment failed. This job is read-only — publish a new job to continue.";
    expect(textsOf(html, "p").filter((t) => t === hint)).toHaveLength(1);
    expect(hideCard(html)).toContain(hint);
    // 去发布页的链接（按钮旁边的那个）指向发布页、文案按元素断言；
    // 不带 ?from=（预填只认本人的过期单，canRepublish 口径）。
    expect(newJobLinkOf(html, "Hide from my jobs")).toEqual({
      href: "/requester/jobs/new",
      text: "Publish a new job",
    });
  });

  it("zh-CN 支付失败未隐藏：提示与按钮都是中文文案", () => {
    const html = renderDetail({ ...FAILED, canHide: true }, "zh-CN");

    expect(hideButtons(html)).toEqual(["从我的单里隐藏"]);
    const hint = "支付失败，这张单只读；要继续请重新发布一张新单。";
    expect(textsOf(html, "p").filter((t) => t === hint)).toHaveLength(1);
    expect(hideCard(html)).toContain(hint);
    expect(newJobLinkOf(html, "从我的单里隐藏")).toEqual({
      href: "/requester/jobs/new",
      text: "发布新单",
    });
    // 英文文案不出现（字典按语言取，不串）。
    expect(textsOf(html, "button")).not.toContain("Hide from my jobs");
  });

  it.each([
    { label: "en", lang: "en" as Lang, text: "This job can no longer be hidden. Refresh the page." },
    { label: "zh-CN", lang: "zh-CN" as Lang, text: "这张单现在不能隐藏，请刷新页面。" },
  ])(
    "$label 隐藏撞上状态变化（409 conflict + intent=hide）：alert 是 hideConflict 的文案，不落到通用的 editConflict",
    ({ lang, text }) => {
      const html = renderDetail(
        { ...FAILED, canHide: false },
        lang,
        { conflict: true, intent: "hide" },
      );

      // 页面先有 alert（目标存在），再断言它恰好是 hideConflict 那条。
      expect(alertTexts(html)).toContain(text);
      expect(alertTexts(html)).not.toContain(
        "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
      );
    },
  );

  it.each([
    { label: "open", override: { status: "open" as BadgeStatus } },
    {
      label: "pendingPayment",
      override: {
        status: "pendingPayment" as BadgeStatus,
        jobPriceCents: 30_000,
        serviceFeeCents: 1_500,
        publishServiceFeeCents: 1_500,
      },
    },
    { label: "cancelled", override: { status: "cancelled" as BadgeStatus } },
  ])(
    "en 状态不是 paymentFailed（$label）也不显示按钮：canHide 只认 paymentFailed",
    ({ override }) => {
      const html = renderDetail({ ...FAILED, ...override, canHide: false });

      expect(hideButtons(html)).toEqual([]);
    },
  );

  it("en 已隐藏的支付失败单（canHide false）不显示按钮，页面照常打开", () => {
    const html = renderDetail({ ...FAILED, canHide: false });

    // 否定断言之前先确认页面渲染了状态徽章（#1101）。
    expect(textsOf(html, "span").length).toBeGreaterThan(0);
    expect(hideButtons(html)).toEqual([]);
    expect(textsOf(html, "a")).not.toContain("Publish a new job");
    expect(textsOf(html, "p")).not.toContain(
      "Payment failed. This job is read-only — publish a new job to continue.",
    );
  });
});

describe("/requester/jobs/:jobId 渲染：内容翻译（#807，en）", () => {
  /** 中文原文的 hydration（阅读者 en，原文 zh-CN）；带不带译文两个用例
   *  共用（没有译文的用例不传 translated* 字段）。 */
  const CHINESE: DetailData = {
    ...DETAIL,
    title: "花园整理",
    description: { text: "修剪草坪并运走", lang: "zh-CN" },
  };

  /** 描述卡（唯一含「Description」<h2> 的 Card）的 HTML 段：标记与
   *  「Show original」按字段断言（#3373）时限定在这段里，不被标题下方
   *  的展开区、验收区干扰；先证明存在且唯一再做否定断言（#1101）。 */
  function descriptionCard(html: string): string {
    const cards = cardContents(html).filter((card) =>
      card.includes(">Description</h2>"),
    );
    expect(cards).toHaveLength(1);
    return cards[0]!;
  }

  /** PageHeader 的 h1 内容（页面上唯一的 <h1>）。 */
  function h1Of(html: string): string {
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1];
    expect(h1).toBeDefined();
    return h1!;
  }

  it("两者都有译文：标题与描述各自带标记，原标题与原描述分别在各自的「查看原文」里", () => {
    const html = renderDetail({
      ...CHINESE,
      translatedTitle: "Garden tidy-up",
      translatedDescription: "Mow the lawn and take it away",
    });

    // 标题位只放译文纯文本（PageHeader 的 h1 里放不了块级元素），
    // 机翻标记在 h1 里；原标题由标题下方自己的「Show original」展开。
    const h1 = h1Of(html);
    expect(h1).toContain("Garden tidy-up");
    expect(h1).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );

    // 描述字段独立判断：描述卡有自己的标记和「查看原文」，原文在展开区。
    const card = descriptionCard(html);
    expect(card).toContain("Mow the lawn and take it away");
    expect(card).toContain("修剪草坪并运走");
    expect(card.match(/>Machine translated</g) ?? []).toHaveLength(1);
    expect(card).toContain("Show original");
    expect(card.indexOf("Show original")).toBeLessThan(
      card.indexOf("修剪草坪并运走"),
    );
  });

  it("没有译文：标题与描述显示原文，无标记、无「查看原文」", () => {
    const html = renderDetail(CHINESE);

    expect(html).toContain("花园整理");
    expect(html).toContain("修剪草坪并运走");
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });

  // #3303（JOB-052）：标题经机器翻译时，PageHeader 的 h1 里也要有
  // Machine translated 标记（与描述等其他机翻字段一致），不能只靠描述区
  // 的 TranslatedText。
  // #3373：标记按字段判断——描述没有译文时只显示原文，不再挂着标题的
  // 标记和「Show original」被误读成描述是机翻；原标题改收进标题下方
  // 自己的展开区（在描述卡之外）。
  it("只有标题有译文：h1 带标记、标题下方展开原标题，描述卡只有原文、无标记无「Show original」", () => {
    const html = renderDetail({ ...CHINESE, translatedTitle: "Garden tidy-up" });

    const h1 = h1Of(html);
    expect(h1).toContain("Garden tidy-up");
    expect(h1).toContain("Machine translated");
    // 原标题没有丢：标题的「Show original」仍在，展开区在标题下方。
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );

    // 描述没有译文：描述卡显示原文，不带标题的标记，也没有「Show
    // original」和展开区（限定在描述卡里断言，标题的展开区不算）。
    const card = descriptionCard(html);
    expect(card).toContain("修剪草坪并运走");
    expect(card).not.toContain("Machine translated");
    expect(card).not.toContain("Show original");
    expect(card).not.toContain("<details");
  });

  // #3303（CAN-037）：中文界面下 Organization 名义的单，时间窗卡的标签
  // 是「企业」，不出现英文「Organization」。
  it("中文：Organization 名义的单，时间窗卡标签是「企业」，不含英文「Organization」", () => {
    const html = renderDetail(
      { ...DETAIL, organizationName: "绿茵园艺有限公司" },
      "zh-CN",
    );

    const windowCard = cardContents(html).find((card) =>
      card.includes("9 Jan 2027, 9:00 am – 11:00 am"),
    );
    expect(windowCard).toBeDefined();
    // 否定断言之前先确认目标存在且唯一（#1101）。
    expect(windowCard!.match(/>企业</g) ?? []).toHaveLength(1);
    expect(windowCard).toContain("绿茵园艺有限公司");
    expect(windowCard).not.toContain("Organization");
  });

  it("完工说明有译文：验收区显示译文，「查看原文」里是原说明", () => {
    const html = renderDetail({
      ...CHINESE,
      translatedTitle: "Garden tidy-up",
      translatedDescription: "Mow the lawn and take it away",
      acceptance: {
        ...ACCEPTANCE,
        noteText: "全部完成",
        translatedNoteText: "All done.",
      },
    });

    expect(html).toContain("All done.");
    expect(html).toContain("Show original");
    expect(html).toContain("全部完成");
  });
});

describe("/requester/jobs/:jobId 渲染：验收区（#239，en）", () => {
  const PENDING: DetailData = {
    ...DETAIL,
    status: "evidenceSubmitted",
    canEdit: false,
    canCancel: false,
    acceptance: ACCEPTANCE,
  };

  it("待验收：开工前 / 完工后照片两栏并排、说明与确认按钮都在，照片显示「未提供定位」", () => {
    const html = renderDetail(PENDING);

    expect(html).toContain("Review and accept");
    // 两个照片栏各带标题（requester.jobDetail.acceptance.before / .after）。
    expect(html).toContain("Before start");
    expect(html).toContain("After completion");
    expect(html).toContain("Completion note");
    expect(html).toContain("All done.");
    expect(html).toContain("Confirm acceptance");
    // 照片 src 用的 /photos/<ref>；合并后的 Check-in 照片 2 张、完工
    // 照片 2 张，各出现一次。
    expect(html.match(/src="\/photos\/before-[12]"/g)).toHaveLength(2);
    expect(html.match(/src="\/photos\/evidence-[12]"/g)).toHaveLength(2);
    // 两栏并排（#407）：外层容器是 grid gap-4 sm:grid-cols-2，里面先后是
    // 「开工前」「完工后」两个 section，各带 <h3> 标题。
    expect(html).toMatch(
      /<div class="grid gap-4 sm:grid-cols-2"><section aria-label="Before start"><h3[^>]*>Before start<\/h3>(?:(?!<\/section>)[\s\S])*<\/section><section aria-label="After completion"><h3[^>]*>After completion<\/h3>(?:(?!<\/section>)[\s\S])*<\/section><\/div>/,
    );
    // 栏内单列：sm:grid-cols-2 只出现在外层一次，栏内不再叠一层两列。
    expect(html.match(/sm:grid-cols-2/g)).toHaveLength(1);
    // 没有定位的照片对 Requester 显示「未提供定位」（#49 决定 4）。#412：
    // 照片带拍摄时间时水印是「拍摄时间 · 未提供定位」（奥克兰时区），
    // 旧数据没有拍摄时间的（before-1）只显示「未提供定位」。四张照片
    // 各一条水印，按元素断言完整文字。
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "Location not provided",
      "/photos/before-2": "9 Dec 2026, 9:30 pm · Location not provided",
      "/photos/evidence-1": "9 Dec 2026, 9:45 pm · Location not provided",
      "/photos/evidence-2": "9 Dec 2026, 9:45 pm · Location not provided",
    });
  });

  it("待验收、照片有定位：水印仍是定位里的采集时间与坐标，照片自己的拍摄时间不出现在文字里", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInLocation: {
          lat: -36.85,
          lng: 174.7633,
          accuracyM: 12,
          capturedAt: "2026-12-09T07:00:00.000Z",
        },
        // 定位核对行（#1901）与定位同源：loader 会按 Job 坐标算出
        // 精确距离，夹具放两条 exact 保持一致。
        checkInDistance: { kind: "exact", meters: 320, mismatch: false },
        evidenceLocation: {
          lat: -36.8491,
          lng: 174.764,
          accuracyM: 30,
          capturedAt: "2026-12-09T08:00:00.000Z",
        },
        evidenceDistance: { kind: "exact", meters: 1200, mismatch: true },
      },
    });

    // 两张 Check-in 照片共用签到定位、两张完工照片共用提交定位；定位的
    // 采集时间（8:00 pm / 9:00 pm）和照片拍摄时间（9:30 / 9:45 pm）不同，
    // 水印用的是前者。
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "9 Dec 2026, 8:00 pm · -36.8500, 174.7633 ±12 m",
      "/photos/before-2": "9 Dec 2026, 8:00 pm · -36.8500, 174.7633 ±12 m",
      "/photos/evidence-1": "9 Dec 2026, 9:00 pm · -36.8491, 174.7640 ±30 m",
      "/photos/evidence-2": "9 Dec 2026, 9:00 pm · -36.8491, 174.7640 ±30 m",
    });
  });

  // 定位核对行（#1901，ADR 0017）：两栏照片下各一条，距离与状态由
  // loader 算好下发，这里断言各状态的渲染（判定本身在
  // app/core/location-check.test.ts）。
  it("定位核对：两栏显示精确距离，没超 500 米不加 Location Mismatch 标记", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "exact", meters: 320, mismatch: false },
        evidenceDistance: { kind: "exact", meters: 480, mismatch: false },
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    expect(card).toContain("320 m away");
    expect(card).toContain("480 m away");
    expect(card.match(/>Location Mismatch<\/span>/g)).toBeNull();
  });

  it("定位核对：超 500 米的两栏加 Location Mismatch 标记，满 1 km 换算成一位小数", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "exact", meters: 499, mismatch: false },
        evidenceDistance: { kind: "exact", meters: 1200, mismatch: true },
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    expect(card).toContain("499 m away");
    expect(card).toContain("1.2 km away");
    // 标记是徽章（warning 色的 span），恰好一条（只在完工栏）。
    expect(card.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
  });

  // #1901 review：送货单完工对比的是送达地址、取货对比取货地址，距离行
  // 不提对比点（不能写成「距 Job 地址」误导 Requester）。
  it("定位核对：送货单完工栏的精确距离不提对比点（对比的是送达地址）", () => {
    const html = renderDetail({
      ...PENDING,
      isDelivery: true,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "exact", meters: 320, mismatch: false },
        evidenceDistance: { kind: "exact", meters: 1200, mismatch: true },
      },
    });
    const after = afterColumnOf(
      acceptanceCardOf(html, "Review and accept"),
      "After completion",
    );

    expect(after).toContain(">1.2 km away<");
    expect(after.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
    expect(after).not.toContain("job address");
  });

  it("定位核对：没有精确坐标显示按 suburb 的估算（约 X km），不出现 Mismatch 标记", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "estimate", km: 8 },
        evidenceDistance: { kind: "estimate", km: "<1" },
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    expect(card).toContain("about 8 km (estimated by suburb)");
    expect(card).toContain("about &lt;1 km (estimated by suburb)");
    expect(card).not.toMatch(/ k?m away</);
    expect(card.match(/>Location Mismatch<\/span>/g)).toBeNull();
  });

  it("定位核对：没有定位只显示照片水印的「未提供定位」，距离行不重复渲染；连中心点都查不到（unknown）同样不渲染", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "noLocation" },
        evidenceDistance: { kind: "unknown" },
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    // 水印照常显示（先确认目标在，#1101），距离行不渲染。
    expect(watermarkTexts(html)["/photos/before-1"]).toBe(
      "Location not provided",
    );
    // 从未提供定位的距离行按元素断言：一条都没有（#1101）。
    expect(distanceRowTexts(card)).toEqual([]);
    expect(card).not.toMatch(/ k?m away</);
    expect(card).not.toContain("(estimated by suburb)");
    expect(card).not.toContain("Location Mismatch");
  });

  // 定位已按保留期清理（#3325 第 7 项，4/4）：坐标删了、距离档还在。
  // 水印与距离行显示同一段档位文案；unavailable 没有档位、共用纯清理
  // 文案；从未提供定位的栏不受影响。
  it("定位已清理且有距离档（#3325）：两栏的水印与距离行各显示同一档位文案", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "purged", band: "within500m" },
        checkInLocationBand: "within500m",
        evidenceDistance: { kind: "purged", band: "beyond2km" },
        evidenceLocationBand: "beyond2km",
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    // 水印：before-1 是旧数据没有拍摄时间，只显示档位文案；evidence-1
    // 带拍摄时间，前缀「拍摄时间 · 」。
    const texts = watermarkTexts(html);
    expect(texts["/photos/before-1"]).toBe(
      "Within 500 m (location purged per retention policy)",
    );
    expect(texts["/photos/evidence-1"]).toBe(
      "9 Dec 2026, 9:45 pm · Over 2 km (location purged per retention policy)",
    );
    // 距离行恰好两条，文案与各自水印同一段档位文案。
    expect(distanceRowTexts(card)).toEqual([
      "Within 500 m (location purged per retention policy)",
      "Over 2 km (location purged per retention policy)",
    ]);
  });

  it("定位已清理、档位 unavailable（#3325）：水印与距离行显示「Location purged per retention policy」，从未提供的栏仍是「未提供定位」且不渲染距离行", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "purged", band: "unavailable" },
        checkInLocationBand: "unavailable",
        evidenceDistance: { kind: "noLocation" },
        evidenceLocationBand: undefined,
      },
    });
    const card = acceptanceCardOf(html, "Review and accept");

    // 签到栏（已清理、unavailable）：水印与距离行都是纯清理文案。
    expect(watermarkTexts(html)["/photos/before-1"]).toBe(
      "Location purged per retention policy",
    );
    expect(distanceRowTexts(card)).toEqual([
      "Location purged per retention policy",
    ]);
    // 完工栏（从未提供定位）：水印仍是「未提供定位」（evidence-1 带拍摄
    // 时间），距离行不渲染（上面 toEqual 已锁整卡只有一条）。
    expect(watermarkTexts(html)["/photos/evidence-1"]).toBe(
      "9 Dec 2026, 9:45 pm · Location not provided",
    );
  });

  it("已验收（acceptance: null）：验收区与「确认验收」按钮都不渲染", () => {
    const html = renderDetail({ ...DETAIL, status: "accepted", canEdit: false, canCancel: false });

    expect(html).not.toContain("Confirm acceptance");
    expect(html).not.toContain("Before start");
    expect(html).not.toContain("/photos/");
    // 状态徽章换成「已验收」（common.status.accepted）。
    expect(html).toContain("Accepted");
  });

  it("409（actionData.conflict）：显示字典错误文案，不显示 Core 的英文 message", () => {
    const html = renderDetail(PENDING, "en", { conflict: true });

    expect(html).toContain(
      "This job can no longer be accepted here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("cannot be accepted by requester");
  });

  it("409 后 loader 重读成已验收（acceptance: null）：冲突文案仍然显示（PR #370 review）", () => {
    // 真实流程：409 时 shouldRevalidate 强制重读，状态已不是待验收，
    // 验收区消失；冲突文案不能跟着验收区一起消失。
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false, canCancel: false },
      "en",
      { conflict: true },
    );

    expect(html).toContain(
      "This job can no longer be accepted here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("Confirm acceptance");
  });

  it("待验收（canReject）：验收卡里有打回表单（标题、理由框、多选照片、multipart 提交）（#768）", () => {
    const html = renderDetail(PENDING);
    // multipart 表单 + 隐藏 intent=reject（文件输入必须放在 multipart
    // 表单里，action 才读得到照片）。
    const form = rejectFormHtml(html);
    expect(form).toBeDefined();

    expect(textsOf(form!, "h3")).toEqual([
      "Not satisfied? Reject and ask for rework",
    ]);
    expect(form).toContain('name="intent" value="reject"');
    // 页面过期防护（#990）：带回页面加载时的打回条数。
    expect(form).toMatch(
      /<input type="hidden" name="rejectionCount" value="0"\/>/,
    );
    // 第一轮没有 Dispute 说明段。
    expect(textsOf(form!, "p")).toEqual([]);
    // 理由：单行 input（#990：textarea 里回车换行会被 400），长度上限
    // 500（MAX_REJECTION_REASON_LENGTH）。
    expect(form).not.toContain("<textarea");
    const reasonInput = form!.match(/<input[^>]* name="reason"[^>]*\/>/)?.[0];
    expect(reasonInput).toContain('maxLength="500"');
    // 不带 type（默认 text 单行），也不是隐藏 / 文件控件。
    expect(reasonInput).not.toContain("type=");
    // 照片：多选、只收图片（属性顺序与 JSX 不同，分开断言）。
    expect(form).toMatch(/<input[^>]*type="file"[^>]*name="photos"/);
    expect(form).toContain('multiple=""');
    expect(form).toContain('accept="image/*"');
    expect(textsOf(form!, "label")).toEqual([
      "Reason for the rejection",
      "Photos of the issue",
    ]);
    expect(textsOf(form!, "button")).toEqual(["Reject and request rework"]);
  });

  it("第二轮（rejectionRound=dispute）：标题、说明与按钮都是 Dispute 文案，不再写返工（#990）", () => {
    const html = renderDetail({
      ...PENDING,
      acceptance: {
        ...ACCEPTANCE,
        rejectionRound: "dispute",
        rejectionCount: 1,
      },
    });
    const form = rejectFormHtml(html);
    expect(form).toBeDefined();

    expect(textsOf(form!, "h3")).toEqual(["Dispute this work"]);
    expect(textsOf(form!, "p")).toEqual([
      "This job has already been sent back for rework once. Submitting again opens a Dispute and an Operator will decide. No payout is released until then.",
    ]);
    expect(textsOf(form!, "button")).toEqual(["Open a Dispute"]);
    expect(form).toMatch(
      /<input type="hidden" name="rejectionCount" value="1"\/>/,
    );
    expect(form).not.toContain("rework</button>");
  });

  it("打回的 400（reason tooLong）：理由字段下内联显示错误，理由框 aria-invalid、照片字段不带（#768）", () => {
    const html = renderDetail(PENDING, "en", {
      fieldErrors: { reason: "tooLong" },
    });

    expect(html).toContain("The reason must be 500 characters or fewer.");
    // 错误出现在打回表单里（标题之后）。
    expect(
      html.indexOf("The reason must be 500 characters or fewer."),
    ).toBeGreaterThan(html.indexOf("Not satisfied? Reject and ask for rework"));
    // 只有理由框带 aria-invalid（照片字段没报错）。
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(html.match(/<input[^>]* name="reason"[^>]*\/>/)?.[0]).toContain(
      'aria-invalid="true"',
    );
  });

  it("打回的 400（photo tooMany）：照片字段下内联显示共用文案，照片控件 aria-invalid（#768）", () => {
    const html = renderDetail(PENDING, "en", {
      fieldErrors: { photo: "tooMany" },
    });

    // 照片错误码与 Worker 完工表复用同一组键（worker.assignment.error.photo.*）。
    expect(html).toContain("At most 10 photos.");
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(
      html.match(/<input[^>]*type="file"[^>]*aria-invalid="true"/),
    ).toBeTruthy();
  });

  // #3254：魔数认不出（伪装 image/png 的文本）→ notImage，文案与
  // Credential 的 photoNotImage 一致，不再是含糊的「照片字段无效」。
  it("打回的 400（photo notImage，en）：照片字段显示 JPG/PNG/WebP/HEIC 文案，不是「照片字段无效」（#3254）", () => {
    const html = renderDetail(PENDING, "en", {
      fieldErrors: { photo: "notImage" },
    });

    expect(html).toContain(
      "The file must be a JPG, PNG, WebP or HEIC image.",
    );
    expect(html).not.toContain("The photo field is invalid.");
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it("打回的 400（photo notImage，zh-CN）：照片字段显示中文新文案（#3254）", () => {
    const html = renderDetail(PENDING, "zh-CN", {
      fieldErrors: { photo: "notImage" },
    });

    expect(html).toContain("文件必须是 JPG、PNG、WebP 或 HEIC 图片。");
    expect(html).not.toContain("照片字段无效。");
  });

  it("打回的 409（conflict + intent=reject）：显示打回专用冲突文案，不是 accept 的（#768）", () => {
    const html = renderDetail(PENDING, "en", {
      conflict: true,
      intent: "reject",
    });

    expect(html).toContain(
      "This job can no longer be rejected here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can no longer be accepted here");
  });
});

/** 已验收（accepted）的整页数据（#2437）：验收区已随 acceptance 为
 * null 消失，只读完工凭证块显示。 */
const ACCEPTED: DetailData = {
  ...DETAIL,
  status: "accepted",
  canEdit: false,
  canCancel: false,
  completionEvidence: COMPLETION_EVIDENCE,
};

/** 含只读凭证块标题的 Card 段：按 Card 断言「块存在且唯一」，避免别的
 * 区块碰巧出现同样的词（#1101：否定断言之前先确认目标定位得到）。 */
function completionEvidenceCardsOf(html: string, title: string): string[] {
  return cardContents(html).filter(
    (card) => headingTagsByName(card, 2, title).length === 1,
  );
}

describe("/requester/jobs/:jobId 渲染：已验收的只读完工凭证（#2437，en）", () => {
  // 待验收的对照数据（写法同验收区 describe 的 PENDING）。
  const PENDING: DetailData = {
    ...DETAIL,
    status: "evidenceSubmitted",
    canEdit: false,
    canCancel: false,
    acceptance: ACCEPTANCE,
  };

  it("已验收：只读块恰好一个，标题按 <h2> 断言，两栏照片张数与说明都在", () => {
    const html = renderDetail(ACCEPTED);

    // 只读块存在且唯一（先定位，再做否定断言）。
    const blocks = completionEvidenceCardsOf(html, "Completion evidence");
    expect(blocks).toHaveLength(1);
    // 两栏小标题沿用验收卡的文案（acceptance.before / .after / .note）。
    expect(html).toContain("Before start");
    expect(html).toContain("After completion");
    expect(html).toContain("Completion note");
    // 张数与 loader 下发一致：开工前 1 张、完工 2 张，各出现一次。
    expect(html.match(/src="\/photos\/before-1"/g)).toHaveLength(1);
    expect(html.match(/src="\/photos\/evidence-[12]"/g)).toHaveLength(2);
    expect(html).toContain("All done.");
    // 水印沿用（拍摄时间 + 未提供定位）：开工前照片是旧数据没有拍摄
    // 时间，只显示「未提供定位」。
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "Location not provided",
      "/photos/evidence-1": "9 Dec 2026, 9:45 pm · Location not provided",
      "/photos/evidence-2": "9 Dec 2026, 9:45 pm · Location not provided",
    });
    // 只读块没有验收卡的距离行（ADR 0017：距离只在验收时核对）。
    expect(blocks[0]).not.toMatch(/ k?m away</);
    expect(blocks[0]).not.toContain("Location Mismatch");
  });

  it("已验收：块里没有确认验收按钮和打回表单", () => {
    const html = renderDetail(ACCEPTED);

    // 先断言只读块存在且唯一（#1101），再断言页面里没有任何验收 /
    // 打回操作。
    expect(completionEvidenceCardsOf(html, "Completion evidence")).toHaveLength(
      1,
    );
    expect(buttonTagsByName(html, "Confirm acceptance")).toEqual([]);
    expect(rejectFormHtml(html)).toBeUndefined();
  });

  it("待验收：验收卡存在且唯一，「完工凭证」只读块不出现", () => {
    const html = renderDetail(PENDING);

    // 先断言验收卡存在且唯一，再断言只读块不存在。
    const acceptanceCards = cardContents(html).filter(
      (card) => headingTagsByName(card, 2, "Review and accept").length === 1,
    );
    expect(acceptanceCards).toHaveLength(1);
    expect(completionEvidenceCardsOf(html, "Completion evidence")).toEqual([]);
  });

  // 定位已按保留期清理（#3325 第 7 项，4/4）：只读块的照片水印显示
  // 距离档，块里仍然没有距离行（ADR 0017：距离行不进只读块）。
  it("已验收、定位已清理：水印显示距离档，块里没有距离行（#3325）", () => {
    const html = renderDetail({
      ...ACCEPTED,
      completionEvidence: {
        ...COMPLETION_EVIDENCE,
        checkInLocationBand: "within500m",
        evidenceLocationBand: "500mTo2km",
      },
    });
    const blocks = completionEvidenceCardsOf(html, "Completion evidence");
    expect(blocks).toHaveLength(1);

    // 水印：before-1 旧数据没有拍摄时间，只显示档位文案；evidence-1 带
    // 拍摄时间，前缀「拍摄时间 · 」。完工照片是 500 米–2 公里档。
    const texts = watermarkTexts(html);
    expect(texts["/photos/before-1"]).toBe(
      "Within 500 m (location purged per retention policy)",
    );
    expect(texts["/photos/evidence-1"]).toBe(
      "9 Dec 2026, 9:45 pm · 500 m–2 km (location purged per retention policy)",
    );
    // 只读块不下发距离行：块内一条 text-sm text-muted-foreground 的
    // 距离行都没有（ADR 0017，按元素断言）。
    expect(distanceRowTexts(blocks[0]!)).toEqual([]);
  });

  it("已验收、从未提供定位：水印仍是「未提供定位」，没有距离行也没有清理文案（#3325）", () => {
    const html = renderDetail(ACCEPTED);

    expect(completionEvidenceCardsOf(html, "Completion evidence")).toHaveLength(
      1,
    );
    expect(watermarkTexts(html)["/photos/before-1"]).toBe(
      "Location not provided",
    );
    expect(html).not.toContain("Location purged per retention policy");
    expect(html).not.toContain("location purged per retention policy");
  });
});

describe("/requester/jobs/:jobId 渲染：已验收的只读完工凭证（#2437，zh-CN）", () => {
  it("已验收：区块标题是「完工凭证」，照片与说明照常显示，没有验收操作", () => {
    const html = renderDetail(ACCEPTED, "zh-CN");

    const blocks = completionEvidenceCardsOf(html, "完工凭证");
    expect(blocks).toHaveLength(1);
    expect(html).toContain("开工前");
    expect(html).toContain("完工后");
    expect(html).toContain("完工说明");
    expect(html.match(/src="\/photos\/before-1"/g)).toHaveLength(1);
    expect(html.match(/src="\/photos\/evidence-[12]"/g)).toHaveLength(2);
    expect(html).toContain("All done.");
    expect(buttonTagsByName(html, "确认验收")).toEqual([]);
    expect(rejectFormHtml(html)).toBeUndefined();
  });
});

describe("/requester/jobs/:jobId 渲染：评分卡（#591，en）", () => {
  it("accepted 未评分：显示评分表单（标题、5 个选项、提交按钮），没有验收按钮", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted",
      canEdit: false,
      canCancel: false,
      canRate: true,
    });

    expect(html).toContain("Rate the worker");
    expect(html).toContain("Submit rating");
    // 5 个分数单选（value 1–5 各一个，hidden intent=rate）。React 渲染
    // 的属性顺序与 JSX 不同（required / class 排在 name 前），正则从
    // name="score" 起匹配。
    expect(html.match(/name="score" value="[1-5]"/g)).toHaveLength(5);
    expect(html).toContain('name="intent" value="rate"');
    // accepted 不是待验收：验收区整块不渲染。
    expect(html).not.toContain("Confirm acceptance");
    expect(html).not.toContain("Before start");
  });

  it("已评分（myRating: 4）：只显示「已评分」与数字，没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted",
      canEdit: false,
      canCancel: false,
      canRate: true,
      myRating: 4,
    });

    // 段落是「Rated」文案 + 数字的两个节点。
    expect(html).toContain("Rated");
    expect(html).toContain('>4</span>');
    expect(html).not.toContain("Rate the worker");
    expect(html).not.toContain('name="intent" value="rate"');
    expect(html.match(/type="radio"/g)).toBeNull();
  });

  it("非 accepted（evidenceSubmitted）：没有评分表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "evidenceSubmitted",
      canEdit: false,
      canCancel: false,
      acceptance: ACCEPTANCE,
    });

    expect(html).not.toContain("Rate the worker");
    expect(html).not.toContain("Submit rating");
    expect(html.match(/type="radio"/g)).toBeNull();
  });

  // #850：Dispute 未结案、只提交裁决（canRate: false、myRating: null，
  // loader 对这两种情形都这么下发）：既不显示表单，也不显示「已评分」。
  it("不可评（canRate: false、myRating: null）：既没有评分表单，也没有「已评分」", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
    });

    expect(html).not.toContain("Rate the worker");
    expect(html).not.toContain("Submit rating");
    expect(html).not.toContain("Rated");
    expect(html.match(/type="radio"/g)).toBeNull();
  });

  it("评分的 409（conflict + intent=rate）：显示评分冲突文案，不显示验收 / 改价的", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false, canCancel: false },
      "en",
      { conflict: true, intent: "rate" },
    );

    expect(html).toContain(
      "This job can no longer be rated here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can no longer be accepted here");
    expect(html).not.toContain("can&#x27;t be changed or cancelled here");
  });

  it("评分的 400（score invalid）：错误在评分卡片内，选项 aria-invalid 且指向错误段落（#850）", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false, canRate: true },
      "en",
      { fieldErrors: { score: "invalid" } },
    );

    expect(html).toContain("Choose a rating from 1 to 5.");
    // 错误出现在评分卡片内（标题之后、卡片之内），不是页面别处。
    expect(html.indexOf("Choose a rating from 1 to 5.")).toBeGreaterThan(
      html.indexOf("Rate the worker"),
    );
    // 5 个选项都带 aria-invalid="true"。
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(5);
    // aria-describedby 指向错误段落的 id（写法同 app/ui/field.test.tsx）。
    const errorId = html.match(/id="([^"]*error[^"]*)"/)?.[1];
    expect(errorId).toBeTruthy();
    const describedBy = [...html.matchAll(/aria-describedby="([^"]*)"/g)].map(
      (match) => match[1],
    );
    expect(describedBy).toHaveLength(5);
    for (const value of describedBy) {
      expect(value.split(" ")).toContain(errorId);
    }
  });
});

describe("/requester/jobs/:jobId 渲染：评分卡（#591，zh-CN）", () => {
  it("accepted 未评分：中文标题与提交按钮；已评分的用 zh-CN 显示数字", () => {
    const formHtml = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false, canRate: true },
      "zh-CN",
    );
    expect(formHtml).toContain("给工人评分");
    expect(formHtml).toContain("提交评分");

    const ratedHtml = renderDetail(
      {
        ...DETAIL,
        status: "accepted",
        canEdit: false,
        canCancel: false,
        canRate: true,
        myRating: 5,
      },
      "zh-CN",
    );
    expect(ratedHtml).toContain("已评分");
    expect(ratedHtml).toContain('>5</span>');
  });
});

describe("/requester/jobs/:jobId 渲染：验收区（#239，zh-CN）", () => {
  const PENDING_ZH: DetailData = {
    ...DETAIL,
    status: "evidenceSubmitted",
    canEdit: false,
    canCancel: false,
    acceptance: ACCEPTANCE,
  };

  it("待验收：中文文案、「未提供定位」与确认按钮都在", () => {
    const html = renderDetail(PENDING_ZH, "zh-CN");

    expect(html).toContain("对比照片并验收");
    expect(html).toContain("开工前");
    expect(html).toContain("完工后");
    expect(html).toContain("完工说明");
    expect(html).toContain("确认验收");
    expect(html).toContain("All done.");
    // 四张照片各一条（2 张 Check-in + 2 张完工，#407），按元素断言完整
    // 文字（#412）：带拍摄时间的照片是「拍摄时间 · 未提供定位」，旧数据
    // 没有拍摄时间的（before-1）只显示「未提供定位」。
    expect(watermarkTexts(html)).toEqual({
      "/photos/before-1": "未提供定位",
      "/photos/before-2": "2026年12月9日 21:30 · 未提供定位",
      "/photos/evidence-1": "2026年12月9日 21:45 · 未提供定位",
      "/photos/evidence-2": "2026年12月9日 21:45 · 未提供定位",
    });
  });

  // 定位已按保留期清理（#3325 第 7 项，4/4）：中文档位文案与水印、
  // 距离行同源。
  it("定位已清理且有距离档（#3325）：水印与距离行显示「500 米内（定位已按保留期清理）」这类中文文案", () => {
    const html = renderDetail(
      {
        ...PENDING_ZH,
        acceptance: {
          ...ACCEPTANCE,
          checkInDistance: { kind: "purged", band: "within500m" },
          checkInLocationBand: "within500m",
          evidenceDistance: { kind: "purged", band: "unavailable" },
          evidenceLocationBand: "unavailable",
        },
      },
      "zh-CN",
    );
    const card = acceptanceCardOf(html, "对比照片并验收");

    // 水印：before-1 无拍摄时间只显示档位文案，evidence-1 带拍摄时间。
    const texts = watermarkTexts(html);
    expect(texts["/photos/before-1"]).toBe("500 米内（定位已按保留期清理）");
    expect(texts["/photos/evidence-1"]).toBe(
      "2026年12月9日 21:45 · 定位已按保留期清理",
    );
    // 距离行恰好两条，档位与纯清理文案各一条。
    expect(distanceRowTexts(card)).toEqual([
      "500 米内（定位已按保留期清理）",
      "定位已按保留期清理",
    ]);
  });

  // 定位核对行（#1901）：中文文案与「定位偏离」标记（译名表 terms.ts）。
  it("定位核对：精确距离与「定位偏离」标记都是中文，页面不出现英文 Location Mismatch", () => {
    const html = renderDetail(
      {
        ...PENDING_ZH,
        acceptance: {
          ...ACCEPTANCE,
          checkInDistance: { kind: "exact", meters: 320, mismatch: false },
          evidenceDistance: { kind: "exact", meters: 1200, mismatch: true },
        },
      },
      "zh-CN",
    );
    const card = acceptanceCardOf(html, "对比照片并验收");

    expect(card).toContain("相距 320 米");
    expect(card).toContain("相距 1.2 公里");
    // 标记恰好一条（只在完工栏）。
    expect(card.match(/>定位偏离<\/span>/g)).toHaveLength(1);
    // 译名表（terms.ts）：zh-CN 文案不出现英文 Location Mismatch。
    expect(html).not.toContain("Location Mismatch");
  });

  it("定位核对：送货单完工栏的中文精确距离不提对比点（对比的是送达地址）", () => {
    const html = renderDetail(
      {
        ...PENDING_ZH,
        isDelivery: true,
        acceptance: {
          ...ACCEPTANCE,
          checkInDistance: { kind: "exact", meters: 320, mismatch: false },
          evidenceDistance: { kind: "exact", meters: 1200, mismatch: true },
        },
      },
      "zh-CN",
    );
    const after = afterColumnOf(
      acceptanceCardOf(html, "对比照片并验收"),
      "完工后",
    );

    expect(after).toContain(">相距 1.2 公里<");
    expect(after.match(/>定位偏离<\/span>/g)).toHaveLength(1);
    expect(after).not.toContain("工单地址");
  });

  it("定位核对：没有精确坐标显示中文估算「约 X 公里」；没有定位不渲染距离行", () => {
    const html = renderDetail(
      {
        ...PENDING_ZH,
        acceptance: {
          ...ACCEPTANCE,
          checkInDistance: { kind: "estimate", km: "<1" },
          evidenceDistance: { kind: "noLocation" },
        },
      },
      "zh-CN",
    );
    const card = acceptanceCardOf(html, "对比照片并验收");

    expect(card).toContain("约 &lt;1 公里（按城区估算）");
    expect(card).not.toContain("相距");
    expect(card).not.toContain("定位偏离");
  });

  it("待验收（canReject）：打回表单的中文标签都在（#768）", () => {
    const html = renderDetail(PENDING_ZH, "zh-CN");
    const form = rejectFormHtml(html);
    expect(form).toBeDefined();

    expect(textsOf(form!, "h3")).toEqual(["不满意？打回并要求返工"]);
    expect(textsOf(form!, "label")).toEqual(["打回理由", "问题的照片"]);
    expect(textsOf(form!, "button")).toEqual(["打回并要求返工"]);
    expect(form).toContain('name="intent" value="reject"');
  });

  it("第二轮（rejectionRound=dispute）：中文标题、说明与按钮都是 Dispute 文案（#990）", () => {
    const html = renderDetail(
      {
        ...PENDING_ZH,
        acceptance: {
          ...ACCEPTANCE,
          rejectionRound: "dispute",
          rejectionCount: 1,
        },
      },
      "zh-CN",
    );
    const form = rejectFormHtml(html);
    expect(form).toBeDefined();

    expect(textsOf(form!, "h3")).toEqual(["提交 Dispute"]);
    expect(textsOf(form!, "p")).toEqual([
      "这单已经打回返工过一次。再次提交会转为 Dispute，由运营裁决，裁决前不会放款。",
    ]);
    expect(textsOf(form!, "button")).toEqual(["提交 Dispute"]);
    expect(textsOf(form!, "label")).toEqual(["打回理由", "问题的照片"]);
  });

  it("打回的 400（reason required）：内联中文错误与 aria-invalid（#768）", () => {
    const html = renderDetail(PENDING_ZH, "zh-CN", {
      fieldErrors: { reason: "required" },
    });

    // 错误段在打回表单里（Field 的 aria-live 段），按元素断言。
    expect(textsOf(rejectFormHtml(html)!, "p")).toEqual(["请填写打回理由。"]);
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it("打回的 400（photo tooLarge）：照片字段下的共用中文文案（#768）", () => {
    const html = renderDetail(PENDING_ZH, "zh-CN", {
      fieldErrors: { photo: "tooLarge" },
    });

    expect(textsOf(rejectFormHtml(html)!, "p")).toEqual([
      "每张照片不超过 10 MB。",
    ]);
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it("打回的 409（conflict + intent=reject）：打回专用的中文冲突文案（#768）", () => {
    const html = renderDetail(PENDING_ZH, "zh-CN", {
      conflict: true,
      intent: "reject",
    });

    // 冲突提示是 role="alert" 的段落。
    expect(html).toMatch(
      /<p role="alert"[^>]*>这一单当前无法在这里打回，刷新后查看最新状态。<\/p>/,
    );
  });
});

/** 签到进度卡（#3834）：h2 恰好是 title 的那张 Card——先断言全页只有
 * 这一张，再在卡里按元素断言（#1101：否定断言之前先确认目标存在且
 * 唯一）。 */
function checkInCardOf(html: string, title: string): string {
  const cards = cardContents(html).filter(
    (card) => textsOf(card, "h2")[0] === title,
  );
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

describe("/requester/jobs/:jobId 渲染：签到进度卡（#3834，en）", () => {
  const CHECKED_IN: DetailData = {
    ...DETAIL,
    status: "checkedIn",
    canEdit: false,
    pickupAddress: "12 Main Street, Mt Wellington, Auckland, 1060",
    checkInProgress: {
      checkedInAtText: "12 Jan 2027, 8:00 am",
      checkInDistance: { kind: "exact", meters: 1200, mismatch: true },
    },
  };

  it("已签到未交证据：出「Check-in」卡，含「Checked in at」+ 签到时间、精确距离与 Location Mismatch 标记", () => {
    const html = renderDetail(CHECKED_IN);

    const card = checkInCardOf(html, "Check-in");
    // 卡里「文字 + 紧随的 span」的行按出现顺序：先是时间行（标签 +
    // 值，与地址卡同一行结构），再是距离行（距离 + 标记徽章）。
    expect(addressRows(card)).toEqual([
      ["Checked in at", "12 Jan 2027, 8:00 am"],
      // 距离行与验收区同一个组件、同一口径：满 1 km 换算成一位小数。
      ["1.2 km away", "Location Mismatch"],
    ]);
    // 标记是 warning 色的徽章，这张卡里恰好一条。
    expect(card.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
    // 坐标是隐私数据（ADR 0017）：卡里不出现坐标。
    expect(card).not.toMatch(/-?\d+\.\d{4,}/);
  });

  it("签到卡排在地址卡之后、描述卡之前", () => {
    const html = renderDetail(CHECKED_IN);

    const cards = cardContents(html);
    const checkInIndex = cards.findIndex(
      (card) => textsOf(card, "h2")[0] === "Check-in",
    );
    // 地址卡：带「Address」标签那一行的卡（时间窗口卡也是同样的行结构）。
    const addressIndex = cards.findIndex((card) =>
      addressRows(card).some(([label]) => label === "Address"),
    );
    const descriptionIndex = cards.findIndex(
      (card) => textsOf(card, "h2")[0] === "Description",
    );
    expect(checkInIndex).toBeGreaterThan(-1);
    expect(addressIndex).toBeGreaterThan(-1);
    expect(descriptionIndex).toBeGreaterThan(-1);
    expect(checkInIndex).toBe(addressIndex + 1);
    expect(descriptionIndex).toBe(checkInIndex + 1);
  });

  it("Job 没有精确坐标：显示按 suburb 的估算距离（约 X km），不加 Location Mismatch 标记", () => {
    const html = renderDetail({
      ...CHECKED_IN,
      checkInProgress: {
        checkedInAtText: "12 Jan 2027, 8:00 am",
        checkInDistance: { kind: "estimate", km: 8 },
      },
    });

    const card = checkInCardOf(html, "Check-in");
    expect(card).toContain("about 8 km (estimated by suburb)");
    expect(card.match(/>Location Mismatch<\/span>/g)).toBeNull();
  });

  it("没超 500 米的精确距离：显示米数，不加标记", () => {
    const html = renderDetail({
      ...CHECKED_IN,
      checkInProgress: {
        checkedInAtText: "12 Jan 2027, 8:00 am",
        checkInDistance: { kind: "exact", meters: 320, mismatch: false },
      },
    });

    const card = checkInCardOf(html, "Check-in");
    expect(card).toContain("320 m away");
    expect(card.match(/>Location Mismatch<\/span>/g)).toBeNull();
  });

  it("工人没提供定位（noLocation）：卡里只有签到时间，没有距离行和标记", () => {
    const html = renderDetail({
      ...CHECKED_IN,
      checkInProgress: {
        checkedInAtText: "12 Jan 2027, 8:00 am",
        checkInDistance: { kind: "noLocation" },
      },
    });

    const card = checkInCardOf(html, "Check-in");
    expect(addressRows(card)).toEqual([["Checked in at", "12 Jan 2027, 8:00 am"]]);
    expect(distanceRowTexts(card)).toEqual([]);
    expect(card).not.toContain("Location Mismatch");
  });

  it("旧数据没有签到时间（checkedInAtText 为 null）：时间行不渲染，距离行照常", () => {
    const html = renderDetail({
      ...CHECKED_IN,
      checkInProgress: {
        checkedInAtText: null,
        checkInDistance: { kind: "exact", meters: 1200, mismatch: true },
      },
    });

    const card = checkInCardOf(html, "Check-in");
    expect(card).not.toContain("Checked in at");
    expect(card).toContain("1.2 km away");
    expect(card.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
  });

  it("还没签到（grabbed，checkInProgress 为 null）：页面上没有「Check-in」卡", () => {
    const html = renderDetail({ ...DETAIL, status: "grabbed" });

    expect(textsOf(html, "h2")).not.toContain("Check-in");
    expect(html).not.toContain("Checked in at");
  });

  it("交了完工证据（验收区在）：签到卡不再出现，签到距离与标记只在验收区出现一次", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "evidenceSubmitted",
      acceptance: {
        ...ACCEPTANCE,
        checkInDistance: { kind: "exact", meters: 1200, mismatch: true },
        evidenceDistance: { kind: "exact", meters: 480, mismatch: false },
      },
    });

    expect(textsOf(html, "h2")).not.toContain("Check-in");
    expect(html).not.toContain("Checked in at");
    // 全页的签到距离只有验收区那一条（「1.2 km away」连同标记各一次）。
    expect(html.match(/1\.2 km away/g)).toHaveLength(1);
    expect(html.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
    acceptanceCardOf(html, "Review and accept");
  });
});

describe("/requester/jobs/:jobId 渲染：签到进度卡（#3834，zh-CN）", () => {
  it("已签到未交证据：中文标题「到场签到」、时间行「签到时间」、中文距离与「定位偏离」标记", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        checkInProgress: {
          checkedInAtText: "2027年1月12日 08:00",
          checkInDistance: { kind: "exact", meters: 1200, mismatch: true },
        },
      },
      "zh-CN",
    );

    const card = checkInCardOf(html, "到场签到");
    expect(textsOf(card, "h2")).toEqual(["到场签到"]);
    expect(addressRows(card)).toEqual([
      ["签到时间", "2027年1月12日 08:00"],
      ["相距 1.2 公里", "定位偏离"],
    ]);
    expect(card.match(/>定位偏离<\/span>/g)).toHaveLength(1);
    // 译名表（terms.ts）：zh-CN 文案不出现英文术语。
    expect(card).not.toContain("Check-in");
    expect(card).not.toContain("Location Mismatch");
  });

  it("Job 没有精确坐标：中文估算距离「约 X 公里（按城区估算）」，不加标记", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        checkInProgress: {
          checkedInAtText: "2027年1月12日 08:00",
          checkInDistance: { kind: "estimate", km: 8 },
        },
      },
      "zh-CN",
    );

    const card = checkInCardOf(html, "到场签到");
    expect(card).toContain("约 8 公里（按城区估算）");
    expect(card).not.toContain("定位偏离");
  });
});

describe("/requester/jobs/:jobId 渲染：打回记录（#1614）", () => {
  /** 打回记录卡（唯一的 h2 是「Rejection history」的那张 Card）；没有时
   *  undefined。先按标题定位到唯一一张卡，再在卡里按元素断言。 */
  function rejectionCards(html: string, title: string): string[] {
    return cardContents(html).filter((card) =>
      textsOf(card, "h2").includes(title),
    );
  }

  /** 页面主体存在（h1 里的 Job 标题恰好一次），否定断言之前先确认，
   *  免得目标定位不到时空过（#1101）。 */
  function expectPageBody(html: string) {
    expect(
      html.match(/<h1[^>]*>[\s\S]*?Garden tidy-up[\s\S]*?<\/h1>/g) ?? [],
    ).toHaveLength(1);
  }

  /** 两次打回后的 loader 数据（第二次打回进入 disputed）：原因、时间、
   *  照片各不相同，换错条目或顺序反了都会变红。 */
  const TWO_REJECTIONS: RejectionView[] = [
    {
      reason: "The door is not fitted properly",
      reasonLang: "en",
      rejectedAtText: "10 Jan 2027, 8:00 am",
      photos: [{ src: "/photos/rejection-1a" }],
    },
    {
      reason: "Still not fitted properly",
      reasonLang: "en",
      rejectedAtText: "10 Jan 2027, 9:30 am",
      photos: [
        { src: "/photos/rejection-2a" },
        { src: "/photos/rejection-2b" },
      ],
    },
  ];

  /** 记录卡里每条记录各自的文字与照片 src（按出现顺序）。 */
  function entriesOf(card: string) {
    return [...card.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((match) => {
      const item = match[1]!;
      return {
        heading: textsOf(item, "h3"),
        reason: textsOf(item, "p"),
        photoSrcs: [
          ...item.matchAll(/<img [^>]*src="([^"]+)"/g),
        ].map((m) => m[1]),
      };
    });
  }

  it("没有打回记录：页面主体照常渲染，整块不渲染", () => {
    const html = renderDetail({ ...DETAIL, status: "evidenceSubmitted" });

    expectPageBody(html);
    expect(textsOf(html, "h2")).not.toContain("Rejection history");
    expect(html.match(/<img [^>]*alt="Rejection photo"/g) ?? []).toHaveLength(
      0,
    );
  });

  it("打回两次（disputed）：标题存在且唯一，两条记录按先后排列，各自的原因、时间和照片对应", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      rejections: TWO_REJECTIONS,
    });

    expectPageBody(html);
    const cards = rejectionCards(html, "Rejection history");
    expect(cards).toHaveLength(1);
    const entries = entriesOf(cards[0]!);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual([
      {
        heading: ["Rejected on 10 Jan 2027, 8:00 am"],
        reason: ["The door is not fitted properly"],
        photoSrcs: ["/photos/rejection-1a"],
      },
      {
        heading: ["Rejected on 10 Jan 2027, 9:30 am"],
        reason: ["Still not fitted properly"],
        photoSrcs: ["/photos/rejection-2a", "/photos/rejection-2b"],
      },
    ]);
    // 照片的 alt 是打回照片专用的那条（共 3 张），没有文字层（打回照片
    // 没有定位也没有拍摄时间，#1279）：上面已断言 3 张照片存在。
    expect(
      cards[0]!.match(/<img [^>]*alt="Rejection photo"[^>]*>(?:<p[^>]*>)?/g) ??
        [],
    ).toHaveLength(3);
    expect(cards[0]!.match(/<img [^>]*alt="Rejection photo"[^>]*><p/g) ?? [])
      .toHaveLength(0);
    // 打回照片不显示「未提供定位」（写法同 Worker 端的打回卡片）。
    expect(textsOf(cards[0]!, "p")).not.toContain("Location not provided");
  });

  it("同一分钟内用同一条理由打回两次：两条记录都渲染（#2163）", () => {
    const same: RejectionView = {
      reason: "Still not fitted properly",
      reasonLang: "en",
      rejectedAtText: "10 Jan 2027, 9:30 am",
      photos: [],
    };
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      rejections: [same, { ...same }],
    });

    expectPageBody(html);
    const cards = rejectionCards(html, "Rejection history");
    expect(cards).toHaveLength(1);
    expect(entriesOf(cards[0]!)).toEqual([
      {
        heading: ["Rejected on 10 Jan 2027, 9:30 am"],
        reason: ["Still not fitted properly"],
        photoSrcs: [],
      },
      {
        heading: ["Rejected on 10 Jan 2027, 9:30 am"],
        reason: ["Still not fitted properly"],
        photoSrcs: [],
      },
    ]);
  });

  it.each(["rejected", "evidenceSubmitted", "accepted"] as const)(
    "%s：只要有记录就显示（验收区此时不在 / 另行渲染，记录块不受它影响）",
    (status) => {
      const one: RejectionView[] = [TWO_REJECTIONS[0]!];
      const html = renderDetail({
        ...DETAIL,
        status,
        canEdit: false,
        canCancel: false,
        acceptance: status === "evidenceSubmitted" ? ACCEPTANCE : null,
        rejections: one,
      });

      expectPageBody(html);
      const cards = rejectionCards(html, "Rejection history");
      expect(cards).toHaveLength(1);
      expect(entriesOf(cards[0]!)).toEqual([
        {
          heading: ["Rejected on 10 Jan 2027, 8:00 am"],
          reason: ["The door is not fitted properly"],
          photoSrcs: ["/photos/rejection-1a"],
        },
      ]);
    },
  );

  it("有译文：显示译文、机器翻译标记和「查看原文」里的原文（没有译文键的条目只显示原文）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      rejections: [
        {
          reason: "门没装好",
          reasonLang: "zh-CN",
          translatedReason: "The door is not fitted properly",
          rejectedAtText: "10 Jan 2027, 8:00 am",
          photos: [{ src: "/photos/rejection-1a" }],
        },
        {
          reason: "Still not fitted properly",
          reasonLang: "en",
          rejectedAtText: "10 Jan 2027, 9:30 am",
          photos: [{ src: "/photos/rejection-2a" }],
        },
      ],
    });

    const cards = rejectionCards(html, "Rejection history");
    expect(cards).toHaveLength(1);
    const entries = entriesOf(cards[0]!);
    expect(entries.map((entry) => entry.reason)).toEqual([
      // 译文在前，「查看原文」里是原文；「机器翻译」标记是 <span>（下面单独数）。
      ["The door is not fitted properly", "门没装好"],
      ["Still not fitted properly"],
    ]);
    // 只有第一条带译文：标记恰好一个，第二条（没有译文键）不带。
    expect(cards[0]!.match(/>Machine translated</g) ?? []).toHaveLength(1);
    expect(textsOf(cards[0]!, "summary")).toEqual(["Show original"]);
    expect(entries.map((entry) => entry.photoSrcs)).toEqual([
      ["/photos/rejection-1a"],
      ["/photos/rejection-2a"],
    ]);
  });

  it("zh-CN：标题、时间标签、照片 alt 都是中文，记录顺序不变", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        rejections: [
          {
            reason: "门没装好",
            reasonLang: "zh-CN",
            rejectedAtText: "2027年1月10日 20:00",
            photos: [{ src: "/photos/rejection-1a" }],
          },
          {
            reason: "还是没装好",
            reasonLang: "zh-CN",
            rejectedAtText: "2027年1月10日 21:30",
            photos: [{ src: "/photos/rejection-2a" }],
          },
        ],
      },
      "zh-CN",
    );

    expectPageBody(html);
    expect(rejectionCards(html, "打回记录")).toHaveLength(1);
    const card = rejectionCards(html, "打回记录")[0]!;
    expect(entriesOf(card)).toEqual([
      {
        heading: ["打回时间：2027年1月10日 20:00"],
        reason: ["门没装好"],
        photoSrcs: ["/photos/rejection-1a"],
      },
      {
        heading: ["打回时间：2027年1月10日 21:30"],
        reason: ["还是没装好"],
        photoSrcs: ["/photos/rejection-2a"],
      },
    ]);
    expect(
      card.match(/<img [^>]*alt="打回照片"[^>]*>/g) ?? [],
    ).toHaveLength(2);
  });
});

describe("/requester/jobs/:jobId 渲染：改价 / 取消（#394，en）", () => {
  const CANCELLED: DetailData = {
    ...DETAIL,
    status: "cancelled",
    canEdit: false,
    canCancel: false,
    // 网关退款已派发（gateway_refunds 两条都有）：全部显示 Refunded
    //（#1875）。不带 paymentFee：旧单（没有 Refund Payment Fee 分录）
    // 的两行卡，第三行用例自己带（#2996）。
    refund: {
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
    },
  };
  // 独立夹具（#695 拆 4d-4）：Grab 前取消 + 发布时金额卡。不改 CANCELLED
  // 本身——下面的退款区用例按全页只出现一次计数金额，加这张卡会变 2。
  const CANCELLED_AT_PUBLISH: DetailData = {
    ...CANCELLED,
    originalAmounts: { jobPriceCents: 12000, serviceFeeCents: 630, paymentFeeCents: 0 },
  };

  it("open：改价表单与取消入口都在，表单带 intent=changePrice 与当前价初值", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Change price or cancel");
    expect(html).toContain("New job price");
    expect(html).toContain("Update price");
    expect(html).toContain("Cancel job");
    // 改价走 Form POST：hidden intent + 受控初值（当前价）。
    expect(html).toContain('name="intent" value="changePrice"');
    expect(html).toContain('name="price" value="120.00"');
    // hidden 的 expectedPrice（#3201，#784）：页面加载时的价格（整数
    // 分），action 与 Core 拿它判断并发改价。按元素定位（#1101）。
    const expectedPriceInput = html.match(
      /<input[^>]*name="expectedPrice"[^>]*>/,
    );
    expect(expectedPriceInput).not.toBeNull();
    expect(expectedPriceInput?.[0]).toContain('type="hidden"');
    expect(expectedPriceInput?.[0]).toContain('value="12000"');
  });

  // #3421：无付款权限的企业 Member（canIncreasePrice false）改价表单
  // 保留（降价照常），输入框下方常驻一行权限提示。提示按 <p> 元素
  // 断言且只出现一次（#1101）。
  it("无付款权限的 Member（canIncreasePrice false）：改价表单仍在，权限提示只出现一次", () => {
    const html = renderDetail({ ...DETAIL, canIncreasePrice: false });

    // 前提：改价卡与价格输入框存在且唯一（表单没被藏掉），取消入口
    // 也照常在（#3421：降价与取消不受影响）。
    expect(html).toContain("Change price or cancel");
    expect(html.match(/name="price" value="120.00"/g)).toHaveLength(1);
    expect(textsOf(html, "button")).toContain("Cancel job");
    expect(textsOf(html, "p")).toContain(
      "Raising the price needs to be done by a member with permission to pay",
    );
    expect(
      textsOf(html, "p").filter(
        (text) =>
          text ===
          "Raising the price needs to be done by a member with permission to pay",
      ),
    ).toHaveLength(1);
  });

  it("有付款权限（canIncreasePrice true）：没有权限提示", () => {
    const html = renderDetail(DETAIL);

    // 前提：改价卡与价格输入框存在且唯一，再断言没有提示。
    expect(html).toContain("Change price or cancel");
    expect(html.match(/name="price" value="120.00"/g)).toHaveLength(1);
    expect(textsOf(html, "p")).not.toContain(
      "Raising the price needs to be done by a member with permission to pay",
    );
  });

  it("无付款权限的 Member 加价被拒（paymentNotAuthorized 回显，输入未变）：错误回显，提交按钮禁用", () => {
    const html = renderDetail(
      { ...DETAIL, canIncreasePrice: false },
      "en",
      { fieldErrors: { price: "paymentNotAuthorized" }, priceValue: "120.00" },
    );

    expect(html).toContain(
      "permission to use the Organization&#x27;s payment method to raise the price.",
    );
    // 加价被拒时提交按钮禁用（#3421 验收标准）；降价改掉输入后回显与
    // 禁用一起消失，表单本身照常可用。
    const submit = html.match(/<button[^>]*>Update price<\/button>/);
    expect(submit).not.toBeNull();
    expect(submit?.[0]).toContain("disabled");
  });

  it("grabbed：只有取消入口、没有改价表单；确认块是 Check-in 前文案（退还 + Service Fee 不退，#784）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "grabbed",
      canEdit: false,
      canCancel: true,
      cancelCheckedIn: false,
      cancelCallOutFeeCents: 0,
      cancelRefundCents: 12000,
    });

    // 改价入口仍然只在 open（验收标准 1）。
    // 入口按钮 + 关着的确认块的确认按钮各一次：只断言 toContain 证明
    // 不了入口按钮在（确认块也有这几个字，#784 审查）。
    expect(html.match(/>Cancel job</g)).toHaveLength(2);
    expect(html).not.toContain("New job price");
    expect(html).not.toContain("Update price");
    expect(html).not.toContain('name="intent" value="changePrice"');
    // 确认块（弹窗关闭也在 DOM 里）：Check-in 前两行——退还 Job 价格、
    // Service Fee 不退；Call-out Fee 为 0 不出该行（同取消后的金额卡）。
    // 正文写明支付手续费也不退（#3020）；DETAIL 的支付手续费是 0，弹窗
    // 里不出「Payment Fee (not refunded)」行。
    // （撇号在 HTML 里被转义成 &#x27;，断言取不带撇号的后半句。）
    expect(html).toContain(
      "Cancelling will refund the job price held for this job",
    );
    expect(html).toContain(
      "the Service Fee and Payment Fee are not refunded:",
    );
    expect(html).not.toContain("Payment Fee (not refunded)");
    expect(html).toContain("Job price refunded");
    expect(html).toContain("Service Fee (not refunded)");
    expect(html).not.toContain("Call-out Fee");
    // NZ$120.00 两次：价格明细行 + 确认块的退还行。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
  });

  it("grabbed（#3020）：发布时付了支付手续费时确认块多「Payment Fee (not refunded)」一行，Grab 后不加退款合计", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "grabbed",
      canEdit: false,
      canCancel: true,
      cancelCheckedIn: false,
      cancelCallOutFeeCents: 0,
      cancelRefundCents: 12000,
      // 价格区是发布时的 370；弹窗取 PAYMENT_FEE 净额（含批准 Variation
      // 时补付的 Variation Payment Fee 101），两者不同时弹窗按净额写。
      paymentFeeCents: 370,
      cancelPaymentFeeNetCents: 471,
    });

    // 正文 + 金额行都写明支付手续费不退（部分退款路径）。
    expect(html).toContain(
      "the Service Fee and Payment Fee are not refunded:",
    );
    expect(
      priceRows(html).filter(([label]) => label === "Payment Fee (not refunded)"),
    ).toEqual([["Payment Fee (not refunded)", "NZ$4.71"]]);
    // Grab 后不退是部分退款，不加退款合计行。
    expect(html).not.toContain("Refund total");
  });

  it("checkedIn：取消入口在；确认块出现 Call-out Fee 与退回余额（三行，#784）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: true,
      cancelCheckedIn: true,
      cancelCallOutFeeCents: 4000,
      cancelRefundCents: 8000,
    });

    // 入口按钮 + 关着的确认块的确认按钮各一次：只断言 toContain 证明
    // 不了入口按钮在（确认块也有这几个字，#784 审查）。
    expect(html.match(/>Cancel job</g)).toHaveLength(2);
    expect(html).not.toContain("New job price");
    expect(html).not.toContain('name="intent" value="changePrice"');
    // Check-in 后三行：Call-out Fee 付给 Worker、退回余额、Service Fee
    // 不退（ADR 0004：分行展示，不加合计行）。#2810：正文写明是在
    // Time Window 内带定位签到。
    expect(html).toContain(
      "The worker has checked in within the Time Window with location. Cancelling will pay",
    );
    expect(html).toContain("Call-out Fee (paid to worker)");
    expect(html).toContain("NZ$40.00");
    expect(html).toContain("Job price refunded");
    expect(html).toContain("NZ$80.00");
    expect(html).toContain("Service Fee (not refunded)");
    expect(html).toContain("NZ$9.00");
  });

  it("checkedIn 但 Call-out Fee 为 0：正文说明不付的原因，没有 Call-out Fee 行，退回全额（#2810）", () => {
    // 签到没带定位或不在 Time Window 内：postGrabCancelSplit 的
    // Call-out Fee 为 0，正文按金额选键，不再照「已签到」写会付费。
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: true,
      cancelCheckedIn: true,
      cancelCallOutFeeCents: 0,
      cancelRefundCents: 12000,
    });

    // 新文案说明原因（撇号会被转义，断言取没有撇号的后半句）。
    expect(html).toContain(
      "checked in, but not within the Time Window with location, so no Call-out Fee applies",
    );
    // 「会付 Call-out Fee」的旧文案与金额行都不出现。
    expect(html).not.toContain("Cancelling will pay the Call-out Fee");
    expect(html).not.toContain("Call-out Fee (paid to worker)");
    // 退回全额 + Service Fee 不退两行。
    expect(html).toContain("Job price refunded");
    expect(html).toContain("NZ$120.00");
    expect(html).toContain("Service Fee (not refunded)");
  });

  it("open（#3020）：发布时付了支付手续费时取消确认块三行退款金额加退款合计（Grab 前全退）", () => {
    const html = renderDetail({
      ...DETAIL,
      paymentFeeCents: 370,
    });

    // 正文照旧（Grab 前全退）。确认块三行分项 + 退款合计 = 三项之和
    // NZ$132.70（120 + 9 + 3.70）。按全页计数断言：NZ$3.70 两次（明细行 +
    // 确认块）、NZ$132.70 两次（明细的 Total due + 确认块的 Refund
    // total）、Refund total 只在确认块。确认块的标签带「(refunded)」后缀
    //（#3808），与价格明细不再是同一组文字。
    expect(html).toContain(
      "Cancelling will refund what you paid for this job:",
    );
    expect(html.match(/>Refund total</g)).toHaveLength(1);
    expect(html.match(/NZ\$132\.70/g)).toHaveLength(2);
    expect(html.match(/NZ\$3\.70/g)).toHaveLength(2);
    // 确认块三行都标明「退回」（#3808：Job price / Service Fee 与 #3020
    // 的 Payment Fee 一样带后缀），与 No-show 全退确认框共用标签；价格
    // 明细行照旧是「Job price」「Service Fee」「Payment Fee」，不带后缀。
    expect(dialogRows(dialogHtml(html, "Cancel this job"))).toEqual([
      ["Job price (refunded)", "NZ$120.00"],
      ["Service Fee (refunded)", "NZ$9.00"],
      ["Payment Fee (refunded)", "NZ$3.70"],
      ["Refund total", "NZ$132.70"],
    ]);
    expect(priceRows(priceCard(html, "Job price"))).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Payment Fee", "NZ$3.70"],
      ["Total due", "NZ$132.70"],
    ]);
  });

  it("open（#3020）：支付手续费为 0（旧快照）时确认块不出「Payment Fee (refunded)」行", () => {
    const html = renderDetail(DETAIL);

    // 先按元素断言确认块是两行分项 + 退款合计（#3808：前两行也带后缀），
    // 再否定支付手续费行。
    expect(dialogRows(dialogHtml(html, "Cancel this job"))).toEqual([
      ["Job price (refunded)", "NZ$120.00"],
      ["Service Fee (refunded)", "NZ$9.00"],
      ["Refund total", "NZ$129.00"],
    ]);
    expect(html).not.toContain("Payment Fee (refunded)");
  });

  it("No-show 后取消：确认块是全退正文，Job 价格与 Service Fee 两行退回金额（#2602，ADR 0004 / 0022）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "withdrawn",
      canEdit: false,
      canCancel: true,
      cancelNoShow: true,
      cancelCheckedIn: false,
      cancelCallOutFeeCents: 0,
      cancelRefundCents: 12000,
      cancelFeeNetCents: 630,
    });

    // 入口按钮 + 关着的确认块的确认按钮各一次（同 #784 的口径）。
    expect(html.match(/>Cancel job</g)).toHaveLength(2);
    expect(html).not.toContain("New job price");
    // 全退正文：不是「Service Fee 不退」的 Grab 后文案。
    expect(
      textsOf(html, "p").map((p) => p.replaceAll("&#x27;", "'")),
    ).toContain(
      "The worker was marked as a no-show. Cancelling will refund everything you paid for this job:",
    );
    expect(html).not.toContain("the Service Fee is not refunded:");
    expect(html).not.toContain("Call-out Fee");
    // 两行退回金额按元素断言：label + tabular 金额对（#1101）。
    const rows = priceRows(html).filter(([label]) =>
      label === "Job price (refunded)" || label === "Service Fee (refunded)",
    );
    expect(rows).toEqual([
      ["Job price (refunded)", "NZ$120.00"],
      ["Service Fee (refunded)", "NZ$6.30"],
    ]);
    // 旧快照（平台承担、净额 0）不出支付手续费行。
    expect(html).not.toContain("Payment Fee (refunded)");
  });

  it("No-show 后取消（#3020）：确认块三行退回金额加退款合计（支付手续费全退，ADR 0033 §6）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "withdrawn",
      canEdit: false,
      canCancel: true,
      cancelNoShow: true,
      cancelCheckedIn: false,
      cancelCallOutFeeCents: 0,
      cancelRefundCents: 12000,
      cancelFeeNetCents: 630,
      cancelPaymentFeeNetCents: 370,
    });

    // 全退正文不变；三行退回金额按元素断言（#1101）。
    const rows = priceRows(html).filter(([label]) =>
      ["Job price (refunded)", "Service Fee (refunded)", "Payment Fee (refunded)"].includes(label),
    );
    expect(rows).toEqual([
      ["Job price (refunded)", "NZ$120.00"],
      ["Service Fee (refunded)", "NZ$6.30"],
      ["Payment Fee (refunded)", "NZ$3.70"],
    ]);
    // 全退路径加退款合计行：三项之和 NZ$130.00（#3020）。
    expect(html).toContain("Refund total");
    expect(html).toContain("NZ$130.00");
  });

  // #3808（REF-005 / REF-015）：Grab 前取消与 No-show 后取消都是全额退，
  // 两个确认框的三行退款标签是同一组——都带「(refunded)」/「（退回）」
  // 后缀（只改文案，金额不动）；价格明细卡的标签照旧不带后缀。
  it.each([
    {
      lang: "en" as const,
      title: "Cancel this job",
      refunded: [
        "Job price (refunded)",
        "Service Fee (refunded)",
        "Payment Fee (refunded)",
      ],
      total: "Refund total",
      jobPrice: "Job price",
      breakdown: ["Job price", "Service Fee", "Payment Fee"],
    },
    {
      lang: "zh-CN" as const,
      title: "取消这一单",
      refunded: ["工单价格（退回）", "平台服务费（退回）", "支付手续费（退回）"],
      total: "退款合计",
      jobPrice: "工单价格",
      breakdown: ["工单价格", "平台服务费", "支付手续费"],
    },
  ])(
    "$lang：Grab 前取消与 No-show 后取消的确认框三行标签完全一致、都带退款后缀，价格明细卡的标签不变（#3808）",
    ({ lang, title, refunded, total, jobPrice, breakdown }) => {
      // Grab 前取消：发布时付了支付手续费，三项全额退（#3020）。
      const preGrabHtml = renderDetail(
        { ...DETAIL, paymentFeeCents: 370 },
        lang,
      );
      const preGrabRows = dialogRows(dialogHtml(preGrabHtml, title));
      // 先断言确认框恰好是三项分项 + 退款合计四行（标签列），再比金额。
      expect(preGrabRows.map(([label]) => label)).toEqual([
        ...refunded,
        total,
      ]);
      expect(preGrabRows.map(([, amount]) => amount)).toEqual([
        "NZ$120.00",
        "NZ$9.00",
        "NZ$3.70",
        "NZ$132.70",
      ]);

      // No-show 后取消：金额按账本净额下发（#2602），这里给成与价格明细
      // 相同的三项，两个确认框就该逐行完全一样。
      const noShowHtml = renderDetail(
        {
          ...DETAIL,
          status: "withdrawn",
          canEdit: false,
          canCancel: true,
          cancelNoShow: true,
          cancelCheckedIn: false,
          cancelCallOutFeeCents: 0,
          cancelRefundCents: 12000,
          cancelFeeNetCents: 900,
          cancelPaymentFeeNetCents: 370,
        },
        lang,
      );
      const noShowRows = dialogRows(dialogHtml(noShowHtml, title));
      // 三行退款标签（连同合计行）与 Grab 前取消确认框完全一致。
      expect(noShowRows.map(([label]) => label)).toEqual(
        preGrabRows.map(([label]) => label),
      );
      expect(noShowRows).toEqual(preGrabRows);

      // 价格明细卡：先确认这张卡唯一（priceCard 里断言），再按元素断言
      // 三行标签不带退款后缀。
      const cardLabels = priceRows(priceCard(preGrabHtml, jobPrice)).map(
        ([label]) => label,
      );
      expect(cardLabels.slice(0, breakdown.length)).toEqual(breakdown);
    },
  );

  it("已取消：不渲染改价表单与取消入口，徽章换成 Cancelled", () => {
    const html = renderDetail(CANCELLED);

    expect(html).not.toContain("Change price or cancel");
    expect(html).not.toContain("Update price");
    expect(html).not.toContain("Cancel job");
    expect(html).not.toContain('name="intent"');
    expect(html).toContain("Cancelled");
  });

  it("已取消：退款区两行金额分开显示（ADR 0004）", () => {
    const html = renderDetail(CANCELLED);

    expect(html).toContain("Refunded");
    // 已取消不渲染价格明细（#783 的决定），Job 价格只在退款区出现一次；
    // Service Fee 净额 630 也只在退款区（退回的净额，不是取消前的 900）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
    // 不渲染 PriceBreakdown：没有「Total due」合计，也没有明细行
    //（旧净额 NZ$9.00 与合计 NZ$129.00 都不应出现）。
    expect(html).not.toContain("Total due");
    expect(html).not.toContain("NZ$9.00");
    expect(html).not.toContain("NZ$129.00");
    // 全部已退（网关退款已派发）时没有「Refund processing」区（#1875）。
    expect(textsOf(html, "h2")).not.toContain("Refund processing");
    // 没有 Refund Payment Fee 分录的旧单只有两行：退款卡里没有支付
    // 手续费行（#2996；先定位退款卡再否定断言，#1101）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    expect(cards[0]!).not.toContain("Payment Fee");
  });

  it("已取消：退款区三行金额分开显示（含支付手续费，ADR 0004 / 0033，#2996）", () => {
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      },
    });

    // 退款卡存在且唯一（#1101：否定断言前先定位目标）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(cards).toHaveLength(1);
    // 三行各自标签与金额按元素断言（#1101）：Job 价格、Service Fee、
    // 三行分项加退款合计行（#3020）：三项全退齐全时合计 = 三项之和
    // NZ$130.00，样式是分项下的单独一行（分项照旧分开展示，ADR 0004）。
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    // 合计标签不是「Total due」（#783：已取消的单不出现「合计应付」）。
    expect(cards[0]!).not.toContain("Total due");
  });

  // 网关外已退款后取消（#3718，REF-035 方案 A）：Refunded 卡合计下拆
  // 「平台已退」与「已在 Stripe 直接退回」两行，之和等于合计（= 原金
  // 额）；只有网关外抵扣额 > 0 才显示。
  it("已取消：网关外退过款时 Refunded 卡合计下加两行拆分，之和等于合计（#3718）", () => {
    // 议题例子的形状：付款 120.00 / 6.00 / 3.70，网关外已退 50.00，平
    // 台实退 79.70 → 合计 129.70。
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
        externalRefundedCents: 5000,
      },
    });

    // Refunded 卡存在且唯一（#1101：否定断言前先定位目标）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(cards).toHaveLength(1);
    // 三行分项 + 合计 + 两行拆分各恰好一行；79.70 + 50.00 = 129.70
    //（金额逐项断言，之和等于合计）。
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.00"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$129.70"],
      ["Refunded by platform", "NZ$79.70"],
      ["Refunded directly in Stripe", "NZ$50.00"],
    ]);
  });

  it("zh-CN：网关外退过款时两行拆分显示「平台已退」「已在 Stripe 直接退回」（#3718）", () => {
    const html = renderDetail(
      {
        ...CANCELLED,
        refund: {
          jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 },
          paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
          externalRefundedCents: 5000,
        },
      },
      "zh-CN",
    );

    // 已退款卡存在且唯一（#1101）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("已退款"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.00"],
      ["支付手续费", "NZ$3.70"],
      ["退款合计", "NZ$129.70"],
      ["平台已退", "NZ$79.70"],
      ["已在 Stripe 直接退回", "NZ$50.00"],
    ]);
  });

  it("已取消：没有网关外退款的全退单不出现两行拆分（#3718）", () => {
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
        externalRefundedCents: 0,
      },
    });

    // Refunded 卡存在且唯一（#1101：否定断言前先定位目标）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(cards).toHaveLength(1);
    // 恰好四行（分项 + 合计）：两行拆分数量为 0。
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    expect(cards[0]!).not.toContain("Refunded by platform");
    expect(cards[0]!).not.toContain("Refunded directly in Stripe");
  });

  it("已取消：支付手续费退款还在处理中时落在 Refund processing 区（#2996）", () => {
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      },
    });

    // Refunded 区只有两行，处理中区单独一行（金额 NZ$3.70）。
    const refundedCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(refundedCards).toHaveLength(1);
    expect(priceRows(refundedCards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    const processingCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refund processing"),
    );
    expect(processingCards).toHaveLength(1);
    expect(priceRows(processingCards[0]!)).toEqual([["Payment Fee", "NZ$3.70"]]);
    // 三项分在两张卡里：哪张都不出合计（合计只给三项齐全的那张卡，#3020）。
    expect(html).not.toContain("Refund total");
  });

  it("已取消：三项全退都还在处理中时，Refund processing 卡三行下加退款合计（#3020）", () => {
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
      },
    });

    expect(textsOf(html, "h2")).not.toContain("Refunded");
    const processingCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refund processing"),
    );
    expect(processingCards).toHaveLength(1);
    expect(priceRows(processingCards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    expect(processingCards[0]!).not.toContain("Total due");
  });

  it("zh-CN：三项全退都还在处理中时，退款处理中卡三行下加「退款合计」（#3020）", () => {
    const html = renderDetail(
      {
        ...CANCELLED,
        refund: {
          jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
          paymentFee: { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 },
        },
      },
      "zh-CN",
    );

    const processingCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("退款处理中"),
    );
    expect(processingCards).toHaveLength(1);
    const rows = priceRows(processingCards[0]!);
    expect(rows).toHaveLength(4);
    expect(rows[3]).toEqual(["退款合计", "NZ$130.00"]);
  });

  it("已取消：旧单两行都在处理中（没有支付手续费行）时 Refund processing 卡不加合计（#3020）", () => {
    const html = renderDetail({
      ...CANCELLED,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
      },
    });

    const processingCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refund processing"),
    );
    expect(processingCards).toHaveLength(1);
    expect(priceRows(processingCards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    expect(html).not.toContain("Refund total");
  });

  it("Grab 前取消：「Amount at publish」卡显示发布时的 Job 价格与 Service Fee，旧快照（支付手续费 0）两行加退款合计（#695 拆 4d-4，#3020）", () => {
    const html = renderDetail(CANCELLED_AT_PUBLISH);

    // 卡存在且唯一（按 h2 标题定位，#1101）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Amount at publish"),
    );
    expect(cards).toHaveLength(1);
    // 发布时的 Job 价格与 Service Fee 两行（ADR 0004 分开）；支付手续费
    // 为 0（旧快照平台承担）不出该行，退款合计只算两项（NZ$126.30）。
    // 金额与退款区相同，文本全页会重复，只按这张卡断言。
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Refund total", "NZ$126.30"],
    ]);
    // 合计标签不是「Total due」（#783：已取消的单不出现「合计应付」）。
    expect(cards[0]!).not.toContain("Total due");
    expect(cards[0]!).not.toContain("Payment Fee");
    // 退款区照旧单独显示。
    expect(textsOf(html, "h2")).toContain("Refunded");
  });

  it("Grab 前取消（#3020）：发布时付了支付手续费时「Amount at publish」卡三行，退款合计按三项算", () => {
    const html = renderDetail({
      ...CANCELLED_AT_PUBLISH,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      },
      originalAmounts: {
        jobPriceCents: 12000,
        serviceFeeCents: 630,
        paymentFeeCents: 370,
      },
    });

    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Amount at publish"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    expect(cards[0]!).not.toContain("Total due");
  });

  it("Grab 前取消、改过价（#3020）：「Amount at publish」卡不显示合计行（实际退款合计在 Refunded 卡）", () => {
    // 加价 120→150 后取消：退款按新价退（150 / 7.50 / 4.85），发布时金额
    // 仍是 120 / 6.30 / 3.70。发布时三项之和不含 Top-up，既不是实付也不是
    // 退款合计，改过价的单这张卡不显示合计行（#3020 人工决定）。
    const html = renderDetail({
      ...CANCELLED_AT_PUBLISH,
      refund: {
        jobPrice: { refundedCents: 15000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 750, processingCents: 0, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 485, processingCents: 0, notAutoRefundedCents: 0 },
      },
      originalAmounts: {
        jobPriceCents: 12000,
        serviceFeeCents: 630,
        paymentFeeCents: 370,
      },
    });

    const publishCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Amount at publish"),
    );
    expect(publishCards).toHaveLength(1);
    expect(priceRows(publishCards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
    ]);
    expect(publishCards[0]!).not.toContain("Total paid");
    expect(publishCards[0]!).not.toContain("Refund total");
    // 全页只有 Refunded 卡一个退款合计，金额是实际退款之和。
    expect(html.match(/>Refund total</g)).toHaveLength(1);
    const refundedCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refunded"),
    );
    expect(priceRows(refundedCards[0]!)).toContainEqual(["Refund total", "NZ$162.35"]);
  });

  it("Grab 前取消、改过价且退款还在处理中（#3020）：「Amount at publish」卡也不显示合计行", () => {
    const html = renderDetail({
      ...CANCELLED_AT_PUBLISH,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 9000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 450, notAutoRefundedCents: 0 },
        paymentFee: { refundedCents: 0, processingCents: 274, notAutoRefundedCents: 0 },
      },
      originalAmounts: {
        jobPriceCents: 12000,
        serviceFeeCents: 630,
        paymentFeeCents: 370,
      },
    });

    const publishCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Amount at publish"),
    );
    expect(priceRows(publishCards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
    ]);
    expect(publishCards[0]!).not.toContain("Refund total");
    // 全页只有 Refund processing 卡一个退款合计，金额是在途退款之和。
    expect(html.match(/>Refund total</g)).toHaveLength(1);
    const processingCards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Refund processing"),
    );
    expect(priceRows(processingCards[0]!)).toContainEqual(["Refund total", "NZ$97.24"]);
  });

  it("Grab 前取消、平台服务费有差额（#3221）：「Amount at publish」卡只显示三项分项，没有合计行", () => {
    // 平台服务费 6.30 只退 3.00、差额 3.00 不自动退（退款分录仍是
    // 6.30）：合计口径是「已退 + 处理中」，Service Fee 逐项不等，
    // 这张卡不显示「Refund total」，免得发单方把差额当成已退金额。
    const html = renderDetail({
      ...CANCELLED_AT_PUBLISH,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 330, processingCents: 0, notAutoRefundedCents: 300 },
        paymentFee: { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
      },
      originalAmounts: {
        jobPriceCents: 12000,
        serviceFeeCents: 630,
        paymentFeeCents: 370,
      },
    });

    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("Amount at publish"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
    ]);
    expect(cards[0]!).not.toContain("Refund total");
    // 差额不进任何合计：全页没有「Refund total」行（Refunded 卡因
    // Service Fee 缺席也不出合计）。
    expect(html).not.toContain("Refund total");
  });

  it("Grab 后取消：金额卡三行分开显示，没有 Total due 也没有退款区（#893，ADR 0004）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 2000,
        callOutFeeCents: 8000,
        serviceFeeCents: 530,
        // 网关已退整笔：显示已退行（#1876 两格）。
        refundedCents: 2000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    expect(html).toContain("Amounts after cancelling");
    expect(html).toContain("Job price refunded");
    expect(html).toContain("Call-out Fee (paid to worker)");
    expect(html).toContain("Service Fee (not refunded)");
    // 三行金额各一次（#19 plumbing 的数字：NZ$20 / NZ$80 / NZ$5.30）。
    expect(html.match(/NZ\$20\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$80\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$5\.30/g)).toHaveLength(1);
    // 不渲染 PriceBreakdown：没有「Total due」合计，也没有明细行的
    // 旧净额（NZ$120 / NZ$9.00 / 合计 NZ$129.00 都不应出现）。
    expect(html).not.toContain("Total due");
    expect(html).not.toContain("NZ$120.00");
    expect(html).not.toContain("NZ$9.00");
    expect(html).not.toContain("NZ$129.00");
    // 发布时金额卡（#695）不渲染：Grab 后取消只有取消金额卡。
    expect(
      textsOf(html, "h2").filter((h) => h === "Amount at publish"),
    ).toHaveLength(0);
    // Grab 后 Service Fee 不退（ADR 0004）：没有退款区。
    expect(html).not.toContain("Refunded");
  });

  it("Grab 后取消（#3020）：金额卡多「Payment Fee (not refunded)」一行，没有退款合计（部分退款）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 370,
        refundCents: 2000,
        callOutFeeCents: 8000,
        serviceFeeCents: 530,
        refundedCents: 2000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    // 四行：退回、Call-out Fee、Service Fee 不退、支付手续费不退
    //（#3020，按 flex 行断言标签与金额同处一行，同 #1065 的写法）。
    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    const rows =
      card!.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const paymentFeeRow = rows.find((row) =>
      row.includes("Payment Fee (not refunded)"),
    );
    expect(paymentFeeRow).toBeDefined();
    expect(paymentFeeRow).toContain("NZ$3.70");
    expect(paymentFeeRow).not.toContain("NZ$20.00");
    expect(paymentFeeRow).not.toContain("NZ$80.00");
    expect(paymentFeeRow).not.toContain("NZ$5.30");
    // 其余三行不混入支付手续费金额。
    const serviceFeeRow = rows.find((row) =>
      row.includes("Service Fee (not refunded)"),
    );
    expect(serviceFeeRow).toBeDefined();
    expect(serviceFeeRow).not.toContain("NZ$3.70");
    // 部分退款路径不加退款合计行。
    expect(card!).not.toContain("Refund total");
  });

  it("Grab 后取消：Call-out Fee 为 0 时不出现该行，另两行仍在（#893）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    expect(html).not.toContain("Call-out Fee");
    expect(html).toContain("Job price refunded");
    expect(html).toContain("Service Fee (not refunded)");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
  });

  it("Grab 后取消：「Job price refunded」与退回金额在同一行里，不混入 Call-out Fee（#1065 拆 2，ADR 0004）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      // loader 用例里「已批准 Variation 后 Grab 后取消」的金额（#1065）：
      // 退回 10510、Call-out Fee 4000、不退的 Service Fee 756。
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 10510,
        callOutFeeCents: 4000,
        serviceFeeCents: 756,
        refundedCents: 10510,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    // 金额卡的每一行是一个 flex 行 div：按行断言标签与金额同处一行
    //（整页 toContain 只能证明「出现过」，对调两行金额时抓不住）。
    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    const rows =
      card!.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const refundRow = rows.find((row) => row.includes("Job price refunded"));
    expect(refundRow).toBeDefined();
    expect(refundRow).toContain("NZ$105.10");
    expect(refundRow).not.toContain("NZ$40.00");
    expect(refundRow).not.toContain("NZ$7.56");
    const callOutRow = rows.find((row) => row.includes("Call-out Fee"));
    expect(callOutRow).toBeDefined();
    expect(callOutRow).toContain("NZ$40.00");
    expect(callOutRow).not.toContain("NZ$105.10");
  });

  // #1876（#1852 拆 5）：退回的 Job 价格按网关结果拆两行——处理中行在
  // 网关退款派发前显示，不说「refunded」；三种状态各有用例。
  it("Grab 后取消、退款还在处理中：显示处理中行，不出现「Job price refunded」（#1876）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 0,
        processingCents: 12000,
        notAutoRefundedCents: 0,
      },
    });

    // 处理中行（标签 + 应退金额同行）在金额卡里。
    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    expect(card).toContain("Job price refund processing");
    expect(card).toContain("NZ$120.00");
    // 网关没退：处理中时不出现「refunded」字样的行（票面验收标准 1）。
    expect(card).not.toContain("Job price refunded");
    // 整页（含取消确认块等）也不出现整词「Refunded」的退款行标签。
    expect(html).not.toContain("Job price refunded");
  });

  it("Grab 后取消、网关已退：按实际退款金额显示已退行（#1876）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    expect(card).toContain("Job price refunded");
    expect(card).toContain("NZ$120.00");
    // 全部退完：处理中行不出现。
    expect(card).not.toContain("Job price refund processing");
  });

  it("Grab 后取消、网关退了一部分（还没写差额记录）：已退与处理中两行分开、金额各归各行（#1876）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 9000,
        processingCents: 3000,
        notAutoRefundedCents: 0,
      },
    });

    // 两行都在；按行断言金额不串行（NZ$90 已退行、NZ$30 处理中行）。
    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    const rows =
      card!.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const refundedRow = rows.find((row) =>
      row.includes("Job price refunded"),
    );
    expect(refundedRow).toBeDefined();
    expect(refundedRow).toContain("NZ$90.00");
    expect(refundedRow).not.toContain("NZ$30.00");
    const processingRow = rows.find((row) =>
      row.includes("Job price refund processing"),
    );
    expect(processingRow).toBeDefined();
    expect(processingRow).toContain("NZ$30.00");
    expect(processingRow).not.toContain("NZ$90.00");
  });

  // #2335：差额记录是终止状态——已退行 + 终态差额行（不会自动退回），
  // 不再撑出处理中行。
  it("Grab 后取消、部分退款（差额记录）：已退行与终态差额行分开，没有处理中行（#1876，#2335）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 9000,
        processingCents: 0,
        notAutoRefundedCents: 3000,
      },
    });

    // 先断言取消金额卡恰好一张，再在卡里按行断言（#2335 review）。
    const cards = cardContents(html).filter((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    const rows =
      card.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const refundedRow = rows.find((row) =>
      row.includes("Job price refunded"),
    );
    expect(refundedRow).toBeDefined();
    expect(refundedRow).toContain("NZ$90.00");
    expect(refundedRow).not.toContain("NZ$30.00");
    // 终态差额行：按元素断言标签与金额（差额与处理中是两回事，#2335）。
    const shortfallRow = rows.find((row) =>
      row.includes("Job price shortfall"),
    );
    expect(shortfallRow).toBeDefined();
    expect(shortfallRow).toContain("NZ$30.00");
    expect(shortfallRow).not.toContain("NZ$90.00");
    // 处理中行不再出现（去掉 processingCents 归 0 的拆分这条会红）。
    expect(card).not.toContain("Job price refund processing");
  });

  it("zh-CN：Grab 后取消、部分退款（差额记录）：已退行与终态差额行分开，没有处理中行（#2335）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        canCancel: false,
        postGrabCancel: {
          paymentFeeCents: 0,
          refundCents: 12000,
          callOutFeeCents: 0,
          serviceFeeCents: 630,
          refundedCents: 9000,
          processingCents: 0,
          notAutoRefundedCents: 3000,
        },
      },
      "zh-CN",
    );

    const cards = cardContents(html).filter((segment) =>
      textsOf(segment, "h2").includes("取消后的金额"),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    const rows =
      card.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const refundedRow = rows.find((row) => row.includes("退回工单价格"));
    expect(refundedRow).toBeDefined();
    expect(refundedRow).toContain("NZ$90.00");
    expect(refundedRow).not.toContain("NZ$30.00");
    const shortfallRow = rows.find((row) =>
      row.includes("工单价格差额（不会自动退回）"),
    );
    expect(shortfallRow).toBeDefined();
    expect(shortfallRow).toContain("NZ$30.00");
    expect(shortfallRow).not.toContain("NZ$90.00");
    expect(card).not.toContain("工单价格退款处理中");
    expect(card).not.toContain("退款处理中");
  });

  // #2335：只有差额（已退 0、处理中 0）时只出差额行，不出 NZ$0.00 的
  // 已退行——NZ$0.00 已退行只留给两格都是 0、没有退款分录的情况。
  it("Grab 后取消、只有差额记录（已退为 0）：只出差额行，不出 NZ$0.00 已退行（#2335）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 12000,
        callOutFeeCents: 0,
        serviceFeeCents: 630,
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: 12000,
      },
    });

    const cards = cardContents(html).filter((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    const rows =
      card.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g) ??
      [];
    const shortfallRow = rows.find((row) =>
      row.includes("Job price shortfall"),
    );
    expect(shortfallRow).toBeDefined();
    expect(shortfallRow).toContain("NZ$120.00");
    expect(rows.some((row) => row.includes("Job price refunded"))).toBe(false);
    expect(card).not.toContain("Job price refund processing");
  });

  // Call-out Fee ≥ 托管净额时账本里没有 "Refund" 分录，两格都是 0：
  // 照现状只显示一行 NZ$0.00 的已退行，不撑出处理中行（#1876）。
  it("Grab 后取消、没有退款分录（两格都是 0）：只显示 NZ$0.00 已退行，没有处理中行（#1876）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 0,
        callOutFeeCents: 12000,
        serviceFeeCents: 630,
        refundedCents: 0,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    const card = cardContents(html).find((segment) =>
      segment.includes("Amounts after cancelling"),
    );
    expect(card).toBeDefined();
    const refundedRow = card!.match(/<div class="flex items-baseline[^"]*">[\s\S]*?<\/div>/g)
      ?.find((row) => row.includes("Job price refunded"));
    // 去掉 `processingCents === 0` 的回落条件这一行就消失，断言会红。
    expect(refundedRow).toBeDefined();
    expect(refundedRow).toContain("NZ$0.00");
    expect(card).not.toContain("Job price refund processing");
  });

  it("已取消且没有已批准 Variation：不渲染 PriceBreakdown 卡，页面上没有空卡（#1065 拆 2，#894）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      approvedVariationCents: 0,
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 10510,
        callOutFeeCents: 4000,
        serviceFeeCents: 756,
        refundedCents: 10510,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    // 价格明细卡不渲染（#783 的决定）：没有「合计应付」。
    expect(html).not.toContain("Total due");
    // 整卡条件（status !== "cancelled" || approvedVariationCents > 0）
    // 改成恒真时会多渲染出一张空卡（内层两个条件都不成立）：每张
    // Card 的开标签后面都必须紧跟内容，不能是直接闭合的空 div。
    const cards = cardContents(html);
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(card.slice(card.indexOf(">") + 1).startsWith("</div>")).toBe(
        false,
      );
    }
  });

  it("改价 / 取消的 409（conflict + intent）：显示 editConflict 文案而不是验收的", () => {
    const html = renderDetail(DETAIL, "en", { conflict: true, intent: "cancel" });

    // 撇号被 HTML 转义成 &#x27;，断言不含撇号的片段。
    expect(html).toContain("status has changed, so it can&#x27;t be changed or cancelled here");
    expect(html).not.toContain("can no longer be accepted here");
  });

  // 取消落败的 409（#3324）：reason=price 用价格专用文案，reason=phase
  // 仍是原 stale 文案；en / zh 各一。按 role="alert" 元素断言（#1101）。
  it.each([
    {
      label: "en",
      reason: "price" as const,
      lang: "en" as Lang,
      text: "The price has changed, so the cancellation amounts may be different. Check the updated amounts and confirm again.",
      marker: "so the cancellation amounts may be different",
      other: "The job's status or price has changed since you opened this page",
      title: "Change price or cancel",
    },
    {
      label: "zh-CN",
      reason: "price" as const,
      lang: "zh-CN" as Lang,
      text: "价格已变化，取消的金额可能不同。请查看更新后的金额再确认。",
      marker: "取消的金额可能不同",
      other: "打开页面后工单的状态或价格有变化",
      title: "改价或取消",
    },
    {
      label: "en",
      reason: "phase" as const,
      lang: "en" as Lang,
      text: "The job's status or price has changed since you opened this page, so the amounts may be different. Check the updated amounts and confirm again.",
      marker: "since you opened this page",
      other: "The price has changed, so the cancellation amounts",
      title: "Change price or cancel",
    },
    {
      label: "zh-CN",
      reason: "phase" as const,
      lang: "zh-CN" as Lang,
      text: "打开页面后工单的状态或价格有变化，取消的金额可能不同。请查看更新后的金额再确认。",
      marker: "打开页面后工单的状态或价格有变化",
      other: "价格已变化",
      title: "改价或取消",
    },
  ])(
    "取消落败 reason=$reason（$label）：alert 用价格专用 / 原 stale 文案",
    ({ reason, lang, text, marker, other, title }) => {
      const html = renderDetail(DETAIL, lang, {
        conflict: true,
        intent: "cancelStale",
        reason,
      });

      // 页面先有 alert（目标存在且恰好一条），再断言它不含另一条文案。
      expect(alertTexts(html)).toContain(text);
      expect(alertTexts(html)).toHaveLength(1);
      expect(alertTexts(html)[0]).not.toContain(other);
      // #3435：卡片正在渲染（DETAIL 是 open），提示放进「改价或取消」
      // 卡片内、按钮附近（嵌套深度 > 0），不再落在页面底部。
      expect(alertDepthInCardOf(html, title, marker)).toBeGreaterThan(0);
    },
  );

  // 阶段落败带服务端重读的当前状态（CAN-024，#3828）：reason=phase 且带
  // currentStatus 时用点明当前状态的专用文案，状态名与标题徽章同一条；
  // en / zh × open / grabbed。整页恰好一条提示，不再是通用 stale 文案
  //（不带 currentStatus 的 phase 仍走通用文案，见上面的 it.each）。
  it.each([
    {
      label: "en",
      currentStatus: "open" as const,
      lang: "en" as Lang,
      text: "This job is now Waiting for a worker, so it can't be cancelled with the amounts you saw. Check the updated details and try again.",
    },
    {
      label: "en",
      currentStatus: "grabbed" as const,
      lang: "en" as Lang,
      text: "This job is now Worker assigned, so it can't be cancelled with the amounts you saw. Check the updated details and try again.",
    },
    {
      label: "zh-CN",
      currentStatus: "open" as const,
      lang: "zh-CN" as Lang,
      text: "工单当前状态是「等待接单」，不能按刚才看到的金额取消。请查看更新后的内容再操作。",
    },
    {
      label: "zh-CN",
      currentStatus: "grabbed" as const,
      lang: "zh-CN" as Lang,
      text: "工单当前状态是「已有工人接单」，不能按刚才看到的金额取消。请查看更新后的内容再操作。",
    },
  ])(
    "取消阶段落败带 currentStatus=$currentStatus（$label）：整页唯一一条 alert 是 cancelJob.statusStale 的文案，含当前状态名",
    ({ currentStatus, lang, text }) => {
      const html = renderDetail(
        { ...DETAIL, status: currentStatus, canCancel: true },
        lang,
        {
          conflict: true,
          intent: "cancelStale",
          reason: "phase",
          currentStatus,
        },
      );

      // 提示存在且恰好一条，再逐字比对：换错状态名、漏填 {status}、回落到
      // 通用 stale / 价格文案都会变红。
      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toBe(text);
    },
  );

  // 改价落败的 409（#3435）：reason=price 用价格专用文案（含服务端重读
  // 的当前价），reason=phase 仍是原 editConflict 文案；en / zh 各一，
  // 提示都在「改价或取消」卡片内、整页恰好一条。
  it.each([
    {
      label: "en",
      reason: "price" as const,
      lang: "en" as Lang,
      text: "The price was just changed to NZ$120.00. Please check it before changing again.",
      marker: "was just changed to NZ$120.00",
      other: "This job&#x27;s status has changed",
      title: "Change price or cancel",
    },
    {
      label: "zh-CN",
      reason: "price" as const,
      lang: "zh-CN" as Lang,
      text: "价格刚刚被改为 NZ$120.00，请确认后再改价",
      marker: "价格刚刚被改为",
      other: "这一单的状态已变化",
      title: "改价或取消",
    },
    {
      label: "en",
      reason: "phase" as const,
      lang: "en" as Lang,
      text: "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
      marker: "Refresh to see the latest status",
      other: "was just changed to NZ$120.00",
      title: "Change price or cancel",
    },
    {
      label: "zh-CN",
      reason: "phase" as const,
      lang: "zh-CN" as Lang,
      text: "这一单的状态已变化，无法在这里改价或取消，刷新后查看最新状态。",
      marker: "这一单的状态已变化",
      other: "价格刚刚被改为",
      title: "改价或取消",
    },
  ])(
    "改价落败 reason=$reason（$label）：alert 用价格专用 / 原 editConflict 文案",
    ({ reason, lang, text, marker, other, title }) => {
      const html = renderDetail(DETAIL, lang, {
        conflict: true,
        intent: "changePrice",
        reason,
        currentPrice: reason === "price" ? 12000 : undefined,
      });

      // 整页恰好一条 alert，且文案对（价格专用含金额 / 通用 editConflict
      // 不含金额）。
      expect(alertTexts(html)).toContain(text);
      expect(alertTexts(html)).toHaveLength(1);
      expect(alertTexts(html)[0]).not.toContain(other);
      // 提示在「改价或取消」卡片内（#3435，嵌套深度 > 0），页面底部不再
      // 重复同一条。
      expect(alertDepthInCardOf(html, title, marker)).toBeGreaterThan(0);
    },
  );

  // 卡片不渲染（已取消，canEdit / canCancel 都是 false）时回落到卡片外
  // （#3435）：409 重读后阶段已被推进，文案仍要能看到。
  it("卡片不渲染（已取消）：改价落败的提示回落到卡片外，整页仍恰好一条", () => {
    const html = renderDetail(
      { ...DETAIL, status: "cancelled", canEdit: false, canCancel: false },
      "en",
      {
        conflict: true,
        intent: "changePrice",
        reason: "price",
        currentPrice: 12000,
      },
    );

    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)[0]).toContain(
      "The price was just changed to NZ$120.00",
    );
    // 卡没了，提示的嵌套深度是 -1（找不到「改价或取消」卡）。
    expect(
      alertDepthInCardOf(html, "Change price or cancel", "was just changed to"),
    ).toBe(-1);
  });

  it("改价的 400（priceUnchanged，输入未变）：字段错误回显", () => {
    const html = renderDetail(DETAIL, "en", {
      fieldErrors: { price: "priceUnchanged" },
      priceValue: "120.00",
    });

    expect(html).toContain("This is already the current price.");
  });

  it("改价的 400 但输入已改（priceValue 不同）：不回显旧错误", () => {
    const html = renderDetail(DETAIL, "en", {
      fieldErrors: { price: "priceUnchanged" },
      priceValue: "999.00",
    });

    expect(html).not.toContain("This is already the current price.");
  });

  it.each([
    [
      "paymentNotAuthorized",
      "permission to use the Organization&#x27;s payment method to raise the price.",
      "你没有使用企业付款方式加价的权限。",
    ],
    [
      "paymentLimitExceeded",
      "Raising the price would exceed your per-job payment limit for the Organization.",
      "加价后的总额超过你对企业单张付款的上限。",
    ],
  ])(
    "改价被拒（%s，#1137）：en / zh-CN 字段错误回显各自的文案",
    (code, en, zh) => {
      const actionData = {
        fieldErrors: { price: code },
        priceValue: "120.00",
      };

      expect(renderDetail(DETAIL, "en", actionData)).toContain(en);
      expect(renderDetail(DETAIL, "zh-CN", actionData)).toContain(zh);
    },
  );
});

describe("/requester/jobs/:jobId 渲染：改价 / 取消（#394，zh-CN）", () => {
  it("open：中文文案的改价卡标题、字段、两个按钮", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("改价或取消");
    expect(html).toContain("新的工单价格");
    expect(html).toContain("更新价格");
    expect(html).toContain("取消工单");
  });

  // #3421：无付款权限的 Member（canIncreasePrice false）的中文提示，
  // 按元素断言且只出现一次（#1101）。
  it("无付款权限的 Member（canIncreasePrice false）：权限提示「加价需要由有付款权限的成员操作」只出现一次", () => {
    const html = renderDetail({ ...DETAIL, canIncreasePrice: false }, "zh-CN");

    expect(
      textsOf(html, "p").filter((text) => text === "加价需要由有付款权限的成员操作"),
    ).toHaveLength(1);
  });

  it("checkedIn：只有取消入口；确认块三行金额的中文文案（#784）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: true,
        cancelCheckedIn: true,
        cancelCallOutFeeCents: 4000,
        cancelRefundCents: 8000,
      },
      "zh-CN",
    );

    expect(html).toContain("取消工单");
    expect(html).not.toContain("新的工单价格");
    // Check-in 后：支付 Call-out Fee、退回余额、平台服务费不退。
    // #2810：正文写明是在时间窗口内带定位签到。
    expect(html).toContain(
      "工人在时间窗口内且带定位签到，取消将支付本次上门的 Call-out Fee",
    );
    expect(html).toContain("Call-out Fee（付给工人）");
    expect(html).toContain("NZ$40.00");
    expect(html).toContain("退回工单价格");
    expect(html).toContain("NZ$80.00");
    expect(html).toContain("平台服务费（不退）");
  });

  it("checkedIn 但 Call-out Fee 为 0：中文正文说明不付的原因，没有 Call-out Fee 行（#2810）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: true,
        cancelCheckedIn: true,
        cancelCallOutFeeCents: 0,
        cancelRefundCents: 12000,
      },
      "zh-CN",
    );

    expect(html).toContain(
      "工人已签到，但不是在时间窗口内带定位签到，这次不支付 Call-out Fee",
    );
    expect(html).not.toContain("取消将支付本次上门的 Call-out Fee");
    expect(html).not.toContain("Call-out Fee（付给工人）");
    expect(html).toContain("退回工单价格");
    expect(html).toContain("平台服务费（不退）");
  });

  it("No-show 后取消：确认块是全退正文，两行退回金额（#2602，ADR 0004 / 0022）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "withdrawn",
        canEdit: false,
        canCancel: true,
        cancelNoShow: true,
        cancelCheckedIn: false,
        cancelCallOutFeeCents: 0,
        cancelRefundCents: 12000,
        cancelFeeNetCents: 630,
      },
      "zh-CN",
    );

    expect(html.match(/>取消工单</g)).toHaveLength(2);
    // 全退正文：不是「平台服务费不退」的 Grab 后文案。
    expect(textsOf(html, "p")).toContain(
      "工人已被判 No-show（未到场）。取消将全额退还这一单已支付的金额：",
    );
    expect(html).not.toContain("平台服务费不退");
    expect(html).not.toContain("Call-out Fee");
    // 两行退回金额按元素断言（#1101）。
    const rows = priceRows(html).filter(
      ([label]) =>
        label === "工单价格（退回）" || label === "平台服务费（退回）",
    );
    expect(rows).toEqual([
      ["工单价格（退回）", "NZ$120.00"],
      ["平台服务费（退回）", "NZ$6.30"],
    ]);
  });

  it("已取消：退款区的中文标题与两行金额", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        canCancel: false,
        // 网关退款已派发：全部显示 Refunded（#1875）。
        refund: {
          jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        },
      },
      "zh-CN",
    );

    expect(html).toContain("已退款");
    expect(html).toContain("已取消");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    // 已取消不渲染价格明细（#783 的决定），Job 价格只在退款区出现一次。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
    // 「工单价格」「平台服务费」由退款卡提供；不渲染 PriceBreakdown：
    // 没有「合计应付」，也没有旧净额 NZ$9.00 与合计 NZ$129.00。
    expect(html).not.toContain("合计应付");
    expect(html).not.toContain("NZ$9.00");
    expect(html).not.toContain("NZ$129.00");
  });

  it("Grab 前取消：「发布时金额」卡显示发布时的两行金额，卡里没有「合计应付」（#695 拆 4d-4）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        canCancel: false,
        // 网关退款已派发：退款区照旧显示（#1875）。
        refund: {
          jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        },
        originalAmounts: { jobPriceCents: 12000, serviceFeeCents: 630, paymentFeeCents: 0 },
      },
      "zh-CN",
    );

    // 卡存在且唯一（按 h2 标题定位，#1101）。
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("发布时金额"),
    );
    expect(cards).toHaveLength(1);
    // 两行分项加退款合计（#3020）：支付手续费为 0（旧快照平台承担）
    // 不出该行，合计只算两项。标签用 common.term 的译名；金额与退款区
    // 相同，文本全页会重复，只按这张卡断言。
    expect(priceRows(cards[0]!)).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.30"],
      ["退款合计", "NZ$126.30"],
    ]);
    // 卡里没有「合计应付」（#783）。
    expect(cards[0]!).not.toContain("合计应付");
    expect(cards[0]!).not.toContain("支付手续费");
    // 退款区照旧单独显示。
    expect(textsOf(html, "h2")).toContain("已退款");
  });

  it("open（#3020）：中文确认块三行退款金额都写「（退回）」（#3808），下面是退款合计", () => {
    const html = renderDetail({ ...DETAIL, paymentFeeCents: 370 }, "zh-CN");

    expect(dialogRows(dialogHtml(html, "取消这一单"))).toEqual([
      ["工单价格（退回）", "NZ$120.00"],
      ["平台服务费（退回）", "NZ$9.00"],
      ["支付手续费（退回）", "NZ$3.70"],
      ["退款合计", "NZ$132.70"],
    ]);
  });

  it("Grab 前取消、改过价（#3020）：「发布时金额」卡不显示合计行，退款合计只在已退款卡", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        canCancel: false,
        refund: {
          jobPrice: { refundedCents: 15000, processingCents: 0, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 750, processingCents: 0, notAutoRefundedCents: 0 },
          paymentFee: { refundedCents: 485, processingCents: 0, notAutoRefundedCents: 0 },
        },
        originalAmounts: { jobPriceCents: 12000, serviceFeeCents: 630, paymentFeeCents: 370 },
      },
      "zh-CN",
    );

    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes("发布时金额"),
    );
    expect(priceRows(cards[0]!)).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.30"],
      ["支付手续费", "NZ$3.70"],
    ]);
    expect(cards[0]!).not.toContain("实付合计");
    expect(html.match(/>退款合计</g)).toHaveLength(1);
  });

  it("Grab 后取消：金额卡的中文标题与三行金额，没有「合计应付」（#893）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        canCancel: false,
        postGrabCancel: {
          paymentFeeCents: 0,
          refundCents: 2000,
          callOutFeeCents: 8000,
          serviceFeeCents: 530,
          refundedCents: 2000,
          processingCents: 0,
        notAutoRefundedCents: 0,
        },
      },
      "zh-CN",
    );

    expect(html).toContain("取消后的金额");
    expect(html).toContain("退回工单价格");
    expect(html).toContain("Call-out Fee（付给工人）");
    expect(html).toContain("平台服务费（不退）");
    expect(html.match(/NZ\$20\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$80\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$5\.30/g)).toHaveLength(1);
    // 没有 PriceBreakdown 的「合计应付」，也没有「已退款」区。
    expect(html).not.toContain("合计应付");
    expect(html).not.toContain("已退款");
    // 发布时金额卡（#695）不渲染：Grab 后取消只有取消金额卡。
    expect(
      textsOf(html, "h2").filter((h) => h === "发布时金额"),
    ).toHaveLength(0);
  });
});

// 待补付区块（#2124，ADR 0018）：open 的单有 pending 的 Price Change
// Top-up 时，价格卡里旧价仍在，徽章旁是新价格，再带去付款页的链接与
//「放弃补付」按钮（#2294）；applied / Job 不是 open 不渲染。补付期间
// 降过价（stale，#2154）不给付款链接、只给放弃。按元素断言（#1101）：
// 价格行用 priceRows、链接用 linkHrefsByName、提示用 alertTexts，否定
// 断言前先确认价格元素存在且唯一（priceCard 里 toHaveLength(1)）、
// 放弃入口存在且唯一。
describe("/requester/jobs/:jobId 渲染：待补付（#2124，en）", () => {
  const PENDING = {
    ...DETAIL,
    // totalCents 1050 = 差额 1000 + Service Fee 差值 50（#2353 确认框
    // 写明的金额）。
    pendingTopUp: {
      id: "top-up-1",
      newPrice: 13000,
      stale: false,
      canPay: true,
      totalCents: 1050,
    },
  };
  const ABANDON = "Abandon top-up";

  /** 放弃入口存在且唯一（否定断言的前提）：触发按钮与确认框的确认
   *  按钮各一个（ConfirmDialog 关闭态也渲染内容，SSR 里都在）。 */
  function expectAbandonEntries(html: string) {
    expect(
      textsOf(html, "button").filter((b) => b === ABANDON),
    ).toHaveLength(2);
    expect(textsOf(html, "h2")).toContain("Abandon this top-up?");
  }

  it("open 有 pending Top-up：旧价仍在，徽章旁是新价格，链接去付款页，旁边有放弃按钮", () => {
    const html = renderDetail(PENDING);

    const card = priceCard(html, "Job price");
    // 明细仍是旧价三行；待补付行是徽章文字配新价格（同一段 Card 里）；
    // 确认框正文后跟金额行（#2353：写明这笔待补付的金额），再跟放弃后
    // 价格一行（R5-18，#3021：等于加价前的现价 NZ$120.00）。
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$129.00"],
      ["Top-up pending", "NZ$130.00"],
      ["Top-up amount (incl. Service Fee and Payment Fee)", "NZ$10.50"],
      ["Job price after abandoning", "NZ$120.00"],
    ]);
    // 链接去付款页的 ?topUp= 分支（#2123）：带这笔 Top-up 的 id。
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([
      "/requester/jobs/job-1/pay?topUp=top-up-1",
    ]);
    // 放弃入口与二次确认弹窗（#2294）都在。
    expectAbandonEntries(html);
    // 没降过价：没有失效说明。
    expect(textsOf(html, "p")).not.toContain(
      "The price has changed; this top-up no longer applies",
    );
  });

  it("补付期间降过价（stale）：没有付款链接，显示失效说明，只给放弃", () => {
    const html = renderDetail({
      ...PENDING,
      pendingTopUp: { id: "top-up-1", newPrice: 13000, stale: true, canPay: true, totalCents: 1050 },
    });

    // 否定断言的前提：放弃入口存在且唯一。
    expectAbandonEntries(html);
    // 失效说明是区块里的段落，按元素比对文案（#2154）。
    expect(textsOf(html, "p")).toContain(
      "The price has changed; this top-up no longer applies",
    );
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
  });

  it("放弃失败（409 topUpError=abandonFailed）：role=alert 一行提示，待补付区块仍在", () => {
    const html = renderDetail(PENDING, "en", { topUpError: "abandonFailed" });

    expect(alertTexts(html)).toEqual([
      "This top-up has already been paid, so it can no longer be abandoned",
    ]);
    expectAbandonEntries(html);
  });

  it("加价撞上失效的待补付（409 topUpError=abandonFirst）：role=alert 提示先放弃", () => {
    const html = renderDetail(
      {
        ...PENDING,
        pendingTopUp: { id: "top-up-1", newPrice: 13000, stale: true, canPay: true, totalCents: 1050 },
      },
      "en",
      { topUpError: "abandonFirst" },
    );

    expect(alertTexts(html)).toEqual([
      "There is a stale top-up pending; abandon it before changing the price again",
    ]);
    // 失效说明与放弃入口都在，付款链接仍然没有。
    expect(textsOf(html, "p")).toContain(
      "The price has changed; this top-up no longer applies",
    );
    expectAbandonEntries(html);
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
  });

  it("加价撞上目标价不同的待补付（409 topUpError=pendingFirst）：role=alert 提示先付款或放弃，金额按 en 格式化（PCH-007）", () => {
    // 那笔待补付目标价 15000（改价 150 没付款，又改到别的价）。
    const html = renderDetail(
      {
        ...PENDING,
        pendingTopUp: { id: "top-up-1", newPrice: 15000, stale: false, canPay: true, totalCents: 1050 },
      },
      "en",
      { topUpError: "pendingFirst", pendingNewPrice: 15000 },
    );

    // 提示带那笔待补付的目标价，不是这次输入的价（完整文案比对）。
    expect(alertTexts(html)).toEqual([
      "You already have a pending top-up to change the price to NZ$150.00. Pay or abandon it before changing the price again",
    ]);
    // 待补付区块仍是那笔 150 的：去付款、放弃补付入口都在。
    expectAbandonEntries(html);
    expect(
      linkHrefsByName(html, "Pay the top-up").map(
        (href) => new URL(href, "http://x").searchParams.get("topUp"),
      ),
    ).toEqual(["top-up-1"]);
  });

  it("没有付款权限的 Member（canPay false）：待补付与金额仍在，按钮换成一行提示（#2353）", () => {
    const html = renderDetail({
      ...PENDING,
      pendingTopUp: {
        id: "top-up-1",
        newPrice: 13000,
        stale: false,
        canPay: false,
        totalCents: 1050,
      },
    });

    // 否定断言的前提：待补付区块存在且唯一（徽章 + 新价格一对）；
    // 确认框金额行不在（按钮与确认框都不渲染）。
    const card = priceCard(html, "Job price");
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$129.00"],
      ["Top-up pending", "NZ$130.00"],
    ]);
    // 两个按钮都不给：「去付款」是链接，「放弃补付」是按钮，各查一处。
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
    expect(textsOf(html, "button")).not.toContain("Abandon top-up");
    expect(textsOf(html, "h2")).not.toContain("Abandon this top-up?");
    // 换成一行提示。
    expect(textsOf(html, "p")).toContain(
      "This top-up needs to be completed by a member with permission to pay",
    );
  });

  it("失效（stale）的待补付 + 没有付款权限的 Member：失效说明与权限提示都在，「放弃补付」也不给（#2362 代理验收补充）", () => {
    const html = renderDetail({
      ...PENDING,
      pendingTopUp: {
        id: "top-up-1",
        newPrice: 13000,
        stale: true,
        canPay: false,
        totalCents: 1050,
      },
    });

    // 否定断言的前提：待补付区块存在且唯一（失效说明在区块里）。
    const card = priceCard(html, "Job price");
    expect(
      priceRows(card).filter(([label]) => label === "Top-up pending"),
    ).toHaveLength(1);
    expect(textsOf(html, "p")).toContain(
      "The price has changed; this top-up no longer applies",
    );
    // stale 不能让没权限的人拿回放弃入口。
    expect(textsOf(html, "button")).not.toContain("Abandon top-up");
    expect(textsOf(html, "h2")).not.toContain("Abandon this top-up?");
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
    expect(textsOf(html, "p")).toContain(
      "This top-up needs to be completed by a member with permission to pay",
    );
  });

  it("409 提示在价格卡内、待补付区块下方：这笔已转 applied（pendingTopUp null）时提示仍可见（#2353）", () => {
    const html = renderDetail(
      { ...DETAIL, jobPriceCents: 13000 },
      "en",
      { topUpError: "abandonFailed" },
    );

    // 区块不再渲染（否定断言的前提：价格元素存在且唯一）。
    const card = priceCard(html, "Job price");
    expect(
      priceRows(card).filter(([label]) => label === "Top-up pending"),
    ).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain("Abandon top-up");
    // 提示仍然可见：整页只有这一条，且在价格卡片段里（价格卡内、
    // 待补付区块下方——区块不渲染时提示仍在卡内，#3320 对齐规格描述）。
    expect(alertTexts(html)).toEqual([
      "This top-up has already been paid, so it can no longer be abandoned",
    ]);
    expect(alertTexts(card)).toEqual([
      "This top-up has already been paid, so it can no longer be abandoned",
    ]);
  });

  it("409 abandonFirst 提示在价格卡内、待补付区块下方：pendingTopUp null 时提示仍可见（#2353）", () => {
    const html = renderDetail(
      { ...DETAIL, jobPriceCents: 13000 },
      "en",
      { topUpError: "abandonFirst" },
    );

    // 区块不再渲染（否定断言的前提：价格元素存在且唯一）。
    const card = priceCard(html, "Job price");
    expect(
      priceRows(card).filter(([label]) => label === "Top-up pending"),
    ).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain("Abandon top-up");
    // 提示仍然可见：整页只有这一条，且在价格卡片段里（价格卡内、
    // 待补付区块下方——区块不渲染时提示仍在卡内，#3320 对齐规格描述）。
    expect(alertTexts(html)).toEqual([
      "There is a stale top-up pending; abandon it before changing the price again",
    ]);
    expect(alertTexts(card)).toEqual([
      "There is a stale top-up pending; abandon it before changing the price again",
    ]);
  });

  it("Top-up applied（没有 pending）：徽章与链接都不出现，只显示新价格", () => {
    const html = renderDetail({ ...DETAIL, jobPriceCents: 13000 });

    // 否定断言的前提：价格元素存在且唯一。
    const card = priceCard(html, "Job price");
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$130.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$139.00"],
    ]);
    expect(textsOf(html, "span")).not.toContain("Top-up pending");
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
  });

  it("Job 不是 open（被 Grab）：不渲染徽章与链接，明细照旧", () => {
    const html = renderDetail({
      ...PENDING,
      status: "grabbed",
      canEdit: false,
      canCancel: true,
    });

    // 否定断言的前提：价格元素存在且唯一。
    const card = priceCard(html, "Job price");
    expect(priceRows(card)).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$9.00"],
      ["Total due", "NZ$129.00"],
    ]);
    expect(textsOf(html, "span")).not.toContain("Top-up pending");
    expect(linkHrefsByName(html, "Pay the top-up")).toEqual([]);
  });
});

describe("/requester/jobs/:jobId 渲染：待补付（#2124，zh-CN）", () => {
  it("open 有 pending Top-up：徽章「待补付」、新价格与「去付款」链接，旁边有放弃按钮", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        pendingTopUp: { id: "top-up-1", newPrice: 13000, stale: false, canPay: true, totalCents: 1050 },
      },
      "zh-CN",
    );

    const card = priceCard(html, "工单价格");
    // 确认框正文后跟金额行（#2353：写明这笔待补付的金额），再跟放弃后
    // 价格一行（R5-18，#3021：等于加价前的现价 NZ$120.00）。
    expect(priceRows(card)).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$9.00"],
      ["合计应付", "NZ$129.00"],
      ["待补付", "NZ$130.00"],
      ["待补付金额（含平台服务费和支付手续费）", "NZ$10.50"],
      ["放弃后的工单价格", "NZ$120.00"],
    ]);
    expect(linkHrefsByName(html, "去付款")).toEqual([
      "/requester/jobs/job-1/pay?topUp=top-up-1",
    ]);
    // 放弃入口（触发按钮 + 确认框确认按钮各一）与二次确认弹窗。
    expect(
      textsOf(html, "button").filter((b) => b === "放弃补付"),
    ).toHaveLength(2);
    expect(textsOf(html, "h2")).toContain("确定放弃这笔补付吗？");
  });

  it("没有付款权限的 Member（canPay false）：按钮换成「需要由有付款权限的成员完成补付」（#2353）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        pendingTopUp: {
          id: "top-up-1",
          newPrice: 13000,
          stale: false,
          canPay: false,
          totalCents: 1050,
        },
      },
      "zh-CN",
    );

    // 否定断言的前提：待补付区块存在且唯一。
    const card = priceCard(html, "工单价格");
    expect(
      priceRows(card).filter(([label]) => label === "待补付"),
    ).toHaveLength(1);
    // 两个按钮都不给。
    expect(linkHrefsByName(html, "去付款")).toEqual([]);
    expect(
      textsOf(html, "button").filter((b) => b === "放弃补付"),
    ).toHaveLength(0);
    expect(textsOf(html, "h2")).not.toContain("确定放弃这笔补付吗？");
    // 换成一行提示。
    expect(textsOf(html, "p")).toContain("需要由有付款权限的成员完成补付");
  });

  it("补付期间降过价（stale）：没有「去付款」链接，显示失效说明，只给放弃", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        pendingTopUp: { id: "top-up-1", newPrice: 13000, stale: true, canPay: true, totalCents: 1050 },
      },
      "zh-CN",
    );

    // 否定断言的前提：放弃入口存在且唯一。
    expect(
      textsOf(html, "button").filter((b) => b === "放弃补付"),
    ).toHaveLength(2);
    expect(textsOf(html, "h2")).toContain("确定放弃这笔补付吗？");
    expect(textsOf(html, "p")).toContain("价格已变，这笔补付已失效");
    expect(linkHrefsByName(html, "去付款")).toEqual([]);
  });

  it("放弃失败：role=alert「这笔补付已经付款成功，无法放弃」", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        pendingTopUp: { id: "top-up-1", newPrice: 13000, stale: false, canPay: true, totalCents: 1050 },
      },
      "zh-CN",
      { topUpError: "abandonFailed" },
    );

    expect(alertTexts(html)).toEqual(["这笔补付已经付款成功，无法放弃"]);
    expect(
      textsOf(html, "button").filter((b) => b === "放弃补付"),
    ).toHaveLength(2);
  });

  it("加价撞上目标价不同的待补付：role=alert「已有一笔改价到 NZ$150.00 的待补付…」（PCH-007）", () => {
    // 那笔待补付目标价 15000（改价 150 没付款，又改到别的价）。
    const html = renderDetail(
      {
        ...DETAIL,
        pendingTopUp: { id: "top-up-1", newPrice: 15000, stale: false, canPay: true, totalCents: 1050 },
      },
      "zh-CN",
      { topUpError: "pendingFirst", pendingNewPrice: 15000 },
    );

    // 提示带那笔待补付的目标价（formatNzd 的结果），完整文案比对。
    expect(alertTexts(html)).toEqual([
      "已有一笔改价到 NZ$150.00 的待补付，请先付款或放弃这笔补付后再改价",
    ]);
    // 待补付区块仍是那笔 150 的：去付款链接指向它。
    expect(linkHrefsByName(html, "去付款")).toEqual([
      "/requester/jobs/job-1/pay?topUp=top-up-1",
    ]);
  });

  it("Top-up applied：不渲染待补付区块（否定断言前先确认价格元素唯一）", () => {
    const html = renderDetail({ ...DETAIL, jobPriceCents: 13000 }, "zh-CN");

    const card = priceCard(html, "工单价格");
    expect(priceRows(card)).toEqual([
      ["工单价格", "NZ$130.00"],
      ["平台服务费", "NZ$9.00"],
      ["合计应付", "NZ$139.00"],
    ]);
    expect(textsOf(html, "span")).not.toContain("待补付");
    expect(linkHrefsByName(html, "去付款")).toEqual([]);
  });
});

describe("/requester/jobs/:jobId 渲染：Variation（#602，en）", () => {
  const PENDING: DetailData = {
    ...DETAIL,
    status: "checkedIn",
    canEdit: false,
    canCancel: false,
    variationActionable: true,
    variation: { amount: 2500, noteText: "Stairs", status: "pending" },
    variationIndex: 2,
    pendingVariationFeeCents: 125,
  };

  it("待批准：追加金额、说明、追加 Service Fee 单独一行与「批准」「拒绝」按钮都在", () => {
    const html = renderDetail(PENDING);

    expect(html).toContain("Variation from the worker");
    expect(html).toContain("Additional amount");
    expect(html).toContain("Stairs");
    expect(html).toContain("Additional Service Fee");
    // 追加金额与追加 Service Fee 各出现一次（单独两行，不合并成一个数）。
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.25/g)).toHaveLength(1);
    // 两个按钮各自带 hidden intent（#601 的 action 分发）。
    expect(html).toContain('name="intent" value="approveVariation"');
    expect(html).toContain('name="intent" value="rejectVariation"');
    // 收款开关可用（paymentAvailable true）：待批准卡片先确认存在且
    // 唯一（#1101），卡内「批准」恰好 1 个、不显示「暂不支持在线批准」
    // 说明（#1854；#1993 拆 1/3 起开关打开时说明自然隐藏）。
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card.match(/>Approve<\/button>/g)).toHaveLength(1);
    expect(card).toContain(">Reject</button>");
    const paragraphs = textsOf(card, "p").map((text) =>
      text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
    );
    // textsOf 确实抓到了这张卡里的 <p>（否定断言不空过，#1101）。
    expect(paragraphs).toContain("Details");
    // 说明整句不存在（不是碰巧没匹配到子串）。
    expect(
      paragraphs.filter(
        (text) =>
          text ===
          "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
      ),
    ).toHaveLength(0);
    // 两个表单都带回这条 Variation 的序号（#602 验收：页面过期不按新那条扣款）。
    expect(
      html.match(/name="variationIndex" value="2"/g),
    ).toHaveLength(2);
  });

  it("待批准：价格明细的 Service Fee 用发布时的净额，不含待批准的追加（ADR 0004）", () => {
    const html = renderDetail(PENDING);

    // checkedIn 没有取消确认框（open 才有）：明细行的 Service Fee 与
    // 合计各一次，都是发布口径（900 / 12000+900）。
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
  });

  it("待批准（#2994）：Payment Fee 单独一行，合计是追加金额 + 追加 Service Fee + 支付手续费", () => {
    const html = renderDetail({ ...PENDING, pendingVariationPaymentFeeCents: 101 });

    // 卡片先确认存在且唯一（#1101），再按行断言（标签 + 金额成对）。
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Additional amount", "NZ$25.00"],
      ["Additional Service Fee", "NZ$1.25"],
      ["Payment Fee", "NZ$1.01"],
      ["Total due", "NZ$27.26"],
    ]);
  });

  it("待批准（#2994）：pendingVariationPaymentFeeCents 为 null（旧快照没有费率）时没有 Payment Fee 行，合计为两项", () => {
    const html = renderDetail(PENDING);

    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Additional amount", "NZ$25.00"],
      ["Additional Service Fee", "NZ$1.25"],
      ["Total due", "NZ$26.25"],
    ]);
    expect(cards[0]!).not.toContain("Payment Fee");
  });

  it("待批准（#2994）：pendingVariationPaymentFeeCents 为 0（费率 0/0）时同样没有 Payment Fee 行", () => {
    const html = renderDetail({ ...PENDING, pendingVariationPaymentFeeCents: 0 });

    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    expect(priceRows(cards[0]!)).toEqual([
      ["Additional amount", "NZ$25.00"],
      ["Additional Service Fee", "NZ$1.25"],
      ["Total due", "NZ$26.25"],
    ]);
    expect(cards[0]!).not.toContain("Payment Fee");
  });

  it("待批准（带 noteEn）：说明显示英文版本并标注以英文为准，原文收进「原文」展开区（#809 拆 3/3）", () => {
    const html = renderDetail({
      ...PENDING,
      variation: {
        amount: 2500,
        noteText: "需要额外搬运楼梯上的家具",
        noteLang: "zh-CN",
        noteEn: "Extra furniture carry up the stairs",
        status: "pending",
      },
    });

    // 主文字是英文版本，紧跟「以英文版本为准」标注。
    expect(html).toContain("Extra furniture carry up the stairs");
    expect(html).toContain("The English version is binding.");
    // 原文收进「原文」展开区（无译文时 TranslatedText 只渲染原文）。
    expect(html).toContain("Original");
    expect(html).toContain("需要额外搬运楼梯上的家具");
    // en 阅读者不翻原文：没有译文标记，英文也不重复出现。
    expect(html).not.toContain("Machine translated");
    expect(html.match(/Extra furniture carry up the stairs/g)).toHaveLength(1);
  });

  it("待批准（无 noteEn、有译文）：说明用 TranslatedText 显示译文与原文，不显示英文为准标注（#809 拆 3/3）", () => {
    const html = renderDetail({
      ...PENDING,
      variation: {
        amount: 2500,
        noteText: "需要额外搬运楼梯上的家具",
        noteLang: "zh-CN",
        translatedNote: "[en] 需要额外搬运楼梯上的家具",
        status: "pending",
      },
    });

    // 没有 noteEn 的 Variation（原文是英文 / 旧数据）照旧 #807 结构：
    // 译文为主文字、标「机器翻译」，原文收进「Show original」。
    expect(html).toContain("[en] 需要额外搬运楼梯上的家具");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("需要额外搬运楼梯上的家具");
    expect(html).not.toContain("The English version is binding.");
  });

  it("收款开关关着（paymentAvailable false）：按钮区上方显示「暂不支持在线批准」说明，不渲染「批准」，「拒绝」仍在", () => {
    const html = renderDetail({ ...PENDING, paymentAvailable: false });

    // 否定断言之前先确认待批准卡片存在且唯一（#1101）。
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0];
    // 「拒绝」恰好 1 个。
    expect(card.match(/>Reject<\/button>/g)).toHaveLength(1);
    // 说明 <p> 恰好 1 个，整句等于完整英文文案（撇号在 HTML 里被转义，
    // 同 alertTexts 先还原再整句比对）。
    const paragraphs = textsOf(card, "p").map((text) =>
      text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
    );
    expect(
      paragraphs.filter(
        (text) =>
          text ===
          "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
      ),
    ).toHaveLength(1);
    // 说明在按钮区上方：先于「拒绝」表单出现。
    expect(
      card.indexOf("Approving additional payment online") <
        card.indexOf('name="intent" value="rejectVariation"'),
    ).toBe(true);
    // 不渲染「批准」。
    expect(card).not.toContain('name="intent" value="approveVariation"');
    expect(card).not.toContain(">Approve</button>");
  });

  it("没有 Category 快照（pendingVariationFeeCents null）：不渲染「批准」与追加 Service Fee 行", () => {
    const html = renderDetail({ ...PENDING, pendingVariationFeeCents: null });

    expect(html).not.toContain("Additional Service Fee");
    expect(html).not.toContain("NZ$1.25");
    expect(html).not.toContain('name="intent" value="approveVariation"');
    expect(html).toContain('name="intent" value="rejectVariation"');
  });

  it("已批准：四行金额分开（原 Job 价格、发布时 Service Fee、已批准追加金额、追加 Service Fee），无按钮", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "approved" },
      approvedVariationCents: 2500,
      variationServiceFeeCents: 125,
      // 批准后账本净额含追加（900 + 125）；价格区必须用发布口径 900。
      serviceFeeCents: 1025,
      publishServiceFeeCents: 900,
    });

    expect(html).not.toContain("NZ$10.25");
    // 四个金额各出现一次；合计行仍是发布口径（12000 + 900）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(1);
    expect(html).toContain("Approved additional amount");
    // 追加两行单列一节，写明不含在上方合计里（#602 验收：避免读成合计已含追加）。
    expect(html).toContain(
      "Approved variations (charged separately, not included in the total above)",
    );
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.25/g)).toHaveLength(1);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
    // 没有把它们合并成一个数的行（155.25 = 四项之和）。#3012 起 26.25
    // 是本节小计（追加两项之和，旧快照无支付手续费），照常显示。
    expect(html).not.toContain("NZ$155.25");
    expect(html).toContain("Subtotal");
    expect(html.match(/NZ\$26\.25/g)).toHaveLength(1);
    // 已回应过：没有批准 / 拒绝按钮。
    expect(html).not.toContain('name="intent" value="approveVariation"');
    expect(html).not.toContain('name="intent" value="rejectVariation"');
  });

  it("已批准且账本有支付手续费：一节显示支付手续费行，小计按三项合计（#3012）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 3000, noteText: "Stairs", status: "approved" },
      approvedVariationCents: 3000,
      variationServiceFeeCents: 150,
      variationPaymentFeeCents: 115,
      serviceFeeCents: 1150,
      publishServiceFeeCents: 600,
      // 价格区也有一笔支付手续费（首付款 370）：Payment Fee 标签出现
      // 两次，金额断言靠金额本身区分。
      paymentFeeCents: 370,
    });

    // 追加金额 / 追加 Service Fee / 支付手续费 三行各出现一次；30 + 1.50
    // + 1.15 = 32.65 是小计，129.70 是上方合计应付（发布口径）——小计
    // 不并入上方合计（ADR 0004 分列）。
    expect(html.match(/NZ\$30\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.50/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.15/g)).toHaveLength(1);
    expect(html).toContain("Payment Fee");
    expect(html).toContain("Subtotal");
    expect(html.match(/NZ\$32\.65/g)).toHaveLength(1);
    expect(html.match(/NZ\$129\.70/g)).toHaveLength(1);
    expect(html).not.toContain("NZ$162.35");
  });

  it("已批准且支付手续费为 0（旧快照平台承担）：没有支付手续费行，小计按两项合计（#3012）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 3000, noteText: "Stairs", status: "approved" },
      approvedVariationCents: 3000,
      variationServiceFeeCents: 150,
      variationPaymentFeeCents: 0,
      serviceFeeCents: 1150,
      publishServiceFeeCents: 600,
      paymentFeeCents: 0,
    });

    // 小节先存在且唯一，再否定 Payment Fee 行（#1101：否定断言前先定位）。
    expect(
      html.match(
        /Approved variations \(charged separately, not included in the total above\)/g,
      ),
    ).toHaveLength(1);
    expect(html).not.toContain("Payment Fee");
    expect(html).toContain("Subtotal");
    expect(html.match(/NZ\$31\.50/g)).toHaveLength(1);
    expect(html).not.toContain("NZ$32.65");
  });

  it("已批准且 Grab 后取消：取消金额卡代替 PriceBreakdown，追加一节仍显示（#893）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "cancelled",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "approved" },
      approvedVariationCents: 2500,
      variationServiceFeeCents: 125,
      serviceFeeCents: 1025,
      publishServiceFeeCents: 900,
      // 批准过 Variation 的单托管净额 14500 大于 job.price：取消金额
      // 按账本拆（Call-out Fee 4000 + 退回 10500），不按价格推算。
      postGrabCancel: {
        paymentFeeCents: 0,
        refundCents: 10500,
        callOutFeeCents: 4000,
        serviceFeeCents: 1025,
        refundedCents: 10500,
        processingCents: 0,
        notAutoRefundedCents: 0,
      },
    });

    // PriceBreakdown 没了（没有合计），追加两行还在（挂同一张卡）。
    expect(html).not.toContain("Total due");
    expect(html).not.toContain("NZ$129.00");
    expect(html).toContain("Approved additional amount");
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.25/g)).toHaveLength(1);
    // 取消金额卡三行：退回 10500、Call-out Fee 4000、不退的 1025。
    expect(html).toContain("Amounts after cancelling");
    expect(html.match(/NZ\$105\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$40\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$10\.25/g)).toHaveLength(1);
  });

  it("已拒绝：显示「已拒绝」，无按钮", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "rejected" },
    });

    expect(html).toContain("Rejected");
    // 写明被拒的是哪一笔。
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html).not.toContain('name="intent" value="approveVariation"');
    expect(html).not.toContain('name="intent" value="rejectVariation"');
  });

  it("网关不可用（paymentAvailable false）：已批准不显示「暂不支持在线批准」说明（#1855）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "approved" },
      approvedVariationCents: 2500,
      variationServiceFeeCents: 125,
      publishServiceFeeCents: 900,
      paymentAvailable: false,
    });

    // 否定断言之前先确认已批准一节存在（#1101）。
    expect(html).toContain("Approved additional amount");
    expect(html).toContain(
      "Approved variations (charged separately, not included in the total above)",
    );
    // 说明整句在所有 <p> 里出现 0 次（撇号与 & 在 HTML 里被转义，
    // 同 alertTexts 先还原再整句比对）。
    const paragraphs = textsOf(html, "p").map((text) =>
      text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
    );
    expect(
      paragraphs.filter(
        (text) =>
          text ===
          "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
      ),
    ).toHaveLength(0);
  });

  it("网关不可用（paymentAvailable false）：已拒绝不显示「暂不支持在线批准」说明（#1855）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "rejected" },
      paymentAvailable: false,
    });

    // 否定断言之前先确认已拒绝卡片存在且唯一、里面是「已拒绝」（#1101）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    expect(textsOf(cards[0], "p")).toContain("Rejected");
    // 说明整句在所有 <p> 里出现 0 次（先还原转义再整句比对）。
    const paragraphs = textsOf(html, "p").map((text) =>
      text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
    );
    expect(
      paragraphs.filter(
        (text) =>
          text ===
          "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
      ),
    ).toHaveLength(0);
  });

  it("已过期（未付款）：显示「Expired (unpaid)」与说明，无操作按钮（#3761）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "expiredUnpaid" },
    });

    // 锚点恰好一处、卡片唯一（#1101）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation from the worker"),
    );
    expect(cards).toHaveLength(1);
    // 状态名与说明各占一个 <p>，按元素断言。
    const paragraphs = textsOf(cards[0], "p").map((text) =>
      text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
    );
    expect(paragraphs).toContain("Expired (unpaid)");
    expect(paragraphs).toContain(
      "This Variation expired because it wasn't paid for in time.",
    );
    // 无操作按钮：#variation 区块里没有任何表单、按钮、链接（锚点上面
    // 已断言恰好一处）；整页也没有批准 / 拒绝表单。
    const block = elementHtml(html, '<div id="variation">');
    expect(block).toBeDefined();
    expect(block).not.toMatch(/<(?:form|button|a|input|select|textarea)\b/);
    expect(html).not.toContain('name="intent" value="approveVariation"');
    expect(html).not.toContain('name="intent" value="rejectVariation"');
    // 卡片里不是「已拒绝」口径。
    expect(cards[0]).not.toContain("Rejected");
  });

  it("已过期（未付款）与已批准金额并存：#variation 锚点仍只有一处（#3761）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 2500, noteText: "Stairs", status: "expiredUnpaid" },
      approvedVariationCents: 2500,
      variationServiceFeeCents: 125,
      publishServiceFeeCents: 900,
    });

    // 锚：已批准一节与已过期卡片都在渲染，但 id 只给已过期卡片一处。
    expect(html).toContain("Approved additional amount");
    expect(
      cardContents(html).filter((card) =>
        card.includes("Variation from the worker"),
      ),
    ).toHaveLength(1);
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    // 那一处锚点落在已过期卡片上，不是已批准金额那一节。
    const block = elementHtml(html, '<div id="variation">') ?? "";
    expect(textsOf(block, "p")).toContain("Expired (unpaid)");
  });

  it("批准 / 拒绝的 409（conflict + intent）：显示 variation.conflict 文案而不是改价的", () => {
    const html = renderDetail(
      PENDING,
      "en",
      { conflict: true, intent: "approveVariation" },
    );

    expect(html).toContain(
      "This variation can no longer be responded to here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can&#x27;t be changed or cancelled here");
  });

  // #643 / #727：批准时超出累计上限，action 回 409 + variationRejected
  //（不带 conflict）。Assignment 没变，409 重读 loader 后 Variation 卡片
  // 与「拒绝」按钮仍在，Requester 可以改为拒绝。
  // #2162：提示挪进待批准卡片（#variation 内、按钮区上方），页面底部的
  // 共用 alert 不再显示这句。
  it("批准超出累计上限的 409（variationRejected）：提示在待批准卡片内、文案说明是已批准合计，「拒绝」按钮仍在（#727、#2162）", () => {
    const html = renderDetail(
      PENDING,
      "en",
      { variationRejected: "cumulativeCapExceeded", intent: "approveVariation" },
    );

    // 否定断言之前先确认 #variation 只有一处：待批准卡片（已拒绝卡片
    // 也带同一个 id，#1534 拆 2/9）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toBe(
      "Approving this variation would make the total of approved variations, including this one, exceed the job price. You can reject it instead.",
    );
    // 渲染测试没有 DOM：切「待批准卡片开标签 → 拒绝表单」这一段，提示在
    // 段内即证明它在卡片里、按钮区上方；页面底部的共用 alert 切不进来。
    const card = html.slice(
      html.indexOf('<div id="variation"'),
      html.indexOf('value="rejectVariation"'),
    );
    expect(card).toContain(
      "Approving this variation would make the total of approved variations, including this one, exceed the job price.",
    );
    // 页面上没有「状态已变」的冲突文案（actionData 带 conflict 时才会显示）。
    expect(html).not.toContain(
      "This variation can no longer be responded to here.",
    );
    expect(html).toContain('name="intent" value="rejectVariation"');
    expect(html).toContain(">Reject</button>");
  });

  // 回落（#2162 decided 选 A）：409 重读 loader 后待批准卡片不再渲染
  //（Variation 已变 rejected）时，提示落到页面底部共用 alert，不吞掉。
  it("批准超出累计上限的 409 后卡片不渲染（Variation 已 rejected）：提示回落到共用 alert（#2162）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: false,
        variation: { amount: 2500, noteText: "Stairs", status: "rejected" },
      },
      "en",
      {
        variationRejected: "cumulativeCapExceeded",
        intent: "approveVariation",
      },
    );

    // 已拒绝卡片仍带 id="variation"（锚点优先级第二），提示在它后面、
    // 卡片外面：卡片开标签到 alert 开标签之间只有已拒绝卡片的内容。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toBe(
      "Approving this variation would make the total of approved variations, including this one, exceed the job price. You can reject it instead.",
    );
    const cardStart = html.indexOf('<div id="variation"');
    const alertStart = html.indexOf('<p role="alert"');
    expect(cardStart).toBeGreaterThanOrEqual(0);
    expect(alertStart).toBeGreaterThan(cardStart);
    expect(html.slice(cardStart, alertStart)).toContain("Rejected");
    expect(html.slice(cardStart, alertStart)).not.toContain(
      "Approving this variation",
    );
  });
});

describe("/requester/jobs/:jobId 渲染：Variation（#602，zh-CN）", () => {
  it("待批准：中文文案、追加金额与追加 Service Fee 两行、两个按钮", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: true,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "pending" },
        pendingVariationFeeCents: 125,
      },
      "zh-CN",
    );

    expect(html).toContain("工人提出的 Variation");
    expect(html).toContain("追加金额");
    expect(html).toContain("需要额外更换水龙头");
    expect(html).toContain("追加的平台服务费");
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$1\.25/g)).toHaveLength(1);
    expect(html).toContain(">批准</button>");
    expect(html).toContain(">拒绝</button>");
  });

  it("网关不可用（paymentAvailable false）：显示中文「暂不支持在线批准」说明，「批准」不渲染，「拒绝」仍在（#1854）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: true,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "pending" },
        pendingVariationFeeCents: 125,
        paymentAvailable: false,
      },
      "zh-CN",
    );

    // 完整中文文案的说明 <p> 恰好 1 个。
    expect(
      textsOf(html, "p").filter(
        (text) =>
          text === "暂不支持在线批准追加付款。你可以拒绝，或者先通过聊天和工人沟通。",
      ),
    ).toHaveLength(1);
    expect(html).not.toContain(">批准</button>");
    expect(html).toContain(">拒绝</button>");
  });

  it("批准超出累计上限的 409（variationRejected）：提示在待批准卡片内、是中文新文案，「拒绝」按钮仍在（#727、#2162）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: true,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "pending" },
        pendingVariationFeeCents: 125,
      },
      "zh-CN",
      { variationRejected: "cumulativeCapExceeded", intent: "approveVariation" },
    );

    // 否定断言之前先确认 #variation 只有一处（待批准卡片）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const alerts = alertTexts(html);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toBe(
      "已批准的 Variation 加上这笔的合计会超过这单的价格，无法批准，可以选择拒绝。",
    );
    // 同 en：切「待批准卡片开标签 → 拒绝表单」这一段证明提示在卡片里。
    const card = html.slice(
      html.indexOf('<div id="variation"'),
      html.indexOf('value="rejectVariation"'),
    );
    expect(card).toContain(
      "已批准的 Variation 加上这笔的合计会超过这单的价格，无法批准，可以选择拒绝。",
    );
    expect(html).not.toContain("这条 Variation 已无法在这里回应");
    expect(html).toContain('name="intent" value="rejectVariation"');
    expect(html).toContain(">拒绝</button>");
  });

  it("待批准（带 noteEn）：标注「以英文版本为准」，展开「原文」可见中文原文（#809 拆 3/3）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: true,
        variation: {
          amount: 2500,
          noteText: "需要额外搬运楼梯上的家具",
          noteLang: "zh-CN",
          noteEn: "Extra furniture carry up the stairs",
          status: "pending",
        },
        pendingVariationFeeCents: 125,
      },
      "zh-CN",
    );

    // 主文字是英文版本，紧跟「以英文版本为准」标注；原文（zh-CN）收进
    // 「原文」展开区，同语言没有译文标记、原文只出现一次。
    expect(html).toContain("Extra furniture carry up the stairs");
    expect(html).toContain("以英文版本为准");
    expect(html).toContain("需要额外搬运楼梯上的家具");
    expect(html).not.toContain("机器翻译");
    expect(html.match(/需要额外搬运楼梯上的家具/g)).toHaveLength(1);
  });

  it("待批准（无 noteEn、有译文）：说明用 TranslatedText，不显示「以英文版本为准」（#809 拆 3/3）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variationActionable: true,
        variation: {
          amount: 2500,
          noteText: "Stairs",
          noteLang: "en",
          translatedNote: "[zh-CN] Stairs",
          status: "pending",
        },
        pendingVariationFeeCents: 125,
      },
      "zh-CN",
    );

    // #807 结构照旧：译文为主文字、标「机器翻译」，原文收进「查看原文」。
    expect(html).toContain("[zh-CN] Stairs");
    expect(html).toContain("机器翻译");
    expect(html).toContain("查看原文");
    expect(html).toContain("Stairs");
    expect(html).not.toContain("以英文版本为准");
  });

  it("已批准：中文两行标签分开，无按钮", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "approved" },
        approvedVariationCents: 2500,
        variationServiceFeeCents: 125,
        publishServiceFeeCents: 900,
      },
      "zh-CN",
    );

    expect(html).toContain("已批准的追加金额");
    expect(html).toContain("已批准的 Variation（另行扣款，不含在上方合计中）");
    expect(html).toContain("追加的平台服务费");
    expect(html).not.toContain(">批准</button>");
    expect(html).not.toContain(">拒绝</button>");
  });

  it("已拒绝：显示「已拒绝」，无按钮", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "rejected" },
      },
      "zh-CN",
    );

    expect(html).toContain("已拒绝");
    expect(html.match(/NZ\$25\.00/g)).toHaveLength(1);
    expect(html).not.toContain(">批准</button>");
    expect(html).not.toContain(">拒绝</button>");
  });

  it("已过期（未付款）：显示「已过期（未付款）」与说明，无操作按钮（#3761）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: {
          amount: 2500,
          noteText: "需要额外更换水龙头",
          status: "expiredUnpaid",
        },
      },
      "zh-CN",
    );

    // 锚点恰好一处、卡片唯一（#1101）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const cards = cardContents(html).filter((card) =>
      card.includes("工人提出的 Variation"),
    );
    expect(cards).toHaveLength(1);
    // 状态名与说明各占一个 <p>，按元素断言。
    expect(textsOf(cards[0], "p")).toContain("已过期（未付款）");
    expect(textsOf(cards[0], "p")).toContain(
      "因未在期限内付款，该 Variation 已过期",
    );
    // 无操作按钮：#variation 区块里没有任何表单、按钮、链接（锚点上面
    // 已断言恰好一处）；整页也没有批准 / 拒绝表单。
    const block = elementHtml(html, '<div id="variation">');
    expect(block).toBeDefined();
    expect(block).not.toMatch(/<(?:form|button|a|input|select|textarea)\b/);
    expect(html).not.toContain('name="intent" value="approveVariation"');
    expect(html).not.toContain('name="intent" value="rejectVariation"');
    // 卡片里不是「已拒绝」口径。
    expect(cards[0]).not.toContain("已拒绝");
  });

  it("网关不可用（paymentAvailable false）：已批准不显示「暂不支持在线批准」说明（#1855）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "approved" },
        approvedVariationCents: 2500,
        variationServiceFeeCents: 125,
        publishServiceFeeCents: 900,
        paymentAvailable: false,
      },
      "zh-CN",
    );

    // 否定断言之前先确认已批准一节存在（#1101）。
    expect(html).toContain("已批准的追加金额");
    expect(html).toContain("已批准的 Variation（另行扣款，不含在上方合计中）");
    // 说明整句在所有 <p> 里出现 0 次。
    expect(
      textsOf(html, "p").filter(
        (text) =>
          text === "暂不支持在线批准追加付款。你可以拒绝，或者先通过聊天和工人沟通。",
      ),
    ).toHaveLength(0);
  });

  it("网关不可用（paymentAvailable false）：已拒绝不显示「暂不支持在线批准」说明（#1855）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: { amount: 2500, noteText: "需要额外更换水龙头", status: "rejected" },
        paymentAvailable: false,
      },
      "zh-CN",
    );

    // 否定断言之前先确认已拒绝卡片存在且唯一、里面是「已拒绝」（#1101）。
    expect(html.match(/id="variation"/g)).toHaveLength(1);
    const cards = cardContents(html).filter((card) =>
      card.includes("工人提出的 Variation"),
    );
    expect(cards).toHaveLength(1);
    expect(textsOf(cards[0], "p")).toContain("已拒绝");
    // 说明整句在所有 <p> 里出现 0 次。
    expect(
      textsOf(html, "p").filter(
        (text) =>
          text === "暂不支持在线批准追加付款。你可以拒绝，或者先通过聊天和工人沟通。",
      ),
    ).toHaveLength(0);
  });
});

/** 全退裁决卡的退款明细块（#3773）：路由里 FullRefundBreakdown 渲染的
 *  那一块（引导句 + 三行明细 + 终局说明）的完整 HTML；没渲染时
 *  undefined。按这一块断言，不做全页子串匹配（#1101）。 */
function refundBreakdownHtml(html: string): string | undefined {
  return elementHtml(
    html,
    '<div data-testid="requester-dispute-refund-breakdown"',
  );
}

/** 页面上有、且只有一个全退退款明细块时返回它的 HTML（后面的否定断言
 *  以它为准）。 */
function soleBreakdown(html: string): string {
  const block = refundBreakdownHtml(html);
  expect(block, "全退的退款明细块没渲染").toBeDefined();
  expect(
    html.match(/requester-dispute-refund-breakdown/g),
    "全退的退款明细块应只有一个",
  ).toHaveLength(1);
  return block!;
}

/** 退款明细块里 <dl> 的行，按出现顺序：每行是「标签, 值…"。两项费用行
 *  始终一格；工单金额行按网关结果显示零到多格（#3903，写法同 Variation
 *  退款卡：每格一个状态 + 一个金额，零格不渲染），所以值是这段 <dd> 里
 *  各个叶子 <span> 的文字（状态、金额交替）。dt / dd 上可以带 class，
 *  只取文字。 */
function refundBreakdownRows(block: string): string[][] {
  return [
    ...block.matchAll(
      /<dt(?:\s[^>]*)?>([^<]*)<\/dt><dd(?:\s[^>]*)?>([\s\S]*?)<\/dd>/g,
    ),
  ].map((match) => {
    const value = match[2]!;
    const cells = [...value.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map(
      (cell) => cell[1]!,
    );
    return [match[1]!, ...(cells.length > 0 ? cells : [value])];
  });
}

/** 已全额退到账的工单金额行（#3903）：只有「已退」一格，另三格为 0
 *  不渲染。 */
const JOB_AMOUNT_REFUNDED: JobAmountRefundView = {
  refundedCents: 12000,
  processingCents: 0,
  notAutoRefundedCents: 0,
  externalRefundedCents: 0,
};

/** 结案段落（<p>）里接在前缀「Decision confirmed: 」后面的那句裁决结果：
 *  按元素取文字，不做全页子串匹配（#1101）。没有这一段时 undefined。 */
function resolvedSentenceOf(html: string): string | undefined {
  return html.match(/<p>Decision confirmed: ([^<]*)/)?.[1];
}

// 开始前放弃退回的 Variation（#3049，#3015 拆 2/4）：详情页的「Variation
// 退款」卡（每次放弃一组，三行 + 合计，每行按网关结果显示退款状态）与
// 「已批准 Variation」一节里前任 Assignment 已退款行（方案 A：列在三项
// 与小计下面、不进小计）。卡片先按标题定位成 Card 段再按元素断言
//（#1101），行序列整段比对，不碰全页子串。
/** 卡片里的行序列（按出现顺序）：组头时间（<p class="pb-1 …">）、行
 *  标签与状态格（text-muted-foreground 系 <span>）、金额（Money 的
 *  tabular-nums <span>）、合计行标签（紧跟金额 <span> 的裸 <span>）。
 *  这张卡常是页面最后一张 Card，cardContents 的段会延伸到页尾，外壳
 *  导航的裸 <span>（Jobs / Favorites 等）不参与匹配，序列才不被污染。 */
function rowTexts(card: string): string[] {
  const patterns = [
    /<p class="pb-1 text-muted-foreground">([^<]*)<\/p>/g,
    /<span class="text-muted-foreground">([^<]*)<\/span>/g,
    /<span class="text-xs text-muted-foreground">([^<]*)<\/span>/g,
    /<span class="tabular-nums">([^<]*)<\/span>/g,
    /<span>([^<]*)<\/span>(?=<span class="tabular-nums">)/g,
  ];
  return patterns
    .flatMap((pattern) => [...card.matchAll(pattern)])
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((match) => match[1]!);
}

describe("/requester/jobs/:jobId 渲染：Variation 退款卡（#3049，en）", () => {
  /** 详情页「Variation 退款」卡的 Card 段（恰一张）；没有时断言失败。 */
  function variationRefundCardOf(html: string): string {
    const cards = cardContents(html).filter((card) =>
      card.includes("Variation refunds"),
    );
    expect(cards, "Variation 退款卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** #3048 三条分录齐全的一组（未派发：三格全处理中）。 */
  const PROCESSING_GROUP = {
    atMs: 1767225600000,
    atText: "1 Jan 2027, 9:00 am",
    amount: {
      cents: 3000,
      refundedCents: 0,
      processingCents: 3000,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    },
    serviceFee: {
      cents: 150,
      refundedCents: 0,
      processingCents: 150,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    },
    paymentFee: {
      cents: 115,
      refundedCents: 0,
      processingCents: 115,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    },
    totalCents: 3265,
  };

  it("一组三行与合计：组头时间、行标签、状态与金额按元素成对（退款还没到账时全处理中）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [PROCESSING_GROUP],
    });

    expect(rowTexts(variationRefundCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Variation amount",
      "Refund processing",
      "NZ$30.00",
      "Variation Service Fee",
      "Refund processing",
      "NZ$1.50",
      "Variation Payment Fee",
      "Refund processing",
      "NZ$1.15",
      "Refund total",
      "NZ$32.65",
    ]);
  });

  it("没有放弃退款分录（空数组）：整卡不渲染，已批准一节也不渲染", () => {
    const html = renderDetail({ ...DETAIL, status: "open" });

    expect(html).not.toContain("Variation refunds");
    // 外层门控：没有已批准金额、也没有前任已退款行时整节不渲染（空页
    // 不留空卡）。
    expect(html).not.toContain(
      "Approved variations (charged separately, not included in the total above)",
    );
  });

  it("支付手续费为 0（分录没写、行是 null）：不显示该行，合计只有两项", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [
        {
          ...PROCESSING_GROUP,
          amount: {
            cents: 2500,
            refundedCents: 0,
            processingCents: 2500,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 125,
            refundedCents: 0,
            processingCents: 125,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          paymentFee: null,
          totalCents: 2625,
        },
      ],
    });

    const card = variationRefundCardOf(html);
    expect(card).not.toContain("Variation Payment Fee");
    expect(rowTexts(card)).toEqual([
      "1 Jan 2027, 9:00 am",
      "Variation amount",
      "Refund processing",
      "NZ$25.00",
      "Variation Service Fee",
      "Refund processing",
      "NZ$1.25",
      "Refund total",
      "NZ$26.25",
    ]);
  });

  it("运营作废重派成功（三行已退）：状态是「Refunded」，没有处理中格子", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [
        {
          ...PROCESSING_GROUP,
          amount: {
            cents: 3000,
            refundedCents: 3000,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 150,
            refundedCents: 150,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          paymentFee: {
            cents: 115,
            refundedCents: 115,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
        },
      ],
    });

    expect(rowTexts(variationRefundCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Variation amount",
      "Refunded",
      "NZ$30.00",
      "Variation Service Fee",
      "Refunded",
      "NZ$1.50",
      "Variation Payment Fee",
      "Refunded",
      "NZ$1.15",
      "Refund total",
      "NZ$32.65",
    ]);
  });

  it("有差额记录的行：已退与「Will not be refunded automatically」两格分开，合计仍是分录金额", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [
        {
          ...PROCESSING_GROUP,
          amount: {
            cents: 3000,
            refundedCents: 1200,
            processingCents: 0,
            notAutoRefundedCents: 1800,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 150,
            refundedCents: 150,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          paymentFee: null,
          totalCents: 3150,
        },
      ],
    });

    expect(rowTexts(variationRefundCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Variation amount",
      "Refunded",
      "NZ$12.00",
      "Will not be refunded automatically",
      "NZ$18.00",
      "Variation Service Fee",
      "Refunded",
      "NZ$1.50",
      "Refund total",
      "NZ$31.50",
    ]);
  });

  it("网关外退款抵扣的行（#3883）：「已退」拆出「Refunded directly in Stripe」格，之和仍等于该行已退；没抵到的行不出现这一格", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [
        {
          ...PROCESSING_GROUP,
          // loader 的实际形状（#3883）：三条都记了差额，同一 PI 上 10.50
          // 的 succeeded 网关外退款全抵给追加金额行；平台另退过 0.50 的
          // Service Fee 行被抵 1.00；支付手续费行没抵到。
          amount: {
            cents: 3000,
            refundedCents: 1050,
            processingCents: 0,
            notAutoRefundedCents: 1950,
            externalRefundedCents: 1050,
          },
          serviceFee: {
            cents: 150,
            refundedCents: 150,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 100,
          },
          paymentFee: {
            cents: 115,
            refundedCents: 0,
            processingCents: 0,
            notAutoRefundedCents: 115,
            externalRefundedCents: 0,
          },
          totalCents: 3265,
        },
      ],
    });

    // 追加金额行：该行已退全是网关外退的，「已退」格是 0 不显示；合计
    // 行仍是三条分录金额之和，不随抵扣变。
    expect(rowTexts(variationRefundCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Variation amount",
      "Refunded directly in Stripe",
      "NZ$10.50",
      "Will not be refunded automatically",
      "NZ$19.50",
      // Service Fee 行：平台退 NZ$0.50 + 已在 Stripe 直接退回 NZ$1.00 =
      // 该行已退 NZ$1.50（三格之和不变）。
      "Variation Service Fee",
      "Refunded",
      "NZ$0.50",
      "Refunded directly in Stripe",
      "NZ$1.00",
      // 没抵到的行：没有「Refunded directly in Stripe」格。
      "Variation Payment Fee",
      "Will not be refunded automatically",
      "NZ$1.15",
      "Refund total",
      "NZ$32.65",
    ]);
  });

  it("同一 Job 两次放弃：两组按放弃时间分开列，各有自己的合计", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      variationAbandonmentRefunds: [
        PROCESSING_GROUP,
        {
          atMs: 1767312000000,
          atText: "2 Jan 2027, 9:00 am",
          amount: {
            cents: 2000,
            refundedCents: 2000,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 100,
            refundedCents: 100,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          paymentFee: null,
          totalCents: 2100,
        },
      ],
    });

    const card = variationRefundCardOf(html);
    // 两个组头时间按先后出现，合计行每组一个（共两个）。
    expect(textsOf(card, "p")).toEqual([
      "1 Jan 2027, 9:00 am",
      "2 Jan 2027, 9:00 am",
    ]);
    expect(card.match(/Refund total/g)).toHaveLength(2);
    // 组间分隔线只在第二组（first: 无边框），组内金额顺序不串。
    expect(card.indexOf("1 Jan 2027, 9:00 am")).toBeLessThan(
      card.indexOf("2 Jan 2027, 9:00 am"),
    );
    expect(card.match(/NZ\$32\.65/g)).toHaveLength(1);
    expect(card.match(/NZ\$21\.00/g)).toHaveLength(1);
  });

  it("已批准一节：前任已退款的 Variation 行带标签列在小计下面，不进小计（方案 A）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "checkedIn",
      canEdit: false,
      canCancel: false,
      variation: { amount: 5000, noteText: "Sanding", status: "approved" },
      approvedVariationCents: 5000,
      variationServiceFeeCents: 250,
      variationPaymentFeeCents: 172,
      serviceFeeCents: 850,
      publishServiceFeeCents: 600,
      refundedVariationsOfPriorAssignments: [{ amountCents: 3000 }],
    });

    // 价格卡唯一（Job 价格行只有它有），行序列整段比对：三项 + 小计在
    // 前、前任已退款行殿后——小计 54.22（A2 的 50 + 2.50 + 1.72），不含
    // 前任的 30 元（#3014 口径不变）。
    expect(priceRows(priceCard(html, "Job price"))).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.00"],
      ["Total due", "NZ$126.00"],
      ["Approved additional amount", "NZ$50.00"],
      ["Additional Service Fee", "NZ$2.50"],
      ["Payment Fee", "NZ$1.72"],
      ["Subtotal", "NZ$54.22"],
      ["Refunded (worker abandoned before start)", "NZ$30.00"],
    ]);
  });

  it("没有已批准金额、只有前任已退款行：一节照常渲染但只列前任行（三项与小计不渲染）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      refundedVariationsOfPriorAssignments: [{ amountCents: 3000 }],
    });

    // 外层门控放宽后一节渲染（只有前任行也显示）；当前 Assignment 的
    // 三项与小计不出现（#1101：先确认前任行存在再否定其他行）。
    expect(html).toContain("Refunded (worker abandoned before start)");
    expect(html).toContain("NZ$30.00");
    expect(html).not.toContain("Approved additional amount");
    expect(html).not.toContain("Subtotal");
  });
});

describe("/requester/jobs/:jobId 渲染：Variation 退款卡（#3049，zh-CN）", () => {
  it("卡片标题、组头时间、三行标签与状态按 zh-CN 字典渲染", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "open",
        canEdit: false,
        canCancel: false,
        variationAbandonmentRefunds: [
          {
            atMs: 1767225600000,
            atText: "2027年1月1日 09:00",
            amount: {
              cents: 3000,
              refundedCents: 3000,
              processingCents: 0,
              notAutoRefundedCents: 0,
              externalRefundedCents: 0,
            },
            serviceFee: {
              cents: 150,
              refundedCents: 0,
              processingCents: 150,
              notAutoRefundedCents: 0,
              externalRefundedCents: 0,
            },
            paymentFee: null,
            totalCents: 3150,
          },
        ],
      },
      "zh-CN",
    );

    const cards = cardContents(html).filter((card) =>
      card.includes("Variation 退款"),
    );
    expect(cards, "Variation 退款卡没渲染").toHaveLength(1);
    expect(rowTexts(cards[0]!)).toEqual([
      "2027年1月1日 09:00",
      "Variation 金额",
      "已退",
      "NZ$30.00",
      "Variation 平台服务费",
      "退款处理中",
      "NZ$1.50",
      "退款合计",
      "NZ$31.50",
    ]);
  });

  it("网关外退款抵扣的行（#3883）：「已退」拆成「已退」与「已在 Stripe 直接退回」两格，合计不变", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "open",
        canEdit: false,
        canCancel: false,
        variationAbandonmentRefunds: [
          {
            atMs: 1767225600000,
            atText: "2027年1月1日 09:00",
            amount: {
              cents: 3000,
              refundedCents: 2000,
              processingCents: 0,
              notAutoRefundedCents: 1000,
              externalRefundedCents: 1500,
            },
            serviceFee: null,
            paymentFee: null,
            totalCents: 3000,
          },
        ],
      },
      "zh-CN",
    );

    const cards = cardContents(html).filter((card) =>
      card.includes("Variation 退款"),
    );
    expect(cards, "Variation 退款卡没渲染").toHaveLength(1);
    // 平台已退 NZ$5.00 + 已在 Stripe 直接退回 NZ$15.00 = 该行已退
    // NZ$20.00；文案与降价退款卡、Refunded 卡的同一格一致。
    expect(rowTexts(cards[0]!)).toEqual([
      "2027年1月1日 09:00",
      "Variation 金额",
      "已退",
      "NZ$5.00",
      "已在 Stripe 直接退回",
      "NZ$15.00",
      "不会自动退回",
      "NZ$10.00",
      "退款合计",
      "NZ$30.00",
    ]);
  });

  it("已批准一节：前任已退款行的标签是「已退款（工人开工前放弃）」，金额与小计不变", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "checkedIn",
        canEdit: false,
        canCancel: false,
        variation: { amount: 5000, noteText: "Sanding", status: "approved" },
        approvedVariationCents: 5000,
        variationServiceFeeCents: 250,
        variationPaymentFeeCents: 172,
        serviceFeeCents: 850,
        publishServiceFeeCents: 600,
        refundedVariationsOfPriorAssignments: [{ amountCents: 3000 }],
      },
      "zh-CN",
    );

    expect(
      priceRows(priceCard(html, "工单价格")),
    ).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.00"],
      ["合计应付", "NZ$126.00"],
      ["已批准的追加金额", "NZ$50.00"],
      ["追加的平台服务费", "NZ$2.50"],
      ["支付手续费", "NZ$1.72"],
      ["小计", "NZ$54.22"],
      ["已退款（工人开工前放弃）", "NZ$30.00"],
    ]);
  });
});

// Grab 前降价退的差价（#3702，REF-007/REF-051）：详情页的「降价退款」
// 卡（每次降价一组两行 + 合计，每行按网关结果显示退款状态）。卡片先按
// 标题定位成 Card 段再按元素断言（#1101），行序列整段比对。
describe("/requester/jobs/:jobId 渲染：降价退款卡（#3702，en）", () => {
  /** 详情页「降价退款」卡的 Card 段（恰一张）；没有时断言失败。 */
  function priceReductionCardOf(html: string): string {
    const cards = cardContents(html).filter((card) =>
      card.includes("Price reduction refunds"),
    );
    expect(cards, "降价退款卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** 一次降价的一组（未派发：两格全处理中，金额 12000→10000 的价差）。 */
  const PROCESSING_GROUP = {
    atMs: 1767225600000,
    atText: "1 Jan 2027, 9:00 am",
    jobPrice: {
      cents: 2000,
      refundedCents: 0,
      processingCents: 2000,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    },
    serviceFee: {
      cents: 100,
      refundedCents: 0,
      processingCents: 100,
      notAutoRefundedCents: 0,
      externalRefundedCents: 0,
    },
    totalCents: 2100,
  };

  it("一组两行与合计：组头时间、行标签、状态与金额按元素成对（退款还没到账时全处理中）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [PROCESSING_GROUP],
    });

    expect(rowTexts(priceReductionCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Job price",
      "Refund processing",
      "NZ$20.00",
      "Service Fee",
      "Refund processing",
      "NZ$1.00",
      "Refund total",
      "NZ$21.00",
    ]);
  });

  it("没有降价退款分录（空数组）：整卡不渲染", () => {
    const html = renderDetail({ ...DETAIL, status: "open" });

    expect(html).not.toContain("Price reduction refunds");
  });

  it("费率为 0（Service Fee 分录没写、行是 null）：不显示该行，合计只有 Job price", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [
        {
          ...PROCESSING_GROUP,
          serviceFee: null,
          totalCents: 2000,
        },
      ],
    });

    const card = priceReductionCardOf(html);
    expect(card).not.toContain("Service Fee");
    expect(rowTexts(card)).toEqual([
      "1 Jan 2027, 9:00 am",
      "Job price",
      "Refund processing",
      "NZ$20.00",
      "Refund total",
      "NZ$20.00",
    ]);
  });

  it("网关退到账（两行已退）：状态是「Refunded」，没有处理中格子", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [
        {
          ...PROCESSING_GROUP,
          jobPrice: {
            cents: 2000,
            refundedCents: 2000,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 100,
            refundedCents: 100,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
        },
      ],
    });

    const card = priceReductionCardOf(html);
    expect(rowTexts(card)).toEqual([
      "1 Jan 2027, 9:00 am",
      "Job price",
      "Refunded",
      "NZ$20.00",
      "Service Fee",
      "Refunded",
      "NZ$1.00",
      "Refund total",
      "NZ$21.00",
    ]);
    // 状态文案是成对出现的行标签下的格子：整卡不再有处理中字样。
    expect(card).not.toContain("Refund processing");
  });

  it("有差额记录的行：已退与「Will not be refunded automatically」两格分开，合计仍是分录金额", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [
        {
          ...PROCESSING_GROUP,
          jobPrice: {
            cents: 2000,
            refundedCents: 800,
            processingCents: 0,
            notAutoRefundedCents: 1200,
            externalRefundedCents: 0,
          },
        },
      ],
    });

    expect(rowTexts(priceReductionCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Job price",
      "Refunded",
      "NZ$8.00",
      "Will not be refunded automatically",
      "NZ$12.00",
      "Service Fee",
      "Refund processing",
      "NZ$1.00",
      "Refund total",
      "NZ$21.00",
    ]);
  });

  it("网关外退款抵扣的行：「已退」拆出「Refunded directly in Stripe」格，之和仍等于该行已退（#3850）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [
        {
          ...PROCESSING_GROUP,
          jobPrice: {
            cents: 2000,
            refundedCents: 1300,
            processingCents: 0,
            notAutoRefundedCents: 700,
            externalRefundedCents: 800,
          },
        },
      ],
    });

    // 平台已退 NZ$5.00 + 已在 Stripe 直接退回 NZ$8.00 = 该行已退合计
    // NZ$13.00（三格之和不变）；「已在 Stripe 直接退回」只在抵扣额
    // 大于 0 时出现，下一格才是真正的差额。
    expect(rowTexts(priceReductionCardOf(html))).toEqual([
      "1 Jan 2027, 9:00 am",
      "Job price",
      "Refunded",
      "NZ$5.00",
      "Refunded directly in Stripe",
      "NZ$8.00",
      "Will not be refunded automatically",
      "NZ$7.00",
      "Service Fee",
      "Refund processing",
      "NZ$1.00",
      "Refund total",
      "NZ$21.00",
    ]);
  });

  it("同一 Job 两次降价：两组按降价时间排先后，各有自己的合计", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "open",
      canEdit: false,
      canCancel: false,
      priceReductionRefunds: [
        PROCESSING_GROUP,
        {
          atMs: 1767312000000,
          atText: "2 Jan 2027, 9:00 am",
          jobPrice: {
            cents: 1000,
            refundedCents: 1000,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          serviceFee: {
            cents: 50,
            refundedCents: 50,
            processingCents: 0,
            notAutoRefundedCents: 0,
            externalRefundedCents: 0,
          },
          totalCents: 1050,
        },
      ],
    });

    const card = priceReductionCardOf(html);
    // 两个组头时间按先后出现，合计行每组一个（共两个）。
    expect(textsOf(card, "p")).toEqual([
      "1 Jan 2027, 9:00 am",
      "2 Jan 2027, 9:00 am",
    ]);
    expect(card.match(/Refund total/g)).toHaveLength(2);
    expect(card.indexOf("1 Jan 2027, 9:00 am")).toBeLessThan(
      card.indexOf("2 Jan 2027, 9:00 am"),
    );
    expect(card.match(/NZ\$21\.00/g)).toHaveLength(1);
    expect(card.match(/NZ\$10\.50/g)).toHaveLength(1);
  });
});

describe("/requester/jobs/:jobId 渲染：降价退款卡（#3702，zh-CN）", () => {
  it("卡片标题、组头时间、两行标签与状态按 zh-CN 字典渲染", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "open",
        canEdit: false,
        canCancel: false,
        priceReductionRefunds: [
          {
            atMs: 1767225600000,
            atText: "2027年1月1日 09:00",
            jobPrice: {
              cents: 2000,
              refundedCents: 2000,
              processingCents: 0,
              notAutoRefundedCents: 0,
              externalRefundedCents: 0,
            },
            serviceFee: {
              cents: 100,
              refundedCents: 0,
              processingCents: 100,
              notAutoRefundedCents: 0,
              externalRefundedCents: 0,
            },
            totalCents: 2100,
          },
        ],
      },
      "zh-CN",
    );

    const cards = cardContents(html).filter((card) =>
      card.includes("降价退款"),
    );
    expect(cards, "降价退款卡没渲染").toHaveLength(1);
    expect(rowTexts(cards[0]!)).toEqual([
      "2027年1月1日 09:00",
      "工单价格",
      "已退",
      "NZ$20.00",
      "平台服务费",
      "退款处理中",
      "NZ$1.00",
      "退款合计",
      "NZ$21.00",
    ]);
  });
});

describe("/requester/jobs/:jobId 渲染：裁决状态卡（#824，en）", () => {
  it("awaitingOperator：显示「等待 Operator 裁决」，页面上没有任何 intent 表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: { kind: "awaitingOperator" },
    });

    expect(html).toContain("Dispute");
    expect(html).toContain("Waiting for the Operator&#x27;s decision");
    // 结案或等待裁决期间：没有「确认」「交 Operator 终裁」或其他能改变
    // 裁决的按钮或表单（全页不出现 intent 字段）。
    expect(html).not.toContain('name="intent"');
    expect(html).not.toContain("Confirm acceptance");
    expect(html).not.toContain("Refer to the Operator");
  });

  it("reworkOrdered：显示「已要求 Worker 返工」，没有 intent 表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "rejected",
      canEdit: false,
      canCancel: false,
      dispute: { kind: "reworkOrdered" },
    });

    expect(html).toContain("The worker has been asked to redo the job");
    expect(html).not.toContain('name="intent"');
  });

  it("resolved 全付 Worker：裁决文案 + 「裁决为终局」，金额为 0 不显示退款", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "payWorker",
        refundCents: 0,
      },
    });

    expect(html).toContain("Decision confirmed: ");
    expect(html).toContain("the full amount goes to the worker.");
    expect(html).toContain("This decision is final.");
    expect(html).not.toContain("NZ$0.00");
    expect(html).not.toContain('name="intent"');
  });

  it("resolved 全退：逐项列出工单金额、Service Fee、Payment Fee 的退回情况，裁决为终局（#3773）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: 12000,
        serviceFee: { kind: "notRefunded", cents: 630 },
        paymentFee: { kind: "notRefunded", cents: 390 },
      },
      disputeJobAmountRefund: JOB_AMOUNT_REFUNDED,
    });

    // 明细块里恰好两段：引导句、终局说明。
    const block = soleBreakdown(html);
    expect(textsOf(block, "p")).toEqual([
      "Decision confirmed: full refund ruling. What was refunded:",
      "This decision is final.",
    ]);
    // 三行按 <dl> 的标签 / 值断言（金额与 loader 下发的一致，页面不另算）。
    // 工单金额行改叫「Job amount」，已退到账时只有「已退」一格（#3903；
    // 另三格为 0 不渲染，行里没有别的状态格）。
    expect(refundBreakdownRows(block)).toEqual([
      ["Job amount", "Refunded", "NZ$120.00"],
      ["Service Fee", "Not refunded (NZ$6.30)"],
      ["Payment Fee", "Not refunded (NZ$3.90)"],
    ]);
    // 旧的整句不再出现（先确认明细块存在且唯一，见上）。
    expect(html).not.toContain("the full amount was refunded to you");
    expect(html).not.toContain("Service Fee not refunded");
    expect(html).not.toContain('name="intent"');
  });

  it("resolved 全退、工单金额行按网关结果分格：平台已退 / 已在 Stripe 直接退回 / 处理中 / 不会自动退回各一格，费用两行不变（#3903）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: 13500,
        serviceFee: { kind: "notRefunded", cents: 630 },
        paymentFee: { kind: "notRefunded", cents: 390 },
      },
      // 四格都不为 0：已退 9500 里有 3000 是网关外退款抵扣进来的。
      disputeJobAmountRefund: {
        refundedCents: 9500,
        processingCents: 2500,
        notAutoRefundedCents: 1500,
        externalRefundedCents: 3000,
      },
    });

    const block = soleBreakdown(html);
    // 每格是「状态 + 金额」：平台已退 65.00 + 已在 Stripe 直接退回 30.00
    // + 处理中 25.00 + 不会自动退回 15.00 = 分录金额 135.00。
    expect(refundBreakdownRows(block)).toEqual([
      [
        "Job amount",
        "Refunded",
        "NZ$65.00",
        "Refunded directly in Stripe",
        "NZ$30.00",
        "Refund processing",
        "NZ$25.00",
        "Will not be refunded automatically",
        "NZ$15.00",
      ],
      ["Service Fee", "Not refunded (NZ$6.30)"],
      ["Payment Fee", "Not refunded (NZ$3.90)"],
    ]);
    // 引导句与终局说明照旧（明细块里恰好这两段）。
    expect(textsOf(block, "p")).toEqual([
      "Decision confirmed: full refund ruling. What was refunded:",
      "This decision is final.",
    ]);
    // 不再写「Job price」，也不再是「Refunded NZ$…」连写的一句（先确认
    // 明细块存在且唯一，见上）。
    expect(block).not.toContain("Job price");
    expect(block).not.toContain("Refunded NZ$");
    expect(html).not.toContain('name="intent"');
  });

  it("resolved 全退但 loader 没下发工单金额行（账本没有全退分录）：该行按已退显示裁决金额（#3903）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: 12000,
        serviceFee: { kind: "notRefunded", cents: 630 },
        paymentFee: { kind: "notRefunded", cents: 390 },
      },
      // DETAIL_BASE 的 disputeJobAmountRefund 默认 null。
    });

    expect(refundBreakdownRows(soleBreakdown(html))).toEqual([
      ["Job amount", "Refunded", "NZ$120.00"],
      ["Service Fee", "Not refunded (NZ$6.30)"],
      ["Payment Fee", "Not refunded (NZ$3.90)"],
    ]);
  });

  it("resolved 全退、Service Fee 不收：该项显示 Not charged 而不是金额，其余行照常（#3773）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: 12000,
        serviceFee: { kind: "notCharged" },
        paymentFee: { kind: "notRefunded", cents: 390 },
      },
      disputeJobAmountRefund: JOB_AMOUNT_REFUNDED,
    });

    expect(refundBreakdownRows(soleBreakdown(html))).toEqual([
      ["Job amount", "Refunded", "NZ$120.00"],
      ["Service Fee", "Not charged"],
      ["Payment Fee", "Not refunded (NZ$3.90)"],
    ]);
  });

  it("resolved 全退、Payment Fee 不收（平台承担）：该项沿用运营端费率页的叫法（#3773）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: {
        kind: "resolved",
        verdictKind: "refundRequester",
        refundCents: 12000,
        serviceFee: { kind: "notRefunded", cents: 630 },
        paymentFee: { kind: "notCharged" },
      },
      disputeJobAmountRefund: JOB_AMOUNT_REFUNDED,
    });

    expect(refundBreakdownRows(soleBreakdown(html))).toEqual([
      ["Job amount", "Refunded", "NZ$120.00"],
      ["Service Fee", "Not refunded (NZ$6.30)"],
      ["Payment Fee", "Not charged (covered by the platform)"],
    ]);
  });

  it("全付 Worker 与拆分不渲染退款明细表（只有全退逐项列出，#3773）", () => {
    const payWorker = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: { kind: "resolved", verdictKind: "payWorker", refundCents: 0 },
    });
    expect(resolvedSentenceOf(payWorker)).toBe(
      "the full amount goes to the worker.",
    );
    expect(refundBreakdownHtml(payWorker)).toBeUndefined();

    const split = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: { kind: "resolved", verdictKind: "split", refundCents: 7200 },
    });
    expect(resolvedSentenceOf(split)).toBe(
      "the amount was split (refunded to you NZ$72.00, Service Fee not refunded).",
    );
    expect(refundBreakdownHtml(split)).toBeUndefined();
  });

  it("resolved 拆分：显示退给 Requester 的份额，并写明 Service Fee 不退", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "disputed",
      canEdit: false,
      canCancel: false,
      dispute: { kind: "resolved", verdictKind: "split", refundCents: 7200 },
    });

    // 前缀和正文是相邻的两个 JSX 表达式，renderToString 会在中间插注释
    // 节点，照全退用例分开断言。
    expect(html).toContain("Decision confirmed: ");
    expect(html).toContain(
      "the amount was split (refunded to you NZ$72.00, Service Fee not refunded).",
    );
    expect(html).toContain("This decision is final.");
    expect(html).not.toContain('name="intent"');
  });

  it("reworkSubmitted：验收区只有「确认」和「交 Operator 终裁」两个操作，不渲染打回表单与状态卡（#768）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "evidenceSubmitted",
      canEdit: false,
      canCancel: false,
      // disputedAt 已设（loader 下发 canReject: false）：不再显示打回
      // 表单，只剩确认 / 终裁（#824）。
      acceptance: { ...ACCEPTANCE, canReject: false },
      dispute: { kind: "reworkSubmitted" },
    });

    expect(html).toContain("Confirm acceptance");
    // 交 Operator 终裁是带隐藏字段 intent=escalate 的表单按钮。
    expect(html).toContain('name="intent" value="escalate"');
    expect(html).toContain(">Refer to the Operator</button>");
    // 不渲染打回表单：连标题都不出现。
    expect(html).not.toContain("Not satisfied?");
    // 只有这两个操作：全页 intent 只出现 escalate 一个。
    expect(html.match(/name="intent"/g)).toHaveLength(1);
    // 等待裁决的文案不出现（状态卡不渲染）。
    expect(html).not.toContain("Waiting for the Operator");
    // 连卡片标题也没有：不能渲染只有「Dispute」标题的空卡（#944 验收补测）。
    expect(html).not.toMatch(/>Dispute<\/h\d>/);
  });

  it("dispute 为 null（普通单）：不渲染状态卡", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "evidenceSubmitted",
      canEdit: false,
      canCancel: false,
      acceptance: ACCEPTANCE,
    });

    expect(html).not.toContain("Waiting for the Operator");
    expect(html).not.toContain("Decision confirmed");
    expect(html).not.toContain("Refer to the Operator");
  });

  it("escalate 的 409（conflict + intent=escalate）：显示 escalateConflict 文案，不是改价的 editConflict", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "evidenceSubmitted",
        canEdit: false,
        canCancel: false,
        acceptance: { ...ACCEPTANCE, canReject: false },
        dispute: { kind: "reworkSubmitted" },
      },
      "en",
      { conflict: true, intent: "escalate" },
    );

    expect(html).toContain(
      "This job can no longer be escalated here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can&#x27;t be changed or cancelled here");
  });

  it.each([
    {
      label: "en",
      lang: "en" as Lang,
      text: "The job's status or price has changed since you opened this page, so the amounts may be different. Check the updated amounts and confirm again.",
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as Lang,
      text: "打开页面后工单的状态或价格有变化，取消的金额可能不同。请查看更新后的金额再确认。",
    },
  ])(
    "$label 取消撞上页面过期（409 conflict + intent=cancelStale）：alert 是 cancelJob.stale 的文案（#3317 重新放出后再抢单同用这条提示）",
    ({ lang, text }) => {
      const html = renderDetail(
        { ...DETAIL, status: "grabbed", canCancel: true },
        lang,
        { conflict: true, intent: "cancelStale" },
      );

      // 页面先有 alert（目标存在且唯一），再断言恰好是 cancelJob.stale
      // 那条（不落到通用的 editConflict）。
      expect(alertTexts(html)).toContain(text);
      expect(alertTexts(html)).not.toContain(
        "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
      );
    },
  );
});

describe("/requester/jobs/:jobId 渲染：裁决状态卡（#824，zh-CN）", () => {
  it("等待裁决 / 已要求返工 / 全退结案：三种中文文案都在，全退逐项列出退款构成并写明终局（#3773）", () => {
    const awaiting = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: { kind: "awaitingOperator" },
      },
      "zh-CN",
    );
    expect(awaiting).toContain("Dispute 裁决");
    expect(awaiting).toContain("等待运营裁决");
    // 术语统一（#1168）：zh-CN 页面不再出现英文 Operator。
    expect(awaiting).not.toContain("Operator");
    expect(awaiting).not.toContain('name="intent"');

    const rework = renderDetail(
      {
        ...DETAIL,
        status: "rejected",
        canEdit: false,
        canCancel: false,
        dispute: { kind: "reworkOrdered" },
      },
      "zh-CN",
    );
    expect(rework).toContain("已要求工人返工");

    const refunded = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: {
          kind: "resolved",
          verdictKind: "refundRequester",
          refundCents: 12000,
          serviceFee: { kind: "notRefunded", cents: 630 },
          paymentFee: { kind: "notRefunded", cents: 390 },
        },
        disputeJobAmountRefund: JOB_AMOUNT_REFUNDED,
      },
      "zh-CN",
    );
    // 明细块里恰好两段：引导句、终局说明；三行按 <dl> 的标签 / 值断言。
    // 工单金额行改叫「工单金额」，已退到账时只有「已退」一格（#3903）。
    const block = soleBreakdown(refunded);
    expect(textsOf(block, "p")).toEqual([
      "裁决已确认：全额退款，退款构成：",
      "裁决为终局",
    ]);
    expect(refundBreakdownRows(block)).toEqual([
      ["工单金额", "已退", "NZ$120.00"],
      ["平台服务费", "不退（NZ$6.30）"],
      ["支付手续费", "不退（NZ$3.90）"],
    ]);
    // 旧的整句不再出现（先确认明细块存在且唯一，见上）；禁用词（「争议」
    // 「佣金」）在明细块里不出现，旧标签「工单价格」也不再出现。
    expect(refunded).not.toContain("全额退给你（");
    expect(block).not.toContain("争议");
    expect(block).not.toContain("佣金");
    expect(block).not.toContain("工单价格");
  });

  it("全退、工单金额行按网关结果分格：已退 / 已在 Stripe 直接退回 / 退款处理中 / 不会自动退回各一格，费用两行不变（#3903）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: {
          kind: "resolved",
          verdictKind: "refundRequester",
          refundCents: 13500,
          serviceFee: { kind: "notRefunded", cents: 630 },
          paymentFee: { kind: "notRefunded", cents: 390 },
        },
        // 四格都不为 0：已退 9500 里有 3000 是网关外退款抵扣进来的。
        disputeJobAmountRefund: {
          refundedCents: 9500,
          processingCents: 2500,
          notAutoRefundedCents: 1500,
          externalRefundedCents: 3000,
        },
      },
      "zh-CN",
    );

    const block = soleBreakdown(html);
    // 每格是「状态 + 金额」：已退 65.00 + 已在 Stripe 直接退回 30.00 +
    // 退款处理中 25.00 + 不会自动退回 15.00 = 分录金额 135.00。
    expect(refundBreakdownRows(block)).toEqual([
      [
        "工单金额",
        "已退",
        "NZ$65.00",
        "已在 Stripe 直接退回",
        "NZ$30.00",
        "退款处理中",
        "NZ$25.00",
        "不会自动退回",
        "NZ$15.00",
      ],
      ["平台服务费", "不退（NZ$6.30）"],
      ["支付手续费", "不退（NZ$3.90）"],
    ]);
    expect(textsOf(block, "p")).toEqual([
      "裁决已确认：全额退款，退款构成：",
      "裁决为终局",
    ]);
    // 旧标签不再出现；禁用词（「争议」「佣金」）在新格里也没有（先确认
    // 明细块存在且唯一，见上）。
    expect(block).not.toContain("工单价格");
    expect(block).not.toContain("争议");
    expect(block).not.toContain("佣金");
  });

  it("全退、两项费用都不收：对应项显示「不收」「不收（平台承担）」而不是金额（#3773）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: {
          kind: "resolved",
          verdictKind: "refundRequester",
          refundCents: 12000,
          serviceFee: { kind: "notCharged" },
          paymentFee: { kind: "notCharged" },
        },
        disputeJobAmountRefund: JOB_AMOUNT_REFUNDED,
      },
      "zh-CN",
    );

    // 「不收」的两行不带金额（先确认明细块存在且唯一，再逐行断言）。
    const block = soleBreakdown(html);
    expect(refundBreakdownRows(block)).toEqual([
      ["工单金额", "已退", "NZ$120.00"],
      ["平台服务费", "不收"],
      ["支付手续费", "不收（平台承担）"],
    ]);
    expect(block).not.toContain("不退（");
  });

  it("拆分结案：写明退给 Requester 的份额，平台服务费不退", () => {
    const split = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: { kind: "resolved", verdictKind: "split", refundCents: 7200 },
      },
      "zh-CN",
    );

    // 前缀和正文分开断言（相邻 JSX 表达式之间会插注释节点）。
    expect(split).toContain("裁决已确认：");
    expect(split).toContain("按比例拆分（退给你 NZ$72.00，平台服务费不退）。");
    expect(split).toContain("裁决为终局");
  });

  it("reworkSubmitted：验收区「确认验收」与「交运营终裁」两个中文按钮，没有打回表单（#768）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "evidenceSubmitted",
        canEdit: false,
        canCancel: false,
        acceptance: { ...ACCEPTANCE, canReject: false },
        dispute: { kind: "reworkSubmitted" },
      },
      "zh-CN",
    );

    expect(html).toContain("确认验收");
    expect(html).toContain('name="intent" value="escalate"');
    expect(html).toContain(">交运营终裁</button>");
    expect(rejectFormHtml(html)).toBeUndefined();
    expect(html.match(/name="intent"/g)).toHaveLength(1);
  });
});

/** 标题旁的徽章元素（StatusBadge 渲染的 span；页面上带 rounded-full 的
 *  span 只有徽章，待补付徽章只在 open 单出现，fixture 不带）。照
 *  dev.ui.test.tsx 的 badges() / badgeText()（未导出，复制到本文件）。 */
function badges(html: string): string[] {
  return html.match(/<span class="[^"]*rounded-full[^"]*">[\s\S]*?<\/span>/g) ?? [];
}

/** 徽章元素里的文字（去掉 svg 图标等标签）。 */
function badgeText(badge: string): string {
  return badge.replace(/<[^>]+>/g, "");
}

describe("/requester/jobs/:jobId 渲染：Dispute 结案徽章（#2163，en / zh-CN）", () => {
  it("disputed 且已结案：徽章显示 Resolved、neutral 底（bg-muted），loaderData 的 status 仍是 disputed", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        // 结案后 Assignment 不改状态（#22 决定 2A）：徽章换口径是纯展示。
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: {
          kind: "resolved",
          verdictKind: "split",
          refundCents: 7200,
        },
      },
      "en",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0])).toBe("Resolved");
    expect(badge[0]).toContain("bg-muted");
    // 与裁决状态卡并存：结案文案仍在（卡片逻辑不因徽章变化）。
    expect(html).toContain("This decision is final.");
  });

  it("disputed 且已结案（zh-CN）：徽章显示「已结案」", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: {
          kind: "resolved",
          verdictKind: "split",
          refundCents: 7200,
        },
      },
      "zh-CN",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0])).toBe("已结案");
    expect(badge[0]).toContain("bg-muted");
  });

  it("disputed 但未结案（awaitingOperator）：徽章仍是 In dispute，不含 bg-muted", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "disputed",
        canEdit: false,
        canCancel: false,
        dispute: { kind: "awaitingOperator" },
      },
      "en",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0])).toBe("In dispute");
    expect(badge[0]).not.toContain("bg-muted");
  });

  it("没有 dispute 视图（dispute: null）：徽章按 status 原样显示", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "evidenceSubmitted",
        canEdit: false,
        canCancel: false,
        dispute: null,
      },
      "en",
    );

    const badge = badges(html);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0])).toBe("Evidence submitted");
    expect(badge[0]).not.toContain("bg-muted");
  });
});

describe("/requester/jobs/:jobId 渲染：Worker 标记卡（#739，en）", () => {
  const GRABBED: DetailData = {
    ...DETAIL,
    status: "grabbed",
    canEdit: false,
    canMarkWorker: true,
  };

  it("没有 Assignment（canMarkWorker false）：不渲染标记卡，也没有标记表单", () => {
    const html = renderDetail(DETAIL);

    expect(html).not.toContain("This worker");
    expect(html).not.toContain('name="intent" value="markWorker"');
    expect(html).not.toContain('name="intent" value="unmarkWorker"');
    expect(html).not.toContain('name="kind"');
  });

  it("有 Assignment 未标记：「收藏」「拉黑」两个按钮各带 hidden intent 与 kind", () => {
    const html = renderDetail(GRABBED);

    expect(html).toContain("Favorite this worker");
    expect(html).toContain("Block this worker");
    expect(html.match(/name="intent" value="markWorker"/g)).toHaveLength(2);
    expect(html.match(/name="kind" value="favorite"/g)).toHaveLength(1);
    expect(html.match(/name="kind" value="block"/g)).toHaveLength(1);
    // 未标记：没有「取消」表单，也不显示已标记状态。
    expect(html).not.toContain('name="intent" value="unmarkWorker"');
    expect(html).not.toContain("Favorited");
    expect(html).not.toContain("Blocked");
  });

  it("标记表单带回 markWorkerSeq（页面过期防护）：未标记两个表单、已标记的「取消」表单都带", () => {
    const unmarked = renderDetail({ ...GRABBED, markWorkerSeq: 2 });
    expect(unmarked.match(/name="markWorkerSeq" value="2"/g)).toHaveLength(2);
    const blocked = renderDetail({
      ...GRABBED,
      workerMark: "block",
      markWorkerSeq: 2,
    });
    expect(blocked.match(/name="markWorkerSeq" value="2"/g)).toHaveLength(1);
  });

  it("已拉黑：显示「已拉黑」和「取消」，两个标记按钮消失", () => {
    const html = renderDetail({ ...GRABBED, workerMark: "block" });

    expect(html).toContain("Blocked");
    expect(html).toContain(">Remove</button>");
    expect(html.match(/name="intent" value="unmarkWorker"/g)).toHaveLength(1);
    expect(html).not.toContain('name="intent" value="markWorker"');
    expect(html).not.toContain("Favorite this worker");
    expect(html).not.toContain("Block this worker");
  });

  it("标记不能由当前用户改（canChangeWorkerMark false）：「已拉黑」状态在且只有一处，「取消」按钮数为 0（#3708）", () => {
    const html = renderDetail({
      ...GRABBED,
      workerMark: "block",
      canChangeWorkerMark: false,
    });

    // 先断言标记状态本身存在且唯一，按钮断言才不会空过。
    expect(html).toContain("Blocked");
    expect(html.match(/Blocked/g)).toHaveLength(1);
    // 取消按钮数为 0（vitest 没有 DOM，buttonTagsByName 是
    // getByRole("button", { name: "Remove" }) 的替身，写法同上面的
    // 「聊天」链接用例）。
    expect(buttonTagsByName(html, "Remove")).toEqual([]);
    // 改写入口也没有：标记按钮与 hidden intent 都不出现。
    expect(html).not.toContain('name="intent" value="markWorker"');
    expect(html).not.toContain("Favorite this worker");
    expect(html).not.toContain("Block this worker");
  });

  it("已收藏且不能改（canChangeWorkerMark false）：「已收藏」在，「取消」按钮数为 0（#3708）", () => {
    const html = renderDetail({
      ...GRABBED,
      workerMark: "favorite",
      canChangeWorkerMark: false,
    });

    expect(html).toContain("Favorited");
    expect(html.match(/Favorited/g)).toHaveLength(1);
    expect(buttonTagsByName(html, "Remove")).toEqual([]);
    expect(html).not.toContain('name="intent" value="unmarkWorker"');
  });

  it("已收藏：显示「已收藏」和「取消」，两个标记按钮消失", () => {
    const html = renderDetail({ ...GRABBED, workerMark: "favorite" });

    expect(html).toContain("Favorited");
    expect(html).toContain(">Remove</button>");
    expect(html.match(/name="intent" value="unmarkWorker"/g)).toHaveLength(1);
    expect(html).not.toContain('name="intent" value="markWorker"');
  });

  it("标记的 409（conflict + intent=markWorker）：显示标记冲突文案，不是改价的", () => {
    const html = renderDetail(GRABBED, "en", {
      conflict: true,
      intent: "markWorker",
    });

    expect(html).toContain(
      "This worker can no longer be marked here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can&#x27;t be changed or cancelled here");
  });
});

describe("/requester/jobs/:jobId 渲染：Worker 头像（#2522）", () => {
  const GRABBED: DetailData = {
    ...DETAIL,
    status: "grabbed",
    canEdit: false,
    canMarkWorker: true,
  };
  const SRC = "/photos/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  it.each([
    ["en", "Worker profile photo", "This worker"],
    ["zh-CN", "工人头像", "这位工人"],
  ] as const)(
    "%s：workerAvatarSrc 有值时 Worker 卡里有头像 img，src 就是下发的地址",
    (lang, alt, title) => {
      const html = renderDetail({ ...GRABBED, workerAvatarSrc: SRC }, lang);

      expect(headingTagsByName(html, 2, title)).toHaveLength(1);
      expect(imgSrcsByName(html, alt)).toEqual([SRC]);
    },
  );

  it("workerAvatarSrc 为 null：Worker 卡仍在，但没有头像 img", () => {
    const html = renderDetail({ ...GRABBED, workerAvatarSrc: null });

    expect(headingTagsByName(html, 2, "This worker")).toHaveLength(1);
    expect(imgSrcsByName(html, "Worker profile photo")).toEqual([]);
  });
});

/** Worker 卡里「会说的语言」行的文字（按 testid 定位元素断言，#1101；
 *  没有这一行时是空数组）。 */
function spokenLanguageLines(html: string): string[] {
  return [
    ...html.matchAll(
      /<p[^>]*data-testid="requester-worker-spoken-languages"[^>]*>([\s\S]*?)<\/p>/g,
    ),
  ].map((match) => unescapeEntities(match[1]!).trim());
}

// 会说的语言（#2814，UAT 第四轮 Q4）：Worker 卡里按界面语言的显示名与
// 分隔符展示 loader 下发的 id 数组（loader 已按白名单排序）；没有对接
// Worker（null）或没填（空数组）时不渲染这一行。
describe("/requester/jobs/:jobId 渲染：会说的语言（#2814）", () => {
  const GRABBED: DetailData = {
    ...DETAIL,
    status: "grabbed",
    canEdit: false,
    canMarkWorker: true,
  };

  it.each([
    ["en", "Speaks: English, 中文"],
    ["zh-CN", "会说的语言：English、中文"],
  ] as const)(
    "%s：Worker 卡里按 testid 显示一行 requesterLabel + 白名单顺序的显示名",
    (lang, expected) => {
      // 下发值已按白名单排好序（排序在 loader，存储乱序的用例在那边）；
      // 页面照单渲染，按界面语言的显示名与分隔符拼一行。
      const html = renderDetail(
        { ...GRABBED, workerSpokenLanguages: ["en", "zh"] },
        lang,
      );

      expect(headingTagsByName(html, 2, lang === "en" ? "This worker" : "这位工人"))
        .toHaveLength(1);
      expect(spokenLanguageLines(html)).toEqual([expected]);
    },
  );

  it("workerSpokenLanguages 为 null（没有对接 Worker）：Worker 卡在（组件照渲染），这一行不存在", () => {
    const html = renderDetail({ ...GRABBED, workerSpokenLanguages: null });

    expect(headingTagsByName(html, 2, "This worker")).toHaveLength(1);
    expect(spokenLanguageLines(html)).toEqual([]);
  });

  it("workerSpokenLanguages 为空数组（没填语言）：Worker 卡在，这一行不存在", () => {
    const html = renderDetail({ ...GRABBED, workerSpokenLanguages: [] });

    expect(headingTagsByName(html, 2, "This worker")).toHaveLength(1);
    expect(spokenLanguageLines(html)).toEqual([]);
  });
});

describe("/requester/jobs/:jobId 渲染：Worker 标记卡（#739，zh-CN）", () => {
  it("未标记：两个中文按钮；已拉黑：「已拉黑」与「取消」，标记按钮消失", () => {
    const GRABBED = {
      ...DETAIL,
      status: "grabbed" as BadgeStatus,
      canEdit: false,
      canMarkWorker: true,
    };
    const unmarked = renderDetail(GRABBED, "zh-CN");

    expect(unmarked).toContain("收藏这位工人");
    expect(unmarked).toContain("拉黑这位工人");

    const blocked = renderDetail({ ...GRABBED, workerMark: "block" }, "zh-CN");

    expect(blocked).toContain("已拉黑");
    expect(blocked).toContain(">取消</button>");
    expect(blocked).not.toContain("收藏这位工人");
    expect(blocked).not.toContain("拉黑这位工人");
  });
});

describe("/requester/jobs/:jobId 渲染：重新发布（#637，en）", () => {
  // 票面提示文案（requester.jobDetail.republish.hint，撇号转义后断言）。
  // 支付手续费 Grab 后不退也写进提示（#3020，ADR 0033 §6）。
  // DETAIL 的支付手续费是 0（旧快照平台承担）：提示不提支付手续费，
  // 与价格区隐藏 0 元行一致；带金额的变体见下方 #3020 用例。
  const HINT_EN =
    "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee is not refunded. You can re-publish it with the same details.";
  // 网关退款还没派发（或只退了部分）时的处理中文案（#1876）。
  const HINT_PROCESSING_EN =
    "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee is not refunded. You can re-publish it with the same details.";

  it("开工后 Abandonment 过期：显示退款提示和「Re-publish this job」链接，href 带 ?from=", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      // 网关已退完（processing false）：显示现有「已退回」文案（#1876）。
      abandonedAfterStart: { status: "refunded", refundedCents: 0, notAutoRefundedCents: 0 },
    });

    // 提示按 <p> 元素断言完整文案（#1101：不在整页里搜子串），且只有一处。
    expect(textsOf(html, "p").filter((text) => text === HINT_EN)).toHaveLength(1);
    // 链接按 <a> 的 href 与文字断言，且全页只有一个。
    expect(html.match(/href="\/requester\/jobs\/new\?from=job-1"/g)).toHaveLength(1);
    expect(textsOf(html, "a")).toContain("Re-publish this job");
  });

  it("开工前放弃、之后没人抢而过期：只有链接，没有退款提示", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      abandonedAfterStart: null,
    });

    // 先断言链接存在（#1101：否定断言前目标要先存在）。
    expect(html).toContain('href="/requester/jobs/new?from=job-1"');
    expect(textsOf(html, "a")).toContain("Re-publish this job");
    expect(textsOf(html, "p")).not.toContain(HINT_EN);
    expect(textsOf(html, "p")).not.toContain(HINT_PROCESSING_EN);
    expect(html).not.toContain("Service Fee is not refunded");
  });

  it("Organization Member 代看的过期单（canRepublish false）：只有提示，没有链接", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: false,
      abandonedAfterStart: { status: "refunded", refundedCents: 0, notAutoRefundedCents: 0 },
    });

    // 提示还在（Member 也该知道钱退了），链接不能出现——发布页不预填，
    // 点了只会看到空表单。
    expect(textsOf(html, "p")).toContain(HINT_EN);
    expect(html).not.toContain('href="/requester/jobs/new?from=job-1"');
    expect(textsOf(html, "a")).not.toContain("Re-publish this job");
  });

  // #1574：退款卡（Refunded）只给没人抢、到点过期的单；开工后放弃
  // 过期的单 Service Fee 不退（ADR 0004），loader 不下发 refund。
  it("开工后 Abandonment 过期：只有提示和链接，没有「Refunded」卡片（#1574）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      abandonedAfterStart: { status: "refunded", refundedCents: 0, notAutoRefundedCents: 0 },
    });

    // 先断言这确实是开工后放弃过期的页面（提示恰好一处、链接在），
    // 再否定退款卡：标题按 <h2> 元素断言，两行退款金额也不出现。
    expect(textsOf(html, "p").filter((text) => text === HINT_EN)).toHaveLength(1);
    expect(textsOf(html, "a")).toContain("Re-publish this job");
    expect(textsOf(html, "h2")).not.toContain("Refunded");
    expect(html).not.toContain("NZ$6.30");
  });

  it("进行中的单（canRepublish false、abandonedAfterStart null）：提示和链接都不出现", () => {
    const html = renderDetail(DETAIL);

    expect(textsOf(html, "a")).not.toContain("Re-publish this job");
    expect(html).not.toContain("/requester/jobs/new?from=");
    expect(html).not.toContain("Service Fee is not refunded");
  });

  // #1876：网关退款还没派发时提示处理中，不说「已退回」；拍板（评论）：
  // processingCents > 0 就用处理中文案。
  it("开工后 Abandonment 过期、退款还在处理中：显示处理中文案，不说「has been refunded」", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      abandonedAfterStart: { status: "processing", refundedCents: 0, notAutoRefundedCents: 0 },
    });

    // 处理中文案按 <p> 元素断言恰好一处；「已退回」的旧文案不出现。
    expect(
      textsOf(html, "p").filter((text) => text === HINT_PROCESSING_EN),
    ).toHaveLength(1);
    expect(textsOf(html, "p")).not.toContain(HINT_EN);
    expect(html).not.toContain("has been refunded");
    // 链接照旧（处理中的单也可以先重新发布）。
    expect(html.match(/href="\/requester\/jobs\/new\?from=job-1"/g)).toHaveLength(1);
  });

  // #2335：差额记录是终止状态——partial 提示写已退与差额两个金额
  //（fillTemplate 填充），不再说处理中。
  it("开工后 Abandonment 过期、只退了部分（差额记录）：提示写已退与差额，不说处理中（#2335）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      abandonedAfterStart: { status: "partial", refundedCents: 9000, notAutoRefundedCents: 3000 },
    });

    // 终态提示按 <p> 元素断言完整文案（两个金额已填进句子）恰好一处。
    expect(
      textsOf(html, "p").filter(
        (text) =>
          text ===
          "The worker abandoned this job after the start time. NZ$90.00 of the job price has been refunded; NZ$30.00 will not be refunded automatically. The Service Fee is not refunded. You can re-publish it with the same details.",
      ),
    ).toHaveLength(1);
    // 处理中与「已退回」两份旧文案都不出现。
    expect(textsOf(html, "p")).not.toContain(HINT_PROCESSING_EN);
    expect(textsOf(html, "p")).not.toContain(HINT_EN);
    // 链接照旧。
    expect(html.match(/href="\/requester\/jobs\/new\?from=job-1"/g)).toHaveLength(1);
  });

  // #3020 验收 2：发布时付了支付手续费的单，三种提示都写明支付手续费
  // 不退及金额。
  it.each([
    [
      "refunded",
      { status: "refunded" as const, refundedCents: 0, notAutoRefundedCents: 0 },
      "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee and the Payment Fee (NZ$4.71) are not refunded. You can re-publish it with the same details.",
    ],
    [
      "processing",
      { status: "processing" as const, refundedCents: 0, notAutoRefundedCents: 0 },
      "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee and the Payment Fee (NZ$4.71) are not refunded. You can re-publish it with the same details.",
    ],
    [
      "partial",
      { status: "partial" as const, refundedCents: 9000, notAutoRefundedCents: 3000 },
      "The worker abandoned this job after the start time. NZ$90.00 of the job price has been refunded; NZ$30.00 will not be refunded automatically. The Service Fee and the Payment Fee (NZ$4.71) are not refunded. You can re-publish it with the same details.",
    ],
  ])("开工后 Abandonment（#3020，%s）：提示写明支付手续费不退及金额", (_status, hint, text) => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      // 价格区是发布时的 370；提示按账本 PAYMENT_FEE 净额（含 Variation
      // Payment Fee 101）写 471。
      paymentFeeCents: 370,
      abandonedPaymentFeeCents: 471,
      abandonedAfterStart: hint,
    });

    expect(textsOf(html, "p").filter((p) => p === text)).toHaveLength(1);
  });
});

describe("/requester/jobs/:jobId 渲染：重新发布（#637，zh-CN）", () => {
  const HINT_ZH =
    "工人在开工后放弃了这单，工单价格已退回，平台服务费不退；可以一键重新发布";
  const HINT_PROCESSING_ZH =
    "工人在开工后放弃了这单，工单价格退款处理中，平台服务费不退；可以一键重新发布";

  it("开工后 Abandonment 过期：中文提示与「重新发布」链接都在", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "expired" as BadgeStatus,
        canEdit: false,
        canCancel: false,
        canRepublish: true,
        abandonedAfterStart: { status: "refunded", refundedCents: 0, notAutoRefundedCents: 0 },
      },
      "zh-CN",
    );

    expect(textsOf(html, "p")).toContain(HINT_ZH);
    expect(html).toContain('href="/requester/jobs/new?from=job-1"');
    expect(textsOf(html, "a")).toContain("重新发布");
    // 英文文案不出现（字典按语言取，不串）。
    expect(html).not.toContain("Re-publish this job");
  });

  // #1876：网关退款没派发时中文提示也是处理中的说法。
  it("退款还在处理中：中文提示说「退款处理中」，不说「已退回」", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "expired" as BadgeStatus,
        canEdit: false,
        canCancel: false,
        canRepublish: true,
        abandonedAfterStart: { status: "processing", refundedCents: 0, notAutoRefundedCents: 0 },
      },
      "zh-CN",
    );

    expect(textsOf(html, "p")).toContain(HINT_PROCESSING_ZH);
    expect(textsOf(html, "p")).not.toContain(HINT_ZH);
    expect(html).not.toContain("已退回");
  });

  // #2335：差额是终态——中文提示写已退与差额两个金额，不说处理中。
  it("只退了部分（差额记录）：中文提示写「已退 X，差额 Y 不会自动退回」，不说退款处理中（#2335）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "expired" as BadgeStatus,
        canEdit: false,
        canCancel: false,
        canRepublish: true,
        abandonedAfterStart: { status: "partial", refundedCents: 9000, notAutoRefundedCents: 3000 },
      },
      "zh-CN",
    );

    expect(textsOf(html, "p")).toContain(
      "工人在开工后放弃了这单，工单价格已退 NZ$90.00，差额 NZ$30.00 不会自动退回，平台服务费不退；可以一键重新发布",
    );
    expect(textsOf(html, "p")).not.toContain(HINT_PROCESSING_ZH);
    expect(textsOf(html, "p")).not.toContain(HINT_ZH);
    expect(html).not.toContain("退款处理中");
  });

  // #3020 验收 2（zh）：付了支付手续费的单，三种提示都写「支付手续费
  // NZ$3.70 不退」。
  it.each([
    [
      "refunded",
      { status: "refunded" as const, refundedCents: 0, notAutoRefundedCents: 0 },
      "工人在开工后放弃了这单，工单价格已退回，平台服务费不退，支付手续费（NZ$4.71）也不退；可以一键重新发布",
    ],
    [
      "processing",
      { status: "processing" as const, refundedCents: 0, notAutoRefundedCents: 0 },
      "工人在开工后放弃了这单，工单价格退款处理中，平台服务费不退，支付手续费（NZ$4.71）也不退；可以一键重新发布",
    ],
    [
      "partial",
      { status: "partial" as const, refundedCents: 9000, notAutoRefundedCents: 3000 },
      "工人在开工后放弃了这单，工单价格已退 NZ$90.00，差额 NZ$30.00 不会自动退回，平台服务费不退，支付手续费（NZ$4.71）也不退；可以一键重新发布",
    ],
  ])("开工后 Abandonment（#3020，%s）：中文提示写明支付手续费不退及金额", (_status, hint, text) => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "expired" as BadgeStatus,
        canEdit: false,
        canCancel: false,
        canRepublish: true,
        paymentFeeCents: 370,
        abandonedPaymentFeeCents: 471,
        abandonedAfterStart: hint,
      },
      "zh-CN",
    );

    expect(textsOf(html, "p")).toContain(text);
  });
});

// 再发一单（#3095，ADR 0026：首发不做草稿，用复制旧单预填替代）：本人
// 所有状态的非过期单详情页都有一个「Post a similar job / 再发一单」次级
// 链接，指向 /requester/jobs/new?from=<jobId>（#637 的预填机制，日期 /
// 时段不预填）。expired（已有「重新发布」）与 paymentFailed（#1414 只读
// 卡已有不带 ?from= 的新单链接）不显示；Organization Member 代看（canCopy
// false）不显示。
describe("/requester/jobs/:jobId 渲染：再发一单（#3095，en）", () => {
  const LINK_EN = "Post a similar job";
  const HREF = "/requester/jobs/new?from=job-1";

  it.each([
    ["accepted（已完成）", "accepted"],
    ["cancelled（已取消）", "cancelled"],
    ["open（开放中）", "open"],
    ["grabbed（进行中）", "grabbed"],
    ["pendingPayment（待付款）", "pendingPayment"],
  ])("%s：唯一一条「Post a similar job」链接，href 带 ?from=", (_, status) => {
    const html = renderDetail({
      ...DETAIL,
      status: status as BadgeStatus,
      canCopy: true,
    });

    // 链接按可访问名断言：恰好一条、href 就是旧单 id 拼的 ?from=（#1101：
    // 按元素断言，不在整页里搜子串）。
    expect(linkHrefsByName(html, LINK_EN)).toEqual([HREF]);
    // variant="secondary"：次级按钮样式（bg-card + border），不是主按钮
    // 的 bg-primary。
    const tag = linkTagsByName(html, LINK_EN)[0] ?? "";
    expect(tag).toContain("bg-card");
    expect(tag).not.toContain("bg-primary");
  });

  it("expired（canRepublish true、canCopy false）：只有「Re-publish this job」一条去发布页的链接，没有「Post a similar job」", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "expired" as BadgeStatus,
      canEdit: false,
      canCancel: false,
      canRepublish: true,
      canCopy: false,
    });

    // 先断言「重新发布」在（目标存在），再否定「再发一单」。
    expect(linkHrefsByName(html, "Re-publish this job")).toHaveLength(1);
    expect(textsOf(html, "a")).not.toContain(LINK_EN);
    // 去发布页的链接全页只有一条（两个入口共用同一个 href 会让人分不清）。
    expect(html.match(/href="\/requester\/jobs\/new\?from=job-1"/g)).toHaveLength(1);
  });

  it("Organization Member 代看（canCopy false）：标题照常渲染，「Post a similar job」不出现", () => {
    const html = renderDetail({ ...DETAIL, canCopy: false });

    // 否定断言前先断言页面本身渲染出来了（#1101：目标存在且唯一）。
    // 不用 textsOf——h1 里有 span 子元素，只认不带子元素的元素。
    const headings = html.match(/<h1\b[\s\S]*?<\/h1>/g);
    expect(headings).toHaveLength(1);
    expect(headings![0]).toContain("Garden tidy-up");
    expect(textsOf(html, "a")).not.toContain(LINK_EN);
    expect(html).not.toContain("/requester/jobs/new?from=");
  });
});

describe("/requester/jobs/:jobId 渲染：再发一单（#3095，zh-CN）", () => {
  const LINK_ZH = "再发一单";

  it.each([
    ["accepted（已完成）", "accepted"],
    ["cancelled（已取消）", "cancelled"],
    ["open（开放中）", "open"],
  ])("%s：唯一一条「再发一单」链接，href 带 ?from=，英文文案不串", (_, status) => {
    const html = renderDetail(
      { ...DETAIL, status: status as BadgeStatus, canCopy: true },
      "zh-CN",
    );

    expect(linkHrefsByName(html, LINK_ZH)).toEqual([
      "/requester/jobs/new?from=job-1",
    ]);
    expect(html).not.toContain("Post a similar job");
  });

  it("expired（canRepublish true、canCopy false）：只有「重新发布」一条链接", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "expired" as BadgeStatus,
        canEdit: false,
        canCancel: false,
        canRepublish: true,
        canCopy: false,
      },
      "zh-CN",
    );

    expect(linkHrefsByName(html, "重新发布")).toHaveLength(1);
    expect(textsOf(html, "a")).not.toContain(LINK_ZH);
  });

  it("Organization Member 代看（canCopy false）：标题照常渲染，「再发一单」不出现", () => {
    const html = renderDetail({ ...DETAIL, canCopy: false }, "zh-CN");

    const headings = html.match(/<h1\b[\s\S]*?<\/h1>/g);
    expect(headings).toHaveLength(1);
    expect(headings![0]).toContain("Garden tidy-up");
    expect(textsOf(html, "a")).not.toContain(LINK_ZH);
    expect(html).not.toContain("/requester/jobs/new?from=");
  });
});

// No-show 卡片（#2603）：当前 Assignment 已判 No-show 且 Job 仍是 grabbed
// 时 loader 下发 noShow，页面显示判定时间、自动取消时限、退款金额
//（Job 价格与 Service Fee 分两行，ADR 0004）与「取消并全额退款」按钮
//（打开 #2602 的取消确认框）。Job 已取消（#2684）时 loader 改下发
// noShowCancelledAtText，卡片只剩标题、判定时间与「本单已取消并全额
// 退款」；两个字段都是 null（Job 不是 grabbed / cancelled 或没有
// No-show）时整块不渲染。
describe("/requester/jobs/:jobId 渲染：No-show 卡片（#2603）", () => {
  /** 已判 No-show 的单：金额与 #2602 确认框同一口径（SECURED / FEE 净额）。 */
  const NO_SHOW = {
    ...DETAIL,
    canEdit: false,
    noShow: {
      noShowAtText: "11 Jan 2027, 8:30 am",
      autoCancelAtText: "11 Jan 2027, 10:30 am",
      refundCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 370,
    },
  };

  /** No-show 卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function noShowCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      headingTagsByName(card, 2, title).length === 1,
    );
    expect(cards, "No-show 卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** 卡片里 <dl> 的 <dt>/<dd> 行：标签与值成对返回（#1101：按元素断言）。 */
  function dlRows(card: string): string[][] {
    return [
      ...card.matchAll(
        /<dt[^>]*>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g,
      ),
    ].map((match) => [
      match[1]!.replace(/<[^>]+>/g, "").trim(),
      match[2]!.replace(/<[^>]+>/g, "").trim(),
    ]);
  }

  it("en：标题、判定时间、自动取消时限、退款三行加合计与「Cancel and refund in full」按钮按元素断言（#3366）", () => {
    const html = renderDetail(NO_SHOW);

    // 页面主体先存在（#1101：否定断言之前目标要先存在）。
    expect(html).toContain("Garden tidy-up");
    // 卡片标题恰好一处；六行 dl 各就各位，金额在 dd 里，合计 = 三行之和
    //（与取消退款卡同一口径：Job price / Service Fee / Payment Fee / 合计）。
    const card = noShowCard(html, "Worker marked as No-show");
    expect(dlRows(card)).toEqual([
      ["Marked at", "11 Jan 2027, 8:30 am"],
      ["Auto-cancel deadline", "11 Jan 2027, 10:30 am"],
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    // 全退说明（#3445）写明三项一起全退，与卡片金额行同口径；按钮恰好
    // 一个（确认框由交互测试覆盖，静态渲染不出）。
    expect(textsOf(card, "p")).toContain(
      "If you cancel, the job price, Service Fee and Payment Fee will be refunded in full.",
    );
    expect(buttonTagsByName(html, "Cancel and refund in full")).toHaveLength(1);
  });

  it("zh-CN：标题「工人已被判定 No-show（未到场）」（#2651 验收遗留）、判定时间、自动取消时限、退款三行加合计与「取消并全额退款」按钮", () => {
    const html = renderDetail(NO_SHOW, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(dlRows(card)).toEqual([
      ["判定时间", "11 Jan 2027, 8:30 am"],
      ["自动取消时限", "11 Jan 2027, 10:30 am"],
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.30"],
      ["支付手续费", "NZ$3.70"],
      ["退款合计", "NZ$130.00"],
    ]);
    expect(textsOf(card, "p")).toContain(
      "取消后，工单价格、平台服务费和支付手续费将全额退还。",
    );
    expect(buttonTagsByName(html, "取消并全额退款")).toHaveLength(1);
  });

  it("支付手续费净额为 0（旧快照平台承担）：没有 Payment Fee 行，说明也不提支付手续费（中英），合计只算 Job price 与 Service Fee 两项（#3366、#3445）", () => {
    const html = renderDetail({ ...NO_SHOW, noShow: { ...NO_SHOW.noShow, paymentFeeCents: 0 } });

    const card = noShowCard(html, "Worker marked as No-show");
    const rows = dlRows(card);
    expect(rows).toEqual([
      ["Marked at", "11 Jan 2027, 8:30 am"],
      ["Auto-cancel deadline", "11 Jan 2027, 10:30 am"],
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Refund total", "NZ$126.30"],
    ]);
    // 说明（#3445）退回不含支付手续费的版本：两键按净额是否大于 0 二选一。
    expect(textsOf(card, "p")).toContain(
      "If you cancel, the full job price and Service Fee are refunded.",
    );
    expect(textsOf(card, "p").join("\n")).not.toContain("Payment Fee");

    const zh = renderDetail(
      { ...NO_SHOW, noShow: { ...NO_SHOW.noShow, paymentFeeCents: 0 } },
      "zh-CN",
    );
    const zhCard = noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(textsOf(zhCard, "p")).toContain(
      "取消后，工单价格与平台服务费将全额退还。",
    );
    expect(textsOf(zhCard, "p").join("\n")).not.toContain("支付手续费");
  });

  it("已取消的 No-show 单（en）：只剩标题、判定时间与「已取消并全额退款」，时限、金额行和两个按钮都不出现", () => {
    const html = renderDetail({
      ...DETAIL,
      noShow: null,
      noShowCancelledAtText: "11 Jan 2027, 8:30 am",
    });

    // 页面主体先存在（#1101：否定断言之前目标要先存在）；卡片恰好一张。
    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "Worker marked as No-show");
    expect(dlRows(card)).toEqual([["Marked at", "11 Jan 2027, 8:30 am"]]);
    expect(textsOf(card, "p")).toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );
    // 按钮、时限与两行金额都不出现：cancelled 状态没有可执行的操作。
    expect(buttonTagsByName(html, "Cancel and refund in full")).toEqual([]);
    expect(buttonTagsByName(html, "Re-release to other workers")).toEqual([]);
    expect(textsOf(card, "p")).not.toContain(
      "If you cancel, the full job price and Service Fee are refunded.",
    );
    expect(dlRows(card)).not.toContainEqual(
      expect.arrayContaining(["Auto-cancel deadline"]),
    );
    // 工人身份不出现：没有头像图片（#2510 同口径）。
    expect(imgSrcsByName(html, "Worker profile photo")).toEqual([]);
  });

  it("已取消的 No-show 单收过支付手续费（en）：说明与取消前同口径，写明 Payment Fee 也全退（#3582）", () => {
    const html = renderDetail({
      ...DETAIL,
      // loader 的 paymentFeeCents 是收过的手续费毛额（取消后不归零）。
      paymentFeeCents: 370,
      noShow: null,
      noShowCancelledAtText: "11 Jan 2027, 8:30 am",
    });

    // 页面主体先存在（#1101：否定断言之前目标要先存在）；卡片恰好一张。
    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "Worker marked as No-show");
    expect(textsOf(card, "p")).toContain(
      "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
    );
    // 旧键（不含 Payment Fee）不再出现：收过手续费时不能只提两项。
    expect(textsOf(card, "p")).not.toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );
  });

  it("已取消的 No-show 单收过支付手续费（zh-CN）：说明与取消前同口径，写明支付手续费也全退（#3582）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        paymentFeeCents: 370,
        noShow: null,
        noShowCancelledAtText: "2027/1/11 08:30",
      },
      "zh-CN",
    );

    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(textsOf(card, "p")).toContain(
      "本单已取消，工单价格、平台服务费和支付手续费将全额退还。",
    );
    expect(textsOf(card, "p")).not.toContain(
      "本单已取消，工单价格与平台服务费将全额退还。",
    );
  });

  it("已取消的 No-show 单（zh-CN）：标题、判定时间与「本单已取消，工单价格与平台服务费将全额退还。」", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        noShow: null,
        noShowCancelledAtText: "2027/1/11 08:30",
      },
      "zh-CN",
    );

    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(dlRows(card)).toEqual([["判定时间", "2027/1/11 08:30"]]);
    expect(textsOf(card, "p")).toContain("本单已取消，工单价格与平台服务费将全额退还。");
    expect(buttonTagsByName(html, "取消并全额退款")).toEqual([]);
    expect(buttonTagsByName(html, "重新放出")).toEqual([]);
  });

  it("loader 传 noShow 与 noShowCancelledAtText 都是 null（Job 不是 grabbed / cancelled 或没有 No-show）：卡片与按钮都不出现", () => {
    const html = renderDetail(DETAIL);

    // 页面主体先存在，再否定断言（#1101）。
    expect(html).toContain("Garden tidy-up");
    expect(textsOf(html, "h2")).not.toContain("Worker marked as No-show");
    expect(buttonTagsByName(html, "Cancel and refund in full")).toEqual([]);
    expect(dlRows(html)).toEqual([]);
    expect(html).not.toContain("will be refunded in full");
  });
});

// #2660：No-show 卡片的「重新放出」按钮（canReopen，门槛满足才有），
// 加 #2651 验收遗留的两条——判了 No-show 时状态签用 No-show 专用
// 文案（不再显示「工人已退出」）、通用取消按钮改次要样式。
// 真实 loader 口径：判了 No-show 的 grabbed 单 row.status 是 withdrawn
//（Assignment 行状态），页面靠 cancelNoShow 区分「被判定 No-show」与
// 普通 withdrawn。
describe("/requester/jobs/:jobId 渲染：重新放出按钮与 No-show 状态签（#2660）", () => {
  /** 判了 No-show、Job 仍 grabbed 的单（金额与 #2602 确认框同一口径）。 */
  const NO_SHOW_GRABBED = {
    ...DETAIL,
    status: "withdrawn" as BadgeStatus,
    canEdit: false,
    cancelNoShow: true,
    noShow: {
      noShowAtText: "11 Jan 2027, 8:30 am",
      autoCancelAtText: "11 Jan 2027, 10:30 am",
      refundCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 370,
    },
  };

  /** No-show 卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function noShowCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      headingTagsByName(card, 2, title).length === 1,
    );
    expect(cards, "No-show 卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  it("en：canReopen true 时卡片里有恰好一个「Re-release to other workers」次要按钮（取消按钮仍在）", () => {
    const html = renderDetail({ ...NO_SHOW_GRABBED, canReopen: true });

    // 卡片先存在且恰好一张，再断言按钮（#1101）。
    noShowCard(html, "Worker marked as No-show");
    const reopen = buttonTagsByName(html, "Re-release to other workers");
    expect(reopen).toHaveLength(1);
    // 次要样式（与 #2602 的取消按钮区分：不再是红色主按钮）。
    expect(reopen[0]).toContain("bg-card");
    expect(reopen[0]).not.toContain("bg-destructive");
    expect(buttonTagsByName(html, "Cancel and refund in full")).toHaveLength(1);
  });

  it("zh-CN：canReopen true 时卡片里有恰好一个「重新放出」次要按钮", () => {
    const html = renderDetail({ ...NO_SHOW_GRABBED, canReopen: true }, "zh-CN");

    noShowCard(html, "工人已被判定 No-show（未到场）");
    const reopen = buttonTagsByName(html, "重新放出");
    expect(reopen).toHaveLength(1);
    expect(reopen[0]).toContain("bg-card");
    expect(reopen[0]).not.toContain("bg-destructive");
    expect(buttonTagsByName(html, "取消并全额退款")).toHaveLength(1);
  });

  it("canReopen false（差 1 分钟过门槛等）：卡片还在，但「重新放出」按钮不出现（中英文）", () => {
    const en = renderDetail(NO_SHOW_GRABBED);
    // 否定断言之前先断言卡片存在且唯一（#1101）。
    noShowCard(en, "Worker marked as No-show");
    expect(buttonTagsByName(en, "Re-release to other workers")).toEqual([]);
    expect(buttonTagsByName(en, "Cancel and refund in full")).toHaveLength(1);

    const zh = renderDetail(NO_SHOW_GRABBED, "zh-CN");
    noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(buttonTagsByName(zh, "重新放出")).toEqual([]);
    expect(buttonTagsByName(zh, "取消并全额退款")).toHaveLength(1);
  });

  it("判了 No-show：状态签显示 No-show 专用文案（en「No-show」/ zh「No-show（未到场）」），不再显示「工人已退出 / Worker withdrew」（#2651 验收遗留）", () => {
    const en = renderDetail(NO_SHOW_GRABBED);
    const enBadges = badges(en);
    expect(enBadges).toHaveLength(1);
    expect(badgeText(enBadges[0]!)).toBe("No-show");
    expect(en).not.toContain("Worker withdrew");

    const zh = renderDetail(NO_SHOW_GRABBED, "zh-CN");
    const zhBadges = badges(zh);
    expect(zhBadges).toHaveLength(1);
    expect(badgeText(zhBadges[0]!)).toBe("No-show（未到场）");
    expect(zh).not.toContain("工人已退出");
  });

  it("No-show（noShow 非 null）时只有一个取消入口：「改价或取消」卡不渲染，剥掉确认框后没有「Cancel job」，唯一入口是 No-show 卡的「Cancel and refund in full」（#3445）", () => {
    /** SSR 输出里关闭的 <dialog>（确认框）也带「Cancel job」按钮，断言
     *  单一入口前先剥掉。 */
    function outsideDialog(html: string): string {
      return html.replace(/<dialog\b[\s\S]*?<\/dialog>/g, "");
    }

    const en = renderDetail(NO_SHOW_GRABBED);
    // 「改价或取消」卡整个不渲染：No-show 时改价本就不可用（canEdit
    // false），取消入口收敛到 No-show 卡的「取消并全额退款」（#3445）。
    expect(manageCardOf(en, "Change price or cancel")).toBeUndefined();
    expect(buttonTagsByName(outsideDialog(en), "Cancel job")).toEqual([]);
    expect(buttonTagsByName(en, "Cancel and refund in full")).toHaveLength(1);

    const zh = renderDetail(NO_SHOW_GRABBED, "zh-CN");
    expect(manageCardOf(zh, "改价或取消")).toBeUndefined();
    expect(buttonTagsByName(outsideDialog(zh), "取消工单")).toEqual([]);
    expect(buttonTagsByName(zh, "取消并全额退款")).toHaveLength(1);
  });

  it("普通 grabbed 单（noShow 为 null）：「改价或取消」卡照旧渲染，剥掉确认框后恰有一枚 destructive 的「Cancel job」（#3445 回归）", () => {
    const html = renderDetail({ ...DETAIL, status: "grabbed" as BadgeStatus });

    expect(manageCardOf(html, "Change price or cancel")).toBeDefined();
    const stripped = html.replace(/<dialog\b[\s\S]*?<\/dialog>/g, "");
    const buttons = buttonTagsByName(stripped, "Cancel job");
    expect(buttons, "通用取消按钮没渲染").toHaveLength(1);
    expect(buttons[0]).toContain("bg-destructive");
  });

  it("cancelNoShow 为真但 noShow 为 null（误判申诉成立）：通用「Cancel job」仍在且为 destructive，页面保留取消入口（#3445）", () => {
    // 撤销卡没有任何按钮，通用取消是页面唯一的取消入口；没有并排的
    // 「取消并全额退款」可对比，样式回到红色主按钮。
    const html = renderDetail({
      ...NO_SHOW_GRABBED,
      noShow: null,
      noShowOverturnedAtText: "13 Jan 2027, 11:00 am",
    });

    expect(manageCardOf(html, "Change price or cancel")).toBeDefined();
    const stripped = html.replace(/<dialog\b[\s\S]*?<\/dialog>/g, "");
    const buttons = buttonTagsByName(stripped, "Cancel job");
    expect(buttons, "通用取消按钮没渲染").toHaveLength(1);
    expect(buttons[0]).toContain("bg-destructive");
    expect(buttonTagsByName(html, "Cancel and refund in full")).toEqual([]);
  });
});

// 重新放出、还没人再 Grab 的详情页（#2687）：No-show 卡片退化为精简
// 说明卡（只有标题与判定时间一行），工人卡片（收藏 / 拉黑）与头像
// 不渲染，聊天入口是「查看聊天记录」；再次 Grab（A2）后工人卡片恢复、
// 聊天入口恢复「聊天」、精简说明卡消失。
describe("/requester/jobs/:jobId 渲染：重新放出后的精简说明卡与工人卡片（#2687）", () => {
  /** 重新放出、还没人再 Grab：loader 下发的口径（canMarkWorker false）。 */
  const REOPENED: DetailData = {
    ...DETAIL,
    status: "open" as BadgeStatus,
    canMarkWorker: false,
    chatHref: "/assignments/a-1/chat",
    chatHistoryOnly: true,
    noShowReopenedAtText: "12 Jan 2027, 9:30 am",
  };
  /** 另一个 Worker 再次 Grab（A2）：工人卡片恢复、聊天入口恢复。 */
  const REGRABBED: DetailData = {
    ...REOPENED,
    status: "grabbed" as BadgeStatus,
    canMarkWorker: true,
    markWorkerSeq: 2,
    chatHref: "/assignments/a-2/chat",
    chatHistoryOnly: false,
    noShowReopenedAtText: null,
  };

  /** No-show 卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function noShowCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      headingTagsByName(card, 2, title).length === 1,
    );
    expect(cards, "No-show 卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** 卡片里 <dl> 的 <dt>/<dd> 行：标签与值成对返回（#1101：按元素断言）。 */
  function dlRows(card: string): string[][] {
    return [
      ...card.matchAll(
        /<dt[^>]*>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g,
      ),
    ].map((match) => [
      match[1]!.replace(/<[^>]+>/g, "").trim(),
      match[2]!.replace(/<[^>]+>/g, "").trim(),
    ]);
  }

  it("en：精简说明卡只有标题和判定时间一行，时限、退款、取消说明与全部按钮都不出现；工人卡片与头像不渲染，聊天入口是「View chat history」指向 A1", () => {
    const html = renderDetail(REOPENED);

    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "Worker marked as No-show");
    // 只有一行：判定时间。没有自动取消时限、两行退款金额。
    expect(dlRows(card)).toEqual([["Marked at", "12 Jan 2027, 9:30 am"]]);
    // 没有任何说明文字（连「本单已取消」也没有）、没有任何按钮。
    expect(textsOf(card, "p")).toEqual([]);
    expect(buttonTagsByName(html, "Cancel and refund in full")).toEqual([]);
    expect(buttonTagsByName(html, "Re-release to other workers")).toEqual([]);
    expect(buttonTagsByName(html, "Remove")).toEqual([]);
    // 工人卡片整体不渲染：标题、收藏 / 拉黑表单、头像都没有。
    expect(html).not.toContain("This worker");
    expect(html.match(/name="intent" value="markWorker"/g)).toBeNull();
    expect(html.match(/name="intent" value="unmarkWorker"/g)).toBeNull();
    expect(imgSrcsByName(html, "Worker profile photo")).toEqual([]);
    // 聊天入口：「View chat history」指向 A1，原「Chat」文案不出现。
    expect(linkHrefsByName(html, "View chat history")).toEqual([
      "/assignments/a-1/chat",
    ]);
    expect(linkHrefsByName(html, "Chat")).toEqual([]);
  });

  it("zh-CN：精简说明卡只有标题和「判定时间」，工人卡片不渲染，聊天入口是「查看聊天记录」", () => {
    const html = renderDetail(REOPENED, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(dlRows(card)).toEqual([["判定时间", "12 Jan 2027, 9:30 am"]]);
    expect(textsOf(card, "p")).toEqual([]);
    expect(buttonTagsByName(html, "取消并全额退款")).toEqual([]);
    expect(buttonTagsByName(html, "重新放出")).toEqual([]);
    expect(html).not.toContain("这位工人");
    expect(html.match(/name="intent" value="markWorker"/g)).toBeNull();
    expect(linkHrefsByName(html, "查看聊天记录")).toEqual([
      "/assignments/a-1/chat",
    ]);
    expect(linkHrefsByName(html, "聊天")).toEqual([]);
  });

  it("en：再次 Grab（A2）后工人卡片恢复（收藏 / 拉黑按钮 + markWorkerSeq=2），聊天入口恢复「Chat」指向 A2，精简说明卡消失", () => {
    const html = renderDetail(REGRABBED);

    // No-show 卡（含精简版）整体不渲染。
    expect(textsOf(html, "h2")).not.toContain("Worker marked as No-show");
    // 工人卡片恢复：两个标记按钮各带 intent 与 kind。
    expect(html).toContain("Favorite this worker");
    expect(html).toContain("Block this worker");
    expect(html.match(/name="intent" value="markWorker"/g)).toHaveLength(2);
    expect(html.match(/name="markWorkerSeq" value="2"/g)).toHaveLength(2);
    // 聊天入口恢复「Chat」，指向新 Assignment；「View chat history」不出现。
    expect(linkHrefsByName(html, "Chat")).toEqual(["/assignments/a-2/chat"]);
    expect(linkHrefsByName(html, "View chat history")).toEqual([]);
  });

  it("zh-CN：再次 Grab 后工人卡片恢复，聊天入口恢复「聊天」，精简说明卡消失", () => {
    const html = renderDetail(REGRABBED, "zh-CN");

    expect(textsOf(html, "h2")).not.toContain("工人已被判定 No-show（未到场）");
    expect(html).toContain("收藏这位工人");
    expect(html).toContain("拉黑这位工人");
    expect(html.match(/name="intent" value="markWorker"/g)).toHaveLength(2);
    expect(linkHrefsByName(html, "聊天")).toEqual(["/assignments/a-2/chat"]);
    expect(linkHrefsByName(html, "查看聊天记录")).toEqual([]);
  });
});

// #2734：No-show 误判申诉成立后，状态签与卡片标记换成「No-show 已撤销
//（申诉成立）」，卡片只剩标题、标记、裁定时间一行与时间线（No-show
// 节点 + 申诉成立节点）——没有时限、退款金额、按钮和已取消 / 已放出
// 的说明，也不出现普通 Dispute 的「等待运营裁决」；裁定维持时照旧。
// 时间线由共用 noShowTimelineItems 在 loader 拼好下发。
describe("/requester/jobs/:jobId 渲染：No-show 误判成立（#2734）", () => {
  /** 误判成立、Job 仍 grabbed：完整卡数据是 null，loader 下发撤销串。 */
  const OVERTURNED_GRABBED: DetailData = {
    ...DETAIL,
    status: "withdrawn" as BadgeStatus,
    canEdit: false,
    cancelNoShow: true,
    noShow: null,
    noShowOverturnedAtText: "13 Jan 2027, 11:00 am",
    noShowTimeline: [
      { label: "No-show", state: "failed", time: "12 Jan 2027, 9:30 am" },
      { label: "Appeal upheld", state: "done", time: "13 Jan 2027, 11:00 am" },
    ],
  };

  /** No-show 卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function noShowCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      headingTagsByName(card, 2, title).length === 1,
    );
    expect(cards, "No-show 卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** 卡片里 <dl> 的 <dt>/<dd> 行：标签与值成对返回（#1101：按元素断言）。 */
  function dlRows(card: string): string[][] {
    return [
      ...card.matchAll(
        /<dt[^>]*>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g,
      ),
    ].map((match) => [
      match[1]!.replace(/<[^>]+>/g, "").trim(),
      match[2]!.replace(/<[^>]+>/g, "").trim(),
    ]);
  }

  it("en（Job 仍 grabbed）：状态签与卡片标记都是「No-show overturned (appeal upheld)」，卡片只有裁定时间一行与两个时间线节点", () => {
    const html = renderDetail(OVERTURNED_GRABBED);

    // 页面主体先存在，再断言状态签（#1101）。
    expect(html).toContain("Garden tidy-up");
    const pageBadges = badges(html);
    expect(pageBadges).toHaveLength(1);
    expect(badgeText(pageBadges[0]!)).toBe(
      "No-show overturned (appeal upheld)",
    );
    // 图标换成 CheckCircle（#2770）：色调与 withdrawn 同为 neutral
    // （bg-muted），只有图标能证明改动——徽章里要有勾的 path 与
    // CheckCircle 独有的圆，且没有 XCircle 的叉。
    expect(pageBadges[0]!).toContain('d="m9 12 2 2 4-4"');
    expect(pageBadges[0]!).toContain('cx="12" cy="12" r="10"');
    expect(pageBadges[0]!).not.toContain('d="m15 9-6 6M9 9l6 6"');

    // 卡片恰好一张：标题换成「已撤销」口气（#2770），标记、裁定时间
    // 一行、时间线两个节点都按元素断言。
    const card = noShowCard(html, "No-show overturned");
    expect(textsOf(card, "p")).toContain("No-show overturned (appeal upheld)");
    expect(dlRows(card)).toEqual([
      ["Overturned at", "13 Jan 2027, 11:00 am"],
    ]);
    expect(textsOf(card, "p")).toContain("Appeal upheld");
    expect(textsOf(card, "p")).toContain("13 Jan 2027, 11:00 am");
    expect(textsOf(card, "p")).toContain("12 Jan 2027, 9:30 am");

    // 时限、退款金额、按钮与已取消说明都不出现（否定断言在卡片存在
    // 且唯一之后）。
    expect(dlRows(card)).not.toContainEqual(
      expect.arrayContaining(["Auto-cancel deadline"]),
    );
    expect(buttonTagsByName(html, "Cancel and refund in full")).toEqual([]);
    expect(buttonTagsByName(html, "Re-release to other workers")).toEqual([]);
    expect(textsOf(card, "p")).not.toContain(
      "If you cancel, the full job price and Service Fee are refunded.",
    );
    expect(textsOf(card, "p")).not.toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );
    // 不出现普通 Dispute 的「等待运营裁决」（dispute 为 null 不渲染卡）。
    expect(textsOf(html, "p")).not.toContain(
      "Waiting for the Operator's decision",
    );
  });

  it("zh-CN（Job 仍 grabbed）：状态签与卡片标记都是「No-show 已撤销（申诉成立）」，时间线节点是「No-show」「申诉成立」", () => {
    // loader 按阅读者语言拼节点标签：zh 阅读者看到「申诉成立」。
    const zhOverturned: DetailData = {
      ...OVERTURNED_GRABBED,
      noShowTimeline: [
        { label: "No-show", state: "failed", time: "12 Jan 2027, 9:30 am" },
        { label: "申诉成立", state: "done", time: "13 Jan 2027, 11:00 am" },
      ],
    };
    const html = renderDetail(zhOverturned, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    const pageBadges = badges(html);
    expect(pageBadges).toHaveLength(1);
    expect(badgeText(pageBadges[0]!)).toBe("No-show 已撤销（申诉成立）");
    // 图标同 en：CheckCircle 的勾，不是 XCircle 的叉（#2770）。
    expect(pageBadges[0]!).toContain('d="m9 12 2 2 4-4"');
    expect(pageBadges[0]!).toContain('cx="12" cy="12" r="10"');
    expect(pageBadges[0]!).not.toContain('d="m15 9-6 6M9 9l6 6"');

    const card = noShowCard(html, "No-show 判定已撤销");
    expect(textsOf(card, "p")).toContain("No-show 已撤销（申诉成立）");
    expect(dlRows(card)).toEqual([["撤销时间", "13 Jan 2027, 11:00 am"]]);
    expect(textsOf(card, "p")).toContain("申诉成立");
    expect(textsOf(card, "p")).toContain("13 Jan 2027, 11:00 am");

    expect(buttonTagsByName(html, "取消并全额退款")).toEqual([]);
    expect(buttonTagsByName(html, "重新放出")).toEqual([]);
    expect(textsOf(html, "p")).not.toContain("等待运营裁决");
  });

  it("误判成立、Job 已取消：状态签照旧显示「已取消 / Cancelled」，卡片仍是撤销卡", () => {
    const cancelled: DetailData = {
      ...OVERTURNED_GRABBED,
      status: "cancelled" as BadgeStatus,
      cancelNoShow: false,
    };

    const en = renderDetail(cancelled);
    expect(en).toContain("Garden tidy-up");
    // 状态签按 Job 状态显示（#2734 的 sandcastle:decided 选 A）。
    const enBadges = badges(en);
    expect(enBadges).toHaveLength(1);
    expect(badgeText(enBadges[0]!)).toBe("Cancelled");
    // 状态签图标照旧是 XCircle 的叉，不是 CheckCircle（#2770 只改
    // grabbed 的分支）。
    expect(enBadges[0]!).toContain('d="m15 9-6 6M9 9l6 6"');
    expect(enBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    // 撤销卡照常：标题照旧（#2770 的新标题不出现），标记、裁定时间与
    // 时间线都在。
    const enCard = noShowCard(en, "Worker marked as No-show");
    expect(headingTagsByName(en, 2, "No-show overturned")).toHaveLength(0);
    expect(textsOf(enCard, "p")).toContain("No-show overturned (appeal upheld)");
    expect(dlRows(enCard)).toEqual([
      ["Overturned at", "13 Jan 2027, 11:00 am"],
    ]);
    // 已取消说明不出现（撤销卡没有这句）。
    expect(textsOf(enCard, "p")).not.toContain(
      "This job has been cancelled. The job price and Service Fee will be refunded in full.",
    );

    const zh = renderDetail(cancelled, "zh-CN");
    const zhBadges = badges(zh);
    expect(zhBadges).toHaveLength(1);
    expect(badgeText(zhBadges[0]!)).toBe("已取消");
    expect(zhBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    const zhCard = noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(headingTagsByName(zh, 2, "No-show 判定已撤销")).toHaveLength(0);
    expect(textsOf(zhCard, "p")).toContain("No-show 已撤销（申诉成立）");
  });

  it("误判成立、重新放出成 open：标题与状态签照旧，撤销卡仍在", () => {
    const reopened: DetailData = {
      ...OVERTURNED_GRABBED,
      status: "open" as BadgeStatus,
      cancelNoShow: false,
    };

    const en = renderDetail(reopened);
    expect(en).toContain("Garden tidy-up");
    const enBadges = badges(en);
    expect(enBadges).toHaveLength(1);
    expect(badgeText(enBadges[0]!)).toBe("Waiting for a worker");
    expect(enBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    const enCard = noShowCard(en, "Worker marked as No-show");
    expect(headingTagsByName(en, 2, "No-show overturned")).toHaveLength(0);
    expect(textsOf(enCard, "p")).toContain("No-show overturned (appeal upheld)");

    const zh = renderDetail(reopened, "zh-CN");
    const zhBadges = badges(zh);
    expect(zhBadges).toHaveLength(1);
    expect(badgeText(zhBadges[0]!)).toBe("等待接单");
    expect(zhBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    const zhCard = noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(headingTagsByName(zh, 2, "No-show 判定已撤销")).toHaveLength(0);
    expect(textsOf(zhCard, "p")).toContain("No-show 已撤销（申诉成立）");
  });

  it("裁定维持：状态签仍是 No-show（en「No-show」/ zh「No-show（未到场）」），卡片没有申诉成立节点，也没有「等待运营裁决」", () => {
    const upheld: DetailData = {
      ...DETAIL,
      status: "withdrawn" as BadgeStatus,
      canEdit: false,
      cancelNoShow: true,
      noShow: {
        noShowAtText: "12 Jan 2027, 9:30 am",
        autoCancelAtText: "12 Jan 2027, 10:00 am",
        refundCents: 12000,
        serviceFeeCents: 630,
        paymentFeeCents: 370,
      },
    };

    const en = renderDetail(upheld);
    expect(en).toContain("Garden tidy-up");
    const enBadges = badges(en);
    expect(enBadges).toHaveLength(1);
    expect(badgeText(enBadges[0]!)).toBe("No-show");
    // 图标照旧是 XCircle 的叉（#2770 只改误判成立的分支）。
    expect(enBadges[0]!).toContain('d="m15 9-6 6M9 9l6 6"');
    expect(enBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    // 完整卡照旧（否定断言之前先断言卡片存在且唯一，#1101）。
    const enCard = noShowCard(en, "Worker marked as No-show");
    expect(headingTagsByName(en, 2, "No-show overturned")).toHaveLength(0);
    expect(dlRows(enCard)).toEqual([
      ["Marked at", "12 Jan 2027, 9:30 am"],
      ["Auto-cancel deadline", "12 Jan 2027, 10:00 am"],
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
      ["Payment Fee", "NZ$3.70"],
      ["Refund total", "NZ$130.00"],
    ]);
    expect(textsOf(enCard, "p")).not.toContain("Appeal upheld");
    expect(textsOf(en, "p")).not.toContain(
      "Waiting for the Operator's decision",
    );

    const zh = renderDetail(upheld, "zh-CN");
    const zhBadges = badges(zh);
    expect(zhBadges).toHaveLength(1);
    expect(badgeText(zhBadges[0]!)).toBe("No-show（未到场）");
    expect(zhBadges[0]!).not.toContain('d="m9 12 2 2 4-4"');
    const zhCard = noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(headingTagsByName(zh, 2, "No-show 判定已撤销")).toHaveLength(0);
    expect(textsOf(zhCard, "p")).not.toContain("申诉成立");
    expect(textsOf(zh, "p")).not.toContain("等待运营裁决");
  });
});

// #2706：No-show 卡片的延长重新放出——门槛不满足但延长到 X（now +
// 宽限 + 60 分钟）就满足时给提示与结束时间输入框；延长到上限也不够
// 时只给「最多只能延长到 Y」提示；门槛满足时只有 #2660 的按钮、不给
// 输入框（#2706 的 sandcastle:decided 选 A）。
describe("/requester/jobs/:jobId 渲染：延长重新放出的提示与输入框（#2706）", () => {
  const NO_SHOW_GRABBED = {
    ...DETAIL,
    status: "withdrawn" as BadgeStatus,
    canEdit: false,
    cancelNoShow: true,
    noShow: {
      noShowAtText: "11 Jan 2027, 8:30 am",
      autoCancelAtText: "11 Jan 2027, 10:30 am",
      refundCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 370,
    },
  };

  /** No-show 卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function noShowCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      headingTagsByName(card, 2, title).length === 1,
    );
    expect(cards, "No-show 卡没渲染").toHaveLength(1);
    return cards[0]!;
  }

  /** 可以延长：提示文字与输入框（时间串由 loader 服务端拼好）。 */
  const NO_SHOW_EXTEND = {
    ...NO_SHOW_GRABBED,
    canReopen: false,
    reopen: {
      kind: "extend" as const,
      hint: "Extend the Time Window to after 12 Jan 2027, 11:01 am to re-release this job",
      inputMin: "2027-01-12T11:01",
      inputMax: "2027-01-12T23:00",
      inputValue: "2027-01-12T11:01",
    },
  };

  /** 延长到上限也不够：只有提示、没有输入框。 */
  const NO_SHOW_IMPOSSIBLE = {
    ...NO_SHOW_GRABBED,
    canReopen: false,
    reopen: {
      kind: "impossible" as const,
      text: "The Time Window can only be extended to 12 Jan 2027, 11:00 pm — still not enough to re-release",
    },
  };

  it("en：kind extend 时卡片里有提示文字、name=newEnd 的 datetime-local 输入框（min / max / 默认值）与「Extend and re-release」按钮，没有「Re-release」按钮", () => {
    const html = renderDetail(NO_SHOW_EXTEND);

    // 卡片先存在且恰好一张，再按元素断言（#1101）。
    const card = noShowCard(html, "Worker marked as No-show");
    expect(card).toContain(
      "Extend the Time Window to after 12 Jan 2027, 11:01 am",
    );
    const input = inputTagsByName(html, "newEnd");
    expect(input, "结束时间输入框没渲染").toHaveLength(1);
    expect(input[0]).toContain('type="datetime-local"');
    expect(input[0]).toContain('min="2027-01-12T11:01"');
    expect(input[0]).toContain('max="2027-01-12T23:00"');
    expect(input[0]).toContain('value="2027-01-12T11:01"');
    expect(card).toContain("New Time Window end");
    expect(buttonTagsByName(html, "Extend and re-release")).toHaveLength(1);
    // 门槛不满足：#2660 的直接「重新放出」按钮不出现。
    expect(buttonTagsByName(html, "Re-release to other workers")).toEqual([]);
  });

  it("延长表单带 noValidate：max 只作选择器提示，填超上限时不被浏览器原生校验气泡拦下，请求照常发出、由服务端 400 在字段下显示「最晚只能延到 <时间>」（#2816 X11）", () => {
    const html = renderDetail(NO_SHOW_EXTEND);

    const forms = [...html.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)]
      .map((m) => m[0])
      .filter((form) => inputTagsByName(form, "newEnd").length === 1);
    expect(forms, "延长表单没渲染").toHaveLength(1);
    const formTag = forms[0]!.slice(0, forms[0]!.indexOf(">") + 1);
    expect(formTag).toMatch(/\snoValidate(=""|\s|>)/i);
  });

  it("zh-CN：kind extend 时卡片里有「延长到 … 之后即可重新放出」、「新的结束时间」输入框与「延长并重新放出」按钮，没有「重新放出」按钮", () => {
    const html = renderDetail(
      {
        ...NO_SHOW_EXTEND,
        reopen: {
          ...NO_SHOW_EXTEND.reopen,
          hint: "延长到 2027年1月12日 11:01 之后即可重新放出",
        },
      },
      "zh-CN",
    );

    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(card).toContain("延长到 2027年1月12日 11:01 之后即可重新放出");
    expect(inputTagsByName(html, "newEnd")).toHaveLength(1);
    expect(card).toContain("新的结束时间");
    expect(buttonTagsByName(html, "延长并重新放出")).toHaveLength(1);
    expect(buttonTagsByName(html, "重新放出")).toEqual([]);
  });

  it("en：kind impossible 时卡片里只有「最多只能延长到 …」提示，没有输入框与任何放出按钮", () => {
    const html = renderDetail(NO_SHOW_IMPOSSIBLE);

    const card = noShowCard(html, "Worker marked as No-show");
    expect(card).toContain(
      "can only be extended to 12 Jan 2027, 11:00 pm",
    );
    expect(inputTagsByName(html, "newEnd")).toEqual([]);
    expect(buttonTagsByName(html, "Extend and re-release")).toEqual([]);
    expect(buttonTagsByName(html, "Re-release to other workers")).toEqual([]);
    // 取消按钮还在（卡片的主操作不受影响）。
    expect(buttonTagsByName(html, "Cancel and refund in full")).toHaveLength(1);
  });

  it("zh-CN：kind impossible 时卡片里只有「最多只能延长到 …，仍不够重新放出」，没有输入框", () => {
    const html = renderDetail(
      {
        ...NO_SHOW_IMPOSSIBLE,
        reopen: {
          kind: "impossible" as const,
          text: "最多只能延长到 2027年1月12日 23:00，仍不够重新放出",
        },
      },
      "zh-CN",
    );

    const card = noShowCard(html, "工人已被判定 No-show（未到场）");
    expect(card).toContain("最多只能延长到 2027年1月12日 23:00，仍不够重新放出");
    expect(inputTagsByName(html, "newEnd")).toEqual([]);
    expect(buttonTagsByName(html, "延长并重新放出")).toEqual([]);
    expect(buttonTagsByName(html, "重新放出")).toEqual([]);
  });

  it("门槛已满足（canReopen true、reopen null）：卡片只有「重新放出」按钮，没有延长输入框与提示（中英文，#2706 decided 选 A）", () => {
    const en = renderDetail({ ...NO_SHOW_GRABBED, canReopen: true });
    noShowCard(en, "Worker marked as No-show");
    expect(inputTagsByName(en, "newEnd")).toEqual([]);
    expect(buttonTagsByName(en, "Extend and re-release")).toEqual([]);
    expect(buttonTagsByName(en, "Re-release to other workers")).toHaveLength(1);

    const zh = renderDetail({ ...NO_SHOW_GRABBED, canReopen: true }, "zh-CN");
    noShowCard(zh, "工人已被判定 No-show（未到场）");
    expect(inputTagsByName(zh, "newEnd")).toEqual([]);
    expect(buttonTagsByName(zh, "延长并重新放出")).toEqual([]);
    expect(buttonTagsByName(zh, "重新放出")).toHaveLength(1);
  });

  it("newEnd 非法的 400（error=reopenEnd）：输入框就近显示「结束时间无效」（中英文）", () => {
    const en = renderDetail(NO_SHOW_EXTEND, "en", { error: "reopenEnd" });
    const enCard = noShowCard(en, "Worker marked as No-show");
    expect(enCard).toContain("The end time is invalid");
    // 输入框还在：改了时间可以再提交。
    expect(inputTagsByName(en, "newEnd")).toHaveLength(1);

    const zh = renderDetail(
      { ...NO_SHOW_EXTEND, reopen: { ...NO_SHOW_EXTEND.reopen, hint: "延长到 … 之后即可重新放出" } },
      "zh-CN",
      { error: "reopenEnd" },
    );
    expect(noShowCard(zh, "工人已被判定 No-show（未到场）")).toContain(
      "结束时间无效",
    );
    expect(inputTagsByName(zh, "newEnd")).toHaveLength(1);
  });

  it("newEnd 超上限的 400（error=reopenEndTooLate）：输入框就近显示「最晚只能延到 <时间>」（中英文，#2816 X11），仍是「结束时间无效」之外的独立文案", () => {
    const en = renderDetail(NO_SHOW_EXTEND, "en", {
      error: "reopenEndTooLate",
      maxEndText: "12 Jan 2027, 11:00 pm",
    });
    const enCard = noShowCard(en, "Worker marked as No-show");
    expect(enCard).toContain(
      "The latest end time allowed is 12 Jan 2027, 11:00 pm",
    );
    // 不落回「结束时间无效」：超上限是单独的文案。
    expect(enCard).not.toContain("The end time is invalid");
    // 输入框还在：改到上限内可以再提交。
    expect(inputTagsByName(en, "newEnd")).toHaveLength(1);

    const zh = renderDetail(
      { ...NO_SHOW_EXTEND, reopen: { ...NO_SHOW_EXTEND.reopen, hint: "延长到 … 之后即可重新放出" } },
      "zh-CN",
      { error: "reopenEndTooLate", maxEndText: "2027年1月12日 23:00" },
    );
    expect(noShowCard(zh, "工人已被判定 No-show（未到场）")).toContain(
      "最晚只能延到 2027年1月12日 23:00",
    );
    expect(inputTagsByName(zh, "newEnd")).toHaveLength(1);
  });
});

describe("/requester/jobs/:jobId 渲染：过期单的退款卡（#1574）", () => {
  // 没人抢、到点过期的单：loader 下发 refund（金额取自账本的退款分录，
  // #1574）。和 Grab 前取消一样（#783）不渲染带「合计应付」的价格卡：
  // 退款后 Service Fee 的账本净额是 0，「合计应付」对不上退款金额。
  const EXPIRED_REFUNDED = {
    ...DETAIL,
    status: "expired" as BadgeStatus,
    canEdit: false,
    canCancel: false,
    canRepublish: true,
    abandonedAfterStart: null,
    // 网关退款已派发（gateway_refunds 两条都有）：全部显示 Refunded（#1875）。
    refund: {
      jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
    },
  };

  /** 退款卡（标题 h2 是 title 的那张 Card）；先断言恰好一张再返回。 */
  function refundCard(html: string, title: string): string {
    const cards = cardContents(html).filter((card) =>
      textsOf(card, "h2").includes(title),
    );
    expect(cards).toHaveLength(1);
    return cards[0]!;
  }

  it("en：徽章 Expired，「Refunded」卡片里 Job 价格与 Service Fee 分两行（ADR 0004）", () => {
    const html = renderDetail(EXPIRED_REFUNDED);

    // 徽章文字（common.status.expired）按元素断言。
    const badges = html.match(
      /<span class="[^"]*whitespace-nowrap[^"]*">[\s\S]*?<\/span>/g,
    );
    expect(badges).toHaveLength(1);
    expect(badges![0]).toContain("Expired");
    // 标题按 <h2> 元素断言，全页恰好一处；卡片里恰好两行：标签 + 金额。
    expect(textsOf(html, "h2").filter((h) => h === "Refunded")).toHaveLength(1);
    expect(priceRows(refundCard(html, "Refunded"))).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    // 价格卡不渲染：金额只在退款卡里各出现一次，没有「Total due」，
    // 也没有价格卡里的旧净额 NZ$9.00。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
    expect(html).not.toContain("Total due");
    expect(html).not.toContain("NZ$9.00");
    // 没人抢的单没有「开工后放弃」的提示（Service Fee 退了），重新发布
    // 链接照常在。
    expect(textsOf(html, "a")).toContain("Re-publish this job");
    expect(textsOf(html, "p")).not.toContain("Service Fee is not refunded");
    // 全部已退时反过来：没有「Refund processing」区，也没有说明句（#1875）。
    expect(textsOf(html, "h2")).not.toContain("Refund processing");
    expect(html).not.toContain(
      "Your refund has been submitted and usually arrives",
    );
  });

  it("en：网关退款还没派发时显示「Refund processing」与说明句，不显示「Refunded」（#1875）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      // gateway_refunds 还没有这两条分录的记录：两行都是处理中。
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
      },
    });

    // 标题按 <h2> 元素断言：处理中恰好一处；「Refunded」区不渲染。
    expect(textsOf(html, "h2").filter((h) => h === "Refund processing")).toHaveLength(1);
    expect(textsOf(html, "h2")).not.toContain("Refunded");
    // 两行应退金额，标签与 Refunded 区同一套（ADR 0004）。
    expect(priceRows(refundCard(html, "Refund processing"))).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    // 说明句按 <p> 元素断言（内部字样不进页面）。
    expect(textsOf(html, "p")).toContain(
      "Your refund has been submitted and usually arrives within a few minutes to a few business days.",
    );
    expect(html).not.toContain("shortfall");
  });

  it("en：0 元 Service Fee（没有退款分录）不会在派发前撑出「Refunded」区（#1875 验收补）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 0 },
      },
    });

    expect(textsOf(html, "h2")).not.toContain("Refunded");
    // 处理中区只有 Job price，不出「处理中 NZ$0.00」。
    expect(priceRows(refundCard(html, "Refund processing"))).toEqual([
      ["Job price", "NZ$120.00"],
    ]);
  });

  it("en：Job price 已退、0 元 Service Fee 时「Refunded」区保留 NZ$0.00 一行，没有处理中区（#1875 验收补）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      refund: {
        jobPrice: { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 0 },
      },
    });

    expect(textsOf(html, "h2")).not.toContain("Refund processing");
    expect(priceRows(refundCard(html, "Refunded"))).toEqual([
      ["Job price", "NZ$120.00"],
      ["Service Fee", "NZ$0.00"],
    ]);
  });

  it("en：部分退款时两张卡都在，各区金额各取一格（#1875）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      // Job 价格退了 9000、差额 3000 处理中；Service Fee 还没退。
      refund: {
        jobPrice: { refundedCents: 9000, processingCents: 3000, notAutoRefundedCents: 0 },
        serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
      },
    });

    expect(textsOf(html, "h2").filter((h) => h === "Refunded")).toHaveLength(1);
    expect(textsOf(html, "h2").filter((h) => h === "Refund processing")).toHaveLength(1);
    expect(priceRows(refundCard(html, "Refunded"))).toEqual([
      ["Job price", "NZ$90.00"],
    ]);
    expect(priceRows(refundCard(html, "Refund processing"))).toEqual([
      ["Job price", "NZ$30.00"],
      ["Service Fee", "NZ$6.30"],
    ]);
    expect(textsOf(html, "p")).toContain(
      "Your refund has been submitted and usually arrives within a few minutes to a few business days.",
    );
  });

  // #2335：差额记录是终止状态——单独成卡，按「已退 X、差额 Y 不会自动
  // 退回」显示，整页不出现「Refund processing」。
  it("en：差额记录的行单独成「Refund shortfall」卡，已退与差额两个金额在一句话里，整页没有「Refund processing」（#2335）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      // Job 价格退了 9000、差额 3000（终态）；Service Fee 已全额退。
      refund: {
        jobPrice: { refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
      },
    });

    // 差额卡恰好一张，标题不与「Refunded」/「Refund processing」重名
    //（e2e 按 exact: true 区分三张卡）。
    expect(
      textsOf(html, "h2").filter((h) => h === "Refund shortfall"),
    ).toHaveLength(1);
    expect(textsOf(html, "h2")).not.toContain("Refund processing");
    // 行按元素断言：分录标签一行、终态一句话（含两个金额）一行。
    const card = refundCard(html, "Refund shortfall");
    expect(textsOf(card, "div")).toContain("Job price");
    expect(textsOf(card, "p")).toEqual([
      "Refunded NZ$90.00; NZ$30.00 will not be refunded automatically.",
    ]);
    // 「Refunded」卡照常只放已退满的 Service Fee 行，差额行不重复进
    // Refunded 区。
    expect(priceRows(refundCard(html, "Refunded"))).toEqual([
      ["Service Fee", "NZ$6.30"],
    ]);
    // 终态文案只说不会自动退回，不出现处理中的说法。
    expect(card).not.toContain("Refund processing");
    expect(card).not.toContain("processing");
    // 网关内部字样不进页面。
    expect(html).not.toContain("paymentIntentId");
  });

  it("zh-CN：差额记录的行单独成「退款差额」卡，中文终态一句话，整页没有「退款处理中」（#2335）", () => {
    const html = renderDetail(
      {
        ...EXPIRED_REFUNDED,
        refund: {
          jobPrice: { refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 },
          serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
        },
      },
      "zh-CN",
    );

    expect(textsOf(html, "h2").filter((h) => h === "退款差额")).toHaveLength(1);
    expect(textsOf(html, "h2")).not.toContain("退款处理中");
    const card = refundCard(html, "退款差额");
    expect(textsOf(card, "div")).toContain("工单价格");
    expect(textsOf(card, "p")).toEqual([
      "已退 NZ$90.00，差额 NZ$30.00 不会自动退回。",
    ]);
    expect(priceRows(refundCard(html, "已退款"))).toEqual([
      ["平台服务费", "NZ$6.30"],
    ]);
    expect(card).not.toContain("退款处理中");
    expect(html).not.toContain("处理中 NZ$");
  });

  // #2335 Watch out：只有差额记录、refundedAmount 为 0 的行（已退 0、
  // 处理中 0）只进差额卡，不能落进 Refunded 区。
  it("en：只有差额记录、已退为 0 的行只进「Refund shortfall」卡，不出「Refunded」卡（#2335）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 12000 },
        serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
      },
    });

    const card = refundCard(html, "Refund shortfall");
    expect(textsOf(card, "div")).toContain("Job price");
    expect(textsOf(card, "p")).toEqual([
      "Refunded NZ$0.00; NZ$120.00 will not be refunded automatically.",
    ]);
    expect(textsOf(html, "h2")).not.toContain("Refunded");
    expect(priceRows(refundCard(html, "Refund processing"))).toEqual([
      ["Service Fee", "NZ$6.30"],
    ]);
  });

  // 同上，但 Service Fee 已全额退、Refunded 卡会出现：已退为 0 的差额行
  // 不能混进 Refunded 卡成一行 NZ$0.00（上一条 Refunded 卡不出现，锁
  // 不住分组过滤，#2335 review）。
  it("en：只有差额记录、已退为 0 的行不进「Refunded」卡（Service Fee 已退满时）（#2335）", () => {
    const html = renderDetail({
      ...EXPIRED_REFUNDED,
      refund: {
        jobPrice: { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 12000 },
        serviceFee: { refundedCents: 630, processingCents: 0, notAutoRefundedCents: 0 },
      },
    });

    expect(textsOf(refundCard(html, "Refund shortfall"), "p")).toEqual([
      "Refunded NZ$0.00; NZ$120.00 will not be refunded automatically.",
    ]);
    expect(priceRows(refundCard(html, "Refunded"))).toEqual([
      ["Service Fee", "NZ$6.30"],
    ]);
    expect(textsOf(html, "h2")).not.toContain("Refund processing");
  });

  it("zh-CN：网关退款还没派发时显示「退款处理中」与说明句，不显示「已退款」（#1875）", () => {
    const html = renderDetail(
      {
        ...EXPIRED_REFUNDED,
        refund: {
          jobPrice: { refundedCents: 0, processingCents: 12000, notAutoRefundedCents: 0 },
          serviceFee: { refundedCents: 0, processingCents: 630, notAutoRefundedCents: 0 },
        },
      },
      "zh-CN",
    );

    expect(textsOf(html, "h2").filter((h) => h === "退款处理中")).toHaveLength(1);
    expect(textsOf(html, "h2")).not.toContain("已退款");
    expect(priceRows(refundCard(html, "退款处理中"))).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.30"],
    ]);
    expect(textsOf(html, "p")).toContain("退款已提交，通常几分钟到几个工作日到账。");
  });

  it("zh-CN：卡片标题是「已退款」，两行用中文标签，金额同上", () => {
    const html = renderDetail(EXPIRED_REFUNDED, "zh-CN");

    expect(textsOf(html, "h2").filter((h) => h === "已退款")).toHaveLength(1);
    expect(priceRows(refundCard(html, "已退款"))).toEqual([
      ["工单价格", "NZ$120.00"],
      ["平台服务费", "NZ$6.30"],
    ]);
    // 英文文案不出现（字典按语言取，不串）。
    expect(textsOf(html, "h2")).not.toContain("Refunded");
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
    expect(html).not.toContain("合计应付");
  });
});

/** 质保卡（#1542）：标题是质保标题的那张 Card；调用方先断言恰好一张
 *  （否定断言之前先确认目标存在且唯一，#1101）。 */
function warrantyCards(html: string, title: string): string[] {
  return cardContents(html).filter((card) =>
    textsOf(card, "h2").includes(title),
  );
}

/** 发起 Claim 的表单在页面上（唯一的 intent=raiseWarrantyClaim 隐藏域）。 */
function hasClaimForm(html: string): boolean {
  return html.includes('value="raiseWarrantyClaim"');
}

/** 质保卡里 Claim 列表的各项（#1543）：按页面上的出现顺序，每项是从
 *  <li> 到 </li> 的片段。卡里只有这一个列表（发起表单里没有 <li>），
 *  项内不再嵌套 <li>。 */
function claimItems(card: string): string[] {
  return [...card.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]!);
}

/** 一条 Claim 的状态名：状态标签 <span> 后面紧跟的那个 <span>（写法同
 *  priceRows），按元素取；结构对不上时返回空串，让调用方的比对变红。 */
function claimStatusOf(item: string): string {
  return (
    item.match(
      /<span class="text-muted-foreground">[^<]*<\/span><span class="font-medium text-foreground">([^<]*)<\/span>/,
    )?.[1] ?? ""
  );
}

/** 一条 Claim 的说明（说明块里的文字，原文加译文）：去掉标签、把撇号
 *  与 & 的转义还原成原文（同 alertTexts）；结构对不上时返回空串。
 *  已提交返修的那条在说明块后面带「确认返修完成」表单（#1583），只取到
 *  表单之前。 */
function claimDescriptionOf(item: string): string {
  const opening = '<div class="mt-1 text-sm text-foreground">';
  const start = item.indexOf(opening);
  if (start < 0) {
    return "";
  }
  const formStart = item.indexOf("<form", start);
  return item
    .slice(start + opening.length, formStart < 0 ? undefined : formStart)
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}

/** 片段里以某个前缀开头的 <p>（Claim 的「发起时间」行）：按元素取。 */
function paragraphsStartingWith(html: string, prefix: string): string[] {
  return textsOf(html, "p").filter((text) => text.startsWith(prefix));
}
/** 页面上每个确认返修完成表单的 HTML 片段（带 intent=
 *  confirmWarrantyRepair 隐藏域的 <form>，#1583；#1595 起还带 claimId），
 *  按出现顺序；没有时为空数组。 */
function confirmFormHtmls(html: string): string[] {
  return [...html.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)]
    .map((m) => m[0])
    .filter((form) => form.includes('value="confirmWarrantyRepair"'));
}

/** 确认返修完成的表单在页面上的个数（没有可确认的 Claim 时为 0；原
 *  Worker 返修已提交的至多一张，另派返修已提交的也可能同时有一张，
 *  #1595）。 */
function confirmForms(html: string): number {
  return confirmFormHtmls(html).length;
}

/** 一个表单片段里某个隐藏域的值，按出现顺序（没有时为空数组）。 */
function hiddenValues(form: string, name: string): string[] {
  return [
    ...form.matchAll(
      new RegExp(`<input[^>]*type="hidden"[^>]*name="${name}"[^>]*>`, "g"),
    ),
  ].map((m) => m[0].match(/value="([^"]*)"/)?.[1] ?? "");
}

/** 发起质保期 Dispute 的表单片段（带 intent=raiseWarrantyDispute 隐藏域
 *  的 <form>，#1978），按出现顺序；没有时为空数组。 */
function disputeFormHtmls(html: string): string[] {
  return [...html.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)]
    .map((m) => m[0])
    .filter((form) => form.includes('value="raiseWarrantyDispute"'));
}

/** 一条 Claim 停在 status（其余同 RAISED_CLAIM，#1583）：displayStatus 与
 *  canConfirm 按 loader 的算法给（#1595）——原 Worker 返修已提交的带确认
 *  按钮；另派的由调用方自己改写这两个字段。 */
function claimWithStatus(
  status: WarrantyClaimStatus,
  overrides: Partial<WarrantyView["claims"][number]> = {},
): WarrantyView["claims"][number] {
  return {
    ...RAISED_CLAIM.claims[0]!,
    status,
    displayStatus: status,
    canConfirm: status === "repairSubmitted",
    ...overrides,
  };
}

/** 一条 Claim 停在 status 的质保数据（其余同 RAISED_CLAIM，#1583）。 */
function warrantyWithClaimStatus(status: WarrantyClaimStatus): WarrantyView {
  return { ...RAISED_CLAIM, claims: [claimWithStatus(status)] };
}

/** 另派返修（#1595）：Claim 是 reassigned，repairSubmitted 为 true 表示
 *  最新返修单已提交（loader 下发 displayStatus =
 *  reassignedRepairSubmitted、canConfirm = true），否则只显示 reassigned、
 *  不带按钮。 */
function reassignedClaim(repairSubmitted: boolean): WarrantyView["claims"][number] {
  return claimWithStatus("reassigned", {
    displayStatus: repairSubmitted ? "reassignedRepairSubmitted" : "reassigned",
    canConfirm: repairSubmitted,
  });
}

const CONFIRM_REPAIR = "Confirm repair is done";
const CONFIRM_CONFLICT =
  "This Warranty Claim can't be confirmed right now. Refresh to see its latest status.";
// 发起质保期 Dispute（#1978）：可争议 Claim 的表单文案与 409 冲突提示。
const DISPUTE_STATEMENT_LABEL = "Describe what went wrong (required)";
const DISPUTE_PHOTO_LABEL = "Add photos (optional, up to 5)";
const DISPUTE_SUBMIT = "Raise a Dispute";
const DISPUTE_PENDING =
  "Dispute submitted, waiting for the Operator's decision";
const DISPUTE_CONFLICT =
  "This Warranty Claim can't be disputed right now. Refresh to see its latest status.";


const WARRANTY_ENDS_ON = "9 Feb 2027";
const WARRANTY_IN_PERIOD: WarrantyView = {
  endsOnText: WARRANTY_ENDS_ON,
  canRaise: true,
  guaranteeExhausted: false,
  claims: [],
};
const RAISED_AT = "10 Jan 2027, 8:00 am";
const CLAIM_TEXT = "Tap in the kitchen is still dripping";
const RAISED_CLAIM: WarrantyView = {
  endsOnText: WARRANTY_ENDS_ON,
  canRaise: false,
  guaranteeExhausted: false,
  claims: [
    {
      id: "claim-1",
      descriptionText: CLAIM_TEXT,
      raisedAtText: RAISED_AT,
      status: "open",
      displayStatus: "open",
      canConfirm: false,
      // open 不是可争议的状态（#1978），也没有 Dispute 记录。
      dispute: null,
      canRaiseDispute: false,
    },
  ],
};
// #1543：一张已结束（先发起）+ 一张未结束（后发起）。loader 已按发起
// 时间倒序下发（新的在上），组件照顺序渲染。
const CLOSED_RAISED_AT = "2 Jan 2027, 7:30 pm";
const CLOSED_CLAIM_TEXT = "The oven door wouldn't close";
const CLOSED_CLAIM: WarrantyView["claims"][number] = {
  id: "claim-older",
  descriptionText: CLOSED_CLAIM_TEXT,
  raisedAtText: CLOSED_RAISED_AT,
  status: "closed",
  displayStatus: "closed",
  canConfirm: false,
  // closed 同样不可争议、无记录（#1978）。
  dispute: null,
  canRaiseDispute: false,
};
const CLAIM_HISTORY: WarrantyView = {
  endsOnText: WARRANTY_ENDS_ON,
  canRaise: false,
  guaranteeExhausted: false,
  claims: [RAISED_CLAIM.claims[0]!, CLOSED_CLAIM],
};

describe("/requester/jobs/:jobId 渲染：质保卡（#1542，en）", () => {
  it("已验收、在质保期内、没有未结束的 Claim：恰好一张质保卡，显示到期日和发起表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: WARRANTY_IN_PERIOD,
    });

    expect(textsOf(html, "h2").filter((h) => h === "Warranty")).toHaveLength(1);
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toContain("Warranty ends on ");
    expect(textsOf(card, "span")).toContain(WARRANTY_ENDS_ON);
    // 发起表单：说明字段（单行、服务端上限 500）与提交按钮。
    expect(hasClaimForm(html)).toBe(true);
    expect(textsOf(card, "label")).toContain("What needs fixing");
    expect(card).toContain('name="description"');
    expect(card).toContain('maxLength="500"');
    expect(textsOf(card, "button")).toContain("Request a Warranty Claim");
    // 还没有 Claim：不显示状态和发起时间。
    expect(textsOf(card, "span")).not.toContain("Status");
  });

  it("有未结束的 Claim：显示状态「Waiting for Worker response」、发起时间和说明，发起表单消失", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: RAISED_CLAIM,
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(textsOf(card, "span")).toContain("Status");
    expect(textsOf(card, "span")).toContain("Waiting for Worker response");
    expect(textsOf(card, "p")).toContain(`Requested on ${RAISED_AT}`);
    expect(textsOf(card, "h3")).toContain("Your Warranty Claim");
    expect(card).toContain(CLAIM_TEXT);
    // 表单消失：页面唯一的 intent 隐藏域也不在了。
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(card, "button")).not.toContain("Request a Warranty Claim");
  });

  it("Claim 另外两种未结束状态的显示名", () => {
    const expected: Record<"accepted" | "repairSubmitted", string> = {
      accepted: "Worker accepted the repair",
      repairSubmitted: "Repair submitted, waiting for your review",
    };
    for (const [status, text] of Object.entries(expected)) {
      const html = renderDetail({
        ...DETAIL,
        warranty: {
          ...RAISED_CLAIM,
          claims: [
            { ...RAISED_CLAIM.claims[0]!, status: status as WarrantyClaimStatus, displayStatus: status as WarrantyClaimStatus },
          ],
        },
      });
      const cards = warrantyCards(html, "Warranty");
      expect(cards).toHaveLength(1);
      expect(textsOf(cards[0], "span")).toContain(text);
      expect(hasClaimForm(html)).toBe(false);
    }
  });

  it("有译文时 Claim 的说明显示译文", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        warranty: {
          ...RAISED_CLAIM,
          claims: [
            {
              ...RAISED_CLAIM.claims[0]!,
              translatedDescriptionText: "厨房水龙头还在滴水",
            },
          ],
        },
      },
      "zh-CN",
    );
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("厨房水龙头还在滴水");
  });

  it("#1543 一张已结束、一张未结束：恰好一张质保卡，两条按发起时间倒序（新的在上），各显示自己的状态、发起时间、说明，没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: CLAIM_HISTORY,
    });

    expect(textsOf(html, "h2").filter((h) => h === "Warranty")).toHaveLength(1);
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(2);
    // 新的在上：未结束的那张（后发起）第一，已结束的那张第二；每条
    // 带自己的状态名、发起时间和说明。
    expect(items.map(claimStatusOf)).toEqual([
      "Waiting for Worker response",
      "Warranty Claim closed",
    ]);
    expect(paragraphsStartingWith(card, "Requested on ")).toEqual([
      `Requested on ${RAISED_AT}`,
      `Requested on ${CLOSED_RAISED_AT}`,
    ]);
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT, CLOSED_CLAIM_TEXT]);
    expect(textsOf(card, "h3")).toEqual([
      "Your Warranty Claim",
      "Your Warranty Claim",
    ]);
    // 有未结束的 Claim：到期日还在，但没有发起表单，也没有「已结束」提示。
    expect(textsOf(card, "span")).toContain(WARRANTY_ENDS_ON);
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(card, "button")).not.toContain("Request a Warranty Claim");
    expect(textsOf(card, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  it("#1543 已结束的六种状态在列表里各显示对应状态名", () => {
    const expected: Record<string, string> = {
      closed: "Warranty Claim closed",
      refused: "Worker declined the repair",
      timedOut: "Warranty Claim timed out",
      // #3038：这是没对上 Guarantee 赔付分录时的兜底文案；对上分录的
      // 带金额变体在下面 #3038 的用例里。
      guaranteed: "Refunded under the Guarantee",
      recoveryEscalated: "Recovery of the refund escalated",
      reassigned: "Repair reassigned to another worker",
    };
    expect(Object.keys(expected)).toHaveLength(6);
    for (const [status, text] of Object.entries(expected)) {
      const html = renderDetail({
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            {
              ...CLOSED_CLAIM,
              status: status as WarrantyClaimStatus,
              displayStatus: status as WarrantyClaimStatus,
            },
          ],
        },
      });
      const cards = warrantyCards(html, "Warranty");
      expect(cards, status).toHaveLength(1);
      const items = claimItems(cards[0]!);
      expect(items, status).toHaveLength(1);
      expect(claimStatusOf(items[0]!), status).toBe(text);
    }
  });

  // #3038：guaranteed 且对上了 Guarantee 赔付分录的 Claim，状态行带
  // 金额、下一行显示退款状态（按元素断言，#1101）。
  it("#3038 guaranteed 带赔付分录（已退回）：状态行「Refunded NZ$100.00 under the Guarantee」，退款状态行恰好一个", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          {
            ...CLOSED_CLAIM,
            status: "guaranteed" as WarrantyClaimStatus,
            displayStatus: "guaranteed" as WarrantyClaimStatus,
            guaranteeRefund: { amountCents: 10000, status: "refunded" },
          },
        ],
      },
    });
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe(
      "Refunded NZ$100.00 under the Guarantee",
    );
    const spans = textsOf(items[0]!, "span");
    expect(
      spans.filter((s) => s === "Refunded to original payment method"),
    ).toHaveLength(1);
    // 兜底文案与处理中文案都不出现。
    expect(spans).not.toContain("Refund processing");
    expect(spans).not.toContain("Refunded under the Guarantee");
  });

  it("#3038 guaranteed 带赔付分录（处理中）：状态行「Guarantee refund of NZ$100.00 processing」不含 Refunded，退款状态行「Refund processing」恰好一个", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          {
            ...CLOSED_CLAIM,
            status: "guaranteed" as WarrantyClaimStatus,
            displayStatus: "guaranteed" as WarrantyClaimStatus,
            guaranteeRefund: { amountCents: 10000, status: "processing" },
          },
        ],
      },
    });
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    const spans = textsOf(items[0]!, "span");
    // REC-012：退款处理中标题不写 Refunded。标题元素存在且唯一，再做
    // 否定断言（#1101）。
    expect(
      spans.filter((s) => s === "Guarantee refund of NZ$100.00 processing"),
    ).toHaveLength(1);
    expect(spans.filter((s) => s.includes("Refunded"))).toHaveLength(0);
    expect(claimStatusOf(items[0]!)).toBe(
      "Guarantee refund of NZ$100.00 processing",
    );
    expect(spans.filter((s) => s === "Refund processing")).toHaveLength(1);
    expect(spans).not.toContain("Refunded to original payment method");
  });

  it("#3059 guaranteed 赔付已线下转账（offlineTransferred）：状态行「Refunded by bank transfer」，没有处理中", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          {
            ...CLOSED_CLAIM,
            status: "guaranteed" as WarrantyClaimStatus,
            displayStatus: "guaranteed" as WarrantyClaimStatus,
            guaranteeRefund: {
              amountCents: 10000,
              status: "offlineTransferred",
            },
          },
        ],
      },
    });
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    // 金额行照旧（拆退时成功部分 + 登记部分合计 = 分录金额，这里显示
    // 赔付金额）。
    expect(claimStatusOf(items[0]!)).toBe(
      "Refunded NZ$100.00 under the Guarantee",
    );
    // 状态行恰好一条（先立正断言，否定断言才不空过，#1101）。
    const spans = textsOf(items[0]!, "span");
    expect(spans.filter((s) => s === "Refunded by bank transfer")).toHaveLength(
      1,
    );
    expect(spans).not.toContain("Refund processing");
    expect(spans).not.toContain("Refunded to original payment method");
    expect(spans).not.toContain("Refunded under the Guarantee");
  });

  it("#3038 存量分录（status null）：状态行带金额，没有退款状态行", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          {
            ...CLOSED_CLAIM,
            status: "guaranteed" as WarrantyClaimStatus,
            displayStatus: "guaranteed" as WarrantyClaimStatus,
            guaranteeRefund: { amountCents: 7000, status: null },
          },
        ],
      },
    });
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    // 金额行存在且恰好一条（先立正断言，否定断言才不空过，#1101）。
    expect(claimStatusOf(items[0]!)).toBe("Refunded NZ$70.00 under the Guarantee");
    const spans = textsOf(items[0]!, "span");
    expect(
      spans.filter(
        (s) =>
          s === "Refunded to original payment method" ||
          s === "Refund processing",
      ),
    ).toHaveLength(0);
  });

  it("#1543 只有已结束的 Claim、仍在质保期内：这条 Claim 照常列出，发起表单还在", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: { ...WARRANTY_IN_PERIOD, claims: [CLOSED_CLAIM] },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("Warranty Claim closed");
    expect(paragraphsStartingWith(card, "Requested on ")).toEqual([
      `Requested on ${CLOSED_RAISED_AT}`,
    ]);
    expect(items.map(claimDescriptionOf)).toEqual([CLOSED_CLAIM_TEXT]);
    // 已结束的 Claim 不拦发起表单（表单只看有没有未结束的 Claim）。
    expect(hasClaimForm(html)).toBe(true);
    expect(textsOf(card, "label")).toContain("What needs fixing");
    expect(textsOf(card, "button")).toContain("Request a Warranty Claim");
    expect(textsOf(card, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  it("#1543 只有已结束的 Claim、质保期外：仍列出这条 Claim，提示「已结束」，没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        canRaise: false,
        claims: [CLOSED_CLAIM],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("Warranty Claim closed");
    expect(items.map(claimDescriptionOf)).toEqual([CLOSED_CLAIM_TEXT]);
    expect(textsOf(card, "span")).toContain(WARRANTY_ENDS_ON);
    expect(textsOf(card, "p")).toContain("The warranty period has ended.");
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(card, "button")).not.toContain("Request a Warranty Claim");
  });

  it("质保期外：仍显示质保卡和到期日，换成「已结束」提示，没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: { ...WARRANTY_IN_PERIOD, canRaise: false },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(textsOf(cards[0], "span")).toContain(WARRANTY_ENDS_ON);
    expect(textsOf(cards[0], "p")).toContain("The warranty period has ended.");
    expect(hasClaimForm(html)).toBe(false);
  });

  it("不是已验收的单（warranty 为 null）：没有质保卡", () => {
    const html = renderDetail(DETAIL);

    expect(textsOf(html, "h2")).not.toContain("Warranty");
    expect(hasClaimForm(html)).toBe(false);
  });

  it("说明字段的错误码换成文案显示在表单里", () => {
    const expected: Record<string, string> = {
      required: "Describe what needs fixing.",
      invalidCharacters:
        "The description can't contain control characters such as tabs or line breaks.",
      tooLong: "The description must be 500 characters or fewer.",
    };
    for (const [code, text] of Object.entries(expected)) {
      const html = renderDetail(
        { ...DETAIL, status: "accepted" as BadgeStatus, warranty: WARRANTY_IN_PERIOD },
        "en",
        { fieldErrors: { description: code } },
      );
      // 撇号在 HTML 里被转义，还原后比对（同 alertTexts）。
      expect(
        textsOf(html, "p").map((p) => p.replaceAll("&#x27;", "'")),
      ).toContain(text);
      // 出错时表单还在，可以改了重提。
      expect(hasClaimForm(html)).toBe(true);
    }
  });

  it("409 的四种冲突各有文案，表单按 loader 的数据走（这里已不给）", () => {
    const expected: Record<string, string> = {
      notAccepted:
        "This job can't have a Warranty Claim yet because it hasn't been accepted. Refresh to see the latest status.",
      periodEnded:
        "The warranty period for this job has ended, so a Warranty Claim can't be requested.",
      alreadyOpen: "This job already has a Warranty Claim. Refresh to see its status.",
      // #3647：与额度用尽的区块文案一致（页面已隐藏入口，伪造 POST 撞上时
      // 也要有同样的说明）。
      guaranteeExhausted:
        "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
    };
    for (const [reason, text] of Object.entries(expected)) {
      const html = renderDetail(
        { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
        "en",
        {
          conflict: true,
          intent: "raiseWarrantyClaim",
          reason: reason as
            | "notAccepted"
            | "periodEnded"
            | "alreadyOpen"
            | "guaranteeExhausted",
        },
      );
      expect(alertTexts(html)).toContain(text);
      expect(hasClaimForm(html)).toBe(false);
    }
  });

  // 确认返修完成（#1583，#1487 拆 2/2）：原 Worker 提交返修（repairSubmitted）
  // 后按钮出现在这张 Claim 里；Requester 确认后（closed）区块仍显示这张、
  // 不再给按钮，仍在期内的话发起表单和它同时出现。
  it("repairSubmitted：状态「Repair submitted, waiting for your review」，确认按钮恰好一个，没有发起表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: warrantyWithClaimStatus("repairSubmitted"),
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe(
      "Repair submitted, waiting for your review",
    );
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    expect(
      textsOf(card, "button").filter((text) => text === CONFIRM_REPAIR),
    ).toHaveLength(1);
    expect(confirmForms(html)).toBe(1);
    // 表单带 claimId 指明是哪一条（#1595），值是这条 Claim 的 id。
    const [form] = confirmFormHtmls(html);
    expect(hiddenValues(form!, "claimId")).toEqual(["claim-1"]);
    expect(hasClaimForm(html)).toBe(false);
  });

  // 返修凭证（#2804）：原 Worker 已提交返修的 Claim 在确认按钮上方显示
  // Worker 交的返修照片（缩略图链到原图，新标签页打开）与说明（有译文
  // 显示译文、原文收进「查看原文」，同 Claim 说明）。
  it("repairSubmitted 带返修凭证：确认按钮上方恰好 2 张照片（alt 相同）各链到 /photos/ 原图，说明出译文与原文", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          {
            ...claimWithStatus("repairSubmitted"),
            repairPhotos: [
              { src: "/photos/repair-1" },
              { src: "/photos/repair-2" },
            ],
            repairNote: {
              lang: "zh-CN",
              original: "已更换漏水接头",
              translated: "[en] Replaced the leaking connector",
            },
          },
        ],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const [item] = claimItems(card);
    // 照片按元素数：恰好 2 张、alt 相同（「Repair photo」），包在指向
    // 原图的 <a> 里（点开大图 = 新标签页打开 /photos/<ref>）。
    const photos =
      item!.match(
        /<a [^>]*href="(\/photos\/[^"]+)"[^>]*><img [^>]*alt="Repair photo"/g,
      ) ?? [];
    expect(photos).toHaveLength(2);
    expect(photos.every((photo) => photo.includes('target="_blank"'))).toBe(
      true,
    );
    // 返修块在确认按钮之前（确认按钮上方）。
    expect(item!.indexOf('href="/photos/repair-1"')).toBeLessThan(
      item!.indexOf("<form"),
    );
    expect(textsOf(item!, "button")).toEqual([CONFIRM_REPAIR]);
    // 说明：有译文显示译文，原文收进「查看原文」的 details。
    expect(textsOf(card, "p")).toContain("[en] Replaced the leaking connector");
    expect(textsOf(card, "p")).toContain("已更换漏水接头");
  });

  // 没有返修凭证的 Claim（open / 另派返修已提交的 reassigned）：不出现
  // 返修照片块；能确认的照旧带确认按钮（#1595）。
  it("没有 repairPhotos：确认按钮恰好一个，没有返修照片块", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: warrantyWithClaimStatus("repairSubmitted"),
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    // 先断言确认按钮恰好 1 个（目标存在且唯一），再否定断言返修块不在。
    expect(textsOf(cards[0]!, "button")).toEqual([CONFIRM_REPAIR]);
    expect(html).not.toContain("Repair evidence");
    expect(html).not.toContain("alt=\"Repair photo\"");
  });

  // 另派返修已提交（#1595，#1488 拆 3/3）：Claim 是 reassigned、最新返修单
  // 已提交时，loader 下发 displayStatus = reassignedRepairSubmitted、
  // canConfirm = true。reassigned 挡住再发起（#1699，组件口径同 Core 的
  // RAISE_BLOCKING_CLAIM_STATUSES）：即使 canRaise 是 true（WARRANTY_
  // IN_PERIOD，loader 侧的口径已被组件挡住），也不给发起表单、也不显示
  // 「已结束」提示。
  it("另派返修已提交（reassigned + 返修单 submitted，#1595）：状态「Reassigned repair submitted, waiting for your review」，确认按钮恰好一个、表单带这条的 claimId，没有发起表单也没有「已结束」提示（#1699）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: { ...WARRANTY_IN_PERIOD, claims: [reassignedClaim(true)] },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe(
      "Reassigned repair submitted, waiting for your review",
    );
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    // Claim 那条里的按钮只有确认：另派进行中，发起表单的提交按钮不在。
    expect(textsOf(items[0]!, "button")).toEqual([CONFIRM_REPAIR]);
    expect(textsOf(card, "button")).toEqual([CONFIRM_REPAIR]);
    const forms = confirmFormHtmls(html);
    expect(forms).toHaveLength(1);
    expect(hiddenValues(forms[0]!, "claimId")).toEqual(["claim-1"]);
    expect(hasClaimForm(html)).toBe(false);
    // 卡里仍有 Claim 的发起时间行，「已结束」提示不在其中（canRaise 是
    // true，reassigned 只挡表单、不算结束）。
    expect(paragraphsStartingWith(card, "Requested on ")).toHaveLength(1);
    expect(textsOf(card, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  // 真实 loader 在 reassigned 时下发 canRaise = false（#1699）。「已结束」
  // 提示只在 !canRaise 时才可能出现，这条用例锁住组件在这个组合下也靠
  // hasBlockingClaim 挡住提示：去掉提示分支的 !hasBlockingClaim 会变红。
  it("reassigned 且 loader 下发 canRaise false（真实组合，#1699）：没有发起表单，也没有「已结束」提示", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        canRaise: false,
        claims: [reassignedClaim(false)],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(claimItems(cards[0]!)).toHaveLength(1);
    expect(hasClaimForm(html)).toBe(false);
    expect(paragraphsStartingWith(cards[0]!, "Requested on ")).toHaveLength(1);
    expect(textsOf(cards[0]!, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  // Guarantee 额度用尽（#3320）：仍在质保期内但额度已赔满，发起表单
  // 换成说明原因的文案（testid 只标这一种），「已结束」不出现。
  it("guaranteeExhausted true 且 canRaise false（#3320）：没有发起表单，出现额度用尽文案与 testid，不出「已结束」", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        canRaise: false,
        guaranteeExhausted: true,
        claims: [],
      },
    });

    // 卡唯一（否定断言的前提），表单不出现。
    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(hasClaimForm(html)).toBe(false);
    // 额度用尽的文案按 testid 定位、整句相等（#1101：按元素断言；撇号
    // 在 HTML 里被转义，还原后再比，写法同 alertTexts）。
    expect(
      (html.match(/data-testid="requester-warranty-guarantee-exhausted"/g) ?? [])
        .length,
    ).toBe(1);
    const notes = textsOf(cards[0]!, "p").map((text) =>
      text.replaceAll("&#x27;", "'"),
    );
    expect(notes).toContain(
      "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
    );
    expect(notes).not.toContain("The warranty period has ended.");
  });

  // 对照（#3320）：canRaise false 但额度没用完（质保期已过）仍是原文案，
  // testid 不出现——锁住 testid 只标额度用尽这一种。
  it("canRaise false 且 guaranteeExhausted false：仍是「已结束」文案，额度用尽 testid 不出现", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        canRaise: false,
        guaranteeExhausted: false,
        claims: [],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(cards[0]!, "p")).toContain(
      "The warranty period has ended.",
    );
    expect(
      html.match(/data-testid="requester-warranty-guarantee-exhausted"/g),
    ).toBeNull();
    expect(textsOf(cards[0]!, "p")).not.toContain(
      "Guarantee allowance is used up",
    );
  });

  it("reassigned 但返修单还没提交（canConfirm false，#1595）：状态是 reassigned 的状态名，Claim 那条没有按钮，发起表单和「已结束」提示都不出现（#1699）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: { ...WARRANTY_IN_PERIOD, claims: [reassignedClaim(false)] },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe(
      "Repair reassigned to another worker",
    );
    expect(textsOf(items[0]!, "button")).toEqual([]);
    expect(confirmForms(html)).toBe(0);
    // 另派进行中：发起表单和「已结束」提示都不出现（#1699）。
    expect(textsOf(cards[0]!, "button")).toEqual([]);
    expect(hasClaimForm(html)).toBe(false);
    expect(paragraphsStartingWith(cards[0]!, "Requested on ")).toHaveLength(1);
    expect(textsOf(cards[0]!, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  it("同一单一张原 Worker 返修已提交、一张另派返修已提交（#1595）：两个确认按钮各在自己的 Claim 里，claimId 分别是各自的 id", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...RAISED_CLAIM,
        claims: [
          reassignedClaim(true),
          claimWithStatus("repairSubmitted", { id: "claim-older" }),
        ],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(2);
    expect(items.map(claimStatusOf)).toEqual([
      "Reassigned repair submitted, waiting for your review",
      "Repair submitted, waiting for your review",
    ]);
    expect(items.map((item) => textsOf(item, "button"))).toEqual([
      [CONFIRM_REPAIR],
      [CONFIRM_REPAIR],
    ]);
    const forms = confirmFormHtmls(html);
    expect(forms).toHaveLength(2);
    expect(forms.map((form) => hiddenValues(form, "claimId"))).toEqual([
      ["claim-1"],
      ["claim-older"],
    ]);
    // 有未结束的 Claim（repairSubmitted）：不给发起表单。
    expect(hasClaimForm(html)).toBe(false);
  });

  it("open / accepted / closed：各自的状态名，都没有确认按钮", () => {
    const cases: ReadonlyArray<["open" | "accepted" | "closed", string]> = [
      ["open", "Waiting for Worker response"],
      ["accepted", "Worker accepted the repair"],
      ["closed", "Warranty Claim closed"],
    ];
    for (const [status, name] of cases) {
      const html = renderDetail({
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: warrantyWithClaimStatus(status),
      });

      const cards = warrantyCards(html, "Warranty");
      expect(cards).toHaveLength(1);
      const items = claimItems(cards[0]!);
      expect(items).toHaveLength(1);
      expect(claimStatusOf(items[0]!)).toBe(name);
      expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
      expect(textsOf(cards[0]!, "button")).not.toContain(CONFIRM_REPAIR);
      expect(confirmForms(html)).toBe(0);
    }
  });

  it("Requester 确认后（closed，仍在期内）：状态「Warranty Claim closed」，没有确认按钮，发起表单和它同时出现", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [claimWithStatus("closed")],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("Warranty Claim closed");
    // 这张 Claim 的发起时间和说明照旧显示。
    expect(paragraphsStartingWith(card, "Requested on ")).toEqual([
      `Requested on ${RAISED_AT}`,
    ]);
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    // 区块里唯一的按钮是发起表单的提交：确认按钮不在。
    expect(textsOf(card, "button")).toEqual(["Request a Warranty Claim"]);
    expect(confirmForms(html)).toBe(0);
    expect(hasClaimForm(html)).toBe(true);
    // 关闭的 Claim 不算未结束：期内仍给发起表单，不是「已结束」。
    expect(textsOf(card, "p")).not.toContain(
      "The warranty period has ended.",
    );
  });

  it("确认撞上状态变化（409）：页面只有确认专用的一条提示，不是通用的编辑冲突", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
      "en",
      { conflict: true, intent: "confirmWarrantyRepair" },
    );

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)).toContain(CONFIRM_CONFLICT);
    expect(alertTexts(html)).not.toContain(
      "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
    );
  });

  // 发起质保期 Dispute（#1978，#1335 拆 1/2）：表单按 loader 算好的
  // canRaiseDispute 出现在这条 Claim 里（refused / timedOut、期内、还没
  // 有 Dispute），带 claimId 指明是哪一条。
  it("refused 且 canRaiseDispute：这条 Claim 里出现发起 Dispute 表单（说明加照片），带这条的 claimId", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [claimWithStatus("refused", { canRaiseDispute: true })],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    // 先锁住 Claim 本身照常显示（被拒的状态名与说明），再断言表单。
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("Worker declined the repair");
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    const forms = disputeFormHtmls(html);
    expect(forms).toHaveLength(1);
    expect(hiddenValues(forms[0]!, "claimId")).toEqual(["claim-1"]);
    // label 断言放在表单片段作用域：卡里还有发起 Claim 表单的 label
    // （refused 已结束、不拦发起 Claim——canRaise 只看未结束的 Claim），
    // 两个表单在同一张卡里共存，Dispute 表单自己恰好两个 label。
    expect(textsOf(forms[0]!, "label")).toEqual([
      DISPUTE_STATEMENT_LABEL,
      DISPUTE_PHOTO_LABEL,
    ]);
    expect(textsOf(items[0]!, "button")).toEqual([DISPUTE_SUBMIT]);
    // 说明可以分行（textarea），照片多选、只收图片。
    expect(items[0]).toContain('name="statement"');
    expect(items[0]).toMatch(/<textarea[^>]*name="statement"/);
    expect(items[0]).toMatch(/type="file"[^>]*name="photos"|name="photos"[^>]*type="file"/);
    expect(items[0]).toContain("multiple");
    expect(items[0]).toContain('accept="image/*"');
    // 发起 Claim 表单照常在卡里（同上），确认按钮不出现（Claim 停在 refused）。
    expect(hasClaimForm(html)).toBe(true);
    expect(confirmForms(html)).toBe(0);
  });

  it("timedOut 且 canRaiseDispute：同样出现发起 Dispute 表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [claimWithStatus("timedOut", { canRaiseDispute: true })],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    expect(claimStatusOf(claimItems(cards[0]!)[0]!)).toBe(
      "Warranty Claim timed out",
    );
    expect(disputeFormHtmls(html)).toHaveLength(1);
    expect(textsOf(html, "button")).toContain(DISPUTE_SUBMIT);
  });

  it("不可争议的 Claim（canRaiseDispute false）：没有发起 Dispute 表单（已在历史里的 closed 与进行中的 open 都不出现）", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: CLAIM_HISTORY,
    });

    expect(claimItems(warrantyCards(html, "Warranty")[0]!)).toHaveLength(2);
    expect(disputeFormHtmls(html)).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain(DISPUTE_SUBMIT);
  });

  it("两张都可争议：两个发起 Dispute 表单各在自己的 Claim 里，claimId 分别是各自的 id", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          claimWithStatus("timedOut", { canRaiseDispute: true }),
          claimWithStatus("refused", {
            id: "claim-older",
            canRaiseDispute: true,
          }),
        ],
      },
    });

    const forms = disputeFormHtmls(html);
    expect(forms).toHaveLength(2);
    expect(forms.map((form) => hiddenValues(form, "claimId"))).toEqual([
      ["claim-1"],
      ["claim-older"],
    ]);
  });

  it("已提交 Dispute（dispute.pending）：这条 Claim 显示「等待裁决」，表单消失", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          claimWithStatus("refused", {
            dispute: { pending: true },
            canRaiseDispute: false,
          }),
        ],
      },
    });

    const cards = warrantyCards(html, "Warranty");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    // 先锁住 Claim 行仍唯一（有一条被拒的 Claim），再断言等待文案。
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("Worker declined the repair");
    // textsOf 不反转义：等待文案里的撇号 SSR 输出成 &#x27;（同
    // claimDescriptionOf 的还原写法）。
    expect(
      textsOf(items[0]!, "p").map((text) => text.replaceAll("&#x27;", "'")),
    ).toContain(DISPUTE_PENDING);
    // 有 Dispute 时 Claim 状态仍是 refused：不能再发起，表单消失。
    expect(disputeFormHtmls(html)).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain(DISPUTE_SUBMIT);
  });

  it("已裁决的 Dispute（pending false）：既不显示等待裁决，也没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted" as BadgeStatus,
      warranty: {
        ...WARRANTY_IN_PERIOD,
        claims: [
          claimWithStatus("refused", {
            dispute: { pending: false },
            canRaiseDispute: false,
          }),
        ],
      },
    });

    expect(textsOf(html, "p")).not.toContain(DISPUTE_PENDING);
    expect(disputeFormHtmls(html)).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain(DISPUTE_SUBMIT);
  });

  it("发起的 400（statement required）：说明字段下内联显示错误，说明框 aria-invalid、照片字段不带", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [claimWithStatus("refused", { canRaiseDispute: true })],
        },
      },
      "en",
      { fieldErrors: { disputeStatement: "required" } },
    );

    expect(html).toContain("Please describe what went wrong.");
    expect(disputeFormHtmls(html)).toHaveLength(1);
    // 只有说明框带 aria-invalid（照片字段没报错）。
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(html.match(/<textarea[^>]*name="statement"[^>]*>/)?.[0]).toContain(
      'aria-invalid="true"',
    );
  });

  // #3255：Requester Dispute 的照片魔数校验失败 → notImage（键由本票
  // 补上），文案与 Credential 的 photoNotImage 一致，不再是含糊的
  // 「照片读取失败」。
  it("发起的 400（photo notImage，en）：照片字段下显示 JPG/PNG/WebP/HEIC 文案（#3255）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [claimWithStatus("refused", { canRaiseDispute: true })],
        },
      },
      "en",
      { fieldErrors: { disputePhoto: "notImage" } },
    );

    const forms = disputeFormHtmls(html);
    expect(forms).toHaveLength(1);
    // 按元素断言（#1101）：错误文案是照片字段旁唯一的 <p>。
    expect(textsOf(forms[0]!, "p")).toContain(
      "The file must be a JPG, PNG, WebP or HEIC image.",
    );
    // 篡改码 invalid 的旧文案不出现。
    expect(textsOf(html, "p")).not.toContain(
      "The photos couldn't be read. Please choose image files again.",
    );
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it("发起的 400（photo notImage，zh-CN）：照片字段下显示中文新文案（#3255）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [claimWithStatus("refused", { canRaiseDispute: true })],
        },
      },
      "zh-CN",
      { fieldErrors: { disputePhoto: "notImage" } },
    );

    const forms = disputeFormHtmls(html);
    expect(forms).toHaveLength(1);
    expect(textsOf(forms[0]!, "p")).toContain(
      "文件必须是 JPG、PNG、WebP 或 HEIC 图片。",
    );
    expect(textsOf(html, "p")).not.toContain("照片读取失败，请重新选择图片文件。");
  });

  it("发起撞上状态变化（409）：页面只有 Dispute 专用的一条提示，不是确认或通用编辑冲突", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
      "en",
      { conflict: true, intent: "raiseWarrantyDispute" },
    );

    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)).toContain(DISPUTE_CONFLICT);
    expect(alertTexts(html)).not.toContain(CONFIRM_CONFLICT);
    expect(alertTexts(html)).not.toContain(
      "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
    );
  });
});

describe("/requester/jobs/:jobId 渲染：质保卡（#1542，zh-CN）", () => {
  it("在质保期内：标题「质保」恰好一个，显示到期日和中文的发起表单", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: WARRANTY_IN_PERIOD },
      "zh-CN",
    );

    expect(textsOf(html, "h2").filter((h) => h === "质保")).toHaveLength(1);
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toContain("质保到期日：");
    expect(textsOf(card, "span")).toContain(WARRANTY_ENDS_ON);
    expect(textsOf(card, "label")).toContain("需要返修的问题");
    expect(textsOf(card, "button")).toContain("发起返修申请");
    // 英文文案不出现（字典按语言取，不串）。
    expect(html).not.toContain("Request a Warranty Claim");
    expect(textsOf(html, "h2")).not.toContain("Warranty");
  });

  it("有未结束的 Claim：状态「等待工人回应」、发起时间和说明，发起表单消失", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(textsOf(card, "span")).toContain("状态");
    expect(textsOf(card, "span")).toContain("等待工人回应");
    expect(textsOf(card, "p")).toContain(`发起时间：${RAISED_AT}`);
    expect(textsOf(card, "h3")).toContain("你发起的返修申请");
    expect(card).toContain(CLAIM_TEXT);
    expect(hasClaimForm(html)).toBe(false);
    expect(html).not.toContain("Waiting for Worker response");
  });

  it("#1543 一张已结束、一张未结束：标题「质保」恰好一个，两条、新的在上、状态名各是中文，没有表单", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: CLAIM_HISTORY },
      "zh-CN",
    );

    expect(textsOf(html, "h2").filter((h) => h === "质保")).toHaveLength(1);
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(2);
    expect(items.map(claimStatusOf)).toEqual([
      "等待工人回应",
      "返修申请已关闭",
    ]);
    expect(paragraphsStartingWith(card, "发起时间：")).toEqual([
      `发起时间：${RAISED_AT}`,
      `发起时间：${CLOSED_RAISED_AT}`,
    ]);
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT, CLOSED_CLAIM_TEXT]);
    expect(textsOf(card, "h3")).toEqual([
      "你发起的返修申请",
      "你发起的返修申请",
    ]);
    expect(textsOf(card, "span")).toContain(WARRANTY_ENDS_ON);
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(card, "button")).not.toContain("发起返修申请");
    expect(textsOf(card, "p")).not.toContain("质保期已结束。");
    // 英文状态名不出现（字典按语言取，不串）。
    expect(html).not.toContain("Waiting for Worker response");
    expect(html).not.toContain("Warranty Claim closed");
  });

  it("#1543 只有已结束的 Claim、质保期外：仍列出这条 Claim（状态「返修申请已关闭」），提示「质保期已结束」，没有表单", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: { ...WARRANTY_IN_PERIOD, canRaise: false, claims: [CLOSED_CLAIM] },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("返修申请已关闭");
    expect(items.map(claimDescriptionOf)).toEqual([CLOSED_CLAIM_TEXT]);
    expect(textsOf(card, "p")).toContain("质保期已结束。");
    expect(hasClaimForm(html)).toBe(false);
    expect(textsOf(card, "button")).not.toContain("发起返修申请");
  });

  // #3038：guaranteed 且对上了 Guarantee 赔付分录的 Claim，中文的金额
  // 状态行与退款状态行（按元素断言，#1101）。
  it("#3038 guaranteed 带赔付分录（已退回）：「已由 Guarantee 赔付 NZ$100.00」，退款状态行「已退回原支付方式」恰好一个", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            {
              ...CLOSED_CLAIM,
              status: "guaranteed" as WarrantyClaimStatus,
              displayStatus: "guaranteed" as WarrantyClaimStatus,
              guaranteeRefund: { amountCents: 10000, status: "refunded" },
            },
          ],
        },
      },
      "zh-CN",
    );
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("已由 Guarantee 赔付 NZ$100.00");
    const spans = textsOf(items[0]!, "span");
    expect(spans.filter((s) => s === "已退回原支付方式")).toHaveLength(1);
    // 处理中文案与英文文案不出现（字典按语言取，不串）。
    expect(spans).not.toContain("退款处理中");
    expect(spans).not.toContain("Refund processing");
    expect(spans).not.toContain("已由 Guarantee 赔付");
  });

  it("#3038 guaranteed 带赔付分录（处理中）：状态行「Guarantee 赔付 NZ$100.00 退款处理中」不含已退款，退款状态行「退款处理中」恰好一个", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            {
              ...CLOSED_CLAIM,
              status: "guaranteed" as WarrantyClaimStatus,
              displayStatus: "guaranteed" as WarrantyClaimStatus,
              guaranteeRefund: { amountCents: 10000, status: "processing" },
            },
          ],
        },
      },
      "zh-CN",
    );
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    const spans = textsOf(items[0]!, "span");
    // REC-012：退款处理中标题不写已退款。标题元素存在且唯一，再做
    // 否定断言（#1101）。
    expect(
      spans.filter((s) => s === "Guarantee 赔付 NZ$100.00 退款处理中"),
    ).toHaveLength(1);
    expect(spans.filter((s) => s.includes("已退款"))).toHaveLength(0);
    expect(claimStatusOf(items[0]!)).toBe("Guarantee 赔付 NZ$100.00 退款处理中");
    expect(spans.filter((s) => s === "退款处理中")).toHaveLength(1);
    expect(spans).not.toContain("已退回原支付方式");
  });

  it("#3059 guaranteed 赔付已线下转账（offlineTransferred）：状态行「已通过线下转账退回」，没有处理中", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            {
              ...CLOSED_CLAIM,
              status: "guaranteed" as WarrantyClaimStatus,
              displayStatus: "guaranteed" as WarrantyClaimStatus,
              guaranteeRefund: {
                amountCents: 10000,
                status: "offlineTransferred",
              },
            },
          ],
        },
      },
      "zh-CN",
    );
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("已由 Guarantee 赔付 NZ$100.00");
    // 状态行恰好一条（先立正断言，否定断言才不空过，#1101）。
    const spans = textsOf(items[0]!, "span");
    expect(spans.filter((s) => s === "已通过线下转账退回")).toHaveLength(1);
    expect(spans).not.toContain("退款处理中");
    expect(spans).not.toContain("已退回原支付方式");
    expect(spans).not.toContain("已由 Guarantee 赔付");
  });

  it("#3038 存量分录（status null）：状态行带金额，没有退款状态行", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            {
              ...CLOSED_CLAIM,
              status: "guaranteed" as WarrantyClaimStatus,
              displayStatus: "guaranteed" as WarrantyClaimStatus,
              guaranteeRefund: { amountCents: 7000, status: null },
            },
          ],
        },
      },
      "zh-CN",
    );
    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    // 金额行存在且恰好一条（先立正断言，否定断言才不空过，#1101）。
    expect(claimStatusOf(items[0]!)).toBe("已由 Guarantee 赔付 NZ$70.00");
    const spans = textsOf(items[0]!, "span");
    expect(
      spans.filter(
        (s) => s === "已退回原支付方式" || s === "退款处理中",
      ),
    ).toHaveLength(0);
  });

  // 确认返修完成（#1583，#1487 拆 2/2）：中文的按钮、确认后的状态名和
  // 409 提示。
  it("repairSubmitted：状态「已提交返修，等待你确认」，确认按钮「确认返修完成」恰好一个，没有发起表单", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: warrantyWithClaimStatus("repairSubmitted"),
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("已提交返修，等待你确认");
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    expect(
      textsOf(card, "button").filter((text) => text === "确认返修完成"),
    ).toHaveLength(1);
    expect(confirmForms(html)).toBe(1);
    // 表单带 claimId 指明是哪一条（#1595），值是这条 Claim 的 id。
    expect(html).toMatch(/name="claimId" value="claim-1"/);
    expect(hasClaimForm(html)).toBe(false);
    // 英文按钮不出现（字典按语言取，不串）。
    expect(html).not.toContain(CONFIRM_REPAIR);
  });

  // 另派返修已提交（#1595）：中文状态名、确认按钮和 409 提示。reassigned
  // 挡住再发起（#1699）：没有发起表单、也没有「已结束」提示。
  it("另派返修已提交（reassigned + 返修单 submitted，#1595）：状态「另派返修已提交，等你确认」，确认按钮「确认返修完成」恰好一个、表单带 claimId，没有发起表单也没有「已结束」提示（#1699）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: { ...WARRANTY_IN_PERIOD, claims: [reassignedClaim(true)] },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("另派返修已提交，等你确认");
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    expect(textsOf(items[0]!, "button")).toEqual(["确认返修完成"]);
    expect(textsOf(card, "button")).toEqual(["确认返修完成"]);
    const forms = confirmFormHtmls(html);
    expect(forms).toHaveLength(1);
    expect(hiddenValues(forms[0]!, "claimId")).toEqual(["claim-1"]);
    expect(hasClaimForm(html)).toBe(false);
    // 卡里仍有 Claim 的发起时间行，「已结束」提示不在其中。
    expect(paragraphsStartingWith(card, "发起时间：")).toHaveLength(1);
    expect(textsOf(card, "p")).not.toContain("质保期已结束。");
    // 英文状态名不出现（字典按语言取）。
    expect(textsOf(card, "span")).not.toContain(
      "Reassigned repair submitted, waiting for your review",
    );
  });

  it("reassigned 但返修单还没提交（canConfirm false，#1595）：状态「已改派其他工人返修」，没有确认按钮和确认表单，发起表单和「已结束」提示也不出现（#1699）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: { ...WARRANTY_IN_PERIOD, claims: [reassignedClaim(false)] },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("已改派其他工人返修");
    expect(textsOf(items[0]!, "button")).toEqual([]);
    expect(confirmForms(html)).toBe(0);
    // 另派进行中：发起表单和「已结束」提示都不出现（#1699）。
    expect(textsOf(cards[0]!, "button")).toEqual([]);
    expect(hasClaimForm(html)).toBe(false);
    expect(paragraphsStartingWith(cards[0]!, "发起时间：")).toHaveLength(1);
    expect(textsOf(cards[0]!, "p")).not.toContain("质保期已结束。");
  });

  it("另派返修的确认撞上状态变化（返修单还没提交，409，#1595）：Claim 那条没有确认按钮，页面只有中文的确认专用提示", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: { ...WARRANTY_IN_PERIOD, claims: [reassignedClaim(false)] },
      },
      "zh-CN",
      { conflict: true, intent: "confirmWarrantyRepair" },
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    expect(confirmForms(html)).toBe(0);
    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)).toContain(
      "这张返修申请现在不能确认，刷新后查看最新状态。",
    );
  });

  it("Requester 确认后（closed，仍在期内）：状态「返修申请已关闭」，没有确认按钮，发起表单和它同时出现", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [claimWithStatus("closed")],
        },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("返修申请已关闭");
    expect(paragraphsStartingWith(card, "发起时间：")).toEqual([
      `发起时间：${RAISED_AT}`,
    ]);
    expect(items.map(claimDescriptionOf)).toEqual([CLAIM_TEXT]);
    expect(textsOf(card, "button")).toEqual(["发起返修申请"]);
    expect(confirmForms(html)).toBe(0);
    expect(hasClaimForm(html)).toBe(true);
    expect(textsOf(card, "p")).not.toContain("质保期已结束。");
    // 旧的译名「已结束」与英文状态名都不出现。
    expect(textsOf(card, "span")).not.toContain("返修申请已结束");
    expect(html).not.toContain("Warranty Claim closed");
  });

  it("确认撞上状态变化（409）：页面只有中文的确认专用提示，不是通用的编辑冲突", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
      "zh-CN",
      { conflict: true, intent: "confirmWarrantyRepair" },
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)).toContain(
      "这张返修申请现在不能确认，刷新后查看最新状态。",
    );
    expect(alertTexts(html)).not.toContain(
      "这一单的状态已变化，无法在这里改价或取消，刷新后查看最新状态。",
    );
    expect(alertTexts(html)).not.toContain(CONFIRM_CONFLICT);
  });

  it("质保期外：「质保期已结束」，没有表单", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: { ...WARRANTY_IN_PERIOD, canRaise: false },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    expect(textsOf(cards[0], "p")).toContain("质保期已结束。");
    expect(hasClaimForm(html)).toBe(false);
  });

  it("未验收的单（warranty 为 null）：没有质保卡、没有表单", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(textsOf(html, "h2")).not.toContain("质保");
    expect(hasClaimForm(html)).toBe(false);
  });

  // 发起质保期 Dispute（#1978）：中文的表单文案、等待文案与 409 提示。
  it("refused 且 canRaiseDispute：中文的发起 Dispute 表单（说明加照片）出现在这条 Claim 里，英文文案不出现", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [claimWithStatus("refused", { canRaiseDispute: true })],
        },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const [card] = cards;
    const items = claimItems(card);
    // 先锁住 Claim 行仍唯一（有一条被拒的 Claim），再断言表单。
    expect(items).toHaveLength(1);
    expect(claimStatusOf(items[0]!)).toBe("工人拒绝返修");
    const forms = disputeFormHtmls(html);
    expect(forms).toHaveLength(1);
    expect(hiddenValues(forms[0]!, "claimId")).toEqual(["claim-1"]);
    // label 断言放在表单片段作用域：卡里还有发起 Claim 表单的 label
    // （refused 已结束、不拦发起 Claim，两个表单同卡共存）。
    expect(textsOf(forms[0]!, "label")).toEqual([
      "写明分歧所在（必填）",
      "添加照片（可选，最多 5 张）",
    ]);
    expect(textsOf(items[0]!, "button")).toEqual(["发起 Dispute"]);
    // 英文文案不出现（字典按语言取，不串）。
    expect(html).not.toContain(DISPUTE_STATEMENT_LABEL);
    expect(html).not.toContain(DISPUTE_SUBMIT);
  });

  it("已提交 Dispute（dispute.pending）：显示「已提交 Dispute，等待运营裁决」，表单消失", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "accepted" as BadgeStatus,
        warranty: {
          ...WARRANTY_IN_PERIOD,
          claims: [
            claimWithStatus("refused", {
              dispute: { pending: true },
              canRaiseDispute: false,
            }),
          ],
        },
      },
      "zh-CN",
    );

    const cards = warrantyCards(html, "质保");
    expect(cards).toHaveLength(1);
    const items = claimItems(cards[0]!);
    expect(items).toHaveLength(1);
    expect(textsOf(items[0]!, "p")).toContain("已提交 Dispute，等待运营裁决");
    expect(disputeFormHtmls(html)).toHaveLength(0);
    expect(textsOf(html, "button")).not.toContain("发起 Dispute");
    // 英文等待文案不出现（字典按语言取，不串）。
    expect(html).not.toContain(DISPUTE_PENDING);
  });

  it("发起撞上状态变化（409）：页面只有中文的 Dispute 专用提示，不是确认或通用编辑冲突", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted" as BadgeStatus, warranty: RAISED_CLAIM },
      "zh-CN",
      { conflict: true, intent: "raiseWarrantyDispute" },
    );

    expect(alertTexts(html)).toHaveLength(1);
    expect(alertTexts(html)).toContain(
      "这张返修申请现在不能发起 Dispute，刷新后查看最新状态。",
    );
    expect(alertTexts(html)).not.toContain(
      "这张返修申请现在不能确认，刷新后查看最新状态。",
    );
    expect(alertTexts(html)).not.toContain(DISPUTE_CONFLICT);
  });
});

// 改价框的慢水合读回（#3878，同 #3507 的发单页）：详情页的改价框是受控
// input，水合完成前输入的新价会在水合提交时被改回原价，提交变成
// priceUnchanged 停在详情页。项目没有 jsdom（#52），这里测两层：读值纯
// 函数只在「首次水合 + 改价表单 + 框里有值」时返回 DOM 值；SSR 出来的
// 改价表单带 data-form="change-price"、price 仍是原价（读回的值不能当
// 初值，否则 hydration mismatch）。「水合后 state 等于水合前输入值」由
// e2e/requester-change-price-slow-hydration.spec.ts 断言。
describe("/requester/jobs/:jobId 改价框慢水合读回（#3878）", () => {
  const ORIGINAL_PRICE = "120.00";
  const CHANGE_PRICE_FORM = 'form[data-form="change-price"]';

  /**
   * 最小 fake document：dataset 给水合守卫；querySelector 只认改价表单的
   * 选择器——实现去掉 data-form 缩小范围（或改了标识）时这里不兜底，
   * 用例变红而不是碰巧在别的表单里找到 price。
   */
  function fakeDocument(
    hydrated: boolean,
    form: ParentNode | null,
  ): Document {
    return {
      documentElement: { dataset: hydrated ? { hydrated: "true" } : {} },
      querySelector: (selector: string) => {
        if (selector !== CHANGE_PRICE_FORM) {
          throw new Error(`读回改价框时查了别的表单：${selector}`);
        }
        return form;
      },
    } as unknown as Document;
  }

  /**
   * 最小 fake 改价表单：只认 name="price" 的控件，control 为 null 表示
   * 表单里没有这个控件。
   */
  function fakeChangePriceForm(
    control: { value: string } | null,
  ): ParentNode {
    return {
      querySelector: (selector: string) => {
        if (selector !== '[name="price"]') {
          throw new Error(`读回改价框时查了别的控件：${selector}`);
        }
        return control;
      },
    } as unknown as ParentNode;
  }

  /** 把 fake document 装成全局并返回（传给函数的 doc 与全局是同一个）。 */
  function installDocument(
    hydrated: boolean,
    form: ParentNode | null,
  ): Document {
    const doc = fakeDocument(hydrated, form);
    (globalThis as { document?: unknown }).document = doc;
    return doc;
  }

  const originalDocument = (globalThis as { document?: unknown }).document;
  // 环境原本没有 document（node）：用完删掉，别让后面的用例以为在水合前。
  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("读值纯函数：首次水合、改价框 DOM 里已有值时返回该值", () => {
    const doc = installDocument(
      false,
      fakeChangePriceForm({ value: "150" }),
    );

    expect(changePricePreHydrationValue(doc, ORIGINAL_PRICE)).toBe("150");
  });

  it("读值纯函数：服务端（没有 document）返回原价", () => {
    expect(changePricePreHydrationValue(undefined, ORIGINAL_PRICE)).toBe(
      ORIGINAL_PRICE,
    );
  });

  it("读值纯函数：html 已带水合标记（客户端导航进来的新页面）返回原价，不去旧 DOM 翻 price", () => {
    const doc = installDocument(
      true,
      fakeChangePriceForm({ value: "150" }),
    );

    expect(changePricePreHydrationValue(doc, ORIGINAL_PRICE)).toBe(
      ORIGINAL_PRICE,
    );
  });

  it("读值纯函数：找不到改价表单时返回原价", () => {
    const doc = installDocument(false, null);

    expect(changePricePreHydrationValue(doc, ORIGINAL_PRICE)).toBe(
      ORIGINAL_PRICE,
    );
  });

  it("读值纯函数：改价框值为空（用户清空了还没填）时返回原价", () => {
    const doc = installDocument(
      false,
      fakeChangePriceForm({ value: "" }),
    );

    expect(changePricePreHydrationValue(doc, ORIGINAL_PRICE)).toBe(
      ORIGINAL_PRICE,
    );
  });

  it("读值纯函数：改价表单里没有 name=price 的控件时返回原价", () => {
    const doc = installDocument(false, fakeChangePriceForm(null));

    expect(changePricePreHydrationValue(doc, ORIGINAL_PRICE)).toBe(
      ORIGINAL_PRICE,
    );
  });

  it("SSR：改价表单带 data-form=\"change-price\"，price 初值仍是原价", () => {
    const html = renderDetail(DETAIL);

    // 先定位「改价或取消」卡：卡里恰好一张表单，就是改价表单。
    const card = manageCardOf(html, "Change price or cancel");
    expect(card).toBeDefined();
    const forms = card!.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) ?? [];
    expect(forms).toHaveLength(1);
    // 本页专用标识（#3878）：惰性初始化时只在这张表单里找 price。
    expect(forms[0]!.match(/<form\b[^>]*>/)![0]).toContain(
      'data-form="change-price"',
    );
    // 表单里依次是 intent、expectedPrice 两个 hidden 与改价框；受控初值 =
    // loader 的当前价（不是水合前读回的值，避免 mismatch）。
    const inputs = forms[0]!.match(/<input\b[^>]*>/g) ?? [];
    expect(inputs.map((tag) => tag.match(/ name="([^"]*)"/)![1])).toEqual([
      "intent",
      "expectedPrice",
      "price",
    ]);
    expect(inputs[2]).toContain(`value="${ORIGINAL_PRICE}"`);
  });
});

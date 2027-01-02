// /operator/jobs/:jobId（#706，运营人工核对 2/3）：运营后台的只读 Job
// 详情页，供运营打电话人工核对（背景见 #612 的「用户决定（2026-12-12）」）。
// 显示需求描述原文、完整地址（送货类含送达地址）、时间窗、价格、下单人
// 电话（Organization 名下的 Job 显示下单 Member 的电话并标出 Organization
// 名称），以及当前 Worker 的电话、Tier、Assignment 状态；电话渲染成
// tel: 链接。Job 有被判 No-show 的接单时另有一块 No-show 区块（#2735）：
// 误判撤销标记与 noShowTimelineItems 编排的小时间线。名字一栏显示账号姓名，按全站统一口径取（displayName →
// 种子账号预置名 → 用户 id，#1536；非种子账号不再显示「Unknown user」；
// ADR 0013：姓名只对 Operator 和本人可见，所以真实姓名只在本 loader
// 下发）。只读页面，不加 action。
// 普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局 loader
// 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己挡。
// 下单 / 接单电话与姓名只在本 loader 下发（不进共享 loader 或命令），
// loadOperatorJobDetail 在 app/operator/job-detail.ts，路由文件不直接
// repo.getJob（#203 的 JOB_READ_EXEMPT 不用加）。
import { data, Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.jobs.$jobId";

import { requireOperator } from "../auth/session.server";
import {
  getServerDisputes,
  getServerWarrantyClaimStore,
} from "../core/marketplace.server";
import type { AssignmentStatus, Tier } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatDateTime, formatTimeWindow } from "../i18n/datetime";
import { formatExactDistance } from "../i18n/distance-format";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import {
  eventActorLabel,
  loadUserLookup,
  type UserLookup,
} from "../operator/event-actor";
import { loadOperatorJobDetail } from "../operator/job-detail";
import type {
  CancelMoney,
  OperatorActorEvent,
  OperatorJobEvent,
} from "../operator/job-event-timeline";
import type { LocationCheckView } from "../operator/dispute-evidence";
import { userDisplayName } from "../operator/user-names";
import { Card, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { noShowTimelineItems } from "../ui/no-show-timeline";
import { StatusBadge } from "../ui/status-badge";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { Timeline } from "../ui/timeline";

/** loader 下发给组件的当前 Worker：文案键（Tier）在服务端拼好。 */
type WorkerView = {
  name: string;
  phone: string;
  tierKey: `operator.tiers.tier.${Tier}`;
  assignmentStatus: AssignmentStatus;
  /** Dispute 已结案（#3128）；徽章口径见 disputeBadgeStatus。 */
  disputeResolved: boolean;
};

/**
 * 事件记录的一行（#2821）：事件名、时间、相关人、详情都在服务端按语言
 * 拼好——组件不做 Date 格式化、不查字典（免 SSR 水合不一致）。没有相关
 * 人（重新放出）或详情（普通 Grab 等）时为 null，组件渲染占位。
 */
type EventRow = {
  label: string;
  time: string;
  person: string | null;
  detail: string | null;
};

/**
 * 定位档的详情文字（#2821）：只显示取整后的距离、「未提供定位」或已
 * 清理的档位文案（#3325 第 7 项：有距离档显示档位、unavailable 显示
 * 「定位已按保留期清理」），坐标不进页面也不进 .data（ADR 0017）。
 * unknown（无可对比的点）没有可展示的距离，不渲染这一格（写法同
 * Dispute 证据页的核对结果行）。距离文字由 formatExactDistance 填
 *（#2847）；导出供单测。
 */
export function locationDetailText(
  lang: Lang,
  location: LocationCheckView | undefined,
): string | null {
  if (location === undefined) {
    return null;
  }
  switch (location.kind) {
    case "exact":
      // 精确距离与 Worker 弹窗、Requester 验收页、Dispute 证据页共用
      // formatExactDistance（<1000 m 整数米，≥1000 m 一位小数公里，
      // #2847）；mismatch 只决定用哪组文案，判定阈值不在这里。
      return location.mismatch
        ? formatExactDistance(location.meters, {
            meters: t(lang, "operator.jobDetail.events.loc.mismatchMeters"),
            km: t(lang, "operator.jobDetail.events.loc.mismatch"),
          })
        : formatExactDistance(location.meters, {
            meters: t(lang, "operator.jobDetail.events.loc.exact"),
            km: t(lang, "operator.jobDetail.events.loc.exactKm"),
          });
    case "estimate":
      return t(lang, "operator.jobDetail.events.loc.estimate")
        .split("{km}")
        .join(String(location.km));
    case "noLocation":
      return t(lang, "operator.jobDetail.events.loc.none");
    case "purgedBand":
      // 定位已按保留期清理、距离档还在（#3325 第 7 项）：档位 key 与
      // core ports 的 DistanceBand 一一对应，2/4 已加好文案。
      return t(lang, `common.location.band.${location.band}`);
    case "purged":
      return t(lang, "common.location.purged");
    case "unknown":
      return null;
  }
}

/**
 * 退款行的资金结果文案（#3795 从取消详情抽出共用）：按网关退款状态出
 * 文案（#3327，LEDG-005，状态由 job-event-timeline 用资金流水同一函数
 * 算出）——已退「退款 NZ$x」（全额退款时接「· 全额退款」）；处理中
 * 「退款处理中 NZ$x」，已有到账的（#3422）先接「已退 NZ$a ·」、两段
 * 都显示；全部失败「退款失败 NZ$x」，还有处理中的（#3422）再接
 * 「· 处理中 NZ$c」；部分失败「已退 NZ$a · 退款失败 NZ$b」（还有
 * 处理中的再接「· 处理中 NZ$c」）——组合里的非零金额全部列出，分隔符
 * 与部分失败同用「 · 」，非「已退」不再写「全额退款」。取消行与过期
 * 退款行共用；「Worker 退出」前缀与 Call-out 段是取消行独有的，留在
 * cancelDetailText 里拼。{amount} 由 split/join 填——t() 没有插值。
 * 全额退款标注拼在退款段之后：fullRefund 只在整单路径为真，与 Call-out
 * 不同时出现，先后顺序不影响取消行文案。
 */
function refundMoneyText(lang: Lang, money: CancelMoney): string {
  const parts: string[] = [];
  switch (money.refundState) {
    case "refunded":
      parts.push(
        t(lang, "operator.jobDetail.events.cancel.refund")
          .split("{amount}")
          .join(formatNzd(money.refundCents, lang)),
      );
      break;
    case "failed":
      parts.push(
        t(lang, "operator.jobDetail.events.cancel.refundFailed")
          .split("{amount}")
          .join(formatNzd(money.failedCents, lang)),
      );
      // 失败 + 处理中（#3422，failed 态不会有已退——cancelRefundState
      // 把「有失败也有已退」归为 partialFailed）：处理中那段照常显示。
      if (money.processingCents > 0) {
        parts.push(
          t(lang, "operator.jobDetail.events.cancel.refundPartialProcessing")
            .split("{processing}")
            .join(formatNzd(money.processingCents, lang)),
        );
      }
      break;
    case "processing":
      if (money.refundedCents > 0) {
        // 已退 + 处理中（#3422，processing 态不会有失败）：两段都显示，
        // 不再只写「退款处理中」；处理中段与部分失败同用
        // refundPartialProcessing（「处理中 {amount}」）。
        parts.push(
          t(lang, "operator.jobDetail.events.cancel.refundRefunded")
            .split("{amount}")
            .join(formatNzd(money.refundedCents, lang)),
        );
        parts.push(
          t(lang, "operator.jobDetail.events.cancel.refundPartialProcessing")
            .split("{processing}")
            .join(formatNzd(money.processingCents, lang)),
        );
      } else {
        parts.push(
          t(lang, "operator.jobDetail.events.cancel.refundProcessing")
            .split("{amount}")
            .join(formatNzd(money.processingCents, lang)),
        );
      }
      break;
    case "partialFailed":
      parts.push(
        t(lang, "operator.jobDetail.events.cancel.refundPartial")
          .split("{refunded}")
          .join(formatNzd(money.refundedCents, lang))
          .split("{failed}")
          .join(formatNzd(money.failedCents, lang)),
      );
      if (money.processingCents > 0) {
        parts.push(
          t(lang, "operator.jobDetail.events.cancel.refundPartialProcessing")
            .split("{processing}")
            .join(formatNzd(money.processingCents, lang)),
        );
      }
      break;
  }
  if (money.refundState === "refunded" && money.fullRefund) {
    parts.push(t(lang, "operator.jobDetail.events.cancel.fullRefund"));
  }
  return parts.join(" · ");
}

/**
 * 取消事件的详情列（#2824）：退款段由 refundMoneyText 按网关状态出文案
 * （#3327）；有 Call-out 时接「· Call-out NZ$y」；免责退出以「Worker
 * 退出」（zh：工人退出——术语表定译，zh 文案不含英文 Worker）开头。
 * 取消分录缺失（at 未知）时整格显示「已取消（时间未记录）」。
 * 导出供单测（写法同 locationDetailText）。
 */
export function cancelDetailText(
  lang: Lang,
  event: Extract<OperatorJobEvent, { kind: "cancel" }>,
): string {
  if (event.at === null) {
    return t(lang, "operator.jobDetail.events.cancel.timeUnknown");
  }
  const parts: string[] = [];
  if (event.by === "worker") {
    parts.push(t(lang, "operator.jobDetail.events.cancel.byWorker"));
  }
  parts.push(refundMoneyText(lang, event));
  if (event.callOutCents > 0) {
    parts.push(
      t(lang, "operator.jobDetail.events.cancel.callOut")
        .split("{amount}")
        .join(formatNzd(event.callOutCents, lang)),
    );
  }
  return parts.join(" · ");
}

/**
 * 放弃事件的详情列：分档文案开头；开始前放弃且 #3048 退了该 Assignment
 * 已付 Variation 时（#3050），接退给发单方的三项与合计——三项分开列、
 * 不合并展示（ADR 0004 价格透明），支付手续费为 0（没写分录）时省掉该
 * 段，金额与服务费照常显示。没有退款（含开工后放弃）只显示分档。
 * {amount} 由 split/join 填——t() 没有插值（写法同 cancelDetailText）。
 */
function abandonDetailText(
  lang: Lang,
  event: Extract<OperatorJobEvent, { kind: "abandon" }>,
): string {
  const parts: string[] = [
    t(lang, `operator.jobDetail.events.abandon.${event.abandonSeverity}`),
  ];
  const { variationRefund } = event;
  if (variationRefund !== undefined) {
    parts.push(
      t(lang, "operator.jobDetail.events.abandon.variationAmount")
        .split("{amount}")
        .join(formatNzd(variationRefund.amount, lang)),
      t(lang, "operator.jobDetail.events.abandon.variationServiceFee")
        .split("{amount}")
        .join(formatNzd(variationRefund.serviceFee, lang)),
    );
    if (variationRefund.paymentFee !== 0) {
      parts.push(
        t(lang, "operator.jobDetail.events.abandon.variationPaymentFee")
          .split("{amount}")
          .join(formatNzd(variationRefund.paymentFee, lang)),
      );
    }
    parts.push(
      t(lang, "operator.jobDetail.events.abandon.variationTotal")
        .split("{amount}")
        .join(formatNzd(variationRefund.total, lang)),
    );
  }
  return parts.join(" · ");
}

/** 一行事件的详情列：自动 Grab 与自动验收标注、打回理由原文（#3319，
 * 用户内容不翻译、React 转义后输出）、放弃分档与 Variation 退款、定位
 * 距离档、取消与过期退款的资金结果。过期两行（#3795）的「已过期」行
 * 没有详情；退款分录缺失（at 未知，脏数据）时照取消行显示时间未记录
 * 文案，正常时过期退款行的金额文案与取消行同一格式（refundMoneyText）。 */
function eventDetailText(lang: Lang, event: OperatorJobEvent): string | null {
  switch (event.kind) {
    case "grab":
      return event.autoGrab === true
        ? t(lang, "operator.jobDetail.events.autoGrab")
        : null;
    case "checkIn":
    case "evidence":
      return locationDetailText(lang, event.location);
    case "rejected":
      return event.reason;
    case "accepted":
      return event.auto
        ? t(lang, "operator.jobDetail.events.acceptedAuto")
        : null;
    case "abandon":
      return abandonDetailText(lang, event);
    case "cancel":
      return cancelDetailText(lang, event);
    case "expired":
      return event.at === null
        ? t(lang, "operator.jobDetail.events.expired.timeUnknown")
        : null;
    case "expiredRefund":
      return event.at === null
        ? t(lang, "operator.jobDetail.events.expired.timeUnknown")
        : refundMoneyText(lang, event);
    default:
      return null;
  }
}

/**
 * Dispute 与返修事件（#3024）的相关人：没有操作人的系统行显示「系统」；
 * 返修申请的提出与关闭人可以是 Organization（org 名下的 Job 是 orgId，
 * ADR 0007，orgId 不是用户），显示 Organization 名；其余显示操作人名。
 */
function actorPerson(
  lang: Lang,
  event: OperatorActorEvent,
  organizationName: string | null,
  lookup: UserLookup,
): string {
  if ("system" in event) {
    return t(lang, "operator.jobDetail.events.person.system");
  }
  if (
    (event.kind === "warrantyRaised" || event.kind === "warrantyClosed") &&
    organizationName !== null
  ) {
    return organizationName;
  }
  return lookup.name(event.actorId);
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能核对（ADR 0006）；权限只用来决定
  // 要不要显示「登记网关外退款」入口（#2094，真正的门禁在登记页自己身上，
  // 这里只是入口可见性）。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const detail = await loadOperatorJobDetail(
    repo,
    params.jobId,
    new Date(),
    // No-show 申诉裁定（#2735、#2821）与 Dispute 事件行（#3024）：每条带
    // noShowAt 或 disputedAt 的 Assignment 一次 disputes.get，条数受重新
    // 放出次数与 Dispute 次数限制。
    getServerDisputes(),
    // 返修申请事件行（#3024）：每条本 Job 的 Assignment 一次
    // listByAssignment；没有返修申请就不返回记录。
    getServerWarrantyClaimStore(),
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  // 逐字段下发（#203：不整体展开 Job）；名字、Tier、时间窗、金额在服务
  // 端按语言拼好，组件不再拿原始数据拼文案。
  const worker: WorkerView | null =
    detail.worker === undefined
      ? null
      : {
          name: userDisplayName(
            lang,
            detail.worker.userId,
            detail.worker.displayName,
          ),
          phone: detail.worker.phone,
          tierKey: `operator.tiers.tier.${detail.worker.tier}`,
          assignmentStatus: detail.worker.assignmentStatus,
          disputeResolved: detail.worker.disputeResolved,
        };
  // 事件记录（#2821/#3024/#3023）：相关人的名字一次批量取（getUsersByIds，
  // 查库次数不随事件数增长，#1396）——Worker 事件的相关人、Dispute /
  // 返修事件的操作人（#3024）、打回与验收行动手的那位 Member（#3797
  // 及其拆 2：记录上的 rejectedBy / acceptedBy，旧数据没有、自动验收
  // 没有）与重新放出的发单方（R5-03；打回行的发单方就是下方 placedBy
  // 那一路，不重复收集），时间在服务端格式化成串。
  const lookup = await loadUserLookup(
    repo,
    detail.events.flatMap((event) => {
      if ("workerId" in event) {
        return [event.workerId];
      }
      // 打回 / 验收行的 actorId 可选（旧数据没有、自动验收没有）：没有时
      // 不收集，不往查找表里塞 undefined。
      if ("actorId" in event && event.actorId !== undefined) {
        return [event.actorId];
      }
      if (event.kind === "reopened") {
        return [event.byUserId];
      }
      return [];
    }),
    lang,
  );
  const placedByName = userDisplayName(
    lang,
    detail.placedBy.userId,
    detail.placedBy.displayName,
  );
  const organizationName = detail.placedBy.organizationName ?? null;
  const events: EventRow[] = detail.events.map((event) => {
    // 完工凭证多次提交（#3422）：同一 Assignment 第 n 次提交带序号
    //（submissionNo 由 job-event-timeline 按提交时刻编好），单次提交
    // 没有这个字段，用不带序号的事件名。
    const label =
      event.kind === "evidence" && event.submissionNo !== undefined
        ? t(lang, "operator.jobDetail.events.event.evidenceNumbered")
            .split("{n}")
            .join(String(event.submissionNo))
        : t(lang, `operator.jobDetail.events.event.${event.kind}`);
    const detailText = eventDetailText(lang, event);
    if (event.kind === "cancel") {
      // 取消事件（#2824）的相关人：到点自动取消显示「系统自动取消
      // （No-show）」；免责退出显示该 Assignment 的 Worker；其余显示
      // 下单人——Organization 名下的单显示 Organization 名（口径同
      // 上方「下单人」区块）。取消分录缺失时没有时刻可显示。
      let person = placedByName;
      if (event.by === "system") {
        person = t(lang, "operator.jobDetail.events.cancel.bySystem");
      } else if (event.by === "worker") {
        person = lookup.name(event.workerId);
      } else if (organizationName !== null) {
        person = organizationName;
      }
      return {
        label,
        time: event.at === null ? "—" : formatDateTime(event.at, lang),
        person,
        detail: detailText,
      };
    }
    if (event.kind === "accepted") {
      // 验收的相关人（R5-03）：自动验收是系统，行上不带操作成员；手动
      // 验收按 Assignment 上的操作成员显示「成员显示名 · 企业名」（#3797
      // 拆 2，ACC-021：acceptedBy 是动手验收的那位 Member，不一定是发布
      // 人）；旧数据没有留痕、或那位用户已不存在时回落企业名，不猜具体
      // 成员。个人单照旧显示下单人（eventActorLabel 对个人单返回
      // undefined）。
      return {
        label,
        time: formatDateTime(event.at, lang),
        person: event.auto
          ? t(lang, "operator.jobDetail.events.person.system")
          : (eventActorLabel(event.actorId, organizationName, lookup) ??
            placedByName),
        detail: detailText,
      };
    }
    if (event.kind === "rejected") {
      // 打回的相关人是发单方（#3327）：打回是发单方的动作。Organization
      // 名下的单按打回记录上的操作成员显示「成员显示名 · 企业名」（#3797，
      // ACC-021：rejectedBy 是动手的那位 Member，不一定是发布人）；旧数据
      // 没有留痕、或那位用户已不存在时回落企业名，不猜具体成员。个人单
      // 照旧显示下单人（eventActorLabel 对个人单返回 undefined）。
      return {
        label,
        time: formatDateTime(event.at, lang),
        person:
          eventActorLabel(event.actorId, organizationName, lookup) ??
          placedByName,
        detail: detailText,
      };
    }
    if (event.kind === "expired" || event.kind === "expiredRefund") {
      // 过期与过期退款（#3795）：无人抢单到点过期由到期规则自动执行，
      // 没有操作人，相关人显示系统；退款分录缺失（脏数据）时没有时刻
      // 可显示（同取消行的时间列）。
      return {
        label,
        time: event.at === null ? "—" : formatDateTime(event.at, lang),
        person: t(lang, "operator.jobDetail.events.person.system"),
        detail: detailText,
      };
    }
    // 相关人（#2821/#3024/#3023）：Worker 事件显示该 Worker；Dispute 与
    // 返修事件取记录上的操作人（actorPerson，系统行显示「系统」）；重新
    // 放出显示发单方——Organization 名下的单显示 Organization 名（没有
    // reopenedBy 字段，不猜具体成员）。
    let person: string | null;
    if ("workerId" in event) {
      person = lookup.name(event.workerId);
    } else if (event.kind === "reopened") {
      person = organizationName ?? lookup.name(event.byUserId);
    } else {
      person = actorPerson(lang, event, organizationName, lookup);
    }
    return {
      label,
      time: formatDateTime(event.at, lang),
      person,
      detail: detailText,
    };
  });
  return {
    lang,
    jobId: params.jobId,
    // 财务 Operator 才显示网关外退款登记入口（写法同 operator.tsx 的
    // isFinance）；普通运营不显示，直接访问登记页仍会被那里的 loader 挡。
    isFinance: user.operatorPermission === "finance",
    title: detail.title,
    description: detail.descriptionText,
    address: detail.address ?? null,
    dropoff: detail.dropoff ?? null,
    timeWindow: formatTimeWindow(detail.timeWindow, lang),
    price: formatNzd(detail.price, lang),
    status: detail.status,
    placedByName,
    placedByPhone: detail.placedBy.phone,
    organizationName,
    // 没有当前 Worker 时为 null：组件整块不渲染 Worker 区块。
    worker,
    // No-show 区块（#2735）：没有被判 No-show 的接单时为 null，整块不
    // 渲染。时间线用 noShowTimelineItems 在服务端按语言编排好、时间格式
    // 化成串（Timeline 组件不做 Date 格式化，避免 SSR 水合不一致）。
    noShow:
      detail.noShow === undefined
        ? null
        : {
            overturned: detail.noShow.overturnedAt !== undefined,
            timeline: noShowTimelineItems(detail.noShow, lang, {
              noShow: t(lang, "operator.jobDetail.noShow.timelineNode"),
              appealUpheld: t(
                lang,
                "operator.jobDetail.noShow.timelineNode.appealUpheld",
              ),
            }),
          },
    // 事件记录（#2821）：已在服务端按语言拼成行，组件不拼文案。
    events,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.jobDetail.metaTitle") }];
}

/** 电话渲染成 tel: 链接（运营页面上点一下就能拨）；没有号码时显示占位。 */
function PhoneLink({ phone }: { phone: string }) {
  if (phone === "") {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <a href={`tel:${phone}`} className="font-medium text-primary hover:underline">
      {phone}
    </a>
  );
}

/** 标签在左、值在右的一行；Operator 页面是 PC 为主（最小 1024px）。 */
function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="shrink-0 text-sm text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right text-sm">{children}</span>
    </div>
  );
}

export default function OperatorJobDetailPage() {
  const {
    lang,
    jobId,
    isFinance,
    title,
    description,
    address,
    dropoff,
    timeWindow,
    price,
    status,
    placedByName,
    placedByPhone,
    organizationName,
    worker,
    noShow,
    events,
  } = useLoaderData<typeof loader>();

  // Worker 卡 Assignment 徽章（#3128）：资金裁决经财务确认结案后
  // Assignment 仍停在 disputed（#22 决定 2A），徽章按共用口径换成
  // disputeResolved，与发单方 / 工人页同一文案。Job 状态行的 Status 同
  // 口径（#3654，loader 下发的 status 已带 disputed / disputeResolved，
  // 文案回落 common.status.*）；No-show 固定 withdrawn 的徽章不接。
  const workerBadgeStatus =
    worker === null
      ? undefined
      : disputeBadgeStatus(worker.assignmentStatus, worker.disputeResolved);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        description={t(lang, "operator.jobDetail.description")}
        actions={
          <div className="flex items-center gap-4">
            {/* 财务 Operator 的工单资金流水入口（#2822）：普通运营不显示，
                直接访问流水页会被那里的 loader 挡。 */}
            {isFinance && (
              <Link
                to={`/operator/jobs/${jobId}/ledger`}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.jobDetail.viewLedger")}
              </Link>
            )}
            {/* 财务 Operator 的网关外退款登记入口（#2094）：普通运营不显示。 */}
            {isFinance && (
              <Link
                to={`/operator/jobs/${jobId}/refunds`}
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.jobDetail.registerExternalRefund")}
              </Link>
            )}
            <Link
              to="/operator/jobs"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.jobDetail.backToList")}
            </Link>
          </div>
        }
      />
      <Card>
        <CardTitle>{t(lang, "operator.jobDetail.section.job")}</CardTitle>
        {/* 需求描述是用户内容，显示原文（不翻译），保留换行。 */}
        <p className="mt-3 whitespace-pre-line text-sm">{description}</p>
        <div className="mt-4 border-t border-border pt-2">
          <DetailRow label={t(lang, "operator.jobDetail.field.address")}>
            {address ?? <span className="text-muted-foreground">—</span>}
          </DetailRow>
          {dropoff !== null && (
            <DetailRow label={t(lang, "operator.jobDetail.field.dropoff")}>
              {dropoff}
            </DetailRow>
          )}
          <DetailRow label={t(lang, "operator.jobDetail.field.timeWindow")}>
            <span className="tabular-nums">{timeWindow}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.jobDetail.field.price")}>
            <span className="whitespace-nowrap tabular-nums">{price}</span>
          </DetailRow>
          <DetailRow label={t(lang, "operator.jobDetail.field.status")}>
            <StatusBadge
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          </DetailRow>
        </div>
      </Card>
      <Card>
        <CardTitle>{t(lang, "operator.jobDetail.section.requester")}</CardTitle>
        <div className="mt-2">
          <DetailRow label={t(lang, "operator.jobDetail.field.name")}>
            {placedByName}
          </DetailRow>
          {organizationName !== null && (
            <DetailRow label={t(lang, "operator.jobDetail.field.organization")}>
              {organizationName}
            </DetailRow>
          )}
          <DetailRow label={t(lang, "operator.jobDetail.field.phone")}>
            <PhoneLink phone={placedByPhone} />
          </DetailRow>
        </div>
      </Card>
      {/* 没有当前 Worker（含已 withdrawn）时整块不渲染。 */}
      {worker !== null && workerBadgeStatus !== undefined && (
        <Card>
          <CardTitle>{t(lang, "operator.jobDetail.section.worker")}</CardTitle>
          <div className="mt-2">
            <DetailRow label={t(lang, "operator.jobDetail.field.name")}>
              {worker.name}
            </DetailRow>
            <DetailRow label={t(lang, "operator.jobDetail.field.phone")}>
              <PhoneLink phone={worker.phone} />
            </DetailRow>
            <DetailRow label={t(lang, "operator.jobDetail.field.tier")}>
              {t(lang, worker.tierKey)}
            </DetailRow>
            <DetailRow
              label={t(lang, "operator.jobDetail.field.assignmentStatus")}
            >
              <StatusBadge
                status={workerBadgeStatus}
                label={t(lang, `common.status.${workerBadgeStatus}`)}
              />
            </DetailRow>
          </div>
        </Card>
      )}
      {/* No-show 区块（#2735）：本 Job 有被判 No-show 的接单时显示，没有
          时整块不渲染。误判申诉成立后标记换撤销文案、时间线多「申诉成立」
          节点（noShow.overturned）；徽章色调沿用 withdrawn。重新放出后
          又有当前 Worker 的，本块排在「当前 Worker」之后。 */}
      {noShow !== null && (
        <Card>
          <CardTitle>{t(lang, "operator.jobDetail.section.noShow")}</CardTitle>
          <div className="mt-3 flex flex-col gap-4">
            <div>
              <StatusBadge
                status="withdrawn"
                label={t(
                  lang,
                  noShow.overturned
                    ? "operator.jobDetail.noShow.badgeOverturned"
                    : "operator.jobDetail.noShow.badge",
                )}
              />
            </div>
            <Timeline items={noShow.timeline} />
          </div>
        </Card>
      )}
      {/* 事件记录（#2821）：这张 Job 全部 Assignment 的事件按时间正序，
          是上面 No-show 卡片（只取最新一条）的补充。详情列只有距离档
          与分档文字，不出现坐标（ADR 0017）。 */}
      <Card>
        <CardTitle>{t(lang, "operator.jobDetail.section.events")}</CardTitle>
        {/* 表格只在 md 起显示；手机上四列表格比卡片宽，详情列要在表里
            横滑才看得到，改成一条事件一项的列表（写法同 requester.jobs
            的表格 / 卡片切换）。 */}
        <div className="mt-3 hidden md:block">
          <DataTable<EventRow>
            columns={eventColumns(lang)}
            rows={events}
            getRowKey={(_, index) => String(index)}
            empty={t(lang, "operator.jobDetail.events.empty")}
          />
        </div>
        <ul className="mt-3 divide-y divide-border text-sm md:hidden">
          {events.length === 0 && (
            <li className="py-3 text-center text-muted-foreground">
              {t(lang, "operator.jobDetail.events.empty")}
            </li>
          )}
          {events.map((row, index) => (
            <li key={index} className="py-3 first:pt-0 last:pb-0">
              <p className="font-semibold">{row.label}</p>
              <p className="mt-0.5 tabular-nums text-muted-foreground">
                {row.time}
              </p>
              {(row.person !== null || row.detail !== null) && (
                <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                  {row.person !== null && (
                    <>
                      <dt className="text-muted-foreground">
                        {t(lang, "operator.jobDetail.events.col.person")}
                      </dt>
                      <dd>{row.person}</dd>
                    </>
                  )}
                  {row.detail !== null && (
                    <>
                      <dt className="text-muted-foreground">
                        {t(lang, "operator.jobDetail.events.col.detail")}
                      </dt>
                      <dd>{row.detail}</dd>
                    </>
                  )}
                </dl>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

/** 事件记录表的四列（事件、时间、相关人、详情）；文案已在服务端拼好。 */
function eventColumns(lang: Lang): DataTableColumn<EventRow>[] {
  return [
    {
      key: "event",
      header: t(lang, "operator.jobDetail.events.col.event"),
      render: (row) => row.label,
    },
    {
      key: "time",
      header: t(lang, "operator.jobDetail.events.col.time"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.time}</span>
      ),
    },
    {
      key: "person",
      header: t(lang, "operator.jobDetail.events.col.person"),
      render: (row) =>
        row.person ?? <span className="text-muted-foreground">—</span>,
    },
    {
      key: "detail",
      header: t(lang, "operator.jobDetail.events.col.detail"),
      render: (row) =>
        row.detail ?? <span className="text-muted-foreground">—</span>,
    },
  ];
}

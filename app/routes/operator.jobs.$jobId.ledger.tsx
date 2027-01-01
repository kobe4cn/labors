// /operator/jobs/:jobId/ledger（#2822，UAT R4 E-8b）：财务 Operator 的
// 工单资金流水页（只读）。列出该工单的全部账本分录（时间正序）：类型
// （按 memo 映射；退款行统一显示 Refund，备注区分退的是哪一项，#3427）、
// 金额、资金方向（账户只显示种类不显示 id）；退款分录
// 附网关退款状态（已退 / 待派发 / 差额 / 网关外登记），付工人的分录附
// Payout 信息（批次序号、待转账 / 已转账 / 失败，还没进批次的显示
// 「待打款」）；底部合计（#3427）：收款合计（发单方实付：Job 价格 +
// 平台服务费 + 支付手续费，#3003）、退款合计（只计实际退成功，待派发 /
// 差额 / 退款失败单列）、付工人合计、平台服务费合计、支付手续费合计
// （#2995，按净额，为 0 不显示）。口径与排序在
// app/operator/job-ledger.ts（纯函数），这里只查数、
// 算一次、渲染，Web 进程不存跨请求状态。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader 自己
// requireOperator(request, "finance")（两个 loader 并行执行，见
// app/routes.ts）；普通运营、脏权限值都是 403。只读页面，没有 action，
// 不需要 rejectCrossSitePost。
import { data, Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.jobs.$jobId.ledger";

import { requireOperator } from "../auth/session.server";
import { getServerDisputes } from "../core/marketplace.server";
import { isEffectiveTopUp } from "../core/refund-ledger";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { fillTemplate } from "../i18n/template";
import { loadOperatorJobDetail } from "../operator/job-detail";
import {
  externalRefundsByIntent,
  jobLedgerRows,
  type JobLedgerRefundOf,
  type JobLedgerRefundStatus,
  type JobLedgerRow,
  type JobLedgerTypeKey,
  type LedgerAccountKind,
} from "../operator/job-ledger";
import { Card, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Banknote } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";

export async function loader({ request, params }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  // Job 不存在时 404，口径照详情页（loadOperatorJobDetail，路由文件不直
  // 接 repo.getJob，#203 的 JOB_READ_EXEMPT 不用加）；标题顺路取自详情。
  const detail = await loadOperatorJobDetail(
    getServerRepository(),
    params.jobId,
    new Date(),
    // No-show 申诉裁定（#2735）：详情拼装需要它，本页只用标题（区块数据
    // 不下发）；有 No-show 单时最多多一次 disputes.get。
    getServerDisputes(),
  );
  if (detail === undefined) {
    throw data(null, { status: 404 });
  }
  const repo = getServerRepository();
  // 查询次数固定（不随分录数增长，#1101 说的是查询条数不是行数）：账本
  // 按 Job 一次（#3572，不再整表读取）、网关退款两路按 Job 各一次、
  // 网关事件一次全表、线下转账登记按 Job 一次（#3058，查询次数不随全
  // 平台登记条数增长）、Top-up 按 Job 一次（#3499 识别补付行）。
  const [entries, outcomes, parts, events, offlineTransfers, topUps] =
    await Promise.all([
      repo.listLedgerEntriesForJob(params.jobId),
      repo.listGatewayRefundOutcomes([params.jobId]),
      repo.listGatewayRefundParts([params.jobId]),
      repo.listGatewayRefundEvents(),
      repo.listGuaranteeOfflineTransfers([params.jobId]),
      repo.getTopUpsByJobIds([params.jobId]),
    ]);
  // 网关外退款号集合：origin="external" 的事件是「网关外退款」的唯一
  // 信号（财务登记网关外退款不写事件，只有外部回调写）。已知限制：财务
  // 在网关外退款、回调还没到时，分录仍按已退 / 待派发显示。
  const externalRefundIds = new Set(
    events
      .filter((event) => event.origin === "external")
      .map((event) => event.refundId),
  );
  // 付工人分录涉及的 Worker：批次行只有按 Worker 的读法
  // （listPayoutLinesForWorker），按人各取一次，对回 payableEntryIds。
  const workerIds = new Set(
    entries
      .filter(
        (entry) =>
          entry.jobId === params.jobId && entry.to.startsWith("PAYABLE:"),
      )
      .map((entry) => entry.to.slice("PAYABLE:".length)),
  );
  const payoutLines = (
    await Promise.all(
      [...workerIds].map((workerId) =>
        repo.listPayoutLinesForWorker(workerId),
      ),
    )
  ).flat();
  // 价格补付（#3499）：price_change 且已生效的 Top-up（口径同资金来源的
  // isEffectiveTopUp，#3780——生效后退满标成 refunded 的也算，三笔补付行
  // 不能因为之后退了钱就从流水里变回首付），生效时刻 appliedAt 与补付
  // 三笔分录的 at 同一次 clock.now()（ports/job.ts 保证毫秒相等），集合
  // 交给 jobLedgerRowIsTopUp 识别（判定口径见 app/operator/job-ledger.ts）。
  // 时间读 appliedAt、不读 updatedAt：退满时 updatedAt 被改成当前时间。
  // 没生效过的 Top-up 没有 appliedAt；Variation Top-up 只改类型文案
  //（#3523，不走补付识别），都不收。
  const topUpAtMs = new Set<number>();
  for (const topUp of topUps.get(params.jobId) ?? []) {
    if (topUp.kind === "price_change" && isEffectiveTopUp(topUp)) {
      topUpAtMs.add(topUp.appliedAt.getTime());
    }
  }
  const ledgerOutcomes = { ...outcomes, parts, offlineTransfers };
  // 差额里已在网关外退回的部分（LEDG-022，#3661）：事件已整表读出，在
  // 内存里按本单差额分录的 PI 过滤、汇总（筛选口径见
  // externalRefundsByIntent，与发单方页一致），不新增查询。
  const externalByIntent = externalRefundsByIntent(events, ledgerOutcomes);
  const { rows, totals } = jobLedgerRows(
    params.jobId,
    entries,
    ledgerOutcomes,
    payoutLines,
    externalRefundIds,
    topUpAtMs,
    externalByIntent,
  );
  return {
    lang,
    jobId: params.jobId,
    jobTitle: detail.title,
    // 企业单 Direction 标明企业付款方（LEDG-013，#3799）：只把企业名给
    // Direction 列用，个人单没有该键；账户原文 id 仍不下发。
    ...(detail.placedBy.organizationName === undefined
      ? {}
      : { organizationName: detail.placedBy.organizationName }),
    // 时间展示串在服务端按语言拼好；账户原文（REQUESTER:/PAYABLE: 后面的
    // id）不下发（验收标准 2），页面只拿种类与类型键；memo 原文只在未知
    // 类型（other）时下发，生产里拼了 id 的 memo 都有自己的类型键。
    rows: rows.map((row) => ({
      id: row.id,
      typeKey: row.typeKey,
      rawMemo: row.rawMemo,
      amountCents: row.amountCents,
      fromKind: row.fromKind,
      toKind: row.toKind,
      refundOf: row.refundOf,
      topUp: row.topUp,
      refund: row.refund,
      payout: row.payout,
      atText: formatDateTime(row.at, lang),
    })),
    totals,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    {
      title: t(loaderData?.lang ?? "en", "operator.jobLedger.metaTitle"),
    },
  ];
}

/** 下发给页面的一行：at 换成了服务端拼好的 atText。 */
type LedgerRowData = Omit<JobLedgerRow, "at"> & { atText: string };

/** 账户种类 → 文案键（种类不下发 id）。 */
const ACCOUNT_KEY: Record<LedgerAccountKind, MessageKey> = {
  external: "operator.jobLedger.account.external",
  requester: "operator.jobLedger.account.requester",
  secured: "operator.jobLedger.account.secured",
  fee: "operator.jobLedger.account.fee",
  paymentFee: "operator.jobLedger.account.paymentFee",
  payable: "operator.jobLedger.account.payable",
  paidout: "operator.jobLedger.account.paidout",
  payoutPending: "operator.jobLedger.account.payoutPending",
  recovery: "operator.jobLedger.account.recovery",
  guarantee: "operator.jobLedger.account.guarantee",
  writeoff: "operator.jobLedger.account.writeoff",
  other: "operator.jobLedger.account.other",
};

/**
 * Direction 列的账户文案（LEDG-013，#3799）：Organization 名下的 Job
 * （ADR 0007，requesterId 是 orgId）Requester 一侧标明企业付款方，from /
 * to 两侧共用；个人单照旧只写 Requester / 发单方。企业名是用户输入
 * 原文，不翻译，靠 React 转义。
 */
function accountLabel(
  kind: LedgerAccountKind,
  lang: Lang,
  organizationName: string | undefined,
): string {
  if (kind === "requester" && organizationName !== undefined) {
    return fillTemplate(t(lang, "operator.jobLedger.account.organization"), {
      name: organizationName,
    });
  }
  return t(lang, ACCOUNT_KEY[kind]);
}

/** 类型键 → 文案键。 */
const TYPE_KEY: Record<JobLedgerTypeKey, MessageKey> = {
  securedAmount: "operator.jobLedger.type.securedAmount",
  serviceFee: "operator.jobLedger.type.serviceFee",
  variation: "operator.jobLedger.type.variation",
  variationServiceFee: "operator.jobLedger.type.variationServiceFee",
  variationPaymentFee: "operator.jobLedger.type.variationPaymentFee",
  paymentFee: "operator.jobLedger.type.paymentFee",
  refund: "operator.jobLedger.type.refund",
  variationRefund: "operator.jobLedger.type.variationRefund",
  variationServiceFeeRefund: "operator.jobLedger.type.variationServiceFeeRefund",
  variationPaymentFeeRefund:
    "operator.jobLedger.type.variationPaymentFeeRefund",
  callOutFee: "operator.jobLedger.type.callOutFee",
  acceptance: "operator.jobLedger.type.acceptance",
  dispute: "operator.jobLedger.type.dispute",
  topUp: "operator.jobLedger.type.topUp",
  warrantyRepairFee: "operator.jobLedger.type.warrantyRepairFee",
  warrantyGuarantee: "operator.jobLedger.type.warrantyGuarantee",
  warrantyRecovery: "operator.jobLedger.type.warrantyRecovery",
  other: "operator.jobLedger.type.other",
};

/** 网关退款状态 → 文案键（顺序即 refundStatusFor 的优先级）。 */
const REFUND_STATE_KEY: Record<JobLedgerRefundStatus["state"], MessageKey> = {
  refunded: "operator.jobLedger.refund.refunded",
  awaitingDispatch: "operator.jobLedger.refund.awaitingDispatch",
  dispatched: "operator.jobLedger.refund.dispatched",
  shortfall: "operator.jobLedger.refund.shortfall",
  external: "operator.jobLedger.refund.external",
  offlineTransfer: "operator.jobLedger.refund.offlineTransfer",
  failed: "operator.jobLedger.refund.failed",
};

/** 退款备注键：refundOf → 退的是哪一项（#3427，配合
 *  operator.jobLedger.type.refundOf 模板显示「Refund · …」）。 */
const REFUND_OF_KEY: Record<JobLedgerRefundOf, MessageKey> = {
  jobPrice: "operator.jobLedger.refundOf.jobPrice",
  serviceFee: "operator.jobLedger.refundOf.serviceFee",
  paymentFee: "operator.jobLedger.refundOf.paymentFee",
};

/** 补付备注键：topUp 行补的是哪一项（#3499，配合
 *  operator.jobLedger.topUpOf 模板显示「Top-up · …」）；键复用
 *  JobLedgerRefundOf 的三项联合。 */
const TOP_UP_ITEM_KEY: Record<JobLedgerRefundOf, MessageKey> = {
  jobPrice: "operator.jobLedger.topUpOf.jobPrice",
  serviceFee: "operator.jobLedger.topUpOf.serviceFee",
  paymentFee: "operator.jobLedger.topUpOf.paymentFee",
};

/** 补付行的类型键 → 补的是哪一项：首付三件的 securedAmount / serviceFee /
 *  paymentFee → 工单价格 / 服务费 / 支付手续费，其余类型键为 null（
 *  jobLedgerRowIsTopUp 只在前三个键上给出 topUp = true，null 时页面落回
 *  原类型文案，防御口径回退）。 */
function topUpItemOf(typeKey: JobLedgerTypeKey): JobLedgerRefundOf | null {
  if (typeKey === "securedAmount") return "jobPrice";
  if (typeKey === "serviceFee") return "serviceFee";
  if (typeKey === "paymentFee") return "paymentFee";
  return null;
}

/** 批次行状态复用打款页的文案（待转账 / 已转账 / 失败）。 */
const LINE_STATUS_KEY: Record<"pending" | "paid" | "failed", MessageKey> = {
  pending: "operator.payouts.lineStatus.pending",
  paid: "operator.payouts.lineStatus.paid",
  failed: "operator.payouts.lineStatus.failed",
};

/** 状态列：退款分录给网关退款状态，付工人分录给 Payout 信息，其余留空。 */
function StatusCell({ row, lang }: { row: LedgerRowData; lang: Lang }) {
  if (row.refund !== null) {
    const refund = row.refund;
    // 部分退款：已退与处理中的金额一起给；处理中按派发进度拆（REF-050）
    // ——全部已派发给「已派发等待 Stripe」模板，部分已派发把已派发金额
    // 单列（拍板口径：混合行仍为待派发），没派发过保持原待派发模板；
    // 差额是终态，给已退与差额；已线下转账退回里网关已退的部分照旧给
    // 已退金额、登记金额（= 登记时失败合计）单列，失败上下文不丢
    // （#3058；登记命令要求全部网关退款已结清，本状态不剩待派发余额）；
    // 退款失败里已退了的部分给已退与失败金额（#2999），处理中余额里
    // 已派发的钱用「已派发等待 Stripe」单列、未派发余额仍是待派发；
    // 纯登记行带登记金额；纯失败行走下面的状态键。
    let text: string;
    if (
      (refund.state === "awaitingDispatch" || refund.state === "dispatched") &&
      refund.refundedCents > 0
    ) {
      const remaining = refund.processingCents - refund.dispatchedCents;
      if (refund.state === "dispatched") {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.partialDispatched"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            dispatched: formatNzd(refund.dispatchedCents, lang),
          },
        );
      } else if (remaining > 0 && refund.dispatchedCents > 0) {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.partialMixedDispatch"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            dispatched: formatNzd(refund.dispatchedCents, lang),
            processing: formatNzd(remaining, lang),
          },
        );
      } else {
        text = fillTemplate(t(lang, "operator.jobLedger.refund.partial"), {
          refunded: formatNzd(refund.refundedCents, lang),
          processing: formatNzd(refund.processingCents, lang),
        });
      }
    } else if (
      refund.state === "awaitingDispatch" &&
      refund.dispatchedCents > 0
    ) {
      // 没有已退金额但已有已派发部分（拆分路径先派了一笔、其余还没派）：
      // 已派发金额单列，未派发余额仍是待派发。
      text = fillTemplate(t(lang, "operator.jobLedger.refund.dispatchMixed"), {
        dispatched: formatNzd(refund.dispatchedCents, lang),
        processing: formatNzd(
          refund.processingCents - refund.dispatchedCents,
          lang,
        ),
      });
    } else if (refund.state === "shortfall") {
      // 差额被网关外退回事件抵扣的部分（LEDG-022，#3661）：全额抵扣不再
      // 显示「差额」，标注「已在网关外退回」；部分抵扣给三段（已退 ·
      // 已在网关外退回 · 剩余差额）。抵扣额只是展示，金额合计不变。
      const outside = refund.refundedOutsideGatewayCents ?? 0;
      if (outside >= refund.notAutoRefundedCents && outside > 0) {
        text = t(lang, "operator.jobLedger.refund.refundedOutsideGateway");
      } else if (outside > 0) {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.shortfallOffsetDetail"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            external: formatNzd(outside, lang),
            notAutoRefunded: formatNzd(
              refund.notAutoRefundedCents - outside,
              lang,
            ),
          },
        );
      } else {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.shortfallDetail"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            notAutoRefunded: formatNzd(refund.notAutoRefundedCents, lang),
          },
        );
      }
    } else if (refund.state === "offlineTransfer" && refund.refundedCents > 0) {
      text = fillTemplate(
        t(lang, "operator.jobLedger.refund.partialOfflineTransfer"),
        {
          refunded: formatNzd(refund.refundedCents, lang),
          offline: formatNzd(refund.offlineTransferCents, lang),
        },
      );
    } else if (refund.state === "offlineTransfer") {
      // 纯登记（网关一分没退）也带登记金额，行内看得到线下退回多少。
      text = fillTemplate(
        t(lang, "operator.jobLedger.refund.offlineTransferDetail"),
        { offline: formatNzd(refund.offlineTransferCents, lang) },
      );
    } else if (refund.state === "failed" && refund.refundedCents > 0) {
      const remaining = refund.processingCents - refund.dispatchedCents;
      if (refund.dispatchedCents > 0 && remaining > 0) {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.partialFailedWithDispatchMixed"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            failed: formatNzd(refund.failedCents, lang),
            dispatched: formatNzd(refund.dispatchedCents, lang),
            processing: formatNzd(remaining, lang),
          },
        );
      } else if (refund.dispatchedCents > 0) {
        // 处理中余额全部已派发（拆分路径一成一败一 pending，REF-050）：
        // 已派发金额不再是「待派发」。
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.partialFailedWithDispatch"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            failed: formatNzd(refund.failedCents, lang),
            dispatched: formatNzd(refund.dispatchedCents, lang),
          },
        );
      } else if (refund.processingCents > 0) {
        text = fillTemplate(
          t(lang, "operator.jobLedger.refund.partialFailedWithProcessing"),
          {
            refunded: formatNzd(refund.refundedCents, lang),
            failed: formatNzd(refund.failedCents, lang),
            processing: formatNzd(refund.processingCents, lang),
          },
        );
      } else {
        text = fillTemplate(t(lang, "operator.jobLedger.refund.partialFailed"), {
          refunded: formatNzd(refund.refundedCents, lang),
          failed: formatNzd(refund.failedCents, lang),
        });
      }
    } else {
      text = t(lang, REFUND_STATE_KEY[refund.state]);
    }
    return <span className="text-sm text-muted-foreground">{text}</span>;
  }
  if (row.payout !== null) {
    const payout = row.payout;
    if (payout.state === "awaitingBatch") {
      return (
        <span className="text-sm text-muted-foreground">
          {t(lang, "operator.jobLedger.payout.awaitingBatch")}
        </span>
      );
    }
    return (
      <span className="text-sm text-muted-foreground">
        {fillTemplate(t(lang, "operator.jobLedger.payout.batch"), {
          seq: String(payout.payoutSeq),
          status: t(lang, LINE_STATUS_KEY[payout.lineStatus]),
        })}
      </span>
    );
  }
  return null;
}

export default function OperatorJobLedgerPage() {
  const { lang, jobId, jobTitle, organizationName, rows, totals } =
    useLoaderData<typeof loader>();

  const columns: DataTableColumn<LedgerRowData>[] = [
    {
      key: "time",
      header: t(lang, "operator.jobLedger.column.time"),
      render: (row) => row.atText,
    },
    {
      key: "type",
      header: t(lang, "operator.jobLedger.column.type"),
      render: (row) => {
        // 退款行统一显示 Refund，备注区分退的是哪一项（#3427）。
        if (row.refundOf !== null) {
          return fillTemplate(t(lang, "operator.jobLedger.type.refundOf"), {
            item: t(lang, REFUND_OF_KEY[row.refundOf]),
          });
        }
        // 价格补付三行（#3499）：类型列标成补付，备注区分补的是哪一项；
        // 退款行 topUp 恒为 false，两类备注不重叠。首付行不走这里；
        // Variation Payment Fee（#3523）有自己的类型键，按 TYPE_KEY 显示。
        const topUpItem = row.topUp ? topUpItemOf(row.typeKey) : null;
        if (topUpItem !== null) {
          return fillTemplate(t(lang, "operator.jobLedger.topUpOf"), {
            item: t(lang, TOP_UP_ITEM_KEY[topUpItem]),
          });
        }
        return row.typeKey === "other" && row.rawMemo !== null
          ? // 未知类型原样带出 memo（只在「其他」里下发），财务对得上账。
            fillTemplate(t(lang, "operator.jobLedger.type.otherWithMemo"), {
              memo: row.rawMemo,
            })
          : t(lang, TYPE_KEY[row.typeKey]);
      },
    },
    {
      key: "amount",
      header: t(lang, "operator.jobLedger.column.amount"),
      align: "right",
      render: (row) => <Money cents={row.amountCents} lang={lang} />,
    },
    {
      key: "direction",
      header: t(lang, "operator.jobLedger.column.direction"),
      render: (row) =>
        `${accountLabel(row.fromKind, lang, organizationName)} → ${accountLabel(row.toKind, lang, organizationName)}`,
    },
    {
      key: "status",
      header: t(lang, "operator.jobLedger.column.status"),
      render: (row) => <StatusCell row={row} lang={lang} />,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={jobTitle}
        description={t(lang, "operator.jobLedger.description")}
        actions={
          <Link
            to={`/operator/jobs/${jobId}`}
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.jobLedger.backToJob")}
          </Link>
        }
      />
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Banknote />}
            title={t(lang, "operator.jobLedger.empty")}
            description={t(lang, "operator.jobLedger.emptyDescription")}
          />
        </Card>
      ) : (
        <>
          <Card>
            <CardTitle>{t(lang, "operator.jobLedger.title")}</CardTitle>
            <div className="mt-3">
              <DataTable
                columns={columns}
                rows={rows}
                getRowKey={(row) => row.id}
                empty={null}
              />
            </div>
          </Card>
          {/* 合计按资金方向算（纯函数里口径），与分录加总一致（验收标准 1）。 */}
          <Card>
            {/* 净额标注放在 heading 元素外面：多个 e2e 按 heading 的
             * 可访问名「合计 / Totals」exact 定位，不能并进 <h2>。 */}
            <div className="flex items-baseline gap-2">
              <CardTitle>
                {t(lang, "operator.jobLedger.totals.title")}
              </CardTitle>
              <span className="text-sm text-muted-foreground">
                {t(lang, "operator.jobLedger.totals.net")}
              </span>
            </div>
            <dl className="mt-3 grid grid-cols-1 gap-x-8 gap-y-2 sm:grid-cols-2">
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-sm text-muted-foreground">
                  {t(lang, "operator.jobLedger.totals.collected")}
                </dt>
                <dd>
                  <Money cents={totals.collectedCents} lang={lang} />
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-sm text-muted-foreground">
                  {t(lang, "operator.jobLedger.totals.refunded")}
                </dt>
                <dd>
                  <Money cents={totals.refundedCents} lang={lang} />
                </dd>
              </div>
              {/* 退款失败是退款合计的分项（已扣除，单列展示）：为 0 不渲染。 */}
              {totals.refundFailedCents > 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.refundFailed")}
                  </dt>
                  <dd>
                    <Money cents={totals.refundFailedCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
              {/* 差额与待派发同是退款合计的分项（已排除，单列展示，
                  #3427）：为 0 不渲染。待派发只计未派发余额（REF-050
                  拍板口径），已派发等待 Stripe 单列在下面一行。 */}
              {totals.refundShortfallCents > 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.refundShortfall")}
                  </dt>
                  <dd>
                    <Money cents={totals.refundShortfallCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
              {/* 已在网关外退回（#3716）：差额里被网关外退款事件抵掉的
                  部分，已从上面的差额行里扣掉、这里单列；为 0 不渲染。 */}
              {totals.refundedOutsidePlatformCents > 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(
                      lang,
                      "operator.jobLedger.totals.refundedOutsidePlatform",
                    )}
                  </dt>
                  <dd>
                    <Money
                      cents={totals.refundedOutsidePlatformCents}
                      lang={lang}
                    />
                  </dd>
                </div>
              ) : null}
              {totals.refundProcessingCents > 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.refundProcessing")}
                  </dt>
                  <dd>
                    <Money cents={totals.refundProcessingCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
              {/* 已派发等待 Stripe（REF-050）：处理中余额里已派发到网关、
                  等确认的那部分，单列展示；为 0 不渲染。 */}
              {totals.refundDispatchedCents > 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.refundDispatched")}
                  </dt>
                  <dd>
                    <Money cents={totals.refundDispatchedCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-sm text-muted-foreground">
                  {t(lang, "operator.jobLedger.totals.paidToWorker")}
                </dt>
                <dd>
                  <Money cents={totals.paidToWorkerCents} lang={lang} />
                </dd>
              </div>
              {/* 服务费 / 手续费按净额（#3427）：全额退回后净额为 0，
                  不渲染该行。 */}
              {totals.serviceFeeCents !== 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.serviceFee")}
                  </dt>
                  <dd>
                    <Money cents={totals.serviceFeeCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
              {totals.paymentFeeCents !== 0 ? (
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-muted-foreground">
                    {t(lang, "operator.jobLedger.totals.paymentFee")}
                  </dt>
                  <dd>
                    <Money cents={totals.paymentFeeCents} lang={lang} />
                  </dd>
                </div>
              ) : null}
            </dl>
          </Card>
        </>
      )}
    </div>
  );
}

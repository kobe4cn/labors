// /operator/payouts/:payoutId（#1310，真实打款 6/10）：Payout 批次明细页，
// 供财务对照着逐笔手工转账；付款文件在子路由 /csv（上传网银做批量
// 付款）。表格按行号列出每行建批时的户名快照、完整账号、金额、
// Particulars / Code / Reference 与批次行状态（ADR 0015）。只读页面，
// 不加 action（登记转账结果见 #1311、#1312）。
// 完整银行账号只下发给财务：loader 经 loadFinancePayoutBatch
//（app/operator/payout-batch.server）先过财务门禁（ADR 0006），headers 让
// 页面与 .data 响应都不被缓存（同 photos.tsx）。
// 明细页只显示建批时的户名快照，不显示 Worker 名（显示名另见 #1396）。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.payouts.$payoutId";

import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { loadFinancePayoutBatch } from "../operator/payout-batch.server";
import {
  PAYOUT_CODE,
  PAYOUT_PARTICULARS,
  payoutReference,
} from "../operator/payout-file";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Banknote } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的一行：金额与状态文案在服务端按语言拼好。 */
type PayoutBatchLineView = {
  id: string;
  lineNo: number;
  /** 建批时的收款户名快照。 */
  accountName: string;
  /** 建批时的完整账号快照。 */
  accountNumber: string;
  /** 带 NZ$ 前缀的展示串。 */
  amount: string;
  reference: string;
  statusLabel: string;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  const { payout, lines } = await loadFinancePayoutBatch(
    request,
    params.payoutId,
  );
  const lang = await getLang(request);
  return {
    lang,
    id: payout.id,
    seq: payout.seq,
    at: formatDateTime(payout.at, lang),
    lines: [...lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map(
        (line): PayoutBatchLineView => ({
          id: line.id,
          lineNo: line.lineNo,
          accountName: line.accountName,
          accountNumber: line.accountNumber,
          amount: formatNzd(line.amount, lang),
          reference: payoutReference(payout.seq, line.lineNo),
          statusLabel: t(lang, `operator.payouts.lineStatus.${line.status}`),
        }),
      ),
    // 与 CSV 一致：合计只算批次行（旧批次没有批次行时为 0）。
    total: formatNzd(
      lines.reduce((sum, line) => sum + line.amount, 0),
      lang,
    ),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 404 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.payoutBatch.metaTitle") },
  ];
}

// 页面下发完整银行账号：页面与 .data 响应都不被缓存。loader 自己抛的
// 403 / 404 不带账号，而且路由的 headers 只对成功响应生效，不用管。
export function headers() {
  return { "Cache-Control": "private, no-store" };
}

export default function OperatorPayoutBatchPage() {
  const { lang, id, seq, at, lines, total } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<PayoutBatchLineView>[] = [
    {
      key: "lineNo",
      header: t(lang, "operator.payoutBatch.column.lineNo"),
      render: (line) => line.lineNo,
    },
    {
      key: "accountName",
      header: t(lang, "operator.payoutBatch.column.accountName"),
      render: (line) => line.accountName,
    },
    {
      key: "accountNumber",
      // 账号逐位抄录或核对：等宽字体，避免 0 / O 一类误读。
      header: t(lang, "operator.payoutBatch.column.accountNumber"),
      render: (line) => (
        <span className="whitespace-nowrap font-mono font-medium tabular-nums">
          {line.accountNumber}
        </span>
      ),
    },
    {
      key: "amount",
      header: t(lang, "operator.payoutBatch.column.amount"),
      align: "right",
      render: (line) => line.amount,
    },
    {
      key: "particulars",
      header: t(lang, "operator.payoutBatch.column.particulars"),
      render: () => PAYOUT_PARTICULARS,
    },
    {
      key: "code",
      header: t(lang, "operator.payoutBatch.column.code"),
      render: () => PAYOUT_CODE,
    },
    {
      key: "reference",
      header: t(lang, "operator.payoutBatch.column.reference"),
      render: (line) => (
        <span className="whitespace-nowrap">{line.reference}</span>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.payouts.lineStatus.header"),
      render: (line) => line.statusLabel,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={`${t(lang, "operator.payoutBatch.title")} P${seq}`}
        description={t(lang, "operator.payoutBatch.description")}
        actions={
          <>
            {/* 没有批次行（#1307 之前的旧批次）就没有可下载的付款文件。 */}
            {lines.length > 0 ? (
              // 普通的整页请求：资源路由没有组件，走客户端路由拿不到文件。
              <Button
                as="link"
                to={`/operator/payouts/${id}/csv`}
                reloadDocument
                download
              >
                {t(lang, "operator.payoutBatch.downloadCsv")}
              </Button>
            ) : null}
            <Link
              to="/operator/payouts"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.payouts.title")}
            </Link>
          </>
        }
      />
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.payoutBatch.lines.title")}</CardTitle>
          <span className="text-sm text-muted-foreground">{at}</span>
        </CardHeader>
        <div className="mt-3">
          <DataTable
            columns={columns}
            rows={lines}
            getRowKey={(line) => line.id}
            empty={
              <EmptyState
                icon={<Banknote size={24} />}
                title={t(lang, "operator.payoutBatch.empty.title")}
                description={t(lang, "operator.payoutBatch.empty.description")}
              />
            }
          />
          {lines.length > 0 ? (
            <p className="mt-3 flex items-center justify-between border-t border-border pt-3 text-sm font-semibold">
              <span>{t(lang, "operator.payoutBatch.total")}</span>
              <span className="tabular-nums">{total}</span>
            </p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}

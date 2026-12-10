// Operator 打款页 1/3（#374）：/operator/payouts 的只读部分——三张统计卡
//（待打款总额、待打款 Worker 数、上次打款时间）与 Payout 历史表格。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里自己
// requireOperator(request, "finance")（loader 并行执行，见 app/routes.ts
// 注释）。执行打款按钮、导航入口与批次抽屉在后续子票；支付网关未接生产，
// 页面标「测试打款」。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/operator.payouts";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import type { Cents } from "../core/money";
import { getServerMarketplace } from "../core/marketplace.server";
import { pendingPayables } from "../core/payout-summary";
import { t, userNameKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Banknote } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";

/** loader 下发给组件的历史行：时间与执行人的展示串在服务端拼好，金额仍
 *  下发 cents，由组件的 Money 统一加 NZ$ 前缀（分语言格式化）。 */
type PayoutRow = {
  id: string;
  at: string;
  operatorName: string;
  workerCount: number;
  total: Cents;
};

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  const commands = commandsFor(user, getServerMarketplace());
  const [entries, payouts] = await Promise.all([
    commands.getLedger(),
    commands.listPayouts(),
  ]);
  const { total, workerCount } = pendingPayables(entries);
  // Repository 按写入序返回；页面按时间倒序展示（稳定排序让 at 相同的
  // 批次保写入序）。
  const sorted = [...payouts].sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    lang,
    total,
    workerCount,
    lastPayoutAt: sorted[0]
      ? formatDateTime(sorted[0].at, lang)
      : t(lang, "operator.payouts.placeholder"),
    rows: sorted.map((payout) => ({
      id: payout.id,
      at: formatDateTime(payout.at, lang),
      operatorName: t(lang, userNameKey(payout.operatorId)),
      workerCount: payout.lines.length,
      total: payout.lines.reduce((sum, line) => sum + line.amount, 0),
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.payouts.metaTitle") }];
}

export default function OperatorPayoutsPage() {
  const { lang, total, workerCount, lastPayoutAt, rows } =
    useLoaderData<typeof loader>();

  const columns: DataTableColumn<PayoutRow>[] = [
    {
      key: "at",
      header: t(lang, "operator.payouts.column.time"),
      render: (row) => <span className="whitespace-nowrap">{row.at}</span>,
    },
    {
      key: "operatorName",
      header: t(lang, "operator.payouts.column.runBy"),
      render: (row) => row.operatorName,
    },
    {
      key: "workerCount",
      header: t(lang, "operator.payouts.column.workers"),
      align: "right",
      render: (row) => row.workerCount,
    },
    {
      key: "total",
      header: t(lang, "operator.payouts.column.total"),
      align: "right",
      render: (row) => <Money cents={row.total} lang={lang} />,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            {t(lang, "operator.payouts.title")}
            <span className="inline-flex items-center rounded-full bg-warning-soft px-2.5 py-1 text-[13px] font-semibold text-warning">
              {t(lang, "operator.payouts.testMode")}
            </span>
          </span>
        }
        description={t(lang, "operator.payouts.description")}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label={t(lang, "operator.payouts.stat.payableTotal")}
          value={<Money cents={total} lang={lang} />}
        />
        <StatCard
          label={t(lang, "operator.payouts.stat.workerCount")}
          value={workerCount}
        />
        <StatCard
          label={t(lang, "operator.payouts.stat.lastPayoutAt")}
          value={lastPayoutAt}
        />
      </div>
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">
          {t(lang, "operator.payouts.history.title")}
        </h2>
        <DataTable
          columns={columns}
          rows={rows}
          getRowKey={(row) => row.id}
          empty={
            <EmptyState
              icon={<Banknote size={24} />}
              title={t(lang, "operator.payouts.empty")}
              description={t(lang, "operator.payouts.emptyDescription")}
            />
          }
        />
      </section>
    </div>
  );
}

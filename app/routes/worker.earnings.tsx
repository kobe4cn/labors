// Worker 的「收入」页（#686 拆 1/3，只读）：汇总五个数（锁定中、待打款、
// 转账中、未结 Recovery、已打款累计）与本人的 Payout 记录（倒序，含新
// 批次的批次行）。汇总口径在 app/worker/earnings.ts 的纯函数里，loader
// 只取数（listAssignments / listLedgerEntries / listPayouts，批次行走
// listPayoutLinesForWorker 的掩码读法，ADR 0015）并只下发它的返回对象
// 加 lang——账本条目、余额表、批次的 reference / operatorId、完整账号
// 都不下发（金额是敏感数据，也不写日志）。多实例约定：不缓存，每次请
// 求现算。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/worker.earnings";

import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { t } from "../i18n";
import { Alert } from "../ui/alert";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Banknote } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";
import { workerEarnings } from "../worker/earnings";

/** loader 下发给组件的 Payout 行：时间在服务端按界面语言格式化；金额仍
 *  下发 cents，由 Money 统一加 NZ$ 前缀。recovered 有才写（老批次或没有
 *  扣回时没有这个键，页面不显示这一列的值）。字段白名单：批次行的掩码
 *  账号与 payableEntryIds 不进这里。 */
type PayoutRow = {
  id: string;
  at: string;
  amount: number;
  recovered?: number;
  status: "pending" | "paid";
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request, { user });
  const repo = getServerRepository();
  const [assignments, ledgerEntries, payouts, batchLines] = await Promise.all([
    repo.listAssignments(),
    repo.listLedgerEntries(),
    repo.listPayouts(),
    repo.listPayoutLinesForWorker(user.id),
  ]);
  const earnings = workerEarnings(
    user.id,
    assignments,
    ledgerEntries,
    payouts,
    batchLines,
  );
  return {
    lang,
    locked: earnings.locked,
    payable: earnings.payable,
    inTransfer: earnings.inTransfer,
    recoveryOutstanding: earnings.recoveryOutstanding,
    recoveryNextDeduction: earnings.recoveryNextDeduction,
    paidTotal: earnings.paidTotal,
    payouts: earnings.payouts.map((payout) => ({
      id: payout.id,
      at: formatDateTime(payout.at, lang),
      amount: payout.amount,
      ...(payout.recovered !== undefined ? { recovered: payout.recovered } : {}),
      status: payout.status,
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData?.lang ?? "en", "worker.earnings.metaTitle") },
  ];
}

export default function WorkerEarningsPage() {
  const {
    lang,
    locked,
    payable,
    inTransfer,
    recoveryOutstanding,
    recoveryNextDeduction,
    paidTotal,
    payouts,
  } = useLoaderData<typeof loader>();

  // 「本次扣回」只有至少一行带扣回时才出现这一列（全是没有的行时只留
  // 日期与实付，不摆一列「—」）。
  const columns: DataTableColumn<PayoutRow>[] = [
    {
      key: "at",
      header: t(lang, "worker.earnings.payouts.column.date"),
      render: (row) => <span className="whitespace-nowrap">{row.at}</span>,
    },
    {
      key: "amount",
      header: t(lang, "worker.earnings.payouts.column.amount"),
      align: "right",
      render: (row) => <Money cents={row.amount} lang={lang} />,
    },
  ];
  if (payouts.some((row) => row.recovered !== undefined)) {
    columns.push({
      key: "recovered",
      header: t(lang, "worker.earnings.payouts.column.recovered"),
      align: "right",
      render: (row) =>
        row.recovered === undefined ? (
          "—"
        ) : (
          <Money cents={row.recovered} lang={lang} />
        ),
    });
  }
  // 状态列常驻（#1705）：新批次的行带状态，老批次按已转账显示。
  columns.push({
    key: "status",
    header: t(lang, "worker.earnings.payouts.column.status"),
    render: (row) => t(lang, `worker.earnings.payouts.status.${row.status}`),
  });

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t(lang, "worker.earnings.title")} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label={t(lang, "worker.earnings.locked")}
          value={<Money cents={locked} lang={lang} />}
        />
        <StatCard
          label={t(lang, "worker.earnings.payable")}
          value={<Money cents={payable} lang={lang} />}
        />
        {/* 转账中总是显示（#1705）：已入待转账批次、财务还没登记的钱 */}
        <StatCard
          label={t(lang, "worker.earnings.inTransfer")}
          value={<Money cents={inTransfer} lang={lang} />}
        />
        {/* 没有欠款时不渲染这一项（#686 口径） */}
        {recoveryOutstanding > 0 ? (
          <StatCard
            label={t(lang, "worker.earnings.recoveryOutstanding")}
            value={<Money cents={recoveryOutstanding} lang={lang} />}
          />
        ) : null}
        <StatCard
          label={t(lang, "worker.earnings.paidTotal")}
          value={<Money cents={paidTotal} lang={lang} />}
        />
      </div>
      {recoveryOutstanding > 0 ? (
        <Alert tone="info" title={t(lang, "worker.earnings.recovery.title")}>
          <p>
            {t(lang, "worker.earnings.recovery.next")}{" "}
            <Money cents={recoveryNextDeduction} lang={lang} />
          </p>
        </Alert>
      ) : null}
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">
          {t(lang, "worker.earnings.payouts.title")}
        </h2>
        <DataTable
          columns={columns}
          rows={payouts}
          getRowKey={(row) => row.id}
          empty={
            <EmptyState
              icon={<Banknote size={24} />}
              title={t(lang, "worker.earnings.payouts.empty")}
              description={t(lang, "worker.earnings.payouts.emptyDescription")}
            />
          }
        />
      </section>
    </div>
  );
}

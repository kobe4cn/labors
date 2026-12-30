// Worker 的「收入」页（#686 拆 1/3，只读）：汇总五个数（锁定中、待打款、
// 转账中、未结 Recovery、已打款累计）、按单列表（#1706：本人每个
// Assignment 一行的资金状态徽章）与本人的 Payout 记录（倒序，含新批次
// 的批次行）。汇总与按单状态都在纯函数里（app/worker/earnings.ts、
// app/worker/assignment-funds.ts），loader 只取数（Assignment 按工人一条
// listAssignmentsForWorker（#3299），listPayouts / listJobs 全表一条，
// 账本按账户一条读（#3560 拆 4：本人四个资金科目加本人各单的
// SECURED），批次行走 listPayoutLinesForWorker 的掩码读法，
// ADR 0015）并只下发它们的返回
// 对象加 lang——账本条目、余额表、批次的 reference / operatorId、批次
// 行的 payableEntryIds、完整账号都不下发（金额是敏感数据，也不写日志）。
// 多实例约定：不缓存，每次请求现算。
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
import { Banknote, ClipboardList } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";
import {
  StatusBadge,
  type BadgeStatus,
} from "../ui/status-badge";
import type {
  AssignmentFundBreakdown,
  AssignmentFundStatus,
} from "../worker/assignment-funds";
import { workerAssignmentFunds } from "../worker/assignment-funds";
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

/** loader 下发给组件的按单行（#1706、#2811）：Job 标题、金额（这一单
 *  Worker 实际进账，分项 breakdown 之和等于它）与资金状态。breakdown
 *  只带数字（#3446：返修费、Dispute 裁决各自的金额），账本分录和 memo
 * （含 claimId 与 Worker id）留在服务端分类用，不下发。 */
type AssignmentFundView = {
  jobId: string;
  title: string;
  amount: number;
  breakdown: AssignmentFundBreakdown;
  status: AssignmentFundStatus;
};

// 分项展示顺序（#2811、#3446）：金额下方逐行列出非 0 项；返修费、
// Dispute 裁决排在「其他调整」之前。
const BREAKDOWN_KEYS = [
  "jobPrice",
  "variation",
  "callOutFee",
  "repairFee",
  "dispute",
  "other",
] as const;

// 资金状态 → 徽章状态：已打款复用 paidOut，其余在 UI 层各有一个
// funds* 徽章（app/ui/status-badge.tsx）。
const FUND_BADGE_STATUS: Record<AssignmentFundStatus, BadgeStatus> = {
  locked: "fundsLocked",
  payable: "fundsPayable",
  inTransfer: "fundsInTransfer",
  paid: "paidOut",
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request, { user });
  const repo = getServerRepository();
  const [assignments, payouts, batchLines, jobs] = await Promise.all([
    // 汇总与资金视图都只算本人的 Assignment：按人一条查询（#3299），
    // 不整表扫。
    repo.listAssignmentsForWorker(user.id),
    repo.listPayouts(),
    repo.listPayoutLinesForWorker(user.id),
    // 全表一条查询（查库次数是常数），配标题与价格用。
    repo.listJobs(),
  ]);
  // 账本按账户读（#3560 拆 4）：要等本人 Assignment 返回才能拼全账户
  // 列表。五个数要用 PAYABLE / RECOVERY / PAYOUT_PENDING / PAIDOUT 四个
  // 本人账户（PAYOUT_PENDING → PAIDOUT 的分录不经过 PAYABLE，漏传会让
  // 转账中偏大、已打款少算）；按单资金视图要用本人每张单的
  // SECURED:<jobId>（Set 去重，含已完成的）。打款、扣回、Recovery 的
  // 分录可能没有 jobId，不能改成按单读。
  const ledgerEntries = await repo.listLedgerEntriesForAccounts([
    `PAYABLE:${user.id}`,
    `RECOVERY:${user.id}`,
    `PAYOUT_PENDING:${user.id}`,
    `PAIDOUT:${user.id}`,
    ...new Set(assignments.map((assignment) => `SECURED:${assignment.jobId}`)),
  ]);
  const earnings = workerEarnings(
    user.id,
    assignments,
    ledgerEntries,
    payouts,
    batchLines,
  );
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const assignmentFunds: AssignmentFundView[] =
    workerAssignmentFunds(
      user.id,
      assignments,
      ledgerEntries,
      batchLines,
      payouts,
      jobs,
    ).flatMap((row) => {
      const job = jobById.get(row.jobId);
      // Assignment 一定指向存在的 Job；兜一层：查不到就没法展示标题，
      // 这行不出。
      return job
        ? [
            {
              jobId: row.jobId,
              title: job.title,
              amount: row.amount,
              breakdown: row.breakdown,
              status: row.status,
            },
          ]
        : [];
    });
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
    assignmentFunds,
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
    assignmentFunds,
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
      {/* 按单列表（#1706）：本人每个 Assignment 一行的资金状态徽章。 */}
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">
          {t(lang, "worker.earnings.list.title")}
        </h2>
        {/* 行金额是这一单进账的金额（#2811）：分项之和等于行金额；
            Recovery 扣回在打款批次里扣，不在按单列表里。 */}
        <p className="text-sm text-muted-foreground">
          {t(lang, "worker.earnings.list.note")}
        </p>
        <DataTable
          columns={[
            {
              key: "job",
              header: t(lang, "worker.earnings.list.column.job"),
              render: (row) => row.title,
            },
            {
              key: "amount",
              // 列头可折行（#2811）：DataTable 窄屏表头 nowrap，「Amount to
              // you」不折时把 iPhone 15 上的表格撑宽约 23px、状态徽章被截。
              header: (
                <span className="whitespace-normal">
                  {t(lang, "worker.earnings.list.column.amount")}
                </span>
              ),
              align: "right",
              render: (row) => (
                <div>
                  <Money cents={row.amount} lang={lang} />
                  {/* 分项（#2811）：非 0 的逐行列在金额下方，之和等于
                      行金额。不整行 nowrap：那样列宽按最长分项撑开，
                      iPhone 15 / Pixel 8 上表格溢出、状态徽章被截；
                      标签与金额各自不折，窄屏时金额折到标签下一行。 */}
                  {BREAKDOWN_KEYS.filter(
                    (key) => row.breakdown[key] !== 0,
                  ).map((key) => (
                    <div key={key} className="text-muted-foreground text-xs">
                      <span className="whitespace-nowrap">
                        {t(lang, `worker.earnings.list.breakdown.${key}`)}
                      </span>{" "}
                      <span className="whitespace-nowrap">
                        <Money cents={row.breakdown[key]} lang={lang} />
                      </span>
                    </div>
                  ))}
                </div>
              ),
            },
            {
              key: "status",
              header: t(lang, "worker.earnings.list.column.status"),
              render: (row) => (
                <StatusBadge
                  status={FUND_BADGE_STATUS[row.status]}
                  label={t(lang, `worker.earnings.fundStatus.${row.status}`)}
                />
              ),
            },
          ]}
          rows={assignmentFunds}
          getRowKey={(row) => row.jobId}
          empty={
            <EmptyState
              icon={<ClipboardList size={24} />}
              title={t(lang, "worker.earnings.list.empty")}
              description={t(lang, "worker.earnings.list.emptyDescription")}
            />
          }
        />
      </section>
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

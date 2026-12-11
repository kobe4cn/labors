// Operator 打款页（#374 只读部分 + #375 执行打款）：三张统计卡（待打款
// 总额、待打款 Worker 数、上次打款时间）、Payout 历史表格与「执行打款」
//（二次确认弹窗 → POST 本路由的 action 调 runPayout）。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader / action
// 都自己 requireOperator(request, "finance")（loader 并行执行，见
// app/routes.ts 注释）。支付网关未接生产（#235 决定 A1）：按钮不渲染、
// 显示网关未接入提示，action 直接 503 不写库；开发服务走 fake 网关，
// 页面标「测试打款」。
import { useState } from "react";
import { data, useFetcher, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.payouts";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";
import type { Cents } from "../core/money";
import {
  getServerMarketplace,
  isPaymentGatewayAvailable,
} from "../core/marketplace.server";
import { isNothingToPayError } from "../core/marketplace";
import { planPayout } from "../core/payout-summary";
import { t, userNameKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { formatNzd } from "../i18n/money";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Drawer } from "../ui/drawer";
import { EmptyState } from "../ui/empty-state";
import { Banknote } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";

/** loader 下发给组件的历史行：时间与执行人的展示串在服务端拼好，金额仍
 *  下发 cents，由组件的 Money 统一加 NZ$ 前缀（分语言格式化）。lines 供
 *  行点开的抽屉按 Worker 显示（#376）；reference 是网关流水号，不下发。 */
type PayoutRow = {
  id: string;
  at: string;
  operatorName: string;
  workerCount: number;
  total: Cents;
  lines: {
    workerId: string;
    workerName: string;
    amount: Cents;
    recovered: Cents | null;
  }[];
};

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  const commands = commandsFor(user, getServerMarketplace());
  const [entries, payouts] = await Promise.all([
    commands.getLedger(),
    commands.listPayouts(),
  ]);
  // 统计卡、确认弹窗与 executePayout 用同一个 planPayout（#375 人工决定
  // 2）：弹窗的实付与 Worker 数就是批次各行合计与行数。
  const plan = planPayout(entries);
  // Repository 按写入序返回；页面按时间倒序展示（稳定排序让 at 相同的
  // 批次保写入序）。
  const sorted = [...payouts].sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    lang,
    // 应付总额（统计卡「待打款总额」）
    total: plan.payableTotal,
    recoveredTotal: plan.recoveredTotal,
    // 实付总额（确认弹窗与按钮）= 批次各行 amount 合计
    payoutTotal: plan.payoutTotal,
    workerCount: plan.lines.length,
    // 网关未接生产（#235 决定 A1）：组件据此不渲染执行按钮、显示提示。
    paymentsAvailable: isPaymentGatewayAvailable(),
    lastPayoutAt: sorted[0]
      ? formatDateTime(sorted[0].at, lang)
      : t(lang, "operator.payouts.placeholder"),
    rows: sorted.map((payout) => ({
      id: payout.id,
      at: formatDateTime(payout.at, lang),
      operatorName: t(lang, userNameKey(payout.operatorId)),
      workerCount: payout.lines.length,
      total: payout.lines.reduce((sum, line) => sum + line.amount, 0),
      // 无扣回归一到 null：core 无扣回时存 0、老批次 jsonb 缺该字段，
      // 组件都显示「—」（本票 decided 评论的显示口径）。
      lines: payout.lines.map((line) => ({
        workerId: line.workerId,
        workerName: t(lang, userNameKey(line.workerId)),
        amount: line.amount,
        recovered: line.recovered || null,
      })),
    })),
  };
}

/** action 的错误码：组件按它映射提示文案（operator.payouts.error.*）。 */
const PAYOUT_ACTION_ERRORS = [
  "paymentsUnavailable",
  "nothingToPay",
  "payoutFailed",
] as const;

export type PayoutActionError = (typeof PAYOUT_ACTION_ERRORS)[number];

/** action 数据过了序列化，error 只能当 string 读：字典外的值（正常不会
 *  出现）回落到无提示，不让页面 500。 */
function isPayoutActionError(value: unknown): value is PayoutActionError {
  return (
    typeof value === "string" &&
    (PAYOUT_ACTION_ERRORS as readonly string[]).includes(value)
  );
}

/** 取 fetcher.data 里的错误码：先确认是对象再取键，历史上 action 返回过
 *  裸 Response，直接取属性会把页面变成 500（#226）。 */
function payoutErrorCode(actionData: unknown): PayoutActionError | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("error" in actionData) || !isPayoutActionError(actionData.error)) {
    return undefined;
  }
  return actionData.error;
}

export async function action({ request }: Route.ActionArgs) {
  // 检查顺序固定（票面 Watch out）：跨站 → 权限 → 网关 → runPayout，
  // 任何拒绝都发生在写库之前。403 要 throw 交给 root ErrorBoundary：
  // return 裸 Response 会变成 actionData，组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  // 真实网关接入前生产环境没有打款入口：明确的 503，不写库（与发布页
  // 同一做法，requester.jobs.new.tsx）。
  if (!isPaymentGatewayAvailable()) {
    return data({ error: "paymentsUnavailable" }, { status: 503 });
  }
  const commands = commandsFor(user, getServerMarketplace());
  try {
    await commands.runPayout();
    return data(null);
  } catch (error) {
    // 没有应付：core 在 exclusive("payout") 锁内判断，不写批次、不记账
    //（#375）。并发 / 重复提交的后到者也走这里，不能在锁外先查余额。
    if (isNothingToPayError(error)) {
      return data({ error: "nothingToPay" }, { status: 409 });
    }
    // 网关中途失败：已付 Worker 的账本条目留下（core 先转账后记账），
    // 不回滚也不吞错——细节进日志供排查，页面只拿到错误码（决定 3A）。
    console.error("[operator.payouts] runPayout failed:", error);
    return data({ error: "payoutFailed" }, { status: 502 });
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.payouts.metaTitle") }];
}

export default function OperatorPayoutsPage() {
  const {
    lang,
    total,
    recoveredTotal,
    payoutTotal,
    workerCount,
    lastPayoutAt,
    paymentsAvailable,
    rows,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // 历史行点开后抽屉里展示的那一批（#376）；null 关抽屉。
  const [selected, setSelected] = useState<PayoutRow | null>(null);
  // 提交中（含 revalidate）：按钮 loading 禁用，弹窗里的确认也关掉了，
  // 防重复提交靠这一处状态，不在弹窗里另做。
  const submitting = fetcher.state !== "idle";

  // action 只返回 data(null)（成功）或错误码。
  const errorCode = payoutErrorCode(fetcher.data);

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

  // 抽屉里的按 Worker 明细（#376 decided 评论）：实付是 line.amount（已扣
  // Recovery），扣回没有时显示「—」；合计只算实付，与历史行的总金额一致。
  const drawerColumns: DataTableColumn<PayoutRow["lines"][number]>[] = [
    {
      key: "workerName",
      header: t(lang, "operator.payouts.drawer.column.worker"),
      render: (line) => line.workerName,
    },
    {
      key: "amount",
      header: t(lang, "operator.payouts.drawer.column.paid"),
      align: "right",
      render: (line) => <Money cents={line.amount} lang={lang} />,
    },
    {
      key: "recovered",
      header: t(lang, "operator.payouts.drawer.column.recovered"),
      align: "right",
      render: (line) =>
        line.recovered === null ? "—" : <Money cents={line.recovered} lang={lang} />,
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
        actions={
          // 网关未接生产（#235 决定 A1）：不渲染执行按钮，提示代替。
          paymentsAvailable ? (
            <div className="flex items-center gap-3">
              {workerCount === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t(lang, "operator.payouts.nothingToPay")}
                </p>
              ) : null}
              <Button
                type="button"
                onClick={() => setConfirmOpen(true)}
                disabled={workerCount === 0}
                loading={submitting}
                loadingLabel={t(lang, "operator.payouts.runLoading")}
              >
                {t(lang, "operator.payouts.run")}
              </Button>
            </div>
          ) : undefined
        }
      />
      {!paymentsAvailable ? (
        <Alert
          tone="info"
          title={t(lang, "operator.payouts.paymentsUnavailable.title")}
        >
          {t(lang, "operator.payouts.paymentsUnavailable.body")}
        </Alert>
      ) : null}
      {errorCode ? (
        <Alert tone="destructive">
          {t(lang, `operator.payouts.error.${errorCode}`)}
        </Alert>
      ) : null}
      {/* 涉及资金的确认（MASTER.md 第 7 节）：正文写明 Worker 数与实付
          总额，确认按钮也是实付——与批次合计同源（planPayout，#375 人工
          决定 2）。有 Recovery 扣回时另列应付与扣回，看得出和统计卡的差。 */}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t(lang, "operator.payouts.confirm.title")}
        confirmLabel={`${t(lang, "operator.payouts.confirm.buttonPrefix")}${formatNzd(payoutTotal, lang)}`}
        cancelLabel={t(lang, "common.ui.cancel")}
        onConfirm={() =>
          // action 要显式给 "."（提交到本路由）：target 传 null 时
          // getFormSubmissionInfo 解析不出 action，POST 根本发不出去
          //（requester.jobs.$jobId.tsx 同款注释）。提交后 fetcher 自动
          // revalidate loader，统计卡与历史表格随之刷新。
          fetcher.submit(null, { method: "post", action: "." })
        }
      >
        <p>
          {t(lang, "operator.payouts.confirm.workers")}
          <span className="font-semibold text-foreground">{workerCount}</span>
        </p>
        {recoveredTotal > 0 ? (
          <>
            <p>
              {t(lang, "operator.payouts.confirm.payableTotal")}
              <span className="font-semibold text-foreground">
                {formatNzd(total, lang)}
              </span>
            </p>
            <p>
              {t(lang, "operator.payouts.confirm.recoveredTotal")}
              <span className="font-semibold text-foreground">
                -{formatNzd(recoveredTotal, lang)}
              </span>
            </p>
          </>
        ) : null}
        <p>
          {t(lang, "operator.payouts.confirm.payPrefix")}
          <span className="font-semibold text-foreground">
            {formatNzd(payoutTotal, lang)}
          </span>
        </p>
      </ConfirmDialog>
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
          onRowClick={setSelected}
          empty={
            <EmptyState
              icon={<Banknote size={24} />}
              title={t(lang, "operator.payouts.empty")}
              description={t(lang, "operator.payouts.emptyDescription")}
            />
          }
        />
      </section>
      {/* 历史行抽屉（#376）：按 Worker 显示实付与扣回；Esc / 关闭按钮 /
          点遮罩都走 dialog 的 close 路径，焦点还回点开的行。 */}
      <Drawer
        open={selected !== null}
        title={t(lang, "operator.payouts.drawer.title")}
        onClose={() => setSelected(null)}
        closeLabel={t(lang, "common.ui.close")}
      >
        {selected ? (
          <div className="flex flex-col gap-3">
            <DataTable
              columns={drawerColumns}
              rows={selected.lines}
              getRowKey={(line) => line.workerId}
              empty={null}
            />
            <p className="flex items-center justify-between border-t border-border pt-3 text-sm font-semibold">
              <span>{t(lang, "operator.payouts.drawer.total")}</span>
              <span className="tabular-nums">
                <Money cents={selected.total} lang={lang} />
              </span>
            </p>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}

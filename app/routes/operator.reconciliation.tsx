// Operator 对账页（#1446 第二片，#1498）：四组对账数据——PAYOUT_PENDING
//（按 Worker 分行，另有总计）、PAIDOUT、Guarantee、Recovery，每组都有
//「账本」「对照」「差异」三列。差异不为 0 的组标红并显示「有差异」；
// Recovery 组另外逐个 Worker 看「未结 < 0」（多扣，#1497）。四组之后另有
// 一组「缺银行账户的待付」（#1448）：只是清单（Worker / 金额，末行合计），
// 列的是留在 PAYABLE、进不了打款批次的应付；没有对照值，不标红。算法在
// app/core/reconciliation.ts（纯函数），这里只查数据、算一次、渲染：每次
// 请求都重新算，Web 进程不存跨请求状态。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader 自己
// requireOperator(request, "finance")（两个 loader 并行执行，见 app/routes.ts）。
import type { ReactNode } from "react";
import { useLoaderData } from "react-router";
import type { Route } from "./+types/operator.reconciliation";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { isDispatchableGuaranteePayout } from "../core/guarantee-refund";
import type { Cents } from "../core/money";
import { getServerMarketplace } from "../core/marketplace.server";
import { reconcile, type ReconRow } from "../core/reconciliation";
import { getServerRepository } from "../db/repository.server";
import { loadUserNames } from "../operator/user-names";
import { guaranteePayoutStatusOf } from "../requester/guarantee-refund";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Alert } from "../ui/alert";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { Money } from "../ui/money";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request, "finance");
  const lang = await getLang(request);
  const commands = commandsFor(user, getServerMarketplace());
  // 查询次数固定（不随 Worker 数增长）：账本、批次行、批次在这里查好，
  // 传给纯函数 reconcile；第四个 previewPayout 固定两次查询（它自己再读
  // 一次账本、读一次银行账户），这里只取「缺银行账户的 Worker id」给
  // reconcile——金额仍取上面那份账本，和其他四组同一份快照（#1448）。
  const [entries, lines, payouts, preview] = await Promise.all([
    commands.getLedger(),
    commands.listPayoutLines(),
    commands.listPayouts(),
    commands.previewPayout(),
  ]);
  // Guarantee 两列口径（#3403）：按赔付分录的 jobId 批量查一次网关退款
  // 结果、一次线下转账登记，查询次数不随赔付工单数增长；状态判断复用
  // 发单方详情页的单条口径（guaranteePayoutStatusOf），core 不 import
  // requester，在这里绑定。jobIds 为空也照常调用（空数组仓库端不查库），
  // 各请求的查询次数保持一致。
  const repo = getServerRepository();
  const jobIds = [
    ...new Set(
      entries
        .filter(isDispatchableGuaranteePayout)
        .map((entry) => entry.jobId)
        .filter((jobId) => jobId !== undefined),
    ),
  ];
  const [outcomes, offlineTransfers] = await Promise.all([
    repo.listGatewayRefundOutcomes(jobIds),
    repo.listGuaranteeOfflineTransfers(jobIds),
  ]);
  // 第三个参数直接传全部批次：PAIDOUT 的对照值要加上老批次（只有 jsonb
  // lines，#1307 之前）的金额；#1308 起新批次的 jsonb lines 是空数组，
  // 明细在批次行里，不会重复计。
  const reconciliation = reconcile(
    entries,
    lines,
    payouts,
    preview.missingBankAccount,
    (entry) => guaranteePayoutStatusOf(entry, outcomes, offlineTransfers),
  );
  // Worker 名的取法（#1689）：displayName → 种子预置名 → id 本身，与
  // 打款页共用 helper，三组的 Worker id 合并去重后一次批量取回。下发的是
  // 名字不是 id。Object.fromEntries 把每个 id 定义成自有属性，叫
  // __proto__ 的 id 也不会落到对象原型上。
  const workerIds = new Set([
    ...reconciliation.payoutPending.byWorker.map((row) => row.workerId),
    ...reconciliation.recovery.overRecovered.map((row) => row.workerId),
    ...reconciliation.missingBankAccount.byWorker.map((row) => row.workerId),
  ]);
  const nameOf = await loadUserNames(repo, workerIds, lang);
  const workerNames = Object.fromEntries(
    [...workerIds].map((workerId) => [workerId, nameOf(workerId)]),
  );
  return { lang, reconciliation, workerNames };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.reconciliation.metaTitle") }];
}

const COLUMN_KEY = {
  worker: "operator.reconciliation.column.worker",
  ledger: "operator.reconciliation.column.ledger",
  expected: "operator.reconciliation.column.expected",
  diff: "operator.reconciliation.column.diff",
  amount: "operator.reconciliation.column.amount",
} as const;

/** PAYOUT_PENDING 表的一行：一位 Worker，或最后一带名字的总计行。 */
type PendingRow = ReconRow & {
  key: string;
  name: string;
  total: boolean;
};

/** 「Worker / 金额」表的一行：多扣的 Worker（「未结 < 0」）、缺银行账户的
 *  待付共用。key 是行标识：Worker 用 id，合计行用 "total"。 */
type WorkerAmountRow = {
  key: string;
  name: string;
  amount: Cents;
  /** 合计行：整行加粗。 */
  total: boolean;
};

/** 差异金额：不为 0 时标红加粗，一眼看到差在哪。 */
function DiffAmount({ cents, lang }: { cents: Cents; lang: Lang }) {
  return (
    <span className={cents === 0 ? undefined : "font-semibold text-destructive"}>
      <Money cents={cents} lang={lang} />
    </span>
  );
}

/** 合计行整行加粗（PAYOUT_PENDING 的总计行、缺银行账户的待付的合计行）。 */
function totalBold(row: { total: boolean }, content: ReactNode): ReactNode {
  return row.total ? <span className="font-semibold">{content}</span> : content;
}

/** 账本里的一位 Worker → 「Worker / 金额」表的一行（显示名由 loader 下发）。 */
function workerAmountRow(workerNames: Record<string, string>) {
  return (row: { workerId: string; amount: Cents }): WorkerAmountRow => ({
    key: row.workerId,
    name: workerNames[row.workerId],
    amount: row.amount,
    total: false,
  });
}

function singleRowKey(): string {
  return "row";
}

/** 每组都有的「账本 / 对照 / 差异」三列；wrap 给 PAYOUT_PENDING 的总计行加粗。 */
function amountColumns<T extends ReconRow>(
  lang: Lang,
  wrap: (row: T, content: ReactNode) => ReactNode = (_row, content) => content,
): DataTableColumn<T>[] {
  return [
    {
      key: "ledger",
      header: t(lang, COLUMN_KEY.ledger),
      align: "right",
      render: (row) => wrap(row, <Money cents={row.ledger} lang={lang} />),
    },
    {
      key: "expected",
      header: t(lang, COLUMN_KEY.expected),
      align: "right",
      render: (row) => wrap(row, <Money cents={row.expected} lang={lang} />),
    },
    {
      key: "diff",
      header: t(lang, COLUMN_KEY.diff),
      align: "right",
      render: (row) => wrap(row, <DiffAmount cents={row.diff} lang={lang} />),
    },
  ];
}

/** 「Worker / 金额」两列：多扣的 Worker、缺银行账户的待付共用；wrap 给
 *  合计行加粗。 */
function workerAmountColumns<T extends { name: string; amount: Cents }>(
  lang: Lang,
  wrap: (row: T, content: ReactNode) => ReactNode = (_row, content) => content,
): DataTableColumn<T>[] {
  return [
    {
      key: "worker",
      header: t(lang, COLUMN_KEY.worker),
      render: (row) => wrap(row, row.name),
    },
    {
      key: "amount",
      header: t(lang, COLUMN_KEY.amount),
      align: "right",
      render: (row) => wrap(row, <Money cents={row.amount} lang={lang} />),
    },
  ];
}

/** 手机卡片列表（#3340）：桌面的 DataTable 包进 hidden md:block（原样
 *  保留），同一批行在 md:hidden 的卡片里再渲染一份——任一视口下两份布局
 *  只看得见一份；「差异」与金额整串不再被裁、也不靠容器横滚。写法同
 *  #3305 的退款登记页。 */
function ReconCardList({ children }: { children: ReactNode }) {
  return <ul className="flex flex-col gap-3 md:hidden">{children}</ul>;
}

/** 手机卡片里的「标签 / 金额」一行（#3340）：标签 min-w-0 可换行，金额
 *  整串不折行也不收缩；不用 truncate——裁掉的正是本票要修的金额。 */
function ReconCardAmountRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="min-w-0 text-sm text-muted-foreground">{label}</dt>
      <dd className="shrink-0 whitespace-nowrap tabular-nums">{children}</dd>
    </div>
  );
}

/** 手机卡片的标题行：Worker 名或「总计」（合计行走 totalBold 加粗，
 *  与桌面表格的 Worker 列同一写法）。 */
function reconCardTitle(row: { name: string; total: boolean }): ReactNode {
  return <div className="min-w-0">{totalBold(row, row.name)}</div>;
}

/** 「账本 / 对照 / 差异」三列的手机卡片内容（#3340）：标签用表格列头
 *  同一个 key，差异走 DiffAmount（非 0 标红），wrap 给总计行加粗。 */
function reconCardAmounts<T extends ReconRow>(
  lang: Lang,
  row: T,
  wrap: (row: T, content: ReactNode) => ReactNode = (_row, content) => content,
): ReactNode {
  return (
    <dl className="mt-2 flex flex-col gap-1.5">
      <ReconCardAmountRow label={t(lang, COLUMN_KEY.ledger)}>
        {wrap(row, <Money cents={row.ledger} lang={lang} />)}
      </ReconCardAmountRow>
      <ReconCardAmountRow label={t(lang, COLUMN_KEY.expected)}>
        {wrap(row, <Money cents={row.expected} lang={lang} />)}
      </ReconCardAmountRow>
      <ReconCardAmountRow label={t(lang, COLUMN_KEY.diff)}>
        {wrap(row, <DiffAmount cents={row.diff} lang={lang} />)}
      </ReconCardAmountRow>
    </dl>
  );
}

/** 「Worker / 金额」两列的手机卡片内容（#3340）：多扣的 Worker、缺银行
 *  账户的待付共用；合计行标题与金额都加粗。 */
function workerAmountCard(lang: Lang, row: WorkerAmountRow): ReactNode {
  return (
    <Card>
      {reconCardTitle(row)}
      <dl className="mt-2 flex flex-col gap-1.5">
        <ReconCardAmountRow label={t(lang, COLUMN_KEY.amount)}>
          {totalBold(row, <Money cents={row.amount} lang={lang} />)}
        </ReconCardAmountRow>
      </dl>
    </Card>
  );
}

/** 一组：卡片 + 标题。hasDiff 为真时边框和标题标红，并给出「有差异」；
 *  缺银行账户的待付只是清单、没有对照值，不传。 */
function ReconGroup({
  title,
  hasDiff = false,
  lang,
  children,
}: {
  title: string;
  hasDiff?: boolean;
  lang: Lang;
  children: ReactNode;
}) {
  return (
    <Card className={hasDiff ? "border-destructive" : undefined}>
      <CardHeader>
        <CardTitle className={hasDiff ? "text-destructive" : undefined}>
          {title}
        </CardTitle>
      </CardHeader>
      {hasDiff ? (
        <div className="mt-3">
          <Alert tone="destructive">
            {t(lang, "operator.reconciliation.hasDiff")}
          </Alert>
        </div>
      ) : null}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </Card>
  );
}

export default function OperatorReconciliationPage() {
  const { lang, reconciliation, workerNames } = useLoaderData<typeof loader>();
  const { payoutPending, paidOut, guarantee, recovery, missingBankAccount } =
    reconciliation;

  // PAYOUT_PENDING：总计和逐个 Worker 的行，任一有差异就算有差异。两位
  // Worker 的差异可能在总计里相抵（总计是 0），按 Worker 列出来就是为了
  // 看出差在谁身上。
  const payoutPendingHasDiff =
    payoutPending.total.diff !== 0 ||
    payoutPending.byWorker.some((row) => row.diff !== 0);
  // Recovery：守恒式之外还要看多扣的 Worker——一个人的多扣会抵掉另一个
  // 人的欠款，守恒式对得上也发现不了（#1497）。
  const recoveryHasDiff =
    recovery.diff !== 0 || recovery.overRecovered.length > 0;

  // 待转账的每位 Worker 一行，总计放最后一行。
  const pendingRows: PendingRow[] = [
    ...payoutPending.byWorker.map((row) => ({
      key: row.workerId,
      name: workerNames[row.workerId],
      total: false,
      ledger: row.ledger,
      expected: row.expected,
      diff: row.diff,
    })),
    {
      key: "total",
      name: t(lang, "operator.reconciliation.total"),
      total: true,
      ledger: payoutPending.total.ledger,
      expected: payoutPending.total.expected,
      diff: payoutPending.total.diff,
    },
  ];
  const pendingColumns: DataTableColumn<PendingRow>[] = [
    {
      key: "worker",
      header: t(lang, COLUMN_KEY.worker),
      render: (row) => totalBold(row, row.name),
    },
    ...amountColumns<PendingRow>(lang, totalBold),
  ];

  // 多扣的 Worker：一人一行，不加粗。
  const overRecoveredRows: WorkerAmountRow[] = recovery.overRecovered.map(
    workerAmountRow(workerNames),
  );

  // 缺银行账户的待付：每位 Worker 一行，有行时末尾加合计；没有行时表格
  // 显示空状态，不出合计行。
  const missingBankAccountRows: WorkerAmountRow[] = [
    ...missingBankAccount.byWorker.map(workerAmountRow(workerNames)),
  ];
  if (missingBankAccount.byWorker.length > 0) {
    missingBankAccountRows.push({
      key: "total",
      name: t(lang, "operator.reconciliation.total"),
      amount: missingBankAccount.total,
      total: true,
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.reconciliation.title")}
        description={t(lang, "operator.reconciliation.description")}
      />
      <ReconGroup
        title={t(lang, "operator.reconciliation.group.payoutPending")}
        hasDiff={payoutPendingHasDiff}
        lang={lang}
      >
        <div className="hidden md:block">
          <DataTable
            columns={pendingColumns}
            rows={pendingRows}
            getRowKey={(row) => row.key}
            empty={null}
          />
        </div>
        <ReconCardList>
          {pendingRows.map((row) => (
            <li key={row.key}>
              <Card>
                {reconCardTitle(row)}
                {reconCardAmounts(lang, row, totalBold)}
              </Card>
            </li>
          ))}
        </ReconCardList>
      </ReconGroup>
      <ReconGroup
        title={t(lang, "operator.reconciliation.group.paidOut")}
        hasDiff={paidOut.diff !== 0}
        lang={lang}
      >
        <div className="hidden md:block">
          <DataTable
            columns={amountColumns(lang)}
            rows={[paidOut]}
            getRowKey={singleRowKey}
            empty={null}
          />
        </div>
        <ReconCardList>
          <li>
            <Card>{reconCardAmounts(lang, paidOut)}</Card>
          </li>
        </ReconCardList>
        {/* 说明放在表格下方、用弱化的文字：它解释的是历史数据，不是当前的问题。 */}
        <p className="text-sm text-muted-foreground">
          {t(lang, "operator.reconciliation.paidOutNote")}
        </p>
      </ReconGroup>
      <ReconGroup
        title={t(lang, "operator.reconciliation.group.guarantee")}
        hasDiff={guarantee.diff !== 0}
        lang={lang}
      >
        <div className="hidden md:block">
          <DataTable
            columns={amountColumns(lang)}
            rows={[guarantee]}
            getRowKey={singleRowKey}
            empty={null}
          />
        </div>
        <ReconCardList>
          <li>
            <Card>{reconCardAmounts(lang, guarantee)}</Card>
          </li>
        </ReconCardList>
        {/* 已赔付给发单方合计（#3039）：赔付和 Recovery 等额配对记账，上面
            的差异恒为 0，财务从这两行读平台垫付退回了多少、其中多少还悬着
            （#3335）：赔付和 Recovery 等额配对记账，只是展示，不进 hasDiff、
            不标红。 */}
        <dl className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.reconciliation.guarantee.refundedToRequesters")}
            </dt>
            <dd>
              <Money cents={guarantee.refundedToRequesters} lang={lang} />
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.reconciliation.guarantee.pendingToRequesters")}
            </dt>
            <dd>
              <Money cents={guarantee.pendingToRequesters} lang={lang} />
            </dd>
          </div>
        </dl>
      </ReconGroup>
      <ReconGroup
        title={t(lang, "operator.reconciliation.group.recovery")}
        hasDiff={recoveryHasDiff}
        lang={lang}
      >
        <div className="hidden md:block">
          <DataTable
            columns={amountColumns(lang)}
            rows={[recovery]}
            getRowKey={singleRowKey}
            empty={null}
          />
        </div>
        <ReconCardList>
          <li>
            <Card>{reconCardAmounts(lang, recovery)}</Card>
          </li>
        </ReconCardList>
        {recovery.overRecovered.length > 0 ? (
          <div className="flex flex-col gap-2">
            <div>
              <h3 className="text-sm font-semibold">
                {t(lang, "operator.reconciliation.overRecovered.title")}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(lang, "operator.reconciliation.overRecovered.description")}
              </p>
            </div>
            <div className="hidden md:block">
              <DataTable
                columns={workerAmountColumns(lang)}
                rows={overRecoveredRows}
                getRowKey={(row) => row.key}
                empty={null}
              />
            </div>
            <ReconCardList>
              {overRecoveredRows.map((row) => (
                <li key={row.key}>{workerAmountCard(lang, row)}</li>
              ))}
            </ReconCardList>
          </div>
        ) : null}
      </ReconGroup>
      {/* 只是清单：金额留在 PAYABLE、没有对照值，所以不接 hasDiff。说明放在
          表格上方——空状态下也要看得懂这一组列的是什么。 */}
      <ReconGroup
        title={t(lang, "operator.reconciliation.group.missingBankAccount")}
        lang={lang}
      >
        <p className="text-sm text-muted-foreground">
          {t(lang, "operator.reconciliation.missingBankAccount.description")}
        </p>
        <div className="hidden md:block">
          <DataTable
            columns={workerAmountColumns<WorkerAmountRow>(lang, totalBold)}
            rows={missingBankAccountRows}
            getRowKey={(row) => row.key}
            empty={t(lang, "operator.reconciliation.missingBankAccount.empty")}
          />
        </div>
        {missingBankAccountRows.length === 0 ? (
          // 空态只补手机这一份文案：桌面那份在表格的空态行里（md 以上
          // 可见），手机看不到 hidden 容器里的那份；任一视口只看得见一份。
          <p className="text-sm text-muted-foreground md:hidden">
            {t(lang, "operator.reconciliation.missingBankAccount.empty")}
          </p>
        ) : (
          <ReconCardList>
            {missingBankAccountRows.map((row) => (
              <li key={row.key}>{workerAmountCard(lang, row)}</li>
            ))}
          </ReconCardList>
        )}
      </ReconGroup>
    </div>
  );
}

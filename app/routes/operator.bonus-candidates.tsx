// Operator Bonus 候选名单页（#2871，UAT 第四轮 Q5）：财务 Operator 按月
// 查看符合当月 5 条默认条件的 Worker（计算是 #2818 的
// loadBonusCandidates，入口来自打款页页头的链接）。页头是入选人数与三项
// 合计，下方表格逐行展示；月份用 GET 表单选择（默认 NZ 上一个自然月，
// 可选当月与往前 12 个月），「导出 CSV」整页跳到资源路由下载。名单只是
// 参考：金额由财务决定、不按单自动算（ADR 0004 边界 2），页面不给建议
// 金额；每行的「发放 Bonus」链接归 #2872。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader 自己
// requireOperator(request, "finance")（两个 loader 并行执行，见
// app/routes.ts）。月份是查询参数来的不可信输入：不合法（含多值时的
// 首个）回落到默认月份，页面不 400——看默认名单总比报错有用；CSV 路由
// 对非法月份才返回 400（导出的文件要和页面上看到的一致，宁可拒绝）。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/operator.bonus-candidates";

import { requireOperator } from "../auth/session.server";
import {
  bonusMonthOptions,
  defaultBonusMonth,
  parseBonusMonth,
  type BonusCandidatesTotals,
} from "../core/bonus-candidates";
import { loadBonusCandidates } from "../operator/bonus-candidates.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Select } from "../ui/field";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatCard } from "../ui/stat-card";

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request, "finance");
  const lang = await getLang(request);
  const now = new Date();
  const month =
    parseBonusMonth(new URL(request.url).searchParams.get("month"), now) ??
    defaultBonusMonth(now);
  const { rows, totals } = await loadBonusCandidates(month, now, lang);
  return { lang, month, options: bonusMonthOptions(now), rows, totals };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData.lang, "operator.bonusCandidates.metaTitle") },
  ];
}

// rows 的形状即 loadBonusCandidates 的 BonusCandidateRow（loader 透传），
// 组件不重新定义一份。
type CandidateRow = Awaited<
  ReturnType<typeof loadBonusCandidates>
>["rows"][number];

function summaryCards(lang: Lang, totals: BonusCandidatesTotals) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <StatCard
        label={t(lang, "operator.bonusCandidates.summary.workers")}
        value={totals.workers}
      />
      <StatCard
        label={t(lang, "operator.bonusCandidates.summary.completed")}
        value={totals.completedCount}
      />
      <StatCard
        label={t(lang, "operator.bonusCandidates.summary.jobPriceTotal")}
        value={<Money cents={totals.jobPriceTotal} lang={lang} />}
      />
      <StatCard
        label={t(lang, "operator.bonusCandidates.summary.serviceFeeTotal")}
        value={<Money cents={totals.serviceFeeTotal} lang={lang} />}
      />
    </div>
  );
}

export default function OperatorBonusCandidatesPage() {
  const { lang, month, options, rows, totals } =
    useLoaderData<typeof loader>();

  const columns: DataTableColumn<CandidateRow>[] = [
    {
      key: "worker",
      header: t(lang, "operator.bonusCandidates.column.worker"),
      render: (row) => row.displayName,
    },
    {
      key: "tier",
      header: t(lang, "operator.bonusCandidates.column.tier"),
      render: (row) => t(lang, `operator.tiers.tier.${row.tier}`),
    },
    {
      key: "reliability",
      header: t(lang, "operator.bonusCandidates.column.reliability"),
      align: "right",
      render: (row) => row.reliabilityScore,
    },
    {
      key: "completed",
      header: t(lang, "operator.bonusCandidates.column.completed"),
      align: "right",
      render: (row) => row.completedCount,
    },
    {
      key: "jobPriceTotal",
      header: t(lang, "operator.bonusCandidates.column.jobPriceTotal"),
      align: "right",
      render: (row) => <Money cents={row.jobPriceTotal} lang={lang} />,
    },
    {
      key: "serviceFeeTotal",
      header: t(lang, "operator.bonusCandidates.column.serviceFeeTotal"),
      align: "right",
      render: (row) => <Money cents={row.serviceFeeTotal} lang={lang} />,
    },
    {
      key: "actions",
      header: t(lang, "operator.bonusCandidates.column.actions"),
      render: (row) => {
        // 每行的「发放 Bonus」入口（#2872）：跳到打款页的发放表单，
        // workerId 与按所选月份拼好的原因经 URLSearchParams 编码（空格
        // 成 +，打款页 searchParams 还原），hash 直达表单；金额不预填
        //（ADR 0004 边界 2）。打款页对参数自行清洗，不合法不预填。
        const reason = t(lang, "operator.bonusCandidates.reason")
          .split("{month}")
          .join(month);
        return (
          <Button
            as="link"
            to={`/operator/payouts?${new URLSearchParams({
              workerId: row.workerId,
              reason,
            })}#grant-bonus`}
          >
            {t(lang, "operator.bonusCandidates.grant")}
          </Button>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.bonusCandidates.title")}
        description={t(lang, "operator.bonusCandidates.description")
          .split("{month}")
          .join(month)}
        actions={
          // 普通的整页请求：资源路由没有组件，走客户端路由拿不到文件
          //（写法同批次明细页的付款文件下载）。
          <Button
            as="link"
            to={`/operator/bonus-candidates/csv?month=${month}`}
            variant="secondary"
            reloadDocument
            download
          >
            {t(lang, "operator.bonusCandidates.exportCsv")}
          </Button>
        }
      />
      {summaryCards(lang, totals)}
      {/* 月份选择是 GET 表单：只筛数据、没有副作用，不需要同源检查。 */}
      <div className="flex flex-wrap items-end gap-3">
        <form
          method="get"
          action="/operator/bonus-candidates"
          className="flex items-end gap-3"
        >
          <Field label={t(lang, "operator.bonusCandidates.month")}>
            {(control) => (
              <Select
                name="month"
                defaultValue={month}
                className="w-40"
                {...control}
              >
                {options.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Button type="submit">
            {t(lang, "operator.bonusCandidates.monthView")}
          </Button>
        </form>
      </div>
      <DataTable
        columns={columns}
        rows={[...rows]}
        getRowKey={(row) => row.workerId}
        empty={t(lang, "operator.bonusCandidates.empty")
          .split("{month}")
          .join(month)}
      />
    </div>
  );
}

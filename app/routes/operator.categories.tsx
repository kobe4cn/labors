// Category 列表页（#179，只读列表；#180 起每行链接到编辑页）：按
// sortOrder 列出全部 Category（含停用），名称随界面语言、金额走
// formatNzd、费率拼接走 formatServiceFeeRate。跟随全局的 Category 显示
// 全局当前生效的 Service Fee（#3028，读取时解析，不缓存——Web 多实例
// 约定），库里的 serviceFeeRate 只是单独设置时的回填值。本页不导出
// action，修改在 /operator/categories/:categoryId。权限门禁走
// requireOperator（两种权限都放行）；布局 loader 挡一次，这里自己再挡
// 一次（loader 并行执行）。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.categories";

import { effectiveFeeRates } from "../core/fee-rates";
import { effectiveServiceFeeRateOf } from "../core/category";
import { requireOperator } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { categoryDisplayName, t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { formatServiceFeeRate } from "../i18n/service-fee-format";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的行：展示串（名称、金额、费率、状态）已在服务端拼好。 */
type CategoryRow = {
  id: string;
  sortOrder: number;
  name: string;
  callOutFee: string;
  minPhotos: number;
  warrantyDays: number;
  /** 跟随全局时取全局当前生效的费率，单独设置时取自己的费率。 */
  serviceFee: string;
  /** 跟随全局标记：渲染处在显示上加上「跟随全局（当前 …）」。 */
  feeFollowsGlobal: boolean;
  evidenceType: string;
  priceGuide: string;
  status: string;
};

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [categories, globalRates] = await Promise.all([
    repo.listCategories(),
    effectiveFeeRates(await repo.listFeeRateSchedules(), new Date()),
  ]);
  const rows: CategoryRow[] = categories.map((category) => ({
    id: category.id,
    sortOrder: category.sortOrder,
    name: categoryDisplayName(lang, category),
    callOutFee: formatNzd(category.callOutFee, lang),
    minPhotos: category.minPhotos,
    warrantyDays: category.warrantyDays,
    serviceFee: formatServiceFeeRate(
      effectiveServiceFeeRateOf(category, globalRates),
      lang,
    ),
    feeFollowsGlobal: category.feeFollowsGlobal === true,
    evidenceType: t(lang, `operator.evidence.${category.evidenceType}`),
    priceGuide:
      category.priceGuide === undefined
        ? "—"
        : `${formatNzd(category.priceGuide.min, lang)} – ${formatNzd(category.priceGuide.max, lang)}`,
    status: t(
      lang,
      category.active ? "category.status.active" : "category.status.inactive",
    ),
  }));
  return { lang, rows };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.categories.metaTitle") }];
}

export default function OperatorCategoriesPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<CategoryRow>[] = [
    {
      key: "name",
      header: t(lang, "operator.categories.column.name"),
      render: (row) => <span className="font-medium">{row.name}</span>,
    },
    {
      key: "callOutFee",
      header: t(lang, "operator.categories.column.callOutFee"),
      align: "right",
      render: (row) => <span className="whitespace-nowrap">{row.callOutFee}</span>,
    },
    {
      key: "minPhotos",
      header: t(lang, "operator.categories.column.minPhotos"),
      align: "right",
      render: (row) => row.minPhotos,
    },
    {
      key: "warrantyDays",
      header: t(lang, "operator.categories.column.warrantyDays"),
      align: "right",
      render: (row) => row.warrantyDays,
    },
    {
      key: "serviceFee",
      header: t(lang, "operator.categories.column.serviceFee"),
      align: "right",
      render: (row) =>
        // 跟随全局的显示「跟随全局（当前 …）」：全局当前生效值由 loader
        // 下发，库里残留的列值不透出（#3028）。t() 没有插值，{rate} 由
        // split/join 填（同 operator.jobs.$jobId 的 {amount}）。
        row.feeFollowsGlobal ? (
          <span className="whitespace-nowrap">
            {t(lang, "operator.categories.serviceFee.followsGlobal")
              .split("{rate}")
              .join(row.serviceFee)}
          </span>
        ) : (
          <span className="whitespace-nowrap">{row.serviceFee}</span>
        ),
    },
    {
      key: "evidenceType",
      header: t(lang, "operator.categories.column.evidenceType"),
      render: (row) => row.evidenceType,
    },
    {
      key: "priceGuide",
      header: t(lang, "operator.categories.column.priceGuide"),
      align: "right",
      render: (row) => <span className="whitespace-nowrap">{row.priceGuide}</span>,
    },
    {
      key: "status",
      header: t(lang, "operator.categories.column.status"),
      render: (row) => row.status,
    },
    {
      key: "edit",
      header: t(lang, "operator.categories.column.edit"),
      render: (row) => (
        <Link
          to={`/operator/categories/${row.id}`}
          className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
        >
          {t(lang, "operator.categories.edit")}
        </Link>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.categories.title")}
        description={t(lang, "operator.categories.description")}
        actions={
          // 入口链接：写法同行内 Edit 链接（#338）。「新增」文案复用新增页
          // 标题键（#365）；「Tier 规则」指向 /operator/tiers（#485），文案键
          // #603 已加，不另加 i18n 键；「开放阶段」指向 /operator/open-phases
          //（#737，侧栏不另加项：非 payouts 路径都高亮成 config）。
          <>
            <Link
              to="/operator/categories/new"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.categoryNew.title")}
            </Link>
            <Link
              to="/operator/tiers"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.tiers.navLink")}
            </Link>
            <Link
              to="/operator/open-phases"
              className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
            >
              {t(lang, "operator.openPhases.navLink")}
            </Link>
          </>
        }
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={t(lang, "operator.categories.empty")}
      />
    </div>
  );
}

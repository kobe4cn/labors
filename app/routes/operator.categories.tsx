// Category 列表页（#179，只读列表；#180 起每行链接到编辑页）：按
// sortOrder 列出全部 Category（含停用），名称随界面语言、金额走
// formatNzd、费率拼接走 formatServiceFeeRate。本页不导出 action，修改
// 在 /operator/categories/:categoryId。权限门禁走 requireOperator（两种
// 权限都放行）；布局 loader 挡一次，这里自己再挡一次（loader 并行执行）。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.categories";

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
  serviceFee: string;
  evidenceType: string;
  priceGuide: string;
  status: string;
};

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request);
  const lang = await getLang(request);
  const categories = await getServerRepository().listCategories();
  const rows: CategoryRow[] = categories.map((category) => ({
    id: category.id,
    sortOrder: category.sortOrder,
    name: categoryDisplayName(lang, category),
    callOutFee: formatNzd(category.callOutFee, lang),
    minPhotos: category.minPhotos,
    warrantyDays: category.warrantyDays,
    serviceFee: formatServiceFeeRate(category.serviceFeeRate, lang),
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
      render: (row) => <span className="whitespace-nowrap">{row.serviceFee}</span>,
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

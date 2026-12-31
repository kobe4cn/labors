// Category 列表页（#179，只读列表；#180 起每行链接到编辑页）：按
// sortOrder 列出全部 Category（含停用），名称随界面语言、金额走
// formatNzd、费率拼接走 formatServiceFeeRate。跟随全局的 Category 显示
// 全局当前生效的 Service Fee（#3028，读取时解析，不缓存——Web 多实例
// 约定），库里的 serviceFeeRate 只是单独设置时的回填值。「不收」
//（#3480，#3426 方案 A：单独设置 0/0 不带跟随标记）的服务费列显示
// 「不收」，不显示 0% + NZ$0.00；跟随全局且全局本身 0/0 的仍按跟随全局
// 显示。支付手续费列
//（#3046）同理按实际生效值下发：effectivePaymentFeeRateOf 解析三种覆盖
// 模式——跟随全局套「跟随全局（当前 …）」，off 显示不收，custom 显示
// 自己的费率；库里 payment_fee_* 列只是 custom 模式的回填值。本页不导出
// action，修改在 /operator/categories/:categoryId。权限门禁走
// requireOperator（两种权限都放行）；布局 loader 挡一次，这里自己再挡
// 一次（loader 并行执行）。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.categories";

import { effectiveFeeRates } from "../core/fee-rates";
import {
  effectivePaymentFeeRateOf,
  effectiveServiceFeeRateOf,
} from "../core/category";
import { requireOperator } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { categoryDisplayName, t, type Lang, type MessageKey } from "../i18n";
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
  /** 「不收」（#3480，#3426 方案 A）：单独设置（不带跟随标记）且费率
   * 0/0 的行，服务费列显示「不收」而不是 0% + NZ$0.00。跟随全局的不算
   * （全局本身 0/0 时仍按跟随全局显示）。 */
  serviceFeeOff: boolean;
  /** 实际生效的支付手续费（#3046）：跟随全局时取全局当前生效值，custom
   * 取自己的费率，off 恒为 0/0（不读库里的费率列）。 */
  paymentFee: string;
  /** 支付手续费覆盖模式（#3046）：渲染按它选择显示写法（没有键 = 跟随
   * 全局，与 feeFollowsGlobal 方向相反）。 */
  paymentFeeMode: "global" | "custom" | "off";
  evidenceType: string;
  /** Completion evidence 的短标签（#3383）：完整标签在 evidenceType，
   * 放单元格 title。 */
  evidenceShort: string;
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
    // 「不收」判断（#3480）：与 effectiveServiceFeeRateOf 的「没有键 =
    // 单独设置」口径一致——只有单独设置且 0/0 才是「不收」；跟随全局的
    // 即使全局本身 0/0 也不算（仍按跟随全局显示）。
    serviceFeeOff:
      category.feeFollowsGlobal !== true &&
      category.serviceFeeRate.bps === 0 &&
      category.serviceFeeRate.fixed === 0,
    paymentFee: formatServiceFeeRate(
      effectivePaymentFeeRateOf(category, globalRates),
      lang,
    ),
    paymentFeeMode: category.paymentFeeMode ?? "global",
    evidenceType: t(lang, `operator.evidence.${category.evidenceType}`),
    evidenceShort: t(
      lang,
      `operator.categories.evidenceShort.${category.evidenceType}`,
    ),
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

/** 跟随全局的费率单元格（#3383 缩短显示）：只显示「Global · {rate}」让
 * 1440 宽下不用横向滚动，title 放原来的整句「Follows global (currently
 * {rate})」，完整说明不丢。t() 没有插值，{rate} 由 split/join 填（同
 * operator.jobs.$jobId 的 {amount}）；fullKey 用各自列的 followsGlobal 键
 * （中英文案当前相同，但键分开）。
 *
 * 「Global ·」与费率各自 nowrap，中间留一个可折行的空格：列宽够时一行，
 * 不够时在两段之间折成两行（不会在费率中间断开）。这样两列费率的最小
 * 宽度只到费率本身，1440 宽下让出的宽度留给分类名列在两行内放下全名
 * （#3383 验收复看：名称列只剩约 120px 时长名称被 clamp 截成省略号）。 */
function FollowsGlobalFee({
  rate,
  fullKey,
  lang,
}: {
  rate: string;
  fullKey: MessageKey;
  lang: Lang;
}) {
  const [prefix = "", suffix = ""] = t(
    lang,
    "operator.categories.feeFollowsGlobalShort",
  ).split("{rate}");
  return (
    <span title={t(lang, fullKey).split("{rate}").join(rate)}>
      <span className="whitespace-nowrap">{prefix.trimEnd()}</span>{" "}
      <span className="whitespace-nowrap">
        {rate}
        {suffix}
      </span>
    </span>
  );
}

export default function OperatorCategoriesPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<CategoryRow>[] = [
    {
      key: "name",
      header: t(lang, "operator.categories.column.name"),
      // 分类名最多 2 行（#3383）：其余列都 nowrap，自动布局下名称列是
      // 唯一能折行的列，1440 宽被压成 3～5 行；clamp 到 2 行守住上限，
      // 完整名称放 title，编辑页仍可见全文。宽屏再给 min-w-48：不然名称
      // 列只剩约 120px，长名称（如「Exterior / water-blast / window
      // washing」）两行放不下被截成省略号；窄屏表格本来就横滚，不加。
      render: (row) => (
        <span className="font-medium line-clamp-2 lg:min-w-48" title={row.name}>
          {row.name}
        </span>
      ),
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
      render: (row) => {
        // 「不收」（#3480）：单独设置 0/0 显示「不收」（照编辑页费率修改
        // 记录同款文案键，不用支付手续费的 notCharged——后者是「平台承担」
        // 的另一种说法）；计费不变（0/0 本来就是 0 元）。
        if (row.serviceFeeOff) {
          return (
            <span className="whitespace-nowrap">
              {t(lang, "operator.categoryEdit.feeMode.off")}
            </span>
          );
        }
        // 跟随全局的显示短文案「Global · …」（#3383），整句放 title：
        // 全局当前生效值由 loader 下发，库里残留的列值不透出（#3028）。
        if (!row.feeFollowsGlobal) {
          return <span className="whitespace-nowrap">{row.serviceFee}</span>;
        }
        return (
          <FollowsGlobalFee
            rate={row.serviceFee}
            fullKey="operator.categories.serviceFee.followsGlobal"
            lang={lang}
          />
        );
      },
    },
    {
      key: "paymentFee",
      header: t(lang, "operator.categories.column.paymentFee"),
      align: "right",
      render: (row) => {
        // 实际生效的支付手续费（#3046）：按模式显示（议题 sandcastle:decided
        // 评论）——只有 off 显示 notCharged，custom 设成 0/0 或全局本身 0/0
        // 时照常显示 0% + NZ$0.00；{rate} 由 split/join 填（t 没有插值）。
        // global 的缩短显示与整句 title 同 Service Fee 列（#3383）；
        // off / custom 够短，不需要 title。
        if (row.paymentFeeMode === "global") {
          return (
            <FollowsGlobalFee
              rate={row.paymentFee}
              fullKey="operator.categories.paymentFee.followsGlobal"
              lang={lang}
            />
          );
        }
        return (
          <span className="whitespace-nowrap">
            {row.paymentFeeMode === "off"
              ? t(lang, "operator.feeRates.notCharged")
              : row.paymentFee}
          </span>
        );
      },
    },
    {
      key: "evidenceType",
      header: t(lang, "operator.categories.column.evidenceType"),
      // 短标签 + title 完整标签（#3383）：「Pickup + delivery photos」
      // 这类完整标签在 1440 宽下折行；截断由 DataTable 的 truncate 选项
      // 统一做（#3645），1440 下不再把表撑宽。
      truncate: true,
      title: (row) => row.evidenceType,
      render: (row) => row.evidenceShort,
    },
    {
      key: "priceGuide",
      // 1440 宽下这三列曾被挤到折行（#3306）：表头与内容都单行。
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.categories.column.priceGuide")}
        </span>
      ),
      align: "right",
      render: (row) => <span className="whitespace-nowrap">{row.priceGuide}</span>,
    },
    {
      key: "status",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.categories.column.status")}
        </span>
      ),
      render: (row) => (
        <span className="whitespace-nowrap">{row.status}</span>
      ),
    },
    {
      key: "edit",
      header: (
        <span className="whitespace-nowrap">
          {t(lang, "operator.categories.column.edit")}
        </span>
      ),
      render: (row) => (
        <Link
          to={`/operator/categories/${row.id}`}
          className="inline-flex min-h-11 whitespace-nowrap items-center font-medium text-primary hover:underline"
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
        // 末列 Edit 固定在右（#3645 LAY-022）：内容超宽表格内部横滚时，
        // 编辑入口始终可见。
        stickyLastColumn
      />
    </div>
  );
}

// /operator/jobs（#839，运营人工核对 1a）：运营后台的只读 Job 列表，
// 供人工核对（背景见 #612 的「用户决定（2026-12-12）」）。按页列出
// Job（STR-015：?page= 服务端分页，每页 50 条，筛选和排序在
// Repository 里做）、按 publishedAt 倒序，?status= 按白名单筛选
// （all / open / inProgress，非法值回落 all，规则在
// app/operator/job-rows.ts）。标题链到详情页（#706，运营人工核对
// 2/3）。普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；
// 布局 loader 虽然也调了 requireOperator，但两个 loader 并行执行，
// 本页必须自己挡。地址只下发 suburb / city（#203），Category 名称、
// 时间窗在服务端拼好再下发。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.jobs";

import { requireOperator } from "../auth/session.server";
import { currentAssignmentForRow } from "../core/marketplace/current-assignment-for-row";
import { getServerDisputes } from "../core/marketplace.server";
import type { JobStatus } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { categoryDisplayName, t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import {
  operatorJobRows,
  parseStatusFilter,
  type OperatorJobFilter,
} from "../operator/job-rows";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { clampPage, parsePage, Pager } from "../ui/pager";
import { StatusBadge } from "../ui/status-badge";

/** loader 下发给组件的行：Category、地点、时间窗、价格都已在服务端拼好。 */
type Row = {
  id: string;
  title: string;
  category: string;
  location: string;
  timeWindow: string;
  price: string;
  status: JobStatus | "disputed" | "disputeResolved";
  hasWorker: boolean;
};

const FILTERS: readonly OperatorJobFilter[] = ["all", "open", "inProgress"];

/** 每页条数（STR-015）：压测修前全量下发 1 万单约 25MB，收窄到一页。 */
const OPERATOR_JOBS_PAGE_SIZE = 50;

/** 翻页链接：保留当前筛选；page=1 / all 不写进 URL，保持链接最短。 */
function jobsPageHref(filter: OperatorJobFilter, page: number): string {
  const params = new URLSearchParams();
  if (filter !== "all") {
    params.set("status", filter);
  }
  if (page > 1) {
    params.set("page", String(page));
  }
  const query = params.toString();
  return query === "" ? "/operator/jobs" : `/operator/jobs?${query}`;
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能核对（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const url = new URL(request.url);
  const filter = parseStatusFilter(url.searchParams.get("status"));
  const requestedPage = parsePage(url.searchParams.get("page"));
  const [first, categories] = await Promise.all([
    repo.listOperatorJobsPage({
      filter,
      limit: OPERATOR_JOBS_PAGE_SIZE,
      offset: (requestedPage - 1) * OPERATOR_JOBS_PAGE_SIZE,
    }),
    repo.listCategories(),
  ]);
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页再取一次；页码
  // 以压回后的值为准，链接、高亮才和数据对得上。
  const page =
    first.jobs.length === 0 && first.total > 0
      ? clampPage(requestedPage, first.total, OPERATOR_JOBS_PAGE_SIZE)
      : requestedPage;
  const current =
    page === requestedPage
      ? first
      : await repo.listOperatorJobsPage({
          filter,
          limit: OPERATOR_JOBS_PAGE_SIZE,
          offset: (page - 1) * OPERATOR_JOBS_PAGE_SIZE,
        });
  // 库里已按 filter 筛过，这里再过一遍结果不变：operatorJobRows 还负责
  // hasWorker 等派生字段，保持口径一致。
  // Dispute 结案徽章（#3654，#3641 拆 4）：disputed 行按详情页同一口径
  // 显示 In dispute / Resolved，不再显示 Job 停留的 Grabbed。只挑本页
  // disputed 行的当前 Assignment id（列表与详情页口径不同，必须用
  // currentAssignmentForRow，#2661），一次批量查回（#1101：调用次数不随
  // 行数、全表 Assignment / Dispute 数增长）；没有 disputed 行也照调、
  // 传空数组，store 不查库。
  const resolvedAssignmentIds = await getServerDisputes().resolvedAssignmentIds(
    current.jobs.flatMap((job) => {
      const assignment = currentAssignmentForRow(job, current.assignments);
      return assignment?.status === "disputed" ? [assignment.id] : [];
    }),
  );
  const rows = operatorJobRows(
    current.jobs,
    current.assignments,
    filter,
    resolvedAssignmentIds,
  );
  // Category 显示名要查列表：Map 只在本次请求里建，不进模块级缓存
  //（多实例部署）。
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const serialized: Row[] = rows.map((row) => ({
    id: row.id,
    title: row.title,
    category:
      row.categoryId === undefined
        ? t(lang, "operator.jobs.noCategory")
        : categoryDisplayName(
            lang,
            categoryById.get(row.categoryId) ?? { id: row.categoryId },
          ),
    // suburb / city 都可能缺失：各取现有者拼接，都没有时显示占位。
    location:
      [row.addressSuburb, row.addressCity].filter(Boolean).join(", ") || "—",
    // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发。
    timeWindow: formatTimeWindow(row.timeWindow, lang),
    price: formatNzd(row.price, lang),
    status: row.status,
    hasWorker: row.hasWorker,
  }));
  return {
    lang,
    filter,
    rows: serialized,
    page,
    total: current.total,
    pageSize: OPERATOR_JOBS_PAGE_SIZE,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.jobs.metaTitle") }];
}

export default function OperatorJobsPage() {
  const { lang, filter, rows, page, total, pageSize } =
    useLoaderData<typeof loader>();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "title",
      header: t(lang, "operator.jobs.column.title"),
      // 标题链到详情页（#706）：运营从列表点进详情打电话核对。长标题
      // （#3672）单行截断、悬停看全文：标题上限 120 字，不折行的长单词
      // 会把 min-content 列宽撑到表溢出 1440 视口。
      truncate: true,
      title: (row) => row.title,
      render: (row) => (
        <Link
          to={`/operator/jobs/${row.id}`}
          className="font-medium text-primary hover:underline"
        >
          {row.title}
        </Link>
      ),
    },
    {
      key: "category",
      header: t(lang, "operator.jobs.column.category"),
      render: (row) => row.category,
    },
    {
      key: "location",
      header: t(lang, "operator.jobs.column.location"),
      // 地址长文本同标题（#3672）：suburb / city 拼出来的串不折行时把表
      // 撑宽，截断悬停看全文。
      truncate: true,
      title: (row) => row.location,
      render: (row) => row.location,
    },
    {
      key: "timeWindow",
      header: t(lang, "operator.jobs.column.timeWindow"),
      // 跨天时间窗的展示串长（「7 Feb 2027, 11:18 pm – 8 Feb 2027, 1:18
      // am」），nowrap 下这段的 min-content 宽把表撑出 1440 视口（#3672，
      // 全量库上有其它 spec 造的跨天单时触发）。同标题列截断悬停看全文，
      // 内层保留 nowrap + tabular-nums，数字不折行。
      truncate: true,
      title: (row) => row.timeWindow,
      render: (row) => <span className="whitespace-nowrap tabular-nums">{row.timeWindow}</span>,
    },
    {
      key: "price",
      header: t(lang, "operator.jobs.column.price"),
      align: "right",
      render: (row) => <span className="whitespace-nowrap">{row.price}</span>,
    },
    {
      key: "status",
      header: t(lang, "operator.jobs.column.status"),
      render: (row) => (
        <StatusBadge
          status={row.status}
          label={t(lang, `common.status.${row.status}`)}
        />
      ),
    },
    {
      key: "worker",
      header: t(lang, "operator.jobs.column.worker"),
      render: (row) => (
        <span className={row.hasWorker ? undefined : "text-muted-foreground"}>
          {t(
            lang,
            row.hasWorker
              ? "operator.jobs.worker.assigned"
              : "operator.jobs.worker.none",
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.jobs.title")}
        description={t(lang, "operator.jobs.description")}
      />
      {/* 筛选是纯 GET 导航（链接换 ?status=），当前项高亮 + aria-current。 */}
      <nav
        aria-label={t(lang, "operator.jobs.filterLabel")}
        className="flex flex-wrap gap-2"
      >
        {FILTERS.map((value) => (
          <Link
            key={value}
            to={value === "all" ? "/operator/jobs" : `/operator/jobs?status=${value}`}
            aria-current={filter === value ? "page" : undefined}
            className={`inline-flex min-h-11 items-center rounded-control border px-4 text-sm font-medium ${
              filter === value
                ? "border-primary bg-info-soft text-primary"
                : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(lang, `operator.jobs.filter.${value}`)}
          </Link>
        ))}
      </nav>
      {/* PC 表格（xl: 1280px 以上）；小于 1280（含 1024 宽有侧栏）不渲染
          表格，转成下面的卡片列表。#1059：这一页例外用 xl，其余 Operator
          页面仍按 lg。 */}
      <div className="hidden xl:block">
        <DataTable
          columns={columns}
          rows={rows}
          getRowKey={(row) => row.id}
          empty={t(lang, "operator.jobs.empty")}
        />
      </div>
      <ul className="flex flex-col gap-3 xl:hidden">
        {rows.length === 0 && (
          <li className="text-sm text-muted-foreground">
            {t(lang, "operator.jobs.empty")}
          </li>
        )}
        {rows.map((row) => (
          <li key={row.id}>
            <Card>
              <div className="flex items-start justify-between gap-3">
                <Link
                  to={`/operator/jobs/${row.id}`}
                  className="font-semibold text-primary hover:underline"
                >
                  {row.title}
                </Link>
                <StatusBadge
                  status={row.status}
                  label={t(lang, `common.status.${row.status}`)}
                />
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{row.category}</p>
              <p className="mt-1 text-sm text-muted-foreground">{row.location}</p>
              <p className="mt-1 text-sm tabular-nums text-muted-foreground">
                {row.timeWindow}
              </p>
              <div className="mt-2 text-sm">
                <div className="flex items-baseline justify-between gap-4 py-1">
                  <span className="text-muted-foreground">
                    {t(lang, "operator.jobs.column.price")}
                  </span>
                  <span className="tabular-nums">{row.price}</span>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-1">
                  <span className="text-muted-foreground">
                    {t(lang, "operator.jobs.column.worker")}
                  </span>
                  <span>
                    {t(
                      lang,
                      row.hasWorker
                        ? "operator.jobs.worker.assigned"
                        : "operator.jobs.worker.none",
                    )}
                  </span>
                </div>
              </div>
            </Card>
          </li>
        ))}
      </ul>
      {/* 分页条放在表格和卡片列表两者之外：小于 xl 的视口不渲染表格，
          放进任何一侧都会看不到（#3087）。 */}
      <Pager
        lang={lang}
        page={page}
        total={total}
        pageSize={pageSize}
        hrefFor={(p) => jobsPageHref(filter, p)}
      />
    </div>
  );
}

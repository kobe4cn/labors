// Organization 名下的 Job 列表页（#2182，#1478 拆 6/7；ADR 0007）：按页
// 列出这个 Organization 名下发布的 Job——所有 Member 发布的，不含个人名义
// 发布的。全体 Member（含管理员）都能看；非成员 Requester、Worker、Operator
// 一律 403。布局 loader 与本页 loader 并行执行，.data 请求直达本页 loader，
// 所以角色门禁在本模块里自己做，命令层（listOrganizationJobs）再实时查一次
// 成员关系兜底。数据经命令层一次取回（?page= 服务端分页，每页 50 条，
// #3616 拆 2），查库次数固定，不随这个组织的 Job 数与全平台 Job 数增长。
// Organization 名下的单不提供付款入口（付款页对它一律 404，ADR 0007），
// 列表也只读——没有 action。
import { Link, useLoaderData, useLocation, useParams } from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.jobs";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerDisputes,
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import type { AssignmentStatus, JobStatus } from "../core/ports";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { EmptyState } from "../ui/empty-state";
import { ClipboardList } from "../ui/icons";
import { Card } from "../ui/card";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { clampPage, parsePage, Pager } from "../ui/pager";
import { StatusBadge } from "../ui/status-badge";
import { AmountRows } from "../requester/amount-rows";
import { requesterStatusKey } from "../requester/status-label";

/** 每页条数（#3616 拆 2）：与运营 Job 列表的 OPERATOR_JOBS_PAGE_SIZE 一致。 */
const ORG_JOBS_PAGE_SIZE = 50;

/**
 * 翻页链接：从当前 URL 的 query 复制（本页暂无筛选参数，日后加筛选时
 * 翻页自动保留），只改 page；page=1 不写进 URL，保持链接最短。
 */
function orgJobsPageHref(orgId: string, search: string, page: number): string {
  const params = new URLSearchParams(search);
  if (page > 1) {
    params.set("page", String(page));
  } else {
    params.delete("page");
  }
  const query = params.toString();
  const base = `/requester/organizations/${encodeURIComponent(orgId)}/jobs`;
  return query === "" ? base : `${base}?${query}`;
}

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
type OrgJobRow = {
  id: string;
  title: string;
  // 展示状态（requesterJobRows 的窄类型）：Requester 视角只出现
  // Job / Assignment 状态；#3652 起 disputed 行的 Dispute 已结案时换成
  // Dispute 结案徽章 disputeResolved（不是状态，口径见 dispute-badge.ts）。
  status: JobStatus | AssignmentStatus | "disputeResolved";
  /** 送货类 Job：checkedIn 的徽章换取货文案（#958 拆 3）。 */
  isDelivery: boolean;
  timeWindow: string;
  jobPriceCents: number;
  serviceFeeCents: number;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 顺序：未登录 302 → 非 requester 403 → 命令层校验 orgId 形状并实时查库
  // 确认是本 Organization 的 Member（否则统一 403，不区分不存在与无权）。
  const user = await requireRole(request, "requester");
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  );
  const url = new URL(request.url);
  const requestedPage = parsePage(url.searchParams.get("page"));
  const first = await commands.listOrganizationJobs(params.orgId, {
    limit: ORG_JOBS_PAGE_SIZE,
    offset: (requestedPage - 1) * ORG_JOBS_PAGE_SIZE,
  });
  // 越界页（?page=999 > 总页数）：按 total 压回最后一页再取一次（写法同
  // app/routes/operator.jobs.tsx）；页码以压回后的值为准，链接、高亮才和
  // 数据对得上。
  const page =
    first.rows.length === 0 && first.total > 0
      ? clampPage(requestedPage, first.total, ORG_JOBS_PAGE_SIZE)
      : requestedPage;
  const current =
    page === requestedPage
      ? first
      : await commands.listOrganizationJobs(params.orgId, {
          limit: ORG_JOBS_PAGE_SIZE,
          offset: (page - 1) * ORG_JOBS_PAGE_SIZE,
        });
  // Dispute 结案徽章（#3652，#3641 拆 2）：disputed 行按详情页同一口径
  // 判定（dispute-badge.ts）——当前 Assignment 的 Dispute 已结案
  //（resolvedAt 已设）时徽章换成 disputeResolved。只挑本页 disputed 行的
  // 当前 Assignment id，一次批量查回（#1101：查库次数不随行数、全表
  // Assignment / Dispute 数增长，也不逐行查）；空数组不查库（store 兜
  // 底）。写法同 app/routes/requester.jobs.tsx（#3651）；放在门禁与
  // listOrganizationJobs 之后，403 时不碰 Dispute。
  const resolvedAssignmentIds = await getServerDisputes().resolvedAssignmentIds(
    current.rows.flatMap((row) =>
      row.status === "disputed" && row.currentAssignmentId !== undefined
        ? [row.currentAssignmentId]
        : [],
    ),
  );
  const lang = await getLang(request, { user });
  // loader 数据要过 JSON 序列化：显式白名单映射，时间窗口在服务端格式化成
  // 展示串再下发（同 app/routes/requester.jobs.tsx）；currentAssignmentId
  // 只留在服务端判徽章，不下发组件。
  const rows: OrgJobRow[] = current.rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: disputeBadgeStatus(
      row.status,
      row.currentAssignmentId !== undefined &&
        resolvedAssignmentIds.has(row.currentAssignmentId),
    ),
    isDelivery: row.isDelivery,
    timeWindow: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
  }));
  return {
    lang,
    rows,
    page,
    total: current.total,
    pageSize: ORG_JOBS_PAGE_SIZE,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "organizations.jobs.metaTitle") },
  ];
}

/** 标题列 / 卡片标题：链接到 Job 详情页。 */
function TitleLink({ row }: { row: OrgJobRow }) {
  return (
    <Link
      to={`/requester/jobs/${row.id}`}
      className="font-semibold text-primary hover:underline"
    >
      {row.title}
    </Link>
  );
}

export default function OrganizationJobsPage() {
  const { lang, rows, page, total, pageSize } = useLoaderData<typeof loader>();
  // 翻页链接要带上当前 URL 的 query（orgJobsPageHref 复制后再只改 page）：
  // orgId 取路由参数、query 取当前地址，不经过 loader 下发。
  const { orgId } = useParams();
  const { search } = useLocation();

  const columns: DataTableColumn<OrgJobRow>[] = [
    {
      key: "title",
      header: t(lang, "requester.jobs.column.title"),
      render: (row) => <TitleLink row={row} />,
    },
    {
      key: "status",
      header: t(lang, "requester.jobs.column.status"),
      // Requester 视角的文案（#159）：open / grabbed / withdrawn 换成
      // requester.status.*，其余沿用 common.status.*；送货类的 checkedIn
      // 换取货文案（#958 拆 3）。
      render: (row) => (
        <StatusBadge
          status={row.status}
          label={t(lang, requesterStatusKey(row.status, row.isDelivery))}
        />
      ),
    },
    {
      key: "timeWindow",
      header: t(lang, "common.term.timeWindow"),
      render: (row) => <span className="tabular-nums">{row.timeWindow}</span>,
    },
    {
      key: "jobPrice",
      header: t(lang, "common.term.jobPrice"),
      align: "right",
      // Job 价格与 Service Fee 分两列展示、不合成总价（ADR 0004）。
      render: (row) => <Money cents={row.jobPriceCents} lang={lang} />,
    },
    {
      key: "serviceFee",
      header: t(lang, "common.term.serviceFee"),
      align: "right",
      render: (row) => <Money cents={row.serviceFeeCents} lang={lang} />,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizations.jobs.title")}
        description={t(lang, "organizations.jobs.description")}
      />
      {total > 0 ? (
        <>
          {/* PC 表格（md: 以上）；手机不渲染可见表格，转成下面的卡片
              列表（R5-16）：价格列在窄屏要横滚才看得到、标题被挤成
              一字一行，卡片写法同 requester.jobs 的表格 / 卡片切换。 */}
          <div className="hidden md:block">
            <DataTable
              columns={columns}
              rows={rows}
              getRowKey={(row) => row.id}
              empty={null}
            />
          </div>
          {/* 手机卡片：标题（链到详情页）独占整行、状态徽章另起一行
              （浏览器验收：标题与徽章同排时窄屏仍被挤成两行），时间
              窗口、Job 价格与 Service Fee 两行收尾；字段与表格五列
              一一对应。 */}
          <ul className="flex flex-col gap-3 md:hidden">
            {rows.map((row) => (
              <li key={row.id}>
                <Card>
                  <p className="break-words">
                    <TitleLink row={row} />
                  </p>
                  <div className="mt-1">
                    <StatusBadge
                      status={row.status}
                      label={t(lang, requesterStatusKey(row.status, row.isDelivery))}
                    />
                  </div>
                  <p className="mt-1 text-sm tabular-nums text-muted-foreground">
                    {row.timeWindow}
                  </p>
                  <AmountRows row={row} lang={lang} className="mt-2 text-sm" />
                </Card>
              </li>
            ))}
          </ul>
          {/* 分页条放在表格和卡片列表两者之外（同 app/routes/operator.jobs.tsx
              #3087）：小于 md 的视口不渲染表格，放进任何一侧都会看不到。 */}
          <Pager
            lang={lang}
            page={page}
            total={total}
            pageSize={pageSize}
            hrefFor={(p) => orgJobsPageHref(orgId ?? "", search, p)}
          />
        </>
      ) : (
        <EmptyState
          icon={<ClipboardList size={24} />}
          title={t(lang, "organizations.jobs.empty")}
        />
      )}
    </div>
  );
}

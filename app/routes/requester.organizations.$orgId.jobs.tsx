// Organization 名下的 Job 列表页（#2182，#1478 拆 6/7；ADR 0007）：列出
// 这个 Organization 名下发布的全部 Job——所有 Member 发布的，不含个人名义
// 发布的。全体 Member（含管理员）都能看；非成员 Requester、Worker、Operator
// 一律 403。布局 loader 与本页 loader 并行执行，.data 请求直达本页 loader，
// 所以角色门禁在本模块里自己做，命令层（listOrganizationJobs）再实时查一次
// 成员关系兜底。数据经命令层一次取回，查库次数固定，不随这个组织的 Job 数
// 与全平台 Job 数增长。Organization 名下的单不提供付款入口（付款页对它一律
// 404，ADR 0007），列表也只读——没有 action。
import { Link, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.organizations.$orgId.jobs";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import type { AssignmentStatus, JobStatus } from "../core/ports";
import { t, type Lang } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { ClipboardList } from "../ui/icons";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";
import { requesterStatusKey } from "../requester/status-label";

/** loader 下发给组件的行（timeWindow 已在服务端格式化成展示串）。 */
type OrgJobRow = {
  id: string;
  title: string;
  // 展示状态（requesterJobRows 的窄类型）：Requester 视角只出现
  // Job / Assignment 状态。
  status: JobStatus | AssignmentStatus;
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
  const orgRows = await commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  ).listOrganizationJobs(params.orgId);
  const lang = await getLang(request, { user });
  // loader 数据要过 JSON 序列化：显式白名单映射，时间窗口在服务端格式化成
  // 展示串再下发（同 app/routes/requester.jobs.tsx）。
  const rows: OrgJobRow[] = orgRows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    isDelivery: row.isDelivery,
    timeWindow: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
  }));
  return { lang, rows };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "organizations.jobs.metaTitle") }];
}

/** 标题列：链接到 Job 详情页。 */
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
  const { lang, rows } = useLoaderData<typeof loader>();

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
      {rows.length > 0 ? (
        <DataTable
          columns={columns}
          rows={rows}
          getRowKey={(row) => row.id}
          empty={null}
        />
      ) : (
        <EmptyState
          icon={<ClipboardList size={24} />}
          title={t(lang, "organizations.jobs.empty")}
        />
      )}
    </div>
  );
}

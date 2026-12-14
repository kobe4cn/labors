// /operator/disputes（#1210，Dispute 7a/10）：运营后台的只读 Dispute
// 列表，列出待处理的两类 Assignment（disputed 未结案、Rework 未结案，
// 规则与结案口径在 app/operator/disputes.ts）。每行链接到证据页
// /operator/disputes/<assignmentId>（证据页在后续子票做，现在点了 404
// 由框架兜底）。普通运营和财务都放行（ADR 0006：非资金功能不区分档
// 位）；布局 loader 虽然也调了 requireOperator，但两个 loader 并行执
// 行，本页必须自己挡。只读页面：不导出 action。
import { Link, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.disputes";

import { requireOperator } from "../auth/session.server";
import type { AssignmentStatus } from "../core/ports";
import { getServerDisputes } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { listDisputeRows } from "../operator/disputes";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";

/** loader 下发给组件的行：标题已在服务端拼好，jobId 不下发（页面用不到）。 */
type Row = {
  assignmentId: string;
  title: string;
  status: AssignmentStatus;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const rows = await listDisputeRows(
    getServerRepository(),
    getServerDisputes(),
  );
  return {
    lang,
    rows: rows.map(({ assignmentId, title, status }) => ({
      assignmentId,
      title,
      status,
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.disputes.metaTitle") }];
}

export default function OperatorDisputesPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "job",
      header: t(lang, "operator.disputes.column.job"),
      // 标题链到证据页（后续子票）：运营从列表点进证据页裁决。
      render: (row) => (
        <Link
          to={`/operator/disputes/${row.assignmentId}`}
          className="font-medium text-primary hover:underline"
        >
          {row.title}
        </Link>
      ),
    },
    {
      key: "status",
      header: t(lang, "operator.disputes.column.status"),
      render: (row) => (
        <StatusBadge
          status={row.status}
          label={t(lang, `common.status.${row.status}`)}
        />
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.disputes.title")}
        description={t(lang, "operator.disputes.description")}
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.assignmentId}
        empty={t(lang, "operator.disputes.empty")}
      />
    </div>
  );
}

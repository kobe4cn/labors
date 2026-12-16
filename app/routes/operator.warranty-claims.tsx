// /operator/warranty-claims（#1544，质保 4a/6）：运营后台的只读 Warranty
// Claim 队列，列出等运营处理的三种 Claim（refused、timedOut、reassigned，
// 拼行规则在 app/operator/warranty-claims.ts）。点行进入详情页
// /operator/warranty-claims/<claimId>（Job 标题同时是真实链接：键盘可达、
// 可在新标签页打开）。普通运营和财务都放行（ADR 0006：非资金功能不区分
// 档位）；布局 loader 虽然也调了 requireOperator，但两个 loader 并行执行，
// 本页必须自己挡。只读页面：不导出 action（处理表单在 #1546），侧栏入口
// 在 #1545。
import { Link, useLoaderData, useNavigate } from "react-router";
import type { Route } from "./+types/operator.warranty-claims";

import { requireOperator } from "../auth/session.server";
import { getServerWarrantyClaims } from "../core/marketplace.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { loadUserNames } from "../operator/user-names";
import {
  claimStatusLabelKey,
  listWarrantyClaimRows,
} from "../operator/warranty-claims";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

/** loader 下发给组件的行：人名、状态、时间已在服务端按语言拼好。 */
type Row = {
  claimId: string;
  title: string;
  requesterName: string;
  workerName: string;
  statusLabel: string;
  raisedAt: string;
};

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const rows = await listWarrantyClaimRows(repo, getServerWarrantyClaims());
  // 双方名字的取法（#1536 2/3，#1689 同口径）：displayName → 种子预置名
  // → id 本身；两列的 id 去重后一次批量取回，查库次数不随行数增长。
  const nameOf = await loadUserNames(
    repo,
    rows.flatMap((row) => [row.requesterId, row.workerId]),
    lang,
  );
  // 逐字段下发：双方只下发人名，jobId、双方 id 不下发（页面用不到）。
  return {
    lang,
    rows: rows.map((row) => ({
      claimId: row.claimId,
      title: row.title,
      requesterName: nameOf(row.requesterId),
      workerName: nameOf(row.workerId),
      statusLabel: t(lang, claimStatusLabelKey(row.status)),
      raisedAt: formatDateTime(row.raisedAt, lang),
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.warranty.metaTitle") }];
}

/** Job 标题链到详情页。行本身可点击（见 onRowClick），链接的点击与 Enter
 *  不冒泡到行，免得同一次点击跳两遍（写法照 operator.payouts.tsx）。 */
function ClaimLink({ row }: { row: Row }) {
  return (
    <Link
      to={`/operator/warranty-claims/${row.claimId}`}
      className="font-medium text-primary hover:underline"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // 行的 onKeyDown 对 Enter 调 onRowClick 并 preventDefault：不拦的
        // 话，键盘激活链接会被父行截走。
        if (event.key === "Enter") {
          event.stopPropagation();
        }
      }}
    >
      {row.title}
    </Link>
  );
}

export default function OperatorWarrantyClaimsPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const navigate = useNavigate();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "job",
      header: t(lang, "operator.warranty.column.job"),
      render: (row) => <ClaimLink row={row} />,
    },
    {
      key: "requester",
      header: t(lang, "operator.warranty.column.requester"),
      render: (row) => row.requesterName,
    },
    {
      key: "worker",
      header: t(lang, "operator.warranty.column.worker"),
      render: (row) => row.workerName,
    },
    {
      key: "status",
      header: t(lang, "operator.warranty.column.status"),
      // Claim 状态用中性文字标签，不用 StatusBadge（它只收 Job / Assignment
      // 的状态，见 app/ui/text-label.tsx）。
      render: (row) => <TextLabel label={row.statusLabel} />,
    },
    {
      key: "raisedAt",
      header: t(lang, "operator.warranty.column.raisedAt"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.raisedAt}</span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.warranty.title")}
        description={t(lang, "operator.warranty.description")}
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.claimId}
        empty={t(lang, "operator.warranty.empty")}
        onRowClick={(row) => navigate(`/operator/warranty-claims/${row.claimId}`)}
      />
    </div>
  );
}

// /operator/workers（#2013，Ban 1c-1 / #1939 拆 1/3）：运营后台的 Worker
// 只读列表——全部 Worker 的姓名、当前 Ban 状态与到期日（listWorkersWithBan
// 一次查回，一条 SQL，查库次数不随 Worker 数增长）。普通运营和财务都放行
//（ADR 0006）；布局 loader 与页面 loader 并行执行，本页必须自己挡
//（app/routes.ts 注释）。姓名按 displayName → 种子预置名 → id 的口径在
// 服务端拼好，状态与到期日也按语言拼好；不下发手机号（ADR 0013）。到期
// 时刻是「最后有效日次日的 NZ 00:00」，显示 Operator 定的那一天要往前退
// 1 毫秒再取日期（同 worker.credentials）。下 Ban / 解除表单在 #2014，
// Ban 历史详情页在 #2015，侧栏入口在 #1940。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/operator.workers";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import type { ActiveBan } from "../core/worker-ban-state";
import { t, type Lang } from "../i18n";
import { localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { userDisplayName } from "../operator/user-names";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";

/** loader 下发给组件的行：姓名、状态文案、到期日已在服务端拼好。 */
type Row = {
  id: string;
  name: string;
  statusLabel: string;
  expiresLabel: string;
};

/** 当前 Ban 的展示状态（未 Ban / 到期都是「未被 Ban」，口径同 core）。 */
function statusLabelOf(lang: Lang, ban: ActiveBan | null): string {
  if (ban === null) {
    return t(lang, "operator.workers.status.notBanned");
  }
  return t(lang, "operator.workers.status.banned");
}

/**
 * 到期日列的显示值：未被 Ban（含已到期）显示占位符「—」；被 Ban 且不设到期
 * 显示「无到期日」；有到期日显示 Operator 定的那一天（到期时刻退 1 毫秒）。
 */
function expiresLabelOf(lang: Lang, ban: ActiveBan | null): string {
  if (ban === null) {
    return "—";
  }
  if (ban.expiresAt === null) {
    return t(lang, "operator.workers.noExpiry");
  }
  return localDayKey(new Date(ban.expiresAt.getTime() - 1));
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡。
  // 不传 permission：列表不区分普通运营 / 财务（ADR 0006）。
  const user = await requireOperator(request);
  const lang = await getLang(request);
  // 姓名、状态、到期日都在服务端拼好；行里只有 id 和展示串，不带手机号。
  const workers = await commandsFor(user, getServerMarketplace()).listWorkersWithBan();
  const rows: Row[] = workers.map((worker) => ({
    id: worker.id,
    name: userDisplayName(lang, worker.id, worker.name ?? undefined),
    statusLabel: statusLabelOf(lang, worker.ban),
    expiresLabel: expiresLabelOf(lang, worker.ban),
  }));
  return { lang, rows };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.workers.metaTitle") }];
}

export default function OperatorWorkersPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<Row>[] = [
    {
      key: "worker",
      header: t(lang, "operator.workers.column.worker"),
      // 进 Ban 历史详情页的链接由 #2015 接上。
      render: (row) => row.name,
    },
    {
      key: "status",
      header: t(lang, "operator.workers.column.status"),
      render: (row) => <TextLabel label={row.statusLabel} />,
    },
    {
      key: "expires",
      header: t(lang, "operator.workers.column.expires"),
      render: (row) => row.expiresLabel,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.workers.title")}
        description={t(lang, "operator.workers.description")}
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={t(lang, "operator.workers.empty")}
      />
    </div>
  );
}

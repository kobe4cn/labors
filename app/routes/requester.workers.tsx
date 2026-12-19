// Requester 的 Favorite / Block 名单页（#2260，#1479 拆 2/4）：只读查看。
// 每个标记一行：类型、标记时间、这位 Worker 给本人做过的最近一张 Job 的
// 标题（链到详情页）。不显示 Worker 的姓名、电话（ADR 0013），loader 数据
// 里也不下发 workerId（#739）——行只按它最近那张 Job 来认。查不到 Job 的
// 标记（例如在 Organization 名下的 Job 上标的）照样一行，标题处显示固定
// 文案、不带链接（#1479 的 decided 评论）；owner 只取会话用户本人，
// Organization 名下的标记留给 #2263。撤销由 #2261 接上，导航入口由 #2262
// 接上。查库次数固定：标记一次、最近 Job 一次，不随标记数与全表数据量
// 增长；每次请求现查，不缓存（多实例）。布局 loader 与本页 loader 并行
// 执行，.data 请求直达本页 loader，所以角色门禁在本模块里自己做。
import { Link, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.workers";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Users } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的行：不含 workerId；查不到 Job 时没有 jobId / title。 */
type WorkerMarkRow = {
  kind: RequesterMarkKind;
  /** 标记时间，服务端按界面语言格式化好的展示串。 */
  markedAt: string;
  jobId?: string;
  title?: string;
};

/** 名单行的 React key：有 jobId 的行用 jobId，没有的退回带 i- 前缀的下标。
 * 不能用 workerId 当 key（不下发给 Requester，#739）；撤销让行数减少后，
 * 裸下标 key 会让 React 把行的状态复用到错的行上，前缀也保证下标 key
 * 不会和某个 jobId 相同。 */
export function workerMarkRowKey(row: WorkerMarkRow, index: number): string {
  return row.jobId !== undefined ? row.jobId : `i-${index}`;
}

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireRole(request, "requester");
  const marks = await commandsFor(
    user,
    getServerMarketplace(),
  ).listWorkerMarks();
  const latestJobs = await getServerRepository().listLatestJobsForWorkers(
    user.id,
    marks.map((mark) => mark.workerId),
  );
  const lang = await getLang(request, { user });
  // 仓库按 workerId 排序；页面按标记时间倒序（新的在前），排好后再按
  // 白名单映射去掉 workerId。
  const rows: WorkerMarkRow[] = [...marks]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((mark) => {
      const job = latestJobs.get(mark.workerId);
      const row: WorkerMarkRow = {
        kind: mark.kind,
        markedAt: formatDateTime(mark.createdAt, lang),
      };
      return job === undefined
        ? row
        : { ...row, jobId: job.jobId, title: job.title };
    });
  return { lang, rows };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "requester.workers.metaTitle") }];
}

export default function RequesterWorkersPage() {
  const { lang, rows } = useLoaderData<typeof loader>();

  const columns: DataTableColumn<WorkerMarkRow>[] = [
    {
      key: "kind",
      header: t(lang, "requester.workers.column.kind"),
      render: (row) =>
        t(
          lang,
          row.kind === "favorite"
            ? "requester.workers.kind.favorite"
            : "requester.workers.kind.block",
        ),
    },
    {
      key: "markedAt",
      header: t(lang, "requester.workers.column.markedAt"),
      render: (row) => <span className="tabular-nums">{row.markedAt}</span>,
    },
    {
      key: "job",
      header: t(lang, "requester.workers.column.job"),
      render: (row) =>
        row.jobId === undefined ? (
          <span className="text-muted-foreground">
            {t(lang, "requester.workers.noJob")}
          </span>
        ) : (
          <Link
            to={`/requester/jobs/${row.jobId}`}
            className="font-semibold text-primary hover:underline"
          >
            {row.title}
          </Link>
        ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "requester.workers.title")}
        description={t(lang, "requester.workers.description")}
      />
      {rows.length > 0 ? (
        <DataTable
          columns={columns}
          rows={rows}
          // 有 jobId 的行用 jobId 当 key，没有的退回带前缀的下标。
          getRowKey={workerMarkRowKey}
          empty={null}
        />
      ) : (
        <EmptyState
          icon={<Users size={24} />}
          title={t(lang, "requester.workers.empty")}
        />
      )}
    </div>
  );
}

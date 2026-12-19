// Requester 的 Favorite / Block 名单页（#2260，#1479 拆 2/4）：只读查看。
// 每个标记一行：类型、标记时间、这位 Worker 给本人做过的最近一张 Job 的
// 标题（链到详情页）。不显示 Worker 的姓名、电话（ADR 0013），loader 数据
// 里也不下发 workerId（#739）——行只按它最近那张 Job 来认。查不到 Job 的
// 标记（例如在 Organization 名下的 Job 上标的）照样一行，标题处显示固定
// 文案、不带链接（#1479 的 decided 评论）；owner 只取会话用户本人，
// Organization 名下的标记留给 #2263。导航入口由 #2262 接上。
// 撤销（#2307，#2261 拆 3b）：有 jobId 的行带一个只提交 jobId 的表单，
// action 按这张 Job 在用的 Assignment 找 Worker 再撤销，表单不提交
// workerId（#739），夹带的也忽略；Organization 名下的 Job 按 404（留给
// #2263）；接单的人没被本人标记、或他的最近 Job 已不是这张时按页面过期
// 409，不撤到页面上没看到的 Worker 头上（#1479 的 decided 评论）。查库次数固定：标记一次、最近 Job 一次，不随标记数与全表数据量
// 增长；每次请求现查，不缓存（多实例）。布局 loader 与本页 loader 并行
// 执行，.data 请求直达本页 loader，所以角色门禁在本模块里自己做。
import {
  Form,
  Link,
  data,
  redirect,
  useActionData,
  useLoaderData,
  type ShouldRevalidateFunctionArgs,
} from "react-router";

import type { Route } from "./+types/requester.workers";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { loadRequesterJobAccess } from "../requester/job-access";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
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

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能动标记：先挡来源再读会话。403 要 throw：return 裸
  // Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const repo = getServerRepository();
  // 没有 content-type 的空 POST 直接 formData() 会抛 TypeError：当空表单；
  // 畸形请求体由 readFormData 收口成 400（#326）。jobId 用 getAll 取：
  // 缺失、重复字段、File、空串都按查不到这张 Job 处理（404）。
  const form =
    request.headers.get("content-type") === null
      ? new FormData()
      : await readFormData(request);
  const jobIds = form.getAll("jobId");
  const jobId = jobIds.length === 1 ? jobIds[0] : undefined;
  if (typeof jobId !== "string" || jobId === "") {
    throw data(null, { status: 404 });
  }
  const access = await loadRequesterJobAccess(repo, user, jobId);
  if (access === undefined || access.onBehalfOf !== undefined) {
    throw data(null, { status: 404 });
  }
  const assignment = access.assignments.find(
    (a) => a.jobId === jobId && a.abandonedAt === undefined,
  );
  if (assignment === undefined) {
    return data({ conflict: true }, { status: 409 });
  }
  const workerId = assignment.workerId;
  const commands = commandsFor(user, getServerMarketplace());
  const marks = await commands.listWorkerMarks();
  const latest = await repo.listLatestJobsForWorkers(user.id, [workerId]);
  if (
    !marks.some((mark) => mark.workerId === workerId) ||
    latest.get(workerId)?.jobId !== jobId
  ) {
    return data({ conflict: true }, { status: 409 });
  }
  await commands.unmarkWorker(workerId);
  return redirect("/requester/workers");
}

// action 返回 409（页面过期）时 React Router 默认不重跑 loader：名单还停
// 在旧行，提示却说「查看刷新后的名单」，再点仍是 409。409 时强制重读（写法
// 同 operator.workers.tsx，#2314 代理验收）。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "requester.workers.metaTitle") }];
}

export default function RequesterWorkersPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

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
    {
      key: "actions",
      header: t(lang, "requester.workers.column.actions"),
      align: "right",
      render: (row) =>
        row.jobId === undefined ? null : (
          <Form method="post">
            <input type="hidden" name="jobId" value={row.jobId} />
            <Button type="submit" variant="secondary">
              {t(lang, "requester.workers.unmark")}
            </Button>
          </Form>
        ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "requester.workers.title")}
        description={t(lang, "requester.workers.description")}
      />
      {actionData?.conflict ? (
        <Alert tone="warning">{t(lang, "requester.workers.unmarkConflict")}</Alert>
      ) : null}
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

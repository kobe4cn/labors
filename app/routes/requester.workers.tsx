// Requester 的 Favorite / Block 名单页（#2260，#1479 拆 2/4）：查看与
// 操作。每个标记一行：类型、标记时间、这位 Worker 给本人做过的最近一张
// Job 的标题（链到详情页）。最近一张按个人 Job（requesterId 是本人）与
// 本人发布的 Organization Job（requesterId 是本人所属的 Organization 且
// publishedBy 是本人，#2263）合起来取最新；成员关系每次现查（ADR 0007），
// 被移出后这类 Job 随之不算。不显示 Worker 的姓名、电话（ADR 0013），
// loader 数据里也不下发 workerId（#739）——行只按它最近那张 Job 来认。
// 查不到 Job 的标记（例如在别的 Member 发布的 Job 上标的）照样一行，
// 标题处显示固定文案、不带链接（#1479 的 decided 评论）。导航入口由
// #2262 接上。
// 撤销（#2307，#2261 拆 3b）：有 jobId 的行带一个只提交 jobId 的表单，
// action 按这张 Job 在用的 Assignment 找 Worker 再撤销，表单不提交
// workerId（#739），夹带的也忽略；不是本人的 Job（别人的个人单、其他
// Member 发布的 Org Job、已被移出 Organization）按 404；接单的人没被
// 本人标记、或他的最近 Job 已不是这张时按页面过期 409，不撤到页面上
// 没看到的 Worker 头上（#1479 的 decided 评论）。
// 拉黑（#3311）：收藏行再加一个 intent=block 的表单（同样只带 jobId，
// 不带 workerId），复用撤销的 jobId → Assignment → Worker 解析与 409
// 判定，另加「当前标记是 favorite」否则 409；通过后 markWorker 覆盖
// 原标记（同一 owner/worker 后写覆盖，收藏随之消失）。intent 缺省才算
// 撤销，出现但不是 "block" 按 400 拒绝——按撤销处理会误删标记。
// 查库次数固定：标记一次、所属 Organization 一次、最近 Job 一次，不随
// 标记数与全表数据量增长；每次请求现查，不缓存（多实例）。布局 loader
// 与本页 loader 并行执行，.data 请求直达本页 loader，所以角色门禁在本
// 模块里自己做。
import {
  Form,
  Link,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  type ShouldRevalidateFunctionArgs,
} from "react-router";

import type { Route } from "./+types/requester.workers";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { currentAssignmentForJob } from "../core/marketplace";
import { getServerMarketplace } from "../core/marketplace.server";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { loadRequesterJobAccess } from "../requester/job-access";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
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
  const repo = getServerRepository();
  // 标记与本人当前所属的 Organization 并行取（#2263）：Org Job 的可见性
  // 按此刻的成员关系算（ADR 0007），多实例不缓存。
  const [marks, orgs] = await Promise.all([
    commandsFor(user, getServerMarketplace()).listWorkerMarks(),
    repo.listOrganizationsForUser(user.id),
  ]);
  const latestJobs = await repo.listLatestJobsForWorkers(
    user.id,
    marks.map((mark) => mark.workerId),
    orgs.map((org) => org.id),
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
  // intent 缺省走撤销（#2307）；恰好一个 "block" 走拉黑（#3311）；出现
  // 但不是 "block"（含重复字段、File、大小写不同）一律 400——按撤销
  // 处理会误删标记。请求形状的错误先于 jobId 判定，也不做任何查库。
  const intents = form.getAll("intent");
  const block = intents.length === 1 && intents[0] === "block";
  if (intents.length > 0 && !block) {
    throw data(null, { status: 400 });
  }
  const jobIds = form.getAll("jobId");
  const jobId = jobIds.length === 1 ? jobIds[0] : undefined;
  if (typeof jobId !== "string" || jobId === "") {
    throw data(null, { status: 404 });
  }
  const access = await loadRequesterJobAccess(repo, user, jobId);
  // Organization 名下的单只放行本人发布的（#2263）：其他 Member 发布的
  // 按与「不存在的 id」同一个 404；个人 Job（onBehalfOf undefined）不看
  // publishedBy，别误判。
  if (
    access === undefined ||
    (access.onBehalfOf !== undefined && access.job.publishedBy !== user.id)
  ) {
    throw data(null, { status: 404 });
  }
  const assignment = currentAssignmentForJob(access.assignments, jobId);
  if (assignment === undefined) {
    return data({ conflict: true }, { status: 409 });
  }
  const workerId = assignment.workerId;
  const commands = commandsFor(user, getServerMarketplace());
  const marks = await commands.listWorkerMarks();
  // 「最近 Job 已不是这张」的判定要带全部所属 Organization（#2263）：
  // 只传这张 Job 的 orgId 会漏判别的 Organization 里更新的 Job。
  const orgs = await repo.listOrganizationsForUser(user.id);
  const latest = await repo.listLatestJobsForWorkers(
    user.id,
    [workerId],
    orgs.map((org) => org.id),
  );
  if (
    !marks.some((mark) => mark.workerId === workerId) ||
    latest.get(workerId)?.jobId !== jobId
  ) {
    return data({ conflict: true }, { status: 409 });
  }
  if (block) {
    // 拉黑只给收藏行（拉黑行本来就是拉黑）：当前标记是 favorite 才覆盖
    // 成 block，否则按页面过期 409。后写覆盖（#874），收藏随之消失。
    const mark = marks.find((m) => m.workerId === workerId);
    if (mark?.kind !== "favorite") {
      return data({ conflict: true }, { status: 409 });
    }
    await commands.markWorker(workerId, "block");
  } else {
    await commands.unmarkWorker(workerId);
  }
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

/** 类型文案（Favorite / Block）：表格「类型」列与手机卡片共用。 */
function KindLabel({ row, lang }: { row: WorkerMarkRow; lang: Lang }) {
  return (
    <>
      {t(
        lang,
        row.kind === "favorite"
          ? "requester.workers.kind.favorite"
          : "requester.workers.kind.block",
      )}
    </>
  );
}

/** 最近 Job：查不到时显示固定文案、不带链接，否则链到详情页。表格
 * 「Job」列与手机卡片共用。 */
function MarkJobCell({ row, lang }: { row: WorkerMarkRow; lang: Lang }) {
  return row.jobId === undefined ? (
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
  );
}

/** 撤销表单：只提交 jobId，不带 workerId（#739）。表格「Actions」列与
 * 手机卡片共用，约束只守这一处。 */
function UnmarkForm({
  jobId,
  lang,
  busy,
  className,
}: {
  jobId: string;
  lang: Lang;
  busy: boolean;
  className?: string;
}) {
  return (
    <Form method="post" className={className}>
      <input type="hidden" name="jobId" value={jobId} />
      <Button type="submit" variant="secondary" disabled={busy}>
        {t(lang, "requester.workers.unmark")}
      </Button>
    </Form>
  );
}

/** 拉黑表单（#3311）：只提交 jobId + intent=block，不带 workerId（#739），
 * 按钮样式与详情页的标记按钮一致（variant=secondary）。只给收藏行渲染
 * （拉黑行本来就是拉黑），表格「Actions」列与手机卡片共用。 */
function BlockForm({
  jobId,
  lang,
  busy,
  className,
}: {
  jobId: string;
  lang: Lang;
  busy: boolean;
  className?: string;
}) {
  return (
    <Form method="post" className={className}>
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="intent" value="block" />
      <Button type="submit" variant="secondary" disabled={busy}>
        {t(lang, "requester.workers.block")}
      </Button>
    </Form>
  );
}

export default function RequesterWorkersPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  // 提交中禁用撤销 / 拉黑按钮（同详情页标记按钮的 busy），防连点重复提交。
  const busy = useNavigation().state !== "idle";

  const columns: DataTableColumn<WorkerMarkRow>[] = [
    {
      key: "kind",
      header: t(lang, "requester.workers.column.kind"),
      render: (row) => <KindLabel row={row} lang={lang} />,
    },
    {
      key: "markedAt",
      header: t(lang, "requester.workers.column.markedAt"),
      render: (row) => <span className="tabular-nums">{row.markedAt}</span>,
    },
    {
      key: "job",
      header: t(lang, "requester.workers.column.job"),
      render: (row) => <MarkJobCell row={row} lang={lang} />,
    },
    {
      key: "actions",
      header: t(lang, "requester.workers.column.actions"),
      align: "right",
      render: (row) =>
        row.jobId === undefined ? null : (
          <div className="flex justify-end gap-2">
            <UnmarkForm jobId={row.jobId} lang={lang} busy={busy} />
            {/* 拉黑只给收藏行（#3311）；拉黑行本来就是拉黑，不重复给。 */}
            {row.kind === "favorite" && (
              <BlockForm jobId={row.jobId} lang={lang} busy={busy} />
            )}
          </div>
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
        <>
          {/* PC 表格（md: 以上）；手机不渲染可见表格，转成下面的卡片
              列表（R5-16）：Actions 列在窄屏被截断，卡片写法同
              requester.jobs 的表格 / 卡片切换。 */}
          <div className="hidden md:block">
            <DataTable
              columns={columns}
              rows={rows}
              // 有 jobId 的行用 jobId 当 key，没有的退回带前缀的下标。
              getRowKey={workerMarkRowKey}
              empty={null}
            />
          </div>
          {/* 手机卡片：类型 + 标记时间一行，最近 Job 一行，操作按钮
              收尾；字段与表格四列一一对应（查不到 Job 的卡片显示固定文案、没有
              操作按钮，同表格该行 Actions 空着；拉黑按钮同样只给收藏行，
              #3311）。key 复用 workerMarkRowKey（不能用 workerId 当 key，
              #739）。 */}
          <ul className="flex flex-col gap-3 md:hidden">
            {rows.map((row, index) => (
              <li key={workerMarkRowKey(row, index)}>
                <Card>
                  <div className="flex items-start justify-between gap-3">
                    <span className="font-semibold">
                      <KindLabel row={row} lang={lang} />
                    </span>
                    <span className="text-sm tabular-nums text-muted-foreground">
                      {row.markedAt}
                    </span>
                  </div>
                  <div className="mt-1 text-sm">
                    <MarkJobCell row={row} lang={lang} />
                  </div>
                  {row.jobId !== undefined && (
                    <div className="mt-2 flex gap-2">
                      <UnmarkForm jobId={row.jobId} lang={lang} busy={busy} />
                      {row.kind === "favorite" && (
                        <BlockForm jobId={row.jobId} lang={lang} busy={busy} />
                      )}
                    </div>
                  )}
                </Card>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <EmptyState
          icon={<Users size={24} />}
          title={t(lang, "requester.workers.empty")}
        />
      )}
    </div>
  );
}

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
// 企业标记（#3708）：企业单上的标记记在企业名下，一条标记一行。企业
// 标记挂本人在该 Organization 名下发布的最近 Job（含别的 Member 在
// 工单页做的）；个人标记挂这位 Worker 的最近 Job，个人单或本人发布的
// 企业单都算（#3710：个人拉黑后 Worker 接不到本人的个人单，最近一张
// 只会是本人发布的企业单，这一行也要能撤）。两种「最近」各取各的
//（#3896）：个人标记看全局最近一张，企业标记只看这位 Worker 在该
// Organization 下最近的一张——Worker 先被打企业标记、之后又接了本人的
// 个人单时，企业标记这一行照样在、照样可撤（之前拿全局最近一张比，
// 企业标记会整条消失，只能去工单页撤）。所以同一 Worker 的个人标记与
// 企业标记各一行，可能挂同一张 Job，也可能各挂一张，行带 scope 说明
// 是哪一方的。
// 撤销（#2307，#2261 拆 3b）：有 jobId 的行带一个只提交 jobId 与 scope
// 的表单，action 按这张 Job 在用的 Assignment 找 Worker，再按 scope 选
// 名义——personal 改个人标记，org 改这张 Job 的 Organization 的标记；
// 不带 scope 是 #3710 之前渲染的旧表单，按这张 Job 的所属方。表单不
// 提交 workerId（#739），夹带的也忽略；scope 出现但不是 "personal" /
// "org"（含重复、File）按 400。不是本人的 Job（别人的个人单、其他
// Member 发布的 Org Job、已被移出 Organization）按 404；接单的人在这
// 一方没有标记、或按这一行的口径算的最近 Job 已不是这张（个人行看
// 全局最近一张，企业行看该 Organization 下最近一张）时按页面过期 409，
// 不撤到页面上没看到的标记头上（#1479 的 decided 评论）。普通 Member
// 对别人做的企业标记不渲染操作，直接 POST 由命令层 403。
// 拉黑（#3311）：收藏行再加一个 intent=block 的表单，复用撤销的 jobId →
// Assignment → Worker 解析与 409 判定，另加「当前标记是 favorite」否则
// 409；通过后 markWorker 覆盖原标记（同一 owner/worker 后写覆盖，收藏
// 随之消失）。intent 缺省才算撤销，出现但不是 "block" 按 400 拒绝——
// 按撤销处理会误删标记。
// 审计（#3710）：以企业名义拉黑 / 撤销与工单页（#3709）同口径补一条
// 审计，与命令同事务；个人标记不写。
// 查库次数固定：个人标记一次、所属 Organization 一次、每个 Organization
// 的企业标记与成员行各一次、最近 Job 两次（全局最近一张、按所属方各取
// 最近一张），不随标记数与全表数据量增长；每次请求现查，不缓存
//（多实例）。布局 loader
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
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { loadRequesterJobAccess } from "../requester/job-access";
import { auditedIfOrg, workerAuditEntry } from "../requester/worker-mark-audit";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { EmptyState } from "../ui/empty-state";
import { Users } from "../ui/icons";
import { PageHeader } from "../ui/page-header";

/** 标记记在谁名下（#3662）：本人，或 Organization（企业单上的标记，
 * #3708）。也是表单提交的 scope 值。 */
type MarkScope = "personal" | "org";

/** loader 下发给组件的行：不含 workerId；查不到 Job 时没有 jobId / title。 */
type WorkerMarkRow = {
  kind: RequesterMarkKind;
  /** 标记时间，服务端按界面语言格式化好的展示串。 */
  markedAt: string;
  scope: MarkScope;
  jobId?: string;
  title?: string;
  /**
   * 当前用户不能改、撤这条企业标记时为 true（#3708：普通 Member 看别人
   * 做的企业标记），不渲染撤销 / 拉黑；能改时没有这个键。
   */
  readOnly?: true;
};

/** 名单行的 React key：有 jobId 的行用 jobId，企业行带 o- 前缀（#3710：
 * 同一 Worker 的个人标记与企业标记挂同一张 Job 时是两行，不能撞 key），
 * 没有的退回带 i- 前缀的下标。不能用 workerId 当 key（不下发给
 * Requester，#739）；撤销让行数减少后，裸下标 key 会让 React 把行的状态
 * 复用到错的行上，前缀也保证下标 key 不会和某个 jobId 相同。 */
export function workerMarkRowKey(row: WorkerMarkRow, index: number): string {
  if (row.jobId === undefined) {
    return `i-${index}`;
  }
  return row.scope === "org" ? `o-${row.jobId}` : row.jobId;
}

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireRole(request, "requester");
  const repo = getServerRepository();
  const commands = commandsFor(user, getServerMarketplace());
  // 标记与本人当前所属的 Organization 并行取（#2263）：Org Job 的可见性
  // 按此刻的成员关系算（ADR 0007），多实例不缓存。
  const [personalMarks, orgs] = await Promise.all([
    commands.listWorkerMarks(),
    repo.listOrganizationsForUser(user.id),
  ]);
  // #3708 起企业单上的标记记在企业名下（owner = orgId，带标记人）：每个
  // 所属 Organization 各取一次企业标记与本人的成员行（角色定能不能改、
  // 撤），次数随所属 Organization 数，不随全表数据量增长。
  const orgMarkSets = await Promise.all(
    orgs.map(async (org) => {
      const [marks, member] = await Promise.all([
        repo.listRequesterMarks(org.id),
        repo.getOrganizationMember(org.id, user.id),
      ]);
      return { orgId: org.id, marks, isAdmin: member?.role === "admin" };
    }),
  );
  const workerIds = new Set(personalMarks.map((mark) => mark.workerId));
  for (const set of orgMarkSets) {
    for (const mark of set.marks) {
      workerIds.add(mark.workerId);
    }
  }
  const orgIds = orgs.map((org) => org.id);
  // 两种「最近」各取各的（#3896），各一次查询、并行：个人标记挂这位
  // Worker 的全局最近一张 Job；企业标记挂本人在该 Organization 名下发布
  // 的最近一张，Worker 之后又接了本人的个人单也不挤掉。
  const [latestJobs, latestJobsByOwner] = await Promise.all([
    repo.listLatestJobsForWorkers(user.id, [...workerIds], orgIds),
    repo.listLatestJobsForWorkersByOwner(user.id, [...workerIds], orgIds),
  ]);
  const lang = await getLang(request, { user });
  // 一行对应一条标记，Job 列挂这位 Worker 的最近 Job（#3708）。个人标记
  // 挂他的最近 Job——个人单或本人发布的企业单都算（#3710：之前只挂
  // 个人单，Worker 的最近一张是本人发布的企业单时，个人标记这一行按
  // 查不到 Job 显示、永远没有撤销按钮；#3708 之前在企业单上记在个人
  // 名下的旧行同理）。企业标记只挂本人在该 Organization 名下发布的最近
  // Job——没有这样的 Job 的企业标记不进本页（别的 Member 发布的单上
  // 的企业标记归 Org Admin 管理页，#3711）。同一 Worker 的个人标记与
  // 企业标记各一行，可能挂同一张 Job，也可能各挂一张，行上的 scope
  // 区分。canChange：个人恒 true；企业要 Org Admin 或本人标的（marked_by
  // 为 NULL 的旧行算别人的），与命令层口径一致。
  type Candidate = {
    kind: RequesterMarkKind;
    createdAt: Date;
    scope: MarkScope;
    link?: { jobId: string; title: string };
    canChange: boolean;
  };
  const candidates: Candidate[] = [];
  for (const mark of personalMarks) {
    candidates.push({
      kind: mark.kind,
      createdAt: mark.createdAt,
      scope: "personal",
      link: latestJobs.get(mark.workerId),
      canChange: true,
    });
  }
  for (const set of orgMarkSets) {
    for (const mark of set.marks) {
      const job = latestJobsByOwner.get(mark.workerId)?.get(set.orgId);
      if (job === undefined) {
        continue;
      }
      candidates.push({
        kind: mark.kind,
        createdAt: mark.createdAt,
        scope: "org",
        link: job,
        canChange: set.isAdmin || mark.markedBy === user.id,
      });
    }
  }
  // 页面按标记时间倒序（新的在前），排好后再按白名单映射去掉 workerId。
  const rows: WorkerMarkRow[] = candidates
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((candidate) => {
      const row: WorkerMarkRow = {
        kind: candidate.kind,
        markedAt: formatDateTime(candidate.createdAt, lang),
        scope: candidate.scope,
      };
      if (candidate.link === undefined) {
        return row;
      }
      const withJob: WorkerMarkRow = {
        ...row,
        jobId: candidate.link.jobId,
        title: candidate.link.title,
      };
      return candidate.canChange ? withJob : { ...withJob, readOnly: true };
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
  // scope（#3710）说明改的是哪一方的标记：个人行 "personal"、企业行
  // "org"；缺省按这张 Job 的所属方（#3710 之前渲染的旧表单不带它）。
  // 出现但不是这两个值之一（含重复字段、File、大小写不同）一律 400——
  // 猜错了会撤到另一方的标记头上。与 intent 一样先于 jobId 判定，也
  // 不查库。
  const scopes = form.getAll("scope");
  if (scopes.length > 1) {
    throw data(null, { status: 400 });
  }
  const scope = scopes.length === 1 ? scopes[0] : undefined;
  if (scope !== undefined && scope !== "personal" && scope !== "org") {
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
  // organizations 要接上：企业名义的标记命令现查成员关系与角色，没接
  // 时一律 403。
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    getServerOrganizations(),
  );
  // 读写哪一方的标记（#3662：企业单上的标记归企业，个人单上的归个人）：
  // 带 scope 时按它；不带是 #3710 之前渲染的旧表单，按这张 Job 的所属
  // 方（onBehalfOf 是这张 Job 的 orgId，个人单为 undefined）。scope=personal
  // 强制个人名义、下面的 409 预检也查个人标记：Worker 的最近一张是本人
  // 发布的企业单时，他的个人标记同样挂在这张 Job 上，要能从本页撤。
  // 普通 Member 改、撤别人做的企业标记由命令层现查角色与标记人后 403
  // （denyIfNotOrgMarkOwner），不写库。
  const markOpts =
    scope === "personal" || access.onBehalfOf === undefined
      ? undefined
      : { onBehalfOf: access.onBehalfOf };
  const marks = await commands.listWorkerMarks(markOpts);
  // 「最近 Job 已不是这张」按这一行的口径判，两种读法只调对应的一种、
  // 各一次（#3896）。判定都要带全部所属 Organization（#2263）：只传这张
  // Job 的 orgId 会漏判别的 Organization 里更新的 Job。
  // - 个人行：比这位 Worker 的全局最近一张。
  // - 企业行：只比这位 Worker 在这张 Job 的 Organization 下最近的一张——
  //   他之后又接了本人的个人单不算过期，企业标记这一行照样挂这张 Job。
  const orgs = await repo.listOrganizationsForUser(user.id);
  const orgIds = orgs.map((org) => org.id);
  const markOrgId = markOpts?.onBehalfOf;
  const latestJobId =
    markOrgId === undefined
      ? (await repo.listLatestJobsForWorkers(user.id, [workerId], orgIds)).get(workerId)?.jobId
      : (await repo.listLatestJobsForWorkersByOwner(user.id, [workerId], orgIds)).get(workerId)?.get(markOrgId)?.jobId;
  if (
    !marks.some((mark) => mark.workerId === workerId) ||
    latestJobId !== jobId
  ) {
    return data({ conflict: true }, { status: 409 });
  }
  // 拉黑只给收藏行（拉黑行本来就是拉黑）：当前标记是 favorite 才覆盖
  // 成 block，否则按页面过期 409。后写覆盖（#874），收藏随之消失。
  if (block && marks.find((m) => m.workerId === workerId)?.kind !== "favorite") {
    return data({ conflict: true }, { status: 409 });
  }
  // 以企业名义写入、撤销与 #3709 工单页同口径补审计（#3710）：命令整个
  // 包在 fn 里，与审计同事务，403 在命令层抛出即回滚、不写；个人名义
  // （markOpts 为空）不写审计。只包命令调用：fn 跑在审计事务里，查询与
  // 409 预检都在上面做完。
  await auditedIfOrg(
    markOpts?.onBehalfOf,
    (orgId) => [
      workerAuditEntry(
        user.id,
        block ? "requesterMark.set" : "requesterMark.remove",
        workerId,
        assignment.id,
        orgId,
      ),
    ],
    async () => {
      if (block) {
        await commands.markWorker(workerId, "block", markOpts);
      } else {
        await commands.unmarkWorker(workerId, markOpts);
      }
    },
  );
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

/** 撤销表单：只提交 jobId 与 scope（改的是个人标记还是企业标记，#3710），
 *  不带 workerId（#739）。表格「Actions」列与手机卡片共用，约束只守这
 *  一处。 */
function UnmarkForm({
  jobId,
  scope,
  lang,
  busy,
  className,
}: {
  jobId: string;
  scope: MarkScope;
  lang: Lang;
  busy: boolean;
  className?: string;
}) {
  return (
    <Form method="post" className={className}>
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="scope" value={scope} />
      <Button type="submit" variant="secondary" disabled={busy}>
        {t(lang, "requester.workers.unmark")}
      </Button>
    </Form>
  );
}

/** 拉黑表单（#3311）：只提交 jobId + scope + intent=block，不带 workerId
 *  （#739），按钮样式与详情页的标记按钮一致（variant=secondary）。只给
 *  收藏行渲染（拉黑行本来就是拉黑），表格「Actions」列与手机卡片共用。 */
function BlockForm({
  jobId,
  scope,
  lang,
  busy,
  className,
}: {
  jobId: string;
  scope: MarkScope;
  lang: Lang;
  busy: boolean;
  className?: string;
}) {
  return (
    <Form method="post" className={className}>
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="scope" value={scope} />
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
        row.jobId === undefined || row.readOnly ? null : (
          <div className="flex justify-end gap-2">
            <UnmarkForm
              jobId={row.jobId}
              scope={row.scope}
              lang={lang}
              busy={busy}
            />
            {/* 拉黑只给收藏行（#3311）；拉黑行本来就是拉黑，不重复给。 */}
            {row.kind === "favorite" && (
              <BlockForm
                jobId={row.jobId}
                scope={row.scope}
                lang={lang}
                busy={busy}
              />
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
              // 有 jobId 的行用 jobId 当 key（企业行带 o- 前缀），没有的退回
              // 带前缀的下标。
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
                  {row.jobId !== undefined && !row.readOnly && (
                    <div className="mt-2 flex gap-2">
                      <UnmarkForm
                        jobId={row.jobId}
                        scope={row.scope}
                        lang={lang}
                        busy={busy}
                      />
                      {row.kind === "favorite" && (
                        <BlockForm
                          jobId={row.jobId}
                          scope={row.scope}
                          lang={lang}
                          busy={busy}
                        />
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

// Worker 的 Assignment 详情（#235 最小版）：抢单成功后 302 跳到这里，
// 显示工单标题、状态徽章、5 节点 Timeline（#301，设计稿「Assignment
// 详情」的「顶部 Timeline」）与时间窗口；签到、完工凭证的操作由 #238
// 补。getAssignment 对所有登录用户开放（只按查看者裁剪隐私数据，
// #236），不校验本人——「不是本人的 Assignment」由本路由挡成 404，与
// 不存在的 id 走同一个 404（响应不带该单内容）。Assignment 上没有标题，
// 要用 jobId 经查询门面取 Job（地址同样按查看者裁剪）。
import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.assignments.$assignmentId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import { warrantyEndsAt } from "../core/warranty";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";
import { assignmentTimeline } from "../worker/assignment-timeline";

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  const commands = commandsFor(user, marketplace);
  const assignment = await commands.getAssignment(params.assignmentId);
  if (assignment === undefined || assignment.workerId !== user.id) {
    throw data(null, { status: 404 });
  }
  const job = await commands.getJob(assignment.jobId);
  if (job === undefined) {
    throw data(null, { status: 404 });
  }
  // 字段逐个列（conventions：不整体下发 Job）；时间窗口在服务端格式化。
  // Timeline 同样：纯函数在服务端算好 5 个节点并把时间格式化成串——
  // loader 只下发 { label, time?, state }，不下发 assignment / evidence /
  // 定位（组件里也不格式化 Date，app/ui/timeline.tsx 头注释）。
  // 质保到期日（#329）同样在服务端算好：只在已验收（accepted）时下发，
  // 天数取自 Job 发布时的 Category 快照，无质保时为 null（页面不显示）。
  const warrantyEndDate =
    assignment.status === "accepted" && assignment.acceptedAt !== undefined
      ? warrantyEndsAt(assignment.acceptedAt, job.category?.warrantyDays)
      : null;
  return {
    lang,
    title: job.title,
    status: assignment.status,
    timeline: assignmentTimeline(assignment, lang),
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    warrantyEndDate,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 requester.jobs.$jobId.tsx）。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.assignment.metaTitle") },
  ];
}

export default function WorkerAssignmentPage() {
  const { lang, title, status, timeline, timeWindowText, warrantyEndDate } =
    useLoaderData<typeof loader>();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {title}
            <StatusBadge
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          </span>
        }
        actions={
          <Button as="link" variant="secondary" to="/worker/jobs">
            {t(lang, "worker.assignment.backToJobs")}
          </Button>
        }
      />
      {/* 设计稿「Assignment 详情」：顶部 Timeline（PageHeader 之后、
          时间窗口 Card 之前）。 */}
      <Card>
        <Timeline items={timeline} />
      </Card>
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
      </Card>
      {/* 质保到期日（#329）：Acceptance 之后才有；没有质保（快照 N = 0 /
          旧 Job 没有快照）时 loader 下发 null，整块不渲染。 */}
      {warrantyEndDate !== null && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.warrantyEndsAt")}
            <span className="ml-2 text-foreground tabular-nums">
              {warrantyEndDate}
            </span>
          </p>
        </Card>
      )}
    </div>
  );
}

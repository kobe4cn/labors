// Worker 的 Assignment 详情（#235 最小版）：抢单成功后 302 跳到这里，先
// 只显示工单标题、状态徽章与时间窗口；Timeline、签到、完工凭证由后续
// 子票补。getAssignment 对所有登录用户开放（只按查看者裁剪隐私数据，
// #236），不校验本人——「不是本人的 Assignment」由本路由挡成 404，与
// 不存在的 id 走同一个 404（响应不带该单内容）。Assignment 上没有标题，
// 要用 jobId 经查询门面取 Job（地址同样按查看者裁剪）。
import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/worker.assignments.$assignmentId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { StatusBadge } from "../ui/status-badge";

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
  return {
    lang,
    title: job.title,
    status: assignment.status,
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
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
  const { lang, title, status, timeWindowText } =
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
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
      </Card>
    </div>
  );
}

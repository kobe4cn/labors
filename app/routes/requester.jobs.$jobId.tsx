// Requester 的工单详情页（#143，design-system/labors/pages/requester.md
// 「工单详情 / 验收」——Worker 卡片、Timeline、验收操作在后续票）：显示
// 工单标题、描述、状态徽章、新西兰本地时间的时间窗口，以及
// PriceBreakdown（Job 价格与 Service Fee 分两行、合计单独一行，ADR 0004）。
// Service Fee 不按当前费率重算，取账本里这单实际收的金额（经
// requesterJobRows 汇总）。发布页付款成功后跳到这里（下一张子票）。
import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/requester.jobs.$jobId";

import { requireRole } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { requesterJobRows } from "../requester/job-rows";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { StatusBadge } from "../ui/status-badge";

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  const repo = getServerRepository();
  const [job, assignments, ledger] = await Promise.all([
    repo.getJob(params.jobId),
    repo.listAssignments(),
    repo.listLedgerEntries(),
  ]);
  // requesterJobRows 只保留 requesterId 相符的 Job：jobId 不存在与不是本人
  // 的单在这里都得不到行，走同一个 404（不区分两者，响应不带该单内容）。
  const row = job
    ? requesterJobRows(user.id, [job], assignments, ledger)[0]
    : undefined;
  if (row === undefined || job === undefined) {
    throw data(null, { status: 404 });
  }
  // loader 数据要过 JSON 序列化：时间窗口在服务端格式化成展示串再下发。
  return {
    lang,
    title: row.title,
    description: job.description,
    status: row.status,
    timeWindowText: formatTimeWindow(row.timeWindow, lang),
    jobPriceCents: row.jobPriceCents,
    serviceFeeCents: row.serviceFeeCents,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），但 loaderData
  // 仍是 undefined：照列表页直接写 loaderData.lang 会崩，回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "requester.jobDetail.metaTitle") },
  ];
}

export default function RequesterJobDetailPage() {
  const { lang, title, description, status, timeWindowText, jobPriceCents, serviceFeeCents } =
    useLoaderData<typeof loader>();

  // Job 价格 / Service Fee 用术语键、合计用价格键（同 dev.ui 的用法）。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };

  return (
    <div className="flex flex-col gap-6">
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
          <Button as="link" variant="secondary" to="/requester/jobs">
            {t(lang, "requester.jobDetail.backToList")}
          </Button>
        }
      />
      <Card>
        <h2 className="text-base font-semibold">
          {t(lang, "requester.jobDetail.descriptionTitle")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
        {/* 描述按原文显示（用户内容保存原文与原文语言，#5 的 TranslatedText 后补）。 */}
        <p className="mt-3 whitespace-pre-line text-sm">{description.text}</p>
      </Card>
      <Card>
        <PriceBreakdown
          audience="requester"
          jobPriceCents={jobPriceCents}
          serviceFeeCents={serviceFeeCents}
          labels={priceLabels}
          lang={lang}
        />
      </Card>
    </div>
  );
}

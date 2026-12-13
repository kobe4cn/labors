// 个人 Requester 的付款页（#1011，#520 拆）：/requester/jobs/:jobId/pay。
// 三行列出 Job 价格、Service Fee、合计（ADR 0004 价格透明）；金额取付款
// 记录（job_payments）落库时按 Category 快照费率算好的 price / fee，本页
// 不重算。门禁在本路由自己的 loader：只有该 Job 的 Requester 本人能打开
// （Job 不存在、别人的单、Organization 名义的单、非 Requester 角色一律
// 同一个 404），门禁在状态判断之前——先 404 再 redirect，别人就不能从
// 跳转结果探出 Job 的状态。本票不放 Payment Element、不改发布后的跳转
// （下一张子票）。
import { data, redirect, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.jobs.$jobId.pay";

import { requireUser } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Card } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { requesterNavItems } from "../ui/role-navs";
import { RequesterShell } from "../ui/shell-requester";

export async function loader({ request, params }: Route.LoaderArgs) {
  const user = await requireUser(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  const job = await repo.getJob(params.jobId);
  // 门禁在前、状态在后（见文件头注释）：三种情况同一个 404，不暴露
  // id 是否存在、Job 归谁、处于什么状态。Organization 单的 requesterId
  // 是 orgId（ADR 0007），个人 Requester（含其 Member）自然落进 404。
  if (
    user.role !== "requester" ||
    job === undefined ||
    job.requesterId !== user.id
  ) {
    throw data(null, { status: 404 });
  }
  if (job.status !== "pendingPayment") {
    throw redirect(`/requester/jobs/${job.id}`);
  }
  // 付款记录与 Job 同一事务落库（saveJobAwaitingPayment），正常都在；
  // 没有时（异常数据）也回详情页，不在付款页上继续。
  const payment = await repo.getJobPayment(job.id);
  if (payment === undefined) {
    throw redirect(`/requester/jobs/${job.id}`);
  }
  return {
    lang,
    jobPriceCents: payment.price,
    serviceFeeCents: payment.fee,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / redirect 时框架不走本模块的 meta（root ErrorBoundary 渲染），
  // 但 loaderData 仍是 undefined：回退默认语言 en（写法同 Job 详情页）。
  return [
    { title: t(loaderData?.lang ?? "en", "requester.pay.metaTitle") },
  ];
}

export default function RequesterJobPayPage() {
  const { lang, jobPriceCents, serviceFeeCents } =
    useLoaderData<typeof loader>();
  // Job 价格 / Service Fee 用术语键、合计用价格键（同详情页的 priceLabels
  // 与 dev.ui 的用法），不为本页另写一套标签。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    total: t(lang, "common.price.total"),
  };

  // 页面在 Requester 布局之外（布局 loader 是 requireRole，Worker /
  // Operator 会得 403，本页要求 404），自己挂 RequesterShell（写法同
  // 聊天页的 Requester 分支）；布局外的页面没有通知铃铛，可以接受。
  const { nav, mobileNav } = requesterNavItems(lang);
  return (
    <RequesterShell
      nav={nav}
      mobileNav={mobileNav}
      activeKey="myJobs"
      postJobLabel={t(lang, "common.nav.requester.postJob")}
      postJobTo="/requester/jobs/new"
      userMenuLabel={t(lang, "common.ui.userMenu")}
      navLabel={t(lang, "requester.shell.navLabel")}
      mobileNavLabel={t(lang, "requester.shell.mobileNavLabel")}
    >
      <div className="flex flex-col gap-4">
        <PageHeader
          title={t(lang, "requester.pay.title")}
          description={t(lang, "requester.pay.description")}
        />
        <Card>
          {/* Payment Element 由下一张子票接入（#520 拆），本票只有金额。 */}
          <PriceBreakdown
            audience="requester"
            jobPriceCents={jobPriceCents}
            serviceFeeCents={serviceFeeCents}
            labels={priceLabels}
            lang={lang}
          />
        </Card>
      </div>
    </RequesterShell>
  );
}

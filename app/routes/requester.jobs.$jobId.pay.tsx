// 个人 Requester 的付款页（#1011、#1012，#520 拆）：/requester/jobs/:jobId/pay。
// 三行列出 Job 价格、Service Fee、合计（ADR 0004 价格透明）；金额取付款
// 记录（job_payments）落库时按 Category 快照费率算好的 price / fee，本页
// 不重算。门禁在本路由自己的 loader：只有该 Job 的 Requester 本人能打开
// （Job 不存在、别人的单、Organization 名义的单、非 Requester 角色一律
// 同一个 404），门禁在状态判断之前——先 404 再 redirect，别人就不能从
// 跳转结果探出 Job 的状态。#1012 起内嵌 Stripe Payment Element（ADR 0010）：
// loader 只下发付款要素（publishable key 与 client secret），确认走
// stripe.confirmPayment，回跳 return_url；Job 状态不在这里推进，由
// webhook（#860）结算。client secret 只经 loader 下发给本人页面：不落库、
// 不打日志、不进错误信息。
import { data, redirect, useLoaderData } from "react-router";

import type { Route } from "./+types/requester.jobs.$jobId.pay";

import { requireUser } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  getServerPaymentGateway,
  isPaymentCollectionAvailable,
  paymentCollectionStatus,
  readStripePublishableKey,
} from "../core/marketplace.server";
import { readAppOrigin } from "../http.server";
import { Alert } from "../ui/alert";
import { Card } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { requesterNavItems } from "../ui/role-navs";
import { RequesterShell } from "../ui/shell-requester";
import { StripePaymentForm } from "../ui/stripe-payment-form";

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
  // 付款记录不是 pending 或还没补 intent id（#1011 审查：webhook 乱序
  // 到达时付款记录会先于 Job 推进）都回详情页，不把用过的 client
  // secret 再发一遍。
  if (payment.status !== "pending" || payment.paymentIntentId === undefined) {
    throw redirect(`/requester/jobs/${job.id}`);
  }
  // 先判收款开关、再查公钥，最后才调网关（#1452）：收款不可用（如 e2e
  // 配了假的测试 key 但没放行）时直接按不可付款返回——拿假 key 调
  // getPaymentIntent 会去请求 api.stripe.com（CI 不连外网，#441）。
  // #1874：开关的完整状态一并下发，testPaymentMode 决定付款页的「测试
  // 支付」提示（判定与发布表单 / 复核页同一套 paymentCollectionStatus）。
  const collection = paymentCollectionStatus();
  const publishableKey = isPaymentCollectionAvailable()
    ? readStripePublishableKey()
    : undefined;
  if (publishableKey === undefined) {
    return {
      lang,
      jobPriceCents: payment.price,
      serviceFeeCents: payment.fee,
      paymentsAvailable: collection.available,
      testPaymentMode: collection.testMode,
      publishableKey: undefined,
      clientSecret: undefined,
      returnUrl: undefined,
    };
  }
  // 网关查不到（Stripe 短暂故障；dev 重启后 Fake 不认识别的进程建的
  // intent）降级为「暂时无法付款」，不 500：金额还能看，重试刷新即可；
  // 状态与扣款由 webhook 和对账规则兜底（#860、#1033），不在这里推进。
  let clientSecret: string | undefined;
  try {
    const intent = await getServerPaymentGateway().getPaymentIntent(
      payment.paymentIntentId,
    );
    // 离线扣款形态的 intent 没有 client secret（Member 以 Organization
    // 名义发布时才建，个人页走不到，防御性兜底）：同样不渲染付款控件。
    clientSecret = intent.clientSecret ?? undefined;
  } catch {
    clientSecret = undefined;
  }
  // confirm 成功后 Stripe 整页回跳到 return_url：必须用 APP_ORIGIN 拼
  // 绝对地址（生产 request.url 是反代后的 http，不能当本站来源）。末尾
  // 带 ?paid=1（#1874）：详情页据此进入「正在确认付款」的自动等待；
  // Stripe 回跳时会再追加 payment_intent、payment_intent_client_secret、
  // redirect_status（secret 不落库、不打日志，详情页 loader 只读 paid）。
  const returnUrl = `${readAppOrigin() ?? new URL(request.url).origin}/requester/jobs/${job.id}?paid=1`;
  return {
    lang,
    jobPriceCents: payment.price,
    serviceFeeCents: payment.fee,
    paymentsAvailable: collection.available,
    testPaymentMode: collection.testMode,
    publishableKey,
    clientSecret,
    returnUrl,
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
  const {
    lang,
    jobPriceCents,
    serviceFeeCents,
    paymentsAvailable,
    testPaymentMode,
    publishableKey,
    clientSecret,
    returnUrl,
  } = useLoaderData<typeof loader>();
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
  // 付款要素齐了才渲染 Payment Element；缺公钥 / 缺 client secret 时只
  // 显示提示（生产没配 Stripe、或网关上的 intent 没有 client secret）。
  const paymentReady =
    publishableKey !== undefined &&
    clientSecret !== undefined &&
    returnUrl !== undefined;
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
      signOutLabel={t(lang, "common.ui.signOut")}
    >
      <div className="flex flex-col gap-4">
        <PageHeader
          title={t(lang, "requester.pay.title")}
          description={t(lang, "requester.pay.description")}
        />
        <Card>
          <PriceBreakdown
            audience="requester"
            jobPriceCents={jobPriceCents}
            serviceFeeCents={serviceFeeCents}
            labels={priceLabels}
            lang={lang}
          />
          {/* #1874：测试支付提示与发布表单 / 复核页同一套判定与文案
              （paymentCollectionStatus 的 testMode）——dev 恒为测试模式，
              生产 live 密钥是真实扣款，不提示。 */}
          {paymentsAvailable && testPaymentMode && (
            <div className="mt-4">
              <Alert
                tone="warning"
                title={t(lang, "requester.postJob.testPayment.title")}
              >
                {t(lang, "requester.postJob.testPayment.body")}
              </Alert>
            </div>
          )}
          {paymentReady ? (
            <StripePaymentForm
              publishableKey={publishableKey}
              clientSecret={clientSecret}
              returnUrl={returnUrl}
              lang={lang}
            />
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">
              {t(lang, "requester.pay.unavailable")}
            </p>
          )}
        </Card>
      </div>
    </RequesterShell>
  );
}

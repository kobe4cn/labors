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
// 不打日志、不进错误信息。#2123 起支持 ?topUp= 补付分支（ADR 0018）：
// 对一笔 pending 的 Top-up 分开显示差额与 Service Fee 差额（ADR 0004）、
// 用这笔 Top-up 自己的 PI 付款；门禁放宽到 Organization 成员（ADR 0010，
// loadRequesterJobAccess），其余一切照旧。#2125 起补付分支在下发前核对
// 这笔补付还能不能付（见 topUpIntentUsable 与 loaderTopUp）。
import { data, redirect, useLoaderData, useParams } from "react-router";

import type { Route } from "./+types/requester.jobs.$jobId.pay";

import type { Cents } from "../core/money";
import type { Repository, User } from "../core/ports";
import type { PaymentIntentInfo } from "../core/ports/payments";
import type { Job, TopUp } from "../core/ports/job";
import { requireUser } from "../auth/session.server";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  getServerPaymentGateway,
  isPaymentCollectionAvailable,
  paymentCollectionStatus,
  readStripePublishableKey,
} from "../core/marketplace.server";
import { readAppOrigin } from "../http.server";
import { loadRequesterJobAccess } from "../requester/job-access";
import { canPayTopUp } from "../core/payment-limit";
import { paymentTotal } from "../core/payment-fee";
import { Alert } from "../ui/alert";
import { Card } from "../ui/card";
import { Money } from "../ui/money";
import { PageHeader } from "../ui/page-header";
import { PriceBreakdown } from "../ui/price-breakdown";
import { requesterNavItems } from "../ui/role-navs";
import { RequesterShell } from "../ui/shell-requester";
import { StripePaymentForm } from "../ui/stripe-payment-form";

/** 付款要素（首次付款与补付两分支共用，#2123 抽出）：收款开关的完整
 * 状态与三件套——缺公钥 / 缺 client secret 时只有状态、returnUrl 为空，
 * 页面据此显示「暂时无法付款」。 */
interface PaymentElements {
  paymentsAvailable: boolean;
  testPaymentMode: boolean;
  publishableKey?: string;
  clientSecret?: string;
  returnUrl?: string;
}

/** 付款页 loader 数据（#2123 起两分支）：initial 首次付款（Job 价格 /
 * Service Fee / 支付手续费 / 合计四行，#2993；returnUrl 带 ?paid=1 让详情页
 * 进入自动等待）；topUp 补付（差额、Service Fee 差额、支付手续费三行，
 * #2993；returnUrl 直接回详情页）。支付手续费都取落库快照，本页不重算。 */
type PayLoaderData = PaymentElements &
  (
    | {
        kind: "initial";
        lang: Lang;
        jobPriceCents: Cents;
        serviceFeeCents: Cents;
        /** 支付手续费（ADR 0033 §6，#2993）：付款记录的快照。 */
        paymentFeeCents: Cents;
      }
    | {
        kind: "topUp";
        lang: Lang;
        topUpAmountCents: Cents;
        topUpFeeCents: Cents;
        /** 这笔补付的支付手续费（ADR 0033 §6，#2993）的快照。 */
        topUpPaymentFeeCents: Cents;
        /** 补付类型（#2280）：stale 提示按类型区分——Price Change 提示
         * 放弃后重新加价，Variation 的提示再按 variationExpiredUnpaid 选
         * 正文（#3894）。 */
        topUpKind: TopUp["kind"];
        /** 这笔补付已不能付（#2125）：付款要素整体不下发，页面按
         * topUpKind 给对应提示。 */
        topUpStale: boolean;
        /** 对应的 Variation 是否真的到期未付款（#3894）：只有这时
         * Variation 的失效提示才写「已过期（未付款）」。补付失效本身不
         * 区分原因（PI 被到期 / void 规则取消、停在页面上时 PI 被取消），
         * 其余一律 false、页面给宽泛的「补付已失效」正文。Price Change
         * 恒为 false。 */
        variationExpiredUnpaid: boolean;
      }
  );

/** 不下发付款三件套、只带收款开关状态（页面据此不渲染付款控件）。 */
function noPaymentElements(): PaymentElements {
  const collection = paymentCollectionStatus();
  return {
    paymentsAvailable: collection.available,
    testPaymentMode: collection.testMode,
    publishableKey: undefined,
    clientSecret: undefined,
    returnUrl: undefined,
  };
}

/**
 * 付款要素（两分支同一套，#2123 前是首次付款分支的内联代码）：先判收款
 * 开关、再查公钥，最后才调网关（#1452）：收款不可用（如 e2e 配了假的
 * 测试 key 但没放行）时直接按不可付款返回——拿假 key 调 getPaymentIntent
 * 会去请求 api.stripe.com（CI 不连外网，#441）。网关查不到（Stripe 短暂
 * 故障；dev 重启后 Fake 不认识别的进程建的 intent）降级为「暂时无法
 * 付款」，不 500：金额还能看，重试刷新即可；状态与扣款由 webhook 和
 * 对账规则兜底（#860、#1033），不在这里推进。returnUrl 用 APP_ORIGIN 拼
 * 绝对地址（生产 request.url 是反代后的 http，不能当本站来源）。
 */
async function paymentElements(
  request: Request,
  paymentIntentId: string,
  returnUrlPath: string,
  acceptIntent: (intent: PaymentIntentInfo) => boolean = () => true,
): Promise<{ elements: PaymentElements; intentRejected: boolean }> {
  // #1874：开关的完整状态一并下发，testPaymentMode 决定付款页的「测试
  // 支付」提示（判定与发布表单 / 复核页同一套 paymentCollectionStatus）。
  const collection = paymentCollectionStatus();
  const publishableKey = isPaymentCollectionAvailable()
    ? readStripePublishableKey()
    : undefined;
  const withoutElements = noPaymentElements();
  if (publishableKey === undefined) {
    return { elements: withoutElements, intentRejected: false };
  }
  let clientSecret: string | undefined;
  try {
    const intent =
      await getServerPaymentGateway().getPaymentIntent(paymentIntentId);
    // 调用方核对 intent 不能再付（#2125 补付分支）：三件套一个都不下发，
    // 由调用方换成「已不能付款」的提示。
    if (!acceptIntent(intent)) {
      return { elements: withoutElements, intentRejected: true };
    }
    // 离线扣款形态的 intent 没有 client secret（Member 以 Organization
    // 名义发布时才建，个人页走不到，防御性兜底）：同样不渲染付款控件。
    clientSecret = intent.clientSecret ?? undefined;
  } catch {
    clientSecret = undefined;
  }
  // confirm 成功后 Stripe 整页回跳到 return_url：末尾带不带 ?paid=1 由
  // 分支决定（#1874：详情页的「付款确认中」自动等待只认首次付款的
  // pendingPayment）。Stripe 回跳时会再追加 payment_intent、
  // payment_intent_client_secret、redirect_status（secret 不落库、不打
  // 日志，详情页 loader 只读 paid）。
  return {
    elements: {
      paymentsAvailable: collection.available,
      testPaymentMode: collection.testMode,
      publishableKey,
      clientSecret,
      returnUrl: `${readAppOrigin() ?? new URL(request.url).origin}${returnUrlPath}`,
    },
    intentRejected: false,
  };
}

/**
 * 补付的 PI 还能不能付（#2125，人的决定见 #2125 评论问题 2）：只有
 * canceled 与金额对不上（≠ amount + fee + paymentFee 三项合计，#2964
 * ——金额只有两项的是费率功能上线前建的旧 PI，不复用，放弃后重新
 * 加价会另建）算不能付。requires_payment_method——包括付款失败后带
 * declineCode 的——按 Stripe 的 PaymentIntent 生命周期可以用同一个
 * client secret 重试。Core 沿用旧 PI 时不查状态，这里是唯一防线。
 */
function topUpIntentUsable(topUp: TopUp, intent: PaymentIntentInfo): boolean {
  return (
    intent.status !== "canceled" &&
    intent.amount ===
      paymentTotal({
        price: topUp.amount,
        fee: topUp.fee,
        paymentFee: topUp.paymentFee,
      })
  );
}

/**
 * 这类 Top-up 在当前 Job 状态下还能不能付（#2186 人的决定）：price_change
 * 沿用 #2123 的 open 门禁——补付没到账就被 Grab，加价不再能生效，不能
 * 付；variation 只存在于被 Grab 的 Assignment 上，履约期间 Job 一直是
 * grabbed，看 grabbed——cancelled、expired、completed 等一律不能付。
 * 2 小时回应窗口不在这里拦：到账时 confirmTopUp 自会校验并全额退回
 *（#2185）。
 */
function topUpPayableAtStatus(
  kind: TopUp["kind"],
  status: Job["status"],
): boolean {
  return kind === "variation" ? status === "grabbed" : status === "open";
}

/**
 * ?topUp= 补付分支（#2123，ADR 0018）：对一笔 pending 的 Top-up 下发付款
 * 要素。门禁用 loadRequesterJobAccess（本人单放行、Organization 单实时查
 * 成员，ADR 0010），在读 Top-up 之前；之后每条不满足——参数重复、id 查
 * 不到（形状非法时 getTopUp 直接返回 undefined）、不属于这张 Job、不是
 * pending、Job 状态不让付（按 kind 分开判，见 topUpPayableAtStatus）、
 * 还没补 PI id、付这笔补付的权限不够（#2352，canPayTopUp：Variation
 * 任何 Member 都能付，Price Change 的普通 Member 要有覆盖新总额的额度，
 * admin 不限）——都抛同一个 404，不泄露
 * Top-up 是否存在（口径同首次付款分支，ADR 0007）。
 */
async function loaderTopUp(
  request: Request,
  lang: Lang,
  repo: Repository,
  user: Pick<User, "id" | "role">,
  jobId: string,
  topUpIds: readonly string[],
): Promise<PayLoaderData> {
  // 非 requester 角色（Worker / Operator）与首次付款分支同一个 404：
  // 本页是 Requester 的付款页，成员关系也只在 requester 里查。
  if (user.role !== "requester") {
    throw data(null, { status: 404 });
  }
  const access = await loadRequesterJobAccess(repo, user, jobId);
  if (access === undefined) {
    throw data(null, { status: 404 });
  }
  const job = access.job;
  const topUp =
    topUpIds.length === 1 ? await repo.getTopUp(topUpIds[0]) : undefined;
  if (
    topUp === undefined ||
    topUp.jobId !== job.id ||
    topUp.status !== "pending" ||
    topUp.paymentIntentId === undefined ||
    !topUpPayableAtStatus(topUp.kind, job.status)
  ) {
    throw data(null, { status: 404 });
  }
  // 付款权限（#2352，ADR 0010 与 #2172 人的决定）：没被授予额度或额度
  // 不够的普通 Member 付不了 Price Change 补付，同一个 404。放在 stale
  // 判断之前——stale 的补付 canPayTopUp 同样按 newPrice 判，没权限的人
  // 不能从 stale 提示探出补付存在；也在调网关之前，不下发付款要素。
  if (!canPayTopUp(access.member, topUp, job)) {
    throw data(null, { status: 404 });
  }
  const shown = {
    kind: "topUp" as const,
    lang,
    topUpKind: topUp.kind,
    topUpAmountCents: topUp.amount,
    topUpFeeCents: topUp.fee,
    topUpPaymentFeeCents: topUp.paymentFee,
    // #3894：用归属门已读出的本 Job 的 Assignment 判定，不再多查一次
    //（#3762 后的口径）。查不到 Assignment 或下标越界按 false。
    variationExpiredUnpaid:
      topUp.kind === "variation" &&
      access.assignments.find((a) => a.id === topUp.assignmentId)
        ?.variations[topUp.variationIndex]?.status === "expiredUnpaid",
  };
  // 补付期间降过价（#2136 代理验收补充）：差额按「加价时的旧价 →
  // newPrice」算，现价 + 差额已不等于 newPrice，付完会被 confirmTopUp
  // 全额退回、白扣一次。不必问网关，直接按不能付处理。
  if (
    topUp.kind === "price_change" &&
    job.price + topUp.amount !== topUp.newPrice
  ) {
    return { ...shown, topUpStale: true, ...noPaymentElements() };
  }
  // returnUrl 直接回详情页：不带 ?paid=1——详情页的「付款确认中」
  // 轮询只认首次付款的 pendingPayment，补付到账由 webhook 推进（Top-up
  // 转 applied），Job 状态不在这页推进。
  const { elements, intentRejected } = await paymentElements(
    request,
    topUp.paymentIntentId,
    `/requester/jobs/${job.id}`,
    (intent) => topUpIntentUsable(topUp, intent),
  );
  return { ...shown, topUpStale: intentRejected, ...elements };
}

export async function loader({ request, params }: Route.LoaderArgs): Promise<PayLoaderData> {
  const user = await requireUser(request);
  const lang = await getLang(request);
  const repo = getServerRepository();
  // ?topUp= 按参数存在分派（#2123），先于首次付款分支的归属门禁与状态
  // 判断：值不合法也要走补付分支得 404，不能掉回首次付款流程——比如把
  // null 当成「没带参数」，未带 topUp 的门禁就会放它进 302 的状态判断。
  const topUpIds = new URL(request.url).searchParams.getAll("topUp");
  if (topUpIds.length >= 1) {
    return loaderTopUp(request, lang, repo, user, params.jobId, topUpIds);
  }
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
  // confirm 成功后 Stripe 整页回跳到 return_url：末尾带 ?paid=1（#1874），
  // 详情页据此进入「付款确认中」的自动等待；补付分支的 returnUrl 在
  // loaderTopUp 里拼，不带这个参数。
  return {
    kind: "initial",
    lang,
    jobPriceCents: payment.price,
    serviceFeeCents: payment.fee,
    paymentFeeCents: payment.paymentFee,
    ...(
      await paymentElements(
        request,
        payment.paymentIntentId,
        `/requester/jobs/${job.id}?paid=1`,
      )
    ).elements,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / redirect 时框架不走本模块的 meta（root ErrorBoundary 渲染），
  // 但 loaderData 仍是 undefined：回退默认语言 en（写法同 Job 详情页）。
  const key =
    loaderData?.kind === "topUp"
      ? "requester.pay.topUp.metaTitle"
      : "requester.pay.metaTitle";
  return [{ title: t(loaderData?.lang ?? "en", key) }];
}

export default function RequesterJobPayPage() {
  const data = useLoaderData<typeof loader>();
  const {
    lang,
    paymentsAvailable,
    testPaymentMode,
    publishableKey,
    clientSecret,
    returnUrl,
  } = data;
  // Job 价格 / Service Fee / 支付手续费用术语键、合计用价格键（同详情页的
  // priceLabels 与 dev.ui 的用法），不为本页另写一套标签。
  const priceLabels = {
    jobPrice: t(lang, "common.term.jobPrice"),
    serviceFee: t(lang, "common.term.serviceFee"),
    paymentFee: t(lang, "common.term.paymentFee"),
    total: t(lang, "common.price.total"),
  };

  // 页面在 Requester 布局之外（布局 loader 是 requireRole，Worker /
  // Operator 会得 403，本页要求 404），自己挂 RequesterShell（写法同
  // 聊天页的 Requester 分支）；布局外的页面没有通知铃铛，可以接受。
  const { nav, mobileNav } = requesterNavItems(lang);
  // #2125：这笔补付已不能付时只显示「放弃后重新加价」的提示，不显示
  // 收款开关相关的「测试支付」「暂时无法付款」（说的不是这笔补付）。
  // 否则付款要素齐了才渲染 Payment Element；缺公钥 / 缺 client secret 时
  // 只显示提示（生产没配 Stripe、或网关上的 intent 没有 client secret）。
  const topUpStale = data.kind === "topUp" && data.topUpStale;
  // #2280：stale 提示按补付类型区分。Variation 的补付对应一笔已批准的
  // Variation，放弃补付并不能让加价起死回生，不提示重新加价；Price Change
  // 的补付作废后重新加价仍然可行，保持原提示。
  // #3894：Variation 的正文再按 variationExpiredUnpaid 二选一。补付失效本身
  // 不区分原因（PI 被到期规则或 void 规则取消、金额对不上、停在页面上时
  // PI 被取消），只有 Variation 真的到期未付款才写「已过期（未付款）」，
  // 其余给宽泛的一条——页面加载时 Variation 仍 pending 的 #3725 客户端
  // 路径也在其中。
  let staleKeys: { title: MessageKey; body: MessageKey };
  if (data.kind === "topUp" && data.topUpKind === "variation") {
    staleKeys = {
      title: "requester.pay.topUp.stale.variation.title",
      body:
        data.variationExpiredUnpaid
          ? "requester.pay.topUp.stale.variation.body"
          : "requester.pay.topUp.stale.variation.bodyGeneric",
    };
  } else {
    staleKeys = {
      title: "requester.pay.topUp.stale.title",
      body: "requester.pay.topUp.stale.body",
    };
  }
  // #3725：补付分支给付款表单传失效提示——Requester 停在本页期间这笔
  // 补付的 PI 被 cancelAndVoidTopUp 取消后，再点付款不该甩 Stripe 原文，
  // 改显同源的 stale 说明（文案取自上面的 staleKeys：按 topUpKind 选，
  // Variation 再按 variationExpiredUnpaid 选正文）和回 Job 详情页的链接
  //（在那里可重新发起补付）。首次付款分支不传，Stripe 的错误照旧原样
  // 展示。jobId 从路由参数来（loader 数据不带它）；参数缺失（理论不可能）
  // 时宁可不传——回落 Stripe 原文也不会指错链接。
  const { jobId } = useParams<"jobId">();
  const topUpExpired =
    data.kind === "topUp" && jobId !== undefined
      ? {
          title: t(lang, staleKeys.title),
          body: t(lang, staleKeys.body),
          jobHref: `/requester/jobs/${jobId}`,
          linkLabel: t(lang, "requester.pay.topUp.expired.backToJob"),
        }
      : undefined;
  let paymentArea: React.ReactNode;
  if (topUpStale) {
    paymentArea = (
      <div className="mt-4">
        <Alert tone="warning" title={t(lang, staleKeys.title)}>
          {t(lang, staleKeys.body)}
        </Alert>
      </div>
    );
  } else if (
    publishableKey !== undefined &&
    clientSecret !== undefined &&
    returnUrl !== undefined
  ) {
    paymentArea = (
      <StripePaymentForm
        publishableKey={publishableKey}
        clientSecret={clientSecret}
        returnUrl={returnUrl}
        lang={lang}
        topUpExpired={topUpExpired}
      />
    );
  } else {
    paymentArea = (
      <p className="mt-4 text-sm text-muted-foreground">
        {t(lang, "requester.pay.unavailable")}
      </p>
    );
  }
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
          title={t(
            lang,
            data.kind === "topUp"
              ? "requester.pay.topUp.title"
              : "requester.pay.title",
          )}
          description={t(lang, "requester.pay.description")}
        />
        <Card>
          {data.kind === "topUp" ? (
            // 补付分支（#2123，ADR 0004）：差额、Service Fee 差额与支付
            // 手续费分行，不与首次付款的金额混排；行样式与 PriceBreakdown
            // 的 Row、详情页的金额行一致（Money 展示，不重算费率）。支付
            // 手续费为 0（费率功能上线前的旧补付、平台承担）不显示这一行。
            // 合计行（#2812）样式照 PriceBreakdown 的合计行，金额是三项
            // 之和（#2993）——与这笔补付 PaymentIntent 收的金额同口径
            //（topUpIntentUsable 用的也是 paymentTotal，#2964）。
            <div className="text-sm">
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.pay.topUp.amountLabel")}
                </span>
                <Money cents={data.topUpAmountCents} lang={lang} />
              </div>
              <div className="flex items-baseline justify-between gap-4 py-1.5">
                <span className="text-muted-foreground">
                  {t(lang, "requester.pay.topUp.serviceFeeLabel")}
                </span>
                <Money cents={data.topUpFeeCents} lang={lang} />
              </div>
              {data.topUpPaymentFeeCents > 0 && (
                <div className="flex items-baseline justify-between gap-4 py-1.5">
                  <span className="text-muted-foreground">
                    {t(lang, "common.term.paymentFee")}
                  </span>
                  <Money cents={data.topUpPaymentFeeCents} lang={lang} />
                </div>
              )}
              <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1.5 font-semibold">
                <span>{t(lang, "common.price.total")}</span>
                <Money
                  cents={paymentTotal({
                    price: data.topUpAmountCents,
                    fee: data.topUpFeeCents,
                    paymentFee: data.topUpPaymentFeeCents,
                  })}
                  lang={lang}
                />
              </div>
            </div>
          ) : (
            <PriceBreakdown
              audience="requester"
              jobPriceCents={data.jobPriceCents}
              serviceFeeCents={data.serviceFeeCents}
              paymentFeeCents={data.paymentFeeCents}
              labels={priceLabels}
              lang={lang}
            />
          )}
          {/* #1874：测试支付提示与发布表单 / 复核页同一套判定与文案
              （paymentCollectionStatus 的 testMode）——dev 恒为测试模式，
              生产 live 密钥是真实扣款，不提示。 */}
          {!topUpStale && paymentsAvailable && testPaymentMode && (
            <div className="mt-4">
              <Alert
                tone="warning"
                title={t(lang, "requester.postJob.testPayment.title")}
              >
                {t(lang, "requester.postJob.testPayment.body")}
              </Alert>
            </div>
          )}
          {paymentArea}
        </Card>
      </div>
    </RequesterShell>
  );
}

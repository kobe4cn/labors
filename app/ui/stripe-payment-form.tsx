// Stripe Payment Element（#1012，ADR 0010）：付款页的付款控件，支持卡、
// Apple Pay、Google Pay（automatic_payment_methods，不传 appearance——样式
// 用 Stripe 默认主题，不写裸色值，见 no-raw-colors）。付款要素（publishable
// key 与 client secret）由付款页 loader 下发，确认在浏览器里走
// stripe.confirmPayment，带 redirect: "if_required"：卡（3DS 弹窗）、
// Apple Pay、Google Pay 不整页跳转，成功后由前端跳到 return_url 本身——
// 不让 Stripe 在 URL 上拼 payment_intent_client_secret，否则生产访问日志
// （react-router-serve 的 morgan 记完整 URL）会记下它（票面 Watch out 2）。
// 失败时把错误显示在表单里——error.message 是 Stripe 自己的文案，原样
// 展示；没有 message 时回落通用错误文案。例外是补付分支的失效类错误
// （#3725）：PI 被取消后再点付款，改显可读说明与回 Job 详情链接。
// loadStripe 必须放在
// 组件里（useState 初始化函数）：`npm run build` 会静态执行路由模块，模块
// 顶层的 promise 或模块级缓存就成了跨请求状态。SSR 安全：loadStripe 在
// 服务端 resolve 为 null，Elements 用异步 promise 渲染、客户端 effect 里
// 再接上（react-stripe-js 的约定）。
import { useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js";
import type { Stripe, StripeElements } from "@stripe/stripe-js";

import type { Lang } from "../i18n";
import { t } from "../i18n";
import { Alert } from "./alert";
import { Button } from "./button";

export function StripePaymentForm({
  publishableKey,
  clientSecret,
  returnUrl,
  lang,
  topUpExpired,
}: {
  publishableKey: string;
  clientSecret: string;
  returnUrl: string;
  lang: Lang;
  /** 补付分支传入（#3725）：已翻译的失效说明与回详情链接；首次付款
   * 分支不传，Stripe 的错误照旧原样展示。 */
  topUpExpired?: TopUpExpiredCopy;
}) {
  // useState 初始化函数只在客户端挂载时调一次（服务端 resolve null，
  // 不发请求）；promise 传给 Elements，客户端 resolve 后自动接上。
  const [stripePromise] = useState(() => loadStripe(publishableKey));
  return (
    <Elements
      stripe={stripePromise}
      // Stripe 表单文案跟应用语言走，不跟浏览器语言（Stripe 的简体中文是 zh）
      options={{ clientSecret, locale: lang === "zh-CN" ? "zh" : "en" }}
    >
      <PaymentFormInner
        returnUrl={returnUrl}
        lang={lang}
        topUpExpired={topUpExpired}
      />
    </Elements>
  );
}

/** confirmPayment 的失败结果（#3725）：除了 Stripe 的文案，把 code 与
 * intent 状态一并带回——补付分支据此识别「PI 已被取消」这类失效。 */
export interface StripePaymentFailure {
  ok: false;
  message: string | undefined;
  code?: string;
  intentStatus?: string;
}

/** 补付付款页的失效提示文案（#3725）：路由按 topUpKind 选 stale 键翻译好
 * 传入，组件不 import 字典、不查补付种类。 */
export interface TopUpExpiredCopy {
  title: string;
  body: string;
  /** 回 Job 详情页的站内路径，在那里可以重新发起补付。 */
  jobHref: string;
  linkLabel: string;
}

/**
 * 失效类错误（#3725）：Requester 停在补付付款页期间 PI 被
 * cancelAndVoidTopUp 取消，再点付款时 confirmPayment 回
 * payment_intent_unexpected_state，或带回 canceled 的 intent。
 *
 * 带回了 intent 状态时只认 canceled：Stripe 对已 succeeded / processing
 * 的 PI 再 confirm 也回 payment_intent_unexpected_state（例如同一
 * Organization 的另一成员或另一标签页已经付了），这时不能叫用户放弃补付。
 * 只有 code、没带回 intent 状态时按失效处理。
 */
export function isTopUpExpiredFailure(failure: StripePaymentFailure): boolean {
  if (failure.intentStatus !== undefined) {
    return failure.intentStatus === "canceled";
  }
  return failure.code === "payment_intent_unexpected_state";
}

/**
 * 确认付款：不整页跳转（redirect: "if_required"），返回 Stripe 的错误
 * 文案或 ok；错误时连带 code 与 payment_intent.status（#3725）。成功后由
 * 调用方跳转——付款状态仍只由 webhook 推进。
 */
export async function confirmStripePayment(
  stripe: Pick<Stripe, "confirmPayment">,
  elements: StripeElements,
  returnUrl: string,
): Promise<{ ok: true } | StripePaymentFailure> {
  const result = await stripe.confirmPayment({
    elements,
    confirmParams: { return_url: returnUrl },
    redirect: "if_required",
  });
  if (result.error !== undefined) {
    return {
      ok: false,
      message: result.error.message,
      code: result.error.code,
      intentStatus: result.error.payment_intent?.status,
    };
  }
  return { ok: true };
}

/**
 * confirmPayment 失败后的错误区（#3725）：补付分支（传了 topUpExpired）
 * 遇到失效类错误时渲染已翻译的失效说明与回 Job 详情链接，不显示 Stripe
 * 的原文；非补付分支与其他错误仍显示 Stripe 文案——error.message 是
 * Stripe 自己的文案原样展示，没有 message 时回落通用错误文案。
 */
export function StripePaymentErrorArea({
  failure,
  topUpExpired,
  lang,
}: {
  failure: StripePaymentFailure;
  topUpExpired?: TopUpExpiredCopy;
  lang: Lang;
}) {
  if (topUpExpired !== undefined && isTopUpExpiredFailure(failure)) {
    return (
      <div className="mt-4">
        <Alert tone="warning" title={topUpExpired.title}>
          {topUpExpired.body}
        </Alert>
        <Button
          as="link"
          variant="secondary"
          to={topUpExpired.jobHref}
          className="mt-4"
        >
          {topUpExpired.linkLabel}
        </Button>
      </div>
    );
  }
  return (
    <p role="alert" className="mt-3 text-sm text-destructive">
      {failure.message ?? t(lang, "requester.pay.error")}
    </p>
  );
}

function PaymentFormInner({
  returnUrl,
  lang,
  topUpExpired,
}: {
  returnUrl: string;
  lang: Lang;
  topUpExpired?: TopUpExpiredCopy;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<StripePaymentFailure | undefined>(
    undefined,
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stripe === null || elements === null || submitting) {
      return;
    }
    setSubmitting(true);
    setFailure(undefined);
    const result = await confirmStripePayment(stripe, elements, returnUrl);
    if (result.ok) {
      // 跳到 return_url 本身（不带 Stripe 拼的参数）；页面状态由 webhook
      // 推进，这里不推进。
      window.location.assign(returnUrl);
      return;
    }
    setSubmitting(false);
    setFailure(result);
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="mt-4">
        {/* 与绑定表单同款（#3025）：card 排第一，以后这里再开别的付款
            方式时不会被挤到布局外。 */}
        <PaymentElement options={{ paymentMethodOrder: ["card"] }} />
      </div>
      {failure !== undefined ? (
        <StripePaymentErrorArea
          failure={failure}
          topUpExpired={topUpExpired}
          lang={lang}
        />
      ) : null}
      <Button
        type="submit"
        className="mt-4"
        loading={submitting}
        loadingLabel={t(lang, "requester.pay.submitting")}
      >
        {submitting
          ? t(lang, "requester.pay.submitting")
          : t(lang, "requester.pay.submit")}
      </Button>
    </form>
  );
}

// Stripe Payment Element（#1012，ADR 0010）：付款页的付款控件，支持卡、
// Apple Pay、Google Pay（automatic_payment_methods，不传 appearance——样式
// 用 Stripe 默认主题，不写裸色值，见 no-raw-colors）。付款要素（publishable
// key 与 client secret）由付款页 loader 下发，确认在浏览器里走
// stripe.confirmPayment，带 redirect: "if_required"：卡（3DS 弹窗）、
// Apple Pay、Google Pay 不整页跳转，成功后由前端跳到 return_url 本身——
// 不让 Stripe 在 URL 上拼 payment_intent_client_secret，否则生产访问日志
// （react-router-serve 的 morgan 记完整 URL）会记下它（票面 Watch out 2）。
// 失败时把错误显示在表单里——error.message 是 Stripe 自己的文案，原样
// 展示；没有 message 时回落通用错误文案。loadStripe 必须放在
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
import { Button } from "./button";

export function StripePaymentForm({
  publishableKey,
  clientSecret,
  returnUrl,
  lang,
}: {
  publishableKey: string;
  clientSecret: string;
  returnUrl: string;
  lang: Lang;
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
      <PaymentFormInner returnUrl={returnUrl} lang={lang} />
    </Elements>
  );
}

/**
 * 确认付款：不整页跳转（redirect: "if_required"），返回 Stripe 的错误
 * 文案或 ok。成功后由调用方跳转——付款状态仍只由 webhook 推进。
 */
export async function confirmStripePayment(
  stripe: Pick<Stripe, "confirmPayment">,
  elements: StripeElements,
  returnUrl: string,
): Promise<{ ok: true } | { ok: false; message: string | undefined }> {
  const result = await stripe.confirmPayment({
    elements,
    confirmParams: { return_url: returnUrl },
    redirect: "if_required",
  });
  if (result.error !== undefined) {
    return { ok: false, message: result.error.message };
  }
  return { ok: true };
}

function PaymentFormInner({
  returnUrl,
  lang,
}: {
  returnUrl: string;
  lang: Lang;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(
    undefined,
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stripe === null || elements === null || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(undefined);
    const result = await confirmStripePayment(stripe, elements, returnUrl);
    if (result.ok) {
      // 跳到 return_url 本身（不带 Stripe 拼的参数）；页面状态由 webhook
      // 推进，这里不推进。
      window.location.assign(returnUrl);
      return;
    }
    setSubmitting(false);
    setErrorMessage(result.message ?? t(lang, "requester.pay.error"));
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="mt-4">
        {/* 与绑定表单同款（#3025）：card 排第一，以后这里再开别的付款
            方式时不会被挤到布局外。 */}
        <PaymentElement options={{ paymentMethodOrder: ["card"] }} />
      </div>
      {errorMessage !== undefined ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {errorMessage}
        </p>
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

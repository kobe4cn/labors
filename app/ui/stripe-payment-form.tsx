// Stripe Payment Element（#1012，ADR 0010）：付款页的付款控件，支持卡、
// Apple Pay、Google Pay（automatic_payment_methods，不传 appearance——样式
// 用 Stripe 默认主题，不写裸色值，见 no-raw-colors）。付款要素（publishable
// key 与 client secret）由付款页 loader 下发，确认在浏览器里走
// stripe.confirmPayment：成功时 Stripe 整页回跳 return_url（Promise 不再
// resolve），失败时把错误显示在表单里——error.message 是 Stripe 自己的
// 文案，原样展示；没有 message 时回落通用错误文案。loadStripe 必须放在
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
    <Elements stripe={stripePromise} options={{ clientSecret }}>
      <PaymentFormInner returnUrl={returnUrl} lang={lang} />
    </Elements>
  );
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
    const { error } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: returnUrl },
    });
    // 确认成功不会返回（Stripe 整页回跳 return_url）；返回即失败，
    // 恢复按钮并把错误留在表单里（页面状态由 webhook 推进，这里不推进）。
    setSubmitting(false);
    setErrorMessage(error?.message ?? t(lang, "requester.pay.error"));
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="mt-4">
        <PaymentElement />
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

// Stripe Payment Element 绑定付款方式（#1319，#1124 拆 4/5；ADR 0010）：
// Organization「付款方式」页的绑定 / 替换控件，公司卡与 NZ BECS Direct Debit
// 都由 Payment Element 收，能选哪些由服务端建 SetupIntent 时决定。不传
// appearance——样式用 Stripe 默认主题，不写裸色值（no-raw-colors）。付款
// 要素只有 SetupIntent 的 clientSecret：只经 action intent=start 下发、只
// 放在客户端 state 里，不进 loader、不进 URL、不打日志。确认在浏览器里走
// stripe.confirmSetup，带 redirect: "if_required"：不整页跳转，不让 Stripe
// 在 URL 上拼 setup_intent_client_secret（同付款页的付款控件）。成功后把
// setupIntent.id 交给页面提交 intent=confirm——绑不绑以服务端查到的
// SetupIntent 为准，这里不推进任何状态。Stripe 返回的错误原样显示在表单里
// （它自己的文案，不含 id）；没有文案时回落字典的绑定失败提示。
// Stripe.js 只在用户点了「绑定」、表单真正渲染之后才加载：@stripe/stripe-js
// 的默认入口一被 import 就往页面插 Stripe.js 的 <script>（模块顶层发往
// 第三方的请求，模块级还缓存着一个 promise），而本组件被页面模块静态
// import，打开付款方式页就会触发。所以 loadStripe 取自 pure 入口（调用时
// 才加载，模块顶层没有副作用），放进组件的 useState 初始化函数——`npm run
// build` 会静态执行路由模块，模块顶层的 promise 或模块级缓存就成了跨请求
// 状态。Stripe 类型仍从主入口取（type-only，不留运行时导入）。SSR 安全：
// loadStripe 在服务端 resolve 为 null，Elements 用异步 promise 渲染、
// 客户端 effect 里再接上（react-stripe-js 的约定）。
import { useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Stripe, StripeElements } from "@stripe/stripe-js";

import type { Lang } from "../i18n";
import { t } from "../i18n";
import { Button } from "./button";

export function StripeSetupForm({
  publishableKey,
  clientSecret,
  lang,
  confirming,
  onConfirmed,
  onCancel,
}: {
  publishableKey: string;
  clientSecret: string;
  lang: Lang;
  /** 服务端 intent=confirm 在途：提交按钮禁用，防重复提交。 */
  confirming: boolean;
  onConfirmed: (setupIntentId: string) => void;
  onCancel: () => void;
}) {
  // useState 初始化函数只在客户端挂载时调一次（服务端 resolve null，
  // 不发请求）；promise 传给 Elements，客户端 resolve 后自动接上。
  // 网络中断或被浏览器插件拦截时 loadStripe 会 reject：接成 null 交给
  // submitDecision，提交时提示「付款服务暂时不可用」，不留下未处理的
  // rejection（#1924）。
  const [stripePromise] = useState(() =>
    loadStripe(publishableKey).catch(() => null),
  );
  return (
    <Elements
      stripe={stripePromise}
      // Stripe 表单文案跟应用语言走，不跟浏览器语言（Stripe 的简体中文是 zh）
      options={{ clientSecret, locale: lang === "zh-CN" ? "zh" : "en" }}
    >
      <SetupFormInner
        lang={lang}
        confirming={confirming}
        onConfirmed={onConfirmed}
        onCancel={onCancel}
      />
    </Elements>
  );
}

/**
 * 确认绑定：不整页跳转（redirect: "if_required"），成功时带回
 * setupIntent.id 交给服务端核对并落库；失败时返回 Stripe 的错误文案。
 * 没有 error 却拿不到 id 同样算失败——不把 undefined 当 id 交给服务端。
 */
export async function confirmStripeSetup(
  stripe: Pick<Stripe, "confirmSetup">,
  elements: StripeElements,
): Promise<
  | { ok: true; setupIntentId: string }
  | { ok: false; message: string | undefined }
> {
  try {
    const result = await stripe.confirmSetup({
      elements,
      redirect: "if_required",
    });
    if (result.error !== undefined) {
      return { ok: false, message: result.error.message };
    }
    const setupIntentId = result.setupIntent?.id;
    if (setupIntentId === undefined) {
      return { ok: false, message: undefined };
    }
    return { ok: true, setupIntentId };
  } catch {
    // 网络异常等让 confirmSetup reject：按失败处理（不带 Stripe 文案），
    // 否则调用方的「正在绑定…」状态永远复位不了、用户也看不到提示。
    return { ok: false, message: undefined };
  }
}

/** 绑定失败的提示：有 Stripe 文案用它，没有就回落到字典里的「绑定失败」。 */
export function setupErrorText(
  lang: Lang,
  message: string | undefined,
): string {
  return message ?? t(lang, "organizationPaymentMethod.bindFailed");
}

/**
 * 提交绑定前的分流（#1924）：绑定在途（authorizing / confirming，按钮的
 * disabled 没拦住的重复提交）返回 skip——什么都不做，也不调 confirmSetup；
 * Stripe.js 没加载成功（服务端渲染、加载中、网络中断或被浏览器插件拦截时
 * stripe / elements 为 null）返回 unavailable——只在提交时提示「付款服务
 * 暂时不可用」，渲染时不显示（渲染时 stripe 本来就是 null）；其余返回 go，
 * 走 confirmSetup。
 */
export function submitDecision(s: {
  stripe: unknown;
  elements: unknown;
  authorizing: boolean;
  confirming: boolean;
}): "skip" | "unavailable" | "go" {
  if (s.authorizing || s.confirming) {
    return "skip";
  }
  if (s.stripe === null || s.elements === null) {
    return "unavailable";
  }
  return "go";
}

function SetupFormInner({
  lang,
  confirming,
  onConfirmed,
  onCancel,
}: {
  lang: Lang;
  confirming: boolean;
  onConfirmed: (setupIntentId: string) => void;
  onCancel: () => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [authorizing, setAuthorizing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(
    undefined,
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const decision = submitDecision({
      stripe,
      elements,
      authorizing,
      confirming,
    });
    if (decision === "skip") {
      return;
    }
    if (decision === "unavailable" || stripe === null || elements === null) {
      // 后半个条件只为让 TS 收窄（go 时两者必非 null）；真出现不一致也按
      // unavailable 提示，不再静默返回。
      setErrorMessage(t(lang, "organizationPaymentMethod.stripeUnavailable"));
      return;
    }
    setAuthorizing(true);
    setErrorMessage(undefined);
    const result = await confirmStripeSetup(stripe, elements);
    setAuthorizing(false);
    if (result.ok) {
      onConfirmed(result.setupIntentId);
      return;
    }
    setErrorMessage(setupErrorText(lang, result.message));
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="mt-4">
        {/* 窄屏下 tabs 布局放不下 card 与 nz_bank_account 两个 tab，Card
            被挤出可见区域、绑不了卡（#3025 R5-04）：accordion 纵向堆叠，
            card 排第一，NZ Direct 仍是第二个可选项（与 SetupIntent 开的
            allowed_payment_method_types 一致）。 */}
        <PaymentElement
          options={{
            layout: "accordion",
            paymentMethodOrder: ["card", "nz_bank_account"],
          }}
        />
      </div>
      {errorMessage !== undefined ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {errorMessage}
        </p>
      ) : null}
      <div className="mt-4 flex gap-3">
        {/* 不用 loading：它会在按钮里塞 spinner 和 sr-only 文案，进行中
            的状态只用文字表达，按钮名就是「正在绑定…」。 */}
        <Button type="submit" disabled={authorizing || confirming}>
          {authorizing || confirming
            ? t(lang, "organizationPaymentMethod.setup.submitting")
            : t(lang, "organizationPaymentMethod.setup.submit")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={authorizing || confirming}
          onClick={onCancel}
        >
          {t(lang, "organizationPaymentMethod.setup.cancel")}
        </Button>
      </div>
    </form>
  );
}

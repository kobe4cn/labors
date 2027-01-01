// StripePaymentForm 渲染测试（#1012）：mock 掉 Stripe 两个包（沙箱不联网，
// 门槛也不配密钥），只锁渲染接线——loadStripe 以 publishableKey 调用且在
// 组件内（不能是模块顶层）、Elements 的 options 带 clientSecret、提交按钮
// 与 PaymentElement 都渲染、文案走字典。confirmPayment 的提交路径要真
// 浏览器（e2e / Browser check 覆盖），静态渲染测不了事件。
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
// 被 vi.mock 拦下：loadStripe 是 mock 函数，类型上仍按包的类型导出。
import { loadStripe } from "@stripe/stripe-js";

vi.mock("@stripe/stripe-js", () => ({
  loadStripe: vi.fn(() => Promise.resolve({ _fakeStripe: true })),
}));

vi.mock("@stripe/react-stripe-js", () => ({
  Elements: ({
    children,
    options,
  }: {
    children: ReactNode;
    options: unknown;
  }) =>
    createElement(
      "div",
      // options 序列化进 DOM 才能静态断言（clientSecret 下发给了 Elements）。
      { "data-elements-options": JSON.stringify(options) },
      children,
    ),
  PaymentElement: ({
    options,
  }: {
    options?: unknown;
  }) =>
    createElement("div", {
      "data-payment-element": "",
      // 传给 PaymentElement 的 options 序列化进 DOM 才能静态断言（#3025
      // 的付款方式顺序下发给 Stripe）。
      ...(options === undefined
        ? {}
        : { "data-payment-element-options": JSON.stringify(options) }),
    }),
  useStripe: () => ({}),
  useElements: () => ({}),
}));

import {
  StripePaymentErrorArea,
  StripePaymentForm,
  confirmStripePayment,
  type StripePaymentFailure,
  type TopUpExpiredCopy,
} from "./stripe-payment-form";
import { t } from "../i18n";

const mockLoadStripe = vi.mocked(loadStripe);

describe("StripePaymentForm", () => {
  it("loadStripe 以 publishableKey 调用，Elements 的 options 带 clientSecret", () => {
    const html = renderToStaticMarkup(
      createElement(StripePaymentForm, {
        publishableKey: "pk_test_render",
        clientSecret: "pi_secret_render",
        returnUrl: "https://labors.example/requester/jobs/j1",
        lang: "en",
      }),
    );

    expect(mockLoadStripe).toHaveBeenCalledWith("pk_test_render");
    expect(html).toContain("pi_secret_render");
    expect(html).toContain("data-payment-element");
  });

  it("PaymentElement 收到 card 排第一的付款方式顺序（#3025，与绑定表单同款）", () => {
    const html = renderToStaticMarkup(
      createElement(StripePaymentForm, {
        publishableKey: "pk_test_render",
        clientSecret: "pi_secret_render",
        returnUrl: "https://labors.example/requester/jobs/j1",
        lang: "en",
      }),
    );

    const attr = html.match(/data-payment-element-options="([^"]*)"/)?.[1];
    expect(attr).toBeDefined();
    const options = JSON.parse(
      // renderToStaticMarkup 把属性值里的引号转义成 &quot;。
      attr!.replaceAll("&quot;", '"'),
    ) as Record<string, unknown>;
    expect(options).toEqual({ paymentMethodOrder: ["card"] });
  });

  it.each([
    { lang: "en" as const, submit: "Pay now" },
    { lang: "zh-CN" as const, submit: "立即支付" },
  ])("$lang：提交按钮文案走字典（不写死在组件里）", ({ lang, submit }) => {
    const html = renderToStaticMarkup(
      createElement(StripePaymentForm, {
        publishableKey: "pk_test_render",
        clientSecret: "pi_secret_render",
        returnUrl: "https://labors.example/requester/jobs/j1",
        lang,
      }),
    );

    expect(html).toContain(submit);
    // Stripe 表单文案跟应用语言（不跟浏览器语言）
    expect(html).toContain(
      `&quot;locale&quot;:&quot;${lang === "zh-CN" ? "zh" : "en"}&quot;`,
    );
  });

  describe("confirmStripePayment", () => {
    const elements = { _fakeElements: true } as never;

    it("不整页跳转、return_url 原样传给 Stripe（回跳 URL 不带 client secret 进访问日志）", async () => {
      const confirmPayment = vi.fn(() =>
        Promise.resolve({ paymentIntent: { status: "succeeded" } }),
      );

      const result = await confirmStripePayment(
        { confirmPayment } as never,
        elements,
        "https://labors.example/requester/jobs/j1",
      );

      expect(confirmPayment).toHaveBeenCalledWith({
        elements,
        confirmParams: {
          return_url: "https://labors.example/requester/jobs/j1",
        },
        redirect: "if_required",
      });
      expect(result).toEqual({ ok: true });
    });

    it("Stripe 返回错误时带回它的文案", async () => {
      const confirmPayment = vi.fn(() =>
        Promise.resolve({ error: { message: "Your card was declined." } }),
      );

      const result = await confirmStripePayment(
        { confirmPayment } as never,
        elements,
        "https://labors.example/requester/jobs/j1",
      );

      expect(result).toEqual({
        ok: false,
        message: "Your card was declined.",
      });
    });

    it("Stripe 错误的 code 与 payment_intent.status 一并带回（#3725 识别补付失效）", async () => {
      const confirmPayment = vi.fn(() =>
        Promise.resolve({
          error: {
            code: "payment_intent_unexpected_state",
            message: "This PaymentIntent could not be confirmed.",
            payment_intent: { status: "canceled" },
          },
        }),
      );

      const result = await confirmStripePayment(
        { confirmPayment } as never,
        elements,
        "https://labors.example/requester/jobs/j1",
      );

      expect(result).toEqual({
        ok: false,
        message: "This PaymentIntent could not be confirmed.",
        code: "payment_intent_unexpected_state",
        intentStatus: "canceled",
      });
    });
  });

  describe("StripePaymentErrorArea（#3725 补付失效提示）", () => {
    // 真 Stripe 对已取消的 PaymentIntent 回 payment_intent_unexpected_state
    // 并带回 canceled 的 intent；补付分支两种形状单独出现都要认出失效。
    const expiredMessage =
      "This PaymentIntent can no longer be confirmed.";
    const expiredFailures: StripePaymentFailure[] = [
      {
        ok: false,
        message: expiredMessage,
        code: "payment_intent_unexpected_state",
        intentStatus: "canceled",
      },
      { ok: false, message: expiredMessage, intentStatus: "canceled" },
      {
        ok: false,
        message: expiredMessage,
        code: "payment_intent_unexpected_state",
      },
    ];
    // 组件不查补付种类：文案由路由按 topUpKind 选好传入（值照字典）。
    const topUpExpired: TopUpExpiredCopy = {
      title: "This top-up can no longer be paid",
      body: "Cancel this top-up, then change the price again.",
      jobHref: "/requester/jobs/j1",
      linkLabel: "Back to the Job",
    };

    function renderErrorArea(
      failure: StripePaymentFailure,
      topUpExpired?: TopUpExpiredCopy,
    ): string {
      // 失效分支里是 react-router 的 Link（Button as="link"），要包 Router。
      return renderToStaticMarkup(
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(StripePaymentErrorArea, {
            failure,
            topUpExpired,
            lang: "en",
          }),
        ),
      );
    }

    it.each([
      ["code 与 canceled 状态", 0],
      ["只有 canceled 状态", 1],
      ["只有 code、没带回 intent 状态", 2],
    ] as const)(
      "补付分支遇到失效类错误（%s）：渲染说明与回详情链接，不显示 Stripe 原文",
      (_label, index) => {
        const html = renderErrorArea(expiredFailures[index]!, topUpExpired);

        expect(html).toContain(topUpExpired.title);
        expect(html).toContain(topUpExpired.body);
        expect(html).toContain('href="/requester/jobs/j1"');
        expect(html).toContain(topUpExpired.linkLabel);
        // 说明的元素都断言过在，这个否定断言才不空过（#1101）。
        expect(html).not.toContain(expiredMessage);
      },
    );

    it.each(["succeeded", "processing"] as const)(
      "补付分支 code 为 unexpected_state 但 intent 已 %s（别的成员或标签页已付）：显示 Stripe 原文，不叫用户放弃补付",
      (status) => {
        const alreadyPaidMessage =
          "You cannot confirm this PaymentIntent because it has already succeeded.";
        const html = renderErrorArea(
          {
            ok: false,
            message: alreadyPaidMessage,
            code: "payment_intent_unexpected_state",
            intentStatus: status,
          },
          topUpExpired,
        );

        expect(html).toContain('role="alert"');
        expect(html).toContain(alreadyPaidMessage);
        expect(html).not.toContain(topUpExpired.title);
        expect(html).not.toContain("Back to the Job");
      },
    );

    it("非补付分支（没传 topUpExpired）：失效类错误仍显示 Stripe 原文", () => {
      const html = renderErrorArea(expiredFailures[0]!);

      expect(html).toContain('role="alert"');
      expect(html).toContain(expiredMessage);
      expect(html).not.toContain(topUpExpired.title);
      expect(html).not.toContain("Back to the Job");
    });

    it("补付分支遇到非失效错误：仍显示 Stripe 原文，不出现失效说明", () => {
      const html = renderErrorArea(
        { ok: false, message: "Your card was declined." },
        topUpExpired,
      );

      expect(html).toContain('role="alert"');
      expect(html).toContain("Your card was declined.");
      expect(html).not.toContain(topUpExpired.title);
      expect(html).not.toContain("Back to the Job");
    });
  });
});

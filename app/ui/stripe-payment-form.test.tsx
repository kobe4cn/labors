// StripePaymentForm 渲染测试（#1012）：mock 掉 Stripe 两个包（沙箱不联网，
// 门槛也不配密钥），只锁渲染接线——loadStripe 以 publishableKey 调用且在
// 组件内（不能是模块顶层）、Elements 的 options 带 clientSecret、提交按钮
// 与 PaymentElement 都渲染、文案走字典。confirmPayment 的提交路径要真
// 浏览器（e2e / Browser check 覆盖），静态渲染测不了事件。
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

import { StripePaymentForm, confirmStripePayment } from "./stripe-payment-form";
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
  });
});

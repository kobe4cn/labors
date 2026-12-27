// StripeSetupForm 渲染与确认逻辑测试（#1319，#1124 拆 4/5）：mock 掉 Stripe
// 两个包（沙箱不联网，门槛也不配密钥），锁住渲染接线与 confirmStripeSetup：
// Stripe.js 走 pure 入口（默认入口一被 import 就加载 Stripe.js，打开页面
// 就向第三方发请求；见 conventions 里对默认入口的检查）、
// loadStripe 只在组件内调用（模块顶层调用会让下面的调用次数变成 2）、
// Elements 的 options 带 clientSecret 与 locale 且不传 appearance（no-raw-
// colors）、提交 / 取消按钮文案走字典、confirmStripeSetup 走
// redirect: "if_required" 并从 setupIntent.id 取 id。浏览器里的提交路径
// 要真 Stripe.js（沙箱联不上，完整绑定流程由路由测试覆盖）。
import { readFile } from "node:fs/promises";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
// 被 vi.mock 拦下：loadStripe 是 mock 函数，类型上仍按包的类型导出。
import { loadStripe } from "@stripe/stripe-js/pure";

vi.mock("@stripe/stripe-js/pure", () => ({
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
      // 传给 PaymentElement 的 options 也序列化进 DOM 才能静态断言（#3025
      // 的布局与付款方式顺序下发给 Stripe）。
      ...(options === undefined
        ? {}
        : { "data-payment-element-options": JSON.stringify(options) }),
    }),
  useStripe: () => ({}),
  useElements: () => ({}),
}));

import {
  StripeSetupForm,
  confirmStripeSetup,
  setupErrorText,
  submitDecision,
} from "./stripe-setup-form";
import { t } from "../i18n";

const mockLoadStripe = vi.mocked(loadStripe);

function renderSetupForm(
  extra: Partial<Parameters<typeof StripeSetupForm>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(StripeSetupForm, {
      publishableKey: "pk_test_setup",
      clientSecret: "seti_123_secret_abc",
      lang: "en",
      confirming: false,
      onConfirmed: () => {},
      onCancel: () => {},
      ...extra,
    }),
  );
}

describe("StripeSetupForm", () => {
  it("loadStripe 以 publishableKey 调用且只在组件内调用，Elements 带 clientSecret、不传 appearance", () => {
    const html = renderSetupForm();

    // 恰好 1 次：模块顶层也调用的话这里是 2 次（跨请求状态，见头注释）。
    expect(mockLoadStripe).toHaveBeenCalledTimes(1);
    expect(mockLoadStripe).toHaveBeenCalledWith("pk_test_setup");
    expect(html.match(/data-elements-options/g)).toHaveLength(1);
    expect(html).toContain("seti_123_secret_abc");
    expect(html).toContain("data-payment-element");
    // appearance 带色值会违反 no-raw-colors：Stripe 默认主题，不传。
    expect(html).not.toContain("appearance");
  });

  it("PaymentElement 收到 accordion 布局且 card 排第一、nz_bank_account 保留（#3025）", () => {
    // 手机视口下 tabs 布局放不下两个 tab，Card 被挤出可见区域（R5-04）：
    // 换 accordion 后选项纵向堆叠，card 排第一让管理员不用翻就能输卡号。
    const html = renderSetupForm();

    const attr = html.match(/data-payment-element-options="([^"]*)"/)?.[1];
    expect(attr).toBeDefined();
    // renderToStaticMarkup 把属性值里的引号转义成 &quot;。
    const options = JSON.parse(
      attr!.replaceAll("&quot;", '"'),
    ) as Record<string, unknown>;
    // 精确相等：多传 appearance 之类的色值、少传 nz_bank_account 都要红。
    expect(options).toEqual({
      layout: "accordion",
      paymentMethodOrder: ["card", "nz_bank_account"],
    });
  });

  it("Stripe.js 取自 pure 入口：默认入口一被 import 就加载 Stripe.js，打开付款方式页就会向第三方发请求", async () => {
    // 加载 Stripe.js 的副作用只在浏览器里发生，这里核对源码里的导入入口：
    // 运行时导入只能是 /pure，主入口只留 type-only 导入（编译后不留）。
    const source = await readFile(
      new URL("./stripe-setup-form.tsx", import.meta.url),
      "utf8",
    );
    expect(source).toContain('from "@stripe/stripe-js/pure"');
    const mainEntryImports = source.match(
      /^import (type )?[^;]* from "@stripe\/stripe-js";$/gm,
    );
    expect(mainEntryImports).toEqual([
      'import type { Stripe, StripeElements } from "@stripe/stripe-js";',
    ]);
  });

  it.each([
    {
      lang: "en" as const,
      submit: "Save payment method",
      submitting: "Saving payment method…",
      cancel: "Cancel",
      locale: "en",
    },
    {
      lang: "zh-CN" as const,
      submit: "确认绑定",
      submitting: "正在绑定…",
      cancel: "取消",
      locale: "zh",
    },
  ])(
    "$lang：提交 / 取消按钮文案走字典，Elements 的 locale 跟应用语言",
    ({ lang, submit, submitting, cancel, locale }) => {
      const idleHtml = renderSetupForm({ lang });

      expect(idleHtml.match(/<button/g)).toHaveLength(2);
      expect(idleHtml).toMatch(
        new RegExp(`<button[^>]*type="submit"[^>]*>${submit}</button>`),
      );
      expect(idleHtml).toMatch(
        new RegExp(`<button[^>]*type="button"[^>]*>${cancel}</button>`),
      );
      expect(idleHtml).not.toContain("disabled");
      // Stripe 表单文案跟应用语言，不跟浏览器语言（Stripe 的简体中文是 zh）
      expect(idleHtml).toContain(
        `&quot;locale&quot;:&quot;${locale}&quot;`,
      );

      // 服务端 confirm 在途：提交按钮禁用并换成进行中文案。
      const confirmingHtml = renderSetupForm({ lang, confirming: true });
      expect(confirmingHtml).toMatch(
        new RegExp(
          `<button[^>]*type="submit"[^>]*disabled=""[^>]*>${submitting}</button>`,
        ),
      );
    },
  );

  it("Stripe.js 未加载（SSR / 加载中）渲染不显示不可用提示：只在提交时提示（#1924）", () => {
    // errorMessage 初始 undefined：渲染输出既没有 role="alert"，也没有
    // 「付款服务暂时不可用」文案（SSR 时 stripe 本来就是 null，不能渲染即报警）。
    const enHtml = renderSetupForm({ lang: "en" });
    // 否定断言前先立住正目标：渲染本身有内容，not.toContain 不是空过。
    expect(enHtml).toContain("Save payment method");
    expect(enHtml).not.toContain('role="alert"');
    expect(enHtml).not.toContain("Payment service is temporarily unavailable");
    const zhHtml = renderSetupForm({ lang: "zh-CN" });
    expect(zhHtml).toContain("确认绑定");
    expect(zhHtml).not.toContain("付款服务暂时不可用");
  });
});

describe("confirmStripeSetup", () => {
  const elements = { _fakeElements: true } as never;

  it("不整页跳转（redirect: if_required），从 setupIntent.id 取 id交给调用方", async () => {
    const confirmSetup = vi.fn(() =>
      Promise.resolve({
        setupIntent: { id: "seti_confirm_1", status: "succeeded" },
      }),
    );

    const result = await confirmStripeSetup(
      { confirmSetup } as never,
      elements,
    );

    expect(confirmSetup).toHaveBeenCalledTimes(1);
    expect(confirmSetup).toHaveBeenCalledWith({
      elements,
      redirect: "if_required",
    });
    expect(result).toEqual({ ok: true, setupIntentId: "seti_confirm_1" });
  });

  it("Stripe 返回错误时带回它的文案", async () => {
    const confirmSetup = vi.fn(() =>
      Promise.resolve({ error: { message: "Your card was declined." } }),
    );

    const result = await confirmStripeSetup(
      { confirmSetup } as never,
      elements,
    );

    expect(result).toEqual({
      ok: false,
      message: "Your card was declined.",
    });
  });

  it("没有 error 却拿不到 setupIntent.id：判为失败，不把 undefined 当 id 交给服务端", async () => {
    const confirmSetup = vi.fn(() => Promise.resolve({}));

    const result = await confirmStripeSetup(
      { confirmSetup } as never,
      elements,
    );

    expect(result).toEqual({ ok: false, message: undefined });
  });

  it("confirmSetup 抛异常（如网络中断）：判为失败而不是把异常抛给提交处理，「正在绑定…」能复位", async () => {
    const confirmSetup = vi.fn(() => Promise.reject(new Error("network")));
    const result = await confirmStripeSetup(
      { confirmSetup } as never,
      {} as never,
    );
    expect(result).toEqual({ ok: false, message: undefined });
  });
});

describe("setupErrorText", () => {
  it("有 Stripe 文案时原样显示", () => {
    expect(setupErrorText("en", "Your card was declined.")).toBe(
      "Your card was declined.",
    );
  });

  it("没有文案时回落到字典里的「绑定失败」", () => {
    expect(setupErrorText("zh-CN", undefined)).toBe(
      "绑定失败，请核对信息后重试。",
    );
    expect(setupErrorText("en", undefined)).toMatch(/\S/);
    expect(setupErrorText("en", undefined)).not.toBe(
      setupErrorText("zh-CN", undefined),
    );
  });
});

describe("submitDecision", () => {
  const stripe = { _fakeStripe: true } as never;
  const elements = { _fakeElements: true } as never;

  it("authorizing 在途返回 skip：不调 confirmSetup（去掉判断此用例变红）", () => {
    expect(
      submitDecision({
        stripe,
        elements,
        authorizing: true,
        confirming: false,
      }),
    ).toBe("skip");
  });

  it("confirming 在途返回 skip：不调 confirmSetup（去掉判断此用例变红）", () => {
    expect(
      submitDecision({
        stripe,
        elements,
        authorizing: false,
        confirming: true,
      }),
    ).toBe("skip");
  });

  it("在途优先于不可用：authorizing 且 stripe 为 null 仍返回 skip", () => {
    expect(
      submitDecision({
        stripe: null,
        elements,
        authorizing: true,
        confirming: false,
      }),
    ).toBe("skip");
  });

  it("stripe 为 null（Stripe.js 加载失败）返回 unavailable", () => {
    expect(
      submitDecision({
        stripe: null,
        elements,
        authorizing: false,
        confirming: false,
      }),
    ).toBe("unavailable");
  });

  it("elements 为 null（Stripe.js 加载失败）返回 unavailable", () => {
    expect(
      submitDecision({
        stripe,
        elements: null,
        authorizing: false,
        confirming: false,
      }),
    ).toBe("unavailable");
  });

  it("stripe、elements 都非 null 且不在途返回 go", () => {
    expect(
      submitDecision({
        stripe,
        elements,
        authorizing: false,
        confirming: false,
      }),
    ).toBe("go");
  });

  it("unavailable 提示文案 en / zh-CN 都有，比对完整文案", () => {
    expect(t("en", "organizationPaymentMethod.stripeUnavailable")).toBe(
      "Payment service is temporarily unavailable. Please try again later.",
    );
    expect(t("zh-CN", "organizationPaymentMethod.stripeUnavailable")).toBe(
      "付款服务暂时不可用，请稍后再试。",
    );
  });
});

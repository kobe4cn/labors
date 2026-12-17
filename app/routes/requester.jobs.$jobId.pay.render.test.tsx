// 付款页渲染测试（#1874，#1852 拆 3/6）：收款可用且是测试模式（dev）时
// 显示「Test payment」提示——文案与判定条件（paymentsAvailable &&
// testPaymentMode）与发布表单 / 复核页同一套（#1181）；生产 live 密钥
// （testPaymentMode false）不显示，收款关着显示「暂时无法付款」。写法照
// app/routes/requester.jobs.new.render.test.tsx（createRoutesStub +
// hydrationData，renderToStaticMarkup）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobPayPage from "./requester.jobs.$jobId.pay";
import type { Lang } from "../i18n";

// 与 requester.jobs.$jobId.pay.tsx loader 下发的结构一致：金额取付款记录
// 的快照（$120 + $6.30）；付款要素齐（公钥 + client secret + returnUrl，
// returnUrl 末尾带 ?paid=1，#1874）时渲染 Payment Element。
const PAY_LOADER_DATA = {
  lang: "en" as Lang,
  jobPriceCents: 12_000,
  serviceFeeCents: 630,
  paymentsAvailable: true,
  testPaymentMode: true,
  publishableKey: "pk_test_1874",
  clientSecret: "cs_test_1874",
  returnUrl: "https://labors.example/requester/jobs/job-1?paid=1",
};

function renderPayPage(
  paymentsAvailable: boolean,
  testPaymentMode: boolean,
  lang: Lang = "en",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs.$jobId.pay",
          path: "jobs/:jobId/pay",
          Component: RequesterJobPayPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/job-1/pay"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs.$jobId.pay": {
            ...PAY_LOADER_DATA,
            lang,
            paymentsAvailable,
            testPaymentMode,
            ...(paymentsAvailable ? {} : {
              publishableKey: undefined,
              clientSecret: undefined,
              returnUrl: undefined,
            }),
          },
        },
      }}
    />,
  );
}

describe("/requester/jobs/:jobId/pay 渲染：测试支付提示（#1874）", () => {
  it("收款可用且是测试模式（dev）：显示「Test payment」提示与付款按钮", () => {
    const html = renderPayPage(true, true);

    // 提示存在且唯一（#1101）：标题、正文各出现一次，都是 warning 色调
    // （role="alert"，与发布表单 / 复核页的提示同一组件）。
    expect(html).toContain("Test payment");
    expect(html).toContain("no real money will be charged");
    expect((html.match(/Test payment/g) ?? []).length).toBe(1);
    expect(html).toContain('role="alert"');
    // 收款可用：不是「暂时无法付款」分支，付款按钮照常。
    expect(html).not.toContain("Online payment is temporarily unavailable");
    expect(html).toContain("Pay now");
  });

  it("收款可用但不是测试模式（生产 live 密钥）：不显示提示，付款按钮照常", () => {
    const html = renderPayPage(true, false);

    // 先确认付款按钮在（非不可用分支），再做否定断言（#1101）。
    expect(html).toContain("Pay now");
    expect(html).not.toContain("Test payment");
    expect(html).not.toContain("no real money will be charged");
    expect(html).not.toContain('role="alert"');
  });

  it("收款关着（生产没配 / e2e 没放行）：不显示提示，显示「暂时无法付款」", () => {
    const html = renderPayPage(false, false);

    expect(html).not.toContain("Test payment");
    expect(html).not.toContain("Pay now");
    expect(html).toContain("Online payment is temporarily unavailable");
  });

  it("中文（收款可用 + 测试模式）：提示是「测试支付」，正文说不会真实扣款", () => {
    const html = renderPayPage(true, true, "zh-CN");

    expect(html).toContain("测试支付");
    expect(html).toContain("不会真实扣款");
    // 英文文案不出现（字典按语言取，不串）。
    expect(html).not.toContain("Test payment");
  });
});

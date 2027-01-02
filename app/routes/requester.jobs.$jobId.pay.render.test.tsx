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
import { formatNzd } from "../i18n/money";
import type { TopUp } from "../core/ports/job";

// 与 requester.jobs.$jobId.pay.tsx loader 下发的结构一致：金额取付款记录
// 的快照（$120 + $6.30 + 支付手续费 $3.71——基数 12630 分按全局 270/30 算，
// #2993）；付款要素齐（公钥 + client secret + returnUrl，returnUrl 末尾带
// ?paid=1，#1874）时渲染 Payment Element。
const PAY_LOADER_DATA = {
  lang: "en" as Lang,
  jobPriceCents: 12_000,
  serviceFeeCents: 630,
  paymentFeeCents: 371,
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

// #2123：?topUp= 补付分支的渲染——差额与 Service Fee 差额、支付手续费
// 分行（ADR 0004 分开列；支付手续费随 #2993 加一行，> 0 才显示），不出现
// 首次付款的金额（Job price / Service Fee / Total）；标题换成补付的，
// 付款控件照常下发。夹具金额照真实费率（全局 270/30）：基数 3150 分 →
// round(3150 × 270‰) = 85 + 30 = 115。
const TOPUP_LOADER_DATA = {
  kind: "topUp" as const,
  lang: "en" as Lang,
  topUpKind: "price_change" as TopUp["kind"],
  topUpAmountCents: 3_000,
  topUpFeeCents: 150,
  topUpPaymentFeeCents: 115,
  topUpStale: false,
  variationExpiredUnpaid: false,
  paymentsAvailable: true,
  testPaymentMode: true,
  publishableKey: "pk_test_2123",
  clientSecret: "cs_test_2123",
  // 补付的 returnUrl 回详情页，不带 ?paid=1（loader 测试锁地址，这里
  // 只关心渲染）。
  returnUrl: "https://labors.example/requester/jobs/job-1",
};

function renderTopUpPage(
  lang: Lang = "en",
  overrides: Partial<Record<keyof typeof TOPUP_LOADER_DATA, unknown>> = {},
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
            ...TOPUP_LOADER_DATA,
            lang,
            ...overrides,
          },
        },
      }}
    />,
  );
}

/** 金额行（label span + Money span）按元素取：label 在哪一行，金额就
 * 必须在哪一行里，不做全页子串匹配（#1101）。 */
function amountRow(html: string, label: string): string | undefined {
  return (
    html.match(
      /<div class="flex items-baseline justify-between gap-4 py-1\.5">[\s\S]*?<\/div>/g,
    ) ?? []
  ).find((row) => row.includes(label));
}

/** 页面上全部金额行（与 amountRow 同一匹配）。 */
function amountRows(html: string): string[] {
  return (
    html.match(
      /<div class="flex items-baseline justify-between gap-4 py-1\.5">[\s\S]*?<\/div>/g,
    ) ?? []
  );
}

/** 合计行（加粗、上方 border-t-2 分隔，样式照 PriceBreakdown 的合计行，
 * #2812）。 */
function totalRows(html: string): string[] {
  return (
    html.match(
      /<div class="mt-1\.5 flex items-baseline justify-between gap-4 border-t-2 border-foreground pt-1\.5 font-semibold">[\s\S]*?<\/div>/g,
    ) ?? []
  );
}

describe("/requester/jobs/:jobId/pay 渲染：?topUp= 补付分支（#2123）", () => {
  it("英文（Price Change）：差额、Service Fee 差额、支付手续费各一行，Total due 是三项合计（#2993）", () => {
    const html = renderTopUpPage();

    const amount = amountRow(html, "Top-up amount");
    expect(amount).toBeDefined();
    expect(amount).toContain(formatNzd(3_000, "en"));
    const fee = amountRow(html, "Service Fee for the top-up");
    expect(fee).toBeDefined();
    expect(fee).toContain(formatNzd(150, "en"));
    // 支付手续费一行（#2993，文案用 common.term.paymentFee，不新增键）。
    const paymentFee = amountRow(html, "Payment Fee");
    expect(paymentFee).toBeDefined();
    expect(paymentFee).toContain(formatNzd(115, "en"));
    expect(html.indexOf(formatNzd(150, "en"))).toBeLessThan(
      html.indexOf(formatNzd(115, "en")),
    );
    // 金额行只有这三行：没有首次付款的 Job price / Service Fee / Total
    //（负向断言锚在「行集合非空、且就是上面三行」上）。
    expect(amountRows(html)).toHaveLength(3);
    expect(amountRows(html).some((row) => /Job price|Total due/.test(row))).toBe(
      false,
    );
    // 合计行（#2812）：加粗、上方分隔线，金额 = 差额 + Service Fee 差额 +
    // 支付手续费（#2993），与这笔补付 PaymentIntent 的金额（三项合计，
    // #2964）同源。
    const total = totalRows(html);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain("Total due");
    expect(total[0]).toContain(formatNzd(3_000 + 150 + 115, "en"));
    // 标题是补付的（h1 存在且唯一，#1101）。
    const headings = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
    expect(headings).toHaveLength(1);
    expect(headings[0]).toContain("Pay the top-up");
    // 付款控件照常下发。
    expect(html).toContain("Pay now");
  });

  it("英文（Variation）：同样三行金额，Total due 是三项合计（#2993）", () => {
    const html = renderTopUpPage("en", {
      topUpKind: "variation" as TopUp["kind"],
    });

    expect(amountRow(html, "Top-up amount")).toBeDefined();
    expect(amountRow(html, "Service Fee for the top-up")).toBeDefined();
    expect(amountRow(html, "Payment Fee")).toBeDefined();
    expect(amountRows(html)).toHaveLength(3);
    const total = totalRows(html);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain("Total due");
    expect(total[0]).toContain(formatNzd(3_000 + 150 + 115, "en"));
  });

  it("中文：三行是「补付金额」「补付的平台服务费」「支付手续费」，标题是「补付差额」", () => {
    const html = renderTopUpPage("zh-CN");

    const amount = amountRow(html, "补付金额");
    expect(amount).toBeDefined();
    expect(amount).toContain(formatNzd(3_000, "zh-CN"));
    const fee = amountRow(html, "补付的平台服务费");
    expect(fee).toBeDefined();
    expect(fee).toContain(formatNzd(150, "zh-CN"));
    const paymentFee = amountRow(html, "支付手续费");
    expect(paymentFee).toBeDefined();
    expect(paymentFee).toContain(formatNzd(115, "zh-CN"));
    expect(amountRows(html)).toHaveLength(3);
    // 合计行（#2812）：标签用 common.price.total 的「合计应付」。
    const total = totalRows(html);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain("合计应付");
    expect(total[0]).toContain(formatNzd(3_000 + 150 + 115, "zh-CN"));
    const headings = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
    expect(headings).toHaveLength(1);
    expect(headings[0]).toContain("补付差额");
    // 英文文案不出现（字典按语言取，不串）。
    expect(html).not.toContain("Top-up amount");
  });

  it("支付手续费为 0（旧快照、平台承担）：没有 Payment Fee 行，Total due 仍是两项之和（#2993）", () => {
    const html = renderTopUpPage("en", { topUpPaymentFeeCents: 0 });

    expect(amountRows(html)).toHaveLength(2);
    // 锚：两行金额存在且唯一，再做否定断言（#1101）。
    expect(amountRow(html, "Top-up amount")).toBeDefined();
    expect(amountRow(html, "Service Fee for the top-up")).toBeDefined();
    expect(html).not.toContain("Payment Fee");
    const total = totalRows(html);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain(formatNzd(3_000 + 150, "en"));
  });
});

// #2812 回归：补付分支加合计行时，首次付款分支的 PriceBreakdown 不变——
// 整页仍只有合计的那一个加粗行；#2993 起首次付款分支按付款记录的快照多
// 显示一行支付手续费（初始分支四行）。
describe("/requester/jobs/:jobId/pay 渲染：首次付款分支合计行不变（#2812）", () => {
  it("初始分支四行：Job price、Service Fee、Payment Fee 各一行，合计是三项之和", () => {
    const html = renderPayPage(true, true);

    const price = amountRow(html, "Job price");
    expect(price).toBeDefined();
    expect(price).toContain(formatNzd(12_000, "en"));
    const fee = amountRow(html, "Service Fee");
    expect(fee).toBeDefined();
    expect(fee).toContain(formatNzd(630, "en"));
    // 支付手续费行在 Service Fee 行之后（#2993）。
    const paymentFee = amountRow(html, "Payment Fee");
    expect(paymentFee).toBeDefined();
    expect(paymentFee).toContain(formatNzd(371, "en"));
    expect(html.indexOf(formatNzd(630, "en"))).toBeLessThan(
      html.indexOf(formatNzd(371, "en")),
    );
    expect(amountRows(html)).toHaveLength(3);
    // 合计 = 价格 + Service Fee + 支付手续费（#2993）。
    const total = totalRows(html);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain("Total due");
    expect(total[0]).toContain(formatNzd(12_000 + 630 + 371, "en"));
  });
});

// #2125：这笔补付已不能付（PI canceled / 金额对不上 / 补付期间降过价）
// ——loader 不下发付款三件套、标 topUpStale；页面显示「放弃这笔补付后
// 重新加价」的提示，不渲染付款控件，也不显示「暂时无法付款」与测试
// 支付提示（那两条说的是收款开关，不是这笔补付）。
const STALE_OVERRIDES = {
  topUpStale: true,
  publishableKey: undefined,
  clientSecret: undefined,
  returnUrl: undefined,
};

// #2280：Variation 的补付作废时不能提示重新加价（放弃补付救不回已批准的
// Variation；#3760 起过期不再写「2 小时未付按拒绝处理」）。标题同为
// 「这笔补付已失效」，正文按 variationExpiredUnpaid 二选一（#3894）：
// Variation 真的到期未付款才写「Variation 已过期（未付款）」。
const VARIATION_EXPIRED_OVERRIDES = {
  ...STALE_OVERRIDES,
  topUpKind: "variation" as TopUp["kind"],
  variationExpiredUnpaid: true,
};

// #3894：补付失效但 Variation 不是到期未付款（到期 / void 规则正在取消 PI
// 的窗口、PI 因别的原因被取消）——正文是宽泛的一条，不提「已过期（未付款）」。
const VARIATION_STALE_OVERRIDES = {
  ...STALE_OVERRIDES,
  topUpKind: "variation" as TopUp["kind"],
  variationExpiredUnpaid: false,
};

function alerts(html: string): string[] {
  return html.match(/<div role="alert"[\s\S]*?<\/div><\/div>/g) ?? [];
}

/** 提示的正文文字：标题元素 </p> 之后的正文 div（Alert 的结构是
 *  <p class="font-semibold">标题</p><div>正文</div>），按元素取、再去掉
 *  标签——不在整段提示里搜子串（#1101）。 */
function alertBodyText(alert: string): string {
  const titleEnd = alert.indexOf("</p>");
  expect(titleEnd).toBeGreaterThan(-1);
  return alert.slice(titleEnd + "</p>".length).replace(/<[^>]+>/g, "");
}

describe("/requester/jobs/:jobId/pay 渲染：补付已不能付（#2125）", () => {
  it("英文：唯一一条提示让 Requester 放弃这笔补付再重新加价，没有付款按钮", () => {
    const html = renderTopUpPage("en", STALE_OVERRIDES);

    const shown = alerts(html);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("This top-up can no longer be paid");
    expect(shown[0]).toContain(
      "Cancel this top-up, then change the price again.",
    );
    // 金额照常展示三行（差额、Service Fee 差额、支付手续费，#2993）。
    expect(amountRows(html)).toHaveLength(3);
    // 付款控件、「暂时无法付款」、测试支付提示都不出现（锚：上面的提示与
    // 金额行存在）。
    expect(html).not.toContain("Pay now");
    expect(html).not.toContain("Online payment is temporarily unavailable");
    expect(html).not.toContain("Test payment");
  });

  it("中文：提示是「这笔补付已不能付款」，说明先放弃再重新加价", () => {
    const html = renderTopUpPage("zh-CN", STALE_OVERRIDES);

    const shown = alerts(html);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("这笔补付已不能付款");
    expect(shown[0]).toContain("请放弃这笔补付后重新加价。");
    expect(html).not.toContain("立即支付");
  });

  it("英文（Variation 到期未付款）：提示说这笔补付已失效、Variation 已过期（未付款），不说重新加价", () => {
    const html = renderTopUpPage("en", VARIATION_EXPIRED_OVERRIDES);

    const shown = alerts(html);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(
      '<p class="font-semibold">This top-up is no longer valid</p>',
    );
    // 正文按元素比对全文（#3894：只有 variationExpiredUnpaid 为 true 才
    // 是这句）。renderToStaticMarkup 把文案里的 ' 转义成 &#x27;，比对前
    // 同样转义（写法同 operator.disputes 详情页渲染测试）。
    expect(alertBodyText(shown[0])).toBe(
      "This top-up can no longer be paid. The Variation has expired (unpaid).".replace(
        /'/g,
        "&#x27;",
      ),
    );
    // 锚：上面的提示存在且唯一、正文比对的是全文。旧的「放弃后重新加价」
    // 提示不再出现。
    expect(html).not.toContain(
      "Cancel this top-up, then change the price again.",
    );
  });

  it("中文（Variation 到期未付款）：提示是「这笔补付已失效」，说明该 Variation 已过期（未付款）", () => {
    const html = renderTopUpPage("zh-CN", VARIATION_EXPIRED_OVERRIDES);

    const shown = alerts(html);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(
      '<p class="font-semibold">这笔补付已失效</p>',
    );
    expect(alertBodyText(shown[0])).toBe(
      "这笔补付已无法付款。该 Variation 已过期（未付款）。",
    );
    // 锚：上面的提示存在且唯一、正文比对的是全文。旧的「放弃后重新加价」
    // 提示不再出现。
    expect(html).not.toContain("请放弃这笔补付后重新加价。");
    expect(html).not.toContain("这笔补付已不能付款");
  });

  // #3894 验收标准 1 的另一半：补付失效的原因不是到期未付款时（PI 被
  // void 规则取消、金额对不上……），正文宽泛，不写「已过期（未付款）」。
  it("英文（Variation 失效但不是到期未付款）：正文是宽泛的「补付已不能付，回 Job 看当前状态」，不写 expired (unpaid)", () => {
    const html = renderTopUpPage("en", VARIATION_STALE_OVERRIDES);

    const shown = alerts(html);
    // 先断言提示存在且唯一，再做否定断言（#1101）。
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(
      '<p class="font-semibold">This top-up is no longer valid</p>',
    );
    // 正文按元素比对全文：宽泛的一条，不是「expired (unpaid)」。
    expect(alertBodyText(shown[0])).toBe(
      "This top-up can no longer be paid. Go back to the job to see its current status.",
    );
    // 金额照常展示三行，不渲染付款控件（锚：上面的提示存在且唯一）。
    expect(amountRows(html)).toHaveLength(3);
    expect(html).not.toContain("Pay now");
  });

  it("中文（Variation 失效但不是到期未付款）：正文是宽泛的「补付已无法付款，回工单详情看当前状态」，不写「已过期（未付款）」", () => {
    const html = renderTopUpPage("zh-CN", VARIATION_STALE_OVERRIDES);

    const shown = alerts(html);
    // 先断言提示存在且唯一，再做否定断言（#1101）。
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(
      '<p class="font-semibold">这笔补付已失效</p>',
    );
    // 正文按元素比对全文：宽泛的一条，不写「已过期（未付款）」。
    expect(alertBodyText(shown[0])).toBe(
      "这笔补付已无法付款。请回到工单详情页查看当前状态。",
    );
    // 锚：上面的提示存在且唯一。Price Change 的提示不出现。
    expect(html).not.toContain("请放弃这笔补付后重新加价。");
    expect(html).not.toContain("这笔补付已不能付款");
  });

  it("可以付（topUpStale false）：不出现这条提示，付款按钮照常", () => {
    const html = renderTopUpPage("en");

    expect(html).toContain("Pay now");
    expect(html).not.toContain("This top-up can no longer be paid");
  });
});

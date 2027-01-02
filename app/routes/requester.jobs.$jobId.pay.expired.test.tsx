// 付款页补付失效的客户端路径（#3894 验收标准 2，#3725）：Requester 停在
// Variation 补付付款页期间 PI 被取消——页面加载时 Variation 仍是 pending、
// 补付可付（topUpStale false、付款要素齐），失效说明只在点付款失败后由
// StripePaymentForm 显示。文案由路由选好（topUpExpired，与 stale 提示同一
// 份 staleKeys）传给表单：这里截获传下去的 prop，不断言失败后的渲染
//（那部分在 app/ui/stripe-payment-form.test.tsx 的 #3725 describe）。
// mock 单独放一个文件：vi.mock 提升到文件作用域，放进 render 测试会把
// 全文件的付款表单都换掉。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobPayPage from "./requester.jobs.$jobId.pay";
import type { Lang } from "../i18n";
import type { TopUp } from "../core/ports/job";
import { StripePaymentForm } from "../ui/stripe-payment-form";

vi.mock("../ui/stripe-payment-form", () => ({
  StripePaymentForm: vi.fn(() => null),
}));

const formMock = vi.mocked(StripePaymentForm);

// 页面加载时 Variation 仍 pending：补付可付，付款要素齐（结构同
// requester.jobs.$jobId.pay.render.test.tsx 的 TOPUP_LOADER_DATA）。
const PAYABLE_VARIATION_TOP_UP = {
  kind: "topUp" as const,
  lang: "en" as Lang,
  topUpKind: "variation" as TopUp["kind"],
  topUpAmountCents: 2_500,
  topUpFeeCents: 125,
  topUpPaymentFeeCents: 92,
  topUpStale: false,
  variationExpiredUnpaid: false,
  paymentsAvailable: true,
  testPaymentMode: true,
  publishableKey: "pk_test_3894",
  clientSecret: "cs_test_3894",
  returnUrl: "https://labors.example/requester/jobs/job-1",
};

type TopUpOverrides = Partial<
  Record<keyof typeof PAYABLE_VARIATION_TOP_UP, unknown>
>;

/** 渲染可付的 Variation 补付页，返回传给付款表单的失效说明。先断言
 *  付款表单恰好渲染一次、页面加载时没有 stale 提示、说明存在——调用方
 *  再做正文断言，否定断言之前要有锚（#1101）。 */
function expiredCopyPassedToForm(
  lang: Lang = "en",
  overrides: TopUpOverrides = {},
) {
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
  const html = renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/job-1/pay"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs.$jobId.pay": {
            ...PAYABLE_VARIATION_TOP_UP,
            lang,
            ...overrides,
          },
        },
      }}
    />,
  );
  expect(formMock).toHaveBeenCalledTimes(1);
  // 锚：付款表单渲染了（只在可付分支发生），页面加载时没有 stale 提示
  //（中英标题都不出现）。
  expect(html).not.toContain("This top-up is no longer valid");
  expect(html).not.toContain("这笔补付已失效");
  const expired = formMock.mock.calls[0]![0].topUpExpired;
  expect(expired).toBeDefined();
  return expired!;
}

describe("/requester/jobs/:jobId/pay：#3725 客户端失效路径的文案（#3894）", () => {
  beforeEach(() => {
    formMock.mockClear();
  });

  it.each([
    {
      lang: "en" as Lang,
      title: "This top-up is no longer valid",
      body: "This top-up can no longer be paid. Go back to the job to see its current status.",
      linkLabel: "Back to the Job",
      notShown: "expired (unpaid)",
    },
    {
      lang: "zh-CN" as Lang,
      title: "这笔补付已失效",
      body: "这笔补付已无法付款。请回到工单详情页查看当前状态。",
      linkLabel: "回到工单详情",
      notShown: "已过期（未付款）",
    },
  ])(
    "加载时 Variation 仍 pending（variationExpiredUnpaid false，$lang）：传给付款表单的失效说明是宽泛正文，不写「已过期（未付款）」",
    ({ lang, title, body, linkLabel, notShown }) => {
      const expired = expiredCopyPassedToForm(lang);

      // 失效说明存在，标题 / 正文 / 回 Job 详情页的链接都与页面语言一致。
      expect(expired).toEqual({
        title,
        body,
        jobHref: "/requester/jobs/job-1",
        linkLabel,
      });
      // 锚：上面的 toEqual 已断言说明存在、正文是宽泛的那条全文。
      expect(expired.body).not.toContain(notShown);
    },
  );

  it("Variation 真的到期未付款、补付仍可付的窗口（variationExpiredUnpaid true）：失效说明才写「已过期（未付款）」", () => {
    const expired = expiredCopyPassedToForm("en", {
      variationExpiredUnpaid: true,
    });

    expect(expired.body).toBe(
      "This top-up can no longer be paid. The Variation has expired (unpaid).",
    );
  });
});

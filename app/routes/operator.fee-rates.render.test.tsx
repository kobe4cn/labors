// 费率页的渲染测试（#3041）：「当前生效」卡上「不收（平台承担）」按
// 元素落在对应的 dd 里（中英文各一遍），表单按 loader 的预填下发数字框
// 初值；400 重渲染时勾过的「不收」保持勾选、对应数字框禁用且为空（勾选
// 状态服务端已知，不依赖 JS），另一项照常回填。写法照
// requester.jobs.$jobId.render.test.tsx（createRoutesStub +
// renderToStaticMarkup 查串）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorFeeRatesPage from "./operator.fee-rates";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import {
  descriptionByLabel,
  inputTagsByName,
  unescapeEntities,
} from "../test/markup";

/** loader 下发的形状（本页只读展示 + 表单预填；排期表用空数组）。 */
function loaderData(
  lang: Lang,
  current: { serviceFee: string; paymentFee: string },
  formPrefill: Record<string, string>,
) {
  return { lang, saved: false, current, pending: [], history: [], formPrefill };
}

/** 400 重渲染的 actionData：生效日期非法 + 勾了「支付手续费不收」
 *  （勾选后它的数字框整个缺失，values 里是空串）。 */
const SCHEDULE_REJECTION = {
  intent: "schedule" as const,
  errors: { effectiveDate: "invalidDate" as const },
  values: {
    effectiveDate: "26-12-2026",
    effectiveTime: "",
    immediate: "",
    serviceFeeOff: "",
    paymentFeeOff: "on",
    serviceFeePercent: "6",
    serviceFeeFixed: "0",
    paymentFeePercent: "",
    paymentFeeFixed: "",
  },
};

function renderPage(
  data: ReturnType<typeof loaderData>,
  actionData?: unknown,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.fee-rates",
      path: "/operator/fee-rates",
      Component: OperatorFeeRatesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/fee-rates"]}
      hydrationData={{
        loaderData: { "routes/operator.fee-rates": data },
        ...(actionData
          ? { actionData: { "routes/operator.fee-rates": actionData } }
          : {}),
      }}
    />,
  );
}

/** 「当前生效」卡的一行：dt 文字 → 紧随其后的 dd 文字（#1101：按元素
 *  断言，不在整页 HTML 里搜串；找不到是 undefined，主内容没渲染就红）。 */
function currentRow(html: string, label: string): string | undefined {
  const match = new RegExp(
    `<dt[^>]*>\\s*${label}\\s*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>`,
  ).exec(html);
  return match
    ? unescapeEntities(match[1]!.replace(/<[^>]+>/g, "")).trim()
    : undefined;
}

/** 排期表单勾选框的标记：恰好一个，属性断言用它。 */
function checkboxTag(html: string, name: string): string {
  const tags = inputTagsByName(html, name);
  expect(tags).toHaveLength(1);
  return tags[0]!;
}

/** 勾选框的可访问名称：包住它的 <label> 里的文字（勾选框是 label 的
 *  子元素，名称即 label 文本）。找不到是 undefined。 */
function checkboxLabel(html: string, name: string): string | undefined {
  const match = new RegExp(
    `<label[^>]*>\\s*<input[^>]*name="${name}"[^>]*/?>([\\s\\S]*?)</label>`,
  ).exec(html);
  return match
    ? unescapeEntities(match[1]!.replace(/<[^>]+>/g, "")).trim()
    : undefined;
}

/** 数字框的标记：恰好一个，且带指定的 value。 */
function numberInputTag(html: string, name: string, value: string): string {
  const tags = inputTagsByName(html, name);
  expect(tags).toHaveLength(1);
  expect(tags[0]).toContain(`value="${value}"`);
  return tags[0]!;
}

/** 禁用与否按属性形式断言：class 里的 disabled:bg-muted 是样式钩子，
 *  出现在所有控件上，不能拿裸串判。 */
function disabledAttr(tag: string): boolean {
  return tag.includes('disabled=""');
}

/** 当前生效是「支付手续费不收、平台服务费 6%」时的 loader 下发。 */
const EN_DATA = loaderData(
  "en",
  {
    serviceFee: "6% + NZ$0.00",
    paymentFee: t("en", "operator.feeRates.notCharged"),
  },
  {
    serviceFeePercent: "6",
    serviceFeeFixed: "0.00",
    paymentFeePercent: "2.7",
    paymentFeeFixed: "0.30",
  },
);

describe("operator.fee-rates 渲染（#3041）", () => {
  it("en：「当前生效」卡按项显示「Not charged」与另一项的费率串；两个勾选框名称可区分；预填下发数字框初值、勾选框默认不勾", () => {
    const html = renderPage(EN_DATA);

    expect(currentRow(html, "Payment fee")).toBe(
      "Not charged (covered by the platform)",
    );
    expect(currentRow(html, "Service Fee")).toBe("6% + NZ$0.00");
    // 两个勾选框的可访问名称各自点明是哪一项，读屏 / 按名称定位能区分。
    expect(checkboxLabel(html, "serviceFeeOff")).toBe(
      "Don't charge Service Fee (covered by the platform)",
    );
    expect(checkboxLabel(html, "paymentFeeOff")).toBe(
      "Don't charge payment fee (covered by the platform)",
    );
    // 预填：数字框初值是 loader 下发的串，都可用（不禁用、不勾选）。
    expect(disabledAttr(numberInputTag(html, "serviceFeePercent", "6"))).toBe(
      false,
    );
    numberInputTag(html, "serviceFeeFixed", "0.00");
    expect(disabledAttr(numberInputTag(html, "paymentFeePercent", "2.7"))).toBe(
      false,
    );
    numberInputTag(html, "paymentFeeFixed", "0.30");
    expect(checkboxTag(html, "paymentFeeOff")).toContain('type="checkbox"');
    expect(checkboxTag(html, "paymentFeeOff")).not.toContain("checked");
    expect(checkboxTag(html, "serviceFeeOff")).not.toContain("checked");
  });

  it("zh-CN：「不收（平台承担）」落在支付手续费一行，两个勾选框中文名称各带费用名；预填串与语言无关", () => {
    const html = renderPage(
      loaderData(
        "zh-CN",
        {
          serviceFee: "6% + NZ$0.00",
          paymentFee: t("zh-CN", "operator.feeRates.notCharged"),
        },
        EN_DATA.formPrefill,
      ),
    );

    expect(currentRow(html, "支付手续费")).toBe("不收（平台承担）");
    expect(currentRow(html, "平台服务费")).toBe("6% + NZ$0.00");
    // 勾选框名称带上费用名，两项可区分。
    expect(checkboxLabel(html, "serviceFeeOff")).toBe(
      "平台服务费不收（平台承担）",
    );
    expect(checkboxLabel(html, "paymentFeeOff")).toBe(
      "支付手续费不收（平台承担）",
    );
    numberInputTag(html, "paymentFeePercent", "2.7");
    numberInputTag(html, "paymentFeeFixed", "0.30");
  });

  it("400 重渲染：勾过的「支付手续费不收」保持勾选、对应数字框禁用且为空，另一项照常回填；错误就近落在日期框", () => {
    const html = renderPage(EN_DATA, SCHEDULE_REJECTION);

    expect(checkboxTag(html, "paymentFeeOff")).toContain("checked");
    const paymentPercent = numberInputTag(html, "paymentFeePercent", "");
    expect(disabledAttr(paymentPercent)).toBe(true);
    expect(disabledAttr(numberInputTag(html, "paymentFeeFixed", ""))).toBe(true);
    // 没勾的那一项不禁用，原值回填。
    expect(disabledAttr(numberInputTag(html, "serviceFeePercent", "6"))).toBe(
      false,
    );
    expect(checkboxTag(html, "serviceFeeOff")).not.toContain("checked");
    // 日期错误就近显示在日期框（Field 的 error，#983）。
    expect(
      descriptionByLabel(html, "Effective date (New Zealand time)"),
    ).toBe(t("en", "operator.feeRates.error.invalidDate"));
  });
});

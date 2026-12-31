// 费率页的渲染测试（#3041、#3079、#3723）：「当前生效」卡上 0 费率的
// 叫法按列分开（服务费「不收」、支付手续费「不收（平台承担）」）按元素
// 落在对应的 dd 里（中英文各一遍），表单按 loader 的预填下发数字框
// 初值、当前 0/0 的项「不收」勾选框默认勾上（formOff）；400 重渲染时勾过
// 的「不收」保持勾选、对应数字框禁用且为空（勾选状态服务端已知，不依赖
// JS），取消勾选的也不被预填盖回，另一项照常回填。写法照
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

/** loader 下发的形状（本页只读展示 + 表单预填 + 「不收」勾选框预填；
 *  排期表默认空数组，可传 pending 行——同毫秒并列用例用）。 */
function loaderData(
  lang: Lang,
  current: { serviceFee: string; paymentFee: string },
  formPrefill: Record<string, string>,
  formOff: { serviceFeeOff: boolean; paymentFeeOff: boolean },
  pending: {
    id: string;
    effectiveFrom: string;
    serviceFee: string;
    paymentFee: string;
    enteredBy: string;
    enteredAt: string;
    superseded: boolean;
  }[] = [],
) {
  return {
    lang,
    saved: false,
    current,
    pending,
    history: [],
    formPrefill,
    formOff,
  };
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

/** 当前生效是「支付手续费不收、平台服务费 6%」时的 loader 下发（#3079：
 *  0/0 的项 formOff.paymentFeeOff 勾上，数字框预填不变——不收的一项回落
 *  默认费率，另一项预填当前值）。 */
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
  { serviceFeeOff: false, paymentFeeOff: true },
);

describe("operator.fee-rates 渲染（#3041、#3079）", () => {
  it("en：「当前生效」卡按项显示「Not charged」与另一项的费率串；两个勾选框名称可区分；0/0 的一项默认勾上、数字框禁用但预填默认费率，另一项不勾、可填", () => {
    const html = renderPage(EN_DATA);

    expect(currentRow(html, "Payment Fee")).toBe(
      "Not charged (covered by the platform)",
    );
    expect(currentRow(html, "Service Fee")).toBe("6% + NZ$0.00");
    // 两个勾选框的可访问名称各自点明是哪一项，读屏 / 按名称定位能区分；
    // 服务费勾选框用短叫法，不带「平台承担」（#3723）。
    expect(checkboxLabel(html, "serviceFeeOff")).toBe(
      "Don't charge Service Fee",
    );
    expect(checkboxLabel(html, "paymentFeeOff")).toBe(
      "Don't charge Payment Fee (covered by the platform)",
    );
    // 「不收」的项（#3079）：勾选框默认勾上、两个数字框禁用；数字框仍
    // 预填默认费率，取消勾选后直接得到默认值。
    expect(checkboxTag(html, "paymentFeeOff")).toContain('type="checkbox"');
    expect(checkboxTag(html, "paymentFeeOff")).toContain("checked");
    expect(disabledAttr(numberInputTag(html, "paymentFeePercent", "2.7"))).toBe(
      true,
    );
    expect(disabledAttr(numberInputTag(html, "paymentFeeFixed", "0.30"))).toBe(
      true,
    );
    // 非 0/0 的一项：不勾、数字框可用、预填当前生效值。
    expect(checkboxTag(html, "serviceFeeOff")).not.toContain("checked");
    expect(disabledAttr(numberInputTag(html, "serviceFeePercent", "6"))).toBe(
      false,
    );
    numberInputTag(html, "serviceFeeFixed", "0.00");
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
        { serviceFeeOff: false, paymentFeeOff: true },
      ),
    );

    expect(currentRow(html, "支付手续费")).toBe("不收（平台承担）");
    expect(currentRow(html, "平台服务费")).toBe("6% + NZ$0.00");
    // 勾选框名称带上费用名，两项可区分；服务费勾选框短叫法（#3723）。
    expect(checkboxLabel(html, "serviceFeeOff")).toBe(
      "平台服务费不收",
    );
    expect(checkboxLabel(html, "paymentFeeOff")).toBe(
      "支付手续费不收（平台承担）",
    );
    expect(checkboxTag(html, "paymentFeeOff")).toContain("checked");
    numberInputTag(html, "paymentFeePercent", "2.7");
    numberInputTag(html, "paymentFeeFixed", "0.30");
  });

  it("两项都非 0/0（formOff 都 false）：两个勾选框都不勾、四个数字框都可用", () => {
    const html = renderPage(
      loaderData(
        "en",
        { serviceFee: "6% + NZ$0.00", paymentFee: "2.7% + NZ$0.30" },
        {
          serviceFeePercent: "6",
          serviceFeeFixed: "0.00",
          paymentFeePercent: "2.7",
          paymentFeeFixed: "0.30",
        },
        { serviceFeeOff: false, paymentFeeOff: false },
      ),
    );

    expect(checkboxTag(html, "serviceFeeOff")).not.toContain("checked");
    expect(checkboxTag(html, "paymentFeeOff")).not.toContain("checked");
    expect(disabledAttr(numberInputTag(html, "serviceFeePercent", "6"))).toBe(
      false,
    );
    expect(disabledAttr(numberInputTag(html, "paymentFeePercent", "2.7"))).toBe(
      false,
    );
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

  it("400 回填取消勾选（#3079）：formOff 预填勾上但用户提交值是空串时以提交值为准，不重新勾上（防 ?? 回归）", () => {
    const html = renderPage(EN_DATA, {
      ...SCHEDULE_REJECTION,
      values: {
        ...SCHEDULE_REJECTION.values,
        paymentFeeOff: "",
        paymentFeePercent: "3",
        paymentFeeFixed: "0.50",
      },
    });

    // 用户在 400 之前取消了勾选：回填不勾、数字框重新可用并带回原值——
    // 不能被 formOff 的预填盖回勾上。
    expect(checkboxTag(html, "paymentFeeOff")).not.toContain("checked");
    expect(disabledAttr(numberInputTag(html, "paymentFeePercent", "3"))).toBe(
      false,
    );
    numberInputTag(html, "paymentFeeFixed", "0.50");
  });

  it("同毫秒并列的待生效两条（FEE-012）：只一条「已被替代」标记、一个撤销表单且指向未替代的那条", () => {
    // 同刻同毫秒的两条（createdAt 相同）：列表前一条 superseded、后一条不标。
    const html = renderPage(
      loaderData(
        "en",
        EN_DATA.current,
        EN_DATA.formPrefill,
        EN_DATA.formOff,
        [
          {
            id: "tie-a",
            effectiveFrom: "01/01/2031, 00:00",
            serviceFee: "5.2% + NZ$0.02",
            paymentFee: "2.1% + NZ$0.06",
            enteredBy: "operator-1",
            enteredAt: "01/12/2030, 00:00",
            superseded: true,
          },
          {
            id: "tie-b",
            effectiveFrom: "01/01/2031, 00:00",
            serviceFee: "5.4% + NZ$0.04",
            paymentFee: "2.2% + NZ$0.08",
            enteredBy: "operator-2",
            enteredAt: "01/12/2030, 00:00",
            superseded: false,
          },
        ],
      ),
    );

    // 两行都渲染（费率格按单元格边界各恰好一个；split 按字面串计数，
    // 费率串里的 + 不是正则元字符）。
    const cells = (text: string) => html.split(`>${text}<`).length - 1;
    expect(cells("5.2% + NZ$0.02")).toBe(1);
    expect(cells("5.4% + NZ$0.04")).toBe(1);
    expect(cells("2.1% + NZ$0.06")).toBe(1);
    expect(cells("2.2% + NZ$0.08")).toBe(1);
    // 「已被替代」标记恰好一个（按标记元素断言，不在整页搜串，#1101）。
    const badges = [
      ...html.matchAll(/<span[^>]*>Superseded<\/span>/g),
    ].length;
    expect(badges).toBe(1);
    // 撤销表单恰好一个，hidden id 指向未替代的 tie-b（弱化行不给表单）。
    const revokeButtons = [
      ...html.matchAll(/<button[^>]*>\s*Revoke\s*<\/button>/g),
    ].length;
    expect(revokeButtons).toBe(1);
    const revokeIds = inputTagsByName(html, "id");
    expect(revokeIds).toHaveLength(1);
    expect(revokeIds[0]).toContain('value="tie-b"');
  });
});

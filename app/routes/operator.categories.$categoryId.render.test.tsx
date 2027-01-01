// Category 编辑页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；loaderData 手造一份（loader 在 $categoryId.tsx），渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryEditPage, {
  feeChangeValueText,
} from "./operator.categories.$categoryId";
import { MAX_NO_SHOW_GRACE_MINUTES } from "../core/no-show";
import { MAX_FEE_RATE_BPS, MAX_FEE_RATE_FIXED_CENTS } from "../core/fee-rates";
import { t } from "../i18n";
import type { Lang } from "../i18n";

const LOADER_DATA = {
  lang: "en" as Lang,
  id: "plumbing",
  name: "Plumbing",
  active: true,
  // 费率区块（#2935 / #3045）：普通运营只读（isFinance false），预置类别
  // 两组费率都跟随全局，全局生效费率与库里那份费率分开给。
  isFinance: false,
  feeFollowsGlobal: true,
  globalServiceFee: { bps: 500, fixed: 0 },
  globalPaymentFee: { bps: 270, fixed: 30 },
  // 三态标注（不用 as const）：用例要按 custom / off 覆写这个字段。
  paymentFeeMode: "global" as "global" | "custom" | "off",
  effectivePaymentFee: { bps: 270, fixed: 30 },
  categoryServiceFee: { bps: 500, fixed: 30 },
  requiredCredential: "",
  credentialTypes: [
    { id: "electrical", name: "Electrical", active: true },
  ],
  // 费率修改记录（#3054）：可选——只有财务的 loader 数据带这个键（形状
  // 同 $categoryId.tsx 的 FeeChangeViewRow，loader 已把值格式化成串）；
  // 用例要显示记录时经 loaderOverrides 传入。
  feeChanges: undefined as
    | Array<{
        seq: number;
        at: string;
        field: string;
        change: string;
        operator: string;
      }>
    | undefined,
  values: {
    callOutFee: "80.00",
    minPhotos: "2",
    priceGuideMin: "100.00",
    priceGuideMax: "500.00",
    warrantyDays: "7",
    feeMode: "global",
    feePercent: "5",
    feeFixed: "0.30",
    // 支付手续费（#3045）：单选回填当前模式，输入框回填生效值。
    paymentFeeMode: "global",
    paymentFeePercent: "2.7",
    paymentFeeFixed: "0.30",
    evidenceType: "pickup-delivery",
    noShowGraceMinutes: "30",
  },
};

function renderEditPage(
  actionData?: unknown,
  lang: Lang = "en",
  loaderOverrides?: Partial<typeof LOADER_DATA>,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.categories.$categoryId",
      path: "/operator/categories/:categoryId",
      Component: OperatorCategoryEditPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories/plumbing"]}
      hydrationData={{
        loaderData: {
          "routes/operator.categories.$categoryId": {
            ...LOADER_DATA,
            lang,
            ...loaderOverrides,
          },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.categories.$categoryId": actionData },
      }}
    />,
  );
}

// 按元素断言的三个取值函数（No-show 宽限 #2666、费率超出上限 #3809 共用）：
// 取出 name 指定的唯一 <input>，再用它的 id 找 <label for> 和
// aria-describedby 指向的 help / error 段落，不在整段 HTML 里搜字。
function inputByName(html: string, name: string): string {
  const inputs = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g")) ?? [];
  expect(inputs).toHaveLength(1);
  return inputs[0]!;
}

function labelFor(html: string, input: string): string {
  const id = /id="([^"]+)"/.exec(input)?.[1];
  expect(id).toBeDefined();
  const labels = [...html.matchAll(/<label[^>]*for="([^"]+)"[^>]*>(.*?)<\/label>/g)]
    .filter((match) => match[1] === id)
    .map((match) => match[2]);
  expect(labels).toHaveLength(1);
  return labels[0]!;
}

/** aria-describedby 指向的段落（Field 的 help 段 id 以 -help 结尾、error 段以 -error 结尾）。 */
function describedParagraph(html: string, input: string, suffix: "-help" | "-error"): string {
  const describedBy = (/aria-describedby="([^"]+)"/.exec(input)?.[1] ?? "").split(" ");
  const id = describedBy.find((candidate) => candidate.endsWith(suffix));
  expect(id).toBeDefined();
  const paragraphs = [...html.matchAll(/<p[^>]*id="([^"]+)"[^>]*>(.*?)<\/p>/g)]
    .filter((match) => match[1] === id)
    .map((match) => match[2]);
  expect(paragraphs).toHaveLength(1);
  return paragraphs[0]!;
}

describe("/operator/categories/:categoryId 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件。
  // 当前 `?.` 写法对 "" 不崩，这里是回归保护：组件改成 actionData?.values[...]
  // 一类写法时，非对象 actionData 会在这里变红。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错，回填当前参数", ({ actionData }) => {
    const html = renderEditPage(actionData);

    // 非对象 actionData 当作没有：回填 loader 的当前 Category 值。
    expect(html).toMatch(/name="callOutFee"[^>]*value="80\.00"|value="80\.00"[^>]*name="callOutFee"/);
    expect(html).toMatch(/name="warrantyDays"[^>]*value="7"|value="7"[^>]*name="warrantyDays"/);
  });

  it("400 时回填用户输入并显示字段错误", () => {
    const html = renderEditPage({
      errors: { callOutFee: "outOfRange" },
      values: { ...LOADER_DATA.values, callOutFee: "99999999" },
    });

    expect(html).toMatch(/name="callOutFee"[^>]*value="99999999"|value="99999999"[^>]*name="callOutFee"/);
    expect(html).toContain("This value is outside the allowed range.");
  });
});

// No-show 宽限分钟数（#2545、#2666）：字段取值用文件顶层的 inputByName /
// labelFor / describedParagraph。
describe("/operator/categories/:categoryId 渲染：No-show 宽限分钟数（#2545、#2666）", () => {
  it("首次进入：输入框回填 30、数字键盘，标签按语言取（en）", () => {
    const html = renderEditPage();
    const input = inputByName(html, "noShowGraceMinutes");

    expect(input).toContain('value="30"');
    expect(input).toContain('inputMode="numeric"');
    expect(labelFor(html, input)).toBe("No-show grace (minutes)");
  });

  // #2666 验收标准 1：help 说明写明含义和范围；字典写死 240（t 不支持
  // 插值），这里用 MAX_NO_SHOW_GRACE_MINUTES 断言文案含这个数字，防止
  // 上限改了文案没跟着改。
  it.each([
    { lang: "en" as Lang, label: "No-show grace (minutes)" },
    { lang: "zh-CN" as Lang, label: "No-show 宽限（分钟）" },
  ])("$lang：宽限字段有 help 说明，文案含范围上限", ({ lang, label }) => {
    const html = renderEditPage(undefined, lang);
    const input = inputByName(html, "noShowGraceMinutes");

    expect(labelFor(html, input)).toBe(label);
    const help = describedParagraph(html, input, "-help");
    expect(help).toBe(t(lang, "operator.categoryEdit.field.noShowGraceHelp"));
    expect(help).toContain(String(MAX_NO_SHOW_GRACE_MINUTES));
  });

  // #2666 验收标准 2：invalid / outOfRange 都报写明范围的专用文案；
  // 400 时 help 与 error 同时挂在输入框上。
  it.each([
    { label: "-5（invalid）", raw: "-5", code: "invalid" as const },
    { label: "1.5（invalid）", raw: "1.5", code: "invalid" as const },
    { label: "abc（invalid）", raw: "abc", code: "invalid" as const },
    { label: "241（outOfRange）", raw: "241", code: "outOfRange" as const },
  ])("400 时回填用户输入，宽限字段报错写明范围（$label）", ({ raw, code }) => {
    const html = renderEditPage({
      errors: { noShowGraceMinutes: code },
      values: { ...LOADER_DATA.values, noShowGraceMinutes: raw },
    });
    const input = inputByName(html, "noShowGraceMinutes");

    expect(input).toContain(`value="${raw}"`);
    expect(input).toContain('aria-invalid="true"');
    expect(describedParagraph(html, input, "-help")).toBe(
      t("en", "operator.categoryEdit.field.noShowGraceHelp"),
    );
    expect(describedParagraph(html, input, "-error")).toBe(
      t("en", "operator.categoryEdit.error.noShowGraceMinutes"),
    );
    expect(describedParagraph(html, input, "-error")).toContain(
      String(MAX_NO_SHOW_GRACE_MINUTES),
    );
  });

  // #2666：其他字段的报错文案不变，仍是通用文案。
  it("其他字段报错仍是通用文案（minPhotos invalid）", () => {
    const html = renderEditPage({
      errors: { minPhotos: "invalid" },
      values: { ...LOADER_DATA.values },
    });
    const input = inputByName(html, "minPhotos");

    expect(input).toContain('aria-invalid="true"');
    expect(describedParagraph(html, input, "-error")).toBe("Enter a valid value.");
  });
});

// Service Fee 区块（#2935，ADR 0033 第 7 条）：财务单选「跟随全局 /
// 自定义」（#3308 起与支付手续费区块统一叫法，不再叫「单独设置」），
// 选自定义才显示两个输入框；普通运营只有一段只读文案。
// 断言按元素取（radio / 输入框 / 段落），不在整段 HTML 里搜字。
describe("/operator/categories/:categoryId 渲染：Service Fee 区块（#2935）", () => {
  function inputsByName(html: string, name: string): string[] {
    return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g")) ?? [];
  }

  /** 包住指定单选的 label 元素（选项文字在 label 里）。 */
  function labelOfRadio(html: string, name: string, value: string): string {
    const labels = [...html.matchAll(/<label[^>]*>([\s\S]*?)<\/label>/g)]
      .map((match) => match[0]!)
      .filter(
        (label) =>
          label.includes(`name="${name}"`) &&
          label.includes(`value="${value}"`),
      );
    expect(labels, `name=${name} value=${value} 的单选 label`).toHaveLength(1);
    return labels[0]!;
  }

  /** 含指定文字的段落：先去掉 React SSR 相邻文本节点间的 <!-- --> 分隔注释。 */
  function paragraphContaining(html: string, text: string): string {
    const paragraphs = [
      ...html.replaceAll("<!-- -->", "").matchAll(/<p[^>]*>(.*?)<\/p>/g),
    ]
      .map((match) => match[0]!)
      .filter((p) => p.includes(text));
    expect(paragraphs).toHaveLength(1);
    return paragraphs[0]!;
  }

  // 验收标准 2 的展示面：普通运营（isFinance false）看不到费率输入框，
  // 也没有 feeMode 单选；只读文案显示当前生效的全局费率——fixture 里
  // 全局是 {500, 0}（5% + NZ$0.00）、库里是 {500, 30}（5% + NZ$0.30），
  // 断言 0.00 证明展示的是全局费率而不是库里那份。#3045 起支付手续费
  // 区块也有同形文案，按「前缀 + Service Fee 费率」联合定位本区块段落。
  it.each([
    { lang: "en" as Lang, label: "Follows global rate: " },
    { lang: "zh-CN" as Lang, label: "跟随全局：" },
  ])("$lang：普通运营只有只读文案，显示当前生效的全局费率", ({ lang, label }) => {
    const html = renderEditPage(undefined, lang);

    expect(inputsByName(html, "feeMode")).toHaveLength(0);
    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);

    const readonly = paragraphContaining(html, "5% + NZ$0.00");
    expect(readonly).toContain(label);
    expect(readonly).not.toContain("NZ$0.30");
  });

  // 普通运营 + 自定义费率的 Category（#3308）：只读文案前缀与支付手续费
  // 区块一致（Custom: / 自定义：），显示类目自己的费率而非全局值。
  it.each([
    { lang: "en" as Lang, label: "Custom: " },
    { lang: "zh-CN" as Lang, label: "自定义：" },
  ])("$lang：普通运营 + 自定义——只读文案显示类目自己的费率", ({ lang, label }) => {
    const html = renderEditPage(undefined, lang, {
      feeFollowsGlobal: false,
      values: { ...LOADER_DATA.values, feeMode: "custom" },
    });

    expect(inputsByName(html, "feeMode")).toHaveLength(0);
    const readonly = paragraphContaining(html, "5% + NZ$0.30");
    expect(readonly).toContain(label);
    expect(readonly).not.toContain("NZ$0.00");
  });

  // 「不收」（#3426）：只读文字只有「Not charged / 不收」，不带生效值
  // 「0% + NZ$0.00」（照支付手续费 off 的只读写法）。
  it.each([
    { lang: "en" as Lang, label: "Not charged" },
    { lang: "zh-CN" as Lang, label: "不收" },
  ])("$lang：普通运营 + 不收——只读文案只有「$label」，不带费率", ({ lang, label }) => {
    const html = renderEditPage(undefined, lang, {
      feeFollowsGlobal: false,
      categoryServiceFee: { bps: 0, fixed: 0 },
      values: {
        ...LOADER_DATA.values,
        feeMode: "off",
        feePercent: "0",
        feeFixed: "0.00",
      },
    });

    expect(inputsByName(html, "feeMode")).toHaveLength(0);
    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);

    const readonly = paragraphContaining(html, label);
    expect(readonly.replace(/<[^>]+>/g, "")).toBe(label);
  });

  // 验收标准 1 的展示面：财务进入跟随全局的 Category——global 单选选中、
  // 不渲染两个输入框、提示当前全局费率（#3426 起共三个单选）。
  it("财务 + 跟随全局：global 单选选中，无输入框，显示当前全局费率", () => {
    const html = renderEditPage(undefined, "en", { isFinance: true });

    const radios = inputsByName(html, "feeMode");
    expect(radios).toHaveLength(3);
    const global = radios.find((radio) => radio.includes('value="global"'));
    const custom = radios.find((radio) => radio.includes('value="custom"'));
    const off = radios.find((radio) => radio.includes('value="off"'));
    expect(global).toBeDefined();
    expect(custom).toBeDefined();
    expect(off).toBeDefined();
    expect(global).toContain("checked");
    expect(custom).not.toContain("checked");
    expect(off).not.toContain("checked");

    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);
    // 两个费率区块各有「Current global rate:」提示，取含 Service Fee
    // 费率的那条。
    expect(paragraphContaining(html, "5% + NZ$0.00")).toContain(
      "Current global rate:",
    );
  });

  // 验收标准 1 的展示面：财务进入自定义费率的 Category——custom 单选
  // 选中、两个输入框回填库里那份费率（{500, 30} → 5 / 0.30）、本区块无
  // 全局费率提示（#3045 起支付手续费区块的全局提示另算，按费率区分）。
  it("财务 + 自定义：custom 单选选中，输入框回填当前费率", () => {
    const html = renderEditPage(undefined, "en", {
      isFinance: true,
      feeFollowsGlobal: false,
      values: { ...LOADER_DATA.values, feeMode: "custom" },
    });

    const radios = inputsByName(html, "feeMode");
    expect(radios).toHaveLength(3);
    const global = radios.find((radio) => radio.includes('value="global"'));
    const custom = radios.find((radio) => radio.includes('value="custom"'));
    expect(global).not.toContain("checked");
    expect(custom).toContain("checked");

    const [feePercent] = inputsByName(html, "feePercent");
    const [feeFixed] = inputsByName(html, "feeFixed");
    expect(feePercent).toContain('value="5"');
    expect(feeFixed).toContain('value="0.30"');
    const hintParagraphs = [
      ...html.replaceAll("<!-- -->", "").matchAll(/<p[^>]*>(.*?)<\/p>/g),
    ]
      .map((match) => match[0]!)
      .filter((p) => p.includes("Current global rate:"));
    expect(hintParagraphs.some((p) => p.includes("5% + NZ$0.00"))).toBe(false);
  });

  // 「不收」（#3426）：off 单选选中、无输入框、无全局提示（off 不跟随
  // 全局，照支付手续费 off 的展示面）。支付手续费覆写成 custom——fixture
  // 默认的 global 会渲染它自己的全局提示，「Current global rate:」整页
  // 不出现的断言才有意义。
  it("财务 + 不收：off 单选选中，无输入框", () => {
    const html = renderEditPage(undefined, "en", {
      isFinance: true,
      feeFollowsGlobal: false,
      paymentFeeMode: "custom",
      effectivePaymentFee: { bps: 300, fixed: 50 },
      values: {
        ...LOADER_DATA.values,
        feeMode: "off",
        feePercent: "0",
        feeFixed: "0.00",
        paymentFeeMode: "custom",
        paymentFeePercent: "3",
        paymentFeeFixed: "0.50",
      },
    });

    const radios = inputsByName(html, "feeMode");
    expect(radios).toHaveLength(3);
    const global = radios.find((radio) => radio.includes('value="global"'));
    const custom = radios.find((radio) => radio.includes('value="custom"'));
    const off = radios.find((radio) => radio.includes('value="off"'));
    expect(global).not.toContain("checked");
    expect(custom).not.toContain("checked");
    expect(off).toContain("checked");

    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);
    expect(html).not.toContain("Current global rate:");
  });

  // 两个费用的自定义叫法统一（#3308）：Service Fee 的 custom 单选文字
  // 与支付手续费区块一致（Custom / 自定义），不再叫 Set separately /
  // 单独设置。global 单选的文字不变，作对照。
  it.each([
    { lang: "en" as Lang, customLabel: "Custom" },
    { lang: "zh-CN" as Lang, customLabel: "自定义" },
  ])(
    "$lang：财务 + 自定义——custom 单选文字与支付手续费一致",
    ({ lang, customLabel }) => {
      const html = renderEditPage(undefined, lang, {
        isFinance: true,
        feeFollowsGlobal: false,
        values: { ...LOADER_DATA.values, feeMode: "custom" },
      });

      expect(labelOfRadio(html, "feeMode", "custom")).toContain(customLabel);
      expect(labelOfRadio(html, "feeMode", "global")).not.toContain(
        customLabel,
      );
    },
  );
});

// 支付手续费区块（#3045，照 Service Fee #2935 的展示面）：财务三选一
// 「跟随全局 / 自定义 / 关闭」，选自定义才显示两个输入框；普通运营只有
// 一段只读文案，显示实际生效值（跟随全局 = 当前全局值、自定义 = 类目
// 自己的费率、关闭 = 0/0）。断言按元素取，不在整段 HTML 里搜字。
describe("/operator/categories/:categoryId 渲染：支付手续费区块（#3045）", () => {
  function inputsByName(html: string, name: string): string[] {
    return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g")) ?? [];
  }

  function paragraphContaining(html: string, text: string): string {
    const paragraphs = [
      ...html.replaceAll("<!-- -->", "").matchAll(/<p[^>]*>(.*?)<\/p>/g),
    ]
      .map((match) => match[0]!)
      .filter((p) => p.includes(text));
    expect(paragraphs).toHaveLength(1);
    return paragraphs[0]!;
  }

  /** 取支付手续费三个单选里选中 / 未选中的那个（value 标识）。 */
  function paymentRadio(html: string, value: string): string | undefined {
    return inputsByName(html, "paymentFeeMode").find((radio) =>
      radio.includes(`value="${value}"`),
    );
  }

  /** 支付手续费单选的可访问名称（包住它的 label 文字，去标签与注释）。 */
  function paymentRadioLabel(html: string, value: string): string {
    const labels = [...html.matchAll(/<label[^>]*>([\s\S]*?)<\/label>/g)]
      .map((match) => match[0]!)
      .filter(
        (label) =>
          label.includes(`name="paymentFeeMode"`) &&
          label.includes(`value="${value}"`),
      );
    expect(labels, `paymentFeeMode value=${value} 的单选 label`).toHaveLength(1);
    return labels[0]!
      .replaceAll("<!-- -->", "")
      .replace(/<[^>]+>/g, "")
      .trim();
  }

  // 验收标准的展示面（普通运营）：三种模式各显示实际生效值，没有
  // 单选和输入框。fixture 生效值 {270, 30} → 「2.7% + NZ$0.30」。
  // zh 的「跟随全局：」与 Service Fee 区块只读文案同形，按费率定位本
  // 区块段落再断言前缀。
  it.each([
    {
      lang: "en" as Lang,
      label: "Follows global: ",
      rate: "2.7% + NZ$0.30",
    },
    {
      lang: "zh-CN" as Lang,
      label: "跟随全局：",
      rate: "2.7% + NZ$0.30",
    },
  ])(
    "$lang：普通运营 + 跟随全局——只读文案显示当前全局支付手续费",
    ({ lang, label, rate }) => {
      const html = renderEditPage(undefined, lang);

      expect(inputsByName(html, "paymentFeeMode")).toHaveLength(0);
      expect(inputsByName(html, "paymentFeePercent")).toHaveLength(0);
      expect(inputsByName(html, "paymentFeeFixed")).toHaveLength(0);

      const readonly = paragraphContaining(html, rate);
      expect(readonly).toContain(label);
    },
  );

  it.each([
    {
      lang: "en" as Lang,
      label: "Custom: ",
      rate: "3% + NZ$0.50",
      effective: { bps: 300, fixed: 50 },
    },
    {
      lang: "zh-CN" as Lang,
      label: "自定义：",
      rate: "3% + NZ$0.50",
      effective: { bps: 300, fixed: 50 },
    },
  ])(
    "$lang：普通运营 + $label——只读文案显示类目自己的生效值",
    ({ lang, label, rate, effective }) => {
      const html = renderEditPage(undefined, lang, {
        paymentFeeMode: "custom",
        effectivePaymentFee: effective,
        values: {
          ...LOADER_DATA.values,
          paymentFeeMode: "custom",
          paymentFeePercent: String(effective.bps / 100),
          paymentFeeFixed: (effective.fixed / 100).toFixed(2),
        },
      });

      expect(inputsByName(html, "paymentFeeMode")).toHaveLength(0);
      expect(inputsByName(html, "paymentFeePercent")).toHaveLength(0);
      expect(inputsByName(html, "paymentFeeFixed")).toHaveLength(0);

      const readonly = paragraphContaining(html, label);
      expect(readonly).toContain(rate);
    },
  );

  // 关闭：只读文字只有「不收（平台承担）」，不带生效值「0% + NZ$0.00」
  // （浏览器验收 ❌：曾渲染成「Not charged (covered by the platform)0% + NZ$0.00」）。
  it.each([
    { lang: "en" as Lang, label: "Not charged (covered by the platform)" },
    { lang: "zh-CN" as Lang, label: "不收（平台承担）" },
  ])("$lang：普通运营 + 关闭——只读文案只有「$label」，不带费率", ({ lang, label }) => {
    const html = renderEditPage(undefined, lang, {
      paymentFeeMode: "off",
      effectivePaymentFee: { bps: 0, fixed: 0 },
      values: {
        ...LOADER_DATA.values,
        paymentFeeMode: "off",
        paymentFeePercent: "0",
        paymentFeeFixed: "0.00",
      },
    });

    expect(inputsByName(html, "paymentFeeMode")).toHaveLength(0);
    expect(inputsByName(html, "paymentFeePercent")).toHaveLength(0);
    expect(inputsByName(html, "paymentFeeFixed")).toHaveLength(0);

    const readonly = paragraphContaining(html, label);
    expect(readonly.replace(/<[^>]+>/g, "")).toBe(label);
  });

  // 验收标准的展示面（财务）：三态单选。跟随全局——global 选中、无输入
  // 框、提示当前全局值。三个单选按可访问名称断言（#3724）：off 的叫法
  // 与只读项一致（「Not charged (covered by the platform)」，不再是
  // 「Don't charge …」）。
  it.each([
    { lang: "en" as Lang, globalLabel: "Follow global rate", customLabel: "Custom", offLabel: "Not charged (covered by the platform)", hint: "Current global rate:" },
    { lang: "zh-CN" as Lang, globalLabel: "跟随全局", customLabel: "自定义", offLabel: "不收（平台承担）", hint: "当前全局费率：" },
  ])("$lang：财务 + 跟随全局——三态单选 global 选中，提示当前全局支付手续费", ({ lang, hint, globalLabel, customLabel, offLabel }) => {
    const html = renderEditPage(undefined, lang, { isFinance: true });

    const radios = inputsByName(html, "paymentFeeMode");
    expect(radios).toHaveLength(3);
    expect(paymentRadio(html, "global")).toContain("checked");
    expect(paymentRadio(html, "custom")).not.toContain("checked");
    expect(paymentRadio(html, "off")).not.toContain("checked");

    expect(paymentRadioLabel(html, "global")).toBe(globalLabel);
    expect(paymentRadioLabel(html, "custom")).toBe(customLabel);
    expect(paymentRadioLabel(html, "off")).toBe(offLabel);

    expect(inputsByName(html, "paymentFeePercent")).toHaveLength(0);
    expect(inputsByName(html, "paymentFeeFixed")).toHaveLength(0);
    // 区块里有两个「当前全局」提示（Service Fee + 支付手续费各一），取
    // 含支付手续费生效值 2.7% 的那条。
    const hints = [
      ...html.replaceAll("<!-- -->", "").matchAll(/<p[^>]*>(.*?)<\/p>/g),
    ]
      .map((match) => match[0]!)
      .filter((p) => p.includes(hint));
    expect(hints).toHaveLength(2);
    expect(hints.find((p) => p.includes("2.7% + NZ$0.30"))).toBeDefined();
  });

  // 财务 + 自定义：custom 选中、两个输入框回填类目自己的费率（{300, 50}
  // → 3 / 0.50）。feeFollowsGlobal 也切成 false，两个区块都不该有全局
  // 提示（断言「Current global rate:」整页不出现）。
  it("财务 + 自定义：custom 单选选中，输入框回填生效值，无全局费率提示", () => {
    const html = renderEditPage(undefined, "en", {
      isFinance: true,
      feeFollowsGlobal: false,
      paymentFeeMode: "custom",
      effectivePaymentFee: { bps: 300, fixed: 50 },
      values: {
        ...LOADER_DATA.values,
        feeMode: "custom",
        paymentFeeMode: "custom",
        paymentFeePercent: "3",
        paymentFeeFixed: "0.50",
      },
    });

    const radios = inputsByName(html, "paymentFeeMode");
    expect(radios).toHaveLength(3);
    expect(paymentRadio(html, "global")).not.toContain("checked");
    expect(paymentRadio(html, "custom")).toContain("checked");
    expect(paymentRadio(html, "off")).not.toContain("checked");

    const [paymentFeePercent] = inputsByName(html, "paymentFeePercent");
    const [paymentFeeFixed] = inputsByName(html, "paymentFeeFixed");
    expect(paymentFeePercent).toContain('value="3"');
    expect(paymentFeeFixed).toContain('value="0.50"');
    expect(html).not.toContain("Current global rate:");
  });

  // 财务 + 关闭：off 选中、无输入框、无全局提示（off 不跟随全局）。
  it("财务 + 关闭：off 单选选中，无输入框", () => {
    const html = renderEditPage(undefined, "en", {
      isFinance: true,
      paymentFeeMode: "off",
      effectivePaymentFee: { bps: 0, fixed: 0 },
      values: {
        ...LOADER_DATA.values,
        paymentFeeMode: "off",
        paymentFeePercent: "0",
        paymentFeeFixed: "0.00",
      },
    });

    const radios = inputsByName(html, "paymentFeeMode");
    expect(radios).toHaveLength(3);
    expect(paymentRadio(html, "global")).not.toContain("checked");
    expect(paymentRadio(html, "custom")).not.toContain("checked");
    expect(paymentRadio(html, "off")).toContain("checked");

    expect(inputsByName(html, "paymentFeePercent")).toHaveLength(0);
    expect(inputsByName(html, "paymentFeeFixed")).toHaveLength(0);
  });
});

// 费率字段超出上限（#3809，FEE-016）：服务费与支付手续费的比例 / 固定额
// 超上限时报错写明上限，复用费率页的两条文案（不新增字典键）；格式错误
// （invalid）与上限无关，仍是通用文案。按元素断言：输入框经
// aria-describedby 关联的 error 段落。
describe("/operator/categories/:categoryId 渲染：费率超出上限报错写明上限（#3809）", () => {
  // 两个费率区块都切到自定义，四个输入框才出现：模式读 loader 的 values.feeMode
  // 与 paymentFeeMode（组件初始状态，不随 400 回填变），所以要放在 loader 覆写
  // 里。上限数字取自常量：上限改了、复用的文案没跟着改，这里变红。
  const FINANCE_CUSTOM = {
    isFinance: true,
    feeFollowsGlobal: false,
    paymentFeeMode: "custom" as const,
    values: { ...LOADER_DATA.values, feeMode: "custom" },
  };
  const PERCENT_LIMIT = `${MAX_FEE_RATE_BPS / 100}%`;
  const FIXED_LIMIT = `NZ$${MAX_FEE_RATE_FIXED_CENTS / 100}`;
  const CASES = [
    { field: "feePercent", raw: "31", limit: PERCENT_LIMIT, key: "percentOutOfRange" },
    { field: "feeFixed", raw: "11", limit: FIXED_LIMIT, key: "fixedOutOfRange" },
    { field: "paymentFeePercent", raw: "31", limit: PERCENT_LIMIT, key: "percentOutOfRange" },
    { field: "paymentFeeFixed", raw: "11", limit: FIXED_LIMIT, key: "fixedOutOfRange" },
  ] as const;

  /** 400 回显：只把出错字段的提交值带回（其余沿用 loader 的当前值）。 */
  function renderFeeError(
    lang: Lang,
    field: (typeof CASES)[number]["field"],
    code: "invalid" | "outOfRange",
    raw: string,
  ): string {
    return renderEditPage(
      {
        errors: { [field]: code },
        values: { ...FINANCE_CUSTOM.values, [field]: raw },
      },
      lang,
      FINANCE_CUSTOM,
    );
  }

  // 验收标准 1：比例 / 固定额 outOfRange 时，对应输入框经 aria-describedby
  // 关联的报错是写明上限的文案，en 与 zh-CN 各断言一次（支付手续费两个
  // 同上限的字段一并覆盖）。
  it.each(
    (["en", "zh-CN"] as const).flatMap((lang) =>
      CASES.map((entry) => ({ lang, ...entry })),
    ),
  )(
    "$lang：$field 超出上限（outOfRange）——报错写明上限 $limit",
    ({ lang, field, raw, limit, key }) => {
      const html = renderFeeError(lang, field, "outOfRange", raw);
      const input = inputByName(html, field);

      expect(input).toContain('aria-invalid="true"');
      expect(input).toContain(`value="${raw}"`);
      const error = describedParagraph(html, input, "-error");
      expect(error).toBe(t(lang, `operator.feeRates.error.${key}`));
      expect(error).toContain(limit);
    },
  );

  // 只处理 outOfRange：格式错误的报错不改，仍是通用文案。
  it.each(CASES)("$field 格式错误（invalid）——仍是通用文案，不提上限", ({ field, limit }) => {
    const html = renderFeeError("en", field, "invalid", "abc");
    const input = inputByName(html, field);

    expect(input).toContain('aria-invalid="true"');
    const error = describedParagraph(html, input, "-error");
    expect(error).toBe(t("en", "operator.categoryEdit.error.invalid"));
    expect(error).not.toContain(limit);
  });
});

// 费率修改记录（#3054，ADR 0033）：编辑页底部的只读历史，只财务可见——
// loader 只在 finance 时下发 feeChanges，页面按键（值）存在与否渲染这一
// 节。断言按元素取（h2 标题、表头 th、行单元格 td），不在整段 HTML 里
// 搜字；记录按 loader 下发的顺序展示（倒序在路由测试锁，这里锁渲染顺序）。
describe("/operator/categories/:categoryId 渲染：费率修改记录（#3054）", () => {
  const ROWS = {
    en: [
      {
        seq: 2,
        at: "Dec 28, 2026, 3:04 PM",
        field: "Payment Fee",
        change: "Custom: 3% + NZ$0.50 → Not charged (covered by the platform)",
        operator: "Alice",
      },
      {
        seq: 1,
        at: "Dec 28, 2026, 3:00 PM",
        field: "Payment Fee",
        change: "Follows global → Custom: 3% + NZ$0.50",
        operator: "Alice",
      },
    ],
    "zh-CN": [
      {
        seq: 2,
        at: "2026年12月28日 15:04",
        field: "支付手续费",
        change: "自定义：3% + NZ$0.50 → 不收（平台承担）",
        operator: "Alice",
      },
      {
        seq: 1,
        at: "2026年12月28日 15:00",
        field: "支付手续费",
        change: "跟随全局 → 自定义：3% + NZ$0.50",
        operator: "Alice",
      },
    ],
  };

  function headingTexts(html: string): string[] {
    return [
      ...html
        .replaceAll("<!-- -->", "")
        .matchAll(/<h2[^>]*>(Fee change history|费率修改记录)<\/h2>/g),
    ].map((match) => match[1]!);
  }

  function thTexts(html: string): string[] {
    return [
      ...html
        .replaceAll("<!-- -->", "")
        .matchAll(/<th\s[^>]*>(.*?)<\/th>/g),
    ].map((match) => match[1]!);
  }

  function tdTexts(html: string): string[] {
    return [
      ...html
        .replaceAll("<!-- -->", "")
        .matchAll(/<td[^>]*>(.*?)<\/td>/g),
    ].map((match) => match[1]!);
  }

  it.each([
    { lang: "en" as Lang },
    { lang: "zh-CN" as Lang },
  ])("$lang：标题、四个列名、两行记录的旧值 → 新值与操作人名字，最新的在最上", ({ lang }) => {
    const rows = ROWS[lang];
    const html = renderEditPage(undefined, lang, { feeChanges: rows });

    expect(headingTexts(html)).toHaveLength(1);
    expect(thTexts(html)).toEqual([
      t(lang, "operator.categoryEdit.feeHistory.column.at"),
      t(lang, "operator.categoryEdit.feeHistory.column.field"),
      t(lang, "operator.categoryEdit.feeHistory.column.change"),
      t(lang, "operator.categoryEdit.feeHistory.column.operator"),
    ]);
    const tds = tdTexts(html);
    // 两行的「旧值 → 新值」各出现一次，且最新一行在前（倒序）。
    const latest = tds.indexOf(rows[0]!.change);
    const earliest = tds.indexOf(rows[1]!.change);
    expect(latest).toBeGreaterThanOrEqual(0);
    expect(earliest).toBeGreaterThanOrEqual(0);
    expect(latest).toBeLessThan(earliest);
    expect(tds.filter((text) => text === rows[0]!.field)).toHaveLength(2);
    expect(tds.filter((text) => text === rows[0]!.operator)).toHaveLength(2);
  });

  it("操作人是没设 displayName 的 UUID：单元格里只有缩短 id，页面不出现完整 UUID（#3306）", () => {
    const uuid = "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d";
    const html = renderEditPage(undefined, "en", {
      feeChanges: [
        {
          seq: 1,
          at: "Dec 28, 2026, 3:00 PM",
          field: "Payment Fee",
          change: "Follows global → Custom: 3% + NZ$0.50",
          operator: "0f1e2d3c…",
        },
      ],
    });

    const tds = tdTexts(html);
    // 先断言操作人单元格存在且唯一，再做否定断言（不空过）。
    expect(tds.filter((text) => text === "0f1e2d3c…")).toHaveLength(1);
    expect(html).not.toContain(uuid);
  });

  it("空数组：整宽空态显示「暂无修改记录」的英文文案，没有数据行", () => {
    const html = renderEditPage(undefined, "en", { feeChanges: [] });

    expect(headingTexts(html)).toHaveLength(1);
    const tds = tdTexts(html);
    expect(tds).toHaveLength(1);
    expect(tds[0]).toBe(t("en", "operator.categoryEdit.feeHistory.empty"));
  });

  it("loader 数据不带 feeChanges（普通运营）：这一节不渲染，页面主体仍在", () => {
    const html = renderEditPage();

    // 否定断言先立目标：主标题（h1）存在且唯一，这一节的 h2 不存在。
    expect(html.match(/<h1[^>]*>Plumbing<\/h1>/g)).toHaveLength(1);
    expect(headingTexts(html)).toHaveLength(0);
  });
});

// 修改记录的「不收」叫法按费用项区分（#3724，#3658 的决定）：服务费的
// off 与 0/0 都是 #3426 的「不收」档，显示短叫法；支付手续费的 off 是
// 「不收，平台承担」，显示长叫法。feeChangeValueText 从路由模块导出供
// 这里直接单测（loader 级端到端断言在 $categoryId.test.ts）。
describe("/operator/categories/:categoryId feeChangeValueText：off 按 field 区分长短叫法（#3724）", () => {
  it.each([
    { lang: "en" as Lang, short: "Not charged", long: "Not charged (covered by the platform)" },
    { lang: "zh-CN" as Lang, short: "不收", long: "不收（平台承担）" },
  ])(
    "$lang：服务费 mode off 显示短叫法「$short」，支付手续费 mode off 显示长叫法「$long」",
    ({ lang, short, long }) => {
      // 服务费的 mode off 是防御分支：normalizeServiceFee 不会产生 off
      //（feeFollowsGlobal 只映射 global / custom），但 category_fee_changes
      // 只追加，历史脏行仍可能带 off，不能把它显示成长叫法。
      expect(feeChangeValueText(lang, "service_fee", { mode: "off" })).toBe(
        short,
      );
      expect(feeChangeValueText(lang, "payment_fee", { mode: "off" })).toBe(
        long,
      );
    },
  );

  it.each([
    { lang: "en" as Lang, short: "Not charged" },
    { lang: "zh-CN" as Lang, short: "不收" },
  ])("$lang：服务费 custom 0/0 仍显示短叫法「$short」（#3480 既有行为不回退）", ({ lang, short }) => {
    expect(
      feeChangeValueText(lang, "service_fee", {
        mode: "custom",
        bps: 0,
        fixed: 0,
      }),
    ).toBe(short);
    // 对照：支付手续费的 0/0 是真实费率，仍显示「自定义 0% + NZ$0.00」。
    expect(
      feeChangeValueText(lang, "payment_fee", {
        mode: "custom",
        bps: 0,
        fixed: 0,
      }),
    ).toBe(`${t(lang, "operator.categoryEdit.feeHistory.value.customPrefix")}0% + NZ$0.00`);
  });
});

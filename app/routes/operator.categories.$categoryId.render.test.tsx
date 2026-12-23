// Category 编辑页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；loaderData 手造一份（loader 在 $categoryId.tsx），渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryEditPage from "./operator.categories.$categoryId";
import { MAX_NO_SHOW_GRACE_MINUTES } from "../core/no-show";
import { t } from "../i18n";
import type { Lang } from "../i18n";

const LOADER_DATA = {
  lang: "en" as Lang,
  id: "plumbing",
  name: "Plumbing",
  active: true,
  requiredCredential: "",
  credentialTypes: [
    { id: "electrical", name: "Electrical", active: true },
  ],
  values: {
    callOutFee: "80.00",
    minPhotos: "2",
    priceGuideMin: "100.00",
    priceGuideMax: "500.00",
    warrantyDays: "7",
    feePercent: "5",
    feeFixed: "0.00",
    evidenceType: "pickup-delivery",
    noShowGraceMinutes: "30",
  },
};

function renderEditPage(actionData?: unknown, lang: Lang = "en"): string {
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

// No-show 宽限分钟数（#2545、#2666）：按元素断言——取出 name="noShowGraceMinutes"
// 的唯一 <input>，再用它的 id 找 <label for> 和 aria-describedby 指向的
// help / error 段落，不在整段 HTML 里搜字。
describe("/operator/categories/:categoryId 渲染：No-show 宽限分钟数（#2545、#2666）", () => {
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

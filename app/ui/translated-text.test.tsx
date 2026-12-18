// TranslatedText 渲染规则（#806，#28 拆）：有译文时显示译文、标「机器翻译」，
// 原文收进 <details>（summary「查看原文」，用户内容始终可以查看原文）；
// 没有译文（同语言 / 没配翻译服务 / 翻译失败）只显示原文，不出现标记和
// details。标记与 summary 的文案走字典，en / zh-CN 两套都要有。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MachineTranslatedMark, TranslatedText } from "./translated-text";

describe("MachineTranslatedMark", () => {
  it("单独输出标记：样式与文案和 TranslatedText 里一致，en / zh-CN 走各自字典", () => {
    const en = renderToStaticMarkup(<MachineTranslatedMark lang="en" />);
    expect(en).toContain("Machine translated");
    expect(en).toContain('class="text-xs text-muted-foreground"');

    const zhCn = renderToStaticMarkup(<MachineTranslatedMark lang="zh-CN" />);
    expect(zhCn).toContain("机器翻译");
    // 文案来自对应语言的字典，不是两套混着渲染。
    expect(zhCn).not.toContain("Machine translated");
  });
});

describe("TranslatedText", () => {
  it("有译文：显示译文和机器翻译标记，details 收起原文，summary 是查看原文", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original="你好" translated="Hello" />,
    );

    expect(html).toContain("Hello");
    expect(html).toContain("Machine translated");
    expect(html).toContain("<details");
    expect(html).toContain("Show original");
    // 原文始终可见（收起状态仍在 DOM 里，展开即见）。
    expect(html).toContain("你好");
  });

  it("没有译文：只显示原文，无标记、无 details、无 summary", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original="Hello" />,
    );

    expect(html).toContain("Hello");
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("<details");
    expect(html).not.toContain("Show original");
  });

  it("空串译文按没有译文处理：只显示原文", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original="Hello" translated="" />,
    );

    expect(html).not.toContain("<details");
    expect(html).not.toContain("Machine translated");
  });

  it("只有 originalTitle（标题有译文、描述没有）：主文字是描述原文，details 里粗体原标题在前", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original="Mow the lawn" originalTitle="花园整理" />,
    );

    // 描述翻译失败但标题成功：主文字回落描述原文，标记照旧（标题是译文）。
    expect(html).toContain("Mow the lawn");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    // 原标题粗体在前、原描述在后。
    expect(html).toContain("花园整理");
    expect(html).toContain('font-bold">花园整理');
    expect(html.indexOf("花园整理")).toBeLessThan(html.lastIndexOf("Mow the lawn"));
  });

  it("translated 和 originalTitle 都有：主文字是译文，details 里粗体原标题加原描述", () => {
    const html = renderToStaticMarkup(
      <TranslatedText
        lang="en"
        original="割草并运走"
        translated="Mow the lawn and take it away"
        originalTitle="花园整理"
      />,
    );

    expect(html).toContain("Mow the lawn and take it away");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    expect(html).toContain("割草并运走");
    // 原标题在原描述前面（都在 details 展开区）。
    expect(html.indexOf("花园整理")).toBeLessThan(html.indexOf("割草并运走"));
  });

  // 多行（#1375）：承载正文的 <p> 原样带 \n 且有 whitespace-pre-line，
  // 浏览器才会分行显示；按「class + 文本」整段匹配，去掉 class 就变红。
  it("多行、没有译文：原文 <p> 保留换行且带 whitespace-pre-line，恰好一次", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original={"Line one\nLine two"} />,
    );

    expect(html.split("Line one\nLine two").length - 1).toBe(1);
    expect(html).toBe('<p class="whitespace-pre-line">Line one\nLine two</p>');
  });

  it("多行、有译文：译文 <p> 和展开区里的原文 <p> 都保留换行且带 whitespace-pre-line", () => {
    const html = renderToStaticMarkup(
      <TranslatedText
        lang="en"
        original={"第一行\n第二行"}
        translated={"Line one\nLine two"}
      />,
    );

    expect(html.split("Line one\nLine two").length - 1).toBe(1);
    expect(html).toContain(
      '<p class="whitespace-pre-line">Line one\nLine two</p>',
    );
    expect(html.split("第一行\n第二行").length - 1).toBe(1);
    const details = html.slice(html.indexOf("<details"));
    expect(details).toContain(
      '<p class="mt-1 whitespace-pre-line">第一行\n第二行</p>',
    );
  });

  it("zh-CN：标记与 summary 用中文字典文案", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="zh-CN" original="Hello" translated="你好" />,
    );

    expect(html).toContain("机器翻译");
    expect(html).toContain("查看原文");
    // 文案来自对应语言的字典，不是两套混着渲染。
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });
});

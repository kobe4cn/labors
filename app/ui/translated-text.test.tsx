// TranslatedText 渲染规则（#806，#28 拆）：有译文时显示译文、标「机器翻译」，
// 原文收进 <details>（summary「查看原文」，用户内容始终可以查看原文）；
// 没有译文（同语言 / 没配翻译服务 / 翻译失败）只显示原文，不出现标记和
// details。标记与 summary 的文案走字典，en / zh-CN 两套都要有。
// TranslatedTitleOriginal（#3373）：标题字段单独的「Show original」展开区
// ——标题有译文才有，没有译文不渲染；机翻标记按字段判断，描述未翻译
// 时不再挂标题的标记。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  MachineTranslatedMark,
  TranslatedText,
  TranslatedTitleOriginal,
} from "./translated-text";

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

  // #3373：标记只属于本字段。标题有译文、描述没有的组合里，描述区
  // 不能再挂标题的「Machine translated」。
  it("没有译文的字段不挂别的字段的标记：无译文时只有原文，不带「Machine translated」和 details", () => {
    const html = renderToStaticMarkup(
      <TranslatedText lang="en" original="Mow the lawn" />,
    );

    expect(html).toContain("Mow the lawn");
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("<details");
    expect(html).not.toContain("Show original");
  });

  it("有译文：主文字是译文，details 展开区只有原文", () => {
    const html = renderToStaticMarkup(
      <TranslatedText
        lang="en"
        original="割草并运走"
        translated="Mow the lawn and take it away"
      />,
    );

    expect(html).toContain("Mow the lawn and take it away");
    expect(html).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("割草并运走");
    // 原文在展开区（summary 之后）。
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("割草并运走"),
    );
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

  // originalClassName（#3581）：调用方要视觉上分开展开的原文时整串传入
  //（Tailwind 只认字面量类名），译文与收起态输出不动。
  it("传 originalClassName：展开区里的原文 <p> 用传入的类名，译文 <p> 不受影响", () => {
    const html = renderToStaticMarkup(
      <TranslatedText
        lang="en"
        original={"第一行\n第二行"}
        translated={"Line one\nLine two"}
        originalClassName="mt-1 whitespace-pre-line border-l-2 border-current/30 pl-3 text-muted-foreground"
      />,
    );

    expect(html).toContain(
      '<p class="mt-1 whitespace-pre-line border-l-2 border-current/30 pl-3 text-muted-foreground">第一行\n第二行</p>',
    );
    expect(html).toContain(
      '<p class="whitespace-pre-line">Line one\nLine two</p>',
    );
  });

  it("不传 originalClassName：展开区里的原文 <p> 仍是默认的 mt-1 whitespace-pre-line", () => {
    const html = renderToStaticMarkup(
      <TranslatedText
        lang="en"
        original={"第一行\n第二行"}
        translated={"Line one\nLine two"}
      />,
    );

    expect(html).toContain(
      '<p class="mt-1 whitespace-pre-line">第一行\n第二行</p>',
    );
    expect(html).not.toContain("border-l-2");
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

describe("TranslatedTitleOriginal", () => {
  it("标题有译文：渲染「Show original」展开区，内容是原标题，不带机翻标记", () => {
    const html = renderToStaticMarkup(
      <TranslatedTitleOriginal
        lang="en"
        translatedTitle="Garden tidy-up"
        original="花园整理"
      />,
    );

    expect(html).toContain("<details");
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    // 原标题在展开区（summary 之后）。
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );
    // 机翻标记在 heading 里（MachineTranslatedMark），展开区不重复挂。
    expect(html).not.toContain("Machine translated");
  });

  it("标题没有译文或译文是空串：不渲染任何东西", () => {
    expect(
      renderToStaticMarkup(
        <TranslatedTitleOriginal lang="en" original="花园整理" />,
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        <TranslatedTitleOriginal lang="en" translatedTitle="" original="花园整理" />,
      ),
    ).toBe("");
  });
});

describe("「查看原文」触控尺寸（#52）", () => {
  it("TranslatedText 与 TranslatedTitleOriginal 的 summary 都带 min-h-11（≥ 44px）", () => {
    for (const html of [
      renderToStaticMarkup(
        <TranslatedText lang="en" original="你好" translated="Hello" />,
      ),
      renderToStaticMarkup(
        <TranslatedTitleOriginal
          lang="en"
          translatedTitle="Garden tidy"
          original="花园整理"
        />,
      ),
    ]) {
      const summary = /<summary class="([^"]*)"/.exec(html);
      expect(summary).not.toBeNull();
      expect(summary?.[1].split(" ")).toContain("min-h-11");
    }
  });
});

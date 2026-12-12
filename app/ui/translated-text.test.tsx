// TranslatedText 渲染规则（#806，#28 拆）：有译文时显示译文、标「机器翻译」，
// 原文收进 <details>（summary「查看原文」，用户内容始终可以查看原文）；
// 没有译文（同语言 / 没配翻译服务 / 翻译失败）只显示原文，不出现标记和
// details。标记与 summary 的文案走字典，en / zh-CN 两套都要有。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TranslatedText } from "./translated-text";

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

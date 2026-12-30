// VariationNoteText 渲染规则（#809 拆 3/3）：有英文版本（noteEn）时主文字
// 显示英文版本、标「以英文版本为准」，原文与按阅读者语言的译文收进外层
// 「Original」展开区；没有英文版本照旧走 TranslatedText。本文件锁外层
// summary 的触控尺寸（#3563，接 #52 / #3561 的 44px 约定）：仓库没装
// testing-library，按元素解析 SSR HTML 断言，不在整段 HTML 里搜字。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { VariationNoteText } from "./variation-note-text";

/** SSR HTML 里的所有 <summary>（class 拆成 token、标签内文字）——summary
 *  不会嵌套，正则安全。 */
function summaries(html: string) {
  return [...html.matchAll(/<summary\b([^>]*)>([\s\S]*?)<\/summary>/g)].map(
    (m) => ({
      classTokens: /class="([^"]*)"/.exec(m[1]!)?.[1]!.split(/\s+/) ?? [],
      text: m[2]!,
    }),
  );
}

describe("VariationNoteText：英文版本的外层「Original」展开区（#3563）", () => {
  const html = renderToStaticMarkup(
    <VariationNoteText
      lang="en"
      original="全部完成"
      noteEn="All done"
      translated="All finished"
    />,
  );

  it("外层「Original」summary 带 min-h-11 与 py-3（≥ 44px 触控）", () => {
    const outer = summaries(html).filter((s) => s.text === "Original");
    expect(outer).toHaveLength(1);
    expect(outer[0]!.classTokens).toContain("min-h-11");
    expect(outer[0]!.classTokens).toContain("py-3");
    // 触控加高不加 list-none，展开三角保持原样。
    expect(outer[0]!.classTokens).not.toContain("list-none");
  });

  it("外层 details 展开：译文、机翻标记与原文都在里面，内层 TranslatedText 的 summary 也保持 44px", () => {
    // 外层 <details> 包住内层，第一个 </summary> 是外层的、最后一个
    // </details> 是外层的收尾——两者之间就是展开区内容。
    const inside = html.slice(
      html.indexOf("</summary>") + "</summary>".length,
      html.lastIndexOf("</details>"),
    );
    expect(inside).toContain("All finished");
    expect(inside).toContain("Machine translated");
    expect(inside).toContain("全部完成");
    // 内层 TranslatedText 自己的「Show original」在 #52 已是 44px，别被
    // 外层改动影响。
    const nested = summaries(html).filter((s) => s.text === "Show original");
    expect(nested).toHaveLength(1);
    expect(nested[0]!.classTokens).toContain("min-h-11");
    expect(nested[0]!.classTokens).toContain("py-3");
  });
});

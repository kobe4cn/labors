// AddressSuggestionList 渲染测试（#1157，#1098 拆 3/4）：候选项只有一层
// option 语义——li 里不再嵌套 button、不带 tabIndex，读屏只读到 option，
// Tab 也不停在候选上；方向键高亮（#1071 部分 3）仍要看得见。node 环境用
// renderToStaticMarkup 断言 HTML（#52 决定，不引入 jsdom），写法同
// app/ui/button.test.tsx。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { AddressSuggestion } from "../core/ports/address-lookup";
import { AddressSuggestionList } from "./address-suggestion-list";

const SUGGESTIONS: readonly AddressSuggestion[] = [
  { id: "nzr-0001", label: "1 Main St, Ponsonby, Auckland 1011" },
  { id: "nzr-0002", label: "1/2 Main St, Ponsonby, Auckland 1011" },
  { id: "nzr-0003", label: "12 Main St, Ponsonby, Auckland 1011" },
];

function renderList(activeIndex: number): string {
  return renderToStaticMarkup(
    <AddressSuggestionList
      listId="suggestions"
      suggestions={SUGGESTIONS}
      activeIndex={activeIndex}
      open
      onSelect={() => {}}
      label="Address suggestions"
    />,
  );
}

/** li 的 class 按 token 拆开，区分 bg-muted 与 hover:bg-muted。 */
function liTags(html: string): string[] {
  return html.match(/<li[^>]*>/g) ?? [];
}

function classTokens(li: string): readonly string[] {
  return (li.match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);
}

describe("AddressSuggestionList（#1157：单层 option 语义）", () => {
  it("候选项不嵌套 button：无 <button、无 role=button、li 不带 tabindex，每项是 role=option", () => {
    const html = renderList(-1);

    expect(html).not.toContain("<button");
    expect(html).not.toContain('role="button"');
    // li 带 tabIndex 的话 Tab 会停在候选上（#1157 要去掉的行为）。
    expect(html).not.toContain("tabindex");
    // 每个候选一层 option：数量与候选一致。
    const options = html.match(/role="option"/g) ?? [];
    expect(options).toHaveLength(SUGGESTIONS.length);
  });

  it("外层是 role=listbox，带传入的 id 和 aria-label，option 的 id 保持 aria-activedescendant 依赖的格式", () => {
    const html = renderList(-1);

    const listbox = html.match(/<ul[^>]*role="listbox"[^>]*>/)?.[0] ?? "";
    expect(listbox).not.toBe("");
    expect(listbox).toContain('id="suggestions"');
    expect(listbox).toContain('aria-label="Address suggestions"');

    const ids = liTags(html).map((li) => li.match(/id="([^"]*)"/)?.[1]);
    expect(ids).toEqual([
      "suggestions-option-0",
      "suggestions-option-1",
      "suggestions-option-2",
    ]);
  });

  it("open=false 时列表带 hidden，open=true 时不带", () => {
    const listboxClass = (html: string): readonly string[] =>
      (html.match(/<ul[^>]*role="listbox"[^>]*>/)?.[0].match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);

    const closed = renderToStaticMarkup(
      <AddressSuggestionList
        listId="suggestions"
        suggestions={SUGGESTIONS}
        activeIndex={-1}
        open={false}
        onSelect={() => {}}
        label="Address suggestions"
      />,
    );
    // 按 token 比：ul 的 class 里另有 overflow-hidden，整串查 "hidden"
    // 会误命中。
    expect(listboxClass(closed)).toContain("hidden");

    expect(listboxClass(renderList(-1))).not.toContain("hidden");
  });

  it("activeIndex=1：只有第 2 项带独立的 bg-muted（区别于 hover:bg-muted）和 aria-selected=true", () => {
    const html = renderList(1);

    const tokens = liTags(html).map(classTokens);
    expect(tokens.map((t) => t.includes("bg-muted"))).toEqual([
      false,
      true,
      false,
    ]);
    // 非 highlight 项的悬停底色仍在（#1071 验收补）。
    expect(tokens.every((t) => t.includes("hover:bg-muted"))).toBe(true);

    const selected = liTags(html).map(
      (li) => li.match(/aria-selected="([^"]*)"/)?.[1],
    );
    expect(selected).toEqual(["false", "true", "false"]);
  });

  it("activeIndex=-1：没有任何项带独立的 bg-muted，也没有 aria-selected=true", () => {
    const html = renderList(-1);

    for (const li of liTags(html)) {
      // 只带 hover:bg-muted，不混进独立的 bg-muted token。
      expect(classTokens(li)).not.toContain("bg-muted");
      expect(li).toContain('aria-selected="false"');
    }
  });
});

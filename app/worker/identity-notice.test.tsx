// WorkerIdentityNotice 的渲染测试（#2520）：四种未通过状态各显示对应
// 原因文案（按 <p> 元素断言）和指向 /worker/identity 的链接，en 与
// zh-CN 各一遍；verified 时整段输出为空。锚点 id="identity" 恰好一处。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { WorkerIdentityNotice } from "./identity-notice";

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

const CASES = [
  { status: "none", key: "identity.banner.none" },
  { status: "pending", key: "identity.banner.pending" },
  { status: "rejected", key: "identity.banner.rejected" },
  { status: "expired", key: "identity.banner.expired" },
] as const;

/** 文案按 React 的文本转义输出（en 的 pending 含撇号）。 */
function escaped(text: string) {
  return renderToStaticMarkup(<>{text}</>);
}

function render(node: React.ReactNode) {
  return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
}

describe("WorkerIdentityNotice", () => {
  for (const lang of LANGS) {
    for (const { status, key } of CASES) {
      it(`${lang}：${status} 显示「${t(lang, key)}」与去核验页的链接`, () => {
        const html = render(<WorkerIdentityNotice lang={lang} status={status} />);

        expect(html.match(/id="identity"/g)).toHaveLength(1);
        expect(html).toContain(
          `<p>${escaped(t(lang, key))} <a class="text-primary underline whitespace-nowrap" href="/worker/identity" data-discover="true">${escaped(t(lang, "identity.banner.link"))}</a></p>`,
        );
        // 其他状态的原因文案不出现（目标串本身在各自用例里存在过）。
        for (const other of CASES) {
          if (other.key !== key) {
            expect(html).not.toContain(escaped(t(lang, other.key)));
          }
        }
      });
    }
  }

  // #2645：链接文字（zh「去核验」）在窄屏（iPhone 15，393px）不折行。
  it("zh-CN 链接带 whitespace-nowrap，「去核验」不折行（#2645）", () => {
    const html = render(<WorkerIdentityNotice lang="zh-CN" status="none" />);

    expect(
      html.match(/<a class="[^"]*\bwhitespace-nowrap\b[^"]*"[^>]*>去核验<\/a>/g),
    ).toHaveLength(1);
  });

  it("verified 时输出为空（不渲染锚点）", () => {
    expect(render(<WorkerIdentityNotice lang="en" status="verified" />)).toBe("");
  });
});

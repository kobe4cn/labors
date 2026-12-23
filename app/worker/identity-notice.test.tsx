// WorkerIdentityNotice 的渲染测试（#2520，链接按状态选键 #2681）：四种
// 未通过状态各显示对应原因文案（按元素断言）和指向 /worker/identity 的
// 链接，en 与 zh-CN 各一遍；pending 用「查看进度 / View status」，其余
// 仍是「去核验 / Verify now」。verified 时整段输出为空。锚点 id="identity"
// 恰好一处。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { WorkerIdentityNotice } from "./identity-notice";
import { linkHrefsByName } from "../test/markup";

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

const CASES = [
  { status: "none", key: "identity.banner.none", linkKey: "identity.banner.link" },
  {
    status: "pending",
    key: "identity.banner.pending",
    linkKey: "identity.banner.linkPending",
  },
  { status: "rejected", key: "identity.banner.rejected", linkKey: "identity.banner.link" },
  { status: "expired", key: "identity.banner.expired", linkKey: "identity.banner.link" },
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
    for (const { status, key, linkKey } of CASES) {
      it(`${lang}：${status} 显示「${t(lang, key)}」与链接「${t(lang, linkKey)}」指向核验页`, () => {
        const html = render(<WorkerIdentityNotice lang={lang} status={status} />);

        expect(html.match(/id="identity"/g)).toHaveLength(1);
        // 原因文案（按元素断言前的存在性：链接断言空过前先确认主体渲染了）。
        expect(html).toContain(escaped(t(lang, key)));
        // 期望文案的链接恰好一处、指向核验页。
        expect(linkHrefsByName(html, t(lang, linkKey))).toEqual([
          "/worker/identity",
        ]);
        // 另一条链接文案不出现：pending 不再「去核验」（旧文案误导），
        // 其余状态不出现「View status / 查看进度」。
        const otherLinkKey =
          linkKey === "identity.banner.link"
            ? "identity.banner.linkPending"
            : "identity.banner.link";
        expect(linkHrefsByName(html, t(lang, otherLinkKey))).toEqual([]);
        // 其他状态的原因文案不出现（目标串本身在各自用例里存在过）。
        for (const other of CASES) {
          if (other.key !== key) {
            expect(html).not.toContain(escaped(t(lang, other.key)));
          }
        }
      });
    }
  }

  // #2645：链接文字在窄屏（iPhone 15，393px）不折行；#2681 起 pending 的
  // 「查看进度」同样要 nowrap。
  for (const { status, linkKey } of CASES) {
    it(`zh-CN 链接带 whitespace-nowrap，「${t("zh-CN", linkKey)}」（${status}）不折行（#2645）`, () => {
      const html = render(<WorkerIdentityNotice lang="zh-CN" status={status} />);
      const name = t("zh-CN", linkKey);

      expect(
        html.match(
          new RegExp(`<a class="[^"]*\\bwhitespace-nowrap\\b[^"]*"[^>]*>${name}</a>`, "g"),
        ),
      ).toHaveLength(1);
    });
  }

  it("verified 时输出为空（不渲染锚点）", () => {
    expect(render(<WorkerIdentityNotice lang="en" status="verified" />)).toBe("");
  });
});

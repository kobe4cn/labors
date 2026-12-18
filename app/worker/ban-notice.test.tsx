// WorkerBanNotice 的渲染测试（#2009）：标题、到期日 / 「直到平台解除」、
// 理由原文与说明按元素齐全，en 与 zh-CN 各一遍；理由是 Operator 写的
// 原文，必须按文本转义渲染（含 <script> 时不产生可执行标签）；ban 为
// null 时整段输出为空。锚点 id="ban" 整页只能有一个，由组件自己保证。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { fillTemplate } from "../i18n/template";
import { WorkerBanNotice, type WorkerBanView } from "./ban-notice";

const EXPIRES_AT = "2027-01-17T08:00:00.000Z";

const WITH_EXPIRY: WorkerBanView = {
  reason: "Repeated no-shows",
  expiresAt: EXPIRES_AT,
};

const WITHOUT_EXPIRY: WorkerBanView = {
  reason: "Repeated no-shows",
  expiresAt: null,
};

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

describe("WorkerBanNotice", () => {
  for (const lang of LANGS) {
    it(`${lang}：有到期日时标题、到期日、理由原文与说明齐全（按元素断言）`, () => {
      const html = renderToStaticMarkup(
        <WorkerBanNotice lang={lang} ban={WITH_EXPIRY} />,
      );

      // 锚点恰好一处。
      expect(html.match(/id="ban"/g)).toHaveLength(1);
      // 标题是 Alert 的标题段；到期 / 理由 / 说明各占一个 <p>（不只整页
      // 搜字，碰巧出现同样词汇的别处漏渲染要能变红）。
      expect(html).toContain(
        `<p class="font-semibold">${t(lang, "worker.ban.title")}</p>`,
      );
      const until = fillTemplate(t(lang, "worker.ban.until"), {
        date: formatDateTime(new Date(EXPIRES_AT), lang),
      });
      expect(html).toContain(`<p>${until}</p>`);
      expect(html).toContain(
        `<p>${fillTemplate(t(lang, "worker.ban.reason"), {
          reason: WITH_EXPIRY.reason,
        })}</p>`,
      );
      expect(html).toContain(`<p>${t(lang, "worker.ban.body")}</p>`);
    });

    it(`${lang}：不设到期时显示「${t(lang, "worker.ban.untilLifted")}」，不出现到期行`, () => {
      const html = renderToStaticMarkup(
        <WorkerBanNotice lang={lang} ban={WITHOUT_EXPIRY} />,
      );

      expect(html.match(/id="ban"/g)).toHaveLength(1);
      expect(html).toContain(
        `<p>${t(lang, "worker.ban.untilLifted")}</p>`,
      );
      // 否定断言的目标先在上一条用例里以 <p> 整行存在过：这里断的是
      // 「到期行」这个具体串不在（en 的 untilLifted 以「Until 」开头，
      // 不能拿前缀当否定目标）。
      const until = fillTemplate(t(lang, "worker.ban.until"), {
        date: formatDateTime(new Date(EXPIRES_AT), lang),
      });
      expect(html).not.toContain(until);
    });
  }

  it("理由含 <script> 时按转义文本渲染，不产生可执行标签", () => {
    const html = renderToStaticMarkup(
      <WorkerBanNotice
        lang="en"
        ban={{ reason: "<script>alert(1)</script>", expiresAt: null }}
      />,
    );

    // 原文可见（转义后）且整段输出里没有真的 script 标签。
    expect(html).toContain("Reason: &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("ban 为 null 时输出为空（不渲染锚点）", () => {
    const html = renderToStaticMarkup(<WorkerBanNotice lang="en" ban={null} />);

    expect(html).toBe("");
  });
});

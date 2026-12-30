// WorkerBanNotice 的渲染测试（#2009，#3533）：标题、到期日 / 「直到平台
// 解除」、理由标签与理由正文、说明按元素齐全，en 与 zh-CN 各一遍；理由
// 是 Operator 写的原文，经 TranslatedText 按文本转义渲染（含 <script>
// 时不产生可执行标签）；有译文时显示译文、「机器翻译」标记与「查看原文」
// 展开区，没有译文时只显示原文；ban 为 null 时整段输出为空。锚点
// id="ban" 整页只能有一个，由组件自己保证。到期行按 Operator 定的
// 「最后一天」显示并写「含当天」，不带时刻（#2846）：存储是这一天的次日
// NZ 00:00，NZDT / NZST 各测一天。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { formatDayKey } from "../i18n/datetime";
import { WorkerBanNotice, type WorkerBanView } from "./ban-notice";

const WITHOUT_EXPIRY: WorkerBanView = {
  reason: "Repeated no-shows",
  expiresAt: null,
};

const LANGS = ["en", "zh-CN"] as const satisfies readonly Lang[];

// 到期存的是「最后一天的次日 NZ 00:00」（X13 口径），夏令时换算由 Intl
// 做：NZDT（+13）一天、NZST（+12）一天，各对应 Operator 定的那一天。
const UNTIL_INSTANTS = [
  { dayKey: "2026-12-27", expiresAt: "2026-12-27T11:00:00.000Z" }, // 28 Dec 00:00 NZDT
  { dayKey: "2027-07-15", expiresAt: "2027-07-15T12:00:00.000Z" }, // 16 Jul 00:00 NZST
  // 夏令时切换当天作为最后一天：结束日（25 小时）与开始日（23 小时）。
  { dayKey: "2027-04-04", expiresAt: "2027-04-04T12:00:00.000Z" }, // 5 Apr 00:00 NZST
  { dayKey: "2027-09-26", expiresAt: "2027-09-26T11:00:00.000Z" }, // 27 Sep 00:00 NZDT
] as const;

// 文案按票面写死（含「inclusive」/「含当天」），日期用共用 formatDayKey
// 从 dayKey 生成：测试锁「显示哪一天、带不带时刻」，字典锁「怎么写」。
const UNTIL_TEXT: Record<Lang, (day: string) => string> = {
  en: (day) => `Until ${day} (inclusive)`,
  "zh-CN": (day) => `到 ${day}（含当天）`,
};

/** 渲染结果里包含指定日期文本的那个 <p>（到期行）；找不到返回空串。 */
function untilLineOf(html: string, date: string): string {
  const at = html.indexOf(date);
  if (at === -1) {
    return "";
  }
  return html.slice(html.lastIndexOf("<p>", at), html.indexOf("</p>", at) + 4);
}

describe("WorkerBanNotice", () => {
  for (const lang of LANGS) {
    for (const { dayKey, expiresAt } of UNTIL_INSTANTS) {
      it(`${lang}：到期存次日 NZ 00:00 时显示 Operator 定的那一天并写「含当天」，不带时刻（${dayKey}）`, () => {
        const html = renderToStaticMarkup(
          <WorkerBanNotice
            lang={lang}
            ban={{ reason: WITHOUT_EXPIRY.reason, expiresAt }}
          />,
        );

        // 横幅存在且唯一，下面的整行断言与否定断言才有意义（#1101）。
        expect(html.match(/id="ban"/g)).toHaveLength(1);
        // 到期行整行相等：日期是存储时刻的前一个本地日，且行尾紧跟
        // </p>——日期后面不可能再拼时刻。
        const day = formatDayKey(dayKey, lang);
        const untilLine = untilLineOf(html, day);
        expect(untilLine).toBe(`<p>${UNTIL_TEXT[lang](day)}</p>`);
        // 同一行里没有 12 小时制标记与时刻冒号（冒号打在这行而不打整页：
        // 理由行的「Reason: 」本来就带冒号）。
        expect(untilLine).not.toMatch(/am|pm|:/);
      });
    }

    it(`${lang}：不设到期时显示「${t(lang, "worker.ban.untilLifted")}」，标题、理由与说明按元素出现，不出现到期行`, () => {
      const html = renderToStaticMarkup(
        <WorkerBanNotice lang={lang} ban={WITHOUT_EXPIRY} />,
      );

      expect(html.match(/id="ban"/g)).toHaveLength(1);
      expect(html).toContain(
        `<p class="font-semibold">${t(lang, "worker.ban.title")}</p>`,
      );
      expect(html).toContain(`<p>${t(lang, "worker.ban.untilLifted")}</p>`);
      // 理由标签单独一段，理由正文经 TranslatedText 渲染（没有译文时
      // 是 whitespace-pre-line 的 <p>）。
      expect(html).toContain(`<p>${t(lang, "worker.ban.reason")}</p>`);
      expect(html).toContain(
        `<p class="whitespace-pre-line">${WITHOUT_EXPIRY.reason}</p>`,
      );
      // 说明句仍是独立一段，与理由正文隔开（#3581 加的间距）。
      expect(html).toContain(`<p class="mt-3">${t(lang, "worker.ban.body")}</p>`);
      // 没有译文就不显示机翻标记与展开区（标记在下面有译文的用例里
      // 出现过，这里的否定断言才不是空过）。
      expect(html).not.toContain(t(lang, "common.translation.machineTranslated"));
      expect(html).not.toContain(t(lang, "common.translation.showOriginal"));
      // 否定断言的目标先在上面的用例里以 <p> 整行存在过：这里断的是
      // 「到期行」这个具体串不在（en 的 untilLifted 以「Until 」开头，
      // 不能拿前缀当否定目标）。
      const day = formatDayKey(UNTIL_INSTANTS[0].dayKey, lang);
      expect(html).not.toContain(`<p>${UNTIL_TEXT[lang](day)}</p>`);
    });

    it(`${lang}：有译文时显示译文、机翻标记与「${t(lang, "common.translation.showOriginal")}」展开区，原文收在展开区里`, () => {
      const reason = lang === "en" ? "多次接单后无故缺席" : "Repeated no-shows";
      const translated =
        lang === "en" ? "[en] 多次接单后无故缺席" : "[zh-CN] Repeated no-shows";
      const html = renderToStaticMarkup(
        <WorkerBanNotice
          lang={lang}
          ban={{ reason, translatedReason: translated, expiresAt: null }}
        />,
      );

      expect(html.match(/id="ban"/g)).toHaveLength(1);
      expect(html).toContain(translated);
      expect(html).toContain(t(lang, "common.translation.machineTranslated"));
      expect(html).toContain(t(lang, "common.translation.showOriginal"));
      // 原文仍在页面里（details 展开区），标签行独立出现。
      expect(html).toContain(reason);
      expect(html).toContain(`<p>${t(lang, "worker.ban.reason")}</p>`);
    });

    // #3581：展开的原文与说明句视觉上分属两块——原文整段带引用样式
    // （左竖线、缩进、浅一级的字色），说明句另起一段带间距；不然中文
    // 界面里英文原文紧挨着说明句，会被误读成运营写的理由的一部分。
    it(`${lang}：展开的原文在引用块里、说明句「${t(lang, "worker.ban.body")}」另起一段带间距，不在同一个文本容器里`, () => {
      const reason = lang === "en" ? "多次接单后无故缺席" : "Repeated no-shows";
      const translated =
        lang === "en" ? "[en] 多次接单后无故缺席" : "[zh-CN] Repeated no-shows";
      const html = renderToStaticMarkup(
        <WorkerBanNotice
          lang={lang}
          ban={{ reason, translatedReason: translated, expiresAt: null }}
        />,
      );

      // 横幅唯一，下面的整元素断言才有意义（#1101）。
      expect(html.match(/id="ban"/g)).toHaveLength(1);
      // 原文整段匹配：类名少了引用样式、或原文与说明句拼进同一个 <p>，
      // 这里都会变红。
      expect(html).toContain(
        `<p class="mt-1 whitespace-pre-line border-l-2 border-current/30 pl-3 text-muted-foreground">${reason}</p>`,
      );
      expect(html).toContain(`<p class="mt-3">${t(lang, "worker.ban.body")}</p>`);
    });
  }

  it("理由含 <script> 时按转义文本渲染，不产生可执行标签", () => {
    const html = renderToStaticMarkup(
      <WorkerBanNotice
        lang="en"
        ban={{ reason: "<script>alert(1)</script>", expiresAt: null }}
      />,
    );

    // 标签行单独出现，原文可见（转义后），整段输出里没有真的 script 标签。
    expect(html).toContain("<p>Reason:</p>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("ban 为 null 时输出为空（不渲染锚点）", () => {
    const html = renderToStaticMarkup(<WorkerBanNotice lang="en" ban={null} />);

    expect(html).toBe("");
  });
});

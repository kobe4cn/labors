// Money 渲染测试：金额展示统一走 formatNzd（NZD、按语言 locale），数字用
// tabular-nums 等宽数字，保证列对齐且 SSR 与客户端一致。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { formatNzd } from "../i18n/money";
import { Money } from "./money";

describe("Money", () => {
  it("英文输出与 formatNzd 一致，并带 tabular-nums", () => {
    const cents = 12050;
    const html = renderToStaticMarkup(<Money cents={cents} lang="en" />);

    expect(html).toContain(formatNzd(cents, "en"));
    expect(html).toContain("tabular-nums");
  });

  it("简体中文输出与 formatNzd 一致", () => {
    const cents = 85000;
    const html = renderToStaticMarkup(<Money cents={cents} lang="zh-CN" />);

    expect(html).toContain(formatNzd(cents, "zh-CN"));
  });

  it("小数与千分位都原样呈现", () => {
    const cents = 12345678; // 123456.78
    for (const lang of ["en", "zh-CN"] as const) {
      const html = renderToStaticMarkup(<Money cents={cents} lang={lang} />);
      expect(html).toContain(formatNzd(cents, lang));
    }
  });
});

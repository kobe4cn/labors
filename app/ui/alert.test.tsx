// Alert 渲染测试：四种色调的 soft 底 + 同系文字色、图标、role 与文案齐全
// （MASTER.md 第 7 节：warning / destructive 是打断性提示用 role="alert"）。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Alert } from "./alert";

const ROLE_BY_TONE = {
  info: "status",
  success: "status",
  warning: "alert",
  destructive: "alert",
} as const;

const ALL_TONES = Object.keys(ROLE_BY_TONE) as (keyof typeof ROLE_BY_TONE)[];

describe("Alert", () => {
  it("覆盖四种色调", () => {
    expect(ALL_TONES).toHaveLength(4);
  });

  for (const tone of ALL_TONES) {
    it(`${tone}：soft 底 + 同系文字色 + 图标 + role="${ROLE_BY_TONE[tone]}"`, () => {
      const html = renderToStaticMarkup(
        <Alert tone={tone} title={`title-${tone}`}>
          body-{tone}
        </Alert>,
      );

      expect(html).toContain(`bg-${tone}-soft`);
      expect(html).toContain(`text-${tone}`);
      expect(html).toContain("<svg");
      expect(html).toContain(`role="${ROLE_BY_TONE[tone]}"`);
      expect(html).toContain(`title-${tone}`);
      expect(html).toContain(`body-${tone}`);
    });
  }

  it("无 title 时只渲染正文", () => {
    const html = renderToStaticMarkup(
      <Alert tone="info">just the body</Alert>,
    );

    expect(html).toContain("just the body");
    expect(html).not.toContain("font-semibold");
  });
});

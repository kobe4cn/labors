// StatusBadge 渲染测试：颜色（*-soft 底 + 同系文字色）、图标、文字三者齐全
// （MASTER.md 第 8 节，状态不只靠颜色区分）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusBadge, type BadgeStatus } from "./status-badge";

// MASTER.md 第 8 节的状态 → 色调映射，缺一个状态或色调不对都会红。
const TONE_BY_STATUS: Record<BadgeStatus, string> = {
  open: "info",
  grabbed: "info",
  checkedIn: "info",
  evidenceSubmitted: "warning",
  accepted: "success",
  paidOut: "success",
  cancelled: "destructive",
  expired: "destructive",
  rejected: "destructive",
  disputed: "destructive",
  withdrawn: "neutral",
  pendingPayment: "warning",
  paymentFailed: "destructive",
  fundsLocked: "neutral",
  fundsPayable: "info",
  fundsInTransfer: "warning",
  disputeResolved: "neutral",
  // Bad-faith Flag（#2174）：标记中是 destructive（同 disputed 的风险
  // 信号），未标记是 neutral（正常态，不是过错）。
  badFaithFlagged: "destructive",
  badFaithClear: "neutral",
  // 身份核验重新提交（#2664）：warning，提醒对照上次驳回理由。
  identityResubmitted: "warning",
};

// 每种色调的底色与文字类；neutral 用 muted 灰（withdrawn）。
const TONE_CLASSES: Record<string, [string, string]> = {
  info: ["bg-info-soft", "text-info"],
  warning: ["bg-warning-soft", "text-warning"],
  success: ["bg-success-soft", "text-success"],
  destructive: ["bg-destructive-soft", "text-destructive"],
  neutral: ["bg-muted", "text-muted-foreground"],
};

const ALL_STATUSES = Object.keys(TONE_BY_STATUS) as BadgeStatus[];

describe("StatusBadge", () => {
  it("覆盖全部 20 个状态", () => {
    expect(ALL_STATUSES).toHaveLength(20);
  });

  for (const status of ALL_STATUSES) {
    const tone = TONE_BY_STATUS[status];

    it(`${status} 用 ${tone} 色调、含图标和文字`, () => {
      const html = renderToStaticMarkup(
        <StatusBadge status={status} label={`label-${status}`} />,
      );

      const [bg, text] = TONE_CLASSES[tone];
      expect(html).toContain(bg);
      expect(html).toContain(text);
      expect(html).toContain("<svg");
      expect(html).toContain(`label-${status}`);
    });
  }

  it("形状是圆角胶囊、半粗字号", () => {
    const html = renderToStaticMarkup(
      <StatusBadge status="open" label="Open" />,
    );

    expect(html).toContain("rounded-full");
    expect(html).toContain("font-semibold");
    expect(html).toContain("inline-flex");
    // 表格列被挤窄时文字不折行（#940 验收：zh-CN「可抢」被拆成两行）
    expect(html).toContain("whitespace-nowrap");
  });

  it("图标尺寸 14px 且对屏幕阅读器隐藏", () => {
    const html = renderToStaticMarkup(
      <StatusBadge status="open" label="Open" />,
    );

    expect(html).toContain('width="14"');
    expect(html).toContain('height="14"');
    expect(html).toContain('aria-hidden="true"');
  });
});

// 自拍头像可见窗口（#2515，父票 #2510 拍板）：selfieWindowOpen 每条
// 规则一个用例。去掉任一条判断（withdrawn 拒绝、abandonedAt 拒绝、
// disputed 未结案放行、disputed 结案后 7 天窗口、acceptedAt 的
// 7×24h 窗口、恰好等于终点算可见）都会让对应用例变红。
import { describe, expect, it } from "vitest";

import type { Assignment } from "./ports";
import { SELFIE_WINDOW_MS, selfieWindowOpen } from "./selfie-access";

const NOW = new Date("2026-12-19T08:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

/** 最小形状的 Assignment：其余字段 selfieWindowOpen 不读。 */
function assignment(
  status: Assignment["status"],
  extra: Partial<Pick<Assignment, "acceptedAt" | "abandonedAt">> = {},
): Pick<Assignment, "status" | "acceptedAt" | "abandonedAt"> {
  return { status, ...extra };
}

describe("selfieWindowOpen", () => {
  it("7×24h 是导出常量 7 天", () => {
    expect(SELFIE_WINDOW_MS).toBe(7 * DAY_MS);
  });

  it.each([
    ["grabbed" as const],
    ["checkedIn" as const],
    ["evidenceSubmitted" as const],
    ["rejected" as const],
  ])("未验收（%s）：Grab 后一直可见", (status) => {
    expect(selfieWindowOpen(assignment(status), undefined, NOW)).toBe(true);
  });

  it("accepted 后 7×24h 之内（−1ms）：可见", () => {
    const acceptedAt = new Date(NOW.getTime() - (SELFIE_WINDOW_MS - 1));
    expect(
      selfieWindowOpen(
        assignment("accepted", { acceptedAt }),
        undefined,
        NOW,
      ),
    ).toBe(true);
  });

  it("accepted 后恰好 7×24h：可见（终点那一刻算可见）", () => {
    const acceptedAt = new Date(NOW.getTime() - SELFIE_WINDOW_MS);
    expect(
      selfieWindowOpen(
        assignment("accepted", { acceptedAt }),
        undefined,
        NOW,
      ),
    ).toBe(true);
  });

  it("accepted 后 7×24h + 1ms：不可见", () => {
    const acceptedAt = new Date(NOW.getTime() - (SELFIE_WINDOW_MS + 1));
    expect(
      selfieWindowOpen(
        assignment("accepted", { acceptedAt }),
        undefined,
        NOW,
      ),
    ).toBe(false);
  });

  it("withdrawn（免责退出，abandonedAt 无值）：不可见", () => {
    expect(
      selfieWindowOpen(assignment("withdrawn"), undefined, NOW),
    ).toBe(false);
  });

  it("abandonedAt 有值（Abandonment）：即使状态还是 grabbed 也不可见", () => {
    const a = assignment("grabbed", { abandonedAt: NOW });
    expect(selfieWindowOpen(a, undefined, NOW)).toBe(false);
  });

  it("disputed 未结案：可见（没有 acceptedAt，窗口等结案）", () => {
    expect(
      selfieWindowOpen(assignment("disputed"), undefined, NOW),
    ).toBe(true);
  });

  it("disputed 结案后 7×24h 之内（−1ms）：可见", () => {
    const resolvedAt = new Date(NOW.getTime() - (SELFIE_WINDOW_MS - 1));
    expect(
      selfieWindowOpen(assignment("disputed"), resolvedAt, NOW),
    ).toBe(true);
  });

  it("disputed 结案后恰好 7×24h：可见（终点那一刻算可见）", () => {
    const resolvedAt = new Date(NOW.getTime() - SELFIE_WINDOW_MS);
    expect(
      selfieWindowOpen(assignment("disputed"), resolvedAt, NOW),
    ).toBe(true);
  });

  it("disputed 结案后 7×24h + 1ms：不可见", () => {
    const resolvedAt = new Date(NOW.getTime() - (SELFIE_WINDOW_MS + 1));
    expect(
      selfieWindowOpen(assignment("disputed"), resolvedAt, NOW),
    ).toBe(false);
  });

  it("disputed 已结案但 abandonedAt 有值：不可见（Abandonment 先判）", () => {
    const resolvedAt = new Date(NOW.getTime() - DAY_MS);
    const a = assignment("withdrawn", { abandonedAt: NOW });
    expect(selfieWindowOpen(a, resolvedAt, NOW)).toBe(false);
  });
});

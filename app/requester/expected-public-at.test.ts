// expectedPublicAt 的纯函数单测（#396 验收标准 1）：开放阶段（Favorite
// 专属期、Priority Window，#15）实现前，预计公开时间就是发布时刻本身。
import { describe, expect, it } from "vitest";

import { expectedPublicAt } from "./expected-public-at";

describe("expectedPublicAt", () => {
  it("返回值与入参 getTime() 相等（「发布后立即公开」）", () => {
    const publishedAt = new Date("2026-12-11T09:00:00.000Z");

    expect(expectedPublicAt(publishedAt).getTime()).toBe(
      publishedAt.getTime(),
    );
  });

  it("毫秒精度不丢失：不同入参得到不同时刻", () => {
    const a = new Date(1765432109876);
    const b = new Date(1765432109877);

    expect(expectedPublicAt(a).getTime()).not.toBe(expectedPublicAt(b).getTime());
  });
});

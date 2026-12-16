// expectedPublicAt 的纯函数单测（#396 → #736）：发布页的预计公开时间是
// 开放阶段（Favorite 专属期 + Priority Window）结束时刻的上限估计——发布
// 页不知道 Requester 有没有 Favorite / Priority 候选，按两段都有候选算。
// #1612 起确认步骤传实际候选（candidates 第四参）：没有候选的那一段
// 不计入，两段都没有时等于发布时刻。
import { describe, expect, it } from "vitest";

import { expectedPublicAt } from "./expected-public-at";
import { DEFAULT_OPEN_PHASE_CONFIG } from "../core/ports/open-phase";

const MINUTE = 60_000;
const PUBLISHED = new Date("2027-01-10T08:00:00.000Z");

describe("expectedPublicAt", () => {
  it("间隔充裕：等于发布时刻加两段配置时长（30 + 10 = 40 分钟）", () => {
    const start = new Date("2027-01-10T12:00:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG).getTime(),
    ).toBe(PUBLISHED.getTime() + 40 * MINUTE);
  });

  // #1612：确认步骤按实际候选显示。三种候选组合各一条。
  it("两段都没有候选：等于发布时刻（发布后立即公开）", () => {
    const start = new Date("2027-01-10T12:00:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG, {
        favorite: false,
        priority: false,
      }).getTime(),
    ).toBe(PUBLISHED.getTime());
  });

  it("只有 Favorite 候选：只加 Favorite 段（30 分钟），Priority 段跳过", () => {
    const start = new Date("2027-01-10T12:00:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG, {
        favorite: true,
        priority: false,
      }).getTime(),
    ).toBe(PUBLISHED.getTime() + 30 * MINUTE);
  });

  it("只有 Priority 候选：只加 Priority 段（10 分钟），Favorite 段跳过", () => {
    const start = new Date("2027-01-10T12:00:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG, {
        favorite: false,
        priority: true,
      }).getTime(),
    ).toBe(PUBLISHED.getTime() + 10 * MINUTE);
  });

  it("距 Time Window 开始不足 1 小时：等于发布时刻（发布后立即公开）", () => {
    const start = new Date("2027-01-10T08:30:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG).getTime(),
    ).toBe(PUBLISHED.getTime());
  });

  it("间隔只够压缩：按上限估计缩到 A = T − 1h（4 分钟）", () => {
    // T = 1 小时 4 分钟：30 / 10 同比例缩成 3 / 1，公开时刻 = +4 分钟。
    const start = new Date("2027-01-10T09:04:00.000Z");

    expect(
      expectedPublicAt(PUBLISHED, start, DEFAULT_OPEN_PHASE_CONFIG).getTime(),
    ).toBe(PUBLISHED.getTime() + 4 * MINUTE);
  });

  it("不修改入参 Date 对象（渲染层复用同一发布时刻）", () => {
    const publishedAt = new Date(1765432109876);
    const start = new Date(publishedAt.getTime() + 6 * 60 * MINUTE);
    const before = publishedAt.getTime();

    expectedPublicAt(publishedAt, start, DEFAULT_OPEN_PHASE_CONFIG);

    expect(publishedAt.getTime()).toBe(before);
    expect(start.getTime()).toBe(before + 6 * 60 * MINUTE);
  });
});

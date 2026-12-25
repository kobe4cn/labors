// /operator/jobs/:jobId 事件记录的定位距离档文字（#2847，#2817 全站距离
// 口径一致）：精确距离走共用 formatExactDistance——<1000 m 显示整数米、
// ≥1000 m 显示一位小数公里；mismatch 只决定文案组，阈值判定不在这里。
import { describe, expect, it } from "vitest";

import { locationDetailText } from "./operator.jobs.$jobId";

describe("locationDetailText：精确距离与 formatExactDistance 同口径（#2847）", () => {
  it("en：mismatch 不足 1000 m 显示整数米（600 m 不再写成 0.6 km）", () => {
    expect(
      locationDetailText("en", { kind: "exact", meters: 600, mismatch: true }),
    ).toBe("Off by 600 m, out of range");
  });

  it("en：mismatch 满 1000 m 显示一位小数公里", () => {
    expect(
      locationDetailText("en", { kind: "exact", meters: 3503, mismatch: true }),
    ).toBe("Off by 3.5 km, out of range");
    expect(
      locationDetailText("en", { kind: "exact", meters: 1000, mismatch: true }),
    ).toBe("Off by 1.0 km, out of range");
  });

  it("en：未偏离时显示整数米（999 m 仍是米）", () => {
    expect(
      locationDetailText("en", { kind: "exact", meters: 120, mismatch: false }),
    ).toBe("About 120 m from the address");
    expect(
      locationDetailText("en", { kind: "exact", meters: 999, mismatch: true }),
    ).toBe("Off by 999 m, out of range");
  });

  it("zh-CN：<1000 m 用米、≥1000 m 用公里", () => {
    expect(
      locationDetailText("zh-CN", { kind: "exact", meters: 600, mismatch: true }),
    ).toBe("偏离 600 米，超出范围");
    expect(
      locationDetailText("zh-CN", { kind: "exact", meters: 1234, mismatch: true }),
    ).toBe("偏离 1.2 公里，超出范围");
    expect(
      locationDetailText("zh-CN", { kind: "exact", meters: 120, mismatch: false }),
    ).toBe("距地址约 120 米");
  });
});

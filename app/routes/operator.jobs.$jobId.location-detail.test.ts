// /operator/jobs/:jobId 事件记录的定位距离档文字（#2847，#2817 全站距离
// 口径一致）：精确距离走共用 formatExactDistance——<1000 m 显示整数米、
// ≥1000 m 显示一位小数公里；mismatch 只决定文案组，阈值判定不在这里。
// 已按保留期清理的口径（#3325 第 7 项，3/4）：有距离档显示 2/4 的组合
// 文案，unavailable 显示纯「已按保留期清理」，都不是「未提供定位」。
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

// #3325 第 7 项（3/4）：定位已按保留期清理的距离档口径。完整比对固定
// 文案——与「未提供定位」（noLocation）共用一处 switch，漏分支或串 key
// 都会红；三种档位各验一次，档位 key 与 DistanceBand 一一对应。
describe("locationDetailText：定位已按保留期清理（#3337）", () => {
  it("purgedBand：三个距离档各显示自己的组合文案（zh-CN、en）", () => {
    expect(
      locationDetailText("zh-CN", { kind: "purgedBand", band: "within500m" }),
    ).toBe("500 米内（定位已按保留期清理）");
    expect(
      locationDetailText("zh-CN", { kind: "purgedBand", band: "500mTo2km" }),
    ).toBe("500 米–2 公里（定位已按保留期清理）");
    expect(
      locationDetailText("zh-CN", { kind: "purgedBand", band: "beyond2km" }),
    ).toBe("2 公里以上（定位已按保留期清理）");
    expect(
      locationDetailText("en", { kind: "purgedBand", band: "within500m" }),
    ).toBe("Within 500 m (location purged per retention policy)");
    expect(
      locationDetailText("en", { kind: "purgedBand", band: "500mTo2km" }),
    ).toBe("500 m–2 km (location purged per retention policy)");
    expect(
      locationDetailText("en", { kind: "purgedBand", band: "beyond2km" }),
    ).toBe("Over 2 km (location purged per retention policy)");
  });

  it("purged：unavailable 没有档位，只显示「定位已按保留期清理」（zh-CN、en）", () => {
    expect(locationDetailText("zh-CN", { kind: "purged" })).toBe(
      "定位已按保留期清理",
    );
    expect(locationDetailText("en", { kind: "purged" })).toBe(
      "Location purged per retention policy",
    );
    // 不是「未提供定位」：清理过与从未提供是两种口径。
    expect(locationDetailText("zh-CN", { kind: "purged" })).not.toBe(
      locationDetailText("zh-CN", { kind: "noLocation" }),
    );
    expect(locationDetailText("en", { kind: "purged" })).not.toBe(
      locationDetailText("en", { kind: "noLocation" }),
    );
  });
});

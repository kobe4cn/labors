import { describe, expect, it } from "vitest";

import { formatExactDistance } from "./distance-format";

// 模板由调用方传入（函数不取字典），测试里用带占位符的最小模板。
const templates = { meters: "约 {m} m", km: "约 {km} km" };

describe("formatExactDistance", () => {
  it("999 m 用米模板，米数四舍五入取整", () => {
    expect(formatExactDistance(999, templates)).toBe("约 999 m");
  });

  it("1000 m 进入公里档，一位小数", () => {
    expect(formatExactDistance(1000, templates)).toBe("约 1.0 km");
  });

  it("3456 m 显示 3.5 km", () => {
    expect(formatExactDistance(3456, templates)).toBe("约 3.5 km");
  });

  // 锁住 toFixed(1) 口径：Math.round(m/100)/10 会在 1150 给出 1.2。
  it("1150 m 显示 1.1 km（toFixed(1) 而非四舍五入到 0.1 的取整）", () => {
    expect(formatExactDistance(1150, templates)).toBe("约 1.1 km");
  });

  it("米档对非整数米数先取整再填模板", () => {
    expect(formatExactDistance(890.6, templates)).toBe("约 891 m");
  });
});

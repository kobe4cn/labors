import { describe, expect, it } from "vitest";

import { formatExactDistance } from "./distance-format";
import { t } from "./index";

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

describe("formatExactDistance（Worker 弹窗实际字典，中英文）", () => {
  const dict = (lang: "en" | "zh-CN") => ({
    meters: t(lang, "worker.assignment.location.mismatch.body"),
    km: t(lang, "worker.assignment.location.mismatch.bodyKm"),
  });
  it.each([
    [
      999,
      "en",
      "Your location is about 999 m from the Job address. Are you on site?",
    ],
    [
      1000,
      "en",
      "Your location is about 1.0 km from the Job address. Are you on site?",
    ],
    [
      1500,
      "en",
      "Your location is about 1.5 km from the Job address. Are you on site?",
    ],
    [999, "zh-CN", "你的定位离工单地址约 999 米，确认在现场吗？"],
    [1000, "zh-CN", "你的定位离工单地址约 1.0 公里，确认在现场吗？"],
    [1500, "zh-CN", "你的定位离工单地址约 1.5 公里，确认在现场吗？"],
  ] as const)("%i m（%s）", (m, lang, expected) => {
    expect(formatExactDistance(m, dict(lang))).toBe(expected);
  });

  // 送货单完工凭证的偏离弹框（#3324）：对比点写明「送达地址」，两档
  // 模板与原 body / bodyKm 同结构。
  const dropoffDict = (lang: "en" | "zh-CN") => ({
    meters: t(lang, "worker.assignment.location.mismatch.bodyDropoff"),
    km: t(lang, "worker.assignment.location.mismatch.bodyDropoffKm"),
  });
  it.each([
    [
      999,
      "en",
      "Your location is about 999 m from the drop-off address. Are you on site?",
    ],
    [
      1000,
      "en",
      "Your location is about 1.0 km from the drop-off address. Are you on site?",
    ],
    [
      1500,
      "en",
      "Your location is about 1.5 km from the drop-off address. Are you on site?",
    ],
    [999, "zh-CN", "你的定位离送达地址约 999 米，确认在现场吗？"],
    [1000, "zh-CN", "你的定位离送达地址约 1.0 公里，确认在现场吗？"],
    [1500, "zh-CN", "你的定位离送达地址约 1.5 公里，确认在现场吗？"],
  ] as const)("送达地址 %i m（%s）", (m, lang, expected) => {
    expect(formatExactDistance(m, dropoffDict(lang))).toBe(expected);
  });
});

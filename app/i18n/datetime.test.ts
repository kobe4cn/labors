// formatTimeWindow（#142）：时间窗口按新西兰本地时区（Pacific/Auckland）
// 展示；夏令时 NZDT（UTC+13）与标准时 NZST（UTC+12）各一例，跨日一例，
// 同一天只写一次日期。
import { describe, expect, it } from "vitest";

import { formatTimeWindow } from "./datetime";

describe("formatTimeWindow（en）", () => {
  it("夏令时 NZDT（UTC+13）：1 月的窗口按 +13 换算", () => {
    // 2027-01-08T20:00Z → 奥克兰 2027-01-09 09:00（若按 +12 会算成 08:00）。
    const text = formatTimeWindow(
      {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      "en",
    );

    expect(text).toBe("9 Jan 2027, 9:00 am – 11:00 am");
  });

  it("标准时 NZST（UTC+12）：7 月的窗口按 +12 换算", () => {
    // 2027-07-08T21:00Z → 奥克兰 2027-07-09 09:00（若按 +13 会算成 10:00）。
    const text = formatTimeWindow(
      {
        start: new Date("2027-07-08T21:00:00Z"),
        end: new Date("2027-07-08T23:00:00Z"),
      },
      "en",
    );

    expect(text).toBe("9 Jul 2027, 9:00 am – 11:00 am");
  });

  it("跨日窗口：两边的日期都显示", () => {
    const text = formatTimeWindow(
      {
        start: new Date("2027-07-08T08:00:00Z"),
        end: new Date("2027-07-08T13:00:00Z"),
      },
      "en",
    );

    expect(text).toBe("8 Jul 2027, 8:00 pm – 9 Jul 2027, 1:00 am");
  });
});

describe("formatTimeWindow（zh-CN）", () => {
  it("同一天的窗口只写一次日期，时间为 24 小时制", () => {
    const text = formatTimeWindow(
      {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      "zh-CN",
    );

    expect(text).toBe("2027年1月9日 09:00–11:00");
  });
});

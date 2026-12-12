// formatTimeWindow（#142）：时间窗口按新西兰本地时区（Pacific/Auckland）
// 展示；夏令时 NZDT（UTC+13）与标准时 NZST（UTC+12）各一例，跨日一例，
// 同一天只写一次日期。formatDateTime（#301）：单个时刻的展示，选项与
// formatTimeWindow 一致，各测一例，含跨 UTC 日界。formatDayKey（#730）：
// dayKey（无时刻）的展示，按 UTC 构造、UTC 格式化，不换算本地时区。
import { describe, expect, it } from "vitest";

import { formatDateTime, formatDayKey, formatTimeWindow } from "./datetime";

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

describe("formatDateTime（en）", () => {
  it("夏令时 NZDT（UTC+13）：1 月的时刻按 +13 换算", () => {
    // 2027-01-08T20:00Z → 奥克兰 2027-01-09 09:00（若按 +12 会算成 08:00）。
    const text = formatDateTime(new Date("2027-01-08T20:00:00Z"), "en");

    expect(text).toBe("9 Jan 2027, 9:00 am");
  });

  it("标准时 NZST（UTC+12）：7 月的时刻按 +12 换算", () => {
    // 2027-07-08T21:00Z → 奥克兰 2027-07-09 09:00（若按 +13 会算成 10:00）。
    const text = formatDateTime(new Date("2027-07-08T21:00:00Z"), "en");

    expect(text).toBe("9 Jul 2027, 9:00 am");
  });

  it("跨 UTC 日界：本地日期比 UTC 晚一天", () => {
    // 2027-01-08T12:00Z → 奥克兰 2027-01-09 01:00（UTC 还是 1 月 8 日）。
    const text = formatDateTime(new Date("2027-01-08T12:00:00Z"), "en");

    expect(text).toBe("9 Jan 2027, 1:00 am");
  });
});

describe("formatDateTime（zh-CN）", () => {
  it("日期用年月日，时间为 24 小时制补零", () => {
    const text = formatDateTime(new Date("2027-01-08T20:00:00Z"), "zh-CN");

    expect(text).toBe("2027年1月9日 09:00");
  });

  it("标准时 NZST（UTC+12）：7 月的时刻按 +12 换算", () => {
    // 2027-07-08T21:00Z → 奥克兰 2027-07-09 09:00（若按 +13 会算成 10:00）。
    const text = formatDateTime(new Date("2027-07-08T21:00:00Z"), "zh-CN");

    expect(text).toBe("2027年7月9日 09:00");
  });

  it("午夜与晚上都直接写 00:00 / 21:30，不出现「上午 / 下午」", () => {
    // 显式 hourCycle: "h23" 保证 24 小时制补零，不依赖 Intl 的默认小时制。
    const midnight = formatDateTime(new Date("2027-01-08T11:00:00Z"), "zh-CN");
    const evening = formatDateTime(new Date("2027-01-08T08:30:00Z"), "zh-CN");

    expect(midnight).toBe("2027年1月9日 00:00");
    expect(evening).toBe("2027年1月8日 21:30");
  });
});

describe("formatDayKey（en）", () => {
  it("dayKey 按原样展示日期，不换算时区", () => {
    expect(formatDayKey("2027-03-12", "en")).toBe("12 Mar 2027");
  });

  it("月底与年底都不差一天", () => {
    // 按 Pacific/Auckland 换算会把 31 Dec 挪到 30 / 1 Jan，按 UTC 不会。
    expect(formatDayKey("2027-12-31", "en")).toBe("31 Dec 2027");
  });
});

describe("formatDayKey（zh-CN）", () => {
  it("dayKey 用年月日展示", () => {
    expect(formatDayKey("2027-03-12", "zh-CN")).toBe("2027年3月12日");
  });

  it("闰年 2 月 29 日不差一天", () => {
    expect(formatDayKey("2028-02-29", "zh-CN")).toBe("2028年2月29日");
  });
});

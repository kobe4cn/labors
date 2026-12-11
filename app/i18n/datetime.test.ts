// formatTimeWindow（#142）：时间窗口按新西兰本地时区（Pacific/Auckland）
// 展示；夏令时 NZDT（UTC+13）与标准时 NZST（UTC+12）各一例，跨日一例，
// 同一天只写一次日期。formatDateTime（#301）：单个时刻的展示，选项与
// formatTimeWindow 一致，各测一例，含跨 UTC 日界。
import { describe, expect, it } from "vitest";

import { formatDateTime, formatTimeWindow } from "./datetime";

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

describe("formatTimeWindow（zh-TW）", () => {
  it("同一天的窗口只写一次日期，时间为 24 小时制（与 zh-CN 同规则）", () => {
    const text = formatTimeWindow(
      {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      "zh-TW",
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
});

describe("formatDateTime（zh-TW）", () => {
  it("夏令时 NZDT（UTC+13）：1 月的时刻按 +13 换算，日期用年月日", () => {
    // 2027-01-08T20:00Z → 奥克兰 2027-01-09 09:00（若按 +12 会算成 08:00）。
    const text = formatDateTime(new Date("2027-01-08T20:00:00Z"), "zh-TW");

    expect(text).toBe("2027年1月9日 09:00");
  });

  it("标准时 NZST（UTC+12）：7 月的时刻按 +12 换算", () => {
    // 2027-07-08T21:00Z → 奥克兰 2027-07-09 09:00（若按 +13 会算成 10:00）。
    const text = formatDateTime(new Date("2027-07-08T21:00:00Z"), "zh-TW");

    expect(text).toBe("2027年7月9日 09:00");
  });

  it("午夜与晚上都直接写 00:00 / 21:30，不出现「上午 / 下午」", () => {
    // zh-TW 的 Intl 默认是 12 小时制（会输出「上午12:00」），必须显式
    // hourCycle: "h23" 才是 24 小时制补零。
    const midnight = formatDateTime(new Date("2027-01-08T11:00:00Z"), "zh-TW");
    const evening = formatDateTime(new Date("2027-01-08T08:30:00Z"), "zh-TW");

    expect(midnight).toBe("2027年1月9日 00:00");
    expect(evening).toBe("2027年1月8日 21:30");
  });
});

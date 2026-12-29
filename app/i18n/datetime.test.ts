// formatTimeWindow（#142）：时间窗口按新西兰本地时区（Pacific/Auckland）
// 展示；夏令时 NZDT（UTC+13）与标准时 NZST（UTC+12）各一例，跨日一例，
// 同一天只写一次日期。formatDateTime（#301）：单个时刻的展示，选项与
// formatTimeWindow 一致，各测一例，含跨 UTC 日界。formatDayKey（#730）：
// dayKey（无时刻）的展示，按 UTC 构造、UTC 格式化，不换算本地时区。
import { describe, expect, it, vi } from "vitest";

import {
  formatCheckInOpensAt,
  formatDateTime,
  formatDayKey,
  formatTimeWindow,
  localDayKey,
} from "./datetime";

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

// formatCheckInOpensAt（#1619 decided B）：可签到时刻与当前时刻按
// Pacific/Auckland 同一天时只写时间（跨 UTC 日界也算同一天），跨天带日期。
describe("formatCheckInOpensAt", () => {
  it("en：同一天只写时间", () => {
    // opensAt 2027-01-10T19:00Z → 奥克兰 11 Jan 08:00；now 同一天 09:00。
    const text = formatCheckInOpensAt(
      new Date("2027-01-10T19:00:00Z"),
      new Date("2027-01-10T20:00:00Z"),
      "en",
    );

    expect(text).toBe("8:00 am");
  });

  it("en：跨天带日期（formatDateTime）", () => {
    // opensAt 奥克兰 11 Jan 08:00；now 奥克兰 10 Jan 09:00。
    const text = formatCheckInOpensAt(
      new Date("2027-01-10T19:00:00Z"),
      new Date("2027-01-09T20:00:00Z"),
      "en",
    );

    expect(text).toBe("11 Jan 2027, 8:00 am");
  });

  it("en：跨 UTC 日界但奥克兰同一天，只写时间", () => {
    // opensAt 2027-01-10T12:00Z → 奥克兰 11 Jan 01:00（UTC 已是 1 月 10 日
    // 之后的另一天）；now 2027-01-10T20:00Z → 奥克兰同一天 09:00。
    const text = formatCheckInOpensAt(
      new Date("2027-01-10T12:00:00Z"),
      new Date("2027-01-10T20:00:00Z"),
      "en",
    );

    expect(text).toBe("1:00 am");
  });

  it("zh-CN：同一天只写时间（24 小时制补零），跨天用年月日", () => {
    const sameDay = formatCheckInOpensAt(
      new Date("2027-01-10T19:00:00Z"),
      new Date("2027-01-10T20:00:00Z"),
      "zh-CN",
    );
    const crossDay = formatCheckInOpensAt(
      new Date("2027-01-10T19:00:00Z"),
      new Date("2027-01-09T20:00:00Z"),
      "zh-CN",
    );

    expect(sameDay).toBe("08:00");
    expect(crossDay).toBe("2027年1月11日 08:00");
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

// 格式化器记忆（#3359）后语言与时区不得串：现有用例里 en 都在 zh 之前，
// 能抓「键漏 locale」；这里把顺序反过来（zh 先）、并让 UTC（formatDayKey）
// 先于奥克兰时区（formatDateTime），抓「键漏 timeZone」。用 vi.resetModules
// 重载模块，保证两次调用之间的实例缓存是空的、先后顺序可控。
describe("格式化器记忆后语言与时区不串（#3359）", () => {
  it("zh 先格式化之后，en 的窗口仍是英文样式（键不能漏 locale）", async () => {
    vi.resetModules();
    const { formatTimeWindow } = await import("./datetime");
    const window = {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    };
    expect(formatTimeWindow(window, "zh-CN")).toBe("2027年1月9日 09:00–11:00");
    expect(formatTimeWindow(window, "en")).toBe(
      "9 Jan 2027, 9:00 am – 11:00 am",
    );
    // 再回到 zh：复用已记忆的 zh 实例，输出不变。
    expect(formatTimeWindow(window, "zh-CN")).toBe("2027年1月9日 09:00–11:00");
  });

  it("formatDayKey（UTC）先格式化之后，formatDateTime 仍按奥克兰换算（键不能漏 timeZone）", async () => {
    vi.resetModules();
    const { formatDayKey, formatDateTime } = await import("./datetime");
    expect(formatDayKey("2027-01-08", "en")).toBe("8 Jan 2027");
    // 同一 locale、不同时区：20:00Z 在奥克兰已是 9 日 09:00，不是 UTC 的 8 日。
    expect(formatDateTime(new Date("2027-01-08T20:00:00Z"), "en")).toBe(
      "9 Jan 2027, 9:00 am",
    );
    // 再回到 formatDayKey：复用已记忆的 UTC 实例，输出不变。
    expect(formatDayKey("2027-01-08", "en")).toBe("8 Jan 2027");
  });

  it("localDayKey 反复调用输出一致（常量实例）", () => {
    const date = new Date("2027-07-08T21:00:00Z");
    expect(localDayKey(date)).toBe("2027-07-09");
    expect(localDayKey(date)).toBe("2027-07-09");
  });
});

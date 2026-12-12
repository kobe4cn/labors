// 免打扰时段判定（#650）：localTimeOfDay 给 Pacific/Auckland 的本地
// "HH:MM"，isInQuietHours 按墙钟字符串判 [start, end)，支持跨午夜。
// 时刻一律用 UTC 构造（含两个夏令时切换日），断言换算结果不依赖跑
// 测试的机器时区。
import { describe, expect, it } from "vitest";

import { isInQuietHours, localTimeOfDay } from "./quiet-hours";

describe("localTimeOfDay", () => {
  it("夏令时（NZDT +13）与标准时（NZST +12）各换算一个平常日子", () => {
    // 2026-12-08 08:00 UTC = Auckland 21:00 NZDT。
    expect(localTimeOfDay(new Date("2026-12-08T08:00:00.000Z"))).toBe("21:00");
    // 2026-06-15 05:30 UTC = Auckland 17:30 NZST。
    expect(localTimeOfDay(new Date("2026-06-15T05:30:00.000Z"))).toBe("17:30");
  });

  it("本地午夜那个钟点读作 00:xx，不是 24:xx（hourCycle: h23）", () => {
    // 2026-12-08 11:00 UTC = Auckland 2026-12-09 00:00 NZDT。
    expect(localTimeOfDay(new Date("2026-12-08T11:00:00.000Z"))).toBe("00:00");
    expect(localTimeOfDay(new Date("2026-12-08T11:30:00.000Z"))).toBe("00:30");
  });

  it("夏令时切换日（2026-09-27 本地 02:00 拨快到 03:00）：02:xx 不存在，01:30 的下一个钟点是 03:15", () => {
    // 切换前 NZST +12：2026-09-26 13:30 UTC = 本地 09-27 01:30。
    expect(localTimeOfDay(new Date("2026-09-26T13:30:00.000Z"))).toBe("01:30");
    // 切换后 NZDT +13：2026-09-26 14:15 UTC = 本地 03:15（02:15 被跳过）。
    expect(localTimeOfDay(new Date("2026-09-26T14:15:00.000Z"))).toBe("03:15");
  });

  it("夏令时结束日（2027-04-04 本地 03:00 回拨到 02:00）：02:45 出现两次，墙钟读数相同", () => {
    // 第一次 02:45 在 NZDT +13：2027-04-03 13:45 UTC。
    expect(localTimeOfDay(new Date("2027-04-03T13:45:00.000Z"))).toBe("02:45");
    // 第二次 02:45 在 NZST +12：2027-04-03 14:45 UTC。
    expect(localTimeOfDay(new Date("2027-04-03T14:45:00.000Z"))).toBe("02:45");
    // 回拨后的 03:15 只在 NZST 侧：15:15 UTC。
    expect(localTimeOfDay(new Date("2027-04-03T15:15:00.000Z"))).toBe("03:15");
  });
});

describe("isInQuietHours", () => {
  it("同日区间 [start, end)：开始时刻命中，结束时刻不命中", () => {
    // 2026-12-08T08:00:00Z = Auckland 21:00 NZDT；08:30 UTC = 21:30。
    const at = (iso: string) => new Date(iso);
    expect(isInQuietHours(at("2026-12-08T08:00:00.000Z"), "21:00", "23:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T08:30:00.000Z"), "21:00", "23:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T10:00:00.000Z"), "21:00", "23:00")).toBe(false);
    // 19:59 本地 = 06:59 UTC，仍在区间外。
    expect(isInQuietHours(at("2026-12-08T06:59:00.000Z"), "21:00", "23:00")).toBe(false);
  });

  it("跨午夜 22:00–07:00：深夜与凌晨两侧都命中，07:00 不命中", () => {
    const at = (iso: string) => new Date(iso);
    // 2026-12-08T08:00:00Z = 本地 21:00（区间外）；09:00 UTC = 22:00 命中。
    expect(isInQuietHours(at("2026-12-08T08:00:00.000Z"), "22:00", "07:00")).toBe(false);
    expect(isInQuietHours(at("2026-12-08T09:00:00.000Z"), "22:00", "07:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T12:30:00.000Z"), "22:00", "07:00")).toBe(true);
    // 2026-12-08T18:00:00Z = 次日本地 07:00，不命中；06:59 命中。
    expect(isInQuietHours(at("2026-12-08T17:59:00.000Z"), "22:00", "07:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T18:00:00.000Z"), "22:00", "07:00")).toBe(false);
    // 中午 12:00 本地（01:00 UTC 次日）不命中。
    expect(isInQuietHours(at("2026-12-07T23:00:00.000Z"), "22:00", "07:00")).toBe(false);
  });

  it("本地 00:00 / 00:30：跨午夜区间与从 00:00 开始的区间都命中", () => {
    const at = (iso: string) => new Date(iso);
    // 2026-12-08T11:00Z = 本地 00:00；11:30Z = 本地 00:30。
    expect(isInQuietHours(at("2026-12-08T11:30:00.000Z"), "22:00", "07:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T11:00:00.000Z"), "00:00", "06:00")).toBe(true);
    expect(isInQuietHours(at("2026-12-08T11:30:00.000Z"), "00:00", "06:00")).toBe(true);
  });

  it("start === end、任一为空或空串、非法格式（24:00、7:5）都视为不设免打扰", () => {
    const now = new Date("2026-12-08T08:00:00.000Z");
    // start === end（NOW 恰是 21:00：去掉这个检查会命中跨午夜分支）。
    expect(isInQuietHours(now, "21:00", "21:00")).toBe(false);
    // 任一缺失（空值 = 不设）。
    expect(isInQuietHours(now, undefined, "07:00")).toBe(false);
    expect(isInQuietHours(now, "22:00", undefined)).toBe(false);
    expect(isInQuietHours(now, undefined, undefined)).toBe(false);
    // 空串。
    expect(isInQuietHours(now, "", "07:00")).toBe(false);
    expect(isInQuietHours(now, "22:00", "")).toBe(false);
    // 非法 HH:MM：24:00（小时越界）、7:5（不定长）。
    expect(isInQuietHours(now, "24:00", "07:00")).toBe(false);
    expect(isInQuietHours(now, "22:00", "24:00")).toBe(false);
    expect(isInQuietHours(now, "7:5", "07:00")).toBe(false);
    expect(isInQuietHours(now, "22:00", "7:5")).toBe(false);
    // 双方都非法但都等于同一个串：仍视为不设。
    expect(isInQuietHours(now, "7:5", "7:5")).toBe(false);
    // 下面这些组合在纯字符串比较下会「命中」区间（去掉格式校验就
    // 变 true），校验必须先挡掉。
    expect(isInQuietHours(now, "", "23:00")).toBe(false);
    expect(isInQuietHours(now, "07:5", "23:00")).toBe(false);
    expect(isInQuietHours(now, "24:00", "23:00")).toBe(false);
  });

  it("夏令时切换日按换算后的本地墙钟判定：01:30 命中 01:00–03:00，跳到 03:15 后不命中", () => {
    expect(
      isInQuietHours(new Date("2026-09-26T13:30:00.000Z"), "01:00", "03:00"),
    ).toBe(true);
    expect(
      isInQuietHours(new Date("2026-09-26T14:15:00.000Z"), "01:00", "03:00"),
    ).toBe(false);
  });

  it("夏令时结束日：02:45 两次出现都命中 02:00–03:00，回拨后的 03:15 不命中", () => {
    // 第一次 02:45（NZDT 侧）与第二次 02:45（NZST 侧）墙钟相同。
    expect(
      isInQuietHours(new Date("2027-04-03T13:45:00.000Z"), "02:00", "03:00"),
    ).toBe(true);
    expect(
      isInQuietHours(new Date("2027-04-03T14:45:00.000Z"), "02:00", "03:00"),
    ).toBe(true);
    // 回拨后走过 03:00，区间 02:00–03:00 已结束。
    expect(
      isInQuietHours(new Date("2027-04-03T15:15:00.000Z"), "02:00", "03:00"),
    ).toBe(false);
  });
});

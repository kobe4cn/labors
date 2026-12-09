// 新西兰本地时间（date + time 输入框的值）→ UTC 的换算（#168）：只用
// Intl、不引日期库；不存在的本地时刻与格式错误都返回 null，行为锁在这。
import { describe, expect, it } from "vitest";

import { nzLocalToUtc } from "./nz-time";

describe("nzLocalToUtc：合法输入", () => {
  it("冬季 NZST（+12）：2027-06-15 09:00 → 2027-06-14T21:00:00Z", () => {
    expect(nzLocalToUtc("2027-06-15", "09:00")?.toISOString()).toBe(
      "2027-06-14T21:00:00.000Z",
    );
  });

  it("夏季 NZDT（+13）：2027-01-15 09:00 → 2027-01-14T20:00:00Z", () => {
    expect(nzLocalToUtc("2027-01-15", "09:00")?.toISOString()).toBe(
      "2027-01-14T20:00:00.000Z",
    );
  });

  it("午夜跨日：2027-06-15 00:00 → 2027-06-14T12:00:00Z", () => {
    expect(nzLocalToUtc("2027-06-15", "00:00")?.toISOString()).toBe(
      "2027-06-14T12:00:00.000Z",
    );
  });
});

describe("nzLocalToUtc：夏令时边界", () => {
  it("春季拨快跳过的本地时间：2027-09-26 02:30 → null", () => {
    expect(nzLocalToUtc("2027-09-26", "02:30")).toBeNull();
  });

  it("秋季回拨重叠时刻（2027-04-04 02:30）取较早那个：2027-04-03T13:30:00Z", () => {
    expect(nzLocalToUtc("2027-04-04", "02:30")?.toISOString()).toBe(
      "2027-04-03T13:30:00.000Z",
    );
  });

  it("切换前后各一分钟的常规时刻仍正确：03:30 只对应 +13", () => {
    expect(nzLocalToUtc("2027-09-26", "03:30")?.toISOString()).toBe(
      "2027-09-25T14:30:00.000Z",
    );
    expect(nzLocalToUtc("2027-09-26", "01:30")?.toISOString()).toBe(
      "2027-09-25T13:30:00.000Z",
    );
  });
});

describe("nzLocalToUtc：非法输入返回 null", () => {
  it("不存在的日期：2027-02-30", () => {
    expect(nzLocalToUtc("2027-02-30", "09:00")).toBeNull();
  });

  it("越界时间：25:00、09:60", () => {
    expect(nzLocalToUtc("2027-06-15", "25:00")).toBeNull();
    expect(nzLocalToUtc("2027-06-15", "09:60")).toBeNull();
  });

  it("日期格式不对：斜杠、一位数月份、空串", () => {
    expect(nzLocalToUtc("2027/06/15", "09:00")).toBeNull();
    expect(nzLocalToUtc("2027-6-15", "09:00")).toBeNull();
    expect(nzLocalToUtc("", "09:00")).toBeNull();
  });

  it("时间格式不对：一位数小时、带秒、空串", () => {
    expect(nzLocalToUtc("2027-06-15", "9:00")).toBeNull();
    expect(nzLocalToUtc("2027-06-15", "09:00:00")).toBeNull();
    expect(nzLocalToUtc("2027-06-15", "")).toBeNull();
  });
});

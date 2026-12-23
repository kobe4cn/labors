// reopen intent 的 newEnd 解析（#2706）：datetime-local 的值是
// Pacific/Auckland 墙钟 YYYY-MM-DDTHH:MM。恶意输入类别照
// app/test/malicious-inputs.test.ts 接线：每类一个 it.each，断言
// parseReopenEnd 返回 null（action 侧一律 400、Job 不动）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  ceilToMinute,
  floorToMinute,
  parseReopenEnd,
  toDateTimeLocalValue,
} from "./reopen-end-form";

describe("parseReopenEnd", () => {
  it.each(controlChars)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it.each(slashBackslash)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it.each(protocolAndAt)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it.each(nonAsciiLookalikes)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it.each(emptyAndLong)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it.each(nonStrings)("$label → null", ({ value }) => {
    expect(parseReopenEnd(value)).toBeNull();
  });

  it("带秒的时刻不是 datetime-local 的默认形状（step=60）→ null", () => {
    expect(parseReopenEnd("2027-01-11T11:01:30")).toBeNull();
  });

  it("日历上不存在的日期 2027-02-30 → null", () => {
    expect(parseReopenEnd("2027-02-30T10:00")).toBeNull();
  });

  it("夏令时拨快跳过的时刻 2027-09-26T02:30 → null", () => {
    expect(parseReopenEnd("2027-09-26T02:30")).toBeNull();
  });

  it("合法值按新西兰夏令时（NZDT +13）换算成 UTC", () => {
    expect(parseReopenEnd("2027-01-11T11:01")).toEqual(
      new Date("2027-01-10T22:01:00.000Z"),
    );
  });

  it("合法值按新西兰标准时间（NZST +12）换算成 UTC", () => {
    expect(parseReopenEnd("2027-06-01T12:00")).toEqual(
      new Date("2027-06-01T00:00:00.000Z"),
    );
  });

  it("夏令时回拨重叠的墙钟取较早的 UTC 时刻", () => {
    // 2027-04-04（4 月第一个周日）03:15 拨回 02:15，重叠区里的 02:15
    // 按 NZDT（+13）一侧取较早的 UTC。
    expect(parseReopenEnd("2027-04-04T02:15")).toEqual(
      new Date("2027-04-03T13:15:00.000Z"),
    );
  });
});

describe("toDateTimeLocalValue", () => {
  it("带秒的时刻向上取整到分钟（NZDT 本地墙钟）", () => {
    expect(toDateTimeLocalValue(new Date("2027-01-10T22:00:30.000Z"))).toBe(
      "2027-01-11T11:01",
    );
  });

  it("带毫秒的时刻向上取整到分钟", () => {
    expect(toDateTimeLocalValue(new Date("2027-01-10T22:00:00.500Z"))).toBe(
      "2027-01-11T11:01",
    );
  });

  it("恰好整分不进位", () => {
    expect(toDateTimeLocalValue(new Date("2027-01-10T22:01:00.000Z"))).toBe(
      "2027-01-11T11:01",
    );
  });

  it("NZST 日期按 +12 拼本地墙钟", () => {
    expect(toDateTimeLocalValue(new Date("2027-06-01T00:00:00.000Z"))).toBe(
      "2027-06-01T12:00",
    );
  });

  it("floor：带秒的上限向下取整到分钟（输入框 max 不能晚于真正上限）", () => {
    expect(
      toDateTimeLocalValue(new Date("2026-12-24T04:43:07.000Z"), "floor"),
    ).toBe("2026-12-24T17:43");
  });

  it("floor：恰好整分原样", () => {
    expect(
      toDateTimeLocalValue(new Date("2027-01-12T10:00:00.000Z"), "floor"),
    ).toBe("2027-01-12T23:00");
  });
});

describe("floorToMinute", () => {
  it("带秒的 Date 舍到本分钟，整分原样", () => {
    expect(floorToMinute(new Date("2027-01-10T22:00:59.999Z"))).toEqual(
      new Date("2027-01-10T22:00:00.000Z"),
    );
    expect(floorToMinute(new Date("2027-01-10T22:01:00.000Z"))).toEqual(
      new Date("2027-01-10T22:01:00.000Z"),
    );
  });
});

describe("ceilToMinute", () => {
  it("带秒的 Date 进位到下一分钟，整分原样", () => {
    expect(ceilToMinute(new Date("2027-01-10T22:00:30.000Z"))).toEqual(
      new Date("2027-01-10T22:01:00.000Z"),
    );
    expect(ceilToMinute(new Date("2027-01-10T22:01:00.000Z"))).toEqual(
      new Date("2027-01-10T22:01:00.000Z"),
    );
  });
});

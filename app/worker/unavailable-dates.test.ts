// 临时不可用日期的解析与列表运算（#3112，父议题 #3111）：纯函数测试，
// today 用固定串直接传参、不造假时钟。恶意输入用例集的接线在
// app/test/malicious-inputs.test.ts（parseUnavailableDate × 恶意输入用例集）。
import { describe, expect, it } from "vitest";

import { addDays } from "../core/warranty";
import {
  addUnavailableDate,
  formatUnavailableDate,
  MAX_UNAVAILABLE_DATES,
  parseUnavailableDate,
  parseUnavailableDateShape,
  pruneUnavailableDates,
  removeUnavailableDate,
  UNAVAILABLE_DATE_ERROR,
  UNAVAILABLE_DATE_HORIZON_DAYS,
} from "./unavailable-dates";

// 2027-01-13 是周三；边界日期都用 addDays 从它算，不手写错位。
const TODAY = "2027-01-13";

describe("parseUnavailableDate", () => {
  it("今天放行（对照组）", () => {
    expect(parseUnavailableDate(TODAY, TODAY)).toEqual({
      ok: true,
      date: TODAY,
    });
  });

  it(`第 ${UNAVAILABLE_DATE_HORIZON_DAYS} 天放行`, () => {
    const last = addDays(TODAY, UNAVAILABLE_DATE_HORIZON_DAYS);
    expect(parseUnavailableDate(last, TODAY)).toEqual({ ok: true, date: last });
  });

  it("昨天判 past", () => {
    expect(parseUnavailableDate("2027-01-12", TODAY)).toEqual({
      ok: false,
      error: "past",
    });
  });

  it(`第 ${UNAVAILABLE_DATE_HORIZON_DAYS + 1} 天判 tooFar`, () => {
    expect(
      parseUnavailableDate(addDays(TODAY, UNAVAILABLE_DATE_HORIZON_DAYS + 1), TODAY),
    ).toEqual({ ok: false, error: "tooFar" });
  });

  it("不存在的日期（02-30）与格式非法（缺前导零、带空格）判 format", () => {
    expect(parseUnavailableDate("2027-02-30", TODAY)).toEqual({
      ok: false,
      error: "format",
    });
    expect(parseUnavailableDate("2027-1-5", TODAY)).toEqual({
      ok: false,
      error: "format",
    });
    expect(parseUnavailableDate(" 2027-01-13", TODAY)).toEqual({
      ok: false,
      error: "format",
    });
  });
});

describe("parseUnavailableDateShape（删除路径：只查形状不查范围）", () => {
  it("过去、超界的合法日期都放行（允许删任何格式合法的日期）", () => {
    expect(parseUnavailableDateShape("2020-01-01")).toEqual({
      ok: true,
      date: "2020-01-01",
    });
    expect(parseUnavailableDateShape("2030-06-01")).toEqual({
      ok: true,
      date: "2030-06-01",
    });
  });

  it("不存在的日期与非字符串判 format", () => {
    expect(parseUnavailableDateShape("2027-02-30")).toEqual({
      ok: false,
      error: "format",
    });
    expect(parseUnavailableDateShape(123)).toEqual({
      ok: false,
      error: "format",
    });
  });
});

describe("pruneUnavailableDates", () => {
  it("去掉早于今天的、去重、升序（含今天的不删）", () => {
    expect(
      pruneUnavailableDates(
        ["2027-01-20", "2027-01-01", "2027-01-16", "2027-01-20"],
        TODAY,
      ),
    ).toEqual(["2027-01-16", "2027-01-20"]);
  });

  it("全部已过期：清空", () => {
    expect(pruneUnavailableDates(["2020-01-01", "2019-12-31"], TODAY)).toEqual(
      [],
    );
    expect(pruneUnavailableDates([], TODAY)).toEqual([]);
  });
});

describe("addUnavailableDate", () => {
  it("加入新日期，保持升序", () => {
    expect(
      addUnavailableDate(["2027-01-16"], "2027-01-20", TODAY),
    ).toEqual({ ok: true, dates: ["2027-01-16", "2027-01-20"] });
  });

  it("重复添加同一天：成功且不重复存（不报错）", () => {
    expect(
      addUnavailableDate(["2027-01-16", "2027-01-20"], "2027-01-16", TODAY),
    ).toEqual({ ok: true, dates: ["2027-01-16", "2027-01-20"] });
  });

  it("加入时顺手丢掉已过去的日期", () => {
    expect(
      addUnavailableDate(["2020-01-01", "2027-01-16"], "2027-01-20", TODAY),
    ).toEqual({ ok: true, dates: ["2027-01-16", "2027-01-20"] });
  });

  it(`已有 ${MAX_UNAVAILABLE_DATES} 条再加不重复的一天：tooMany`, () => {
    const full = Array.from({ length: MAX_UNAVAILABLE_DATES }, (_, i) =>
      addDays(TODAY, i + 1),
    );
    expect(addUnavailableDate(full, addDays(TODAY, 61), TODAY)).toEqual({
      ok: false,
      error: "tooMany",
    });
  });

  it(`已有 ${MAX_UNAVAILABLE_DATES} 条再加重复的一天：成功且仍是 ${MAX_UNAVAILABLE_DATES} 条`, () => {
    const full = Array.from({ length: MAX_UNAVAILABLE_DATES }, (_, i) =>
      addDays(TODAY, i + 1),
    );
    expect(addUnavailableDate(full, full[MAX_UNAVAILABLE_DATES - 1], TODAY)).toEqual({
      ok: true,
      dates: full,
    });
  });
});

describe("removeUnavailableDate", () => {
  it("删掉指定日期，其余保持升序", () => {
    expect(
      removeUnavailableDate(["2027-01-16", "2027-01-20"], "2027-01-16", TODAY),
    ).toEqual(["2027-01-20"]);
  });

  it("不存在的日期是 no-op", () => {
    expect(
      removeUnavailableDate(["2027-01-16"], "2027-01-20", TODAY),
    ).toEqual(["2027-01-16"]);
  });

  it("允许删过去或超界但格式合法的日期", () => {
    expect(
      removeUnavailableDate(["2027-01-16", "2020-01-01"], "2020-01-01", TODAY),
    ).toEqual(["2027-01-16"]);
    expect(
      removeUnavailableDate(["2027-01-16", "2030-06-01"], "2030-06-01", TODAY),
    ).toEqual(["2027-01-16"]);
  });

  it("删除时也顺手丢掉已过去的日期", () => {
    expect(
      removeUnavailableDate(["2020-01-01"], "2027-01-16", TODAY),
    ).toEqual([]);
  });
});

describe("formatUnavailableDate", () => {
  it("英文带星期（en-NZ）", () => {
    expect(formatUnavailableDate("2027-01-16", "en")).toBe(
      "Sat, 16 Jan 2027",
    );
  });

  it("中文带星期（zh-CN）", () => {
    expect(formatUnavailableDate("2027-01-16", "zh-CN")).toBe(
      "2027年1月16日周六",
    );
  });
});

describe("UNAVAILABLE_DATE_ERROR 的值是 i18n key", () => {
  it("四个 key 与字典一致（值即 key，页面照 AVAILABILITY_ERROR 的写法收窄）", () => {
    expect(UNAVAILABLE_DATE_ERROR.format).toBe(
      "worker.availability.unavailable.error.format",
    );
    expect(UNAVAILABLE_DATE_ERROR.past).toBe(
      "worker.availability.unavailable.error.past",
    );
    expect(UNAVAILABLE_DATE_ERROR.tooFar).toBe(
      "worker.availability.unavailable.error.tooFar",
    );
    expect(UNAVAILABLE_DATE_ERROR.tooMany).toBe(
      "worker.availability.unavailable.error.tooMany",
    );
  });
});

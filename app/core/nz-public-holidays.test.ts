import { describe, expect, it } from "vitest";

import { isNzPublicHoliday, nzPublicHolidays } from "./nz-public-holidays";

/** 集合转排序数组，方便整体断言。 */
function sortedDays(year: number): string[] {
  return [...nzPublicHolidays(year)].sort();
}

describe("nzPublicHolidays（NZ 全国性公共假日集合）", () => {
  it("2026 年的完整集合（ANZAC 周六顺延、节礼日周六顺延）", () => {
    expect(sortedDays(2026)).toEqual([
      "2026-01-01", // 元旦（周四）
      "2026-01-02", // 次日元旦（周五）
      "2026-02-06", // Waitangi Day（周五）
      "2026-04-03", // Good Friday
      "2026-04-06", // Easter Monday
      "2026-04-27", // ANZAC Day 4/25 周六顺延到周一
      "2026-06-01", // King's Birthday：六月第一个周一
      "2026-07-10", // Matariki
      "2026-10-26", // Labour Day：十月第四个周一
      "2026-12-25", // 圣诞（周五）
      "2026-12-28", // 节礼日 12/26 周六顺延到周一
    ]);
  });

  it("2027 年的完整集合（次日元旦、Waitangi、圣诞、节礼日全部落在周末）", () => {
    expect(sortedDays(2027)).toEqual([
      "2027-01-01", // 元旦（周五）
      "2027-01-04", // 次日元旦 1/2 周六顺延到周一
      "2027-02-08", // Waitangi Day 2/6 周六顺延到周一
      "2027-03-26", // Good Friday
      "2027-03-29", // Easter Monday
      "2027-04-26", // ANZAC Day 4/25 周日顺延到周一
      "2027-06-07", // King's Birthday
      "2027-06-25", // Matariki
      "2027-10-25", // Labour Day
      "2027-12-27", // 圣诞 12/25 周六顺延到周一
      "2027-12-28", // 节礼日 12/26 周日顺延到周二
    ]);
  });

  it("节礼日 2026-12-26 周六：假日是顺延后的 12-28，12-26 本身不算", () => {
    expect(isNzPublicHoliday("2026-12-28")).toBe(true);
    expect(isNzPublicHoliday("2026-12-26")).toBe(false);
  });

  it("次日元旦 2027-01-02 周六：顺延到 01-04（周一），01-02 本身不算", () => {
    expect(isNzPublicHoliday("2027-01-04")).toBe(true);
    expect(isNzPublicHoliday("2027-01-02")).toBe(false);
  });

  it("圣诞 2022-12-25 周日：节礼日照常在 12-26（周一），圣诞顺延到 12-27（周二）", () => {
    expect(isNzPublicHoliday("2022-12-26")).toBe(true);
    expect(isNzPublicHoliday("2022-12-27")).toBe(true);
    expect(isNzPublicHoliday("2022-12-25")).toBe(false);
  });

  it("Waitangi Day 落在周末：2022-02-06 周日、2027-02-06 周六，都顺延到下一个周一", () => {
    expect(isNzPublicHoliday("2022-02-07")).toBe(true);
    expect(isNzPublicHoliday("2022-02-06")).toBe(false);
    expect(isNzPublicHoliday("2027-02-08")).toBe(true);
  });

  it("ANZAC Day 落在周末：2026-04-25 周六、2027-04-25 周日，都顺延到下一个周一", () => {
    expect(isNzPublicHoliday("2026-04-27")).toBe(true);
    expect(isNzPublicHoliday("2026-04-25")).toBe(false);
    expect(isNzPublicHoliday("2027-04-26")).toBe(true);
  });

  it("复活节 2027（3 月复活节）：Good Friday 03-26、Easter Monday 03-29", () => {
    expect(isNzPublicHoliday("2027-03-26")).toBe(true);
    expect(isNzPublicHoliday("2027-03-29")).toBe(true);
    expect(isNzPublicHoliday("2027-03-28")).toBe(false); // 复活节周日不是假日
  });

  it("复活节 2025（4 月复活节的年份）：Good Friday 04-18、Easter Monday 04-21", () => {
    expect(isNzPublicHoliday("2025-04-18")).toBe(true);
    expect(isNzPublicHoliday("2025-04-21")).toBe(true);
  });

  it("Matariki 自检锚点：2026-07-10、2027-06-25、2028-07-14", () => {
    expect(isNzPublicHoliday("2026-07-10")).toBe(true);
    expect(isNzPublicHoliday("2027-06-25")).toBe(true);
    expect(isNzPublicHoliday("2028-07-14")).toBe(true);
  });

  it("法定表内每一年（2022–2052）自洽：全年 11 天假日（2038 年除外，见下一用例）；6–7 月恰好两天，一个是六月第一个周一（King's Birthday）、一个是周五（Matariki）", () => {
    for (let year = 2022; year <= 2052; year++) {
      const days = [...nzPublicHolidays(year)];
      expect(days, `year ${year}`).toHaveLength(year === 2038 ? 10 : 11);
      const juneJuly = days.filter(
        (day) => day.startsWith(`${year}-06`) || day.startsWith(`${year}-07`),
      );
      expect(juneJuly, `year ${year}`).toHaveLength(2);
      const weekdays = juneJuly
        .map((day) => new Date(`${day}T00:00:00Z`).getUTCDay())
        .sort();
      expect(weekdays, `year ${year}`).toEqual([1, 5]);
      // King's Birthday 是六月第一个周一（1–7 日）；Matariki 法定日期都在 6/20 之后
      expect(
        juneJuly.some((day) => day.startsWith(`${year}-06-0`)),
        `year ${year}`,
      ).toBe(true);
    }
  });

  it("2038 年 Easter Monday 与 ANZAC 周一化同落在 04-26：两个假日重合为一天，集合只记一次", () => {
    // 2038 年复活节周日是 4/25（周日）：Good Friday 04-23、Easter Monday 04-26；
    // ANZAC Day 4/25 落在周日，周一化也是 04-26。该天是一个公共假日日期
    expect(isNzPublicHoliday("2038-04-26")).toBe(true);
    expect(isNzPublicHoliday("2038-04-23")).toBe(true);
    // 表内只有这一年出现重合
    expect([...nzPublicHolidays(2038)]).toHaveLength(10);
  });

  it("年份早于 2022 或晚于 2052（超出 Matariki 法定表）时抛错", () => {
    expect(() => nzPublicHolidays(2021)).toThrow(/Matariki/);
    expect(() => nzPublicHolidays(2053)).toThrow(/Matariki/);
    expect(() => isNzPublicHoliday("2053-01-01")).toThrow(/Matariki/);
  });

  it("同一年重复调用返回同一集合（按年缓存）", () => {
    expect(nzPublicHolidays(2026)).toBe(nzPublicHolidays(2026));
  });
});

describe("isNzPublicHoliday（dayKey 查询）", () => {
  it("普通工作日不是假日，Matariki 当天是", () => {
    expect(isNzPublicHoliday("2027-06-24")).toBe(false);
    expect(isNzPublicHoliday("2027-06-25")).toBe(true);
  });
});

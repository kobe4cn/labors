// 「我的可工作时间」每周时段表单解析（#3163，父议题 #3111 的 1/2）的单
// 测：每条校验一组只违反这一条的用例，删掉对应检查就会变红。恶意输入复
// 用 app/test/malicious-inputs.ts（不再抄用例）：票面指定 controlChars、
// slashBackslash、nonAsciiLookalikes、emptyAndLong、nonStrings 五类；
// nonStrings 塞不进 FormData，照 auto-grab-rule-form.test.ts 用 File 条
// 目模拟。时间字段另补全角冒号等用例集里没有的非法形态。成功断言
// toStrictEqual（排序与字段形状），失败断言 errors 整个对象（key 精确到
// day.<n>、值精确到 i18n key）——只断言 ok: false 抓不住错误挂错天。
import { describe, expect, it } from "vitest";

import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  AVAILABILITY_ERROR,
  MAX_SLOTS_PER_DAY,
  parseWeeklySlots,
} from "./availability-form";

const { format, order, overlap, tooMany } = AVAILABILITY_ERROR;

/** 加一行时段：start / end 传 undefined 表示该输入框不存在。 */
function addSlot(
  form: FormData,
  day: number,
  index: number,
  start: string | undefined,
  end: string | undefined,
): void {
  if (start !== undefined) {
    form.append(`slot.${day}.${index}.start`, start);
  }
  if (end !== undefined) {
    form.append(`slot.${day}.${index}.end`, end);
  }
}

/** 断言失败且 errors 精确等于该天的 key / 值（多报、少报、挂错天都算失败）。 */
function expectDayError(form: FormData, day: number, code: string): void {
  const result = parseWeeklySlots(form);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors).toEqual({ [`day.${day}`]: code });
  }
}

describe("parseWeeklySlots：合法输入", () => {
  it("没有任何 slot 字段：weekly []（未设置 = 不限制，#3108）", () => {
    expect(parseWeeklySlots(new FormData())).toEqual({ ok: true, weekly: [] });
  });

  it("一行开始和结束都是空串：整行忽略，weekly []", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "", "");
    expect(parseWeeklySlots(form)).toEqual({ ok: true, weekly: [] });
  });

  it("一天一段：解析出 WorkerAvailabilitySlot", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const expected: WorkerAvailabilitySlot[] = [
        { day: 1, start: "08:00", end: "12:00" },
      ];
      expect(result.weekly).toStrictEqual(expected);
    }
  });

  it("星期与段乱序提交：weekly 按星期、开始时间排序", () => {
    const form = new FormData();
    addSlot(form, 3, 0, "10:00", "11:00");
    addSlot(form, 1, 0, "12:00", "17:00");
    addSlot(form, 1, 1, "08:00", "12:00");
    addSlot(form, 0, 0, "09:00", "10:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.weekly.map((s) => [s.day, s.start])).toStrictEqual([
        [0, "09:00"],
        [1, "08:00"],
        [1, "12:00"],
        [3, "10:00"],
      ]);
    }
  });

  it("首尾相接的两段合法（12:00 收、12:00 起）", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    addSlot(form, 1, 1, "12:00", "17:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.weekly).toHaveLength(2);
    }
  });

  it("空行和有效段混着提交：空行忽略、有效段保留", () => {
    const form = new FormData();
    addSlot(form, 2, 0, "", "");
    addSlot(form, 2, 1, "08:00", "12:00");
    addSlot(form, 2, 2, "", "");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.weekly).toStrictEqual([
        { day: 2, start: "08:00", end: "12:00" },
      ]);
    }
  });

  it(`一天恰好 ${MAX_SLOTS_PER_DAY} 段合法`, () => {
    const form = new FormData();
    for (let i = 0; i < MAX_SLOTS_PER_DAY; i++) {
      addSlot(form, 4, i, `0${i}:00`, `0${i + 1}:00`);
    }
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.weekly).toHaveLength(MAX_SLOTS_PER_DAY);
    }
  });

  it("不认识的字段名一律忽略：页面多提交的字段不挡合法段", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    form.set("notes", "hello");
    form.set("intent", "save");
    form.set("slot.07.0.start", "08:00");
    form.set("slot.1.0.middle", "x");
    form.set("slot.1.x.start", "08:00");
    form.set("slot..0.start", "08:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.weekly).toStrictEqual([
        { day: 1, start: "08:00", end: "12:00" },
      ]);
    }
  });
});

describe("parseWeeklySlots：开始不早于结束", () => {
  it("开始晚于结束（跨午夜形态）：order", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "18:00", "08:00");
    expectDayError(form, 1, order);
  });

  it("开始等于结束：order（相等也不行）", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "08:00");
    expectDayError(form, 1, order);
  });
});

describe("parseWeeklySlots：同日时段重叠", () => {
  it("部分重叠：overlap", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    addSlot(form, 1, 1, "11:00", "15:00");
    expectDayError(form, 1, overlap);
  });

  it("完全包含也算重叠：overlap", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "17:00");
    addSlot(form, 1, 1, "09:00", "10:00");
    expectDayError(form, 1, overlap);
  });

  it("两段完全相同：overlap", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    addSlot(form, 1, 1, "08:00", "12:00");
    expectDayError(form, 1, overlap);
  });
});

describe("parseWeeklySlots：每天最多 6 段", () => {
  it(`超过 ${MAX_SLOTS_PER_DAY} 段：tooMany`, () => {
    const form = new FormData();
    for (let i = 0; i <= MAX_SLOTS_PER_DAY; i++) {
      addSlot(form, 1, i, `0${i}:00`, `0${i + 1}:00`);
    }
    expectDayError(form, 1, tooMany);
  });
});

describe("parseWeeklySlots：时间格式非法", () => {
  it.each([
    ["一位小时 8:00", "8:00"],
    ["小时越界 24:00", "24:00"],
    ["分钟越界 12:60", "12:60"],
    ["全角冒号 08：00", "08：00"],
    ["前导空格", " 08:00"],
    ["尾随空格", "08:00 "],
    ["一位分钟 08:0", "08:0"],
    ["缺冒号 0800", "0800"],
  ])("%s：format", (_label, value) => {
    const form = new FormData();
    addSlot(form, 1, 0, value, "18:00");
    expectDayError(form, 1, format);
  });

  it("结束时间格式非法也报 format", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "24:00");
    expectDayError(form, 1, format);
  });
});

describe("parseWeeklySlots：只填一边", () => {
  it("只填开始（结束输入框不存在）：format", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", undefined);
    expectDayError(form, 1, format);
  });

  it("只填结束：format", () => {
    const form = new FormData();
    addSlot(form, 1, 0, undefined, "18:00");
    expectDayError(form, 1, format);
  });

  it("开始是空串、结束有值：format（只空一边不行）", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "", "18:00");
    expectDayError(form, 1, format);
  });

  it("开始有值、结束是空串：format", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "");
    expectDayError(form, 1, format);
  });

  it("开始是空串、结束没提交：format（忽略只认两侧都为空的行）", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "", undefined);
    expectDayError(form, 1, format);
  });
});

describe("parseWeeklySlots：星期越界", () => {
  it.each([7, 9])("字段名里 day %i：format，错误 key 是 day.%i", (day) => {
    const form = new FormData();
    addSlot(form, day, 0, "08:00", "12:00");
    expectDayError(form, day, format);
  });

  it("day 越界不影响别的天也报出自己的错", () => {
    const form = new FormData();
    addSlot(form, 7, 0, "08:00", "12:00");
    addSlot(form, 1, 0, "18:00", "08:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual({
        "day.7": format,
        "day.1": order,
      });
    }
  });
});

describe("parseWeeklySlots：同名字段与 File 条目", () => {
  it("同名字段提交两次：format", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "08:00", "12:00");
    form.append("slot.1.0.start", "08:00");
    expectDayError(form, 1, format);
  });

  it("同一段的同一边经前导零别名提交两次：format（不让后值悄悄覆盖）", () => {
    const form = new FormData();
    form.append("slot.1.0.start", "08:00");
    form.append("slot.1.00.start", "09:00");
    form.append("slot.1.0.end", "12:00");
    expectDayError(form, 1, format);
  });

  it("File 条目在开始：format（nonStrings 用 File 模拟）", () => {
    const form = new FormData();
    form.set("slot.1.0.start", new File(["x"], "evil.txt"));
    form.set("slot.1.0.end", "12:00");
    expectDayError(form, 1, format);
  });

  it("File 条目在结束：format", () => {
    const form = new FormData();
    form.set("slot.1.0.start", "08:00");
    form.set("slot.1.0.end", new File(["x"], "evil.txt"));
    expectDayError(form, 1, format);
  });
});

describe("parseWeeklySlots：错误按天分开报", () => {
  it("一天 order、一天 overlap：两个 day key 都报，值各自对应", () => {
    const form = new FormData();
    addSlot(form, 1, 0, "18:00", "08:00");
    addSlot(form, 2, 0, "08:00", "12:00");
    addSlot(form, 2, 1, "11:00", "15:00");
    const result = parseWeeklySlots(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual({
        "day.1": order,
        "day.2": overlap,
      });
    }
  });
});

// ---- 恶意输入（app/test/malicious-inputs.ts，每类一个 it.each，不抄用例）----
// 值放进开始时间、结束给合法值：空串成了「只空一边」、其余结构性非法，
// 全部判该天失败；开始和结束都为空串的整行忽略在合法输入段单独测。
describe.each([
  ["controlChars", controlChars],
  ["slashBackslash", slashBackslash],
  ["nonAsciiLookalikes", nonAsciiLookalikes],
  ["emptyAndLong", emptyAndLong],
] as const)("%s 放进时间字段", (_name, cases) => {
  it.each(cases)("$label：format", ({ value }) => {
    const form = new FormData();
    addSlot(form, 1, 0, value, "18:00");
    expectDayError(form, 1, format);
  });
});

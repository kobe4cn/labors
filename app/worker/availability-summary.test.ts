// summarizeWeekly（#3114）的单测：可工作时间摘要的排序与拼串。页面
// loader（worker.me.auto-grab）在服务端按语言拼好整行字符串，组件只
// 渲染列表；星期名与分隔符都由调用方传进来，本模块不碰 i18n。
import { describe, expect, it } from "vitest";

import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";
import { summarizeWeekly } from "./availability-summary";

const EN_DAY = (day: number): string =>
  ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][
    day
  ] ?? String(day);
const ZH_DAY = (day: number): string =>
  ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][day] ?? String(day);

describe("summarizeWeekly", () => {
  it("空 weekly：空数组（页面显示「未设置」提示）", () => {
    expect(summarizeWeekly([], EN_DAY, ", ")).toEqual([]);
  });

  it("周一排第一、周日排最后（与可工作时间页的七天顺序一致）", () => {
    const weekly: WorkerAvailabilitySlot[] = [
      { day: 0, start: "09:00", end: "11:00" },
      { day: 6, start: "10:00", end: "12:00" },
      { day: 1, start: "08:00", end: "12:00" },
    ];
    expect(summarizeWeekly(weekly, EN_DAY, ", ")).toEqual([
      "Monday 08:00–12:00",
      "Saturday 10:00–12:00",
      "Sunday 09:00–11:00",
    ]);
  });

  it("同一天多段按开始时间排序，用分隔符连接成一行", () => {
    const weekly: WorkerAvailabilitySlot[] = [
      { day: 1, start: "13:00", end: "17:00" },
      { day: 1, start: "08:00", end: "12:00" },
    ];
    expect(summarizeWeekly(weekly, EN_DAY, ", ")).toEqual([
      "Monday 08:00–12:00, 13:00–17:00",
    ]);
  });

  it("中文星期与「、」分隔符：与票面示例同形", () => {
    const weekly: WorkerAvailabilitySlot[] = [
      { day: 1, start: "08:00", end: "12:00" },
      { day: 1, start: "13:00", end: "17:00" },
    ];
    expect(summarizeWeekly(weekly, ZH_DAY, "、")).toEqual([
      "周一 08:00–12:00、13:00–17:00",
    ]);
  });

  it("没设时段的星期不出现在摘要里", () => {
    const weekly: WorkerAvailabilitySlot[] = [
      { day: 3, start: "09:00", end: "17:00" },
    ];
    const lines = summarizeWeekly(weekly, EN_DAY, ", ");
    expect(lines).toEqual(["Wednesday 09:00–17:00"]);
    expect(lines.join("\n")).not.toContain("Monday");
  });
});

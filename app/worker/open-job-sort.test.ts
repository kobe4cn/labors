// 可抢列表排序的纯函数（#1829）：parseJobSort 解析 ?sort= 的原始值
// （白名单写法，同 app/operator/job-rows.ts 的 parseStatusFilter——只有
// 精确的 "distance" 认 distance，其余一律回落 start），sortOpenJobs 纯
// 内存排序：slice 复制后再排不改入参（conventions）；「按开始时间」与
// #235 起的行为一致，「按距离」按原始 toJobKm 升序（票面 decided：距离
// 相同按原始 km 相等判断，不用取整后的显示值），没有距离的排最后，
// km 相同（含两边都没有距离）按开始时间升序。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";
import { parseJobSort, sortOpenJobs } from "./open-job-sort";

/** 排序函数的最小入参形状（loader 的命令行只用到这些字段）。 */
interface SortEntry {
  job: { timeWindow: { start: Date } };
  toJobKm?: number;
}

function entry(id: string, startIso: string, toJobKm?: number): SortEntry {
  return {
    job: { timeWindow: { start: new Date(startIso) } },
    // 没有距离的行不写这个键（与命令层的可选键一致），不是显式 undefined。
    ...(toJobKm === undefined ? {} : { toJobKm }),
  };
}

// 用例条目（id 即注释：距离 / 开始时间的相对关系）。
const FAR_EARLY = entry("far-early", "2027-01-11T20:00:00Z", 3);
const NO_DISTANCE_EARLY = entry("no-distance-early", "2027-01-11T10:00:00Z");
const TIE_EARLY = entry("tie-early", "2027-01-11T21:00:00Z", 2);
const NO_DISTANCE = entry("no-distance", "2027-01-11T23:00:00Z");
const FAR_LATER = entry("far-later", "2027-01-12T02:00:00Z", 4);
const NEAR_LATER = entry("near-later", "2027-01-12T05:00:00Z", 1);
const TIE_LATER = entry("tie-later", "2027-01-12T09:00:00Z", 2);

describe("parseJobSort", () => {
  it.each([
    { label: "没有参数（null）", value: null },
    { label: "undefined", value: undefined },
    { label: "空串", value: "" },
    { label: "合法值 start", value: "start" },
    { label: "大小写不同 Distance", value: "Distance" },
    { label: "带前导空格 \" distance\"", value: " distance" },
    { label: "带尾随空格 \"distance \"", value: "distance " },
    { label: "乱值", value: "bogus" },
    { label: "全角近形字符", value: "ｄｉｓｔａｎｃｅ" },
    { label: "数组 [\"distance\"]", value: ["distance"] },
  ])("$label：回落 start", ({ value }) => {
    expect(parseJobSort(value)).toBe("start");
  });

  it("只有精确的 \"distance\" 返回 distance", () => {
    expect(parseJobSort("distance")).toBe("distance");
  });

  it.each(allMaliciousStrings)("恶意字符串（$label）：回落 start", ({ value }) => {
    expect(parseJobSort(value)).toBe("start");
  });

  it.each(nonStrings)("非字符串（$label）：回落 start", ({ value }) => {
    expect(parseJobSort(value)).toBe("start");
  });
});

describe("sortOpenJobs", () => {
  it("start：按开始时间升序，与距离无关", () => {
    const result = sortOpenJobs(
      [NEAR_LATER, NO_DISTANCE, FAR_LATER, FAR_EARLY],
      "start",
    );

    expect(result.map((item) => item.job.timeWindow.start.getTime())).toEqual(
      [FAR_EARLY, NO_DISTANCE, FAR_LATER, NEAR_LATER].map(
        (item) => item.job.timeWindow.start.getTime(),
      ),
    );
  });

  it("distance：按原始 toJobKm 升序，没有距离的排最后，km 相同按开始时间", () => {
    const result = sortOpenJobs(
      [
        TIE_LATER,
        NO_DISTANCE,
        FAR_LATER,
        NEAR_LATER,
        NO_DISTANCE_EARLY,
        TIE_EARLY,
        FAR_EARLY,
      ],
      "distance",
    );

    // NEAR(1) → TIE_EARLY/TIE_LATER（同 km 2，早开始在前）→ FAR_EARLY(3)
    // → FAR_LATER(4) → 没有距离的两张（它们之间也按开始时间）。
    expect(result.map((item) => item.job.timeWindow.start.getTime())).toEqual(
      [
        NEAR_LATER,
        TIE_EARLY,
        TIE_LATER,
        FAR_EARLY,
        FAR_LATER,
        NO_DISTANCE_EARLY,
        NO_DISTANCE,
      ].map((item) => item.job.timeWindow.start.getTime()),
    );
  });

  it("入参数组不被修改，返回的是新数组", () => {
    const input = [NEAR_LATER, FAR_EARLY];
    const snapshot = input.map((item) => ({
      start: item.job.timeWindow.start.getTime(),
      toJobKm: item.toJobKm,
    }));

    const byDistance = sortOpenJobs(input, "distance");
    const byStart = sortOpenJobs(input, "start");

    // 两种排序都生效，且互不影响入参（NEAR km 1 / FAR km 3）。
    expect(byDistance.map((item) => item.toJobKm)).toEqual([1, 3]);
    expect(byStart.map((item) => item.toJobKm)).toEqual([3, 1]);
    // 入参还是原顺序、条目对象没有被改写（没有往条目上写排序键）。
    expect(byDistance).not.toBe(input);
    expect(input.map((item) => item.toJobKm)).toEqual([1, 3]);
    expect(input.map((item) => item.job.timeWindow.start.getTime())).toEqual(
      snapshot.map((item) => item.start),
    );
    expect(
      input.map((item) => ({
        start: item.job.timeWindow.start.getTime(),
        toJobKm: item.toJobKm,
      })),
    ).toEqual(snapshot);
  });

  it("空列表：返回空数组", () => {
    expect(sortOpenJobs([], "distance")).toEqual([]);
    expect(sortOpenJobs([], "start")).toEqual([]);
  });
});

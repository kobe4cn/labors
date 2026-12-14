import { describe, expect, it } from "vitest";

import type { CompletionEvidence } from "./ports";
import { capturedAtByRef } from "./photo-captured-at";

const CHECK_IN_1 = new Date("2027-01-10T06:50:00.000Z");
const CHECK_IN_2 = new Date("2027-01-10T06:55:00.000Z");
const EVIDENCE_1 = new Date("2027-01-10T07:20:00.000Z");
const EVIDENCE_2 = new Date("2027-01-10T07:25:00.000Z");
const SUBMITTED_AT = new Date("2027-01-10T07:30:00.000Z");

function evidence(
  photoRefs: string[],
  photoCapturedAt?: Date[],
): CompletionEvidence {
  return {
    photoRefs,
    ...(photoCapturedAt === undefined ? {} : { photoCapturedAt }),
    note: { text: "All done.", lang: "en" },
    submittedAt: SUBMITTED_AT,
  };
}

describe("capturedAtByRef", () => {
  it("Check-in 照片和完工照片都按 ref 给出各自的拍摄时间（各组和自己的时间数组按下标对应）", () => {
    const result = capturedAtByRef({
      beforePhotoRefs: ["before-1", "before-2"],
      beforePhotoCapturedAt: [CHECK_IN_1, CHECK_IN_2],
      evidence: evidence(["after-1", "after-2"], [EVIDENCE_1, EVIDENCE_2]),
    });

    expect([...result]).toEqual([
      ["before-1", CHECK_IN_1],
      ["before-2", CHECK_IN_2],
      ["after-1", EVIDENCE_1],
      ["after-2", EVIDENCE_2],
    ]);
  });

  it("旧数据没有拍摄时间键（两组都没有）：返回空 Map", () => {
    const result = capturedAtByRef({
      beforePhotoRefs: ["before-1"],
      evidence: evidence(["after-1", "after-2"]),
    });

    expect(result.size).toBe(0);
  });

  it("只有一组有拍摄时间（Check-in 是新数据、完工是旧数据）：只给出有时间的那个 ref", () => {
    expect(
      [
        ...capturedAtByRef({
          beforePhotoRefs: ["before-1"],
          beforePhotoCapturedAt: [CHECK_IN_1],
          evidence: evidence(["after-1"]),
        }),
      ],
    ).toEqual([["before-1", CHECK_IN_1]]);
  });

  it("时间数组是空数组时按长度不一致处理：没有能配对的", () => {
    const result = capturedAtByRef({
      beforePhotoRefs: ["before-1"],
      beforePhotoCapturedAt: [],
      evidence: evidence(["after-1"], []),
    });

    expect(result.size).toBe(0);
  });

  it("长度不一致（时间比照片少）：只取前面能配对的部分，后面的照片没有时间", () => {
    expect(
      [
        ...capturedAtByRef({
          beforePhotoRefs: ["before-1", "before-2", "before-3"],
          beforePhotoCapturedAt: [CHECK_IN_1, CHECK_IN_2],
          evidence: evidence(["after-1", "after-2", "after-3"], [EVIDENCE_1]),
        }),
      ],
    ).toEqual([
      ["before-1", CHECK_IN_1],
      ["before-2", CHECK_IN_2],
      ["after-1", EVIDENCE_1],
    ]);
  });

  it("长度不一致（时间比照片多）：多出的时间不落到任何 ref 上", () => {
    expect(
      [
        ...capturedAtByRef({
          beforePhotoRefs: ["before-1"],
          beforePhotoCapturedAt: [CHECK_IN_1, CHECK_IN_2],
          evidence: evidence(["after-1"], [EVIDENCE_1, EVIDENCE_2]),
        }),
      ],
    ).toEqual([
      ["before-1", CHECK_IN_1],
      ["after-1", EVIDENCE_1],
    ]);
  });

  it("没有 evidence（还没提交完工）：只有 Check-in 照片的拍摄时间", () => {
    expect(
      [
        ...capturedAtByRef({
          beforePhotoRefs: ["before-1"],
          beforePhotoCapturedAt: [CHECK_IN_1],
        }),
      ],
    ).toEqual([["before-1", CHECK_IN_1]]);
  });

  it("同时有旧单值列 beforePhotoRef：它没有拍摄时间、不进结果，也不让新列的照片错位", () => {
    expect(
      [
        ...capturedAtByRef({
          beforePhotoRef: "legacy-before",
          beforePhotoRefs: ["before-1", "before-2"],
          beforePhotoCapturedAt: [CHECK_IN_1, CHECK_IN_2],
        }),
      ],
    ).toEqual([
      ["before-1", CHECK_IN_1],
      ["before-2", CHECK_IN_2],
    ]);
  });

  it("都没有照片：返回空 Map", () => {
    expect(capturedAtByRef({}).size).toBe(0);
  });
});

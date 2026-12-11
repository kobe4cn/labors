import { describe, expect, it } from "vitest";

import { beforePhotoRefsOf } from "./before-photos";

describe("beforePhotoRefsOf", () => {
  it("只有旧单值 beforePhotoRef 时返回 [旧值]", () => {
    expect(
      beforePhotoRefsOf({ beforePhotoRef: "photo-before-1" }),
    ).toEqual(["photo-before-1"]);
  });

  it("只有新数组 beforePhotoRefs 时按原顺序返回", () => {
    expect(
      beforePhotoRefsOf({ beforePhotoRefs: ["p1", "p2", "p3"] }),
    ).toEqual(["p1", "p2", "p3"]);
  });

  it("都有时旧值在前，再接新值里没有出现过的", () => {
    expect(
      beforePhotoRefsOf({
        beforePhotoRef: "old-1",
        beforePhotoRefs: ["new-1", "old-1", "new-2"],
      }),
    ).toEqual(["old-1", "new-1", "new-2"]);
  });

  it("都没有时返回 []（键不存在）", () => {
    expect(beforePhotoRefsOf({})).toEqual([]);
  });

  it("新数组是空数组且没有旧值时返回 []", () => {
    expect(beforePhotoRefsOf({ beforePhotoRefs: [] })).toEqual([]);
  });

  it("新数组内部重复也去重，保留首次出现", () => {
    expect(
      beforePhotoRefsOf({ beforePhotoRefs: ["p1", "p2", "p1"] }),
    ).toEqual(["p1", "p2"]);
  });
});

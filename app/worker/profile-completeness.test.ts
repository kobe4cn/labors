// Worker 资料完整度（#1535）：接单列表的引导提示按它判断——没填全资料的
// Worker 被可见性过滤挡住，什么 Job 都看不到，列表要提示先去 /worker/me 填。
// 未填全的三种：资料行不存在（没填过）、常驻 suburb 空白、一个 Category
// 都没勾；Equipment 不计入（票面口径）。
import { describe, expect, it } from "vitest";

import type { WorkerProfile } from "../core/ports/worker-profile";
import { isWorkerProfileComplete } from "./profile-completeness";

/** 填全的资料：Equipment 留空（完整度不看 Equipment，留空也该算填全）。 */
const COMPLETE: WorkerProfile = {
  userId: "worker-1",
  homeSuburb: "Ōtāhuhu",
  homeCity: "Auckland",
  radiusKm: 50,
  categoryIds: ["general-repair"],
  equipment: [],
};

describe("isWorkerProfileComplete", () => {
  it("资料行不存在（没填过）：未填全", () => {
    expect(isWorkerProfileComplete(undefined)).toBe(false);
  });

  it("常驻 suburb 空白（空串或只有空白）：未填全", () => {
    expect(
      isWorkerProfileComplete({ ...COMPLETE, homeSuburb: "" }),
    ).toBe(false);
    expect(
      isWorkerProfileComplete({ ...COMPLETE, homeSuburb: "   " }),
    ).toBe(false);
  });

  it("一个 Category 都没勾：未填全", () => {
    expect(isWorkerProfileComplete({ ...COMPLETE, categoryIds: [] })).toBe(
      false,
    );
  });

  it("suburb 与 Category 齐全：算填全（Equipment 不计入）", () => {
    expect(isWorkerProfileComplete(COMPLETE)).toBe(true);
  });
});

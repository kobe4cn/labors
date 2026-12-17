// qualifiedCategoryIds（#1906）的单测：「Worker 已获资格的 Category」=
// active 且 Credential 门槛已满足（ADR 0014，#1113 的 decided 评论），
// 不额外要求在 profile.categoryIds 里。Credential 已过期 = 不在
// validCredentialTypeIds 集合里（集合来自 validCredentialTypeIdsFor，
// 已按当前时刻过滤），这里直接构造集合。
import { describe, expect, it } from "vitest";

import type { Category } from "./ports/category";
import { qualifiedCategoryIds } from "./auto-grab-rule-categories";

/** 造一个最小 Category：只需 id / active / requiredCredential。 */
function category(
  id: string,
  active: boolean,
  requiredCredential?: string,
): Category {
  return {
    id,
    active,
    sortOrder: 0,
    callOutFee: 0,
    minPhotos: 0,
    warrantyDays: 0,
    serviceFeeRate: { bps: 0, fixed: 0 },
    evidenceType: "before-after",
    ...(requiredCredential === undefined ? {} : { requiredCredential }),
  };
}

describe("qualifiedCategoryIds（#1906）", () => {
  it("active 且不要求 Credential：返回", () => {
    const categories = [category("cleaning", true)];
    expect(qualifiedCategoryIds(categories, new Set())).toEqual([
      "cleaning",
    ]);
  });

  it("active 且要求的 Credential 在集合里：返回", () => {
    const categories = [category("electrical", true, "electrician-license")];
    expect(
      qualifiedCategoryIds(
        categories,
        new Set(["electrician-license", "police-vetting"]),
      ),
    ).toEqual(["electrical"]);
  });

  it("active 但要求的 Credential 不在集合里（没申请或已过期）：不返回", () => {
    const categories = [
      category("electrical", true, "electrician-license"),
      category("cleaning", true),
    ];
    expect(qualifiedCategoryIds(categories, new Set())).toEqual(["cleaning"]);
  });

  it("停用的 Category：不返回（哪怕不要求 Credential）", () => {
    const categories = [category("cleaning", false)];
    expect(qualifiedCategoryIds(categories, new Set(["x"]))).toEqual([]);
  });

  it("停用且 Credential 已满足：也不返回（active 优先）", () => {
    const categories = [category("electrical", false, "electrician-license")];
    expect(
      qualifiedCategoryIds(categories, new Set(["electrician-license"])),
    ).toEqual([]);
  });

  it("要求的 Credential 集合为空（Worker 一张证都没有）：全部带门槛的都不返回", () => {
    const categories = [
      category("cleaning", true),
      category("electrical", true, "electrician-license"),
    ];
    expect(qualifiedCategoryIds(categories, new Set())).toEqual(["cleaning"]);
  });

  it("保持 categories 的原顺序，只挑合格的", () => {
    const categories = [
      category("electrical", true, "electrician-license"),
      category("gardening", false),
      category("cleaning", true),
      category("plumbing", true, "plumbing-license"),
    ];
    expect(
      qualifiedCategoryIds(categories, new Set(["plumbing-license"])),
    ).toEqual(["cleaning", "plumbing"]);
  });

  it("没有任何合格项：空数组", () => {
    const categories = [
      category("gardening", false),
      category("electrical", true, "electrician-license"),
    ];
    expect(qualifiedCategoryIds(categories, new Set())).toEqual([]);
  });

  it("categories 为空：空数组", () => {
    expect(qualifiedCategoryIds([], new Set(["electrician-license"]))).toEqual(
      [],
    );
  });
});

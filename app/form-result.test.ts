import { describe, expect, it } from "vitest";

import { formResultOf } from "./form-result";

describe("formResultOf：actionData 只认对象（#817、#816）", () => {
  it.each([
    { label: "空字符串", actionData: "" as unknown },
    { label: "null", actionData: null as unknown },
    { label: "undefined", actionData: undefined as unknown },
  ])("$label 按没有 action 数据处理：返回 undefined", ({ actionData }) => {
    expect(formResultOf(actionData)).toBeUndefined();
  });

  it("400 回填对象原样返回（同一个引用，key 比较才不会误判）", () => {
    const result = {
      values: { id: "x", nameEn: "X", nameZh: "叉" },
      errors: { id: "duplicate" },
    };

    expect(formResultOf(result)).toBe(result);
  });
});

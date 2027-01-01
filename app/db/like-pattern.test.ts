// LIKE 模式转义（#3805，#3736 拆 2/3）：运营 Workers 搜索的显示名匹配用
// ILIKE '%…%' ESCAPE '\'，搜索词来自 URL、不可信——`%`、`_`、`\` 必须按
// 字面匹配，不转义时一个「%」就能筛出全部有显示名的 Worker。共用恶意
// 输入用例集的接线在 app/test/malicious-inputs.test.ts，这里测具体的
// 转义形状。
import { describe, expect, it } from "vitest";

import { escapeLikePattern } from "./like-pattern";

describe("escapeLikePattern", () => {
  it("不含通配符的串原样返回（含空串与非 ASCII）", () => {
    expect(escapeLikePattern("")).toBe("");
    expect(escapeLikePattern("Aroha Ngata")).toBe("Aroha Ngata");
    expect(escapeLikePattern("王小龙")).toBe("王小龙");
    expect(escapeLikePattern("a.b*c")).toBe("a.b*c");
  });

  it("%、_、\\ 各自前面加一个反斜杠", () => {
    expect(escapeLikePattern("100%")).toBe("100\\%");
    expect(escapeLikePattern("a_b")).toBe("a\\_b");
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b");
  });

  it("多个通配符相邻、出现在首尾：每个都单独转义", () => {
    expect(escapeLikePattern("%")).toBe("\\%");
    expect(escapeLikePattern("_")).toBe("\\_");
    expect(escapeLikePattern("\\")).toBe("\\\\");
    expect(escapeLikePattern("%_\\")).toBe("\\%\\_\\\\");
    expect(escapeLikePattern("\\%_x")).toBe("\\\\\\%\\_x");
    expect(escapeLikePattern("a%%b__c")).toBe("a\\%\\%b\\_\\_c");
  });
});

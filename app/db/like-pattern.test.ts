// LIKE 模式转义（#3805，#3736 拆 2/3）：运营 Workers 搜索的显示名匹配用
// ILIKE '%…%' ESCAPE '\'，搜索词来自 URL、不可信——`%`、`_`、`\` 必须按
// 字面匹配，不转义时一个「%」就能筛出全部有显示名的 Worker。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings } from "../test/malicious-inputs";
import { escapeLikePattern } from "./like-pattern";

/** 把转义撤掉，应还原成原串（round-trip：转义多了或少了都会变红）。 */
function unescape(pattern: string): string {
  return pattern.replace(/\\(.)/gs, "$1");
}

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

  it.each(allMaliciousStrings)(
    "恶意输入 $label：不抛错，只给 %、_、\\ 加转义，撤掉转义还原成原串",
    ({ value }) => {
      const escaped = escapeLikePattern(value);
      // 去掉转义符之后与原串相同：除三种通配符外没有字符被改动
      expect(unescape(escaped)).toBe(value);
      // 每个 % / _ 前面都是转义符（含出现在开头的）
      expect(escaped.match(/[^\\][%_]|^[%_]/g)).toBeNull();
    },
  );
});

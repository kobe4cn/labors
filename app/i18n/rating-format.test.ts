import { describe, expect, it } from "vitest";

import { SUPPORTED_LANGS } from "./index";
import { formatRating } from "./rating-format";

describe("formatRating", () => {
  it("整数补齐一位小数（4 → \"4.0\"）", () => {
    expect(formatRating(4, "en")).toBe("4.0");
  });

  // 4.25 在二进制浮点里恰好可表示，4.35 是 4.3499999…——Intl 按
  // 十进制就近舍入，4.35 → "4.4" 与 toFixed 的结果不同，所以必须
  // 用 Intl 而不是 toFixed(1)。
  it("保留一位小数（4.25 → \"4.3\"、4.35 → \"4.4\"）", () => {
    expect(formatRating(4.25, "en")).toBe("4.3");
    expect(formatRating(4.35, "en")).toBe("4.4");
  });

  it.each(SUPPORTED_LANGS)("所有语言（%s）结果一致：一位小数", (lang) => {
    expect(formatRating(4, lang)).toBe("4.0");
    expect(formatRating(4.25, lang)).toBe("4.3");
    expect(formatRating(4.35, lang)).toBe("4.4");
    expect(formatRating(5, lang)).toBe("5.0");
  });
});

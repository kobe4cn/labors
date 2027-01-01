import { describe, expect, it } from "vitest";
import { withoutIds } from "./without-ids";

describe("withoutIds", () => {
  it("从文本里去掉多个 id", () => {
    expect(
      withoutIds(
        'a 00000000-0000-4000-8000-000000002500 b 11111111-1111-4111-8111-111111111111 c',
        "00000000-0000-4000-8000-000000002500",
        "11111111-1111-4111-8111-111111111111",
      ),
    ).toBe("a  b  c");
  });

  it("null / undefined / 空串跳过，文本原样返回", () => {
    expect(withoutIds("abc", null, undefined, "")).toBe("abc");
  });

  it("id 不在文本里时原样返回", () => {
    expect(
      withoutIds("abc", "00000000-0000-4000-8000-000000002500"),
    ).toBe("abc");
  });
});

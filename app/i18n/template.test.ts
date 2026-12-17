import { describe, expect, it } from "vitest";

import { fillTemplate } from "./template";

describe("fillTemplate", () => {
  it("替换多个占位符", () => {
    expect(fillTemplate("{type} expires on {date}.", { type: "WOF", date: "1 Jan" })).toBe(
      "WOF expires on 1 Jan.",
    );
  });

  it("值里的 $& 原样保留，不当作替换模式", () => {
    expect(fillTemplate("Price: {price}", { price: "$&5" })).toBe("Price: $&5");
  });

  it("同一占位符出现两次都替换", () => {
    expect(fillTemplate("{x} and {x}", { x: "a" })).toBe("a and a");
  });
});

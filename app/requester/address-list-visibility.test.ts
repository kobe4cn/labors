import { describe, expect, it } from "vitest";

import { listBottomHidden } from "./address-list-visibility";

describe("listBottomHidden", () => {
  it("列表底部正好贴着可见区下边界：不算被遮住", () => {
    expect(listBottomHidden(450, 450)).toBe(false);
  });

  it("列表底部超出可见区下边界 1px：算被遮住", () => {
    expect(listBottomHidden(451, 450)).toBe(true);
  });

  it("列表底部在可见区内：不算被遮住", () => {
    expect(listBottomHidden(300, 450)).toBe(false);
  });
});

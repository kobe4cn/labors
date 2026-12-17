import { describe, expect, it } from "vitest";
import { hiddenFromRequesterList } from "./list-visibility";

describe("hiddenFromRequesterList（#1413）", () => {
  it("paymentFailed 且已隐藏的 Job 要滤掉", () => {
    expect(
      hiddenFromRequesterList({
        status: "paymentFailed",
        hiddenAt: new Date("2026-12-17T00:00:00Z"),
      }),
    ).toBe(true);
  });

  it.each([
    { label: "paymentFailed 未隐藏", job: { status: "paymentFailed" } },
    {
      label: "open 带 hiddenAt（recover 后）",
      job: { status: "open", hiddenAt: new Date("2026-12-17T00:00:00Z") },
    },
    { label: "open 不带 hiddenAt", job: { status: "open" } },
    { label: "cancelled 不带 hiddenAt", job: { status: "cancelled" } },
  ] as const)("不滤掉：$label", ({ job }) => {
    expect(hiddenFromRequesterList(job)).toBe(false);
  });
});

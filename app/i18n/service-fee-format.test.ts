// formatServiceFeeRate 的拼接契约（#179）：bps 转百分比、固定额走
// formatNzd，拼成「5% + NZ$0.30」（默认费率 500 bps + 30 分）。
import { describe, expect, it } from "vitest";

import { formatServiceFeeRate } from "./service-fee-format";

describe("formatServiceFeeRate", () => {
  it("默认费率 500 bps + 30 分 → 5% + NZ$0.30（中英文一致）", () => {
    expect(formatServiceFeeRate({ bps: 500, fixed: 30 }, "en")).toBe(
      "5% + NZ$0.30",
    );
    expect(formatServiceFeeRate({ bps: 500, fixed: 30 }, "zh-CN")).toBe(
      "5% + NZ$0.30",
    );
  });

  it("整百分比与零值", () => {
    expect(formatServiceFeeRate({ bps: 0, fixed: 0 }, "en")).toBe(
      "0% + NZ$0.00",
    );
    expect(formatServiceFeeRate({ bps: 100, fixed: 500 }, "en")).toBe(
      "1% + NZ$5.00",
    );
    expect(formatServiceFeeRate({ bps: 2500, fixed: 125 }, "zh-CN")).toBe(
      "25% + NZ$1.25",
    );
  });

  it("非整百分比的 bps 保留小数位", () => {
    expect(formatServiceFeeRate({ bps: 275, fixed: 30 }, "en")).toBe(
      "2.75% + NZ$0.30",
    );
  });
});

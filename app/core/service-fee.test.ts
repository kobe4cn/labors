// 占位 Service Fee 费率（#5 决定：真实费率待定，调用方注入）：
// 发布页实时汇总与服务端 Marketplace 共用这一个纯函数，行为锁在这。
import { describe, expect, it } from "vitest";

import { PLACEHOLDER_SERVICE_FEE_POLICY } from "./service-fee";

describe("PLACEHOLDER_SERVICE_FEE_POLICY：按 Job 价格的 10% 向下取整", () => {
  it("15000 分（NZ$150）→ 1500 分（NZ$15）", () => {
    expect(PLACEHOLDER_SERVICE_FEE_POLICY(15000)).toBe(1500);
  });

  it("除不尽时向下取整：155 分 → 15 分", () => {
    expect(PLACEHOLDER_SERVICE_FEE_POLICY(155)).toBe(15);
  });

  it("价格为 0 时不收费：0 → 0", () => {
    expect(PLACEHOLDER_SERVICE_FEE_POLICY(0)).toBe(0);
  });
});

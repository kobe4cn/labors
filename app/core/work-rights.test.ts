// visaCoversJob 的比较规则（#2757，ADR 0023）：Time Window 结束时刻先
// 转新西兰当地日（localDayKey）再与签证到期日比，不能比 UTC 日期；公民
// / 居民没有到期日（null）自然放行；到期当天仍算覆盖（#2750 decided
// 第 4 条，与 expiresOn 同口径）。
import { describe, expect, it } from "vitest";

import { visaCoversJob } from "./work-rights";

describe("visaCoversJob（#2757）", () => {
  it("到期日 null（公民 / 居民签证）：放行", () => {
    expect(visaCoversJob(null, new Date("2090-01-02T22:00:00Z"))).toBe(true);
  });

  it("结束日等于到期日：放行（到期当天仍算覆盖）", () => {
    // 2090-01-02T22:00Z 在奥克兰是 2090-01-03（夏令时 UTC+13）。
    expect(visaCoversJob("2090-01-03", new Date("2090-01-02T22:00:00Z"))).toBe(
      true,
    );
  });

  it("结束日晚于到期日一天：拒绝", () => {
    expect(visaCoversJob("2090-01-02", new Date("2090-01-02T22:00:00Z"))).toBe(
      false,
    );
  });

  it("Time Window 结束于 UTC 当天但新西兰已是次日（12:00Z）：按次日比较", () => {
    // 2090-01-01T12:00Z 在奥克兰已是 2090-01-02（UTC+13 为 01-02 01:00，
    // 就算按标准时 UTC+12 也恰跨到 01-02 00:00）。
    const end = new Date("2090-01-01T12:00:00Z");
    expect(visaCoversJob("2090-01-01", end)).toBe(false);
    expect(visaCoversJob("2090-01-02", end)).toBe(true);
  });

  it("结束日早于到期日：放行", () => {
    expect(visaCoversJob("2090-06-30", new Date("2090-01-02T22:00:00Z"))).toBe(
      true,
    );
  });
});

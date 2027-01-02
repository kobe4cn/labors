// JobStatusChangedError / isJobStatusChangedError（#3827，CAN-024）：取消
// 时「调用方确认的状态与 Core 重读到的状态不同」的拒绝。守卫必须挡住
// 三类输入：真实例（instanceof）、resetModules 后同 name 的实例（兜底）、
// 以及绝不误判的无关错误与非 Error 值（写法同 check-in-rejected.test.ts）。
import { describe, expect, it } from "vitest";

import { JobPriceChangedError } from "./job-price-changed";
import {
  isJobStatusChangedError,
  JobStatusChangedError,
} from "./job-status-changed";

describe("JobStatusChangedError", () => {
  it("带 jobId、expectedStatus、recordedStatus 与固定 name", () => {
    const error = new JobStatusChangedError("job-1", "grabbed", "open");

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("JobStatusChangedError");
    expect(error.jobId).toBe("job-1");
    expect(error.expectedStatus).toBe("grabbed");
    expect(error.recordedStatus).toBe("open");
    // 文案只带 Job id 与两个状态（不拼别的输入）。
    expect(error.message).toBe(
      "job job-1 status changed: caller confirmed grabbed, now open",
    );
  });
});

describe("isJobStatusChangedError：instanceof 失效时按 name 兜底", () => {
  it("真实例", () => {
    expect(isJobStatusChangedError(new JobStatusChangedError("job-1", "open", "grabbed"))).toBe(
      true,
    );
  });

  // 去掉按 name 兜底这一行，这条变红。
  it("同 name 的普通 Error（vi.resetModules 后跨模块实例的场景）", () => {
    const error = new Error("unrelated");
    error.name = "JobStatusChangedError";
    expect(isJobStatusChangedError(error)).toBe(true);
  });

  it.each([
    ["无关错误", new Error("boom")],
    [
      "另一类并发落败错误 JobPriceChangedError",
      new JobPriceChangedError("job-1", 10_000, 6_000),
    ],
    ["同名前缀的其他错误类", named("JobStatusChangedErrorTypo")],
    ["非 Error 字符串", "JobStatusChangedError"],
    ["数字", 42],
    ["null", null],
    ["undefined", undefined],
    ["空对象", {}],
  ])("%s：不是状态已变", (_label, error) => {
    expect(isJobStatusChangedError(error)).toBe(false);
  });
});

/** 造一个带指定 name 的普通 Error（错误文案无关紧要）。 */
function named(name: string): Error {
  const error = new Error("unrelated");
  error.name = name;
  return error;
}

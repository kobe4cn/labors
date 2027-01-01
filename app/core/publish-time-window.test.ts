// publishTimeWindowRejection 的纯函数单测（#3754，JOB-023）：Core
// publishJob 与路由确认步骤共用的同一份时间窗规则。边界逐条锁：
// start 恰好等于 now、恰好等于最长提前量都放行，end 等于 start 拒绝。
import { describe, expect, it } from "vitest";

import {
  MAX_PUBLISH_LEAD_MS,
  publishTimeWindowRejection,
} from "./publish-time-window";

const NOW = new Date("2027-01-10T08:00:00.000Z");

describe("publishTimeWindowRejection", () => {
  it("开始时间在过去：{ start, startInPast }", () => {
    expect(
      publishTimeWindowRejection(
        {
          start: new Date(NOW.getTime() - 60 * 60 * 1000),
          end: new Date(NOW.getTime() + 60 * 60 * 1000),
        },
        NOW,
      ),
    ).toEqual({ field: "start", code: "startInPast" });
  });

  it("开始时间恰好等于 now：放行（边界）", () => {
    expect(
      publishTimeWindowRejection(
        { start: NOW, end: new Date(NOW.getTime() + 60 * 60 * 1000) },
        NOW,
      ),
    ).toBeUndefined();
  });

  it("开始时间晚于最长提前量 1ms：{ start, startTooFar }", () => {
    expect(
      publishTimeWindowRejection(
        {
          start: new Date(NOW.getTime() + MAX_PUBLISH_LEAD_MS + 1),
          end: new Date(NOW.getTime() + MAX_PUBLISH_LEAD_MS + 2),
        },
        NOW,
      ),
    ).toEqual({ field: "start", code: "startTooFar" });
  });

  it("开始时间恰好等于最长提前量：放行（边界）", () => {
    expect(
      publishTimeWindowRejection(
        {
          start: new Date(NOW.getTime() + MAX_PUBLISH_LEAD_MS),
          end: new Date(NOW.getTime() + MAX_PUBLISH_LEAD_MS + 1),
        },
        NOW,
      ),
    ).toBeUndefined();
  });

  it.each([
    { label: "end 等于 start", endOffsetMs: 0 },
    { label: "end 早于 start", endOffsetMs: -1 },
  ])("$label：{ end, endNotAfterStart }", ({ endOffsetMs }) => {
    const start = new Date(NOW.getTime() + 60 * 60 * 1000);
    expect(
      publishTimeWindowRejection(
        { start, end: new Date(start.getTime() + endOffsetMs) },
        NOW,
      ),
    ).toEqual({ field: "end", code: "endNotAfterStart" });
  });

  it("检查顺序：start 在过去时先报 startInPast，即使 end 也不晚于 start", () => {
    expect(
      publishTimeWindowRejection(
        { start: new Date(NOW.getTime() - 2000), end: new Date(NOW.getTime() - 1000) },
        NOW,
      ),
    ).toEqual({ field: "start", code: "startInPast" });
  });
});

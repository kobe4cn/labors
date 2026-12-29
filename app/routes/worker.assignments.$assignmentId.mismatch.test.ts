import { describe, expect, it } from "vitest";

import { locationMismatchTemplates } from "./worker.assignments.$assignmentId";

// 定位偏离弹框的选键（#3324）：送货单的完工凭证（targetIsDropoff）写明
// 「送达地址」，签到 / 施工单仍是「工单地址」。选键被改回固定原文案时
// 这组断言变红；文案本身由 app/i18n/distance-format.test.ts 锁。
describe("locationMismatchTemplates", () => {
  it.each([
    {
      label: "en",
      lang: "en" as const,
      dropoff: {
        meters: "Your location is about {m} m from the drop-off address. Are you on site?",
        km: "Your location is about {km} km from the drop-off address. Are you on site?",
      },
      plain: {
        meters: "Your location is about {m} m from the Job address. Are you on site?",
        km: "Your location is about {km} km from the Job address. Are you on site?",
      },
    },
    {
      label: "zh-CN",
      lang: "zh-CN" as const,
      dropoff: {
        meters: "你的定位离送达地址约 {m} 米，确认在现场吗？",
        km: "你的定位离送达地址约 {km} 公里，确认在现场吗？",
      },
      plain: {
        meters: "你的定位离工单地址约 {m} 米，确认在现场吗？",
        km: "你的定位离工单地址约 {km} 公里，确认在现场吗？",
      },
    },
  ])("$label：完工凭证（送货单）用送达地址文案，签到沿用工单地址文案", ({
    lang,
    dropoff,
    plain,
  }) => {
    expect(locationMismatchTemplates(lang, true)).toEqual(dropoff);
    expect(locationMismatchTemplates(lang, false)).toEqual(plain);
  });
});

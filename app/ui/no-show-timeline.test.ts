// No-show 时间线纯函数（#2729）：Worker / Requester / Operator 三方的
// 任务详情页共用。标签由调用方传入（各自字典翻译后的文案），函数只负责
// 节点编排与时间格式化（服务端格式化，见 app/ui/timeline.tsx 头注释）。
import { describe, expect, it } from "vitest";

import { noShowTimelineItems } from "./no-show-timeline";

// 固定时刻（NZDT +13 换算成奥克兰本地，见各注释的 en 串）。
const T_NO_SHOW = new Date("2027-01-11T20:30:00Z"); // 12 Jan 2027, 9:30 am
const T_RESOLVED = new Date("2027-01-12T21:00:00Z"); // 13 Jan 2027, 10:00 am

const LABELS = { noShow: "No-show", appealUpheld: "Appeal upheld" };

describe("noShowTimelineItems（#2729）", () => {
  it("未裁定或维持（调用方不传 overturnedAt）：只有 failed 的 No-show 节点，带判定时刻，没有申诉成立节点", () => {
    const items = noShowTimelineItems({ noShowAt: T_NO_SHOW }, "en", LABELS);

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      label: "No-show",
      state: "failed",
      time: "12 Jan 2027, 9:30 am",
    });
  });

  it("误判成立（overturnedAt 有值）：No-show 之后紧跟 done 的「申诉成立」节点，时间是裁定时刻", () => {
    const items = noShowTimelineItems(
      { noShowAt: T_NO_SHOW, overturnedAt: T_RESOLVED },
      "en",
      LABELS,
    );

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.label)).toEqual([
      "No-show",
      "Appeal upheld",
    ]);
    expect(items.map((item) => item.state)).toEqual(["failed", "done"]);
    expect(items[1].time).toBe("13 Jan 2027, 10:00 am");
  });

  it("zh-CN：标签用调用方传入的文案，时间按 zh 格式化", () => {
    const items = noShowTimelineItems(
      { noShowAt: T_NO_SHOW, overturnedAt: T_RESOLVED },
      "zh-CN",
      { noShow: "已判定 No-show", appealUpheld: "申诉成立" },
    );

    expect(items.map((item) => item.label)).toEqual([
      "已判定 No-show",
      "申诉成立",
    ]);
    expect(items[0].time).toBe("2027年1月12日 09:30");
    expect(items[1].time).toBe("2027年1月13日 10:00");
  });

  it("标签完全由调用方决定：换一组文案，节点标签跟着变（三方共用）", () => {
    const items = noShowTimelineItems(
      { noShowAt: T_NO_SHOW, overturnedAt: T_RESOLVED },
      "en",
      { noShow: "Worker marked No-show", appealUpheld: "Mark overturned" },
    );

    expect(items.map((item) => item.label)).toEqual([
      "Worker marked No-show",
      "Mark overturned",
    ]);
  });
});

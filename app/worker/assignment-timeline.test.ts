// Worker 的 Assignment 详情 Timeline 纯函数（#301）：从 Assignment 推
// 5 个节点（已抢单 → 已签到 → 已提交完工凭证 → 已验收 → 已打款），
// 7 种状态各断言节点 state 序列与时间有无（done 步带发生时刻，
// current / upcoming 不带时间），另断言标签字典序与 en / zh-CN 的
// 格式化串（NZDT +13）。rejected / disputed 的判法见 #237 上的
// sandcastle:decided 评论（选项 A）。
import { describe, expect, it } from "vitest";

import type { Assignment, AssignmentStatus } from "../core/ports";
import {
  assignmentTimeline,
  rejectionHandedToOperator,
} from "./assignment-timeline";

// 固定时刻（NZDT +13 换算成奥克兰本地，见各注释的 en 串）。
const T_GRAB = new Date("2027-01-08T20:00:00Z"); // 9 Jan 2027, 9:00 am
const T_CHECK_IN = new Date("2027-01-09T21:30:00Z"); // 10 Jan 2027, 10:30 am
const T_EVIDENCE = new Date("2027-01-10T20:15:00Z"); // 11 Jan 2027, 9:15 am
const T_ACCEPT = new Date("2027-01-11T22:00:00Z"); // 12 Jan 2027, 11:00 am

/**
 * 各状态真实推进会有的形状：grabbed 只有抢单时刻；checkedIn 起带签到；
 * rejected 的旧凭证仍在（Rework 不删数据），但凭证步不该显示它的时间；
 * evidenceSubmitted / disputed 带凭证（disputed 里那张是 Worker 重交的
 * 或第一次提交的）；accepted 带验收时刻。
 */
function assignmentIn(status: AssignmentStatus): Assignment {
  const base = {
    id: "a-1",
    jobId: "j-1",
    workerId: "worker-1",
    requesterId: "requester-1",
    grabbedAt: T_GRAB,
    variations: [],
    rejections: [],
  };
  const checkedIn = { ...base, status, checkedInAt: T_CHECK_IN };
  const evidence = {
    photoRefs: [],
    note: { text: "All done", lang: "en" },
    submittedAt: T_EVIDENCE,
  };
  switch (status) {
    case "grabbed":
      return { ...base, status };
    case "checkedIn":
      return { ...checkedIn, status };
    case "rejected":
    case "evidenceSubmitted":
    case "disputed":
      return { ...checkedIn, status, evidence, disputedAt: T_ACCEPT };
    case "accepted":
      return { ...checkedIn, status, evidence, acceptedAt: T_ACCEPT };
    case "withdrawn":
      // 签到后放弃 / 免责退出（Variation 被拒，#398 只加状态；退出时
      // 最后一条 Variation 已是 rejected，时间线不读它）。
      return { ...checkedIn, status };
  }
}

/** 只看 state 序列 / 时间有无的小工具，失败信息短。 */
function states(items: ReturnType<typeof assignmentTimeline>): string[] {
  return items.map((item) => item.state);
}

function times(items: ReturnType<typeof assignmentTimeline>): boolean[] {
  return items.map((item) => item.time !== undefined);
}

describe("assignmentTimeline：7 种状态的节点 state 与时间", () => {
  it.each([
    ["grabbed", ["done", "current", "upcoming", "upcoming", "upcoming"]],
    ["checkedIn", ["done", "done", "current", "upcoming", "upcoming"]],
    ["evidenceSubmitted", ["done", "done", "done", "current", "upcoming"]],
    // 选项 A：打回后凭证步回到 current、不带时间（旧凭证不作数）。
    ["rejected", ["done", "done", "current", "upcoming", "upcoming"]],
    // 选项 A：争议中前三个 done，「已验收」是 current（在等结论）。
    ["disputed", ["done", "done", "done", "current", "upcoming"]],
    // 前四个 done，「已打款」一律 upcoming：账本按 Worker 汇总，单张
    // 工单拿不到打款时刻。
    ["accepted", ["done", "done", "done", "done", "upcoming"]],
    // 免责退出在 Check-in 后终止（前两步 done），同 accepted 一样没有
    // current；退出时刻不在 Assignment 上，时间线不新增节点。
    ["withdrawn", ["done", "done", "upcoming", "upcoming", "upcoming"]],
  ] as const)("%s", (status, expected) => {
    // done 步带时间、current / upcoming 不带：按 state 序列同步断言时间
    // 有无，两条断言不会对不上。非送货单（isDelivery=false）。
    const expectedTimes = expected.map((state) => state === "done");
    const items = assignmentTimeline(assignmentIn(status), "en", false);

    expect(states(items)).toEqual(expected);
    expect(times(items)).toEqual(expectedTimes);
  });

  it("disputed 缺凭证时间（没有 evidence）：凭证步 done 但不带时间", () => {
    // disputed 也能从 checkedIn 的第二次打回进入（#102）：那时还没交过
    // 凭证，evidence 不存在。
    const a = assignmentIn("disputed");
    delete a.evidence;

    const items = assignmentTimeline(a, "en", false);

    expect(states(items)).toEqual([
      "done",
      "done",
      "done",
      "current",
      "upcoming",
    ]);
    expect(times(items)).toEqual([true, true, false, false, false]);
  });

  it("签到前放弃（withdrawn，没有 checkedInAt）：只有已抢单 done，没有 current", () => {
    // #631 Abandonment：Worker 抢单后、签到前放弃，同样进入 withdrawn
    //（abandonedAt 有值），但签到从没发生过，不能显示「已签到」。
    const a = assignmentIn("withdrawn");
    delete a.checkedInAt;
    a.abandonedAt = T_CHECK_IN;

    const items = assignmentTimeline(a, "en", false);

    expect(states(items)).toEqual([
      "done",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(times(items)).toEqual([true, false, false, false, false]);
    expect(items.some((item) => item.state === "current")).toBe(false);
  });
});

// #1174：打回节点（#1117）。第一次打回（Rework）在凭证步之前插「被打回」
// done 带该次 rejectedAt；第二次打回直接进 Dispute（disputedAt 等于最后
// 一次 rejectedAt）再插「已转交运营裁决」。Worker 自己发起或超时自动进
// 的 Dispute 不显示后者。
describe("assignmentTimeline：打回与转交运营裁决节点（#1174）", () => {
  const T_REJECT_1 = new Date("2027-01-10T21:00:00Z"); // 11 Jan 2027, 10:00 am

  function rejection(rejectedAt: Date) {
    return {
      reason: { text: "Not clean.", lang: "en" as const },
      photoRefs: [],
      rejectedAt,
    };
  }

  it("rejectionHandedToOperator：只有第二次打回直接进 Dispute 才为真", () => {
    // 真：打回两次、disputedAt 与最后一次 rejectedAt 同一毫秒（Core 的
    // nextAfterRejection 用同一个 now 写两个时刻）。
    const handed = assignmentIn("disputed");
    handed.rejections = [rejection(T_REJECT_1), rejection(T_ACCEPT)];
    handed.disputedAt = T_ACCEPT;
    expect(rejectionHandedToOperator(handed)).toBe(true);

    // 假一侧：Worker 发起的 Dispute（只打回过一次）；rejections 不够两条；
    // 两条但 disputedAt 与最后一次 rejectedAt 不同（超时自动进）；没进过
    // Dispute 的状态。
    const workerRaised = assignmentIn("disputed");
    workerRaised.rejections = [rejection(T_REJECT_1)];
    workerRaised.disputedAt = T_ACCEPT;
    expect(rejectionHandedToOperator(workerRaised)).toBe(false);

    const notDisputed = assignmentIn("rejected");
    notDisputed.rejections = [rejection(T_REJECT_1)];
    expect(rejectionHandedToOperator(notDisputed)).toBe(false);

    const autoAfterTimeout = assignmentIn("disputed");
    autoAfterTimeout.rejections = [
      rejection(T_REJECT_1),
      rejection(T_EVIDENCE),
    ];
    autoAfterTimeout.disputedAt = T_ACCEPT;
    expect(rejectionHandedToOperator(autoAfterTimeout)).toBe(false);

    const noDisputeTime = assignmentIn("disputed");
    noDisputeTime.rejections = [rejection(T_REJECT_1), rejection(T_ACCEPT)];
    delete noDisputeTime.disputedAt;
    expect(rejectionHandedToOperator(noDisputeTime)).toBe(false);
  });

  it("没被打回过：仍是 5 个节点，不含两个新节点（en）", () => {
    const items = assignmentTimeline(assignmentIn("evidenceSubmitted"), "en", false);

    expect(items.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
  });

  it("打回一次（rejected）：6 个节点，第 3 个是「被打回」done 带该次 rejectedAt（en）", () => {
    const a = assignmentIn("rejected");
    a.disputedAt = undefined;
    a.rejections = [rejection(T_REJECT_1)];

    const items = assignmentTimeline(a, "en", false);

    expect(items.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Sent back",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
    expect(states(items)).toEqual([
      "done",
      "done",
      "done",
      "current",
      "upcoming",
      "upcoming",
    ]);
    expect(items[2].state).toBe("done");
    // 打回时刻取最近一次的 rejectedAt，en 按奥克兰本地（NZDT +13）。
    expect(items[2].time).toBe("11 Jan 2027, 10:00 am");
  });

  it("打回一次后 Worker 重交（evidenceSubmitted）：仍有「被打回」（zh-CN）", () => {
    const a = assignmentIn("evidenceSubmitted");
    a.rejections = [rejection(T_REJECT_1)];

    const items = assignmentTimeline(a, "zh-CN", false);

    expect(items.map((item) => item.label)).toEqual([
      "已抢单",
      "已签到",
      "被打回",
      "已提交完工凭证",
      "已验收",
      "已打款",
    ]);
    // zh-CN 时间用年月日 + 24 小时制。
    expect(items[2].time).toBe("2027年1月11日 10:00");
  });

  it("打回两次直接进 Dispute：7 个节点，「被打回」后是「已转交运营裁决」（en）", () => {
    const a = assignmentIn("disputed");
    a.rejections = [rejection(T_REJECT_1), rejection(T_ACCEPT)];
    a.disputedAt = T_ACCEPT;

    const items = assignmentTimeline(a, "en", false);

    expect(items.map((item) => item.label)).toEqual([
      "Grabbed",
      "Checked in",
      "Sent back",
      "Referred to Operator for a decision",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
    expect(items[2].state).toBe("done");
    expect(items[3].state).toBe("done");
    expect(items[3].time).toBe("12 Jan 2027, 11:00 am");
    // 原 5 个节点的 state 判法不变：disputed 的凭证步 done、「已验收」current。
    expect(states(items)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
      "current",
      "upcoming",
    ]);
  });

  it("打回一次后 Worker 发起 Dispute：有「被打回」，没有「已转交运营裁决」", () => {
    // 夹具的 disputed disputedAt 是 T_ACCEPT，晚于 T_REJECT_1 的打回：
    // 不是打回直接带进的 Dispute。
    const a = assignmentIn("disputed");
    a.rejections = [rejection(T_REJECT_1)];

    const items = assignmentTimeline(a, "en", false);

    const sentBack = items.filter((item) => item.label === "Sent back");
    expect(sentBack).toHaveLength(1);
    expect(items.map((item) => item.label)).not.toContain(
      "Referred to Operator for a decision",
    );
    expect(items).toHaveLength(6);
  });

  it("rejections 够两条但 disputedAt 不是最后一次 rejectedAt：不显示「已转交运营裁决」", () => {
    // 打回两次后 Worker 重交、之后超时自动进 Dispute：disputedAt 与
    // 最后一次 rejectedAt 不同一时刻。
    const a = assignmentIn("disputed");
    a.rejections = [rejection(T_REJECT_1), rejection(T_EVIDENCE)];
    a.disputedAt = T_ACCEPT;

    const items = assignmentTimeline(a, "en", false);

    const sentBack = items.filter((item) => item.label === "Sent back");
    expect(sentBack).toHaveLength(1);
    expect(items.map((item) => item.label)).not.toContain(
      "Referred to Operator for a decision",
    );
    expect(items).toHaveLength(6);
  });
});

describe("assignmentTimeline：标签与格式化串", () => {
  it("非送货单：5 个节点的标签按状态字典取（zh-CN）", () => {
    const items = assignmentTimeline(assignmentIn("grabbed"), "zh-CN", false);

    expect(items.map((item) => item.label)).toEqual([
      "已抢单",
      "已签到",
      "已提交完工凭证",
      "已验收",
      "已打款",
    ]);
  });

  // #1060（decided，选项 A）：送货单第 2 个节点是步骤名，任何状态
  //（含 upcoming / current）都用取货文案，不按状态切换。
  it("送货单：第 2 个节点任何状态都是取货文案，其余节点不变（en）", () => {
    // grabbed：第 2 个节点是 current（还没取货）。
    const grabbed = assignmentTimeline(assignmentIn("grabbed"), "en", true);
    expect(grabbed.map((item) => item.label)).toEqual([
      "Grabbed",
      "Picked up",
      "Evidence submitted",
      "Accepted",
      "Paid out",
    ]);
    // accepted：第 2 个节点已 done（取货完成）。
    const accepted = assignmentTimeline(assignmentIn("accepted"), "en", true);
    expect(accepted[1].label).toBe("Picked up");
  });

  it("送货单：zh-CN 第 2 个节点是「已取货」，非送货单仍是「已签到」", () => {
    const delivery = assignmentTimeline(assignmentIn("grabbed"), "zh-CN", true);
    expect(delivery[1].label).toBe("已取货");
    // 非送货对照：同状态同语言只有第 2 个节点不同。
    const plain = assignmentTimeline(assignmentIn("grabbed"), "zh-CN", false);
    expect(plain[1].label).toBe("已签到");
  });

  it("accepted 的四个 done 时间：en 按奥克兰本地（NZDT +13）", () => {
    const items = assignmentTimeline(assignmentIn("accepted"), "en", false);

    expect(items.map((item) => item.time)).toEqual([
      "9 Jan 2027, 9:00 am",
      "10 Jan 2027, 10:30 am",
      "11 Jan 2027, 9:15 am",
      "12 Jan 2027, 11:00 am",
      undefined,
    ]);
  });

  it("checkedIn 的两个 done 时间：zh-CN 用年月日 + 24 小时制", () => {
    const items = assignmentTimeline(assignmentIn("checkedIn"), "zh-CN", false);

    expect(items.map((item) => item.time)).toEqual([
      "2027年1月9日 09:00",
      "2027年1月10日 10:30",
      undefined,
      undefined,
      undefined,
    ]);
  });
});
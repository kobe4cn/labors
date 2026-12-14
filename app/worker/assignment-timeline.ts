// Worker 的 Assignment 详情 Timeline（#301，design-system/labors/pages/
// worker.md「Assignment 详情」）：5 个节点按已抢单 → 已签到 → 已提交完工
// 凭证 → 已验收 → 已打款，从 Assignment 的状态与各步发生时刻推出来。
// 送货类的第 2 个节点是取货（Check-in 在取货点发生，#1060）：任何状态
// 都用「Picked up / 已取货」（decided，选项 A——节点是步骤名，同一张
// 单前后一致），由调用方传 isDelivery。
// 放 app/worker/ 的理由同 assignment-list.ts（ADR 0005：core 保持领域
// 核心，页面展示逻辑是展示层关注点）。
// done 节点带发生时刻，在服务端就格式化成串——组件里不格式化 Date
//（SSR 与客户端的时区 / 语言不同会水合不一致，app/ui/timeline.tsx 头注释）。
// rejected / disputed 的节点判法见 #237 上的 sandcastle:decided 评论
//（选项 A）：打回后凭证步回到 current、不带时间（旧凭证不作数，轮到
// Worker 重交）；争议中前三个 done，「已验收」是 current（在等结论）。
// #1174：打回过的单在凭证步之前多插两个节点——「被打回」（done，时间
// 取最近一次 rejectedAt）和「已转交运营裁决」（done，时间取 disputedAt，
// 仅当 Dispute 是第二次打回直接带进的：disputedAt 与最后一次 rejectedAt
// 同一毫秒；Worker 发起或超时自动进的不显示，判定见
// rejectionHandedToOperator）。
// 「已打款」一律 upcoming、不带时间：Payout 按 Worker 汇总（账本记到
// Worker 名下），单张工单拿不到打款时刻，不读账本去推断。
import type { Assignment, AssignmentStatus } from "../core/ports";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import type { TimelineItem } from "../ui/timeline";

const STEP_LABEL_KEYS = [
  "common.status.grabbed",
  "common.status.checkedIn",
  "common.status.evidenceSubmitted",
  "common.status.accepted",
  "common.status.paidOut",
] as const;

// #1174 的两个额外节点插在凭证步之前：第一次打回插「被打回」；第二次
// 打回直接进 Dispute 再插「已转交运营裁决」（见文件头注释）。
const REJECTED_LABEL_KEY = "common.status.rejectedByRequester" as const;
const HANDED_TO_OPERATOR_LABEL_KEY = "common.status.handedToOperator" as const;

/**
 * 这次 Dispute 是不是「第二次打回直接带进」的（#1174）：Core 的
 * nextAfterRejection 进 Dispute 时用同一个 now 写 disputedAt 与这次的
 * rejectedAt，所以两者同一毫秒即打回直接转入；Worker 发起（打回之后
 * 才提）或 48 小时超时自动进（disputedAt 晚于最后一次 rejectedAt）的
 * 都不等。Date 按毫秒比，不能比对象引用。
 */
export function rejectionHandedToOperator(assignment: Assignment): boolean {
  if (assignment.status !== "disputed") return false;
  const lastRejection = assignment.rejections.at(-1);
  if (assignment.rejections.length < 2 || lastRejection === undefined) {
    return false;
  }
  return (
    assignment.disputedAt !== undefined &&
    assignment.disputedAt.getTime() === lastRejection.rejectedAt.getTime()
  );
}

/**
 * 各状态推到第几步：done 是已完成的前几步（1 = 只有已抢单），current
 * 是当前步（accepted 没有——验收之后没有「下一步」，只剩等打款）。
 * checkedIn 与 rejected 都是前两步 done、第三步 current，差别只在
 * rejected 的凭证步不该带时间（见上）；evidenceSubmitted 与 disputed
 * 的差别也只在 disputed 的凭证可能根本没交过。withdrawn 是另一个终态
 * （两个来源：签到前 Abandonment、签到后放弃 / 免责退出），同 accepted
 * 一样没有 current；签到后放弃 / 免责退出的时刻只记在最后一条 Variation
 * 上（Assignment 本身没有字段），时间线不新增节点。
 */
const STATUS_STEPS: Record<
  AssignmentStatus,
  { done: number; current?: number }
> = {
  grabbed: { done: 1, current: 1 },
  checkedIn: { done: 2, current: 2 },
  evidenceSubmitted: { done: 3, current: 3 },
  rejected: { done: 2, current: 2 },
  disputed: { done: 3, current: 3 },
  accepted: { done: 4 },
  withdrawn: { done: 2 },
};

/** done 节点各步的发生时刻（缺字段时该步 done 但不带时间）。 */
function stepTimes(assignment: Assignment): Array<Date | undefined> {
  return [
    assignment.grabbedAt,
    assignment.checkedInAt,
    assignment.evidence?.submittedAt,
    assignment.acceptedAt,
  ];
}

export function assignmentTimeline(
  assignment: Assignment,
  lang: Lang,
  isDelivery: boolean,
): TimelineItem[] {
  const { done, current } = STATUS_STEPS[assignment.status];
  // 签到前 Abandonment 进入的 withdrawn（#631）没有 checkedInAt：签到
  // 从没发生过，只有第一步 done。判定用 checkedInAt 而不是 abandonedAt
  //（签到后放弃也有 abandonedAt，那种情况维持前两步 done）。
  const preCheckInWithdrawn =
    assignment.status === "withdrawn" && assignment.checkedInAt === undefined;
  const doneSteps = preCheckInWithdrawn ? 1 : done;
  const times = stepTimes(assignment);
  const steps: TimelineItem[] = STEP_LABEL_KEYS.map((key, index) => {
    let state: TimelineItem["state"] = "upcoming";
    if (index < doneSteps) state = "done";
    else if (index === current) state = "current";
    const time = index < doneSteps ? times[index] : undefined;
    return {
      // 第 2 个节点（index 1）是 Check-in：送货类换成取货文案。取货的
      // index 判断必须在插入前的 5 节点数组上做，插入后 index 会错位。
      label: t(
        lang,
        isDelivery && index === 1 ? "common.status.pickedUp" : key,
      ),
      state,
      time: time ? formatDateTime(time, lang) : undefined,
    };
  });
  // 打回过的单在凭证步之前插「被打回」（done 带最近一次 rejectedAt）：
  // 打回后重交凭证时，节点顺序与实际发生顺序一致（#1174 decided 选项 A）。
  const lastRejection = assignment.rejections.at(-1);
  if (lastRejection !== undefined) {
    steps.splice(2, 0, {
      label: t(lang, REJECTED_LABEL_KEY),
      state: "done",
      time: formatDateTime(lastRejection.rejectedAt, lang),
    });
    if (rejectionHandedToOperator(assignment)) {
      steps.splice(3, 0, {
        label: t(lang, HANDED_TO_OPERATOR_LABEL_KEY),
        state: "done",
        time: assignment.disputedAt
          ? formatDateTime(assignment.disputedAt, lang)
          : undefined,
      });
    }
  }
  return steps;
}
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
// rejected / disputed 的节点方案见 #1288 上的 sandcastle:decided 评论
//（取代 #237、#1174 的选项 A）：
// - 「被打回」（done，时间取最近一次 rejectedAt）按时间先后放：凭证的
//   submittedAt 不晚于最近一次打回（打回的就是这一版凭证）时放在凭证
//   节点之后；凭证晚于打回（打回后重交）时放在凭证节点之前。第二次打回
//   直接进 Dispute 时紧跟一个「已转交运营裁决」（done，时间取 disputedAt；
//   disputedAt 与最后一次 rejectedAt 同一毫秒才算，Worker 发起或超时
//   自动进的不显示，判定见 rejectionHandedToOperator）。
// - rejected：凭证步 done（带上一版凭证的提交时刻），打回之后加「返工
//   待提交」作 current，「已验收」「已打款」upcoming。
// - disputed：凭证步 done（没交过凭证时不带时间），打回相关节点之后、
//   「已验收」之前加「Dispute 中」作 current，「已验收」「已打款」upcoming。
//   Dispute 已结案（资金类裁决经财务确认，#2150）的不在此列：调用方把
//   记录的 resolvedAt 传进来（判定与同页裁决卡共用 workerDisputeView
//   的口径），结案节点换成「已结案」done 带结案时刻、去掉「已验收」
//   「已打款」——裁决确认后不会写 acceptedAt，全退 Requester 的单也
//   没有 Worker 打款，留着 upcoming 会误导；时间线不读账本。
// current 节点一律不带时间（现有惯例）。
// 「已打款」一律 upcoming、不带时间：Payout 按 Worker 汇总（账本记到
// Worker 名下），单张工单拿不到打款时刻，不读账本去推断。
import type { Assignment, AssignmentStatus } from "../core/ports";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { noShowTimelineItems } from "../ui/no-show-timeline";
import type { TimelineItem } from "../ui/timeline";

const STEP_LABEL_KEYS = [
  "common.status.grabbed",
  "common.status.checkedIn",
  "common.status.evidenceSubmitted",
  "common.status.accepted",
  "common.status.paidOut",
] as const;

// 打回相关的额外节点与 rejected / disputed 的 current 节点（见文件头注释）。
const REJECTED_LABEL_KEY = "common.status.rejectedByRequester" as const;
const HANDED_TO_OPERATOR_LABEL_KEY = "common.status.handedToOperator" as const;
const REWORK_PENDING_LABEL_KEY = "common.status.reworkPending" as const;
const DISPUTED_LABEL_KEY = "common.status.disputed" as const;
// 结案节点（#2150）与 Dispute 结案徽章（#2163）共用同一个键：同一个
// 状态全站一个文案，不另立「争议已结案」之类的近义键。
const DISPUTE_RESOLVED_LABEL_KEY = "common.status.disputeResolved" as const;
// No-show 节点（#2550）：文案放 worker 字典，不进 common 的状态文案——
// 标题旁的徽章仍是 withdrawn（#2550 decided 选 A）。误判成立后的
//「申诉成立」节点（#2729）同放 worker 字典。
const NO_SHOW_LABEL_KEY = "worker.assignment.noShow.timelineNode" as const;
const NO_SHOW_APPEAL_UPHELD_LABEL_KEY =
  "worker.assignment.noShow.timelineNode.appealUpheld" as const;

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
 * 各状态在原 5 个主线节点上推到第几步：done 是已完成的前几步（1 = 只有
 * 已抢单），current 是当前步。accepted 没有 current——验收之后没有「下
 * 一步」，只剩等打款。rejected / disputed 的主线节点里也没有 current：
 * 前三步 done，current 是另插的「返工待提交」/「Dispute 中」（见文件头
 * 注释）。withdrawn 是另一个终态（两个来源：签到前 Abandonment、签到后
 * 放弃 / 免责退出），同 accepted 一样没有 current；签到后放弃 / 免责退出
 * 的时刻只记在最后一条 Variation 上（Assignment 本身没有字段），时间线
 * 不新增节点。
 */
const STATUS_STEPS: Record<
  AssignmentStatus,
  { done: number; current?: number }
> = {
  grabbed: { done: 1, current: 1 },
  checkedIn: { done: 2, current: 2 },
  evidenceSubmitted: { done: 3, current: 3 },
  rejected: { done: 3 },
  disputed: { done: 3 },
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
  // Dispute 已结案的时刻（DisputeRecord.resolvedAt，#2150）。只认资金类
  // 裁决财务确认的口径由调用方（loader 的 workerDisputeView）把关；只
  // 提交未确认、Rework 都没有值，走下面的「Dispute 中」current。
  disputeResolvedAt?: Date,
  // No-show 误判成立的裁定时刻（#2729，DisputeRecord.resolvedAt）。只在
  // noShowVerdict = noShowOverturned 时由调用方传入；维持裁定或未裁定
  // 不传，时间线照旧只有 No-show 节点。节点编排共用 noShowTimelineItems
  //（Requester / Operator 的子票直接复用）。
  noShowOverturnedAt?: Date,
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
  // No-show（#2547 判定，#2550 展示，#2663 收尾）：签到前被到期规则判定，
  // 与 abandonedAt 互斥，不会和放弃、打回节点同时出现。单子到此终止，
  // 只留「已抢单」和带判定时刻的 failed 节点，后面没走到的主线节点不再
  // 显示；提前返回，避免和下面按 index 插入的节点逻辑互相错位。
  if (assignment.noShowAt !== undefined) {
    return [
      steps[0],
      ...noShowTimelineItems(
        {
          noShowAt: assignment.noShowAt,
          overturnedAt: noShowOverturnedAt,
        },
        lang,
        {
          noShow: t(lang, NO_SHOW_LABEL_KEY),
          appealUpheld: t(lang, NO_SHOW_APPEAL_UPHELD_LABEL_KEY),
        },
      ),
    ];
  }
  // 主线之外另插的节点按顺序收集，一次插进凭证节点（index 2）之前或之后。
  const extra: TimelineItem[] = [];
  const lastRejection = assignment.rejections.at(-1);
  const submittedAt = assignment.evidence?.submittedAt;
  const rejectionAfterEvidence =
    lastRejection !== undefined &&
    submittedAt !== undefined &&
    submittedAt.getTime() <= lastRejection.rejectedAt.getTime();
  if (lastRejection !== undefined) {
    extra.push({
      label: t(lang, REJECTED_LABEL_KEY),
      state: "done",
      time: formatDateTime(lastRejection.rejectedAt, lang),
    });
    if (rejectionHandedToOperator(assignment)) {
      extra.push({
        label: t(lang, HANDED_TO_OPERATOR_LABEL_KEY),
        state: "done",
        time: assignment.disputedAt
          ? formatDateTime(assignment.disputedAt, lang)
          : undefined,
      });
    }
  }
  // 返工待提交 / Dispute 中排在打回节点之后、「已验收」之前。打回在凭证
  // 之前（打回后重交）只会出现在 evidenceSubmitted 或重交后才进的
  // Dispute：那时 current 节点要在凭证之后，所以分开插。
  let statusNode: TimelineItem | undefined;
  // 已结案的 disputed 单（#2150）：结案节点 done 带时刻，不是 current。
  const disputeResolved =
    assignment.status === "disputed" && disputeResolvedAt !== undefined;
  if (assignment.status === "rejected") {
    statusNode = { label: t(lang, REWORK_PENDING_LABEL_KEY), state: "current" };
  } else if (disputeResolved) {
    statusNode = {
      label: t(lang, DISPUTE_RESOLVED_LABEL_KEY),
      time: formatDateTime(disputeResolvedAt, lang),
      state: "done",
    };
  } else if (assignment.status === "disputed") {
    statusNode = { label: t(lang, DISPUTED_LABEL_KEY), state: "current" };
  }
  if (rejectionAfterEvidence) {
    if (statusNode) extra.push(statusNode);
    steps.splice(3, 0, ...extra);
  } else {
    steps.splice(2, 0, ...extra);
    if (statusNode) steps.splice(3 + extra.length, 0, statusNode);
  }
  // 已结案时去掉末尾的「已验收」「已打款」（#2150）：上面所有插入都在
  // 「已验收」之前，这两个主线节点总在数组最后两个位置。
  if (disputeResolved) {
    steps.splice(steps.length - 2, 2);
  }
  return steps;
}

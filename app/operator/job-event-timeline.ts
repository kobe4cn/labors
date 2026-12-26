// 运营 Job 详情页「事件记录」（UAT R4 G2-b，#2821/#2824）的事件编排：把
// 一张 Job 全部 Assignment 上的关键时刻（Grab、Check-in、完工凭证、放弃、
// No-show、No-show 撤销）与 Job 级的重新放出、取消合成一条按时间正序的
// 时间线。纯函数、不读库：定位核对视图、撤销时刻与账本分录由调用方
//（job-detail.ts 的 loadOperatorJobDetail）先取好传入——定位视图只带
// 距离档、不带坐标（ADR 0017）；事件里也只放 workerId，Worker 名由路由
// loader 用 loadUserNames 批量取后再下发。assignments 须是本 Job 的
//（调用方过滤）。
import type { LedgerEntry } from "../core/ledger";
import { currentAssignmentForJob } from "../core/marketplace/shared";
import { noShowAutoCancelAt } from "../core/no-show-auto-cancel";
import type { Assignment, Job } from "../core/ports";
import {
  abandonmentSeverity,
  type AbandonmentSeverity,
} from "../core/reliability";
import {
  expiredRefundAmounts,
  postGrabCancelAmounts,
} from "../requester/cancel-settlement";
import type { Cents } from "../core/money";
import type { LocationCheckView } from "./dispute-evidence";

/** 事件种类；同一时刻并列时按票面列出的顺序排（见 KIND_ORDER）。 */
export type OperatorJobEventKind =
  | "grab"
  | "checkIn"
  | "evidence"
  | "abandon"
  | "noShow"
  | "noShowOverturned"
  | "reopened"
  | "cancel";

/** 取消事件的资金结果（#2824，从账本推导）：退给 Requester 的金额与
 * 付给 Worker 的 Call-out Fee（没有则 0，页面不显示该段）。 */
type CancelMoney = {
  refundCents: Cents;
  callOutCents: Cents;
  /** Grab 前取消 / No-show 取消：Job 价格与 Service Fee 全退（ADR 0022）。 */
  fullRefund: boolean;
};

/**
 * 事件记录的一行（服务端视图）：按种类区分字段，坐标与名字都不进
 * 这里。重新放出是 Job 级事件，没有 workerId；Check-in 与完工凭证带
 * 该相的定位核对视图（没有时无此键，页面显示占位）。取消事件（#2824）
 * 的时刻从账本推导，一条匹配分录都没有（脏数据）时 at 为 null，页面
 * 显示「时间未记录」；按 by 区分是否带 workerId（只有免责退出带）。
 */
export type OperatorJobEvent =
  | { at: Date; kind: "grab"; workerId: string; autoGrab?: boolean }
  | { at: Date; kind: "checkIn"; workerId: string; location?: LocationCheckView }
  | { at: Date; kind: "evidence"; workerId: string; location?: LocationCheckView }
  | {
      at: Date;
      kind: "abandon";
      workerId: string;
      abandonSeverity: AbandonmentSeverity;
    }
  | { at: Date; kind: "noShow"; workerId: string }
  | { at: Date; kind: "noShowOverturned"; workerId: string }
  | { at: Date; kind: "reopened" }
  | ({ at: Date | null; kind: "cancel"; by: "requester" | "system" } & CancelMoney)
  | ({ at: Date | null; kind: "cancel"; by: "worker"; workerId: string } & CancelMoney);

/** 一条 Assignment 的两个定位核对视图（没做的相无此键）。 */
export type AssignmentLocationViews = {
  checkIn?: LocationCheckView;
  evidence?: LocationCheckView;
};

/** 同一时刻的并列顺序：照票面列出的顺序（Grab 最先、取消最后）。 */
const KIND_ORDER: Record<OperatorJobEventKind, number> = {
  grab: 0,
  checkIn: 1,
  evidence: 2,
  abandon: 3,
  noShow: 4,
  noShowOverturned: 5,
  reopened: 6,
  cancel: 7,
};

/** 取消会写的账本分录 memo（精确匹配）：Grab 后取消与免责退出写前两种
 *（callOutSettlementEntries，金额为 0 的那笔不写），Grab 前取消与
 * No-show 取消写后三种（refundEntriesForJob，支付手续费随整单退款一起
 * 退，ADR 0033）。放弃退款的 memo 是
 * "Refund Secured Amount (Abandonment)"，不在这组里——它不是取消。 */
const POST_GRAB_CANCEL_MEMOS = ["Refund", "Call-out Fee"] as const;
const FULL_REFUND_MEMOS = [
  "Refund Secured Amount",
  "Refund Service Fee",
  "Refund Payment Fee",
] as const;

/** 本 Job 账本里 memos 中的最后一条分录的时刻（按数组顺序，同 seq；
 * FakeClock 不走时 at 相同，不能按 at 比）。一条都没有时 undefined。 */
function lastEntryAt(
  jobId: string,
  ledger: readonly LedgerEntry[],
  memos: readonly string[],
): Date | undefined {
  let at: Date | undefined;
  for (const entry of ledger) {
    if (entry.jobId === jobId && memos.includes(entry.memo)) {
      at = entry.at;
    }
  }
  return at;
}

/**
 * 取消方（#2824）：最后一条 Assignment（currentAssignmentForJob 的口径，
 * 含 withdrawn——取消与免责退出都把 Assignment 置为 withdrawn 且不写
 * abandonedAt）的最后一条 Variation 带 withdrawnAt 时是 Worker 免责
 * 退出；否则判过 No-show、取消时刻到了自动取消时限（noShowAutoCancelAt，
 * #2553）时是系统自动取消；其余都是 Requester（No-show 后、截止前
 * Requester 手动取消也在这里——资金结果同为全额退款，ADR 0022）。
 * at 未知（脏数据）时无从比时刻，按 Requester。
 */
function cancelBy(
  assignments: readonly Assignment[],
  job: Pick<Job, "id" | "timeWindow">,
  at: Date | null,
): { by: "requester" | "system" } | { by: "worker"; workerId: string } {
  const current = currentAssignmentForJob(assignments, job.id);
  if (current?.variations.at(-1)?.withdrawnAt !== undefined) {
    return { by: "worker", workerId: current.workerId };
  }
  if (
    current?.noShowAt !== undefined &&
    at !== null &&
    at.getTime() >= noShowAutoCancelAt(current.noShowAt, job).getTime()
  ) {
    return { by: "system" };
  }
  return { by: "requester" };
}

/**
 * 已取消 Job 的「取消」事件（#2824，UAT R4 G2-b 2/2）：谁取消、何时、
 * 资金结果，全部从账本与 Assignment 推导（不加字段、不加迁移）。资金
 * 分两条路径，与写账一一对应：
 * - Grab 后取消与免责退出（callOutSettlementEntries）：Refund +
 *   Call-out Fee，按 postGrabCancelAmounts 取数，Service Fee 不退
 *  （ADR 0004）；
 * - Grab 前取消与 No-show 取消（refundEntriesForJob）：整单退款，按
 *   expiredRefundAmounts 取数——它取各种 memo 各自的最后一条，降价写
 *   的同 memo 分录不会混进来；价格与 Service Fee 全退（ADR 0022），
 *   支付手续费也退（ADR 0033），退款金额按三项合计（#2996）。
 * 一条匹配分录都没有的已取消单（脏数据兜底）：at 为 null、金额为 0。
 */
function cancelEvent(
  job: Pick<Job, "id" | "timeWindow">,
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
): Extract<OperatorJobEvent, { kind: "cancel" }> {
  const postGrab = postGrabCancelAmounts(job.id, ledger);
  const hasPostGrab =
    postGrab.refundCents > 0 || postGrab.callOutFeeCents > 0;
  const expired = expiredRefundAmounts(job.id, ledger);
  let at: Date | null = null;
  let money: CancelMoney = { refundCents: 0, callOutCents: 0, fullRefund: false };
  if (hasPostGrab) {
    at = lastEntryAt(job.id, ledger, POST_GRAB_CANCEL_MEMOS) ?? null;
    money = {
      refundCents: postGrab.refundCents,
      callOutCents: postGrab.callOutFeeCents,
      fullRefund: false,
    };
  } else if (expired !== null) {
    at = lastEntryAt(job.id, ledger, FULL_REFUND_MEMOS) ?? null;
    money = {
      refundCents:
        expired.jobPriceCents + expired.serviceFeeCents + expired.paymentFeeCents,
      callOutCents: 0,
      fullRefund: true,
    };
  }
  const by = cancelBy(assignments, job, at);
  if (by.by === "worker") {
    return {
      at,
      kind: "cancel",
      by: "worker",
      workerId: by.workerId,
      ...money,
    };
  }
  return { at, kind: "cancel", by: by.by, ...money };
}

export function jobEventTimeline(
  job: Pick<Job, "id" | "status" | "reopenedAt" | "timeWindow">,
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
  overturnedAtById: ReadonlyMap<string, Date>,
  locationViews: ReadonlyMap<string, AssignmentLocationViews>,
): OperatorJobEvent[] {
  const events: OperatorJobEvent[] = [];
  for (const a of assignments) {
    const views = locationViews.get(a.id);
    // 自动 Grab 的成交时刻与 grabbedAt 同一笔转移写入，取它并标注；
    // 手动 Grab 只有 grabbedAt。
    events.push({
      at: a.autoGrabbedAt ?? a.grabbedAt,
      kind: "grab",
      workerId: a.workerId,
      ...(a.autoGrabbedAt !== undefined ? { autoGrab: true } : {}),
    });
    if (a.checkedInAt !== undefined) {
      events.push({
        at: a.checkedInAt,
        kind: "checkIn",
        workerId: a.workerId,
        ...(views?.checkIn !== undefined ? { location: views.checkIn } : {}),
      });
    }
    if (a.evidence !== undefined) {
      events.push({
        at: a.evidence.submittedAt,
        kind: "evidence",
        workerId: a.workerId,
        ...(views?.evidence !== undefined ? { location: views.evidence } : {}),
      });
    }
    if (a.abandonedAt !== undefined) {
      events.push({
        at: a.abandonedAt,
        kind: "abandon",
        workerId: a.workerId,
        abandonSeverity: abandonmentSeverity(a.abandonedAt, job.timeWindow.start),
      });
    }
    if (a.noShowAt !== undefined) {
      events.push({ at: a.noShowAt, kind: "noShow", workerId: a.workerId });
    }
    const overturnedAt = overturnedAtById.get(a.id);
    if (overturnedAt !== undefined) {
      events.push({
        at: overturnedAt,
        kind: "noShowOverturned",
        workerId: a.workerId,
      });
    }
  }
  if (job.reopenedAt !== undefined) {
    events.push({ at: job.reopenedAt, kind: "reopened" });
  }
  if (job.status === "cancelled") {
    events.push(cancelEvent(job, assignments, ledger));
  }
  return events.sort((a, b) => {
    // at 未知的取消（脏数据）不参与时刻排序，固定排最后：取消本来就是
    // 这张单的最后一个事件，只是时刻没记上。
    if (a.at === null || b.at === null) {
      if (a.at === null && b.at === null) {
        return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      }
      return a.at === null ? 1 : -1;
    }
    return (
      a.at.getTime() - b.at.getTime() || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    );
  });
}

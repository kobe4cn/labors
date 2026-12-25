// 运营 Job 详情页「事件记录」（UAT R4 G2-b，#2821）的事件编排：把一张 Job
// 全部 Assignment 上的关键时刻（Grab、Check-in、完工凭证、放弃、No-show、
// No-show 撤销）与 Job 级的重新放出时刻合成一条按时间正序的时间线。
// 纯函数、不读库：定位核对视图与撤销时刻由调用方（job-detail.ts 的
// loadOperatorJobDetail）先算好传入——定位视图只带距离档、不带坐标
//（ADR 0017）；事件里也只放 workerId，Worker 名由路由 loader 用
// loadUserNames 批量取后再下发。assignments 须是本 Job 的（调用方过滤）。
import type { Assignment, Job } from "../core/ports";
import {
  abandonmentSeverity,
  type AbandonmentSeverity,
} from "../core/reliability";
import type { LocationCheckView } from "./dispute-evidence";

/** 事件种类；同一时刻并列时按票面列出的顺序排（见 KIND_ORDER）。 */
export type OperatorJobEventKind =
  | "grab"
  | "checkIn"
  | "evidence"
  | "abandon"
  | "noShow"
  | "noShowOverturned"
  | "reopened";

/**
 * 事件记录的一行（服务端视图）：按种类区分字段，坐标与名字都不进
 * 这里。重新放出是 Job 级事件，没有 workerId；Check-in 与完工凭证带
 * 该相的定位核对视图（没有时无此键，页面显示占位）。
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
  | { at: Date; kind: "reopened" };

/** 一条 Assignment 的两个定位核对视图（没做的相无此键）。 */
export type AssignmentLocationViews = {
  checkIn?: LocationCheckView;
  evidence?: LocationCheckView;
};

/** 同一时刻的并列顺序：照票面列出的顺序（Grab 最先、重新放出最后）。 */
const KIND_ORDER: Record<OperatorJobEventKind, number> = {
  grab: 0,
  checkIn: 1,
  evidence: 2,
  abandon: 3,
  noShow: 4,
  noShowOverturned: 5,
  reopened: 6,
};

export function jobEventTimeline(
  job: Pick<Job, "reopenedAt" | "timeWindow">,
  assignments: readonly Assignment[],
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
  return events.sort(
    (a, b) =>
      a.at.getTime() - b.at.getTime() || KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
  );
}

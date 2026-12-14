// 运营后台 Dispute 列表的数据拼装（#1210，Dispute 7a/10）：从
// Repository 与 Dispute 门面拼出待处理的行，供 /operator/disputes 只读
// 列表。不做成 .server.ts：路由测试要注入内存替身。标题只在单次请求里
// 查一次 Map（多实例部署，不进模块级缓存）；结案口径与
// app/auth/commands.ts 的 jobIfContactVisible 一致（acceptedAt、
// resolvedAt、withdrawn 任一有值即结案）。
import type { Disputes, DisputeRecord } from "../core/dispute";
import type { Assignment, AssignmentStatus, Repository } from "../core/ports";

/** 列表页的一行：Assignment id（链接证据页）、Job 标题、Assignment 状态。 */
export interface DisputeRow {
  assignmentId: string;
  /** 查标题用；路由 loader 下发给页面的行不带它（页面用不到）。 */
  jobId: string;
  /** Job 标题，取不到时回落 jobId（Job 已删等脏数据不能让整页 500）。 */
  title: string;
  status: AssignmentStatus;
}

/**
 * 待处理行（#1210 验收标准 1）。两类：
 * 一是 disputed 且未结案——没有 Dispute 记录（第二次打回自动进
 * disputed、还没人建记录），或记录的 resolvedAt 为空（资金类裁决经
 * 财务确认后 Assignment 仍停在 disputed、只有 resolvedAt 有值，已结案，
 * 不列）。
 * 二是有 Rework 裁决还没结案——记录的 reworkOrderedAt 有值，resolvedAt
 * 与 Assignment 的 acceptedAt 都为空，状态不是 withdrawn（返工后可能停
 * 在 rejected 等再提交、evidenceSubmitted 等验收、escalate 后回到
 * disputed）。
 * 每个 Assignment 至多一条记录、每行至多出现一次：disputed 且带
 * reworkOrderedAt（escalate 回来的）两条都命中也只产出同一行。
 */
export function selectDisputeRows(
  assignments: readonly Assignment[],
  records: readonly DisputeRecord[],
  titles: ReadonlyMap<string, string>,
): DisputeRow[] {
  const recordByAssignment = new Map(
    records.map((record) => [record.assignmentId, record]),
  );
  const rows: DisputeRow[] = [];
  for (const assignment of assignments) {
    const record = recordByAssignment.get(assignment.id);
    if (!isPending(assignment, record)) continue;
    rows.push({
      assignmentId: assignment.id,
      jobId: assignment.jobId,
      title: titles.get(assignment.jobId) ?? assignment.jobId,
      status: assignment.status,
    });
  }
  return rows;
}

/** 单条 Assignment 是否待处理（条件见 selectDisputeRows 注释）。 */
function isPending(
  assignment: Assignment,
  record: DisputeRecord | undefined,
): boolean {
  if (assignment.status === "disputed") {
    return record === undefined || record.resolvedAt === undefined;
  }
  return (
    record !== undefined &&
    record.reworkOrderedAt !== undefined &&
    record.resolvedAt === undefined &&
    assignment.acceptedAt === undefined &&
    assignment.status !== "withdrawn"
  );
}

/**
 * 列表页的查数入口：listAssignments 与 disputes.listAll 并行各查一次，
 * 选出行后再按选中行的 jobId 查一次标题——固定 3 次查库，不随
 * Assignment / Dispute 数量增长（#1101）。选中行先算一遍才能确定要查
 * 哪些标题，选中结果与 titles 无关，最后整体重算一遍拿到真标题。
 */
export async function listDisputeRows(
  repo: Pick<Repository, "listAssignments" | "getJobTitles">,
  disputes: Pick<Disputes, "listAll">,
): Promise<DisputeRow[]> {
  const [assignments, records] = await Promise.all([
    repo.listAssignments(),
    disputes.listAll(),
  ]);
  const selected = selectDisputeRows(assignments, records, new Map());
  if (selected.length === 0) {
    return [];
  }
  const titles = await repo.getJobTitles(
    selected.map((row) => row.jobId),
  );
  return selectDisputeRows(assignments, records, titles);
}

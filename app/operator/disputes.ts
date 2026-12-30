// 运营后台 Dispute 列表的数据拼装（#1210，Dispute 7a/10）：从
// Repository、Dispute 门面与 WarrantyClaimStore 拼出待处理的行，供
// /operator/disputes 只读列表。Acceptance 阶段与质保期两类 Dispute 并进
// 同一张列表（#2027，#432 决定 2A）。不做成 .server.ts：路由测试要注入
// 内存替身。标题只在单次请求里查一次 Map（多实例部署，不进模块级缓存）；
// Acceptance 行的结案口径与 app/auth/commands.ts 的 jobIfContactVisible
// 一致（acceptedAt、resolvedAt、withdrawn 任一有值即结案），例外是
// 未裁定的 No-show 申诉（#2620）：withdrawn 也列出，裁过才结案。
import type { Disputes, DisputeRecord } from "../core/dispute";
import type {
  WarrantyClaimStore,
} from "../core/warranty-claim";
import type { Assignment, AssignmentStatus, Repository } from "../core/ports";

/** Acceptance 阶段的一行：Assignment id（链接证据页）、Job 标题、状态。 */
export interface AcceptanceDisputeRow {
  phase: "acceptance";
  assignmentId: string;
  /** 查标题用；路由 loader 下发给页面的行不带它（页面用不到）。 */
  jobId: string;
  /** Job 标题，取不到时回落 jobId（Job 已删等脏数据不能让整页 500）。 */
  title: string;
  status: AssignmentStatus;
  /** 进 Dispute 的来源（#1351），见 disputeOrigin。 */
  origin: DisputeOrigin;
}

/**
 * Acceptance 阶段 Dispute 的来源（#1351，#1296 决定 3A）：「Rework 后交
 * 终裁」、「两次打回自动进 Dispute」、Worker 对 No-show 判定的申诉
 *（#2620）、一次打回后 48 小时自动转入（#3327，系统自动），Worker 发起
 * 与其余归「其他」，不混进前几类。
 */
export type DisputeOrigin =
  | "escalated"
  | "twoRejections"
  | "noShow"
  | "autoAfterRejection"
  | "other";

/**
 * 按 Assignment 与 Dispute 记录判断来源（纯函数，数据都来自列表已查的
 * listAssignments / listAll，不加查库）：
 * - No-show 申诉（kind = noShow，#2559 的记录）最先判断：kind 是来路
 *   的权威标记，noShow 单不走 escalated / 打回的判断；
 * - escalatedAt 有值（#1349 起交终裁留痕），或老数据里 disputed 且有
 *   reworkOrderedAt（#1349 之前交终裁没留痕，迁移不回填）→ escalated；
 * - 打回 ≥ 2、没有 Rework、也不是 Worker 发起（raisedBy 只由 Worker 的
 *   recordRaise 写入）→ twoRejections；
 * - 打回恰 1 次、没有 Rework、也不是 Worker 发起 → autoAfterRejection
 *  （#3327：打回后 48 小时没人重交、自动转 disputed 的那条规则）；
 * - 其余 → other。record 可能是 undefined（第二次打回自动进 disputed、
 *   还没人建记录，seed-demo 的 disputed 单也是这样）。
 * Rework 已下达、还没交终裁的行（rejected / evidenceSubmitted 等返工）
 * 有 reworkOrderedAt，按票面规则不算打回自动转入，归 other；Worker
 * 发起的（raisedBy 有值）无论打回几次都归 other。
 */
export function disputeOrigin(
  assignment: Pick<Assignment, "status" | "rejections">,
  record: DisputeRecord | undefined,
): DisputeOrigin {
  if (record?.kind === "noShow") return "noShow";
  if (record?.escalatedAt !== undefined) return "escalated";
  if (
    assignment.status === "disputed" &&
    record?.reworkOrderedAt !== undefined
  ) {
    return "escalated";
  }
  if (
    record?.reworkOrderedAt === undefined &&
    record?.raisedBy === undefined
  ) {
    if (assignment.rejections.length >= 2) {
      return "twoRejections";
    }
    if (assignment.rejections.length === 1) {
      return "autoAfterRejection";
    }
  }
  return "other";
}

/**
 * 质保期的一行：Claim id（链接证据页 /operator/disputes/warranty/<claimId>）
 * 与 Job 标题。状态列显示「—」：Claim 状态不在列表查（点了进证据页再看），
 * 不为每行额外查 Claim。
 */
export interface WarrantyDisputeRow {
  phase: "warranty";
  claimId: string;
  jobId: string;
  title: string;
}

/** 列表页的一行，按阶段区分（#2027）。 */
export type DisputeRow = AcceptanceDisputeRow | WarrantyDisputeRow;

/**
 * Acceptance 阶段的待处理行（#1210 验收标准 1）。三类：
 * 一是 disputed 且未结案——没有 Dispute 记录（第二次打回自动进
 * disputed、还没人建记录），或记录的 resolvedAt 为空（资金类裁决经
 * 财务确认后 Assignment 仍停在 disputed、只有 resolvedAt 有值，已结案，
 * 不列）。
 * 二是有 Rework 裁决还没结案——记录的 reworkOrderedAt 有值，resolvedAt
 * 与 Assignment 的 acceptedAt 都为空，状态不是 withdrawn（返工后可能停
 * 在 rejected 等再提交、evidenceSubmitted 等验收、escalate 后回到
 * disputed）。
 * 三是未裁定的 No-show 申诉（#2620）——记录 kind = noShow 且
 * noShowVerdict 为空。判定 No-show 后 Assignment 已是 withdrawn（D1），
 * 不能按「withdrawn 不列」挡掉；裁过（verdict 有值）即结案不列。
 * 每个 Assignment 至多一条记录、每行至多出现一次：disputed 且带
 * reworkOrderedAt（escalate 回来的）两条都命中也只产出同一行。
 */
export function selectDisputeRows(
  assignments: readonly Assignment[],
  records: readonly DisputeRecord[],
  titles: ReadonlyMap<string, string>,
): AcceptanceDisputeRow[] {
  const recordByAssignment = new Map(
    records.map((record) => [record.assignmentId, record]),
  );
  const rows: AcceptanceDisputeRow[] = [];
  for (const assignment of assignments) {
    const record = recordByAssignment.get(assignment.id);
    if (!isPending(assignment, record)) continue;
    rows.push({
      phase: "acceptance",
      assignmentId: assignment.id,
      jobId: assignment.jobId,
      title: titles.get(assignment.jobId) ?? assignment.jobId,
      status: assignment.status,
      origin: disputeOrigin(assignment, record),
    });
  }
  return rows;
}

/** 单条 Assignment 是否待处理（条件见 selectDisputeRows 注释）。 */
function isPending(
  assignment: Assignment,
  record: DisputeRecord | undefined,
): boolean {
  // No-show 申诉只看裁定（#2620）：状态不用管——判定 No-show 后
  // Assignment 已 withdrawn（D1），裁过即结案。
  if (record?.kind === "noShow") {
    return record.noShowVerdict === undefined;
  }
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
 * 列表页的查数入口：disputes.listAll 与质保的 listOpenDisputes 并行
 * 各查一次，Assignment 用它们的结果一次窄读取回（#3541）——disputed
 * 的行加 isPending 三类选中行里「只有 id 才取得到」的部分：Rework 后
 * 未结案（reworkOrderedAt 有值，停在 rejected / evidenceSubmitted 等）
 * 与 No-show 申诉（kind = noShow，Assignment 已 withdrawn，#2620）。
 * 已结案的（resolvedAt / noShowVerdict 有值）也查回来，交给
 * selectDisputeRows 滤掉，不在这里重复结案口径。之后按两类选中行的
 * jobId 去重合并再查一次标题——固定 4 次查库，不随 Assignment /
 * Dispute / Claim 数量增长（#1101）。选中行先算一遍才能确定要查哪些
 * 标题，选中结果与 titles 无关，最后整体重算一遍拿到真标题。质保行走
 * listOpenDisputes（只回 resolvedAt 为空的记录），已结案的自然不进
 * 列表；顺序定为 Acceptance 行在前（端口按 seq 升序，与整表读一致），
 * 质保行接在后面（listOpenDisputes 的插入顺序）。
 */
export async function listDisputeRows(
  repo: Pick<Repository, "listAssignmentsByStatusOrIds" | "getJobTitles">,
  disputes: Pick<Disputes, "listAll">,
  warrantyClaims: Pick<WarrantyClaimStore, "listOpenDisputes">,
): Promise<DisputeRow[]> {
  const [records, openDisputes] = await Promise.all([
    disputes.listAll(),
    warrantyClaims.listOpenDisputes(),
  ]);
  const assignments = await repo.listAssignmentsByStatusOrIds(
    ["disputed"],
    // 去重：同一 Assignment 只有一条记录，filter 已不重复；Set 挡住
    // 脏数据下未来的重复
    [
      ...new Set(
        records
          .filter(
            (record) =>
              record.reworkOrderedAt !== undefined ||
              record.kind === "noShow",
          )
          .map((record) => record.assignmentId),
      ),
    ],
  );
  const selected = selectDisputeRows(assignments, records, new Map());
  if (selected.length === 0 && openDisputes.length === 0) {
    return [];
  }
  const titles = await repo.getJobTitles(
    // 去重：两类行可能指向同一张 Job（同一 Assignment 先进 disputed、
    // 质保期内又发了 Claim），标题只查一次。
    [
      ...new Set([
        ...selected.map((row) => row.jobId),
        ...openDisputes.map((dispute) => dispute.jobId),
      ]),
    ],
  );
  return [
    ...selectDisputeRows(assignments, records, titles),
    ...openDisputes.map((dispute) => ({
      phase: "warranty" as const,
      claimId: dispute.claimId,
      jobId: dispute.jobId,
      title: titles.get(dispute.jobId) ?? dispute.jobId,
    })),
  ];
}

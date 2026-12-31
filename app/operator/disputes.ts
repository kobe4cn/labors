// 运营后台 Dispute 列表的数据拼装（#1210，Dispute 7a/10）：从
// Repository、Dispute 门面与 WarrantyClaimStore 拼出待处理的行，供
// /operator/disputes 只读列表。Acceptance 阶段与质保期两类 Dispute 并进
// 同一张列表（#2027，#432 决定 2A），#3627 起服务端分页（#3616 拆 5）。
// 不做成 .server.ts：路由测试要注入内存替身。标题只在单次请求里查一次
// Map（多实例部署，不进模块级缓存）；Acceptance 行的结案口径在
// core/dispute 的 isPendingAcceptanceDispute（与 app/auth/commands.ts 的
// jobIfContactVisible 一致：acceptedAt、resolvedAt、withdrawn 任一有值
// 即结案），例外是未裁定的 No-show 申诉（#2620）：withdrawn 也列出，
// 裁过才结案。
import { type Disputes, type DisputeRecord } from "../core/dispute";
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
 * 按 Assignment 与 Dispute 记录判断来源（纯函数，数据都来自本页已查的
 * 分页行，不加查库）：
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
 * 列表页的查数入口（#3627 服务端分页）：Acceptance 段走
 * disputes.listPendingAcceptancePage（待处理口径见 isPendingAcceptanceDispute
 * 的三类，存储里只过滤与切页），质保段走 warrantyClaims.listOpenDisputesPage
 * （只回 resolvedAt 为空的记录），两段串行——质保段的 offset 要用
 * Acceptance 段的 total 换算。offset 落在哪段就从哪段取，跨段的那一页
 * 前段取剩下的、后段从 0 接上，不重不漏；total 是两段合计。之后按本页
 * 两类行的 jobId 去重合并只查一次标题（两类行可能指向同一张 Job，本页
 * 无行时不查）——查库次数固定（两段各至多 count + 本页、标题至多 1 次），
 * 不随 Dispute / Claim 总数增长（#1101）。顺序沿用整表读版本：Acceptance
 * 行在前（端口按 Assignment seq 升序），质保行接在后面
 *（listOpenDisputesPage 按 seq 升序，即写入顺序）。
 */
export async function listDisputeRowsPage(
  repo: Pick<Repository, "getJobTitles">,
  disputes: Pick<Disputes, "listPendingAcceptancePage">,
  warrantyClaims: Pick<WarrantyClaimStore, "listOpenDisputesPage">,
  params: { limit: number; offset: number },
): Promise<{ rows: DisputeRow[]; total: number }> {
  // 两段只能串行：质保段的 offset 依赖 Acceptance 段的 total。
  const acceptance = await disputes.listPendingAcceptancePage({
    limit: params.limit,
    offset: params.offset,
  });
  const warranty = await warrantyClaims.listOpenDisputesPage({
    // 本页 Acceptance 占掉后剩余的额度；可能为 0（页被 Acceptance 行
    // 占满），此时仍要调一次拿 total。
    limit: Math.max(0, params.limit - acceptance.entries.length),
    // offset 超出 Acceptance 段的部分落到质保段（负数压回 0）。
    offset: Math.max(0, params.offset - acceptance.total),
  });
  const total = acceptance.total + warranty.total;
  if (acceptance.entries.length === 0 && warranty.disputes.length === 0) {
    return { rows: [], total };
  }
  const titles = await repo.getJobTitles([
    ...new Set([
      ...acceptance.entries.map((entry) => entry.assignment.jobId),
      ...warranty.disputes.map((dispute) => dispute.jobId),
    ]),
  ]);
  return {
    rows: [
      ...acceptance.entries.map((entry) => ({
        phase: "acceptance" as const,
        assignmentId: entry.assignment.id,
        jobId: entry.assignment.jobId,
        title: titles.get(entry.assignment.jobId) ?? entry.assignment.jobId,
        status: entry.assignment.status,
        origin: disputeOrigin(entry.assignment, entry.record),
      })),
      ...warranty.disputes.map((dispute) => ({
        phase: "warranty" as const,
        claimId: dispute.claimId,
        jobId: dispute.jobId,
        title: titles.get(dispute.jobId) ?? dispute.jobId,
      })),
    ],
    total,
  };
}

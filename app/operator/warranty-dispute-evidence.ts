// 运营后台质保期 Dispute 证据页的数据拼装（#2025，质保 3a/3）：把一张
// Warranty Claim 和它至多一条的质保期 Dispute（#432 决定 2A：每个 Claim
// 至多一条）拼成只读视图，供 /operator/disputes/warranty/:claimId。页面
// 以 claimId 为键——同一个 Assignment 可以有多张 Claim，不能用
// assignmentId 定位。已结案的 Dispute 也能打开（只读；裁决表单在
// #1338）。不做成 .server.ts：路由测试要注入内存替身。人名与状态文案在
// 这里按语言拼好，日期保持原始值（Date），由路由 loader 格式化（写法同
// app/operator/dispute-evidence.ts）。
import { t, type Lang, type MessageKey } from "../i18n";
import type { OperatorPermission, UserRepository } from "../core/ports/user";
import type {
  WarrantyClaim,
  WarrantyClaims,
  WarrantyClaimStatus,
  WarrantyClaimStore,
  WarrantyDispute,
  WarrantyDisputeVerdictKind,
} from "../core/warranty-claim";
import { claimStatusLabelKey } from "./warranty-claims";
import { loadUserNames } from "./user-names";

/** 证据页需要的门面与 store 方法。 */
export type WarrantyDisputeEvidenceDeps = {
  repo: Pick<UserRepository, "getUsersByIds">;
  claims: Pick<WarrantyClaims, "getForOperator">;
  store: Pick<WarrantyClaimStore, "getDisputeByClaim">;
};

/**
 * 裁决区块的状态（#2106，质保 5a）：待裁 → 待财务确认 → 已结案，与
 * Dispute 的 submittedAt / resolvedAt 一一对应。
 */
export type WarrantyDisputeVerdictStatus =
  | "pending"
  | "awaitingConfirmation"
  | "resolved";

/**
 * 只读的裁决视图。经手人下发原始 id（后续票决定是否显示名字）；金额是
 * 分，由路由按语言格式化。pending 时只有 status；submittedAt 是提交
 * 时刻原值（路由只在待确认时下发 ISO 串，给确认表单防 ABA 用，#3185
 * 2/2）。
 */
export interface WarrantyDisputeVerdictView {
  status: WarrantyDisputeVerdictStatus;
  kind?: WarrantyDisputeVerdictKind;
  amountCents?: number;
  submittedAt?: Date;
  submittedBy?: string;
  confirmedBy?: string;
}

/** loader 下发前还要路由自己拼的区块说明见文件头；这里是拼好的只读视图。 */
export interface WarrantyDisputeEvidenceView {
  claimId: string;
  /** Claim 说明原文（用户内容保存原文，页面显示原文、保留换行）。 */
  description: string;
  /** 原 Worker 显示名（displayName → 种子预置名 → id 本身，#1689 口径）。 */
  workerName: string;
  /**
   * Claim 状态文案。#2950 起 claimStatusLabelKey 九种状态都有键，
   * guaranteed 在证据页仍走自己的键（#2109，措辞相同）；statusLabel
   * 实际不再出 null，null 时页面出兜底文案的路径留着。
   */
  statusLabel: string | null;
  /** Dispute 说明原文（用户内容，同上显示原文）。 */
  statement: string;
  /** 说明所附照片的 refs（0–5 张），路由拼成 /photos/<ref> 的 src。 */
  photoRefs: string[];
  /** Dispute 发起时刻（原始值，路由按语言格式化）。 */
  raisedAt: Date;
  /** 裁决状态区块（#2106）。 */
  verdict: WarrantyDisputeVerdictView;
  /**
   * Claim 的原始状态（#2145）：只给 loader 算确认入口用，不下发到
   * 页面——页面只拿 confirmabilityOf 的结论（布尔与一个枚举值）。
   */
  claimStatus: WarrantyClaimStatus;
}

/**
 * 从已读到的 Dispute 推导裁决状态，不另查库。先看 resolvedAt 再看
 * submittedAt：结案的记录两者都有值。字段只在有值时下发。
 */
function verdictOf(dispute: WarrantyDispute): WarrantyDisputeVerdictView {
  let status: WarrantyDisputeVerdictStatus;
  if (dispute.resolvedAt !== undefined) {
    status = "resolved";
  } else if (dispute.submittedAt !== undefined) {
    status = "awaitingConfirmation";
  } else {
    return { status: "pending" };
  }
  return {
    status,
    ...(dispute.verdictKind === undefined ? {} : { kind: dispute.verdictKind }),
    ...(dispute.amountCents === undefined
      ? {}
      : { amountCents: dispute.amountCents }),
    ...(dispute.submittedAt === undefined
      ? {}
      : { submittedAt: dispute.submittedAt }),
    ...(dispute.submittedBy === undefined
      ? {}
      : { submittedBy: dispute.submittedBy }),
    ...(dispute.confirmedBy === undefined
      ? {}
      : { confirmedBy: dispute.confirmedBy }),
  };
}

/**
 * 证据页的 Claim 状态文案键。退款裁决经财务确认后 Claim 变成 guaranteed
 *（#2109）时证据页还开着，先判 guaranteed 用证据页自己的键（措辞与
 * claimStatus.guaranteed 相同），其余状态走 claimStatusLabelKey（#2950 起
 * 九种状态都有键，不会出 undefined）。
 */
function evidenceClaimStatusLabelKey(
  status: WarrantyClaim["status"],
): MessageKey | undefined {
  if (status === "guaranteed") {
    return "operator.warranty.dispute.claimStatus.guaranteed";
  }
  return claimStatusLabelKey(status);
}

/**
 * Claim + Dispute + 原 Worker 名拼成视图。纯函数：名字已在外面取好
 * （loadUserNames 批量口径），这里只做字段挑选与状态文案，状态没有文案
 * 时下发 null、不自己造词（那些状态的文案留给后续票定）。
 */
export function warrantyDisputeEvidenceView(
  claim: WarrantyClaim,
  dispute: WarrantyDispute,
  workerName: string,
  lang: Lang,
): WarrantyDisputeEvidenceView {
  const statusKey = evidenceClaimStatusLabelKey(claim.status);
  return {
    claimId: claim.id,
    description: claim.description.text,
    workerName,
    statusLabel: statusKey === undefined ? null : t(lang, statusKey),
    statement: dispute.statement.text,
    photoRefs: [...dispute.photoRefs],
    raisedAt: dispute.raisedAt,
    verdict: verdictOf(dispute),
    claimStatus: claim.status,
  };
}

/**
 * 「确认裁决」被挡住的原因（#2145）：只把枚举值下发给页面，原始 Claim
 * 状态与提交人 id 留在服务端。
 */
export type WarrantyConfirmBlockedReason = "claimNotRefundable";

/** confirmabilityOf 的结论：页面据此出按钮与说明。 */
export interface WarrantyVerdictConfirmability {
  canConfirm: boolean;
  /** 驳回入口（#3186）：同一四眼规则，但不受 Claim 不可赔付影响——
   * Claim 不可赔付时驳回退回重填是唯一出路。 */
  canReject: boolean;
  selfSubmitted: boolean;
  blockedReason: WarrantyConfirmBlockedReason | null;
}

/**
 * 证据页的确认入口（#2145）：与 core confirmDisputeVerdict 的判定顺序
 * 一致——退款裁决先看 Claim 是否仍在 refused / timedOut（409），再看
 * 四眼原则（403，提交人不明的旧记录 fail-closed 同拒）——所以财务看到
 * 的原因就是真正挡住确认的那一条。可赔付状态只有 refused / timedOut：
 * guaranteed（已由 Guarantee 赔付）与 reassigned（已另派）都说明这张退款裁决
 * 永远确认不了，出 claimNotRefundable 说明而不是没有出路的按钮；
 * claimNotRefundable 不要求提交人身份（普通运营也能看到裁决停着的
 * 原因，#2145 决定 2），但 canConfirm 的其余条件不变。
 */
export function confirmabilityOf(input: {
  verdict: WarrantyDisputeVerdictView;
  claimStatus: WarrantyClaimStatus;
  viewerId: string;
  viewerPermission: OperatorPermission | undefined;
}): WarrantyVerdictConfirmability {
  const awaiting = input.verdict.status === "awaitingConfirmation";
  const submittedBy = input.verdict.submittedBy;
  const claimNotRefundable =
    awaiting &&
    input.verdict.kind === "refund" &&
    input.claimStatus !== "refused" &&
    input.claimStatus !== "timedOut";
  const selfSubmitted =
    awaiting && submittedBy !== undefined && submittedBy === input.viewerId;
  const fourEyes =
    awaiting &&
    submittedBy !== undefined &&
    submittedBy !== input.viewerId &&
    input.viewerPermission === "finance";
  return {
    canConfirm: fourEyes && !claimNotRefundable,
    canReject: fourEyes,
    selfSubmitted,
    blockedReason: claimNotRefundable ? "claimNotRefundable" : null,
  };
}

/**
 * 证据页的查数入口：getForOperator（Claim，顺带查了本页不用的返修单，
 * 内部 2 次）、getDisputeByClaim、loadUserNames，固定 4 次查库，不随数据量增长
 *（#1101）。Claim 或 Dispute 任一不存在返回 undefined，由路由抛 404；
 * 形状非法的 claimId 由路由先过 isPlausibleId，不进这里。
 */
export async function loadWarrantyDisputeEvidence(
  deps: WarrantyDisputeEvidenceDeps,
  claimId: string,
  lang: Lang,
): Promise<WarrantyDisputeEvidenceView | undefined> {
  const found = await deps.claims.getForOperator(claimId);
  if (found === undefined) {
    return undefined;
  }
  const dispute = await deps.store.getDisputeByClaim(claimId);
  if (dispute === undefined) {
    return undefined;
  }
  // 原 Worker 名一定来自 Claim.workerId（提出时从 Assignment 复制，是
  // 用户 id）；Dispute 的 raisedBy 可能是 Organization id（ADR 0007），
  // 页面不显示发起人，不进名字集合。
  const nameOf = await loadUserNames(deps.repo, [found.claim.workerId], lang);
  return warrantyDisputeEvidenceView(
    found.claim,
    dispute,
    nameOf(found.claim.workerId),
    lang,
  );
}

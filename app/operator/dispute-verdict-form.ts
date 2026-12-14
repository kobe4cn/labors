// Operator Dispute 证据页资金类裁决表单的纯函数（#1293，Dispute 8b/10）：
// 百分比输入的解析（parseWorkerPercent）、拆分预览的金额拆法
//（splitPreview）、表单是否可提交（canSubmitVerdict）。不 import
// *.server：客户端预览与服务端共用同一条解析与拆法，页面预览和确认时
// 落账本（app/core/dispute.ts 的 disputeSettlementEntries）不出现两套
// 算法。路由接线与权限门禁在
// app/routes/operator.disputes.$assignmentId.tsx。
import { parseWorkerBps } from "../core/dispute";
import { parseNzdToCents } from "../i18n/money";
import type { AssignmentStatus } from "../core/ports";
import type { DisputeRulingStatus } from "./dispute-evidence";

/**
 * 把页面输入的 Worker 份额百分比换算成整数 bps（#22 decided：比例存
 * 整数 bps、页面按百分比输入）：先过 parseNzdToCents 的格式检查（只认
 * ASCII 数字、最多两位小数，`"12.34"` → 1234 恰好就是 bps；全角数字、
 * 空白、负号、三位小数都拒），再交 parseWorkerBps 查范围（拒 0、10000
 * 与越界——0 和 100 不是拆分，要改用全退 / 全付）。任何一步失败都返回
 * null，调用方按输入不合法处理，不抛错。
 */
export function parseWorkerPercent(input: unknown): number | null {
  if (typeof input !== "string") {
    return null;
  }
  const bps = parseNzdToCents(input);
  if (bps === null) {
    return null;
  }
  try {
    return parseWorkerBps(bps);
  } catch {
    return null;
  }
}

/**
 * 拆分预览：Worker = floor(基数 × bps / 10000)，向下取整到分、余数归
 * Requester，与确认时落账本的 disputeSettlementEntries 同一条算式。
 * 只做展示，落账本前 core 还会在确认时按当时的最新状态重算。
 */
export function splitPreview(
  baseCents: number,
  bps: number,
): { workerCents: number; requesterCents: number } {
  const workerCents = Math.floor((baseCents * bps) / 10_000);
  return { workerCents, requesterCents: baseCents - workerCents };
}

/**
 * 证据页是否显示裁决表单：Assignment 是 disputed 且还没有裁决（含
 * Rework 之后经 escalate 回到 disputed、仍未裁决的情形——那时
 * ruling.status 也是 none）。
 */
export function canSubmitVerdict(
  assignmentStatus: AssignmentStatus,
  rulingStatus: DisputeRulingStatus,
): boolean {
  return assignmentStatus === "disputed" && rulingStatus === "none";
}

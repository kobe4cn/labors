// Operator Dispute 证据页资金类裁决表单的纯函数（#1293，Dispute 8b/10；
// #1294 加 Rework 选项的出现判定与「Rework 后终裁」提示的推断）：
// 百分比输入的解析（parseWorkerPercent）、拆分预览的金额拆法
//（splitPreview）、表单是否可提交（canSubmitVerdict）、能否要求
// Rework（canOrderRework）、回 disputed 后两种来源的提示判定
//（escalatedAfterRework 只认 Requester 交终裁留痕，
// reworkExpiredToOperator 认返工超时退回，#2398）；#1295 加已提交裁决的
// 资金去向（rulingSettlement，财务确认入口与弹窗展示的金额）。不 import *.server：
// 客户端预览与服务端共用同一条解析与拆法，页面预览和确认时落账本
//（app/core/dispute.ts 的 disputeSettlementEntries）不出现两套算法。路由接线与权限门禁在
// app/routes/operator.disputes.$assignmentId.tsx。
import { parseWorkerBps } from "../core/dispute";
import { parseNzdToCents } from "../i18n/money";
import type { DisputeVerdictKind } from "../core/dispute";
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
 * 已提交的资金类裁决确认后钱怎么分（#1295 财务确认入口与确认弹窗的
 * 两行金额）：与确认时落账本的 disputeSettlementEntries 同一条算法——
 * 全付 / 全退不拆分，拆分走 splitPreview。只做展示：财务点确认后 core
 * 仍按当时的最新状态重算并落账本。非资金类（"rework"）或拆分缺比例
 * 时返回 undefined——算不出金额就不出确认入口，不让财务在看不到金额
 * 的情况下写账本。
 */
export function rulingSettlement(
  kind: DisputeVerdictKind,
  workerBps: number | null,
  baseCents: number,
): { workerCents: number; requesterCents: number } | undefined {
  switch (kind) {
    case "payWorker":
      return { workerCents: baseCents, requesterCents: 0 };
    case "refundRequester":
      return { workerCents: 0, requesterCents: baseCents };
    case "split":
      if (workerBps === null) {
        return undefined;
      }
      return splitPreview(baseCents, workerBps);
    default:
      return undefined;
  }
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

/**
 * 证据页是否显示「要求 Rework」选项（#1294）：表单可提交（disputed 且
 * 未裁决）且这个 Dispute 还没下过 Rework——每个 Dispute 只能下一次
 *（#659 / #660）。Rework 后经 escalate 回 disputed 时 ruling.status
 * 也是 none，只看状态挡不住第二次，必须看 reworkOrdered。
 */
export function canOrderRework(
  assignmentStatus: AssignmentStatus,
  rulingStatus: DisputeRulingStatus,
  reworkOrdered: boolean,
): boolean {
  return canSubmitVerdict(assignmentStatus, rulingStatus) && !reworkOrdered;
}

/**
 * 证据页是否显示「Rework 后交 Operator 终裁」提示（#1294；#2398 收窄）：
 * 只认 Requester 交终裁——#1349 起 escalate 写留痕 escalatedAt，有留痕
 * 才是交终裁。只看「disputed + 下过 Rework + escalatedAt 有值」，不看
 * 裁决状态——资金裁决提交后、待财务确认期间提示也不消失。escalatedAt
 * 传页面下发的显示串（没 escalate 过、以及 Rework 满 48 小时未重交被
 * autoDisputeDue 自动退回的单子——它不写 Dispute 记录——都是 null，
 * 那种单子由 reworkExpiredToOperator 显示返工超时提示）。#1349 之前的
 * 老 escalate 数据没有留痕，会显示成返工超时，已接受（#433 decided）。
 */
export function escalatedAfterRework(
  assignmentStatus: AssignmentStatus,
  reworkOrdered: boolean,
  escalatedAt: string | null,
): boolean {
  return (
    assignmentStatus === "disputed" && reworkOrdered && escalatedAt !== null
  );
}

/**
 * 证据页是否显示「返工期限已过，已退回 Operator 终裁」提示（#2398）：
 * autoDisputeDue 把 Rework 满 48 小时未重交的 Assignment 退回 disputed、
 * Dispute 记录一个字段都不写，所以「disputed + 下过 Rework +
 * escalatedAt 为空」就是返工超时退回（也涵盖 #1349 之前没写留痕的老
 * escalate 数据）。与 escalatedAfterRework 按 escalatedAt 有无互斥。
 */
export function reworkExpiredToOperator(
  assignmentStatus: AssignmentStatus,
  reworkOrdered: boolean,
  escalatedAt: string | null,
): boolean {
  return (
    assignmentStatus === "disputed" && reworkOrdered && escalatedAt === null
  );
}

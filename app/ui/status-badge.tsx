// 状态徽章（MASTER.md 第 7、8 节）：状态 = 颜色 + 图标 + 文字，不只靠颜色区分。
// 组件不 import 字典，文字由调用方用 t(lang, `common.status.${status}`) 取（与
// Button 的 loadingLabel 一致）；颜色 / 图标映射只在 UI 层，不改 app/core/。
import type { AssignmentStatus, JobStatus } from "../core/ports";
import {
  AlertTriangle,
  Banknote,
  Camera,
  CheckCircle,
  CircleDot,
  Hand,
  MapPinCheck,
  ShieldCheck,
  XCircle,
  type IconComponent,
} from "./icons";

// JobStatus 与 AssignmentStatus 的并集去重后正好 13 个：AssignmentStatus 的
// grabbed、checkedIn、evidenceSubmitted、rejected、accepted、disputed、
// withdrawn，JobStatus 的 open、expired、pendingPayment、paymentFailed，
// 加 UI 层独有的 paidOut、cancelled；#1706 起加 Worker 收入页按单列表的
// 资金状态徽章 fundsLocked / fundsPayable / fundsInTransfer（已打款复用
// paidOut）；#2163 起加 Dispute 结案徽章 disputeResolved（共用口径见
// dispute-badge.ts，不是 Assignment 状态）；#2174 起加 Bad-faith Flag 的
// 两个状态 badFaithFlagged / badFaithClear（不是 Assignment 状态）；#2664
// 起加 Operator 身份核验队列的「重新提交」identityResubmitted，共 20 个。
export type BadgeStatus =
  | JobStatus
  | AssignmentStatus
  | "paidOut"
  | "cancelled"
  | "fundsLocked"
  | "fundsPayable"
  | "fundsInTransfer"
  | "disputeResolved"
  | "badFaithFlagged"
  | "badFaithClear"
  | "identityResubmitted";

/** 回落到 `common.status.<status>` 取文案的徽章状态。资金状态徽章
 *  （funds*，#1706）与 Bad-faith Flag 的两个状态（#2174）的文案在各页
 *  自己的字典里（worker.earnings.fundStatus.*、operator.disputeEvidence.
 *  badFaith.status.*），不进 common.status.*，所以不在这个回落集合里；
 *  identityResubmitted（#2664）的文案在 identity.review.resubmitted。 */
export type CommonBadgeStatus = Exclude<
  BadgeStatus,
  | "fundsLocked"
  | "fundsPayable"
  | "fundsInTransfer"
  | "badFaithFlagged"
  | "badFaithClear"
  | "identityResubmitted"
>;

type Tone = "info" | "warning" | "success" | "destructive" | "neutral";

// MASTER.md 第 8 节：evidenceSubmitted 是 warning（等 Requester 验收），
// cancelled / expired / rejected 同为 destructive / x-circle，
// disputed 是 destructive / alert-triangle。withdrawn 是 Worker 依规则
// 退出（免责退出）、不算过错，用 neutral 灰色 / x-circle（用户定，
// 2026-12-12）。#963 起免责退出的 Job 同事务转 cancelled：Requester 侧
// 列表与详情的徽章显示 cancelled，withdrawn 徽章只剩 Worker 侧的
// Assignment 视图和 #1064 之前的旧数据在用。
// pendingPayment（#580）是 warning（等支付结果）、paymentFailed（#580）
// 是 destructive。
const STATUS_META: Record<BadgeStatus, { tone: Tone; Icon: IconComponent }> = {
  open: { tone: "info", Icon: CircleDot },
  grabbed: { tone: "info", Icon: Hand },
  checkedIn: { tone: "info", Icon: MapPinCheck },
  evidenceSubmitted: { tone: "warning", Icon: Camera },
  accepted: { tone: "success", Icon: CheckCircle },
  paidOut: { tone: "success", Icon: Banknote },
  cancelled: { tone: "destructive", Icon: XCircle },
  expired: { tone: "destructive", Icon: XCircle },
  rejected: { tone: "destructive", Icon: XCircle },
  disputed: { tone: "destructive", Icon: AlertTriangle },
  // Dispute 结案徽章（#2163，#956 拆）：资金裁决经财务确认结案后
  // Assignment 仍停在 disputed（#22 决定 2A），neutral 灰 / check-circle
  // 表示已了结；口径见 dispute-badge.ts，文案 common.status.disputeResolved。
  disputeResolved: { tone: "neutral", Icon: CheckCircle },
  // Bad-faith Flag（#2174，GLOSSARY「Bad-faith Flag」）：标记中是
  // destructive / alert-triangle（同 disputed，对运营是风险信号）；未标记
  // 是 neutral / check-circle（正常态，不是过错）。
  badFaithFlagged: { tone: "destructive", Icon: AlertTriangle },
  badFaithClear: { tone: "neutral", Icon: CheckCircle },
  withdrawn: { tone: "neutral", Icon: XCircle },
  pendingPayment: { tone: "warning", Icon: Banknote },
  paymentFailed: { tone: "destructive", Icon: XCircle },
  // 资金状态徽章（#1706，Worker 收入页按单列表；ADR 0004 没有 Retention
  // 状态）：已锁定是 neutral（钱托管在单里，ShieldCheck；icons 里没有
  // Lock），待打款 info / 转账中 warning 同用 Banknote，已打款复用上面的
  // paidOut（success / Banknote）。
  fundsLocked: { tone: "neutral", Icon: ShieldCheck },
  fundsPayable: { tone: "info", Icon: Banknote },
  fundsInTransfer: { tone: "warning", Icon: Banknote },
  // 身份核验重新提交（#2664）：warning 提醒 Operator 对照上次驳回理由
  // 核对，不是过错。
  identityResubmitted: { tone: "warning", Icon: AlertTriangle },
};

// Tailwind 按字面量生成类，色调不能拼接，只能整串写在映射里。
const TONE_CLASS: Record<Tone, string> = {
  info: "bg-info-soft text-info",
  warning: "bg-warning-soft text-warning",
  success: "bg-success-soft text-success",
  destructive: "bg-destructive-soft text-destructive",
  neutral: "bg-muted text-muted-foreground",
};

export function StatusBadge({
  status,
  label,
}: {
  status: BadgeStatus;
  label: string;
}) {
  const { tone, Icon } = STATUS_META[status];
  return (
    <span
      className={`${TONE_CLASS[tone]} inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold`}
    >
      <Icon size={14} />
      {label}
    </span>
  );
}

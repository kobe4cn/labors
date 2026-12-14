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
  XCircle,
  type IconComponent,
} from "./icons";

// JobStatus 与 AssignmentStatus 的并集去重后正好 13 个：AssignmentStatus 的
// grabbed、checkedIn、evidenceSubmitted、rejected、accepted、disputed、
// withdrawn，JobStatus 的 open、expired、pendingPayment、paymentFailed，
// 加 UI 层独有的 paidOut、cancelled。
export type BadgeStatus = JobStatus | AssignmentStatus | "paidOut" | "cancelled";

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
  withdrawn: { tone: "neutral", Icon: XCircle },
  pendingPayment: { tone: "warning", Icon: Banknote },
  paymentFailed: { tone: "destructive", Icon: XCircle },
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

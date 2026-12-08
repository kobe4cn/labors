// 状态徽章（MASTER.md 第 7、8 节）：状态 = 颜色 + 图标 + 文字，不只靠颜色区分。
// 组件不 import 字典，文字由调用方用 t(lang, `common.status.${status}`) 取（与
// Button 的 loadingLabel 一致）；颜色 / 图标映射只在 UI 层，不改 app/core/。
import type { AssignmentStatus, JobStatus } from "../core/ports";
import {
  Banknote,
  Camera,
  CheckCircle,
  CircleDot,
  Hand,
  MapPinCheck,
  XCircle,
} from "./icons";

// JobStatus 与 AssignmentStatus 的并集去重后正好 8 个：open、grabbed、checkedIn、
// evidenceSubmitted、accepted，加 UI 层独有的 paidOut、cancelled、rejected。
export type BadgeStatus = JobStatus | AssignmentStatus | "paidOut" | "cancelled" | "rejected";

type Tone = "info" | "warning" | "success" | "destructive";

type IconComponent = (props: { size?: number; className?: string }) => React.ReactElement;

// MASTER.md 第 8 节：evidenceSubmitted 是 warning（等 Requester 验收），
// cancelled / rejected 同为 destructive / x-circle。
const STATUS_META: Record<BadgeStatus, { tone: Tone; Icon: IconComponent }> = {
  open: { tone: "info", Icon: CircleDot },
  grabbed: { tone: "info", Icon: Hand },
  checkedIn: { tone: "info", Icon: MapPinCheck },
  evidenceSubmitted: { tone: "warning", Icon: Camera },
  accepted: { tone: "success", Icon: CheckCircle },
  paidOut: { tone: "success", Icon: Banknote },
  cancelled: { tone: "destructive", Icon: XCircle },
  rejected: { tone: "destructive", Icon: XCircle },
};

// Tailwind 按字面量生成类，色调不能拼接，只能整串写在映射里。
const TONE_CLASS: Record<Tone, string> = {
  info: "bg-info-soft text-info",
  warning: "bg-warning-soft text-warning",
  success: "bg-success-soft text-success",
  destructive: "bg-destructive-soft text-destructive",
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
      className={`${TONE_CLASS[tone]} inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] font-semibold`}
    >
      <Icon size={14} />
      {label}
    </span>
  );
}

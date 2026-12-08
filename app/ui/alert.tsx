// 页面级内联提示（MASTER.md 第 7 节）：info / success / warning / destructive 四种
// 色调，图标 + 标题 + 正文；warning / destructive 是打断性提示用 role="alert"，
// info / success 用 role="status"。错误不只靠 Toast（MASTER.md 第 7 节）也走这里。
// 组件不 import 字典，文案由调用方传入。
import { AlertTriangle, CheckCircle, Info, XCircle } from "./icons";

export type AlertTone = "info" | "success" | "warning" | "destructive";

type IconComponent = (props: {
  size?: number;
  className?: string;
}) => React.ReactElement;

// Tailwind 按字面量生成类，色调不能拼接，只能整串写在映射里（同 StatusBadge）。
const TONE_CLASS: Record<AlertTone, string> = {
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  destructive: "bg-destructive-soft text-destructive",
};

const TONE_ICON: Record<AlertTone, IconComponent> = {
  info: Info,
  success: CheckCircle,
  warning: AlertTriangle,
  destructive: XCircle,
};

export function Alert({
  tone,
  title,
  children,
}: {
  tone: AlertTone;
  title?: React.ReactNode;
  children: React.ReactNode;
}) {
  const Icon = TONE_ICON[tone];
  return (
    <div
      role={tone === "warning" || tone === "destructive" ? "alert" : "status"}
      className={`flex items-start gap-2.5 rounded-control p-3 ${TONE_CLASS[tone]}`}
    >
      <Icon size={18} className="mt-0.5 shrink-0" />
      <div className="text-sm">
        {title ? <p className="font-semibold">{title}</p> : null}
        <div>{children}</div>
      </div>
    </div>
  );
}

// 表单基础件（MASTER.md 第 7 节）：Field 包可见 label、帮助文字、就近错误；
// Input / Textarea / Select 是具体控件。label 不用 placeholder 代替；
// 错误通过 aria-invalid 表达，控件用 aria 变体类换 destructive 描边，
// 这样「有没有错」只有一个事实来源（Field 的 error）。
// 约束：样式只用 app.css @theme 的语义类名；组件不 import 字典。
import { useId } from "react";

import { ChevronDown } from "./icons";

// 表单控件共用的底子：44px 触控高度、8px 圆角、input 描边、card 底。
// 字号 text-base（16px）、sm: 起回落 text-sm：iOS Safari 对 <16px 的输入框
// 聚焦时自动放大页面、输完缩不回去，所以手机宽度必须 16px（#2423）；
// min-w-0 / max-w-full 让控件在并排网格里能收缩、不撑出容器。
// MoneyInput（./money-input）也复用这一串，避免两处各写一份。
export const CONTROL_CLASS =
  "w-full min-h-11 min-w-0 max-w-full rounded-control border border-input bg-card px-3 text-base sm:text-sm text-foreground";

/** Field 经 render prop 交给调用方铺到控件上的关联属性。 */
export type FieldControlProps = {
  id: string;
  "aria-describedby": string | undefined;
  "aria-invalid": "true" | undefined;
  /** Field 的 disabled 透传给控件，控件据此换 bg-muted 底。 */
  disabled: boolean;
};

export function Field({
  label,
  help,
  error,
  disabled = false,
  children,
}: {
  label: string;
  help?: string;
  error?: string;
  disabled?: boolean;
  children: (control: FieldControlProps) => React.ReactElement;
}) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy =
    [helpId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    // min-w-0：Field 是并排网格（日期 / 时间一行、地址行）的格子，默认
    // min-width:auto 会被日期时间框的固有宽度撑开、挤破卡片（#2423）。
    <div className="min-w-0">
      <label
        htmlFor={id}
        className={`mb-1.5 block text-sm font-medium ${disabled ? "text-muted-foreground" : ""}`}
      >
        {label}
      </label>
      {children({
        id,
        "aria-describedby": describedBy,
        "aria-invalid": error ? "true" : undefined,
        disabled,
      })}
      {help && (
        <p
          id={helpId}
          className="mt-1.5 text-[13px] text-muted-foreground"
        >
          {help}
        </p>
      )}
      {error && (
        // aria-live=polite：读屏播报字段错误（#983）。不用 role="alert"，
        // 那是打断性提示（MASTER.md 第 7 节，见 ./alert.tsx）。
        <p
          id={errorId}
          aria-live="polite"
          className="mt-1.5 text-[13px] text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}

// props 用 ComponentProps（不是 WithoutRef）：发布页街道框要把 ref 绑到
// 输入框上做候选列表的滚动定位（#2452），React 19 下 ref 走 props 透传，
// 旧类型把 ref 排除掉了。
// type=file 的原生内容（选择按钮 + 文件名）贴顶：行框只有约 24px，
// min-h-11 撑出的空隙全落在下方。上下各 9px 内边距后（44px 高 − 2px 描边
// − 24px 行框，上下各分一半）内容居中、44px 高不变（#2644，Chrome 实测；
// display:flex / 拉高 file-selector-button 对 file 输入都不生效）。只加在
// 文件框上：文本框、MoneyInput 共用的 CONTROL_CLASS 不动。
const FILE_INPUT_CLASS = "py-[9px]";

export function Input({
  className = "",
  ...rest
}: React.ComponentProps<"input">) {
  const classes = [
    CONTROL_CLASS,
    rest.type === "file" ? FILE_INPUT_CLASS : "",
    "aria-[invalid=true]:border-destructive",
    "disabled:bg-muted",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <input
      className={classes}
      {...rest}
    />
  );
}

export function Textarea({
  className = "",
  ...rest
}: React.ComponentPropsWithoutRef<"textarea">) {
  return (
    <textarea
      className={`${CONTROL_CLASS} min-h-[88px] py-2.5 aria-[invalid=true]:border-destructive disabled:bg-muted ${className}`}
      {...rest}
    />
  );
}

export function Select({
  className = "",
  children,
  ...rest
}: React.ComponentPropsWithoutRef<"select">) {
  return (
    <div className="relative">
      <select
        className={`${CONTROL_CLASS} appearance-none pr-10 aria-[invalid=true]:border-destructive disabled:bg-muted ${className}`}
        {...rest}
      >
        {children}
      </select>
      {/* 纯装饰箭头盖掉原生样式；图标自带 aria-hidden。 */}
      <ChevronDown
        size={16}
        className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}

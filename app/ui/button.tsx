// 基础按钮（MASTER.md 第 7 节）：primary / secondary / ghost / destructive / accent
// 五个 variant，md 44px / lg 48px 两个尺寸，loading 时禁用并显示 spinner。
// 约束：样式只用 app.css @theme 的语义类名；焦点框由 app.css 的全局 :focus-visible
// 提供，组件不自建 focus ring；组件不 import 字典，无障碍文案由调用方传 loadingLabel。
import { Link, type LinkProps } from "react-router";

import { Loader } from "./icons";

type Variant = "primary" | "secondary" | "ghost" | "destructive" | "accent";
type Size = "md" | "lg";

const VARIANT_CLASS: Record<Variant, string> = {
  primary: "bg-primary text-on-primary",
  secondary: "bg-card border border-input text-foreground",
  ghost: "text-primary hover:bg-muted",
  // destructive 没有配对的 on- 色 token，前景固定用白色。
  destructive: "bg-destructive text-white",
  accent: "bg-accent text-on-accent",
};

const SIZE_CLASS: Record<Size, string> = {
  md: "h-11",
  lg: "h-12",
};

const BASE_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-control font-semibold px-4";

type ButtonBaseProps = {
  variant?: Variant;
  size?: Size;
  /** 加载中：禁用并在文字前显示 spinner。 */
  loading?: boolean;
  /** 加载状态的屏幕阅读器文案（sr-only），调用方从字典取。 */
  loadingLabel?: string;
  className?: string;
  children?: React.ReactNode;
};

export type ButtonAsButton = ButtonBaseProps &
  Omit<React.ComponentPropsWithoutRef<"button">, keyof ButtonBaseProps> & {
    as?: "button";
  };

export type ButtonAsLink = ButtonBaseProps &
  Omit<LinkProps, keyof ButtonBaseProps> & {
    as: "link";
  };

export type ButtonProps = ButtonAsButton | ButtonAsLink;

/** 按钮外观的类名串：给不是 <button> / <Link> 却要长成按钮的元素用
 * （如 ./camera-photo-input 里关联 file input 的 <label>）。 */
export function buttonClasses(
  variant: Variant,
  size: Size,
  off: boolean,
): string {
  return [
    BASE_CLASS,
    VARIANT_CLASS[variant],
    SIZE_CLASS[size],
    off ? "opacity-60" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function ButtonContent({
  loading,
  loadingLabel,
  children,
}: Pick<ButtonBaseProps, "loading" | "loadingLabel" | "children">) {
  return (
    <>
      {loading && <Loader className="animate-spin" />}
      {loading && loadingLabel && (
        <span className="sr-only">{loadingLabel}</span>
      )}
      {children}
    </>
  );
}

export function Button(props: ButtonProps) {
  if (props.as === "link") {
    // <a> 没有 disabled：用 aria-disabled 表达语义，pointer-events-none 挡鼠标，
    // 键盘 Enter 仍会导航，所以再拦截默认行为。
    const {
      // as 是判别用的 prop，不透传到 <Link>（否则渲染出非法的 <a as="link">）。
      as,
      variant = "primary",
      size = "md",
      loading = false,
      loadingLabel,
      className = "",
      children,
      onClick,
      ...rest
    } = props;
    const classes = [
      buttonClasses(variant, size, loading),
      loading ? "pointer-events-none" : "",
      className,
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <Link
        {...rest}
        onClick={loading ? (event) => event.preventDefault() : onClick}
        aria-disabled={loading || undefined}
        className={classes}
      >
        <ButtonContent loading={loading} loadingLabel={loadingLabel}>
          {children}
        </ButtonContent>
      </Link>
    );
  }

  const {
    // as 是判别用的 prop，同样不透传到 <button>。
    as,
    variant = "primary",
    size = "md",
    loading = false,
    loadingLabel,
    className = "",
    children,
    disabled,
    ...rest
  } = props;
  const classes = [
    buttonClasses(variant, size, loading || (disabled ?? false)),
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={classes}
    >
      <ButtonContent loading={loading} loadingLabel={loadingLabel}>
        {children}
      </ButtonContent>
    </button>
  );
}

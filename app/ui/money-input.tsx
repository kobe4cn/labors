// MoneyInput（MASTER.md 第 7 节）：NZD 金额输入。左侧固定 NZ$ 前缀，
// inputMode="decimal" 唤起数字键盘；值保持字符串，由调用方用 parseNzdToCents
// 解析成整数 cents（不在组件里过浮点数）。
import { NZD_PREFIX } from "~/i18n/money";

import { CONTROL_CLASS } from "./field";

export function MoneyInput({
  className = "",
  ...rest
}: React.ComponentPropsWithoutRef<"input">) {
  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground"
      >
        {NZD_PREFIX}
      </span>
      <input
        inputMode="decimal"
        className={`${CONTROL_CLASS} pl-12 aria-[invalid=true]:border-destructive disabled:bg-muted ${className}`}
        {...rest}
      />
    </div>
  );
}

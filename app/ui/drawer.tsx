// 右侧抽屉（MASTER.md 第 7 节）：原生 <dialog> + showModal()——模态、Esc 关闭、
// 焦点圈在抽屉内都由浏览器提供。写法同 ConfirmDialog（app/ui/dialog.tsx）：
// 打开前把 document.activeElement 存进 ref，onClose（任何关闭路径都触发）后
// 把焦点还给触发元素（历史表格的行）。定位靠右、高度占满：dialog:modal 的
// margin: auto 会被 preflight 的 * { margin: 0 } 盖掉，显式 m-0 ml-auto 让
// margin-left:auto 把抽屉推到最右。SSR / 关闭态输出不带 open 属性（带 open
// 会变成非模态并水合不一致），showModal 只在 effect 里调。
import { useEffect, useRef } from "react";

import { Button } from "./button";

export function Drawer({
  open,
  title,
  onClose,
  closeLabel,
  children,
}: {
  open: boolean;
  title: React.ReactNode;
  onClose: () => void;
  /** 关闭按钮文案由调用方传入（组件不 import 字典）。 */
  closeLabel: string;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      restoreFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    // 卡片只用边框，浮层才加阴影（MASTER.md 第 7 节）；backdrop 变体给遮罩上色。
    // max-h-none：UA 的 dialog:modal { max-height: calc(100% - 2em - 6px) }
    // 会把 h-dvh 封顶，抽屉底下露出一截遮罩。
    // dialog 本身不能设 display（flex 等）：类选择器的 specificity 会盖过
    // UA 的 dialog:not([open]) { display: none }，关闭后抽屉仍然可见；flex
    // 布局全部放在内层 div 上（ConfirmDialog 不设 display，无此问题）。
    <dialog
      ref={dialogRef}
      onClose={() => {
        onClose();
        restoreFocusRef.current?.focus();
      }}
      className="m-0 ml-auto h-dvh max-h-none w-96 max-w-[calc(100vw-2rem)] border-l border-border bg-background p-0 text-foreground shadow-lg backdrop:bg-foreground/45"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-base font-semibold">{title}</h2>
          <Button variant="secondary" onClick={() => dialogRef.current?.close()}>
            {closeLabel}
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-3">{children}</div>
      </div>
    </dialog>
  );
}

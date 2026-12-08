// 确认弹窗（MASTER.md 第 7 节）：原生 <dialog> + showModal()——模态、Esc 关闭、
// 焦点圈在弹窗内都由浏览器提供；涉及资金的确认（取消工单退款等）由调用方在
// children 里写明金额与对象。打开前把 document.activeElement 存进 ref，onClose
// （任何关闭路径都触发）后把焦点还给触发元素；Button 不是 forwardRef，拿不到
// 触发按钮的 ref，所以存 activeElement 代替。
// SSR / 关闭态输出不带 open 属性（带 open 会变成非模态并水合不一致），showModal
// 只在 effect 里调，不在渲染期碰 DOM。
import { useEffect, useRef } from "react";

import { Button } from "./button";

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel,
  cancelLabel,
  tone = "default",
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  children: React.ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** destructive 时确认按钮用红底（取消工单等不可逆操作）。 */
  tone?: "default" | "destructive";
  onConfirm: () => void;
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

  function close() {
    dialogRef.current?.close();
  }

  return (
    // 卡片只用边框，浮层才加阴影（MASTER.md 第 7 节）；backdrop 变体给遮罩上色。
    <dialog
      ref={dialogRef}
      onClose={() => {
        onOpenChange(false);
        restoreFocusRef.current?.focus();
      }}
      // m-auto 必须显式写：Tailwind preflight 的 * { margin: 0 } 会盖掉 UA 给
      // dialog:modal 的 margin: auto，弹窗会钉在左上角；宽度定档 384px（内容短时
      // 不至于缩成窄条），窄屏用 max-w 收缩。
      className="m-auto w-96 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-background p-0 text-foreground shadow-lg backdrop:bg-foreground/45"
    >
      <div className="w-full max-w-md p-4">
        <h2 className="text-base font-semibold">{title}</h2>
        <div className="mt-2 text-sm text-muted-foreground">{children}</div>
        {/* 取消在确认前：打开后首个焦点落在非破坏性操作上（preview.html 同序）。 */}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={close}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone === "destructive" ? "destructive" : "primary"}
            onClick={() => {
              onConfirm();
              close();
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </dialog>
  );
}

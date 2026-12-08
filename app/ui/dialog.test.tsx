// ConfirmDialog 渲染测试（SSR 侧）：原生 <dialog> 且不带 open 属性（带 open 会变成
// 非模态并水合不一致）、标题与取消 / 确认按钮齐全。showModal、Esc、焦点归还只能靠
// 浏览器检查（vitest 环境是 node，没有 DOM）。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ConfirmDialog } from "./dialog";

function renderDialog(props: Partial<React.ComponentProps<typeof ConfirmDialog>>) {
  return renderToStaticMarkup(
    <ConfirmDialog
      open={false}
      onOpenChange={() => {}}
      title="Dialog title"
      confirmLabel="Confirm it"
      cancelLabel="Cancel it"
      onConfirm={() => {}}
      {...props}
    >
      Dialog body
    </ConfirmDialog>,
  );
}

describe("ConfirmDialog", () => {
  it("SSR 输出原生 <dialog>，不带 open 属性", () => {
    const html = renderDialog({});

    expect(html).toContain("<dialog");
    expect(html).not.toContain("<dialog open");
    // showModal 由 effect 在浏览器侧调用，不能出现在静态标记里。
    expect(html).not.toContain("showModal");
  });

  it("标题与取消 / 确认两个按钮都渲染", () => {
    const html = renderDialog({});

    expect(html).toContain("Dialog title");
    expect(html).toContain("Cancel it");
    expect(html).toContain("Confirm it");
  });

  it("destructive 色调的确认按钮用 destructive variant", () => {
    const html = renderDialog({ tone: "destructive" });

    expect(html).toMatch(/bg-destructive text-white/);
  });
});

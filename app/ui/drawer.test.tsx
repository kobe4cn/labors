// Drawer 渲染测试（SSR 侧）：原生 <dialog> 且不带 open 属性（带 open 会变成
// 非模态并水合不一致）、标题与关闭按钮齐全。showModal、Esc、焦点归还只能靠
// 浏览器检查（vitest 环境是 node，没有 DOM）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Drawer } from "./drawer";

function renderDrawer(props: Partial<React.ComponentProps<typeof Drawer>>) {
  return renderToStaticMarkup(
    <Drawer
      open={false}
      title="Drawer title"
      onClose={() => {}}
      closeLabel="Close"
      {...props}
    >
      Drawer body
    </Drawer>,
  );
}

describe("Drawer", () => {
  it("SSR 输出原生 <dialog>，不带 open 属性", () => {
    const html = renderDrawer({});

    expect(html).toContain("<dialog");
    expect(html).not.toContain("<dialog open");
    // showModal 由 effect 在浏览器侧调用，不能出现在静态标记里。
    expect(html).not.toContain("showModal");
  });

  it("标题与关闭按钮都渲染", () => {
    const html = renderDrawer({});

    expect(html).toContain("Drawer title");
    expect(html).toContain("Close");
  });
});

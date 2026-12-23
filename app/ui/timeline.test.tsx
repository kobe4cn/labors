// Timeline 的 failed 节点（#2663）：流程终止的警示节点（如 No-show）用红色
// x-circle，不能沿用 done 的绿色对勾。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CheckCircle, XCircle } from "./icons";
import { Timeline } from "./timeline";

describe("Timeline", () => {
  it("failed 节点：XCircle 图标 + text-destructive，不是绿色对勾，也不带 aria-current", () => {
    const html = renderToStaticMarkup(
      <Timeline items={[{ label: "No-show", time: "10 Jan 2027", state: "failed" }]} />,
    );
    const failedIcon = renderToStaticMarkup(
      <XCircle size={20} className="text-destructive shrink-0" />,
    );
    const doneIcon = renderToStaticMarkup(
      <CheckCircle size={20} className="text-success shrink-0" />,
    );

    expect(html).toContain(failedIcon);
    expect(html).not.toContain(doneIcon);
    expect(html).not.toContain("text-success");
    expect(html).toContain('<p class="text-sm font-semibold text-destructive">No-show</p>');
    expect(html).not.toContain("aria-current");
  });

  it("done 节点仍是绿色对勾（对照，确认上面断言能区分两种状态）", () => {
    const html = renderToStaticMarkup(
      <Timeline items={[{ label: "Grabbed", state: "done" }]} />,
    );
    expect(html).toContain(
      renderToStaticMarkup(<CheckCircle size={20} className="text-success shrink-0" />),
    );
  });
});

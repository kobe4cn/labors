// 网关外退款登记页渲染测试（#2094，#2196 改）：loader / action 契约在
// operator.jobs.$jobId.refunds.test.ts；这里只测组件把下发数据渲染成什么
// ——分录摘要按来源显示本地化标签（表格与确认框，中英文，不显示账本
// memo 原文）、提交进行中各行「登记退款」按钮禁用、按分录逐条退的提示、
// 空状态。写法照 operator.jobs.$jobId.render.test.tsx（createRoutesStub，
// loaderData 手造，渲染不碰库）；表格与确认框摘要是导出的展示组件，
// 直接 renderToStaticMarkup（仓库没有 jsdom，弹窗与提交要靠浏览器事件）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import {
  default as OperatorRefundRegistrationPage,
  RegistrationConfirmDetails,
  RegistrationTable,
  type EntryRow,
} from "./operator.jobs.$jobId.refunds";
import { buttonTagsByName } from "../test/markup";
import type { Lang } from "../i18n";

const ENTRIES: EntryRow[] = [
  { id: "entry-1", source: "jobPrice", amount: 10_000, at: "8 Dec, 8:00 pm" },
  { id: "entry-2", source: "serviceFee", amount: 1_100, at: "8 Dec, 8:00 pm" },
];

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  jobTitle: "Move a fridge",
  entries: ENTRIES,
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId.refunds",
      path: "/operator/jobs/:jobId/refunds",
      Component: OperatorRefundRegistrationPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1/refunds"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId.refunds": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

/** 文字正好等于 text 的 <td>（整段开标签加内容）：先断言目标单元格存在
 * 且唯一，再谈「不含 memo 原文」（#1101 的教训：否定断言不先定位会空过）。
 * 这里的标签文字没有正则特殊字符。 */
function cellTags(html: string, text: string): string[] {
  return html.match(new RegExp(`<td[^>]*>${text}</td>`, "g")) ?? [];
}

describe("/operator/jobs/:jobId/refunds 渲染（#2094、#2196）", () => {
  it("en：表格摘要列按来源显示 Job price / Service Fee，表头不再是 Memo，金额与返回链接都在", () => {
    const html = render();
    expect(cellTags(html, "Job price")).toHaveLength(1);
    expect(cellTags(html, "Service Fee")).toHaveLength(1);
    expect(html.match(/<th[^>]*>Source<\/th>/)).toHaveLength(1);
    // 单元格已存在且唯一，整页再断言 memo 原文一处都不出现。
    expect(html).not.toContain("Refund Secured Amount");
    expect(html).not.toContain("Refund Service Fee");
    expect(html).toContain("$100.00");
    expect(html).toContain("$11.00");
    expect(html).toContain('href="/operator/jobs/job-1"');
    expect(html).toContain("Back to job");
  });

  it("zh-CN：表格摘要列按来源显示 工单价格 / 平台服务费，不显示账本 memo 原文", () => {
    const html = render({ lang: "zh-CN" });
    expect(cellTags(html, "工单价格")).toHaveLength(1);
    expect(cellTags(html, "平台服务费")).toHaveLength(1);
    expect(html.match(/<th[^>]*>来源<\/th>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Secured Amount");
    expect(html).not.toContain("Refund Service Fee");
  });

  it("en：确认框的分录一项显示 Job price，不显示 memo 原文", () => {
    const html = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={ENTRIES[0]!}
        draft={{ refundId: "re_confirm_1", reason: "Refunded in Stripe" }}
        lang="en"
      />,
    );
    expect(html.match(/<dd[^>]*>Job price<\/dd>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Secured Amount");
    // 其余三项照旧：金额、退款号、原因。
    expect(html).toContain("re_confirm_1");
    expect(html).toContain("Refunded in Stripe");
  });

  it("zh-CN：确认框的分录一项显示 平台服务费，不显示 memo 原文", () => {
    const html = renderToStaticMarkup(
      <RegistrationConfirmDetails
        entry={ENTRIES[1]!}
        draft={{ refundId: "re_confirm_2", reason: "Stripe 后台手工退" }}
        lang="zh-CN"
      />,
    );
    expect(html.match(/<dd[^>]*>平台服务费<\/dd>/)).toHaveLength(1);
    expect(html).not.toContain("Refund Service Fee");
  });

  // #2139：提示要写明按分录逐条退款、金额必须等于分录。
  it("页面顶部有按分录逐条退款的提示", () => {
    const html = render();
    expect(html).toContain("one refund per entry");
    expect(html).toContain("must equal the entry amount exactly");
  });

  it("busy=true：表格里每个「登记退款」按钮都禁用（#2196）", () => {
    const html = renderToStaticMarkup(
      <RegistrationTable
        entries={ENTRIES}
        lang="en"
        busy
        onSelect={() => {}}
      />,
    );
    const buttons = buttonTagsByName(html, "Register refund");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toMatch(/<button\b[^>]*disabled/);
    }
  });

  it("busy=false：行按钮都可用", () => {
    const html = renderToStaticMarkup(
      <RegistrationTable
        entries={ENTRIES}
        lang="en"
        busy={false}
        onSelect={() => {}}
      />,
    );
    const buttons = buttonTagsByName(html, "Register refund");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).not.toMatch(/<button\b[^>]*disabled/);
    }
  });

  it("没有待登记分录：空状态，也没有行按钮", () => {
    const html = render({ entries: [] });
    expect(html).toContain("No refund entries to register");
    expect(buttonTagsByName(html, "Register refund")).toHaveLength(0);
    expect(html).not.toContain("Refund Secured Amount");
  });
});

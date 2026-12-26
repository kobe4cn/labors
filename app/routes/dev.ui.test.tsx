// /dev/ui 展示页测试：loader 的语言改从 getLang（用户偏好 / lang cookie，
// #76）取、生产构建 404（#5 决定 4）、中英文渲染都来自字典（含 11 个状态
// 徽章、Requester/Worker 两版价格拆分）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Route } from "./+types/dev.ui";

import DevUi, { loader, meta } from "./dev.ui";
import { serializeLangCookie } from "../i18n/lang.server";

function requestWithCookie(cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/dev/ui", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dev/ui loader", () => {
  it("语言随 lang cookie 返回", async () => {
    const cookie = await serializeLangCookie("zh-CN");
    const data = await loader(requestWithCookie(cookie));

    expect(data.lang).toBe("zh-CN");
  });

  it("无 cookie 时默认 en", async () => {
    const data = await loader(requestWithCookie());

    expect(data.lang).toBe("en");
  });

  it("生产构建下抛出 status 404", async () => {
    vi.stubEnv("PROD", true);

    let caught: unknown;
    try {
      await loader(requestWithCookie());
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("dev/ui meta", () => {
  it("标题来自字典", async () => {
    const data = await loader(requestWithCookie());
    const metas = meta({ loaderData: data } as Route.MetaArgs);

    expect(metas).toContainEqual({ title: "UI components · Worko" });
  });
});

/** 展示页里的徽章元素（StatusBadge 渲染的 span，连 class、图标和文字）：
 *  页面上只有徽章用 rounded-full。按元素断言用（#1101、#1415）。 */
function badges(html: string): string[] {
  return html.match(/<span class="[^"]*rounded-full[^"]*">[\s\S]*?<\/span>/g) ?? [];
}

/** 徽章元素里的文字（去掉 svg 图标等标签）。 */
function badgeText(badge: string): string {
  return badge.replace(/<[^>]+>/g, "");
}

describe("dev/ui 渲染", () => {
  // 路由组件需要 data router 上下文，createRoutesStub + hydrationData 同步渲染。
  async function renderPage(cookie?: string) {
    const data = await loader(requestWithCookie(cookie));
    const Stub = createRoutesStub([
      { id: "dev-ui", path: "/dev/ui", Component: DevUi },
    ]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/dev/ui"]}
        hydrationData={{ loaderData: { "dev-ui": data } }}
      />,
    );
  }

  it("英文：十一个状态徽章各有图标与文字，色调与 MASTER.md 第 8 节一致", async () => {
    const html = await renderPage();

    // 按徽章元素断言（#1415 补上 Expired / Awaiting payment / Payment
    // failed）：正好 11 个，文字按 BADGE_STATUSES 的顺序，每个都带图标。
    const items = badges(html);
    expect(items).toHaveLength(11);
    expect(items.map(badgeText)).toEqual([
      "Open",
      "Grabbed",
      "Checked in",
      "Evidence submitted",
      "Accepted",
      "Paid out",
      "Awaiting payment",
      "Payment failed",
      "Cancelled",
      "Expired",
      "Sent back",
    ]);
    for (const item of items) {
      expect(item).toContain("<svg");
    }
    // 色调（MASTER.md 第 8 节）：evidenceSubmitted、pendingPayment 是
    // warning；cancelled / expired / paymentFailed 是 destructive。
    const toneOf = (text: string) =>
      items.find((item) => badgeText(item) === text);
    expect(toneOf("Evidence submitted")).toContain("bg-warning-soft");
    expect(toneOf("Awaiting payment")).toContain("bg-warning-soft");
    expect(toneOf("Cancelled")).toContain("bg-destructive-soft");
    expect(toneOf("Expired")).toContain("bg-destructive-soft");
    expect(toneOf("Payment failed")).toContain("bg-destructive-soft");
    // 被打回（rejected）的徽章是「Sent back」（#1259）：上面按元素的
    // 文字表里只有这一个；整页不再出现「Rejected」。
    expect(html).not.toContain(">Rejected<");
  });

  it("英文：Requester 版三行价格，Worker 版只有 Job price", async () => {
    const html = await renderPage();

    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Total due");
    // Service Fee 只在 Requester 版出现一次。
    expect(html.match(/Service Fee/g)).toHaveLength(1);
  });

  it("英文：错误示例带 aria-invalid 与错误文字，禁用示例不可输入", async () => {
    const html = await renderPage();

    expect(html).toContain("Choose a suburb from the list.");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("Contact phone");
    expect(html).toMatch(/<input[^>]+disabled/);
  });

  it("英文：MoneyInput 是 decimal 键盘加 NZ$ 前缀", async () => {
    const html = await renderPage();

    // React 19 静态标记保留 inputMode 驼峰写法，浏览器按 HTML 属性大小写不敏感解析。
    expect(html).toContain('inputMode="decimal"');
    expect(html).toContain("NZ$");
  });

  it("英文：Layout 区有 PageHeader、EmptyState 与四种 Alert", async () => {
    const html = await renderPage();

    expect(html).toContain("Layout");
    expect(html).toContain("My jobs");
    expect(html).toContain("Post a job");
    expect(html).toContain("No jobs yet");
    expect(html).toContain("First come, first served");
    expect(html).toContain("Payout sent");
    expect(html).toContain("Evidence due soon");
    expect(html).toContain("Payout failed");
    // warning / destructive 用 role="alert"，info / success 用 role="status"。
    expect(html.match(/role="alert"/g)).toHaveLength(2);
    expect(html.match(/role="status"/g)).toHaveLength(2);
  });

  it("英文：Timeline 当前节点带 aria-current，DataTable 金额列右对齐、空表有空态", async () => {
    const html = await renderPage();

    expect(html).toContain("Timeline");
    expect(html).toContain('aria-current="step"');
    expect(html).toContain("Data table");
    expect(html).toMatch(/<th[^>]*text-right tabular-nums/);
    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Fence painting");
    expect(html).toContain("No jobs to show yet.");
  });

  it("英文：两个确认弹窗的触发、标题、金额与按钮文案，<dialog> 不带 open", async () => {
    const html = await renderPage();

    expect(html).toContain("Discard draft");
    expect(html).toContain("Discard this draft?");
    expect(html).toContain("Your changes will be lost.");
    expect(html).toContain("Cancel this job");
    expect(html).toContain("The Job price will be refunded in full to:");
    expect(html).toContain("NZ$120.00");
    expect(html).toContain("Yes, refund in full");
    expect(html).not.toContain("<dialog open");
  });

  it("中文：状态、价格、表单文案都来自中文字典", async () => {
    const cookie = await serializeLangCookie("zh-CN");
    const html = await renderPage(cookie);

    expect(html).toContain("UI 组件");
    expect(html).toContain("已提交完工凭证");
    expect(html).toContain("已打款");
    expect(html).toContain("已取消");
    // 被打回（rejected）的徽章是「被打回」（#1259），不再是「已拒绝」。
    expect(html.match(/>被打回</g)).toHaveLength(1);
    expect(html).not.toContain(">已拒绝<");
    // 十一个徽章按元素断言文字，含 #1415 补的已过期 / 待付款 / 支付失败。
    expect(badges(html).map(badgeText)).toEqual([
      "可抢",
      "已抢单",
      "已签到",
      "已提交完工凭证",
      "已验收",
      "已打款",
      "待付款",
      "支付失败",
      "已取消",
      "已过期",
      "被打回",
    ]);
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("合计应付");
    expect(html).toContain("请从列表选择所在城区。");
    // Service Fee 的中文只在 Requester 版出现一次。
    expect(html.match(/平台服务费/g)).toHaveLength(1);
  });

  it("中文：新区块（布局 / 时间线 / 数据表 / 对话框）文案都来自中文字典", async () => {
    const cookie = await serializeLangCookie("zh-CN");
    const html = await renderPage(cookie);

    expect(html).toContain("布局");
    expect(html).toContain("我的工单");
    expect(html).toContain("还没有工单");
    expect(html).toContain("先到先得");
    expect(html).toContain("打款失败");
    expect(html).toContain("时间线");
    expect(html).toContain("数据表");
    expect(html).toContain("金额");
    expect(html).toContain("还没有可展示的工单。");
    expect(html).toContain("对话框");
    expect(html).toContain("放弃这份草稿？");
    expect(html).toContain("工单价格将全额退还给：");
    expect(html).toContain("NZ$120.00");
  });

  it("英文：Shells 区展示三套外壳，导航文字来自字典、每个导航一个当前项", async () => {
    const html = await renderPage();

    expect(html).toContain("App shells");
    // Worker 1 + Requester responsive（桌面 + 手机）2 + Requester 窄预览 1 + Operator 1。
    expect(html.match(/<nav /g)).toHaveLength(5);
    expect(html.match(/aria-current="page"/g)).toHaveLength(5);
    // 每个 nav 的 aria-label 可区分。
    expect(html).toContain('aria-label="Worker main navigation"');
    expect(html).toContain('aria-label="Requester main navigation"');
    expect(html).toContain('aria-label="Requester mobile navigation"');
    expect(html).toContain('aria-label="Operator main navigation"');
    // Worker 底部 4 项、Requester 导航与手机底栏、Operator 8 项。
    expect(html).toContain("Assignments");
    expect(html).toContain("Earnings");
    expect(html).toContain("Favorites &amp; blocks");
    expect(html).toContain("Billing");
    expect(html).toContain("Post");
    expect(html).toContain("Overview");
    expect(html).toContain("Credential review");
    expect(html).toContain("Payouts &amp; reconciliation");
    // Operator 名字、权限标签与窄预览说明来自字典。
    expect(html).toContain("Ana O.");
    expect(html).toContain("Finance");
    expect(html).toContain("Phone 390");
  });

  it("中文：三套外壳的导航、权限与示例文案都来自中文字典", async () => {
    const cookie = await serializeLangCookie("zh-CN");
    const html = await renderPage(cookie);

    expect(html).toContain("应用外壳");
    expect(html.match(/<nav /g)).toHaveLength(5);
    expect(html.match(/aria-current="page"/g)).toHaveLength(5);
    expect(html).toContain("抢单");
    expect(html).toContain("收入");
    expect(html).toContain("收藏与拉黑");
    expect(html).toContain("账单");
    expect(html).toContain("概览");
    expect(html).toContain("履约");
    // Dispute 按导航元素断言（#1101）：整页 toContain 会因别处碰巧出现同词
    // 而空过；先有正向断言再否定（#1171：zh-CN 值不再有「争议」）。
    expect(html.match(/>Dispute</g)).toHaveLength(1);
    expect(html).not.toContain("争议");
    expect(html).toContain("Credential 审核");
    expect(html).toContain("打款与对账");
    expect(html).not.toContain("Payout 与对账");
    expect(html).toContain("安娜");
    expect(html).toContain("财务");
    expect(html).toContain('aria-label="工人主导航"');
    expect(html).toContain("手机 390");
  });
});

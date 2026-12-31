// 「我的工单」渲染测试（142）：PC 表格里 Job 价格与 Service Fee 分两列、
// 手机卡片分两行（ADR 0004）；标题链接到详情页。写法照
// app/routes/login.render.test.tsx（createRoutesStub + hydrationData），
// 布局与页面两层一起挂进 stub，顺带验证外壳的导航接线。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobsPage from "./requester.jobs";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";
import { linkHrefsByName } from "../test/markup";

// 与 requester.jobs.tsx loader 下发的行结构一致（timeWindow 已格式化）。
const ROWS: Array<{
  id: string;
  title: string;
  status: BadgeStatus;
  isDelivery: boolean;
  timeWindow: string;
  jobPriceCents: number;
  serviceFeeCents: number;
  organizationName: string | null;
  translatedTitle?: string;
}> = [
  {
    id: "job-1",
    title: "Garden tidy-up",
    status: "open",
    isDelivery: false,
    timeWindow: "9 Jan 2027, 9:00 am – 11:00 am",
    jobPriceCents: 12000,
    serviceFeeCents: 900,
    organizationName: null,
  },
];

// Organization 名下的 Job 的行（#985）：organizationName 带 Organization 名。
const ORG_ROWS: typeof ROWS = [
  ROWS[0]!,
  {
    id: "job-2",
    title: "Site cleanup",
    status: "open",
    isDelivery: false,
    timeWindow: "10 Jan 2027, 9:00 am – 11:00 am",
    jobPriceCents: 45000,
    serviceFeeCents: 3375,
    organizationName: "Kiwi Builders Ltd",
  },
];

function renderJobs(rows: typeof ROWS, lang: Lang = "en"): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs",
          path: "jobs",
          Component: RequesterJobsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          // #3625 起 loader 还下发分页字段：单页（total ≤ 50）时 Pager
          // 不渲染，这里的渲染断言与分页无关。
          "routes/requester.jobs": {
            lang,
            rows,
            page: 1,
            total: rows.length,
            pageSize: 50,
          },
        },
      }}
    />,
  );
}

/** 页面上所有状态徽章的完整 HTML：徽章是带 whitespace-nowrap 的圆角
 *  span（app/ui/status-badge.tsx 的 TONE_CLASS + 固定类），svg 里没有
 *  嵌套 span，非贪婪到第一个 </span> 就是徽章本身。 */
function statusBadges(html: string): string[] {
  return html.match(/<span class="[^"]*whitespace-nowrap[^"]*">[\s\S]*?<\/span>/g) ?? [];
}

/** 支付失败的单（#695 Q1=A）：还没记账，loader 下发的两格是付款记录里
 *  的金额（12000 / 630），不是账本净额 0。 */
const FAILED_ROW: (typeof ROWS)[number] = {
  id: "job-failed",
  title: "Fence painting",
  status: "paymentFailed",
  isDelivery: false,
  timeWindow: "9 Jan 2027, 9:00 am – 11:00 am",
  jobPriceCents: 12000,
  serviceFeeCents: 630,
  organizationName: null,
};

/** 待付款的单（#1411 补）同样还没记账：两格是付款记录的金额（30000 /
 *  1500）。 */
const PENDING_ROW: (typeof ROWS)[number] = {
  ...FAILED_ROW,
  id: "job-pending",
  status: "pendingPayment",
  jobPriceCents: 30000,
  serviceFeeCents: 1500,
};

/** PC 表格里标题链接指向某张 Job 的那一行（<tr>…</tr>），恰好一行。 */
function tableRowOf(html: string, jobId: string): string {
  const matches = (html.match(/<tr\b[\s\S]*?<\/tr>/g) ?? []).filter(
    (row) => row.includes(`href="/requester/jobs/${jobId}"`),
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

/** 一行里的各个单元格（<td>…</td>）。 */
function cellsOf(row: string): string[] {
  return row.match(/<td\b[^>]*>[\s\S]*?<\/td>/g) ?? [];
}

/** 手机卡片里标题链接指向某张 Job 的那一张（<li>…</li>），恰好一张。 */
function phoneCardOf(html: string, jobId: string): string {
  const matches = (html.match(/<li\b[\s\S]*?<\/li>/g) ?? []).filter(
    (card) => card.includes(`href="/requester/jobs/${jobId}"`),
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

/** 片段里指向某张 Job 付款页的 <a>（开标签到闭标签）：按元素断言「去付款」
 *  链接的文案与个数，不在整页里搜字（#1101）。 */
function payLinksOf(html: string, jobId: string): string[] {
  return (
    html.match(
      new RegExp(
        `<a\\b[^>]*href="/requester/jobs/${jobId}/pay"[^>]*>[\\s\\S]*?<\\/a>`,
        "g",
      ),
    ) ?? []
  );
}

describe("/requester/jobs 渲染（en）", () => {
  it("PC 表格：Job 价格与 Service Fee 各一列，不合成总价", () => {
    const html = renderJobs(ROWS);

    // 两列表头都在（common.term.jobPrice / common.term.serviceFee）。
    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Time Window");
    // 两个金额分开出现：表格里各一次，手机卡片里各一次。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    // 没有把两笔钱合成一个总价 NZ$129.00。
    expect(html).not.toContain("NZ$129.00");
  });

  it("每行有标题、状态徽章与时间窗口；标题链接到详情页", () => {
    const html = renderJobs(ROWS);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain('href="/requester/jobs/job-1"');
    // StatusBadge 的文字（requester.status.open，Requester 视角，#159）。
    expect(html).toContain("Waiting for a worker");
    expect(html).toContain("9 Jan 2027, 9:00 am – 11:00 am");
  });

  // #2682：标题显示译文（translatedTitle ?? title）。假译文用不包含
  // 原文子串的「花园整理」，才能断言原标题整条不出现。按链接的可访问
  // 名找（vitest 没有 DOM，用 linkHrefsByName 代替 getByRole("link",
  // { name })）：PC 表格与手机卡片各渲染一个标题链接，都是译文、都指向
  // 详情页；否定断言前先断言链接存在。
  it("行带 translatedTitle 时 PC 表格与手机卡片都显示译文，不显示原标题（#2682）", () => {
    const html = renderJobs([{ ...ROWS[0]!, translatedTitle: "花园整理" }]);

    expect(linkHrefsByName(html, "花园整理")).toEqual([
      "/requester/jobs/job-1",
      "/requester/jobs/job-1",
    ]);
    expect(html).not.toContain("Garden tidy-up");
  });

  it("open 的徽章是 Requester 视角的文字，不再是「Open」（#159）", () => {
    const html = renderJobs(ROWS);

    // 精确到徽章元素：整个页面查「不含 Open」会撞上别的英文
    //（如空状态文案），只对每个徽章断言。
    const badges = statusBadges(html);
    // PC 表格一行 + 手机卡片一张，各一个徽章。
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge).toContain("Waiting for a worker");
      expect(badge).not.toContain("Open");
    }
  });

  it("手机宽度用卡片列表（md:hidden），PC 表格在 md: 以上显示", () => {
    const html = renderJobs(ROWS);

    // 表格容器 hidden md:block；卡片列表 md:hidden。
    expect(html).toContain("hidden md:block");
    expect(html).toContain("md:hidden");
    // 卡片列表是 ul，包在 md:hidden 的容器里。
    expect(html).toMatch(/<ul[^>]*class="[^"]*md:hidden/);
  });

  it("送货类 checkedIn 的徽章是「Picked up」，不再是签到文案（#958 拆 3）", () => {
    const html = renderJobs([
      { ...ROWS[0]!, status: "checkedIn", isDelivery: true },
    ]);

    // PC 表格一行 + 手机卡片一张，各一个徽章。
    const badges = statusBadges(html);
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge).toContain("Picked up");
      expect(badge).not.toContain("Checked in");
    }
  });

  it("非送货类 checkedIn 的徽章仍是签到文案「Checked in」（#958 拆 3）", () => {
    const html = renderJobs([
      { ...ROWS[0]!, status: "checkedIn", isDelivery: false },
    ]);

    for (const badge of statusBadges(html)) {
      expect(badge).toContain("Checked in");
      expect(badge).not.toContain("Picked up");
    }
  });

  it("其余状态沿用 common.status 的文字（evidenceSubmitted，#159）", () => {
    const html = renderJobs([
      { ...ROWS[0]!, status: "evidenceSubmitted" },
    ]);

    expect(html).toContain("Evidence submitted");
  });

  it("Grab 后取消的行显示 Cancelled 徽章（common.status.cancelled，#782）", () => {
    const html = renderJobs([{ ...ROWS[0]!, status: "cancelled" }]);

    expect(html).toContain("Cancelled");
    expect(html).not.toContain("Withdrawn");
  });
});

describe("/requester/jobs 渲染：待付款 / 支付失败的单金额取付款记录（#695 Q1=A）", () => {
  it("PC 表格：徽章「Payment failed」，Job 价格与 Service Fee 两格是付款记录的金额，不是 NZ$0.00", () => {
    const html = renderJobs([FAILED_ROW]);

    // 先断言这一行存在且唯一、列数齐全（标题、状态、时间窗口、Job
    // 价格、Service Fee、Organization），再按下标取格。
    const row = tableRowOf(html, "job-failed");
    const cells = cellsOf(row);
    expect(cells).toHaveLength(6);
    expect(statusBadges(cells[1]!)).toHaveLength(1);
    expect(statusBadges(cells[1]!)[0]).toContain("Payment failed");
    expect(cells[3]).toContain("NZ$120.00");
    expect(cells[4]).toContain("NZ$6.30");
    expect(row).not.toContain("NZ$0.00");
  });

  it("手机卡片：同样的徽章与两笔金额，标签与金额成对出现", () => {
    const html = renderJobs([FAILED_ROW]);

    const card = phoneCardOf(html, "job-failed");
    const badges = statusBadges(card);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toContain("Payment failed");
    expect(card).toMatch(
      /Job price<\/span><span class="tabular-nums">NZ\$120\.00<\/span>/,
    );
    expect(card).toMatch(
      /Service Fee<\/span><span class="tabular-nums">NZ\$6\.30<\/span>/,
    );
    expect(card).not.toContain("NZ$0.00");
  });

  it("zh-CN：徽章「支付失败」，两格金额相同", () => {
    const html = renderJobs([FAILED_ROW], "zh-CN");

    const cells = cellsOf(tableRowOf(html, "job-failed"));
    expect(cells).toHaveLength(6);
    expect(statusBadges(cells[1]!)[0]).toContain("支付失败");
    expect(cells[3]).toContain("NZ$120.00");
    expect(cells[4]).toContain("NZ$6.30");

    const card = phoneCardOf(html, "job-failed");
    expect(statusBadges(card)[0]).toContain("支付失败");
    expect(card).toMatch(
      /工单价格<\/span><span class="tabular-nums">NZ\$120\.00<\/span>/,
    );
    expect(card).toMatch(
      /平台服务费<\/span><span class="tabular-nums">NZ\$6\.30<\/span>/,
    );
  });

  it("PC 表格：徽章「Awaiting payment」，Job 价格与 Service Fee 两格是付款记录的金额，不是 NZ$0.00", () => {
    const html = renderJobs([PENDING_ROW]);

    const row = tableRowOf(html, "job-pending");
    const cells = cellsOf(row);
    expect(cells).toHaveLength(6);
    expect(statusBadges(cells[1]!)).toHaveLength(1);
    expect(statusBadges(cells[1]!)[0]).toContain("Awaiting payment");
    expect(cells[3]).toContain("NZ$300.00");
    expect(cells[4]).toContain("NZ$15.00");
    expect(row).not.toContain("NZ$0.00");
  });

  it("手机卡片：待付款的徽章与两笔付款记录金额，标签与金额成对出现", () => {
    const html = renderJobs([PENDING_ROW]);

    const card = phoneCardOf(html, "job-pending");
    const badges = statusBadges(card);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toContain("Awaiting payment");
    expect(card).toMatch(
      /Job price<\/span><span class="tabular-nums">NZ\$300\.00<\/span>/,
    );
    expect(card).toMatch(
      /Service Fee<\/span><span class="tabular-nums">NZ\$15\.00<\/span>/,
    );
    expect(card).not.toContain("NZ$0.00");
  });

  it("zh-CN：徽章「待付款」，两格金额相同", () => {
    const html = renderJobs([PENDING_ROW], "zh-CN");

    const cells = cellsOf(tableRowOf(html, "job-pending"));
    expect(cells).toHaveLength(6);
    expect(statusBadges(cells[1]!)[0]).toContain("待付款");
    expect(cells[3]).toContain("NZ$300.00");
    expect(cells[4]).toContain("NZ$15.00");

    const card = phoneCardOf(html, "job-pending");
    expect(statusBadges(card)).toHaveLength(1);
    expect(statusBadges(card)[0]).toContain("待付款");
    expect(card).toMatch(
      /工单价格<\/span><span class="tabular-nums">NZ\$300\.00<\/span>/,
    );
    expect(card).toMatch(
      /平台服务费<\/span><span class="tabular-nums">NZ\$15\.00<\/span>/,
    );
    expect(card).not.toContain("NZ$0.00");
  });
});

// #1482：本人待付款的行有回付款页的入口「Pay now」——PC 表格在状态格的
// 徽章下面、手机卡片在金额行下面，各一处。支付失败的行、其余状态的行、
// Organization 名下的行（即使待付款：付款页对它一律 404，ADR 0007）都没有。
describe("/requester/jobs 渲染：待付款的行回付款页（#1482）", () => {
  // Organization 名下的待付款单。
  const ORG_PENDING_ROW: (typeof ROWS)[number] = {
    ...PENDING_ROW,
    id: "job-org-pending",
    title: "Office repaint",
    organizationName: "Kiwi Builders Ltd",
  };
  // 四种行放在一起渲染：待付款的个人行、支付失败的个人行、open 的个人
  // 行、Organization 名下的待付款行。
  const ROWS_WITH_PAY = [PENDING_ROW, FAILED_ROW, ROWS[0]!, ORG_PENDING_ROW];

  it("PC 表格：待付款的个人行在状态格的徽章下有「Pay now」链接，指向这行的付款页；列数不变", () => {
    const html = renderJobs(ROWS_WITH_PAY);

    // 先断言这一行存在且唯一、列数齐全（没有为入口另加一列）。
    const row = tableRowOf(html, "job-pending");
    const cells = cellsOf(row);
    expect(cells).toHaveLength(6);
    // 徽章照旧在状态格里，链接也在状态格里。
    expect(statusBadges(cells[1]!)).toHaveLength(1);
    expect(statusBadges(cells[1]!)[0]).toContain("Awaiting payment");
    const links = payLinksOf(cells[1]!, "job-pending");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(/^<a\b[^>]*>Pay now<\/a>$/);
    // 整行只有这一个（标题格等处不重复）。
    expect(payLinksOf(row, "job-pending")).toHaveLength(1);
  });

  it("手机卡片：同一行的两笔金额之下有一处「Pay now」链接", () => {
    const html = renderJobs(ROWS_WITH_PAY);

    const card = phoneCardOf(html, "job-pending");
    const links = payLinksOf(card, "job-pending");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(/^<a\b[^>]*>Pay now<\/a>$/);
    // 金额行在链接之前（入口在卡片底部，不在标题旁）。
    expect(card.indexOf("NZ$15.00")).toBeLessThan(card.indexOf("Pay now"));
  });

  // 否定断言之前先断言该行的表格行、手机卡片存在且唯一（#1101）。
  it.each([
    { jobId: "job-failed", kind: "支付失败的行" },
    { jobId: "job-1", kind: "open 的行" },
    { jobId: "job-org-pending", kind: "Organization 名下的待付款行" },
  ])("$kind：表格行与手机卡片里都没有去付款链接", ({ jobId }) => {
    const html = renderJobs(ROWS_WITH_PAY);

    const row = tableRowOf(html, jobId);
    const card = phoneCardOf(html, jobId);
    expect(payLinksOf(row, jobId)).toHaveLength(0);
    expect(payLinksOf(card, jobId)).toHaveLength(0);
    expect(row).not.toContain("Pay now");
    expect(card).not.toContain("Pay now");
  });

  it("zh-CN：待付款的个人行的链接是「去付款」，表格与手机卡片各一处；英文文案不出现", () => {
    const html = renderJobs(ROWS_WITH_PAY, "zh-CN");

    const links = payLinksOf(html, "job-pending");
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toMatch(/^<a\b[^>]*>去付款<\/a>$/);
    }
    expect(tableRowOf(html, "job-pending")).not.toContain("Pay now");
    expect(phoneCardOf(html, "job-pending")).not.toContain("Pay now");
  });
});

describe("/requester/jobs 渲染：Organization 名下的 Job（#985）", () => {
  it("Organization 的行在表格单元格与手机卡片里都显示名称；个人行不显示", () => {
    const html = renderJobs(ORG_ROWS);

    // 表头有 Organization 列（requester.jobs.column.organization）。
    expect(html).toContain("Organization");
    // 名称是用户内容原样显示：表格一格 + 手机卡片一行，各一次。
    expect(html.match(/Kiwi Builders Ltd/g)).toHaveLength(2);
    // 个人行（Garden tidy-up）没有占位文字（如「Personal」）。
    expect(html).not.toContain("Personal");
  });

  it("个人 Job 单独渲染时没有 Organization 名称行", () => {
    const html = renderJobs(ROWS);

    expect(html).not.toContain("Kiwi Builders Ltd");
  });
});

describe("/requester/jobs 渲染（zh-CN）", () => {
  it("中文表头与金额分开显示", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("时间窗口");
    expect(html).toContain("我的工单");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
  });

  it("Organization 列表头在 zh-CN 译「企业」，企业名称照常显示（#3032）", () => {
    const html = renderJobs(ORG_ROWS, "zh-CN");

    // Organization 按译名表译「企业」（#3032），企业名称是用户内容
    // 原样显示；按表头单元格断言。
    expect(html).toMatch(/<th[^>]*>企业<\/th>/);
    expect(html).not.toMatch(/<th[^>]*>Organization<\/th>/);
    expect(html.match(/Kiwi Builders Ltd/g)).toHaveLength(2);
  });

  it("open 的徽章是「等待接单」，不是「可抢」（#159）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    for (const badge of statusBadges(html)) {
      expect(badge).toContain("等待接单");
      expect(badge).not.toContain("可抢");
      expect(badge).not.toContain("已抢单");
    }
  });
});

describe("/requester/jobs 空状态与发布入口（AC3）", () => {
  it("没有工单时显示空状态：文案 + 去 /requester/jobs/new 的按钮，不出表格", () => {
    const html = renderJobs([], "en");

    expect(html).toContain("No jobs yet");
    expect(html).toContain("Post your first job and workers can grab it.");
    // 空状态按钮、外壳顶栏「发布工单」按钮、导航发布项（PC 顶栏 + 手机底栏，#799）都指向发布页。
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(4);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("Garden tidy-up");
  });

  it("有工单时没有空状态按钮：只剩外壳顶栏「发布工单」按钮与导航两处发布项", () => {
    const html = renderJobs(ROWS, "en");

    // 外壳顶栏「发布工单」按钮（postJobTo）+ 导航发布项（PC 顶栏 + 手机底栏，#799）。
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(3);
  });

  it("中文空状态文案与「发布工单」入口", () => {
    const html = renderJobs([], "zh-CN");

    expect(html).toContain("还没有工单");
    expect(html).toContain("发布第一单，工人就可以抢单。");
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(4);
  });
});

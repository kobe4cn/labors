// 运营 Job 详情页渲染测试（#706 验收补测）：loader 契约在
// operator.jobs.$jobId.test.ts；这里只测组件把下发数据渲染成什么——电话是
// tel: 链接、没有当前 Worker 时整块不渲染、Organization 名下的 Job 显示
// Organization 名称、No-show 区块（#2735）按下发数据显示徽章与时间线。
// 写法照 operator.categories.$categoryId.render.test.tsx
// （createRoutesStub + hydrationData），loaderData 手造，渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorJobDetailPage from "./operator.jobs.$jobId";
import type { Lang } from "../i18n";

type NoShowView = {
  overturned: boolean;
  timeline: Array<{ label: string; time?: string; state: string }>;
};

/** 事件记录的一行（#2821）：loader 已在服务端按语言拼好。 */
type EventRowView = {
  label: string;
  time: string;
  person: string | null;
  detail: string | null;
};

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  isFinance: false,
  title: "Garden tidy-up",
  description: "Trim the hedge",
  address: "12 Main Street, Parnell, Auckland 1010",
  dropoff: null,
  timeWindow: "8 Jan, 9:00 am – 11:00 am",
  price: "$120.00",
  status: "grabbed",
  placedByName: "Requester 1",
  placedByPhone: "+64210000001",
  organizationName: null as string | null,
  worker: {
    name: "Worker 1",
    phone: "+64210000002",
    tierKey: "operator.tiers.tier.newcomer",
    assignmentStatus: "grabbed",
    disputeResolved: false,
  } as null | {
    name: string;
    phone: string;
    tierKey: string;
    assignmentStatus: string;
    disputeResolved: boolean;
  },
  noShow: null as NoShowView | null,
  events: [] as EventRowView[],
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId",
      path: "/operator/jobs/:jobId",
      Component: OperatorJobDetailPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

describe("/operator/jobs/:jobId 渲染（#706）", () => {
  it("下单人与当前 Worker 的电话都渲染成 tel: 链接", () => {
    const html = render();
    expect(html).toContain('href="tel:+64210000001"');
    expect(html).toContain('href="tel:+64210000002"');
    expect(html).toContain("Current worker");
  });

  it("没有当前 Worker（worker 为 null）：Worker 区块整块不渲染", () => {
    const html = render({ worker: null });
    expect(html).not.toContain("Current worker");
    expect(html).not.toContain("tel:+64210000002");
    expect(html).toContain('href="tel:+64210000001"');
  });

  it("Organization 名下的 Job：显示 Organization 名称；普通 Job 不出现该行", () => {
    const org = render({ organizationName: "Acme Ltd" });
    expect(org).toContain(">Organization<");
    expect(org).toContain("Acme Ltd");
    const plain = render();
    expect(plain).not.toContain(">Organization<");
  });

  // #2094：登记网关外退款的入口只给财务 Operator——链接指向本 Job 的
  // /refunds 页；普通运营看不到（负面断言前先确认页面本体渲染了）。
  it("finance Operator：显示指向 /refunds 的登记入口", () => {
    const html = render({ isFinance: true });
    expect(html).toContain('href="/operator/jobs/job-1/refunds"');
    expect(html).toContain("Register external refunds");
    expect(html).toContain('href="/operator/jobs"');
  });

  it("general Operator：不显示登记入口", () => {
    const html = render({ isFinance: false });
    expect(html).toContain('href="/operator/jobs"');
    expect(html).not.toContain("/refunds");
    expect(html).not.toContain("Register external refunds");
  });

  // #2822：资金流水入口同样只给财务 Operator，链接指向本 Job 的 /ledger
  // 页（与登记入口同位置，在它左边）。
  it("finance Operator：显示指向 /ledger 的资金流水入口", () => {
    const html = render({ isFinance: true });
    expect(html).toContain('href="/operator/jobs/job-1/ledger"');
    expect(html).toContain("Funds ledger");
  });

  it("general Operator：不显示资金流水入口", () => {
    const html = render({ isFinance: false });
    expect(html).toContain('href="/operator/jobs"');
    expect(html).not.toContain("/ledger");
    expect(html).not.toContain("Funds ledger");
  });
});

// #2735：No-show 区块的渲染。断言范围先圈进标题为「No-show」的那张卡
//（区块内断言徽章文案与时间线节点，别处的同词不干扰）；否定断言前先
// 确认区块存在且唯一（#1101）。时间线节点提取照 worker 路由测试的
// timelineNodes 辅助函数。
/** 按卡片标题（h2 文本）切出区块：从标题所在 h2 起、到下一个 h2 止。 */
function sectionHtmlByTitle(html: string, title: string): string | undefined {
  const h2s = [...html.matchAll(/<h2\b[^>]*>[\s\S]*?<\/h2>/g)];
  const index = h2s.findIndex(
    (m) => m[0].replace(/<[^>]+>/g, "").trim() === title,
  );
  if (index === -1) {
    return undefined;
  }
  const start = h2s[index]!.index;
  const end = index + 1 < h2s.length ? h2s[index + 1]!.index : html.length;
  return html.slice(start, end);
}

function noShowSectionHtml(html: string): string | undefined {
  return sectionHtmlByTitle(html, "No-show");
}

/** 取区块并收窄为字符串：后续要做 match / 切行等字符串运算的用例用
 * 它（expect().toBeDefined() 不收窄类型）。区块缺失时直接让用例失败。 */
function requireSection(html: string, title: string): string {
  const section = sectionHtmlByTitle(html, title);
  if (section === undefined) {
    throw new Error(`fixture：应渲染 ${title} 区块`);
  }
  return section;
}

function timelineNodes(html: string): Array<{ label: string; time?: string }> {
  const ol = /<ol\b[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "";
  return [...ol.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((li) => {
    const texts = [...li[1]!.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map(
      (m) => m[1]!,
    );
    return { label: texts[0] ?? "", time: texts[1] };
  });
}

const T_NO_SHOW_TEXT = "11 Jan 2027, 6:00 pm";
const T_RESOLVED_TEXT = "13 Jan 2027, 11:00 am";

describe("/operator/jobs/:jobId 渲染：No-show 区块（#2735）", () => {
  it("误判成立（zh）：标记是「No-show 已撤销（申诉成立）」，时间线是已判定 No-show、申诉成立（带裁定时刻）", () => {
    const html = render({
      lang: "zh-CN",
      noShow: {
        overturned: true,
        timeline: [
          { label: "已判定 No-show", time: T_NO_SHOW_TEXT, state: "failed" },
          { label: "申诉成立", time: T_RESOLVED_TEXT, state: "done" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();
    expect(noShowSectionHtml(render({ lang: "zh-CN", noShow: null }))).toBeUndefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    // 徽章文案按元素断言：span（rounded-full）内的文本以 </span> 收尾；
    // 维持时的「No-show」徽章不出现（区块标题 h2 以 No-show</h2> 结尾，
    // 不受影响）。
    expect(section).toContain("No-show 已撤销（申诉成立）</span>");
    expect(section).not.toContain(">No-show</span>");
    const nodes = timelineNodes(section!);
    expect(nodes).toEqual([
      { label: "已判定 No-show", time: T_NO_SHOW_TEXT },
      { label: "申诉成立", time: T_RESOLVED_TEXT },
    ]);
  });

  it("误判成立（en）：标记是「No-show overturned (appeal upheld)」，时间线是 No-show、Appeal upheld", () => {
    const html = render({
      noShow: {
        overturned: true,
        timeline: [
          { label: "No-show", time: T_NO_SHOW_TEXT, state: "failed" },
          { label: "Appeal upheld", time: T_RESOLVED_TEXT, state: "done" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain("No-show overturned (appeal upheld)</span>");
    const nodes = timelineNodes(section!);
    expect(nodes).toEqual([
      { label: "No-show", time: T_NO_SHOW_TEXT },
      { label: "Appeal upheld", time: T_RESOLVED_TEXT },
    ]);
  });

  it("维持裁定：标记是「No-show」，时间线没有申诉成立节点", () => {
    const html = render({
      noShow: {
        overturned: false,
        timeline: [
          { label: "No-show", time: T_NO_SHOW_TEXT, state: "failed" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain(">No-show</span>");
    expect(section).not.toContain("Appeal upheld");
    expect(section).not.toContain("overturned");
    expect(timelineNodes(section!)).toEqual([
      { label: "No-show", time: T_NO_SHOW_TEXT },
    ]);
  });

  it("没有 No-show（noShow 为 null）：整块不渲染（页面本体照常）", () => {
    const html = render({ noShow: null });
    // 主内容先确认渲染了（否定断言不空过，#1101）。
    expect(html).toContain("Current worker");
    expect(noShowSectionHtml(html)).toBeUndefined();
    expect(html).not.toContain("Appeal upheld");
    expect(html).not.toContain("No-show overturned (appeal upheld)");
  });
});

// #2821：事件记录区块的渲染。行已在服务端按语言拼好（label / time /
// person / detail 四列），这里只断言表格按行渲染：表头与单元格按元素
// 断言（>文本</th> / >文本</td>，前置 > 保证整格文本而不是子串），
// 不耦合布局类名。断言范围圈进标题那张卡，别处的同词不干扰。
describe("/operator/jobs/:jobId 渲染：事件记录区块（#2821）", () => {
  it("en：区块标题 Events，四列表头、事件行与占位符按元素渲染", () => {
    const html = render({
      events: [
        {
          label: "Grab",
          time: "2 Jan 2027, 1:00 pm",
          person: "Worker 1",
          detail: null,
        },
        {
          label: "Abandoned",
          time: "3 Jan 2027, 1:00 pm",
          person: "Worker 1",
          detail: "24+ hours before the time window",
        },
        {
          label: "Reopened for grabbing",
          time: "3 Jan 2027, 7:00 pm",
          person: null,
          detail: null,
        },
        {
          label: "Checked in",
          time: "8 Jan 2027, 7:40 am",
          person: "Worker 2",
          detail: "About 120 m from the address",
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "Events");
    expect(section).toBeDefined();
    expect(section).toContain(">Event</th>");
    expect(section).toContain(">Time</th>");
    expect(section).toContain(">Person</th>");
    expect(section).toContain(">Detail</th>");
    expect(section).toContain(">Grab</td>");
    expect(section).toContain(">Abandoned</td>");
    expect(section).toContain(">Reopened for grabbing</td>");
    expect(section).toContain(">Checked in</td>");
    expect(section).toContain(">About 120 m from the address</td>");
    expect(section).toContain(">24+ hours before the time window</td>");
    // 时间列包在 span 里（whitespace-nowrap tabular-nums）。
    expect(section).toContain(">2 Jan 2027, 1:00 pm</span>");
    // 没有相关人 / 详情的格子渲染占位（span 里的 —）。
    expect(section).toContain(">—</span>");
    // 有数据行时不出空态文案。
    expect(section).not.toContain("No events yet");
  });

  it("zh：文案齐全，定位四档与自动抢单标注都按元素渲染", () => {
    const html = render({
      lang: "zh-CN",
      events: [
        {
          label: "抢单",
          time: "2027年1月2日 13:00",
          person: "张三",
          detail: "自动抢单",
        },
        {
          label: "到场签到",
          time: "2027年1月8日 07:40",
          person: "李四",
          detail: "距地址约 120 米",
        },
        {
          label: "提交完工凭证",
          time: "2027年1月9日 13:00",
          person: "李四",
          detail: "偏离 1.2 公里，超出范围",
        },
        {
          label: "已判定 No-show",
          time: "2027年1月10日 17:00",
          person: "王五",
          detail: "距地址约 <1 公里（按城区估算）",
        },
        {
          label: "No-show 已撤销（申诉成立）",
          time: "2027年1月12日 22:00",
          person: "王五",
          detail: "未提供定位",
        },
        {
          label: "重新放出",
          time: "2027年1月10日 18:00",
          person: null,
          detail: null,
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "事件记录");
    expect(section).toBeDefined();
    expect(section).toContain(">事件</th>");
    expect(section).toContain(">时间</th>");
    expect(section).toContain(">相关人</th>");
    expect(section).toContain(">详情</th>");
    for (const label of [
      "抢单",
      "到场签到",
      "提交完工凭证",
      "已判定 No-show",
      "No-show 已撤销（申诉成立）",
      "重新放出",
    ]) {
      expect(section).toContain(`>${label}</td>`);
    }
    // 详情列：自动 Grab 标注与定位四档（<1 会被转义成 &lt;1）。
    expect(section).toContain(">自动抢单</td>");
    expect(section).toContain(">距地址约 120 米</td>");
    expect(section).toContain(">偏离 1.2 公里，超出范围</td>");
    expect(section).toContain(">距地址约 &lt;1 公里（按城区估算）</td>");
    expect(section).toContain(">未提供定位</td>");
  });

  // #3050：开始前放弃带 Variation 退款三项与合计的整串 detail（zh-CN），
  // 服务端已按语言拼好，这里只断言放弃行按单元格渲染。
  it("zh：放弃行带 Variation 退款三项与合计，按单元格渲染", () => {
    const html = render({
      lang: "zh-CN",
      events: [
        {
          label: "放弃",
          time: "2027年1月3日 13:00",
          person: "工人 1",
          detail:
            "开工前 ≥24 小时 · Variation 金额退款 NZ$10.00 · Variation 平台服务费退款 NZ$0.50" +
            " · Variation 支付手续费退款 NZ$0.10 · 合计退款 NZ$10.60",
        },
        {
          label: "放弃",
          time: "2027年1月8日 20:10",
          person: "工人 2",
          detail: "开工后",
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "事件记录");
    expect(section).toBeDefined();
    // 两行放弃都在（否定断言的目标存在且唯一，#1101）；只数表格单元格
    // ——窄屏列表会把同一行再渲染成 <p>。
    expect(section!.match(/>放弃<\/td>/g)?.length).toBe(2);
    expect(section).toContain(
      ">开工前 ≥24 小时 · Variation 金额退款 NZ$10.00 · Variation 平台服务费退款 NZ$0.50" +
        " · Variation 支付手续费退款 NZ$0.10 · 合计退款 NZ$10.60</td>",
    );
    expect(section).toContain(">开工后</td>");
  });

  it("窄屏（< md）不渲染表格而用列表：每条事件一项，列名作 dt、值作 dd，表格只在 md 起显示", () => {
    const html = render({
      events: [
        {
          label: "Grab",
          time: "2 Jan 2027, 1:00 pm",
          person: "Worker 1",
          detail: null,
        },
        {
          label: "Checked in",
          time: "8 Jan 2027, 7:40 am",
          person: "Worker 2",
          detail: "About 120 m from the address",
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "Events")!;
    // 表格容器 hidden md:block；手机首屏不用横滑就能看到详情（UAT 验收
    // 观察：表格比卡片宽，详情列要在表里横滑才看得到）。
    expect(section).toMatch(/<div class="[^"]*\bhidden md:block[^"]*">[\s\S]*<table/);
    const list = /<ul\b[^>]*class="[^"]*md:hidden[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(
      section,
    )?.[1];
    expect(list).toBeDefined();
    const items = [...list!.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map(
      (m) => m[1]!,
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toContain(">Grab</p>");
    expect(items[0]).toContain(">2 Jan 2027, 1:00 pm</p>");
    expect(items[0]).toContain(">Person</dt>");
    expect(items[0]).toContain(">Worker 1</dd>");
    // 没有详情的事件：详情行不渲染（列表里不放占位行）。
    expect(items[0]).not.toContain(">Detail</dt>");
    expect(items[1]).toContain(">Checked in</p>");
    expect(items[1]).toContain(">Detail</dt>");
    expect(items[1]).toContain(">About 120 m from the address</dd>");
  });

  it("窄屏列表的空态：没有事件时列表里是空态文案", () => {
    const html = render({ events: [] });
    const section = sectionHtmlByTitle(html, "Events")!;
    expect(section).toMatch(
      /<ul\b[^>]*md:hidden[^>]*><li[^>]*>No events yet\.<\/li><\/ul>/,
    );
  });

  it("没有事件（events 为空）：渲染空态行，不渲染任何数据行", () => {
    const html = render({ events: [] });
    const section = sectionHtmlByTitle(html, "Events");
    expect(section).toBeDefined();
    expect(section).toContain(">Event</th>");
    expect(section).toContain(">No events yet.</td>");
    expect(section).not.toContain(">Grab</td>");
    // 区块常驻：没有事件时卡片标题仍在（与 No-show 卡片「整块不渲染」
    // 的口径不同——事件记录是这页的固定区块）。
    expect(html).toContain("Events");
  });
});

// #2824：取消事件的渲染。行（label / time / person / detail）仍由 loader
// 拼好，这里断言取消行按元素渲染：金额与「Worker exited / 工人退出」等
// 文案在 detail 列、时间未记录时时间列是「—」占位。中英各一例。
describe("/operator/jobs/:jobId 渲染：取消事件（#2824）", () => {
  it("en：取消行渲染相关人与退款 / Call-out 金额；时间未记录行的时间列是「—」", () => {
    const html = render({
      events: [
        {
          label: "Grab",
          time: "8 Jan 2027, 8:15 am",
          person: "Worker 1",
          detail: null,
        },
        {
          label: "Cancelled",
          time: "8 Jan 2027, 9:00 am",
          person: "Requester 1",
          detail: "Refund NZ$90.00 · Call-out NZ$30.00",
        },
        {
          label: "Cancelled",
          time: "—",
          person: "Requester 1",
          detail: "Cancelled (time not recorded)",
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "Events");
    expect(section).toBeDefined();
    expect(section).toContain(">Cancelled</td>");
    expect(section).toContain(">Requester 1</td>");
    expect(section).toContain(">Refund NZ$90.00 · Call-out NZ$30.00</td>");
    expect(section).toContain(">Cancelled (time not recorded)</td>");
    // 时间未记录的时间列在 span 里渲染「—」占位。
    expect(section).toContain(">—</span>");
  });

  // #3327（LEDG-005）：网关退款状态的三种详情文案按单元格渲染——
  // 全部失败 / 处理中 / 部分失败（含处理中一段）。失败行存在且唯一
  //（#1101：否定断言不空过）之后，才断言它不接「Full refund」。
  it("en：退款失败、处理中、部分失败的取消行按元素渲染；失败行不接 Full refund", () => {
    const html = render({
      events: [
        {
          label: "Cancelled",
          time: "8 Jan 2027, 9:00 am",
          person: "Requester 1",
          detail: "Refund failed NZ$90.00 · Call-out NZ$30.00",
        },
        {
          label: "Cancelled",
          time: "8 Jan 2027, 9:00 am",
          person: "Requester 1",
          detail: "Refund processing NZ$129.70",
        },
        {
          label: "Cancelled",
          time: "8 Jan 2027, 9:00 am",
          person: "Requester 1",
          detail:
            "NZ$120.00 refunded · NZ$6.00 refund failed · NZ$3.70 processing",
        },
      ],
    });
    const section = requireSection(html, "Events");
    expect(section).toContain(">Cancelled</td>");
    expect(section).toContain(">Refund processing NZ$129.70</td>");
    expect(section).toContain(
      ">NZ$120.00 refunded · NZ$6.00 refund failed · NZ$3.70 processing</td>",
    );
    const failedCells = section.match(
      />Refund failed NZ\$90\.00 · Call-out NZ\$30\.00<\/td>/g,
    );
    expect(failedCells).toHaveLength(1);
    expect(section).not.toContain("Full refund");
  });

  it("zh：系统自动取消与全额退款的取消行按元素渲染", () => {
    const html = render({
      lang: "zh-CN",
      events: [
        {
          label: "取消",
          time: "2027年1月8日 22:00",
          person: "系统自动取消（No-show）",
          detail: "退款 NZ$126.00 · 全额退款",
        },
      ],
    });
    const section = sectionHtmlByTitle(html, "事件记录");
    expect(section).toBeDefined();
    expect(section).toContain(">取消</td>");
    expect(section).toContain(">系统自动取消（No-show）</td>");
    expect(section).toContain(">退款 NZ$126.00 · 全额退款</td>");
  });

  // #3327（LEDG-005）：zh 同一套状态文案按单元格渲染；失败行唯一之后
  // 才断言不接「全额退款」。
  it("zh：退款失败、处理中、部分失败的取消行按元素渲染；失败行不接全额退款", () => {
    const html = render({
      lang: "zh-CN",
      events: [
        {
          label: "取消",
          time: "2027年1月8日 21:00",
          person: "张三",
          detail: "退款失败 NZ$90.00 · Call-out NZ$30.00",
        },
        {
          label: "取消",
          time: "2027年1月8日 22:00",
          person: "系统自动取消（No-show）",
          detail: "退款处理中 NZ$129.70",
        },
        {
          label: "取消",
          time: "2027年1月8日 20:00",
          person: "张三",
          detail: "已退 NZ$120.00 · 退款失败 NZ$6.00 · 处理中 NZ$3.70",
        },
      ],
    });
    const section = requireSection(html, "事件记录");
    expect(section).toContain(">取消</td>");
    expect(section).toContain(">退款处理中 NZ$129.70</td>");
    expect(section).toContain(
      ">已退 NZ$120.00 · 退款失败 NZ$6.00 · 处理中 NZ$3.70</td>",
    );
    const failedCells = section.match(
      />退款失败 NZ\$90\.00 · Call-out NZ\$30\.00<\/td>/g,
    );
    expect(failedCells).toHaveLength(1);
    expect(section).not.toContain("全额退款");
  });
});

// R5-03（#3023）：验收与打回行的渲染。行内容仍在服务端拼好，这里断言
// 表格把三类新行（打回 / 验收 / 带发布人的重新放出）按元素渲染出来；
// 事件种类到文案键的映射由路由 loader 的单测与 e2e 覆盖。
describe("/operator/jobs/:jobId 渲染：验收与打回事件（R5-03，#3023）", () => {
  /** 取含指定事件名的那一行（宽屏表格的 <tr> 片段），断言行内相关人用。 */
  function rowOf(section: string, label: string): string {
    const chunk = section
      .split("<tr")
      .find((candidate) => candidate.includes(`>${label}</td>`));
    if (chunk === undefined) {
      throw new Error(`fixture：表格里应有 ${label} 行`);
    }
    return chunk;
  }

  it("en：打回、验收行与自动验收标注、重新放出的发布人按元素渲染；打回行详情列是理由原文、相关人是发单方（#3319，#3327）", () => {
    const html = render({
      events: [
        {
          label: "Rework requested",
          time: "9 Jan 2027, 7:00 pm",
          person: "Requester 1",
          detail: "Hedge uneven",
        },
        {
          label: "Accepted",
          time: "12 Jan 2027, 9:00 am",
          person: "System",
          detail: "Auto-accepted",
        },
        {
          label: "Accepted",
          time: "10 Jan 2027, 9:00 am",
          person: "Requester 1",
          detail: null,
        },
        {
          label: "Reopened for grabbing",
          time: "3 Jan 2027, 7:00 pm",
          person: "Requester 1",
          detail: null,
        },
      ],
    });
    const section = requireSection(html, "Events");
    expect(section).toContain(">Rework requested</td>");
    // 打回理由（#3319）在详情列按元素渲染：原文经 React 转义输出，
    // 不是整段 HTML 搜词。相关人是发单方（#3327），不是 Worker。
    const rejectedRow = rowOf(section, "Rework requested");
    expect(rejectedRow).toContain(">Hedge uneven</td>");
    expect(rejectedRow).toContain(">Requester 1</td>");
    expect(rejectedRow).not.toContain(">Worker 1</td>");
    expect(section).toContain(">Accepted</td>");
    expect(section).toContain(">System</td>");
    expect(section).toContain(">Auto-accepted</td>");
    expect(section).toContain(">Requester 1</td>");
    // 自动验收的详情标注在验收行上；手动验收行详情列是占位。
    expect(section).toContain(">—</span>");
  });

  it("zh：验收 / 自动验收 / 打回按元素渲染；打回行详情列是理由原文、相关人是发单方（#3319，#3327）", () => {
    const html = render({
      lang: "zh-CN",
      events: [
        {
          label: "打回",
          time: "2027年1月9日 19:00",
          person: "张三",
          detail: "Hedge uneven",
        },
        {
          label: "验收",
          time: "2027年1月12日 09:00",
          person: "系统",
          detail: "自动验收",
        },
        {
          label: "重新放出",
          time: "2027年1月10日 18:00",
          person: "李四",
          detail: null,
        },
      ],
    });
    const section = requireSection(html, "事件记录");
    expect(section).toContain(">打回</td>");
    // 打回理由原文不翻译（用户内容），详情列按元素渲染（#3319）。
    // 相关人是发单方（#3327）：打回行内是发单方名字，不是 Worker。
    const rejectedRow = rowOf(section, "打回");
    expect(rejectedRow).toContain(">Hedge uneven</td>");
    expect(rejectedRow).toContain(">张三</td>");
    expect(rejectedRow).not.toContain(">李四</td>");
    expect(section).toContain(">验收</td>");
    expect(section).toContain(">系统</td>");
    expect(section).toContain(">自动验收</td>");
    expect(section).toContain(">重新放出</td>");
    expect(section).toContain(">李四</td>");
  });
});

// #3319：已验收单的 Status 徽章。JobStatus 枚举没有 accepted（Job 停在
// grabbed），详情下发的 status 在当前 Assignment 已验收时是 accepted，
// 徽章文案复用 common.status.accepted（Assignment 状态同一键）。
describe("/operator/jobs/:jobId 渲染：已验收单的 Status 徽章（#3319）", () => {
  it("en：Status 显示 Accepted，不再显示 Grabbed", () => {
    // worker 置空：页面上唯一的徽章就是 Job 状态那枚，断言有定位。
    const html = render({ status: "accepted", worker: null });
    const section = sectionHtmlByTitle(html, "Job");
    expect(section).toBeDefined();
    expect(section).toContain("Accepted</span>");
    expect(section).not.toContain(">Grabbed<");
  });

  it("zh：Status 显示 已验收，不再显示 已抢单", () => {
    const html = render({
      lang: "zh-CN",
      status: "accepted",
      worker: null,
    });
    const section = sectionHtmlByTitle(html, "工单信息");
    expect(section).toBeDefined();
    expect(section).toContain("已验收</span>");
    expect(section).not.toContain(">已抢单<");
  });
});

// #3024：Dispute 与返修事件的渲染。行（label / time / person / detail）
// 仍由 loader 拼好，这里断言两类新行按元素渲染：事件名在事件列、相关人
// 在相关人列（没有操作人的系统行显示「System / 系统」）。中英各一例。
describe("/operator/jobs/:jobId 渲染：Dispute 与返修事件（#3024）", () => {
  it("en：Dispute 提交到裁决生效各行动作与相关人按元素渲染", () => {
    const rows: EventRowView[] = [
      {
        label: "Grab",
        time: "20 Dec 2026, 1:00 pm",
        person: "Worker 1",
        detail: null,
      },
      {
        label: "Dispute raised",
        time: "22 Dec 2026, 3:00 pm",
        person: "Worker 1",
        detail: null,
      },
      {
        label: "Rework ordered",
        time: "23 Dec 2026, 10:00 am",
        person: "Operator One",
        detail: null,
      },
      {
        label: "Verdict submitted",
        time: "24 Dec 2026, 9:00 am",
        person: "Operator One",
        detail: null,
      },
      {
        label: "Verdict confirmed",
        time: "24 Dec 2026, 11:00 am",
        person: "Finance One",
        detail: null,
      },
      {
        label: "Dispute resolved",
        time: "24 Dec 2026, 11:00 am",
        person: "Operator One",
        detail: null,
      },
    ];
    const section = sectionHtmlByTitle(render({ events: rows }), "Events");
    expect(section).toBeDefined();
    for (const row of rows) {
      expect(section).toContain(`>${row.label}</td>`);
      expect(section).toContain(`>${row.person}</td>`);
      expect(section).toContain(`>${row.time}</span>`);
    }
  });

  it("zh：返修申请的提出、响应、提交返修、关闭各行按元素渲染，超时关闭的相关人是「系统」", () => {
    const rows: EventRowView[] = [
      {
        label: "提出返修申请",
        time: "2026年12月22日 15:00",
        person: "发单方 1",
        detail: null,
      },
      {
        label: "响应返修申请",
        time: "2026年12月23日 09:00",
        person: "工人 1",
        detail: null,
      },
      {
        label: "提交返修",
        time: "2026年12月23日 17:00",
        person: "工人 1",
        detail: null,
      },
      {
        label: "关闭返修申请",
        time: "2026年12月24日 10:00",
        person: "系统",
        detail: null,
      },
    ];
    const section = sectionHtmlByTitle(
      render({ lang: "zh-CN", events: rows }),
      "事件记录",
    );
    expect(section).toBeDefined();
    for (const row of rows) {
      expect(section).toContain(`>${row.label}</td>`);
      expect(section).toContain(`>${row.person}</td>`);
    }
  });
});

// #3128：Worker 卡的 Assignment 状态徽章接共用口径 disputeBadgeStatus——
// disputed 且 Dispute 已结案时换成 Resolved（与发单方 / 工人页同一文案），
// 待确认期间仍 In dispute，其他 Assignment 状态的徽章不变。断言先圈进
// Worker 卡的区块（Job 状态徽章在别的卡里，同词不干扰；否定断言前先确认
// 区块存在且唯一，#1101），徽章文案按 span 元素断言（照 No-show 区块）。
function workerSectionHtml(
  html: string,
  lang: Lang,
): string | undefined {
  return sectionHtmlByTitle(html, lang === "zh-CN" ? "当前接单工人" : "Current worker");
}

describe("/operator/jobs/:jobId 渲染：Assignment 徽章结案口径（#3128）", () => {
  it("disputed 且已结案（en）：Worker 卡徽章是 Resolved，Job 状态徽章不受影响", () => {
    const html = render({
      worker: {
        ...BASE.worker!,
        assignmentStatus: "disputed",
        disputeResolved: true,
      },
    });
    const section = workerSectionHtml(html, "en");
    expect(section).toBeDefined();
    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain(">Resolved</span>");
    expect(section).not.toContain(">In dispute</span>");
    // Job 状态徽章（另一张卡）不接这个口径，仍是原状态 Grabbed。
    expect(html).toContain(">Grabbed</span>");
  });

  it("disputed 且已结案（zh-CN）：Worker 卡徽章是「已结案」", () => {
    const html = render({
      lang: "zh-CN",
      worker: {
        ...BASE.worker!,
        assignmentStatus: "disputed",
        disputeResolved: true,
      },
    });
    const section = workerSectionHtml(html, "zh-CN");
    expect(section).toBeDefined();
    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain(">已结案</span>");
    expect(section).not.toContain(">Dispute 中</span>");
  });

  it("disputed 待确认：Worker 卡徽章仍是 In dispute（en）/「Dispute 中」（zh-CN）", () => {
    const en = workerSectionHtml(
      render({
        worker: {
          ...BASE.worker!,
          assignmentStatus: "disputed",
          disputeResolved: false,
        },
      }),
      "en",
    );
    expect(en).toBeDefined();
    expect(en!.match(/rounded-full/g)?.length).toBe(1);
    expect(en).toContain(">In dispute</span>");
    expect(en).not.toContain(">Resolved</span>");

    const zh = workerSectionHtml(
      render({
        lang: "zh-CN",
        worker: {
          ...BASE.worker!,
          assignmentStatus: "disputed",
          disputeResolved: false,
        },
      }),
      "zh-CN",
    );
    expect(zh).toBeDefined();
    expect(zh!.match(/rounded-full/g)?.length).toBe(1);
    expect(zh).toContain(">Dispute 中</span>");
    expect(zh).not.toContain(">已结案</span>");
  });

  it("其他 Assignment 状态（grabbed）：徽章文案不变，disputeResolved 置 true 也不换（en）", () => {
    const section = workerSectionHtml(
      render({
        worker: { ...BASE.worker!, disputeResolved: true },
      }),
      "en",
    );
    expect(section).toBeDefined();
    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain(">Grabbed</span>");
    expect(section).not.toContain(">Resolved</span>");
  });
});

// Worker「我的工单」列表的渲染测试（#300）：进行中 / 已完成两组各有
// 小节标题，卡片显示工单标题与状态徽章、整卡链接到 Assignment 详情；
// 两组各自的空状态文案 en / zh-CN 都测。#334：PageHeader 下的未结
// Recovery 提示只在金额 > 0 时出现（金额用 Money 格式化成 NZ$）。
// #631 6/9：放弃成功（?abandoned=1 → loader 下发 abandoned）时的
// 成功提示 Alert 只在该值为 true 时出现。
// #1063：送货类 checkedIn 的徽章是「Picked up / 已取货」（送货类的
// Check-in 就是取货），非送货类仍按状态字典「Checked in / 已签到」。
// 写法照 app/routes/
// worker.jobs.render.test.tsx（createRoutesStub + 两层 hydrationData +
// renderToStaticMarkup 查串），布局与页面两层一起挂进 stub。
// #1570：行带 hasOpenWarrantyClaim 时卡片出「质保待处理」徽章（en / zh-CN
// 各测），不带的行不出。
// #2551：被判 No-show 的行（noShow）徽章是「No-show」，普通 Abandonment
// 的 withdrawn 行仍是「Withdrawn / 已退出」（en / zh-CN 各测）。
// #2730：其中误判申诉成立（noShowOverturned）的行徽章换「No-show
// overturned (appeal upheld) / No-show 已撤销（申诉成立）」（en / zh-CN
// 各测），维持行照旧 No-show。
// #1594：loader 下发进行中的返修单（repairs）时页面最前出「返修」分组
//（小节标题恰好一个、每张卡整卡链到返修单页）；repairs 为空时整块
//（含标题）不渲染。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout from "./worker";
import WorkerAssignmentsPage from "./worker.assignments";
import type { Lang } from "../i18n";
import { headingTagsByName } from "../test/markup";

// 与 worker.assignments.tsx loader 下发的行结构一致（titleLang 不下发，
// 有译文时多一个 translatedTitle，#808；isDelivery 可选——旧夹具不带，
// 视同非送货；hasOpenWarrantyClaim 只在为 true 时带，#1570；noShow 同样
// 只在为 true 时带，#2551）。路由下发行要求 isDelivery: boolean，这里
// 放宽给夹具用。
type Row = {
  id: string;
  title: string;
  status: string;
  isDelivery?: boolean;
  translatedTitle?: string;
  hasOpenWarrantyClaim?: boolean;
  noShow?: true;
  /** No-show 误判申诉已裁定成立（#2730）：只在 noShow 为 true 时带。 */
  noShowOverturned?: true;
};

// #1594：与 loader 下发的返修行一致（claimId / title / fee / status；loader
// 已筛过，status 只会是 assigned / submitted）。fee 是 cents。
type RepairRow = {
  claimId: string;
  title: string;
  fee: number;
  status: "assigned" | "submitted";
};

const IN_PROGRESS: Row[] = [
  { id: "a-1", title: "Garden tidy-up", status: "grabbed" },
];
const COMPLETED: Row[] = [
  { id: "a-2", title: "House cleaning", status: "accepted" },
];
const ASSIGNED_REPAIR: RepairRow = {
  claimId: "c-1",
  title: "Fix kitchen tap",
  fee: 5000,
  status: "assigned",
};

function renderAssignments(
  inProgress: Row[],
  completed: Row[],
  lang: Lang = "en",
  recoveryOutstanding = 0,
  abandoned = false,
  repairs: RepairRow[] = [],
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.assignments",
          path: "assignments",
          Component: WorkerAssignmentsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/assignments"]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.assignments": {
            lang,
            inProgress,
            completed,
            abandoned,
            recoveryOutstanding,
            repairs,
          },
        },
      }}
    />,
  );
}

/**
 * 按卡片上的详情链接（整张卡是一个 <a>）把渲染结果切成每张卡的片段
 * （片段从本卡链接之后到下一卡链接之前），用来断言徽章落在哪张卡里。
 * 返回顺序即卡片渲染顺序；侧栏导航的 /worker/assignments 不带 id，不切。
 */
function cardsOf(html: string): { id: string; markup: string }[] {
  // split 带捕获组：[链接前, id₁, 片段₁, id₂, 片段₂, …]
  const parts = html.split(
    /<a [^>]*href="\/worker\/assignments\/([^"]+)"[^>]*>/,
  );
  const cards: { id: string; markup: string }[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    cards.push({ id: parts[i]!, markup: parts[i + 1]! });
  }
  return cards;
}

/** 否定断言之前先确认页面确实渲染了：页标题至少一个、两个固定分组的小节
 *  标题各恰好一个（h1 / h2 按元素断言，不在整段 HTML 里搜字，#1101）。
 *  页标题不断言「恰好一个」：zh-CN 下外壳顶栏的 h1 也叫「我的工单」
 *  （en 的顶栏是 Assignments，和页标题 My assignments 不同名）。 */
function expectFixedHeadings(html: string, lang: Lang = "en"): void {
  const [pageTitle, inProgress, completed] =
    lang === "en"
      ? (["My assignments", "In progress", "Completed"] as const)
      : (["我的工单", "进行中", "已完成"] as const);
  expect(headingTagsByName(html, 1, pageTitle).length).toBeGreaterThan(0);
  expect(headingTagsByName(html, 2, inProgress)).toHaveLength(1);
  expect(headingTagsByName(html, 2, completed)).toHaveLength(1);
}

describe("/worker/assignments 渲染（en）", () => {
  it("两组各有小节标题，卡片有工单标题、状态徽章并链接到详情", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED);

    expect(html).toContain("My assignments");
    expect(html).toContain("In progress");
    expect(html).toContain("Completed");
    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Grabbed");
    expect(html).toContain('href="/worker/assignments/a-1"');
    expect(html).toContain("House cleaning");
    expect(html).toContain("Accepted");
    expect(html).toContain('href="/worker/assignments/a-2"');
  });

  // #808：卡片标题显示译文（translatedTitle ?? title）。假译文用不包含
  // 原文子串的「花园整理」，才能断言原标题整条不出现（译文优先，查看
  // 原文入口在详情页 #807，列表不放）。
  it("行带 translatedTitle 时卡片标题显示译文，不显示原标题；没译文的行照常（#808）", () => {
    const html = renderAssignments(
      [{ ...IN_PROGRESS[0], translatedTitle: "花园整理" }],
      COMPLETED,
    );

    expect(html).toContain("花园整理");
    expect(html).not.toContain("Garden tidy-up");
    // 已完成那行没有译文：照常显示原标题。
    expect(html).toContain("House cleaning");
  });

  it("进行中的单出现在 In progress 组、已完成的单出现在 Completed 组", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED);

    // 分组顺序：In progress 小节在前，第一张卡属于它；Completed 在后。
    const inProgressAt = html.indexOf("In progress");
    const grabbedCardAt = html.indexOf("Garden tidy-up");
    const completedAt = html.indexOf("Completed");
    const acceptedCardAt = html.indexOf("House cleaning");
    expect(inProgressAt).toBeGreaterThan(-1);
    expect(grabbedCardAt).toBeGreaterThan(inProgressAt);
    expect(completedAt).toBeGreaterThan(grabbedCardAt);
    expect(acceptedCardAt).toBeGreaterThan(completedAt);
  });
});

describe("/worker/assignments 渲染（zh-CN）", () => {
  it("中文分组标题与状态文案", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "zh-CN");

    expect(html).toContain("我的工单");
    expect(html).toContain("进行中");
    expect(html).toContain("已完成");
    expect(html).toContain("Garden tidy-up");
    // 状态徽章的 key：common.status.grabbed / accepted。
    expect(html).toContain("已抢单");
    expect(html).toContain("已验收");
    expect(html).toContain("House cleaning");
  });
});

describe("/worker/assignments checkedIn 徽章的取货文案（#1063）", () => {
  // 同为 checkedIn 的两张卡：送货类徽章换取货文案，非送货类照旧。
  // 旧夹具不带 isDelivery，视同非送货。
  const CHECKED_IN: Row[] = [
    { id: "a-1", title: "Timber delivery", status: "checkedIn", isDelivery: true },
    { id: "a-2", title: "Garden tidy-up", status: "checkedIn" },
  ];

  // 卡片里标题在前、徽章在后，两张卡按序渲染：徽章文案落在哪张卡里
  // 用位置断言（同前「进行中的单出现在 In progress 组」的写法）。
  it("送货类 checkedIn 的徽章是 Picked up，非送货类仍是 Checked in（en）", () => {
    const html = renderAssignments(CHECKED_IN, []);

    const deliveryAt = html.indexOf("Timber delivery");
    const gardenAt = html.indexOf("Garden tidy-up");
    const pickedUpAt = html.indexOf("Picked up");
    const checkedInAt = html.indexOf("Checked in");
    expect(deliveryAt).toBeGreaterThan(-1);
    expect(gardenAt).toBeGreaterThan(deliveryAt);
    // 送货卡的徽章在自己标题之后、下一张卡之前。
    expect(pickedUpAt).toBeGreaterThan(deliveryAt);
    expect(pickedUpAt).toBeLessThan(gardenAt);
    // 非送货卡的徽章在自己标题之后。
    expect(checkedInAt).toBeGreaterThan(gardenAt);
  });

  it("送货类 checkedIn 的徽章是已取货，非送货类仍是已签到（zh-CN）", () => {
    const html = renderAssignments(CHECKED_IN, [], "zh-CN");

    const deliveryAt = html.indexOf("Timber delivery");
    const gardenAt = html.indexOf("Garden tidy-up");
    const pickedUpAt = html.indexOf("已取货");
    const checkedInAt = html.indexOf("已签到");
    expect(deliveryAt).toBeGreaterThan(-1);
    expect(gardenAt).toBeGreaterThan(deliveryAt);
    expect(pickedUpAt).toBeGreaterThan(deliveryAt);
    expect(pickedUpAt).toBeLessThan(gardenAt);
    expect(checkedInAt).toBeGreaterThan(gardenAt);
  });
});

describe("/worker/assignments 被打回（rejected）卡片的徽章（#1259）", () => {
  // 被打回的单在「进行中」组；徽章与详情页、时间线节点同词
  //（common.status.rejected），不再出现「Rejected / 已拒绝」。
  const REJECTED: Row[] = [
    { id: "a-1", title: "Water-blast exterior walls", status: "rejected" },
  ];

  it("en：徽章是 Sent back，不出现 Rejected", () => {
    const html = renderAssignments(REJECTED, []);

    expect(html.match(/>Sent back</g)).toHaveLength(1);
    expect(html).not.toContain(">Rejected<");
  });

  it("zh-CN：徽章是「被打回」，不出现「已拒绝」", () => {
    const html = renderAssignments(REJECTED, [], "zh-CN");

    expect(html.match(/>被打回</g)).toHaveLength(1);
    expect(html).not.toContain(">已拒绝<");
  });
});

describe("/worker/assignments 质保待处理徽章（#1570）", () => {
  // 两张已验收的单：第一张有 open 的 Claim，第二张没有。
  const WITH_OPEN_CLAIM: Row[] = [
    {
      id: "a-claim",
      title: "Fix the kitchen shelf",
      status: "accepted",
      hasOpenWarrantyClaim: true,
    },
    { id: "a-none", title: "House cleaning", status: "accepted" },
  ];

  /** 徽章元素：按 data-testid 定位，捕获它的完整文案。 */
  const BADGE_RE =
    /<span data-testid="warranty-pending-badge"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/span>/g;

  it("en：有 open Claim 的那一行出「Warranty Claim pending」徽章，没有的行不出", () => {
    const html = renderAssignments([], WITH_OPEN_CLAIM);

    // 否定断言之前先确认两张卡都渲染了、各恰好一张（#1101）。
    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-claim", "a-none"]);

    // 徽章按元素断言：全页只有一个，文案完整，落在第一张卡里。
    const badges = [...html.matchAll(BADGE_RE)];
    expect(badges.map((match) => match[1])).toEqual(["Warranty Claim pending"]);
    expect(cards[0]!.markup.match(BADGE_RE)).toHaveLength(1);
    expect(cards[1]!.markup).not.toContain('data-testid="warranty-pending-badge"');
    expect(html).not.toContain(">返修申请待处理<");
  });

  it("zh-CN：有 open Claim 的那一行出「返修申请待处理」徽章，没有的行不出", () => {
    const html = renderAssignments([], WITH_OPEN_CLAIM, "zh-CN");

    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-claim", "a-none"]);

    const badges = [...html.matchAll(BADGE_RE)];
    expect(badges.map((match) => match[1])).toEqual(["返修申请待处理"]);
    expect(cards[0]!.markup.match(BADGE_RE)).toHaveLength(1);
    expect(cards[1]!.markup).not.toContain('data-testid="warranty-pending-badge"');
    expect(html).not.toContain(">Warranty Claim pending<");
  });

  it("行不带 hasOpenWarrantyClaim 时整页没有徽章元素", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED);

    expect(cardsOf(html).map((card) => card.id)).toEqual(["a-1", "a-2"]);
    expect(html).not.toContain('data-testid="warranty-pending-badge"');
  });
});

describe("/worker/assignments No-show 徽章（#2551）", () => {
  // 两张 withdrawn 的单：第一张被判 No-show（行带 noShow），第二张是
  // 普通 Abandonment。两者 status 都是 withdrawn，徽章只靠 noShow 区分；
  // withdrawn 归 Completed 组（夹具放 completed 组传入）。
  const WITHDRAWN: Row[] = [
    { id: "a-noshow", title: "Never checked in", status: "withdrawn", noShow: true },
    { id: "a-abandoned", title: "Gave up in time", status: "withdrawn" },
  ];

  /** StatusBadge 徽章元素（带图标的圆角 span）的文案，顺序即出现顺序。
   *  质保待处理徽章外形同类，但本组夹具不带 Claim，不会混进来。 */
  function statusBadgesOf(markup: string): string[] {
    return [
      ...markup.matchAll(
        /<span class="[^"]*inline-flex[^"]*">(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/span>/g,
      ),
    ].map((match) => match[1]!);
  }

  it("en：No-show 卡的徽章是 No-show，Abandonment 卡仍是 Withdrawn", () => {
    const html = renderAssignments([], WITHDRAWN);

    // 否定断言之前先确认两张卡都渲染了、恰好各一张（#1101）。
    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-noshow", "a-abandoned"]);

    // 徽章按元素断言：No-show 卡恰好一个且文案换掉；Abandonment 卡
    // 保持原状态文案、不含 No-show。
    expect(statusBadgesOf(cards[0]!.markup)).toEqual(["No-show"]);
    expect(statusBadgesOf(cards[1]!.markup)).toEqual(["Withdrawn"]);
    expect(cards[1]!.markup).not.toContain(">No-show<");
  });

  it("zh-CN：No-show 卡的徽章仍是 No-show，Abandonment 卡是「已退出」", () => {
    const html = renderAssignments([], WITHDRAWN, "zh-CN");

    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-noshow", "a-abandoned"]);

    expect(statusBadgesOf(cards[0]!.markup)).toEqual(["No-show"]);
    expect(statusBadgesOf(cards[1]!.markup)).toEqual(["已退出"]);
    expect(cards[1]!.markup).not.toContain(">No-show<");
  });

  // 误判申诉成立（#2730）：行带 noShowOverturned 时徽章换撤销文案；
  // 只带 noShow（维持 / 未裁定）的行照旧 No-show。en / zh-CN 各测一次。
  const OVERTURNED_AND_UPHELD: Row[] = [
    {
      id: "a-overturned",
      title: "Wrongly marked",
      status: "withdrawn",
      noShow: true,
      noShowOverturned: true,
    },
    { id: "a-upheld", title: "Stays marked", status: "withdrawn", noShow: true },
  ];

  it("en：误判成立行的徽章是 No-show overturned (appeal upheld)，维持行仍是 No-show", () => {
    const html = renderAssignments([], OVERTURNED_AND_UPHELD);

    // 否定断言之前先确认两张卡都渲染了、恰好各一张（#1101）。
    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-overturned", "a-upheld"]);

    expect(statusBadgesOf(cards[0]!.markup)).toEqual([
      "No-show overturned (appeal upheld)",
    ]);
    expect(statusBadgesOf(cards[1]!.markup)).toEqual(["No-show"]);
  });

  it("zh-CN：误判成立行的徽章是「No-show 已撤销（申诉成立）」，维持行仍是 No-show", () => {
    const html = renderAssignments([], OVERTURNED_AND_UPHELD, "zh-CN");

    const cards = cardsOf(html);
    expect(cards.map((card) => card.id)).toEqual(["a-overturned", "a-upheld"]);

    expect(statusBadgesOf(cards[0]!.markup)).toEqual([
      "No-show 已撤销（申诉成立）",
    ]);
    expect(statusBadgesOf(cards[1]!.markup)).toEqual(["No-show"]);
  });
});

describe("/worker/assignments 空状态", () => {
  it("两组都没有记录时各显示本组空状态，不出卡片链接", () => {
    const html = renderAssignments([], [], "en");

    expect(html).toContain("No assignments in progress yet");
    expect(html).toContain("No completed assignments yet");
    expect(html).not.toContain('href="/worker/assignments/a-1"');
  });

  it("中文空状态文案", () => {
    const html = renderAssignments([], [], "zh-CN");

    expect(html).toContain("还没有进行中的工单");
    expect(html).toContain("还没有已完成的工单");
  });

  it("一组有记录另一组为空：只空的那组出空状态文案", () => {
    const html = renderAssignments(IN_PROGRESS, [], "en");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("No completed assignments yet");
    expect(html).not.toContain("No assignments in progress yet");
  });
});

describe("/worker/assignments 未结 Recovery 提示（#334）", () => {
  it("余额 > 0：出现提示标题、说明文案与格式化后的 NZ$ 金额", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "en", 8_000);

    expect(html).toContain("Outstanding Recovery balance");
    expect(html).toContain("recovered from your future payouts");
    expect(html).toContain("NZ$80.00");
  });

  it("余额为 0：不出提示（标题与金额都不出现）", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "en", 0);

    expect(html).not.toContain("Outstanding Recovery balance");
    expect(html).not.toContain("NZ$80.00");
  });

  it("中文：出现「待扣回金额」与扣回说明", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "zh-CN", 8_000);

    expect(html).toContain("待扣回金额");
    expect(html).toContain("打款");
    expect(html).toContain("NZ$80.00");
  });
});

describe("/worker/assignments 放弃成功提示（#631 6/9）", () => {
  it("abandoned=true：PageHeader 下出现成功提示（en）", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "en", 0, true);

    expect(html).toContain("Assignment abandoned.");
  });

  it("abandoned=false：不出提示", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "en", 0, false);

    expect(html).not.toContain("Assignment abandoned.");
  });

  it("abandoned=true：中文提示「已放弃这单。」", () => {
    const html = renderAssignments(IN_PROGRESS, COMPLETED, "zh-CN", 0, true);

    expect(html).toContain("已放弃这单。");
  });
});

describe("/worker/assignments 返修分组（#1594）", () => {
  const SUBMITTED_REPAIR: RepairRow = {
    claimId: "c-2",
    title: "Repaint the fence",
    fee: 12_345,
    status: "submitted",
  };

  /** 返修卡：整张卡是一个 <a>，链到 /worker/warranty-repairs/:claimId。返回每张
   *  卡的 claimId 和卡内标记（开标签之后到 </a>），顺序即渲染顺序。侧栏导航
   *  没有指向返修单页的链接，不会误切。 */
  function repairCardsOf(html: string): { claimId: string; markup: string }[] {
    const cards: { claimId: string; markup: string }[] = [];
    for (const match of html.matchAll(
      /<a\b[^>]*href="\/worker\/warranty-repairs\/([^"]+)"[^>]*>([\s\S]*?)<\/a>/g,
    )) {
      cards.push({ claimId: match[1]!, markup: match[2]! });
    }
    return cards;
  }

  /** 卡上TextLabel（中性底色的文字标签）的文案，顺序即出现顺序。状态用它
   *  而不是 StatusBadge：返修单状态不在 StatusBadge 的 BadgeStatus 里，它渲染
   *  出来的是带图标的另一种 span，这里匹配不到。 */
  function textLabelsOf(markup: string): string[] {
    return [
      ...markup.matchAll(
        /<span class="shrink-0 rounded-control bg-muted px-2 py-0.5 text-xs">([^<]*)<\/span>/g,
      ),
    ].map((match) => match[1]!);
  }

  it("en：assigned 的返修单出「Repairs」分组——小节标题恰好一个、一张卡整卡链到返修单页，卡上有 Job 标题、返修费、状态 Assigned 和「Open repair」", () => {
    const html = renderAssignments(
      IN_PROGRESS,
      COMPLETED,
      "en",
      0,
      false,
      [ASSIGNED_REPAIR],
    );

    // 固定标题各恰好一个：页面确实渲染了（否定断言不空过，#1101）。
    expectFixedHeadings(html);
    expect(headingTagsByName(html, 2, "Repairs")).toHaveLength(1);

    const cards = repairCardsOf(html);
    expect(cards.map((card) => card.claimId)).toEqual(["c-1"]);
    const card = cards[0]!.markup;
    expect(card).toContain("Fix kitchen tap");
    // 返修费带「Repair fee」字样：它不是 Job 价格，不和价格合并展示。
    expect(card).toContain(">Repair fee<");
    expect(card).toContain(">NZ$50.00<");
    expect(textLabelsOf(card)).toEqual(["Assigned"]);
    // 状态只标文字，没有徽章的图标。
    expect(card).not.toContain("<svg");
    expect(card).toContain(">Open repair<");
  });

  it("en：submitted 的返修单状态是 Submitted，返修费按 cents 格式化", () => {
    const html = renderAssignments([], [], "en", 0, false, [SUBMITTED_REPAIR]);

    expectFixedHeadings(html);
    expect(headingTagsByName(html, 2, "Repairs")).toHaveLength(1);

    const cards = repairCardsOf(html);
    expect(cards.map((card) => card.claimId)).toEqual(["c-2"]);
    const card = cards[0]!.markup;
    expect(card).toContain("Repaint the fence");
    expect(card).toContain(">NZ$123.45<");
    expect(textLabelsOf(card)).toEqual(["Submitted"]);
  });

  it("zh-CN：小节标题是「返修」，卡上是「返修费」、状态「已指派 / 已提交」和「打开返修单」，不出英文文案", () => {
    const html = renderAssignments([], [], "zh-CN", 0, false, [
      ASSIGNED_REPAIR,
      SUBMITTED_REPAIR,
    ]);

    expectFixedHeadings(html, "zh-CN");
    expect(headingTagsByName(html, 2, "返修")).toHaveLength(1);

    const cards = repairCardsOf(html);
    expect(cards.map((card) => card.claimId)).toEqual(["c-1", "c-2"]);
    expect(cards[0]!.markup).toContain(">返修费<");
    expect(cards[0]!.markup).toContain(">NZ$50.00<");
    expect(textLabelsOf(cards[0]!.markup)).toEqual(["已指派"]);
    expect(cards[0]!.markup).toContain(">打开返修单<");
    expect(textLabelsOf(cards[1]!.markup)).toEqual(["已提交"]);

    expect(html).not.toContain(">Open repair<");
    expect(html).not.toContain(">Repair fee<");
  });

  it("没有进行中的返修单时整块不渲染：固定标题各恰好一个，没有 Repairs / 返修 小节标题，也没有指向返修单页的链接", () => {
    const en = renderAssignments(IN_PROGRESS, COMPLETED, "en");
    expectFixedHeadings(en);
    expect(headingTagsByName(en, 2, "Repairs")).toHaveLength(0);
    expect(repairCardsOf(en)).toEqual([]);
    expect(en).not.toContain("/worker/warranty-repairs/");

    const zhCN = renderAssignments(IN_PROGRESS, COMPLETED, "zh-CN");
    expectFixedHeadings(zhCN, "zh-CN");
    expect(headingTagsByName(zhCN, 2, "返修")).toHaveLength(0);
    expect(repairCardsOf(zhCN)).toEqual([]);
    expect(zhCN).not.toContain("/worker/warranty-repairs/");
  });

  it("分组排在「进行中」之前", () => {
    const html = renderAssignments(
      IN_PROGRESS,
      COMPLETED,
      "en",
      0,
      false,
      [ASSIGNED_REPAIR],
    );

    const [repairsHeading] = headingTagsByName(html, 2, "Repairs");
    const [inProgressHeading] = headingTagsByName(html, 2, "In progress");
    const repairsAt = html.indexOf(repairsHeading!);
    const inProgressAt = html.indexOf(inProgressHeading!);
    expect(repairsAt).toBeGreaterThan(-1);
    expect(inProgressAt).toBeGreaterThan(repairsAt);
  });

  it("两张返修卡各链各的：按渲染顺序，每张卡上只有自己那张 Job 的标题", () => {
    const html = renderAssignments([], [], "en", 0, false, [
      ASSIGNED_REPAIR,
      SUBMITTED_REPAIR,
    ]);

    expect(headingTagsByName(html, 2, "Repairs")).toHaveLength(1);

    const cards = repairCardsOf(html);
    expect(cards.map((card) => card.claimId)).toEqual(["c-1", "c-2"]);
    expect(cards[0]!.markup).toContain("Fix kitchen tap");
    expect(cards[0]!.markup).not.toContain("Repaint the fence");
    expect(cards[1]!.markup).toContain("Repaint the fence");
    expect(cards[1]!.markup).not.toContain("Fix kitchen tap");
  });
});

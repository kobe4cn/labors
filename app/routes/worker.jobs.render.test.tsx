// Worker 可抢列表的渲染测试（#235）：卡片显示标题、到手金额、区 / 城市
// 与时间窗口，第三行 Requester 评分（#490：平均分一位小数 + 条数，无
// 评分「暂无评分」），整张卡链接到详情页；卡片上不放抢单按钮（票面：
// 抢单只在详情页底部操作栏）。写法照 app/routes/requester.jobs.render.test.tsx
//（createRoutesStub + 两层 hydrationData + renderToStaticMarkup 查串），
// 布局与页面两层一起挂进 stub，顺带验证外壳的导航接线。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import WorkerLayout from "./worker";
import WorkerJobsPage from "./worker.jobs";
import type { RoundedDistanceKm } from "../core/distance-rounding";
import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import {
  alertTexts,
  formTags,
  inputTagsByName,
  linkHrefsByName,
  linkTagsByName,
  noscriptInners,
  selectTagsByName,
  stripNoscript,
} from "../test/markup";
import type { JobSort } from "../worker/open-job-sort";
import { jobsHref, type JobView } from "../worker/job-view";
import { LINZ_ATTRIBUTION_URL } from "../worker/job-map-frame";
import type { WorkerBanView } from "../worker/ban-notice";
import type { WorkerSuspension } from "../worker/suspension-notice";
import type { WorkerIdentityStatus } from "../worker/identity-notice";

// 与 worker.jobs.tsx loader 下发的行结构一致（timeWindow 已格式化）。
// 第一行有评分、第二行无评分（#490 的两种展示都覆盖）；两行都是个人
// Requester 的单（organizationName null，#748 的名称行用例单独造）。
const ROWS: Array<{
  id: string;
  title: string;
  status: "open";
  priceCents: number;
  timeWindowText: string;
  addressSuburb: string | null;
  addressCity: string | null;
  organizationName: string | null;
  requesterRating: { average: number | null; count: number };
  /** 大约距离（#1828，loader 已取整）：suburb 查不到中心点是 null。 */
  distanceKm: RoundedDistanceKm | null;
  /** 送货单的取货到送达估算（#1828，已取整）：非送货单或查不到中心点是 null。 */
  pickupToDropoffKm: RoundedDistanceKm | null;
  /** 送货单（#1828）：距离按取货点算，卡片写明「到取货点」。 */
  isDelivery: boolean;
  /** 预置 Category id（#2724）：地图标注按大类着色用，本页不渲染。 */
  categoryId: string | null;
  /** 送达区域（#2429，ADR 0019）：非送货单是 null（键不省略）。 */
  dropoffSuburb: string | null;
  dropoffCity: string | null;
  /** Priority Window 的开放时刻（#744）：可抢是 null。 */
  opensAt: string | null;
  /** 标题按阅读者语言的译文（#808）：没有译文时没有这个键。 */
  translatedTitle?: string;
  /** 取货 suburb 中心点（#2453）：查不到时不写这个键（写法同路由）。 */
  pickupCenter?: { lat: number; lng: number };
}> = [
  {
    id: "job-1",
    title: "Garden tidy-up",
    status: "open",
    priceCents: 12000,
    timeWindowText: "12 Jan 2027, 9:00 am – 11:00 am",
    addressSuburb: "Mount Eden",
    addressCity: "Auckland",
    organizationName: null,
    requesterRating: { average: 4, count: 1 },
    distanceKm: 8,
    pickupToDropoffKm: null,
    isDelivery: false,
    categoryId: "gardening",
    dropoffSuburb: null,
    dropoffCity: null,
    opensAt: null,
  },
  {
    id: "job-2",
    title: "House cleaning",
    status: "open",
    priceCents: 9000,
    timeWindowText: "13 Jan 2027, 9:00 am – 11:00 am",
    addressSuburb: "Mount Eden",
    addressCity: "Auckland",
    organizationName: null,
    requesterRating: { average: null, count: 0 },
    distanceKm: null,
    pickupToDropoffKm: null,
    isDelivery: false,
    categoryId: "house-cleaning",
    dropoffSuburb: null,
    dropoffCity: null,
    opensAt: null,
  },
  // #2497：带取货 suburb 中心点的行（「使用当前位置」用它在浏览器里现算
  // 距离）。SSR（挂载前）不点按钮、不用中心点：距离仍是服务端值；点击
  // 流程留给 #2446 第二张子票的 e2e（项目没有 testing-library，
  // renderToStaticMarkup 点不了按钮）。
  {
    id: "job-3",
    title: "Fence repainting",
    status: "open",
    priceCents: 20000,
    timeWindowText: "14 Jan 2027, 9:00 am – 11:00 am",
    addressSuburb: "Ponsonby",
    addressCity: "Auckland",
    organizationName: null,
    requesterRating: { average: 5, count: 2 },
    distanceKm: null,
    pickupToDropoffKm: null,
    isDelivery: false,
    categoryId: "painting",
    dropoffSuburb: null,
    dropoffCity: null,
    opensAt: null,
    pickupCenter: { lat: -36.8562, lng: 174.744 },
  },
];

function renderJobs(
  rows: typeof ROWS,
  lang: Lang = "en",
  /** 资料未填全（#1535）：loader 下发的 profileIncomplete，默认填全。 */
  profileIncomplete = false,
  /** 排序（#1829）：loader 下发的当前选中项，与 URL 参数一致。 */
  sort: JobSort = "start",
  /** 被 Ban 的提示（#2010）：loader 下发的 ban（形状照 /worker/me），默认没被 Ban。 */
  ban: WorkerBanView | null = null,
  /** 距离说明（#2426）：loader 下发的常驻区域，默认有（与 worker-1
   *  种子资料一致）；null 时排序条旁不渲染说明、hint 里出补填提示。 */
  homeArea: { suburb: string; city: string } | null = {
    suburb: "Ōtāhuhu",
    city: "Auckland",
  },
  /** 未核验横幅（#2520）：loader 下发的核验状态，默认已核验（不出横幅）。 */
  identity: WorkerIdentityStatus = "verified",
  /** 视图（#2574）：loader 下发的当前视图，默认列表。 */
  view: JobView = "list",
  /** 底图 key（#2574）：loader 下发，默认没配（null）。 */
  basemapKey: string | null = null,
  /** 受限横幅（#2815 X9）：loader 下发的 suspension，默认没被暂停。 */
  suspension: WorkerSuspension | null = null,
  /** 工作权利过期横幅（#3030）：loader 下发的 workRightsExpired，默认
   *  不显示。 */
  workRightsExpired = false,
  /** 分数过低横幅（#3030）：loader 下发的 reliabilityLow，默认不显示。 */
  reliabilityLow = false,
  /** 新工作权利审核中横幅（#3073）：loader 下发的
   *  workRightsPendingReview，默认不显示。 */
  workRightsPendingReview = false,
  /** 分页（#3089）：loader 下发的 page / total / pageSize，默认第一页、
   *  total 就是行数（单页，Pager 不渲染）。 */
  pageState?: { page: number; total: number; pageSize: number },
  /** 「只看我有空的」开关（#3116）：loader 下发的 available，默认关。 */
  available = false,
  /** 没设置可工作时间的提示（#3116）：loader 下发的 noSchedule，默认
   *  false（开关关或已设置时都是它）。 */
  noSchedule = false,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.jobs",
          path: "jobs",
          Component: WorkerJobsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[
        jobsHref({ sort, view, available }),
      ]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.jobs": {
            lang,
            rows,
            profileIncomplete,
            sort,
            view,
            available,
            noSchedule,
            page: pageState?.page ?? 1,
            total: pageState?.total ?? rows.length,
            pageSize: pageState?.pageSize ?? 30,
            basemapKey,
            ban,
            suspension,
            workRightsExpired,
            workRightsPendingReview,
            reliabilityLow,
            identity,
            homeArea,
          },
        },
      }}
    />,
  );
}

describe("/worker/jobs 渲染（en）", () => {
  it("卡片有标题、到手金额、区 / 城市与时间窗口，整卡链接到详情", () => {
    const html = renderJobs(ROWS);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mount Eden, Auckland");
    expect(html).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    // Job 价格即 Worker 到手金额（ADR 0004），卡片上只出现这一笔钱。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html).toContain('href="/worker/jobs/job-1"');
  });

  it("卡片第三行显示 Requester 评分：条数按单复数显示，无评分显示 No ratings yet（#490、#3495）", () => {
    const html = renderJobs(ROWS);

    // 1 条（average 4、count 1）：「4.0 (1 rating)」——平均分一位小数
    // （formatRating），数字与单位分开渲染，括号是 common.punct，单数
    // 不带 (s)。先断言恰好出现一次，否定断言才不空过。
    expect(html).toContain("Requester rating");
    expect(html.match(/4\.0 \(1 rating\)/g)).toHaveLength(1);
    // 多条（average 5、count 2）：「5.0 (2 ratings)」。
    expect(html.match(/5\.0 \(2 ratings\)/g)).toHaveLength(1);
    // 不再出现 rating(s) 写法，也不会出现「1 ratings」这类单复数混用。
    expect(html).not.toContain("rating(s)");
    expect(html).not.toContain("(1 ratings)");
    // 无评分：整句 No ratings yet（不发 0.0 或 NaN）。
    expect(html).toContain("No ratings yet");
    expect(html).not.toContain("NaN");
  });

  // #748（#15 验收标准）：Organization 名义发布的单显示 Organization
  // 名称（名称行在评分行前），不显示发布的 Member；个人单不渲染名称行。
  it("Organization 单的卡片显示名称行（评分行前）；个人单不显示（#748）", () => {
    const orgRows = [
      { ...ROWS[0], organizationName: "Kiwi Plumbing Ltd" },
      ROWS[1],
    ];
    const html = renderJobs(orgRows);

    // 名称原样显示（不加文案键），出现在第一张卡的评分行之前。
    const cardStart = html.indexOf('href="/worker/jobs/job-1"');
    const nameAt = html.indexOf("Kiwi Plumbing Ltd");
    const ratingAt = html.indexOf("Requester rating");
    expect(nameAt).toBeGreaterThan(cardStart);
    expect(nameAt).toBeLessThan(ratingAt);
    // 个人单（job-2）没有名称行：整页不出现 Organization 名称。
    const personal = renderJobs(ROWS);
    expect(personal).not.toContain("Kiwi Plumbing Ltd");
  });

  // #808：卡片标题显示译文（translatedTitle ?? title）。假译文用不包含
  // 原文子串的「花园整理」，才能断言原标题整条不出现（译文优先，查看
  // 原文入口在详情页 #807，列表不放）。
  it("行带 translatedTitle 时卡片标题显示译文，不显示原标题（#808）", () => {
    const html = renderJobs([{ ...ROWS[0], translatedTitle: "花园整理" }, ROWS[1]]);

    expect(html).toContain("花园整理");
    expect(html).not.toContain("Garden tidy-up");
    // 第二行没有译文：照常显示原标题。
    expect(html).toContain("House cleaning");
  });

  it("卡片上不放抢单按钮（抢单只在详情页）", () => {
    const html = renderJobs(ROWS);

    // 布局导航与外壳都没有改状态的表单 / 按钮：出现 POST form 即抢单入口
    //（工具行的排序 GET 表单只做导航，#2627 起合法存在，不算入口）。
    expect(html).not.toContain('method="post"');
    expect(html).not.toContain("Grab this job");
    // noscript 里的退路提交按钮（#2627 排序下拉）启用 JS 时不渲染、不可
    // 交互，不算页面上的按钮：先剥掉再断言（#1101：否定断言不空过，排除
    // 的内容在排序下拉的用例里有正例断言）。
    expect(stripNoscript(html).split("<button").length - 1).toBe(0);
  });
});

// #744：Priority Window 内 Tier 不够的行带「X 分钟后开放」。分钟数渲染
// 时现算（loader 只下发 opensAt），renderToStaticMarkup 跑在系统时刻上，
// 先用 fake timers 把 Date 钉住再断言文案。
describe("/worker/jobs 渲染：开放阶段（#744）", () => {
  // opensAt = 09:00Z、现在 08:50Z：剩 10 分钟整 → 10。
  const OPENS_AT = "2027-01-10T09:00:00.000Z";

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opensAt 非空的行显示 Opens in 10 min，恰好一次；opensAt 为 null 的行不显示", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderJobs([{ ...ROWS[0], opensAt: OPENS_AT }, ROWS[1]]);

    // 先断言卡片本身在（定位得到），再断言提示存在且恰好一次。
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/Opens in 10 min/g)).toHaveLength(1);
    // 另一张可抢的行没有提示：切出 job-2 的卡片段再否定（整页含第一张
    // 卡的提示，不能整页否定；否定断言前先确认卡片存在）。
    expect(html).toContain("House cleaning");
    const secondCard = html.slice(html.indexOf('href="/worker/jobs/job-2"'));
    expect(secondCard).not.toContain("Opens in");
  });

  it("剩余不足 1 分钟向上取整为 1（剩 30 秒 → Opens in 1 min）", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:59:30.000Z"));
    const html = renderJobs([{ ...ROWS[0], opensAt: OPENS_AT }]);

    expect(html.match(/Opens in 1 min/g)).toHaveLength(1);
  });

  it("zh-CN：显示「10 分钟后开放」，恰好一次", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderJobs([{ ...ROWS[0], opensAt: OPENS_AT }], "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html.match(/10 分钟后开放/g)).toHaveLength(1);
  });
});

// #1828：卡片第二行的大约距离（suburb 中心点估算，loader 下发取整后的
// 整公里或「<1」，文案在渲染层做；查不到中心点的键是 null，不渲染）。文案
// 断言先确认卡片存在且唯一，再按计数 / 切片做（#1101：否定断言不空过）。
describe("/worker/jobs 渲染：大约距离（#1828）", () => {
  it("普通单显示「~8 km」，distanceKm null 的卡片不渲染距离", () => {
    const html = renderJobs(ROWS);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/~8 km/g)).toHaveLength(1);
    // job-2 的 distanceKm 是 null：整卡切片里没有距离文案（先确认卡片
    // 渲染了标题，切片非空）。
    const secondCard = html.slice(html.indexOf('href="/worker/jobs/job-2"'));
    expect(secondCard).toContain("House cleaning");
    expect(secondCard).not.toContain("km");
  });

  it("不足 1 km 显示「<1 km」，不出现「~<1 km」这样的拼接文案", () => {
    const html = renderJobs([{ ...ROWS[0], distanceKm: "<1" }]);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    // renderToStaticMarkup 会把「<」转义成 &lt;。
    expect(html.match(/&lt;1 km/g)).toHaveLength(1);
    expect(html).not.toContain("~&lt;1 km");
    expect(html).not.toContain("~<1 km");
  });

  it("送货单：距离写明 to pickup，另显示 Pickup to drop-off 估算", () => {
    const html = renderJobs([
      { ...ROWS[0], isDelivery: true, distanceKm: 3, pickupToDropoffKm: 11 },
    ]);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/~3 km to pickup/g)).toHaveLength(1);
    expect(html.match(/Pickup to drop-off ~11 km/g)).toHaveLength(1);
  });

  it("送货单的送达 suburb 查不到中心点：不渲染 Pickup to drop-off，距离照显示", () => {
    const html = renderJobs([
      { ...ROWS[0], isDelivery: true, distanceKm: 3, pickupToDropoffKm: null },
    ]);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/~3 km to pickup/g)).toHaveLength(1);
    expect(html).not.toContain("Pickup to drop-off");
  });

  it("zh-CN：约 3 km 到取货点、取货到送达约 11 km", () => {
    const html = renderJobs(
      [
        { ...ROWS[0], isDelivery: true, distanceKm: 3, pickupToDropoffKm: 11 },
      ],
      "zh-CN",
    );

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/约 3 km 到取货点/g)).toHaveLength(1);
    expect(html.match(/取货到送达约 11 km/g)).toHaveLength(1);
    expect(html).not.toContain("to pickup");
  });
});

// #2429（ADR 0019）：送货单卡片分别标明取货与送达区域（ADR 0017 的
// 区域精度，street / postcode 仍不下发）；非送货单照旧只显示地点。
// renderToStaticMarkup 拿 HTML 字符串，「按元素断言」用整段
// <span>…</span> 的正则并先数匹配次数为 1，不在整页 HTML 里搜词空过
//（#1101）。
describe("/worker/jobs 渲染：取货与送达区域（#2429）", () => {
  const deliveryRow = {
    ...ROWS[0],
    isDelivery: true,
    distanceKm: 3 as const,
    pickupToDropoffKm: 11 as const,
    dropoffSuburb: "Ponsonby",
    dropoffCity: "Auckland",
  };

  it("送货单（en）：卡片按元素显示 Pickup / Drop-off 两个区域 span，各恰好一次，两个距离照显示", () => {
    const html = renderJobs([deliveryRow]);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/<span>Pickup: Mount Eden, Auckland<\/span>/g))
      .toHaveLength(1);
    expect(html.match(/<span>Drop-off: Ponsonby, Auckland<\/span>/g))
      .toHaveLength(1);
    expect(html.match(/~3 km to pickup/g)).toHaveLength(1);
    expect(html.match(/Pickup to drop-off ~11 km/g)).toHaveLength(1);
    // 街道门牌（restricted）不在卡片上。
    expect(html).not.toContain("128 Ponsonby Road");
  });

  it("送货单（zh-CN）：标签是「取货：」「送达：」，没有英文标签残留", () => {
    const html = renderJobs([deliveryRow], "zh-CN");

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/<span>取货：Mount Eden, Auckland<\/span>/g))
      .toHaveLength(1);
    expect(html.match(/<span>送达：Ponsonby, Auckland<\/span>/g))
      .toHaveLength(1);
    expect(html.match(/约 3 km 到取货点/g)).toHaveLength(1);
    expect(html.match(/取货到送达约 11 km/g)).toHaveLength(1);
    expect(html).not.toContain("Pickup");
    expect(html).not.toContain("Drop-off");
  });

  it("非送货单：地点 span 唯一存在，不出现送达标签", () => {
    const html = renderJobs([ROWS[0]]);

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/<span>Mount Eden, Auckland<\/span>/g)).toHaveLength(1);
    expect(html).not.toContain("Drop-off");
    expect(html).not.toContain("送达：");
  });
});

// #1829 的切换条在 #2621 拆 2/4 改成排序下拉（GET 表单 + select，无 JS
// 可用）：选中项跟 URL 走，非默认视图经 hidden input 保留（RR 的 GET 提
// 交用表单数据整体替换 URL 参数）；noscript 里放提交按钮兜底。视图仍由
// JobsViewToggle 的两个链接切换（href 默认值不写进 URL），空列表也渲染。
describe("/worker/jobs 渲染：排序下拉（#2621 拆 2/4，原 #1829 切换条）", () => {
  it("默认：select 选中 start、可访问名 Sort，表单 GET 到本页，无 hidden view，noscript 有提交按钮", () => {
    const html = renderJobs(ROWS);

    const selects = selectTagsByName(html, "sort");
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('aria-label="Sort"');
    expect(selects[0]).toContain('<option value="start" selected');
    expect(selects[0]).not.toContain('<option value="distance" selected');
    expect(selects[0]).toContain(">Start time</option>");
    expect(selects[0]).toContain(">Distance</option>");
    // 表单 GET 提交到本页地址；默认视图没有 hidden view（与 jobsHref 一致）。
    const forms = formTags(html).filter((tag) => tag.includes('method="get"'));
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('action="/worker/jobs"');
    expect(inputTagsByName(html, "view")).toEqual([]);
    // noscript 兜底提交按钮（禁 JS 时 onChange 不触发，#1101：先数再断言）。
    const inners = noscriptInners(html);
    expect(inners).toHaveLength(1);
    expect(inners[0].split("<button").length - 1).toBe(1);
    expect(inners[0]).toContain(">Switch<");
  });

  it("?sort=distance：select 选中 distance，卡片照常渲染（排序只影响顺序）", () => {
    const html = renderJobs(ROWS, "en", false, "distance");

    const selects = selectTagsByName(html, "sort");
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('<option value="distance" selected');
    expect(selects[0]).not.toContain('<option value="start" selected');
    expect(html).toContain("Garden tidy-up");
  });

  it("?view=map：hidden input 保留 view=map（GET 表单不带会丢视图）", () => {
    const html = renderJobs(ROWS, "en", false, "distance", null, undefined, "verified", "map");

    const viewInputs = inputTagsByName(html, "view");
    expect(viewInputs).toHaveLength(1);
    expect(viewInputs[0]).toContain('type="hidden"');
    expect(viewInputs[0]).toContain('value="map"');
  });

  it("zh-CN：可访问名「排序」，选项「开始时间」「距离」，提交按钮「切换」", () => {
    const html = renderJobs(ROWS, "zh-CN");

    const selects = selectTagsByName(html, "sort");
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('aria-label="排序"');
    expect(selects[0]).toContain(">开始时间</option>");
    expect(selects[0]).toContain(">距离</option>");
    expect(noscriptInners(html)[0]).toContain(">切换<");
  });

  it("空列表：空状态照常渲染，排序下拉也在（#2599 review：地图入口空列表时同样要能切）", () => {
    const html = renderJobs([], "en");

    // 先断言空状态渲染了（否定断言不空过，#1101）。
    expect(html).toContain("No open jobs right now");
    expect(selectTagsByName(html, "sort")).toHaveLength(1);
    expect(selectTagsByName(html, "sort")[0]).toContain(
      'aria-label="Sort"',
    );
  });
});

describe("/worker/jobs 渲染（zh-CN）", () => {
  it("中文文案与到手金额显示，卡片无抢单按钮", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mount Eden, Auckland");
    expect(html).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    // 导航里的「抢单」与按钮文案同字，不能用它断言按钮不存在；
    // 用结构判别：没有改状态的 POST form 就没有抢单入口（排序 GET 表单
    // 只做导航，#2627 起合法存在）。
    expect(html).not.toContain('method="post"');
    // noscript 里的退路提交按钮（#2627 排序下拉）启用 JS 时不渲染、不可
    // 交互，不算页面上的按钮：先剥掉再断言（#1101：否定断言不空过，排除
    // 的内容在排序下拉的用例里有正例断言）。
    expect(stripNoscript(html).split("<button").length - 1).toBe(0);
  });

  it("评分行中文文案：发单方评分 + 平均分与条数，无评分暂无评分（#490）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("发单方评分");
    // 平均分一位小数在 zh-CN 同样是 4.0，括号用全角（common.punct）。
    expect(html).toContain("4.0（1 条评分）");
    expect(html).toContain("暂无评分");
  });
});

describe("/worker/jobs 空状态", () => {
  it("没有可抢工单时显示空状态文案，不出卡片", () => {
    const html = renderJobs([], "en");

    expect(html).toContain("No open jobs right now");
    expect(html).toContain("New jobs will appear here — check back soon.");
    expect(html).not.toContain("Garden tidy-up");
    expect(html).not.toContain('href="/worker/jobs/job-1"');
  });

  it("中文空状态文案", () => {
    const html = renderJobs([], "zh-CN");

    expect(html).toContain("现在没有可抢的工单");
    expect(html).toContain("新工单会出现在这里，记得常回来看看。");
  });
});

// 资料未填全的引导（#1535）：提示按资料状态显示（不看列表是否为空），
// 内含指向 /worker/me 的链接；空列表换用「先完成资料」文案，填全后
// 恢复原文案。链接按可访问名断言（linkHrefsByName，代替
// getByRole("link", { name })）：底栏也有指向 /worker/me 的「Me」链接，
// 整页搜 href 会空过，按名字取才能定位到提示里的那一个。
describe("/worker/jobs 资料未填全的引导（#1535）", () => {
  it("未填全 + 空列表：顶部提示与去「我的」的链接，空状态换新文案（en）", () => {
    const html = renderJobs([], "en", true);

    // 提示存在，链接恰好一个、指向 /worker/me。
    expect(html).toContain("Profile incomplete");
    expect(html).toContain(
      "Your service area and Category decide which jobs you can see.",
    );
    expect(linkHrefsByName(html, "Complete your profile")).toEqual([
      "/worker/me",
    ]);
    // 空状态是新文案，不再是原文案。
    expect(html).toContain("Finish your profile to see matched jobs");
    expect(html).not.toContain("No open jobs right now");
    expect(html).not.toContain("New jobs will appear here");
    expect(html).not.toContain("Garden tidy-up");
  });

  it("未填全 + 空列表：中文文案与链接", () => {
    const html = renderJobs([], "zh-CN", true);

    expect(html).toContain("资料未填全");
    expect(html).toContain("服务区域和 Category 决定你能看到哪些工单");
    expect(linkHrefsByName(html, "去完善资料")).toEqual(["/worker/me"]);
    expect(html).toContain("先完成资料才能看到匹配的工单");
  });

  it("未填全 + 列表有单：提示照常显示在卡片上方（按资料状态判断，不看列表）", () => {
    const html = renderJobs(ROWS, "en", true);

    expect(html).toContain("Profile incomplete");
    expect(linkHrefsByName(html, "Complete your profile")).toEqual([
      "/worker/me",
    ]);
    // 卡片照常渲染。
    expect(html).toContain("Garden tidy-up");
  });

  it("填全后：提示消失，空状态恢复原文案", () => {
    const html = renderJobs([], "en", false);

    // 先断言空状态渲染了（目标存在），再做否定断言，否则空过。
    expect(html).toContain("No open jobs right now");
    expect(html).toContain("New jobs will appear here");
    expect(html).not.toContain("Profile incomplete");
    expect(html).not.toContain("Finish your profile to see matched jobs");
    expect(linkHrefsByName(html, "Complete your profile")).toEqual([]);
  });
});

// #2426：排序切换上方注明距离按常驻区域估算（ADR 0009 / 0017，suburb
// 中心点），说明里带当前常驻区域；没有常驻区域（homeArea null，即没有
// Worker 资料）时列表必为空、排序条不渲染，提示并进资料未填全的 hint，
// 复用里面现成的 /worker/me 链接（#2426 decided，不另放第二个链接）。
describe("/worker/jobs 渲染：距离说明（#2426）", () => {
  const NOTE_EN = "Distances are estimated from your home area:";
  const NOTE_ZH = "距离按你的常驻地址估算：";

  it("有常驻区域：排序切换上方一行说明带 Ōtāhuhu, Auckland，恰好一次", () => {
    const html = renderJobs(ROWS);

    // 先断言存在且唯一（#1101），再看位置：说明在排序切换条（nav
    // aria-label="Sort"）之前。#2626 起地址出现两次：可见依据
    //（truncate span）+ sr-only 完整句各一次；完整句本身恰好一次。
    expect(html.match(new RegExp(NOTE_EN, "g"))).toHaveLength(1);
    expect(html.match(/Ōtāhuhu, Auckland/g)).toHaveLength(2);
    const noteAt = html.indexOf(NOTE_EN);
    const navAt = html.indexOf('aria-label="Sort"');
    expect(noteAt).toBeGreaterThan(-1);
    expect(noteAt).toBeLessThan(navAt);
    // 卡片照常渲染。
    expect(html).toContain("Garden tidy-up");
  });

  it("?sort=distance：说明照常显示（排序只影响顺序）", () => {
    const html = renderJobs(ROWS, "en", false, "distance");

    expect(html.match(new RegExp(NOTE_EN, "g"))).toHaveLength(1);
    expect(html).toContain("Ōtāhuhu, Auckland");
  });

  it("zh-CN：说明是「距离按你的常驻地址估算：Ōtāhuhu, Auckland」", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html.match(new RegExp(NOTE_ZH, "g"))).toHaveLength(1);
    // #2626：可见依据 + sr-only 完整句各一次。
    expect(html.match(/Ōtāhuhu, Auckland/g)).toHaveLength(2);
    expect(html).not.toContain(NOTE_EN);
  });

  it("homeArea null（没填常驻地址）：排序条旁不渲染说明，hint 里出补填提示，链接仍只有 /worker/me 一个", () => {
    const html = renderJobs(ROWS, "en", true, "start", null, null);

    // 列表有单（rows 非空）时 hint 照常渲染：补填提示出现在 hint 里。
    expect(html).toContain("Profile incomplete");
    expect(html).toContain(
      "Add your home address to see estimated distances.",
    );
    // 排序条旁的说明不渲染。
    expect(html).not.toContain(NOTE_EN);
    // 复用 hint 现成的链接：按可访问名恰好一个（底栏还有自己的 Me
    // 链接，整页数 href 会数上它），没有第二个指向同一页的链接。
    expect(linkHrefsByName(html, "Complete your profile")).toEqual([
      "/worker/me",
    ]);
  });

  it("homeArea null + 空列表：空状态分支的 hint 里同样出补填提示", () => {
    const html = renderJobs([], "zh-CN", true, "start", null, null);

    expect(html).toContain("资料未填全");
    expect(html).toContain("填写常驻地址后才能估算距离。");
    expect(html).not.toContain(NOTE_ZH);
    expect(linkHrefsByName(html, "去完善资料")).toEqual(["/worker/me"]);
  });

  it("homeArea null + 资料因缺 Category 未填全：hint 只有补填提示，没有距离说明", () => {
    // 资料未填全也可能常驻区域已填（homeArea 非 null，缺的是 Category）：
    // 此时 hint 里不出补填提示，排序条旁的说明照常。
    const withHome = renderJobs([], "en", true, "start", null, {
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
    expect(withHome).not.toContain(
      "Add your home address to see estimated distances.",
    );
    expect(withHome).toContain("Profile incomplete");

    const html = renderJobs([], "en", true, "start", null, null);
    expect(html).toContain(
      "Add your home address to see estimated distances.",
    );
  });
});

// #2010：被 Ban 的 Worker 在接单列表顶部看到与「我的」页同一个提示
//（WorkerBanNotice，loader 下发 ban）；没被 Ban / 已解除 / 已到期
//（ban 为 null）时不渲染。列表照常显示（不隐藏 Job），空列表分支
//（EmptyState）也要能看到提示。
describe("/worker/jobs 渲染：Ban 提示（#2010）", () => {
  const BAN: WorkerBanView = {
    reason: "Repeated no-shows after acceptance",
    // 到期存「最后一天的次日 NZ 00:00」（#2846）：17 Jan 00:00 NZDT。
    expiresAt: "2027-01-16T11:00:00.000Z",
  };
  const UNTIL = "Until 16 Jan 2027 (inclusive)"; // 按前一天显示，不带时刻。

  /** 提示区块内的文本（按 id 切片定位，整页 contain 会撞上别处同样的
   *  词；区块里只有 Alert，取 id 起一段足够）。 */
  function notice(html: string): string {
    const start = html.indexOf('<div id="ban"');
    if (start === -1) {
      return "";
    }
    return html.slice(start, start + 2000);
  }

  it("有 ban：提示区块恰好一处，标题、到期行与理由按元素出现，卡片照常渲染", () => {
    const html = renderJobs(ROWS, "en", false, "start", BAN);

    // 先断言存在且唯一，下面的切片与否定断言才有意义（#1101）。
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    const segment = notice(html);
    expect(segment).toContain("Paused from grabbing new jobs");
    expect(segment).toContain(UNTIL);
    // #3533：理由标签单独一段，理由正文经 TranslatedText 渲染（没有
    // 译文时只显示原文）。
    expect(segment).toContain("<p>Reason:</p>");
    expect(segment).toContain("Repeated no-shows after acceptance");
    // 没有译文（同语言 / 上游失败，loader 不下发 translatedReason）时
    // 不出机翻标记与展开区：先断言理由正文出现，否定断言不是空过（#1101）。
    expect(segment.match(/Machine translated/g) ?? []).toHaveLength(0);
    expect(segment.match(/<summary/g) ?? []).toHaveLength(0);
    // 被 Ban 期间列表照常显示（不隐藏 Job）。
    expect(html).toContain("Garden tidy-up");
  });

  // #3534：理由带译文（loader 机翻）时经 TranslatedText 渲染——译文、
  // 「Machine translated」标记与「Show original」展开区各恰好一处，
  // 中文原文收进展开区、仍在页面里。
  it("有译文：译文、机翻标记与 Show original 各恰好一处，原文收进展开区", () => {
    const reason = "多次接单后无故缺席";
    const translated = "[en] 多次接单后无故缺席";
    const html = renderJobs(ROWS, "en", false, "start", {
      reason,
      translatedReason: translated,
      expiresAt: null,
    });

    expect(html.match(/id="ban"/g)).toHaveLength(1);
    const segment = notice(html);
    // 译文里含理由原文作子串，用 split 计数（先断言存在，下面的否定
    // 断言才有意义，#1101）。
    expect(segment.split(translated).length - 1).toBe(1);
    expect(segment.match(/Machine translated/g)).toHaveLength(1);
    // 提示区块里只有理由这一个 TranslatedText：summary 恰好一处。
    expect(segment.match(/<summary/g)).toHaveLength(1);
    expect(segment).toContain("Show original");
    // 原文收进展开区，仍在页面里。
    expect(segment).toContain(reason);
  });

  it("有 ban 不设到期：显示「直到平台解除」", () => {
    const html = renderJobs(ROWS, "en", false, "start", {
      reason: "Under investigation",
      expiresAt: null,
    });

    expect(html.match(/id="ban"/g)).toHaveLength(1);
    const segment = notice(html);
    expect(segment).toContain("Until the platform lifts it");
    expect(segment).toContain("<p>Reason:</p>");
    expect(segment).toContain("Under investigation");
    expect(segment).not.toContain("Until 16 Jan 2027");
  });

  it("无 ban：不渲染提示，列表标题照常显示", () => {
    const html = renderJobs(ROWS, "en");

    // 先断言列表渲染了（卡片标题恰好一处），否定断言才不是空过（#1101）。
    expect(html.match(/id="ban"/g) ?? []).toHaveLength(0);
    expect(html.match(/Garden tidy-up/g)).toHaveLength(1);
    expect(html).not.toContain("Paused from grabbing new jobs");
    expect(html).not.toContain(BAN.reason);
  });

  it("空列表分支也有 ban：提示出现在空状态之前", () => {
    const html = renderJobs([], "en", false, "start", BAN);

    expect(html.match(/id="ban"/g)).toHaveLength(1);
    const segment = notice(html);
    expect(segment).toContain("Paused from grabbing new jobs");
    expect(segment).toContain(UNTIL);
    // 空状态照常渲染。
    expect(html).toContain("No open jobs right now");
  });
});

// #2815 X9：被 Reliability 暂停的 Worker 在列表顶部看到受限横幅
//（WorkerSuspensionNotice，loader 下发 suspension）；正文写明原因与
// 恢复时刻（en 下 08:00Z 是 NZDT +13）。同时被 Ban 时 loader 不下发
// suspension（只出 Ban 横幅），没被暂停时横幅不渲染。
describe("/worker/jobs 渲染：暂停接单受限横幅（#2815 X9）", () => {
  const UNTIL = "17 Jan 2027, 9:00 pm";
  const SUSPENSION: WorkerSuspension = {
    cause: "abandonment",
    untilText: UNTIL,
  };

  /** 提示区块内的文本（写法同 Ban describe 的 notice）：按 id 切片
   *  定位，区块里只有 Alert，取 id 起一段足够。 */
  function suspensionNotice(html: string): string {
    const start = html.indexOf('<div id="suspension"');
    if (start === -1) {
      return "";
    }
    return html.slice(start, start + 2000);
  }

  it("有 suspension：横幅恰好一处，标题与该原因的完整正文（含恢复时刻）按元素出现，卡片照常渲染", () => {
    const html = renderJobs(ROWS, "en", false, "start", null, undefined, "verified", "list", null, SUSPENSION);

    // 锚点恰好一处，下面的切片与正文断言才有意义（#1101）。
    expect(html.match(/id="suspension"/g)).toHaveLength(1);
    const segment = suspensionNotice(html);
    expect(segment).toContain(
      t("en", "worker.jobs.suspension.title"),
    );
    // 正文与 Job 详情共用同一条键，{until} 填恢复时刻。
    expect(segment).toContain(
      fillTemplate(t("en", "worker.jobDetail.grabRejected.suspended.abandonment"), {
        until: UNTIL,
      }).replaceAll("'", "&#x27;"),
    );
    // 被暂停期间列表照常显示（不隐藏 Job）。
    expect(html).toContain("Garden tidy-up");
  });

  it("同时被 Ban 又被暂停：loader 只下发 Ban——只有 Ban 横幅，不出受限横幅", () => {
    // loader 在被 Ban 时下发的 suspension 是 null（见 loader 测试），
    // 页面拿到的就是「ban 有值 + suspension 为 null」，这里照这个形状
    // 渲染：只出 Ban 横幅。
    const html = renderJobs(ROWS, "en", false, "start", {
      reason: "Under investigation",
      expiresAt: null,
    });

    // 先断言 Ban 横幅恰好一处，再断言受限横幅没渲染（#1101）。
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    expect(html.match(/id="suspension"/g) ?? []).toHaveLength(0);
  });

  it("没被暂停：不渲染受限横幅", () => {
    const html = renderJobs(ROWS, "en");

    // 正例（有 suspension 时锚点渲染）在上一条 describe 用例里成立过；
    // 这里断页面默认（suspension 为 null）没有锚点，Ban 也没渲染。
    expect(html.match(/id="suspension"/g) ?? []).toHaveLength(0);
    expect(html.match(/id="ban"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain(t("en", "worker.jobs.suspension.title"));
  });
});

// #3030：工作权利过期 / Reliability 过低两种受限横幅（通用
// WorkerRestrictionNotice，loader 下发 workRightsExpired / reliabilityLow）。
// 过期横幅带去核验页更新的链接；低分横幅不带分数（#898 的隐私口径，
// 正文只说不能抢单）。同时被 Ban 时 loader 不下发这两种（只出 Ban
// 横幅），都没触发时不渲染。
describe("/worker/jobs 渲染：工作权利过期与分数过低受限横幅（#3030）", () => {
  /** 提示区块内的文本（写法同 suspension describe 的切片）：按 id 切
   *  片定位，区块里只有 Alert，取 id 起一段足够。 */
  function noticeHtml(html: string, id: string): string {
    const start = html.indexOf(`<div id="${id}"`);
    if (start === -1) {
      return "";
    }
    return html.slice(start, start + 2000);
  }

  /** 横幅自己的两段文字：标题（font-semibold 的 <p>）与正文（紧随其
   *  后的 <div><p>）。切片会延伸进后面的卡片（有价格数字），不能对整
   *  段做「无数字」断言，按 Alert 的结构把两段抠出来。 */
  function bannerTexts(segment: string): [string, string] {
    const title = segment.match(/<p class="font-semibold">([\s\S]*?)<\/p>/);
    const body = segment.match(/<\/p><div><p>([\s\S]*?)<\/p>/);
    expect(title).not.toBeNull();
    expect(body).not.toBeNull();
    return [title![1], body![1]];
  }

  it("en：工作权利过期横幅恰好一处，标题与正文按元素出现，链接指向 /worker/identity，卡片照常渲染", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      true,
    );

    // 锚点恰好一处，下面的切片与正文断言才有意义（#1101）。
    expect(html.match(/id="work-rights-expired"/g)).toHaveLength(1);
    const segment = noticeHtml(html, "work-rights-expired");
    // 标题与停接单横幅共用同一条键；正文里的引号 SSR 转义成 &#x27;。
    expect(segment).toContain(t("en", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("en", "worker.jobs.notice.workRightsExpired").replaceAll("'", "&#x27;"),
    );
    // 链接（与正文同一段）：label 是链接文字，不是裸 href（按元素取）。
    const link = segment.match(
      /<a [^>]*href="\/worker\/identity"[^>]*>([^<]*)</,
    );
    expect(link).not.toBeNull();
    expect(link![1]).toBe(t("en", "worker.jobs.notice.workRightsExpiredLink"));
    // 被受限期间列表照常显示（不隐藏 Job）。
    expect(html).toContain("Garden tidy-up");
  });

  it("zh-CN：过期横幅文案与链接「去更新工作权利」", () => {
    const html = renderJobs(
      ROWS,
      "zh-CN",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      true,
    );

    expect(html.match(/id="work-rights-expired"/g)).toHaveLength(1);
    const segment = noticeHtml(html, "work-rights-expired");
    expect(segment).toContain(t("zh-CN", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("zh-CN", "worker.jobs.notice.workRightsExpired"),
    );
    const zhLink = segment.match(
      /<a [^>]*href="\/worker\/identity"[^>]*>([^<]*)</,
    );
    expect(zhLink).not.toBeNull();
    expect(zhLink![1]).toBe(
      t("zh-CN", "worker.jobs.notice.workRightsExpiredLink"),
    );
  });

  it("en：低分横幅恰好一处，正文写明暂时不能抢单，标题与正文都不带分数（#898）", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      true,
    );

    expect(html.match(/id="reliability-low"/g)).toHaveLength(1);
    const segment = noticeHtml(html, "reliability-low");
    expect(segment).toContain(t("en", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("en", "worker.jobDetail.grabRejected.reliabilityLow"),
    );
    // 不带分数：横幅自己的两段文字（标题、正文）里没有数字。
    for (const text of bannerTexts(segment)) {
      expect(text).not.toMatch(/\d/);
    }
  });

  it("zh-CN：低分横幅文案，同样不带分数", () => {
    const html = renderJobs(
      ROWS,
      "zh-CN",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      true,
    );

    expect(html.match(/id="reliability-low"/g)).toHaveLength(1);
    const segment = noticeHtml(html, "reliability-low");
    expect(segment).toContain(t("zh-CN", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("zh-CN", "worker.jobDetail.grabRejected.reliabilityLow"),
    );
    // 不带分数：同 en 的口径，标题与正文都没有数字。
    for (const text of bannerTexts(segment)) {
      expect(text).not.toMatch(/\d/);
    }
  });

  it("同时被 Ban：loader 不下发两种受限——只有 Ban 横幅", () => {
    // loader 在被 Ban 时下发的 workRightsExpired / reliabilityLow 都是
    // false（见 loader 测试），页面拿到的就是「ban 有值 + 两种 false」，
    // 这里照这个形状渲染：只出 Ban 横幅。
    const html = renderJobs(ROWS, "en", false, "start", {
      reason: "Under investigation",
      expiresAt: null,
    });

    // 先断言 Ban 横幅恰好一处，再断言受限横幅没渲染（#1101）。
    expect(html.match(/id="ban"/g)).toHaveLength(1);
    expect(html.match(/id="work-rights-expired"/g) ?? []).toHaveLength(0);
    expect(html.match(/id="reliability-low"/g) ?? []).toHaveLength(0);
  });

  it("两种都没触发：不渲染两种横幅", () => {
    const html = renderJobs(ROWS, "en");

    // 正例（各自触发时锚点渲染）在上面的用例里成立过；这里断页面默认
    // （两种 false）没有锚点，文案键也不出现。
    expect(html.match(/id="work-rights-expired"/g) ?? []).toHaveLength(0);
    expect(html.match(/id="reliability-low"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain(t("en", "worker.jobs.notice.workRightsExpired"));
  });
});

describe("/worker/jobs 渲染：新工作权利审核中横幅（#3073）", () => {
  // 与 #3030 的 describe 各自独立（写法照抄）：横幅按 id 锚定，正文与
  // Job 详情的「审核中」文案共用；不给任何链接（提交已在排队审）。
  function pendingNotice(html: string): string {
    const start = html.indexOf('<div id="work-rights-pending-review"');
    if (start === -1) {
      return "";
    }
    // 横幅区块到下一个提示 / 位置行为止（再往后切片会伸进工具条的
    // 链接，「无链接」断言会误中）。
    const end = html.indexOf('data-testid="location-row"', start);
    return html.slice(start, end === -1 ? start + 2000 : end);
  }

  it("en：审核中横幅恰好一处，标题与审核中文案按元素出现，没有任何链接，卡片照常渲染", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      false,
      true,
    );

    // 锚点恰好一处，下面的切片与正文断言才有意义（#1101）。
    expect(html.match(/id="work-rights-pending-review"/g)).toHaveLength(1);
    const segment = pendingNotice(html);
    expect(segment).toContain(t("en", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("en", "identity.grab.workRightsPendingReview").replaceAll(
        "'",
        "&#x27;",
      ),
    );
    // 没有去更新 / 核验的链接（切片里没有任何 <a>）。
    expect(segment).not.toContain("<a ");
    // 被受限期间列表照常显示（不隐藏 Job）。
    expect(html).toContain("Garden tidy-up");
  });

  it("zh-CN：审核中横幅文案「新的工作权利正在审核中，审核通过后即可抢单。」", () => {
    const html = renderJobs(
      ROWS,
      "zh-CN",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      false,
      true,
    );

    expect(html.match(/id="work-rights-pending-review"/g)).toHaveLength(1);
    const segment = pendingNotice(html);
    expect(segment).toContain(t("zh-CN", "worker.jobs.suspension.title"));
    expect(segment).toContain(
      t("zh-CN", "identity.grab.workRightsPendingReview"),
    );
    expect(segment).not.toContain("<a ");
  });

  it("布尔为 false：不渲染审核中横幅（文案键也不出现）", () => {
    const html = renderJobs(ROWS, "en");

    // 正例（触发时锚点渲染）在上面的用例里成立过；这里断页面默认没有
    // 锚点，过期横幅也不在（两个布尔互斥，见 loader 测试）。
    expect(html.match(/id="work-rights-pending-review"/g) ?? []).toHaveLength(
      0,
    );
    expect(html).not.toContain(
      t("en", "identity.grab.workRightsPendingReview"),
    );
  });
});

// #2497（ADR 0020）：「使用当前位置」按钮只在挂载后渲染——SSR 输出是
// 常驻区域版本：没有按钮（没开 JS 也照常）、没有「按当前位置」口径，进
// 页不弹定位授权。点击流程（点按钮 → 授权 → 距离变化、重排）
// renderToStaticMarkup 点不了，留给 #2446 第二张子票的 e2e；拿到定位后
// 的距离与排序由纯函数 current-location-distance.test.ts 覆盖。
describe("/worker/jobs 渲染：使用当前位置按钮（#2497）", () => {
  it("SSR（挂载前）不渲染按钮与「按当前位置」，说明行照旧按常驻区域", () => {
    const html = renderJobs(ROWS);

    // 先断言带中心点的行渲染了（否定断言不空过，#1101）。
    expect(html.match(/href="\/worker\/jobs\/job-3"/g)).toHaveLength(1);
    // noscript 里的退路提交按钮（#2627 排序下拉）启用 JS 时不渲染、不可
    // 交互，不算页面上的按钮：先剥掉再断言（#1101：否定断言不空过，排除
    // 的内容在排序下拉的用例里有正例断言）。
    expect(stripNoscript(html).split("<button").length - 1).toBe(0);
    expect(html).not.toContain("Use current location");
    expect(html).not.toContain("by current location");
    // 说明行仍是常驻区域口径（有定位时才会换成「按当前位置」）。
    expect(
      html.match(/Distances are estimated from your home area:/g),
    ).toHaveLength(1);
    // 卡片照常渲染（带 pickupCenter 的行走同一条渲染路径）。
    expect(html).toContain("Fence repainting");
  });

  it("zh-CN：SSR 同样不渲染按钮与「按当前位置」", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("Fence repainting");
    // noscript 里的退路提交按钮（#2627 排序下拉）启用 JS 时不渲染、不可
    // 交互，不算页面上的按钮：先剥掉再断言（#1101：否定断言不空过，排除
    // 的内容在排序下拉的用例里有正例断言）。
    expect(stripNoscript(html).split("<button").length - 1).toBe(0);
    expect(html).not.toContain("使用当前位置");
    expect(html).not.toContain("按当前位置");
    expect(html.match(/距离按你的常驻地址估算：/g)).toHaveLength(1);
  });
});

// #2498：失败提示只来自点击后的失败回调，SSR 输出（hydration 首帧一致）
// 一律没有；从 sessionStorage 恢复的路径在 effect 里，也不碰这条渲染。
// distance-note 唯一是否定断言不空过的前提（#1101）。
describe("/worker/jobs 渲染：定位失败提示（#2498）", () => {
  it("SSR（挂载前）不渲染失败提示，说明行唯一且照常渲染", () => {
    const html = renderJobs(ROWS);

    expect(html.match(/data-testid="distance-note"/g)).toHaveLength(1);
    expect(html).not.toContain("location-failed");
    // 文案没接上（键名漏译会原样渲染出来）也不会被误当成已有提示。
    expect(html).not.toContain("currentLocationFailed");
    expect(html).not.toContain("Couldn");
    // 说明行本身照常在（提示是加在按钮区的，不动它）。
    expect(html).toContain("Distances are estimated from your home area:");
  });
});

// #2577：「改回常驻地址」按钮和「距离按你的当前位置估算」整句只在挂载后、
// 拿到定位时渲染；SSR 输出（没开 JS / hydration 首帧）必须是常驻版本。
// 点击流程在 e2e/worker-jobs-current-location.spec.ts。
describe("/worker/jobs 渲染：改回常驻地址（#2577）", () => {
  it("en：SSR 没有改回按钮与当前位置整句，说明行仍是常驻句子", () => {
    const html = renderJobs(ROWS);

    expect(html.match(/data-testid="distance-note"/g)).toHaveLength(1);
    expect(
      html.match(/Distances are estimated from your home area:/g),
    ).toHaveLength(1);
    expect(html).not.toContain("use-home-location");
    expect(html).not.toContain("Use home address");
    expect(html).not.toContain("estimated from your current location");
    expect(html).not.toContain("useHomeLocation");
    expect(html).not.toContain("distanceNote.current");
  });

  it("zh-CN：SSR 同样没有「改回常驻地址」与「距离按你的当前位置估算」", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html.match(/data-testid="distance-note"/g)).toHaveLength(1);
    expect(html.match(/距离按你的常驻地址估算：/g)).toHaveLength(1);
    expect(html).not.toContain("use-home-location");
    expect(html).not.toContain("改回常驻地址");
    expect(html).not.toContain("距离按你的当前位置估算");
  });
});

// #2520：核验没通过的 Worker 在抢单列表顶部看到横幅（WorkerIdentityNotice，
// loader 下发 identity 状态字符串），写明原因并链接到 /worker/identity；
// 已核验（含重新提交待审核，loader 已归为 verified）时不渲染。两个分支
//（有单 / 空列表）都要有。
describe("/worker/jobs 渲染：未核验横幅（#2520，链接按状态选键 #2681）", () => {
  const LINK_NAME = {
    "identity.banner.link": {
      en: t("en", "identity.banner.link"),
      "zh-CN": t("zh-CN", "identity.banner.link"),
    },
    "identity.banner.linkPending": {
      en: t("en", "identity.banner.linkPending"),
      "zh-CN": t("zh-CN", "identity.banner.linkPending"),
    },
  } as const;
  const CASES = [
    { status: "none", key: "identity.banner.none", linkKey: "identity.banner.link" },
    {
      status: "pending",
      key: "identity.banner.pending",
      linkKey: "identity.banner.linkPending",
    },
    { status: "rejected", key: "identity.banner.rejected", linkKey: "identity.banner.link" },
    { status: "expired", key: "identity.banner.expired", linkKey: "identity.banner.link" },
  ] as const;

  for (const lang of ["en", "zh-CN"] as const) {
    for (const { status, key, linkKey } of CASES) {
      it(`${lang}：${status} 时横幅恰好一处，原因文案对应、链接「${t(lang, linkKey)}」指向 /worker/identity，列表照常渲染`, () => {
        const html = renderJobs(ROWS, lang, false, "start", null, undefined, status);

        expect(html.match(/id="identity"/g)).toHaveLength(1);
        // 横幅是页面上唯一的 role="alert"（没 Ban、资料已填全）。
        const alerts = alertTexts(html);
        expect(alerts).toHaveLength(1);
        expect(alerts[0].body).toContain(t(lang, key));
        expect(linkHrefsByName(html, LINK_NAME[linkKey][lang])).toEqual([
          "/worker/identity",
        ]);
        expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
      });
    }
  }

  it("verified：先断言列表已渲染，再断言没有横幅", () => {
    const html = renderJobs(ROWS, "en", false, "start", null, undefined, "verified");

    expect(html.match(/href="\/worker\/jobs\/job-1"/g)).toHaveLength(1);
    expect(html.match(/id="identity"/g) ?? []).toHaveLength(0);
    expect(linkHrefsByName(html, LINK_NAME["identity.banner.link"].en)).toEqual([]);
  });

  it("空列表分支也有横幅：出现在空状态之前", () => {
    const html = renderJobs([], "en", false, "start", null, undefined, "none");

    expect(html.match(/id="identity"/g)).toHaveLength(1);
    expect(linkHrefsByName(html, LINK_NAME["identity.banner.link"].en)).toEqual(["/worker/identity"]);
    const empty = html.indexOf("No open jobs right now");
    expect(empty).toBeGreaterThan(html.indexOf('id="identity"'));
  });

  it("同时被 Ban：Ban 提示在前、横幅紧随其后", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "start",
      { reason: "Under investigation", expiresAt: null },
      undefined,
      "pending",
    );

    const ban = html.indexOf('id="ban"');
    expect(ban).toBeGreaterThan(-1);
    expect(html.indexOf('id="identity"')).toBeGreaterThan(ban);
  });
});

// #2574：列表 / 地图切换（写法同排序条）、地图框架、LINZ CC BY 4.0 署名
// 与没配底图 key 时的降级提示。view 来自 loaderData（组件不再解析
// location.search）。
describe("/worker/jobs 渲染：列表 / 地图切换（#2574）", () => {
  /** 列表 <ul> 的开标签（卡片列表唯一的 <ul>）。 */
  const LIST_UL = /<ul class="flex flex-col gap-3">/g;
  const renderView = (
    opts: {
      lang?: Lang;
      sort?: JobSort;
      view?: JobView;
      basemapKey?: string | null;
    } = {},
  ) =>
    renderJobs(
      ROWS,
      opts.lang ?? "en",
      false,
      opts.sort ?? "start",
      null,
      { suburb: "Ōtāhuhu", city: "Auckland" },
      "verified",
      opts.view ?? "list",
      opts.basemapKey ?? null,
    );

  it("默认（列表）：两项 href 不带默认值，List 带 aria-current，Map 没有", () => {
    const html = renderView();

    expect(linkHrefsByName(html, "List")).toEqual(["/worker/jobs"]);
    expect(linkHrefsByName(html, "Map")).toEqual(["/worker/jobs?view=map"]);
    expect(linkTagsByName(html, "List")).toHaveLength(1);
    expect(linkTagsByName(html, "List")[0]).toContain('aria-current="page"');
    expect(linkTagsByName(html, "Map")).toHaveLength(1);
    expect(linkTagsByName(html, "Map")[0]).not.toContain("aria-current");
    // 列表视图渲染列表 <ul>（下面地图视图断言「没有 <ul>」用同一定位器）。
    expect(html.match(LIST_UL)).toHaveLength(1);
    expect(html).not.toContain('data-testid="job-map"');
  });

  it("?sort=distance：切视图的链接保留 sort", () => {
    const html = renderView({ sort: "distance" });

    expect(linkHrefsByName(html, "List")).toEqual([
      "/worker/jobs?sort=distance",
    ]);
    expect(linkHrefsByName(html, "Map")).toEqual([
      "/worker/jobs?sort=distance&amp;view=map", // 标记里 & 转义为 &amp;
    ]);
  });

  it("?view=map：Map 带 aria-current，切排序的表单经 hidden input 保留 view", () => {
    const html = renderView({ view: "map" });

    expect(linkTagsByName(html, "Map")).toHaveLength(1);
    expect(linkTagsByName(html, "Map")[0]).toContain('aria-current="page"');
    expect(linkTagsByName(html, "List")[0]).not.toContain("aria-current");
    // 切视图保留 sort 的另一半（视图链接的 href 保留 sort）在上一条；
    // 这里断言排序下拉把 view 带进表单（RR 的 GET 提交整体替换 URL 参数）。
    const viewInputs = inputTagsByName(html, "view");
    expect(viewInputs).toHaveLength(1);
    expect(viewInputs[0]).toContain('value="map"');
  });

  it("地图视图、没配 key：降级提示，不渲染地图容器和列表，切回列表的链接可用", () => {
    const html = renderView({ view: "map", basemapKey: null });

    expect(
      html.match(/<p class="font-semibold">Map unavailable<\/p>/g),
    ).toHaveLength(1);
    expect(html).toContain(
      "The map can&#x27;t be shown right now. The list still works.",
    );
    expect(html.match(/data-testid="job-map-unavailable"/g)).toHaveLength(1);
    expect(html.match(/data-testid="job-map"/g)).toBeNull();
    expect(html.match(LIST_UL)).toBeNull();
    expect(linkHrefsByName(html, "CC BY 4.0")).toEqual([]);
    expect(linkHrefsByName(html, "List")).toEqual(["/worker/jobs"]);
  });

  it("地图视图、配了 key：地图容器内恰好一个指向 LINZ 署名页的 CC BY 4.0 链接", () => {
    const html = renderView({ view: "map", basemapKey: "k1" });

    expect(html.match(/data-testid="job-map"/g)).toHaveLength(1);
    expect(html.match(LIST_UL)).toBeNull();
    expect(html).not.toContain("Map unavailable");
    expect(linkHrefsByName(html, "CC BY 4.0")).toEqual([LINZ_ATTRIBUTION_URL]);
    expect(LINZ_ATTRIBUTION_URL).toBe("https://www.linz.govt.nz/linz-copyrights");
    // 署名在地图容器内部：容器开标签之后、署名段落里有版权方与链接。
    const frame = html.slice(html.indexOf('data-testid="job-map"'));
    expect(frame).toMatch(
      /data-testid="job-map-attribution"[^>]*>© Toitū Te Whenua LINZ <a href="https:\/\/www\.linz\.govt\.nz\/linz-copyrights" target="_blank" rel="noopener noreferrer"[^>]*>CC BY 4\.0<\/a><\/p><\/div>/,
    );
  });

  it("地图视图 SSR：lazy 的地图本体不渲染——没有加载占位、没有半径按钮（Leaflet 只在挂载后加载，#2575）", () => {
    const html = renderView({ view: "map", basemapKey: "k1" });

    // SSR 里 mounted 是 false，地图本体根本不进树，Suspense 的 fallback
    // 也只在客户端切 lazy 时才出现；Leaflet 在模块顶层访问 window，若
    // SSR 求值 renderToStaticMarkup 会直接抛错（那本身就算失败）。
    expect(html).not.toContain("Loading map");
    expect(html).not.toContain("地图加载中");
    expect(html).not.toContain('data-testid="job-map-canvas"');
    expect(html).not.toContain('aria-label="Radius"');
  });

  it("zh-CN：切换项为「列表」「地图」，降级标题为「地图暂不可用」", () => {
    const list = renderView({ lang: "zh-CN" });
    expect(linkHrefsByName(list, "列表")).toEqual(["/worker/jobs"]);
    expect(linkHrefsByName(list, "地图")).toEqual(["/worker/jobs?view=map"]);

    const map = renderView({ lang: "zh-CN", view: "map" });
    expect(
      map.match(/<p class="font-semibold">地图暂不可用<\/p>/g),
    ).toHaveLength(1);
    expect(map).toContain("地图暂时无法显示，列表照常可用。");
    expect(map.match(/<nav aria-label="视图"/g)).toHaveLength(1);
  });
});

describe("/worker/jobs 渲染：两行工具条（#2628）", () => {
  // 紧凑两行的锁：根容器 gap-1、工具行 sticky 吸顶（不透明背景、盖住
  // 滚动区 px-4；short: 横屏矮视口下改随滚动收起，LAY-017）、地图框
  // isolate + 按新工具条高度重算的 calc。这些类删掉（吸顶失效 /
  // 地图盖住工具行 / 高度回旧值）对应的用例就红。
  // 类串当纯文本找（z-[1100] 的方括号在正则里是字符类，先转义）。
  const STICKY_CLASSES =
    'sticky -top-4 z-[1100] -mx-4 flex flex-wrap items-center justify-between gap-2 bg-background px-4 short:static';
  const stickyAt = (html: string) => html.indexOf(STICKY_CLASSES);
  const renderView = (
    opts: {
      lang?: Lang;
      sort?: JobSort;
      view?: JobView;
      basemapKey?: string | null;
    } = {},
  ) =>
    renderJobs(
      ROWS,
      opts.lang ?? "en",
      false,
      opts.sort ?? "start",
      null,
      { suburb: "Ōtāhuhu", city: "Auckland" },
      "verified",
      opts.view ?? "list",
      opts.basemapKey ?? null,
    );

  it("列表视图：根容器 gap-1，工具行吸顶容器恰好一个，含分段切换与排序下拉", () => {
    const html = renderJobs(ROWS);

    expect(html.match(/<div class="flex flex-col gap-1">/g)).toHaveLength(1);
    expect(stickyAt(html)).toBeGreaterThan(-1);
    expect(stickyAt(html.slice(stickyAt(html) + 1))).toBe(-1);
    // 吸顶容器带测试 id（e2e 按它量高度 / 取中心点），两个控件在里面。
    const toolbar = html.slice(stickyAt(html));
    expect(toolbar.indexOf('aria-label="View"')).toBeGreaterThan(-1);
    expect(toolbar.indexOf('aria-label="Sort"')).toBeGreaterThan(-1);
    // 位置行在工具行之前、列表在工具行之后（两行工具条的次序）。
    const locationAt = html.indexOf('data-testid="location-row"');
    expect(locationAt).toBeGreaterThan(-1);
    expect(locationAt).toBeLessThan(stickyAt(html));
    expect(stickyAt(html)).toBeLessThan(
      html.indexOf('<ul class="flex flex-col gap-3">'),
    );
  });

  it("提示（Ban）之间与到工具行仍是原间距：提示块 gap-3 包一层、mb-2 收尾", () => {
    const html = renderJobs(ROWS, "en", false, "start", {
      reason: "Repeated no-shows after acceptance",
      expiresAt: null,
    });

    expect(html.match(/<div class="mb-2 flex flex-col gap-3">/g)).toHaveLength(
      1,
    );
    // 提示块在位置行之前（提示仍在页面最顶部）。
    const blockAt = html.indexOf('class="mb-2 flex flex-col gap-3"');
    expect(blockAt).toBeGreaterThan(-1);
    expect(blockAt).toBeLessThan(html.indexOf('data-testid="location-row"'));
  });

  it("没有任何提示（未 Ban、已核验、资料填全）：不渲染空的提示块", () => {
    const html = renderJobs(ROWS);

    expect(html).not.toContain('class="mb-2 flex flex-col gap-3"');
  });

  it("提示块渲染不触发 React 列表 key 警告", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderJobs(
        ROWS,
        "en",
        true,
        "start",
        { reason: "Repeated no-shows after acceptance", expiresAt: null },
        { suburb: "Ōtāhuhu", city: "Auckland" },
        "none",
      );
      const keyWarnings = spy.mock.calls.filter((c) =>
        c.some((a) => typeof a === "string" && a.includes('unique "key"')),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("地图视图（配 key）：地图框 isolate + 高度按两行工具条重算；工具行照常吸顶", () => {
    const html = renderView({ view: "map", basemapKey: "k1" });

    const frame = html.match(
      /<div data-testid="job-map" class="([^"]*)"/,
    );
    expect(frame).not.toBeNull();
    expect(frame![1]).toContain("isolate");
    expect(frame![1]).toContain("h-[calc(100dvh-18.5rem)]");
    expect(stickyAt(html)).toBeGreaterThan(-1);
  });

  it("地图视图、没配 key：降级提示照常，工具行仍渲染（切回列表可用）", () => {
    const html = renderView({ view: "map", basemapKey: null });

    expect(html.match(/data-testid="job-map-unavailable"/g)).toHaveLength(1);
    expect(stickyAt(html)).toBeGreaterThan(-1);
    expect(linkHrefsByName(html, "List")).toEqual(["/worker/jobs"]);
  });
});

// #3089（STR-017 2/2）：分页条与工具行的反向验证——翻页链接保留当前
// sort / view；切换视图的链接与排序表单都不带 page（切过去回到第 1 页）。
describe("/worker/jobs 渲染：分页条（#3089，STR-017 2/2）", () => {
  const PAGE_2 = { page: 2, total: 70, pageSize: 30 };

  /** renderJobs 的 12 个位置参数太长：本组只给分页关心的四个。 */
  const renderPagedJobs = (
    rows: typeof ROWS,
    lang: Lang,
    sort: JobSort,
    view: JobView,
    pageState: { page: number; total: number; pageSize: number },
  ): string =>
    renderJobs(
      rows,
      lang,
      false,
      sort,
      null,
      undefined,
      "verified",
      view,
      null,
      null,
      false,
      false,
      false,
      pageState,
    );

  it("第 2 页（列表）：Pager 显示页码与总数，page=1 的上一页链接不带 page", () => {
    const html = renderPagedJobs(ROWS, "zh-CN", "start", "list", PAGE_2);

    // 摘要（common.pager.summary）：页码与总数可读。
    expect(html).toContain("第 2 / 3 页 · 共 70 条");
    // 上一页回到第 1 页：URL 不带 page；下一页带 page=3（href 后有
    // class，照既有写法用 [^>]* 过）。
    expect(html).toMatch(/href="\/worker\/jobs"[^>]*>上一页<\/a>/);
    expect(html).toMatch(/href="\/worker\/jobs\?page=3"[^>]*>下一页<\/a>/);
    // 单页时不渲染 Pager（renderJobs 默认 total=2）：先断言空、再断言
    // 第 2 页出现了，保证上面的断言真的锁到了 Pager。
    expect(renderJobs(ROWS, "zh-CN")).not.toContain("第 1 / 1 页");
    expect(html).toContain("第 2 / 3 页");
  });

  it("第 2 页（地图、按距离）：翻页链接保留 sort / view，顺序 sort、view、page", () => {
    const html = renderPagedJobs(ROWS, "en", "distance", "map", PAGE_2);

    expect(html).toContain("Page 2 of 3 · 70 total");
    expect(html).toMatch(
      /href="\/worker\/jobs\?sort=distance&amp;view=map"[^>]*>Previous<\/a>/,
    );
    expect(html).toMatch(
      /href="\/worker\/jobs\?sort=distance&amp;view=map&amp;page=3"[^>]*>Next<\/a>/,
    );
  });

  it("切换排序或视图的链接不带 page：切过去回到第 1 页", () => {
    const html = renderPagedJobs(ROWS, "en", "distance", "map", PAGE_2);

    // 视图切换的两个链接都保留 sort、不带 page（list 丢 view 回列表，
    // map 保留 view）；[^&]* 保证不被 sort=distance&view=map&page=3 的
    // 翻页链接误 match。
    expect(html).toMatch(
      /href="\/worker\/jobs\?sort=distance"[^>]*>List<\/a>/,
    );
    expect(html).toMatch(
      /href="\/worker\/jobs\?sort=distance&amp;view=map"[^>]*>Map<\/a>/,
    );
    expect(html).not.toMatch(
      /href="\/worker\/jobs\?[^"]*page=[^"]*"[^>]*>(List|Map)<\/a>/,
    );
  });

  it("排序下拉的 GET 表单没有 page 字段：切排序回到第 1 页", () => {
    const html = renderPagedJobs(ROWS, "en", "distance", "map", PAGE_2);

    // GET 表单整体替换 URL 参数：表单里没有 page 字段，提交后自然回到
    // 第 1 页。渲染地图视图第 2 页：表单带着 hidden view 字段（保留视图），
    // 却不带 page 字段。先断言表单与 hidden view 存在（否定断言不空过，#1101）。
    const forms = formTags(html).filter((tag) => tag.includes('method="get"'));
    expect(forms).toHaveLength(1);
    expect(inputTagsByName(html, "view")).toHaveLength(1);
    expect(inputTagsByName(html, "page")).toEqual([]);
  });
});

describe("/worker/jobs 渲染：只看我有空的开关（#3116，Availability 7/10）", () => {
  // renderJobs 的 #3116 参数在最后两位（available / noSchedule），这里
  // 封一层只显露这两个，其余沿用默认（列表有单、资料填全、已核验）。
  // 英文文案里的 ' 会被 renderToStaticMarkup 转义成 &#x27;，按可访问名
  // 找链接时写转义后的形式（markup.ts 的约定）。开关是紧凑 chip：
  // markup.ts 按可见文字找（短文案），完整含义在 aria-label / title 上。
  const TOGGLE_EN = "I&#x27;m free";
  const TOGGLE_EN_FULL = "Only jobs I&#x27;m free for";
  const NO_SCHEDULE_EN =
    "You haven't set your availability, so only clashes with your current jobs are hidden.".replace(
      /'/g,
      "&#x27;",
    );
  function renderToggle(
    available: boolean,
    noSchedule: boolean,
    lang: Lang = "en",
  ): string {
    return renderJobs(
      ROWS,
      lang,
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      false,
      false,
      undefined,
      available,
      noSchedule,
    );
  }

  it("开关关：链接带 ?available=1（保留 sort/view 走组件各自的 href）、aria-pressed=false，恰好一个", () => {
    const html = renderToggle(false, false);

    const hrefs = linkHrefsByName(html, TOGGLE_EN);
    expect(hrefs).toEqual(["/worker/jobs?available=1"]);
    const tags = linkTagsByName(html, TOGGLE_EN);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain('aria-pressed="false"');
    expect(tags[0]).toContain(`aria-label="${TOGGLE_EN_FULL}"`);
    expect(tags[0]).toContain(`title="${TOGGLE_EN_FULL}"`);
  });

  it("开关开（sort=start、view=list）：href 回到不带参数的本页（再点即关）、aria-pressed=true", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      false,
      false,
      undefined,
      true,
      false,
    );

    expect(linkHrefsByName(html, TOGGLE_EN)).toEqual(["/worker/jobs"]);
    const tags = linkTagsByName(html, TOGGLE_EN);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain('aria-pressed="true"');
  });

  it("开关开（sort=distance、view=map）：关闭的 href 保留 sort 与 view、不带 available 也不带 page", () => {
    const html = renderJobs(
      ROWS,
      "en",
      false,
      "distance",
      null,
      undefined,
      "verified",
      "map",
      null,
      null,
      false,
      false,
      false,
      { page: 2, total: 60, pageSize: 30 },
      true,
      false,
    );

    expect(linkHrefsByName(html, TOGGLE_EN)).toEqual([
      "/worker/jobs?sort=distance&amp;view=map",
    ]);
  });

  it("zh-CN：可见短文案「我有空」，可访问名（aria-label）与 title 是「只看我有空的」", () => {
    const html = renderToggle(false, false, "zh-CN");

    expect(linkHrefsByName(html, "我有空")).toEqual([
      "/worker/jobs?available=1",
    ]);
    const tags = linkTagsByName(html, "我有空");
    expect(tags[0]).toContain('aria-label="只看我有空的"');
    expect(tags[0]).toContain('title="只看我有空的"');
  });

  it("noSchedule：info 提示恰好一条（role=status），句子里带指向 /worker/me/availability 的链接（文字复用「我的可工作时间」）", () => {
    const html = renderToggle(true, true);

    // info Alert 是 role="status"：本页资料填全（没有 hint），恰好一条。
    expect(html.split('role="status"').length - 1).toBe(1);
    expect(html).toContain(NO_SCHEDULE_EN);
    expect(linkHrefsByName(html, "My availability")).toEqual([
      "/worker/me/availability",
    ]);
  });

  it("开关关：没有 noSchedule 提示、没有指向设置页的链接（先断言卡片渲染了，否定断言不空过）", () => {
    const html = renderToggle(false, false);

    expect(html).toContain("Garden tidy-up");
    expect(html).not.toContain(NO_SCHEDULE_EN);
    expect(linkHrefsByName(html, "My availability")).toEqual([]);
  });

  it("空列表 + 开关开：空状态标题换成过滤口径的文案（不是页面上没有单的那句）", () => {
    const html = renderJobs(
      [],
      "en",
      false,
      "start",
      null,
      undefined,
      "verified",
      "list",
      null,
      null,
      false,
      false,
      false,
      undefined,
      true,
      false,
    );

    // 主内容（空状态）先渲染了再否定断言（#1101）。
    expect(html).toContain("No open jobs fit your availability right now.");
    expect(html).not.toContain("No open jobs right now");
  });
});

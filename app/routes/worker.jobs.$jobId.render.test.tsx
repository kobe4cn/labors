// Worker 工单详情的渲染测试（#235）：标题、描述、状态徽章、时间窗口、
// 到手金额都在；未被抓走时底部是唯一的 accent 按钮「抢单」（一个 form）；
// 非本单 Worker 直链打开已被抢走的工单（PERM-029，#3330）是精简卡，
// 只渲染标题与禁用的「已被抢走」（无 form）。写法照
// app/routes/requester.jobs.$jobId.render.test.tsx（createRoutesStub +
// 两层 hydrationData + renderToStaticMarkup 查串）。布局导航里没有
// form / button，可以用 <form 的有无判别 taken；zh 导航「抢单」与按钮
// 文案同字，zh 的 taken 断言不能用 not.toContain("抢单")。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import WorkerLayout from "./worker";
import WorkerJobDetailPage from "./worker.jobs.$jobId";
import type { RoundedDistanceKm } from "../core/distance-rounding";
import { alertTexts, headingTagsByName } from "../test/markup";
import type { GrabRejectedCode } from "../core/marketplace";
import type { WorkerIdentityStatus } from "../worker/identity-notice";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";

// 与 worker.jobs.$jobId.tsx loader 下发的结构一致（timeWindow 已格式化；
// 质保天数来自发布时的 Category 快照，#329；myAssignmentId 只在本单
// Worker 时非空，#578）。#2808 起 loader 按 kind 区分完整详情、只缺
// Equipment 的说明卡与已被抢走的精简卡三个分支。
const DETAIL = {
  kind: "detail" as const,
  title: "Garden tidy-up",
  description: { text: "Mow the lawn", lang: "en" },
  // #807 译文：undefined 键序列化后消失，按可选处理。
  translatedTitle: undefined as string | undefined,
  translatedDescription: undefined as string | undefined,
  priceCents: 12000,
  timeWindowText: "12 Jan 2027, 9:00 am – 11:00 am",
  status: "open" as BadgeStatus,
  taken: false,
  // #1415：取消 / 过期的单是「无法抢单」（unavailable），与 taken 互斥。
  unavailable: false,
  myAssignmentId: null as string | null,
  addressSuburb: "Mount Eden",
  addressCity: "Auckland",
  warrantyDays: 7 as number | null,
  // 到取货点的大约距离（#2426，loader 已取整）：查不到中心点是 null，
  // 页面整段不渲染；isDelivery 决定文案写不写「到取货点」（与列表
  // 卡片同一口径）。
  distanceKm: null as RoundedDistanceKm | null,
  isDelivery: false,
  // 送达区域与取货到送达距离（#2430）：非送货单三项都是 null；Job
  // 已不是 open / 送达 suburb 查不到中心点时也是 null（行不渲染）。
  dropoffSuburb: null as string | null,
  dropoffCity: null as string | null,
  pickupToDropoffKm: null as RoundedDistanceKm | null,
  // Requester 评分（#593）：loader 总会下发 { average, count }。
  requesterRating: { average: null as number | null, count: 0 },
  // Organization 名称（#748）：loader 总会下发，个人 Requester 的单是 null。
  organizationName: null as string | null,
  // 所需 Credential（#501）：loader 总会下发（不要求时空数组）。
  requiredCredentials: [] as Array<{ id: string; name: string }>,
  // 货物尺寸与重量（#689）：loader 总会下发，非送货类 Job 两个都是 null。
  cargoSize: null as string | null,
  cargoWeightKg: null as number | null,
  // Priority Window 的开放时刻（#744）：loader 总会下发，可抢是 null。
  opensAt: null as string | null,
  // 事先评估的唯一原因（#746）：loader 总会下发，无原因两个都是 null。
  grabBlocker: null as GrabRejectedCode | null,
  missing: null as string[] | null,
  // 签证到期日（#2757）：primary 是 visaExpiresBeforeJob 时非 null，其余
  // 原因和无原因都是 null。
  visaExpiresOn: null as string | null,
  // 暂停原因与恢复时刻（#2815 X9）：primary 是 suspended 时非 null——
  // cause 是 loader 算出的原因码，untilText 是服务端格式化好的恢复时刻
  //（页面不再自己换算时区）。
  suspension: null as {
    cause: "abandonment" | "noShow" | "mixed";
    untilText: string;
  } | null,
  // 当前核验状态（#3307）：primary 是 identityUnverified 时 loader 多查
  // 一次下发，详情提示复用 Jobs 横幅同一条文案；其余原因和无原因都是
  // null（不多查）。
  identityStatus: null as WorkerIdentityStatus | null,
  // 与本单时间重叠的进行中单（#3118）：loader 只下发标题与格式化好的
  // 时间窗口；无重叠 / 条件不成立是空数组（夹具默认值，已有的
  // 「role=alert 只有 1 个」类用例不受影响）。
  overlaps: [] as Array<{ title: string; timeWindow: string }>,
  // Requester 的 Bad-faith Flag（#439）：loader 总会下发，未标记是 false。
  requesterFlagged: false,
  // Job 发布照片（#2268）：loader 总会下发，不可见 / 没有照片是空数组。
  photoSrcs: [] as string[],
};

const DELIVERY = {
  ...DETAIL,
  cargoSize: "12 lengths of 4.8 m timber",
  cargoWeightKg: 180,
  // 送货单（#2430）：取货区域沿用地点（Mount Eden, Auckland），送达
  // 区域与取整后的取货到送达估算距离有值。
  isDelivery: true,
  dropoffSuburb: "Ponsonby",
  dropoffCity: "Auckland",
  pickupToDropoffKm: 6 as RoundedDistanceKm,
};

// 只缺 Equipment 的说明卡（#2808，UAT4 X4）：loader 数据只有 kind /
// lang / missingEquipment，不带 Job 的任何字段。
type EQUIPMENT_MISSING = {
  kind: "equipmentMissing";
  missingEquipment: string[];
};

// 直链打开不能抢、又与自己无关的工单（PERM-029，#3330；#3424 扩到已
// 取消 / 已过期）：loader 精简分支只有 kind / lang / title / status，
// 描述、价格、地址都不在其中。
type CLOSED = {
  kind: "taken" | "cancelled" | "expired";
  title: string;
  status: BadgeStatus;
};

function renderDetail(
  loaderData: typeof DETAIL | EQUIPMENT_MISSING | CLOSED,
  lang: Lang = "en",
  actionData?:
    | { taken: true }
    | { unavailable: true }
    | { busy: true }
    | { grabRejected: GrabRejectedCode }
    | { grabRejected: "credentialMissing"; missing: string[] },
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.jobs.$jobId",
          path: "jobs/:jobId",
          Component: WorkerJobDetailPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.jobs.$jobId": { lang, ...loaderData },
        },
        ...(actionData
          ? { actionData: { "routes/worker.jobs.$jobId": actionData } }
          : {}),
      }}
    />,
  );
}

/** 页面里禁用的按钮元素（连文案），供按元素断言：先 toHaveLength(1)
 *  确认按钮存在且唯一，再看它的文案。匹配的是 disabled 属性本身
 *（React 渲染成 disabled=""），不会被 class 里的 disabled: 变体误中。 */
function disabledButtons(html: string): string[] {
  return html.match(/<button\b[^>]*\sdisabled=""[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

/** 页面里的 <h2> 元素（连内容），供按元素断言标题：定位不到时断言会
 *  落空而不是空过（#1101）。 */
function h2s(html: string): string[] {
  return html.match(/<h2\b[^>]*>[\s\S]*?<\/h2>/g) ?? [];
}

/** 页面里指向 /worker/jobs 的链接（连文案），供按元素断言返回入口：
 *  导航等其他链接不进这个列表。 */
function backToListLinks(html: string): string[] {
  return (
    html.match(/<a\b[^>]*href="\/worker\/jobs"[^>]*>[\s\S]*?<\/a>/g) ?? []
  );
}

describe("/worker/jobs/:jobId 渲染（en）", () => {
  it("标题、描述、状态徽章、时间窗口、地点与到手金额都显示", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mow the lawn");
    // StatusBadge 的文字（common.status.open）。
    expect(html).toContain("Open");
    expect(html).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    expect(html).toContain("Time Window");
    expect(html).toContain("Mount Eden, Auckland");
    // 到手金额（Job 价格即 Worker 到手金额，ADR 0004）。
    expect(html).toContain("You receive");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
  });

  it("送货类 Job（#689）：显示 Size 与带 kg 单位的 Weight", () => {
    const html = renderDetail(DELIVERY);
    expect(html).toContain("Size");
    expect(html).toContain("12 lengths of 4.8 m timber");
    expect(html).toContain("Weight");
    expect(html).toContain("180 kg");
  });

  it("非送货类 Job（#689，两字段 null）：没有 Size、Weight 行，也没有 kg", () => {
    const html = renderDetail(DETAIL);
    expect(html).not.toContain("Size");
    expect(html).not.toContain("Weight");
    expect(html).not.toMatch(/\bkg\b/);
  });

  it("只有重量没有尺寸：只渲染 Weight 一行（两字段各自判断）", () => {
    const html = renderDetail({ ...DETAIL, cargoWeightKg: 25 });
    expect(html).toContain("25 kg");
    expect(html).not.toContain("Size");
  });

  it("质保期（Category 快照 N 天）显示在时间窗 / 地点卡片里；N = 0 显示 No warranty", () => {
    // 标签与数值分两个节点渲染（时间窗一行的写法），分别断言。
    const html = renderDetail(DETAIL);
    expect(html).toContain("Warranty");
    expect(html).toContain("7 days");

    const none = renderDetail({ ...DETAIL, warrantyDays: 0 });
    expect(none).toContain("No warranty");
    expect(none).not.toContain("7 days");
  });

  // #2426：到取货点的大约距离在地点行下方，与列表卡片同一口径；
  // 查不到中心点（null）整段不渲染。
  it("distanceKm 有值：地点行下方一行「~3 km」，恰好一次；null 整段不渲染（#2426）", () => {
    const html = renderDetail({ ...DETAIL, distanceKm: 3 });

    // 先断言存在且唯一，再看位置：地点行之后、质保行之前。
    expect(html.match(/~3 km/g)).toHaveLength(1);
    const locationAt = html.indexOf("Mount Eden, Auckland");
    const distanceAt = html.indexOf("~3 km");
    const warrantyAt = html.indexOf("Warranty");
    expect(locationAt).toBeGreaterThan(-1);
    expect(distanceAt).toBeGreaterThan(locationAt);
    expect(distanceAt).toBeLessThan(warrantyAt);

    // null（查不到中心点 / 没有常驻资料）：整段不渲染。
    const none = renderDetail(DETAIL);
    expect(none).toContain("Mount Eden, Auckland");
    expect(none).not.toContain('data-testid="job-distance"');
    expect(none).not.toContain("~3 km");
  });

  it("送货单（isDelivery）：距离写明 to pickup（#2426，与列表卡片同一口径）", () => {
    const html = renderDetail({ ...DETAIL, distanceKm: 3, isDelivery: true });

    expect(html.match(/~3 km to pickup/g)).toHaveLength(1);
    // 普通单不带「到取货点」。
    const plain = renderDetail({ ...DETAIL, distanceKm: 3 });
    expect(plain.match(/~3 km/g)).toHaveLength(1);
    expect(plain).not.toContain("to pickup");
  });

  it("zh-CN：普通单「约 3 km」，送货单「约 3 km 到取货点」（#2426）", () => {
    const plain = renderDetail({ ...DETAIL, distanceKm: 3 }, "zh-CN");
    expect(plain.match(/约 3 km/g)).toHaveLength(1);
    expect(plain).not.toContain("到取货点");

    const delivery = renderDetail(
      { ...DETAIL, distanceKm: 3, isDelivery: true },
      "zh-CN",
    );
    expect(delivery.match(/约 3 km 到取货点/g)).toHaveLength(1);
  });

  // #2430：送货单详情按元素显示取货、送达两个区域与取货到送达距离。
  // renderToStaticMarkup 拿不到 DOM，用正则取出整个 data-testid 元素，
  // 先 toHaveLength(1) 确认存在且唯一，再比对文案（写法同上面按钮的
  // disabledButtons）。
  it("送货单：地点行带取货标签，送达与取货到送达各一行（#2430）", () => {
    const html = renderDetail(DELIVERY);

    const testidElements = (testid: string): string[] =>
      html.match(
        new RegExp(`<span[^>]*data-testid="${testid}"[^>]*>[\\s\\S]*?</span>`, "g"),
      ) ?? [];

    // 取货区域（地点行）：「Pickup: <取货区域>」。
    const pickup = testidElements("job-pickup-area");
    expect(pickup).toHaveLength(1);
    expect(pickup[0]).toContain("Pickup: Mount Eden, Auckland");

    // 送达区域：独立一行「Drop-off: <送达 suburb>, <city>」。
    const dropoff = testidElements("job-dropoff-area");
    expect(dropoff).toHaveLength(1);
    expect(dropoff[0]).toContain("Drop-off: Ponsonby, Auckland");

    // 取货到送达距离：取整后的值（~6 km），文案用 formatPickupToDropoffKm。
    const toDropoff = testidElements("job-pickup-to-dropoff");
    expect(toDropoff).toHaveLength(1);
    expect(toDropoff[0]).toContain("Pickup to drop-off ~6 km");

    // 送达行在取货标签行之后。
    expect(html.indexOf("job-dropoff-area")).toBeGreaterThan(
      html.indexOf("job-pickup-area"),
    );
  });

  it("zh-CN：送货单显示「取货：…」「送达：…」「取货到送达约 6 km」（#2430）", () => {
    const html = renderDetail(DELIVERY, "zh-CN");

    const testidElements = (testid: string): string[] =>
      html.match(
        new RegExp(`<span[^>]*data-testid="${testid}"[^>]*>[\\s\\S]*?</span>`, "g"),
      ) ?? [];

    const pickup = testidElements("job-pickup-area");
    expect(pickup).toHaveLength(1);
    expect(pickup[0]).toContain("取货：Mount Eden, Auckland");

    const dropoff = testidElements("job-dropoff-area");
    expect(dropoff).toHaveLength(1);
    expect(dropoff[0]).toContain("送达：Ponsonby, Auckland");

    const toDropoff = testidElements("job-pickup-to-dropoff");
    expect(toDropoff).toHaveLength(1);
    expect(toDropoff[0]).toContain("取货到送达约 6 km");
  });

  it("非送货单：地点照旧，不渲染取货标签与送达两行（#2430）", () => {
    const html = renderDetail(DETAIL);

    // 先断言地点存在，再断言三个 testid 都没有。
    expect(html).toContain("Mount Eden, Auckland");
    expect(html).not.toContain('data-testid="job-pickup-area"');
    expect(html).not.toContain('data-testid="job-dropoff-area"');
    expect(html).not.toContain('data-testid="job-pickup-to-dropoff"');
  });

  it("送货单但送达区域缺失（Job 已不是 open / suburb 查不到中心点）：只有取货标签，没有送达与距离行（#2430）", () => {
    const html = renderDetail({
      ...DELIVERY,
      dropoffSuburb: null,
      dropoffCity: null,
      pickupToDropoffKm: null,
    });

    expect(html).toContain("Pickup: Mount Eden, Auckland");
    expect(html).not.toContain('data-testid="job-dropoff-area"');
    expect(html).not.toContain('data-testid="job-pickup-to-dropoff"');
  });

  it("所需 Credential（#501）：列表非空时显示标题并逐项列出名称；不要求的单整块不显示", () => {
    const html = renderDetail({
      ...DETAIL,
      requiredCredentials: [
        { id: "electrician", name: "Licensed Electrician" },
        { id: "police-vetting", name: "Police Vetting" },
      ],
    });

    expect(html).toContain("Required credentials");
    expect(html).toContain("Licensed Electrician");
    expect(html).toContain("Police Vetting");

    // 空列表（不要求，含没有该键的旧 Job）不渲染这一块。
    const none = renderDetail(DETAIL);
    expect(none).not.toContain("Required credentials");
  });

  // #748（#15 验收标准）：Organization 名义发布的单显示 Organization
  // 名称（评分行前），不显示发布的 Member；个人单不渲染名称行。
  it("Organization 单显示名称行（评分行前）；个人单不显示（#748）", () => {
    const html = renderDetail({
      ...DETAIL,
      organizationName: "Kiwi Plumbing Ltd",
    });

    // 名称原样显示（不加文案键），出现在评分行之前。
    const nameAt = html.indexOf("Kiwi Plumbing Ltd");
    const ratingAt = html.indexOf("Requester rating");
    expect(nameAt).toBeGreaterThan(-1);
    expect(nameAt).toBeLessThan(ratingAt);

    // 个人单（organizationName null）没有名称行。
    const personal = renderDetail(DETAIL);
    expect(personal).not.toContain("Kiwi Plumbing Ltd");
  });

  // 评分条数按单复数显示（#3495）：1 条「(1 rating)」，多条「(N ratings)」，
  // 不再出现 rating(s) 写法。
  it("Requester 评分条数按单复数显示（#3495）", () => {
    const plural = renderDetail({
      ...DETAIL,
      requesterRating: { average: 4.7, count: 3 },
    });

    // 3 条：先断言恰好出现一次，否定断言才不空过。
    expect(plural.match(/4\.7 \(3 ratings\)/g)).toHaveLength(1);

    const singular = renderDetail({
      ...DETAIL,
      requesterRating: { average: 4, count: 1 },
    });

    // 1 条：单数不带 (s)，也不会出现「1 ratings」这类单复数混用。
    expect(singular.match(/4\.0 \(1 rating\)/g)).toHaveLength(1);
    expect(singular).not.toContain("rating(s)");
    expect(singular).not.toContain("(1 ratings)");
  });

  // #439（GLOSSARY「Bad-faith Flag」）：Requester 标记中时，底部操作栏里
  // 抢单按钮上方一行中性提示（muted 小字）；整句不带次数、理由。
  describe("Requester 的 Bad-faith Flag 中性提示（#439）", () => {
    const NOTICE_EN =
      "This requester has a dispute record. Please confirm the requirements before grabbing.";
    const NOTICE_ZH = "该发单方有 Dispute 记录，请确认要求后再抢单";

    /** 提示所在的 <p> 元素（整句即元素全部内容）出现的次数。 */
    function noticeParagraphs(html: string, text: string): string[] {
      return [...html.matchAll(/<p[^>]*>([^<]*)<\/p>/g)]
        .filter((match) => match[1] === text)
        .map((match) => match[0]);
    }

    it.each([
      ["en", NOTICE_EN, "Grab this job"],
      ["zh-CN", NOTICE_ZH, "抢单"],
    ] as const)(
      "%s：requesterFlagged true 时抢单按钮上方恰好一条完整提示，muted 样式",
      (lang, notice, grabLabel) => {
        const html = renderDetail({ ...DETAIL, requesterFlagged: true }, lang);

        const paragraphs = noticeParagraphs(html, notice);
        expect(paragraphs).toHaveLength(1);
        expect(html.split(notice)).toHaveLength(2);
        expect(paragraphs[0]).toContain("text-muted-foreground");
        expect(paragraphs[0]).not.toContain("danger");
        // 在底部操作栏里、抢单按钮（form）之前
        const barAt = html.indexOf("sticky bottom-0");
        const noticeAt = html.indexOf(notice);
        const formAt = html.indexOf("<form");
        expect(barAt).toBeGreaterThan(-1);
        expect(noticeAt).toBeGreaterThan(barAt);
        expect(formAt).toBeGreaterThan(noticeAt);
        expect(html).toContain(`>${grabLabel}</button>`);
      },
    );

    it("requesterFlagged false：抢单按钮照常在，没有提示", () => {
      const html = renderDetail(DETAIL);

      expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
      expect(html).toContain("Grab this job");
      expect(html).not.toContain(NOTICE_EN);
      expect(html).not.toContain("dispute record");
    });

    it("页面打开后才被抢走（action 409 taken）：提示收起，按钮变「已被抢走」", () => {
      const html = renderDetail({ ...DETAIL, requesterFlagged: true }, "en", {
        taken: true,
      });

      expect(html).toContain("Already grabbed");
      expect(html).not.toContain(NOTICE_EN);
    });

    it("页面打开后才被取消（action 409 unavailable）：提示收起", () => {
      const html = renderDetail({ ...DETAIL, requesterFlagged: true }, "en", {
        unavailable: true,
      });

      expect(html).not.toContain("Grab this job");
      expect(html).not.toContain(NOTICE_EN);
    });
  });

  it("未被抓走：底部是唯一的抢单按钮（一个 form，POST 提交）", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Grab this job");
    // 抢单走 form POST；布局导航没有 form，全页恰好一个。
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html.match(/<form[^>]*method="post"/)).toBeTruthy();
  });

  it("主操作在底部固定操作栏（MASTER.md 第 5 节）：页面撑满内容区，操作栏贴底", () => {
    const html = renderDetail(DETAIL);

    // 短内容时也要贴底：根容器 min-h-full 撑满外壳滚动容器，mt-auto 把
    // sticky bottom-0 的操作栏推到内容区底部（写法同 requester 渲染测试
    // 断言 hidden md:block 一类布局契约）。
    expect(html).toContain("min-h-full");
    expect(html).toContain("sticky bottom-0");
  });

  // PERM-029（#3330；#3424 改成 closed 视图）：非本单 Worker 直链打开
  // 已被抢走的工单，页面只剩标题、状态徽标、一句说明与返回入口——
  // 描述、金额、地址都不在精简 loader 数据里，页面上也没有（loader
  // 测试用 toEqual 断言不下发，这里断言不渲染）。禁用的「已被抢走」
  // 按钮去掉（prep 的 decided 评论：与说明重复）。
  it("直链打开已被抢走的工单（closed 视图）：<h2> 标题、Grabbed 徽标、一句说明与 Back to jobs 链接；没有描述、金额、地址与 form", () => {
    const html = renderDetail({
      kind: "taken",
      title: "Garden tidy-up",
      status: "grabbed",
    });

    // 标题按元素断言：恰好一个 <h2>，内容是标题。
    expect(h2s(html)).toHaveLength(1);
    expect(h2s(html)[0]).toContain("Garden tidy-up");
    // 状态徽标（common.status.grabbed）渲染在 <span> 里。
    expect(html).toContain(">Grabbed</span>");
    // 一句说明（worker.jobDetail.closed.taken）按元素断言。
    expect(html).toContain(
      "<p>This job has been grabbed by someone else</p>",
    );
    // 返回入口是指向 /worker/jobs 的链接，文案 Back to jobs。
    expect(
      backToListLinks(html).filter((a) => a.endsWith(">Back to jobs</a>")),
    ).toHaveLength(1);
    // 没有禁用的「已被抢走」按钮。
    expect(disabledButtons(html)).toHaveLength(0);
    expect(html).not.toContain("Already grabbed");
    // 详情内容不渲染：描述原文、到手金额与地点都不出现。
    expect(html).not.toContain("Mow the lawn");
    expect(html).not.toContain("You receive");
    expect(html).not.toContain("NZ$120.00");
    expect(html).not.toContain("Mount Eden, Auckland");
    // 也没有可提交的 Grab 表单。
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Grab this job");
  });

  // #3424：closed 视图同样覆盖已取消 / 已过期（en）。按 kind 取说明，
  // 徽标取 common.status.<status>。
  it.each(["cancelled", "expired"] as const)(
    "直链打开%s的工单（closed 视图，en）：<h2> 标题、对应徽标与说明、Back to jobs 链接；没有金额与 form",
    (kind) => {
      const html = renderDetail({
        kind,
        title: "Garden tidy-up",
        status: kind,
      });

      expect(h2s(html)).toHaveLength(1);
      expect(h2s(html)[0]).toContain("Garden tidy-up");
      expect(html).toContain(
        kind === "cancelled"
          ? ">Cancelled</span>"
          : ">Expired</span>",
      );
      expect(html).toContain(
        kind === "cancelled"
          ? "<p>This job was cancelled and can no longer be grabbed</p>"
          : "<p>This job has expired and can no longer be grabbed</p>",
      );
      expect(
        backToListLinks(html).filter((a) => a.endsWith(">Back to jobs</a>")),
      ).toHaveLength(1);
      expect(disabledButtons(html)).toHaveLength(0);
      expect(html).not.toContain("NZ$120.00");
      expect(html).not.toContain("<form");
    },
  );

  // #578：本单 Worker 打开自己抢到的 Job 详情，看到的是去 Assignment
  // 详情的入口，不是「已被抢走」。
  it("本单 Worker（myAssignmentId 且 taken）：显示去 Assignment 详情的链接，没有 Already grabbed，无 form", () => {
    const html = renderDetail({
      ...DETAIL,
      taken: true,
      status: "grabbed",
      myAssignmentId: "a-1",
    });

    expect(html).toContain('href="/worker/assignments/a-1"');
    expect(html).toContain("View my assignment");
    expect(html).not.toContain("Already grabbed");
    expect(html).not.toContain("Grab this job");
    // 入口是链接（<a>），全页无 form、无禁用按钮。
    expect(html).not.toContain("<form");
    expect(html).toContain("<a ");
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
});

describe("/worker/jobs/:jobId 渲染：内容翻译（#807，en）", () => {
  /** 中文原文的 hydration（阅读者 en，原文 zh-CN）。 */
  const CHINESE = {
    ...DETAIL,
    title: "花园整理",
    description: { text: "修剪草坪并运走", lang: "zh-CN" },
  };

  /** 描述 section（唯一含「Description」<h3> 的 section）的 HTML 段：
   *  描述不是 Card（cardContents 切不到），标记与「Show original」按
   *  字段断言（#3373）时限定在这段里，不被标题下方的展开区、照片区
   *  干扰；先证明存在且唯一再做否定断言（#1101）。 */
  function descriptionSection(html: string): string {
    const sections = [
      ...html.matchAll(/<section>[\s\S]*?<\/section>/g),
    ]
      .map((m) => m[0])
      .filter((s) => s.includes(">Description</h3>"));
    expect(sections).toHaveLength(1);
    return sections[0]!;
  }

  /** 含标题译文的 <h2> 内容（页面还有别的 <h2>，按译文文本挑）。 */
  function titleH2Of(html: string): string {
    const h2s = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map(
      (m) => m[1],
    );
    const h2 = h2s.find((s) => s.includes("Garden tidy-up"));
    expect(h2).toBeDefined();
    return h2!;
  }

  it("两者都有译文：标题与描述各自带标记，原标题与原描述分别在各自的「查看原文」里", () => {
    const html = renderDetail({
      ...CHINESE,
      translatedTitle: "Garden tidy-up",
      translatedDescription: "Mow the lawn and take it away",
    });

    // 标题位只放译文纯文本（h2 里放不了块级元素），机翻标记在 h2 里；
    // 原标题由标题下方自己的「Show original」展开。
    const h2 = titleH2Of(html);
    expect(h2).toContain("Garden tidy-up");
    expect(h2).toContain("Machine translated");
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );

    // 描述字段独立判断：描述区有自己的标记和「查看原文」，原文在展开区。
    const section = descriptionSection(html);
    expect(section).toContain("Mow the lawn and take it away");
    expect(section).toContain("修剪草坪并运走");
    expect(section.match(/>Machine translated</g) ?? []).toHaveLength(1);
    expect(section).toContain("Show original");
    expect(section.indexOf("Show original")).toBeLessThan(
      section.indexOf("修剪草坪并运走"),
    );
  });

  it("没有译文：标题与描述显示原文，无标记、无「查看原文」", () => {
    const html = renderDetail(CHINESE);

    expect(html).toContain("花园整理");
    expect(html).toContain("修剪草坪并运走");
    expect(html).not.toContain("Machine translated");
    expect(html).not.toContain("Show original");
  });

  // #3373：标记按字段判断——描述没有译文时只显示原文，不再挂着标题的
  // 标记和「Show original」被误读成描述是机翻；标题补上自己的标记和
  // 原标题展开区（此前只有描述区的 details 收着原标题，h2 没有标记）。
  it("只有标题有译文：h2 带标记、标题下方展开原标题，描述区只有原文、无标记无「Show original」", () => {
    const html = renderDetail({ ...CHINESE, translatedTitle: "Garden tidy-up" });

    const h2 = titleH2Of(html);
    expect(h2).toContain("Garden tidy-up");
    expect(h2).toContain("Machine translated");
    // 原标题没有丢：标题的「Show original」仍在，展开区在标题下方。
    expect(html).toContain("Show original");
    expect(html).toContain("花园整理");
    expect(html.indexOf("Show original")).toBeLessThan(
      html.indexOf("花园整理"),
    );

    // 描述没有译文：描述区显示原文，不带标题的标记，也没有「Show
    // original」和展开区（限定在描述区里断言，标题的展开区不算）。
    const section = descriptionSection(html);
    expect(section).toContain("修剪草坪并运走");
    expect(section).not.toContain("Machine translated");
    expect(section).not.toContain("Show original");
    expect(section).not.toContain("<details");
  });
});

describe("/worker/jobs/:jobId 渲染：抢单输给别人（action 409）", () => {
  it("loader 仍是 open、action 返回 taken：按钮立即变禁用的「已被抢走」，无 form", () => {
    // 页面打开时还能抢，别人先抢走后再点：action 409 { taken: true }。
    // loader 重读完成前也不能再显示可点的抢单按钮（PR #292 评审阻断项）。
    const html = renderDetail(DETAIL, "en", { taken: true });

    expect(html).toContain("Already grabbed");
    expect(html).not.toContain("Grab this job");
    expect(html).not.toContain("<form");
    expect(html).toContain("disabled");
  });
});

// #3751：数据库繁忙（高并发抢同一单时锁等待 / 池取连接超时的 503）
// 不是「已被抢走」：提示稍后再试，Grab 按钮保持可点（form 还在、没有
// disabled）。en 与 zh-CN 都有文案，按元素断言 alert 存在且唯一。
describe("/worker/jobs/:jobId 渲染：数据库繁忙的重试提示（action 503 busy，#3751）", () => {
  const CASES: {
    lang: Lang;
    message: string;
    grabLabel: string;
    takenLabel: string;
    unavailableLabel: string;
  }[] = [
    {
      lang: "en",
      message: "Too many people are grabbing right now. Please try again.",
      grabLabel: "Grab this job",
      takenLabel: "Already grabbed",
      unavailableLabel: "No longer available",
    },
    {
      lang: "zh-CN",
      message: "抢单人数过多，系统繁忙，请稍后重试",
      grabLabel: "抢单",
      takenLabel: "已被抢走",
      unavailableLabel: "已无法抢单",
    },
  ];

  it.each(CASES)(
    "$lang：action 503 busy 显示重试提示（alert 存在且唯一），Grab 按钮仍可点、不是「已被抢走」",
    ({ lang, message, grabLabel, takenLabel, unavailableLabel }) => {
      const html = renderDetail(DETAIL, lang, { busy: true });

      // 提示按元素断言：role="alert" 恰好一个，正文是 busy 文案。
      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual({ title: "", body: message });
      // 按钮仍可点：抢单 form 还在、没有禁用按钮，也没有 taken /
      // unavailable 的禁用文案。
      expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
      expect(disabledButtons(html)).toHaveLength(0);
      expect(html).toContain(`>${grabLabel}</button>`);
      expect(html).not.toContain(takenLabel);
      expect(html).not.toContain(unavailableLabel);
      // busy 提示在抢单按钮（form）之前。
      const alertAt = html.indexOf(message);
      const formAt = html.indexOf("<form");
      expect(alertAt).toBeGreaterThan(-1);
      expect(formAt).toBeGreaterThan(alertAt);
    },
  );
});

// #3424：取消 / 过期（无人抢）的单，直链打开走 closed 视图——标题、
// 徽标、一句说明与返回入口，不再有禁用的「No longer available」按钮
//（#1415 的旧口径只适用于「本单 Worker 打开已取消的单」的 action bar，
// 那由 detail 分支的下拉 taken/unavailable 渲染，见下面的 action 409
// 用例）。文案按元素断言。
describe("/worker/jobs/:jobId 渲染：取消 / 过期的 closed 视图（#3424）", () => {
  it.each(["cancelled", "expired"] as const)(
    "直链打开%s的工单（zh-CN，closed 视图）：<h2> 标题、对应徽标与说明、「返回抢单」链接；无 form、无禁用按钮",
    (kind) => {
      const html = renderDetail(
        { kind, title: "花园整理", status: kind },
        "zh-CN",
      );

      expect(h2s(html)).toHaveLength(1);
      expect(h2s(html)[0]).toContain("花园整理");
      expect(html).toContain(kind === "cancelled" ? ">已取消</span>" : ">已过期</span>");
      expect(html).toContain(
        kind === "cancelled"
          ? "<p>这个工单已取消，不能再抢</p>"
          : "<p>这个工单已过期，不能再抢</p>",
      );
      expect(
        backToListLinks(html).filter((a) => a.endsWith(">返回抢单</a>")),
      ).toHaveLength(1);
      expect(disabledButtons(html)).toHaveLength(0);
      expect(html).not.toContain("<form");
    },
  );

  // 本人有过 Assignment 的历史单（如 Time Window 开始后本人放弃、Job 转
  // expired）：loader 仍走 detail 且 unavailable 为 true（验收标准 3：
  // 本人历史单行为不变）。不带 actionData，只靠 loader 数据。
  it.each(["cancelled", "expired"] as const)(
    "本人有过 Assignment 的历史单（loader 的 unavailable，%s，en）：恰好一个禁用的「No longer available」，不是 Already grabbed，无 form",
    (status) => {
      const html = renderDetail(
        { ...DETAIL, taken: false, unavailable: true, myAssignmentId: null, status },
        "en",
      );

      const buttons = disabledButtons(html);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toContain("No longer available");
      expect(buttons[0]).not.toContain("Already grabbed");
      expect(html).not.toContain("<form");
    },
  );

  it.each(["cancelled", "expired"] as const)(
    "本人有过 Assignment 的历史单（loader 的 unavailable，%s，zh-CN）：恰好一个禁用的「已无法抢单」，不含「已被抢走」，无 form",
    (status) => {
      const html = renderDetail(
        { ...DETAIL, taken: false, unavailable: true, myAssignmentId: null, status },
        "zh-CN",
      );

      const buttons = disabledButtons(html);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toContain("已无法抢单");
      expect(buttons[0]).not.toContain("已被抢走");
      expect(html).not.toContain("<form");
    },
  );

  it("页面打开时还能抢，之后单被取消 / 过期再点（action 409 unavailable，en）：按钮立即变禁用的「No longer available」，不是 Already grabbed，无 form", () => {
    // loader 重读完成前也不能再显示可点的抢单按钮（同 taken，PR #292）。
    const html = renderDetail(DETAIL, "en", { unavailable: true });

    const buttons = disabledButtons(html);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain("No longer available");
    expect(buttons[0]).not.toContain("Already grabbed");
    expect(html).not.toContain("<form");
  });

  it("页面打开时还能抢，之后单被取消 / 过期再点（action 409 unavailable，zh-CN）：按钮立即变禁用的「已无法抢单」，不含「已被抢走」", () => {
    const html = renderDetail(DETAIL, "zh-CN", { unavailable: true });

    const buttons = disabledButtons(html);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain("已无法抢单");
    expect(buttons[0]).not.toContain("已被抢走");
    expect(html).not.toContain("<form");
  });
});

describe("/worker/jobs/:jobId 渲染：Grab 被平台限制拦下（action 409 grabRejected，#483）", () => {
  it("timeWindowOverlap（en）：按钮上方出现 role=alert 的时间窗口文案，按钮仍可点（不是 Already grabbed）", () => {
    // Job 仍 open：提示原因，但抢单入口不撤。
    const html = renderDetail(DETAIL, "en", {
      grabRejected: "timeWindowOverlap",
    });

    expect(html).toContain(
      "You already have a job that overlaps this time window.",
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Grab this job");
    expect(html).not.toContain("Already grabbed");
    // 抢单入口还在（一个 form POST，与未拦截时相同），按钮不禁用。
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("concurrencyLimit（zh-CN）：显示并发上限文案，按钮仍可点（zh 导航与按钮同字「抢单」，不用 not.toContain 判别按钮）", () => {
    const html = renderDetail(DETAIL, "zh-CN", {
      grabRejected: "concurrencyLimit",
    });

    expect(html).toContain(
      "你进行中的工单数已达到当前等级的同时接单上限。",
    );
    expect(html).toContain('role="alert"');
    // 入口判别用结构：一个 form POST、按钮不禁用、没有「已被抢走」。
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });

  // #1049：Priority Window 内 Tier 不够被拒（waiting 的 Worker 仍看得
  // 到详情，按钮不撤）。文案在 workerOpenPhase namespace。
  it("openPhase（en）：显示 Priority Window 文案，按钮仍可点（不是 Already grabbed）", () => {
    const html = renderDetail(DETAIL, "en", { grabRejected: "openPhase" });

    expect(html).toContain(
      "This job is open to higher-tier workers first. Try again shortly.",
    );
    expect(html).toContain('role="alert"');
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("Already grabbed");
  });

  it("openPhase（zh-CN）：显示只对更高 Tier 工人开放的文案，按钮仍可点", () => {
    const html = renderDetail(DETAIL, "zh-CN", { grabRejected: "openPhase" });

    expect(html).toContain(
      "这张工单目前只对更高 Tier 的工人开放，请稍后再试。",
    );
    expect(html).toContain('role="alert"');
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });

  it("credentialMissing（zh-CN）：alert 列出缺少项的名称并带去申请的链接，按钮仍可点（#501）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        requiredCredentials: [
          { id: "electrician", name: "持牌电工" },
          { id: "gasfitter", name: "持牌燃气工" },
        ],
      },
      "zh-CN",
      { grabRejected: "credentialMissing", missing: ["gasfitter"] },
    );

    // 引导语（冒号走 common.punct）；alert 里只列缺的那一项——详情区的
    // 所需列表也列了持牌电工，断言要切出 alert 区块再比对。
    expect(html).toContain("你没有这张单要求的 Credential：");
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<form"),
    );
    expect(alert).toContain("<li>持牌燃气工</li>");
    expect(alert).not.toContain("持牌电工");
    // 去申请的链接指向 /worker/credentials（#620 的页面）。
    expect(html).toContain('href="/worker/credentials"');
    expect(html).toContain("去申请 Credential");
    expect(html).toContain('role="alert"');
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });

  // #855：价格变了再提交旧价格 → 409 priceChanged，shouldRevalidate
  // 重跑 loader，页面显示「价格已变更」提示与新价格（SSR 渲染不跑
  // loader，「新价格」通过把 DETAIL 的 priceCents 设成 15000 体现）。
  it("priceChanged（en）：alert 提示价格已变更，价格显示为新价格，按钮仍可点（#855）", () => {
    const html = renderDetail({ ...DETAIL, priceCents: 15000 }, "en", {
      grabRejected: "priceChanged",
    });

    expect(html).toContain(
      "The price has changed. Please review the new price before grabbing.",
    );
    expect(html).toContain('role="alert"');
    // 到手金额已是重读后的新价格，不再是打开页面时的 $120.00。
    expect(html).toContain("NZ$150.00");
    expect(html).not.toContain("NZ$120.00");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("priceChanged（zh-CN）：显示「价格已变更，请确认新价格后再抢。」，价格显示新价格（#855）", () => {
    const html = renderDetail({ ...DETAIL, priceCents: 15000 }, "zh-CN", {
      grabRejected: "priceChanged",
    });

    expect(html).toContain("价格已变更，请确认新价格后再抢。");
    expect(html).toContain('role="alert"');
    expect(html).toContain("NZ$150.00");
    expect(html).not.toContain("NZ$120.00");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });

  // #855：抢单表单带上页面展示的价格（hidden input），action 据此比价。
  it("抢单 form 里有 name=expectedPrice 的 hidden input，值等于页面展示价格（#855）", () => {
    const html = renderDetail(DETAIL);

    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).toContain(
      '<input type="hidden" name="expectedPrice" value="12000"/>',
    );
  });

  // #898 / #2815 X9：Reliability 暂停的拒绝按原因写明恢复时刻（en 用
  // abandonment 文案）；reliabilityLow 仍是单条低分文案（不带分数）。
  // 暂停恢复时刻由 loader 格式化好下发（SuspensionNotice.untilText），
  // 页面用 fillTemplate 填 {until}。
  it("suspended（en）：显示按原因的暂停文案并写明恢复时刻，按钮仍可点（不是 Already grabbed）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        suspension: {
          cause: "abandonment" as const,
          untilText: "17 Jan 2027, 9:00 pm",
        },
      },
      "en",
      { grabRejected: "suspended" },
    );

    // renderToStaticMarkup 把撇号转义成 &#x27;，断言按转义后的原文比。
    expect(html).toContain(
      "You&#x27;ve abandoned jobs too many times recently, so you can&#x27;t grab new jobs until 17 Jan 2027, 9:00 pm.",
    );
    // 占位符已被替换，不残留 {until}。
    expect(html).not.toContain("{until}");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Grab this job");
    expect(html).not.toContain("Already grabbed");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("suspended noShow（zh-CN）：提示按元素断言写明 No-show 原因与恢复时刻，按钮仍可点", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        suspension: {
          cause: "noShow" as const,
          untilText: "2027年1月18日 10:00 am",
        },
      },
      "zh-CN",
      { grabRejected: "suspended" },
    );

    // 恰一条 alert（先确认存在且唯一），再切出 alert 区块比对文案与
    // 恢复时刻（写法同下面 banned 的用例）。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain("你近期多次被判定 No-show，到 2027年1月18日 10:00 am 恢复接单。");
    expect(alert).not.toContain("{until}");
    // 放弃原因的文案不在：只显示命中的那一条原因。
    expect(alert).not.toContain("放弃工单");
    expect(html).toContain("抢单");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("suspended mixed（en）：提示写明两种都有与恢复时刻，按钮仍可点", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        suspension: {
          cause: "mixed" as const,
          untilText: "17 Jan 2027, 9:00 pm",
        },
      },
      "en",
      { grabRejected: "suspended" },
    );

    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain(
      "You&#x27;ve abandoned jobs and been marked a No-show too many times recently, so you can&#x27;t grab new jobs until 17 Jan 2027, 9:00 pm.",
    );
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  // 竞态兜底（#2815 X9）：action 409 回 suspended 后 loader 重读、暂停
  // 恰好到期——loader 不再报告暂停（suspension 是 null），此时不显示
  // 任何暂停文案，也不回退旧的通用文案。
  it("suspended 409 但 loader 已不报告暂停：不渲染暂停提示、无旧通用文案，按钮仍可点", () => {
    const html = renderDetail(DETAIL, "en", { grabRejected: "suspended" });

    expect(html.match(/role="alert"/g) ?? []).toHaveLength(0);
    expect(html).not.toContain("abandoned jobs too many times");
    expect(html).not.toContain("No-show too many times");
    expect(html).toContain("Grab this job");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
  });

  it("reliabilityLow（zh-CN）：显示低分文案，按钮仍可点（zh 导航与按钮同字「抢单」，不用 not.toContain 判别按钮）", () => {
    const html = renderDetail(DETAIL, "zh-CN", {
      grabRejected: "reliabilityLow",
    });

    expect(html).toContain("你的 Reliability 分数过低，暂时不能抢单。");
    expect(html).toContain('role="alert"');
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });

  // #1960：被 Ban 的 Worker 点抢单，action 409 grabRejected(banned)。
  // 文案只写通用的「已被平台暂停接单」，不带理由与到期日（t 不支持
  // 插值）；#3307 起 en 也统一用横幅的 paused 口径，不再写 banned。
  // 提示按元素断言——先确认 alert 恰一条，再切出 alert 区块比对文案
  //（写法同下面 grabBlocker 的 credentialMissing 用例）。
  it("banned（en）：409 提示 Ban 文案，按钮仍可点（不是 Already grabbed）", () => {
    const html = renderDetail(DETAIL, "en", { grabRejected: "banned" });

    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain(
      "You&#x27;ve been paused from grabbing new jobs.",
    );
    // 与横幅同口径（#3307）：不再出现 banned 说法。
    expect(alert).not.toContain("banned");
    // 只显示一个原因：Reliability 暂停与缺 Credential 的文案都不在。
    expect(alert).not.toContain("abandoned jobs too many times");
    expect(alert).not.toContain("You don&#x27;t have the credentials");
    // 409 分支保留提交入口：按钮可点、有一个 post form。
    expect(html).toContain("Grab this job");
    expect(html).not.toContain("Already grabbed");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("banned（zh-CN）：409 提示 Ban 文案，按钮仍可点", () => {
    const html = renderDetail(DETAIL, "zh-CN", { grabRejected: "banned" });

    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain("你的账号已被平台暂停接单。");
    // 只显示一个原因：Reliability 低分的文案不在。
    expect(alert).not.toContain("Reliability 分数过低");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("已被抢走");
  });
});

// #746：loader 事先评估的唯一原因（grabBlocker）→ 抢单按钮禁用 +
// 一条原因提示（无 form，提交入口撤掉）。多个原因时 loader 只下发
// 优先级最高的一个（命令层 / marketplace 已测），这里断言页面只渲染
// 那一条、不出现其余原因的文案。openPhase 除外——落回 #744 的
// 「X 分钟后开放」禁用态，不用拒绝文案表达。
describe("/worker/jobs/:jobId 渲染：不能 Grab 的原因事先评估（#746）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("suspended（en）：按钮禁用、恰好一条暂停提示、无 form；不出现缺 Credential 的文案（只显示一个）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "suspended",
        suspension: {
          cause: "abandonment" as const,
          untilText: "17 Jan 2027, 9:00 pm",
        },
      },
      "en",
    );

    // 提示先断言存在且唯一，再比对内容（renderToStaticMarkup 把撇号
    // 转义成 &#x27;，写法同上面 #898 的用例）。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toContain(
      "You&#x27;ve abandoned jobs too many times recently, so you can&#x27;t grab new jobs until 17 Jan 2027, 9:00 pm.",
    );
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    // 只显示一个原因：suspended 在，credentialMissing 的引导语不在。
    expect(html).not.toContain("You don&#x27;t have the credentials");
    expect(html).not.toContain("Already grabbed");
  });

  // #1971：Ban 进了优先级表首位后的事先评估——Ban 与缺 Credential 同时
  // 成立时只显示 Ban 的原因。先断言 Ban 提示元素唯一，再做否定断言
  //（定位不到时否定断言会空过）。
  it("banned（en）：按钮禁用、恰好一条 Ban 提示、无 form；不出现缺 Credential 的文案（只显示一个）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "banned",
        requiredCredentials: [
          { id: "electrician", name: "Licensed Electrician" },
        ],
      },
      "en",
    );

    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain(
      "You&#x27;ve been paused from grabbing new jobs.",
    );
    // 与横幅同口径（#3307）：不再出现 banned 说法。
    expect(alert).not.toContain("banned");
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    // 只显示一个原因：缺 Credential 的引导语与去申请链接都不在。
    expect(html).not.toContain("You don&#x27;t have the credentials");
    expect(html).not.toContain("Apply for credentials");
    expect(html).not.toContain("Already grabbed");
  });

  it("banned（zh-CN）：按钮禁用、恰好一条 Ban 提示、无 form；不出现缺 Credential 的文案", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "banned",
        requiredCredentials: [{ id: "electrician", name: "持牌电工" }],
      },
      "zh-CN",
    );

    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain("你的账号已被平台暂停接单。");
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("你没有这张单要求的 Credential");
    expect(html).not.toContain("去申请 Credential");
    expect(html).not.toContain("已被抢走");
  });

  it("credentialMissing（zh-CN）：alert 列缺少项名称 + 去申请链接，按钮禁用、无 form（#501 的事先评估版）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "credentialMissing",
        missing: ["gasfitter"],
        requiredCredentials: [
          { id: "electrician", name: "持牌电工" },
          { id: "gasfitter", name: "持牌燃气工" },
        ],
      },
      "zh-CN",
    );

    expect(html).toContain("你没有这张单要求的 Credential：");
    // 提示恰一条；缺的名称切出 alert 区块比对（详情区的所需列表也列
    // 持牌电工，整页搜会误中）。alert 区块里没有 <button（去申请是
    // 链接），截到禁用的抢单按钮为止。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain("<li>持牌燃气工</li>");
    expect(alert).not.toContain("持牌电工");
    expect(html).toContain('href="/worker/credentials"');
    expect(html).toContain("去申请 Credential");
    // 与 action 409 的版本不同：按钮禁用、没有可提交的 form。
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
  });

  it("openPhase（waiting）：落回「X 分钟后开放」的禁用态，不出现 Priority Window 的拒绝文案", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "openPhase",
        opensAt: "2027-01-10T09:00:00.000Z",
      },
      "en",
    );

    expect(html.match(/Opens in 10 min/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("open to higher-tier workers");
  });

  // UAT4 X5：绕过禁用按钮直接 POST，服务端 409 openPhase 拒绝后重读
  // loader 仍落回 waiting 的禁用态——倒计时上方显示同一条拒绝提示，
  // 按钮保持禁用、无 form（不因显示提示把按钮放开）。
  it("openPhase（waiting）+ action 409 openPhase（UAT4 X5）：倒计时上方恰一条拒绝提示，按钮仍禁用、无 form", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "openPhase",
        opensAt: "2027-01-10T09:00:00.000Z",
      },
      "en",
      { grabRejected: "openPhase" },
    );

    // alert 恰一条（倒计时不是 alert），文字是 Priority Window 的拒绝
    // 文案；倒计时仍在。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const alert = html.slice(
      html.indexOf('role="alert"'),
      html.indexOf("<button"),
    );
    expect(alert).toContain(
      "This job is open to higher-tier workers first. Try again shortly.",
    );
    expect(html.match(/Opens in 10 min/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
  });

  // UAT4 X5：事先评估与 action 409 的原因不同——两条提示都显示；
  // 原因相同（只有 409、没有新的原因）时不重复，仍只一条。
  it("preEvaluated 与 action 409 原因不同（UAT4 X5）：suspended 与 openPhase 两条提示都显示，按钮仍禁用、无 form", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "suspended",
        suspension: {
          cause: "abandonment" as const,
          untilText: "17 Jan 2027, 9:00 pm",
        },
      },
      "en",
      { grabRejected: "openPhase" },
    );

    expect(html.match(/role="alert"/g)).toHaveLength(2);
    expect(html).toContain(
      "This job is open to higher-tier workers first. Try again shortly.",
    );
    expect(html).toContain(
      "You&#x27;ve abandoned jobs too many times recently, so you can&#x27;t grab new jobs until 17 Jan 2027, 9:00 pm.",
    );
    // 原因不同（#3061）只加原因 Alert，不加「抢单未成功」纯文本行
    //（该行在同因用例里已断言存在且唯一）。
    expect(html).not.toContain("Grab not accepted. See the reason below.");
    expect(html).not.toContain("抢单未成功，原因见下方提示。");
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
  });

  // #3061（#3031 部分 1）：绕过禁用按钮提交被拒、原因与事先评估相同——
  // 原受限提示上方加一行「抢单未成功」纯文本（不是 alert，原提示的
  // alert 计数保持 1），原因仍由那条提示说明、不重复；中英文都有这行。
  // #3307：文案不以冒号结尾（冒号后没有内容的空提示行是 #3154 的
  // 遗留问题），改为完整的句子。
  const SAME_REASON_CASES: {
    lang: Lang;
    submitted: string;
    reason: string;
  }[] = [
    {
      lang: "en",
      submitted: "Grab not accepted. See the reason below.",
      reason:
        "You&#x27;ve abandoned jobs too many times recently, so you can&#x27;t grab new jobs until 17 Jan 2027, 9:00 pm.",
    },
    {
      lang: "zh-CN",
      submitted: "抢单未成功，原因见下方提示。",
      reason: "你近期多次放弃工单，到 17 Jan 2027, 9:00 pm 恢复接单。",
    },
  ];
  it.each(SAME_REASON_CASES)(
    "$lang：action 409 与事先评估同因（UAT4 X5）：一行拒绝提示 + 恰一条原提示，不重复",
    ({ lang, submitted, reason }) => {
      const html = renderDetail(
        {
          ...DETAIL,
          grabBlocker: "suspended",
          suspension: {
            cause: "abandonment" as const,
            untilText: "17 Jan 2027, 9:00 pm",
          },
        },
        lang,
        { grabRejected: "suspended" },
      );

      // 拒绝提示恰一行 <p>（纯文本，不是 alert），且在原提示上方：先
      // 断言存在且唯一。
      const submittedLines = (
        html.match(/<p\b[^>]*>[\s\S]*?<\/p>/g) ?? []
      ).filter((p) => p.includes(submitted));
      expect(submittedLines).toHaveLength(1);
      expect(html.indexOf(submitted)).toBeLessThan(
        html.indexOf('role="alert"'),
      );

      // 原受限提示只出现一次：alert 恰一条，原因文字全页恰一次（拒绝
      // 提示不带原因）。
      expect(alertBlock(html)).toContain(reason);
      expect(html.split(reason).length - 1).toBe(1);

      // #3307：页面不出现以冒号结尾的提示行（冒号后无内容的空行是
      // #3154 的遗留问题，同因提示改为完整句子）。逐个 <p> 断言结尾。
      const paragraphs = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/g) ?? [];
      expect(paragraphs.length).toBeGreaterThan(0);
      for (const paragraph of paragraphs) {
        const text = paragraph.replace(/<\/p>$/, "");
        expect(text.endsWith(":") || text.endsWith("：")).toBe(false);
      }

      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );
});

/** 页面里指向 /worker/identity 的链接元素（连文案，#2519）：先
 *  toHaveLength(1) 确认链接存在且唯一，再看它的文案。 */
function identityLinks(html: string): string[] {
  return html.match(/<a\b[^>]*href="\/worker\/identity"[^>]*>[\s\S]*?<\/a>/g) ?? [];
}

/** role="alert" 提示框切片（到抢单按钮为止），先断言恰一条再切。 */
function alertBlock(html: string): string {
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  return html.slice(html.indexOf('role="alert"'), html.indexOf("<button"));
}

// #3118：与本单时间重叠的进行中单 → Grab 按钮上方提前说明是哪一单
//（data-testid="overlap-warning"）并禁用按钮。loader 的数据只有标题与
// 格式化好的时间窗口；多张时以第一张开头、zh 写总张数、en 写其余张数。
describe("/worker/jobs/:jobId 渲染：时间重叠提前说明（#3118）", () => {
  /** 重叠说明元素切片（从 testid 到该元素第一个 </p>），供按元素断言。 */
  function overlapWarning(html: string): string {
    const matches = html.match(/data-testid="overlap-warning"/g) ?? [];
    expect(matches).toHaveLength(1);
    const from = html.indexOf('data-testid="overlap-warning"');
    return html.slice(from, html.indexOf("</p>", from));
  }

  it("一张重叠（en）：提醒含该单标题与时间窗口，抢单按钮禁用；通用重叠提示不出现（替换，decided）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "timeWindowOverlap" as const,
        overlaps: [
          {
            title: "Wardrobe assembly",
            timeWindow: "12 Jan 2027, 9:00 am – 11:00 am",
          },
        ],
      },
      "en",
    );

    const warning = overlapWarning(html);
    expect(warning).toContain("Wardrobe assembly");
    expect(warning).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    expect(warning).toContain("Overlaps with a job you&#x27;ve grabbed:");
    // 用具体说明替换通用提示（用户 2026-12-27 decided）：不重复显示。
    expect(html).not.toContain(
      "You already have a job that overlaps this time window.",
    );
    // 只有重叠一个原因时页面仍只有 1 个 alert（watch out）。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    // 抢单按钮禁用且唯一。
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("Grab this job");
    expect(html).not.toContain("<form");
  });

  it("一张重叠（zh-CN）：提醒按「与你已接的「标题」时间重叠（时间窗口）」，抢单按钮禁用", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "timeWindowOverlap" as const,
        overlaps: [
          {
            title: "Wardrobe assembly",
            timeWindow: "2027年1月12日 9:00 am – 11:00 am",
          },
        ],
      },
      "zh-CN",
    );

    const warning = overlapWarning(html);
    expect(warning).toContain("与你已接的「Wardrobe assembly」时间重叠");
    expect(warning).toContain("2027年1月12日 9:00 am – 11:00 am");
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("抢单");
    expect(html).not.toContain("<form");
  });

  it("两张重叠（zh-CN）：以第一张标题开头并写「等 2 单」（总张数）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "timeWindowOverlap" as const,
        overlaps: [
          {
            title: "Wardrobe assembly",
            timeWindow: "2027年1月12日 9:00 am – 11:00 am",
          },
          {
            title: "Shed repaint",
            timeWindow: "2027年1月13日 9:00 am – 11:00 am",
          },
        ],
      },
      "zh-CN",
    );

    const warning = overlapWarning(html);
    expect(warning).toContain("与你已接的「Wardrobe assembly」等 2 单时间重叠");
    // 第二张的标题不在提醒里（只写第一张与张数）。
    expect(warning).not.toContain("Shed repaint");
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("抢单");
  });

  it("两张重叠（en）：以第一张标题开头并写「and 1 other」（其余张数）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "timeWindowOverlap" as const,
        overlaps: [
          {
            title: "Wardrobe assembly",
            timeWindow: "12 Jan 2027, 9:00 am – 11:00 am",
          },
          {
            title: "Shed repaint",
            timeWindow: "13 Jan 2027, 9:00 am – 11:00 am",
          },
        ],
      },
      "en",
    );

    const warning = overlapWarning(html);
    expect(warning).toContain(
      "Overlaps with Wardrobe assembly and 1 other job(s) you&#x27;ve grabbed",
    );
    expect(warning).not.toContain("Shed repaint");
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("Grab this job");
  });

  it("无重叠：提醒不出现，抢单按钮存在、唯一且可点（先断言按钮再断言提醒不存在）", () => {
    const html = renderDetail(DETAIL);

    // 先断言抢单按钮存在且唯一（可点 = 无 disabled），再做否定断言
    //（定位不到时否定断言会空过，#1101）。
    const buttons = html.match(/<button\b/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(disabledButtons(html)).toHaveLength(0);
    expect(html.match(/data-testid="overlap-warning"/g) ?? []).toHaveLength(
      0,
    );
    expect(html).toContain("<form");
  });

  it("可提交分支出现重叠（loader 两次查询之间的竞态）：按钮同样禁用、说明在提交入口上方", () => {
    const html = renderDetail({
      ...DETAIL,
      overlaps: [
        {
          title: "Wardrobe assembly",
          timeWindow: "12 Jan 2027, 9:00 am – 11:00 am",
        },
      ],
    });

    const warning = overlapWarning(html);
    expect(warning).toContain("Wardrobe assembly");
    // 表单保留（真实场景是竞态兜底），但提交按钮禁用。
    expect(html).toContain("<form");
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("Grab this job");
  });

  it("另有别的原因（suspended）：原因照旧显示，重叠说明放在它下面（两个提示）", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        grabBlocker: "suspended" as const,
        suspension: {
          cause: "abandonment" as const,
          untilText: "17 Jan 2027, 9:00 pm",
        },
        overlaps: [
          {
            title: "Wardrobe assembly",
            timeWindow: "12 Jan 2027, 9:00 am – 11:00 am",
          },
        ],
      },
      "en",
    );

    // 暂停原因照旧显示（在前），重叠说明在其下。
    expect(html.match(/role="alert"/g)).toHaveLength(2);
    const suspendedFrom = html.indexOf('role="alert"');
    const suspendedBlock = html.slice(
      suspendedFrom,
      html.indexOf('data-testid="overlap-warning"'),
    );
    expect(suspendedBlock).toContain(
      "You&#x27;ve abandoned jobs too many times recently",
    );
    const warning = overlapWarning(html);
    expect(warning).toContain("Wardrobe assembly");
    const disabled = disabledButtons(html);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toContain("Grab this job");
  });
});

describe("/worker/jobs/:jobId 渲染：身份核验未通过（identityUnverified，#2519）", () => {
  const CASES: {
    lang: Lang;
    message: string;
    linkText: string;
    otherReason: string;
  }[] = [
    {
      lang: "en",
      message: "Verify your identity before you grab jobs.",
      linkText: "Go to identity verification",
      otherReason: "You don&#x27;t have the credentials",
    },
    {
      lang: "zh-CN",
      message: "抢单前请先完成身份核验。",
      linkText: "去身份核验",
      otherReason: "你没有这张单要求的 Credential",
    },
  ];

  it.each(CASES)(
    "$lang：action 409 显示核验文案与去 /worker/identity 的链接，按钮仍可点",
    ({ lang, message, linkText, otherReason }) => {
      const html = renderDetail(DETAIL, lang, {
        grabRejected: "identityUnverified",
      });

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(message);
      const links = identityLinks(alert);
      expect(links).toHaveLength(1);
      expect(links[0]).toContain(`>${linkText}</a>`);
      expect(alert).not.toContain(otherReason);
      expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
      expect(html).not.toMatch(/<button[^>]*disabled/);
    },
  );

  it.each(CASES)(
    "$lang：loader 事先评估下发 identityUnverified → 按钮禁用、无 form、一条核验提示与链接",
    ({ lang, message, linkText, otherReason }) => {
      const html = renderDetail(
        { ...DETAIL, grabBlocker: "identityUnverified" },
        lang,
      );

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(message);
      const links = identityLinks(alert);
      expect(links).toHaveLength(1);
      expect(links[0]).toContain(`>${linkText}</a>`);
      expect(alert).not.toContain(otherReason);
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );
});

// #3307：同一受限原因在 Jobs 横幅与详情页用同一套文案——身份过期时
// 详情提示直接复用横幅的 identity.banner.expired，不再用核验通用文案
//（identity.grab.rejected）。事先评估与 action 409 两条路都断言。
describe("/worker/jobs/:jobId 渲染：身份过期详情文案与横幅一致（#3307）", () => {
  const EXPIRED_CASES: {
    lang: Lang;
    banner: string;
    fallback: string;
  }[] = [
    {
      lang: "en",
      banner: "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
      fallback: "Verify your identity before you grab jobs.",
    },
    {
      lang: "zh-CN",
      banner: "证件已过期，请提交有效证件以继续抢单。",
      fallback: "抢单前请先完成身份核验。",
    },
  ];

  it.each(EXPIRED_CASES)(
    "$lang：loader 事先评估（identityStatus=expired）→ 详情提示等于横幅 identity.banner.expired",
    ({ lang, banner, fallback }) => {
      const html = renderDetail(
        {
          ...DETAIL,
          grabBlocker: "identityUnverified",
          identityStatus: "expired",
        },
        lang,
      );

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(banner);
      // 通用核验文案（回落键）不再出现：文案与横幅不一致就变红。
      expect(alert).not.toContain(fallback);
      // 链接仍去 /worker/identity。
      expect(identityLinks(alert)).toHaveLength(1);
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );

  it.each(EXPIRED_CASES)(
    "$lang：action 409（identityStatus=expired）→ 详情提示同样等于横幅文案",
    ({ lang, banner, fallback }) => {
      const html = renderDetail(
        {
          ...DETAIL,
          grabBlocker: "identityUnverified",
          identityStatus: "expired",
        },
        lang,
        { grabRejected: "identityUnverified" },
      );

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(banner);
      expect(alert).not.toContain(fallback);
      // 同因 409（#3061）只多一行「抢单未成功」提示，按钮保持禁用
      //（事先评估分支不渲染 form）。
      const submittedLine =
        lang === "en"
          ? "Grab not accepted. See the reason below."
          : "抢单未成功，原因见下方提示。";
      expect(
        (html.match(/<p\b[^>]*>[\s\S]*?<\/p>/g) ?? []).filter((p) =>
          p.includes(submittedLine),
        ),
      ).toHaveLength(1);
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );
});

describe("/worker/jobs/:jobId 渲染：工作权利过期（workRightsExpired，#3029）", () => {
  // 已核验但签证过期不再提示核验身份：文案换成工作权利过期，链接仍指
  // 向 /worker/identity（工作权利在核验页更新）；写法照 identityUnverified
  // 的用例（renderToStaticMarkup 会把撇号转义成 &#x27;）。
  const CASES: {
    lang: Lang;
    message: string;
    linkText: string;
    unverifiedMessage: string;
  }[] = [
    {
      lang: "en",
      message:
        "Your work rights have expired. Update your visa information before grabbing jobs.",
      linkText: "Update your work rights",
      unverifiedMessage: "Verify your identity before you grab jobs.",
    },
    {
      lang: "zh-CN",
      message: "你的工作权利已过期，请更新签证信息后再抢单。",
      linkText: "去更新工作权利",
      unverifiedMessage: "抢单前请先完成身份核验。",
    },
  ];

  it.each(CASES)(
    "$lang：action 409 显示工作权利过期文案与去 /worker/identity 的链接，不提示核验身份",
    ({ lang, message, linkText, unverifiedMessage }) => {
      const html = renderDetail(DETAIL, lang, {
        grabRejected: "workRightsExpired",
      });

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(message);
      const links = identityLinks(alert);
      expect(links).toHaveLength(1);
      expect(links[0]).toContain(`>${linkText}</a>`);
      expect(alert).not.toContain(unverifiedMessage);
      expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
      expect(html).not.toMatch(/<button[^>]*disabled/);
    },
  );

  it.each(CASES)(
    "$lang：loader 事先评估下发 workRightsExpired → 按钮禁用、无 form、同一条工作权利过期提示与链接",
    ({ lang, message, linkText, unverifiedMessage }) => {
      const html = renderDetail(
        { ...DETAIL, grabBlocker: "workRightsExpired" },
        lang,
      );

      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(message);
      const links = identityLinks(alert);
      expect(links).toHaveLength(1);
      expect(links[0]).toContain(`>${linkText}</a>`);
      expect(alert).not.toContain(unverifiedMessage);
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );
});

describe("/worker/jobs/:jobId 渲染：新工作权利审核中（workRightsPendingReview，#3073）", () => {
  // 签证过期但已重新提交、正在等审核：文案只说审核中，不给任何链接
  //（去更新 / 去核验都不给——提交已在排队审，再提交会撞
  // one_pending_per_worker）；也不出现过期 / 核验身份的旧文案。正文用
  // alertTexts 按元素取（实体已解码，撇号写原字符）。
  const CASES: { lang: Lang; message: string; otherReason: string }[] = [
    {
      lang: "en",
      message:
        "Your new work rights are under review. You can grab jobs once they're approved.",
      otherReason: "Your work rights have expired.",
    },
    {
      lang: "zh-CN",
      message: "新的工作权利正在审核中，审核通过后即可抢单。",
      otherReason: "你的工作权利已过期，请更新签证信息后再抢单。",
    },
  ];

  it.each(CASES)(
    "$lang：action 409 显示审核中文案、alert 里没有任何链接，不提示过期或核验身份",
    ({ lang, message, otherReason }) => {
      const html = renderDetail(DETAIL, lang, {
        grabRejected: "workRightsPendingReview",
      });

      // alert 存在且唯一，再按元素比 title / body（纯文案分支的正文在
      // 裸 div 里，用 alertTexts 取）。
      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual({ title: "", body: message });
      // 没有去更新 / 核验的链接（alert 切片里没有任何 <a>）。
      const alert = alertBlock(html);
      expect(identityLinks(alert)).toHaveLength(0);
      expect(alert).not.toContain("</a>");
      expect(alert).not.toContain(otherReason);
      expect(alert).not.toContain("Verify your identity");
      expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
      expect(html).not.toMatch(/<button[^>]*disabled/);
    },
  );

  it.each(CASES)(
    "$lang：loader 事先评估下发 workRightsPendingReview → 按钮禁用、无 form、同一条审核中提示、无链接",
    ({ lang, message, otherReason }) => {
      const html = renderDetail(
        { ...DETAIL, grabBlocker: "workRightsPendingReview" },
        lang,
      );

      const alerts = alertTexts(html);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual({ title: "", body: message });
      const alert = alertBlock(html);
      expect(identityLinks(alert)).toHaveLength(0);
      expect(alert).not.toContain("</a>");
      expect(alert).not.toContain(otherReason);
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );
});

describe("/worker/jobs/:jobId 渲染：签证到期早于 Time Window 结束（visaExpiresBeforeJob，#2757）", () => {
  // 文案里 {date} 由页面按语言格式化（formatDayKey）填入；renderToStaticMarkup
  // 会把撇号转义成 &#x27;（照 identityUnverified 用例的写法）。
  const CASES: {
    lang: Lang;
    visaExpiresOn: string;
    message: string;
  }[] = [
    {
      lang: "en",
      visaExpiresOn: "2027-01-11",
      message:
        "Your visa expires on 11 Jan 2027, before this job&#x27;s time window ends.",
    },
    {
      lang: "zh-CN",
      visaExpiresOn: "2027-01-11",
      message: "你的签证将于 2027年1月11日 到期，早于这张单时间窗口的结束日。",
    },
  ];

  it.each(CASES)(
    "$lang：loader 事先评估 → 按钮禁用、无 form、提示框文案含格式化的到期日",
    ({ lang, visaExpiresOn, message }) => {
      const html = renderDetail(
        { ...DETAIL, grabBlocker: "visaExpiresBeforeJob", visaExpiresOn },
        lang,
      );

      // 提示框按元素断言：role="alert" 恰一条，其内 <p> 就是完整文案
      //（占位符替换与日期格式化都在里面，漏渲染会变红）。
      const alert = alertBlock(html);
      expect(alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1]).toBe(message);
      // 到期日确实进了文案（而不是整句回落到别的码的通用文案）。
      expect(alert).toContain(
        lang === "en" ? "11 Jan 2027" : "2027年1月11日",
      );
      expect(alert).not.toContain("{date}");
      expect(disabledButtons(html)).toHaveLength(1);
      expect(html).not.toContain("<form");
    },
  );

  it("en：action 409（竞态）不带日期，提示框回退用 loader 下发的到期日，按钮仍可点", () => {
    const html = renderDetail(
      { ...DETAIL, visaExpiresOn: "2027-01-11" },
      "en",
      { grabRejected: "visaExpiresBeforeJob" },
    );

    const alert = alertBlock(html);
    expect(
      alert.match(/<p\b[^>]*>([^<]*)<\/p>/)?.[1],
    ).toBe(
      "Your visa expires on 11 Jan 2027, before this job&#x27;s time window ends.",
    );
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
});

describe("/worker/jobs/:jobId 渲染（zh-CN）", () => {
  it("中文文案与到手金额显示", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mow the lawn");
    expect(html).toContain("可抢");
    expect(html).toContain("时间窗口");
    expect(html).toContain("到手金额");
    expect(html).toContain("工作内容");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    // 质保 N 天（#329）；标签与数值分节点，分别断言。
    expect(html).toContain("质保");
    expect(html).toContain("7 天");
    // 抢单按钮存在（一个 form POST）。
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
  });

  it("送货类 Job（#689）：中文标签「货物尺寸」「重量」，重量带 kg", () => {
    const html = renderDetail(DELIVERY, "zh-CN");
    expect(html).toContain("货物尺寸");
    expect(html).toContain("12 lengths of 4.8 m timber");
    expect(html).toContain("重量");
    expect(html).toContain("180 kg");
  });

  it("非送货类 Job（#689）：没有「货物尺寸」「重量」", () => {
    const html = renderDetail(DETAIL, "zh-CN");
    expect(html).not.toContain("货物尺寸");
    expect(html).not.toContain("重量");
  });

  it("没有快照（warrantyDays null）显示「无质保」", () => {
    const html = renderDetail({ ...DETAIL, warrantyDays: null }, "zh-CN");

    expect(html).toContain("无质保");
    expect(html).not.toContain("7 天");
  });

  it("直链打开已被抢走的工单（zh-CN，closed 视图）：<h2> 标题、已抢单徽标、说明与「返回抢单」链接；无 form", () => {
    const html = renderDetail(
      { kind: "taken", title: "花园整理", status: "grabbed" },
      "zh-CN",
    );

    expect(h2s(html)).toHaveLength(1);
    expect(h2s(html)[0]).toContain("花园整理");
    expect(html).toContain(">已抢单</span>");
    expect(html).toContain("<p>这个工单已被别人抢走</p>");
    expect(
      backToListLinks(html).filter((a) => a.endsWith(">返回抢单</a>")),
    ).toHaveLength(1);
    expect(disabledButtons(html)).toHaveLength(0);
    // 导航里的「抢单」与说明同字，用结构判别：无 form 即没有抢单入口。
    expect(html).not.toContain("<form");
  });

  // #578：zh-CN 的入口文案；导航没有同字 tab，「查看我的工单」可整串断言。
  it("本单 Worker（myAssignmentId 且 taken）：显示「查看我的工单」链接，没有「已被抢走」", () => {
    const html = renderDetail(
      { ...DETAIL, taken: true, status: "grabbed", myAssignmentId: "a-1" },
      "zh-CN",
    );

    expect(html).toContain('href="/worker/assignments/a-1"');
    expect(html).toContain("查看我的工单");
    expect(html).not.toContain("已被抢走");
    expect(html).not.toContain("<form");
  });
});

// #744：Priority Window 内 Tier 不够（opensAt 非 null）→ 提示「X 分钟
// 后开放」（与列表卡片同一条文案）+ 禁用的抢单按钮（无 form，正常到
// 不了 action；409 openPhase 只是兜底）。opensAt 为 null 时不显示提示、
// 抢单按钮照常（可点、有 form），不区分 Favorite 与 Tier 够。
describe("/worker/jobs/:jobId 渲染：开放阶段（#744）", () => {
  // opensAt = 09:00Z、现在 08:50Z：剩 10 分钟整 → 10。分钟数渲染时
  // 现算，renderToStaticMarkup 跑在系统时刻上，先钉住 Date 再断言。
  const OPENS_AT = "2027-01-10T09:00:00.000Z";

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waiting（en）：显示 Opens in 10 min 恰好一次，抢单按钮禁用、无 form", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderDetail({ ...DETAIL, opensAt: OPENS_AT }, "en");

    // 页面本身在（标题渲染），提示恰好一次；按钮禁用且不是「已被抢走」。
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/Opens in 10 min/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Already grabbed");
  });

  it("waiting（zh-CN）：显示「10 分钟后开放」恰好一次，抢单按钮禁用、无 form", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderDetail({ ...DETAIL, opensAt: OPENS_AT }, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html.match(/10 分钟后开放/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("已被抢走");
  });

  it("已被抢走（closed 视图）：只有一句说明，没有 Opens in 的 waiting 提示", () => {
    // 票面 Watch out：别人在 Priority Window 内抢走后 Job 不再 open，
    // 窗口可能还没结束；精简分支不读 opensAt（loader 也不下发），
    // waiting 提示只属于 detail 分支的可抢状态。
    const html = renderDetail(
      { kind: "taken", title: "Garden tidy-up", status: "grabbed" },
      "en",
    );

    expect(html).not.toContain("Opens in");
    expect(h2s(html)).toHaveLength(1);
  });

  it("可抢（opensAt null）：没有提示，抢单按钮可点（有 form）", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T08:50:00.000Z"));
    const html = renderDetail(DETAIL, "en");

    // 先确认页面与按钮在，再否定提示文案整串不出现。
    expect(html).toContain("Garden tidy-up");
    expect(html.match(/<form[^>]*method="post"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("Opens in");
    expect(html).not.toContain("分钟后开放");
  });
});

// Job 发布照片（#2268）：区块与描述 / 所需资质同级（h3 小节，不是
// Card），每张图按顺序带序号 alt；写法照 requester.jobs.$jobId.render.
// test.tsx 的 #2266 describe。
describe("/worker/jobs/:jobId 渲染：Job 发布照片（#2268）", () => {
  const SRCS = [
    "/photos/9b2c1e4a-0000-4000-8000-000000000003",
    "/photos/1a2b3c4d-0000-4000-8000-000000000001",
  ];
  const COPY = {
    en: { description: "Description", title: "Photos", alt: "Job photo" },
    "zh-CN": { description: "工作内容", title: "照片", alt: "工单照片" },
  } as const;

  /** 页面上所有 <img> 的 [src, alt]，按出现顺序。 */
  function images(html: string): string[][] {
    return [...html.matchAll(/<img\b[^>]*>/g)].map((m) => [
      /src="([^"]*)"/.exec(m[0])?.[1] ?? "",
      /alt="([^"]*)"/.exec(m[0])?.[1] ?? "",
    ]);
  }

  it.each(["en", "zh-CN"] as const)(
    "%s：有照片时照片区块标题唯一，按顺序是每张照片的 <img>（src、带序号的 alt），排在描述小节之后",
    (lang) => {
      const copy = COPY[lang];
      const html = renderDetail({ ...DETAIL, photoSrcs: SRCS }, lang);

      const photoHeadings = headingTagsByName(html, 3, copy.title);
      expect(photoHeadings).toHaveLength(1);
      expect(images(html)).toEqual([
        [SRCS[0], `${copy.alt} 1`],
        [SRCS[1], `${copy.alt} 2`],
      ]);
      // 描述小节在、且排在照片区块之前（次序同 Requester 详情页）。
      const descriptionHeadings = headingTagsByName(html, 3, copy.description);
      expect(descriptionHeadings).toHaveLength(1);
      expect(html.indexOf(photoHeadings[0]!)).toBeGreaterThan(
        html.indexOf(descriptionHeadings[0]!),
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "%s：没有照片时描述小节在，照片区块标题和 <img> 都不渲染",
    (lang) => {
      const copy = COPY[lang];
      const html = renderDetail({ ...DETAIL, photoSrcs: [] }, lang);

      // 先断言页面主体在，否定断言才不空过（#1101）。
      expect(headingTagsByName(html, 3, copy.description)).toHaveLength(1);
      expect(headingTagsByName(html, 3, copy.title)).toEqual([]);
      expect(images(html)).toEqual([]);
    },
  );
});

// #2808（UAT4 X4）：只缺 Equipment 的说明卡分支——组件只返回一张
// warning Alert，没有详情主体、没有 Grab 表单。卡后只剩布局收尾标签
// 与底栏 TabBar（`<nav` 起，里面也有指向 /worker/me 的导航项），所以
// 卡内容切到 `<nav` 为止，链接的唯一性在这个切片里断言才不被导航误中。
describe("/worker/jobs/:jobId 渲染：只缺 Equipment 的说明卡（#2808，UAT4 X4）", () => {
  function equipmentCard(html: string): string {
    // 先断言卡存在且唯一，再切内容。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    return html.slice(html.indexOf('role="alert"'), html.indexOf("<nav"));
  }

  function cardLinkToMe(html: string): string[] {
    return html.match(/<a\b[^>]*href="\/worker\/me"[^>]*>[\s\S]*?<\/a>/g) ?? [];
  }

  it("en：恰好一张卡，列出缺的 Equipment 名称与去 /worker/me 的链接；不出现 Job 内容与 Grab 表单", () => {
    const html = renderDetail(
      { kind: "equipmentMissing", missingEquipment: ["van", "trailer"] },
      "en",
    );

    const card = equipmentCard(html);
    expect(card).toContain("Equipment required");
    expect(card).toContain(
      "This job needs the following equipment. Add it to your profile to see and grab the job:",
    );
    // 缺的 Equipment 按 common.equipment.* 翻译成列表项。
    expect(card).toContain("<li>Van</li>");
    expect(card).toContain("<li>Trailer</li>");
    // 唯一的补充入口是指向 /worker/me 的链接（文案在链接内）。
    const link = cardLinkToMe(card);
    expect(link).toHaveLength(1);
    expect(link[0]).toContain("Add equipment");
    // 不泄露 Job 的任何内容，也没有可提交的 Grab 表单。
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Garden tidy-up");
    expect(html).not.toContain("Mow the lawn");
    expect(html).not.toContain("You receive");
    expect(html).not.toContain("Mount Eden, Auckland");
    expect(html).not.toContain("Grab this job");
  });

  it("zh-CN：标题、正文与 Equipment 名称按 zh 字典显示，链接指向 /worker/me", () => {
    const html = renderDetail(
      { kind: "equipmentMissing", missingEquipment: ["van", "trailer"] },
      "zh-CN",
    );

    const card = equipmentCard(html);
    expect(card).toContain("需要 Equipment");
    expect(card).toContain("这张单需要以下 Equipment，在资料里补充后就能查看和抢单：");
    expect(card).toContain("<li>厢式货车</li>");
    expect(card).toContain("<li>Trailer</li>");
    const link = cardLinkToMe(card);
    expect(link).toHaveLength(1);
    expect(link[0]).toContain("去补充 Equipment");
    expect(html).not.toContain("<form");
  });
});

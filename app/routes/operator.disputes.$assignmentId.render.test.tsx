// /operator/disputes/:assignmentId 渲染测试（#1211，Dispute 7b/10；
// #1293 加资金类裁决表单与裁决内容行；#1294 加 Rework 选项与「Rework
// 后终裁」提示；#1523 加 Check-in 与完工定位区块）：区块标题按 <h2>、空态文案按元素、照片按 <img> 的
// src 断言，#1297 起另按「链接包原图」对断言网格缩略图的数量与顺序；
// en / zh-CN 两套文案；有数据时空态不出现（否定断言前先断言
// 目标存在且唯一，#1101）。裁决状态区块（#1212）的行按 <dt>/<dd> 断言
// 并切出区块范围；表单只在可提交状态（disputed 且未裁决）出现，
// Rework 选项只在没下过 Rework 时出现，提示只看「disputed + 下过
// Rework」；拆分预览经 hydrationData 的 actionData 回填（400 / 409 后
// 保留用户输入，同 requester.jobs.new.render）。
// 写法照 app/routes/operator.disputes.render.test.tsx
//（createRoutesStub + hydrationData），布局与页面两层一起挂进 stub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorDisputeEvidencePage from "./operator.disputes.$assignmentId";
import type { LocationCheckView } from "../operator/dispute-evidence";
import type { Lang } from "../i18n";
import type { AssignmentStatus, VariationStatus } from "../core/ports";
import type { DisputeRulingStatus } from "../operator/dispute-evidence";
import type {
  DisputeKind,
  DisputeVerdictKind,
  NoShowVerdictKind,
} from "../core/dispute";
import {
  buttonTagsByName,
  headingTagsByName,
  imgSrcsByName,
  inputTagsByName,
} from "../test/markup";

// 与 operator.disputes.$assignmentId.tsx loader 下发的结构一致（日期、
// 金额、发送人已在服务端拼好；照片只有 /photos/<ref> 的 src；拆分基数
// 是原始 Cents，由页面格式化）。
type LoaderData = {
  lang: Lang;
  assignmentId: string;
  title: string;
  status: AssignmentStatus;
  workerAvatarSrc: string | null;
  workerName: string;
  ruling: {
    status: DisputeRulingStatus;
    reworkOrdered: boolean;
    submittedBy: string | null;
    submittedAt: string | null;
    confirmedBy: string | null;
    confirmedAt: string | null;
    /** 交终裁留痕（#1350）：没留痕（含老数据）两项为 null，页面整块不渲染。 */
    escalatedBy: string | null;
    escalatedAt: string | null;
    verdictKind: DisputeVerdictKind | null;
    workerBps: number | null;
    /** 页面读到的提交时刻（#2397 防ABA）：只在待财务确认时下发，确认时
     *  原样带回给 action 比对；经 useSubmit 编程式提交，标记里看不到。 */
    submittedAtIso: string | null;
  };
  canSubmitVerdict: boolean;
  canOrderRework: boolean;
  /** Dispute 的来路（#2694）：kind = noShow 时裁决区块走 No-show 分支。 */
  disputeKind: DisputeKind | null;
  /** No-show 申诉的裁定（#2694）：未裁定为 null。 */
  noShowVerdict: NoShowVerdictKind | null;
  /** 未裁定的 noShow 申诉才出裁定表单（#2694）。 */
  canResolveNoShow: boolean;
  splitBase: number | null;
  /** 定位（#1523）：没有定位为 null；拼不出地图链接（坐标越界）时 mapUrl 为 null。 */
  location: {
    checkIn: { lat: number; lng: number; mapUrl: string | null } | null;
    completion: { lat: number; lng: number; mapUrl: string | null } | null;
  };
  /** 定位核对（#1902）：距离与 Mismatch 已在 loader 侧算好下发。 */
  locationCheck: {
    checkIn: LocationCheckView;
    completion: LocationCheckView;
  };
  /** 权限列严格等于 finance 才为 true（#1295 财务确认入口的出现条件之一）。 */
  isFinance: boolean;
  /** 待财务确认的裁决是本人提交的（#1609 四眼原则）：确认入口禁用并写明原因。 */
  selfSubmitted: boolean;
  /** Bad-faith Flag（#2174，GLOSSARY「Bad-faith Flag」）：当前状态与按发生顺序的全部事件。
   *  撤销成功的提示参数（#1324 拆 3/3）由 action 重定向带回。 */
  badFaithRevoked: boolean;
  badFaithActive: boolean;
  badFaithEvents: Array<{
    action: "flag" | "revoke";
    operator: string | null;
    at: string;
    reason: string;
  }>;
  /** 裁决驳回留痕（#3670）：名字与时间已在 loader 拼好；非 split 的
   *  裁决没有拆分比例，workerBps 为 null；按发生顺序（seq 升序）下发。
   *  reason 是驳回时填的原因（#3815），没有原因的留痕下发 null。 */
  verdictRejections: Array<{
    rejectedByName: string;
    rejectedAt: string;
    verdictKind: DisputeVerdictKind;
    submittedByName: string;
    submittedAt: string;
    workerBps: number | null;
    reason: string | null;
  }>;
  evidence: {
    photos: Array<{ src: string }>;
    note: string;
    submittedAt: string;
  } | null;
  rejections: Array<{
    reason: string;
    photos: Array<{ src: string }>;
    evidencePhotos: Array<{ src: string }>;
    rejectedAt: string;
  }>;
  variations: Array<{
    amount: string;
    status: VariationStatus;
    note: string;
    proposedAt: string;
  }>;
  dispute: {
    statement: string;
    /** 译文（#810）：loader 按阅读者语言取到才下发，缺省只显示原文。 */
    translatedStatement?: string;
    /** 说明来自记录还是 Requester 打回时填的（#2805）：后者出标注。 */
    source: "record" | "requesterRejection";
    photos: Array<{ src: string }>;
  } | null;
  chat: Array<{
    id: string;
    sender: string;
    body: string;
    translated?: string;
    sentAt: string;
  }>;
};

/** Google Maps 搜索地址的前缀（#1522 的 mapPointUrl）：坐标固定 6 位小数。 */
const MAPS_SEARCH = "https://www.google.com/maps/search/?api=1&query=";

/** 有完整数据的视图：裁决已结案（全付 Worker）、两次打回（第二次没有旧照片快照）、一条已批准 Variation。 */
const FULL: LoaderData = {
  lang: "en",
  assignmentId: "asg-1",
  title: "Steam-clean lounge carpet",
  status: "disputed",
  workerAvatarSrc: null,
  workerName: "Alice",
  // 普通的 rejection Dispute（#2694）：没有 kind 键即 rejection，下发
  // null，裁决区块走资金类分支。
  disputeKind: null,
  noShowVerdict: null,
  canResolveNoShow: false,
  // 定位核对（#1902）：都没超 500 米，FULL 的定位区块不出现偏离标记
  //（标记在各状态的用例里单独给）。
  locationCheck: {
    checkIn: { kind: "exact", meters: 320, mismatch: false },
    completion: { kind: "exact", meters: 480, mismatch: false },
  },
  ruling: {
    status: "resolved",
    reworkOrdered: false,
    submittedBy: "Operator 1",
    submittedAt: "14 Dec, 13:30",
    confirmedBy: "Operator 1",
    confirmedAt: "14 Dec, 15:00",
    escalatedBy: null,
    escalatedAt: null,
    verdictKind: "payWorker",
    workerBps: null,
    submittedAtIso: null,
  },
  canSubmitVerdict: false,
  canOrderRework: false,
  splitBase: 22_000,
  // Check-in 与完工都带定位（#1523）；链接是 loader 手算的期望值，不调
  // mapPointUrl。
  location: {
    checkIn: {
      lat: -36.8485,
      lng: 174.7633,
      mapUrl: `${MAPS_SEARCH}-36.848500,174.763300`,
    },
    completion: {
      lat: -36.8501,
      lng: 174.7644,
      mapUrl: `${MAPS_SEARCH}-36.850100,174.764400`,
    },
  },
  isFinance: false,
  selfSubmitted: false,
  // Bad-faith Flag（#2174）：这单 Requester 有一条标记记录，当前已标记。
  badFaithRevoked: false,
  badFaithActive: true,
  badFaithEvents: [
    {
      action: "flag",
      operator: "Operator 2",
      at: "14 Dec, 13:30",
      reason: "Keeps rejecting finished work to dodge payment",
    },
  ],
  // 裁决驳回留痕（#3670）：两条、按发生顺序——先交的 split 40% 被
  // Operator 2 驳回，改交 payWorker 后又被 Operator 3 驳回；提交人都是
  // Operator 1（与驳回人不同，两列名字对得上号）。第一条带原因
  // （#3815）；第二条是没有原因的旧留痕（reason 下发 null）。
  verdictRejections: [
    {
      rejectedByName: "Operator 2",
      rejectedAt: "14 Dec, 13:45",
      verdictKind: "split",
      workerBps: 4000,
      submittedByName: "Operator 1",
      submittedAt: "14 Dec, 13:30",
      reason: "Split share does not match the photos",
    },
    {
      rejectedByName: "Operator 3",
      rejectedAt: "14 Dec, 14:15",
      verdictKind: "payWorker",
      workerBps: null,
      submittedByName: "Operator 1",
      submittedAt: "14 Dec, 14:00",
      reason: null,
    },
  ],
  evidence: {
    photos: [{ src: "/photos/redone-1" }, { src: "/photos/redone-2" }],
    note: "Redone as requested.",
    submittedAt: "14 Dec, 15:45",
  },
  rejections: [
    {
      reason: "Part of the job is not finished as described, please redo it.",
      photos: [{ src: "/photos/reject-1" }],
      evidencePhotos: [{ src: "/photos/first-1" }, { src: "/photos/first-2" }],
      rejectedAt: "14 Dec, 14:30",
    },
    {
      reason: "Still not right after the redo.",
      photos: [{ src: "/photos/reject-2" }],
      evidencePhotos: [],
      rejectedAt: "14 Dec, 15:55",
    },
  ],
  variations: [
    {
      amount: "$50.00",
      status: "approved",
      note: "Extra dehumidifier needed.",
      proposedAt: "14 Dec, 13:10",
    },
  ],
  dispute: {
    statement: "Carpet was wet before I arrived, see photos.",
    // FULL 的说明是 Dispute 记录里的（Worker 发起）：不出 Requester 标注。
    source: "record",
    photos: [{ src: "/photos/dispute-1" }],
  },
  chat: [
    {
      id: "msg-1",
      sender: "Worker 2",
      body: "On my way.",
      sentAt: "14 Dec, 12:05",
    },
  ],
};

/** 七个区块全空的视图：没有 Dispute 记录、没有消息（第二次打回自动进
    disputed、还没人建记录的正常形态，#1211 验收标准 1）——裁决状态
    未裁决，没有提交 / 确认留痕；状态非 disputed，不出表单。 */
function emptyData(lang: Lang): LoaderData {
  return {
    lang,
    assignmentId: "asg-empty",
    title: "Water-blast exterior walls",
    status: "rejected",
    workerAvatarSrc: null,
    workerName: "Bob",
    ruling: {
      status: "none",
      reworkOrdered: false,
      submittedBy: null,
      submittedAt: null,
      confirmedBy: null,
      confirmedAt: null,
      escalatedBy: null,
      escalatedAt: null,
      verdictKind: null,
      workerBps: null,
      submittedAtIso: null,
    },
    canSubmitVerdict: false,
    canOrderRework: false,
    disputeKind: null,
    noShowVerdict: null,
    canResolveNoShow: false,
    splitBase: null,
    location: { checkIn: null, completion: null },
    // 定位核对（#1902）：没有定位，行里只显示「未提供定位」，不重复。
    locationCheck: {
      checkIn: { kind: "noLocation" },
      completion: { kind: "noLocation" },
    },
    isFinance: false,
    selfSubmitted: false,
    // 这个 Requester 从没被标记过（#2174）：只出「未标记」与空态文案。
    badFaithRevoked: false,
    badFaithActive: false,
    badFaithEvents: [],
    // 从没人驳回过裁决（#3670）：只出空态文案，不出表格。
    verdictRejections: [],
    evidence: null,
    rejections: [],
    variations: [],
    dispute: null,
    chat: [],
  };
}

/** 可提交状态（disputed 且未裁决）的视图：表单出现的前提条件全齐。 */
function submittableData(lang: Lang): LoaderData {
  return {
    ...emptyData(lang),
    status: "disputed",
    canSubmitVerdict: true,
    canOrderRework: true,
    splitBase: 22_000,
    isFinance: false,
    selfSubmitted: false,
  };
}

/**
 * 返工超时退回 disputed 的视图（#2398）：下过 Rework、escalatedAt 为空
 *（autoDisputeDue 退回不写 Dispute 记录；#1349 之前的老 escalate 数据
 * 同形）。canSubmitVerdict 仍是 true（状态按 none 处理），但 Rework 已
 * 下过一次、选项必须消失；页面显示返工超时提示。
 */
function reworkExpiredData(lang: Lang): LoaderData {
  return {
    ...submittableData(lang),
    ruling: { ...submittableData(lang).ruling, reworkOrdered: true },
    canOrderRework: false,
  };
}

/** 交终裁留痕已写（#1350）：escalate 后仍未裁决，两项有值待渲染。 */
function escalatedData(lang: Lang): LoaderData {
  return {
    ...reworkExpiredData(lang),
    ruling: {
      ...reworkExpiredData(lang).ruling,
      escalatedBy: "Requester 1",
      escalatedAt: "14 Dec, 16:05",
    },
  };
}

/** 标记后又撤销（#2174）：当前未标记，记录里一条 flag 一条 revoke。 */
function revokedFlagData(lang: Lang): LoaderData {
  return {
    ...emptyData(lang),
    badFaithActive: false,
    badFaithEvents: [
      {
        action: "flag",
        operator: "Operator 2",
        at: "14 Dec, 13:30",
        reason: "Keeps rejecting finished work to dodge payment",
      },
      {
        action: "revoke",
        operator: "Operator 1",
        at: "14 Dec, 16:05",
        reason: "Requester showed delivery photos, flag was mistaken",
      },
    ],
  };
}

/** 待财务确认的视图（#1295）：Assignment 仍是 disputed、已有资金类裁决，
    不可再提交；默认是全付 Worker。 */
function pendingFinanceData(
  lang: Lang,
  isFinance: boolean,
  ruling: Partial<LoaderData["ruling"]> = {},
  selfSubmitted = false,
): LoaderData {
  return {
    ...submittableData(lang),
    isFinance,
    selfSubmitted,
    canSubmitVerdict: false,
    canOrderRework: false,
    ruling: {
      ...submittableData(lang).ruling,
      status: "pendingFinance",
      verdictKind: "payWorker",
      submittedBy: "Operator 2",
      submittedAt: "14 Dec, 13:30",
      // 页面读到的提交时刻（#2397）：待财务确认才下发，确认时原样带回。
      submittedAtIso: "2026-12-14T13:30:00.000Z",
      ...ruling,
    },
  };
}

/** 按文字精确数 <button>：确认弹窗关闭态也在静态标记里，入口与弹窗
    按钮的文字不同，必须整字匹配才数得清（#1295）。 */
function countButtons(html: string, label: string): number {
  return (html.match(new RegExp(`<button[^>]*>${label}</button>`, "g")) ?? [])
    .length;
}

/** 按文字精确数禁用态的 <button>（SSR 把 disabled 渲染成 disabled=""，
    位置在开标签里；#1609 四眼原则）。 */
function countDisabledButtons(html: string, label: string): number {
  return (
    html.match(new RegExp(`<button[^>]*\\sdisabled=""[^>]*>${label}</button>`, "g")) ??
    []
  ).length;
}

/** 切出确认弹窗（<dialog>…</dialog>），断言限定在弹窗内。 */
function dialogMarkup(html: string): string {
  const start = html.indexOf("<dialog");
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf("</dialog>", start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

/** 切出一个区块（从它的 <h2> 到下一个 <h2>），断言限定在区块内。 */
function sectionOf(html: string, heading: string): string {
  const start = html.indexOf(`>${heading}</h2>`);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf("<h2", start + heading.length);
  return html.slice(start, next === -1 ? html.length : next);
}

function renderPage(data: LoaderData, actionData?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.disputes.$assignmentId",
          path: "disputes/:assignmentId",
          Component: OperatorDisputeEvidencePage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[`/operator/disputes/${data.assignmentId}`]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang: data.lang, userId: "user-1", isFinance: false },
          "routes/operator.disputes.$assignmentId": data,
        },
        ...(actionData === undefined
          ? {}
          : {
              actionData: {
                "routes/operator.disputes.$assignmentId": actionData,
              },
            }),
      }}
    />,
  );
}

describe("/operator/disputes/:assignmentId 渲染（en）", () => {
  it("页首是 Job 标题，九个区块标题按 <h2> 断言，返回链接指向列表页", () => {
    const html = renderPage(FULL);

    expect(html).toContain(">Steam-clean lounge carpet</h1>");
    // 区块标题按元素断言，不在整页 HTML 里搜词（#1101）。
    expect(html).toContain(">Ruling status</h2>");
    // Bad-faith Flag 卡片（#2174）：在裁决与完工证据之间，恰好一张。
    expect(html.split(">Bad-faith flag</h2>").length - 1).toBe(1);
    // 驳回记录卡片（#3670）：恰好一张。
    expect(html.split(">Verdict rejections</h2>").length - 1).toBe(1);
    expect(html).toContain(">Completion evidence</h2>");
    expect(html).toContain(">Location</h2>");
    expect(html).toContain(">Rework</h2>");
    expect(html).toContain(">Variations</h2>");
    expect(html).toContain(">Dispute statement</h2>");
    expect(html).toContain(">Chat history</h2>");
    expect(html).toContain('href="/operator/disputes"');
  });

  it("照片按 <img> 下发 /photos/<ref>：完工证据、打回照片、打回时的旧照片、Dispute 照片", () => {
    const html = renderPage(FULL);

    for (const ref of ["redone-1", "redone-2", "reject-1", "reject-2", "first-1", "first-2", "dispute-1"]) {
      expect(html).toContain(`src="/photos/${ref}"`);
    }
    // 旧完工照片的小标题（打回区块内）。
    expect(html).toContain(">Completion photos at the time of this rejection<");
  });

  it("照片是网格缩略图：每张 <img> 都包在指向同一原图的 <a>（新标签页）里，数量与顺序不变（#1297）", () => {
    const html = renderPage(FULL);

    // 「链接直接包着原图」的缩略图（href 与 src 是同一个 ref）：按页面
    // 顺序抽出来，和 FULL 里各区块的照片逐个比对。
    const thumbnails = [
      ...html.matchAll(
        /<a href="\/photos\/([^"]+)"([^>]*)><img src="\/photos\/\1"([^>]*)>/g,
      ),
    ].map((match) => ({
      ref: match[1]!,
      linkAttrs: match[2]!,
      imgAttrs: match[3]!,
    }));
    const expectedRefs = [
      ...FULL.evidence!.photos,
      ...FULL.rejections.flatMap((rejection) => [
        ...rejection.photos,
        ...rejection.evidencePhotos,
      ]),
      ...FULL.dispute!.photos,
    ].map((photo) => photo.src.slice("/photos/".length));
    expect(expectedRefs).toHaveLength(7);
    expect(thumbnails.map((thumbnail) => thumbnail.ref)).toEqual(expectedRefs);

    // 没有不在链接里的原图：原图 <img> 的总数等于缩略图个数。
    const photoImgs = html.match(/<img\b[^>]*\ssrc="\/photos\//g);
    expect(photoImgs).toHaveLength(thumbnails.length);

    // 方形缩略图；链接在新标签页打开（看完不丢证据页的滚动位置）。
    for (const thumbnail of thumbnails) {
      expect(thumbnail.imgAttrs).toMatch(/\bclass="[^"]*\baspect-square\b/);
      expect(thumbnail.linkAttrs).toContain('target="_blank"');
    }

    // 每个照片容器都是网格：容器开标签紧跟着它的第一个缩略图，FULL 里
    // 非空的照片列表共 5 个（完工证据、第一次打回的两组、第二次打回、Dispute）。
    const containers = [
      ...html.matchAll(/<div class="([^"]*)"><a href="\/photos\//g),
    ].map((match) => match[1]!);
    expect(containers).toHaveLength(5);
    for (const className of containers) {
      expect(className).toMatch(/\bgrid\b/);
    }
  });

  it("说明、打回理由、Dispute 说明与聊天正文都按原文渲染", () => {
    const html = renderPage(FULL);

    expect(html).toContain("Redone as requested.");
    expect(html).toContain("Part of the job is not finished as described, please redo it.");
    expect(html).toContain("Still not right after the redo.");
    expect(html).toContain("Carpet was wet before I arrived, see photos.");
    expect(html).toContain("On my way.");
    expect(html).toContain("Worker 2");
    // 没有译文：不出现「机器翻译」标记和「查看原文」入口（#810）。
    expect(html.match(/>Machine translated</g)).toBeNull();
    expect(html.match(/>Show original</g)).toBeNull();
  });

  // #2805（UAT R4 G5）：说明来自 Requester 第二次打回时填的原因——标注
  // 出现在说明上方（恰好一行），说明与照片照常渲染，空态不再出现。
  it("Dispute 说明 source = requesterRejection：标注在说明上方，说明与照片照常、没有空态", () => {
    const html = renderPage({
      ...FULL,
      dispute: {
        statement: "Tiles still leak along the grout lines.",
        source: "requesterRejection",
        photos: [{ src: "/photos/reject-2" }],
      },
    });

    // 切出说明区块：先断言说明正文存在（否定断言才有定位，#1101）。
    const section = sectionOf(html, "Dispute statement");
    expect(section).toContain(">Tiles still leak along the grout lines.<");
    expect(section).not.toContain(">No dispute record or statement yet.<");
    // 标注按文案键断言且恰好一次，位置在说明正文之前。
    const label = ">Reason the Requester gave when opening the Dispute<";
    expect(section.split(label).length - 1).toBe(1);
    expect(section.indexOf(label)).toBeLessThan(
      section.indexOf(">Tiles still leak along the grout lines.<"),
    );
    expect(section).toContain('src="/photos/reject-2"');
  });

  it("Dispute 说明 source = record：先断言说明存在，Requester 标注不出现", () => {
    const html = renderPage(FULL);

    expect(
      html.split(">Carpet was wet before I arrived, see photos.<").length - 1,
    ).toBe(1);
    expect(html).not.toContain(
      ">Reason the Requester gave when opening the Dispute<",
    );
  });

  it("说明与聊天有译文（#810）：显示译文、带「机器翻译」标记，原文收进展开区，各恰好一次", () => {
    const html = renderPage({
      ...FULL,
      dispute: {
        ...FULL.dispute!,
        translatedStatement: "我到之前地毯是湿的，见照片。",
      },
      chat: [{ ...FULL.chat[0]!, translated: "[zh-CN] On my way." }],
    });

    // 译文按元素各渲染一次（不在整页 HTML 里搜词，#1101）。
    expect(html.match(/>我到之前地毯是湿的，见照片。</g)).toHaveLength(1);
    expect(html.match(/>\[zh-CN\] On my way\.</g)).toHaveLength(1);
    // 「机器翻译」标记、「查看原文」入口：说明与聊天各一个，共两个。
    expect(html.match(/>Machine translated</g)).toHaveLength(2);
    expect(html.match(/>Show original</g)).toHaveLength(2);
    // 原文仍在 <details> 里各一次（TranslatedText 收起时浏览器折叠，SSR 输出齐全）。
    expect(html.match(/>Carpet was wet before I arrived, see photos.</g)).toHaveLength(1);
    expect(html.match(/>On my way.</g)).toHaveLength(1);
  });

  // 多行 Dispute 说明（#1375）：说明区块里承载文本的 <p> 原样带 \n 且有
  // whitespace-pre-line（去掉 class 就变红）；先断言文本在整页恰好一次。
  it("Dispute 说明多行、没有译文：说明区块里原文按分行渲染（whitespace-pre-line + \\n）", () => {
    const html = renderPage({
      ...FULL,
      dispute: { ...FULL.dispute!, statement: "Line one\nLine two" },
    });

    expect(html.split("Line one\nLine two").length - 1).toBe(1);
    const section = sectionOf(html, "Dispute statement");
    expect(section).toContain(
      '<p class="whitespace-pre-line">Line one\nLine two</p>',
    );
  });

  it("Dispute 说明多行、有译文（zh-CN）：译文与展开区里的原文都按分行渲染", () => {
    const html = renderPage({
      ...FULL,
      lang: "zh-CN",
      dispute: {
        ...FULL.dispute!,
        statement: "Line one\nLine two",
        translatedStatement: "第一行\n第二行",
      },
    });

    expect(html.split("第一行\n第二行").length - 1).toBe(1);
    expect(html.split("Line one\nLine two").length - 1).toBe(1);
    const section = sectionOf(html, "Dispute 说明");
    expect(section).toContain(
      '<p class="whitespace-pre-line">第一行\n第二行</p>',
    );
    const details = section.slice(section.indexOf("<details"));
    expect(details).toContain(
      '<p class="mt-1 whitespace-pre-line">Line one\nLine two</p>',
    );
  });

  it("Variation 显示金额、状态名与说明", () => {
    const html = renderPage(FULL);

    expect(html).toContain(">$50.00<");
    // common.status 没有 pending / approved，状态名用页面自己的键。
    expect(html).toContain(">Approved<");
    expect(html).toContain("Extra dehumidifier needed.");
  });

  // expiredUnpaid（#3760）：已批准但回应窗口内未付款的终态，文案与
  // 「已拒绝」区分；rejected 的文案不变。
  it("Variation expiredUnpaid 显示 Expired (unpaid)，rejected 仍是 Rejected", () => {
    const html = renderPage({
      ...FULL,
      variations: [
        { ...FULL.variations[0], status: "rejected" },
        { ...FULL.variations[0], status: "expiredUnpaid", amount: "$30.00" },
      ],
    });

    // 先断言 Variation 区块存在且新状态那行在（否定断言才有定位，#1101）。
    const section = sectionOf(html, "Variations");
    expect(section).toContain(">$30.00<");
    expect(section.split(">Expired (unpaid)<").length - 1).toBe(1);
    expect(section.split(">Rejected<").length - 1).toBe(1);
  });

  it("有数据时六个空态都不出现（先断言目标存在，断言才有定位）", () => {
    const html = renderPage(FULL);

    // 先证明页面确实渲染了空态容器之外的数据（图片、金额），否定断言才有效。
    expect(html).toContain('src="/photos/redone-1"');
    // 定位区块存在且唯一（#1523），里面的两行都有定位。
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    expect(html).not.toContain(">Location not provided<");
    expect(html).not.toContain(">No completion evidence submitted yet.<");
    expect(html).not.toContain(
      ">No Rework has been ordered for this assignment.<",
    );
    expect(html).not.toContain(">No variations on this assignment.<");
    expect(html).not.toContain(">No dispute record or statement yet.<");
    expect(html).not.toContain(">No messages in this assignment.<");
    // Bad-faith Flag 有一条记录（#2174）：空态文案不出现。
    expect(html).not.toContain(">No flag or revocation records.<");
    // Verdict rejections 有两条记录（#3670）：空态文案不出现。
    expect(html).not.toContain(">No verdict rejections.<");
  });

  it("全空：七个空态按元素出现，没有照片、金额与消息", () => {
    const html = renderPage(emptyData("en"));

    expect(html).toContain(">No completion evidence submitted yet.<");
    // Bad-faith Flag 从没被标记过（#2174）：空态文案出现，没有记录表。
    expect(html).toContain(">No flag or revocation records.<");
    // Verdict rejections 从没驳回过（#3670）：空态文案恰好一次，区块里
    // 没有表格（否定断言前先切出区块，空态文案在别处不出现）。
    const vrSection = sectionOf(html, "Verdict rejections");
    expect(vrSection.split(">No verdict rejections.<").length - 1).toBe(1);
    expect(vrSection).not.toContain("<table");
    // 定位两行都没有定位：各显示一次「未提供定位」（#1523）。
    expect(html.split(">Location not provided<").length - 1).toBe(2);
    expect(html).toContain(
      ">No Rework has been ordered for this assignment.<",
    );
    expect(html).toContain(">No variations on this assignment.<");
    expect(html).toContain(">No dispute record or statement yet.<");
    expect(html).toContain(">No messages in this assignment.<");
    expect(html).not.toContain('src="/photos/');
    expect(html).not.toContain(">$50.00<");
  });

  // #2174：Bad-faith Flag 卡片。区块断言先切出卡片范围（从它的 <h2> 到
  // 下一个 <h2>），徽章与记录都按元素数个数，不在整页 HTML 里搜词。
  it("Bad-faith Flag（#2174）：卡片在裁决与完工证据之间，已标记徽章恰好一次，记录表按发生顺序渲染", () => {
    const html = renderPage(FULL);

    // 卡片位置：裁决区块之后、完工证据区块之前。
    expect(html.indexOf(">Ruling status</h2>")).toBeLessThan(
      html.indexOf(">Bad-faith flag</h2>"),
    );
    expect(html.indexOf(">Bad-faith flag</h2>")).toBeLessThan(
      html.indexOf(">Completion evidence</h2>"),
    );
    const section = sectionOf(html, "Bad-faith flag");
    // 当前状态徽章：已标记，恰好一次（与记录行里的动作名 Flag 不同词）。
    expect(section.split(">Flagged<").length - 1).toBe(1);
    // 已标记徽章是 destructive 色调（同 disputed 的风险信号）：文字对了、
    // 状态值传错（配色回落 neutral）也会红。
    expect(section).toContain("bg-destructive-soft");
    // 徽章外层包一层 self-start（#2174 review）：不被 flex-col 容器的默认
    // stretch 拉成整行宽，保持和页首状态徽章一样的胶囊宽度。
    expect(section).toMatch(/<div class="self-start"><span[^>]*>(?:(?!<\/span>).)*>Flagged</s);
    // 记录表四列的表头按 <th> 断言。
    expect(section).toContain(">Action</th>");
    expect(section).toContain(">By</th>");
    expect(section).toContain(">Time</th>");
    expect(section).toContain(">Reason</th>");
    // 一条 flag 记录：动作、操作人、时间与理由原文各一个单元格。
    expect(section).toContain(">Flag</td>");
    expect(section).toContain(">Operator 2</td>");
    expect(section).toContain(">14 Dec, 13:30</td>");
    expect(
      section.split(">Keeps rejecting finished work to dodge payment</td>")
        .length - 1,
    ).toBe(1);
    // 记录按发生顺序：flag 行在 revoke 行之前（这里只有一条，撤销场景另测）。
    expect(section).not.toContain(">Revoke</td>");
    // 被标记时卡片里出撤销表单（#1324 拆 3/3）：固定 intent、单行理由
    // Input、提交按钮；理由框不加 required（空理由让 action 回 400）。
    expect(section).toMatch(/<input type="hidden" name="intent" value="revokeBadFaith"/);
    expect(section).toContain(">Revoke this flag</p>");
    expect(section).toContain(">Reason for revocation</label>");
    expect(section).toMatch(/<input[^>]*name="badFaithReason"/);
    expect(section).toMatch(/maxLength="500"[^>]*name="badFaithReason"/);
    expect(section).not.toMatch(/<textarea[^>]*name="badFaithReason"/);
    expect(section).toContain(">Revoke flag</button>");
    // 没在标记态才有的冲突与成功提示。
    expect(section).not.toContain("nothing to revoke");
    expect(section).not.toContain('role="status"');
  });

  // #3670：驳回记录卡片。区块断言先切出卡片范围（从它的 <h2> 到下一个
  // <h2>），单元格按固定值与出现位置断言（写法同上面的 Bad-faith 卡片）。
  it("Verdict rejections（#3670）：卡片在 Bad-faith 与完工证据之间，两行按发生顺序渲染，六列表头齐全（含「原因」，#3815）", () => {
    const html = renderPage(FULL);

    // 卡片位置：Bad-faith 之后、完工证据之前。
    expect(html.indexOf(">Bad-faith flag</h2>")).toBeLessThan(
      html.indexOf(">Verdict rejections</h2>"),
    );
    expect(html.indexOf(">Verdict rejections</h2>")).toBeLessThan(
      html.indexOf(">Completion evidence</h2>"),
    );
    const section = sectionOf(html, "Verdict rejections");
    // 六列表头按 <th> 断言，顺序照列定义（原因排在最后）：数一遍 <th>，
    // 列被挪位、漏掉或多出来都会红（带空白匹配：<thead> 也以 <th 开头）。
    expect(section.match(/<th\s/g)).toHaveLength(6);
    expect(section).toContain(">Rejected by</th>");
    expect(section).toContain(">Rejected at</th>");
    expect(section).toContain(">Rejected ruling</th>");
    expect(section).toContain(">Submitted by</th>");
    expect(section).toContain(">Submitted at</th>");
    // 「Reason」表头只在驳回记录卡片里数：同页 Bad-faith 表也有同名的
    // Reason 列（#3673 拆 3 的坑），不限定卡片会数成两个。
    expect(section.split(">Reason</th>").length - 1).toBe(1);
    // 第一行（先发生的 split 40%）：驳回人、驳回时间、被驳回裁决（种类
    // 与比例共用裁决文案）、提交人、提交时间。
    expect(section).toContain(">Operator 2</td>");
    expect(section).toContain(">14 Dec, 13:45</td>");
    expect(section).toContain(">Split by percentage · Worker share 40%</td>");
    expect(section).toContain(">14 Dec, 13:30</td>");
    // 第二行（后发生的 payWorker，没有比例）。
    expect(section).toContain(">Operator 3</td>");
    expect(section).toContain(">14 Dec, 14:15</td>");
    expect(section).toContain(">Pay worker in full</td>");
    expect(section).toContain(">14 Dec, 14:00</td>");
    // 提交人两行都是 Operator 1：各一个单元格（裁决区块的同一名字在
    // <dd> 里，不进 td 计数）。
    expect(section.split(">Operator 1</td>").length - 1).toBe(2);
    // 记录按发生顺序：split 行在 payWorker 行之前（seq 升序下发）。
    expect(section.indexOf(">Split by percentage")).toBeLessThan(
      section.indexOf(">Pay worker in full</td>"),
    );
    // 空态文案在有数据时不出现。
    expect(section).not.toContain(">No verdict rejections.<");
  });

  // #3673 拆 3（#3815）：驳回记录的「原因」列。按行断言——原因文本和
  // 空值文案各在自己的行里，不串行；先断言行数，再做单元格断言（#1101）。
  it("驳回记录的原因列（#3815）：带原因的留痕显示原文（截断 + title 全文），没有原因的旧留痕显示完整的空值文案", () => {
    const html = renderPage(FULL);
    const section = sectionOf(html, "Verdict rejections");
    const rows = section.slice(section.indexOf("<tbody")).split("<tr").slice(1);
    expect(rows).toHaveLength(2);
    /** 一行的单元格：split 后第一段是 <tr …>，其余每段一个 <td…>。 */
    const cellsOf = (row: string) => row.split("<td").slice(1);

    // 第一行（带原因）：六个单元格，第六格是原因原文，套在截断层里，
    // title 是完整原因（截断后悬停看全文）。
    const withReason = cellsOf(rows[0]!);
    expect(withReason).toHaveLength(6);
    expect(withReason[5]).toContain(
      ">Split share does not match the photos</span></td>",
    );
    expect(withReason[5]).toContain(
      'title="Split share does not match the photos"',
    );
    expect(withReason[5]).not.toContain("no reason recorded");

    // 第二行（旧留痕，reason 为 null）：第六格是完整的空值文案；空值
    // 不加 title（悬停提示只会重复同一段文字）。
    const withoutReason = cellsOf(rows[1]!);
    expect(withoutReason).toHaveLength(6);
    expect(withoutReason[5]).toContain(
      ">— (no reason recorded)</span></td>",
    );
    expect(withoutReason[5]).not.toContain("title=");
    expect(withoutReason[5]).not.toContain(
      "Split share does not match the photos",
    );

    // 空值文案整张卡片恰好一次（只有一条没有原因的留痕）。
    expect(
      section.split(">— (no reason recorded)</span></td>").length - 1,
    ).toBe(1);
  });

  it("驳回原因里的 HTML 特殊字符被转义（#3815，同 #2213）：< 与 & 按文本显示，title 属性里同样转义", () => {
    const html = renderPage({
      ...FULL,
      verdictRejections: [
        { ...FULL.verdictRejections[0]!, reason: "<script> & friends" },
      ],
    });
    const section = sectionOf(html, "Verdict rejections");
    // renderToStaticMarkup 的转义：& → &amp;，< → &lt;。
    expect(section).toContain("&lt;script&gt; &amp; friends</span></td>");
    expect(section).toContain('title="&lt;script&gt; &amp; friends"');
    expect(section).not.toContain("<script>");
    // 带原因的行不显示空值文案。
    expect(section).not.toContain("no reason recorded");
  });

  it("撤销表单只在标记中出现（#1324 拆 3/3）：已撤销 / 没记录时不渲染", () => {
    for (const data of [revokedFlagData("en"), emptyData("en")]) {
      const html = renderPage(data);
      const section = sectionOf(html, "Bad-faith flag");
      expect(section).not.toContain('value="revokeBadFaith"');
      expect(section).not.toContain(">Revoke this flag</p>");
      expect(section).not.toContain(">Revoke flag</button>");
      expect(section).not.toContain("<form");
    }
  });

  it("撤销成功的提示（#1324 拆 3/3）：带参数且没有表单报错时出 role=status，有表单报错时让位", () => {
    const flagged = { ...FULL, badFaithActive: false, badFaithEvents: revokedFlagData("en").badFaithEvents };
    const quiet = renderPage({ ...flagged, badFaithRevoked: true });
    const section = sectionOf(quiet, "Bad-faith flag");
    expect(section.split('role="status"').length - 1).toBe(1);
    expect(section).toContain(
      "Flag revoked. This requester is no longer flagged.",
    );

    // 参数还在、但这位发单方又处于标记状态（手拼参数，或撤销后被重新
    // 标记）：不出成功提示，免得和「已标记」矛盾（代理验收）。
    const reflagged = sectionOf(
      renderPage({ ...FULL, badFaithRevoked: true }),
      "Bad-faith flag",
    );
    expect(reflagged).not.toContain('role="status"');
    expect(reflagged).not.toContain("Flag revoked.");

    // URL 参数还在、但页面带了一个表单报错（operator 又提交了撤销但
    // 落了 409）：成功提示让位给冲突提示，两个不并排。
    const withActionData = renderPage(
      { ...flagged, badFaithRevoked: true },
      { error: "revokeConflict" },
    );
    const conflictSection = sectionOf(withActionData, "Bad-faith flag");
    expect(conflictSection).not.toContain('role="status"');
    expect(conflictSection).toContain(
      "This requester is no longer flagged, so there is nothing to revoke.",
    );
  });

  it("撤销表单的字段错误归 Bad-faith 卡片（#1324 拆 3/3）：不泄漏进裁决表单，反之亦然", () => {
    // 未裁决 + 已标记：两个表单同页。
    const data = {
      ...submittableData("en"),
      badFaithActive: true,
      badFaithEvents: FULL.badFaithEvents,
    };
    const html = renderPage(data, {
      error: "required",
      echo: { intent: "revokeBadFaith", workerPercent: "", badFaithChecked: false },
    });

    const badFaithSection = sectionOf(html, "Bad-faith flag");
    expect(badFaithSection).toContain("Enter a reason.");
    // 撤销理由框就近报错：整个卡片恰好一处 aria-invalid（Input 上）。
    expect(badFaithSection.split('aria-invalid="true"').length - 1).toBe(1);
    expect(badFaithSection).toMatch(/<input[^>]*name="badFaithReason"/);

    // 裁决表单没有任何理由报错（错误不串门）；勾选框也不被带出来。
    const rulingSection = sectionOf(html, "Ruling status");
    expect(rulingSection).not.toContain("Enter a reason.");
    expect(rulingSection).not.toContain("aria-invalid");
    expect(rulingSection).not.toContain('name="badFaith"');
  });

  it("撤销冲突提示（409）：在卡片层显示，表单已被撤销掉（未标记）也看得到", () => {
    const html = renderPage(revokedFlagData("en"), {
      error: "revokeConflict",
    });
    const section = sectionOf(html, "Bad-faith flag");
    expect(section).toContain(
      "This requester is no longer flagged, so there is nothing to revoke.",
    );
    // 没带 echo：裁决表单（这里本来也没有）与撤销表单都不报字段错。
    expect(section).not.toContain("aria-invalid");
  });

  it("记录理由里的 HTML 特殊字符被转义（#2213）：< 与 & 按文本显示，不进标签", () => {
    const html = renderPage({
      ...FULL,
      badFaithEvents: [
        {
          action: "flag",
          operator: "Operator 2",
          at: "14 Dec, 13:30",
          reason: "<script> & friends",
        },
      ],
    });
    const section = sectionOf(html, "Bad-faith flag");
    // renderToStaticMarkup 的转义：& → &amp;，< → &lt;。
    expect(section).toContain("&lt;script&gt; &amp; friends</td>");
    expect(section).not.toContain("<script>");
  });

  it("Bad-faith Flag（#2174）：标记后撤销——徽章回落「Not flagged」，flag 与 revoke 两行按发生顺序排列", () => {
    const html = renderPage(revokedFlagData("en"));

    const section = sectionOf(html, "Bad-faith flag");
    // 当前状态看最后一条事件：撤销后未标记，徽章恰好一次。
    expect(section.split(">Not flagged<").length - 1).toBe(1);
    expect(section).not.toContain(">Flagged<");
    // 未标记不是风险态：没有 destructive 徽章（记录表里也没有）。
    expect(section).not.toContain("bg-destructive-soft");
    // 两行记录按发生顺序：flag 在前、revoke 在后（存储按 seq 升序返回）。
    expect(section.indexOf(">Flag</td>")).toBeGreaterThan(-1);
    expect(section.indexOf(">Revoke</td>")).toBeGreaterThan(
      section.indexOf(">Flag</td>"),
    );
    expect(section).toContain(">Operator 1</td>");
    expect(
      section.split(">Requester showed delivery photos, flag was mistaken</td>")
        .length - 1,
    ).toBe(1);
    expect(section).not.toContain("<form");
  });

  it("Bad-faith Flag（#2174）：没有记录——只出「Not flagged」徽章与空态文案，没有表格也没有表单", () => {
    const html = renderPage(emptyData("en"));

    const section = sectionOf(html, "Bad-faith flag");
    expect(section.split(">Not flagged<").length - 1).toBe(1);
    // 徽章外层包一层 self-start（#2174 review），不被拉成整行宽。
    expect(section).toMatch(/<div class="self-start"><span[^>]*>(?:(?!<\/span>).)*>Not flagged</s);
    // 未标记不是风险态：没有 destructive 徽章。
    expect(section).not.toContain("bg-destructive-soft");
    // 空态文案在徽章下面，恰好一次；没有 <th>（没渲染记录表）。
    expect(section.split(">No flag or revocation records.<").length - 1).toBe(
      1,
    );
    expect(section).not.toContain("<th");
    expect(section).not.toContain("<table");
    expect(section).not.toContain("<form");
  });

  // #1523：定位区块。先断言区块标题存在且唯一，再把断言限定在区块内。
  it("定位（#1523）：Check-in 与完工各显示坐标（4 位小数）和「Open in Maps」链接，href / target / rel 精确断言", () => {
    const html = renderPage(FULL);
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    // 两行的标签与坐标：Check-in 在前、完工在后。
    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^ class="[^"]*">Check-in<\/dt>/);
    expect(rows[0]).toContain(">-36.8485, 174.7633<");
    expect(rows[1]).toMatch(/^ class="[^"]*">Completion<\/dt>/);
    expect(rows[1]).toContain(">-36.8501, 174.7644<");

    // 链接的期望值手写（不调 mapPointUrl 算）：按坐标搜 Google Maps，
    // 6 位小数；两条链接按行序。静态标记里属性值的 & 序列化成 &amp;。
    const links = [
      ...section.matchAll(/<a href="([^"]+)"([^>]*)>Open in Maps<\/a>/g),
    ];
    expect(links.map((link) => link[1])).toEqual([
      "https://www.google.com/maps/search/?api=1&amp;query=-36.848500,174.763300",
      "https://www.google.com/maps/search/?api=1&amp;query=-36.850100,174.764400",
    ]);
    for (const link of links) {
      expect(link[2]).toContain('target="_blank"');
      expect(link[2]).toContain('rel="noopener noreferrer"');
    }
    // 每行的链接在自己的行里（Check-in 的链接不在完工那一行）。
    expect(rows[0]).toContain("-36.848500,174.763300");
    expect(rows[0]).not.toContain("-36.850100,174.764400");
    expect(rows[1]).toContain("-36.850100,174.764400");
    expect(rows[1]).not.toContain("-36.848500,174.763300");
    // 有定位：区块里没有空态文案。
    expect(section).not.toContain("Location not provided");
  });

  it("定位（#1523）：都没有定位时两行各显示一次「Location not provided」，没有地图链接", () => {
    const html = renderPage(emptyData("en"));
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    // 两个标签都在，各跟一条空态文案。
    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">Check-in</dt>");
    expect(rows[0]).toContain(">Location not provided<");
    expect(rows[1]).toContain(">Completion</dt>");
    expect(rows[1]).toContain(">Location not provided<");
    expect(section.match(/>Location not provided</g)).toHaveLength(2);
    // 没有任何链接（地图链接是区块里唯一的 <a>），也没有坐标文本。
    expect(section).not.toContain("<a ");
    expect(section).not.toContain("google.com/maps");
    expect(section).not.toContain(", 174.");
  });

  it("定位（#1523）：只有 Check-in 定位时一条链接，完工那一行显示「Location not provided」", () => {
    const html = renderPage({
      ...emptyData("en"),
      location: {
        checkIn: {
          lat: -36.8485,
          lng: 174.7633,
          mapUrl: "https://www.google.com/maps/search/?api=1&query=-36.848500,174.763300",
        },
        completion: null,
      },
    });
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">-36.8485, 174.7633<");
    expect(rows[0]).toContain(">Open in Maps</a>");
    expect(rows[0]).not.toContain("Location not provided");
    expect(rows[1]).toContain(">Location not provided<");
    expect(rows[1]).not.toContain("<a ");
    expect(section.match(/>Open in Maps<\/a>/g)).toHaveLength(1);
    expect(section.match(/>Location not provided</g)).toHaveLength(1);
  });

  it("定位（#1523）：只有完工定位时同理，链接指向完工坐标", () => {
    const html = renderPage({
      ...emptyData("en"),
      location: {
        checkIn: null,
        completion: {
          lat: -36.8501,
          lng: 174.7644,
          mapUrl: "https://www.google.com/maps/search/?api=1&query=-36.850100,174.764400",
        },
      },
    });
    const section = sectionOf(html, "Location");

    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">Location not provided<");
    expect(rows[0]).not.toContain("<a ");
    expect(rows[1]).toContain(">-36.8501, 174.7644<");
    expect(section).toContain(
      'href="https://www.google.com/maps/search/?api=1&amp;query=-36.850100,174.764400"',
    );
    expect(section.match(/>Open in Maps<\/a>/g)).toHaveLength(1);
  });

  it("定位（#1523）：拼不出地图链接（mapUrl 为 null）时只显示坐标，不渲染链接", () => {
    const html = renderPage({
      ...emptyData("en"),
      location: {
        checkIn: { lat: 999, lng: 174.7633, mapUrl: null },
        completion: null,
      },
    });
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    expect(section).toContain(">999.0000, 174.7633<");
    expect(section).not.toContain("<a ");
    expect(section).not.toContain("Open in Maps");
    // 完工那一行仍显示空态。
    expect(section.match(/>Location not provided</g)).toHaveLength(1);
  });

  // #3325 第 7 项（3/4）：定位已按保留期清理的两种口径——有距离档显示
  // 档位组合文案、unavailable 显示「定位已按保留期清理」；档位键没有
  //（Worker 从未提供，或未清理）仍是「未提供定位」。断言按行切（<dt>
  // 到行尾）：「定位已按保留期清理」是档位文案的子串，整页搜词分不出
  // 两种口径；">文案<" 要求文本节点以文案开头，正好排除子串误配。
  it("定位（#3337）：已清理显示距离档或「定位已按保留期清理」，从未提供仍是「未提供定位」（zh-CN）", () => {
    const html = renderPage({
      ...emptyData("zh-CN"),
      locationCheck: {
        checkIn: { kind: "purgedBand", band: "within500m" },
        completion: { kind: "purged" },
      },
    });
    expect(html.split(">定位</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "定位");
    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    // 有距离档：到场签到行显示档位组合文案，不是「未提供定位」。
    expect(rows[0]).toContain(">到场签到</dt>");
    expect(rows[0]).toContain(">500 米内（定位已按保留期清理）<");
    expect(rows[0]).not.toContain(">未提供定位<");
    // unavailable：完工行只显示「定位已按保留期清理」，不带档位。
    expect(rows[1]).toContain(">完工</dt>");
    expect(rows[1]).toContain(">定位已按保留期清理<");
    expect(rows[1]).not.toContain(">未提供定位<");
    expect(rows[1]).not.toContain("500 米内");
    // 没有坐标文本，也没有地图链接。
    expect(section).not.toContain("<a ");
    expect(section).not.toContain(", 174.");

    // 档位键没有（completion 从未提供定位）：那一行回落「未提供定位」，
    // 不误显示成「已按保留期清理」。
    const never = renderPage({
      ...emptyData("zh-CN"),
      locationCheck: {
        checkIn: { kind: "purgedBand", band: "beyond2km" },
        completion: { kind: "noLocation" },
      },
    });
    const neverSection = sectionOf(never, "定位");
    const neverRows = neverSection.split("<dt").slice(1);
    expect(neverRows).toHaveLength(2);
    expect(neverRows[0]).toContain(">2 公里以上（定位已按保留期清理）<");
    expect(neverRows[1]).toContain(">未提供定位<");
    expect(neverRows[1]).not.toContain(">定位已按保留期清理<");
  });

  it("定位（#3337）：已清理显示距离档或「Location purged per retention policy」，从未提供仍是「Location not provided」（en）", () => {
    const html = renderPage({
      ...emptyData("en"),
      locationCheck: {
        checkIn: { kind: "purgedBand", band: "500mTo2km" },
        completion: { kind: "purged" },
      },
    });
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");
    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">Check-in</dt>");
    expect(rows[0]).toContain(
      ">500 m–2 km (location purged per retention policy)<",
    );
    expect(rows[0]).not.toContain(">Location not provided<");
    expect(rows[1]).toContain(">Completion</dt>");
    expect(rows[1]).toContain(">Location purged per retention policy<");
    expect(rows[1]).not.toContain(">Location not provided<");
    expect(rows[1]).not.toContain("500 m–2 km");
    expect(section).not.toContain("<a ");
    expect(section).not.toContain(", 174.");

    const never = renderPage({
      ...emptyData("en"),
      locationCheck: {
        checkIn: { kind: "purged" },
        completion: { kind: "noLocation" },
      },
    });
    const neverSection = sectionOf(never, "Location");
    const neverRows = neverSection.split("<dt").slice(1);
    expect(neverRows).toHaveLength(2);
    expect(neverRows[0]).toContain(
      ">Location purged per retention policy<",
    );
    expect(neverRows[1]).toContain(">Location not provided<");
    expect(neverRows[1]).not.toContain(
      ">Location purged per retention policy<",
    );
  });

  // 定位核对（#1902，ADR 0017）：两行各显示 loader 下发的距离与标记，
  // 判定本身在 app/core/location-check.test.ts 与
  // app/operator/dispute-evidence.test.ts，这里只断言渲染。
  const pointOf = (lat: number, lng: number) => ({
    lat,
    lng,
    mapUrl: `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`,
  });

  it("定位核对（#1902）：两行显示精确距离，超 500 米的一行加 Location Mismatch 标记（en）", () => {
    const html = renderPage({
      ...emptyData("en"),
      location: {
        checkIn: pointOf(-36.8485, 174.7633),
        completion: pointOf(-36.8501, 174.7644),
      },
      locationCheck: {
        checkIn: { kind: "exact", meters: 320, mismatch: false },
        completion: { kind: "exact", meters: 1200, mismatch: true },
      },
    });
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    // 距离按行显示在各自 <dt> 后（满 1 km 换一位小数的公里）。
    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">320 m away<");
    expect(rows[0]).not.toContain("Location Mismatch");
    expect(rows[1]).toContain(">1.2 km away<");
    // 标记是徽章（warning 色的 span），恰好一条（只在完工那一行）。
    expect(section.match(/>Location Mismatch<\/span>/g)).toHaveLength(1);
    // 坐标与「Open in Maps」链接不受影响。
    expect(rows[0]).toContain(">-36.8485, 174.7633<");
    expect(section.match(/>Open in Maps<\/a>/g)).toHaveLength(2);
  });

  it("定位核对（#1902）：zh-CN 显示「相距 X 米 / X 公里」与「定位偏离」，不出现英文 Location Mismatch", () => {
    const html = renderPage({
      ...emptyData("zh-CN"),
      location: {
        checkIn: pointOf(-36.8485, 174.7633),
        completion: pointOf(-36.8501, 174.7644),
      },
      locationCheck: {
        checkIn: { kind: "exact", meters: 320, mismatch: false },
        completion: { kind: "exact", meters: 1200, mismatch: true },
      },
    });
    expect(html.split(">定位</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "定位");

    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">相距 320 米<");
    expect(rows[1]).toContain(">相距 1.2 公里<");
    expect(section.match(/>定位偏离<\/span>/g)).toHaveLength(1);
    expect(section).not.toContain("Location Mismatch");
    expect(section).not.toContain("m away");
  });

  it("定位核对（#1902）：没有精确坐标显示按城区的估算，unknown 只显示坐标（en）", () => {
    const html = renderPage({
      ...emptyData("en"),
      location: {
        checkIn: pointOf(-36.8485, 174.7633),
        completion: pointOf(-36.8501, 174.7644),
      },
      locationCheck: {
        checkIn: { kind: "estimate", km: 8 },
        completion: { kind: "unknown" },
      },
    });
    expect(html.split(">Location</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Location");

    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    // 估算行显示「about X km (estimated by suburb)」（<1 经 HTML 转义），
    // 估算永不加标记。
    expect(rows[0]).toContain(">about 8 km (estimated by suburb)<");
    // unknown 只显示坐标，没有距离行。
    expect(rows[1]).toContain(">-36.8501, 174.7644<");
    expect(rows[1]).not.toContain("km away");
    expect(section).not.toContain("Location Mismatch");
    expect(section.match(/ km away</g)).toBeNull();
  });

  it("定位核对（#1902）：zh-CN 的估算显示「约 X 公里（按城区估算）」，不足 1 km 是「<1」", () => {
    const html = renderPage({
      ...emptyData("zh-CN"),
      location: {
        checkIn: pointOf(-36.8485, 174.7633),
        completion: pointOf(-36.8501, 174.7644),
      },
      locationCheck: {
        checkIn: { kind: "estimate", km: 8 },
        completion: { kind: "estimate", km: "<1" },
      },
    });
    expect(html.split(">定位</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "定位");

    const rows = section.split("<dt").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(">约 8 公里（按城区估算）<");
    expect(rows[1]).toContain(">约 &lt;1 公里（按城区估算）<");
    expect(section).not.toContain("定位偏离");
    expect(section).not.toContain("Location Mismatch");
  });

  it("定位核对（#1902）：noLocation 沿用「未提供定位」不重复显示（zh-CN）", () => {
    const html = renderPage(emptyData("zh-CN"));
    expect(html.split(">定位</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "定位");

    // 两行各一条空态文案：核对结果不再补第二条（先断言目标在，#1101）。
    expect(section.match(/>未提供定位</g)).toHaveLength(2);
    expect(section).not.toContain("相距");
    expect(section).not.toContain("约 ");
  });

  /** 页首 Assignment 状态徽章：紧跟在 assignmentId 小字前的那个
   *  span.rounded-full（Bad-faith 区块另有自己的胶囊，不能混进来）。 */
  function statusBadges(html: string, assignmentId: string): string[] {
    const pattern = new RegExp(
      `<span class="[^"]*rounded-full[^"]*">(?:(?!<span)[\\s\\S])*?</span><span class="text-xs text-muted-foreground">${assignmentId}</span>`,
      "g",
    );
    return html.match(pattern) ?? [];
  }

  function badgeText(badge: string): string {
    return badge
      .replace(/<span class="text-xs[\s\S]*$/, "")
      .replace(/<[^>]+>/g, "");
  }

  it("已结案（ruling.status 为 resolved，Assignment 仍是 disputed）：状态徽章显示 Resolved、neutral 底（bg-muted）（#2165）", () => {
    expect(FULL.status).toBe("disputed");
    expect(FULL.ruling.status).toBe("resolved");
    const html = renderPage(FULL);

    const badge = statusBadges(html, FULL.assignmentId);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("Resolved");
    expect(badge[0]).toContain("bg-muted");
  });

  it("已结案（zh-CN）：状态徽章显示「已结案」（#2165）", () => {
    const data = { ...FULL, lang: "zh-CN" as const };
    const html = renderPage(data);

    const badge = statusBadges(html, data.assignmentId);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("已结案");
    expect(badge[0]).toContain("bg-muted");
  });

  it("待财务确认（pendingFinance）：状态徽章仍显示 In dispute（#2165）", () => {
    const data = pendingFinanceData("en", true);
    const html = renderPage(data);

    const badge = statusBadges(html, data.assignmentId);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("In dispute");
    expect(badge[0]).not.toContain("bg-muted");
  });

  it("可提交裁决（未裁决）：状态徽章仍显示 In dispute（#2165）", () => {
    const data = submittableData("en");
    const html = renderPage(data);

    const badge = statusBadges(html, data.assignmentId);
    expect(badge).toHaveLength(1);
    expect(badgeText(badge[0]!)).toBe("In dispute");
    expect(badge[0]).not.toContain("bg-muted");
  });
});

describe("裁决状态区块（#1212，只读）", () => {
  it("已结案：状态名与提交 / 确认的人、时间按 <dt>/<dd> 渲染", () => {
    const html = renderPage(FULL);
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Resolved</p>");
    expect(section).toMatch(/<dt[^>]*>Submitted by<\/dt>/);
    expect(section).toMatch(/<dd[^>]*>Operator 1<\/dd>/);
    expect(section).toMatch(/<dt[^>]*>Confirmed by<\/dt>/);
    expect(section).toMatch(/<dd[^>]*>14 Dec, 15:00<\/dd>/);
    // 提交人与确认人是同一人：两行都是 Operator 1。
    expect(section.match(/<dd[^>]*>Operator 1<\/dd>/g)).toHaveLength(2);
  });

  it("待财务确认：显示提交人与提交时间，确认人、确认时间显示「—」", () => {
    const html = renderPage({
      ...FULL,
      ruling: {
        status: "pendingFinance",
        reworkOrdered: false,
        submittedBy: "Operator 2",
        submittedAt: "14 Dec, 13:30",
        confirmedBy: null,
        confirmedAt: null,
        escalatedBy: null,
        escalatedAt: null,
        verdictKind: null,
        workerBps: null,
        submittedAtIso: "2026-12-14T13:30:00.000Z",
      },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(section).toMatch(/<dd[^>]*>Operator 2<\/dd>/);
    expect(section).toMatch(/<dd[^>]*>14 Dec, 13:30<\/dd>/);
    expect(section.match(/<dd[^>]*>—<\/dd>/g)).toHaveLength(2);
    expect(section.match(/<dd[^>]*>Operator 1<\/dd>/g)).toBeNull();
  });

  it("已要求 Rework（zh-CN）：提交人是打回留痕（运营 1），确认行显示「—」", () => {
    const html = renderPage({
      ...FULL,
      lang: "zh-CN",
      ruling: {
        status: "reworkOrdered",
        reworkOrdered: true,
        submittedBy: "运营 1",
        submittedAt: "2026年12月14日 14:30",
        confirmedBy: null,
        confirmedAt: null,
        escalatedBy: null,
        escalatedAt: null,
        verdictKind: null,
        workerBps: null,
        submittedAtIso: null,
      },
    });
    const section = sectionOf(html, "裁决状态");

    expect(section).toContain(">已要求返工</p>");
    expect(section).toMatch(/<dt[^>]*>提交人<\/dt>/);
    expect(section).toMatch(/<dd[^>]*>运营 1<\/dd>/);
    expect(section).toMatch(/<dt[^>]*>确认人<\/dt>/);
    expect(section.match(/<dd[^>]*>—<\/dd>/g)).toHaveLength(2);
  });

  it("未裁决（zh-CN）：只渲染状态名，不渲染提交 / 确认行（先断言状态名存在且唯一）", () => {
    const html = renderPage(emptyData("zh-CN"));
    const section = sectionOf(html, "裁决状态");

    expect(section.match(/>未裁决</g)).toHaveLength(1);
    expect(section).not.toContain("<dl");
    expect(section).not.toContain("提交人");
    expect(section).not.toContain("确认人");
  });
});

// 交终裁留痕（#1350）：escalate 写过留痕时单独渲染「Escalated by /
// Escalated at」两行（不能放进下面的 <dl>——那个只在 status !== "none"
// 时出现，而 escalate 之后状态正是 none）；没留痕（两次打回、老数据）
// 整块不渲染，不占「—」空位。
describe("交终裁留痕（#1350）", () => {
  it("有 escalatedAt：单独渲染两行，<dt> 各恰好 1 个、<dd> 内容对（en）", () => {
    const html = renderPage(escalatedData("en"));
    const section = sectionOf(html, "Ruling status");

    expect(section.match(/<dt[^>]*>Escalated by<\/dt>/g)).toHaveLength(1);
    expect(section.match(/<dt[^>]*>Escalated at<\/dt>/g)).toHaveLength(1);
    expect(section).toMatch(/<dd[^>]*>Requester 1<\/dd>/);
    expect(section).toMatch(/<dd[^>]*>14 Dec, 16:05<\/dd>/);
  });

  it("zh-CN：<dt> 用「交终裁人」「交终裁时间」", () => {
    const html = renderPage({
      ...escalatedData("zh-CN"),
      ruling: {
        ...escalatedData("zh-CN").ruling,
        escalatedBy: "发单方 1",
        escalatedAt: "2026年12月14日 16:05",
      },
    });
    const section = sectionOf(html, "裁决状态");

    expect(section.match(/<dt[^>]*>交终裁人<\/dt>/g)).toHaveLength(1);
    expect(section.match(/<dt[^>]*>交终裁时间<\/dt>/g)).toHaveLength(1);
    expect(section).toMatch(/<dd[^>]*>发单方 1<\/dd>/);
    expect(section).toMatch(/<dd[^>]*>2026年12月14日 16:05<\/dd>/);
  });

  it("escalate 后仍未裁决：交终裁提示与两行同时出现，没有返工超时提示", () => {
    const html = renderPage(escalatedData("en"));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Not ruled</p>");
    // #2398：交终裁提示恰好一条，且与返工超时提示互斥不同现。
    expect(
      section.split("A Rework was ordered for this dispute").length - 1,
    ).toBe(1);
    expect(section).not.toContain(
      "The Rework deadline passed without resubmission",
    );
    expect(section.match(/<dt[^>]*>Escalated by<\/dt>/g)).toHaveLength(1);
  });

  it("结案后留痕不清空：两行仍渲染（两种提示都随 Assignment 离开 disputed 消失）", () => {
    const html = renderPage({
      ...escalatedData("en"),
      // 结案后 Assignment 已离开 disputed（提示以它为准，#1294）；
      canSubmitVerdict: false,
      status: "accepted",
      ruling: {
        ...escalatedData("en").ruling,
        status: "resolved",
        submittedBy: "Operator 2",
        submittedAt: "14 Dec, 17:00",
        confirmedBy: "Operator 1",
        confirmedAt: "14 Dec, 18:00",
        verdictKind: "payWorker",
      },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Resolved</p>");
    expect(section).not.toContain("A Rework was ordered for this dispute");
    expect(section.match(/<dt[^>]*>Escalated by<\/dt>/g)).toHaveLength(1);
    expect(section.match(/<dd[^>]*>Requester 1<\/dd>/g)).toHaveLength(1);
  });

  it("两次打回自动进 Dispute（没下过 Rework）：裁决区存在但不渲染这两行，也没有「—」空位", () => {
    const html = renderPage(submittableData("en"));
    const section = sectionOf(html, "Ruling status");

    // 先断言裁决区存在且唯一，否定断言才有定位（#1101）。
    expect(html.split(">Ruling status</h2>").length - 1).toBe(1);
    expect(section).toContain(">Not ruled</p>");
    expect(section).not.toContain("Escalated by");
    expect(section).not.toContain("Escalated at");
    // 没值整块不渲染：不出现「—」占位（#1293 的空位计数不受影响）。
    expect(section.match(/<dd[^>]*>—<\/dd>/g)).toBeNull();
  });

  // #2398：escalatedAt 为空的单子（返工超时自动退回；#1349 之前没写
  // 留痕的老 escalate 数据同形）整块不渲染这两行，改显示返工超时提示、
  // 不显示交终裁提示。
  it("escalatedAt 为空（返工超时退回 / 老数据）：渲染返工超时提示，不渲染这两行与交终裁提示", () => {
    const html = renderPage(reworkExpiredData("en"));
    const section = sectionOf(html, "Ruling status");

    expect(html.split(">Ruling status</h2>").length - 1).toBe(1);
    expect(section).toContain(">Not ruled</p>");
    // 两条提示互斥：先断言返工超时提示恰好一条，否定交终裁提示才有定位。
    expect(
      section.split(
        "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
      ).length - 1,
    ).toBe(1);
    expect(section).not.toContain("A Rework was ordered for this dispute");
    expect(section).not.toContain("Escalated by");
    expect(section).not.toContain("Escalated at");
    expect(section.match(/<dd[^>]*>—<\/dd>/g)).toBeNull();
  });

  // zh-CN 同口径：返工超时提示用「返工期限已过，已退回运营终裁」。
  it("escalatedAt 为空（zh-CN）：渲染返工超时提示，不渲染交终裁提示", () => {
    const html = renderPage(reworkExpiredData("zh-CN"));
    const section = sectionOf(html, "裁决状态");

    expect(section).toContain(">未裁决</p>");
    expect(
      section.split("返工期限已过，已退回运营终裁。").length - 1,
    ).toBe(1);
    expect(section).not.toContain("这单 Dispute 曾被要求返工");
    expect(section).not.toContain("交终裁人");
  });
});

describe("裁决内容与资金类裁决表单（#1293）", () => {
  // 裁决内容行：提交过裁决的两种状态（待确认 / 已结案）显示裁的是什么。
  it("已结案（全付 Worker）：裁决内容行显示「Pay worker in full」", () => {
    const html = renderPage(FULL);
    const section = sectionOf(html, "Ruling status");

    expect(section).toMatch(/<dt[^>]*>Ruling<\/dt>/);
    expect(section).toMatch(/<dd[^>]*>Pay worker in full<\/dd>/);
  });

  it("拆分裁决（zh-CN）：裁决内容显示比例（12.34%）", () => {
    const html = renderPage({
      ...FULL,
      lang: "zh-CN",
      ruling: {
        status: "pendingFinance",
        reworkOrdered: false,
        submittedBy: "运营 2",
        submittedAt: "2026年12月14日 13:30",
        confirmedBy: null,
        confirmedAt: null,
        escalatedBy: null,
        escalatedAt: null,
        verdictKind: "split",
        workerBps: 1_234,
        submittedAtIso: "2026-12-14T13:30:00.000Z",
      },
    });
    const section = sectionOf(html, "裁决状态");

    expect(section).toMatch(/<dt[^>]*>裁决内容<\/dt>/);
    expect(section).toContain(">按比例拆分 · 工人份额 12.34%</dd>");
  });

  // #1294、#2398：回 disputed 的单子按 escalatedAt 有无互斥显示两种
  // 提示之一，都不看裁决状态——资金裁决提交后待确认期间提示不消失；
  // 两次打回进 Dispute 的单子（没下过 Rework）两种都不显示。
  it("escalate 回 disputed：交终裁提示出现、返工超时提示不存在，资金类表单在；待确认期间提示也不消失", () => {
    const base = escalatedData("en");

    // 仍未裁决：交终裁提示 + 资金类表单（没有 Rework 选项，下面单独断言）。
    const html = renderPage(base);
    const section = sectionOf(html, "Ruling status");
    expect(section).toContain(">Not ruled</p>");
    expect(
      section.split("A Rework was ordered for this dispute").length - 1,
    ).toBe(1);
    expect(section).not.toContain(
      "The Rework deadline passed without resubmission",
    );
    expect(section).toContain(">Pay worker in full</span>");

    // 已提交资金裁决、待财务确认：状态名变，提示不消失。
    const pending = renderPage({
      ...base,
      canSubmitVerdict: false,
      ruling: {
        ...base.ruling,
        status: "pendingFinance",
        submittedBy: "Operator 2",
        submittedAt: "14 Dec, 13:30",
      },
    });
    const pendingSection = sectionOf(pending, "Ruling status");
    expect(pendingSection).toContain(">Pending finance confirmation</p>");
    expect(
      pendingSection.split("A Rework was ordered for this dispute").length - 1,
    ).toBe(1);
  });

  it("返工超时退回 disputed：返工超时提示出现、交终裁提示不存在，资金类表单照常在；待确认期间提示也不消失", () => {
    const base = reworkExpiredData("en");

    // 仍未裁决：返工超时提示 + 资金类表单照常出现（没有 Rework 选项）。
    const html = renderPage(base);
    const section = sectionOf(html, "Ruling status");
    expect(section).toContain(">Not ruled</p>");
    expect(
      section.split(
        "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
      ).length - 1,
    ).toBe(1);
    expect(section).not.toContain("A Rework was ordered for this dispute");
    expect(section).toContain(">Pay worker in full</span>");

    // 已提交资金裁决、待财务确认：状态名变，提示不消失。
    const pending = renderPage({
      ...base,
      canSubmitVerdict: false,
      ruling: {
        ...base.ruling,
        status: "pendingFinance",
        submittedBy: "Operator 2",
        submittedAt: "14 Dec, 13:30",
      },
    });
    const pendingSection = sectionOf(pending, "Ruling status");
    expect(pendingSection).toContain(">Pending finance confirmation</p>");
    expect(
      pendingSection.split(
        "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
      ).length - 1,
    ).toBe(1);
  });

  it("两次打回自动进 Dispute（没下过 Rework）：不出现提示", () => {
    const html = renderPage(submittableData("en"));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Not ruled</p>");
    // 先断言裁决区唯一，两种提示都不显示（否定断言才有定位，#1101）。
    expect(html.split(">Ruling status</h2>").length - 1).toBe(1);
    expect(section).not.toContain("A Rework was ordered for this dispute");
    expect(section).not.toContain(
      "The Rework deadline passed without resubmission",
    );
  });

  it("下了 Rework 还在 rejected（返工中，未超时）：两种提示都不出现", () => {
    const base = reworkExpiredData("en");
    const html = renderPage({
      ...base,
      status: "rejected",
      canSubmitVerdict: false,
      splitBase: null,
      // 返工中：状态名是「已要求 Rework」而不是未裁决。
      ruling: { ...base.ruling, status: "reworkOrdered" },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Rework ordered</p>");
    expect(section).not.toContain("A Rework was ordered for this dispute");
    expect(section).not.toContain(
      "The Rework deadline passed without resubmission",
    );
  });

  it("可提交状态：表单出现，三个资金类选项加 Rework 是 required radio，没有默认选中", () => {
    const html = renderPage(submittableData("en"));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Ruling</legend>");
    expect(section).toContain(">Pay worker in full</span>");
    expect(section).toContain(">Refund requester in full</span>");
    expect(section).toContain(">Split by percentage</span>");
    expect(section).toContain(">Order Rework</span>");
    for (const kind of ["payWorker", "refundRequester", "split", "rework"]) {
      expect(section).toMatch(
        new RegExp(`<input type="radio"[^>]*name="intent" value="${kind}"`),
      );
    }
    // 还没选：没有 checked；拆分的百分比字段按需出现（未选时不下发）。
    expect(section).not.toContain("checked=");
    expect(section).not.toContain('name="workerPercent"');
    expect(section).toContain(">Submit ruling</button>");
  });

  it("Rework 已下过（回 disputed，交终裁或超时退回都一样）：只剩三个资金类选项，没有 Rework radio", () => {
    const html = renderPage(reworkExpiredData("en"));
    const section = sectionOf(html, "Ruling status");

    // 先断言表单存在且三个资金类选项齐全（否定断言才有定位，#1101）。
    expect(section).toContain(">Ruling</legend>");
    for (const kind of ["payWorker", "refundRequester", "split"]) {
      expect(section).toMatch(
        new RegExp(`<input type="radio"[^>]*name="intent" value="${kind}"`),
      );
    }
    expect(section).not.toContain('value="rework"');
    expect(section).not.toContain(">Order Rework</span>");
  });

  it("待确认 / 已结案 / 非 disputed 状态：表单不出现（先断言裁决区块存在）", () => {
    for (const data of [
      FULL,
      {
        ...FULL,
        ruling: { ...FULL.ruling, status: "pendingFinance" as const },
      },
      emptyData("en"),
    ]) {
      const html = renderPage(data);
      expect(html).toContain(">Ruling status</h2>");
      expect(html).not.toContain('type="radio"');
      expect(html).not.toContain(">Submit ruling</button>");
    }
  });

  it("拆分基数读不到：即使可提交也不出表单（不拿 undefined 算账）", () => {
    const html = renderPage({ ...submittableData("en"), splitBase: null });

    expect(html).toContain(">Ruling status</h2>");
    expect(html).not.toContain('type="radio"');
  });

  it("选了拆分（409 回填）：百分比保留「30」，预览三行金额按元素出现", () => {
    const html = renderPage(submittableData("en"), {
      error: "conflict",
      echo: { intent: "split", workerPercent: "30" },
    });
    const section = sectionOf(html, "Ruling status");

    // 回填：radio 选中、输入值保留；冲突提示按元素出现（409）。
    expect(section).toMatch(
      /<input type="radio"[^>]*name="intent" checked="" value="split"/,
    );
    expect(section).toMatch(/name="workerPercent"[^>]*value="30"/);
    expect(section).toContain(
      "This dispute has already been confirmed, the ruling was rejected or changed",
    );
    // 冲突提示提到裁决卡片层后只显示一遍（#1295）。
    expect(section.split('role="alert"').length - 1).toBe(1);
    // 预览三行：基数 / Worker / Requester，与确认时落账本同一算式
    //（22000 × 30% → 6600 / 15400）。
    expect(section).toContain(">Split base</dt>");
    expect(section).toContain(">NZ$220.00</dd>");
    expect(section).toContain(">Worker receives</dt>");
    expect(section).toContain(">NZ$66.00</dd>");
    expect(section).toContain(">Refunded to requester</dt>");
    expect(section).toContain(">NZ$154.00</dd>");
  });

  it("百分比不合法（400 回填）：字段错误就近显示且 aria-invalid，不预览金额", () => {
    const html = renderPage(submittableData("en"), {
      error: "invalid_percent",
      echo: { intent: "split", workerPercent: "３０" },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toMatch(/value="３０"/);
    expect(section).toContain('aria-invalid="true"');
    expect(section).toContain(
      "Enter the worker share as a percentage more than 0 and less than 100",
    );
    expect(section).not.toContain(">NZ$");
  });

  it("invalid_kind（400 回填）：表单级 Alert，不回显选中的 radio", () => {
    const html = renderPage(submittableData("en"), {
      error: "invalid_kind",
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain("Choose one of the ruling options.");
    expect(section).not.toContain("checked=");
  });
 
  // 财务确认入口（#1295）：待财务确认时只对 finance 显示。真正的门禁在
  // action 与命令层（非财务 POST intent=confirm 得 403，见同目录
  // .test.ts），这里只锁「看不到入口」与确认弹窗写明的对象与金额。
  // 另一位财务（selfSubmitted=false，#1609）：入口可用、不显示四眼原则的
  // 原因——先断言入口唯一、区块存在，后面的否定断言才不会空过（#1101）。
  // 驳回原因必填（#3814）：初始为空，「驳回裁决」禁用；输入后启用、超长
  // 再禁用是浏览器端状态，由 verdict-rejection-reason.test.ts 的口径函数
  // 与 e2e 锁，这里锁初始标记。
  it("待财务确认 + finance：确认入口可用；驳回入口因原因为空禁用，带原因输入框与 0/500 计数、两行资金去向与两条提示", () => {
    const html = renderPage(pendingFinanceData("en", true));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(section).not.toContain('type="radio"');
    expect(countButtons(section, "Confirm ruling")).toBe(1);
    expect(countDisabledButtons(section, "Confirm ruling")).toBe(0);
    // 驳回（#2397、#3814）：与确认并排的次要按钮，原因必填、初始为空，
    // 所以禁用；提示写明不动钱。
    expect(countButtons(section, "Reject ruling")).toBe(1);
    expect(countDisabledButtons(section, "Reject ruling")).toBe(1);
    expect(section).not.toContain("A ruling you submitted must be confirmed");
    expect(section).toContain(
      "Rejecting returns the dispute to unruled so the operator can submit a new ruling. It does not move money.",
    );
    // 原因输入框（#3814）：恰好一个 textarea、name=reason，本身可编辑。
    // 不设原生 maxlength——浏览器会把超长输入静默截断（#3643）。
    expect(section.split("<textarea").length - 1).toBe(1);
    expect(section).toMatch(/<textarea[^>]*name="reason"/);
    // class 里有 disabled:bg-muted 变体，断言 disabled 属性要连着引号或
    // 结束尖括号。
    expect(section).not.toMatch(/<textarea[^>]*\sdisabled(?:\s|>|=")/);
    expect(section).not.toMatch(/<textarea[^>]*maxlength/i);
    // label、帮助文字与按 trim 后长度计的计数（初始 0/500）；原因为空时
    // 不出超长提示。
    expect(section).toContain(">Rejection reason</label>");
    expect(section).toContain(
      "Required. Single line only — line breaks are not allowed. 0/500 characters",
    );
    expect(section).not.toContain("Shorten the reason before rejecting");
    // 全付 Worker：工人得到基数、发单方 0，与确认时落账本的分录同一算式。
    expect(section).toContain(">Worker receives</dt>");
    expect(section).toContain(">NZ$220.00</dd>");
    expect(section).toContain(">Refunded to requester</dt>");
    expect(section).toContain(">NZ$0.00</dd>");
    expect(section).toContain(
      "Confirming writes this ruling to the ledger and resolves the dispute.",
    );

    // 确认弹窗（关闭态也在标记里）：写明工单、裁决内容与两行金额。
    const dialog = dialogMarkup(html);
    expect(dialog).toContain(
      '>Job: <span class="font-semibold text-foreground">Water-blast exterior walls</span></p>',
    );
    expect(dialog).toContain(
      '>Ruling: <span class="font-semibold text-foreground">Pay worker in full</span></p>',
    );
    expect(dialog).toContain(">Worker receives</dt>");
    expect(dialog).toContain(">NZ$220.00</dd>");
    expect(dialog).toContain(">Refunded to requester</dt>");
    expect(dialog).toContain(">NZ$0.00</dd>");
    expect(countButtons(dialog, "Confirm and resolve")).toBe(1);
    expect(countButtons(dialog, "Cancel")).toBe(1);
  });

  it("待财务确认的拆分裁决：入口与弹窗的金额按比例算（22000 × 30%）", () => {
    const html = renderPage(
      pendingFinanceData("en", true, {
        verdictKind: "split",
        workerBps: 3_000,
      }),
    );
    const section = sectionOf(html, "Ruling status");
    expect(countButtons(section, "Confirm ruling")).toBe(1);
    expect(section).toContain(">Worker receives</dt>");
    expect(section).toContain(">NZ$66.00</dd>");
    expect(section).toContain(">Refunded to requester</dt>");
    expect(section).toContain(">NZ$154.00</dd>");

    const dialog = dialogMarkup(html);
    expect(dialog).toContain(
      '>Ruling: <span class="font-semibold text-foreground">Split by percentage · Worker share 30%</span></p>',
    );
    expect(dialog).toContain(">NZ$66.00</dd>");
    expect(dialog).toContain(">NZ$154.00</dd>");
  });

  it("待财务确认 + general：先断言裁决区块存在且唯一，再断言没有确认、驳回入口与弹窗", () => {
    const html = renderPage(pendingFinanceData("en", false));
    expect(html.split(">Ruling status</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(countButtons(section, "Confirm ruling")).toBe(0);
    // 驳回（#2397）同样只有 finance 看得到，原因输入框（#3814）随它一起。
    expect(countButtons(section, "Reject ruling")).toBe(0);
    expect(section).not.toContain("<textarea");
    expect(section).not.toContain(">Rejection reason</label>");
    expect(section).not.toContain("It does not move money");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain("Confirm and resolve");
    expect(html).not.toContain("Confirming writes this ruling");
  });

  // 四眼原则 2/2（#1609）：提交人本人（finance）看自己提交的待确认裁决。
  // 入口仍恰好一个，但禁用、旁边写明原因；禁用的入口打不开弹窗，标记里
  // 就不该有确认弹窗。真正的门禁在 action（直接 POST 得 403，见同目录
  // .test.ts），这里只锁提交人看到的页面。
  it("待财务确认 + 提交人本人（finance）：确认与驳回入口各恰好一个且都禁用，按钮旁写明要由另一位财务确认，没有确认弹窗", () => {
    const html = renderPage(pendingFinanceData("en", true, {}, true));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(countButtons(section, "Confirm ruling")).toBe(1);
    expect(countDisabledButtons(section, "Confirm ruling")).toBe(1);
    // 驳回（#2397）同受四眼原则约束：入口在、禁用。
    expect(countButtons(section, "Reject ruling")).toBe(1);
    expect(countDisabledButtons(section, "Reject ruling")).toBe(1);
    // 原因是一个 <p>、恰好一个，紧跟在两个按钮后面、同一个容器。
    expect(
      section.split(
        ">A ruling you submitted must be confirmed by another finance operator.</p>",
      ).length - 1,
    ).toBe(1);
    expect(section).toMatch(
      /<div[^>]*><button[^>]*\sdisabled=""[^>]*>Confirm ruling<\/button><button[^>]*\sdisabled=""[^>]*>Reject ruling<\/button><p[^>]*>A ruling you submitted must be confirmed by another finance operator\.<\/p><\/div>/,
    );
    // 金额与不可撤销提示照常显示：提交人也要看得到自己裁的是什么。
    expect(section).toContain(">Worker receives</dt>");
    expect(section).toContain(">NZ$220.00</dd>");
    expect(section).toContain(">Refunded to requester</dt>");
    expect(section).toContain(">NZ$0.00</dd>");
    expect(section).toContain(
      "Confirming writes this ruling to the ledger and resolves the dispute.",
    );
    // 驳回原因输入框（#3814）只随可用的驳回入口出现：提交人驳回不了，
    // 不给一个填了也提交不了的输入框。
    expect(section).not.toContain("<textarea");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain("Confirm and resolve");
  });

  it("已结案：即使 finance 也没有确认、驳回入口（先断言裁决区块存在、状态是已结案）", () => {
    const html = renderPage({ ...FULL, isFinance: true });
    expect(html.split(">Ruling status</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Resolved</p>");
    expect(countButtons(section, "Confirm ruling")).toBe(0);
    expect(countButtons(section, "Reject ruling")).toBe(0);
    expect(section).not.toContain("<textarea");
    expect(html).not.toContain("<dialog");
  });

  it.each([
    ["拆分基数读不到", { splitBase: null }],
    [
      "拆分裁决缺比例",
      { ruling: { verdictKind: "split" as const, workerBps: null } },
    ],
  ])("待财务确认 + finance 但%s：确认入口不出现（看不到金额就不写账本）", (_name, patch) => {
    const base = pendingFinanceData("en", true);
    const html = renderPage({
      ...base,
      ...patch,
      ruling: { ...base.ruling, ...("ruling" in patch ? patch.ruling : {}) },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(countButtons(section, "Confirm ruling")).toBe(0);
    expect(html).not.toContain("<dialog");
  });

  it("已结案后再提交裁决 / 再确认（409）：冲突 Alert 恰好一个，且没有提交表单", () => {
    const html = renderPage({ ...FULL, isFinance: true }, { error: "conflict" });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Resolved</p>");
    expect(section.split('role="alert"').length - 1).toBe(1);
    expect(section).toContain(
      "This dispute has already been confirmed, the ruling was rejected or changed",
    );
    expect(section).not.toContain('type="radio"');
    expect(countButtons(section, "Confirm ruling")).toBe(0);
  });

  it("待财务确认时确认冲突（已被别人确认，409）：Alert 恰好一个", () => {
    const html = renderPage(pendingFinanceData("en", true), {
      error: "conflict",
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(section.split('role="alert"').length - 1).toBe(1);
  });

  // 确认没带页面读到的提交时刻（#2397，400）：正常用户走不到（弹窗提交
  // 总带回 loader 的值），渲染锁的是兜底 Alert；入口照常在，刷新后重试。
  it("invalidSubmittedAt（400）：warning Alert 恰好一个，确认与驳回入口仍在", () => {
    const html = renderPage(pendingFinanceData("en", true), {
      error: "invalidSubmittedAt",
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(section.split('role="alert"').length - 1).toBe(1);
    expect(section).toContain(
      "This request did not include the submitted time recorded when the page loaded.",
    );
    expect(countButtons(section, "Confirm ruling")).toBe(1);
    expect(countButtons(section, "Reject ruling")).toBe(1);
  });

  // 驳回原因的字段错误（#3814，400）：提示放裁决卡片层（warning Alert，
  // 与确认 / 驳回的其余提示同一处），不绑在输入框旁；入口与输入框照常
  // 在，财务改完原因可直接重试。真正的校验在 action（见同目录 .test.ts）。
  it.each([
    ["required", "Enter a rejection reason."],
    [
      "invalidCharacters",
      "The rejection reason contains characters that are not allowed. Write it on a single line, without line breaks, tabs or invisible characters.",
    ],
    ["tooLong", "The rejection reason must be 500 characters or fewer."],
  ] as const)(
    "驳回原因 %s（400，echo.intent=rejectVerdict）：卡片层 warning Alert 恰好一个，写明对应文案",
    (error, message) => {
      const html = renderPage(pendingFinanceData("en", true), {
        error,
        echo: { intent: "rejectVerdict", workerPercent: "", badFaithChecked: false },
      });
      const section = sectionOf(html, "Ruling status");

      expect(section).toContain(">Pending finance confirmation</p>");
      expect(section.split('role="alert"').length - 1).toBe(1);
      expect(section.split(message).length - 1).toBe(1);
      expect(countButtons(section, "Reject ruling")).toBe(1);
      expect(section.split("<textarea").length - 1).toBe(1);
    },
  );

  // 同样的错误码也可能来自裁决表单的理由框（不带 echo）或撤销表单（echo
  // 是 revokeBadFaith）：各归各的卡片，裁决卡片层不能把它们当成驳回原因
  // 的错误来报。先断言区块在，后面的否定断言才不会空过。
  it.each([
    ["裁决表单的理由（不带 echo）", { error: "required" }],
    [
      "撤销表单（echo.intent=revokeBadFaith）",
      {
        error: "tooLong",
        echo: { intent: "revokeBadFaith", workerPercent: "", badFaithChecked: false },
      },
    ],
  ] as const)("错误码来自%s：裁决卡片层不出驳回原因的提示", (_name, actionData) => {
    const html = renderPage(pendingFinanceData("en", true), actionData);
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(">Pending finance confirmation</p>");
    expect(section).not.toContain("Enter a rejection reason.");
    expect(section).not.toContain("The rejection reason must be");
    expect(section).not.toContain("rejection reason contains characters");
  });
});

// 「恶意发起」勾选框与理由框（#1323，GLOSSARY「Bad-faith Flag」）：只随
// 资金类裁决出现；勾选状态经 echo 的 badFaithChecked 回填，理由文本不回填
//（留在服务器侧的只有不合法输入）。真正的提交门禁在 action（见同目录
// .test.ts 的 #1323 describe），这里锁页面结构。
describe("裁决表单的「恶意发起」勾选框（#1323）", () => {
  const EN_LABEL = "Flag the requester for bad faith";
  const EN_REASON = "Reason for the bad-faith flag";

  it("未选裁决：勾选框、理由框与帮助文案都不出现", () => {
    const html = renderPage(submittableData("en"));
    const section = sectionOf(html, "Ruling status");

    // 先断言表单存在，否定断言才有定位（#1101）。
    expect(section).toContain(">Ruling</legend>");
    expect(section).not.toContain('name="badFaith"');
    expect(section).not.toContain(EN_LABEL);
    expect(section).not.toContain(EN_REASON);
  });

  it("选了 Rework（409 回填）：勾选框不出现（flag 只随资金类裁决写）", () => {
    const html = renderPage(reworkExpiredData("en"), {
      error: "conflict",
      echo: { intent: "rework", workerPercent: "", badFaithChecked: false },
    });
    const section = sectionOf(html, "Ruling status");

    // 先断言表单在（三个资金类 radio），echo 的 rework 在这里没有对应
    // 选项、不该带出任何勾选。
    expect(section).toContain(">Ruling</legend>");
    expect(section).not.toContain("checked=");
    expect(section).not.toContain('name="badFaith"');
    expect(section).not.toContain(EN_LABEL);
  });

  it("资金类选中（409 回填，未勾选）：勾选框未勾选、帮助文案出现，理由框不下发", () => {
    const html = renderPage(submittableData("en"), {
      error: "conflict",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: false },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toMatch(/<input type="checkbox"[^>]*name="badFaith"/);
    expect(section).toContain(`>${EN_LABEL}</span>`);
    expect(section).toContain(
      "Records a bad-faith flag against this requester.",
    );
    expect(section).not.toContain('name="badFaithReason"');
    // 未勾选的是 checkbox 本身（radio 的 echo 回填自带 checked=""）。
    expect(section).not.toMatch(/<input type="checkbox"[^>]*checked=/);
  });

  it("勾选回填（echo badFaithChecked: true）：勾选框 checked，理由框带 label、帮助与 500 上限", () => {
    const html = renderPage(submittableData("en"), {
      error: "conflict",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toMatch(
      /<input type="checkbox"[^>]*name="badFaith"[^>]*checked=""/,
    );
    expect(section).toMatch(/name="badFaithReason"/);
    expect(section).toContain(`>${EN_REASON}</label>`);
    expect(section).toContain(
      "Plain text, at most 500 characters, no tabs or line breaks.",
    );
    expect(section).toMatch(/maxLength="500"/);
  });

  it("旧形状 echo（无 badFaithChecked 键）：按未勾选回填，理由框不下发", () => {
    const html = renderPage(submittableData("en"), {
      error: "conflict",
      echo: { intent: "split", workerPercent: "30" },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toMatch(/<input type="checkbox"[^>]*name="badFaith"/);
    expect(section).not.toMatch(/<input type="checkbox"[^>]*checked=/);
    expect(section).not.toContain('name="badFaithReason"');
  });

  it("勾选了但没填理由（400 回填）：理由框就近报错且 aria-invalid，勾选保持", () => {
    const html = renderPage(submittableData("en"), {
      error: "required",
      echo: {
        intent: "refundRequester",
        workerPercent: "",
        badFaithChecked: true,
      },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain("Enter a reason.");
    // 单行 Input（#2175），不是 textarea。
    expect(section).toMatch(/<input[^>]*name="badFaithReason"/);
    expect(section).not.toMatch(/<textarea[^>]*name="badFaithReason"/);
    expect(section.split('aria-invalid="true"').length - 1).toBe(1);
    expect(section).toMatch(
      /<input type="checkbox"[^>]*name="badFaith"[^>]*checked=""/,
    );
  });

  it.each([
    [
      "invalidCharacters",
      "The reason can't contain control characters such as tabs or line breaks.",
    ],
    ["tooLong", "The reason must be 500 characters or fewer."],
  ] as const)(
    "理由不合法（%s，400 回填）：报对应错误码的就近文案，勾选保持",
    (error, message) => {
      const html = renderPage(submittableData("en"), {
        error,
        echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
      });
      const section = sectionOf(html, "Ruling status");

      // renderToStaticMarkup 把文案里的 ' 转义成 &#x27;，比对前同样转义。
      expect(section).toContain(message.replace(/'/g, "&#x27;"));
      expect(section).toMatch(
        /<input type="checkbox"[^>]*name="badFaith"[^>]*checked=""/,
      );
    },
  );

  it("core 兜底键 badFaithReasonInvalid（走不到的路径）：仍回笼统文案，勾选保持", () => {
    const html = renderPage(submittableData("en"), {
      error: "badFaithReasonInvalid",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
    });
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain(
      "The reason contains characters that are not allowed or is too long.",
    );
    expect(section).toMatch(
      /<input type="checkbox"[^>]*name="badFaith"[^>]*checked=""/,
    );
  });

  it("zh-CN：勾选框、理由框与各错误码文案按译名出现", () => {
    const required = renderPage(submittableData("zh-CN"), {
      error: "required",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
    });
    const requiredSection = sectionOf(required, "裁决状态");
    expect(requiredSection).toContain(">标记恶意发起</span>");
    expect(requiredSection).toContain(
      "给这单的发单方记一条恶意发起标记。理由只作审计记录，不展示给工人和发单方。",
    );
    expect(requiredSection).toContain(">恶意发起理由</label>");
    expect(requiredSection).toContain(
      "纯文本，最多 500 字，不能含制表符或换行。",
    );
    expect(requiredSection).toContain("请填写理由。");

    const invalidCharacters = renderPage(submittableData("zh-CN"), {
      error: "invalidCharacters",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
    });
    expect(sectionOf(invalidCharacters, "裁决状态")).toContain(
      "理由不能包含制表符、换行等控制字符。",
    );

    const tooLong = renderPage(submittableData("zh-CN"), {
      error: "tooLong",
      echo: { intent: "payWorker", workerPercent: "", badFaithChecked: true },
    });
    expect(sectionOf(tooLong, "裁决状态")).toContain("理由不能超过 500 字。");

    const fallback = renderPage(submittableData("zh-CN"), {
      error: "badFaithReasonInvalid",
      echo: { intent: "split", workerPercent: "30", badFaithChecked: true },
    });
    expect(sectionOf(fallback, "裁决状态")).toContain(
      "理由包含不允许的字符或过长。",
    );
  });
});

describe("/operator/disputes/:assignmentId 渲染（zh-CN）", () => {

  it("区块标题与空态用 zh-CN 文案（Dispute / Variation 保留英文）", () => {
    const html = renderPage(emptyData("zh-CN"));

    expect(html).toContain(">裁决状态</h2>");
    // Bad-faith Flag 卡片（#2174）：标题与空态文案用 zh-CN。
    expect(html.split(">恶意发起标记</h2>").length - 1).toBe(1);
    expect(html).toContain(">暂无标记与撤销记录。<");
    // 驳回记录卡片（#3670）：标题与空态文案用 zh-CN。
    expect(html.split(">驳回记录</h2>").length - 1).toBe(1);
    expect(html).toContain(">暂无驳回记录。<");
    expect(html).toContain(">完工凭证</h2>");
    expect(html).toContain(">打回</h2>");
    expect(html).toContain(">Variation</h2>");
    expect(html).toContain(">Dispute 说明</h2>");
    expect(html).toContain(">聊天记录</h2>");
    expect(html).toContain(">还没有提交完工凭证。<");
    expect(html).toContain(">这单没有被打回过。<");
    expect(html).toContain(">这单没有提出过 Variation。<");
    expect(html).toContain(">还没有 Dispute 记录或说明。<");
    expect(html).toContain(">这单还没有聊天消息。<");
  });

  it("有数据时 zh-CN 空态不出现，Variation 状态名用中文", () => {
    const html = renderPage({ ...FULL, lang: "zh-CN" });

    expect(html).toContain('src="/photos/redone-1"');
    expect(html).not.toContain(">还没有提交完工凭证。<");
    expect(html).toContain(">已批准<");
    expect(html).not.toContain(">Approved<");
    // Bad-faith Flag（#2174）：zh-CN 的徽章、表头与动作名（动作名与徽章
    // 不同词：标记 vs 已标记，各恰好一处）。
    const flaggedSection = sectionOf(html, "恶意发起标记");
    expect(flaggedSection.split(">已标记<").length - 1).toBe(1);
    expect(flaggedSection).toContain(">动作</th>");
    expect(flaggedSection).toContain(">操作人</th>");
    expect(flaggedSection).toContain(">时间</th>");
    expect(flaggedSection).toContain(">理由</th>");
    expect(flaggedSection.split(">标记</td>").length - 1).toBe(1);
    expect(flaggedSection).toContain(">Operator 2</td>");
    // 驳回记录卡片（#3670）：zh-CN 的表头与单元格值（split 的裁决文案
    // 带比例），有数据时空态文案不出现。
    const vrSection = sectionOf(html, "驳回记录");
    expect(vrSection).toContain(">驳回人</th>");
    expect(vrSection).toContain(">驳回时间</th>");
    expect(vrSection).toContain(">被驳回的裁决</th>");
    expect(vrSection).toContain(">提交人</th>");
    expect(vrSection).toContain(">提交时间</th>");
    // 原因列（#3815）：zh-CN 表头；带原因的行照原样显示（原因只存原文，
    // 不翻译），没有原因的旧留痕显示中文空值文案，恰好一次。
    expect(vrSection.split(">原因</th>").length - 1).toBe(1);
    expect(vrSection).toContain(
      ">Split share does not match the photos</span></td>",
    );
    expect(
      vrSection.split(">—（未记录原因）</span></td>").length - 1,
    ).toBe(1);
    expect(vrSection).toContain(">按比例拆分 · 工人份额 40%</td>");
    expect(vrSection).toContain(">Operator 2</td>");
    expect(html).not.toContain(">暂无驳回记录。<");
  });

  // expiredUnpaid（#3760，zh-CN）：文案「已过期（未付款）」与「已拒绝」区分。
  it("Variation expiredUnpaid 显示已过期（未付款），rejected 仍是已拒绝", () => {
    const html = renderPage({
      ...FULL,
      lang: "zh-CN",
      variations: [
        { ...FULL.variations[0], status: "rejected" },
        { ...FULL.variations[0], status: "expiredUnpaid", amount: "$30.00" },
      ],
    });

    // 先断言 Variation 区块存在且新状态那行在（否定断言才有定位，#1101）。
    const section = sectionOf(html, "Variation");
    expect(section).toContain(">$30.00<");
    expect(section.split(">已过期（未付款）<").length - 1).toBe(1);
    expect(section.split(">已拒绝<").length - 1).toBe(1);
  });

  // #2805（UAT R4 G5，zh-CN）：说明来自 Requester 打回原因时标注用
  // zh-CN 文案，说明照常渲染。
  it("Dispute 说明 source = requesterRejection：标注用 zh-CN 文案", () => {
    const section = sectionOf(
      renderPage({
        ...FULL,
        lang: "zh-CN",
        dispute: {
          statement: "Tiles still leak along the grout lines.",
          source: "requesterRejection",
          photos: [{ src: "/photos/reject-2" }],
        },
      }),
      "Dispute 说明",
    );

    expect(section.split(">发单方发起时填写的原因<").length - 1).toBe(1);
    expect(section).toContain(">Tiles still leak along the grout lines.<");
  });

  it("Bad-faith Flag（#2174，zh-CN）：标记后撤销与没有记录的两种形态", () => {
    const revokedSection = sectionOf(
      renderPage(revokedFlagData("zh-CN")),
      "恶意发起标记",
    );
    expect(revokedSection.split(">未标记<").length - 1).toBe(1);
    expect(revokedSection).toContain(">撤销</td>");
    // 理由是审计原文，不翻译。
    expect(revokedSection).toContain(
      ">Requester showed delivery photos, flag was mistaken</td>",
    );

    const emptySection = sectionOf(
      renderPage(emptyData("zh-CN")),
      "恶意发起标记",
    );
    expect(emptySection.split(">未标记<").length - 1).toBe(1);
    expect(emptySection).not.toContain("<th");
    expect(emptySection).not.toContain("<form");
  });

  it("撤销表单（#1324 拆 3/3，zh-CN）：标记中时出现，标题、理由 label、按钮与帮助文案齐全", () => {
    const section = sectionOf(
      renderPage({ ...FULL, lang: "zh-CN" }),
      "恶意发起标记",
    );

    expect(section).toContain(">撤销这条标记</p>");
    expect(section).toContain(">撤销理由</label>");
    expect(section).toContain("纯文本，最多 500 字，不能含制表符或换行。");
    expect(section).toContain(">撤销标记</button>");
  });

  it("撤销的字段错误与冲突提示（zh-CN）：各归 Bad-faith 卡片", () => {
    const requiredSection = sectionOf(
      renderPage({ ...FULL, lang: "zh-CN" }, {
        error: "required",
        echo: {
          intent: "revokeBadFaith",
          workerPercent: "",
          badFaithChecked: false,
        },
      }),
      "恶意发起标记",
    );
    expect(requiredSection).toContain("请填写理由。");

    const conflictSection = sectionOf(
      renderPage({ ...FULL, lang: "zh-CN" }, { error: "revokeConflict" }),
      "恶意发起标记",
    );
    expect(conflictSection).toContain(
      "该发单方已不在标记状态，无法撤销，请刷新页面查看最新状态。",
    );
  });

  it("撤销成功的提示（zh-CN）：带参数时出 role=status 文案", () => {
    const section = sectionOf(
      renderPage({
        ...FULL,
        lang: "zh-CN",
        badFaithRevoked: true,
        badFaithActive: false,
        badFaithEvents: revokedFlagData("zh-CN").badFaithEvents,
      }),
      "恶意发起标记",
    );
    expect(section).toContain(
      "已撤销标记，该发单方回到未标记状态。",
    );
  });

  it("财务确认与驳回入口、弹窗用 zh-CN 文案（金额仍是 NZ$）", () => {
    const html = renderPage(pendingFinanceData("zh-CN", true));
    const section = sectionOf(html, "裁决状态");

    expect(section).toContain(">待财务确认</p>");
    expect(countButtons(section, "确认裁决")).toBe(1);
    // 驳回（#2397）：zh-CN 文案与「不动钱」提示；原因必填（#3814），
    // 初始为空所以禁用，输入框的 label、帮助文字与计数都是 zh-CN。
    expect(countButtons(section, "驳回裁决")).toBe(1);
    expect(countDisabledButtons(section, "驳回裁决")).toBe(1);
    expect(section).toContain(
      "驳回后裁决回到未裁决，由运营重新提交；驳回不动钱。",
    );
    expect(section.split("<textarea").length - 1).toBe(1);
    expect(section).toContain(">驳回原因</label>");
    expect(section).toContain("必填。只能写一行，不能换行。 0/500 字");
    expect(section).not.toContain("Rejection reason");
    expect(section).toContain(">工人得到</dt>");
    expect(section).toContain(">NZ$220.00</dd>");
    expect(section).toContain(">退给发单方</dt>");
    expect(section).toContain(
      "确认后会按这条裁决写账本并结案，不可撤销。",
    );

    const dialog = dialogMarkup(html);
    expect(dialog).toContain(
      '>工单：<span class="font-semibold text-foreground">Water-blast exterior walls</span></p>',
    );
    expect(dialog).toContain(
      '>裁决内容：<span class="font-semibold text-foreground">全付工人</span></p>',
    );
    expect(countButtons(dialog, "确认结案")).toBe(1);
  });

  it("提交人本人看到的确认与驳回入口都禁用，原因用 zh-CN 文案，没有确认弹窗（#1609）", () => {
    const html = renderPage(pendingFinanceData("zh-CN", true, {}, true));
    const section = sectionOf(html, "裁决状态");

    expect(section).toContain(">待财务确认</p>");
    expect(countButtons(section, "确认裁决")).toBe(1);
    expect(countDisabledButtons(section, "确认裁决")).toBe(1);
    expect(countDisabledButtons(section, "驳回裁决")).toBe(1);
    expect(
      section.split(">你提交的裁决需要另一位财务确认。</p>").length - 1,
    ).toBe(1);
    expect(section).not.toContain("A ruling you submitted must be confirmed");
    // 驳回原因输入框（#3814）随可用的驳回入口一起不出。
    expect(section).not.toContain("<textarea");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain("确认结案");
  });

  it("驳回原因的字段错误（zh-CN）：卡片层提示用 zh-CN 文案，{max} 已填成 500", () => {
    const html = renderPage(pendingFinanceData("zh-CN", true), {
      error: "tooLong",
      echo: { intent: "rejectVerdict", workerPercent: "", badFaithChecked: false },
    });
    const section = sectionOf(html, "裁决状态");

    expect(section).toContain(">待财务确认</p>");
    expect(section.split('role="alert"').length - 1).toBe(1);
    expect(section).toContain("驳回原因最多 500 字。");
  });

  it("定位（#1523）：区块「定位」，两行「到场签到」「完工」带「在地图中打开」链接；没有定位显示「未提供定位」", () => {
    const html = renderPage({ ...FULL, lang: "zh-CN" });
    expect(html.split(">定位</h2>").length - 1).toBe(1);
    const section = sectionOf(html, "定位");

    // Check-in 按译名表译成「到场签到」；链接文案与 Worker 详情页相同。
    expect(section).toContain(">到场签到</dt>");
    expect(section).toContain(">完工</dt>");
    expect(section).toContain(">-36.8485, 174.7633<");
    expect(section).toContain(">-36.8501, 174.7644<");
    const links = [
      ...section.matchAll(/<a href="([^"]+)"([^>]*)>在地图中打开<\/a>/g),
    ];
    expect(links.map((link) => link[1])).toEqual([
      "https://www.google.com/maps/search/?api=1&amp;query=-36.848500,174.763300",
      "https://www.google.com/maps/search/?api=1&amp;query=-36.850100,174.764400",
    ]);
    for (const link of links) {
      expect(link[2]).toContain('target="_blank"');
      expect(link[2]).toContain('rel="noopener noreferrer"');
    }
    // 整个定位区块不混英文文案。
    expect(section).not.toContain("Open in Maps");
    expect(section).not.toContain("Location not provided");
    expect(section).not.toContain("Check-in");

    // 没有定位：两行各显示一次「未提供定位」，没有链接。
    const empty = renderPage(emptyData("zh-CN"));
    expect(empty.split(">定位</h2>").length - 1).toBe(1);
    const emptySection = sectionOf(empty, "定位");
    expect(emptySection).toContain(">到场签到</dt>");
    expect(emptySection).toContain(">完工</dt>");
    expect(emptySection.match(/>未提供定位</g)).toHaveLength(2);
    expect(emptySection).not.toContain("<a ");
    expect(emptySection).not.toContain("Location not provided");
  });
});

// 名字口径（#1690）：裁决的提交 / 确认人与聊天发送人按 loader 下发的串
// （displayName → 种子预置名 → id 本身）按元素渲染；裁决区块与聊天区块
// 里不出现「Unknown user」（布局外壳顶栏的操作员名不归本票）。取名顺序
// 的选择逻辑在 loader 测试（operator.disputes.$assignmentId.test.ts）与
// helper 测试覆盖。
describe("/operator/disputes/:assignmentId 渲染：名字口径（#1690）", () => {
  /** 裁决区块里「提交人 / 确认人」的 <dd> 值，按出现顺序。 */
  function rulingNames(html: string): string[] {
    const section = sectionOf(html, "Ruling status");
    return [
      ...section.matchAll(
        /<dt[^>]*>(?:Submitted by|Confirmed by)<\/dt><dd[^>]*>([^<]*)<\/dd>/g,
      ),
    ].map((match) => match[1]!);
  }

  /** 聊天每条的发送人（<li> 里第一个 <p> 的开头文字），按消息顺序。 */
  function chatSenders(html: string): string[] {
    const section = sectionOf(html, "Chat history");
    return [...section.matchAll(/<li[^>]*>\s*<p[^>]*>([^<]*)<span/g)].map(
      (match) => match[1]!,
    );
  }

  it("提交 / 确认人有 displayName：裁决区块的对应行显示 displayName，无 displayName 的确认人显示 id 本身", () => {
    const html = renderPage({
      ...FULL,
      ruling: {
        ...FULL.ruling,
        submittedBy: "王裁决",
        confirmedBy: "operator-b",
      },
    });

    expect(rulingNames(html)).toEqual(["王裁决", "operator-b"]);
    expect(sectionOf(html, "Ruling status")).not.toContain("Unknown user");
  });

  it("聊天发送人按元素渲染：有 displayName 显示 displayName，非种子无 displayName 显示 id 本身", () => {
    const html = renderPage({
      ...FULL,
      chat: [
        { ...FULL.chat[0]!, id: "msg-1", sender: "王大锤" },
        { ...FULL.chat[0]!, id: "msg-2", sender: "worker-chat" },
      ],
    });

    expect(chatSenders(html)).toEqual(["王大锤", "worker-chat"]);
    expect(sectionOf(html, "Chat history")).not.toContain("Unknown user");
  });
});

describe("/operator/disputes/:assignmentId 渲染：Worker 头像（#2522）", () => {
  const SRC = "/photos/6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

  it.each([
    ["en", "Profile photo of Alice"],
    ["zh-CN", "Alice 的头像"],
  ] as const)("%s：workerAvatarSrc 有值时有头像 img，alt 带 Worker 名字", (lang, alt) => {
    const html = renderPage({ ...FULL, lang, workerAvatarSrc: SRC });

    expect(imgSrcsByName(html, alt)).toEqual([SRC]);
  });

  it("workerAvatarSrc 为 null：页头仍在，没有头像 img", () => {
    const html = renderPage({ ...FULL, workerAvatarSrc: null });

    expect(headingTagsByName(html, 1, FULL.title)).toHaveLength(1);
    expect(imgSrcsByName(html, "Profile photo of Alice")).toEqual([]);
  });
});

// No-show 误判裁定（#2694，GLOSSARY「No-show」）：kind = noShow 的记录
// 只有「误判成立 / 误判不成立」两个裁定选项（资金类表单在 withdrawn 上
// 本来就不出现），已裁定后结案区显示裁定结果、表单消失，且没有确认
// 两行（No-show 没有财务确认步骤）。选项数按 name="intent" 的 input
// 断言、裁定结果按 <dt>/<dd> 断言；否定断言之前先断言 No-show 表单或
// 裁定行存在（#1101）。
function noShowPendingData(lang: Lang): LoaderData {
  return {
    ...emptyData(lang),
    lang,
    status: "withdrawn",
    disputeKind: "noShow",
    noShowVerdict: null,
    canResolveNoShow: true,
  };
}

function noShowResolvedData(
  lang: Lang,
  verdict: NoShowVerdictKind,
): LoaderData {
  return {
    ...noShowPendingData(lang),
    noShowVerdict: verdict,
    canResolveNoShow: false,
    ruling: {
      ...noShowPendingData(lang).ruling,
      status: "resolved",
      submittedBy: "Operator 2",
      submittedAt: "14 Dec, 13:30",
    },
  };
}

describe("/operator/disputes/:assignmentId 渲染：No-show 误判裁定（#2694）", () => {
  it.each([
    [
      "en",
      "No-show appeal ruling",
      "Overturn the No-show (the appeal is upheld)",
      "Keep the No-show (the appeal is rejected)",
      "Submit No-show ruling",
    ],
    [
      "zh-CN",
      "No-show 申诉裁定",
      "误判成立（撤销 No-show）",
      "误判不成立（维持 No-show）",
      "提交 No-show 裁定",
    ],
  ] as const)(
    "未裁定的 noShow（%s）：只有两个 No-show 裁定选项，没有普通裁定入口",
    (lang, kindLabel, overturned, upheld, submit) => {
      const html = renderPage(noShowPendingData(lang));
      const section = sectionOf(
        html,
        lang === "en" ? "Ruling status" : "裁决状态",
      );

      // 表单标题恰好一次；两个选项的 radio 按 name + value 断言。
      expect(section.match(new RegExp(`>${kindLabel}</legend>`, "g")))
        .toHaveLength(1);
      const radios = inputTagsByName(section, "intent");
      expect(radios).toHaveLength(2);
      expect(radios[0]).toContain('value="noShowOverturned"');
      expect(radios[1]).toContain('value="noShowUpheld"');
      // 选项文字各恰好一次（label 的 <span> 里；文字带括号，按原文计数）。
      expect(section.split(`>${overturned}</span>`).length - 1).toBe(1);
      expect(section.split(`>${upheld}</span>`).length - 1).toBe(1);
      // 提交按钮恰好一个（文字与资金表单的 "Submit ruling" 不同，可数）。
      expect(buttonTagsByName(section, submit)).toHaveLength(1);
      // 普通裁定的入口不出现：资金表单的提交按钮、财务确认按钮都没有
      //（上面已断言 No-show 表单存在，这里的否定断言不会空过）。
      expect(
        buttonTagsByName(section, lang === "en" ? "Submit ruling" : "提交裁决"),
      ).toHaveLength(0);
      expect(
        buttonTagsByName(
          section,
          lang === "en" ? "Confirm and resolve" : "确认并结案",
        ),
      ).toHaveLength(0);
      expect(section).not.toContain('value="payWorker"');
      expect(section).not.toContain('value="refundRequester"');
      expect(section).not.toContain('value="split"');
      expect(section).not.toContain('value="rework"');
    },
  );

  it.each([
    [
      "en",
      "No-show overturned (appeal upheld)",
      "Submitted by",
      "Confirmed by",
    ],
    [
      "zh-CN",
      "误判成立，No-show 已撤销",
      "提交人",
      "确认人",
    ],
  ] as const)(
    "已裁定（误判成立，%s）：结案区显示裁定标签与裁定留痕，没有确认两行，表单消失",
    (lang, verdictLabel, submittedBy, confirmedBy) => {
      const html = renderPage(noShowResolvedData(lang, "noShowOverturned"));
      const section = sectionOf(
        html,
        lang === "en" ? "Ruling status" : "裁决状态",
      );

      // 裁定行按 <dt>/<dd> 断言；裁定人与裁定时间照常留痕。
      expect(section).toMatch(
        new RegExp(`<dt[^>]*>${lang === "en" ? "Ruling" : "裁决内容"}</dt>`),
      );
      // 裁定标签带括号（正则元字符），按完整 <dd> 元素原文断言。
      expect(section).toContain(`<dd>${verdictLabel}</dd>`);
      expect(section).toMatch(new RegExp(`<dt[^>]*>${submittedBy}</dt>`));
      expect(section).toMatch(/<dd[^>]*>Operator 2<\/dd>/);
      expect(section).toMatch(/<dd[^>]*>14 Dec, 13:30<\/dd>/);
      // 没有财务确认步骤：确认两行整行不渲染（不是「—」空位）。
      expect(section).not.toContain(`<dt>${confirmedBy}</dt>`);
      expect(section).not.toMatch(new RegExp(`<dt[^>]*>${confirmedBy}`));
      // 表单消失：结案后没有任何裁定选项（上面已断言裁定行存在）。
      expect(inputTagsByName(section, "intent")).toHaveLength(0);
      expect(
        buttonTagsByName(
          section,
          lang === "en" ? "Submit No-show ruling" : "提交 No-show 裁定",
        ),
      ).toHaveLength(0);
    },
  );

  it("已裁定（误判不成立，en）：结案区显示对应的裁定标签", () => {
    const html = renderPage(noShowResolvedData("en", "noShowUpheld"));
    const section = sectionOf(html, "Ruling status");

    expect(section).toContain("<dd>No-show upheld (appeal rejected)</dd>");
  });

  it("普通 disputed 的裁决表单（canResolveNoShow = false）：No-show 选项不出现", () => {
    const html = renderPage(submittableData("en"));
    const section = sectionOf(html, "Ruling status");

    // 先断言资金表单存在（三个资金类 radio），再断言 No-show 的两个
    // 值不在其中（#1101：否定断言前先定位）。
    const radios = inputTagsByName(section, "intent");
    expect(radios.length).toBeGreaterThanOrEqual(3);
    for (const radio of radios) {
      expect(radio).not.toContain('value="noShowOverturned"');
      expect(radio).not.toContain('value="noShowUpheld"');
    }
    expect(
      buttonTagsByName(section, "Submit No-show ruling"),
    ).toHaveLength(0);
  });
});

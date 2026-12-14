// /operator/disputes/:assignmentId 渲染测试（#1211，Dispute 7b/10）：
// 六个区块标题按 <h2>、空态文案按元素、照片按 <img> 的 src 断言；en /
// zh-CN 两套文案；有数据时空态不出现（否定断言前先断言目标存在且唯一，
// #1101）。裁决状态区块（#1212）的行按 <dt>/<dd> 断言并切出区块范围。
// 写法照 app/routes/operator.disputes.render.test.tsx
//（createRoutesStub + hydrationData），布局与页面两层一起挂进 stub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorDisputeEvidencePage from "./operator.disputes.$assignmentId";
import type { Lang } from "../i18n";
import type { AssignmentStatus, VariationStatus } from "../core/ports";
import type { DisputeRulingStatus } from "../operator/dispute-evidence";

// 与 operator.disputes.$assignmentId.tsx loader 下发的结构一致（日期、
// 金额、发送人已在服务端拼好；照片只有 /photos/<ref> 的 src）。
type LoaderData = {
  lang: Lang;
  assignmentId: string;
  title: string;
  status: AssignmentStatus;
  ruling: {
    status: DisputeRulingStatus;
    submittedBy: string | null;
    submittedAt: string | null;
    confirmedBy: string | null;
    confirmedAt: string | null;
  };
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
  dispute: { statement: string; photos: Array<{ src: string }> } | null;
  chat: Array<{ id: string; sender: string; body: string; sentAt: string }>;
};

/** 有完整数据的视图：裁决已结案、两次打回（第二次没有旧照片快照）、一条已批准 Variation。 */
const FULL: LoaderData = {
  lang: "en",
  assignmentId: "asg-1",
  title: "Steam-clean lounge carpet",
  status: "disputed",
  ruling: {
    status: "resolved",
    submittedBy: "Operator 1",
    submittedAt: "14 Dec, 13:30",
    confirmedBy: "Operator 1",
    confirmedAt: "14 Dec, 15:00",
  },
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

/** 六个区块全空的视图：没有 Dispute 记录、没有消息（第二次打回自动进
    disputed、还没人建记录的正常形态，#1211 验收标准 1）——裁决状态
    未裁决，没有提交 / 确认留痕。 */
function emptyData(lang: Lang): LoaderData {
  return {
    lang,
    assignmentId: "asg-empty",
    title: "Water-blast exterior walls",
    status: "rejected",
    ruling: {
      status: "none",
      submittedBy: null,
      submittedAt: null,
      confirmedBy: null,
      confirmedAt: null,
    },
    evidence: null,
    rejections: [],
    variations: [],
    dispute: null,
    chat: [],
  };
}

/** 切出裁决状态区块（从它的 <h2> 到下一个 <h2>），断言限定在区块内。 */
function rulingSection(html: string, heading: string): string {
  const start = html.indexOf(`>${heading}</h2>`);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf("<h2", start + heading.length);
  return html.slice(start, next === -1 ? html.length : next);
}

function renderPage(data: LoaderData): string {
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
      }}
    />,
  );
}

describe("/operator/disputes/:assignmentId 渲染（en）", () => {
  it("页首是 Job 标题，六个区块标题按 <h2> 断言，返回链接指向列表页", () => {
    const html = renderPage(FULL);

    expect(html).toContain(">Steam-clean lounge carpet</h1>");
    // 区块标题按元素断言，不在整页 HTML 里搜词（#1101）。
    expect(html).toContain(">Ruling status</h2>");
    expect(html).toContain(">Completion evidence</h2>");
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

  it("说明、打回理由、Dispute 说明与聊天正文都按原文渲染", () => {
    const html = renderPage(FULL);

    expect(html).toContain("Redone as requested.");
    expect(html).toContain("Part of the job is not finished as described, please redo it.");
    expect(html).toContain("Still not right after the redo.");
    expect(html).toContain("Carpet was wet before I arrived, see photos.");
    expect(html).toContain("On my way.");
    expect(html).toContain("Worker 2");
  });

  it("Variation 显示金额、状态名与说明", () => {
    const html = renderPage(FULL);

    expect(html).toContain(">$50.00<");
    // common.status 没有 pending / approved，状态名用页面自己的键。
    expect(html).toContain(">Approved<");
    expect(html).toContain("Extra dehumidifier needed.");
  });

  it("有数据时五个空态都不出现（先断言目标存在，断言才有定位）", () => {
    const html = renderPage(FULL);

    // 先证明页面确实渲染了空态容器之外的数据（图片、金额），否定断言才有效。
    expect(html).toContain('src="/photos/redone-1"');
    expect(html).not.toContain(">No completion evidence submitted yet.<");
    expect(html).not.toContain(">This assignment has never been sent back.<");
    expect(html).not.toContain(">No variations on this assignment.<");
    expect(html).not.toContain(">No dispute record or statement yet.<");
    expect(html).not.toContain(">No messages in this assignment.<");
  });

  it("全空：五个空态按元素出现，没有照片、金额与消息", () => {
    const html = renderPage(emptyData("en"));

    expect(html).toContain(">No completion evidence submitted yet.<");
    expect(html).toContain(">This assignment has never been sent back.<");
    expect(html).toContain(">No variations on this assignment.<");
    expect(html).toContain(">No dispute record or statement yet.<");
    expect(html).toContain(">No messages in this assignment.<");
    expect(html).not.toContain('src="/photos/');
    expect(html).not.toContain(">$50.00<");
  });

  it("Assignment 状态徽章按状态渲染（disputed）", () => {
    const html = renderPage(FULL);

    expect(html.match(/>In dispute</g)).toHaveLength(1);
  });
});

describe("裁决状态区块（#1212，只读）", () => {
  it("已结案：状态名与提交 / 确认的人、时间按 <dt>/<dd> 渲染", () => {
    const html = renderPage(FULL);
    const section = rulingSection(html, "Ruling status");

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
        submittedBy: "Operator 2",
        submittedAt: "14 Dec, 13:30",
        confirmedBy: null,
        confirmedAt: null,
      },
    });
    const section = rulingSection(html, "Ruling status");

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
        submittedBy: "运营 1",
        submittedAt: "2026年12月14日 14:30",
        confirmedBy: null,
        confirmedAt: null,
      },
    });
    const section = rulingSection(html, "裁决状态");

    expect(section).toContain(">已要求返工</p>");
    expect(section).toMatch(/<dt[^>]*>提交人<\/dt>/);
    expect(section).toMatch(/<dd[^>]*>运营 1<\/dd>/);
    expect(section).toMatch(/<dt[^>]*>确认人<\/dt>/);
    expect(section.match(/<dd[^>]*>—<\/dd>/g)).toHaveLength(2);
  });

  it("未裁决（zh-CN）：只渲染状态名，不渲染提交 / 确认行（先断言状态名存在且唯一）", () => {
    const html = renderPage(emptyData("zh-CN"));
    const section = rulingSection(html, "裁决状态");

    expect(section.match(/>未裁决</g)).toHaveLength(1);
    expect(section).not.toContain("<dl");
    expect(section).not.toContain("提交人");
    expect(section).not.toContain("确认人");
  });
});

describe("/operator/disputes/:assignmentId 渲染（zh-CN）", () => {
  it("区块标题与空态用 zh-CN 文案（Dispute / Variation 保留英文）", () => {
    const html = renderPage(emptyData("zh-CN"));

    expect(html).toContain(">裁决状态</h2>");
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
  });
});

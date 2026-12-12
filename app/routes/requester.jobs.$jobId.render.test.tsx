// 工单详情页的渲染测试（143）：标题、描述、状态徽章文字、时间窗口都在，
// PriceBreakdown 里 Job 价格、Service Fee、合计三个金额分开出现（ADR 0004
// 价格透明：分两行、合计单独一行）。写法照 app/routes/requester.jobs.render.
// test.tsx（createRoutesStub + 两层 hydrationData + renderToStaticMarkup 查串）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobDetailPage from "./requester.jobs.$jobId";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";

// 与 requester.jobs.$jobId.tsx loader 下发的结构一致（timeWindow 已格式化）。
// acceptance 是 #239 的验收数据（GeoFix 已串行化；这里不带定位，
// 「未提供定位」要显示）。
const DETAIL_BASE = {
  title: "Garden tidy-up",
  description: { text: "Mow the lawn", lang: "en" },
  status: "open" as BadgeStatus,
  timeWindowText: "9 Jan 2027, 9:00 am – 11:00 am",
  jobPriceCents: 12000,
  serviceFeeCents: 900,
  // #394 loader 新增：open 时才有改价 / 取消入口；退款区只在 cancelled。
  canEdit: true,
  paymentAvailable: true,
  refund: null as { jobPriceCents: number; serviceFeeCents: number } | null,
  // #591 loader 新增：本方（Requester）已打的分，未评是 null。
  myRating: null as number | null,
};

/** 待验收（evidenceSubmitted）的验收数据：照片不带定位（#407 合并后的
 * Check-in 照片 2 张 + 完工照片 2 张）。 */
const ACCEPTANCE = {
  beforePhotoSrcs: ["/photos/before-1", "/photos/before-2"],
  checkInLocation: undefined,
  evidencePhotoSrcs: ["/photos/evidence-1", "/photos/evidence-2"],
  noteText: "All done.",
  evidenceLocation: undefined,
  payableCents: 12000,
};

type DetailData = typeof DETAIL_BASE & { acceptance: typeof ACCEPTANCE | null };

const DETAIL: DetailData = { ...DETAIL_BASE, acceptance: null };

/** action 返回的数据形状（#394 / #591）：accept 的 409 不带 intent，
 * 改价 / 取消 / 评分的各带自己的 intent；改价的 400 带字段错误码与
 * 原样回传的输入，评分的只有字段错误码。 */
type DetailActionData =
  | { conflict: true }
  | { conflict: true; intent: "changePrice" | "cancel" | "rate" }
  | { fieldErrors: { price: string }; priceValue: string }
  | { fieldErrors: { score: string } };

function renderDetail(
  loaderData: DetailData,
  lang: Lang = "en",
  actionData?: DetailActionData,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs.$jobId",
          path: "jobs/:jobId",
          Component: RequesterJobDetailPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs.$jobId": { lang, ...loaderData },
        },
        ...(actionData
          ? { actionData: { "routes/requester.jobs.$jobId": actionData } }
          : {}),
      }}
    />,
  );
}

describe("/requester/jobs/:jobId 渲染（en）", () => {
  it("标题、描述、状态徽章文字、时间窗口都显示", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mow the lawn");
    // StatusBadge 的文字（common.status.open）。
    expect(html).toContain("Open");
    expect(html).toContain("9 Jan 2027, 9:00 am – 11:00 am");
    expect(html).toContain("Time Window");
  });

  it("价格明细：Job 价格、Service Fee、合计三个金额分开出现", () => {
    const html = renderDetail(DETAIL);

    // PriceBreakdown 的三个标签（common.term.* / common.price.total）。
    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Total due");
    // Job 价格 / Service Fee 各两次：明细行 + 取消确认框里的退款两行
    //（#394，弹窗关闭也在 DOM 里）；合计只在明细行。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
  });

  it("返回列表链接指向 /requester/jobs", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain('href="/requester/jobs"');
    expect(html).toContain("Back to my jobs");
  });

  it("状态用 Assignment 的文案（common.status.grabbed）", () => {
    const html = renderDetail({ ...DETAIL, status: "grabbed", canEdit: false });

    expect(html).toContain("Grabbed");
  });
});

describe("/requester/jobs/:jobId 渲染（zh-CN）", () => {
  it("中文文案与三个金额分开显示", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("工单描述");
    expect(html).toContain("时间窗口");
    expect(html).toContain("可抢");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("合计应付");
    expect(html).toContain("返回我的工单");
    // 同 en：明细行 + 取消确认框各一次，合计一次。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
  });
});

describe("/requester/jobs/:jobId 渲染：验收区（#239，en）", () => {
  const PENDING: DetailData = {
    ...DETAIL,
    status: "evidenceSubmitted",
    canEdit: false,
    acceptance: ACCEPTANCE,
  };

  it("待验收：开工前 / 完工后照片两栏并排、说明与确认按钮都在，照片显示「未提供定位」", () => {
    const html = renderDetail(PENDING);

    expect(html).toContain("Review and accept");
    // 两个照片栏各带标题（requester.jobDetail.acceptance.before / .after）。
    expect(html).toContain("Before start");
    expect(html).toContain("After completion");
    expect(html).toContain("Completion note");
    expect(html).toContain("All done.");
    expect(html).toContain("Confirm acceptance");
    // 照片 src 用的 /photos/<ref>；合并后的 Check-in 照片 2 张、完工
    // 照片 2 张，各出现一次。
    expect(html.match(/src="\/photos\/before-[12]"/g)).toHaveLength(2);
    expect(html.match(/src="\/photos\/evidence-[12]"/g)).toHaveLength(2);
    // 两栏并排（#407）：外层容器是 grid gap-4 sm:grid-cols-2，里面先后是
    // 「开工前」「完工后」两个 section，各带 <h3> 标题。
    expect(html).toMatch(
      /<div class="grid gap-4 sm:grid-cols-2"><section><h3[^>]*>Before start<\/h3>(?:(?!<\/section>)[\s\S])*<\/section><section><h3[^>]*>After completion<\/h3>(?:(?!<\/section>)[\s\S])*<\/section><\/div>/,
    );
    // 栏内单列：sm:grid-cols-2 只出现在外层一次，栏内不再叠一层两列。
    expect(html.match(/sm:grid-cols-2/g)).toHaveLength(1);
    // 没有定位的照片对 Requester 显示「未提供定位」（#49 决定 4），
    // 四张照片各一条水印。
    expect(html.match(/Location not provided/g)).toHaveLength(4);
  });

  it("已验收（acceptance: null）：验收区与「确认验收」按钮都不渲染", () => {
    const html = renderDetail({ ...DETAIL, status: "accepted", canEdit: false });

    expect(html).not.toContain("Confirm acceptance");
    expect(html).not.toContain("Before start");
    expect(html).not.toContain("/photos/");
    // 状态徽章换成「已验收」（common.status.accepted）。
    expect(html).toContain("Accepted");
  });

  it("409（actionData.conflict）：显示字典错误文案，不显示 Core 的英文 message", () => {
    const html = renderDetail(PENDING, "en", { conflict: true });

    expect(html).toContain(
      "This job can no longer be accepted here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("cannot be accepted by requester");
  });

  it("409 后 loader 重读成已验收（acceptance: null）：冲突文案仍然显示（PR #370 review）", () => {
    // 真实流程：409 时 shouldRevalidate 强制重读，状态已不是待验收，
    // 验收区消失；冲突文案不能跟着验收区一起消失。
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false },
      "en",
      { conflict: true },
    );

    expect(html).toContain(
      "This job can no longer be accepted here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("Confirm acceptance");
  });
});

describe("/requester/jobs/:jobId 渲染：评分卡（#591，en）", () => {
  it("accepted 未评分：显示评分表单（标题、5 个选项、提交按钮），没有验收按钮", () => {
    const html = renderDetail({ ...DETAIL, status: "accepted", canEdit: false });

    expect(html).toContain("Rate the worker");
    expect(html).toContain("Submit rating");
    // 5 个分数单选（value 1–5 各一个，hidden intent=rate）。React 渲染
    // 的属性顺序与 JSX 不同（required / class 排在 name 前），正则从
    // name="score" 起匹配。
    expect(html.match(/name="score" value="[1-5]"/g)).toHaveLength(5);
    expect(html).toContain('name="intent" value="rate"');
    // accepted 不是待验收：验收区整块不渲染。
    expect(html).not.toContain("Confirm acceptance");
    expect(html).not.toContain("Before start");
  });

  it("已评分（myRating: 4）：只显示「已评分」与数字，没有表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "accepted",
      canEdit: false,
      myRating: 4,
    });

    // 段落是「Rated」文案 + 数字的两个节点。
    expect(html).toContain("Rated");
    expect(html).toContain('>4</span>');
    expect(html).not.toContain("Rate the worker");
    expect(html).not.toContain('name="intent" value="rate"');
    expect(html.match(/type="radio"/g)).toBeNull();
  });

  it("非 accepted（evidenceSubmitted）：没有评分表单", () => {
    const html = renderDetail({
      ...DETAIL,
      status: "evidenceSubmitted",
      canEdit: false,
      acceptance: ACCEPTANCE,
    });

    expect(html).not.toContain("Rate the worker");
    expect(html).not.toContain("Submit rating");
    expect(html.match(/type="radio"/g)).toBeNull();
  });

  it("评分的 409（conflict + intent=rate）：显示评分冲突文案，不显示验收 / 改价的", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false },
      "en",
      { conflict: true, intent: "rate" },
    );

    expect(html).toContain(
      "This job can no longer be rated here. Refresh to see the latest status.",
    );
    expect(html).not.toContain("can no longer be accepted here");
    expect(html).not.toContain("can&#x27;t be changed or cancelled here");
  });

  it("评分的 400（score invalid）：表单下方显示分数无效文案", () => {
    const html = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false },
      "en",
      { fieldErrors: { score: "invalid" } },
    );

    expect(html).toContain("Choose a rating from 1 to 5.");
  });
});

describe("/requester/jobs/:jobId 渲染：评分卡（#591，zh-CN）", () => {
  it("accepted 未评分：中文标题与提交按钮；已评分的用 zh-CN 显示数字", () => {
    const formHtml = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false },
      "zh-CN",
    );
    expect(formHtml).toContain("给 Worker 评分");
    expect(formHtml).toContain("提交评分");

    const ratedHtml = renderDetail(
      { ...DETAIL, status: "accepted", canEdit: false, myRating: 5 },
      "zh-CN",
    );
    expect(ratedHtml).toContain("已评分");
    expect(ratedHtml).toContain('>5</span>');
  });
});

describe("/requester/jobs/:jobId 渲染：验收区（#239，zh-CN）", () => {
  it("待验收：中文文案、「未提供定位」与确认按钮都在", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "evidenceSubmitted",
        canEdit: false,
        acceptance: ACCEPTANCE,
      },
      "zh-CN",
    );

    expect(html).toContain("对比照片并验收");
    expect(html).toContain("开工前");
    expect(html).toContain("完工后");
    expect(html).toContain("完工说明");
    expect(html).toContain("确认验收");
    expect(html).toContain("All done.");
    // 四张照片各一条（2 张 Check-in + 2 张完工，#407）。
    expect(html.match(/未提供定位/g)).toHaveLength(4);
  });
});

describe("/requester/jobs/:jobId 渲染：改价 / 取消（#394，en）", () => {
  const CANCELLED: DetailData = {
    ...DETAIL,
    status: "cancelled",
    canEdit: false,
    refund: { jobPriceCents: 12000, serviceFeeCents: 630 },
  };

  it("open：改价表单与取消入口都在，表单带 intent=changePrice 与当前价初值", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Change price or cancel");
    expect(html).toContain("New job price");
    expect(html).toContain("Update price");
    expect(html).toContain("Cancel job");
    // 改价走 Form POST：hidden intent + 受控初值（当前价）。
    expect(html).toContain('name="intent" value="changePrice"');
    expect(html).toContain('name="price" value="120.00"');
  });

  it("已取消：不渲染改价表单与取消入口，徽章换成 Cancelled", () => {
    const html = renderDetail(CANCELLED);

    expect(html).not.toContain("Change price or cancel");
    expect(html).not.toContain("Update price");
    expect(html).not.toContain("Cancel job");
    expect(html).not.toContain('name="intent"');
    expect(html).toContain("Cancelled");
  });

  it("已取消：退款区两行金额分开显示（ADR 0004）", () => {
    const html = renderDetail(CANCELLED);

    expect(html).toContain("Refunded");
    // Job 价格在价格明细与退款区各一次；Service Fee 净额 630 只在退款区
    //（明细行的 900 是取消前的旧净额，退款行是账本里实际退的）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
  });

  it("改价 / 取消的 409（conflict + intent）：显示 editConflict 文案而不是验收的", () => {
    const html = renderDetail(DETAIL, "en", { conflict: true, intent: "cancel" });

    // 撇号被 HTML 转义成 &#x27;，断言不含撇号的片段。
    expect(html).toContain("status has changed, so it can&#x27;t be changed or cancelled here");
    expect(html).not.toContain("can no longer be accepted here");
  });

  it("改价的 400（priceUnchanged，输入未变）：字段错误回显", () => {
    const html = renderDetail(DETAIL, "en", {
      fieldErrors: { price: "priceUnchanged" },
      priceValue: "120.00",
    });

    expect(html).toContain("This is already the current price.");
  });

  it("改价的 400 但输入已改（priceValue 不同）：不回显旧错误", () => {
    const html = renderDetail(DETAIL, "en", {
      fieldErrors: { price: "priceUnchanged" },
      priceValue: "999.00",
    });

    expect(html).not.toContain("This is already the current price.");
  });
});

describe("/requester/jobs/:jobId 渲染：改价 / 取消（#394，zh-CN）", () => {
  it("open：中文文案的改价卡标题、字段、两个按钮", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("改价或取消");
    expect(html).toContain("新的工单价格");
    expect(html).toContain("更新价格");
    expect(html).toContain("取消工单");
  });

  it("已取消：退款区的中文标题与两行金额", () => {
    const html = renderDetail(
      {
        ...DETAIL,
        status: "cancelled",
        canEdit: false,
        refund: { jobPriceCents: 12000, serviceFeeCents: 630 },
      },
      "zh-CN",
    );

    expect(html).toContain("已退款");
    expect(html).toContain("已取消");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$6\.30/g)).toHaveLength(1);
  });
});

// WorkerIdentitySection 的渲染测试（#2649，15b/15；#2683 并入）：证件照
// 未删时渲染证件照与自拍两张 <img>（src 是 /photos/<ref>）、已删时不渲染
// 证件照 <img> 而显示「已删除」（自拍不受删除规则影响）；最近一次审核
// 时间与驳回理由按语言显示，还没审核过显示「尚未审核」、没被驳回过不渲染
// 驳回理由那一行；没有记录时整个区块只显示「未提交」。法定姓名与证件号码
// 不在本区块显示（2026-12-23 拍板，ADR 0021），没有对应的标签。「调查中，
// 暂停删除」标记（#2650，15c/15）：未标记时渲染标记表单（原因必填）并回显
// 原因错误，已标记时显示横幅、标记人、时间、原因与「取消标记」。服务端
// 渲染断言的写法照 app/routes/requester.jobs.render.test.tsx。#2650 起区块
// 里有 <Form> 与 useNavigation：要 data router 上下文，用 createMemoryRouter
// + RouterProvider 包住（MemoryRouter 只是普通路由，useNavigation 会抛
// invariant，写法同 operator.workers.$id.test.ts 的 renderIdentity）。
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import type { TextErrorCode } from "../core/text-fields";
import type { Lang } from "../i18n";

import {
  WorkerIdentitySection,
  type WorkerIdentityView,
} from "./worker-identity-section";

const ID_PHOTO_REF = "0f8fad5b-d9cb-469f-a165-70867728950e";
const SELFIE_REF = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const view = (overrides?: Partial<WorkerIdentityView>): WorkerIdentityView => ({
  status: "verified",
  pendingResubmission: false,
  details: {
    documentType: "passport",
    expiresOn: "2030-01-01",
    reviewedAtLabel: "2 Dec 2026, 1:00 pm",
    rejectReason: null,
    idPhotoDeleted: false,
    idPhotoSrc: `/photos/${ID_PHOTO_REF}`,
    selfieSrc: `/photos/${SELFIE_REF}`,
  },
  hold: null,
  ...overrides,
});

const rejectedView = (rejectReason: string, reviewedAtLabel: string) =>
  view({
    status: "rejected",
    details: { ...view().details!, reviewedAtLabel, rejectReason },
  });

function renderSection(
  lang: Lang,
  identity: WorkerIdentityView,
  reasonError?: TextErrorCode,
): string {
  const router = createMemoryRouter([
    {
      path: "/",
      element: (
        <WorkerIdentitySection
          lang={lang}
          identity={identity}
          reasonError={reasonError}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("WorkerIdentitySection", () => {
  it("证件照未删：渲染证件照与自拍两张 <img>，src 是 /photos/<ref>", () => {
    const html = renderSection("en", view());

    expect(html).toContain(`src="/photos/${ID_PHOTO_REF}"`);
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo submitted by the Worker");
    expect(html).toContain("Identity verification");
  });

  it("已通过、没被驳回过（en）：显示审核时间，不渲染驳回理由那一行，没有姓名 / 证件号码标签", () => {
    const html = renderSection("en", view());

    // 先断言区块与审核时间行存在，否定断言才不会空过。
    expect(html).toContain("Verified");
    expect(html).toContain("Last reviewed");
    expect(html).toContain("2 Dec 2026, 1:00 pm");
    expect(html).not.toContain("operator-worker-identity-reject-reason");
    expect(html).not.toContain("Latest rejection reason");
    expect(html).not.toContain("Legal name");
    expect(html).not.toContain("ID number");
  });

  it("已驳回（en）：显示状态、审核时间与驳回理由原文", () => {
    const html = renderSection(
      "en",
      rejectedView("Photo is blurry", "3 Dec 2026, 9:30 am"),
    );

    expect(html).toContain("Rejected");
    expect(html).toContain("Last reviewed");
    expect(html).toContain("3 Dec 2026, 9:30 am");
    expect(html).toContain("Latest rejection reason");
    expect(html).toContain("Photo is blurry");
  });

  it("已驳回（zh-CN）：标签是中文，显示审核时间与驳回理由原文", () => {
    const html = renderSection(
      "zh-CN",
      rejectedView("证件照模糊", "2026年12月3日 09:30"),
    );

    expect(html).toContain("已驳回");
    expect(html).toContain("最近审核时间");
    expect(html).toContain("2026年12月3日 09:30");
    expect(html).toContain("最近一次驳回理由");
    expect(html).toContain("证件照模糊");
  });

  it("待审核、还没审核过：审核时间显示「尚未审核」（中英文）", () => {
    const pending = view({
      status: "pending",
      details: { ...view().details!, reviewedAtLabel: null },
    });
    const en = renderSection("en", pending);
    const zh = renderSection("zh-CN", pending);

    expect(en).toContain("Not reviewed yet");
    expect(zh).toContain("尚未审核");
  });

  it("证件照已删：不渲染证件照 <img>、显示「已删除」，自拍 <img> 还在", () => {
    const html = renderSection(
      "en",
      view({
        details: { ...view().details!, idPhotoDeleted: true, idPhotoSrc: null },
      }),
    );

    // 先断言区块与自拍还在（照片区确实渲染了），再做否定断言。
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo deleted");
    expect(html).not.toContain(`src="/photos/${ID_PHOTO_REF}"`);
  });

  it("没有核验记录：只显示「未提交」，没有照片与字段", () => {
    const html = renderSection("en", view({ status: "none", details: null }));

    expect(html).toContain("Not submitted");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Last reviewed");
  });

  it("中文界面：标题、字段标签与状态是中文，没有法定姓名 / 证件号码标签", () => {
    const html = renderSection("zh-CN", view());

    expect(html).toContain("身份核验");
    expect(html).toContain("证件类型");
    expect(html).toContain("有效期");
    expect(html).toContain("最近审核时间");
    expect(html).toContain("已通过");
    expect(html).not.toContain("法定姓名");
    expect(html).not.toContain("证件号码");
  });

  it("未标记（#2650）：渲染标记表单（reason 输入与「标记调查中」），不渲染横幅与取消", () => {
    const html = renderSection("en", view());

    expect(html).toContain("Mark under investigation");
    expect(html).toContain('name="reason"');
    expect(html).toContain("Reason");
    expect(html).not.toContain("operator-worker-identity-hold");
    expect(html).not.toContain("Remove hold");
  });

  it("标记原因错误（#2650，en）：400 下发的错误码回显到原因字段", () => {
    const html = renderSection("en", view(), "required");

    expect(html).toContain("Enter a reason to mark this worker.");
  });

  it("标记原因错误（#2650，zh-CN）：错误文案是中文", () => {
    const html = renderSection("zh-CN", view(), "invalidCharacters");

    expect(html).toContain("原因不合法：不能为空，也不能包含控制字符。");
  });

  it("已标记（#2650，en）：显示暂停删除横幅、标记人、时间、原因与「Remove hold」，不再渲染标记表单", () => {
    const html = renderSection(
      "en",
      view({
        hold: {
          reason: "Police request, keep the photos",
          operatorName: "Ops 2650",
          atLabel: "11 Dec 2026, 6:00 pm",
        },
      }),
    );

    expect(html).toContain("operator-worker-identity-hold");
    expect(html).toContain("Under investigation: photo deletion paused");
    expect(html).toContain("Set by");
    expect(html).toContain("Ops 2650");
    expect(html).toContain("Set at");
    expect(html).toContain("11 Dec 2026, 6:00 pm");
    expect(html).toContain("Police request, keep the photos");
    expect(html).toContain("Remove hold");
    expect(html).not.toContain("Mark under investigation");
    expect(html).not.toContain('name="reason"');
  });

  it("已标记（#2650，zh-CN）：横幅与标签是中文，按钮是「取消标记」", () => {
    const html = renderSection(
      "zh-CN",
      view({
        hold: {
          reason: "警方调证，保留照片",
          operatorName: "运营 2650",
          atLabel: "2026年12月11日 18:00",
        },
      }),
    );

    expect(html).toContain("调查中，暂停删除");
    expect(html).toContain("标记人");
    expect(html).toContain("运营 2650");
    expect(html).toContain("标记时间");
    expect(html).toContain("2026年12月11日 18:00");
    expect(html).toContain("警方调证，保留照片");
    expect(html).toContain("取消标记");
    expect(html).not.toContain("标记调查中");
  });
});

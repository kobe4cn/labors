// WorkerIdentitySection 的渲染测试（#2649，15b/15；#2683 并入）：证件照
// 未删时渲染证件照与自拍两张 <img>（src 是 /photos/<ref>）、已删时不渲染
// 证件照 <img> 而显示「已删除」（自拍不受删除规则影响）；最近一次审核
// 时间与驳回理由按语言显示，还没审核过显示「尚未审核」、没被驳回过不渲染
// 驳回理由那一行；没有记录时整个区块只显示「未提交」。法定姓名与证件号码
// 不在本区块显示（2026-12-23 拍板，ADR 0021），没有对应的标签。服务端
// 渲染断言的写法照 app/routes/requester.jobs.render.test.tsx。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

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

describe("WorkerIdentitySection", () => {
  it("证件照未删：渲染证件照与自拍两张 <img>，src 是 /photos/<ref>", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection lang="en" identity={view()} />,
    );

    expect(html).toContain(`src="/photos/${ID_PHOTO_REF}"`);
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo submitted by the Worker");
    expect(html).toContain("Identity verification");
  });

  it("已通过、没被驳回过（en）：显示审核时间，不渲染驳回理由那一行，没有姓名 / 证件号码标签", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection lang="en" identity={view()} />,
    );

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
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={rejectedView("Photo is blurry", "3 Dec 2026, 9:30 am")}
      />,
    );

    expect(html).toContain("Rejected");
    expect(html).toContain("Last reviewed");
    expect(html).toContain("3 Dec 2026, 9:30 am");
    expect(html).toContain("Latest rejection reason");
    expect(html).toContain("Photo is blurry");
  });

  it("已驳回（zh-CN）：标签是中文，显示审核时间与驳回理由原文", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="zh-CN"
        identity={rejectedView("证件照模糊", "2026年12月3日 09:30")}
      />,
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
    const en = renderToStaticMarkup(
      <WorkerIdentitySection lang="en" identity={pending} />,
    );
    const zh = renderToStaticMarkup(
      <WorkerIdentitySection lang="zh-CN" identity={pending} />,
    );

    expect(en).toContain("Not reviewed yet");
    expect(zh).toContain("尚未审核");
  });

  it("证件照已删：不渲染证件照 <img>、显示「已删除」，自拍 <img> 还在", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={view({
          details: { ...view().details!, idPhotoDeleted: true, idPhotoSrc: null },
        })}
      />,
    );

    // 先断言区块与自拍还在（照片区确实渲染了），再做否定断言。
    expect(html).toContain(`src="/photos/${SELFIE_REF}"`);
    expect(html).toContain("ID photo deleted");
    expect(html).not.toContain(`src="/photos/${ID_PHOTO_REF}"`);
  });

  it("没有核验记录：只显示「未提交」，没有照片与字段", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection
        lang="en"
        identity={view({ status: "none", details: null })}
      />,
    );

    expect(html).toContain("Not submitted");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Last reviewed");
  });

  it("中文界面：标题、字段标签与状态是中文，没有法定姓名 / 证件号码标签", () => {
    const html = renderToStaticMarkup(
      <WorkerIdentitySection lang="zh-CN" identity={view()} />,
    );

    expect(html).toContain("身份核验");
    expect(html).toContain("证件类型");
    expect(html).toContain("有效期");
    expect(html).toContain("最近审核时间");
    expect(html).toContain("已通过");
    expect(html).not.toContain("法定姓名");
    expect(html).not.toContain("证件号码");
  });
});
